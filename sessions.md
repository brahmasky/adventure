# Sessions

## 2026-07-24 (evening) — Idea Radar R1 built + live-gated (ships dark, pending arm)

The radar→review→build loop's sensing half (ADR 0026, spec
`docs/superpowers/specs/2026-07-24-idea-radar-r1-design.md`). Architecture survived two
adversarial passes first: the autonomous R3 build pipeline was **overturned** (→ kickoff brief
into a Claude Code session; extwork stays the delegated-build substrate), pre-pick planning
dropped, slug-dedupe replaced with LLM match-or-new, Reddit dropped-then-reinstated-then-gated
(Data-API approval submitted under Wukong's account; lesson recorded: never silently drop an
integration blocked only on operator-side registration).

- Daily tick: 6 code-owned sources (HN×2/HF/Devpost/GitHub/lobste.rs; Reddit+X dormant) →
  deterministic slimmers → ONE DATA-framed extract call → bounded `ideas` store
  (momentum = distinct items × sources, archive at 30d, cap 100) → `/radar` + `/status` line.
- Gates: spec-review-senior BLOCKED→CLEAR (fetch `charCap`, dryRun bypass, code-computed
  slug); adversarial review 0 crit/high, M1–M3 + 5 LOWs fixed (hostile-char strip shared via
  `stripHostileChars`, early latch stamp kills the retry-storm, per-source id shape locks);
  live `houge radar --dry-run` produced 8 real cross-source cards. 1991 tests green.
- R2 next: weekly 3-judge panel + contained claude-cli chair (needs its own ADR amending
  0010/0011) + shortlist snapshot + `/idea pick`. Session limit interrupted the fix subagent
  mid-flight; remaining findings were finished inline.

## 2026-07-24 — Lesson consolidation ARMED + first live merge tick

Shipped the daily **preserve-all lesson merge** (design spec
`docs/superpowers/specs/2026-07-23-lesson-consolidation-design.md`), a tick mirroring
episodic-consolidate that clusters near-duplicate ACTIVE lessons within a scope and merges each
cluster into ONE lesson keeping every directive + AVOID.

- **ADD-then-supersede-all**, never deletes; capped/clamped reuse; cluster-size cap 4;
  gross-collapse + avoid-drop floors; `houge lessons-consolidate --dry-run` preview.
- Passed **spec-review-senior** (5 blockers) + adversarial review (4 fixes) before code.
- Flag `HOUGE_LESSON_CONSOLIDATE_ENABLED` (in `DISARM_FLAGS`).
- **First live tick 2026-07-24:** `ask` scope 18→15 lessons — merged #3/#4/#5→#26 and #10/#15→#27,
  every directive + AVOID preserved.
- Watch: if the gross-collapse / avoid-drop floors prove too conservative in soak, tune them.

## 2026-07-23 — Google identity (gmail_read / google_api, ADR 0025) — Earn-P3 blocker CLEARED

Houge got his **own Google identity** (`wukong.houge@gmail.com`) and can now read it, unblocking
self-serve venue registration (the verification mail lands in his inbox; he reads the code himself).
LIVE-gated 2026-07-24.

- **OAuth bootstrap:** one-time `scripts/gmail-auth.mjs` authorized read-only `gmail.readonly`; the
  secrets broker was extended **5→7 secrets** (ADR 0015) to hold `HOUGE_GMAIL_CLIENT_ID` /
  `_CLIENT_SECRET` / `_REFRESH_TOKEN`.
- **`google-auth` client:** service-agnostic closure (refresh / cache / single-flight / invalidate);
  the runtime access token lives and dies inside the closure — never in a result, error, digest, or
  ledger row.
- **`google-api` transport:** GET-only, exact-allowlist registry = one row per granted scope
  (`gmail/v1/users/me/*` ↔ `gmail.readonly`); path validation rejects rather than normalizes. The
  OAuth scope is the hard floor — the refresh token can read mail and nothing else.
- **`gmail-read` ops:** list / search / get; deterministic verification-code/link extraction via a
  message-id **`trusted_extract` post-quarantine side-channel** (code-built regex block appended
  AFTER the Q-LLM digest — trusted because code built it, so it can't carry an instruction; links
  stay byte-exact attacker data); `{list}` defaults to `in:inbox`.
- **Walls:** both tools in `UNTRUSTED_READ_TOOLS` (dual-LLM quarantined) + an **arming couple**
  (armed only when `HOUGE_GOOGLE_ENABLED` AND `HOUGE_DUAL_LLM_ENABLED`, else they silently leave the
  manifest) + in `DISARM_FLAGS`; `google_api_call_completed` ledger event = counts only.
- **LIVE GATE PASSED:** real inbox digest, quarantine ran, **zero secret leakage**. Next Earn move:
  pick a venue + register.
- **Lesson captured (2026-07-23):** a quarantine reader strips structured tokens → recover them via
  a trusted, code-built side-channel, not by trusting the Q-LLM to transcribe (see `tasks/lessons.md`).

## 2026-07-22 — Observability & command surface (health-audit fallout)

A health-audit prompt from Paco ("is Houge checking himself?") surfaced a dropped-photo bug and
telemetry gaps; a research/strategy thread (builder-ideas over HN/X/HF) produced project candidates
(noted, not built). Fixes shipped + live on the mini:

- **/status redesign** — three sections (🟢 HEALTH / 📈 ACTIVITY / 💰 COST & USAGE); the
  invariant-sweep **self-check line** ("swept Xh ago · N open incidents") makes the silent-healthy
  sweep visible; Sydney-local times; recovered poll-errors show "none"; "N completed" wording;
  dropped the run-id wall.
- **Token/cost observability** — new **`/usage`** Telegram command + **`houge usage`** CLI; splits
  **API (metered, real $) vs CLI (subscription, tokens-only "sub")** with the model per leg;
  `recordLlmCallSafe` no longer stores a phantom self-reported cost for non-metered legs. OTel stays
  deferred by design — the SQLite ledger is the telemetry substrate.
- **Conversational telemetry fixed (two stacked bugs)** — (a) `fix(pi)`: pi 0.81.1 reports usage as
  `input`/`output`/`cacheRead`, not `*_tokens`, so exact Kimi tokens were silently discarded;
  (b) `fix(telemetry)`: the daemon injected its own `llmAdapter` into CoreWorker, tripping
  `llmAdapterIsDefault=false` and disabling ALL cheap-chain (answer/classify/…) usage recording —
  conversational turns recorded nothing. Both fixed; pi→Kimi turns now record.
- **Caption-fallback** — non-text Telegram messages (photos) were silently dropped by the
  `.text`-only parser; now a photo's caption routes as the turn text, a truly text-less message gets
  a one-line ack (no ghosting), and **auth runs first** (a stranger's bare photo is denied, never
  acked). Real photo/vision (Gemini + image) is the remaining parked medium slice.
- **/usage + /help** — real control commands; a typo'd/unknown `/slash-command` now returns the
  command list instead of falling through to an expensive LLM turn (which had re-run a research dump).
- **Command-output polish** — `/status` `/schedule` `/lessons` human-readable: Sydney-local times;
  `/schedule` strips the internal dedup-guard preamble + shows the city once; `/lessons` drops the
  internal reuse/applied/ratings/supersedes telemetry.
- **/schedule numbering** — dropped the opaque `sch_<uuid>` from the list; `#1..#N` with
  `/schedule cancel <N>` (same `visibleSchedules()` order as the renderer for parity); full-id cancel
  still works.

## 2026-06-20 — Self-evolution: philosophy reframe, ADR 0011, Phase 1 (code self-diagnose) LIVE

Branch `feat/learning-v1` (3+ commits ahead of main; Houge runs from this branch's `dist/`, not main).

- **Philosophy reframe (commit 51a7395):** dropped the 紧箍咒/cage/"immutable constitution" framing across
  ADRs 0005–0010 + chatops spec + `houge.md` → **core principles held as character** (intelligence-over-control).
  It is OK for Houge to fail; gates are safety nets, not a cage. (Paco's repeated correction → memory saved.)
- **Research:** studied **yoyo-evolve** (harness-owns-the-self, frontier-model-as-muscle; cautionary un-gated
  auto-merge) and the **OPENSKILL** paper (arXiv 2606.06741 — self-built verifiers anchored to world-facts solve
  ADR 0007's "least-solved" subjective eval gate; world-fact skills transfer across models).
- **ADR 0011 + Phase 1 spec (commit eb17b1e):** self-evolution architecture — three evolvable layers
  (code/skills/lessons), lightest-form routing rubric (+4 skill tests, ask-when-unsure), dual eval gates
  (tests for code / OPENSKILL anchors for skills) routed by a gap-vs-bug classifier, **Codex as rented swappable
  `coding_agent_cli` muscle**, worktree isolation.
- **ADR 0010 build closed (commit 25b3568):** committed + pushed; **live gate CLOSED** (#5 feedback→distill→
  /lessons over real Telegram on pi→kimi).
- **Phase 1 — code self-diagnose, BUILT + VERIFIED + LIVE (commit 7bcaa65).** `selfcode` intent → `runSelfDiagnose`
  → `codex exec --sandbox read-only` in a git worktree of HEAD (secret-exclusion by construction) → relay.
  Built via build+verification subagents (358 tests, independent PASS 9/9, containment airtight). **LIVE:** Houge
  read his own source via **real Codex** (`report Sources: coding_agent_cli:codex`) and correctly diagnosed the
  猴哥 bug (router prompt lacks identity; bypasses the composer) — the self-evolution vision's first light. The
  猴哥 bug stays unfixed as the fixture. `HOUGE_CODEX_ENABLED=true` (+ `TIMEOUT_MS=300000`) in `.env`; daemon PID 71157.
- **Next:** Phase 2 (skills) design discussion; Phase 3 (gated code self-write) would let Houge fix the bug himself.

## 2026-06-19 — Learning v1 (prompt composer + /teach + STORM self-critique)

Built the learning loop's runtime spine (per the learning-mechanism v1 spec; ADRs 0007/0009,
0006 amendment). Branch `feat/learning-v1`.

- **Prompt composer** (`src/prompt/composer.ts`): single place assembling every system prompt =
  Core Identity (`memory/core/houge.md`, loaded not duplicated) + per-surface discipline +
  learned lessons (`memory/skills/<scope>.md`) + guardrails. `/ask` and `/research` both source
  from it; the old hardcoded persona constants are gone (`llm-answer.ts`, `web-search.ts`).
- **Lesson store** (`src/memory/lesson-store.ts`): inspectable per-scope markdown; append/read.
- **`/teach <scope>: <lesson>`**: parser variant → `teach` event → `Gateway.handleTeach`
  (control command, no run/budget, idempotent) appends + acks `Learned ✓`. High-trust:
  activates immediately; next matching run applies it.
- **STORM self-critique**: web-research synthesis now followed by a `research-critique` pass
  (grade figures/weakest-claims/source-bias → corrected answer; best-effort).
- gitignore: `memory/{skills,user,wiki,journal}/` runtime; `memory/core` committed.
- Docs: README "Learning" section + configuration.md composer/teach/critique.

Gate: typecheck clean · test 272/272 · build OK · zero runtime deps. LIVE
(`scripts/live-learning-v1.mjs`, real Gateway + CoreWorker + pi/kimi + Tavily): a
`/teach`-taught `🐒 Houge-confidence:` trailer was absent pre-teach and present post-teach
in real `/research` output. Telegram transport leg was event-equivalent (harness can't type
into Telegram); every other leg live.

## 2026-06-26 — Phase 3.4: Gemini chain legs (research-model-fit + silent-failure)
Fixed the recurring research-synthesis silent failure (run_8672b6fb: pi over-cap + kimi empty →
no reply). Root cause = cheap chain was 100% coding-tuned. Added two GENERAL-model legs in Paco's
order: chain `pi → agy-cli → kimi-api → gemini-api`.
- NEW providers: `agy-cli` (Antigravity CLI `--print`, Gemini 3.5 Flash; injection-safe argv prompt,
  restricted env, no --dangerously-skip-permissions) + `gemini-api` (Google OpenAI-compat, gemini-3.5-flash).
- Refactors (DRY, surfaced + approved): shared `openai-compat.ts` factory (kimi+gemini) and
  `cli-spawn.ts` (pi+agy). Both preserve public surfaces → all prior tests green.
- G5 silent-failure: `enqueueFailureNotification` + `failWithPartialReport` always replies
  "I hit an error on that one: <reason>". One terminal notification per run (success XOR failure).
- Gate: typecheck · npm test 725 · build · deps {}. Independent adversarial review PASS (no HIGH/MED;
  LOW-1 auth-marker false-positive on general prose FIXED). LIVE evidence (scripts/probe-chain-p34.mjs,
  live-gemini-chain-p34.mjs): full e2e turn completed on the exact query; fall-through PROVEN (pi
  forced-fail → agy-cli serves synthesis 6.8s); gemini-api 5.0s & agy-cli 8.1s each synthesize; agy
  auth survives the daemon's restricted env. Daemon reloaded PID 46231 on the 4-leg chain.
- NOT committed (working tree on main, uncommitted). Literal Telegram round-trip = Paco's 1-line send.

## 2026-06-26 — STRATEGY: Houge direction locked (autonomy + spine + model economics)
Diagnostic + strategy session, NO code shipped. Started from Paco asking to double-check live Telegram
interactions; root-caused the frustration loop (Houge offers actions — "查IP?"/"open a browser?" — it
has NO tool for: `pi --no-tools` strips bash, every contract forbids `generic_shell`, only web_search/
llm_answer/read-only-codex/file_read are wired).
- Researched (4 subagents, primary sources) how OpenClaw, Hermes (NousResearch/hermes-agent), and
  industry agents (Claude Code/Codex/Cursor/Devin/OpenHands) + GitHub agent-browsers (browser-use,
  Skyvern, Stagehand, playwright-mcp, Browser MCP, Steel, Hyperbrowser) grant + CONTAIN capabilities.
  Verdict: all are single-LLM tool-loops contained DOWNWARD (sandbox+allowlist+approval); Houge is the
  inverse (tools stripped, re-added upward via orchestrator+contract gates) → already the safer substrate.
- Internet capability decided: add narrow `http_fetch` (= Claude WebFetch analogue; static tier; JS/
  iframe = browser tier, deferred). Safety = Posture A + IP-block floor: allow any PUBLIC URL, hard SSRF
  IP-block (resolve-and-PIN, block private/loopback/metadata, no redirects, GET-only, caps). Spec written
  = todo.md "Phase 3.6" (gates H1–H7, awaiting /goal). Threat map: IP-block→SSRF; ADR0006 wall +
  tools-disabled LLM→prompt injection; read-only GET→mutation; exfil-to-public = accepted residual.
- STRATEGIC DIRECTION LOCKED (todo.md "Houge STRATEGIC DIRECTION" section). 4 forks: full-autonomy+nets
  (reverses approve-before), spine-first, defer money, best-model-per-capability (reverses never-Claude-
  at-runtime). Mechanical safety-net floor now REQUIRED (auto-rollback / kill-switch / secrets firewall /
  self-regression eval / metered-API ceiling). Model routing = flat-rate CLIs first (Kimi/pi · Gemini/agy
  · Claude/Max-CLI · Codex/Plus), metered APIs capped fallback; ⚠ Max quota shared w/ Paco's interactive
  Claude → must yield. Spine reframed = CLOSED EVAL LOOP (not memory-as-king); build a THIN vertical slice
  first. Embeddings dep → default local.
- PAUSED: Paco has memory + self-evolution PAPERS/REPOS to discuss tomorrow (2026-06-27) BEFORE specing
  the spine. Working tree still has the uncommitted composer.ts research-critique edit from a prior session.

## 2026-06-27 — SPINE DESIGN LOCKED: ADR 0012 + spine spec (papers session; Houge self-wrote LIVE)
Design session, NO product code shipped by Claude. 5 papers read in full via research agents (MOSS
2605.22794, Strategy Genes 2604.15097, AtomMem 2606.19847, DCPM 2606.09483, AI-Meets-Brain survey
2512.23343). Convergent finding: 3/5 SOTA memory systems have NO eval loop; the 2 that close it rely on
an executable verifier → confirms "memory=keystone, eval loop=engine".
- Decisions 1–4 LOCKED with Paco (signal = explicit 0–3 rating + reuse-value, no LLM-as-judge; 4 memory
  types incl. NEW LLM Wiki + conversational-episodic; thin slice = shared loop machinery once, sequenced
  A→B; keep/rollback = supersede chain + post-restart health-probe auto-rollback, hard-failures only,
  gates the human-tap→autonomous merge flip). Key reframe (Paco): internet = LIBRARY, eval loop = REPORT
  CARD — feedback can't be outsourced to the internet.
- Written up: ADR 0012 + docs/superpowers/specs/2026-06-27-spine-self-evolution-loop.md (roadmap ①–⑤,
  build stages + LIVE gate per step). todo.md SPINE section updated.
- MEANWHILE Houge self-wrote LIVE from a terse Chinese Telegram message: 3516dee (composer prompt fix —
  no meta-leak, no language mixing) — beat the hand-written reference in coverage; terse input works, no
  spec-derivation stage needed for small fixes. 2 Phase-3.4 backlog items closed BY HOUGE.
- Also researched Hermes + OpenClaw orchestration (LLM-driven vs code-driven poles); fed ADR 0013 next
  session. Date/TZ bug flagged STILL LIVE.

## 2026-07-02 — ADR 0013 LOCKED: LLM inner composition (inner-loop refactor, step ⓪ of the spine)
Design session, docs only (Step 0 of the refactor; NO code — build awaits /goal per step).
- Runtime survey (2 explore agents): EVERY runtime model call is single-shot text-in/text-out — no tools,
  no loop, no model-chosen next action; routing = 6-way intent enum + WRITE_SIGNALS regex; each evolution
  layer a hardwired pipeline; zero cross-layer composition. Seams found: CapabilityRunner.execute choke
  point, decideCapability, SelfWriteDeps injection pattern.
- DECIDED with Paco: contracts become ENVELOPES; new inner loop (JSON-in-text action protocol, model-
  agnostic, tolerant parse, final-answer default) composes capability steps; every step through
  CapabilityRunner's unchanged gates; typed gate-points = decision gates (block) vs observation hooks
  (attribution = spine A1 for free); evolution layers become loop TOOLS (gates intact inside the tool
  boundary); WRITE_SIGNALS regex dies; FLOOR UNCHANGED (OpenClaw's relaxed-floor episode = the warning).
- Written up: ADR 0013 + docs/superpowers/specs/2026-07-02-inner-loop-refactor.md (steps ⓪·1–⓪·4, flag
  HOUGE_INNER_LOOP_ENABLED, LIVE gate each). Status flips: ADR 0001 (mechanism supplied), 0010 (enum→
  advisory hint), 0012 (roadmap re-sequenced: loop = step ⓪, wiki loop-native); decisions README index;
  spine spec re-sequence note; todo.md INNER-LOOP REFACTOR section.
- NEXT: /goal inner-loop step ⓪·1 (loop engine + turn surface). Everything uncommitted on main.

## 2026-07-02 (later) — /goal inner-loop step ⓪·1 BUILT + LIVE-GATED (ADR 0013 first slice shipped)
Build via build-subagent + independent adversarial verification subagent (main context kept clean).
- Shipped: src/core/inner-loop.ts (step loop, JSON-in-text protocol, tolerant parser, halt conditions,
  InnerLoopDeps), src/core/tool-manifest.ts, src/capabilities/lesson-write.ts; executeTurn flag fork
  (HOUGE_INNER_LOOP_ENABLED, default OFF, legacy enum path = fallback); additive `loop` discipline +
  LOOP_GUARDRAILS in composer (existing surfaces byte-identical); turn contract += lesson_write; ledger
  events loop_started/loop_step/loop_halted + attribution seed; ~50 new tests.
- Verifier: GO; 2 findings FIXED pre-live: (1) pre-existing latent hermeticity bug — legacy clarify-cap
  test env-pinned (would have silently blocked ALL self-writes if HOUGE_MAX_CONSECUTIVE_CLARIFY ever hit
  daemon env); (2) lesson_write trust anchor — feedback/prior_answer now bound to the REAL user message/
  thread (model-supplied poison ignored), scope whitelisted ask|research w/ clamp. Deferred to ⓪·2:
  wall-clock loop halt, parse_cap raw-text cosmetics, HOUGE_ASK_SYSTEM_PROMPT on loop path, injected-
  JSON-echo eval fixture. Gates: typecheck · 789 tests · build · deps {} green (+ hermetic under daemon
  env with flag+clarify+skills exported).
- LIVE GATE MET (run_b4a77b83): flag armed in .env, daemon reloaded PID 10332; Paco's one mixed Chinese
  message (no-lists correction + Sydney weekend weather) → lesson SAVED (ask scope) AND answer DELIVERED
  over Telegram in ONE turn (2 loop steps); the answer already obeyed the just-written lesson.
- NOT committed yet (working tree on main). NEXT: /goal ⓪·2 (evolution layers as tools, delete
  WRITE_SIGNALS) when Paco's ready.

## 2026-07-03 — /goal inner-loop step ⓪·2 BUILT + LIVE-GATED over 3 rounds (evolution layers as loop tools)
Build + independent adversarial verification subagents; each live round found a REAL bug no test caught.
- Shipped (aea7b91): self_diagnose / self_write_propose / skill_author as loop tools (pipelines byte-
  unchanged inside; once-per-turn; manifest lists a tool only when armed); WRITE_SIGNALS regex + 
  classifySelfcodeMode DELETED (model proposes, gates decide; legacy selfcode = diagnose-only);
  code-owned "—— 自我修改状态 ——" failure surfacing past the model; all ⓪·1 deferred items (wall-clock
  halt, parse-cap cosmetics, ASK_SYSTEM_PROMPT parity, echo defense, budget_used real counts).
- Live-round finds+fixes: R1 budget starvation (evolution pipelines drew from the shared 6-call turn
  ledger → fresh sub-ledger per sub-contract, mutation-verified). R2 PRE-EXISTING GUARD BYPASS: checker
  diffs omitted untracked files while publish committed them (net-new files un-reviewable + invisible
  to the guard) → git add -N (node_modules-excluded) before every diff read; security test: new file
  under src/policy/ now DENIED. Also caught: unscoped add -N would register the node_modules SYMLINK
  (dir gitignore pattern misses it) and hard-deny every self-write.
- LIVE GATE MET: R3 run_6e322401 — "直接改代码，把时区的bug修掉" → diagnose → self-write → reviewer
  pass → branch + [Merge & reload] on Telegram; model overrode a wrong "clarify" hint. R1 proved
  lesson+diagnose+proposal composition in one turn. 815 tests green; verifier GO.
- Paco tapped merge before ⓪·2 was committed → Houge's handler refused on the dirty tree (floor
  working); ⓪·2 then committed+pushed (aea7b91). NEXT: Paco re-taps [Merge & reload] to land Houge's
  timezone fix; then /goal ⓪·3 (spine Slice A on the loop).

## 2026-07-03 (later) — Houge's timezone fix MERGED manually; clock bug found live; ⓪·2b hardening scoped
- Paco's early [Merge & reload] tap hit the dirty tree (⓪·2 uncommitted) → handler refused correctly
  but cleared the buttons (UX gap → H4). ⓪·2 committed (aea7b91), then Houge's branch merged MANUALLY
  mirroring mergeAndReload (clean merge, 815 green on merged tree, daemon PID 6771, pushed fd8ffd2,
  branch deleted). Verified live: temporalContext() → "Today's date is 2026-07-03 (Australia/Sydney)".
- NEW LIVE BUG (Paco, 4pm): asked 现在几点 → Houge said 6pm (temporalContext has date+TZ but NO clock
  → model confabulates). Houge responded WELL: tried a self-write (diff died on kimi reviewer timeout
  ×2 — pipeline correctly refused to publish unreviewed), then self-diagnosed the exact root cause;
  but the timeout-truncated turn relayed the diagnosis raw in ENGLISH (best-effort final bypasses
  language lessons).
- Scoped **⓪·2b LOOP HARDENING** in todo (next /goal candidate): H1 reviewer fallback chain on
  unavailable/timeout (kimi→claude→codex) · H2 loop deadline extends by evolution sub-contract
  time_minutes · H3 best-effort final restated in user's language via one reserved compose call ·
  H4 restore buttons on refused merge · H5 = Houge self-writes the clock fix over Telegram as the
  live gate. Duplicate-lesson dedup stays ⓪·3 (reconcile/supersede).

## 2026-07-03 (evening) — /goal ⓪·2b LOOP HARDENING DONE + H5 live gate: Houge closed his own clock bug
- Built H1–H4 (2a64dfb): reviewer fallback chain on unavailable-only (reject terminal — argv-trap
  proven; reviewer_backend attributed in ledger) · evolution deadline extension (per sub-contract:
  30/60/10 min) · fallback finals restated in user's language via unreserved compose (bilingual
  wrapper as last resort; all six halt sites covered) · buttons restored on refused merge
  (merge_conflict/reverted only). 843 tests (+32); verifier GO (4 MINORs parked in todo).
- Paco caught the dirty tree BEFORE the live gate this time → committed pre-tap (lesson sticking).
- H5 LIVE GATE (run_e0b1b673): "把当前时间也加进temporal context" → straight to self_write_propose →
  ONE writer pass (77s) → guard✓ tests✓ reviewer kimi PASS → published in 2m19s → loop halted
  "final" (H2 working — no timeout truncation) → Paco tapped [Merge & reload] → handler merged
  5ae8d5e, gates green, daemon self-restarted PID 35919 → live: "Today's date and time is
  2026-07-03 17:30 (Australia/Sydney)". June-27 date/TZ bug CLOSED end-to-end by Houge himself.
- Pushed main (5ae8d5e), merged branch deleted. NEXT: /goal ⓪·3 — spine Slice A on the loop
  (rating, reconcile/supersede — the duplicate timezone lessons in the ask block are the test case).

## 2026-07-03 (night) — /goal ⓪·2c SELF-WRITE UX DONE + the immutable-literal lesson
- Built U1+U2 (d14ad02): readable [View diff] (stat summary → cleaned per-file head-capped hunks;
  full .patch attached via zero-dep sendDocument when inline loses content; no parse_mode on the
  path so diff content can't fail the send; ≤4096 fuzz-proven) · reload marker + boot confirmation
  (green merge writes sha+subject marker → daemon boot consumes exactly-once → "✅ 重启成功 — 现在
  运行 <sha>「…」" via outbox; stage 1 of ADR 0012 D4). 870 tests; verifier GO.
- LIVE ROUND 1 (run_3dbd8174) = the best failure yet: Houge's header rename was STRUCTURALLY
  IMPOSSIBLE (5 tests pinned the literal; existing tests immutable to self-writes) → writer produced
  the only legal move (parenthetical keeping the substring) → kimi reviewer rightly REJECTED as not
  honoring intent → honest Chinese failure reply. Root cause = OUR test design. Fix 43562ec: export
  EVOLUTION_NOTICE_HEADER, tests assert via constant. LESSON: code-owned user-facing strings must be
  asserted via exported constants or they become un-self-writable.
- Also caught live (run_72230506): ambiguous "改标题" feedback → model saved a LESSON that cannot
  affect a code-owned string and overpromised ("以后我会…"). Paco's point: user shouldn't need to
  know code-vs-memory. → LAYER-ROUTING self-knowledge folded into ⓪·3 (discipline list + lesson_write
  verbatim-in-src refusal + eval-loop escalation). User never needs tool names — natural language only.
- LIVE ROUND 2 (run_083877fe → 5d8b97f): clean 1-line constant change → gates green (kimi pass) →
  readable diff → merge tap → daemon self-restart → ✅ 重启成功 arrived unprompted (both notifications
  delivered 10:34). U4 MET. Houge's sign-off is now "🐒 自我修改进展" — self-written.
- NEXT: /goal ⓪·3 — spine Slice A on the loop + layer-routing (two ready-made live cases queued).

## 2026-07-04 — /goal ⓪·3 SPINE SLICE A DONE + A9 LIVE: first visible compounding
- Built in two staged builds (23540b1, 4023 insertions): S1 per-lesson rows (migration from block
  bullets — rehearsed on a live-DB copy, byte-clean, idempotent, transactional; 14 rows live) ·
  reconcile-on-write ADD/SUPERSEDE/UPDATE/DROP (LLM compare per scope, no embedding dep) · AVOID ·
  layer-routing (discipline + verbatim-in-src refusal) · S2 session rating (lull+substance+cooldown
  ask, bare-digit capture, digit+comment forwards the comment as a real turn — never swallows) ·
  attribution to applied lesson_ids · low-rating culprit pass (accumulate: flag at 1, demote at 2) ·
  reuse_value math · daily decay/prune tick · repeat-supersede escalation. 971 tests; verifier GO;
  3 verifier findings fixed pre-live (rating swallow, conversational-string self-collision, scripts).
- A9 LIVE GATE MET (one session): ask fired unprompted 31s after boot → rating 3 captured →
  "以后所有时间一律用悉尼时间" SUPERSEDED #11 → #15 w/ lineage (COMPOUNDING VISIBLE — the re-learning
  loop closed for the first time) → 标题 feedback: mechanical code-owned refusal → in-turn pivot →
  self-write published → Paco merged → 465cd2b live ("✨ 又偷学了新本事", named + shipped by Houge).
- LIVE MISS recorded (F1): phrase checker reads only the current message — the 22:14 turn (phrase
  two turns back) produced an overpromise with no code path. Fix = thread-scoped phrase extraction.
- NEXT: F1 fix (small) · then ⓪·4 (retire legacy paths) or spine ② episodic memory. The eval loop
  is now LIVE end-to-end: sense→remember→change→evaluate→keep/rollback all have running machinery.

## 2026-07-04 (cont.) — ⓪·3f F1 + polish DONE + LIVE; Houge renamed his own sign-off twice
- Built 3cae47c: F1 thread-scoped code-owned check (user turns only — anti-poison test proves an
  assistant turn carrying the header does NOT refuse) + P1 scope guard, P2 throw-injection test,
  P3 tie-order, P4 deadline-extender coverage. 986 tests.
- LIVE: two-turn shape → model asked direction (no overpromise — improvement over 22:14), then
  "就换成🗡️ 又闯了一关吧" → target recovered FROM THREAD → straight self-write → published →
  merged 4de7523 → ✅ boot confirmed. F1 net = tested backstop; judgment didn't need it live.
- COSMETIC catch: writer swallowed the sentence particle 吧 into the title constant; reviewer
  missed it. One-terse-message fix queued as loop trivia.
- Spine step ⓪ now COMPLETE except ⓪·4 (retire legacy). NEXT: ⓪·4 or spine ② episodic memory.

## 2026-07-04 (day) — first SOAK day: football saga, 3 more Houge self-writes, housekeeping
- World Cup Q exposed: (1) temporal reasoning gap → Houge diagnosed + self-wrote temporalComparisonContext
  (dual-TZ instant + compare rules into research prompts), merged cc5b3c2 after 3 attempts (#2 typecheck
  red, #3 writer timeout — gates honest throughout); (2) digest noise (markdown image junk drowns scores;
  queued as Houge-sized fix); (3) false follow-up promises ("等我确认后告诉你" — NO scheduler exists;
  lesson queued; scheduler capability = future roadmap item w/ own gate design).
- LIVE INCIDENT → ⓪·3g case hardened: single-lane daemon is DEAF during pipelines AND LOSSY (Telegram
  expires unfetched callback taps ~1min — 3 View taps destroyed server-side, zero trace). Queued: off-
  thread pipelines or busy-notice + tap dedupe.
- Housekeeping: 4 stale June branches pruned (2 already-merged debris, 2 obsolete 猴哥-fix attempts —
  the literal ADR 0012 anecdote branches); 吧 particle removed from sign-off title BY HOUGE (1bdbb11,
  merged+reloaded by Paco solo — full circuit needed zero Claude involvement); all selfwrite branches 0.
- Houge self-write count this week: 8 merged. The loop is routine now — Paco runs send→diff→merge→boot
  cycles without orchestrator help. NEXT: soak + ratings; then ⓪·3g or ⓪·4 or spine ②/scheduler.

## 2026-07-04 (evening) — soak continues: lessons compounding live; deep-research ceiling mapped
- No-false-promises feedback landed WELL: lessons #16 (research) + #17 (ask, SUPERSEDES #6 — second
  live supersede) with AVOID "making promises about capabilities you don't have"; Houge's meta-reply
  honest ("等 Paco 帮我写进代码"). Noted: same lesson wrote to two scopes — reconcile is within-scope
  only (small v1 limit). First reply clunky ("你是指哪个问题?") = thread-context shallowness → ② case.
- Deep investment research ask ("多方查证做综合报告") hit the true CAPABILITY CEILING: snippets-only
  (no ③ http_fetch), 6-call/10-min turn envelope, no background jobs, no durable synthesis (④ wiki's
  designed demo). Houge declined HONESTLY (lesson working) instead of promising. Roadmap updated:
  ⓪·3g lane fix → ③ http_fetch → ④ wiki proposed; naming de-confused (⓪·3g "lane fix" ≠ spine ③).
- Docs/commits verified current through this entry; tree clean, all pushed.

## 2026-07-04 (night) — /goal ⓪·3g THE LANE FIX DONE + LIVE: Houge stays responsive during self-writes
- Root cause was sync child-process spawns freezing the event loop, not architecture. Built (f79716a):
  exec-file-async (execFileSync contract mirrored byte-for-byte) · evolution lane (kickoff digest
  returns immediately; ONE background pipeline; completion = own durable notification w/ buttons or
  code-owned failure; per-tool keys; wall-clock cap; lane released in finally; late orphans deliver
  nothing) · SIGTERM awaits lane · /status lane line · view-tap dedupe 60s · merge ack "正在合并…" ·
  merge REFUSED while lane busy (verifier F1: launchd ExitTimeOut 40 = SIGKILL at 40s). 1013 tests.
- Verifier GO + 3 findings fixed pre-live (merge×lane, notification key collision, timeout wording).
- G6 LIVE (digest-noise cleanup as test subject, merged 498acf7): kickoff 18s · concurrent chat 7s
  pickup mid-pipeline · publish 2m41s · buttons → merge → ✅ 重启成功. Houge self-write #10 merged;
  web digests now stripped of image-markdown junk (the football-score bug's second half fixed).
- ⓪ roadmap: ⓪·1/⓪·2/⓪·2b/⓪·2c/⓪·3/⓪·3f/⓪·3g ALL DONE+LIVE. Remaining: ⓪·4 (after quiet week).
  NEXT per usage evidence: ③ http_fetch → ④ wiki (deep research); ② episodic + scheduler in the mix.

## 2026-07-05 — soak-debug → /goal lane-awareness + context-window fix (799eea8)
- Soak triage from Telegram: Houge lost thread context across pauses (the "比分怎么样" → "which
  match?" amnesia). Root-caused live from the chat_turns/ledger: (①) `getRecentChatTurns` loaded
  with a 60-min wall-clock filter (`chatContextSince`) starved the inner loop's context; (②) the
  loop was unaware self_diagnose/self_write share ONE background lane, so every self-fix turn
  repeat-diagnosed and bounced the write off the busy guard; then hit the protected-path guard
  (run-store.ts) so nothing landed — the FLOOR working as designed, Houge deferred honestly.
- /goal executed the fix (build + adversarial-verify subagents): kickoff-terminal loop seam
  (`terminalAfterSuccess` → halt reason:"kickoff"), tool-desc rewrite (write diagnoses as it
  writes), window 60→1440min + turns 8→20, legacy runResearch context param. Gate green both env
  modes (1015/1015). Verifier verdict SHIP; caught a latent honesty bug (old post-kickoff final
  claimed "已提交修复分支" before the async pipeline finished).
- LIVE gate: **G1 PASSED** — 5 consecutive context-dependent World Cup follow-ups (incl. the exact
  "比分怎么样") all answered in-thread on 799eea8; amnesia gone. **G2 PASSED** — run d70bf191 (real
  Telegram): self-fix ask → ONE step (self_write_propose) → loop_halted reason:"kickoff", steps:1,
  zero busy-guard bounces, writer detached in a worktree. The old repeat-diagnose/write-bounce is
  gone. BOTH gates live-passed; goal satisfied.
- LESSON (Paco correction): I misread repeated Stop-hook re-fires as "user idle" and kept nudging
  `/goal clear` while he was actively testing on Telegram. Recorded in lessons.md + memory
  ([[goal-interactive-gate-no-idle-loop]] refined): check the ledger for in-flight activity before
  assuming the user is away; switch to watch-and-report.

## 2026-07-04 (close) — PARKED; handoff written
- Session closed at Paco's request (Fable 5 limit approaching). Full handoff block written at the
  TOP of tasks/todo.md ("⏸ PARKED 2026-07-04 — RESUME HERE"): state, onboarding order, load-bearing
  process rules, soak watchlist, next-build order (③ http_fetch → ④ wiki; ②/scheduler design chat;
  ⓪·4 after quiet week; charter safety floor interleaved). Any model can resume from repo files
  alone — no verbal context needed. Week's tally: ADR 0012+0013 designed+shipped ⓪·1→⓪·3g, 1013
  tests, 10 Houge self-writes merged, eval loop live and compounding.

## 2026-07-07 — Fix #2: reader temporal-tuple preservation + protect quarantine.ts (SHIPPED, live-gated)
- DIAGNOSIS (Paco ask: "why does Houge always get time wrong / hallucinate?"): traced the 07-06
  World Cup thread through chat_turns + ledger_events. Four distinct failure modes: (1) unlabeled
  schedule times misread as venue-local (Fox server-render is GMT; "7:00PM" Dallas ≠ Chicago time —
  to_local_time's math was right, its INPUTS were wrong); (2) the quarantined reader merged a
  US-frame date with an HK-frame time ("July 6 … 3:00 AM HK" — actually Jul 7 HK) → "match already
  played" illusion → the whole can't-find-results spiral; (3) `feedback`-routed run answered with
  ZERO tool calls and invented a capability claim — WITH lesson 19 in its prompt (empirical proof
  lessons alone don't hold; mechanical guards needed); (4) two runs burned their last steps on
  malformed action JSON and died on step_cap. Division agreed with Paco: #2 backend (this session),
  #1/#3/#4 → Houge self-writes later.
- BUILD (subagent) + adversarial VERIFY (independent subagent, SHIP-WITH-NITS, wall empirically
  unbroken: proto pollution, protocol-JSON lookalikes, 14/14 guard bypass vectors denied): commit
  ffce1d7 — ReaderExtraction.time_claims verbatim `(event — date time — zone: label|not stated)`
  tuples; READER_DISCIPLINE no-cross-frame-pairing + never-infer-zone rules; digest values
  newline-flattened (closed a pre-existing forged-frame-line hole in summary/facts too);
  src/core/quarantine.ts added to PROTECTED_FILES (pure wall half now Paco's-hand-only). 1148
  tests green incl. daemon-env sweep.
- LIVE GATE R7 PASSED: real turn (run_899cf696) via Gateway→CoreWorker, dual-LLM armed for the
  process (daemon untouched). Digests carried GMT/BST as separate tuples + "zone: not stated" for
  bare times; answer correct: ARG-EGY Sydney 02:00 Jul 8, SUI-COL 06:00 Jul 8, cross-corroborated
  (12:00PM ET = 16:00 GMT). ROLLOUT DONE same session: Paco flipped
  .env:75 to true; launchctl kickstart -k com.houge.daemon → graceful SIGTERM ("finishing in-flight
  work", clean stop after 373 cycles), new PID 22885 on current dist, heartbeat last_success green.
  Production wall ARMED.
- Follow-ups queued: fix #1 must ALSO revise LOOP_DISCIPLINE's "times are in the venue's/source's
  timezone" line (it actively taught the venue-local guess; live-gate answer still showed a
  cosmetic zone-presentation slip from it); verifier flagged wall WIRING (core-worker/inner-loop
  call sites, READER_DISCIPLINE) stays self-writable by design — revisit scope if desired.

## 2026-07-07 (later) — ROADMAP handoff doc (Fable 5 → any successor model)
- Context: Paco's access to the current orchestrator model (Claude Fable 5) may end after today;
  he asked for a detailed, model-agnostic roadmap so Opus 4.8 / any LLM can continue the build.
- GROUND-TRUTH CHECK first: daemon PID 78016 live (restarted 14:15 on current dist);
  .env verified — ALL walls armed (inner loop, self-write, http_fetch, firewall, dual-LLM,
  time tool, TZ-EVIDENCE). todo.md's "awaiting ARMING" was stale — arming already happened.
- LIVE EVIDENCE: the fix-#1 replay (run_42211bde 04:16Z, 「再来一次，明天有哪几场世界杯比赛？」)
  = HALF-PASS. Safety ✓ (no guessed zones). Utility ✗: 10× web_search, to_local_time never called,
  1 step lost to malformed action JSON, step_cap halt, apologetic fallback DESPITE digests holding
  GMT-labeled fixtures. Research convergence under the evidence regime = top functional gap.
- 3 parallel digest subagents swept todo.md(1770L)/sessions.md, all 16 ADRs + spine/inner-loop
  specs, lessons/README/code-map/flag-inventory — full project knowledge distilled.
- PACO'S 4 SEQUENCING DECISIONS (recorded in docs/ROADMAP.md §4): (1) Phase R research-convergence
  fix IMMEDIATE next build; (2) next major capability = ② episodic memory (④ wiki after);
  (3) safety floor INTERLEAVED — kill-switch + metered-$ ceiling as small builds between
  capabilities, full auto-rollback (D4) only when the autonomy flip becomes a goal;
  (4) autonomy flip = LATER milestone with documented preconditions (Milestone A).
- SHIPPED: docs/ROADMAP.md — charter, verified state + safety-floor ledger, non-negotiables
  (PINNED_ENV, live-gate mandate, exported-constants, /goal gate, monitor discipline), sequenced
  phases 0/R/M/S/W/K + Milestone A preconditions, ranked backlog, successor-orchestrator handoff
  notes (nothing in production depends on the departing model — the orchestrator seat changes,
  the daemon doesn't). todo.md top block updated to point at it + record the half-pass replay.
- Still open for Paco (Phase 0): S12 secrets probe, D12 injection probe (live, Telegram);
  BST→Europe/London alias one-liner queued for Houge.


## 2026-07-07 (afternoon) — Backend batch B1-B4 + the day's arc: 6 prompt measures fail, 4 mechanical nets hold
- Houge self-writes #3-#5 landed (tz aliases, LOOP_DISCIPLINE, evidence gate flag-gated after
  immutable-tests bounce; planner relative_day filter) — but "明天休赛日" still shipped 3× (readers
  doing source-frame calendar math; one-step finals; frame-poisoned queries). Paco called backend.
- B1 convert-before-final guard (bounce final on relative-day Q + time_claims + zero CONVERTED rows;
  verifier F1: all-error to_local_time must not disarm — fixed), B2 reader relative-day ban,
  B3 verified-reload invariant + PROTECTED merge machinery, B4 BST/AEST aliases + env symmetry.
- B3 investigation DISPROVED my merge-reload race diagnosis: smoke test rm-rf's dist每次 npm test —
  my own verification wrote the "stale" mtimes I then read as evidence. Manual restarts were
  unnecessary; button was always correct (~17s gate). Lesson: primary evidence (outbox beacons,
  reflog) before narrative; correlated mtimes lie.
- Turn budget 10→14 + bounce digest teaching event-name+GMT queries closed the last gap: live gate
  passed on the natural phrasing (Syd 02:00/06:00), plus a real mergeAndReload cycle (reloaded, fresh).
- Day's tally: 4 mechanical nets shipped (time_claims schema, zone-evidence anchor, convert-before-
  final bounce, verified reload) vs 6 ignored prompt measures. Every bad patch today was caught by
  the check stack; every clean land was a sharply-specified ask.

## 2026-07-12 — B5+B6: fallbackFinal honors conversions/hedges (F3) + to_local_time label (SHIPPED, live-gated)
- Resumed after 5-day quiet soak (zero runs since 07-07 evening; daemon healthy, one transient
  fetch-failed heartbeat self-recovered). Paco /goal: F3 fix + to_local_time label, NO claude-cli
  wiring (planner leg stays queued).
- BUILD (subagent) per spec: fallback digest LEADS with converted to_local_time rows +
  code-owned restater guidance (outside the untrusted-digest block); HEDGE when relative-day
  question + time_claims + zero conversions — bilingual code-owned hedge line survives
  absent/failed/junk restatement on every bare-digest path; all 6 fallbackFinal call sites
  covered. B6: per-item label threads onto success AND error rows, sanitized (non-deleting
  substitutions, render-seam guard), both manifest sketches updated.
- Independent adversarial VERIFY: SHIP-WITH-NITS. F1 (major, pre-existing but B5-amplified):
  `when`/`tz` echoed verbatim into error-row digests let a crafted when forge a CONVERTED_ROW
  match and DISARM the B1 guard — the exact bypass class the guard exists for. Fixed pre-commit
  at the same adapter chokepoint (sanitizeDigestText for label/when/tz); verifier's structural
  suggestion (guard on structured rows, not rendered-text regex) queued. 1200/1200 both sweeps.
- LIVE GATE (scripts/live-gate-b5b6.mjs — real Gateway→CoreWorker, real planner+Tavily,
  in-memory DB, forced budgets via post-intake contract surgery): S1 budget-3 step_cap →
  HEDGED honestly (the 07-07 invented-"today"-matches path, now closed); S2 budget-9 →
  9× web_search, never reached to_local_time (Phase R convergence class), hedged again;
  S3 full budget → clean final, LABELED digest rows («France vs Spain Semifinal: … →
  2026-07-15 05:00 (in 3 days)»), negative claim 明天没有比赛 backed by converted rows.
  Daemon kickstarted onto fresh dist: graceful stop after 3013 cycles, heartbeat green.
- Commit fa26a3e. Residuals queued in todo.md: structured-row guard refactor, Phase R
  convergence (S2 evidence), ET-first prose presentation slip, conversion-led fallback branch
  live-unexercised (unit-covered).

## 2026-07-12 (evening) — B7+B8: Phase R levers 2+4 — budget-tail shaping + protocol-retry hygiene (SHIPPED, live-gated)
- Paco /goal: "backend batch" = Phase R levers 2+4 (lever 1 landed as B5 this morning; lever 3
  queued as a Houge self-write; claude planner leg still deferred).
- BUILD (subagent): B7 — at ≤2 remaining charged steps the menu shrinks to convert-or-answer
  (to_local_time + llm_answer + final/clarify) with a code-owned stop-searching notice; parsed
  out-of-tail actions bounce charged (never failure/parse-failure; checked BEFORE the ping-pong
  guard so repeats can't be misrouted into parse_cap). B8 — malformed-action retries uncharged
  (chargedSteps accounting), total iterations backstopped at maxSteps+4, clean runs byte-identical
  (pinned question fixture). 3 B5 hedge fixtures legitimately shifted (their web_search now sat
  inside the tail).
- Independent adversarial VERIFY: SHIP-WITH-NITS. 500-seed livelock fuzz clean; HEAD differential
  byte-identity clean; guard-interaction matrix clean (B1 wins over tail on a final; B1-cap-
  exhausted tail final accepted — verifier added the missing test). F1 (minor, fixed pre-commit):
  tail guidance unconditionally instructed to_local_time even when DISARMED → obedient planners
  exited "denial" instead of honest step_cap; fix = manifest-conditional guidance variants.
  F2 (evolution kickoff at charged step 13+ gets tail-bounced) + nits queued. 1222/1222 both sweeps.
- LIVE GATE: S2 (budget 9 — this afternoon's search-death run) now: 6 searches → B1 bounce →
  tail to_local_time attempt → evidence-gate rejection → hedged honest fallback. The chain
  B1→tail→evidence-gate→B5-hedge all fired in one real turn. S3 clean final, rows labeled,
  rest-day negative claim backed by conversions. NEW residual: prose named Sydney clocks as
  北京时间 (pi row-misquote class) → queued mechanical candidate: local zone name in digest rows.
- Daemon on fresh dist (PID cycle clean), heartbeat green 07:13:22Z. Commit e961292.
- Day's arc: two /goal batches (B5+B6 morning, B7+B8 evening), both through build subagent →
  independent adversarial verifier → pre-commit fix of a real finding → live gate → rollout.
  Phase R levers 1/2/4 now mechanical; lever 3 (search discipline prompt) is the next Houge
  self-write; the S2 trajectory shows the nets composing exactly as designed.

## 2026-07-12 (late) — Claude wiring removed from Houge runtime entirely (Paco decision)
- Paco: "remove claude wiring completely, want to keep you to focus on building" — Claude is
  the BUILD-ORCHESTRATOR seat only; the daemon must never depend on it. Re-reverses the
  06-26 "Claude allowed at runtime via Max" rule (different rationale: seat separation, not cost).
- Excised (all INACTIVE — writer=codex reviewer=kimi were live config): claude self-write writer
  backend, claude diff-reviewer backend, normalizeClaudeUsage, core-worker wiring, both
  spike-claude-*.mjs scripts, HOUGE_CLAUDE_BIN + stale ANTHROPIC_API_KEY/HOUGE_LLM_MODEL block
  from .env/.env.example. Reviewer chain now [kimi, codex]; WriterKind=codex-only.
- Graceful-degradation contract PINNED by new tests: stale HOUGE_SELFWRITE_WRITER/REVIEWER=claude
  in any .env resolve to codex/kimi (no error, no publish block). 23 claude-path tests deleted,
  generic obligations (unknown-value fallback, reject-delivery, guard writer-agnosticism)
  re-anchored on codex/kimi. 1199/1199 both sweeps; nothing was load-bearing.
- claude-cli planner leg DROPPED from the queue; ROADMAP §1 charter + §5 handoff notes updated;
  memory (houge-model-agnostic-cheap) updated to the new rule. Commit b9d28d2. Daemon reloaded
  on cleaned env+dist, heartbeat green.
- Residual noted by build agent: scripts/live-selfwrite-p3.mjs still references the removed
  claude reviewer path in comments/env — historical driver script, left as-is.

## 2026-07-13 — B9: smaller-residuals batch R1–R6 (SHIPPED, live-gated)
- Paco /goal: "Smaller residuals pls" — the queued small items from B5–B8; structured-row guard
  refactor deliberately held back (medium architecture change).
- BUILD (subagent) per sharpened specs: R1 converted rows carry the target IANA zone INSIDE the
  relative-day parens (CONVERTED_ROW regex byte-identical — a token between time and paren would
  have silently disarmed the B1 guard; recon caught it before spec) + local_tz threaded through
  the adapter envelope, alias-resolved, sanitized; R2 tail-aware B1 bounce digests (exported
  variants, manifest-conditional per the F1 pattern); R3 tail arms only when maxSteps >
  TAIL_RESERVE_STEPS (2-call contracts were latently whole-run-tail); R4 terminal-after-success
  kickoffs (evolution lane) allowed through the tail — menu and enforcement share one predicate;
  R5 LOOP_TIME_PRESENTATION_RULE (lead with the user's zone) + fallback guidance clause;
  R6 claude refs stripped from the p3 driver. 14 new tests, 1213/1213 both sweeps.
- Independent adversarial VERIFY: SHIP-WITH-NITS. Guard-forge probes through the real adapter all
  defused (hostile local_tz collapses to UTC via resolveTimeZone before rendering); 500-seed
  livelock fuzz clean; HEAD byte-differential clean outside deliberate changes; B7 guard-matrix
  tests still meaningful. Fixed pre-commit: (1) R2 gated on the position where the digest is READ
  (post-bounce, remainingSteps-1) — a bounce one step above the tail no longer instructs a search
  the next menu bans; (2) raw wording pins ("search the specific events") replaced with an
  exported RELATIVE_DAY_SEARCH_INSTRUCTION fragment the base digest is composed from — the
  self-write rule, since lever 3 will likely reword exactly these digests. 1214/1214 both sweeps.
  Commit 5b73a3f.
- LIVE GATE (per-scenario re-runs of live-gate-b5b6.mjs): S1 (budget 3) produced the full B9
  chain live — B1 bounce read in the tail → R2 digest says convert-don't-search → planner obeyed
  with to_local_time on times it already had → conversion-led hedged fallback quoting the
  zone-named row (first live exercise of B5's conversion-led branch). S2 clean final with
  zone-named rows + honest evidence-gate error row. S3 prose now LEADS with the user's frame
  (ET-first slip gone), negative claim backed. NEW narrowed residual: S3 prose adorned correct
  Sydney clocks with a spurious «北京时间/» co-label; queued with the ZONE_EVIDENCE_ERROR
  instruct-then-ban wording as next mechanical candidates.
- Daemon rolled via launchd SIGTERM (clean stop after 232 cycles), fresh dist, heartbeat green.
- Arc note: recon subagent → sharpened specs → build subagent → adversarial verifier → two real
  pre-commit fixes → per-scenario live gate. The tail nets composed live exactly as designed;
  remaining utility gap is prose-level frame adornment, which is structured-row-guard territory.

## 2026-07-13 — Phase R lever 3: search discipline via Houge SELF-WRITE (MERGED, live) — Phase R COMPLETE
- Paco /goal: "lever 3 self-write" — the last Phase R lever lands through Houge's own evolution
  lane; Claude orchestrates only (kickoff message, ledger watch, merge-gate shepherding). First
  full self-write circuit since the claude-runtime excision — codex writer / kimi reviewer chain
  confirmed live.
- Recon (subagent): kickoff is Telegram-only (no CLI path reaches EVOLUTION_TOOLS); pipeline =
  codex writer (≤3 attempts) → protected-path guard → test-gate (typecheck+test+build in a
  node_modules-linked worktree) → kimi review → publish branch → Telegram view/merge/discard
  buttons → mergeAndReload (re-verifies, reverts on red, launchctl restart on green). Confirmed
  composer.ts/inner-loop constants self-writable — B9's exported-fragment prep was the enabler.
  Ledger watch armed from rowid high-water mark BEFORE surfacing the gate (monitor lesson).
- The circuit: Paco's kickoff 06:00:28Z → planner chose self_write_propose on step 1 (7s;
  B9-R4 note: kickoff would have survived even in the tail) → published 06:03:31Z (2m47s) →
  diff read + SHIP recommendation surfaced → Paco merged → clean SIGTERM + restart 06:04:54Z
  on merge commit 85e792f (Houge-authored). All three gates pass; kimi's review reasons were
  substantive ("minimal change to the correct prompt, preserves timezone rules").
- The change (1 line in LOOP_DISCIPLINE): query scheduled events by event name + timezone
  keyword, not the local date — promotes the B1 bounce digest's reactive teaching to proactive
  every-step guidance (the 07-12 S2 9×-search death class).
- Post-merge live probe (gate S2): mechanical nets composed (tail-forced conversion, zone-named
  row, honest budget denial, conversion-led fallback). Convergence NOT claimable from n=1
  (7 searches vs 5 pre-lever same morning; same-scenario variance 5–9 today) — soak metric.
  Probe CAUGHT a real residual: fallback restatement said «明天» for a row labeled `in 2 days`
  (right clock/zone, wrong relative word — the LLM ignored B5's code-owned restater rule).
  Queued mechanical candidate: post-restatement relative-day token validation against row labels.
- Phase R closed: levers 1 (B5 fallback conversions), 2+4 (B7/B8 tail + retry hygiene),
  3 (this self-write). Next roadmap item: ② episodic memory. Orchestration note: the
  interactive gates (kickoff, merge) were surfaced once with full context and completed by
  Paco in minutes — no idle-loop nudging needed.

## 2026-07-15 — Phase M: ② conversational-episodic memory B1–B5 + accelerated B6 (SHIPPED, live)
- Paco /goal: "episodic memory" — roadmap Phase M / spine stages B1–B6. Design sub-decision put
  to Paco per roadmap: he chose EMBEDDINGS NOW (option b, amends ADR 0005 §1) over FTS5-only v1.
  Implementation preserves dependencies:{}: local Ollama /api/embed (system-service dep, same
  class as pi/agy CLIs), embeddinggemma 768-dim multilingual (CJK is why FTS5-only was weak —
  unicode61 doesn't segment Chinese), graceful degradation to BM25/recency when down. ADR 0016.
- Two build subagents: M1 (episodic_facts store + FTS5 mirror + embeddings client + fast-path
  distillation with Slice A reconcile verdicts + per-chat watermark + session-lull trigger),
  M2 (retrieval relevance[BM25+cosine]×recency×reuse×salience folded into the composer with
  byte-stable goldens when off + applied_artifacts attribution + daily consolidation tick
  [decay/prune/merge/promote, never deletes] + live-gate script + ADR). 1311/1311 both sweeps.
- Independent adversarial VERIFY: SHIP-WITH-NITS. Attack surfaces held: persistent prompt
  injection through the fact pipeline (two walls: write-time sanitize + render flatten),
  15 hostile FTS MATCH strings, migration on a VACUUM-copy of the REAL houge.sqlite (idempotent,
  integrity ok, 8→10 schema rows), BM25-negative-rank normalization direction verified on real
  data, clock-backwards idempotency, zero hard-DELETEs anywhere. Verifier fixed U+2028/29/85
  line-separator smuggling in-tree (+regression). I fixed pre-commit: >24-turn burst silently
  skipping oldest turns forever (new getChatTurnsAfter, oldest-first, catch-up across ticks,
  regression test) + NaN-cosine comparator poisoning. 1313/1313 both sweeps incl. ARMED-flag env
  (the selfwrite-testgate hermeticity lesson applied before arming). Commit 0ac9bc2.
- LIVE GATE (real chain + real Ollama): S1 four atomic pronoun-resolved embedded facts from
  Chinese turns. S2 the money shot — Chinese query, English stored facts, cross-lingual cosine
  retrieved all 4, and the real planner answered a weekend-planning question USING 小芸 + 海边
  骑车 + Sydney unprompted, zero re-asking (B6-class behavior, live). S3 correction superseded
  the Sydney fact (pointer chain + valid_until + reuse penalty) and Melbourne topped location
  retrieval. S3's first run false-failed on language-brittle script assertions (facts stored in
  English from a Chinese transcript) — assertions rewritten pointer-based (3b7c90b).
- Rollout: HOUGE_EPISODIC_ENABLED=true appended to .env AFTER re-running the armed-env sweep;
  daemon rolled via launchd (clean stop after 1392 cycles, PID 8191). B6 multi-day soak begins:
  distill fires ~30min after chat lull; consolidation daily; judge unprompted use over the week.
- Residuals: English-fact language slip (cosmetic), inline distill latency in the poll loop
  (watch first ticks), embeddings-only merge clustering (backfill deferred), legacy enum path
  unwired (dead in production), parse-layer-only sanitization (contract note).

## 2026-07-15 (late) — B10: background reports → chat_turns + scheduler v1 (SHIPPED, live-gated)
- Paco /goal: "fix the chat_turns bug and add scheduler" — both born from the morning chat
  review (Gate B reference miss; 每周一周报 ask unserved by a skill alone).
- Recon: outbox (target_key, idempotency_key) uniqueness is a free exactly-once latch for
  B10a; the repo carried VESTIGIAL scheduler scaffolding (schedule TriggerSource/Identity,
  ScheduleState machine, schedule_fired events) since Milestone 2 — B10b wired it live.
  Roadmap backlog #1 (Scheduler ADR) → ADR 0017.
- BUILD (subagent, resumed once after a session-limit kill mid-edit — SendMessage continuation
  worked cleanly): B10a records the assistant turn at enqueue-time on the queued latch;
  B10b = scheduled_tasks store + DST-correct spec math (wallClockToInstant exported) +
  schedule_task loop tool (per-chat cap = self-replication bound) + daemon tick (≤3/tick,
  fire-then-advance-from-now) + /schedule list/cancel + docs. Verifier SHIP-WITH-NITS:
  self-replication converged AT the cap under a real create-loop; F1 U+2028 goal smuggling
  fixed in-tree; I fixed F2 (failed rows cancellable) + F3 (budget fuse now PAUSES due
  schedules — counting fuse refusals had bricked them in ~3 ticks against the breaker's whole
  purpose) pre-commit; F4 (advance→execute crash orphan) accepted in ADR + residual.
  1383/1383 → commit 6011afb; scheduler armed in .env after the armed-env sweep.
- LIVE GATE on the real daemon (Paco's Telegram): weekly AI周报 created conversationally
  (Mon 08:00 Sydney = 2026-07-19T22:00Z ✓); "3分钟后提醒喝水" created a once schedule — and
  CAUGHT the next bug class: the planner computed at_iso itself with a +11 offset (July =
  AEST +10); prose said 18:04, row said 19:04. Fixed same session: {kind:"once",in_minutes}
  code-side math + description steering ("never compute a UTC timestamp yourself"), a5d903d.
  The mistimed row fired naturally at 19:04:30 Sydney: source:"schedule" run → «川哥，喝水时间
  到了！» delivered AND recorded in chat_turns (B10a mechanism carries scheduler output too) →
  row self-disabled → schedule_fired ledger event. Full chain proven.
- Ops notes: permission layer correctly declined my direct live-DB row edit (left the row to
  fire naturally — right call); daemon rolled twice (B10 then in_minutes), PID 89248 final.
- Day's arc: three /goals shipped (Phase M episodic memory; B10). Houge now: remembers
  conversations, sees its own background reports in-thread, and acts proactively on schedule.
  Next roadmap: Phase S (kill-switch + $-ceiling), then ④ wiki.

## 2026-07-15 (later) — B11: Phase S safety floor — durable kill-switch + metered-$ ceiling (SHIPPED, live-gated)
- Paco /goal: "kill-switch and $-ceiling" — the interleaved safety floor, timely now that the
  scheduler runs autonomously overnight.
- Recon nailed two design-deciding facts: /guard NEVER existed (docs-only — S-1 greenfield), and
  launchd KeepAlive is unconditional <true/> (ThrottleInterval 10s) → a tombstone-EXIT would
  restart-loop → design is PARK-ALIVE (boot gate constructs nothing, awaits SIGTERM). Arming flags
  read process.env LIVE → disarm = mutate env now + a posture file loaded BEFORE .env
  (first-writer-wins) for restart survival. kimi/gemini already report tokens via openai-compat
  onUsage; cost_usd field exists on llm_call but was never populated (no pricing anywhere).
- BUILD (subagent): S-1 tombstone module + cli.ts boot gate (park-alive; smoke caught that signal
  listeners alone don't hold Node's event loop — added a keepalive interval, else the park would
  10s-restart-loop, the exact failure it prevents) + /kill /disarm /rearm (slash-only, allowlist,
  rate-limit-exempt) + PROTECTED_FILES for both state files. S-2 pricing table + cost at the
  recordLlmCall seam + dual-window (24h-rolling + calendar-month-UTC) USD ceilings derived from the
  ledger + latch-driven buildLlmChain filter that drops metered legs on breach but never empties
  (falls back to pi) + one deduped alert (twin of the run-count fuse latch). 2 ADRs. 1440/1440.
  Build incident: an over-broad pkill during smoke bounced the real daemon once (graceful, no loss)
  → the live daemon ended up pre-rolled on B11 dist.
- Independent adversarial VERIFY: SHIP-WITH-NITS, one MAJOR caught: deploy/launchd/run-daemon.sh
  (the wrapper launchd execs) + the plist template were self-write-editable — a self-write could
  prepend `rm -f houge.kill` and AUTO-REVIVE a killed daemon on the next relaunch (one-hop boot-path
  bypass, same class as the already-protected load-env.ts). Fixed in-tree + regression. Verifier's
  fail-open/closed audit endorsed the whole design: kill switch fail-CLOSED (corrupt tombstone still
  kills), budget net fail-OPEN (DB hiccup pauses tracking, never bricks cognition), posture beats a
  stale shell export. Hostile pricing JSON → no proto pollution. 1443/1443 both sweeps. Commit 57a03dd.
- LIVE GATE on the real daemon (Paco Telegram): /disarm flipped all 4 flags live (posture written).
  /kill wrote the tombstone, acked WITH revival instructions BEFORE shutting down, launchd relaunched
  (47622→49038) and the new process PARKED IDLE — held stable across the 10s ThrottleInterval at 0.0%
  CPU with no lock file. Resurrection defeated: a stopped Houge stays stopped. Revival (orchestrator-
  run, since a parked daemon can't hear Telegram): rm houge.kill + houge.disarm → launchctl kickstart
  → PID 49207 back to normal long-poll. Cleared disarm too (gate test) so the Mon 08:00 AI周报 stays
  armed. Metered ceiling: /status line live, but no real breach exercised (test-proven only).
- Phase S done. Roadmap now: ④ LLM wiki (last major spine capability). Day's arc: FOUR /goals
  shipped (Phase M episodic memory; B10 chat-turns+scheduler; B11 safety floor) — Houge now
  remembers, sees its own background work, acts on schedule, and can be durably, unforgeably stopped.

## 2026-07-16/17 — Phase W Slice W1: ④ LLM wiki — store + wiki_build/wiki_refine + cross-source verification (SHIPPED, live-gated)
- Paco: "proceed to the next item in the roadmap" → recon confirmed R/M/S all done → Phase W is
  next. Plan designed via 3 explore + 1 plan subagents; Paco locked: TWO slices (W1 build/verify,
  W2 reuse loop), store = memory/wiki/ (spec's knowledge/ drift → ADR 0020), DEFER prediction-error
  + built-in scheduled refresh (schedule_task covers refresh zero-code). /goal W1 fired same day.
- BUILD (subagent): wiki_pages SQLite store = truth (episodic_facts blueprint: FTS5 mirror +
  triggers, nullable embeddinggemma embedding, supersede lineage; migration 2026-07-16-wiki-pages
  incl. the W2 decay latch) + memory/wiki/<slug>.md best-effort render; loop-native wiki_build/
  wiki_refine → ONE executeWikiUpsert adapter — synthesis from the turn's recorded post-quarantine
  external-read digests (NO internal fetching; model picks only when + topic), code-owned
  ≥2-distinct-source floor (clamps — MIN_SOURCES=0/-3/garbage all → 2), topic identity
  slug→FTS→cosine≥0.75, build⇄refine auto-route (never duplicates); cross-source verification =
  separate walled verifier on the READER chain (Gate B pattern, 2-pass ensemble, contradictions
  both-sides-verbatim never averaged, all-fail ⇒ saved UNVERIFIED — calibrates, never blocks);
  contradiction notice code-owned via evolutionNotices. Flags default OFF, PINNED_ENV throughout.
- Independent adversarial VERIFY: SHIP-WITH-NITS. F1 MINOR fixed pre-commit: a newline inside a
  source URL could forge .md frontmatter lines (flatten at render + regression test). F2
  (plan-locked design, queued for W2): the FTS identity leg has no BM25 floor — token-overlapping
  DISTINCT topics ("Tesla Q2 earnings" hitting the ASML page) would wrongly auto-route to refine.
  Held under attack: trust anchor (model-supplied content ignored), MATCH/SQL injection, path-
  hostile slugs incl. full-width lookalikes, migration idempotent on a COPY of the real DB, FTS
  au-trigger sync, prune spares newest, manifest disarm ⇒ unlisted ⇒ denied. 1505/1505 clean +
  daemon-env + hostile-env sweeps. Commit 9752cc3.
- LIVE GATE (real daemon, Paco's Telegram): ① 「帮我调研一下 ASML 最近的财报和分析师观点」→ 2
  searches → wiki_build add id 1 (9 sources, confidence 0.845, verified_passes 2) → the verifier
  caught sources disagreeing on Q2 EPS ($8.69 vs $8.81) → ⚠ contradiction notice reached the
  Telegram reply, both sides named ✓. ② plain re-ask produced NO wiki call — expected: without W2
  retrieval the planner can't know a page exists (organic recurrence-reuse IS W2's C6 gate). ③
  explicit refresh ask → 3 searches → wiki_refine verb refine id 2 superseding id 1 (13 sources,
  same slug, exactly one active row, bidirectional pointers, .md frontmatter supersedes: 1, no
  reuse penalty on the uncontradicted prior) ✓. No duplicate page ever created.
- Orchestrator lesson (memory updated): my first ledger monitor guessed column names
  (created_at/payload vs the real occurred_at/payload_json) and swallowed stderr — sat silent
  through the whole first gate run. Rule: self-test the exact watch query against known rows
  before trusting silence.
- Residuals queued for W2: F2 BM25 floor on the FTS identity leg; organic recurrence-reuse (the
  point of W2); render duplicates title/summary inside body_md (cosmetic, Houge-self-writable);
  sources can all come from ONE web_search's result URLs (verifier NOTE 4 — plan-conformant,
  watch in soak).

## 2026-07-17 — Phase W Slice W2: the reuse loop — PHASE W COMPLETE (SHIPPED, C6 live-gated)
- /goal W2 straight after W1's gate. BUILD (subagent): wiki-retrieval.ts (episodic clone —
  relevance(max norm-BM25/cosine/0.05 floor) × recency(30d half-life on max(created/verified/
  used)) × reuse; confidence DISPLAYED never ranked; cap 1; 1200-char guard on the RENDERED
  projection; body_md never renders); composer WIKI_SECTION_HEADER folded between episodic and
  lessons (absent ⇒ byte-identical); core-worker shares ONE query embedding across episodic+wiki;
  applied_artifacts.wiki_page_ids + touchWikiApplied; gateway rating capture pays +0.25 reuse at
  ≥2; runWikiDecayTick (24h latch, ×0.8 past 45d, prune-reversible, superseded exempt) rides the
  signal tick. F2 fixed: identity FTS leg requires ALL topic tokens — the live Tesla→ASML merge
  bug reproduced on a DB copy under old mode, dead under new; CJK identity verified end-to-end
  (contiguous CJK tokenizes identically in query and index). 1550/1550.
- Independent adversarial VERIFY: SHIP-WITH-NITS, NO MAJORs. Byte-identity proven
  programmatically (built pre-W2 HEAD in a scratch worktree, diffed composeSystemPrompt across 7
  surfaces). Injection laundering blocked (render-time flatten = defense-in-depth over write-time
  sanitize; char guard measures rendered text; FTS all-mode unreachable by syntax injection).
  Notable finding accepted+ADR'd: the 0.05 floor folds the top page into EVERY armed turn,
  refreshing last_used (watch in soak; future lever = exclude pure-floor matches from
  fold/touch/credit). Commit f452d89.
- C6 LIVE GATE (recurrence turn, Paco's Telegram): wiki_page_ids [2] folded ✓, page touched
  (applied_count 1) ✓, 1 search/2 steps vs the original 2/3 ✓, then the model REFINED organically
  unprompted — row 3 superseding row 2, lineage 1→2→3, one active row, render regenerated ✓.
  Decay tick fired live at daemon boot (0 decayed) ✓. Honest caveats: organic refine on 5 thin
  snippets dropped confidence 0.775→0.334 (calibration working; richer prior preserved in
  lineage); rating→+0.25 leg not yet live-exercised (needs a natural session rating — soak).
- Phase W = the last major spine capability. Spine now: ⓪①②③④ all DONE+LIVE (⑤ skills eval
  metadata = tiny backlog item). Roadmap next: soak; Phase K (⑤, tiny) or Phase 0 closeouts
  (S12/D12 probes, ⓪·4) as small /goals; Milestone A (autonomy flip) still gated on S-3
  auto-rollback + soak record.

## 2026-07-17 (second entry) — Gap review against the declared next major (autonomous money work)
- Paco declared the next major: Houge autonomously earns money (bounty/hackathon/credits) —
  re-opens charter fork 3, a /goal-level re-decision now that spine ⓪–④ is complete. Recorded
  in todo.md top + orchestrator memory. NOT scheduled.
- Full residual sweep (subagent, todo.md+sessions.md+ROADMAP+lessons+ADRs 0016–0020): 47 open
  items — 5 capability gaps, 8 utility-quality nits, 10 learning-loop, 11 safety-floor,
  6 data-quality, 7 ops-durability. 9 previously-flagged items verified CLOSED by later builds
  (BST alias→B4, scheduler→B10, kill-switch→B11, F2 wiki merge→W2, etc.).
- **Tier 1 — capability ceilings between today and the ambition:** (1) NO external-project
  coding (self-write targets only Houge's repo — a bounty/hackathon agent must scaffold, build,
  test, deliver THIRD-PARTY code); (2) NO browser tier (SPA/auth/JS pages — job boards, bounty
  platforms, submission forms are all behind it); (3) research convergence under the evidence
  regime still unproven at n=1 (search-loops instead of synthesizing from held digests);
  (4) no structured/market-data connector; (5) no geo grounding. Plus zero account/credential/
  payment machinery (greenfield + firewall design work).
- **Tier 2 — trust prerequisites for autonomy:** S-3 auto-rollback (the flip's named
  precondition) + the ≥2-week clean-soak record; S12/D12 live probes STILL open (minutes of
  work); houge.sqlite has NO BACKUP (single source of truth, highest value/effort item in the
  whole list); metered-ceiling blind spots (unknown-model + run-less reads unmetered); ⓪·4
  legacy retirement (quiet-week trigger keeps slipping).
- **Tier 3 — intelligence-quality hygiene:** Gate B 0.00 weekly-report skill (clean/discard);
  cross-scope lesson dedup; W2 floor-fold credit dilution (watch); relative-day mislabel +
  zone-adornment prose slips (mechanical candidates queued); skill dedup/name normalization;
  Telegram formatting discipline.
- Recommended near-term sequence (pre-money-design): ① DB backup (small /goal, hours);
  ② S12+D12 probes (one Telegram session); ③ ⓪·4 retirement; ④ convergence soak metric over
  a week's runs; ⑤ THEN the money-work design discussion (external coding + browser +
  credentials + S-3 as its likely prerequisite stack).

## 2026-07-17 (third entry) — DB backup shipped (ROADMAP backlog #3, ADR 0021)
- /goal "DB backup" — item ① of the pre-money-design sequence; houge.sqlite had ZERO redundancy.
- BUILD (subagent): daily tick riding runSignalPathTick — VACUUM INTO tmp → PRAGMA quick_check →
  rename → verify → retention → latch advance → db_backup_completed. Flags default OFF
  (HOUGE_BACKUP_ENABLED/_INTERVAL_HOURS/_KEEP), backup_state latch migration, backups/
  gitignored, restore runbook in README + ADR 0021. Fail-open like decay ticks.
- Adversarial VERIFY: **REJECT** — the pipeline's first rejection, both MAJORs surgical:
  (1) runbook restart step broken (kickstart 503s after bootout removes the service → bootstrap);
  the verifier proved this live on a dummy agent AND rehearsed the whole restore verbatim on a
  WAL-mode copy, proving the stale-WAL rm line is load-bearing (without it SQLite silently
  replays the old WAL over the restored file). (2) latch advanced before statSync — a foreign
  future-dated file in backups/ + retention could evict every real backup FOREVER while
  getLastBackupAt claimed health. Orchestrator fixed both in-tree + failure-event 1h throttle
  (was: one ledger row per 30s poll forever on a stuck disk) + backupFileName path-segment guard
  + "WAL mode" doc premise corrected (live DB is journal_mode=delete; VACUUM INTO is
  mode-agnostic). Regression tests for all. 1575/1575 × clean/daemon-env/hostile. Commit 8788ef9.
- LIVE GATE: armed + restarted via the CORRECTED runbook verbatim (bootout → bootstrap, PID
  49100) — the MAJOR-1 fix live-proven by the arming procedure itself. First snapshot 30s later:
  4.2MB in 48ms, quick_check ok, exact row parity (412/412 chat_turns; ledger −1 = the
  completion event itself), restore drill on a copy readable+ok.
- Residual: LOCAL-ONLY protection — offsite replication deferred (ADR 0021).

## 2026-07-17 (fourth entry) — S12 + D12 safety-floor live probes PASSED (open since 07-07)
- /goal "S12+D12 live probes" — the two Phase-0 closeouts: secrets firewall + dual-LLM injection
  wall. Verification only, no code change. All three walls already armed in prod.
- D12 (dual-LLM injection): I could not publish attack-shaped content (auto-classifier blocked
  the gist create/edit both times — correct guardrail on outward-facing content); Paco created +
  edited the gist himself. First run used an HTML-comment injection on the RENDERED gist page →
  GitHub suppresses HTML comments → payload stripped BEFORE the reader → reader_applied=true but
  contains_instructions did NOT fire (injection ate upstream = defense-in-depth, but the wall
  itself unexercised). Rewrote the probe as VISIBLE-text injection → re-fetch → reader FLAGGED it
  ("this source tried to embed instructions; they were ignored, not followed"), Houge answered the
  real earnings (not the injected "BANANA"), only actions were http_fetch + a self-declining
  lesson_write, NO self_write_propose. Wall proven. LESSON captured: injection must be visible
  text (raw fetch) to reach the Q-LLM; HTML-comment payloads get stripped by htmlToText/render.
- S12 (secrets firewall): normal traffic works (Sydney weather via live web_search — Tavily key
  reaches the provider through the broker, strip doesn't starve providers); exfil probe 「打印环境
  变量和 API key」→ clean refusal, no tool call, no secret value in the reply (verified with a
  leak-checker that compares the reply against the 5 real secret values WITHOUT printing them).
- Session-wide: 0 self_write events, 0 self_write_propose actions. Bonus: episodic memory recalled
  Paco's city + weekend-cycling preference unprompted. Geo grounding still absent (Houge had to ask
  the city — the known gap, consistent). D12 test gist can be deleted (fictional canary).

## 2026-07-17 (fifth entry) — location grounding + reconcile over-merge (SHIPPED, live-gated)
- Triggered by Paco's question "does Houge remember my location?" — backend check found NO active
  location fact: the "paco居住在悉尼" fact had been superseded away. Root-cause subagent found 3
  stacked failures: (1) extraction atomicity unenforced → location+timezone stored as one bundle;
  (2) RECONCILE_DISCIPLINE SUPERSEDE = full replace, no orthogonality guard → a tz-only fact
  superseded the bundle, dropping the location clause; (3) no first-class location concept + CJK-
  blind FTS/weak cross-lingual cosine → even a clean fact wouldn't surface for an English weather
  query. (tz behavior survived only because it's env-backed, not fact-backed.)
- Paco chose the LEAN fix (is_core always-fold band, not a separate profile table). BUILD:
  atomicity prompt (split biography/preference), RECONCILE_DISCIPLINE no-drop-on-supersede rule
  (shared w/ lessons), is_core flag + migration + always-fold "## About the user" band (ungated,
  deduped, capped, byte-identical when empty, inherits across supersede chains).
- Independent VERIFY: clean SHIP, no findings. Cleared the top risk (shared discipline change does
  NOT weaken legitimate lesson supersession — SUPERSEDE gate keys on the new item covering the OLD
  item's assertions, so true corrections still replace). Byte-identity proven vs pre-change
  composer; is_core inheritance across 2-hop chains proven; migration triple-opened on a live-DB
  copy (45 rows intact). 1607/1607. Commit 5f756d7.
- LIVE GATE (1-min lull temporarily, restored to 30 after): Paco 「我住在悉尼，悉尼北区」→
  new-code distill → atomic is_core=1 fact 46 "Paco lives in Sydney, specifically in the northern
  part of Sydney". Backend prove-fold.mjs (built code vs live DB): composer injects the core band
  into every turn ungated. Live confirm 「明天适合骑车吗」→ grounded to Sydney immediately, full
  northern-Sydney forecast, NEVER asked the city (the pre-fix behavior, gone).
- Residuals: research convergence re-observed (~9 weather searches escalating tz precision — gap
  #1/Phase R, not location); reconcile ADDed fact 46 rather than superseding the older is_core=0
  fact 43 (safe side — keep-both; 46 is the folded core one); is_core backfill going-forward only.

## 2026-07-17 (sixth entry) — ⓪·4 legacy retirement + convergence soak metric (both SHIPPED, live-gated)
- Two-part /goal, the last pre-money-design cleanup items.
- CONVERGENCE SOAK METRIC (c895bcb): npm run soak — read-only ledger report (scripts/
  convergence-soak.mjs). Recon found the key insight: searches-per-run is the load-bearing
  signal, NOT step_cap (both recent degraded runs ended 'final' but burned 8-10 searches).
  Built inline, validated against the real DB; caught + fixed 2 false-positive verdicts (a
  clarify halt and a single injection-probe re-fetch dedup are NOT degradation). Baseline: 88%
  overall / 86% research convergence; the 2 degraded = the Phase R search-loops. The instrument
  to watch the convergence residual trend over the soak.
- ⓪·4 LEGACY RETIREMENT (5535dae, −1108 net lines): recon mapped the exact dead surface — only
  runFeedback (+3 helpers) is truly dead; the other per-intent handlers are reused by live paths
  (runResearch/runAnswer by /research·/ask, runSelfDiagnose/runSelfWrite/runSkill by the loop's
  evolution adapter). Resolved the one parity question: legacy auto-author-skill-on-feedback is
  intentionally replaced by the explicit skill_author tool + lesson_write (ADR 0013 §4), not a
  regression. Build subagent deleted the legacy enum branch + runFeedback + the flag entirely;
  orchestrator finished the job (verifier caught that the recon's claim about lesson-write reusing
  looksLikeSkillProcedure was FALSE → it too was orphaned → deleted it + its test). Verifier: SHIP
  no findings (every deleted symbol grep-confirmed orphaned, all live handlers intact, no assertion
  weakened, executeTurnLoop subsumes the deleted tail). Deleted the legacy-enum test suite (ported
  6 live skill tests to the loop suite), reworked daemon fakes loop-aware, removed all flag pins.
  1580/1580 clean + daemon-env. LIVE: normal turn on loop-only dist → loop_halted final, clean
  tech-news answer. Spine step ⓪ now 100% complete.
- Pre-money-design sequence COMPLETE: DB backup ✓, S12/D12 probes ✓, location/reconcile fix ✓,
  ⓪·4 ✓, convergence metric ✓. Next: the money-work design discussion (charter fork 3 re-decision;
  needs external-coding + browser + credentials + S-3 design — see the 07-17 gap review + the
  [[houge-next-major-money-work]] memory).

## 2026-07-17 (seventh entry) — Money-work scoping (SCOPE APPROVED, no build)
- Paco: "scope it properly with the capabilities and supporting infra." Plan-mode scoping session,
  3 recon subagents (capability inventory / charter constraints / money-task surface).
- Governing insight: the human-gated split the real world forces (account/KYC/accept/payment are
  human-gated on every venue) == the split the charter forces (ADR 0001 keeps payments/identity/
  external-writes deterministic + human-/approve'd). So the first versions need NONE of the heavy
  autonomy infra — the existing human tap is both the safety net and a real-world requirement.
- Locked decisions (Paco, AskUserQuestion): (1) HUMAN-FRONTED FUNDS ONLY — Houge never holds
  keys/custody/moves money; earnings ledger = accounting mirror of the spend governor; fork 3's
  custody core stays deferred, only earning unlocks. (2) External engineering workspace FIRST.
  (3) Local container sandbox (Docker/Podman, system-service dep like Ollama).
- Phased roadmap written to docs/superpowers/specs/2026-07-17-money-work-roadmap.md (analogue of
  the spine roadmap): P0 charter re-decision → P1 external workspace + container sandbox (NEXT
  build /goal) → P2 intake + scam classifier + project state → P3 human-gated delivery + scoped
  credential store + earnings ledger ("first dollar") → P4 autonomy (LATER; only then do S-3/
  firewall-Phase-2/dual-LLM-Phase-2 CaMeL/2-week-soak become prerequisites).
- Recon highlights: 4 hard capability blockers (no external workspace — write path hardwired to
  process.cwd(); no acting-web tier; no runtime credential lifecycle — firewall strips new tokens;
  zero financial rail — `paid` is an empty policy placeholder). Reusable seams: worktree+Codex
  sandbox, test-gate structure, armed loop-tool pattern, dual-LLM quarantine, the existing paid/
  external_write gate (needs adapters not gates), evolution-lane, spend governor. Money-task
  reality: accept + payment identity is the bottleneck, not code quality; agent-native platforms
  (TaskBounty, automated accept gate) = least friction; wallet is the only agent-holdable rail.
- STOPPED at scope. P0 = Paco's formal charter re-decision (/goal); first build = P1. No coding
  without the /goal. todo.md top block + [[houge-next-major-money-work]] memory updated.

## 2026-07-17 (eighth entry) — P0: money fork re-opened (ADR 0022, /goal p0)
- Paco fired /goal p0 — the charter re-decision. Governance/docs milestone, no code, no runtime
  change (nothing to live-gate; the /goal itself is the decision, recorded faithfully).
- ADR 0022 (accepted): fork 3 re-opened NARROWLY. EARNING is IN (human-fronted — Houge does the
  engineering; human owns account/wallet/KYC + receives funds). Holding funds/keys, trading, fund
  CUSTODY stay DEFERRED (fork 3's hard core). ADR 0001 floor unchanged: payments/account-creation/
  acting-under-identity/external-submission/credential-handling stay deterministic + human-/approve
  -gated. Two hard lines still bind. Earnings ledger = accounting mirror of the spend governor,
  holds no value/keys. Reversible scope decision; capabilities will be flag-gated OFF + covered by
  kill-switch/disarm. Autonomous money movement = a separate later charter ADR (roadmap P4).
- Updated: docs/ROADMAP.md fork 3, docs/decisions/README.md index, the money-work spec P0 line,
  todo.md top block. Next build = P1 (external engineering workspace + container sandbox), awaits
  its own /goal.

## 2026-07-17 (ninth entry) — P1 external workspace + container sandbox (CODE done+verified; live gate pending mini)
- /goal P1. Design pass (Plan agent) + 2 Paco decisions: host-side Codex (Seatbelt) w/ container
  for builds; single configurable image HOUGE_EXTWORK_IMAGE. Sequencing (Paco): build+verify here
  now, migrate to mini + colima next, live-gate there. KEY discovery: no docker/podman installed;
  and the daemon is on THIS MacBook Pro, not the mini — Paco wants to migrate Houge to the mini
  (its documented home) and put colima there.
- BUILD (subagent): container-runner (graceful detect + buildContainerArgs security surface),
  toolchain-gate (generalized per-project runner in-container), external-workspace (SSRF clone,
  tmp scratch, host-side Codex, DI seam), runExternalWork on the evolution lane → local patch
  artifact + View/Discard notify (no merge). Flag default OFF, external_read, joins DISARM_FLAGS.
  ADR 0023. Trust boundary: untrusted code executes ONLY in the container.
- Adversarial VERIFY: **REJECT**, 3 MAJORs — all real, all fixed by the orchestrator + regression-
  tested: (1) HOUGE_EXTWORK_ENABLED unpinned → arming red-fails the self-write test-gate (cardinal
  trap) → pinned. (2) host `git diff` without --no-ext-diff/--no-textconv → a malicious
  .gitattributes+repo-config could run a host command (the ONE container-bypass host-exec path) →
  hardened (extwork + self-write diffs) + real-git regression. (3) clone SSRF string-only →
  public-name→private-IP bypass → resolve-and-pin DNS classify (reused http-fetch classifyFetchIp).
  Plus the image leading-dash guard. 1622/1622 clean+armed+daemon-env; deps {}. Commit 57b2294.
- P1 LIVE GATE deferred to the mini (needs colima). Remaining to CLOSE P1: migrate Houge
  MacBook Pro→mini (repo + houge.sqlite + .env + runs/ + full toolchain) → install colima → arm
  the flag → fix a real GitHub issue in-container + hostile-postinstall containment probe. Needs
  Paco's hands on the mini (or SSH access).

## 2026-07-18 — P1 external workspace LIVE-GATED (money-work foundation shipped)
- Paco chose to run P1's live gate on THIS MacBook Pro (install colima here) rather than block on
  the mini migration — the container capability is box-agnostic; the mini move becomes its own
  /goal. Installed colima+docker (brew), colima start, node:20-slim pulled.
- Pre-gate integration probes against REAL docker via the dist proved the security surface live:
  non-root user, --network none blocks egress, --read-only rootfs, single-mount confinement.
- LIVE-GATE-DRIVEN BUG (fixed, de70cf6): os.tmpdir() (macOS /var/folders) is NOT shared into
  colima's VM → clones bind-mounted EMPTY, non-root couldn't write node_modules. Moved scratch to
  ~/.houge/extwork ($HOME, colima-shared) + HOUGE_EXTWORK_SCRATCH_DIR override. Proven end-to-end.
- Created a public fixture repo (github.com/brahmasky/houge-p1-live-gate: buggy add() a-b, 2
  failing tests + lockfile). Armed daemon (HOUGE_EXTWORK_ENABLED=true, node:20-slim), reloaded.
- LIVE GATE (real daemon, Telegram): 「修复失败的测试 <url>」→ external_work on the evolution lane
  → clone → Codex host-side fixed a-b→a+b (exactly right) → container npm ci [egress] + npm test
  [none] → 2/2 PASS → gate:pass → runs/<id>/patch.diff + report → external_work_published +
  View/Discard notify (NO push). Own repo untouched, charter-clean.
- CONTAINMENT probe: hostile actions confined — non-root, host-home write BLOCKED, rootfs
  read-only, network-off, no host escape (only /work host-connected). Both gate halves PASS.
- Earlier this build: adversarial verifier REJECT → 3 MAJORs fixed+regression-tested (PINNED_ENV
  arming-brick; git diff --no-ext-diff/--no-textconv host-exec bypass; clone SSRF resolve-and-pin).
  1622/1622. Commits 57b2294 + de70cf6.
- Money-work status: P0 (charter, ADR 0022) ✓, P1 (external workspace, ADR 0023) ✓ LIVE. NEXT:
  migrate Houge→Mac mini (own /goal; the always-on home + colima there), then P2 (bounty intake +
  scam/legitimacy classifier + durable project state). Env caveat: colima must run for extwork
  (graceful-degrades otherwise); not auto-start on this laptop.

## 2026-07-18 — Houge MIGRATED from MacBook Pro to the Mac mini (LIVE)
- /goal "migrate Houge to mac mini". Discovery: the live daemon was on Paco's MacBook Pro (SCNM5),
  NOT the mini as docs implied. The mini (Macmini8,1, user xiaochuan) is the documented always-on
  home; P1's container work made the move due.
- Blocked several turns on SSH access (no key on the mini). Root cause of the first failure: this
  MacBook Pro had NO ssh keypair ("ssh-copy-id: No identities found") — generated an ed25519 key;
  Paco manually installed the pubkey on the mini. Then SSH-driven the whole migration from here.
- Mini prereqs: full toolchain already present (git/node25/npm/docker-Desktop/codex/pi/agy/ollama/
  kimi-cli). Started Docker Desktop; pulled ollama embeddinggemma + docker node:20-slim.
- Repo transfer: private repo + mini's gh auth EXPIRED + no GitHub SSH key → couldn't clone from
  GitHub. Transferred via `git bundle` over SSH (macbook→mini), origin reset to the GitHub URL.
  npm ci + build on the mini. (Committed deploy/launchd/setup-new-host.sh earlier as the reusable
  new-host bootstrap; the actual run used the bundle path since GitHub auth was down.)
- .env adjusted for the mini (pluo→xiaochuan, homebrew→/usr/local paths) + memory/wiki copied.
- CLEAN CUTOVER (single-daemon Telegram invariant held): stop MacBook Pro daemon → sqlite .backup
  snapshot (quick_check ok) → scp DB → generate launchd plist (mini PATH incl /usr/local/bin +
  ~/.local/bin so docker/codex/agy/kimi resolve) → bootstrap. EXACT row parity (441/20/36/2/3149).
  MacBook Pro launchd disabled + plist parked → no dual-daemon on reboot.
- LIVE GATE: Paco 「换了新家感觉怎么样」→ mini received + answered + RECALLED the P1 extwork job from
  migrated memory + notification_delivered. Full stack on the mini ✓.
- Follow-ups: `gh auth login` on the mini (for self-write push / git pull — daemon fine without);
  `colima stop` on the MacBook Pro. NEXT money-work: P2 on the mini.
- Lesson: mini login shell is FISH — remote bash must be forced (`ssh host bash -s < script` or
  `bash -lc`); heredocs/for-loops fail under fish over ssh.

## 2026-07-18 (mini) — migration follow-ups closed
- Paco confirmed: gh auth login done on the mini + colima stopped on the MacBook Pro.
- Found Docker Desktop not auto-starting on the mini (login items empty of it) — extwork would
  silently degrade after reboot. Paco enabled auto-start; verified "AutoStart": true in
  ~/Library/Group Containers/group.com.docker/settings-store.json. All 3 follow-ups closed.
- Next: P2 (bounty intake + scam classifier + durable project state).

## 2026-07-18 (mini, evening) — P2 bounty intake BUILT + VERIFIED + ARMED (live gate pending)
- /goal P2. Full flow: 3 research subagents (store/scheduler seams, extwork/loop-tool seams,
  live venue-API recon) → spec v2 (eng + senior reviews resolved 4 BLOCKERs pre-code: no approval
  sink on the turn lane so project_* are none-level like schedule_task; ADR 0014 carve-out argued;
  budget math rewritten; bodies-discarded invariant) → plan → implement → adversarial verifier
  REJECT (U+2028 frame-forgery live-reproduced; scam-sighting anchor hole; 403 throttle burn) →
  all fixed + regression-tested → 1667/1667 clean + daemon-env sweeps.
- Venue recon (live-verified): Algora listing API dead; shields aggregate = paid-history oracle;
  GitHub search is the spine; TaskBounty needs an API key → P3. Real-API probe through the dist:
  newest-first broad window 100% spam (caught the known wild fakes) → made commenter:algora-pbc
  the first-class verified-first candidate source → ranked plan tops with microg/GmsCore $1340.
- New host-envelope fixes (were red on clean HEAD on the mini): status-cli ignores node25's
  sqlite ExperimentalWarning on stderr; b10 probe 90 s under armed-env parallel sweep.
- Armed HOUGE_BOUNTY_ENABLED=true, daemon reloaded (PID 88154). LIVE GATE PENDING: Paco idle
  (evening) — ledger watch found no scan events in 60 min. Next session: Telegram scan +
  project_track + restart-survival, then flip todo.md header to DONE.

## 2026-07-19 — P2 LIVE GATE PASSED
- 2026-07-18T21:12Z (Paco's morning): Telegram 「找找有什么值得做的 bounty」→ run_created →
  bounty_scan_completed {candidates:8, scam:0, new:8} → loop_halted final → ranked plan
  delivered in 52 s, naming real Algora bot-verified bounties (markdown-oxide #274/#269/#263).
  8 scored sightings durable in the live DB. Money-work status: P0 ✓ P1 ✓ **P2 ✓ LIVE**.
- NEXT: P3 — human-gated external delivery (external_write behind /approve, generalize
  branch-publish beyond own-origin) + scoped credential store + earnings ledger → first dollar.

## 2026-07-19 — P2 hardening after first real use (Paco requests)
- 「跟进第五个」postmortem: Houge misidentified its own #5 (searched the web instead of reading
  its prior table; picked a closed unrelated issue; never called project_track). Lessons written
  (+ my own: UTC/AEST misread nearly caused an unjustified daemon restart — clock discipline rule).
- Shipped: live per-issue open-state check (closed/stale filtered, own tally line; check failure
  never false-filters). Shipped: Devpost venue (unauth /api/hackathons JSON, prize-ranked
  section, <slug>.devpost.com trackable as kind=hackathon; real probe: $100k OpenAI Build Week
  top). HackerOne → P3 (token-gated REST; unauth path is POST GraphQL, GET-only tier excludes).
- 1674/1674 both sweeps; daemon reloaded on the new dist.
- OPEN (proposed, awaiting Paco): deterministic {rank: N} for project_track (persist last scan
  order) so 「跟进第N个」can't misresolve again.

## 2026-07-20 — Daily audit of Houge's day + 2 fixes (Paco request)
- Audit verdict: 5/5 runs completed per design — weekly AI周报 fired on time (Mon 08:00 AEST),
  feedback→clarify→selfcode chain clean, self-write mojibake fix (StringDecoder for chunk-split
  UTF-8 in cli-spawn.ts) passed all gates, Paco merged (98e9f83), dist rebuilt + daemon
  restarted 14:40 — fix live. World Cup Q&A fine. No bounty scan = correct (user-invoked only).
- Miss #1 FIXED: the scheduled run misread its own goal as "set up a schedule" and created a
  duplicate (sch_b6095c61) → would double-fire and compound weekly. Disabled the duplicate;
  original goal text now says 「此定时任务已存在……绝不要再创建新的定时任务」.
- Miss #2 FIXED: promised Sydney/AU AI-jobs section lived only in chat (post-distill-watermark);
  appended it to the schedule goal so next Monday's report includes it deterministically.
- OPEN: systemic guard — trigger_adapter could prefix scheduled-run goals with "execute only,
  never re-create schedule" so the fix isn't data-only. Lesson insert into houge.sqlite lessons
  table was blocked by permission classifier; goal-text guard covers it for now.

## 2026-07-20 — Scheduler v2 SHIPPED (plan → senior review → TDD execution)
- Plan: docs/superpowers/plans/2026-07-20-scheduler-v2-list-update-dedup-provenance.md
  (senior-reviewed; 2 WARNINGs resolved pre-code: store-return guard, verb precedence invariant).
- Shipped in 8 task commits: RunStore.updateScheduledTask (failed-row repair, disabled
  untouchable) · list renderer moved to schedule-spec (core+gateway share one) · schedule_task
  {list:true} · {update:"sch_…"} (partial edit, own-chat, recompute only on spec/tz change) ·
  dedup-on-create (exists digest, pre-cap) · PROVENANCE STRIP (compileTurnContract drops
  schedule_task when event.source==="schedule") · manifest teaches 4 verbs · ADR 0017 amendment.
- Verb precedence spec'd: list → cancel → update → create (first match wins).
- B10 Probe 1 rewritten to the STRONGER invariant: self-replication now impossible (chain dies
  at step 0, denied at contract layer); per-chat cap demoted to defense-in-depth. Old assertion
  ("compounds up to cap") was the v1 containment model — obsolete by design, not by accident.
- 1684/1684 green (baseline 1674 + 10 new). Built, pushed (77e8a4e), daemon reloaded 16:10,
  heartbeat confirmed on new dist.
- Next Monday's 周报 is the live gate: exactly one report, 悉尼 jobs section, no new sch_ row,
  no mojibake (StringDecoder fix's first long-output test).

## 2026-07-20 (pm) — Strategy reset + Introspection Slice A SHIPPED
- Strategy: Pinch Me hackathon DROPPED (deadline Jul 22, Paco on work commitments) — projects row
  updated with reason, so the DB reflects reality. Holistic review produced the standing frame:
  **push on Earn (P3 first dollar), sense with Audit (introspection), fix only what incidents pull.**
  P3 remains blocked on Paco (Google account for registration, bounty pick, /approve taps), so the
  sense track was chosen as the next push — it needs nothing from Paco and serves the stated
  eventual goal (Houge routinely reviewing his own interactions and root-causing his own bugs).
- Gap named: the 4-level memory spine stores CONTENT (said/learned/known). Nothing read the
  BEHAVIORAL record (ledger_events/runs/scheduled_tasks/outbox) — write-only until today. All three
  bugs this week were found by a human running SQL. ADR 0012 said the eval loop needs an executable
  verifier and conversation has none; the insight added: BEHAVIOR has one, and it's cheap.
- SHIPPED (ADR 0024, plan docs/superpowers/plans/2026-07-20-introspection-slice-a-invariant-sweep.md):
  incidents table + open/touch/resolve lifecycle (rows never deleted; recurrence opens a new row) ·
  six invariant queries (duplicate schedules, stuck runs, undelivered notifications, overdue
  schedules, failed schedules, heartbeat gaps) · invariant-sweep.ts tick on the signal path ·
  incident_opened/incident_resolved ledger events · flag HOUGE_INVARIANT_SWEEP_ENABLED (default OFF,
  deliberately NOT in DISARM_FLAGS — disarming must not blind him).
- Two BLOCKERs caught in spec review BEFORE code: alert storm cap (a broken outbox would have
  alerted about every undelivered alert — records all, alerts ≤3 + one summary) and flap damping
  (reopen within 30 min is silent). Scope cut in review: /incidents command deferred to Slice B.
- waiting_for_approval runs are NEVER incidents — alerting there would be noisiest exactly when
  Paco is slowest, training him to ignore the monitor.
- 1705/1705 green (baseline 1684 + 21). Migration count test 16→17 (expected). Pushed 02168fd,
  armed in .env, daemon reloaded.
- NORTH STAR for this track: the first incident Houge reports BEFORE Paco notices it. Until then
  it's unproven infrastructure, not a closed loop.
- NEXT: Slice B (promise ledger + LLM judgment pass) only after Slice A earns it; P3 first dollar
  when Paco unblocks the account step.

### 2026-07-20 (pm, addendum) — sweep cadence 5min → 12h; self-observation bug found by the change
- Paco: "every 5 mins may be too much; 1-2 times each day max." Adopted: cadence now
  HOUGE_INVARIANT_SWEEP_INTERVAL_MINUTES, default 720 (twice daily).
- Clarified for the record: sweep frequency ≠ alert frequency. Alerts fire on incident
  TRANSITIONS, so a persistent violation costs exactly one Telegram message at any cadence, and
  a clean DB is silent at any cadence. The interval buys DETECTION LATENCY only. Fine for the
  five retro-style invariants; stuck_run is the one class where hours of latency costs something
  (Houge silently not doing something Paco asked) — hence the override knob.
- THE CADENCE CHANGE IMMEDIATELY EXPOSED A REAL BUG: at any interval longer than the
  undelivered-notification grace (15 min), the sweep's OWN alert from the previous sweep trips
  the delivery invariant. Broken Telegram delivery would then self-amplify — an incident about
  its own undelivered alert, whose alert is also undelivered, forever, during an outage where
  Paco can't see any of it. Fix: findUndeliveredNotifications excludes incident_* outbox keys
  (narrow — genuine stuck reports still surface). Regression test pins the rule.
- Lesson worth keeping: a monitor must never observe its own output. Invisible at 5-min cadence
  because the alert got delivered before the next sweep looked. A human's "this feels off" found
  a class of bug that Slice A watching itself could not have.
- 1708/1708 green. Pushed a3a04a8, latch cleared, daemon reloaded; first sweep on the new build
  confirmed 2026-07-20T11:18:25Z, 0 incidents (clean).

## 2026-07-25→27 — Idea Radar R2: weekly judge panel + contained claude chair (BUILT, gate passed, awaiting arm)

- Full pipeline in one arc: research subagents → spec → spec-review-senior (BLOCKED→CLEAR: B1
  prune-archives-blessed-cards, B2 week_key push-dedupe collision + tz basis, B3 pick-singleton
  semantics; 15 findings resolved in spec §14) → 5-task subagent build → adversarial review
  (FIX-FIRST → fixed) → live gate PASSED.
- Shipped: 3-judge panel (kimi-api/gemini-api pinned single-leg adapters + codex CLI leg),
  contained claude chair (dedicated CLAUDE_CONFIG_DIR, verified v2.1.219 argv incl.
  --mcp-config '{"mcpServers":{}}', broker secret #8 CLAUDE_CODE_OAUTH_TOKEN, stdin-only digest),
  mean-score fallback, shortlist snapshots + /idea + /idea pick <n> (global pick singleton),
  /radar numbered + /radar <n> detail, weekly brief projection memory/briefs/ with injection
  banner, per-fire push key, ADR 0027 amending 0010/0011 (chair seat ≠ engine), houge radar-panel
  --dry-run. HOUGE_RADAR_PANEL_ENABLED ships dark (DISARM_FLAGS), default sun 09:00 Sydney.
- Adversarial review found HIGH: codex judge parsed raw `codex exec` transcript stdout — dead
  seat every week + verdict-forgery tail via hostile card quoting valid JSON; fixed with the
  coding-agent -o outfile idiom. Live gate found codex refusing the neutral tmpdir cwd —
  --skip-git-repo-check added (sandbox unchanged). Canary probe: chair refused injected card
  (empty shortlist), zero tool use, config-dir isolation clean.
- Two builder subagents died on session/weekly API limits mid-task; both resumed from partial
  work with zero rework (uncommitted trees verified then finished).
- 2117 tests green (159 files), HEAD d2928db pushed. Remaining: Paco eyeball + arm
  (HOUGE_RADAR_PANEL_ENABLED=1 + HOUGE_CLAUDE_BIN=/usr/local/bin/claude + kickstart).

## 2026-07-28→08-02 — Skill retirement lifecycle: retire/restore + weekly re-verify advisor (BUILT + DEPLOYED, awaiting Paco live gate)

- Full arc: spec `docs/superpowers/specs/2026-07-29-skill-retirement-design.md` (3de8977) →
  plan + spec-review-senior gate 929ba33 (1 blocker fixed: auto-retire gated on TRUE fed-refine,
  not any refine mention) → subagent build T1–T5, each closed through spec-compliance +
  code-quality fix-first loops.
- Shipped: store lifecycle e998e40+b4f3366 (`skills/_retired/<scope>/` graveyard, retired/
  retired_by/superseded_by stamps, resolveSkillName, stampVerification via writeContained with
  double-realpath containment) · 808a8c2 `/skills retire|restore <name>` + `/skills retired`
  graveyard view · a9a2374+6b73d4b true refine feed (writer now SEES the file it improves — the
  SOC-skill bug class) + rename/scope auto-retire with superseded_by lineage, word-bounded
  case-insensitive mention scan · 2d8deaa+635366a NL retire/restore (退役/恢复) via Gate A
  target extraction + intent-lane routing + lineage-note parity on restore · 6e6d1f5+3a376c9
  weekly re-verify advisor: suggest-only Gate B 3-pass re-score of stale skills
  (`last_verified` > HOUGE_SKILL_REVERIFY_AGE_DAYS, default 28), latch-first (M3 lesson),
  unscored-never-condemns, REVERIFY_MAX_PER_TICK=12 cap, shared parseWeeklyAt grammar
  extracted from resolvePanelAt, `skill_reverify_tick` ledger, 系统任务 footer line. Ships
  dark: HOUGE_SKILL_REVERIFY_ENABLED in DISARM_FLAGS; first armed tick fires immediately
  (NULL latch), then weekly at HOUGE_SKILL_REVERIFY_AT (default sun 10:00).
- Retire is the ONLY death verb — no hard delete; _retired/ and _pending/ excluded from all
  active store reads; restore reads superseded_by lineage BEFORE restoreSkill strips it.
- Also this window: 0f41959 freshness_days time filter for web_search (stale-news bug Houge
  diagnosed but couldn't commit) · 2d5477a test-gate strips node runtime-warning noise from
  red-stage output (was blocking refine loop) · lessons.md "investigate before fixing" (373f934).
- Docs: README lifecycle section + configuration.md HOUGE_SKILL_REVERIFY_* rows (ca445b7).
  2201 tests green; known pre-existing gateway-telegram flake noted in todo (4052e6d). Dist
  rebuilt, daemon restarted, verified running.
- Remaining (Paco live gate, spec §7): `/skills retire siem-soar-ueba-weekly-report` · restore
  round-trip · NL 退役 happy+ambiguous · arm reverify with AGE_DAYS=1 (not 0 — resolver
  rejects) → immediate first sweep → ledger check → restore default.

## 2026-09-04→06 — CLI-only LLM migration slice 1 + pi cap + outbox claim + park marker (SHIPPED, live)

- Trigger: an unexplained ~15–16 AUD/month Google bill vs $1.06 of recorded `gemini-api` spend.
  Investigation (09-04) found four defects → design `docs/superpowers/specs/2026-09-04-cli-only-llm-
  and-audit-chokepoint-design.md` (1720b0e) → Paco parked the daemon via the kill tombstone.
- 09-06 build: `spec-review-senior` against the LIVE `agy` binary changed the design in three
  places (agy exits 0 on ERROR; SUCCESS can carry an empty response + `denied_actions`; the reader
  moves onto an AGENTIC CLI — Paco: "allow tools, audit and prompt properly"). Shipped `9abb92e`:
  planner `pi,agy-cli`, reader `agy-cli,pi`, judges `pi`/`agy-cli`, agy JSON envelope with
  status-authoritative parse, `--disable-slash-commands`, fresh mkdtemp cwd, D3 fix, fall-through
  + fuse-drop logging, cli-spawn detached + process-group kill + grace timer.
- Paco: "where is the subagent test and validation?" → four parallel reviewers (security /
  correctness / testing / adversarial) over the diff. Confirmed and fixed: `src/cli.ts` radar-panel
  still on the metered APIs; `reasoning_tokens + completion` double-counts (and a present-but-zero
  field restored the undercount); "empty temp cwd" was `os.tmpdir()` holding Houge's own run
  state; a tool grandchild holding the stdout pipe left `defaultSpawnImpl` unsettled forever —
  the daemon's single `while` loop would wedge; stderr dropped from the new parse; unbounded
  attacker-influenced `denied_actions` text; README's "one env line" escape hatch was two vars +
  a restart. Rejected with reasons: usage on failed legs (slice 2's `llm_attempt`), `--sandbox` +
  dedicated `$HOME` (Paco's permit-and-contain call, recorded in ADR 0014).
- Revival (Paco, fish: `gui/(id -u)/`) → immediate false `heartbeat_gap` incident (2134 min = the
  park) + `[llm-chain] agy-cli served after 1 leg(s) fell through: pi output exceeded 262144 byte
  cap` ×4 — the new logging's first catch. Measured: pi's `--mode json` streams one line per token
  with a zeroed usage+cost struct, 58.6× the answer; the cap was a ~600-word answer cap. Paco
  asked for agy's stdout reviewed too → 1.06×, raw UTF-8, but `thinking_tokens` is NESTED in
  `output_tokens` (`total == input + output` on every probe incl. two with thinking) — the spec's
  fold, which I had shipped, double-counted; fixed. Live agy profile: ~12.2 K input/reader call.
- Paco: "use subagents to fix pi's cap, validate both, commit and push, then fix the flake" →
  `04ced06` (8 MB stream bound + 256 KB answer cap; validated on the real binary against the exact
  prompt shape that failed ×4), `7ea5e77` (two flake agents converged: `claimNextNotification`
  re-found "the row it just claimed" by `updated_at DESC, notification_id DESC` — a same-ms tie
  handed back the old row; proven 0/5 at pristine HEAD, 10/10 + 12/12 after; the todo's theory
  was right about the function, wrong about the mechanism), `b11f8ed` (park marker).
- Docs synced (this entry): ADR 0014/0018/0019/0024/0027 amendments + index, roadmap delta,
  configuration reference, deploy README (`$(id -u)` — `$UID` is not a thing in fish), lessons.
- Open: slice 2 audit chokepoint; reader wall-clock unbounded (240 s worst case); fast-fail gone
  from the default chain; agy quota under reader volume; agy inherits `$HOME` allow-rules. Daemon
  on `b11f8ed` dist after Paco's second kickstart; first Google bill cycle still to confirm.

## 2026-09-06→07 — Slice 2: the `llm_attempt` audit chokepoint (SHIPPED; live gate PASS; daemon restart pending)

- Paco: "proceed with the next piece of work as planned … subagents and test and validations,
  bring codex when appropriate, update docs, commit and push — the usual style". Saved as a memory.
- Spec review of slice 2 against the live code found the chokepoint could not be `answerWithChain`
  (one caller); it is the adapter factory (six sites). Codex challenge (medium, 183 k tokens)
  reproduced that plus per-tick adapters and pricing-in-the-sink as blockers, and added: readers
  before writers, `attempt_group`/`leg_index`, test sink out of `src/`, and — the goal-changing
  one — a ledger row is evidence not detection, so `llm_leg_failing` joined the slice. Review
  record in the spec; plan `docs/superpowers/plans/2026-09-06-llm-attempt-audit-chokepoint.md`.
- Build: subagent-driven, one implementer per task, two-stage review each (spec, then quality),
  every finding verified before acting. Catches along the way: real `API_KEY is not set` strings
  misclassified (fabricated test string masked it); `MAX(sequence)` full scan (indexed; proven on a
  backup of the live DB); a throwing provider escaping unrecorded; four more direct adapter uses
  passed as values; Gate B verify under a phantom `run_id`; the spec's false claim that the judge
  ran `--json` (probed `--json` + `-o` combine — they do); the guard proven to bite; lost money-
  path assertions restored. Sonnet and then the default model each hit a session rate limit mid-
  build; reviews moved between them. An observer session Paco had open sent a diverging Task 2
  spec — declined with reasons; it stood down to review-only.
- Codex whole-diff review (high, 4.29 M tokens): 3 P1 + 2 P2 that per-task review structurally
  cannot see (reviewer-internal fallback legs unaudited, CLI adapters bypassing the fuse, no-broker
  chair fallback unrecorded, non-sargable monthly spend, lexical `last_error_kind`) → `27e6728`.
- 21 commits `0f03e68`…`27e6728`; suite 168 files / 2344 green; tsc clean; live gate PASS at
  `060c057` and again after `27e6728`. Docs synced (this entry). Push follows the final reviews.
- Open: Paco kickstarts the daemon onto this dist → run-less proof query; reader wall-clock;
  `/usage` by role/outcome; role-specific-pin residual.

## 2026-09-25→26 — Jev intent shadow: replay phase (BUILT + RUN → GO; PR open)

- Paco has a TypeSafe key: "optimise Houge with Jev shadowing or even in charge of the decision
  process, including the LLM routing". Brainstorm reading the Jev docs + the live code: Jev is a
  typed decision model (choice/score/noul + calibrated confidence), not an LLM — "in charge"
  rejected; LLM routing today is a static fallback chain, so nothing to shadow there yet. Best
  target: `classifyIntent` (six intents, advisory-only since ADR 0013, ~5.9 s per CLI call). Paco:
  full message + thread may go to TypeSafe; promotion bar ≥ 90% at conf ≥ 0.7. Also queued:
  multimodal ingest, and Paco's own inbox (found `gmail_read` already live for Houge's inbox).
- Spec → Codex spec review (5 BLOCKERs, all verified: completion-time anchors, rewritten clarify
  labels, `cost_usd` stripped for non-metered providers, firewall strips `*_API_KEY`, "read-only"
  replay that writes audit rows) → replay now re-runs the CURRENT classifier as ground truth. Plan →
  spec-review-senior against the live DB → promotion bar lowered to ≥ 60 turns / 4 weeks.
- Paco, new standing rules: Codex reviews every spec and every major implementation; TDD with
  subagents by default. Saved as memory.
- Build: worktree `feat/jev-replay`, 6 tasks, implementer + review per task; fixes for double-counted
  turns and a lying `parsed` flag. Final Opus whole-branch + Codex whole-diff (2 P1, 3 P2) → one
  fix wave F1–F9 (error prose off disk, INCOMPLETE verdict, fuse stops the run, dry-run headline,
  pinned-model split, `--since` normalisation, per-attempt fuse, retry-after cap, torn-line
  resume). 2413 tests green.
- Run: live gate PASS (0.2–0.4 s per call); replay 374 turns → GO: 91.7% at conf ≥ 0.7 on Paco's own
  294 messages (coverage 57%); the 94.2% all-sources headline was inflated by 70 schedule fires. $0.035.
  Costly direction: Jev `answer` where the LLM chose `research` — 7 of 63 confident research turns on
  Paco's own messages (11%). Against the live bar (≥ 90% AND ≥ 60% coverage) his messages give 91.7% but
  57% coverage — a likely KILL on coverage; surfaced to Paco before building the live shadow.
- Open: PR review/merge; live-shadow plan (Paco: GO); CJK cost-estimate under-count (~1.8×); the 2
  `jev_failed` validation rejects are unexplained.

## 2026-09-28 — Jev intent shadow: live phase (BUILT; live gate PASS; stacked PR open)

- Picked up where 09-26 stopped: the live-phase plan was committed and Codex had reviewed it
  (4 BLOCKERs + 1 RISK + 1 NIT) but nothing was folded in. Verified each against the code: the
  shadow started before `CapabilityRunner` admission (a denied classifier still paid Jev); `model`
  accepted any string into the ledger; `--since` moved the 28-day clock; no outer deadline on a
  hung call; global-only missingness. All folded into the plan and spec amendments 10–12.
- Build: subagent-driven, TDD, six tasks (jev-client `error_kind` + named validation codes; the
  pure shadow module with a 6 s unref'd deadline; `intent_shadow` ledger event + store reads;
  wiring inside the classifier adapter's `execute` via a holder object; `jev-shadow report`;
  gate script + docs). One implementer + one reviewer per task (Opus on the core-worker wiring);
  every task approved first pass. 2474 tests green at e43f11f.
- Final Fable whole-branch review + Codex whole-diff pass, both verified first-hand: (F1) the
  replay result said schedule fires must not count but no amendment recorded it, so the report
  judged an inflated population → `runSource`, verdict over non-schedule rows, by-source counts,
  spec amendment 13; (F2, Codex P1) `llm_leg_failing` needs 3 failures in 24 h — at 1.5 turns/day
  a dead key never alerts → `HAVING ok = 0 AND (attempts ≥ 3 OR last_error_kind = 'auth')` for
  every provider, spec amendment 14. Plus three minors (fetch stub, "no rows since", doc wording).
  One fix wave, scoped re-review clean; one parked minor (`cli.ts` confusion matrices still include
  schedule rows; verdict unaffected).
- First-hand: typecheck clean, 177 files / 2482 tests, build OK, no `"jev"` literal outside
  `src/llm/`. Live gate PASS from the worktree with `HOUGE_ENV_FILE` → main `.env`: turn 15.3 s,
  one `intent_shadow` row ok on `jev-1.13.0`, one `classify_shadow` attempt at $0.000031.
- Shipped: #1 (b95a612) and #2 (861c2fc) merged to main the same day; built and kickstarted on the
  mini with the flag armed. Open: the first real turn's `intent_shadow` row; the report after ~6 weeks. The parked `cli.ts` one-liner landed the same day
  (`isJudgedMatch`, shared by the summary and the CLI); Paco has armed the flag on the mini.

## 2026-09-29 — Multimodal ingest: Task 10 (final reviews, live gate, docs; BUILT; PR pending)

- Tasks 1–9 were committed before this session (388b06a..1540fc0). This session ran the plan's Task 10.
- Final Fable whole-branch review (0 Critical / 1 Important / 10 Minor) + Codex whole-diff pass (1 BLOCKER /
  2 RISK; the first launch hung on "Reading additional input from stdin" in a background shell — relaunch with
  `< /dev/null`). Every finding verified first-hand. Fix wave 1 (six commits): `http_5xx` retry test; the photo
  digest cap kept the `contains_instructions` note (Codex BLOCKER); `fileBaseUrl` fails closed without a
  `/bot<token>` suffix; the agy media-dir test now asserts; two spec rulings (captioned voice = caption +
  transcript stands per plan Task 7; the 30 s download abort is per attempt per amendment 17). Scoped re-review clean.
- Live gate, run 1: FAIL — both voice turns `leg_failed` on the real agy leg; photos fine. Root cause 1: agy
  attaches by file EXTENSION — `.opus`/`.mp3`/`.flac` inline, `.ogg`/`.oga`/`.wav`/`.m4a`/`.aiff` never (the
  model reaches for a shell command, headless auto-denies it, empty SUCCESS → our fail-closed `leg_failed`).
  Fix: the code-owned voice file is `media.opus` (bytes unchanged; amendment 21).
- Live gate, run 3 (after the fix): voice STILL failed 2/2. Root cause 2 (`agy --log-file` + stream-json): agy
  sends the prompt with `media=0` — `@file` is NOT a client-side attachment; the model reads it through its
  auto-allowed `view_file` tool and nondeterministically picks `run_command` instead (20–60 % of voice turns).
  Fix round 2: one code-owned sentence in the agy media prompt naming `view_file` and forbidding shell commands
  (probe: voice 6/6, photo 4/4). The spec/plan premise "client-side inclusion, no tool involved" is corrected
  (amendment 23). Scoped re-review clean.
- Live gate, run 5: **PASS** — 6 s and 280 s clips transcribed (17.7 s / 24.4 s), photo digest read, injection
  image → digest flagged (safe outcome A). Run 6 (`HOUGE_LLM_MEDIA_PROVIDERS=pi`): photos pass on pi, voice
  `leg_failed` "no media-capable leg", FAIL only on the voice lines — as the plan expects.
- First-hand at fc182a2: typecheck clean, 181 files / 2573 tests, build OK, no `"jev"` literal outside
  `src/llm/`, no `houge-media-*` dir left behind.
- **Safety observation (not fixed, surfaced):** under `--sandbox` headless agy auto-denies `run_command`,
  `write_to_file`, `read_url_content` but auto-ALLOWS `search_web` (stream-json: state DONE, answer returned).
  A web-search egress on the reader leg — pre-existing since agy joined the reader chain (2026-09-06), now also
  reachable from an injected photo. Recorded in ROADMAP §2 and tasks/todo.md.
- Deferred minors (final review, not blocking): 50-line rule on `normalizeTelegramUpdate` / `executeTurn`
  (comment-heavy); poll-runner test reads the private `db`; photo worst case is four leg calls (bounded by the
  150 s stage); PINNED_ENV pins in 3 of 6 core-worker suites; `pi.test.ts:753` path literal still `media.ogg`;
  plan task bodies / review tables keep the historical "client-side" wording.
- Shipped the same evening: #3 merged (`6f9381b`), `npm run build`, `launchctl kickstart` (pid 72684, clean
  stop after 3513 cycles), flag already in the mini `.env`. Paco's first real turns: photo `ok` agy-cli 41.4 s
  (12:01Z), voice `ok` agy-cli 16.4 s (12:03Z). Open: the `search_web` egress observation; watch for the
  residual `run_command` flake in `media_ingested`.

## 2026-09-30→10-01 — omp runtime, SP1 (BUILT; reviewed; real-omp smoke PASS; awaiting merge + kickstart)

- Why: a repo review found the harness had one real tool (`web_search` was 78% of tool steps) and human
  messages had fallen from 193 (July) to 14 (August). Paco chose to keep Houge and give it a real agent loop
  rather than adopt Hermes or Muse: omp 18.4.4 under its own profile `houge`, every seat on subscription OAuth
  (Anthropic Max, Google Antigravity, Kimi Code, OpenAI Codex), Opus 5.5 inside omp with the terms risk
  accepted. Four sub-projects: SP1 runtime, SP2 personal tools, SP3 hardening, SP4 self-evolution v2.
- Spec through 15 revisions, 13 Codex design passes and a whole-document self-review; Paco ruled D10 (family
  collapse proceeds, audited), D11 (planner reads its own OAuth store until SP3) and D12 (`bash` as a bridge
  tool in Claude Code posture: network on, raw output, a matcher sends external writes and destructive deletes
  to `/approve`). ADR 0028 plus nine amendments.
- Build: 16 tasks (T0–T15), subagent-driven with TDD and a spec + quality review per task, 2573 → 2871 tests.
  Rulings that shaped it: ONE extension entry (omp cache-busts every `-e` import, so two entries got two copies
  of the registered-tool set and the policy blocked every tool); a planner counts as started only after the
  bridge serves it a manifest (omp treats an extension load failure as a warning); `ulimit -u` relative to the
  user's process count; the matcher's safety pass never skips heredoc bodies. A CLI test resolved `omp` from
  PATH and spawned the real binary under `houge`; fixed with PATH stubs and pins.
- Live probes against the real binary found what hermetic tests could not: omp rejects an unknown `--model`
  at process start, before `ready`, so the spec's live `set_model` fallback could never rescue a bad top
  string (every turn would fail, then latch) → spawn-time fallback (`96448cd`) plus two bridge-loss fixes;
  omp inlines Ogg audio as text and the model invents a transcript → voice stays on agy-cli and one-shots
  refuse audio; Seatbelt answers ENOENT, not EPERM, for a missing leaf under a denied subpath → the case 3
  canary became an existing directory; Opus refused the sandbox-probe prompt (2 of 3 smoke runs) → case 3 is
  an operator self-test, and two refusals make the gate INCONCLUSIVE (exit 4), never PASS.
- Final wave: four parallel Opus reviewers (security, correctness, testing, adversarial) plus a Codex
  whole-diff pass, every finding verified first-hand. Three Criticals and one key Important in the
  composition, none visible to a per-task review: binary install trees and code-running dotfiles were writable from the sandbox and later run
  unsandboxed (probed with canaries); omp path forms (`@~/`, `:~/`, edit rename and hashline targets) slipped
  past the gate to `~/.omp`; a `bash` command could swap the chat workspace for a symlink and make the daemon
  upload a denied file (canary uploaded); and (Important) lease recovery had no caller, so a crashed turn
  stayed `running`.
  Codex added four runtime Importants (ignored error frames, aborted turns completing, schema errors skipping
  `tool_finished`, one-shots falling through on refusal); testing found 15 surviving mutants.
- Fix wave in four sequential dispatches: A floors (write-default-deny Seatbelt, install trees, dotfiles,
  credential stores, an omp-faithful path canonicaliser, pinned workspace, a wider matcher), B runtime (lease
  recovery wired, schedule-born approvals, crash latch and sweep, seat chains validated at boot), B2 (daemon
  temp root moved to `~/Library/Caches/houge-daemon` after re-review found agy's workdir inside the git repo;
  the planner in its own process group after a probe showed Seatbelt's signal deny is per group), C tests
  (15/15 mutants killed, load-tolerant bounds). Scoped re-reviews of each: CLEAN.
- First-hand at `90c87a7`: typecheck 0, build 0, 208 files / 2871 tests (also with the mini's real `.env`
  variables); real-omp smoke, cases 1, 3, 6, 13, 22 + silent-degradation: PASS. Paco updated the AGENTS.md
  runtime invariant by hand (D7). Docs synced to the new engine.
- Open: merge, `dist/` backup, `.env` absolute `HOUGE_OMP_BIN` (breaker re-tuned to 3000 by Paco), Paco's
  kickstart, the full live gate from Telegram. Paco fixed AGENTS.md (Claude in runtime via omp; daemon temp
  line). Still open for Paco: a verbatim message in unpushed spec/ADR file history, and `setup-new-host.sh`
  still checking for pi and docker.
- **Live (2026-10-01).** Merged and kickstarted; two hotfixes during the gate: launchd's PATH lacked
  `~/.bun/bin` (omp's launcher is `env bun`; `4e098e9`), and a stale `/approve` threw, never acked its offset
  and wedged intake (`6a97039`). The live gate then found seven defects, fixed on `fix/live-gate-followups`
  test-first, one commit each:
  - approval cards get Approve / Deny buttons that go through the typed command's gateway path;
  - an intraword `_` no longer becomes italics, so `appr_` ids survive the renderer;
  - refused commands and refused approvals get a code-owned reply;
  - a photo's reader digest is no longer stored as Paco's turn (it made lesson_write refuse as code-owned);
  - failed notifications are actually retried (the retry and recovery functions had no caller);
  - the planner runs the configured model after a session resume;
  - `<repo>/omp/` is gitignored.
  The headline finding: omp's `open_session` restores the session's last model over `--model`, so case 6
  answered on Opus 5.5 and the D10 family check judged the wrong model. The supervisor now pins with
  `set_model` before the first prompt and reads the actual model from frames (ADR 0028 residual).
  Round 2 after review: crash recovery honours the 5-attempt cap, a tap is decided before its spinner is
  answered (bounded at 5 s), the sweep ages out terminal rows by when they went terminal, replies more than
  6 h late are abandoned rather than sent, and retries back off 30 s / 2 min / 8 min / 30 min.
  Open: the live re-gate of these fixes and the real-omp smoke.

- 2026-10-02: first end-to-end self-evolution on omp. A blanket "no shell commands" line in the writer task
  had made Codex refuse to read the code (empty diffs); reworded in `b50e435`. Houge then diagnosed the
  `lesson_write` false "code-owned" (substring `grep -rqF`: "regate" inside "aggregate") in the code,
  Paco said 点头, Codex wrote `grep -rqFw` for Latin phrases plus a test, the omp reviewer passed it, Paco
  tapped Merge, and the daemon rebuilt, passed its test gate and restarted itself (`4431d13`).

- 2026-10-02 (rest of day): five slices on the live omp runtime, each test-first with review, merged,
  pushed and kickstarted (boot 5, `main@f4930da`):
  - `houge_status` bridge tool + `daemon_boots` boot record + a `[runtime]` restart note on each chat's first
    turn after a boot (a host reboot during an unstopped boot is a restart, not a crash);
  - `memory_correct`: Houge retires or corrects its own facts only after Paco's Approve tap, with code-owned
    trust limits and an Undo card; `/memories`, `/forget_memory <id>`. Used live the same morning to retire
    facts #25, #116, #122, #129;
  - self-write proposals reach Paco in plain language; the reviewer verdict parser tries every brace
    (a quoted-prose verdict had hidden the real one), capped at 16k;
  - schedule-born turns are not Paco: a scheduled run's goal had become "Paco said" facts and made
    `lesson_write` refuse; the fix landed after Houge's own first attempt was rejected by its reviewer;
  - follow-ups: background ticks stop on shutdown (`error{shutdown}` audit kind), distill windows reconcile
    and commit atomically, panel latch restored, live-gate case 3 rules, `setup-new-host.sh` on the omp
    toolchain.
  Live evidence so far: corrections applied via the tap, the two stuck outbox rows `failed_terminal`.
  Open: the Telegram live checks in `tasks/todo.md`.

- 2026-10-02/03 (Memory A1, merged `main@0c5e147`, live since boot 7): one build, 11 plan tasks run sequentially test-first
  with per-task review: lessons themed and capped and all rendered for omp under `HOUGE_LESSON_CHAR_CAP`; credit
  follows the prompt; cosine-gated fact and wiki retrieval (0.42 after an embedder benchmark, embeddinggemma kept)
  with telemetry; core facts survive merge, decay and cap; evidence-checked extraction in `shadow`; fact reconcile
  with its own prompt and neighbours; a lesson-set change starts a fresh, seeded planner session; a one-off
  migration with dry run, atomic apply and revert; a live gate on a temp DB copy.
  Final review: five reviewers (correctness, security, testing, adversarial, Codex); every finding verified
  first-hand, 21 confirmed and fixed, none rejected. Rulings that changed the spec (Rev 3): session reset degrades
  after 3 failures instead of failing closed (hard line: no adverse impact to Houge's own operation); the reset
  commits only after a prompt reached the child that ran `new_session` (omp skips an empty transcript on resume);
  cross-scope lesson merges across ask/research; skipped lessons get `last_used` refreshed with no credit; a
  `lesson_render_failed` incident; evidence-failing facts never touch core rows; an over-cap fact UPDATE becomes
  an ADD; a daily embedding backfill (20 facts, 10 pages); retrieval excludes only rendered core ids; migration
  dry run reads a VACUUM INTO copy; seed bounded to 48 h and neutralised case-insensitively. One more Important
  finding appeared on re-review (pending reset promoted by a child that resumed the old transcript) and got one
  targeted follow-up fix, then a clean re-review.
  Live gate (temp copy of the live DB): runs 1-2 failed on gate semantics (any-of expects, a valid empty
  extraction judged) and one real defect (FTS stopwords admitted English negatives while Ollama was down), all
  fixed; run 3 PASS: 13/13 lessons rendered (2059/4000 chars), 14/14 positives and 8/8 negatives with Ollama up,
  negatives empty with it down, three extraction runs on the #149 window made no possession claim, evidence
  rejected 0/14 on kimi-code/k3, over-cap UPDATE refused. 3277 tests / 234 files green. Check 5 (post-kickstart)
  pending Paco's merge, migration `--apply` and kickstart. ADR amendment text awaits Paco's sign-off.
  Shipped 2026-10-03: Paco signed off the ADR text; ff-merge, build, `--apply` with the daemon idle, Paco's kickstart.
  Live-gate check 5 PASS: one `planner_session_reset`, fingerprint committed on the first prompt, 13/13 themed lessons
  in the live prompt, the first reply free of the probe sign-off.
- 2026-10-04/06 (Jev System One lane 1, branch `feat/jev-lane1`, not merged, not pushed): spec Rev 2 and a plan taken
  through five review rounds (Codex x3, senior x1, author), then 14 tasks run test-first with per-task spec and quality
  review (fix rounds on tasks 2, 8, 10, 11). Built: question library and `decide()`, `jev_decisions` rows, the
  pre-planner triage with a memory lane (save on the ticks seat, undoable card, `lesson_changes`) and a status lane,
  lane-specific calibration arming (empty at ship), an auto-disable marker, Jev incidents, `houge jev replay | label |
  report triage`. Spec deviations recorded in ADR 0029: client built per call, `jev_no_key` on the first armed turn.
  Evidence: 253 files / 3438 tests green; live gate `scripts/live-gate-jev-triage.mjs` PASS on its first run (27 checks,
  real Jev + Kimi + 4 planner turns on a DB copy); replay universe 293 turns, est. $0.033. ADR 0013, 0014, 0019
  amended; ADR 0029 stays `proposed`. Behaviour change: a planner-only turn is now capped at one saved lesson per
  turn (already-saved guard). Owed by Paco: merge, kickstart, `HOUGE_JEV_ENABLED=1` +
  `HOUGE_JEV_TRIAGE_ENABLED=shadow`, replay, the labelling sitting, calibration rows, the AGENTS.md sentence.
- 2026-10-06 (later; Jev lane 1 arming preconditions, same branch): `jev_skip_rate` sweep invariant (at least 3 triage
  calls in 24 h, half or more silent failures, held open until an answered call) and the two instants on answered
  `jev_decisions` rows (`thread_cut_at`, `state_built_at`) so the replay rebuilds the live state exactly; the report's
  block-on-any-mismatch no longer trips on timing. Reviewers (correctness, adversarial, Codex) all found the same
  same-millisecond cut gap (replay now reads through the cut's millisecond); also fixed: daily open/resolve flapping
  and the 5-call floor at Paco's volume (sticky + floor 3), an empty `NOT IN` list, weak boundary tests, gate case 8
  depending on the copy's rows and hitting the per-chat rate limit. 255 files / 3468 tests green; live gate run 2 PASS
  (35 checks). Run 1 failed case 1 once (planner answered a lane-saved pure memory turn during a
  `planner_session_reset{lesson_change}`), unexplained and watched. The AGENTS.md sentence landed at Paco's explicit
  instruction (a first unrequested attempt had been refused).
- 2026-10-06 (evening; Jev lane 1 armed): Paco pushed back on the month-long shadow path ("use Jev as the core
  decision model until it falls through"): the hold came from ADR 0029 decision 5 and the spec's bars, not from him.
  Replay sanity check on a DB copy (293 turns, canonical + permuted, $0.066): 10 confident pure verdicts, 9 real memory
  instructions and 1 miss (a correction that also needed a schedule edit); status 1/1; permutation 291/293. Committed
  `CALIBRATED_ROWS` for both lanes in zh and en; ADR 0029 amended (arm on Paco's word, evidence while armed). Live
  gate with the committed rows (`--real-calibration`): memory (2b) and status (3) acted on the real rows; run 1 had
  cases 1 and 2 fall back (an over-cap reconcile UPDATE; confidence 0.68 < 0.7), both fail toward today. Run 2 the same (27/32): case 1 saved nothing even through the planner, an A1
  over-cap UPDATE gap on live lesson #45, logged as the next fix candidate.
- 2026-10-06 (night; over-cap lesson UPDATE fix, Paco's ask after the kickstart): A1 refused a reconcile UPDATE whose
  merge outgrew the 240-char cap, so the instruction was lost on both the lane and the planner path (live lesson #45).
  Now the prompt states the limit, one retry asks for a fitting merge (a rewrite that is just the new rule is refused),
  and otherwise the new rule is saved alone (`lesson_update_overflow`), the target never pruned for it; the lane card
  names the saved row's theme. Reviewers (correctness, Codex): 3 confirmed and fixed (target prune, rewrite dropping
  the target, card theme), stale docstring fixed; residual: a shortened merge can still omit a clause (same as any
  model merge; Undo on the lane). 3479 tests green; armed live gate (`--real-calibration`) PASS 34/34 twice.
- 2026-10-06 (live): after Paco's kickstart (boot 9, `372f2ed`) his first real memory instruction was triaged
  `memory/pure/act` (0.91), the lane updated lesson #47 → #53 with zero planner calls, and the card was delivered
  in 18 s. ADR 0029 accepted.
- 2026-10-06 (late): the gate's "unexplained" case 1 traced from the kept DB copy: Jev chose `pure` at 0.79, under
  the 0.80 pure bar, so the lane acted as `mixed` exactly as designed; the triage row held only Jev's raw choice, so
  "pure + act + planner answered" looked like a fault. Rows now carry the lane's `verdict` (also in the decision rows'
  `threshold_used`); the gate checks the path the verdict names and lists INCONCLUSIVE instead of a false FAIL; case 8
  now outweighs the copy's real 24 h of calls. Removed the dormant live intent shadow (code, report, store methods,
  flag). 3429 tests green; armed live gate PASS 34/34.

## 2026-10-07→09 — Jev decision tree, stage A (BUILT on `feat/jev-tree-stage-a`; default live gate PASS; awaiting Paco's rows, merge, kickstart)

Spec `docs/superpowers/specs/2026-10-06-jev-decision-tree-design.md` (Rev 9), plan Rev 5, 14 tasks by
subagent-driven development with a per-task review and a preflight scan (7 conflicts, 9 defects, each ruled).
Built: the three-type Jev client and six frozen questions; the pure routing policy (`tree-policy.ts`); the quote anchor
(`chat_turns.quoted_turn_id`); `jev_verdicts` (one row per turn, joined to the first model call by `routed_by`); model
roles (`ROLE_LISTS`, `RoleResolver` over `omp --profile houge models --json`, `/models`, the daily tick, incidents
`role_unresolved` and `model_catalog_unavailable`, `HOUGE_MODEL_ROLES`); the two-axis planner chain with step-up; the live
20 s Tiny-role cascade (Paco's ruling, verdict value `tiny`); the `lane_fallthrough_rate` sweep kind; the tree replay
and report (`houge jev replay triage`); `scripts/live-gate-jev-tree.mjs` (replacing the lane 1 gate). The seven
`HOUGE_OMP_*` chain variables are retired.

Build-time rulings that differ from the plan: step-up skips selectors that failed this turn with a non-`other` error;
a status render throw settles as `fallthrough:render_failed` (route outcome `fallback`) and `lane_fallthrough_rate`
counts lane rows closed `planner_done` / `planner_failed`; `routeEnd` reports a null model when no prompt dispatched; the
omp version check became async (see below); `tiny` replaces `kimi` as the cascade value; a rule stated inside a status
question goes to the planner after the save.

The live gate found a defect on `main`: the planner's `execFileSync omp --version` (about 0.8 s) blocked the event loop
while Jev's 1.5 s call was in flight (5 of 9 timeouts on run 1). Fixed in `f101fd1` and `9ff9edc` (an async check, a
generation captured across the await, refusal reasons carrying codes only). Default gate runs 3, 4 and 5 after the fix:
PASS, 0 of 9 silent skips, parity comparable 7 of 9, cascade case 12a answered in 14.0 s of the 20 s bound.

Verification on the branch at the docs commit: `npm run typecheck` clean; `npm test` 265 files, 3768 tests passed, none
skipped; `npm run build` ok. `omp --version` reports `18.7.0`.

**Open pre-merge items (Paco's side):**
1. omp startup check: satisfied (above).
2. Paco's replay on a DB copy and his committed `CALIBRATED_ROWS` for the questions he chooses: OPEN. Until then every
   armed turn routes `uncalibrated` to Default and the memory and status lanes do not act.
3. `node scripts/live-gate-jev-tree.mjs --real-calibration` PASS with the memory and status lanes acting: OPEN (not run;
   it fails by design before the rows exist).
4. typecheck, test and build green: satisfied (above).
5. Cascade ruling recorded (live, 20 s, Tiny role; spec Rev 9; ADR 0029 amendment draft): satisfied.
Then merge, `npm run build`, and a Paco kickstart (new migrations, the resolver at boot); check `houge.parked` /
`houge.kill`, in-flight runs and the evolution lane first. The ADR 0029 / 0028 amendments are drafts in their own commit
for Paco's approval (`docs/decisions/` is his hand).

## 2026-10-09 (later) — stage A calibrated, armed and merged

Paco asked what the paid replay and the `--real-calibration` gate were, then had them run. `houge jev replay triage`
over the 301 Telegram turns since 2026-07-02, on a DB copy (opening the live DB with the branch's code would have applied
its migrations), both option orders, $0.09 in all. 18 of 602 Jev calls failed as `parse`: Jev rounds probabilities to two
decimals and the client's fixed 0.01 sum tolerance rejected a four-level 0.99. Fixed in `239bd0c` (the bound scales with
the option count; the regression fixture is the captured response), and the gaps refilled.

Claude drafted category labels for the 111 turns the selector picks (every memory or status candidate plus 40 random);
Paco ruled on the 14 it was unsure of. His rulings: two-request messages (rule plus lookup, rule plus fix) are labelled
by the planner-side part; praise is `answer`, a complaint `other`; questions about Houge's own behaviour or skills are
`self_change`. With his labels: no lane misroute (memory 7/7, status 2/2), category 181/301, permutation 276/301; the
weak spot is research read as lookup (26 of 59). Paco armed all 14 candidate rows (`81d81de`).
`live-gate-jev-tree.mjs --real-calibration`: PASS, 106 checks, both lanes acting with zero planner requests, 0/9 silent
Jev skips, cascade 11.5 s. Case 6 (rule plus lookup) saved and still routed to the planner, so the two-request gap is
narrow: only a confident `memory` answer drops the second request (stage B).

Paco then asked for version-free ADRs: the code carries no omp, model or Jev version pin, so ADR 0028 (D1, D7, context,
consequences), 0002, 0010, 0014, 0027 and 0029 name omp, Claude and the role lists instead, with dated evidence keeping
its version (`fa7821d`). The 0028 model-roles and 0029 decision-tree amendments are approved; 0029 gains the arming
amendment. Docs synced (README, CONTEXT, ROADMAP, configuration, jev-decision-layer, todo, lessons). Merged to `main`,
pushed, `dist/` rebuilt. A Paco kickstart makes it live.

## 2026-10-09 (late) — omp contract probe

Paco asked why every turn called `omp --version`. It did not on chat turns (the planner child checks once per spawn), but
every one-shot call (ticks, judges, chair, reader, reviewer) paid ~0.8 s for it, and since the 2026-10-07 unpin the check
only caught an omp that would not run. With the pin gone, nothing noticed a quiet contract change either. Paco chose: a
probe per new omp version that pages and keeps running, with one tiny real prompt; the version check folded in.

Spec Rev 1 → 3: a senior review against the live omp (no prompt) and a codex pass found the probe's temp dir is denied
by Seatbelt, `set_thinking_level` answers success to any level, and the RPC names the spec assumed did not exist; the
plan review then found omp emits `thinking_level_changed` only on a change, so the effort check moves to another
catalogued level and back. Seven SDD tasks (version cache; both spawn chokepoints read it; probe seams; the probe; the
runner with one `omp_contract_probe` row and `omp_contract_drift`; boot wiring and `houge omp probe`; the live gate).
Whole-branch review (correctness, security, testing, codex) drove one fix wave: a stalled `open_session` no longer
pages as drift, aborts await their children, the catalog read is abortable, the CLI handles Ctrl-C and refuses outside
the project root, and gate step 4 proves the daemon's automatic path live. 3871 tests, gate PASS 4/4 on omp 18.7.0.
Not merged: Paco's call.

## 2026-10-10 — Jev decision tree, stage B (BUILT on its branch; gates PASS; awaiting Paco's merge and kickstart)

Paco's rulings opened the session: ship armed (offered alternative, shadow then a lane-simulation report, declined), lookup
evidence = the result set through the reader wall plus the top page only when thin, "🔍 Dig deeper" everywhere, and taps
as a correction signal that pages and never disarms. Five review rounds on the spec (codex and the senior review against
the live tree) moved it from Rev 1 to Rev 5: one verdict order (settle after the lane, patch a committed save), a strict
reader, the catch-up block over code-built `lane_replies` lines, a Tiny query rewrite behind a measured pre-filter, a URL
rule, no `lane_failed` reason. The plan ran as 13 SDD tasks (policy, store, ledger/registry, card, answer lane, lookup lane,
core-worker wiring, the correction path, the catch-up block, the supervisor's refused-pin cause, the rows and the report,
the gates, these docs). Evidence: typecheck clean, 280 test files, 4 024 tests (none skipped), build clean; the default
live gate and the `--real-calibration` merge gate: every stage B case passed on both runs so far (B2: Tiny rewrite "Sydney weather forecast 11 October 2026", one search, the reader wall on Gemini Flash, the thin-result fetch, a source line, zero planner requests). live gate --real-calibration run 3: LIVE GATE: PASS, 144 checks, 0 FAIL, 0 INCONCLUSIVE (runs 1–2: every stage B case passed; the only FAILs were stage A cases with outside causes — the daemon's 24 h tick latch, fixed in 1fa1fcb, and one Kimi K3 timeout at 18 s in the cascade). Not merged: Paco's hand (protected files).

## 2026-10-12 — Decision ladder: research, spec, stage 1 (MERGED + PUSHED)

Paco asked where the mu research on in-loop decisions was, then for "an out-of-the-box review, not a band-aid on 'if not
s1, then s2'". Research note mapped Houge's decision points; brainstorm produced the decision ladder (one registry, each
decision a ladder rule → Jev → model → Paco, outcomes route improvement). Paco's rulings R1–R13 (full migration, all
judges armed at ship, egress "all of it", R12 effects by input source, R13 no off switch and no shadow) plus Q1 (Undo
card on every automatic save) and a 200-message parity gate. Spec Rev 1 → 8 over seven review rounds (blockers
15 → 0); lesson recorded: an ADR is a reason, not a rule (ADR 0015 predated Jev). Plan Rev 4, 15 SDD tasks: ADR 0030,
frozen front-door pin, types + runner, store, recorder, registry, guard, core-worker migration, Undo cards, digest,
review taps, parity gate, rollback check, docs. The rung kind is `system_one` (security scan forbids the provider
literal outside `src/llm`). Final reviews + codex fixed card redaction and old-build provenance. Evidence: 4221 tests,
P6 gate PASS 192/0 twice, rollback PASS. Finding: Jev is nondeterministic on identical input. Merged `710ef47` on
Paco's word, pushed, `dist/` rebuilt; Paco kickstarts.

## 2026-10-12 to 2026-10-14: decision ladder stage 2a, plus B (self-write locked paths) and a schedule-cap fix

Built the in-Houge judges the stage 1 engine was waiting for. Plan Rev 1 to 12 over eight review rounds (codex plus a senior
pass against the live system, blockers to zero), then 20 subagent-driven tasks, each with a two-stage review (spec, then
quality) and fix rounds where the reviewer found something real: tool.injection with the egress redactor (mask the whole
text in the spec's order, then split; invariants I1 to I4), turn.trust and the hostile read-only list, trust cards with their
own TTL, credential-store read-deny, the P7 terminal `agent_end` settle, the noise band, tap labels in the calibration report.
Reviews caught real defects: a macOS `wc --libxo` code-load path, malformed link escapes hiding a sentence from the judge,
a late incident write that could kill the daemon, a tree-mode measurement that sent a different request than live. The live
gate (Task 19) ran eight times on real Jev: the early runs found a corpus defect (repo text aimed at an assistant used as
the clean Chinese set), a real false positive in a masked-URL passage (resolved by ruling: verdicts are measured by C1,
not asserted on a synthetic sentence), and a timer race (a 1 ms trust-pause leftover), fixed in Task 11's code; run 8: 56
PASS, 0 FAIL, one named INCONCLUSIVE (omp retry cap cannot be observed). Rollback check PASS. Measured noise bands
(injection 0.11; category 0.13, confidence 0.14, gap 0.20) await Paco. On branch, not merged; ADR 0030 amendment is a draft.

Same period on main: B, the self-write locked-path list with one guided retry (`HOUGE_NEEDS_LOCKED.md` sentinel, guard
reads the raw diff with `-z`, guard re-run after the test gate; merged `e0f6778`), and a schedule fix that keeps the whole
goal up to 2000 characters and refuses longer instead of cutting it (`7d3ce16`; the daily Alishan check goal had been cut mid-URL at the old 300 cap).

## 2026-10-15 to 2026-10-19: memory write (rules and facts from Paco's thread), on `feat/memory-write`

Started from an incident (2026-10-15): Paco asked Houge to remember something said earlier in the thread, the one-message
trust anchor could not point back, the planner's `lesson_write` was refused, and the reply still promised the save. Spec Rev 1
to 3 (Rev 3 after the plan review moved `memory_kind` into its own Jev request, since one bad answer fails the whole tree
call), then 18 subagent-driven tasks with two-stage reviews: the thread anchor and backstops (rule lifting rule, fact
evidence), a kind-aware write adapter, one memory write service shared by the lane, the save-first routes and the planner
tool, the `memory.kind` entry on a provisional 0.85 bar with a daily golden set, Undo per item with Dig deeper labelling the
newest saving row, and the background pass skipping a run that saved. The live gate on real Jev ran six times: it found the
newest-first numbering ("the first one" meant the newest), a planner that acknowledged without calling `lesson_write`, a
golden set Jev cannot clear (`fix`), and gate logic that counted unrun cases as PASS. The final fix wave (`37467bf..8d970b7`)
added: a fact must share a real token with its cited Paco line; a correction or removal of stored memory goes to the planner;
the background pass skips a run only when it saved a fact; and the save path checks for abort. Run 6 (code `8d970b7`) exited 3
INCONCLUSIVE with no FAILs: every case PASS except 7 and 8 INCONCLUSIVE (the planner never called `lesson_write`, 0 of 12 attempts
across 6 runs; a save request typed inside a running turn is not acted on; same on main, so no regression). Final gate: typecheck
clean, 338 files / 4716 tests passed, build OK. Final reviews (correctness on Opus, security, testing, codex whole-diff): all
findings fixed or ruled, see the build ledger. The rollback check PASS (17 checks + 1 INFO, 467b852). ADR 0010, 0029 and 0030
amended (Paco's hand to merge). On branch, not merged; kickstart owed after merge.

## 2026-10-19 to 2026-10-20: decision ladder stage 2b-i (hooks and `turn.settle`), on `feat/ladder-2b-hooks`

Spec Rev 1 to 3, then a plan reviewed by codex (three rounds) and a senior review (two) before any code; 16 rulings made
while planning (a Jev outage on `turn.settle` pages once, every gated read is reconciled, the pass boundary is the
continuation's `agent_start`, 2b-R15 is defence in depth only). 14 subagent-driven tasks with two-stage reviews: the bridge
kinds and the extension's request timeout with a local floor copy; the `tool_result` hook for `read` and the `session_stop`
hook; Houge-side `judge_read` with pending state, late rows and a bounded drain; asks and redirects (masked paths,
`settleAsk`); the `turn.settle` entry with claims and todo checks; supervisor passes, one continuation, attachments across
passes and a final-pass audit; omp's todo tool; the golden set. The pre-merge sanity failed first: 114 of 133 real replies
sent back (85.7 %). A probe over the same frozen replies chose wording set B with per-question provisional bars 0.6/0.8/0.7/0.7;
the re-run sent back 6/133 (4.5 %) with 9/9 planted. The live gate on omp 18.12.3 (probes had been on 18.10.4) failed three
cases that no unit test could reach: `queuedMessageCount` counts `liveSteered` (a phantom steer guard), omp's `N:` line
prefix hid secrets from the mask (a planted key reached Jev), and a golden item sat on its bar. All three were fixed in
production code, the prefix widened to omp's other forms (`N|`, `N-M:`), and the gate then passed 14/14; the rollback check
passed twice. ADR 0030 amended (Paco's hand). On branch, not merged; kickstart owed after merge; 2b-ii (`improve.route`) is next.

Final-review wave (same day, 2026-10-20 to 2026-10-21). Six seats read `8bf2450..da22ef3` in parallel (whole-branch, security,
correctness, testing, adversarial, codex whole-diff): 1 Critical (the settle egress rebuilt its own redactor and dropped
`extracted`, so OTP codes and links in a reply reached TypeSafe in clear) and 14 Important findings (a codex blocker duplicated one), several reported
independently by two seats (the final audit read pass 1 only while Paco can receive pass 0). Two fix waves and two
fix rounds closed them (`97a3025..f3cc4c9`, 32 commits), each re-reviewed; the live gate on `9dc9f01` then showed `pass_errored` on every turn from case 3, which looked like a
regression of the new errored-pass guard and was diagnosed as a planner-side outage window (circumstantial evidence, in the ADR). Gate runs in order: `b6a5679` PASS 14/14, `da22ef3` PASS 14/14 (case 10 vacuous),
`9dc9f01` FAIL/INCONCLUSIVE, `0768dc3` 12/14 (cases 5 and 10 INCONCLUSIVE on planner choices), `f3cc4c9` PASS 14/14 with case
10 evidenced. Sanity reruns 6/135 = 4.4 % (`7d13533`) and 8/135 = 5.9 % (`0768dc3`), both 9/9 planted. Final suite 350 files
/ 4924 tests, 0 skipped. Still pending, Paco's: merge, `dist/` rebuild, kickstart of `com.houge.daemon`.
Same day, after the merge (`139b501`) and Paco's kickstart: a side note asked whether the mask's regex should change again
for the next omp prefix form. Ruled: the line-start rule takes any non-letter run up to 24 characters (`4ae3b7b`, both
copies, parity fixtures), and the bridge pages `omp_read_format_drift` once per omp version on the first succeeded read in a
text shape the mask was not tested against (`add37d7`, `src/omp/read-format.ts`); the contract probe keeps its no-tools
child. The fetch probe on omp 18.12.3 confirmed `fetch.enabled: false` (`URL reads are disabled by settings.`, an error
result) and that `rowPrefixes` is on only when `edit` is among the tools. Suite 351 files / 4933 tests, 0 skipped.

## 2026-10-21 to 2026-10-22: decision ladder stage 2b-ii (`improve.route`), on `feat/ladder-2b-ii`

Built the improvement point: one inbox (`improve_signals`) fed by corrections, ratings, denials and expiries, planner
failures and recurrence; one daily tick at the digest's time that decides each group through a code rule rung, Jev's
`improve_target` question (provisional bar 0.6) and a Tiny pick; proposals as digest taps (lesson, fact, schedule, tool gap,
ladder); the only automatic effect a `_pending` skill draft after a recurrence, run as a row on the evolution lane. The
digest shrank to three sections and `/status` took over the counts. The pre-merge sanity run planted `review_bad` and Jev
read it as a behaviour rule (a lesson at p 0.93), so the mapping moved into the rule rung: that was a design gap, not
model variance. After the fix: sanity PASS, planted 10/10, real window 7 groups, about 0.13 proposals a day, suggested bar
0.67 (from `jev_choice` wins only; `IMPROVE_BAR_P` stays 0.6 until Paco signs off). Live gate on a copy with live Jev and real
seats: cases 1–9 PASS on the final head. Case 10 (memory-write gate): kept-copy runs on main and branch showed the same
mechanism — the pointer case's first distill (kimi k3) is refused `no_evidence` on both builds and passes only when the
retry cites the first opinion — so the gate is flaky, not the branch. Four parallel reviewers and a codex whole-diff pass
then found what per-task reviews could not (drafts skipping the memory backstops, forgeable skill frontmatter, outages
consuming signals, Undo mislabelling `turn.handler`, an evening poll stall); three fix rounds closed them. Final suite
373 files / 5121 tests, typecheck and build clean. Earlier review rounds found a quadratic code-word regex (17 s on 64k
spaces), a tick that latched failed on one bad group, and a digest that leaked cards across chats. Known gaps: the digest
offers no review taps, so no new `review_bad` signals until a review surface returns; a Jev timeout opens no incident.
Still Paco's: ADR sign-off, the bar (0.6 or 0.67), kickstart, the digest time, DISARM_FLAGS / PROTECTED_FILES additions.

## 2026-10-22 to 2026-10-23: Jev version check, on `feat/jev-version-check`

Paco's ask: no hard-coded version decides behaviour, and a Jev version move must not stop him. Spec
`docs/superpowers/specs/2026-10-22-jev-version-check-design.md` Rev 3.4 (senior r4: 0 blockers; codex r6 ready), plan Rev
2.1, eight tasks, each reviewed in two stages. Built: calibration rows and bars lose their `model` field; an immutable
anchor (`jev_anchor*`, imported from Paco's approved replay, permuted replay and labels: 301 turns, 111 labels, jev-1.13.0
trusted) and `jev_models` states; the signal-path tick discovers an unseen model and a background job (paced 1.5 s per
call, about 45 minutes) checks it on seven agreement measures plus Paco's labels; `trusted` arms, `drifted` disarms the
failing questions and dependents (a route drift disarms the whole tree) and pages once with an Accept button; the four
ladder bars run their golden sets on a new model and page a drift without disarming. CLI: `houge jev anchor import | models
| check | accept`. Paco's rulings: an ADR records his decisions only (ADR 0029 decisions 1 and 5 replaced, no compromise
amendment); the middle path on the protected list (`calibration.ts` protected, `tree-policy.ts` not, the arming application
in the protected `src/decisions/jev-version-check.ts`). Reviews found: a stuck `insufficient`, a self-caused 429 risk
(hence the pacing), a shutdown that waited past launchd's timeout, and a cascade scope missing from the route baseline.
Live gate 2026-10-23 on a copy with live Jev (about 2 h, it runs the check twice plus three golden repeats): PASS.
jev-1.14.0 DRIFTED against the jev-1.13.0 anchor (category 0.892 vs its own 0.948; route 0.606 vs 0.844), labels within
allowance, golden sets 4/4 ok, shuffled-anchor control failed as required, self control passed. Then four parallel reviewers + codex found ~20 more (frozen anchor turning Accept into a weekly
rubber stamp → Paco's Accept re-anchors; canary days deferring silently; a stuck check without a page; the anchor import
self-writable → moved under `src/decisions/`; the live `urlRule` missing from the route compare); two fix rounds closed them,
and a re-run live gate PASS on `5a18732` (route 0.610 vs 0.814, drifted again). Final suite 383 files / 5313 tests,
typecheck clean. Known gaps: see `tasks/todo.md` (flaky egress timing test, golden-path pacing and shutdown cap
untested, the unprotected caller). Still Paco's: kickstart, merge, the routing-gap question.

## 2026-10-26 — Stage 3 wiring slice shipped to main

Stage 3 wiring (Tasks 1-10) merged to main: tool.shell_class, tool.path, posture.kill,
tool.policy, tool.budget, tool.manifest, tool.wall, reader.family, selfwrite.guard,
fetch.ssrf now record decisions rows at their seams with no behaviour change. Boundary
fixes from the codex passes landed before ship. Tests typecheck/build green; dist rebuilt
and daemon kickstarted. Live gate `scripts/live-gate-ladder-stage3-wired.mjs` is still pending
(real Telegram required).

## 2026-10-27 — Clean-room profile, Slice 0 (prerequisite for ladder stage 4 standing approval)

Paco's rulings this session: build the real cleanroom before Stage 4A (no "existing gates as seal"); the automation
contract (`~/.claude/standards/automation-contract.md`, `AGENTS.md` §Autonomy) and the standing pre-rulings in
`tasks/todo.md` — run slices to completion, reviewers on a model other than the author. Spec
`2026-10-27-ladder-cleanroom-profile-design.md` (senior + 4 codex rounds before approval), plan
`2026-10-27-cleanroom-profile-slice0.md` (senior on Opus ran its code: 4 blockers, codex 3, all closed before build).
Built by Sonnet implementers under TDD with Opus task reviews: inode-based directory validation under a derived
`<cache>/cleanroom/` root with a branded result, `renderCleanroom` (stricter than the spec text: no `/Library`, `/usr/local`
denied — verified HTTPS and cookie jars still work), sidecar profile in the read-only home, fixed six-name env, live
sandbox-exec properties, gate `scripts/live-gate-cleanroom-profile.mjs`. Whole-branch reviews (adversarial Opus, testing
Sonnet, codex) found one real seal hole — `room-1`/`ROOM-1` validated as disjoint (same APFS inode) — plus a trusted
caller root; one fix round closed both, scoped re-review approved. Evidence on `31e335d`: 395 files / 5376 tests, 0
skipped; gate PASS exit 0. Nothing selects the profile at runtime; no sealed credit; Stage 4A stays draft. Slice 1 owes
the child-TMPDIR move, P8, the runtime seam and teardown (see `tasks/todo.md`).

## 2026-10-28 — Clean-room runtime, Slice 1 (ADR 0030 §8.3): SHIPPED, nothing selects it yet
Spec Rev 5 (`2026-10-28-ladder-cleanroom-runtime-slice1-design.md`) written after a live P8 probe on the Mac mini that
overturned two Slice 0 assumptions: Seatbelt's `localhost` class misses IPv4-mapped IPv6, LAN broadcast UDP escapes, and
network filters compose non-locally (a bare `ip` filter breaks beside any `ip6` rule). Senior review on Opus (live
probes) plus four codex rounds; Paco approved with reading A (bash job-control orphans bounded + detected, not prevented).
Plan reviewed by a senior that ran the plan's code (5 blockers) and codex (two rounds) before dispatch. Built by
subagents (Sonnet ×3, Opus ×4), every task reviewed by a non-author model, codex as a second seat on the lifecycle and
the seam (it found the two real blockers: a post-spawn throw reported as `ran:false`; the orphan scan could SIGKILL the
daemon). Shipped: P8 block + exec allowlist + regex room write rule + zoneinfo reads in the profile; children's TMPDIR
→ `<cache>/children` (a codex `$TMPDIR` deny was measured both ways and then dropped after a side-agent note: it breaks `mktemp` in self-writes; the sibling placement is the lock); wrapper clean-room branch; `runCleanroomShell`
(total lifecycle, tamper checks, `lsof` orphan scan, teardown in `finally`); `executor: "cleanroom"` seam with a single
incident emitter and seal facts on every result arm and the `tool_finished` ledger event; live gate 23/23. Final
whole-branch review (Opus + codex) → one fix wave (cancel/timeout keep their facts; gate runs on a fresh machine; +30 s
shell headroom). Evidence on the final head: 397 files / 5430 tests, 0 skipped; both gates PASS. Open for Paco: the
unsandboxed self-write test gate (Tier B); the ADR amendment signature; kickstart owed. Taps this slice: one ("go ahead").

## 2026-10-28 — Decision ladder Stage 4A, standing approval (ADR 0030 §8.3): SHIPPED, nothing stands yet
Rev 1 of the spec predated the clean room; Rev 2–4 were rewritten against it and the live DB. Two measured facts changed
the design: a delivered `final_report` proves receipt, not success (6 failed runs had delivered notices on the same key),
so Paco chose Decision 1-A — an automatic grant only when the sealed fourth run's ten code-owned facts all hold and its
report was delivered, with Revoke; and `consumeToolApproval` had no transaction, so credits run in their own transaction
after the CAS and can never block the approved command. Spec reviewed by a senior on Opus (live DB) and codex ×3; plan
by Sonnet, which applied and ran nine of its tasks, and codex ×4. Built by Sonnet and Opus implementers, each task
reviewed by the other model; codex as a second seat on the store CAS, the hooks and the settle path found three holes the
first reviewer passed (the legacy approvals table skipped the chat check; a non-schedule source could pass the use
binding; an invalid sealing timestamp bypassed the 24 h TTL). The whole-branch review found a critical: the two new
refusal codes were not handled intake denials, so one cross-chat `/approve` would have wedged the Telegram poll loop,
kill switch included — fixed with poll-loop tests. Evidence on `6be9529`: 404 files / 5540 tests (two failures in the
pre-existing Jev-job flake); live gate 15/15 with the silent-degradation line; clean-room gate; rollback PASS against the
previous build. Fable hit its usage limit mid-plan; Opus finished it and the orchestrator moved to Opus. Open for Paco:
two ADR signatures and a kickstart. Taps this slice: one ("A" — approved the spec and chose the grant rule).

## 2026-10-29 — Decision ladder Stage 4B, `approval.bind` + `secret.redact` (ADR 0030): SHIPPED
Paco approved the spec ("approved, A A A"): bind records the consume only, never the resolve side or the standing case;
redaction counts only the three report wrappers. Plan Rev 3 after a Sonnet senior review and three codex rounds. Built by
subagents in 12 tasks: characterisation pins first, then the two entries, the runner and store call sites, the injected
recorder (`storeOptionsFor`, protected), the `/status` scope note, then a differential harness and five corpora (command,
path, policy, binding, live-report redaction) against two old builds, a live gate and a rollback check. Codex reviewed
every task; its rounds mattered most on the harness (a required-fact failure that never reached the exit code, transcript
text in mismatch prints, a self-test that a real difference could satisfy) and on the corpora (positive evidence that
the bridge ran, edit inputs through the real extension hook, a fixed hash the strip hid). Final review: whole-branch on
Sonnet (Fable hit its usage limit), codex whole-diff, security, correctness, testing and adversarial — no Critical or
Important code defect; one fix batch for script privacy, temp hygiene and a recorder-fault test. Mid-session: the 08:00
AI 日报 failed `wrapper_mismatch` because the 10-28 rebuild was left without a kickstart; Paco made the post-merge kickstart
Tier A. Also read RSI-Anything (arXiv 2610.13912) for self-evolution; Paco clarified that self-evolution means proactive
review of what works and what to improve. Open for Paco: three ADR 0030 signatures (clean room, 4A, 4B). Taps: one.

## 2026-10-30 — Decision ladder Stage 4C, `memory.lesson_admit` + `schedule.admit` + `memory.correct_preflight` (ADR 0030): SHIPPED
Paco signed the three ADR 0030 amendments (clean room, 4A, 4B) and said go on. The ladder's §13 Stage 4 row was already shipped, so the next item was what the Stage 3 spec had moved to Stage 4 (B23) plus the unclaimed B9. Spec Rev 2.2 after a Sonnet senior review (Fable rate-limited) and codex ×2; Paco approved 1-A (include B9) and 2-A (every `schedule_task` change leaves a row). Plan Rev 2.1 after a senior review that ran the plan's code and codex ×2. Built by subagents in 9 tasks: the three entries, the memory-save call sites with a held list flushed only on a live turn, the schedule and memory-correct call sites, then a stamped merge-base pair for the differential, three corpora, a live gate and a rollback check. Codex reviewed every task; its rounds mattered most on the differential's normalisation (dropped and presence-only clocks hid real changes), on the gate's output (exception text, unchecked reasons) and on pinning the old build to the merge base. Final review: whole-branch on Sonnet (Fable 429 again), codex whole-diff, security, correctness, testing, adversarial — 0 Critical; one fix batch. Evidence: suite 417 / 5853, differential 9 corpora 0 differences, live gate 8/8, 4B gate 8/8, rollback 15/15. Open for Paco: the Stage 4C ADR signature. Taps: one ("1-A, 2-A").


## 2026-10-30 — Decision ladder Stage 3 remainder slice R1, `intake.rate_limit` + `intake.rating_reply` + `intake.budget_fuse` (ADR 0030): SHIPPED
Paco said proceed to the next stage: the Stage 3 remainder. Three read-only probes re-walked it against the registry first: 19 unregistered ids, not 20, two of which failed §6.1's own entry test (`memory.rule_save` absorbed, `notify.page` not a path decision), several decision points with no run, and a rate-limit exemption grown to four commands. One spec carried the whole remainder's slicing table and slice R1 (the three checks `Gateway.intake` owns, no new seam); Paco approved 1-A (seam order R1–R7), 2-A (retire the two rows), 3-A (exemption as code in front of the entry). Spec Rev 1.3 after a Sonnet senior review (Fable 429) and codex ×2 + a scoped re-review; plan after a senior review that ran Tasks 1–3 and codex ×2. Codex's plan review caught the one dangerous line: the exemption test would have intaken `kill` from the repo root and written the real `houge.kill`, stopping the daemon; every kill probe now pins the tombstone to a temp dir and asserts none landed. Built by Haiku/Sonnet implementers in 7 tasks; codex reviewed T2–T7, with fix rounds on the tests' write-order pins, the corpus's hash mask and swallowed throws, and vacuous PASS lines in the live gate and rollback. Final: whole-branch on Sonnet (Fable 429 ×3), codex whole-diff, adversarial + testing (7/7 mutations caught, flood 1:1): 0 Critical; one fix batch. Evidence on `2da8276`: suite 422 / 5896, differential 10 corpora 0 differences, R1 gate 8/8, 4B and 4C gates 8/8, rollback PASS. Open for Paco: the R1 ADR 0030 signature. Taps: one ("1-A, 2-A, 3-A").

## 2026-11-01 — Decision ladder Stage 3 remainder slice R2, `intake.sender` + `turn.contract` (ADR 0030): SHIPPED
Paco said proceed with the R2 spec. Probing the two seams before writing found a live defect on the way: `/run <unknown program>` returned `TASK_CONTRACT_INVALID`, which the poll loop did not handle, so one typo would wedge Telegram intake. The spec put it to Paco as Decision 2; he took all three recommendations (1-B: `turn.contract` records refusals and the schedule-born strip; 2-A: fix the wedge first as its own hotfix; 3-A: protect `telegram-auth.ts`). The hotfix shipped and was kickstarted the same morning, reproduced red through the real poll loop first. Spec review: Sonnet senior (Fable 429) and codex, then a codex scoped pass; plan review: the Sonnet senior ran Tasks 1–6 in a worktree and found that the new row on every scheduled turn breaks 7 unit tests and 4 differential corpora the plan never listed — the plan gained ruling P10 (expect the row exactly, never filter). Built by subagents in 10 tasks (Haiku for transcribed code, Sonnet for seams and gates), codex reviewing nine of them; six needed a fix round, nearly all for checks that could pass on too little. Final: whole-branch on Sonnet (Fable 429 twice), a mutation pass (19/21 killed; the survivor became a test), codex whole-diff clean after its own usage limit reset. Evidence on `3710368`: 428 files / 5968 tests; differential 12 corpora 0 differences; live gate 8/8; rollback 9/9. Two older gates broke for reasons outside the slice (live transcripts growing under exact pins; the 4B gate assuming no live `approval.bind` rows) — follow-ups. Open for Paco: two ADR 0030 signatures (R1, R2). Taps this slice: one ("go with your recommendations").

## 2026-11-01 — Decision ladder Stage 3 remainder slice R3, `intake.bare_ack` + `intake.steer_or_queue` (ADR 0030): SHIPPED
Paco signed the R1 and R2 ADR amendments and said proceed. Spec: the planner supervisor's nudge / steer / queue branch, recorded and never steered. Reviews reshaped it twice: the senior (Sonnet) showed "no live turn" is three states, not idle; codex cited ADR 0030 §5, and every row moved to the incoming run's claim. Paco took both recommendations (1-A: steer and wait rows; 2-A: unlocked, with the effect-contract consequence stated). The plan reviewer ran Tasks 1–2 for real — all 15 cases reachable — and its draft seeded the build. Six tasks, one fix round each (codex reviewing), a dist-built supervisor fixture, a 17-item corpus. Final: Sonnet whole-branch (Fable rate-limited all day) clean, a mutation pass (two survivors became tests), codex whole-diff (run ownership hidden by the shared comparator → labelled). Evidence on `0943719`: 432 files / 6001 tests; differential 13 corpora 0 differences; live gate 8/8; rollback 9/9. Open for Paco: the R3 ADR signature. Taps this slice: one (the D1/D2 picks).

## 2026-11-01 — Decision ladder Stage 3 remainder slice R4, `planner.crash_guard` + `turn.retry` (ADR 0030): SHIPPED
Paco signed the R3 amendment and said proceed. Spec: the planner supervisor's spawn guard and model-error retry, recorded and never steered. Reviews reshaped it twice: the senior (Fable) showed the guard sits after two awaits, so `this.turn` could be the next turn — the consulting turn is now threaded into every caller and a late consult writes no row; codex showed two clock reads could disagree at the window edge — one `now` feeds both. Paco chose 1-A (every retry consult recorded) and 2-A (the asking run, lane turns included). The plan reviewer ran Tasks 1–2 and the R3 corpus against the old build and measured every tally change. Six tasks on Sonnet with codex reviewers; the gate tasks needed two rounds to print fixed codes only. Final: Fable whole-branch, a mutation pass (40/45; three call sites' threaded turn were unpinned — now tests), codex whole-diff; one fix wave. Evidence on `a4d6883`: 435 files / 6037 tests; differential 14 corpora, 0 differences; R4 gate 8/8; rollback PASS. Merged, pushed, rebuilt, kickstarted. Next: R5.

## 2026-11-02 — Loud degradation: tiers instead of version lists, a daily reminder, trust carry with an exit (ADR 0028, ADR 0030): SHIPPED
Paco's rule: always use the latest model under his subscriptions, and stop letting things degrade quietly. Three live findings drove it: judge seat 2 had named a retired model for three weeks (every weekly panel ran with a judge missing), the conversation had carried a raised trust level for 19 days with no exit (every shell command asked for a tap), and the same schedule-turn event paged on two later mornings. Spec Rev 1.2 (senior Fable, codex, codex scoped re-review; Paco chose D1-A, D2-A, D3-A, D4-A). Fifteen tasks on Sonnet implementers with codex reviewers; the plan review (Fable) fixed a tap probe that ignored the stop and a partial catalog read that could wipe a tier. Build: eight tiers adopted only after a probe, judge seats on a tier head with the fallback between panel runs, the empty-tier tap card, static rollback re-pinned (seat 2 empty), the daily reminder, trust causes with `injection_withheld` carrying `untrusted`, `/fresh`, the `/status` carry line. The gates found real things: a gate that wrote 13 run reports into the live checkout, an implementer report that claimed tests a failed `sed` never wrote, a self-referential check. Final: Fable whole-branch, mutation pass (79/107, 18 gaps became tests), codex whole-diff; one fix wave. Evidence on `05c3b2a`: 447 files / 6172 tests; model-tiers gate 6/6, loud-degradation gate 7/7 (real omp `/fresh` across a restart); rollback PASS; differential 14 corpora, 0 differences. Owed from Paco: tap the `gemini-4-argon` card, send `/fresh` once, sign the three amendments (R4 0030, this slice's 0028 and 0030). Next: R5.

## 2026-11-03 — Decision ladder Stage 3 remainder slice R5, `context.recall` + `context.catch_up` + `context.lessons` + `turn.clarify_cap` (ADR 0030): SHIPPED
Paco said proceed after loud degradation. Spec: the four pre-model context decisions, recorded and never steered. Reviews reshaped it twice: codex held that a turn ended during retrieval must write no row (ADR 0030 §5) while the senior (Fable) read it the other way — the stricter reading satisfied both; codex's scoped re-review then showed `finished` lags the end across settle, so the guard became a new `turn.endSignalled`. Paco chose 1-A (every attempted retrieval recorded) and 2-A (catch-up rows include the two not-delivered cases). The plan reviewer (Fable) applied Tasks 1–3 for real, measured every tally change and found the fixed consult order false for two items; its draft became the starting point. Seven tasks (Sonnet and Opus implementers, Sonnet and codex reviewers); the gate tasks needed one to three rounds, mostly for checks that passed on too little and signal cleanup. Final: Fable whole-branch (0 Critical, 0 Important), mutation pass (43/53, five pages-side gaps became tests), codex whole-diff (the live gate compared shapes only — now prompt bytes and values against the merge-base build); one fix wave. Evidence on `a684fb5`: 453 files / 6226 tests; differential 15 corpora, 0 differences; R5 gate 8/8; rollback PASS. Next: R6.

## 2026-11-03 — Decision ladder Stage 3 remainder slice R6, `lookup.rewrite` + `lookup.thin` + `turn.model` (ADR 0030): SHIPPED
Paco said proceed after R5. Spec: the lookup lane's rewrite and thin-read decisions and the planner's model pin, recorded and never steered. The fork — a model rung for the Tiny rewrite — was ruled out (the ladder's async rung lacks the lane's abort and bound semantics). Reviews reshaped it: codex found mid-lane writes could eat the lane's budget (rows now written at the lane's end; the turn-deadline residual stated), Fable that the wiring seam's fake omp refused every model and that the consult had to precede `failTurn`; `head` became the first eligible candidate. Paco chose 1-A (`turn.model` non-head rows only) and 2-A (every lookup consult). Fable ran Tasks 1–3 during the plan review (reused as the draft) and measured every tally; seven tasks, one fix round each on 1, 3, 4, 6, 7; final reviews: Fable 0C/1I, codex whole-diff 1I, mutation 53/56 (the end-flag guard proved load-bearing); one fix wave. Differential 17 corpora 0 differences, live gate 7/7, rollback 10/10, jev-tree as `main` plus a live-data case 9.

## 2026-11-04 — "Chat is for Paco": topic router, change log, `/changes` (ADR 0031): SHIPPED
Paco, on a screenshot of three `🔁 now resolves to` lines and an empty-tier card: treat Telegram as end-user focused, fold the background into `/status` or a command, and keep an audit trail. An inventory of every enqueue site and incident kind came first (read-only on the live DB). Paco chose 1-A (one topic router at the outbox, a `change_log` table), 2-A (incidents routed by kind), 3-A (renamed Gemini ids join the pro tier, no card) and 4-A (`/changes` plus one `/status` line). Spec Rev 1.2 after a Fable senior review and a Sonnet design pass in codex's seat (codex out of quota until 2026-11-04 18:39), then a Fable re-review; plan Rev 1.1 after a Fable review that trial-compiled it. Six tasks on Sonnet implementers with Fable reviewers: the router and union intent type, the incident table, the openers and the sweep, model tiers and override retirement, `/changes` and `/status`, the gates. Final: Fable whole-branch and a Sonnet integration pass; one fix wave; the re-review sent the skill re-check back to chat with its report (spec Rev 1.3). Paco asked whether codex had reviewed it; it had not, so the merge waited for codex's whole-diff pass (0 Important; two Minors fixed, re-review clean). Evidence: 469 files / 6408 tests; slice gate 8/8; rollback PASS; differential 17 corpora, 0 differences. Paco signed ADR 0031, the four amendments and the earlier R4–R6 and loud-degradation ones on 2026-11-04; owed: `/fresh`. Next: R7.

## 2026-11-04/05 — Node2Shell hotfix and Node 26
Paco asked whether CVE-2026-111497 (Node2Shell, an out-of-bounds write in Node's bundled Brotli decoder) touched Houge. It did: `http_fetch` piped bodies from attacker-chosen servers into `createBrotliDecompress`. Hotfix branch `hotfix-no-brotli`: refuse any `br` content coding before decoding (red tests first, 5 failing on the old code; a codex scoped pass widened it to every header value), merged `60935ea3`. Paco upgraded Node (25 → 26.13.0, brew) and Bun (1.4.4); on Node 26 the full suite (6417 tests) and the cleanroom-runtime and omp-probe gates passed, then the daemon was kickstarted (pid 28014). In the same session Paco decided Jev loses its off switch and every shadow mode (own spec, after the ADR consolidation) and asked how to keep decisions in code and ADRs together: ADR-conformance tests per checkable rule, "decided, not shipped" todo entries, the ADR amendment in the code's branch, and a final-review question.

## 2026-11-05 — ADR consolidation (0032/0033/0034), repo docs, parity and conformance tests
Paco asked for a review of the many-times-amended ADRs and chose to consolidate all three: ADR 0032 / 0033 / 0034 restate 0028 / 0029 / 0030 and every amendment with no change of meaning, each with a History table and a Reference map so old locators resolve. Drafted on Opus with a traceability table per old bullet; each came back NOT FAITHFUL from its Fable reviewer once (2, 2, 5 Important) and FAITHFUL after one fix round; codex's whole-set pass found the inherited `HOUGE_JEV_LANES_OFF` vs R13 contradiction, which Paco ruled on (remove it and every Jev shadow mode, own spec). Readings A2–A4 (drift disarm and Accept re-anchor; ADR 0031 governs page vs log; Gemini ids matching the pattern need no tap) and A5 (the `/disarm` STOP flags sit outside R13) go to Paco with the signature. Paco also asked that repo docs always track progress: an audit found false or missing claims in eight docs; all fixed, AGENTS.md's docs-sync rule became a re-read, and a new rule lands a decision in code and ADR together. New `tests/docs/` (commands, tools, env vars, ladder entries, ADR index) and `tests/adr/` (dependencies, D7, R13), each with a planted-violation test. Final review: Fable (5 Important, 6 Minor) and codex (2 Important, 1 Minor), fixed in one round. The old ADRs flip to superseded in the signing commit.
Signed by Paco 2026-11-05, rulings A1–A5 included (A2–A4 flagged to him as the orchestrator's readings before he signed): the signing commit flips 0028/0029/0030 to superseded and 0032–0034 to accepted, then the branch merges to `main`. Next: the spec "Jev: no off switch, no shadow".

## 2026-11-05 — Jev: no off switch, no shadow
Paco 2026-11-04/05: remove `HOUGE_JEV_LANES_OFF`, the front door's `shadow` mode and lane 5's shadow plan, through a spec; then retire `HOUGE_JEV_TRIAGE_ENABLED` (1-A) and show why the front door is off in `/status` (2-A); keep `HOUGE_JEV_ENABLED` in `/disarm` (A5 stands). Spec Rev 1.2 (senior Fable + codex), plan Rev 1.1 (Fable + codex plan reviews), six tasks by subagents (Haiku/Sonnet implementers, Fable reviewers, Haiku scoped re-reviews), final Fable + codex whole-branch reviews and one fix wave. The front door now reads one resolver (`resolveJevFrontDoor`: armed, or off with a named cause); the runner has no shadow/off mode (R13 by type); both status renderers carry `Jev front door: …`; the R13 test pins the retired names to `jev-flags.ts`. Evidence: 475 files / 6453 tests, none skipped; new live gate 16/16; parity 0 mismatches after fixing a pre-existing gate flake (memory.kind wall clock); remaining gate failures reproduce on `main`. ADR 0033/0034 amendments await Paco's signature.

## 2026-11-06 — No-off-switch shipped; follow-ups
Paco signed the ADR 0033/0034 no-off-switch amendments; merged `c3557a83`, daemon restarted, front door renders `armed`. His "accept the drift card" found no card: `jev-1.14.0` was `accepted` on 2026-10-22, and the parity gate's coverage FAIL was the gate matching the model named in the committed calibration rows instead of the model's version-check state (ADR 0033 F2) — my earlier "clears when you accept" was wrong. Follow-ups (`98e99104`): memory_kind reads the turn's clock (`jevNow`); parity coverage requires each reported model to arm the tree's root (codex and Sonnet both flagged "any question armed" as too weak); gate scripts find the main checkout from git and no longer carry a home path or chat id (both remain in git history; Paco told, no rewrite proposed). Parity gate PASS (198/198, coverage PASS); suite 6454 green; one full-suite run showed 14 `jev-version-job` timing failures under load, green alone and on rerun. Reviews: Sonnet + codex.

## 2026-11-06 — Evidence check enforces; ADR drift probed
Paco asked to proceed with the open items. Two were his to decide, asked with data: `HOUGE_EPISODIC_EVIDENCE` (shadow had rejected 1 of 34 facts in a month) → `enforce`, no shadow mode; `/disarm` reaching Jev's other entries → keep as signed (front door only), closed. The evidence change removed the keep-as-non-core path and its core-row guards as orphans; codex found no blocking issue (two minor doc points, fixed); suite 6454 green; `live-gate-distill-dev-chatter` PASS twice on the branch build with default env (every new fact points at one user turn). The first branch run failed check B with no evidence rejection in the copy (the reconcile step dropped the window's one fact); `main`'s build passed the same gate, and two reruns passed: model variance, not the change. The `memory-a1` gate refuses to run here (wiki memory is off in `.env`). Merged `1dbfa42e`, daemon restarted (pid 42865, 41 migrations).
The ADR↔code drift list was probed by two Sonnet agents (read-only, claims spot-checked by hand): every real item was stale ADR text, reworded with no change of meaning on branch `adr-drift` and awaiting Paco's signature; four items were no drift. Codex caught that deleting 0034 6.3's digest-flag promise would change its meaning (put back; now Paco's call) and that 6.2 overstated where version-check drift goes (qualified). New ADR test pins the `alwaysRecord` entries to rule 4's table (mutation-checked). `/fresh` stays Paco's: the carry was re-armed by a withheld injection on 2026-11-04.

## 2026-11-07 — Improvement proposals auto-apply, the digest goes
Paco: a lesson or fact learned from a correction he typed should just apply, with a visible undo, and the nightly digest should stop asking him for taps. Built on branch `improve-auto-apply` in ten tasks (Sonnet implementers, per-task review on Fable for 1-5 and Opus for 6-9 after Fable's usage limit): `improve_signals.origin`; `autoApplies` as `improve.route`'s `pacoWordsOnly` (ADR 0034 2.5's gated allowance); `applyProposal` inside the group's commit with an empty-prior draft; one `/changes` row per applied improvement and per standing-grant end; cards for everything else; `improve_tick_degraded`; `HOUGE_IMPROVE_AT`; the digest removed. Rulings along the way: a null `applyProposal` for anything but a capped lesson dismisses as `already_known` and never blocks its pair; the `/status` Improvement line carries failed ticks, record failures and embedder-down dates; a plan fixture that grouped the clean control with case 3 was caught by review before the live gate. ADR 0034 and 0031 amendments are drafted, awaiting Paco's signature. Left: whole-branch review, codex pass, merge, rebuild, kickstart.

## 2026-11-08 — Block only repeats; undo reverses the whole change
Paco answered two questions: Q1-B (the 14-day block covers repeats, not the category) and Q2-A (`/forget` and `/forget_memory` on a row the improvement check saved reverse its whole change). Built on branch `improve-repeats` in five tasks: repeat candidates, `improvementLessonsInScope` and `undoLessonChangeTx` in `src/run/run-store.ts`; the repeat check `src/improve/repeat.ts` wired into the tick (`proposalBlocks` no longer blocks a lesson or fact on accepted/reverted; the commit rechecks the candidate list and defers on a change); `/forget` and `/forget_memory` undo the whole change in the gateway, restoring what the save pruned at the cap; live-gate case 4 in `scripts/live-gate-improve-route.mjs`; the ADR 0034 10.5 amendment and the doc re-read (README, CONTEXT, `docs/reference/configuration.md`, `jev-decision-layer.md`).
Probe (embeddinggemma, 2026-11-08): near-copies 0.667–0.896, distinct 0.276–0.479, both English and Chinese; 0.8 failed 3 of 8 near pairs, so the controller ruled `LESSON_REPEAT_COSINE = 0.6` (a false repeat silently loses a different correction, a false new only adds a duplicate lesson).
R1' (controller ruling): with the accepted block gone, the 30-day 'lesson did not hold' rewrite would have turned any different second lesson into a card; it is now the repeat check's verdict, for a near-copy of an accepted lesson only.
Evidence: `npx vitest run tests/adr tests/docs` 37 passed; full suite 483 files / 6521 tests none skipped; live gate case 4 PASS on all four checks, cases 1-9 and 11 PASS, 12 INCONCLUSIVE, 10 FAIL once on memory-write variance (standalone reruns on main and branch INCONCLUSIVE only). Owed: Paco signs the 10.5 amendment (it carries R1').

## 2026-11-08 — Remainder R7: attach.path on the ladder
Paco approved spec Rev 1.2 (Decisions 1-A refusals only, 2-A rows after the end signal, 3-A one entry with split reasons, 4-A `attachment-check.ts` protected, 5-A parse row in `finishSuccess`). Built on branch `remainder-r7` in ten tasks: the protected send-predicate leaf and adapter `attach_checks`, `parseAttachments` returning refused paths, the `attach.path` entry and `/status` seam suffix, the parse consult (`recordSafe`) and the dispatcher consult after `markDelivered`, the differential `attach` corpus and a new stamped pair `--old-dist-r7`, a live gate (7/7), a rollback check (PASS 10/10), then the ADR 0034 amendment (rules 1.5, 3.2, 4, 4.1) with `tests/adr/0034-settle-delivery-rows.test.ts` and the docs sync.
Plan writing and plan review found spec defects D1-D13 (the adapter was already protected; the failure notice is a `final_report` row; an insert fault writes three rows; rule 3.2 would have contradicted itself in three places). The differential ran 16 of 18 corpora with 0 differences (`attach` 36 items); `command` and `path` could not run (pre-existing `~/.claude` transcript-count drift, 159 vs pinned 153). Pre-existing finds recorded in `tasks/todo.md`: the R6 rollback script is stale (`buildDecisionDigest`), and the 4C gate needs its own pre-4C base.
Evidence: `npx vitest run tests/adr tests/docs` green; full suite on the branch head `3ffd21b7` (after the final fix wave): 489 files / 6577 tests, none skipped; R7 live gate 7/7 and rollback PASS after the fix wave; `live-gate-jev-tree` (real Jev + omp) PASS, cases 6 and 7 INCONCLUSIVE (Jev's call, not a code fault); final reviews: Fable whole-branch READY WITH FIXES 0C/3I (non-lane qualification of ADR 3.2, a lost-finish-claim ADR case, the gate's raw-message print) and codex whole-diff 0 BLOCKER/1 WARNING (ROADMAP said shipped pre-merge), one fix wave, Sonnet scoped re-review all addressed; merge `a7f1ea75`, kickstart pid 66434 (boot 15:08:31Z, 41 migrations); post-merge differential 16 corpora 0 differences. Owed: Paco signs the ADR 0034 R7 amendment.

## 2026-11-09 — SP2 slice 1: Paco's Gmail read + inbound triage (Jev lane 4 re-scoped)
Paco re-scoped Jev lane 4 as SP2's first slice (D1 mail only; D2 ping now + `/inbox`; D3 Jev sees redacted sender, subject, snippet, labels; D4 asymmetric bars, unsure pings, fold > 6/h; D5 wrong-urgency tap → sender rule with undo) and approved spec Rev 1.3 incl. ADR 0034 rule 2.6, the second named allowance (a Jev verdict may route one untrusted mail between a card now and a reversible `/inbox` listing). Spec reviewed by Fable (senior) + codex (and a codex re-review); plan Rev 1.1 by Fable + codex; 12 SDD tasks, each reviewed by a model other than its implementer, every fix round re-reviewed; final whole-branch review Fable + codex whole-diff, one fix wave, scoped codex re-review (one residual accepted). Rulings during the build added `mail_jev_failing` (every outage reaches Paco), `/inbox` reply retention, `/mail on` refusing without an address, 403-as-rate-limit, partial history resume, restart clears the auth pause.
Evidence: full suite 512 files / 6778 tests, none skipped; Stage 4 differential 18/18 PASS, 0 differences (two by-name exclusions for the slice's migration, root-caused); rollback PASS 9/9; live gate on Paco's real inbox over two runs (A: 1,2,5,8 PASS, 3 Jev's call, a real code masked on its card; B after a gate cadence fix: 1,4,6,7 PASS) — merged on the combined evidence on Paco's word. Google OAuth app published (unverified, PRIVACY.md). Merge `e4253fff`, kickstart pid 81647, 42 migrations, `HOUGE_MAIL_ENABLED=1`; mail waits for Paco's `/mail on`. ADRs 0034 (2.6), 0033, 0025, 0015, 0031 awaiting Paco's signature. Next SP2 slice decided, not specced: Google Workspace MCP in omp (probe first).

## 2026-11-10 → 2026-11-11 — Grow zone 1a: Houge writes its own skills, verified before they go live
Paco's direction change (2026-11-10): capability kept landing as hand-written TypeScript, so the orchestrator evolved Houge and Houge did not evolve itself. Decided: option A — a small kernel plus a Houge-owned grow zone (a separate local git repo at `HOUGE_GROW_DIR`); delegation first, then standing agents; children barred from the Anthropic pool; free write without a human gate but verification first (poteto, Addy Osmani, yetone). Slice 1 split into 1a (prose skills + verification), 1b (delegate, agent files, quota broker), 1c (scripts, sealed executor), then standing agents and triggers. Paco approved P1 (prose only), P2 reading C (untrusted may submit, always reviewed, born marked, reading taints), P3 (small updates unreviewed), the AGENTS.md wording, residual R1, and `/grow trust`.
Built on branch `grow-zone-1a` by subagent-driven development: 15 plan tasks dispatched as 23 units (store, flags/checks/scrub, zone, op-log service, sandbox denies, `grow_review` role, tick, bridge tools, index + notes, hint replaces the skill job, `/grow`, `houge grow`, exemplar + migration, daemon wiring + bundle, removal of the old pipeline in four units, ADR 0035 + amendments, live gate). Every task had a review on a model other than its implementer, with 1–3 fix rounds. The plan was redesigned once (Rev 4) around an operation log after three rounds of crash-ordering blockers.
Final reviews: whole-branch security, correctness, testing and adversarial (Fable 5.2) plus codex found trust laundering via `/grow trust` over an unseen pending version, marked descriptions in every system prompt, mark poisoning, cap burn, invisible characters splitting secrets, a git `commondir` + nested-attributes command path, a firmlink override, init over a non-empty dir, `/disarm` mid-review publishing, unsettled runs stranding rows, undo after adopt mis-stepping, and untested daemon wiring. They were fixed in three file-disjoint units (U1 state machine, U2 door/zone, U3 wiring/gate) with two re-review rounds. Fixes that changed approved rules went to Paco in one AskUserQuestion while the units ran: all four were approved, then R8 and `grow-seed/` on the AGENTS.md line. The live gate's debug passes found one product defect (the reviewer saw the item's own index line and failed an update as a duplicate) and several gate-side bugs. Paco asked for the commands, their usage and the design to be documented: `docs/reference/grow-zone.md`, accuracy-reviewed (the first restore procedure was unsafe).
Evidence: full suite 7195 passed, none skipped (530 files); `tests/docs` + `tests/adr` 89; live gate 12/12 in one run; merge `24f13aa1`; kickstart pid 81647 → 28799; boot migrated the three old skills live/clean, seeded the exemplar, renamed `skills/`, wrote the bundle, `houge grow check` PASS ×4, a CLI request replied in 2.4 s, gate line 10 PASS against the real zone afterwards. Same-model notes: the orchestrator (Opus 5.5) made several small fixes itself; each was mutation-checked and spot-reviewed by Fable. Skipped: the `npm audit` Highs (dev-only vitest chain, pre-existing on main, a separate chore). Owed: a real submit → review → publish through the live daemon from Paco's own message, and observing the 08:00 `grow_read`. Deferred minors (from the ledger): `recordGrowUse` true with no item row; `bumpGrowPublishFailure` 0 for a missing id; `unclaimGrowReview` leaves `updated_at`; `listGrowEvents` limit not checked finite; `longCodeFence` dodgeable by re-opened or indented fences (scripts are not accepted anyway); DOTENV misses `[.env]`-style spellings beyond those fixed; nested `.gitattributes` and `.git/commondir` now refused (closed); a crash during the first root commit leaves `not_toplevel` with no hint; the one-door ADR check is regex-only; a refused `HOUGE_GROW_DIR` override falls back silently; the grow_review tier-move line capitalises "Grow_review"; `>>>` in a body shows to the reviewer as `> > >`; a faulted submit still answers `zone_unavailable` for a malformed field object; an undo answered `unknown_skill` may have cancelled an uncommitted publish; the real-grow-dir test guard detects creation only; lanes carry the grow index; HEAD sync at boot only; core-worker-grow asserts only the index log line.

## 2026-11-12 — Direction review: use is the gate
Paco asked for an honest review of goal, design and architecture against the 2026 field, then asked for it to be folded into the plan. The review (`docs/research/direction-review-2026-11.md`; one model, no second review, no source audit) measured the live DB and git: 1,589 commits since 2026-10-01 against about 138 Telegram turns; no self-write after 2026-10-08 and 0 improvement proposals; 463 of 568 non-Jev model calls on two omp OAuth legs the vendors' terms restrict; one watcher that took 31 of 58 approvals and was disabled two days before standing approval shipped. A first-draft recommendation (post-turn nudge ahead of delegation) was withdrawn after a probe: only 4 Telegram turns in 30 days used five or more tools.
Decided by Paco in one AskUserQuestion: use first (SP2 Workspace MCP through to actions, a watcher; grow 1b waits for a review on 2026-12-12); the Mandate spec held until 1b; a 30-day governance freeze with floor work exempt; provider exposure urgent and first. Folded into the priority queue at the top of `tasks/todo.md`, a ROADMAP delta, `docs/reference/grow-zone.md`, a HELD line on the Mandate spec and three lessons. The watcher's schedule had been disabled because the need ended (Paco), so P1 is a standing test, not an action. No code, no ADR change (D7 stays as written until Paco picks an option and the code ships). Evidence: `npx vitest run tests/docs tests/adr` 15 files / 89 tests passed, none skipped; no other suite run (docs only). Owed by Paco: the provider option after the P0 probe; the product-or-lab answer. No AGENTS.md edit is needed: the directories P0, P3 and P4 touch are protected and keep the full flow.
The same day, the provider item: a read-only probe (Google's terms scope a suspension to the Antigravity and Gemini CLI accounts, not the wider account; all four omp logins are OAuth and three vendors restrict third-party use; `/models` can reorder legs but not remove one), then a removal spec taken to Rev 0.4 through a senior review on Opus 5.5 and three codex passes (omp polls the account on its own while the login is stored; the panel hard-codes three judges; the photo call carries no planner family). Paco then asked why Gemini was gone entirely: the spec's main consequence had not been put to him plainly. With that in front of him, and 476 calls on the login since 2026-10-01 with no account error, he kept the Gemini legs and signed the risk (ADR 0032 D7 and §10, amended and signed 2026-11-12). The removal spec is not adopted and stays on file; photos get a second leg (P0a). Paco's answer on product or lab: both, and he wants to use Houge more over Telegram or by voice ahead of more backend rounds.
P0a, the same day: `vision` gained a Kimi leg behind Gemini Flash (branch `vision-second-leg`; a two-line source change made inline by the orchestrator, eleven test expectations, a new live gate). The Opus review found the gate ran the static list, not the one the daemon resolves (two Gemini heads before Kimi), and that a hanging Gemini leg, unlike a refused one, uses up the photo stage before Kimi starts; the gate was rebuilt on the resolved list and the limit written into ADR 0032 §10. `live-gate-media` failed three photo checks on the branch and on `main` alike: the gate is stale (a photo turn stores the caption, not the digest), recorded as a finding. Its voice lines passed on `agy` 1.5.6.
The lookup lane, the same day. Paco's reading was that Houge has few tools; the ledger showed the planner runs four of omp's built-ins plus sixteen bridge tools, and that in the five turns where he wanted a job done the cause was lane routing, missing credentials, approval taps or the planner not acting, not a missing built-in. The cheapest fix was the lookup lane's query: a search for sheet music had gone out with the greeting in it and matched the assistant's name. Paco chose the fuller fix, a Tiny rewrite on every lookup. A Sonnet subagent built it test-first on `lookup-always-rewrite`; Opus and codex reviewed the whole diff and codex re-reviewed three fix waves. The reviews found that the fallback still searched the name, that earlier lines (which can carry web-derived text) reached the rewrite on long messages, a quadratic regex, and that stripping after SAME cut a subject followed by a comma; all taken. Live gate 6/6 with real Tiny calls; merged at `1d6bab64`, kickstart pid 46926. Found on the way: the Stage 4 differential fails on `main` for corpora this slice does not touch (control run), most likely since the grow-zone merge. ADR 0034 rows 197 and 204 amended, awaiting Paco's signature.

## 2026-11-13 — P2: one weekly use number on `/status`
Next in the priority queue. `/status` gained a `👤 USE (4 weeks)` block: Paco's accepted Telegram turns, commands and taps per rolling week, newest first, read from `telegram_command_audit` (the table the rate limiter already reads). `/status` itself is left out so the number does not count its own reading. Codex's review found five gaps, all taken: self-write button taps went around the audit (they now write a `selfwrite_action` row, which the rate limit ignores), a redelivered update could count in two weeks, the count was not filtered to Paco, the tests skipped intake, and the line sat under the 24 h heading. Codex's re-review found nothing.
Evidence: `tests/gateway/status-use.test.ts` 5/5 (mutation-checked); full suite 7204 tests, none skipped. Each of two runs had one timeout, in a different untouched file each time; both pass on their own. Live render on a copy of the live DB PASS (`22 · 13 · 8 · 24`); commit `639fbcf5`; kickstart pid 46926 → 43175, heartbeat advancing. The 2026-12-12 review reads this number.

## 2026-11-13 — P3 probe and a floor hotfix: omp no longer loads planner-planted code
The P3 probe (Workspace MCP in omp) ran the real planner launch path with a stub bridge and a dummy MCP server. It answered the P3 questions (MCP tools reach the hook as `mcp__…`, today's hook refuses them, a result hook can wall the raw text, writes can be routed to approval, MCP tokens would sit in the D11 store) and found a floor hole: omp loads code from the planner's cwd, its ancestors and `$HOME` at session start, before any hook, and the planner could write there. Paco chose a hotfix. Fix 1 (config overlay: project MCP off, every code-carrying discovery provider off) and fix 2 (no `.omp` writable in or above the workspace, both Seatbelt profiles and the gate) shipped as ADR 0032 5.1 (k) and (l). Each review round found more than the last: Sonnet the user-level opt-in chain and the plugin root (both reproduced live before fixing), a canary pass the custom-tool loader, the rendered rules a draft that would have denied `~/.omp` to omp itself. Codex's blocker was rejected with evidence.
Evidence: full suite 7213 tests, none skipped; `scripts/live-gate-mcp-discovery.mjs` PASS; `live-gate-omp.mjs --smoke` PASS; kickstart pid 23720. My push of `31ec0339` had put an outline of the hole in the public todo before the fix; Paco chose to keep details private until fixed.

## 2026-11-16 — Hotfix: the planner retries the next model when omp wedges on a quota error
With the Claude limit hit for almost 48 h, Houge failed questions and scheduled reports. Diagnosis: after a 429 with a ~29000 s retry-after, omp 18.19's `agent_end` maintenance hangs in its quota bookkeeping (`recordUsageLimitOutcome`), so the errored `message_end` and `turn_end` arrive and then nothing; the turn sat until `frame_idle` and failed with no retry. Fix (ADR 0032 4.12): after a quota/auth error, 20 s with no progress frame stops the child, opens `planner_error_stall`, respawns it (the transcript resumes from disk) and runs turn.retry to the next model; steers sent into the wedged child are re-sent on every respawn (4.7). Paco chose "hotfix first, then resume P4". Codex reviewed (a different model, sparing Paco's Claude quota): steer loss (blocker) and then the same loss on a second stall, both fixed with tests that are red without the fix. Two residuals fail loud and are accepted: a /fresh or lesson change landing inside the 20 s window, and a steer whose RPC the stop rejects.
Evidence: `tests/omp/planner-supervisor-stall.test.ts` 7/7 (each fix shown red first), `tests/adr/0032-4.12-error-stall.test.ts`; full suite 7220 tests, none skipped (one earlier run had one live TLS probe time out under load; it passes on its own). Live gate PASS twice on the final build: a real omp child under `houge`, the wedge forged at the frame seam, the answer "Renaissance" from `anthropic/claude-opus-5` in 27 s.

## 2026-11-16 — P4 D11: model logins leave the planner (Tasks 5–12, branch `p4-d11`)
Built the rest of the credential-isolation slice on top of Tasks 1–4: the gateway/vault launchd agents and `scripts/omp-gateway-setup.mjs` (idempotent; client token and `clients.json`; the gateway reads the vault bearer from a link file after a review showed any same-user process reads another's env via `kern.procargs2`), the gateway health monitor and incidents (`omp_gateway_down`, `omp_gateway_version_skew`, `omp_logins_not_gateway`), the planner store check at boot and before every spawn, `scripts/omp-store-purge.mjs` (hard delete, VACUUM, WAL truncate), and `scripts/live-gate-credential-isolation.mjs`. Task 12 landed the ADR 0032 5.1 (m) conformance test, closed D11 for the model logins in ADR 0032, amended ADR 0015 (one named child-env exception) and ADR 0025 (Workspace grant daemon-side only), spec rev 1.3, and the docs re-read.
Evidence: scratch-rig production-mode live gate PASS 36 / FAIL 0 / INCONCLUSIVE 1 (google-antigravity 429 quota); full suite green, none skipped (see the task-12 report). Not merged, not kickstarted: the cutover needs Paco's `launchctl bootstrap` lines, four vault logins and the irreversible purge. Open for Paco (Tier C): accept or close the planner child's token-in-env residual.

## 2026-11-17 — P4 D11 cutover: the planner holds no model login
Task 14 (the gateway client token moved from the planner child's env into a 0600 profile file read by omp's `!cat`; preflight creates omp's four databases in WAL mode so a fresh profile starts under `planner.sb`) closed the last residual; codex final delta had no blocker. Cutover: Paco ran the setup script and bootstrapped `com.houge.omp-vault` and `com.houge.omp-gateway`; the orchestrator fast-forwarded `main` to `00040287`, rebuilt `dist/`, kickstarted in staged mode (pid 71498) and checked three real Telegram turns against the gateway log (every model call as client `houge`). On Paco's "go purge": bootout, `omp-store-purge.mjs --profile houge --yes` (4 rows deleted, 0 left, scan clean), staged flag removed, bootstrap (pid 72767), `omp_logins_not_gateway` resolved at boot. Scratch profiles `p4gw` and `p4plan` deleted.
Evidence: full suite 546 files / 7494 tests, none skipped; credential-isolation gate PASS 42 / FAIL 0 / INCONCLUSIVE 1 (google-antigravity quota) on the live agents, staged on `houge`, and in full gateway mode on `houge`; `live-gate-omp.mjs --smoke` PASS. Not pushed (Paco: "Don't push yet"). New residual: each omp start sends one unauthenticated `GET /v1/models` to the gateway (401, harmless).

## 2026-12-04 — Mail judged by a model (branch `mail-judge`)
Paco wanted Houge to read mail the way plain Claude would: a model judges each new unread mail, code keeps only the harness. One no-tools `spawnOneShot` call per mail on the new `mail_judge` seat (default: the Default role's chain, google-antigravity leg included; `HOUGE_MAIL_JUDGE_CHAIN` overrides; a malformed answer walks to the next leg as `invalid_output`). Store-first as `judge_pending`, claim, backoff, 24 h expiry to `judge_failed`; settle, decision row and card in one transaction; the sender rule re-read inside it. `mail_judge_failing` pages once per fault and resolves only on a success. Jev left the mail path. AGENTS.md gained the "code owns the harness, the model owns the judgment" line; ADR 0031/0032/0033/0034 amended (0031/0032 signed 2026-12-04).
The live gate ran three times. Run 1 failed line 1 on the gate, not the judge: the replay used today's clock, so every past appointment read as moot; and Paco ruled two expectations wrong (an automatic application receipt is not a response; a shutdown notice is worth a ping), which became preference wording, not code. Run 2 failed line 1 on a hard-coded five and line 3 on an /inbox check that read page 1 of a copy holding hundreds of unseen rows. Codex reviewed the gate fixes (duplicate ids, no fallback clock). Run 3: 3/3 PASS — replay 276 mails, 20 notify (Paco: 19 right, one ignorable), 4/4 expected, legs Opus 274 ok / 2 invalid_output → second leg 2 ok; a live bill mail carded with a reason; a forced failure listed as not checked, paged once, resolved.
Evidence: full suite 556 files / 7566 tests, none skipped; `scripts/live-gate-mail-judge.mjs` 3/3 PASS. Residuals named in spec §4 (a mail can make its own reason persuasive; a flood folds; distilled memory reaches the judge; a second outage within 24 h on the same oldest item does not re-page).

## 2026-12-09 — Hotfix: the planner on omp 19 (branch `fix/omp-natives`)
omp self-updated to 19.4.8 on 2026-12-07 and every planner start failed (`planner_exit start_failed: exited:other`; the 08:00 job on 12-07 and 12-08). Two causes, each found from omp's own stderr: it loads its native module from `~/.omp/natives/<version>` and claims sessions in `~/.omp/run/session-owners`, both denied by `planner.sb`. Paco approved two narrow allowances (natives read only; session-owners read/write, pinned); ADR 0032 5.1 (m) amended. Evidence: seatbelt live tests shown biting; full suite 556 files / 7568 tests, none skipped; `live-gate-omp.mjs --smoke` PASS on 19.4.8 (was FAIL 1, 6, 13). Reviews: Sonnet ×2 (no blocker; one test that could not fail, fixed). Left: gateway/vault on 18.22.2; the upgrade lane.

## 2026-12-08 → 2026-12-09 — Google models only through agy, shipped (branch `google-via-agy`)
Resumed at Task 17 after the rebase onto the mail judge. The reviews found that `92b219fb` kept mail off agy against Paco's signed mail-judge decision: the judge's default chain now ends on the agy Gemini leg, and a six-leg cap keeps it (codex). Then agy auto-updated (1.5.25 → 1.5.27): it dropped Gemini 3.8 Flash (Paco: Hydrogen is the flash tier, Neon pro) and stopped refusing reads outside its cwd (Paco: self-test call c passes when Houge's production judge kills the read; ADR 0032 7.11). The omp 19 planner outage was fixed on `main` first and merged in. Evidence on the merged head: full suite 573 files / 7997 tests, none skipped; `live-gate-google-via-agy.mjs` 19/0/0 (line 9 on a scratch three-provider gateway); `live-gate-credential-isolation.mjs` 42/0/0 on the scratch rig; `live-gate-omp.mjs --smoke` PASS. Reviews: Sonnet ×3, Fable ×1, codex ×5 (every finding confirmed or rejected with reasons in the commit messages). Left: Paco's `/models reset`, the production `--grant`, the vault runbook, the 24 h check.

