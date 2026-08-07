#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function parseArgs(argv) {
  const sepIdx = argv.indexOf("--");
  if (sepIdx === -1) {
    console.error('fyuz: missing "--" separator before the child command');
    process.exit(1);
  }

  const fyuzArgs = argv.slice(0, sepIdx);
  const childArgv = argv.slice(sepIdx + 1);
  if (childArgv.length === 0) {
    console.error('fyuz: no child command given after "--"');
    process.exit(1);
  }

  let cap = null;
  for (let i = 0; i < fyuzArgs.length; i++) {
    if (fyuzArgs[i] === "--cap") {
      cap = Number(fyuzArgs[i + 1]);
      i++;
    }
  }
  if (cap === null || Number.isNaN(cap) || cap <= 0) {
    console.error("fyuz: --cap <float> is required, e.g. --cap 5.00");
    process.exit(1);
  }

  return { cap, childCmd: childArgv[0], childArgs: childArgv.slice(1) };
}

function generateSessionId() {
  return Math.random().toString(36).slice(2, 8);
}

function readStateSafe(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

function main() {
  const { cap, childCmd, childArgs } = parseArgs(process.argv.slice(2));
  const session = generateSessionId();
  const statePath = path.join(os.tmpdir(), `fyuz-${session}.json`);
  const hookPath = path.join(__dirname, "..", "lib", "hook.cjs");

  fs.writeFileSync(statePath, JSON.stringify({ cap, spent: 0, calls: [] }));

  const existingNodeOptions = process.env.NODE_OPTIONS || "";
  const nodeOptions = `${existingNodeOptions} --require ${hookPath}`.trim();

  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    FYUZ_SESSION: session,
    FYUZ_STATE: statePath,
  };

  const child = spawn(childCmd, childArgs, { stdio: "inherit", env });

  function renderProgress() {
    const state = readStateSafe(statePath);
    if (!state) return;
    const spent = state.spent || 0;
    const reserved = state.reserved ? Object.values(state.reserved).reduce((a, b) => a + b, 0) : 0;
    const inFlight = spent + reserved;
    const calls = state.calls ? state.calls.length : 0;
    process.stderr.write(
      `\r\x1b[K` +
        `fyuz [${session}] $${inFlight.toFixed(4)} / $${cap.toFixed(2)} spent (${calls} call${calls === 1 ? "" : "s"})`
    );
  }

  const interval = process.stderr.isTTY ? setInterval(renderProgress, 250) : null;

  function cleanup() {
    if (interval) clearInterval(interval);
    try {
      fs.unlinkSync(statePath);
    } catch {}
    try {
      fs.unlinkSync(`${statePath}.tmp`);
    } catch {}
  }

  child.on("exit", (code, signal) => {
    const state = readStateSafe(statePath);
    process.stderr.write("\n");
    if (state) {
      const spent = state.spent || 0;
      let summary = `fyuz: session ${session} done — $${spent.toFixed(4)} spent across ${state.calls.length} call(s)`;
      if (state.blocked) summary += " (blocked: cap reached)";
      process.stderr.write(`${summary}\n`);
    }
    cleanup();
    process.exit(code !== null ? code : 1);
  });

  child.on("error", (err) => {
    console.error(`fyuz: failed to start child process: ${err.message}`);
    cleanup();
    process.exit(1);
  });
}

main();
