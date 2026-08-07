const Anthropic = require("@anthropic-ai/sdk");

async function main() {
  const client = new Anthropic({
    baseURL: "http://localhost:8787",
    apiKey: "sk-ant-test",
  });

  for (let i = 1; i <= 10; i++) {
    console.log(`call ${i}: sending...`);
    const res = await client.messages.create(
      {
        model: "claude-sonnet-4-6",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
      },
      {
        headers: {
          "x-mock-input-tokens": "2000",
          "x-mock-output-tokens": "2000",
        },
      }
    );
    console.log(`call ${i}: ok, usage=${JSON.stringify(res.usage)}`);
  }

  console.log("all 10 calls completed");
}

main();
