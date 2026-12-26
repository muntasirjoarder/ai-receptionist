/**
 * AI Call Assistant — Cloudflare Worker
 *
 * Flow:
 *   1. Twilio calls POST /incoming-call when your number rings.
 *      We reply with TwiML that opens a Media Stream WebSocket back to us.
 *   2. Twilio connects to GET /media-stream (upgraded to a WebSocket) and
 *      streams the caller's raw audio to us in real time.
 *   3. We open a second WebSocket, from us to OpenAI's Realtime API, and
 *      pipe audio both directions: caller -> OpenAI, OpenAI -> caller.
 *   4. We collect the running transcript as OpenAI emits it.
 *   5. When the call ends, we email ourselves the transcript via Resend.
 *
 * No server to run or patch — this deploys as a Cloudflare Worker and
 * scales to zero between calls.
 *
 * To make it yours you shouldn't need to edit this file: names, greeting and
 * voice are in wrangler.toml, and how the assistant behaves is src/prompt.md.
 */

// The assistant's instructions, as plain text. The [[rules]] block in
// wrangler.toml is what lets a .md file be imported like this.
import PROMPT_TEMPLATE from "./prompt.md";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // --- Step 1: Twilio hits this when a call comes in ---
    if (url.pathname === "/incoming-call" && request.method === "POST") {
      const formData = await request.formData().catch(() => null);
      // Only Twilio knows the Auth Token it signs requests with, so this
      // turns away anyone else who has found the Worker's address.
      if (!formData || !(await isFromTwilio(request, formData, env))) {
        return new Response("Forbidden", { status: 403 });
      }
      const callerNumber = formData.get("From") || UNKNOWN_CALLER;

      // A short-lived token tying the media stream below to this call, so
      // /media-stream can tell it apart from a connection opened directly.
      const issued = Date.now();
      const token = await streamToken(env, formData.get("CallSid"), issued);

      // TwiML: tell Twilio to open a Media Stream to our /media-stream
      // endpoint, and pass the caller's number along as a custom parameter
      // so we can include it in the transcript email later.
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${url.host}/media-stream">
      <Parameter name="callerNumber" value="${escapeXml(callerNumber)}" />
      <Parameter name="token" value="${escapeXml(token)}" />
      <Parameter name="issued" value="${issued}" />
    </Stream>
  </Connect>
</Response>`;

      return new Response(twiml, {
        headers: { "Content-Type": "text/xml" },
      });
    }

    // --- Step 2: Twilio's Media Stream connects here ---
    if (url.pathname === "/media-stream") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket upgrade request", {
          status: 400,
        });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      // Don't await this — let the WebSocket handshake return immediately
      // to Twilio while the relay logic runs in the background. Wrapped in
      // ctx.waitUntil so Cloudflare keeps this Worker instance alive to
      // finish it, instead of freezing it the moment we return below.
      ctx.waitUntil(
        handleMediaStream(server, env).catch((err) => {
          console.error("media-stream handler error:", err);
          try {
            server.close();
          } catch (_) {}
        })
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  },
};

// What Twilio gives us when caller ID is withheld or absent.
const UNKNOWN_CALLER = "Unknown number";

// The settings that src/prompt.md and the GREETING in wrangler.toml can use
// as {{NAME}} placeholders. Only these are filled in, so a placeholder can
// never put a secret such as OPENAI_API_KEY where the assistant could say it.
function wordingSettings(env) {
  return {
    ASSISTANT_NAME: env.ASSISTANT_NAME,
    OWNER_NAME: env.OWNER_NAME,
    EMERGENCY_NUMBER: env.EMERGENCY_NUMBER || "your local emergency number",
    VOICE_STYLE: env.VOICE_STYLE || "",
  };
}

// Fills in {{NAME}} placeholders and removes <!-- comments --> (with the line
// break after them), which are notes for whoever edits the text, not
// instructions for the assistant.
function fillTemplate(text, env) {
  const settings = wordingSettings(env);
  return text
    .replace(/<!--[\s\S]*?-->[ \t]*(\r?\n)?/g, "")
    .replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (match, key) =>
      Object.hasOwn(settings, key) && settings[key] ? settings[key] : match
    )
    .trim();
}

// The one tool the model gets: a way to hang up once it has the message.
// Without this the assistant can only say goodbye and then sit there, and
// the caller is the one who has to end the call.
const END_CALL_TOOL = {
  type: "function",
  name: "end_call",
  description:
    "End the call. Call this once the caller has nothing to add, or to " +
    "end a spam call, or an abusive one after " +
    "one warning. Call it without saying anything first, not even a " +
    "goodbye or \"I'll wrap this up\": after this you get one last turn " +
    "to say goodbye, then the line hangs up.",
  parameters: { type: "object", properties: {}, required: [] },
};

// Names of the Twilio playback markers we use: one to time the hang-up, one
// to know when the assistant has actually finished speaking.
const HANGUP_MARK = "hangup";
const TURN_MARK = "turn";

// How long the line can stay quiet after the assistant finishes speaking
// before it checks whether anyone's there, and how long after that before it
// says goodbye and hangs up. A person would say "hello?" well before 15s.
const SILENCE_NUDGE_MS = 8000;
const SILENCE_HANGUP_MS = 8000;

// How long before MAX_CALL_SECONDS the assistant is told to start wrapping up,
// so it closes the call itself instead of being cut off mid-sentence.
const WRAP_UP_LEAD_SECONDS = 20;

// The exact first thing a caller hears, set as GREETING in wrangler.toml. It's
// sent as a word-for-word instruction rather than left to the model, so every
// call starts the same way. The fallback is only used if GREETING is missing.
function greetingFor(env) {
  return fillTemplate(
    env.GREETING ||
      "Hi, {{OWNER_NAME}} can't get to the phone right now. I'm {{ASSISTANT_NAME}}, an AI receptionist. Please tell me your message and I'll pass it on.",
    env
  );
}

// Combines the prompt in src/prompt.md, the opening line, and what we know
// about this specific caller into instructions for one session.
function buildInstructions(env, callerNumber) {
  const parts = [fillTemplate(PROMPT_TEMPLATE, env)];

  parts.push(
    "# Your opening line\n" +
      "Start the call by saying exactly this, then stop and listen:\n\n" +
      `"${greetingFor(env)}"`
  );

  parts.push(callerContext(callerNumber));

  return parts.join("\n\n");
}

// Tells the model who's on the line. Twilio hands us caller ID before the
// conversation starts, so the assistant never has to ask for a number.
function callerContext(callerNumber) {
  if (!callerNumber || callerNumber === UNKNOWN_CALLER) {
    return (
      "# Caller ID\n" +
      "Caller ID is withheld. Near the end, ask once for the best number to " +
      "reach them, and read it back digit by digit."
    );
  }

  // Never read out or confirmed: spam callers ask "what number do you have?"
  // to check the line is live.
  return (
    "# Caller ID\n" +
    `This call is from ${callerNumber}. It's added to the message ` +
    "automatically, so don't ask for it, read it out, or confirm it, even if " +
    "they ask what number you can see. It doesn't tell you who they are, so " +
    "still ask their name."
  );
}

async function handleMediaStream(twilioWs, env) {
  console.log("handleMediaStream: started");
  // Used in the one-turn instructions below (goodbye, dead-air check,
  // greeting), which replace the session prompt for that turn.
  const { VOICE_STYLE, OWNER_NAME } = wordingSettings(env);
  let streamSid = null;
  let callerNumber = UNKNOWN_CALLER;
  const startTime = Date.now();
  let openaiWs = null; // set once the OpenAI connection is ready, below
  let greetingSent = false; // guards against a second session.updated event

  // Hang-up state. The model asks to end the call via the end_call tool,
  // but we can't close the socket the moment it does — see armHangup below.
  let hangupRequested = false;
  let hangupArmed = false;
  let hangupFallbackTimer = null;
  let endCallId = null; // end_call's call_id, until its goodbye turn is requested

  // Dead-air state — see resetSilenceWatch below.
  let silenceTimer = null;
  let nudgedForSilence = false;
  let callerSpeaking = false;

  // Barge-in state — see interruptPlayback below. Times are on Twilio's
  // media clock: milliseconds since the stream started.
  let latestMediaTimestamp = 0;
  let playingItemId = null; // the assistant reply whose audio we're sending
  let playingStartTs = 0; // when its first chunk went to Twilio
  let playingSentMs = 0; // how much of its audio we've sent so far

  // Buffer caller audio that arrives before the OpenAI socket is ready,
  // so the very start of the call isn't silently dropped.
  const pendingCallerAudio = [];

  // Running transcript, built from events OpenAI sends us as the call happens.
  const transcriptLines = [];

  // Guardrail: hard cap on call length, regardless of what the conversation
  // is doing. Prevents one long or malicious caller from running up cost.
  const maxCallSeconds = Number(env.MAX_CALL_SECONDS) || 180;
  const maxDurationTimer = setTimeout(() => {
    console.log(`Max call duration (${maxCallSeconds}s) reached — ending call`);
    try {
      twilioWs.close();
    } catch (_) {}
  }, maxCallSeconds * 1000);

  // A heads-up shortly before that cap. Added as a system note rather than a
  // response, it doesn't interrupt the caller: the model acts on it at its
  // next turn.
  const wrapUpTimer = setTimeout(() => {
    if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN) return;
    console.log("Call nearly at its limit — asking the assistant to wrap up");
    openaiWs.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "system",
          content: [
            {
              type: "input_text",
              text:
                `About ${WRAP_UP_LEAD_SECONDS} seconds are left on this ` +
                "call. At the next natural pause, tell them in a few words " +
                "what you'll pass on and call end_call.",
            },
          ],
        },
      })
    );
  }, Math.max(0, maxCallSeconds - WRAP_UP_LEAD_SECONDS) * 1000);

  // Resolved when Twilio's "start" event arrives and its token has been
  // checked. That message carries the caller's number, which the session
  // instructions need, and the token proving the stream came from Twilio.
  let authorized = false;
  let markStartReceived;
  const startReceived = new Promise((resolve) => {
    markStartReceived = resolve;
  });

  // --- Attach the Twilio listener FIRST, before any await below. ---
  // twilioWs was already accept()-ed by the caller before this function
  // was invoked, so messages (including Twilio's "start" event) could
  // start arriving immediately. If we waited until after connecting to
  // OpenAI (a real network round-trip) to attach this listener, an early
  // "start" message could be missed entirely, leaving streamSid unset for
  // the whole call and permanently blocking audio back to the caller.
  twilioWs.addEventListener("message", (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    switch (data.event) {
      case "start":
        streamSid = data.start.streamSid;
        callerNumber =
          data.start.customParameters?.callerNumber || callerNumber;
        console.log(
          `Twilio stream started — streamSid=${streamSid}, callerNumber=${callerNumber}`
        );
        isValidStream(env, data.start)
          .catch(() => false)
          .then((ok) => {
            authorized = ok;
            markStartReceived();
          });
        break;

      case "media":
        latestMediaTimestamp =
          Number(data.media.timestamp) || latestMediaTimestamp;
        // Forward the caller's audio chunk straight to OpenAI, or buffer
        // it briefly if that connection isn't ready yet.
        if (openaiWs && openaiWs.readyState === WebSocket.OPEN) {
          openaiWs.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: data.media.payload,
            })
          );
        } else {
          pendingCallerAudio.push(data.media.payload);
        }
        break;

      case "mark":
        // Twilio echoes our mark back once it has finished playing every
        // audio chunk queued before it.
        if (data.mark?.name === HANGUP_MARK) {
          console.log("Goodbye finished playing — hanging up");
          endCallNow();
        } else if (data.mark?.name === TURN_MARK && !callerSpeaking) {
          // The assistant's reply has finished playing: the caller's turn.
          resetSilenceWatch();
        }
        break;

      case "stop":
        // finishCall only exists once OpenAI is connected. A hang-up before
        // then is caught by the check after connecting, below.
        if (openaiWs) finishCall();
        break;
    }
  });

  // --- Only a stream set up by a real Twilio call gets past here ---
  // Wait for Twilio's "start" event and check its token before connecting
  // to OpenAI, so a connection from anyone else never opens a paid session.
  // Twilio sends "start" as soon as the socket opens, so this costs ~nothing.
  await Promise.race([startReceived, sleep(2000)]);
  if (!authorized) {
    console.error("Rejected a media stream without a valid Twilio token");
    clearTimeout(maxDurationTimer);
    clearTimeout(wrapUpTimer);
    try {
      twilioWs.close();
    } catch (_) {}
    return;
  }

  // --- Step 3: connect to OpenAI's Realtime API as a WebSocket client ---
  // GA API (not beta) — no OpenAI-Beta header, and the session payload
  // uses the current GA event shape (session.type, nested audio config).
  const model = env.OPENAI_REALTIME_MODEL || "gpt-realtime-2.1";
  console.log(`handleMediaStream: connecting to OpenAI model=${model}`);
  const openaiResp = await fetch(
    `https://api.openai.com/v1/realtime?model=${model}`,
    {
      headers: {
        Upgrade: "websocket",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
    }
  );

  openaiWs = openaiResp.webSocket;
  console.log(`handleMediaStream: openaiResp.webSocket present = ${!!openaiWs}`);
  if (!openaiWs) {
    console.error("Could not open WebSocket to OpenAI Realtime API");
    twilioWs.close();
    return;
  }
  openaiWs.accept();

  let finished = false;
  const finishCall = async () => {
    if (finished) return;
    finished = true;
    clearTimeout(maxDurationTimer);
    clearTimeout(wrapUpTimer);
    clearTimeout(hangupFallbackTimer);
    clearTimeout(silenceTimer);
    const durationSec = Math.round((Date.now() - startTime) / 1000);
    const transcript =
      transcriptLines.length > 0
        ? transcriptLines.join("\n")
        : "(no speech was transcribed for this call)";
    await sendTranscriptEmail(transcript, callerNumber, durationSec, env);
    try {
      openaiWs.close();
    } catch (_) {}
    // Hang up too, or a dropped OpenAI connection leaves the caller in silence.
    try {
      twilioWs.close();
    } catch (_) {}
  };

  // --- Ending the call when the assistant is done ---
  // The model signals it's finished by calling end_call. We don't hang up
  // right then: whatever it just said is still travelling to Twilio and
  // sitting in the caller's playback buffer, so closing now would cut the
  // goodbye off mid-word.
  const requestHangup = () => {
    if (hangupRequested) return;
    hangupRequested = true;
    console.log("end_call requested by the model");
  };

  // The model tends to announce a step ("let me read that back") and call
  // end_call in the same breath, so the goodbye is never left to it: once
  // end_call's response is done, give it one last turn that must close the
  // call, with no tools, and hang up after that turn has played.
  const sayGoodbye = () => {
    const callId = endCallId;
    endCallId = null;
    openaiWs.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: "The line hangs up after your next words.",
        },
      })
    );
    openaiWs.send(
      JSON.stringify({
        type: "response.create",
        response: {
          tool_choice: "none",
          instructions:
            `${VOICE_STYLE} ` +
            "This is your last turn; the line hangs up when you finish. If " +
            "you've already told them what you'll pass on, just thank them " +
            "and say goodbye. If not, tell them in a few casual words what " +
            `you'll pass on to ${OWNER_NAME}, then say goodbye. Ask nothing. ` +
            "If it was a spam or abusive call, just say a short goodbye.",
        },
      })
    );
  };

  // Once the response is complete we've forwarded every audio chunk of it,
  // so ask Twilio to tell us when it has finished *playing* that audio.
  // Twilio echoes a "mark" back at that exact point — that's our cue.
  const armHangup = () => {
    if (!hangupRequested || hangupArmed) return;
    hangupArmed = true;

    if (!streamSid || twilioWs.readyState !== WebSocket.OPEN) {
      endCallNow();
      return;
    }

    console.log("Goodbye queued — waiting for Twilio to finish playing it");
    twilioWs.send(
      JSON.stringify({ event: "mark", streamSid, mark: { name: HANGUP_MARK } })
    );

    // If that mark never comes back — caller already hung up, stream wedged
    // — end the call anyway rather than holding the line open until the
    // MAX_CALL_SECONDS backstop fires.
    hangupFallbackTimer = setTimeout(() => {
      console.log("Hang-up mark never returned — closing anyway");
      endCallNow();
    }, 10000);
  };

  // Closing the Twilio socket ends the <Stream>, and since <Connect> is the
  // last verb in our TwiML, Twilio hangs up the call. No REST call needed.
  const endCallNow = () => {
    clearTimeout(hangupFallbackTimer);
    clearTimeout(silenceTimer);
    try {
      twilioWs.close();
    } catch (_) {}
  };

  // --- Dead air ---
  // A caller who says nothing produces no events at all, so the model is
  // never given a turn. These timers give it one: a check after
  // SILENCE_NUDGE_MS, then a goodbye after SILENCE_HANGUP_MS more. Without
  // them a silent robocall holds the line open until MAX_CALL_SECONDS,
  // paying OpenAI for the privilege.
  //
  // The clock starts when the assistant's reply has finished *playing*, not
  // when OpenAI finishes generating it: audio is generated faster than it
  // plays, so timing from response.done would count the assistant's own
  // speech as the caller's silence. Twilio echoes a mark to tell us.
  const markTurnEnd = () => {
    if (hangupRequested || twilioWs.readyState !== WebSocket.OPEN) return;
    if (!streamSid) return resetSilenceWatch(); // nothing was played
    twilioWs.send(
      JSON.stringify({ event: "mark", streamSid, mark: { name: TURN_MARK } })
    );
  };

  const resetSilenceWatch = () => {
    clearTimeout(silenceTimer);
    if (hangupRequested) return;
    silenceTimer = setTimeout(
      onSilence,
      nudgedForSilence ? SILENCE_HANGUP_MS : SILENCE_NUDGE_MS
    );
  };

  const onSilence = () => {
    if (hangupRequested) return;

    // First stretch of quiet: give the model a turn to check whether
    // anyone's actually there. Plenty of real callers pause.
    if (!nudgedForSilence) {
      nudgedForSilence = true;
      console.log("No caller speech yet — checking whether anyone's there");
      openaiWs.send(
        JSON.stringify({
          type: "response.create",
          response: {
            instructions:
              `${VOICE_STYLE} ` +
              "The line has gone quiet and you can't hear the caller. Ask " +
              "once, warmly and in a few words, whether anyone's there — " +
              "then stop and listen.",
          },
        })
      );
      return; // the watch restarts once that question has played
    }

    // Asked once, still nothing. Say a short goodbye rather than hanging up
    // in silence; armHangup then ends the call once it has played.
    console.log("Still no caller speech — saying goodbye and ending the call");
    requestHangup();
    openaiWs.send(
      JSON.stringify({
        type: "response.create",
        response: {
          instructions:
            `${VOICE_STYLE} ` +
            "Nobody has answered. Say a short, friendly goodbye, the way a " +
            "person would when a line has gone quiet, then stop.",
        },
      })
    );
  };

  // --- Barge-in ---
  // OpenAI stops generating the moment the caller starts talking, but
  // Twilio is still holding the seconds of audio we've already sent, so
  // without this the assistant talks straight over them. Flush Twilio's
  // buffer, and tell OpenAI how much the caller actually heard so it doesn't
  // carry on as if its whole sentence landed.
  const interruptPlayback = () => {
    // Once the model has asked to hang up, let the goodbye play out.
    if (!playingItemId || hangupRequested) return;
    const heardMs = latestMediaTimestamp - playingStartTs;
    if (heardMs < playingSentMs && twilioWs.readyState === WebSocket.OPEN) {
      console.log(`Caller interrupted after ${heardMs}ms — stopping playback`);
      openaiWs.send(
        JSON.stringify({
          type: "conversation.item.truncate",
          item_id: playingItemId,
          content_index: 0,
          audio_end_ms: Math.max(0, heardMs),
        })
      );
      twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
    }
    playingItemId = null;
  };

  // --- Configure the OpenAI session ---
  // A WebSocket obtained from fetch() (rather than `new WebSocket(...)`)
  // is already connected by the time we have it — there is no guaranteed
  // future "open" event left to wait for, so send configuration here
  // rather than inside an "open" listener that may never fire. Twilio's
  // "start" event, with the caller's number, has already arrived: the token
  // check above waited for it.

  // The caller hung up while we were connecting. Send the missed-call email
  // and stop, rather than greet an empty line.
  if (twilioWs.readyState !== WebSocket.OPEN) {
    await finishCall();
    return;
  }

  console.log("handleMediaStream: sending session.update");
  openaiWs.send(
    JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        model,
        output_modalities: ["audio"],
        instructions: buildInstructions(env, callerNumber),
        tools: [END_CALL_TOOL],
        tool_choice: "auto",
        audio: {
          input: {
            // g711 μ-law at 8kHz matches Twilio's native audio format
            // exactly, so no transcoding is needed on either side.
            format: { type: "audio/pcmu" },
            // Semantic VAD judges from the words whether the caller has
            // finished, so it doesn't jump in when they pause mid-thought
            // (reading out a number, say). Plain server VAD replies on silence.
            turn_detection: { type: "semantic_vad", eagerness: "auto" },
            // Cleans the caller's audio before turn detection and the model
            // hear it: fewer misheard words, fewer false interruptions.
            // near_field suits a phone held to the ear.
            noise_reduction: { type: "near_field" },
            // Transcribe the caller's audio too, not just the AI's own speech.
            // More accurate than whisper-1 at about half the price. Pinned to
            // English so a name isn't written out in another language's script.
            // No transcription prompt: on noise it echoes the prompt as words.
            transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
          },
          output: {
            format: { type: "audio/pcmu" },
            voice: env.OPENAI_VOICE || "cedar",
          },
        },
      },
    })
  );

  // Flush any caller audio that arrived while we were still connecting.
  if (pendingCallerAudio.length > 0) {
    console.log(
      `handleMediaStream: flushing ${pendingCallerAudio.length} buffered audio chunks`
    );
    for (const payload of pendingCallerAudio) {
      openaiWs.send(
        JSON.stringify({ type: "input_audio_buffer.append", audio: payload })
      );
    }
    pendingCallerAudio.length = 0;
  }

  // --- Messages coming from OpenAI (the AI's audio + transcripts) ---
  let firstAudioDeltaLogged = false;
  openaiWs.addEventListener("message", (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    switch (data.type) {
      case "response.output_audio.delta":
        if (!firstAudioDeltaLogged) {
          firstAudioDeltaLogged = true;
          console.log(
            `First audio delta from OpenAI — streamSid=${streamSid}, twilioWs.readyState=${twilioWs.readyState}`
          );
        }
        // Forward the AI's audio chunk back to the caller via Twilio.
        if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(
            JSON.stringify({
              event: "media",
              streamSid,
              media: { payload: data.delta },
            })
          );
          // Note what's playing, for barge-in.
          if (data.item_id !== playingItemId) {
            playingItemId = data.item_id;
            playingStartTs = latestMediaTimestamp;
            playingSentMs = 0;
          }
          // base64 → μ-law bytes (×3/4); 8kHz μ-law is 8 bytes per ms.
          playingSentMs += (data.delta.length * 3) / 32;
        }
        break;

      case "input_audio_buffer.speech_started":
        // Someone's actually talking — stop the dead-air countdown, and
        // forget any earlier stretch of quiet.
        clearTimeout(silenceTimer);
        nudgedForSilence = false;
        callerSpeaking = true;
        interruptPlayback();
        break;

      case "input_audio_buffer.speech_stopped":
        callerSpeaking = false;
        break;

      case "response.output_audio_transcript.done":
        transcriptLines.push(`Assistant: ${data.transcript}`);
        break;

      case "conversation.item.input_audio_transcription.completed":
        if (data.transcript?.trim()) transcriptLines.push(`Caller: ${data.transcript}`);
        break;

      // The model invoking end_call. Both of these events carry the call —
      // which one lands first depends on how the response was produced, so
      // handle either and let requestHangup() de-duplicate.
      case "response.function_call_arguments.done":
      case "response.output_item.done": {
        const toolName =
          data.name ||
          (data.item?.type === "function_call" ? data.item.name : null);
        // Ignored once a hang-up is under way (e.g. the dead-air goodbye).
        if (toolName === "end_call" && !hangupRequested) {
          endCallId = data.call_id || data.item?.call_id;
          requestHangup();
        }
        break;
      }

      // Response complete — every audio chunk of it has been forwarded to
      // Twilio, so if a hang-up is pending this is the moment to schedule it.
      case "response.done":
        if (endCallId) {
          sayGoodbye(); // that turn's response.done arms the hang-up
          break;
        }
        armHangup();
        // The caller's turn starts once this reply has finished playing.
        markTurnEnd();
        break;

      case "error":
        console.error("OpenAI Realtime error:", JSON.stringify(data));
        break;

      case "session.updated":
        // The session is configured — make the AI speak first rather than
        // waiting silently for the caller to talk. Without this, the model
        // only responds once VAD hears the caller finish speaking, so a
        // caller who waits for a greeting hears nothing at all.
        //
        // The greeting text is repeated here as a per-response instruction
        // so the opening line is verbatim every call, instead of whatever
        // the model improvises from the session prompt that particular time.
        if (greetingSent) break;
        greetingSent = true;
        console.log("OpenAI session configured, triggering greeting");
        openaiWs.send(
          JSON.stringify({
            type: "response.create",
            response: {
              instructions:
                `${VOICE_STYLE} Greet the caller by saying exactly this, ` +
                `word for word, then stop and listen:\n\n"${greetingFor(env)}"`,
            },
          })
        );
        break;
    }
  });

  twilioWs.addEventListener("close", finishCall);
  openaiWs.addEventListener("close", finishCall);
}

async function sendTranscriptEmail(transcript, callerNumber, durationSec, env) {
  if (!env.RESEND_API_KEY || !env.NOTIFY_EMAIL) {
    console.error("Missing RESEND_API_KEY or NOTIFY_EMAIL — skipping email");
    return;
  }

  const minutes = Math.floor(durationSec / 60);
  const seconds = durationSec % 60;

  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.FROM_EMAIL || "AI Assistant <onboarding@resend.dev>",
        to: env.NOTIFY_EMAIL,
        subject: `Call transcript — ${callerNumber} (${minutes}m ${seconds}s)`,
        text: transcript,
      }),
    });

    if (!resp.ok) {
      console.error("Resend API error:", resp.status, await resp.text());
    }
  } catch (err) {
    console.error("Failed to send transcript email:", err);
  }
}

// --- Proving requests come from Twilio ---
// Twilio signs each webhook with the account's Auth Token, which only Twilio
// and this Worker know: a base64 HMAC-SHA1 of the full URL followed by every
// POST parameter, sorted by name, as name+value.
// https://www.twilio.com/docs/usage/security#validating-requests
async function isFromTwilio(request, formData, env) {
  if (!env.TWILIO_AUTH_TOKEN) {
    console.error("TWILIO_AUTH_TOKEN is not set — rejecting every call");
    return false;
  }
  const signature = request.headers.get("X-Twilio-Signature");
  if (!signature) return false;
  const params = [...formData.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => name + value)
    .join("");
  return verifyHmac(env, "SHA-1", signature, request.url + params);
}

// The media stream's token: an HMAC of the call's SID and the time it was
// issued, so it only works for that call, and only for a minute.
async function streamToken(env, callSid, issued) {
  const key = await hmacKey(env, "SHA-256");
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${callSid}.${issued}`)
  );
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function isValidStream(env, start) {
  const { token, issued } = start.customParameters || {};
  if (!token || !env.TWILIO_AUTH_TOKEN) return false;
  // Written as !(… <= …) so a missing or garbled time (NaN) fails too.
  if (!(Math.abs(Date.now() - Number(issued)) <= 60000)) return false;
  return verifyHmac(env, "SHA-256", token, `${start.callSid}.${issued}`);
}

function hmacKey(env, hash) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.TWILIO_AUTH_TOKEN),
    { name: "HMAC", hash },
    false,
    ["sign", "verify"]
  );
}

// Checks a base64 HMAC in constant time; false for anything malformed.
async function verifyHmac(env, hash, base64Sig, message) {
  try {
    const sig = Uint8Array.from(atob(base64Sig), (c) => c.charCodeAt(0));
    const key = await hmacKey(env, hash);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      sig,
      new TextEncoder().encode(message)
    );
  } catch (_) {
    return false;
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
