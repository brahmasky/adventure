# Upgrade lane: Houge keeps its own runtime current

**Status:** Rev 0.2, 2026-12-09. Rev 0.1 (sections approved one by one in chat) was reviewed by spec-review-senior on
Fable 5.2 against the live system (5 blockers, 7 important) and a codex design pass (9 blockers, 6 warnings); both said
not ready. Every finding was checked first-hand; §12 lists each with its disposition. **Scope change (orchestrator
ruling, cost if wrong: one more spec):** this spec is now slice A only (versions, checks, promote, rollback, watch).
Slice B, the autonomous fix pipeline Paco decided on, gets its own spec; the reviews showed it needs prerequisites that
are projects of their own. §11 records them so nothing Paco decided is lost. Not yet re-reviewed.

**Asked by Paco in chat 2026-12-09:** "can we build some job within houge to update agy/omp/claude on a regular basis and
handle any potential issue like this one?"; "don't forget codex is part of Houge's umbrella too"; scope "Also Claude
Code"; on green "Auto-promote"; cadence "a weekly job is good enough"; "why can't we let houge use the cli/binary already
installed?" (production keeps the installed binaries); on red "I would like Houge to be much more autonomous… as long as
we have two different LLM to build and review the fix including spec"; reach "Everything, ADRs too" (slice B, §11).

**Why:** three vendor self-updates broke Houge in three days (2026-12-07 → 09), each fixed by hand: omp 19.4.8 (the planner
sandbox denied its natives and its session locks; every planner turn failed for two days, the 08:00 job twice); agy 1.5.25
(dropped `gemini-3.8-flash`); agy 1.5.25+ (stopped refusing reads outside the cwd; the self-test latched agy off). Houge
paged on each and could repair none.

**Changes what these rules mean** (Paco decided in chat 2026-12-09; all land with slice A unless marked):
- ADR 0032 D1 ("no version pin", §8) and 8.1 ("update checks are off"): Houge records and controls each tool's version
  through this lane; vendor self-update is off where a switch exists (§3.2). `deploy/launchd/README.md` "there is no pin"
  lines follow.
- ADR 0032 D7: Houge maintains the Claude Code binary on this Mac and never runs it as a model (no prompt is sent).
- AGENTS.md Autonomy: a kickstart of the daemon, vault or gateway by the lane, after its checks pass, moves from Tier C
  to Tier A (today Tier A covers only a kickstart after a green merge). The vault store backup before a vault restart
  (§5.1) is the runbook's own step.
- ADR 0018 (evolution surfaces): the lane is a new actor that changes runtime binaries; it is listed as a surface, under
  the disarm posture (§6).
- Slice B (its own spec): AGENTS.md protected-surface invariant, ADR 0011 ("the daemon never merges on its own"), ADR 0035
  (kernel orchestrator-only), ADR 0019 (fix-run cap). Recorded in `tasks/todo.md` as decided, not shipped.
- New ADR 0036 "Houge keeps its runtime current" records §3–§9. Checkable rules get `tests/adr/0036-*` (§10).

## 1. Goals and non-goals

Goals: (G1) no vendor release reaches a production process before it passes its checks; (G2) a version that fails stays
off production, and the last known good version can always be restored; (G3) Paco hears only what needs him (ADR 0031).
Non-goals (this spec): fixing a red candidate (slice B); upgrading Node, bun, Homebrew or macOS; running Claude Code as a
model (ADR 0032 D7).

## 2. The tools

| Tool | Production path (unchanged) | Install form today (Fable probe) | Houge's consumers | Long-running? |
|---|---|---|---|---|
| omp | `~/.bun/bin/omp` | a 307 MB Mach-O at 19.4.8; bun's global manifest still says 18.22.2: the registry uses the binary form, never `bun i -g` | planner, one-shots, catalog; vault (`com.houge.omp-vault`), gateway (`com.houge.omp-gateway`), both `KeepAlive` on that path | yes (vault, gateway) |
| agy | `~/.local/bin/agy` | self-updating binary; `agy update` takes no version | Gemini legs, voice | no |
| codex | `/usr/local/bin/codex` | npm global `@openai/codex` | the self-write writer | no |
| Claude Code | `/usr/local/bin/claude` | npm global `@anthropic-ai/claude-code`, `autoUpdates: false` already | none (Paco's orchestrator) | no |

## 3. Versions

3.1 **Registry** (`src/upgrade/registry.ts`, code-owned). Per tool: `identity()` = `{version, sha256, size}` of the
production path; `latest()`; `fetchCandidate(dir)` = the latest release placed at a **scratch path**, never the production
path; `install(artifact)` = an atomic replace of the production path (copy to a temp name in the same dir, `rename`);
`disableSelfUpdate()`; `consumers`. Task 0 (§9) fixes each command; where a tool cannot fetch a candidate to a scratch
path (agy, possibly), the registry marks it `inPlaceOnly` (§4.3).

3.2 **Self-update off.** omp: `update.auto=false` and `startup.checkUpdate=false` in omp's *global* config layer (today
`update.auto=true` there; Houge's overlay sets only `startup.checkUpdate`), shown by task 0 to stop both paths that moved
omp 18 → 19. Claude Code: already off. codex: the switch task 0 finds. **agy has no switch:** for agy, G1 is weakened to
"detected within a day, checked, rolled back on red" (residual R1).

3.3 **Drift detection.** The daemon's daily tick and every lane run compare each tool's `identity()` with the
`tool_versions` row. A change Houge did not make (`drift`) is handled like a candidate that is already installed: the
tool's checks run at once against it (§4.3); red → restore the kept good artifact (§3.5).

3.4 **`tool_versions`** (DB): `tool` PK, `version`, `sha256`, `good_artifact` (path), `previous_version`,
`previous_artifact`, `changed_at`, `changed_by` (`adopt` | `lane` | `drift` | `restore`), `last_check_at`,
`last_verdict`, `inconclusive_weeks`. Ledger: `tool_check` (tool, version, sha256, check, verdict, kind, stderr tail
reference), `upgrade_phase` (§5.4).

3.5 **Kept good artifacts.** Every tool's current production binary is copied, checksummed, to
`~/Library/Application Support/houge/artifacts/<tool>/<version>-<sha256[:12]>` at adopt and at every promote; the previous
one is kept until a newer version has passed its 24 h watch. Restore = verify the checksum, then `install(artifact)`. This
covers drift (the old binary is already overwritten) and tools that cannot reinstall a version. npm tools keep the
installed package directory the same way (a binary alone is not the install for npm tools; task 0 confirms the unit).

3.6 **Adopt (first run).** Records today's identities and kept artifacts; turns self-update off. The vault and gateway run
omp 18.22.2 in memory (pids started 2026-11-20) while the path holds 19.4.8: adopt runs the omp checks (§4.1) against the
installed 19.4.8, and on PASS restarts the vault (with the runbook's store backup) and the gateway onto it (§5.1);
on FAIL it records the skew and pages (`upgrade_adopt_failed`).

## 4. Checks: the candidate is checked before production can see it

4.1 **omp** (candidate at its scratch path; every spawn bound to it by `HOUGE_OMP_BIN` and verified, §4.4):
- the contract probe (`houge omp probe`);
- `live-gate-omp.mjs --smoke` (real planner turns under the real sandbox);
- **a scratch vault + gateway rig on the candidate** (the lane builds it: profiles with every `OMP_PROFILE_STATE_DIRS`
  entry created as the daemon's preflight does, a scratch client token, loopback ports; torn down in a `finally`,
  signals included, and swept at the next run's start): credential isolation (`live-gate-credential-isolation.mjs`)
  through that rig, one real call per provider. The candidate vault reads a **copy** of the vault store, never the live
  one.
- **Planted regressions (gate self-check, §10):** the omp checks must go red on a branch build with the pre-hotfix
  Seatbelt rules (natives and session-owners denied) against 19.4.8.

4.2 **agy** (candidate at its scratch path where §3.1 allows): the self-test (three calls; call c on Houge's kill,
ADR 0032 7.11); then `live-gate-google-via-agy.mjs` in a new **lane mode**: the tick runs first on the DB copy so the
candidate catalog is adopted there (this week's lesson), lines 1–8 are the full set (exit 0 possible), and the gate
asserts the exact model ids each leg ran (a retired head planted on the copy must go red, then green after adoption).
Line 9 (the gateway) is omp's.

4.3 **In-place-only tools (agy if task 0 finds no scratch fetch) and drift.** The check runs against the installed
binary under the fence (§5.2); agy has no long-running consumer, so the fence covers every caller. Red → restore the
kept artifact before the fence lifts.

4.4 **Candidate binding.** Each gate records the executable path, sha256 and `--version` of every omp/agy/codex process
it spawned (scratch rig included) and fails if any differs from the candidate (codex: so a gate cannot pass on the
production binary by accident).

4.5 **codex:** a new check `scripts/check-codex-writer.mjs`: one `codex exec` with the self-write writer's exact argv and
sandbox (`HOUGE_CODEX_BIN` = the candidate) on a scratch copy of a small fixture repo with a fixed one-line task; PASS =
the expected diff, nothing written outside the copy, exit 0. **Claude Code:** an integrity check only (`--version`,
`--help`, exit 0, binary signature valid); it proves the binary starts, not that the orchestrator works (residual R4).

4.6 **Verdicts and exit codes.** Each gate's exit maps: 0 → PASS; 1 → FAIL; 2 → INCONCLUSIVE; `live-gate-omp.mjs` 3 → INCONCLUSIVE
(refusal), 4 → FAIL (setup). A quota error or a refused probe is never PASS. All PASS → promote. Any FAIL → the candidate
is discarded (production never had it) and `upgrade_candidate_red` is recorded with the evidence (§8). INCONCLUSIVE →
one retry inside the tool's budget, then discard; `inconclusive_weeks` += 1.

4.7 **stderr is evidence.** Each check stores the failing child's stderr tail (redacted by the ledger redactor, bounded)
in the `tool_check` row; the planner supervisor and the credential gate stop dropping it (both cost hours this week). It
is never sent to chat and never committed.

## 5. Promote, the fence, rollback, the journal

5.1 **Promote (green).** Under the fence (§5.2), in order: `install(candidate)`; omp: `omp --version` once outside any
sandbox (extracts `~/.omp/natives/<v>`), back up the vault store (`deploy/launchd/README.md` steps: bootout, copy
`agent.db*`, bootstrap), then restart vault → gateway → daemon (`launchctl kickstart -k`). Each restart is verified before
the next: the launchd label's loaded job and pid, the executable's sha256 and version, the bound port's owner, the
health endpoint, then one real call per provider through the live gateway (omp) / the self-test (agy). The daemon is
verified by boot migrations, heartbeat and `houge omp probe`. Any failure → restore (§5.3).

5.2 **The fence** (replaces Rev 0.1's hold marker; `houge.parked` is observational, `tombstone.ts:104`). A DB row
`upgrade_fence {owner_pid, run_id, acquired_at, expires_at, phase}`. The lane requests it; the daemon **acquires** it at a
safe point: it stops admitting work at every entry (Telegram intake, schedules, the detached ticks: mail, grow, roles,
agy self-test, improve; planner respawns), lets in-flight turns and any self-write pipeline finish (bounded wait, AGENTS.md
restart checks), then marks the fence held. While held, intake is stored and acknowledged, never refused; `/status`,
`/kill`, `/upgrade` answer. On release (or expiry, enforced by the daemon itself, default 20 min), stored intake and due
schedules run once (idempotency keys). The fence survives a daemon restart (it is a DB row; the daemon re-reads it at
boot). With candidates checked off production (§4.1–4.2), the fence covers only install + restart: minutes.

5.3 **Restore (rollback).** `install(good_artifact)` after its checksum verifies; restart the same consumers with the same
verification; for omp, the vault store backup is restored if the candidate vault changed it. Record `changed_by=restore`
with the reason. A restore that fails opens `upgrade_restore_failed` (pages).

5.4 **Journal and recovery.** Before each mutation the lane writes an `upgrade_phase` row (run id, tool, phase:
`fenced` | `installed` | `restarted:<label>` | `verified` | `restored` | `released`, old and candidate identities). At
lane start and at daemon boot, an unfinished run is reconciled: a production path whose identity is neither the recorded
good nor a verified candidate is restored; a fence whose owner pid is gone is released after the restore. Every phase is
idempotent.

5.5 **24 h watch.** A daemon tick (not the weekly job) runs 24 h after a promote: for that tool, a new open incident of its
kinds (excluding the lane's own window, §7.2) or a leg error rate above 2× its previous 7-day rate over at least 5
attempts → restore under the fence. Otherwise the previous artifact is released.

## 6. Control: stop switches and when it runs

- `HOUGE_UPGRADE_ENABLED` (default on after the slice ships) joins `DISARM_FLAGS` (`disarm-posture.ts:32`): `/disarm`
  stops the lane. The lane re-reads `houge.kill`, `houge.parked` and the disarm posture before every mutation (fence,
  install, restart, restore).
- `com.houge.upgrade`: a launchd calendar job, weekly, Sunday 03:00 in the Mac's timezone (Australia/Sydney today; a
  timezone change moves it). Its plist template is on the protected list. `/upgrade check` runs it now; `/upgrade status`
  shows the journal.
- Per-tool budgets measured in task 0 (Rev 0.1's 60 min for everything did not fit: the smoke alone allows 900 s a case).
  Checks run before the fence, so the budget does not hold intake.
- Claude Code: the lane does not replace it while a `claude` process is running (an orchestrator session); it retries
  the next week.

## 7. What Paco sees

7.1 `/changes`: one line per promote, restore and red candidate (version pair, checks, verdict). `/status`: a Tools block
(version, last check, next run, fence state).
7.2 **The lane's own window is muted:** incidents it causes on purpose while fenced (`omp_gateway_version_skew`,
`omp_gateway_down` during a vault/gateway restart) are not paged and are excluded from the 24 h watch; an incident that
outlives the fence pages as usual.
7.3 **Cards** (ADR 0031): `upgrade_restore_failed`, `upgrade_adopt_failed`, the lane failing to run twice in a row
(`upgrade_lane_failing`), a candidate red two weeks in a row for the same tool (until slice B ships it is the only path
to a fix), and `inconclusive_weeks` ≥ 3 for a tool. Everything else is a `/changes` line.

## 8. Red candidates until slice B

A red candidate is discarded and recorded (§4.6); production stays on the good version. Its evidence (the `tool_check`
rows) is what slice B's pipeline, and until then an orchestrator session, starts from.

## 9. Task 0 probes (before the plan; read-only or reversible; results recorded in this spec)

1. Each tool's `latest()` and a candidate fetch to a scratch path (omp: the release asset from GitHub; codex and Claude
   Code: `npm pack`/`npm i --prefix`; agy: whether any fetch exists besides `agy update`); for npm tools, the unit kept
   as the good artifact.
2. The global omp config keys that stop both update paths; codex's switch.
3. omp's per-version state besides `natives/` (this week: `run/session-owners`) and whether the vault store changes across
   a version (a migration makes §5.3's backup restore mandatory).
4. Vault and gateway restart timing and their health checks; the fence's safe-point wait on a busy daemon.
5. Each gate's duration on a quiet machine (per-tool budgets).
6. The codex writer check on a fixture repo, timed.

## 10. Testing

Unit (`tests/upgrade/`): registry parsing; candidate binding; drift; the fence (every entry stops admitting, intake stored
and replayed once, expiry enforced by the daemon, survives a restart); promote order with each verification; restore from
the kept artifact (checksum mismatch refuses); journal reconciliation for each phase (a lane killed after `installed`, after
each `restarted:*`); exit-code mapping; muting the lane's own incidents; every card route. ADR conformance (`tests/adr/0036-*`):
no candidate path is installed before its checks pass; a restore never installs an unchecksummed artifact; the lane obeys
`/disarm`. Live gate `scripts/live-gate-upgrade-lane.mjs`, each line shown failing once against a planted fault:
(a) a no-op run with today's versions as candidates (all PASS, the fence held and released, nothing restarted except by
adopt); (b) the omp checks go red against the pre-hotfix sandbox build (§4.1 planted regression), production untouched;
(c) a planted drift (a copied different binary at a scratch production path in a rig) is detected and restored;
(d) a lane killed mid-promote in a rig is reconciled at the next start.

## 11. Slice B: recorded for its own spec

Paco's decision stands (two model families build and review, spec included; everything, protected surface and ADRs
included; only the two hard lines are his). The reviews set these prerequisites, each a section of the slice-B spec:
1. A proven **code rollback** for an autonomous merge (pre-merge ref and `dist/` kept, migrations handled, revert,
   rebuild, restart on a failed boot or probe), shown on a deliberately broken merge (ROADMAP S-3 is still pending).
2. A **trusted base** the pipeline cannot edit: the guard, the gates, the test runner, the reviewer and family check, and
   their call sites run from `main`'s deployed build, never the fix branch; the list is Paco's hand only.
3. The **secret line as behaviour, not text:** render both Seatbelt profiles and `isDeniedRead` from the branch build
   against a secret-path corpus owned by `main`; any path that becomes readable or writable is refused (a textual deny
   rule would have refused this week's legitimate omp fix, or missed a later allow).
4. **Two families enforced:** a same-family review fails closed (today `REVIEWER_FALLBACK_ORDER` lets codex review codex,
   and the diversity check only warns); the reviewer reads code and evidence, not only the diff.
5. **Untrusted evidence:** changelogs and stderr framed as data with provenance (ADR 0014), referenced by row id, never
   pasted into a committed spec.
6. **Publication gate:** the redactor and a secret scan over every outgoing commit and its metadata, fail closed.
7. The existing-tests rule (`self-write-guard.ts:365-377` allows only new tests; both hotfixes changed one).
8. The ADR 0011 merge rule, AGENTS.md's protected-surface invariant, ADR 0035 and ADR 0019 amendments.

## 12. Review findings and dispositions (Rev 0.1)

Fable: B1 rule changes unlisted → header list, three moved to slice A. B2 stop switches and crash recovery → §5.4, §6.
B3 rollback restores binaries not state, no source for drift, two install forms, vault store across versions → §3.5, §2,
§5.1, §5.3. B4 two families not enforced → §11.4. B5 guard cannot hold the secret line → §11.2–3, 5–7. I1 the agy gate
cannot pass → §4.2 lane mode, §4.6 exit codes. I2 in-place window and KeepAlive → §4 (checks off production), §5.2.
I3 self-update unproven, no agy switch → §3.2, R1. I4 the lane pages on itself → §7.2. I5 adopt records a state not
running → §3.6. I6 budget → §6, §9.5. I7 the watch has no trigger → §5.5. Minors: Claude Code integrity only (R4, §4.5),
the live-session guard (§6), timezone (§6), stale inconclusive card (§7.3); the "stronger tier" naming moves to slice B.
Codex: in-place install reaches production → §4 (candidate at a scratch path, then atomic install). No atomic fence →
§5.2. Rollback unproven → §3.5 kept artifacts for every tool. No crash-safe transaction → §5.4. omp check not bound to the
candidate → §4.4 and §4.1's planted regression. Guard, merge rollback, untrusted evidence, publication → §11. Warnings:
agy ordering and model assertion → §4.2; the outside-read residual stays ADR 0032 7.11's (R2); drift timing → §3.3 and
R1; restart verification → §5.1; the self-write seam's human merge → §11.8; sustained inconclusive → §7.3. Minors: Claude
Code wording → §4.5; task 0 results become part of this spec before approval → §9.

## Residuals

- R1 agy has no self-update switch: a new agy can serve up to a day before the drift check runs it through the checks.
- R2 agy's outside read may finish inside agy before Houge's kill (ADR 0032 7.11, accepted 2026-12-08).
- R3 The candidate vault is proven on a copy of the store; the live vault's first run on a new version is in production,
  covered by the backup and restore (§5.1, §5.3).
- R4 Claude Code's check proves the binary starts, not that the orchestrator works.
- R5 A red candidate stays unfixed until slice B ships (or an orchestrator session fixes it).
