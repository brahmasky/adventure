# ADR 0019: Metered-API $ ceiling — ledger-derived spend, latch-driven enforcement

- **Status:** accepted; **dormant since 2026-09-30** ([ADR 0028](0028-omp-runtime.md): no metered leg exists); **amended 2026-10-06 by [ADR 0029](0029-jev-system-one.md)** (Jev is the one metered leg; ceiling active for it — see end); **amended 2026-11-18** (three OAuth logins in omp; agy for voice and the Gemini legs — see end)
- **Date:** 2026-07-15
- **Deciders:** Paco
- **Relates to:** extends the breaker pattern of [ADR 0003](0003-global-budget-breaker.md)
  (which bounds VOLUME, not dollars); consumes the `llm_call` telemetry that Phase 3.1 put
  in the ledger; sibling of the kill switch [ADR 0018](0018-kill-switch.md); charter:
  **flat-rate first** (pi/kimi/agy subscriptions), metered APIs as capped fallback

## Context

Houge's LLM chain mixes flat-rate legs (pi, agy-cli — subscription CLIs, marginal cost 0)
with metered legs (kimi-api, gemini-api — pay-per-token HTTP). The global budget breaker
caps runs/tool-calls/gated-attempts, which bounds *volume* — but 1,000 tool calls can cost
cents or tens of dollars depending on which legs served them and how big the prompts were.
With the scheduler firing unattended overnight, an unbounded metered bill is the one
runaway the count caps can't see. The `llm_call` ledger event has carried an optional
`cost_usd` field since Phase 3.1 — never populated, because no pricing existed anywhere.

**Amendment 2026-09-06 (CLI-only migration).** Two findings from tracing an unexplained Google
bill bear directly on this ADR. First, the ceiling was **blind**, not merely unbreached:
`extractUsage` read `completion_tokens` only, while Google's OpenAI-compat endpoint bills the gap
up to `total_tokens` as output — measured undercounts of 5–11× on output and ~3.6× on cost. A
`metered_fuse_state.fused = 0` was therefore not evidence of restraint; the fuse cannot trip on
spend it cannot see. Fixed: output now derives from `completion_tokens_details.reasoning_tokens`
when present, else from `total_tokens - prompt_tokens` when that exceeds `completion_tokens`.
Historical pre-cutover `llm_call` rows for `gemini-api` remain undercounted and are NOT backfilled.
Second, the metered legs left every default chain, so the ceiling now guards an escape hatch rather
than the normal path — which is exactly why both the price table and the fuse stay.

## Decision

### 1. Price at the recording seam; spend is DERIVED from the ledger

A price table (`src/llm/metered-pricing.ts`) keyed by **model-id prefix** (longest match
wins) maps `{input, output, cached_input}` USD-per-Mtok rates for the metered providers
only (`METERED_PROVIDERS = {kimi-api, gemini-api}`). `computeCostUsd` runs inside the
CoreWorker's `recordLlmCallSafe` — the one seam where provider + model + usage meet for
every role (writer/reviewer/cheap-chain) — and fills the existing optional `cost_usd`
payload field. Spend is then `SUM(cost_usd)` over `llm_call` events in-window
(`RunStore.meteredSpendUsd`): **no second bookkeeping**, no drift between telemetry and
enforcement, and the counts-and-metadata-only invariant is untouched.

Seed prices cover the current defaults (`moonshot-v1-auto`, `gemini-3.5-flash`, plus
`kimi-`/`gemini-` family prefixes) at public list prices as of 2026-07 — **sensible, not
sacred**: the mechanism matters more than the numbers, and `HOUGE_METERED_PRICES_JSON`
merges operator overrides over the defaults (tolerant parse — a broken override never
takes pricing down).

### 2. Two ceilings, two windows

- `HOUGE_METERED_DAILY_USD` (default **$5**) over a **rolling 24h** window — the same
  precedent as the count caps; catches a fast runaway.
- `HOUGE_METERED_MONTHLY_USD` (default **$50**) over the **calendar month (UTC)**
  (`strftime('%Y-%m')`) — how the provider's invoice actually resets; catches a slow leak.

The windows deliberately disagree at a month flip: spend at July 31 23:59Z still counts
daily at Aug 1 00:01Z but monthly resets to $0 (encoded as a test).

### 3. Enforcement: drop the metered legs, never silence the chain

`buildLlmChain` (the single chokepoint through which every role's chain is built) takes an
optional `meteredBreached?: () => boolean` dep. When it returns true, metered names are
filtered out of the provider list BEFORE construction — flat-rate legs keep working. If the
filter would empty the chain (an all-metered `HOUGE_LLM_PROVIDERS`), it falls back to
`METERED_FALLBACK_PROVIDERS = ["pi"]`: a zero-leg chain silences Houge entirely, a worse
failure than one more flat-rate call. This is a degradation, not a refusal — the charter's
"flat-rate first" means the ceiling only removes what costs money.

### 4. Latch-driven checking: sum once per tick, read cheap per call

Summing the ledger on every LLM call would be chatty. Instead `checkMeteredCeiling` runs
once per daemon poll cycle (the signal-path tick): it computes spend, drives a single-row
latch `metered_fuse_state` (the exact twin of `global_budget_fuse_state`), and on the
**0→1 transition** enqueues exactly ONE Telegram alert (window + spend + ceiling + "metered
legs dropped, flat-rate continue"). The `meteredBreached` dep the chain builder consults is
just a latch-row read — and it is defensive (any error reads as "not breached"): the
ceiling is a cost net, not a security gate, and a broken latch must never take the answer
path down. When spend falls back under both ceilings (the window rolls), the latch disarms,
so a future breach is a new episode and alerts again. `/status` gains one line:
`Metered: $d.dd/$D.DD 24h, $m.mm/$M.MM month`.

**Amendment 2026-09-07 (slice 2, audit chokepoint).** Pricing moved from `CoreWorker`'s
private recording helper into `RunStore.llmAuditSink`, the one seam every LLM path now shares —
daemon ticks, panel judges, CLI commands, the self-write reviewer's fallback legs — so a metered
attempt is priced wherever it happens, not only inside a run. Spend readers (`meteredSpendUsd`,
`usageByModel`) read `llm_attempt` rows with `outcome = 'ok'` unioned with the pre-cutover
`llm_call` history; the monthly window is a sargable `occurred_at` range on
`ledger_events_type_time_idx`. The "run-less LLM reads are unmetered" residual below is CLOSED.
Codex's independent review also found the three CLI adapters had never honored a latched fuse —
fixed the same day (`27e6728`).

## Consequences

- A runaway metered bill is now bounded at ~$5/day and ~$50/month by default, with the
  agent degrading to flat-rate legs instead of going silent, and the operator told once.
- **Residual — unknown-model spend is invisible:** a metered call whose model matches no
  price prefix logs once and records no `cost_usd`; its spend does not count toward the
  ceiling until the operator prices it via `HOUGE_METERED_PRICES_JSON`. The prefix entries
  (`kimi-`, `gemini-`) make this unlikely for the current providers.
- **Residual — run-less LLM reads are unmetered:** the daemon's episodic distill/consolidate
  reads ride an adapter without a usage hook (pre-existing: they record no `llm_call` at
  all), so their spend is invisible too. They run on the same chain, so enforcement still
  drops their metered legs when the fuse is latched; only the *measurement* misses them.
- Enforcement lags a breach by at most one poll cycle (the latch is tick-driven) — and by
  design a one-shot `run`/`--once` invocation consults whatever latch state the last daemon
  tick left. Both windows are small against a $5 ceiling.
- Prices drift; the defaults are operator-tunable and the ADR's numbers are not a contract.

## Amendment (2026-09-30): no metered leg exists; the ceiling is dormant (ADR 0028)

After the omp cutover every LLM seat runs on subscription OAuth (Anthropic Max, Google Antigravity,
Kimi Code, OpenAI Codex), and voice runs on the flat-rate `agy-cli` leg. The `kimi-api` and
`gemini-api` legs are deleted, so nothing is priced and the ceiling never trips. omp rows carry
`cost_usd: 0` (shown as "sub" in `/usage`). The ceiling code, its env vars and its `/status` line
stay, dormant, for any future metered leg. The live gate checks that no `llm_attempt` on an OAuth
provider has `cost_usd > 0`.

## Amendment (2026-10-06): the metered leg is Jev (ADR 0029)

The ceiling is no longer dormant: Jev is its one leg, checked before every attempt and treated as free by Paco.
401/403, 422, 429 and 529 are alerted incidents (`jev_auth`, `jev_question_invalid`, `jev_rate_limited`,
`jev_overloaded`), and a missing key opens `jev_no_key` on the first armed turn. The daemon builds the Jev client per
call (the broker key is read each time), so a key added later takes effect without a restart. Jev is excluded from
`llm_leg_failing`; these incidents replace it.

## Amendment (2026-11-18): three logins in omp; agy for voice and the Gemini legs (ADR 0032 7.11)

Spec [2026-11-18-google-only-through-agy](../superpowers/specs/2026-11-18-google-only-through-agy-design.md). The 2026-09-30 logins line now reads: every omp seat runs on
three subscription OAuth logins (Anthropic Max, Kimi Code, OpenAI Codex); Google Antigravity is no longer an omp login.
Voice and every Gemini leg run on the flat-rate `agy-cli` leg under agy's own Google login. Both are flat-rate: nothing
new is priced and the ceiling stays dormant for them.
