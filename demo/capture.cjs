"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const OUT_PATH = path.join(__dirname, "frames.jsonl");

// Splits arriving chunks on newlines, buffering any trailing partial line
// across chunk boundaries. ANSI escape codes are left untouched — the
// renderer parses them for color, so stripping them here would lose that.
function makeLineSplitter(onLine) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      onLine(buffer.slice(0, idx).replace(/\r$/, ""));
      buffer = buffer.slice(idx + 1);
    }
  };
}

function main() {
  const startedAt = Date.now();
  const frames = [];

  function record(line) {
    frames.push({ t: Date.now() - startedAt, line });
  }

  const onStdout = makeLineSplitter(record);
  const onStderr = makeLineSplitter(record);

  const burnixPath = path.join(__dirname, "..", "bin", "burnix.js");
  const demoPath = path.join(__dirname, "demo.cjs");

  const child = spawn("node", [burnixPath, "--cap", "0.002", "--", "node", demoPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      // burnix gates its live redraw and color on process.stderr.isTTY,
      // which is false once we pipe it — these two env vars are the
      // escape hatch bin/burnix.js exposes for exactly this case.
      FORCE_COLOR: "1",
      BURNIX_FORCE_LIVE: "1",
    },
  });

  child.stdout.on("data", onStdout);
  child.stderr.on("data", onStderr);

  child.on("close", () => {
    const out = frames.map((f) => JSON.stringify(f)).join("\n") + "\n";
    fs.writeFileSync(OUT_PATH, out);
    console.log(`demo/capture.cjs: wrote ${frames.length} frame(s) to ${OUT_PATH}`);
  });

  child.on("error", (err) => {
    console.error(`demo/capture.cjs: failed to spawn: ${err.message}`);
    process.exit(1);
  });
}

main();
