# Upgrade lane: Houge keeps its own runtime current and fixes itself

**Status:** Rev 0.1, written 2026-12-09 from the brainstorm with Paco (sections 1–5 each approved in chat). Not yet
reviewed: next are spec-review-senior on a non-orchestrator Claude model against the live system, then a codex design
pass, then Paco's approval. Two slices from one spec: **A** (§3–§5, pins, weekly check, promote, rollback, 24 h watch)
ships first and is useful alone; **B** (§6–§7, the autonomous fix pipeline and the hard-line guard) builds on A.

**Asked by Paco in chat 2026-12-09:** "can we build some job within houge to update agy/omp/claude on a regular basis
and handle any potential issue like this one?"; "don't forget codex is part of Houge's umbrella too"; scope "Also Claude
Code"; on green "Auto-promote"; cadence "a weekly job is good enough"; "why can't we let houge use the cli/binary already
installed?" → the in-place variant (§3); on red: "as a general rule, i would like Houge to be much more autonomous from now
on. as long as we have two different LLM to build and review the fix including spec. am happy for Houge to do everything
by itself"; autonomy reach "Everything, ADRs too" (only the two hard lines stay Paco's).

**Why (the week that asked for it):** three vendor self-updates broke Houge between 2026-12-07 and 2026-12-09, each found
and fixed by hand: omp 19.4.8 (planner sandbox denied its natives and session locks; every planner turn failed for two
days, the 08:00 job twice); agy 1.5.25 (dropped `gemini-3.8-flash`; every Gemini leg ran a retired id); agy 1.5.25+ (stopped
refusing reads outside the cwd; the self-test latched agy off). Houge detected all three (pages, the self-test) and could
repair none: the fixes were protected code. Detection without a held-back version and a repair path is an outage.

**Changes what these rules mean** (Paco decided in chat 2026-12-09; lands with the code, slice B):
- AGENTS.md, Invariants: "Protected surface … Paco's hand only, never a self-write" → "changed by Paco's hand or by the
  upgrade lane's two-family pipeline (ADR 0036); the hard-line guard and the two hard lines are Paco's hand only".
  AGENTS.md Autonomy tiers and "Flow by zone" follow.
- ADR 0035 (kernel and grow zone): the kernel is no longer orchestrator-only.
- ADR 0032 D7: Houge maintains the Claude Code binary on this Mac and never runs it as a model (no prompt is sent).
- ADR 0019: fix runs are flat-rate subscription only, under a per-run cap.
- New ADR 0036 "Houge maintains its own runtime and fixes itself" records §3–§7 and the hard lines.
**Code touched** (expected; the plan names files): a new `src/upgrade/` (registry, versions store, checks, promote,
rollback, watch, the lane entry), a new launchd job `com.houge.upgrade` (`deploy/launchd/`), `src/run/run-store.ts`
(table `tool_versions`, events), the daemon's hold marker (`src/telegram/telegram-daemon.ts`, `src/run/tombstone.ts`
pattern), `/upgrade` and `/status` (`src/gateway/`, `src/triggers/telegram-command-parser.ts`), the incident router
(`src/run/incident-route.ts`); slice B: `src/capabilities/self-write-*.ts`, `diff-reviewer.ts`, `self-write-guard.ts`,
a new `src/upgrade/hard-line-guard.ts`; the live gates named in §4 (stderr capture).

## 1. Goals and non-goals

Goals: (G1) no vendor release reaches Houge's production processes unchecked; (G2) a version that fails a check never
stays live; (G3) a failure is repaired by Houge itself, written and reviewed by two model families, with every gate green
before it ships; (G4) Paco hears only what needs him (ADR 0031).

Non-goals: a staging host; side-by-side installs for production use (rejected by Paco: Houge keeps using the installed
binaries); upgrading Node, bun, Homebrew or macOS; running Claude Code as a model (ADR 0032 D7 stands).

## 2. The tools (scope: Paco 2026-12-09)

| Tool | Installed (2026-12-09) | Houge's use | Restart on change |
|---|---|---|---|
| omp | `~/.bun/bin/omp`, 19.4.8, bun-compiled binary; `update.auto=true`, `startup.checkUpdate=true` today | planner, one-shot seats, catalog; the vault (`com.houge.omp-vault`) and gateway (`com.houge.omp-gateway`) | vault, gateway, daemon |
| agy | `~/.local/bin/agy`, 1.5.27; self-updates (1.5.25 → 1.5.27 in two days); `agy update` | Gemini legs, voice | none (per call); the self-test re-keys |
| codex | `/usr/local/bin/codex` (npm global `@openai/codex`), 0.169.1; `codex update` | the self-write writer | none (per call) |
| Claude Code | `/usr/local/bin/claude` (npm global `@anthropic-ai/claude-code`), 2.1.327 | none: Paco's orchestrator tool | none |

## 3. Slice A: versions and the weekly run (in place)

3.1 **Registry (code-owned, `src/upgrade/registry.ts`).** Per tool: `version()` (parse `--version`), `latest()` (the
vendor's check), `install(version | "latest")`, `disableSelfUpdate()`, `consumers` (§2 last column). Task 0 confirms each
command (§8).

3.2 **Self-update off.** omp: `update.auto=false`, `startup.checkUpdate=false` in omp's global config (not a profile);
Claude Code: its auto-updater off in its own settings; agy and codex: the switch task 0 finds. A tool with no switch is
covered by **drift detection**: every run (and the daemon's daily tick) compares each tool's `version()` with
`tool_versions.current`; a difference Houge did not make is a candidate, checked at once (§4) and rolled back on red.

3.3 **`tool_versions` (DB).** `tool` PK, `current`, `previous`, `changed_at`, `changed_by` (`lane` | `drift` | `rollback` |
`adopt`), `last_check_at`, `last_verdict`. Ledger events `tool_version_changed`, `tool_check` (per check: tool, version,
check, verdict, kind), `upgrade_run` (start/end, held_ms). `/status` reads the table.

3.4 **Rollback source.** Reinstall the previous version the vendor's way (`npm i -g <pkg>@<v>`; omp and agy per task 0).
A tool that cannot reinstall an exact version has its binary copied to `~/Library/Application Support/houge/rollback/<tool>/<v>`
before the update and restored from there; the copy is kept for the 24 h watch, then removed.

3.5 **The weekly run** (`com.houge.upgrade`, a launchd calendar job, Sunday 03:00 Australia/Sydney; and `/upgrade check`):
1. Preconditions: not parked or killed, no run in flight (wait up to 30 min, else skip to next week and log).
2. Write the **hold marker**: the daemon queues new intake (never refuses it), finishes in-flight work, runs no
   schedules; `/status` and `/upgrade` still answer.
3. Per tool, in order omp, agy, codex, Claude Code: if `latest() > current` or drift: record the old version, update
   in place, run the tool's checks (§4), then promote (§5) or roll back (§5) before the next tool.
4. Remove the marker; the queue drains.
Budget: 60 min for the whole run (the hold's upper bound); at the cap every unchecked change is rolled back.

3.6 **First run (adopt).** Records today's versions (`changed_by=adopt`), turns self-update off, changes nothing else.

## 4. The checks (against a VACUUM copy of the live DB; never Paco's chat)

- **omp:** (1) the contract probe (`houge omp probe`); (2) `live-gate-omp.mjs --smoke` (real planner turns in the real
  sandbox: the check that caught both omp 19 breaks); (3) credential isolation on a **scratch rig the lane builds**: a
  scratch gateway profile on the candidate omp (three-provider grant, a scratch client token, the vault's broker-token
  symlink, loopback port) and a scratch planner profile with every `OMP_PROFILE_STATE_DIRS` entry created as the daemon's
  preflight does; torn down after, in a `finally`, signals included. Proves the vault/gateway path on the candidate before
  the live ones restart onto it.
- **agy:** the self-test (three calls; call c on Houge's kill, ADR 0032 7.11) and `live-gate-google-via-agy.mjs` lines 1–8.
- **codex:** a new check `scripts/check-codex-writer.mjs`: one `codex exec` with the self-write writer's exact argv and
  sandbox on a scratch copy of a small fixture repo and a fixed one-line task; PASS = the expected diff, nothing written
  outside the copy, exit 0.
- **Claude Code:** `claude --version` and `claude --help`, exit 0. No prompt (ADR 0032 D7).
- **Verdicts** follow the gates' rules: PASS, FAIL, INCONCLUSIVE (a quota error or a refused probe is never PASS). All PASS
  → promote. Any FAIL → roll back, then slice B's pipeline. INCONCLUSIVE only → one retry after 30 min (inside the
  budget), then roll back with no pipeline and no card; next week retries.
- **stderr is evidence.** Every check keeps the failing child's stderr tail (scrubbed of every known token, bounded) in
  its `tool_check` row detail and the run's report, never forwarded to chat. (This week the planner supervisor dropped
  it and the credential gate filtered out `EEXIST`; both cost hours.)

## 5. Promote, rollback, the 24 h watch

5.1 **Promote (green).** Record the version. omp: run `omp --version` once outside any sandbox (extracts
`~/.omp/natives/<v>`; the planner can read but never write there, ADR 0032 5.1 m), then restart vault → gateway → daemon
(`launchctl kickstart -k`), each verified before the next (new pid; the vault's and gateway's health; the daemon's boot
migrations and heartbeat). agy, codex, Claude Code: nothing to restart. Then a **post-promote check on production**:
`houge omp probe` and one heartbeat turn (omp); the self-test (agy); any failure rolls back at once.

5.2 **Rollback.** Reinstall the previous version (§3.4), restart the same consumers, record `changed_by=rollback` with the
reason. A rollback that fails (the old version cannot be restored or the consumers do not come back) opens
`upgrade_rollback_failed` (pages, §7.4).

5.3 **24 h watch.** The lane job runs again 24 h after a promote: for that tool, any new open incident of its kinds
(`planner_start_failed`, `omp_*`, `agy_*`, a failed self-write), or its leg error rate above 2× its previous 7-day rate
with at least 5 attempts, rolls back and starts the pipeline. Otherwise the pin stands and the rollback copy (if any) is
removed.

## 6. Slice B: the autonomous fix pipeline (red path)

6.1 **Trigger:** a FAIL from §4 or §5.3. Production is already back on the old version.

6.2 **Evidence pack:** the failing `tool_check` rows with their stderr tails, both versions, the vendor changelog between
them (`agy changelog`, the npm/GitHub release notes; task 0 names the source per tool), and the files the failure points
at (stack paths, the check's own code).

6.3 **Workspace:** a worktree on `upgrade/<tool>-<version>` from `main`; the candidate installed beside the production one
for testing (`npm --prefix <dir>` for codex and Claude Code; omp's release binary into a scratch dir; agy per task 0). A tool
that cannot install side by side tests its fix inside a held window with the candidate in place, then the old version
goes back.

6.4 **Two families, always.** Writer: codex (the existing self-write writer, `src/capabilities/self-write-writer.ts`).
Reviewer: Claude Opus through omp's `reviewer` seat, Kimi as fallback; a reviewer never reviews its own family's output.
The pipeline extends the existing self-write pipeline (writer, `diff-reviewer`, the test gate, `self-write-merge`) rather
than adding a second one; the plan names the seams.

6.5 **Steps:**
1. **Spec:** the writer writes `docs/superpowers/specs/<date>-upgrade-<tool>-<version>.md`: cause (from the evidence),
   fix, every ADR rule and protected file it changes, the residuals.
2. **Spec review** by the reviewer against the evidence and the code (not the text alone); blockers loop to 1.
3. **Build** test-first: a test that fails on the candidate's behaviour, then the fix.
4. **Diff review** of the whole branch; a sandbox, judge or secret-adjacent diff gets a security-lens pass.
5. **Gates:** the full suite (0 skipped), the failing tool's checks against the candidate, `live-gate-omp.mjs --smoke`.
6. **Ship:** the ADR amendment and docs sync in the same branch (AGENTS.md "Docs sync on ship"); the hard-line guard
   (§7); merge to `main` (fast-forward or merge commit), rebuild `dist/`, push (the repo is public: no secret, id or message
   text in any committed file; the scrubbed evidence only), promote the candidate (§5.1), a `sessions.md` entry.

6.6 **Reach:** everything, protected surface and ADRs included (Paco 2026-12-09), except what §7 refuses.

6.7 **Stop rule:** at most 5 fix rounds (rounds 4–5 on a stronger tier of each family); still red → one card with the
spec, the branch and the last evidence; production stays on the old version.

6.8 **Cost:** flat-rate subscription legs only (ADR 0019; no metered API). A fix run is capped (calls per run, task 0
sizes it from this week's three fixes); at the cap the run stops as in 6.7.

## 7. The hard-line guard (Paco's hand only)

7.1 `src/upgrade/hard-line-guard.ts` checks a fix branch's diff before merge and refuses it when it: (a) removes or
narrows a secret deny (`secretPaths`, `CREDENTIAL_PATTERNS`, the dotenv rules, the `~/.omp` vault/gateway denies);
(b) adds a token or credential to a child env, `CHILD_ENV_NEVER`'s complement, or an env passthrough; (c) touches the
kill switch (`houge.kill`, `/kill`, `/disarm`, tombstone handling); (d) touches the guard itself, its tests, or the
`PROTECTED_FILES` entry that names it.
7.2 The guard and `tests/adr/0036-*` are on a new **hard-line list**: the lane's pipeline cannot write them (enforced in
`self-write-guard.ts`), and only Paco's hand changes them.
7.3 A refusal opens `upgrade_fix_refused` (card: what the diff did, the branch).
7.4 **Cards (ADR 0031 audience rule; everything else is a `/changes` line):** `upgrade_fix_refused`, the stop rule
(6.7), `upgrade_rollback_failed`, and the lane failing to run twice in a row (`upgrade_lane_failing`).

## 8. Task 0 probes (before the plan; read-only or reversible)

1. Each tool's exact `latest()` and `install(<version>)` commands; whether omp, agy and Claude Code can install an exact
   old version; whether each can install side by side (for 6.3).
2. The self-update switch for agy and codex; whether omp's `update.auto=false` stops the startup check fully.
3. Where omp keeps per-version state besides `natives/` (this week: `run/session-owners`), to list in the omp check.
4. The vault and gateway restart order and health checks (`deploy/launchd/README.md`), timed.
5. The changelog source per tool.
6. A codex `exec` with the writer's argv on a fixture repo (the new codex check), timed.
7. The subscription cost of one fix run, from this week's three fixes.

## 9. Testing

Unit (`tests/upgrade/`): registry parsing, drift detection, the run order and budget, promote order with each restart
verified, rollback (both sources), the 24 h comparison (pinned clock), the hold marker (intake queued, never refused), every
card route. ADR conformance (`tests/adr/0036-*`): each §7.1 rule as a planted diff the guard refuses; the hard-line list
enforced by `self-write-guard`. Live gate `scripts/live-gate-upgrade-lane.mjs`: (a) a no-op run with today's versions as
the candidate: every check PASS, nothing restarts; (b) a planted red (a fake omp candidate that fails the probe): rollback
leaves production untouched and (slice B) the pipeline reaches a reviewed spec on a scratch branch; (c) the guard refuses a
planted secret-deny removal. Each line shown failing once against a planted fault.

## 10. Residuals and open points

- R1 The hold window: up to 60 min a week of queued (not lost) turns.
- R2 A vendor that cannot reinstall an exact version and has no copy kept: rollback impossible → `upgrade_rollback_failed`.
- R3 The pipeline can widen a sandbox floor (as this week's omp fix had to); the guard blocks only the hard lines (§7). A
  floor widening ships with its ADR amendment and a `/changes` line naming it.
- R4 A fix the reviewer passes can still be wrong; the 24 h watch and rollback are the net.
- Open: whether the 24 h watch thresholds (2×, ≥5 attempts) fit each tool's real volume (task 0 measures the rates).
