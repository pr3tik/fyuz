const fs = require("node:fs");
const path = require("node:path");
const { loadEnvFile } = require("../lib/loadEnv.cjs");

loadEnvFile(path.join(__dirname, "..", ".env"));

const GROQ_API_KEY = process.env.GROQ_API_KEY;
if (!GROQ_API_KEY) {
  console.error("real.cjs: GROQ_API_KEY not set (expected in a gitignored .env at the repo root)");
  process.exit(1);
}

// Hand-transcribed from Groq's published rates, independently of
// lib/pricing.json — the point of this test is to catch a mismatch between
// the two, not to compare pricing.json against itself.
const MODEL = "openai/gpt-oss-120b";
const INPUT_RATE_PER_MILLION = 0.15;
const OUTPUT_RATE_PER_MILLION = 0.60;
const CALL_COUNT = 25;

function handCalcCost(promptTokens, completionTokens) {
  return (promptTokens / 1e6) * INPUT_RATE_PER_MILLION + (completionTokens / 1e6) * OUTPUT_RATE_PER_MILLION;
}

function isBurnixBlock(status, json) {
  return status === 400 && json && json.type === "error" && typeof json.message === "string" && json.message.includes("request blocked");
}

async function makeCall(i) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 500,
      messages: [
        {
          role: "user",
          content: `Write a detailed 400-word short story about a lighthouse keeper. Do not stop early. (call ${i})`,
        },
      ],
    }),
  });

  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }

  if (isBurnixBlock(res.status, json)) {
    console.log(`call ${i}: blocked by burnix (cap reached)`);
    return { i, outcome: "blocked-by-burnix" };
  }

  if (res.status === 429) {
    console.log(`call ${i}: 429 rate-limited by Groq`);
    return { i, outcome: "rate-limited", reachedNetwork: true };
  }

  if (!res.ok) {
    console.log(`call ${i}: unexpected status ${res.status} — ${JSON.stringify(json)}`);
    return { i, outcome: "error", reachedNetwork: true };
  }

  const usage = json?.usage ?? null;
  if (!usage) {
    console.log(`call ${i}: ok but no usage in response — ${JSON.stringify(json)}`);
    return { i, outcome: "ok-no-usage", reachedNetwork: true };
  }

  const expectedCost = handCalcCost(usage.prompt_tokens, usage.completion_tokens);
  console.log(
    `call ${i}: ok, usage={prompt:${usage.prompt_tokens},completion:${usage.completion_tokens}} hand-calc cost=$${expectedCost.toFixed(8)}`
  );
  return {
    i,
    outcome: "ok",
    reachedNetwork: true,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    expectedCost,
  };
}

async function main() {
  const results = [];
  for (let i = 1; i <= CALL_COUNT; i++) {
    try {
      results.push(await makeCall(i));
    } catch (err) {
      console.log(`call ${i}: threw — ${err.message}`);
      results.push({ i, outcome: "threw" });
    }
  }

  const state = JSON.parse(fs.readFileSync(process.env.BURNIX_STATE, "utf8"));

  console.log("\n=== verification ===");

  // 1. The cap holds.
  const capHolds = state.spent <= state.cap + 1e-9;
  console.log(
    `cap holds: ${capHolds ? "PASS" : "FAIL"} (spent $${state.spent.toFixed(8)} vs cap $${state.cap})`
  );

  // 2. Recorded cost matches hand-calculated cost from published rates.
  const networkCalls = results.filter((r) => r.reachedNetwork);
  let costMismatch = false;
  if (networkCalls.length !== state.calls.length) {
    costMismatch = true;
    console.log(
      `cost matches hand-calc: FAIL (network call count ${networkCalls.length} != recorded call count ${state.calls.length})`
    );
  } else {
    for (let k = 0; k < networkCalls.length; k++) {
      const local = networkCalls[k];
      const recorded = state.calls[k];
      if (local.outcome === "ok") {
        const diff = Math.abs((recorded.cost ?? NaN) - local.expectedCost);
        if (!(diff < 1e-9)) {
          costMismatch = true;
          console.log(
            `  call ${local.i}: MISMATCH recorded cost=${recorded.cost} hand-calc=${local.expectedCost}`
          );
        }
      } else if (recorded.cost !== null) {
        // rate-limited / errored calls should never have been charged.
        costMismatch = true;
        console.log(`  call ${local.i}: MISMATCH expected null cost (outcome=${local.outcome}), got ${recorded.cost}`);
      }
    }
    console.log(`cost matches hand-calc: ${costMismatch ? "FAIL" : "PASS"}`);
  }

  // 3. 429s release their reservation instead of leaking it.
  const rateLimited = results.filter((r) => r.outcome === "rate-limited");
  const leaked = Object.keys(state.reserved || {}).length;
  const noLeak = leaked === 0;
  console.log(
    `429s release reservations, none leaked: ${noLeak ? "PASS" : "FAIL"} (${rateLimited.length} rate-limited calls, ${leaked} reservation(s) still open at end)`
  );

  const succeeded = results.filter((r) => r.outcome === "ok").length;
  const blocked = results.filter((r) => r.outcome === "blocked-by-burnix").length;
  console.log(
    `\n${succeeded} ok, ${rateLimited.length} rate-limited, ${blocked} blocked-by-burnix, out of ${CALL_COUNT}`
  );
}

main();
