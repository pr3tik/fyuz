"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
const { GIFEncoder, quantize, applyPalette } = require("gifenc");

const FRAMES_PATH = path.join(__dirname, "frames.jsonl");
const OUT_PATH = path.join(__dirname, "demo.gif");
const MAX_BYTES = 5 * 1024 * 1024;

GlobalFonts.registerFromPath(path.join(__dirname, "fonts", "JetBrainsMono-Regular.ttf"), "JetBrains Mono");
GlobalFonts.registerFromPath(path.join(__dirname, "fonts", "JetBrainsMono-Medium.ttf"), "JetBrains Mono Medium");

// SF Mono/SF Pro are Apple-licensed and never bundled — checked at runtime
// and used only if this machine happens to have them installed. Neither
// will be found on Windows/CI; Segoe UI/Arial are practical fallbacks
// beyond what the brief specifies, since Inter/Helvetica Neue won't be
// present here either and the title bar needs *some* sans-serif.
function resolveFont(candidates, fallback) {
  const families = new Set(GlobalFonts.families.map((f) => f.family));
  for (const name of candidates) {
    if (families.has(name)) return name;
  }
  return fallback;
}
const BODY_FONT = resolveFont(["SF Mono"], "JetBrains Mono");
const TITLE_FONT = resolveFont(["SF Pro Text", "SF Pro Display", "Inter", "Helvetica Neue", "Segoe UI", "Arial"], "JetBrains Mono Medium");

// --- palette (macOS Terminal "Basic" dark, desaturated) -----------------

const PALETTE = {
  windowBody: "#1C1C1B",
  titlebarFill: "#2C2C2A",
  text: "#CFCFC9",
  promptDollar: "#5DCAA5",
  commandText: "#EDEDE7",
  dim: "#75756F",
  treeGlyph: "#54544F",
  barFilledGreen: "#8FBF52",
  barFilledAmber: "#E09B28",
  barEmpty: "#333331",
  blocked: "#E88B8B",
  cursor: "#CFCFC9",
};

const TRAFFIC_LIGHTS = [
  { x: 20, fill: "#FF5F57", ring: "#E0443E" },
  { x: 40, fill: "#FEBC2E", ring: "#DEA123" },
  { x: 60, fill: "#28C840", ring: "#1AAB29" },
];

// --- timing constants -----------------------------------------------------

const TYPE_MS_BASE = 28;
const TYPE_MS_JITTER = 12;
const TYPE_PAUSE_AFTER_SPACE = 120;
const HOLD_MS = 3000;
const CURSOR_CYCLE_MS = 1000;
const VALUE_TWEEN_MS = 400;
const COLOR_TWEEN_MS = 300;
const LINE_ENTRY_MS = 180;
const LINE_ENTRY_STAGGER_MS = 40;
const LINE_ENTRY_TRANSLATE_PX = 6;
const CAP_STILLNESS_MS = 250;
const CAP_FADE_IN_MS = 200;
const CAP_PULSE_MS = 500;
const CAP_MOMENT_TOTAL_MS = CAP_STILLNESS_MS + CAP_FADE_IN_MS + CAP_PULSE_MS;

const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

let COMMAND_TEXT = "$ burnix --cap 0.002 -- node demo/demo.cjs";

// ============================================================================
// Parsing captured lines into a world-state model
// ============================================================================
// The captured transcript is burnix's literal terminal output (re-printed
// blocks, per the earlier append-only design). Rather than replay those
// lines verbatim, they're parsed back into semantic events — per-model
// calls/cost, total spent/cap/pct, one-time messages — so every animatable
// quantity can be tweened continuously instead of snapping frame to frame.

function stripAnsi(line) {
  return line.replace(/\x1b\[\d+m/g, "");
}

function parseCapturedLine(rawLine) {
  const plain = stripAnsi(rawLine);
  let m;

  if ((m = /^burnix\s+session\s+(\S+)\s+cap\s+\$([\d.]+)/.exec(plain))) {
    return { type: "header", session: m[1], cap: Number(m[2]) };
  }
  if ((m = /^burnix\s+session\s+(\S+)\s+watch mode/.exec(plain))) {
    return { type: "header", session: m[1], cap: null };
  }
  if ((m = /^\s*[├└]─\s+(\S+)\s+(\d+)\s+calls\s+\$([\d.]+)/.exec(plain))) {
    return { type: "model", model: m[1], calls: Number(m[2]), cost: Number(m[3]) };
  }
  if (
    (m = /^\s*total\s+\$([\d.]+)\s*\/\s*\$([\d.]+).*?(\d+)%(?:\s*\(\+\$([\d.]+) in flight\))?/.exec(plain))
  ) {
    return { type: "total", spent: Number(m[1]), cap: Number(m[2]), pct: Number(m[3]), reserved: m[4] ? Number(m[4]) : 0 };
  }
  if ((m = /^\s*total\s+\$([\d.]+)(?:\s*\(\+\$([\d.]+) in flight\))?\s+\(watch/.exec(plain))) {
    return { type: "total", spent: Number(m[1]), cap: null, pct: null, reserved: m[2] ? Number(m[2]) : 0 };
  }
  if (/^burnix: cap of \$[\d.]+ reached/.test(plain)) {
    return { type: "blocked-message", text: plain };
  }
  if (/^burnix: session \S+ done/.test(plain)) {
    return { type: "done-message", text: plain };
  }
  return { type: "unknown", text: plain };
}

// --- tween plan machinery -------------------------------------------------
// Each keyframe update starts a fresh `duration`-long ease from wherever
// the value currently sits (which may itself be mid-tween) toward the new
// target. This is precomputed once per quantity as a list of {t, start,
// target} segments, then evaluated per frame — the eased value always
// trails the true value slightly, which is the intended "alive" feel.

function buildTweenPlan(keyframes, duration, initialValue) {
  const plan = [];
  let prev = null;
  for (const kf of keyframes) {
    let start;
    if (!prev) start = initialValue;
    else {
      const elapsed = kf.t - prev.t;
      start = elapsed >= duration ? prev.target : prev.start + (prev.target - prev.start) * easeOutCubic(elapsed / duration);
    }
    const seg = { t: kf.t, start, target: kf.value };
    plan.push(seg);
    prev = seg;
  }
  return plan;
}

function evalTweenPlan(plan, now, duration, initialValue) {
  let active = null;
  for (const seg of plan) {
    if (seg.t <= now) active = seg;
    else break;
  }
  if (!active) return initialValue;
  const elapsed = now - active.t;
  if (elapsed >= duration) return active.target;
  return active.start + (active.target - active.start) * easeOutCubic(elapsed / duration);
}

function barColorName(pct) {
  if (pct >= 100) return "red";
  if (pct >= 80) return "amber";
  return "green";
}

const COLOR_RGB = {
  green: hexToRgb(PALETTE.barFilledGreen),
  amber: hexToRgb(PALETTE.barFilledAmber),
  red: hexToRgb(PALETTE.blocked),
};

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToCss([r, g, b], alpha = 1) {
  return alpha === 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha})`;
}

function lerpRgb(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

// ============================================================================
// World builder — turns the flat captured-line list into everything the
// renderer needs: per-model tween plans, a total tween plan, a color tween
// plan, and a list of one-time "event lines" with their entry timing.
// ============================================================================

function buildWorld(captured) {
  // Group by capture timestamp — lines written in the same burnix write()
  // call share a timestamp, and are what "arrives together" for staggering.
  const batches = new Map();
  for (const f of captured) {
    const events = batches.get(f.t) || [];
    events.push(parseCapturedLine(f.line));
    batches.set(f.t, events);
  }
  const times = [...batches.keys()].sort((a, b) => a - b);

  const modelOrder = [];
  const modelKeyframes = new Map(); // model -> [{t, calls, cost}]
  const totalKeyframes = []; // [{t, spent, cap, pct}]
  const eventLines = []; // one-time lines: {kind, t, text}
  let cap = null;
  let capReachedAt = null;

  // Real gaps between events can be shorter than the deliberate cap-moment
  // choreography (stillness + fade + pulse). Anything that would otherwise
  // land inside that window is deferred to right after it, so the pause
  // reads as a deliberate beat instead of being interrupted by the next
  // real update arriving 150ms later.
  function remap(t) {
    if (capReachedAt != null && t > capReachedAt && t < capReachedAt + CAP_MOMENT_TOTAL_MS) {
      return capReachedAt + CAP_MOMENT_TOTAL_MS;
    }
    return t;
  }

  for (const t of times) {
    for (const evt of batches.get(t)) {
      if (evt.type === "header") {
        cap = evt.cap;
        eventLines.push({ kind: "header", t: 0, text: null, session: evt.session, cap: evt.cap });
      } else if (evt.type === "model") {
        if (!modelKeyframes.has(evt.model)) {
          modelOrder.push(evt.model);
          modelKeyframes.set(evt.model, []);
        }
        modelKeyframes.get(evt.model).push({ t: remap(t), calls: evt.calls, cost: evt.cost });
      } else if (evt.type === "total") {
        totalKeyframes.push({ t: remap(t), spent: evt.spent, cap: evt.cap, pct: evt.pct, reserved: evt.reserved ?? 0 });
      } else if (evt.type === "blocked-message") {
        capReachedAt = t;
        eventLines.push({ kind: "blocked", t, text: evt.text });
      } else if (evt.type === "done-message") {
        eventLines.push({ kind: "done", t: remap(t), text: evt.text });
      }
    }
  }

  const modelCallsPlans = new Map();
  const modelCostPlans = new Map();
  for (const model of modelOrder) {
    const kfs = modelKeyframes.get(model);
    modelCallsPlans.set(
      model,
      buildTweenPlan(kfs.map((k) => ({ t: k.t, value: k.calls })), VALUE_TWEEN_MS, 0)
    );
    modelCostPlans.set(
      model,
      buildTweenPlan(kfs.map((k) => ({ t: k.t, value: k.cost })), VALUE_TWEEN_MS, 0)
    );
  }
  const totalSpentPlan = buildTweenPlan(
    totalKeyframes.map((k) => ({ t: k.t, value: k.spent })),
    VALUE_TWEEN_MS,
    0
  );
  const totalPctPlan = buildTweenPlan(
    totalKeyframes.map((k) => ({ t: k.t, value: k.pct ?? 0 })),
    VALUE_TWEEN_MS,
    0
  );
  const totalReservedPlan = buildTweenPlan(
    totalKeyframes.map((k) => ({ t: k.t, value: k.reserved ?? 0 })),
    VALUE_TWEEN_MS,
    0
  );

  // Color tween: only real state changes (green->amber->red) get a segment,
  // collapsing repeated same-color keyframes so color holds steady between
  // transitions instead of re-tweening toward the same target every update.
  // Keyed off combined (spent+reserved) percentage, matching the live CLI —
  // that's the figure that actually reflects proximity to the cap, since
  // settled-only pct can sit well under 100% even as a block fires.
  const colorKeyframes = [];
  let lastColorName = null;
  for (const k of totalKeyframes) {
    if (k.pct == null || k.cap == null) continue;
    const combinedPct = ((k.spent + (k.reserved ?? 0)) / k.cap) * 100;
    const name = barColorName(combinedPct);
    if (name !== lastColorName) {
      colorKeyframes.push({ t: k.t, value: name });
      lastColorName = name;
    }
  }
  const colorRgbPlan = buildTweenPlan(
    colorKeyframes.map((k) => ({ t: k.t, value: COLOR_RGB[k.value] })),
    COLOR_TWEEN_MS,
    COLOR_RGB.green
  );
  // buildTweenPlan lerps numbers, not tuples — rebuild with per-channel plans.
  const colorChannelPlans = [0, 1, 2].map((ch) =>
    buildTweenPlan(
      colorKeyframes.map((k) => ({ t: k.t, value: COLOR_RGB[k.value][ch] })),
      COLOR_TWEEN_MS,
      COLOR_RGB.green[ch]
    )
  );

  const lastCaptureT = Math.max(0, ...captured.map((f) => remap(f.t)));

  return {
    modelOrder,
    modelCallsPlans,
    modelCostPlans,
    totalSpentPlan,
    totalPctPlan,
    totalReservedPlan,
    colorChannelPlans,
    eventLines,
    cap,
    capReachedAt,
    lastCaptureT,
  };
}

function worldColorAt(world, tCapture) {
  const rgb = world.colorChannelPlans.map((plan) => evalTweenPlan(plan, tCapture, COLOR_TWEEN_MS, COLOR_RGB.green[0]));
  return rgb;
}

// ============================================================================
// Typing animation (jittered rhythm, not uniform)
// ============================================================================

function buildTypingSchedule(text) {
  let t = 0;
  const schedule = [];
  for (const ch of text) {
    schedule.push(t);
    t += TYPE_MS_BASE + (Math.random() * 2 - 1) * TYPE_MS_JITTER;
    if (ch === " ") t += TYPE_PAUSE_AFTER_SPACE;
  }
  const typingDuration = schedule.length ? schedule[schedule.length - 1] + TYPE_MS_BASE + 60 : 0;
  return { schedule, typingDuration };
}

// ============================================================================
// Layout
// ============================================================================

const SCALE = 2;

function computeLayout(finalW, finalH) {
  const renderW = finalW * SCALE;
  const renderH = finalH * SCALE;

  const inset = 56 * SCALE;
  const windowRadius = 11 * SCALE;
  const titlebarH = 28 * SCALE;
  const padX = 28 * SCALE;
  const padTop = 22 * SCALE;
  const fontSize = 13 * SCALE;
  const lineHeight = Math.round(fontSize * 1.55);
  const cursorW = 9 * SCALE;
  const cursorH = 16 * SCALE;

  const windowX = inset;
  const windowY = inset;
  const windowW = renderW - inset * 2;
  const windowH = renderH - inset * 2;

  const bodyX = windowX + padX;
  const bodyY = windowY + titlebarH + padTop;
  const bodyMaxY = windowY + windowH - padTop;
  const bodyH = bodyMaxY - bodyY;
  const maxVisibleLines = Math.max(1, Math.floor(bodyH / lineHeight));

  return {
    finalW,
    finalH,
    renderW,
    renderH,
    windowX,
    windowY,
    windowW,
    windowH,
    windowRadius,
    titlebarH,
    bodyX,
    bodyY,
    fontSize,
    lineHeight,
    cursorW,
    cursorH,
    maxVisibleLines,
  };
}

function squirclePath(ctx, x, y, w, h, r, n = 5) {
  const steps = 24;
  ctx.beginPath();
  function corner(cx, cy, startAngle) {
    for (let i = 0; i <= steps; i++) {
      const t = startAngle + (i / steps) * (Math.PI / 2);
      const c = Math.cos(t);
      const s = Math.sin(t);
      const px = Math.sign(c) * Math.pow(Math.abs(c), 2 / n);
      const py = Math.sign(s) * Math.pow(Math.abs(s), 2 / n);
      ctx.lineTo(cx + px * r, cy + py * r);
    }
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  corner(x + w - r, y + r, -Math.PI / 2);
  ctx.lineTo(x + w, y + h - r);
  corner(x + w - r, y + h - r, 0);
  ctx.lineTo(x + r, y + h);
  corner(x + r, y + h - r, Math.PI / 2);
  ctx.lineTo(x, y + r);
  corner(x + r, y + r, Math.PI);
  ctx.closePath();
}

// ============================================================================
// Drawing
// ============================================================================

function drawChrome(ctx, layout) {
  const { renderW, renderH, windowX, windowY, windowW, windowH, windowRadius, titlebarH } = layout;

  ctx.clearRect(0, 0, renderW, renderH);
  ctx.fillStyle = "#0F0F0E";
  ctx.fillRect(0, 0, renderW, renderH);

  // Two-layer shadow: ambient (large, soft) + contact (tight, close) — a
  // single soft shadow is the classic "this is CSS, not macOS" tell.
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.44)";
  ctx.shadowBlur = 70 * SCALE;
  ctx.shadowOffsetY = 28 * SCALE;
  squirclePath(ctx, windowX, windowY, windowW, windowH, windowRadius);
  ctx.fillStyle = PALETTE.windowBody;
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.30)";
  ctx.shadowBlur = 8 * SCALE;
  ctx.shadowOffsetY = 2 * SCALE;
  squirclePath(ctx, windowX, windowY, windowW, windowH, windowRadius);
  ctx.fillStyle = PALETTE.windowBody;
  ctx.fill();
  ctx.restore(); // shadow fully reset before anything else is drawn

  // Title bar fill, clipped to the window's own squircle so it can't spill
  // past the (rounded) bottom corners of a short window.
  ctx.save();
  squirclePath(ctx, windowX, windowY, windowW, windowH, windowRadius);
  ctx.clip();
  ctx.fillStyle = PALETTE.titlebarFill;
  ctx.fillRect(windowX, windowY, windowW, titlebarH);
  ctx.restore();

  // Top inner highlight — macOS windows catch light along the top edge.
  // Drawn as a stroke along the same squircle, inset by 1px, clipped to
  // just the titlebar band so only the top arc shows.
  ctx.save();
  ctx.beginPath();
  ctx.rect(windowX, windowY, windowW, titlebarH);
  ctx.clip();
  squirclePath(ctx, windowX + SCALE, windowY + SCALE, windowW - 2 * SCALE, windowH - 2 * SCALE, windowRadius);
  ctx.strokeStyle = "rgba(255,255,255,0.10)";
  ctx.lineWidth = 1 * SCALE;
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = "rgba(0,0,0,0.35)";
  ctx.lineWidth = 1 * SCALE;
  ctx.beginPath();
  ctx.moveTo(windowX, windowY + titlebarH);
  ctx.lineTo(windowX + windowW, windowY + titlebarH);
  ctx.stroke();

  // Traffic lights: fill + a slightly darker ring — flat stickers without it.
  const dotY = windowY + titlebarH / 2;
  const dotR = 6 * SCALE;
  for (const light of TRAFFIC_LIGHTS) {
    const cx = windowX + light.x * SCALE;
    ctx.beginPath();
    ctx.arc(cx, dotY, dotR, 0, Math.PI * 2);
    ctx.fillStyle = light.fill;
    ctx.fill();
    ctx.lineWidth = 0.5 * SCALE;
    ctx.strokeStyle = light.ring;
    ctx.stroke();
  }

  ctx.font = `500 ${13 * SCALE}px "${TITLE_FONT}"`;
  ctx.fillStyle = "rgba(255,255,255,0.55)";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("burnix — demo", windowX + windowW / 2, dotY + 1 * SCALE);
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
}

function drawTreeGlyph(ctx, x, y, cellWidth, fontSize, lineHeight, color, isLast) {
  const top = y - fontSize * 0.8;
  const bottom = top + lineHeight;
  const mid = top + lineHeight / 2;
  const cx = x + cellWidth / 2;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.08));
  ctx.beginPath();
  ctx.moveTo(cx, top);
  ctx.lineTo(cx, isLast ? mid : bottom);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, mid);
  ctx.lineTo(x + cellWidth * 2, mid);
  ctx.stroke();
  ctx.restore();
}

// Proportional filled-rect bar — smoother than eighth-block glyphs (true
// continuous width vs. 8 discrete steps), and matches the continuously
// eased percentage driving it. pulseBrightness multiplies the filled
// color's brightness for the cap-moment pulse; 1 = normal.
//
// Two segments, matching the live CLI: settledPct solid, then the gap up to
// combinedPct (spent+reserved) at ~45% opacity of the same color. A
// cap-triggered block is based on spent+reserved, so settled-only pct can
// land well under 100% even as it fires — the shaded segment is what makes
// that read as correct instead of as a bug.
function drawBar(ctx, x, y, widthPx, heightPx, settledPct, combinedPct, rgb, pulseBrightness = 1) {
  const settledClamped = Math.max(0, Math.min(100, settledPct));
  const combinedClamped = Math.max(settledClamped, Math.min(100, combinedPct));
  const settledW = (settledClamped / 100) * widthPx;
  const combinedW = (combinedClamped / 100) * widthPx;
  const reservedW = combinedW - settledW;

  ctx.fillStyle = PALETTE.barEmpty;
  ctx.fillRect(x, y, widthPx, heightPx);

  const bright = rgb.map((c) => Math.min(255, Math.round(c * pulseBrightness)));
  ctx.fillStyle = rgbToCss(bright);
  ctx.fillRect(x, y, settledW, heightPx);
  if (reservedW > 0) {
    ctx.fillStyle = rgbToCss(bright, 0.45);
    ctx.fillRect(x + settledW, y, reservedW, heightPx);
  }
}

// ============================================================================
// Frame assembly — for a given global time, computes every row's tweened
// values/opacity/offset and draws the frame.
// ============================================================================

function buildRows(world, tCapture, layout) {
  const rows = [];

  const headerEvt = world.eventLines.find((e) => e.kind === "header");
  if (headerEvt) {
    const capText = headerEvt.cap == null ? "watch mode (no cap)" : `cap $${headerEvt.cap.toFixed(headerEvt.cap < 0.01 ? 6 : 2)}`;
    rows.push({
      key: "header",
      entryAt: 0,
      draw: (ctx, x, y, opacity) => {
        ctx.globalAlpha = opacity;
        ctx.fillStyle = PALETTE.text;
        ctx.fillText(`burnix  session ${headerEvt.session}  ${capText}`, x, y);
        ctx.globalAlpha = 1;
      },
    });
  }

  const visibleModels = world.modelOrder.filter((m) => {
    const plan = world.modelCallsPlans.get(m);
    return plan.length && plan[0].t <= tCapture;
  });

  visibleModels.forEach((model, idx) => {
    const callsPlan = world.modelCallsPlans.get(model);
    const costPlan = world.modelCostPlans.get(model);
    const calls = Math.round(evalTweenPlan(callsPlan, tCapture, VALUE_TWEEN_MS, 0));
    const cost = evalTweenPlan(costPlan, tCapture, VALUE_TWEEN_MS, 0);
    const isLast = idx === visibleModels.length - 1;
    const hp = cost > 0 && cost < 0.01;
    rows.push({
      key: `model:${model}`,
      entryAt: callsPlan[0].t,
      draw: (ctx, x, y, opacity) => {
        ctx.globalAlpha = opacity;
        const cellWidth = ctx.measureText("a").width;
        drawTreeGlyph(ctx, x, y, cellWidth, layout.fontSize, layout.lineHeight, PALETTE.treeGlyph, isLast);
        ctx.fillStyle = PALETTE.text;
        const label = `${model.padEnd(22)} ${String(calls).padStart(3)} calls   $${cost.toFixed(hp ? 6 : 4)}`;
        ctx.fillText(label, x + cellWidth * 2, y);
        ctx.globalAlpha = 1;
      },
    });
  });

  const totalVisible = world.totalSpentPlan.length && world.totalSpentPlan[0].t <= tCapture;
  if (totalVisible) {
    const spent = evalTweenPlan(world.totalSpentPlan, tCapture, VALUE_TWEEN_MS, 0);
    const pct = evalTweenPlan(world.totalPctPlan, tCapture, VALUE_TWEEN_MS, 0);
    const reserved = evalTweenPlan(world.totalReservedPlan, tCapture, VALUE_TWEEN_MS, 0);
    const combinedPct = world.cap > 0 ? ((spent + reserved) / world.cap) * 100 : pct;
    const rgb = worldColorAt(world, tCapture);
    const hp = spent + reserved > 0 && spent + reserved < 0.01;

    // Cap-moment pulse: brightness dips to 80% at the midpoint and back,
    // once, only during the pulse window right after the block line fades in.
    let pulse = 1;
    if (world.capReachedAt != null) {
      const pulseStart = world.capReachedAt + CAP_STILLNESS_MS + CAP_FADE_IN_MS;
      const pt = tCapture - pulseStart;
      if (pt >= 0 && pt <= CAP_PULSE_MS) {
        pulse = 1 - 0.2 * Math.sin((Math.PI * pt) / CAP_PULSE_MS);
      }
    }

    rows.push({
      key: "total",
      entryAt: world.totalSpentPlan[0].t,
      draw: (ctx, x, y, opacity) => {
        ctx.globalAlpha = opacity;
        ctx.fillStyle = PALETTE.text;
        const prefix = `total $${spent.toFixed(hp ? 6 : 4)} / $${(world.cap ?? 0).toFixed(world.cap < 0.01 ? 6 : 2)}  `;
        ctx.fillText(prefix, x, y);
        const prefixW = ctx.measureText(prefix).width;
        const barW = 10 * ctx.measureText("a").width;
        drawBar(ctx, x + prefixW, y - layout.fontSize * 0.8, barW, layout.fontSize * 0.9, pct, combinedPct, rgb, pulse);
        const suffix = reserved > 0 ? `  ${Math.round(pct)}% (+$${reserved.toFixed(hp ? 6 : 4)} in flight)` : `  ${Math.round(pct)}%`;
        ctx.fillText(suffix, x + prefixW + barW, y);
        ctx.globalAlpha = 1;
      },
    });
  }

  for (const evt of world.eventLines) {
    if (evt.kind === "header") continue;
    let entryAt = evt.t;
    if (evt.kind === "blocked") entryAt = evt.t + CAP_STILLNESS_MS;
    if (entryAt > tCapture) continue;
    const color = evt.kind === "blocked" ? PALETTE.blocked : PALETTE.text;
    rows.push({
      key: `event:${evt.kind}:${evt.t}`,
      entryAt,
      entryDurationMs: evt.kind === "blocked" ? CAP_FADE_IN_MS : LINE_ENTRY_MS,
      draw: (ctx, x, y, opacity) => {
        ctx.globalAlpha = opacity;
        ctx.fillStyle = color;
        ctx.fillText(evt.text, x, y);
        ctx.globalAlpha = 1;
      },
    });
  }

  return rows;
}

function drawFrame(ctx, layout, world, tCapture, cursor) {
  drawChrome(ctx, layout);

  ctx.font = `${layout.fontSize}px "${BODY_FONT}"`;
  ctx.textBaseline = "alphabetic";

  const rows = buildRows(world, tCapture, layout);
  const visible = rows.slice(-layout.maxVisibleLines);

  let y = layout.bodyY + layout.fontSize;
  for (const row of visible) {
    const duration = row.entryDurationMs || LINE_ENTRY_MS;
    const elapsed = tCapture - row.entryAt;
    const entryT = Math.max(0, Math.min(1, elapsed / duration));
    const eased = easeOutCubic(entryT);
    const opacity = eased;
    const offsetY = (1 - eased) * LINE_ENTRY_TRANSLATE_PX * SCALE;
    ctx.save();
    ctx.translate(0, offsetY);
    row.draw(ctx, layout.bodyX, y, opacity);
    ctx.restore();
    y += layout.lineHeight;
  }

  if (cursor) {
    ctx.globalAlpha = cursor.opacity;
    ctx.fillStyle = PALETTE.cursor;
    ctx.fillRect(cursor.x, cursor.y - layout.cursorH + 3 * SCALE, layout.cursorW, layout.cursorH);
    ctx.globalAlpha = 1;
  }
}

function cursorFadeOpacity(t) {
  return (1 + Math.cos((2 * Math.PI * t) / CURSOR_CYCLE_MS)) / 2;
}

// ============================================================================
// Timeline + rendering
// ============================================================================

function loadCapturedFrames() {
  const raw = fs.readFileSync(FRAMES_PATH, "utf8");
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function renderFrames({ fps, finalW, finalH, typingDurationOverride }) {
  const captured = loadCapturedFrames();
  const world = buildWorld(captured);
  const { schedule, typingDuration: naturalTypingDuration } = buildTypingSchedule(COMMAND_TEXT);
  const typingDuration = typingDurationOverride ?? naturalTypingDuration;
  const typingScale = typingDurationOverride ? typingDurationOverride / naturalTypingDuration : 1;

  const totalDuration = typingDuration + world.lastCaptureT + HOLD_MS;
  const frameMs = 1000 / fps;
  const frameCount = Math.max(1, Math.ceil(totalDuration / frameMs));

  const layout = computeLayout(finalW, finalH);
  const renderCanvas = createCanvas(layout.renderW, layout.renderH);
  const renderCtx = renderCanvas.getContext("2d");
  const finalCanvas = createCanvas(layout.finalW, layout.finalH);
  const finalCtx = finalCanvas.getContext("2d");
  finalCtx.imageSmoothingEnabled = true;
  finalCtx.imageSmoothingQuality = "high";

  const rgbaFrames = [];
  for (let i = 0; i < frameCount; i++) {
    const tGlobal = i * frameMs;

    if (tGlobal < typingDuration) {
      const scaledT = tGlobal / typingScale;
      const charsShown = schedule.filter((s) => s <= scaledT).length;
      drawChrome(renderCtx, layout);
      renderCtx.font = `${layout.fontSize}px "${BODY_FONT}"`;
      renderCtx.textBaseline = "alphabetic";
      const y = layout.bodyY + layout.fontSize;
      const shown = COMMAND_TEXT.slice(0, charsShown);
      renderCtx.fillStyle = PALETTE.promptDollar;
      renderCtx.fillText(shown.slice(0, 1), layout.bodyX, y);
      const dollarW = renderCtx.measureText("$").width;
      renderCtx.fillStyle = PALETTE.commandText;
      renderCtx.fillText(shown.slice(1), layout.bodyX + dollarW, y);
      const textW = renderCtx.measureText(shown).width;
      const cursorOpacity = cursorFadeOpacity(tGlobal);
      renderCtx.globalAlpha = cursorOpacity;
      renderCtx.fillStyle = PALETTE.cursor;
      renderCtx.fillRect(layout.bodyX + textW, y - layout.cursorH + 3 * SCALE, layout.cursorW, layout.cursorH);
      renderCtx.globalAlpha = 1;
    } else {
      const tCapture = tGlobal - typingDuration;
      const holdElapsed = tCapture - world.lastCaptureT;
      let cursor = null;
      if (holdElapsed >= 0) {
        // Cursor sits one line below the last content row once everything
        // has finished arriving.
        const rows = buildRows(world, tCapture, layout);
        const visibleCount = Math.min(rows.length, layout.maxVisibleLines);
        const y = layout.bodyY + layout.fontSize + visibleCount * layout.lineHeight;
        cursor = { x: layout.bodyX, y, opacity: cursorFadeOpacity(holdElapsed) };
      }
      drawFrame(renderCtx, layout, world, tCapture, cursor);
    }

    finalCtx.clearRect(0, 0, layout.finalW, layout.finalH);
    finalCtx.drawImage(renderCanvas, 0, 0, layout.renderW, layout.renderH, 0, 0, layout.finalW, layout.finalH);
    const imageData = finalCtx.getImageData(0, 0, layout.finalW, layout.finalH);
    rgbaFrames.push({ data: imageData.data, w: layout.finalW, h: layout.finalH });
  }

  return { rgbaFrames, frameMs };
}

function encodeGif(rgbaFrames, frameMs, paletteSize) {
  const sampleCount = Math.min(10, rgbaFrames.length);
  const sampleIndices = new Set();
  for (let i = 0; i < sampleCount; i++) {
    sampleIndices.add(Math.floor((i / Math.max(1, sampleCount - 1)) * (rgbaFrames.length - 1)));
  }
  const samples = [...sampleIndices].map((i) => rgbaFrames[i].data);
  const totalLen = samples.reduce((a, s) => a + s.length, 0);
  const combined = new Uint8ClampedArray(totalLen);
  let offset = 0;
  for (const s of samples) {
    combined.set(s, offset);
    offset += s.length;
  }
  const palette = quantize(combined, paletteSize);

  const { w, h } = rgbaFrames[0];
  const gif = GIFEncoder();
  const delay = Math.round(frameMs);
  for (const frame of rgbaFrames) {
    const index = applyPalette(frame.data, palette);
    gif.writeFrame(index, w, h, { palette, delay, repeat: 0 });
  }
  gif.finish();
  return gif.bytes();
}

function main() {
  // Fallback ladder (this pass's spec): shrink canvas, then palette, then
  // trim the typing intro, then drop fps. 2x render scale and easing are
  // never removed — they're the point of this pass.
  const attempts = [
    { fps: 24, finalW: 1000, finalH: 600, paletteSize: 64, typingDurationOverride: null },
    { fps: 24, finalW: 900, finalH: 540, paletteSize: 64, typingDurationOverride: null },
    { fps: 24, finalW: 900, finalH: 540, paletteSize: 48, typingDurationOverride: null },
    { fps: 24, finalW: 900, finalH: 540, paletteSize: 48, typingDurationOverride: 1000 },
    { fps: 20, finalW: 900, finalH: 540, paletteSize: 48, typingDurationOverride: 1000 },
  ];

  let last = null;
  for (const attempt of attempts) {
    const { rgbaFrames, frameMs } = renderFrames(attempt);
    const bytes = encodeGif(rgbaFrames, frameMs, attempt.paletteSize);
    const mb = (bytes.length / 1024 / 1024).toFixed(2);
    console.log(
      `demo/render-gif.cjs: fps=${attempt.fps} ${attempt.finalW}x${attempt.finalH} palette=${attempt.paletteSize} typing=${attempt.typingDurationOverride ?? "natural"} frames=${rgbaFrames.length} -> ${mb} MB`
    );
    last = { bytes, frameCount: rgbaFrames.length };
    if (bytes.length <= MAX_BYTES) {
      fs.writeFileSync(OUT_PATH, bytes);
      console.log(`demo/render-gif.cjs: wrote ${OUT_PATH} (${mb} MB, ${rgbaFrames.length} frames)`);
      return;
    }
  }
  fs.writeFileSync(OUT_PATH, last.bytes);
  console.log(
    `demo/render-gif.cjs: still over 5 MB after the full fallback ladder — wrote the smallest attempt anyway (${last.frameCount} frames)`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  computeLayout,
  drawChrome,
  drawFrame,
  drawBar,
  drawTreeGlyph,
  squirclePath,
  loadCapturedFrames,
  parseCapturedLine,
  buildWorld,
  buildRows,
  worldColorAt,
  buildTypingSchedule,
  cursorFadeOpacity,
  createCanvas,
  PALETTE,
  TRAFFIC_LIGHTS,
  BODY_FONT,
  TITLE_FONT,
};
