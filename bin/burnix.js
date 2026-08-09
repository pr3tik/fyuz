#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HISTORY_DIR = path.join(os.homedir(), ".burnix");
const HISTORY_PATH = path.join(HISTORY_DIR, "history.jsonl");

const VALUE_FLAGS = new Set(["--cap"]);
const BOOLEAN_FLAGS = new Set(["--watch"]);

function usageError(message) {
  console.error(message);
  process.exit(1);
}

function noCommandError() {
  console.error(`burnix: no command to run

  Usage:  burnix --cap 5.00 -- npm run agent
          burnix --watch -- npm run agent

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
      if (VALUE_FLAGS.has(token)) {
        i += 2;
        continue;
      }
      if (BOOLEAN_FLAGS.has(token)) {
        i += 1;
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
  let watch = false;
  for (let i = 0; i < burnixArgs.length; i++) {
    const token = burnixArgs[i];
    if (token === "--cap") {
      cap = Number(burnixArgs[i + 1]);
      i++;
      continue;
    }
    if (token === "--watch") {
      watch = true;
      continue;
    }
    usageError(`burnix: unknown flag "${token}"`);
  }

  if (watch && cap !== null) {
    usageError("burnix: --watch and --cap are mutually exclusive — use --watch to observe, or --cap to enforce");
  }

  if (!watch && (cap === null || Number.isNaN(cap) || cap <= 0)) {
    usageError("burnix: --cap <float> is required, e.g. --cap 5.00 (or pass --watch to observe without a cap)");
  }

  if (childArgv.length === 0) {
    noCommandError();
  }

  return { cap, watch, childCmd: childArgv[0], childArgs: childArgv.slice(1) };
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

// --- display ---

const COLORS = { green: "\x1b[32m", amber: "\x1b[33m", red: "\x1b[31m", reset: "\x1b[0m" };

// FORCE_COLOR is the widely-recognized convention (chalk, supports-color,
// etc.) for "emit color even though stdout/stderr isn't a real TTY" — used
// here by demo/capture.cjs, which pipes our stderr to build the demo GIF
// and needs the ANSI codes preserved to color the bar.
function colorEnabled() {
  return (!!process.stderr.isTTY || process.env.FORCE_COLOR === "1") && !process.env.NO_COLOR;
}

function colorize(text, color) {
  return colorEnabled() ? `${COLORS[color]}${text}${COLORS.reset}` : text;
}

// Two segments: settled spend (solid █) then reserved/in-flight cost
// (medium-shade ▒, reading as a lighter tint of the same color without
// needing 24-bit terminal color support) — otherwise a cap-triggered
// block looks like it fired below 100%, since the block is based on
// spent+reserved but settled spend alone can land well under the cap.
function renderBar(settledPct, combinedPct, width = 10) {
  const clampedSettled = Math.max(0, Math.min(100, settledPct));
  const clampedCombined = Math.max(0, Math.min(100, combinedPct));
  const settledCells = Math.round((clampedSettled / 100) * width);
  const combinedCells = Math.max(settledCells, Math.round((clampedCombined / 100) * width));
  const reservedCells = combinedCells - settledCells;
  const emptyCells = width - combinedCells;
  return "█".repeat(settledCells) + "▒".repeat(reservedCells) + "░".repeat(emptyCells);
}

function barColorName(pct) {
  if (pct >= 100) return "red";
  if (pct >= 80) return "amber";
  return "green";
}

function formatMoney(amount, highPrecision) {
  return `$${(amount || 0).toFixed(highPrecision ? 6 : 4)}`;
}

function groupByModel(calls) {
  const groups = {};
  for (const call of calls) {
    const key = call.model || "unknown";
    if (!groups[key]) groups[key] = { calls: 0, cost: 0 };
    groups[key].calls += 1;
    if (call.cost !== null) groups[key].cost += call.cost;
  }
  return groups;
}

function renderBlock(state, cap, watch) {
  const spent = state.spent || 0;
  const reserved = state.reserved ? Object.values(state.reserved).reduce((a, b) => a + b, 0) : 0;
  const inFlight = spent + reserved;
  const highPrecision = inFlight > 0 && inFlight < 0.01;

  const groups = groupByModel(state.calls || []);
  const entries = Object.entries(groups);

  const lines = entries.map(([model, g], idx) => {
    const branch = idx === entries.length - 1 ? "└─" : "├─";
    return `  ${branch} ${model.padEnd(22)} ${String(g.calls).padStart(3)} calls   ${formatMoney(g.cost, highPrecision)}`;
  });

  // The headline number is settled spend, never inflated by pessimistic
  // reservations — those show up only as the bar's shaded segment and this
  // suffix, not folded into the dollar figure or the percentage.
  const inFlightSuffix = reserved > 0 ? ` (+${formatMoney(reserved, highPrecision)} in flight)` : "";

  if (watch) {
    lines.push(`     total ${formatMoney(spent, highPrecision)}${inFlightSuffix}  (watch mode, no cap)`);
  } else {
    const pct = cap > 0 ? (spent / cap) * 100 : 0;
    const combinedPct = cap > 0 ? ((spent + reserved) / cap) * 100 : 0;
    const bar = colorize(renderBar(pct, combinedPct), barColorName(combinedPct));
    lines.push(
      `     total ${formatMoney(spent, highPrecision)} / ${formatMoney(cap, cap < 0.01)}  ${bar}  ${Math.round(pct)}%${inFlightSuffix}`
    );
  }

  return lines.join("\n");
}

// --- history ---

function appendHistory(record) {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  fs.appendFileSync(HISTORY_PATH, `${JSON.stringify(record)}\n`);
}

function readHistory() {
  let raw;
  try {
    raw = fs.readFileSync(HISTORY_PATH, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function parseDurationMs(str) {
  const m = /^(\d+)([smhd])$/.exec(str || "");
  if (!m) return null;
  const unitMs = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return Number(m[1]) * unitMs[m[2]];
}

function runLogCommand(argv) {
  let sinceMs = null;
  let byModel = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--since") {
      const ms = parseDurationMs(argv[i + 1]);
      if (ms === null) {
        usageError(`burnix log: invalid --since value "${argv[i + 1]}" (expected e.g. 24h, 7d, 30d)`);
      }
      sinceMs = ms;
      i++;
      continue;
    }
    if (token === "--by-model") {
      byModel = true;
      continue;
    }
    usageError(`burnix log: unknown flag "${token}"`);
  }

  let sessions = readHistory();
  if (sinceMs !== null) {
    const cutoff = Date.now() - sinceMs;
    sessions = sessions.filter((s) => {
      const t = Date.parse(s.ended || s.started);
      return !Number.isNaN(t) && t >= cutoff;
    });
  }

  if (sessions.length === 0) {
    console.log("burnix log: no matching sessions");
    return;
  }

  if (byModel) {
    const agg = {};
    for (const s of sessions) {
      for (const [model, g] of Object.entries(s.byModel || {})) {
        if (!agg[model]) agg[model] = { calls: 0, cost: 0 };
        agg[model].calls += g.calls;
        agg[model].cost += g.cost;
      }
    }
    console.log(`${sessions.length} session(s):\n`);
    for (const [model, g] of Object.entries(agg)) {
      console.log(`  ${model.padEnd(24)} ${String(g.calls).padStart(6)} calls   $${g.cost.toFixed(4)}`);
    }
    return;
  }

  const recent = sessions.slice(-20).reverse();
  console.log(`${recent.length} of ${sessions.length} session(s):\n`);
  console.log(
    `  ${"session".padEnd(8)} ${"started".padEnd(20)} ${"cap".padStart(8)} ${"spent".padStart(10)} ${"calls".padStart(6)} ${"blocked".padStart(8)}`
  );
  for (const s of recent) {
    const capStr = s.cap == null ? "watch" : formatMoney(s.cap, s.cap < 0.01);
    console.log(
      `  ${String(s.session).padEnd(8)} ${String(s.started).slice(0, 19).padEnd(20)} ${capStr.padStart(8)} ${`$${(s.spent || 0).toFixed(4)}`.padStart(10)} ${String(s.calls).padStart(6)} ${String(s.blocked || 0).padStart(8)}`
    );
  }
}

// --- launcher ---

function main() {
  const argv = process.argv.slice(2);

  if (argv[0] === "log") {
    runLogCommand(argv.slice(1));
    return;
  }

  const { cap, watch, childCmd, childArgs } = parseArgs(argv);
  const session = generateSessionId();
  const startedAt = new Date().toISOString();
  const statePath = path.join(os.tmpdir(), `burnix-${session}.json`);
  const hookPath = path.join(__dirname, "..", "lib", "hook.cjs");

  fs.writeFileSync(statePath, JSON.stringify({ cap, spent: 0, calls: [], blocked: 0 }));

  const existingNodeOptions = process.env.NODE_OPTIONS || "";
  const nodeOptions = `${existingNodeOptions} --require ${hookPath}`.trim();

  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    BURNIX_SESSION: session,
    BURNIX_STATE: statePath,
    BURNIX_WATCH: watch ? "1" : "",
  };

  const headerLine = watch
    ? `burnix  session ${session}  watch mode (no cap)`
    : `burnix  session ${session}  cap ${formatMoney(cap, cap < 0.01)}`;
  process.stderr.write(`${headerLine}\n`);

  const child = spawn(childCmd, childArgs, { stdio: "inherit", env });

  // The child's stdio is inherited — it writes straight to the real
  // terminal, and we have no way to know when. An overwriting `\r`-repaint
  // block only stays clean against our OWN redraws; the moment the child
  // writes between two of our ticks, its text lands mid-block because our
  // last write never ended in `\n`. Printing a complete, newline-terminated
  // block only when the numbers actually change can't be corrupted that way
  // — every writer's output stays on its own lines, at the cost of a true
  // single-panel live redraw (the per-model tree scrolls as a fresh block
  // each time it changes, rather than repainting in place).
  let lastRendered = null;

  function renderProgress() {
    const state = readStateSafe(statePath);
    if (!state) return;
    const block = renderBlock(state, cap, watch);
    if (block === lastRendered) return;
    lastRendered = block;
    process.stderr.write(`${block}\n`);
  }

  // BURNIX_FORCE_LIVE is the same kind of escape hatch as FORCE_COLOR above
  // — demo/capture.cjs pipes stderr (not a TTY), but still needs the live
  // block redrawing to capture the climbing spend for the demo GIF.
  const liveEnabled = process.stderr.isTTY || process.env.BURNIX_FORCE_LIVE === "1";
  const interval = liveEnabled ? setInterval(renderProgress, 250) : null;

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
      const highPrecision = spent > 0 && spent < 0.01;
      const blockedCount = state.blocked || 0;
      const callCount = state.calls ? state.calls.length : 0;

      let summary = watch
        ? `burnix: session ${session} done (watch mode) — ${formatMoney(spent, highPrecision)} spent across ${callCount} call(s)`
        : `burnix: session ${session} done — ${formatMoney(spent, highPrecision)} spent across ${callCount} call(s)`;
      if (!watch && blockedCount > 0) summary += ` (${blockedCount} blocked: cap reached)`;
      process.stderr.write(`${summary}\n`);

      appendHistory({
        session,
        started: startedAt,
        ended: new Date().toISOString(),
        cap: watch ? null : cap,
        spent,
        blocked: blockedCount,
        calls: callCount,
        byModel: groupByModel(state.calls || []),
      });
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
