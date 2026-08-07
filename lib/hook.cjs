"use strict";

const fs = require("node:fs");

const SESSION = process.env.FYUZ_SESSION;
const STATE_PATH = process.env.FYUZ_STATE;

const DEFAULT_MAX_TOKENS = 8192;

if (SESSION && STATE_PATH) {
  const pricing = require("./pricing.json");

  // FYUZ_EXTRA_HOSTS is test-only plumbing: lets test/consumer.cjs and
  // test/concurrent.cjs point the SDK at the local mock server and still
  // have the hook track it.
  const allowedHosts = new Set(["api.anthropic.com", "api.openai.com"]);
  if (process.env.FYUZ_EXTRA_HOSTS) {
    for (const host of process.env.FYUZ_EXTRA_HOSTS.split(",")) {
      const trimmed = host.trim();
      if (trimmed) allowedHosts.add(trimmed);
    }
  }

  let warnedMissingMaxTokens = false;

  function isTrackedHost(urlObj) {
    return allowedHosts.has(urlObj.host) || allowedHosts.has(urlObj.hostname);
  }

  function detectProvider(urlObj) {
    if (urlObj.hostname === "api.openai.com") return "openai";
    // api.anthropic.com and any FYUZ_EXTRA_HOSTS test double both speak the
    // Anthropic response shape (the mock server mimics Anthropic).
    return "anthropic";
  }

  // --- synchronous state I/O: no `await` may appear between a read and its
  // matching write anywhere reservations are touched, or the race this file
  // exists to close reopens itself. ---

  function readState() {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  }

  function writeState(state) {
    const tmpPath = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state));
    fs.renameSync(tmpPath, STATE_PATH);
  }

  function sumReserved(reserved) {
    return Object.values(reserved).reduce((a, b) => a + b, 0);
  }

  function recordBlocked() {
    const state = readState();
    state.blocked = true;
    writeState(state);
  }

  function generateReservationId() {
    return `r_${Math.random().toString(36).slice(2, 6)}`;
  }

  // Reserve-then-reconcile: add the reservation to state first, then check
  // whether the total tips over the cap. If it does, remove the reservation
  // and report blocked. This whole function is synchronous fs I/O only —
  // no await — so no other request's reserve step can interleave with it.
  function reserveAndCheck(estimatedCost) {
    const state = readState();
    if (!state.reserved) state.reserved = {};
    const cap = state.cap;

    if (estimatedCost === null) {
      // Unknown model: can't estimate, so only enforce against what's
      // already committed rather than silently letting it through.
      const committed = state.spent + sumReserved(state.reserved);
      return committed >= cap ? { blocked: true, cap } : { blocked: false, id: null, cap };
    }

    const id = generateReservationId();
    state.reserved[id] = estimatedCost;
    writeState(state);

    const committed = state.spent + sumReserved(state.reserved);
    if (committed >= cap) {
      delete state.reserved[id];
      writeState(state);
      return { blocked: true, cap };
    }
    return { blocked: false, id, cap };
  }

  function release(id) {
    if (!id) return;
    const state = readState();
    if (state.reserved) delete state.reserved[id];
    writeState(state);
  }

  function settle(id, entry) {
    const state = readState();
    if (id && state.reserved) delete state.reserved[id];
    state.calls.push(entry);
    if (entry.cost !== null) state.spent += entry.cost;
    writeState(state);
  }

  function extractRequestBody(init) {
    if (!init || typeof init.body !== "string") return null;
    try {
      return JSON.parse(init.body);
    } catch {
      return null;
    }
  }

  function computeCost(model, inputTokens, outputTokens) {
    const price = pricing[model];
    if (!price) {
      console.error(`fyuz: warning - unknown model "${model}", cost not tracked`);
      return null;
    }
    return (inputTokens / 1e6) * price.input + (outputTokens / 1e6) * price.output;
  }

  // Worst-case pre-call estimate: input from request body size, output from
  // the request's own max_tokens ceiling (the API can't exceed it). Always
  // pessimistic on purpose — over-reserving trips the fuse early, which is
  // the safe direction.
  //
  // Worst-case reservation is deliberately pessimistic. bodyLength/4 systematically
  // undershoots real tokenization for:
  //   - images (a single image can exceed 1,500 tokens with negligible JSON length)
  //   - tool/function definitions (verbose schemas tokenize densely)
  //   - system prompts and PDF/document blocks
  // A tool-heavy agent request can run 2-3x the naive character estimate. Over-reserving
  // trips the fuse early, which is the safe direction; under-reserving is the bug this
  // whole mechanism exists to prevent. Reconciliation releases the excess as each
  // response settles, so the cost is bounded to periods of high concurrency.
  const SAFETY_MARGIN = 1.5;

  function estimateCost(model, body) {
    if (!body) return null;
    const price = pricing[model];
    if (!price) return null;

    const inputTokens = Math.ceil(JSON.stringify(body).length / 4);
    let maxTokens = body.max_tokens;
    if (!maxTokens) {
      maxTokens = DEFAULT_MAX_TOKENS;
      if (!warnedMissingMaxTokens) {
        console.error(
          `fyuz: warning - request has no max_tokens, assuming ${DEFAULT_MAX_TOKENS} for cap reservation`
        );
        warnedMissingMaxTokens = true;
      }
    }
    return ((inputTokens * price.input + maxTokens * price.output) / 1e6) * SAFETY_MARGIN;
  }

  function extractUsage(provider, json) {
    if (!json || !json.usage) return null;
    if (provider === "openai") {
      return {
        inputTokens: json.usage.prompt_tokens ?? 0,
        outputTokens: json.usage.completion_tokens ?? 0,
      };
    }
    return {
      inputTokens: json.usage.input_tokens ?? 0,
      outputTokens: json.usage.output_tokens ?? 0,
    };
  }

  function parseSSEForUsage(provider, text) {
    let inputTokens = 0;
    let outputTokens = null;

    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr) continue;

      let evt;
      try {
        evt = JSON.parse(dataStr);
      } catch {
        continue;
      }

      if (provider === "openai") {
        if (evt.usage) {
          inputTokens = evt.usage.prompt_tokens ?? inputTokens;
          outputTokens = evt.usage.completion_tokens ?? outputTokens;
        }
      } else {
        if (evt.type === "message_start" && evt.message?.usage) {
          inputTokens = evt.message.usage.input_tokens ?? 0;
        }
        if (evt.type === "message_delta" && evt.usage) {
          outputTokens = evt.usage.output_tokens ?? null;
        }
      }
    }

    return { inputTokens, outputTokens };
  }

  const originalFetch = globalThis.fetch;

  globalThis.fetch = async function fyuzFetch(url, init) {
    const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const urlObj = new URL(urlStr);

    if (!isTrackedHost(urlObj)) {
      return originalFetch(url, init);
    }

    const provider = detectProvider(urlObj);
    const body = extractRequestBody(init);
    const model = body?.model ?? null;
    const streaming = body?.stream === true;

    const estimate = estimateCost(model, body);
    const { blocked, id, cap } = reserveAndCheck(estimate);
    if (blocked) {
      recordBlocked();
      const err = new Error(`fyuz: cap of $${cap} reached, request blocked`);
      err.fyuzBlocked = true;
      err.fyuzCap = cap;
      throw err;
    }

    let res;
    try {
      res = await originalFetch(url, init);
    } catch (err) {
      release(id);
      throw err;
    }

    if (!streaming) {
      let json = null;
      try {
        json = await res.clone().json();
      } catch {
        json = null;
      }
      const usage = extractUsage(provider, json);
      const cost = usage ? computeCost(model, usage.inputTokens, usage.outputTokens) : null;
      settle(id, {
        model,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        cost,
        streaming: false,
      });
      return res;
    }

    const [callerStream, monitorStream] = res.body.tee();
    const callerResponse = new Response(callerStream, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });

    (async () => {
      try {
        const reader = monitorStream.getReader();
        const decoder = new TextDecoder();
        let text = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        const { inputTokens, outputTokens } = parseSSEForUsage(provider, text);
        const cost = outputTokens !== null ? computeCost(model, inputTokens, outputTokens) : null;
        settle(id, {
          model,
          inputTokens,
          outputTokens,
          cost,
          streaming: true,
        });
      } catch (err) {
        console.error(`fyuz: failed to track streaming usage: ${err.message}`);
        release(id);
      }
    })();

    return callerResponse;
  };

  function isFyuzBlockError(err) {
    return !!(err && (err.fyuzBlocked || (err.cause && err.cause.fyuzBlocked)));
  }

  function handleFatal(err) {
    if (isFyuzBlockError(err)) {
      const cap = err?.fyuzCap ?? err?.cause?.fyuzCap;
      process.stderr.write(`\nfyuz: cap of $${cap} reached — request blocked, exiting\n`);
    } else {
      console.error(err);
    }
    process.exit(1);
  }

  process.on("uncaughtException", handleFatal);
  process.on("unhandledRejection", handleFatal);
}
