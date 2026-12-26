# AI Receptionist

A phone number that answers when you can't. It greets the caller in a natural
voice, takes a message, and emails you the transcript when the call ends.
Forward your mobile's missed calls to it, and every caller gets a person-like
receptionist instead of voicemail.

It runs as a single Cloudflare Worker, so there is no server to keep running
and nothing runs on your own computer once it is deployed. A typical
two-minute call costs about 15–20 US cents, plus a few dollars a month for
the phone number.

For the full story and a step-by-step setup guide, including how to forward
your mobile's missed calls to it, see
[How I built an AI receptionist, and how to build your own](https://muntasirjoarder.net/blog/build-ai-receptionist/).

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

### 1. Get your own copy

Click **Use this template** at the top of this page to make your own copy,
then clone it. Or download it with **Code → Download ZIP**.

```bash
git clone https://github.com/<your-username>/<your-copy>.git
cd <your-copy>
npm install
```

### 2. Make it yours

You don't need to touch the code. Two files hold everything you're likely to
change:

| File | What's in it |
| --- | --- |
| `wrangler.toml`, under `[vars]` | The assistant's name, your name, the exact greeting, your country's emergency number, and the voice |
| `src/prompt.md` | How the assistant behaves on a call, in plain English |

In `wrangler.toml`, change `ASSISTANT_NAME`, `OWNER_NAME` and
`EMERGENCY_NUMBER`, then rewrite `GREETING` in your own words. The greeting is
the one place to say how the assistant should refer to you ("his", "her",
"their"). The prompt uses your name instead.

`src/prompt.md` works as it is. Words like `{{OWNER_NAME}}` are filled in from
`wrangler.toml`, and notes between `<!--` and `-->` are for you: the assistant
never sees them. If recruiters don't call you, delete the section marked
"Optional: recruiter calls".

Then check your edits:

```bash
npm run check
```

### 3. Deploy

```bash
npx wrangler login
npm run deploy
```

Wrangler prints the Worker's URL. Keep it: step 5 needs it.

### 4. Set the four secrets

Run these one at a time. Each command asks for the value, which Cloudflare
stores. It's never written to a file in this repo.

```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put NOTIFY_EMAIL
npx wrangler secret put TWILIO_AUTH_TOKEN
```

`NOTIFY_EMAIL` is the address transcripts are sent to. With Resend's shared
sender, it must be the email address your Resend account uses. The two API
keys come from the API keys page of each service. `TWILIO_AUTH_TOKEN` is on
your Twilio Console's home page, under Account Info. The Worker uses it to
check that each call really comes from Twilio, and turns away every call until
it's set.

### 5. Point your phone number at it

In the Twilio Console, open the phone number you bought. Under Voice
Configuration, set **A call comes in** to **Webhook**, with this URL and
**HTTP POST**:

```
https://<your-worker-url>/incoming-call
```

Save the configuration, then call the number. You should hear the assistant
greet you, and get an email once you hang up.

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
