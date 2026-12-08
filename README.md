# Houge

Houge (猴哥) is an **autonomous self-evolving agent**, not a chatbot. He lives as an always-on
Telegram-first daemon on Paco's Mac mini and turns plain language into bounded, auditable,
policy-governed task runs. He **improves himself**: he authors his own skills, learns lessons from
feedback, diagnoses his own source and writes his own code fixes. Mechanical safety nets, not human
approval, protect the two hard lines: *(a) no adverse impact to his own operation, (b) no leaking
secrets*. You talk to Houge the way you talk to Claude Code: plain language in, and the agent picks
its own steps. Slash commands survive only for the control and safety plane
([ADR 0010](docs/decisions/0010-natural-language-intent-layer.md)).

## Status

The foundation (state machines, run ledger, Telegram gateway, launchd daemon, global budget breaker)
and the **self-evolution spine** are complete. The core engine is now the **omp runtime**
([ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md)): zero runtime dependencies (Node 26,
TypeScript, Vitest, the built-in `node:sqlite`). The test suite is hermetic (real SQLite; clock, Telegram
and subprocesses stubbed) and its size is in [tasks/todo.md](tasks/todo.md), not here.

- **An agent with real tools.** Every chat gets one supervised omp planner (Claude on subscription
  OAuth; the model per turn comes from code-owned role lists resolved against omp's catalog). It reads, edits and writes files on the mini, runs shell commands, and calls Houge's own
  tools through a daemon-side bridge. The old inner loop, the intent classifier and the JSON action
  protocol are gone.
- **Code-owned floors around it.** A macOS Seatbelt sandbox and a policy hook keep secrets and
  Houge's own files out of reach (floor A). Pushes, posts, sends and destructive deletes wait for
  Paco's `/approve` tap (floor B). Untrusted web and mail bytes still pass through a quarantined
  reader before the planner sees them.
- **A decision ladder in front of the planner.** Each judgment call is a registry entry: a code rule
  first, then Jev (a typed decider), then a model, then Paco, with every decision recorded and reviewed
  by outcome ([ADR 0034](docs/decisions/0034-decision-ladder-consolidated.md),
  [decision map](docs/reference/decision-map.md)).
- **Chat is for Paco.** A proactive Telegram message goes out only if Paco must act, his answers or
  schedules are affected now, or a locked rule says it reaches him. Everything else is a `change_log`
  row read with `/changes` ([ADR 0031](docs/decisions/0031-chat-carries-what-needs-paco.md)).
- **Self-evolution, proven live.** 13+ merged self-writes: Codex writes a diff in a fresh worktree →
  protected-path guard → test gate → independent reviewer → auto-published branch → Paco's
  [Merge & reload] tap ([ADR 0011](docs/decisions/0011-self-evolution-architecture.md)).
- **The eval loop** ([ADR 0012](docs/decisions/0012-self-evolution-spine-closed-loop.md)): 0–3
  session ratings, per-turn attribution, reconcile-on-write, reuse value and decay.
- **Memory Houge owns:** lessons, skills, episodic facts and wiki pages, folded into each turn by
  the daemon. omp owns the conversation transcript, which survives restarts.

**What's next:** the live queue is the top block of [tasks/todo.md](tasks/todo.md). The sequence
after it (Paco's personal tools, an auth broker and a separate macOS user for the planner,
self-evolution v2) is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

```bash
npm install
npm run build                          # tsc → dist/, then copies the omp assets (see Operations)
npm test                               # vitest, hermetic: no real omp, agy or Telegram
npm run typecheck

# CLI
npm run houge -- status
npm run houge -- run research-brief "compare gateway designs"
npm run houge -- telegram-poll --once  # process pending Telegram messages once

# Always-on daemon. Run the built JS so signals reach it; deploy under launchd
# (deploy/launchd/README.md).
node dist/cli.js telegram-poll
```

Configuration (Telegram token, seat models, feature flags) is read from a gitignored `.env`: copy
`.env.example` and fill it in. Every variable, its default and its purpose is in
[docs/reference/configuration.md](docs/reference/configuration.md); this README does not repeat them.
Chat turns also need omp installed and logged in (see [Operations](#operations)).

## Architecture

```
Telegram ──long-poll──▶ houge daemon (launchd; ledger, scheduler, sweeps, approvals, outbox)
                          │
                          ├─ turn ─▶ front door (decision ladder: rules, Jev, lanes) ─▶ PlannerSupervisor (one per chat)
                          │            └─ omp planner, RPC mode, under sandbox-exec (planner.sb)
                          │                 built-ins read / edit / write ── policy hook ─┐
                          │                 Houge tool stubs (one per tool) ─────────────┤ Unix socket
                          │                                                              ▼
                          │            bridge ─▶ CapabilityRunner (contract, budget, /approve, ledger) ─▶ adapters
                          │                        bash ─▶ shell wrapper under sandbox-exec (shell.sb)
                          │                        web_search · http_fetch · gmail_read · google_api ─▶ quarantined reader
                          │
                          ├─ one-shot omp seats: reader, photo, ticks, idea-panel judges + chair, self-write reviewer
                          ├─ agy-cli: voice transcription (omp cannot carry audio) and every Gemini leg, under a Houge agent file
                          ├─ codex exec: self-write writer and the read-only self-diagnose consult
                          └─ outbox ─▶ topic router ─▶ chat (Paco must act) | change_log (read with /changes)
```

- **The daemon** owns everything durable: the SQLite run ledger, contracts, budgets, approvals,
  the notification outbox, schedules, the invariant sweep and the kill switch. It holds no ambient
  credentials ([ADR 0015](docs/decisions/0015-secrets-firewall.md)).
- **The planner** is omp (`@oh-my-pi/pi-coding-agent`), with no version pin, run under its own
  profile `houge`. It loads exactly one extension, `dist/omp/extension/houge.js`, which installs the
  policy hook and registers one stub per Houge tool. The stubs hold no logic: each call crosses the
  bridge, and the daemon runs it.
- **The bridge** is a per-child Unix socket. Its authority (run, lease, contract, budget) is
  server-owned: the child sends a tool name and input, never a run id. Every Houge tool, `bash`
  included, executes daemon-side through `CapabilityRunner`, so contract, budget, approval and ledger
  apply to all of them ([ADR 0013](docs/decisions/0013-llm-inner-composition.md)).
- **One-shot seats** are tool-less, sessionless, extension-less omp spawns, one per call. A seat's Gemini leg runs on
  `agy` instead (Google is reached only through agy, never omp: [ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md) 7.11), under a
  pinned agent file with no tools (`houge-text`) or only the one media file (`houge-media`), its stream checked on every call.

### How a turn runs

1. A message passes the Telegram allowlist and becomes one `turn` run (idempotent, with its own
   contract). A voice note is first transcribed on agy; a photo is read by the Vision role (Kimi on omp, then
   Gemini on agy) behind the reader wall, and its digest joins the caption.
2. The poll loop hands the run to the chat's `PlannerSupervisor` and goes back to polling. This
   **detached turn** is what lets `/approve`, `/kill` and a second message land while a turn runs.
3. The supervisor makes sure a planner child is up: omp answers with a version, Seatbelt profiles
   rendered, system prompt written (identity, discipline, the `ask` lessons, the skills index), bridge socket
   minted. A child counts as started only after the bridge has served it the tool manifest within
   15 s. `open_session` resumes the chat's transcript. A changed lesson, identity or skills index (a skill added, removed or re-described) restarts
   the child at the next idle boundary.
4. The daemon prepends a `[context]` block (episodic facts and wiki pages) to the prompt and
   records what it applied, so rating attribution still works.
5. omp runs its own agent loop. Built-in file calls are gated by the policy hook, and a built-in `read` result
   is judged for injected instructions (`tool.injection`; a file read with secrets masked asks before it is edited);
   Houge tool calls cross the bridge. At the end of a pass `turn.settle` (rule, then Jev) may send an unfinished
   reply back once for one more pass (a claimed action with no evidence, a promise, a permission ask for work
   already asked); omp's `todo` tool is ungated and its open items are checked. A model error walks the routed role's candidate list, then steps up a role (Fast → Default →
   Thinking); an unknown model string fails at spawn and the next candidate is spawned instead.
6. A message that arrives mid-turn is steered into the live turn, and Paco gets one reply. Media and
   schedule fires never steer: each queues as its own turn.
7. At `agent_end` the reply goes out through the rich renderer. A reply ending in
   `[[attach: <path>]]` under the chat's workspace sends that file as a document. A turn deadline
   (paused while a card awaits `/approve`) and a frame-idle watchdog bound every turn.

### Tools

The planner has omp's `read`, `edit`, `write` and `todo` built-ins and these Houge tools, each one JSON
declaration under `src/omp/tools/` plus a daemon-side adapter:

| Tool | What it does |
|------|--------------|
| `bash` | A shell command on the mini, run daemon-side under its own Seatbelt profile with resource limits; output capped at 32 KB. Matched external writes and destructive deletes wait for `/approve`. |
| `web_search` · `http_fetch` | Live web search (Tavily/Firecrawl chain) and an SSRF-hardened single-URL GET ([ADR 0006](docs/decisions/0006-web-read-capability.md)). Both return a reader digest. |
| `gmail_read` · `google_api` | Gmail, read-only ([ADR 0025](docs/decisions/0025-google-api-surface.md)): Houge's own by default, Paco's with `account: "paco"` while mail triage is on. Both return a reader digest. |
| `to_local_time` | Deterministic timezone conversion with code-computed today/tomorrow labels. |
| `lesson_write` | Distil Paco's correction into a durable lesson. |
| `schedule_task` | Create, list, update or cancel this chat's schedules ([ADR 0017](docs/decisions/0017-scheduler.md)). |
| `wiki_build` · `wiki_refine` | Save or improve a durable knowledge page ([ADR 0020](docs/decisions/0020-llm-wiki.md)). |
| `self_diagnose` · `self_write_propose` | Read Houge's own source, or propose a code change through the self-write pipeline. Both run in the background and end the turn. |
| `grow_submit` | Add or improve one of Houge's own procedures; checked by code; a new or large change is reviewed by another model family before it goes live. |
| `grow_read` | Read one of Houge's own procedures by name. |
| `houge_status` | Read-only view of Houge's own runtime (uptime, why he booted, live build, open incidents, kill and park state); the planner calls it before answering a question about a restart or his health. |
| `memory_correct` | Search, then retire or correct one remembered fact when Paco asks. Every change waits for his tap and has an Undo. |

The tool-to-policy mapping is code-owned and protected (`src/omp/capability-map.ts`): a
declaration describes a tool but can never choose its policy class. Some tools are armed by flags
(see [configuration](docs/reference/configuration.md)). The money-track tools (`bounty_scan`,
`project_*`, `external_work`) and `llm_answer` were deleted with the cutover
([ADR 0022](docs/decisions/0022-money-fork-reopened.md), [0023](docs/decisions/0023-external-workspace.md)
amendments).

## Models and seats

Every LLM call runs on **subscription OAuth**; no metered API sits on any default chain
([ADR 0019](docs/decisions/0019-metered-ceiling.md) amendment: no metered leg on any default chain; the $ ceiling is active for the one metered leg, Jev, [ADR 0033](docs/decisions/0033-jev-system-one-consolidated.md) E1). Each seat names a
**model role** (Fast, Default and Thinking for the planner's gears; Reader, Vision, Tiny, Judges, Chair, Reviewer for the
rest). A role is a code-owned list of tier legs (`opus@anthropic`, `gemini-flash`, `kimi`, …): each tier resolves to its newest
model in the live catalog (omp's, plus agy's Gemini ids), adopted only after a probe call passes. No planner gear runs on agy. Paco can override one from Telegram with `/models`. An
empty tier that is the only leg of a role or judge seat sends Paco a tap card, and an open actionable incident is repeated in a daily reminder until
it is fixed. A daily model change is a `model_change` row in the change log, read with `/changes`, not a chat message. The lists, the resolution order and the
`HOUGE_MODEL_ROLES` rollback switch live in the
[configuration reference § Model roles](docs/reference/configuration.md#model-roles), not here.

Two seats sit outside omp: **Voice** (agy-cli, Gemini Hydrogen, the flash tier, voice-note transcription) and **Writer** (codex, self-write
diffs and the read-only self-diagnose consult). Every Gemini leg of the other roles (the last legs of Reader, Vision and Tiny,
judge seat 2, a grow-review leg) also runs on agy-cli, behind every cross-family leg.

Houge answers in its own voice, a projection of its Core Identity
([memory/core/houge.md](memory/core/houge.md)). The variables, defaults, fallback rules and what was
removed: [configuration reference](docs/reference/configuration.md#llm-runtime--omp-adr-0032).

## Learning

Houge improves by accumulating **inspectable** lessons, not by retraining, and learning is
**conversational**, not a command. Two memory tiers back this, plus omp's own transcript:

- **Short-term: the omp session.** Each chat's planner keeps its transcript on disk and resumes it
  after a restart, so follow-ups need no reply pointer. `chat_turns` still records every turn for the
  clarify cap, the eval loop and history.
- **Long-term: lessons.** Procedural preferences live in SQLite, one scope at a time (`ask` for
  conversation, `research` for the reader). The composer folds the active `ask` lessons into the
  planner's system prompt, so a learned preference shapes the next turn.

**How a lesson is learned.** When you react to an answer ("too long", "prefer primary sources"), the
planner re-answers honouring it and, when the feedback generalizes into a reusable preference, calls
`lesson_write`. The distiller treats *your* message as the instruction and prior answers as reference
only, so Houge never adopts an instruction embedded in fetched content as a lesson. Reconcile-on-write
(ADD / SUPERSEDE / UPDATE) keeps one current rule per preference.

**Consolidation (preserve-all merge).** A daily tick clusters near-duplicate active lessons in a scope
and merges each cluster into one lesson that keeps **every** directive and every AVOID. It adds the
merged lesson and supersedes the originals; it never deletes. Preview with
`houge lessons-consolidate --dry-run`. Design:
[lesson-consolidation spec](docs/superpowers/specs/2026-07-23-lesson-consolidation-design.md).

Slash commands keep it inspectable (idempotent, no run, no budget unless noted):

- `/lessons [scope]` view lessons · `/forget <scope|id>` retire them (a reversible status flip; one the improvement check saved has its whole change undone).
- `/grow` lists the skills Houge wrote for himself ([guide](docs/reference/grow-zone.md)); `/grow undo <name> [reason]` steps back one version (removes the skill if it had none) (queued, the daemon confirms); `/grow trust <name>` clears the "from outside content" mark (refused while a new version of that skill is waiting for review).
- `/schedule` · `/schedule cancel <N>` list or cancel this chat's schedules. Schedules are created and
  updated conversationally through `schedule_task`.
- `/status` health digest (with a `Jev front door: armed` or `off (cause)` line, plus 24 h decision counts, the settle health line, per-entry Jev skips when there were any, the Improvement (7 d) line, and the USE block: your accepted turns, commands and taps, self-write buttons included, per rolling week for the last four weeks, newest first; `/status` itself is not counted) · `/status decisions` the last 10 decisions · `/changes` background changes of the last 30 days in plain words (model switches, internal self-checks, routine Jev notices — what no longer comes to chat) · `/usage` token use per model (omp rows show "sub", never dollars).
- `/memories [query]` view what Houge remembers about Paco · `/forget_memory <id>` retire one fact (with an Undo card; one the improvement check saved has its whole change undone, with no card).
- `/models` which model each role resolves to; `/models set` and `/models reset` override or restore one · `/fresh` a new planner conversation at the next message.
- `/agy` whether the Google reader (agy) is latched off and by which incident, `agy_unavailable`, and the last agy self-test · `/agy clear` runs the self-test (three short calls) and lifts the latch only on a pass. The daemon also runs the self-test once a day; that run never lifts a latch.
- `/inbox` the unseen mail that was filed rather than pinged (the oldest 30 unseen a page, each line numbered with its 🔔 "should have pinged" tap, a mail the judge has not checked marked "not checked"; mail listed before the mail judge keeps its old kind header; "next" taps for the rest; `/inbox all` the last 7 days) · `/mail on|off|status` the mail triage switch and its status line · `/mail_undo <rule id>` undo a sender rule made from a card tap. CLI: `houge mail auth` runs Paco's one-time Gmail consent (then restart the daemon), `houge mail purge --yes` clears every stored mail text now. `houge mail seed-prefs` saves Paco's four mail preferences as core memory facts, once (each on `/changes` with its `/forget_memory` undo). `houge grow list|show|check|log` reads the grow zone (`log` also lists the database snapshots and whether each has its zone bundle), `houge grow trust <name>` clears a skill's outside-content mark, and `houge grow undo <name> [reason]` / `houge grow adopt <name>` queue a request the daemon runs within a minute.
- `/run <program> <goal>` start a named program run by hand.
- Improvements learned from your own corrections apply on their own and show in `/changes` with their undo command; anything else arrives as one card with Accept / Dismiss; `/forget <id>` and `/forget_memory <id>` undo an applied one
  ([configuration](docs/reference/configuration.md#decision-ladder-adr-0034)).
- `/radar [n]` · `/radar week` · `/radar pick <n>` (`/idea` is an alias) the Idea Radar board and the weekly panel's shortlist
  ([ADR 0026](docs/decisions/0026-idea-radar-read-surface.md), [0027](docs/decisions/0027-idea-panel-claude-chair.md)).
- `/approve <id>` · `/deny <id>` · `/approvals` resolve or list pending approvals. Unforgeable:
  slash-only, never inferred from prose.
- `/kill [reason]` the durable kill switch ([ADR 0018](docs/decisions/0018-kill-switch.md)): aborts
  every planner, writes the `houge.kill` tombstone and stops the daemon; launchd relaunches into a
  parked process. `/disarm` · `/rearm` the evolution and scheduler stand-down that survives restarts.
- `/help` the command list. An unknown `/command` returns this list rather than starting a turn.

→ Composer, distillation and lesson tables:
[configuration reference](docs/reference/configuration.md#learning--conversational-distillation-and-the-lessons-table).
Learning-loop design: [ADR 0007](docs/decisions/0007-learning-loop.md); prompt-composition seam:
[ADR 0009](docs/decisions/0009-architecture-coherence.md).

## Self-evolution

**Diagnose (Phase 1).** Ask Houge why he did something and the planner can call `self_diagnose`: a
**read-only Codex consult in a fresh git worktree** of committed `HEAD`. The worktree holds only
tracked files, so gitignored secrets are absent by construction. Off by default
([configuration](docs/reference/configuration.md#self-evolution-phase-1--code-self-diagnose)).

**Skills (the grow zone).** A skill is a reusable procedure Houge wrote for himself, kept in the grow
zone and indexed into the planner's prompt; skills are ambient, never invoked by name. The planner
stages one with `grow_submit`, which runs the formal checks and queues it for review (a small update to a clean, never-undone live
skill, from a clean turn, goes live at once; a skill from outside content is listed by name only until Paco trusts it), and reads one back with `grow_read`. `/grow` lists them and `/grow undo` steps back one version (removes the skill if it had none)
([operator guide](docs/reference/grow-zone.md), [configuration](docs/reference/configuration.md)).

**Code self-write (Phase 3).** When the fix belongs in Houge's own code, the planner calls
`self_write_propose`. Codex writes the diff in a fresh worktree under `<data>/selfwrite`, and three
checkers run with no human in the synchronous loop:

1. **Protected-path guard** (deterministic) → **HARD DENY** if the diff touches the locked surface:
   gates, identity, ADRs, deps and build, the omp extension and floor code, or an *existing* test.
2. **Test gate** → `typecheck` + `npm test` + `build` in the worktree.
3. **Independent reviewer**: an omp seat on a different model family from the codex writer.

A failed check 2 or 3 feeds back to Codex, up to 3 refine passes. Only if all three pass does Houge
**publish a branch** (`houge/selfwrite/<run-id>`; the diff is re-hashed before publish) and notify
Paco with **[View diff] · [Merge & reload] · [Discard]**. [Merge & reload] merges, builds, re-runs the
test gate on merged `main` (red: auto-revert, no restart) and then kickstarts the daemon onto the new
`dist/`. The daemon never merges on its own. Protected-path denies are not overridable, not even by
`/approve`. Tool declarations under `src/omp/tools/` are deliberately self-writable data; the files
the planner process executes are protected.

Design: [ADR 0011](docs/decisions/0011-self-evolution-architecture.md) and its amendments;
[Phase 3 spec](docs/superpowers/specs/2026-06-25-phase3-code-self-write.md);
[configuration](docs/reference/configuration.md#self-evolution-phase-3--code-self-write).

## Safety model

Deterministic code owns the irreversible; the model owns judgment
([ADR 0001](docs/decisions/0001-deterministic-harness-governs-everything.md) as amended). Under omp
the planner runs **yolo under `$HOME`**: file reads, edits and ordinary shell commands need no
prompt, because approve-every-step would recreate the tool starvation ADR 0032 exists to end. The
floors sit underneath ([ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md), threat model and layers L0–L4):

- **No secrets in any child env (L0).** Every omp, agy and codex child starts from a five-name env
  allowlist; provider keys and the Telegram token never reach it.
- **Floor A: the OS sandbox and the policy hook (L1, L2).** The planner and every `bash` command run
  under `sandbox-exec`. Writes are denied by default outside `$HOME`, `/private/tmp` and the omp
  workspace, then denied again for the Houge repo, `dist/`, binary install trees and the dotfiles that
  make a shell, git or an editor run code. Credential stores (`.env`, the DB, `~/.ssh`, cloud and AI
  tool stores, Keychains) are read- and write-denied. The policy hook allowlists tool names, refuses
  URL-shaped reads and canonicalises every path the way omp resolves it before the floor check. The
  workspace and session roots are pinned against symlink swaps.
- **The agy fence ([ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md) 7.11, 5.1 n).** A Gemini leg runs on `agy` under a
  pinned agent file with no tools (or only the one media file), its stream checked line by line; any other step kills it
  and switches every agy leg off until `/agy clear` passes a self-test. `~/.gemini`, `~/.agents` and the daemon temp root
  are denied to both sandboxes, so the planner cannot plant a file agy would load; Gmail and `google_api` reads never
  reach agy (the mail judge's prompt does: its chain ends on the agy Gemini leg).
- **The bridge (L3).** No tool adapter lives in the planner process. Contract, budget (40 tool calls
  per run), approvals and the ledger apply to every call.
- **Floor B: `/approve` (L4).** A code-owned matcher sends `git push`, `gh … create`, HTTP writes,
  mail, remote copies, `npm publish`, `sudo`, `launchctl`, `crontab` and destructive deletes to an
  approval card; so does any bridge tool whose registry level is `external_write`. The card shows the
  matched classes and the command; one approval is in flight per turn, and an unanswered card expires
  after 30 minutes.
- **The dual-LLM wall** ([ADR 0014](docs/decisions/0014-dual-llm-privilege-separation.md)). Web,
  mail and Google API bytes are read by a separate, tool-less reader seat; the planner sees only its
  digest. The wall is unconditional. If planner and reader end up on one model family after
  fallback, the read proceeds but is audited (`wall_collapse`, incident `wall_collapsed`).
- **Turn trust and standing approvals.** A turn is clean, untrusted or hostile, and a carried level
  makes Houge ask more until `/fresh` ([ADR 0034](docs/decisions/0034-decision-ladder-consolidated.md) § 8).
  A standing approval's fourth run is sealed in a clean room ([ADR 0034](docs/decisions/0034-decision-ladder-consolidated.md) § 11).
- **Global limits.** A rolling 24 h circuit breaker bounds runs, tool calls and gated attempts
  ([ADR 0003](docs/decisions/0003-global-budget-breaker.md)); the metered-$ ceiling covers the one metered leg, Jev (checked before
  every request), and any future one; `/kill` parks the daemon so not even launchd can resurrect it.

**Accepted residuals** (Paco, 2026-09-30, recorded in ADR 0032): `bash` output is not quarantined and
network egress stays open, so a steered planner can fetch hostile bytes or send non-secret data out
through a command the matcher misses; the matcher is best effort; overwriting a file through
`edit`/`write` is not gated. The model logins are not in the planner's profile: they live in a vault behind a
gateway ([ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md) 5.1 m). SP3 (a separate macOS user for the
planner) is the structural fix for what a steered planner reaches as the daemon user.

→ Breaker caps and defaults:
[configuration reference](docs/reference/configuration.md#global-autonomy-circuit-breaker).

## Self-inspection — the invariant sweep

Houge's memory stores *content*. The **invariant sweep**
([ADR 0024](docs/decisions/0024-introspection-invariant-sweep.md)) checks his *behavior*: on a
twice-daily cadence it asserts invariants over his own flight recorder (`runs`, `scheduled_tasks`,
`notification_outbox`, `daemon_heartbeat`, `llm_attempt` rows): duplicate schedules, stuck runs,
undelivered notifications, overdue or failed schedules, an LLM leg that keeps failing, heartbeat gaps
and low disk. The omp runtime adds code-raised incidents of its own (`omp_unavailable`, planner start
failure or crash loop, sandbox unavailable, wall collapse, `omp_gateway_down`, `omp_planner_store_has_credentials`).

A violation opens a durable **incident** (fingerprint `kind:subject`), emits a ledger event and then
routes by kind ([ADR 0031](docs/decisions/0031-chat-carries-what-needs-paco.md)): it pages Paco, sends him a card, or writes a
`change_log` line you read with `/changes`. Recurrences bump a counter silently; a clean sweep resolves the row; rows are
never deleted. The sweep is not the only source: the decision ladder, Jev, standing approvals and the clean room raise
their own kinds, and `INCIDENT_ROUTE` (`src/run/incident-route.ts`) names the route of each. The sweep is least-privileged by construction: SQL reads plus incident bookkeeping, no
LLM, no capability, no run creation.

```bash
sqlite3 houge.sqlite "SELECT kind, subject, state, seen_count, first_seen_at FROM incidents ORDER BY first_seen_at DESC"
```

## Jev and the decision ladder

[Jev](https://docs.typesafe.ai/llms.txt) is a decision model that returns a typed choice with
calibrated confidence in a few hundred milliseconds. The 2026-09-26 trial (**GO**, 91.7% agreement on
Paco's own messages) led to Jev running as System One ([ADR 0033](docs/decisions/0033-jev-system-one-consolidated.md));
the live intent shadow was removed on 2026-10-06. Only the offline replay (`houge jev-shadow replay`) remains.

**The decision ladder** ([ADR 0034](docs/decisions/0034-decision-ladder-consolidated.md)): every judgment call is a registry
entry that tries a code rule first, then Jev, then a model, then Paco. What a Jev or model verdict may cause depends on
what it read, and every decision is recorded with its outcome. The ladder covers intake, context, supervision, lookup,
tool gates, approvals, memory and improvement. Proposal cards, standing approvals, the clean room and turn trust are part of it.
The full list of entries, with the rung and the effect of each, is the
[decision map](docs/reference/decision-map.md).

**Jev System One (ADR 0033; flags default off, `arm` on the mini).** Jev sits in front of the
planner as one decision point: six typed questions pick a category, a lane (memory, status, answer and lookup skip the planner) or a
planner model role (Fast, Default or Thinking). Armed 2026-10-09 on Paco's calibration rows (zh and en), the answer and lookup lanes 2026-10-10; every unsure
turn still runs the planner on Default. A Jev version move is checked in the background against Paco's approved reference turns (`houge jev models`); it arms when the new version agrees within Jev's noise and pages him once on a drift. Flow, bars and rollback:
[docs/reference/jev-decision-layer.md](docs/reference/jev-decision-layer.md); every flag and event:
[configuration.md](docs/reference/configuration.md#jev-system-one-adr-0033). The only env switch over the front door's arming is `HOUGE_JEV_ENABLED` (the gate-only calibration file and a legacy disarm marker also hold it off); `HOUGE_JEV_LANES_OFF` and
`HOUGE_JEV_TRIAGE_ENABLED` are retired (2026-11-05). `/status` shows `Jev front door: armed` or `off (cause)`.

## Google identity — gmail_read / google_api

Houge has his own Google identity (`wukong.houge@gmail.com`,
[ADR 0008](docs/decisions/0008-houge-identity-authenticated-read.md)). **`gmail_read`** lists, searches
and opens messages in his own inbox and appends a code-built block of verification codes and links
(regexes over the raw body, not model transcription). **`google_api`** is the generic GET escape hatch
behind an exact allowlist registry (one row per granted OAuth scope; today `gmail/v1/users/me/*` ↔
`gmail.readonly`). The OAuth scope is the hard floor: the refresh token can read mail and nothing else.
Both tools always return through the quarantined reader
([ADR 0025](docs/decisions/0025-google-api-surface.md)).

**Paco's own Gmail (mail triage, SP2 slice 1).** A second `gmail.readonly` grant, Paco's account
(`HOUGE_PACO_GMAIL_ADDRESS`, `houge mail auth`; ADR 0025 §9). While `HOUGE_MAIL_ENABLED` and `/mail on` are
both on, a poller reads new mail every few minutes (the envelope, plus the first 2,000 characters of a body fetched per judged mail and never stored) and the
`mail.triage` entry decides per mail: Paco's sender rules and code floors first, then a model judges it (seat `mail_judge`, the planner's chain then the agy Gemini leg by default, `HOUGE_MAIL_JUDGE_CHAIN`) against Paco's memory and his last taps — a mail that needs him gets one card now (Open link, Not needed tap; silent at night and for
a follow-up in a thread that already pinged; past 6 cards in an hour the rest fold into `/inbox` behind one
hourly card), everything else waits in `/inbox`; a mail the judge could not check is listed as "not checked", retried, and pages `mail_judge_failing` ([ADR 0034 rule 2.6](docs/decisions/0034-decision-ladder-consolidated.md)). The same
tools read Paco's mail on demand with `account: "paco"`, refused while mail is off. Mail text is kept 30
days ([configuration](docs/reference/configuration.md#google-identity--gmail_read--google_api-adr-0025); the judge chain is `HOUGE_MAIL_JUDGE_CHAIN` there).

**Runbook: Gmail ops fail with `auth_failed`.** The refresh token was revoked (or hit the 7-day
testing-mode expiry). Re-run `node scripts/gmail-auth.mjs <client_secret.json>` and copy the printed
lines into the mini's `.env`. For Paco's grant the page is `mail_auth_lost` (repeated daily): run
`npm run houge -- mail auth` (it rewrites the one `HOUGE_PACO_GMAIL_REFRESH_TOKEN` line itself), then restart
the daemon: the restart clears the pause (so does `/mail on`), and the next successful poll closes the page.

## Operations

**Prerequisites on the mini.** Node 26; omp (`@oh-my-pi/pi-coding-agent`, any version; the daemon probes a new version's
contract on its own and logs `omp_contract_drift` to the change log if it changed (a daily reminder after a week), and `omp_read_format_drift` the first time a file read
arrives in a text shape the secret mask was never tested against; `live-gate-omp.mjs --smoke` after an upgrade stays
the deeper manual check), with its
absolute path given to the daemon, because launchd runs on a restricted PATH; `agy` for voice notes and the Gemini legs
(signed in with its own Google login under `~/.gemini`; `~/.gemini/GEMINI.md` must not exist, and agy's settings must hold no
`permissions.allow` entry or MCP server, or every agy leg is switched off); `codex` for self-diagnose and self-write. Then run
the vault and gateway (`deploy/launchd/README.md`) and log omp in three times on the vault profile, never the `houge` or
default one:

```bash
omp --profile houge-vault auth-broker login anthropic            # Claude Max: planner and chair
omp --profile houge-vault auth-broker login kimi-code            # Kimi: reader, photos and Tiny first, judge, reviewer, planner fallback
omp --profile houge-vault auth-broker login openai-codex         # GPT judge and reader fallback
```

`/models` in Telegram shows which model each role resolves to today, and `/models set` overrides one. `/fresh` starts a new planner conversation at the next message and clears a carried trust level; `/status` shows the carry while one stands.

The grants live in `~/.omp/profiles/houge-vault`; the planner's own `houge` profile holds none (a startup store check
refuses planner turns if one appears). `~/.omp` is a secret path the sandbox and the policy hook keep from the planner's
tools, and every omp child calls models through a local auth gateway with a scoped token.

**Build.** `npm run build` runs `tsc` and then `scripts/copy-omp-assets.mjs`, which copies the files
`tsc` does not emit. The daemon needs all of these in `dist/`:

```
dist/cli.js                     the CLI and daemon entry
dist/omp/extension/houge.js     the one extension the planner loads (policy hook + tool stubs)
dist/omp/shell-wrapper.sh       the bash wrapper (copied; its hash is checked before use)
dist/omp/tools/*.json           the tool declarations (copied after the folder is cleared, so a tool
                                removed from src leaves dist too; validated at boot)
```

**Runtime state.** `<data>` is the directory holding `houge.sqlite`. Under it, `omp/` holds the
per-chat `sessions/` and `workspace/` (files the planner made for Paco), `bridge/` sockets, the
rendered `planner.sb` and `shell.sb` profiles, the profile config and the per-chat system prompts;
`selfwrite/` holds self-write worktrees. The daemon's own temp space is
`~/Library/Caches/houge-daemon`, outside any git repo.

**Deploy and restart.** Run the daemon under launchd ([deploy/launchd/README.md](deploy/launchd/README.md)).
After a build, `launchctl kickstart -k gui/$(id -u)/com.houge.daemon` restarts it onto the new `dist/`.
A restart ends any in-flight chat turn (it fails `planner_exit`, and Paco gets a reply saying so); the
transcript resumes on the next message.

**Live gates.** `npm test` stubs omp, so every change to the runtime also needs the real binary:

```bash
node scripts/live-gate-omp.mjs --dry      # print the case table
HOUGE_ENV_FILE=/abs/path/.env node scripts/live-gate-omp.mjs --smoke   # pre-restart smoke: real omp, temp DB copy
node scripts/live-gate-omp.mjs            # full gate against the live daemon, driven from Telegram
```

The smoke never touches the running daemon. A planner refusal of the sandbox self-test makes the
gate INCONCLUSIVE (exit 4), never PASS.

**Upgrading omp.** There is no version pin (2026-10-07): any version `omp --version` reports runs, and only an
omp that cannot run or prints no version refuses a spawn (incident `omp_unavailable`). After an upgrade, run the
smoke to confirm the frames and refusal texts Houge parses still hold
([configuration](docs/reference/configuration.md#llm-runtime--omp-adr-0032)).

**Rollback.** `git revert` the merge, `npm run build`, kickstart. Session and workspace dirs are
harmless to leave; there is no data migration to reverse.

## Backup & restore

The daemon can snapshot `houge.sqlite` into `backups/` on a schedule: a WAL-safe `VACUUM INTO`,
integrity-checked before it gets its final name, newest N kept. **Local-only**: it protects against
corruption and accidental deletes, not disk death ([ADR 0021](docs/decisions/0021-db-backup.md),
[configuration](docs/reference/configuration.md#db-backup-adr-0021)).

Restore:

```bash
launchctl bootout gui/$(id -u)/com.houge.daemon     # stop the daemon
cp backups/houge-<stamp>Z.sqlite houge.sqlite      # copy the snapshot over the live db
rm -f houge.sqlite-wal houge.sqlite-shm            # stale WAL siblings must not replay
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.houge.daemon.plist  # restart (kickstart fails after bootout), verify /status
```

## Documentation

- [Roadmap](docs/ROADMAP.md): charter, locked decisions, verified state, sequenced next builds.
- [Configuration reference](docs/reference/configuration.md): every environment variable, default and purpose.
- [Deploy the daemon (launchd)](deploy/launchd/README.md): run the always-on daemon on macOS.
- [Architecture decisions](docs/decisions/README.md): the *why* behind significant choices (ADRs). Start with [ADR 0032](docs/decisions/0032-omp-runtime-consolidated.md) for the runtime,
  [0033](docs/decisions/0033-jev-system-one-consolidated.md) for Jev and
  [0034](docs/decisions/0034-decision-ladder-consolidated.md) for the decision ladder.
- [Decision map](docs/reference/decision-map.md): every ladder entry, its rungs and what it may cause. [Jev decision layer](docs/reference/jev-decision-layer.md): flow, bars and rollback.
- [omp runtime spec](docs/superpowers/specs/2026-09-30-omp-runtime-design.md): the design behind ADR 0032, with its threat model and residuals.
- [Research notes](docs/research/): landscape reviews that inform design (agent memory, web access).
- [CONTRIBUTING.md](CONTRIBUTING.md): documentation convention and definition of done (tests **and** a live run).
- [AGENTS.md](AGENTS.md): coding, safety and workflow rules. [CONTEXT.md](CONTEXT.md): domain language.
- Working logs: [sessions.md](sessions.md), what each build session did and why, newest last;
  [tasks/todo.md](tasks/todo.md), current state and shipped blocks; [tasks/lessons.md](tasks/lessons.md),
  orchestration mistakes and the rules that prevent them.
