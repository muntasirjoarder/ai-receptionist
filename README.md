# AI Receptionist

A phone number that answers when you can't. It greets the caller in a natural
voice, takes a message, and emails you the transcript when the call ends.
Forward your mobile's missed calls to it, and every caller gets a person-like
receptionist instead of voicemail.

It runs as a single Cloudflare Worker, so there is no server to keep running
and nothing runs on your own computer once it is deployed. A typical
two-minute call costs about 15–20 US cents, plus a few dollars a month for
the phone number.

For a step-by-step guide written for non-coders, including how to forward your
mobile's missed calls to it, see
[Free AI receptionist you can copy: open-source setup guide](https://muntasirjoarder.net/blog/free-ai-receptionist-setup/).
For the story behind it, see
[How I built an AI receptionist](https://muntasirjoarder.net/blog/build-ai-receptionist/).

- **Twilio** owns the phone number and carries the audio.
- **Cloudflare Workers** runs the code in this repo, passing audio between
  Twilio and OpenAI.
- **OpenAI Realtime** listens and speaks.
- **Resend** emails you the transcript.

## What you need

- Node 22 or newer
- A Cloudflare account
- An OpenAI account with billing enabled
- A Twilio account and a voice-capable phone number
- A Resend account

## Setup

You'll need your OpenAI and Resend API keys, plus your Twilio Account SID,
Auth Token and phone number, ready to paste.

### 1. Get your own copy

Click **Use this template** at the top of this page to make your own copy,
then clone it. Or download it with **Code → Download ZIP**.

```bash
git clone https://github.com/<your-username>/<your-copy>.git
cd <your-copy>
npm install
```

### 2. Run the setup

```bash
npm run setup
```

It asks for your names, how the assistant should refer to you, your country's
emergency number and your keys, then does the rest:

1. saves your answers in `wrangler.toml`
2. puts the Worker online with `wrangler deploy`, opening your browser to log
   in to Cloudflare the first time
3. stores your keys in Cloudflare with `wrangler secret put`. They go straight
   from the terminal to Cloudflare and are never written to a file.
4. points your Twilio number at the Worker

When it finishes, call your Twilio number. You should hear the assistant greet
you, and get an email once you hang up. It's safe to run again: press Enter to
keep any value.

### Make it yours

You don't need to touch the code. Two files hold everything you're likely to
change:

| File | What's in it |
| --- | --- |
| `wrangler.toml`, under `[vars]` | The assistant's name, your name, the exact greeting, your country's emergency number, and the voice |
| `src/prompt.md` | How the assistant behaves on a call, in plain English |

The greeting is the one place that says how the assistant refers to you
("his", "her", "their"). The prompt uses your name instead.

In `src/prompt.md`, words like `{{OWNER_NAME}}` are filled in from
`wrangler.toml`, and notes between `<!--` and `-->` are for you: the assistant
never sees them. One of those notes shows how to add your own rule for a kind
of caller.

After any change, check it and put it online:

```bash
npm run check
npm run deploy
```

### Setting it up by hand instead

If you'd rather not use `npm run setup`, these are the same steps.

1. Edit `wrangler.toml` as described above, then run `npm run check`.
2. Put the Worker online. Wrangler prints its URL; keep it for step 4.

   ```bash
   npx wrangler login
   npm run deploy
   ```

3. Set the four secrets. Each command asks for the value.

   ```bash
   npx wrangler secret put OPENAI_API_KEY
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put NOTIFY_EMAIL
   npx wrangler secret put TWILIO_AUTH_TOKEN
   ```

   `NOTIFY_EMAIL` is the address transcripts are sent to. With Resend's shared
   sender, it must be the email address your Resend account uses.
   `TWILIO_AUTH_TOKEN` is on your Twilio Console's home page, under Account
   Info. The Worker uses it to check that each call really comes from Twilio,
   and turns away every call until it's set.

4. In the Twilio Console, open your phone number. Under Voice Configuration,
   set **A call comes in** to **Webhook**, with the URL
   `https://<your-worker-url>/incoming-call` and **HTTP POST**. Save the
   configuration.

## Checking your work

```bash
npm run check    # checks the code, wrangler.toml and the prompt, changing nothing live
npm run tail     # streams live logs from the deployed Worker while you make a test call
```

`npm run tail` is the fastest way to see what happened on a call. Logs only
reach it because of the `[observability]` block in `wrangler.toml`; without
that block the logs are silently discarded.

## Notes

- The assistant tells callers it is an AI if they ask, by design.
- It won't give out anything about you beyond what the greeting says: not your
  schedule, email or phone number.
- Calls are capped at three minutes by `MAX_CALL_SECONDS`, independent of
  anything the conversation is doing.
- If the line goes quiet, the assistant asks once whether anyone's there,
  then says goodbye and hangs up, rather than holding the line open.
- Call audio is not recorded. Only the text transcript is emailed.
- Recording-consent law differs by country. Check your own before changing
  that.

## Licence

MIT. See [LICENSE](LICENSE).
