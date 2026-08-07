const Anthropic = require("@anthropic-ai/sdk").default;
const client = new Anthropic({ apiKey: "sk-ant-test", baseURL: "http://localhost:8787" });

const one = (i) =>
  client.messages
    .create({ model: "claude-sonnet-4-6", max_tokens: 500, messages: [{ role: "user", content: "hi" }] })
    .then(() => console.log(`call ${i}: ok`))
    .catch((e) => console.log(`call ${i}: ${e.message}`));

Promise.all(Array.from({ length: 20 }, (_, i) => one(i + 1)))
  .then(() => console.log("all settled"));
