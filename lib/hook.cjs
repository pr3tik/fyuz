"use strict";

const fs = require("node:fs");

const SESSION = process.env.FYUZ_SESSION;
const STATE_PATH = process.env.FYUZ_STATE;

if (SESSION && STATE_PATH) {
  const pricing = require("./pricing.json");

  // FYUZ_EXTRA_HOSTS is test-only plumbing: lets test/consumer.cjs point the
  // SDK at the local mock server and still have the hook track it.
  const allowedHosts = new Set(["api.anthropic.com", "api.openai.com"]);
  if (process.env.FYUZ_EXTRA_HOSTS) {
    for (const host of process.env.FYUZ_EXTRA_HOSTS.split(",")) {
      const trimmed = host.trim();
      if (trimmed) allowedHosts.add(trimmed);
    }
  }

  function isTrackedHost(urlObj) {
    return allowedHosts.has(urlObj.host) || allowedHosts.has(urlObj.hostname);
  }

  function detectProvider(urlObj) {
    if (urlObj.hostname === "api.openai.com") return "openai";
    // api.anthropic.com and any FYUZ_EXTRA_HOSTS test double both speak the
    // Anthropic response shape (the mock server mimics Anthropic).
    return "anthropic";
  }

  function readState() {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  }

  function writeState(state) {
    const tmpPath = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state));
    fs.renameSync(tmpPath, STATE_PATH);
  }

  function recordCall(entry) {
    const state = readState();
    state.calls.push(entry);
    if (entry.cost !== null) state.spent += entry.cost;
    writeState(state);
  }

  function recordBlocked() {
    const state = readState();
    state.blocked = true;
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

    const state = readState();
    if (state.spent >= state.cap) {
      recordBlocked();
      throw new Error(`fyuz: cap of $${state.cap} reached, request blocked`);
    }

    const provider = detectProvider(urlObj);
    const body = extractRequestBody(init);
    const model = body?.model ?? null;
    const streaming = body?.stream === true;

    const res = await originalFetch(url, init);

    if (!streaming) {
      let json = null;
      try {
        json = await res.clone().json();
      } catch {
        json = null;
      }
      const usage = extractUsage(provider, json);
      const cost = usage ? computeCost(model, usage.inputTokens, usage.outputTokens) : null;
      recordCall({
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
        recordCall({
          model,
          inputTokens,
          outputTokens,
          cost,
          streaming: true,
        });
      } catch (err) {
        console.error(`fyuz: failed to track streaming usage: ${err.message}`);
      }
    })();

    return callerResponse;
  };
}
