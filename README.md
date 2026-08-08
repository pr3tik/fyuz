# fyuz

**A fuse for your API spend.** Hard caps and per-session attribution for LLM calls.

Your provider's spending limit is an alert, not a brake. `fyuz` sits between your code and the API and kills requests when the cap is hit — before the money is gone, not after.

---

## Why

Provider-side cost controls were designed for pre-AI cloud usage, and they fail in the ways that matter most:

- A developer set a $250 cap and received a $10,138 bill overnight.
- An AWS customer with anomaly detection enabled was charged $30,141 for a single Bedrock inference run. No alert ever fired.
- Teams four months into 2026 discovered they were 3x over their entire annual token budget.

The common thread isn't that the models are expensive. It's that spend was **observable after the fact and unenforceable in the moment**, and nobody could see which session, repo, or person was responsible until the invoice arrived.

A fuse doesn't warn you about the current. It breaks the circuit.

---

## Install

```bash
npm install -g @fyuz/cli
```

The package is `@fyuz/cli`; the command it installs is still `fyuz` — nothing about usage changes.

## Usage

Wrap any command that makes LLM API calls:

```bash
fyuz --cap 5.00 -- npm run agent
```

**PowerShell note:** PowerShell treats a bare `--` as its own separator. Either quote it
(`fyuz --cap 5.00 "--" npm run agent`) or omit it entirely — `fyuz --cap 5.00 npm run agent`
works too.

```
fyuz  session 7f2a91  cap $5.00
  ├─ claude-sonnet-4-6    142 calls   $3.18
  └─ gpt-5.1               18 calls   $0.42
     total $3.60 / $5.00  ████████░░  72%
```

When the cap is reached, the next request is refused and the wrapped process gets a non-zero exit:

```
fyuz  BLOWN  $5.02 / $5.00
fyuz  request blocked — session 7f2a91 terminated
```

### Persistent config

`fyuz.json` in your project root:

```json
{
  "cap": 25.00,
  "period": "daily",
  "label": "checkout-refactor",
  "onBreach": "block"
}
```

`onBreach` accepts `block` (refuse the request) or `warn` (log and continue).

### Session history

```bash
fyuz log
fyuz log --since 7d --by label
```

---

## What it does not do

- **Does not proxy through our servers.** `fyuz` runs locally. Your keys and prompts never leave your machine.
- **Estimates to reserve, reports actuals.** Before each request, `fyuz` reserves a
  pessimistic worst-case cost so concurrent requests can't all slip past the cap.
  Once the response lands, the reservation is replaced with the real cost computed
  from the token counts the API returns. Reserved figures gate; reported figures
  are actual.
- **Does not replace your provider dashboard.** It enforces and attributes. Reconcile against the real invoice.
- **Does not support every provider.** Anthropic and OpenAI at launch. Others as they're requested.

---

## Known limitations

- **Cap is enforced at request granularity.** An in-flight request completes even after the cap is crossed, so spend can overshoot by one call. It's a fuse, not a mid-request ceiling.
- **Node children only.** Python/Go subprocesses aren't intercepted — the mechanism relies on `NODE_OPTIONS=--require` and the child's global `fetch`.
- **Depends on the SDK using global `fetch`.** Verified against `@anthropic-ai/sdk`.
- **Prices are hardcoded** in `lib/pricing.json` and will drift as providers change them.
- Cost is reserved pessimistically before each request and reconciled against actual usage on response. Under heavy concurrency this can block requests slightly before the cap is truly reached.
- **Concurrency is closed within a single Node process, not across processes.** Reservations are written synchronously (no `await` between the read and the write), so concurrent requests from one process can't tear the same read-modify-write. Two separate processes sharing a session could still interleave between their own sync read and write — the window is microseconds, not the seconds it was before, but it isn't zero. No file locking in v0.1.

---

## Status

Early. Built because provider caps don't hold and I wanted one that does.

If it breaks, open an issue — I read all of them.

## License

MIT
