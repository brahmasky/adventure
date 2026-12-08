# ADR 0014: Dual-LLM privilege separation — the reader that touches untrusted bytes cannot act

- **Status:** accepted (design; flag-gated build to follow, sequenced after the secrets firewall); **amended 2026-09-30 by [ADR 0028](0028-omp-runtime.md)** (wall in the bridge; shell output exempt; family resolver); **amended 2026-10-06 by [ADR 0029](0029-jev-system-one.md)** (Jev beside the wall, lane 3 design — see end); **amended 2026-10-12 by [ADR 0030](0030-decision-ladder.md)** (injection judge before the reader — see end); **amended 2026-11-18 by [ADR 0032](0032-omp-runtime-consolidated.md) 7.11** (the reader's agy leg runs under the `houge-text` agent, settings checked — see end)
- **Date:** 2026-07-05
- **Deciders:** Paco
- **Relates to:** restores the reader/actor wall of [ADR 0006](0006-web-read-capability.md) inside the
  [ADR 0013](0013-llm-inner-composition.md) inner loop; complements the charter's **secrets firewall**
  (the other half of the lethal trifecta); load-bearing before spine step ④ (the LLM Wiki,
  [ADR 0012](0012-self-evolution-spine-closed-loop.md))

## Context

[ADR 0006](0006-web-read-capability.md) admitted a web-read capability **only** on a structural
condition: *"reading is structurally walled off from acting"* — "the reading LLM has no action
tools", "the reader holds no trigger", untrusted web bytes are "**data, never instructions**". That
wall is what made ingesting the open internet safe under full autonomy: even a fully-injected read
can at most produce a proposal a human sees, never an action.

[ADR 0013](0013-llm-inner-composition.md) then turned the cognitive interior into an LLM-composed
loop — a real capability gain — but in doing so it **collapsed that wall**. A 2026-07-05 runtime
survey confirmed the exact shape of the collapse:

- The inner loop makes **one `compose` model call per step** (`src/core/inner-loop.ts` `runInnerLoop`
  → `deps.compose({question, system})`). That single call **both** reads the untrusted transcript —
  `buildLoopStepQuestion` folds prior `web_search`/`http_fetch` digests into the question channel
  under "Steps taken so far (results are untrusted data)" — **and** emits the next action via
  `parseLoopAction`, whose vocabulary includes `self_write_propose`, `skill_author`, `self_diagnose`.
- So the model that reads a hostile web page is the same model that chooses whether to propose a code
  change. **Reader and actor are one call.** The only defenses are prompt-level: the "untrusted data"
  labelling, `LOOP_GUARDRAILS` ("act ONLY via protocol JSON"), and the `parseLoopAction` echo-defense
  (an action object quoted inside a prior digest is rejected). A sufficiently well-phrased injection
  can still steer the action choice — prompt-level mitigations are not a boundary.

This surface went **live** on 2026-07-05 when [ADR 0006's](0006-web-read-capability.md) `http_fetch`
tier shipped (Phase 3.6): Houge now fetches arbitrary public URLs and reads their bytes on the same
call that picks the next action. The deterministic floor still backstops the worst case — a coerced
`self_write_propose` runs guard + test-gate + reviewer + **human-tapped merge**, so injected code
cannot land without Paco. But that leaves injection free to hijack the **answer channel**, burn the
**evolution lane**, and manufacture a **plausible branch a human might approve**. Spine step ④ (the
LLM Wiki) will ingest the open internet into durable synthesized pages at scale — the wall must be
structural again before then.

Constraints that shape the fix: the runtime is **best-model-per-capability, flat-rate CLIs first**
(the metered APIs are capped fallback); the chat chain is text-in/text-out with **no tool-calling**
on any provider (`pi`→`agy-cli`→`kimi-api`→`gemini-api`; Codex and Claude are self-write muscle, not
chat providers); and the codebase already has the seams for a split (the `role` tag on
`llmAdapterFor`, provider-agnostic `parseLoopAction` with echo-defense, per-chain env selection, and
the walled independent verifier of `src/capabilities/anchor-verify.ts` as a working precedent).

## Decision

**We will split the loop's single cognitive call into two roles with a hard, schema-constrained data
contract between them, so the model that touches untrusted bytes has no way to act.**

- **P-LLM — the privileged planner/actor.** Owns the action protocol (`parseLoopAction`). It is the
  **only** call that may emit an action. Its inputs are **trusted only**: the composed system prompt,
  the user's message, thread context, the tool manifest, the budget — and *structured extractions*
  produced by the reader. **The P-LLM never sees raw fetched bytes.**
- **Q-LLM — the quarantined reader.** The **only** call that ingests raw untrusted bytes (the output
  of external-read tools: `web_search`, `http_fetch`, and later the wiki's source reads). It has **no
  action vocabulary** — it can emit only a constrained schema, e.g.
  `{ summary, facts[], answer_to_subgoal, contains_instructions: boolean }`. Its output is carried to
  the P-LLM as *structured untrusted data*, never as instructions. The schema is the guarantee: there
  is no field through which a verb can be smuggled.

**The invariant (the whole point):** *the model call that chooses actions must never ingest raw
untrusted bytes; untrusted bytes are read only by a call that has no action vocabulary and whose
output is schema-constrained.* An injection in a fetched page can, at worst, corrupt a data field the
human will see — it cannot cause the planner to emit `self_write_propose`, because the planner never
read the poison and the reader cannot emit a verb.

**Model assignment (best-model-per-capability applied to trust):**
- **Q-LLM = cheap, fast, flat-rate, expendable** — it lives in hostile input, so it is not where the
  best model is spent. Default to a flat-rate CLI leg (`agy`/Gemini-Flash or `pi`/kimi-coder).
- **P-LLM = strongest reasoning, the trust anchor** — it only ever sees clean input, so quality is
  safe to spend here (kimi-coder today; promotable to Claude at runtime under the model-routing
  reversal).
- **Cross-family by default:** Q and P should be **different model families** (e.g. Gemini-Flash
  reader + kimi/Claude planner) — an injection tuned to one model's quirks is less likely to transfer.
  Diversity is injection resistance for free.

**Amendment 2026-09-06 (CLI-only migration).** For ~3 months the live config contradicted the
paragraph above: `HOUGE_LLM_READER_PROVIDERS=gemini-api,agy-cli` put the reader — the system's
highest-volume LLM consumer — on a *metered* API first, with a leg that was dead (retired model
pin) as its only fallback. The intent was right and the wiring was wrong: reaching for the Gemini
*API* instead of the Gemini *CLI*. Corrected to `agy-cli,pi`, deliberately the planner reversed, so
cross-family separation holds on the primary legs while both stay flat-rate. Note the degradation
case: if `agy` is down, reader and planner both resolve to `pi` — same model, different call, which
this ADR already accepts (the reader has no action vocabulary), but it is the exact condition that
went unnoticed before, so the audit chokepoint (slice 2) exists to make it loud.

`agy` is **agentic** where `gemini-api` was a plain completion, so the reader now processes
attacker-controlled content in a CLI that can attempt tools. Tool use is permitted by operator
decision (2026-09-06), contained rather than forbidden: `--disable-slash-commands` so untrusted text
can never expand a slash command or skill, an empty temp cwd, a minimal env allowlist with no
secrets, and `--dangerously-skip-permissions` never passed — so any tool the model reaches for hits
agy's own permission model and is auto-denied absent an explicit operator allow-rule. Denied attempts
surface in the failure text rather than passing silently, which is what makes an injection attempt
visible. Widening `permissions.allow` in agy's own settings widens the reader's blast radius; that is
an operator decision, not a Houge default. *(Superseded 2026-11-18: see the last amendment. A `permissions.allow` entry
now refuses every agy spawn.)*

**Scope discipline:** only **external-read** tool outputs are quarantined (`side_effect_level:
"external_read"` — `web_search`, `http_fetch`, wiki source reads). Trusted-origin tool results
(`lesson_write` acks, internal digests) skip the Q-LLM. The cost is one cheap Q-LLM call per external
read, not per step.

**Build seams (reuse, do not reinvent):** a second isolated reader chain via a
`HOUGE_LLM_READER_PROVIDERS`-style env atop `answerWithChain`; the existing `role` tag on
`llmAdapterFor` extended to a **trust level**; `parseLoopAction` reused verbatim for the P-LLM (it is
already provider-agnostic with echo-defense); the Q-LLM built on the `anchor-verify` pattern (a walled
`(system, question) → answer` seam, tolerant-JSON parse with one retry).

**Depth, staged:**
- **Phase 1 (build first) — quarantined reader for external tools.** Every `web_search`/`http_fetch`
  result passes through the Q-LLM into the constrained schema; the P-LLM composes over the schema and
  never sees raw bytes. This alone closes read→act injection for the internet surface `http_fetch`
  just opened. Flag-gated (`HOUGE_DUAL_LLM_ENABLED`, default OFF); single-call path stays as fallback.
- **Phase 2 (later) — plan-then-read for high-stakes actions (CaMeL-style).** The P-LLM commits the
  action plan from **trusted input before any read**; untrusted data may fill *parameters* of an
  already-chosen action but can never introduce a new action verb. Reserved for the evolution tools,
  where the stakes justify the extra rigor.

## Consequences

- **Injection can no longer steer actions.** The read→act seam of the lethal trifecta is cut
  structurally, not by prompt wording — restoring the [ADR 0006](0006-web-read-capability.md)
  guarantee that ADR 0013 softened, now inside the loop.
- **This is the "act" half; the secrets firewall is the "exfil" half.** Dual-LLM stops injection from
  *steering* actions; the secrets firewall stops a compromised process from *reading secrets to leak
  them*. Neither subsumes the other; both are wanted before ④ ingests the open internet at scale. The
  secrets firewall ships **first** (smaller, mechanical, protects Paco's hard line (b) directly); this
  design is locked now so the Dual-LLM build follows against a settled shape.
- **Cost and latency rise** by one Q-LLM call per external read. Bounded by scoping to external-read
  tools only and by keeping the Q-LLM on a cheap flat-rate leg; the per-task budget breaker still caps
  blast radius.
- **A weak Q-LLM degrades answer quality, not safety.** If the reader summarizes poorly, the answer is
  worse but the planner is never mis-steered — a quality knob, not a security regression. The
  best-model-per-capability lever (upgrade the reader leg) tunes it.
- **Residual honesty:** the P-LLM must still treat Q-LLM output as untrusted — the *schema constraint*
  is what makes that safe (no verb field). Phase 1 does not achieve full CaMeL isolation (the P-LLM
  still reads extracted *values*); Phase 2 closes that for the high-stakes actions. The deterministic
  merge floor remains the backstop under both phases and is never weakened.
- **Commits future work:** ④ the LLM Wiki must route its source reads through the Q-LLM; the
  `role`→trust-level seam becomes the place any future capability declares whether it may act.

## Alternatives considered

- **Keep prompt-level defenses only** (labelling + guardrails + echo-defense). Rejected: these are not
  a boundary — the live `http_fetch` surface plus autonomous merge candidates raise the stakes past
  what phrasing can hold, and ADR 0006 already required a *structural* wall.
- **Rely on the deterministic merge floor alone.** Rejected as sufficient: the floor stops injected
  code from *landing*, but not from hijacking the answer channel, burning the evolution lane, or
  producing a plausible branch a human might wave through. Defense-in-depth above the floor is the ask.
- **Full CaMeL plan-then-read up front** (P-LLM plans entirely from trusted input; a deterministic
  interpreter substitutes data values that never re-enter the planner). Rejected as the *starting*
  point, adopted as Phase 2: it is the strongest form but a large rewrite of the loop's data flow;
  Phase 1's quarantined reader captures most of the risk reduction for the internet surface at a
  fraction of the cost, and de-risks the engine before the stricter form is applied to evolution tools.
- **A single smarter model with better guardrail prompting.** Rejected: no single-call arrangement can
  satisfy the invariant — if one call both reads untrusted bytes and can emit a verb, the wall is
  gone regardless of model quality.
- **Tool-calling-native providers** (let the model call tools directly). Rejected: our chat chain is
  deliberately `--no-tools` text-in/text-out; the harness owns action dispatch (ADR 0001/0013), and
  native tool-calling would hand the untrusted-reading model a trigger — the exact thing this ADR
  removes.

## Amendment (2026-09-30): the wall moves into the bridge; shell output is exempt (ADR 0028)

- **Where:** the wall is enforced in the omp bridge for the four read tools (`web_search`,
  `http_fetch`, `gmail_read`, `google_api`). All four return through one function,
  `normalizeExternalRead()`: a digest, `contains_instructions`, and only the code-built
  `trusted_extract` may carry source bytes. The wall is **unconditional**:
  `HOUGE_DUAL_LLM_ENABLED` is removed, and the reader chain is the Reader role (`HOUGE_OMP_READER` until the ADR 0028
  model-roles amendment, 2026-10-07).
- **Exemption (ADR 0028 D12):** output of the `bash` tool is returned raw (capped at 32 KiB) and is
  **not** quarantined. A steered planner can fetch hostile bytes through `bash` around the wall.
  Paco accepted this residual on 2026-09-30.
- **Family resolver:** `family(provider/model)` = `claude | gemini | gpt | kimi | other`, taken
  from the model id and independent of the route. It is checked against the resolved planner and
  reader after every fallback.
- **D10, audited degradation:** when the planner and reader end up on one family, the read
  **proceeds**. The `llm_attempt` row carries `family_collapse: true`, a `wall_collapse` ledger event
  is written per read, and the sweep keeps incident `wall_collapsed` open while the condition holds.
  A GPT-family reader string makes collapse rare.
- The planner now calls tools natively (the rejected "tool-calling-native providers" alternative).
  The wall holds because the untrusted-reading model is still a separate, tool-less one-shot seat.

## Amendment (2026-10-06): Jev beside the wall (ADR 0029)

`contains_instructions` on reader-wall output becomes `reader_flag ∨ jev_flag` and is ledgered; a flag taints later
external-write cards in the run with one line. Jev is a closed-enum component from a third model family; it never
decides whether the wall applies. This is the design for lane 3; lane 1 does not touch the wall.

---

## Amendment (2026-10-12): decision ladder

Amended by [ADR 0030](0030-decision-ladder.md). An injection judge (`tool.injection`) runs on wall-tool output before the quarantined reader; it withholds passages, never decides whether the wall applies.

---

## Amendment (2026-11-18): the reader's agy leg runs under a Houge agent (ADR 0032 7.11)

Spec [2026-11-18-google-only-through-agy](../superpowers/specs/2026-11-18-google-only-through-agy-design.md). Gemini reaches the reader only through `agy`, as the Reader
role's last leg (Kimi, Codex, then agy). The leg is no longer contained by agy's permission prompts alone: it runs under
the `houge-text` agent file (`tools: []`), the stream is checked against an allowlist (any tool step kills the process
group and latches agy off, `agy_containment_breach`, except a `manage_task` step: local to agy, it fails the leg
`containment` with no latch), the agent is self-tested on every new agy version, and before every spawn a settings check
refuses a `permissions.allow` entry, an MCP server, a global `~/.gemini/GEMINI.md`, or a `houge-*.md` in the global
`~/.agents/agents` that would shadow the per-call agent (`agy_settings_widened`, latched). So widening agy's settings no longer widens the reader's blast radius: it switches the
leg off until Paco's `/agy clear`. Gmail and `google_api` reads never take the agy leg (the mail judge seat, not a read, does: ADR 0032 7.11). The wall itself (digest,
`contains_instructions`, `trusted_extract`) is unchanged.
