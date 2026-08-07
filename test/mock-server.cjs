const http = require("node:http");

const DEFAULT_INPUT_TOKENS = 1000;
const DEFAULT_OUTPUT_TOKENS = 500;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function sendNonStreaming(res, inputTokens, outputTokens) {
  const body = {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendStreaming(res, inputTokens, outputTokens) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const write = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  write("message_start", {
    type: "message_start",
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [],
      stop_reason: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });

  write("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });

  write("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "ok" },
  });

  write("content_block_stop", { type: "content_block_stop", index: 0 });

  write("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: outputTokens },
  });

  write("message_stop", { type: "message_stop" });

  res.end();
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/v1/messages") {
    const raw = await readBody(req);
    let parsed = {};
    try {
      parsed = JSON.parse(raw || "{}");
    } catch {
      parsed = {};
    }

    const inputTokens = req.headers["x-mock-input-tokens"]
      ? Number(req.headers["x-mock-input-tokens"])
      : DEFAULT_INPUT_TOKENS;
    const outputTokens = req.headers["x-mock-output-tokens"]
      ? Number(req.headers["x-mock-output-tokens"])
      : DEFAULT_OUTPUT_TOKENS;

    if (parsed.stream) {
      sendStreaming(res, inputTokens, outputTokens);
    } else {
      sendNonStreaming(res, inputTokens, outputTokens);
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(8787, () => {
  console.log("mock-server listening on http://localhost:8787");
});

module.exports = server;
