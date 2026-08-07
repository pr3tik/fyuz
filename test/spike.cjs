const fs = require("node:fs");
const path = require("node:path");
const Anthropic = require("@anthropic-ai/sdk");
const pkg = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "node_modules", "@anthropic-ai", "sdk", "package.json"),
    "utf8"
  )
);

const original = globalThis.fetch;
let nonStreamingIntercepted = false;
let streamingIntercepted = false;
let currentMode = null;

globalThis.fetch = function patchedFetch(url, init) {
  const urlStr = typeof url === "string" ? url : url?.url ?? String(url);
  console.log(`[fetch wrapper] fired for: ${urlStr}`);
  if (currentMode === "non-streaming") nonStreamingIntercepted = true;
  if (currentMode === "streaming") streamingIntercepted = true;
  return original(url, init);
};

async function main() {
  const client = new Anthropic({
    baseURL: "http://localhost:8787",
    apiKey: "sk-ant-test",
  });

  currentMode = "non-streaming";
  const nonStreamResult = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
  });
  console.log("non-streaming response:", JSON.stringify(nonStreamResult.usage));

  currentMode = "streaming";
  const stream = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  for await (const event of stream) {
    if (event.type === "message_delta") {
      console.log("streaming usage:", JSON.stringify(event.usage));
    }
  }

  console.log("\n=== RESULTS ===");
  console.log(`Non-streaming intercepted: ${nonStreamingIntercepted ? "yes" : "no"}`);
  console.log(`Streaming intercepted: ${streamingIntercepted ? "yes" : "no"}`);
  console.log(`@anthropic-ai/sdk version: ${pkg.version}`);
}

main().catch((err) => {
  console.error("spike failed:", err);
  process.exit(1);
});
