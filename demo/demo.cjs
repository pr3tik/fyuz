"use strict";

const path = require("node:path");
const { loadEnvFile } = require("../lib/loadEnv.cjs");

loadEnvFile(path.join(__dirname, "..", ".env"));

const GROQ_API_KEY = process.env.GROQ_API_KEY;
if (!GROQ_API_KEY) {
  // Nothing of our own gets printed, even here — burnix's own header/summary
  // already ran. A silent, prompt exit is the least surprising failure mode
  // for a demo script meant to run unattended during a screen recording.
  process.exit(1);
}

const MODEL = "openai/gpt-oss-120b";
// gpt-oss-120b's internal reasoning-token usage for a short/trivial prompt
// varies wildly and unpredictably (measured 60-300+ tokens for the same
// prompt across calls) — useless for tuning a repeatable cap-crossing
// point. A prompt with real required output (a fixed-length list) instead
// reliably fills max_tokens every call: measured 8/8 calls at exactly 300
// completion tokens, ~1.0-1.1s each. That real latency exceeds the 700ms
// pace target, so successful calls are latency-bound rather than
// sleep-bound (~1.1s cadence) — CALL_COUNT is set from that measured
// number so the total run still lands at ~12-15s and the cap trips with a
// couple of calls to spare at the end.
const CALL_COUNT = 12;
const PACE_MS = 700;
const MAX_TOKENS = 300;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeCall(i) {
  try {
    await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        messages: [
          {
            role: "user",
            content: `List 8 ocean animals, one per line, each with a 10-word description. (call ${i})`,
          },
        ],
      }),
    });
  } catch {
    // Silent on purpose — blocked responses, network errors, whatever
    // happens here produces no output of its own. All visible output is
    // burnix's live display, watched during the recording.
  }
}

// Normalize to a ~700ms cadence between call starts regardless of whether
// a given call was a real network round trip or an instant local block —
// otherwise the pace visibly speeds up the moment burnix starts blocking.
async function main() {
  for (let i = 1; i <= CALL_COUNT; i++) {
    const start = Date.now();
    await makeCall(i);
    const elapsed = Date.now() - start;
    const remaining = PACE_MS - elapsed;
    if (remaining > 0) await sleep(remaining);
  }
}

main();
