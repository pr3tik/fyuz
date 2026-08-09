const fs = require("fs");
const raw = fs.readFileSync(".env", "utf8").replace(/^\uFEFF/, "");
const m = raw.match(/GROQ_API_KEY\s*=\s*(.+)/);
if (!m) { console.error("GROQ_API_KEY not found in .env"); process.exit(1); }
const key = m[1].trim();

fetch("https://api.groq.com/openai/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
  body: JSON.stringify({
    model: "openai/gpt-oss-120b",
    max_tokens: 200,
    messages: [{ role: "user", content: "Write two sentences about fuses." }]
  })
})
  .then(r => r.json())
  .then(d => {
    if (!d.usage) { console.error("no usage in response:", JSON.stringify(d)); return; }
    const u = d.usage;
    const cost = (u.prompt_tokens * 0.15 + u.completion_tokens * 0.60) / 1000000;
    console.log("");
    console.log("  prompt_tokens     :", u.prompt_tokens);
    console.log("  completion_tokens :", u.completion_tokens);
    console.log("  hand-calculated   : $" + cost.toFixed(6));
    console.log("");
  });
