#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const KNOWN_FLAGS_WITH_VALUE = new Set(["--cap"]);

function usageError(message) {
  console.error(message);
  process.exit(1);
}

function noCommandError() {
  console.error(`burnix: no command to run

  Usage:  burnix --cap 5.00 -- npm run agent

  On PowerShell, quote the separator:
          burnix --cap 5.00 "--" npm run agent
`);
  process.exit(1);
}

function parseArgs(argv) {
  const sepIdx = argv.indexOf("--");
  let burnixArgs;
  let childArgv;

  if (sepIdx !== -1) {
    burnixArgs = argv.slice(0, sepIdx);
    childArgv = argv.slice(sepIdx + 1);
  } else {
    // PowerShell swallows a bare `--` as its own end-of-parameters marker,
    // so the CLI never sees it. Fall back to scanning past known flags and
    // treating the first remaining token as the start of the child command.
    let i = 0;
    while (i < argv.length) {
      const token = argv[i];
      if (KNOWN_FLAGS_WITH_VALUE.has(token)) {
        i += 2;
        continue;
      }
      if (token.startsWith("--")) {
        usageError(`burnix: unknown flag "${token}"`);
      }
      break;
    }
    burnixArgs = argv.slice(0, i);
    childArgv = argv.slice(i);
  }

  let cap = null;
  for (let i = 0; i < burnixArgs.length; i++) {
    const token = burnixArgs[i];
    if (token === "--cap") {
      cap = Number(burnixArgs[i + 1]);
      i++;
      continue;
    }
    usageError(`burnix: unknown flag "${token}"`);
  }

  if (cap === null || Number.isNaN(cap) || cap <= 0) {
    usageError("burnix: --cap <float> is required, e.g. --cap 5.00");
  }

  if (childArgv.length === 0) {
    noCommandError();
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
  const statePath = path.join(os.tmpdir(), `burnix-${session}.json`);
  const hookPath = path.join(__dirname, "..", "lib", "hook.cjs");

  fs.writeFileSync(statePath, JSON.stringify({ cap, spent: 0, calls: [] }));

  const existingNodeOptions = process.env.NODE_OPTIONS || "";
  const nodeOptions = `${existingNodeOptions} --require ${hookPath}`.trim();

  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    BURNIX_SESSION: session,
    BURNIX_STATE: statePath,
  };

  const child = spawn(childCmd, childArgs, { stdio: "inherit", env });

  // The child's stdio is inherited — it writes straight to the real
  // terminal, and we have no way to know when. An overwriting `\r`-repaint
  // line only stays clean against our OWN redraws; the moment the child
  // writes between two of our ticks, its text lands mid-line because our
  // last write never ended in `\n`. Printing a complete, newline-terminated
  // line only when the numbers actually change can't be corrupted that way
  // — every writer's output stays on its own line, at the cost of losing
  // the single-line spinner.
  let lastRendered = null;

  function renderProgress() {
    const state = readStateSafe(statePath);
    if (!state) return;
    const spent = state.spent || 0;
    const reserved = state.reserved ? Object.values(state.reserved).reduce((a, b) => a + b, 0) : 0;
    const inFlight = spent + reserved;
    const calls = state.calls ? state.calls.length : 0;
    const line = `burnix [${session}] $${inFlight.toFixed(4)} / $${cap.toFixed(2)} spent (${calls} call${calls === 1 ? "" : "s"})`;
    if (line === lastRendered) return;
    lastRendered = line;
    process.stderr.write(`${line}\n`);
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
    if (state) {
      const spent = state.spent || 0;
      let summary = `burnix: session ${session} done — $${spent.toFixed(4)} spent across ${state.calls.length} call(s)`;
      if (state.blocked) summary += " (blocked: cap reached)";
      process.stderr.write(`${summary}\n`);
    }
    cleanup();
    process.exit(code !== null ? code : 1);
  });

  child.on("error", (err) => {
    console.error(`burnix: failed to start child process: ${err.message}`);
    cleanup();
    process.exit(1);
  });
}

main();
