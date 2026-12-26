// npm run setup
//
// Asks a few questions, then does the rest of the setup for you:
//   1. saves your names, greeting and emergency number in wrangler.toml
//   2. puts the Worker online with `wrangler deploy`
//   3. stores your API keys in Cloudflare with `wrangler secret put`
//   4. points your Twilio number at the Worker
//
// Your keys go straight from this window to Cloudflare and Twilio. They are
// never written to a file. Safe to run again: press Enter to keep a value.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOML_PATH = join(ROOT, "wrangler.toml");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const PRONOUNS = {
  1: { label: "he / his", his: "his", him: "him" },
  2: { label: "she / her", his: "her", him: "her" },
  3: { label: "they / their", his: "their", him: "them" },
};
const greetingFor = ({ his, him }) =>
  `Hi, sorry, {{OWNER_NAME}} can't get to the phone right now. I'm {{ASSISTANT_NAME}}, ${his} AI receptionist. Please tell me your message and I'll pass it on to ${him}.`;

// ---------- asking questions ----------

let lineReader = null; // used when input is piped rather than typed

async function ask(question, { fallback = "", secret = false } = {}) {
  const hint = fallback && !secret ? ` [${fallback}]` : "";
  process.stdout.write(`  ${question}${hint}: `);
  const answer = process.stdin.isTTY
    ? await readTyped(secret)
    : await readPiped();
  return answer.trim() || fallback;
}

// Reads one line from the keyboard, showing * instead of a secret's characters.
function readTyped(secret) {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      // Drop arrow keys and other escape sequences; they'd end up in the answer.
      for (const ch of chunk.replace(/\u001b\[[0-9;?]*[A-Za-z~]/g, "")) {
        if (ch === "\u0003") {
          process.stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        } else if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(text);
        } else if (ch === "\u007f" || ch === "\b") {
          if (text) {
            text = text.slice(0, -1);
            process.stdout.write("\b \b");
          }
        } else if (ch >= " ") {
          text += ch;
          process.stdout.write(secret ? "*" : ch);
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

async function readPiped() {
  lineReader ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const { value = "" } = await lineReader.next();
  process.stdout.write("\n");
  return value;
}

async function askUntil(question, isValid, problem, options) {
  for (;;) {
    const answer = await ask(question, options);
    if (isValid(answer)) return answer;
    console.log(`  ${problem}`);
  }
}

// ---------- wrangler.toml ----------

function readVar(toml, key) {
  const match = toml.match(new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m"));
  return match ? match[1].replace(/\\(["\\])/g, "$1") : "";
}

function writeVar(toml, key, value) {
  const quoted = `"${value.replace(/[\r\n]+/g, " ").replace(/(["\\])/g, "\\$1")}"`;
  const line = new RegExp(`^(${key}\\s*=\\s*)"(?:[^"\\\\]|\\\\.)*"`, "m");
  if (line.test(toml)) return toml.replace(line, (_, start) => start + quoted);
  return toml.replace(/^\[vars\][^\n]*\n/m, (header) => `${header}${key} = ${quoted}\n`);
}

// ---------- running wrangler ----------

function wrangler(args, options = {}) {
  const result = spawnSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    stdio: "inherit",
    ...options,
  });
  return result.status === 0;
}

function stop(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

// ---------- the steps ----------

async function aboutYou() {
  console.log("\nStage 1 of 4: About you\n");
  let toml = readFileSync(TOML_PATH, "utf8");

  const assistant = await ask("What should your receptionist be called?", {
    fallback: readVar(toml, "ASSISTANT_NAME"),
  });
  const owner = await ask("What's your first name? Callers will hear it", {
    fallback: readVar(toml, "OWNER_NAME"),
  });

  const current = readVar(toml, "GREETING");
  const standard = Object.entries(PRONOUNS).find(([, p]) => greetingFor(p) === current);
  if (current && !standard) {
    console.log("  You've written your own greeting, so I'll leave it as it is.");
  } else {
    console.log("  How should it refer to you?");
    for (const [key, p] of Object.entries(PRONOUNS)) console.log(`    ${key}. ${p.label}`);
    const choice = await askUntil("Type 1, 2 or 3", (a) => Object.hasOwn(PRONOUNS, a), "Please type 1, 2 or 3.", {
      fallback: standard ? standard[0] : "1",
    });
    toml = writeVar(toml, "GREETING", greetingFor(PRONOUNS[choice]));
  }

  console.log(
    "  Which emergency number should it tell people to call? Write it the way it\n" +
      "  should be said: for example 911, 999, 112, or triple zero (000)."
  );
  const emergency = await ask("Emergency number", {
    fallback: readVar(toml, "EMERGENCY_NUMBER"),
  });

  toml = writeVar(toml, "ASSISTANT_NAME", assistant);
  toml = writeVar(toml, "OWNER_NAME", owner);
  toml = writeVar(toml, "EMERGENCY_NUMBER", emergency);
  writeFileSync(TOML_PATH, toml);
  console.log("  Saved in wrangler.toml.");
}

function putOnline() {
  console.log("\nStage 2 of 4: Put your Worker online\n");
  console.log(
    "  If this is your first time, Wrangler opens your browser so you can log in\n" +
      "  to Cloudflare. Click Allow, then come back to this window.\n"
  );
  const outputFile = join(tmpdir(), `ai-receptionist-deploy-${process.pid}.json`);
  const ok = wrangler(["deploy"], {
    env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: outputFile },
  });
  if (!ok) stop("The deploy didn't finish. Read the message above, fix it, and run npm run setup again.");

  let targets = [];
  if (existsSync(outputFile)) {
    for (const line of readFileSync(outputFile, "utf8").split("\n")) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "deploy" && entry.targets?.length) targets = entry.targets;
      } catch {}
    }
    rmSync(outputFile, { force: true });
  }
  return targets.find((t) => t.includes(".workers.dev")) || targets[0] || null;
}

async function storeKeys() {
  console.log("\nStage 3 of 4: Store your keys in Cloudflare\n");
  console.log(
    "  Paste each key and press Enter. You'll see * instead of the key. If you're\n" +
      "  running this again, press Enter on its own to keep the key already stored.\n"
  );

  for (;;) {
    const key = await ask("OpenAI API key", { secret: true });
    if (!key) break;
    const check = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${key}` },
    }).catch(() => null);
    if (check?.status === 401) {
      console.log("  OpenAI didn't accept that key. Check you copied all of it, and try again.");
      continue;
    }
    if (!wrangler(["secret", "put", "OPENAI_API_KEY"], { input: key, stdio: ["pipe", "inherit", "inherit"] }))
      stop("Couldn't store the OpenAI key. Read the message above, then run npm run setup again.");
    break;
  }

  const resendKey = await ask("Resend API key", { secret: true });
  if (resendKey && !wrangler(["secret", "put", "RESEND_API_KEY"], { input: resendKey, stdio: ["pipe", "inherit", "inherit"] }))
    stop("Couldn't store the Resend key. Read the message above, then run npm run setup again.");

  console.log("  Transcripts are emailed to this address. With Resend's free sender, it must be the email you signed up to Resend with.");
  const email = await askUntil("Email address for transcripts", (a) => a === "" || /^\S+@\S+\.\S+$/.test(a), "That doesn't look like an email address.");
  if (email && !wrangler(["secret", "put", "NOTIFY_EMAIL"], { input: email, stdio: ["pipe", "inherit", "inherit"] }))
    stop("Couldn't store the email address. Read the message above, then run npm run setup again.");
}

async function connectTwilio(workerUrl) {
  console.log("\nStage 4 of 4: Point your Twilio number at the Worker\n");
  console.log(
    "  Your Account SID and Auth Token are on the home page of the Twilio Console,\n" +
      "  under Account Info. Press Enter on its own to skip this stage.\n"
  );

  for (;;) {
    const sid = await ask("Twilio Account SID");
    if (!sid) {
      console.log("  Skipped. Your Twilio settings haven't changed.");
      return false;
    }
    const token = await ask("Twilio Auth Token", { secret: true });
    const number = (await askUntil(
      "Your Twilio phone number, starting with + and the country code",
      (a) => /^\+\d{6,15}$/.test(a.replace(/[\s()-]/g, "")),
      "Write it like +61700000000: a plus sign, the country code, then the number."
    )).replace(/[\s()-]/g, "");

    const api = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers`;
    const auth = { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` };
    const found = await fetch(`${api}.json?PhoneNumber=${encodeURIComponent(number)}`, { headers: auth }).catch(() => null);
    if (!found) stop("Couldn't reach Twilio. Check your internet connection and run npm run setup again.");
    if (found.status === 401 || found.status === 404) {
      console.log("  Twilio didn't accept that Account SID and Auth Token. Check both and try again.\n");
      continue;
    }
    if (!found.ok) stop(`Twilio returned an error (${found.status}). Run npm run setup again in a minute.`);
    const phone = (await found.json()).incoming_phone_numbers?.[0];
    if (!phone) {
      console.log(`  ${number} isn't a number in this Twilio account. Check it in the Twilio Console under Phone Numbers.\n`);
      continue;
    }

    if (!wrangler(["secret", "put", "TWILIO_AUTH_TOKEN"], { input: token, stdio: ["pipe", "inherit", "inherit"] }))
      stop("Couldn't store the Twilio Auth Token. Read the message above, then run npm run setup again.");

    const voiceUrl = `${workerUrl.replace(/\/$/, "")}/incoming-call`;
    const updated = await fetch(`${api}/${phone.sid}.json`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ VoiceUrl: voiceUrl, VoiceMethod: "POST" }),
    }).catch(() => null);
    if (!updated?.ok) stop("Twilio didn't save the change. Set the webhook by hand: see 'Setting it up by hand instead' in the README.");

    console.log(`  Done. Calls to ${number} now go to ${voiceUrl}`);
    if (phone.voice_application_sid || phone.trunk_sid)
      console.log(
        "  Warning: this number is also linked to a TwiML App or a SIP trunk, and Twilio\n" +
          "  uses that instead. Remove the link in the Twilio Console, under the number's\n" +
          "  Voice Configuration."
      );
    return true;
  }
}

// ---------- main ----------

if (Number(process.versions.node.split(".")[0]) < 22)
  stop(`This needs Node.js 22 or newer. You have ${process.version}. Install the LTS version from nodejs.org.`);
if (!existsSync(WRANGLER)) stop("Run npm install first, then npm run setup again.");

console.log("Set up your AI receptionist. Press Ctrl+C at any time to stop.");
await aboutYou();
let workerUrl = putOnline();
if (!workerUrl) {
  workerUrl = await askUntil(
    "Paste your Worker's address from above, the one ending in .workers.dev",
    (a) => a.startsWith("https://"),
    "It should start with https://"
  );
}
console.log(`\n  Your Worker's address: ${workerUrl}`);
await storeKeys();
const connected = await connectTwilio(workerUrl);

console.log("\nAll done.\n");
console.log(
  connected
    ? "  Call your Twilio number to test it. To watch the call as it happens, run\n  npm run tail in a second terminal first.\n"
    : `  If your Twilio number isn't pointed at the Worker yet, set its webhook to\n  ${workerUrl}/incoming-call (HTTP POST), or run npm run setup again and fill in stage 4.\n`
);
process.exit(0);
