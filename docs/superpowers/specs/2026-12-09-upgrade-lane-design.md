# Upgrade lane: Houge keeps its own runtime current

**Status:** Rev 0.4.1, APPROVED by Paco 2026-12-09 (the residuals R1–R6 accepted). Rev 0.4.1, 2026-12-09 (the final codex pass's two open items closed, §12); Rev 0.4: task 0 ran (results in [`2026-12-09-upgrade-lane-task0.md`](2026-12-09-upgrade-lane-task0.md));
its findings are folded in below (§13). Rev 0.3, 2026-12-09: every finding of the Rev 0.2 re-reviews taken (Fable: ready with fixes, 1 blocker
N1 + 5 important; codex: 3 new blockers, 3 warnings, 1 minor; §12). Task 0 (§9) runs next; its results enter this spec
before Paco approves it. Rev 0.2, 2026-12-09. Rev 0.1 (sections approved one by one in chat) was reviewed by spec-review-senior on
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
- ADR 0031 (chat carries what needs Paco): the lane's incident kinds join its routing table as pages (plan ruling, 2026-12-09).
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
| codex | `/usr/local/bin/codex` (a symlink into the package tree) | npm global `@openai/codex`; the native binary is a platform optionalDependency | the self-write writer; the diff reviewer's codex fallback (`diff-reviewer.ts:290`); the consult seat; the idea panel's codex judge | no |
| Claude Code | `/usr/local/bin/claude` (a symlink into the package tree) | npm global `@anthropic-ai/claude-code` (211 KB wrapper, 369 MB native `claude.exe`), `autoUpdates: false` already | none (Paco's orchestrator) | no |

## 3. Versions

3.1 **Registry** (`src/upgrade/registry.ts`, code-owned). Per tool: `identity()` = `{version, sha256, size}`: for omp and agy the
production file; for the npm tools the package version plus the native binary's sha256 (the production path is a
launcher symlink); `latest()`; `fetchCandidate(dir)` = the latest release placed at a **scratch path**, never the production
path; `install(artifact)` = an atomic replace (omp, agy: copy to a temp name in the same dir, `rename`; npm tools: the whole
package directory swapped by `rename` of its parent entry, the bin symlink unchanged); every fetched candidate's vendor
checksum is verified (omp: `SHA256SUMS.txt` of the release; npm: the registry `integrity`) before use;
`disableSelfUpdate()`; `consumers`. Task 0 (§9) fixes each command; where a tool cannot fetch a candidate to a scratch
path (agy, possibly), the registry marks it `inPlaceOnly` (§4.3).

3.2 **Self-update off** (task 0.2). omp: `update.auto=false` in `~/.omp/agent/config.yml` (true today; omp's default is
false; it drives the background install on startup, the path that moved omp 18 → 19) and `startup.checkUpdate=false`.
Claude Code: already off. codex: `check_for_update_on_startup` only shows a notice; the npm global never updates itself.
agy: the env switch `AGY_CLI_DISABLE_AUTO_UPDATE=1`, which Houge sets on every agy child; Paco's own interactive agy
still self-updates the shared `~/.local/bin/agy`, so agy drift stays possible (R1, now narrowed to Paco's own use).
omp keeps a second agy at `~/.omp/antigravity-cli/bin/<v>/agy` for its old Antigravity provider; Houge never runs it
(`HOUGE_AGY_BIN` pins `~/.local/bin/agy`), so the lane ignores it.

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
whole installed prefix (the launcher plus its platform package with the native binary: about 380 MB for codex, 414 MB
for Claude Code); the native package's integrity comes from the prefix's lockfile; `npm pack` is not used (task 0.1b).
Claude Code 2.1.337 changes its layout (a platform package with a hard-linked `bin/claude.exe`, an npm-gated postinstall):
`install()` swaps the whole prefix and is proven on that layout before Claude Code's first lane promote. omp's
`natives/<v>` (about 150 MB a version) are pruned only after a newer version has passed its watch.

3.6 **Adopt (first run).** Records today's identities and kept artifacts; turns self-update off. The vault and gateway run
omp 18.22.2 in memory (pids started 2026-11-20) while the path holds 19.4.8: adopt runs the omp checks (§4.1) against the
installed 19.4.8, and on PASS restarts the vault (with the runbook's store backup) and the gateway onto it (§5.1);
on FAIL it records the skew and pages (`upgrade_adopt_failed`). Before that restart, adopt fetches the 18.22.2 release
asset (checksum verified) as the vault's and gateway's good artifact, so a failed restart has a binary to return to,
with the store backup.

## 4. Checks: the candidate is checked before production can see it

4.1 **omp** (candidate at its scratch path; every spawn bound to it by `HOUGE_OMP_BIN` and verified, §4.4):
- first, one unsandboxed one-shot of the candidate on the scratch planner profile (a real start extracts
  `~/.omp/natives/<v>`; `--version` does not, task 0.1a; the planner can read, never write, there: ADR 0032 5.1 m);
- the vault's store schema: the candidate's `auth_schema_version` is compared with the running one (8 for both 19.4.8 and
  19.4.9, task 0.3); a change makes §5.3's store restore mandatory on any rollback and is shown on the `/changes` line;
- the contract probe and `live-gate-omp.mjs --smoke` on a **scratch planner profile** (every `OMP_PROFILE_STATE_DIRS`
  entry created as the daemon's preflight does), never the live `houge` profile;
- **a scratch gateway on the candidate over the live vault** (the P4 scratch-rig pattern: a scratch gateway profile with
  the vault's broker-token symlink, the three-provider grant, a scratch client token, a loopback port; torn down in a
  `finally`, signals included, swept at boot): credential isolation through it, one real call per provider, with all four
  of `HOUGE_OMP_GATEWAY_URL/PROFILE` and `HOUGE_OMP_VAULT_URL/PROFILE` pointed at the rig (the gate's leg 8 ties the
  gateway version to `cfg.bin`). The vault store is never copied: a copy duplicates the refresh tokens (Fable N1). The
  candidate never runs as the vault before promote (R3).
- "Production never had it" means no production process ran the candidate; shared root state it may write before the
  verdict (`natives/<v>`, `run/session-owners`, anything task 0.3 finds) is listed and accepted (R6).
- **Planted regressions (gate self-check, §10):** the omp checks must go red on a branch build with the pre-hotfix
  Seatbelt rules (natives and session-owners denied) against 19.4.8.

4.2 **agy** (candidate at its scratch path where §3.1 allows): the self-test (three calls; call c on Houge's kill,
ADR 0032 7.11); then `live-gate-google-via-agy.mjs` in a new **lane mode**: the tick runs first on the DB copy so the
candidate catalog is adopted there (this week's lesson), lines 1–8 are the full set (exit 0 possible), and the gate
asserts the exact model ids each leg ran (a retired head planted on the copy must go red, then green after adoption).
Line 9 (the gateway) is omp's.

4.3 **In-place-only tools (agy: `agy update` is its only fetch) and drift.** The only exception to "checks before the
fence": the check runs against the installed binary under the fence (§5.2), within that tool's own budget (agy: the
self-test plus the lane-mode gate, sized by task 0 to fit the fence). agy has no long-running consumer, so the fence's
spawn seams cover every caller. Red → restore the kept artifact before the fence lifts. agy already gates its legs per
version by the self-test (ADR 0032 7.11), so an unchecked agy is never used for a Gemini leg. **No restore loop:** a
version restored once that comes back by agy's own update is not restored again; its legs stay latched off
(`agy_held`, one card) until a newer version passes.

4.4 **Candidate binding.** Each gate records the executable path, sha256 and `--version` of every omp/agy/codex process
it spawned (scratch rig included) and fails if any differs from the candidate (codex: so a gate cannot pass on the
production binary by accident).

4.5 **codex:** a new check `scripts/check-codex-writer.mjs`: one `codex exec --json --sandbox workspace-write -C <dir> -`
(the self-write writer's argv, task on stdin, 240 s cap; `HOUGE_CODEX_BIN` = the candidate, an isolated `CODEX_HOME`
holding only a link to `auth.json`, so Paco's `config.toml` is untouched; task 0.6 ran it in 12.5 s) on a scratch copy of a small fixture repo with a fixed one-line task; PASS =
the expected diff, nothing written outside the copy, exit 0. **Claude Code:** an integrity check only (`--version`,
`--help`, exit 0, binary signature valid); it proves the binary starts, not that the orchestrator works (residual R4).

4.6 **Verdicts and exit codes** (per gate, from each script's own header):

| Check | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| `live-gate-omp.mjs --smoke` | PASS | FAIL | setup error → INCONCLUSIVE (lane fault) | skipped → INCONCLUSIVE | INCONCLUSIVE (refusal, quota) |
| `houge omp probe` | PASS | FAIL | INCONCLUSIVE (or interrupted) | omp unavailable: no verdict → INCONCLUSIVE, stderr kept | — |
| credential isolation, agy lane mode, codex check | PASS | FAIL | INCONCLUSIVE | — | — |

A quota error or a refused probe is never PASS; a setup error counts toward `upgrade_lane_failing`. All PASS → promote. Any FAIL → the candidate
is discarded (production never had it) and `upgrade_candidate_red` is recorded with the evidence (§8). INCONCLUSIVE →
one retry inside the tool's budget, then discard; `inconclusive_weeks` += 1.

4.7 **stderr is evidence.** Each check stores the failing child's stderr tail (redacted by the ledger redactor, bounded)
in the `tool_check` row; the planner supervisor and the credential gate stop dropping it (both cost hours this week). It
is never sent to chat and never committed.

## 5. Promote, the fence, rollback, the journal

5.1 **Promote (green).** Under the fence (§5.2), with "no run in flight and no self-write pipeline" verified first (AGENTS.md;
a kickstart fails detached planner turns, `deploy/launchd/README.md`), in order. omp: bootout the vault; back up its store
(`agent.db*`, journaled with the backup's identity); `install(candidate)`; one unsandboxed one-shot of the installed
candidate (natives, §4.1); bootstrap the vault (its one restart; launchd `ThrottleInterval` 10 s); then kickstart the
gateway (health: `/v1/healthz`, `/healthz`, and its version equal to the planner's omp), then the daemon. Budget at
least 40 s for the vault and gateway pair (task 0.4). Each restart is verified before
the next: the launchd label's loaded job and pid, the executable's sha256 and version, the bound port's owner, the
health endpoint, then one real call per provider through the live gateway (omp) / the self-test (agy). The daemon is
verified by boot migrations, heartbeat and `houge omp probe`. Any failure → restore (§5.3).

5.2 **The fence** (replaces Rev 0.1's hold marker; `houge.parked` is observational, `tombstone.ts:104`). A DB row
`upgrade_fence {run_id, lane_pid, acquired_at, deadline_at, phase}`. The lane requests it; the daemon **acquires** it:
- **Admission before dispatch:** while the fence is requested or held, an accepted Telegram turn is recorded and
  acknowledged but not dispatched: the daemon does not call `submitTurn` or `executeRun`, so no run is claimed
  (`telegram-daemon.ts:339`, `core-worker.ts:620`). Due schedules and the detached ticks are not started. On release the
  held turns are dispatched once each, in arrival order (their idempotency keys), then the due schedules.
- **Spawn seams as the backstop:** the one-shot spawn, the planner start, the agy leg, every codex exec and the catalog
  read also refuse to start while the fence is held (a fenced refusal is a queued retry, never a failure). A test
  enumerates every spawn of omp, agy and codex in `src/` and asserts each goes through a gated seam, and another drives
  a Telegram turn during the fence and asserts it is dispatched once, after release.
- **Answered while fenced** (no spawn): `/status`, `/kill`, `/disarm`, `/upgrade`, approval taps (they resolve state).
- **Acquisition** waits for in-flight turns, pending approvals (the approval wait is up to 30 min) and any self-write
  pipeline to finish; if they do not within the tool's acquisition budget, the lane gives up this week and releases.
- **Release only from a verified state:** the deadline never lifts admission by time alone. At the deadline the daemon
  runs recovery (§5.4): reconcile or restore to a verified good state, then release. The same order runs at boot.
- The fence is a DB row and survives the daemon's own kickstart in §5.1; boot recovery recognises its own run
  (`phase = restarting:daemon`, `run_id` journaled) and lets the lane finish verification instead of reconciling over it.
- With candidates checked off production (§4.1–4.2), the fence covers install + restart (and agy's in-place check, §4.3).

5.3 **Restore (rollback).** `/kill`, `/disarm` and `houge.kill` stop new runs and every forward phase; they never stop
the restore of a transaction already begun (that is the safety path). Restore: `install(good_artifact)` after its checksum verifies; restart the same consumers with the same
verification; for omp, the vault store backup is restored if the candidate vault changed it. Record `changed_by=restore`
with the reason. A restore that fails opens `upgrade_restore_failed` (pages).

5.4 **Journal and recovery.** Before each mutation the lane writes an `upgrade_phase` row (run id, tool, phase:
`fenced` | `installed` | `restarted:<label>` | `verified` | `restored` | `released`, old and candidate identities). Each
`restarted:<label>` row records the consumer's observed identity (launchd pid, executable sha256, version). **Policy: a
run that did not reach `verified` is always restored, never finished forward:** recovery installs the good artifact and
restarts every consumer whose observed identity is not the good one (the vault's store backup restored if the vault ran
the candidate), verifies each, then releases the fence. Recovery runs at lane start, at the fence deadline and at daemon
boot (except its own in-progress run, §5.2). Every phase is idempotent.

5.5 **24 h watch.** A daemon tick (not the weekly job) runs 24 h after a promote: for that tool, any incident of its kinds
opened during the 24 h (from incident history, resolved ones included; the lane's own fenced window excluded, §7.2) or a leg error rate above 2× its previous 7-day rate over at least 5
attempts → restore under the fence. Otherwise the previous artifact is released.

## 6. Control: stop switches and when it runs

- `HOUGE_UPGRADE_ENABLED` (default on after the slice ships) joins `DISARM_FLAGS` (`disarm-posture.ts:32`): `/disarm`
  stops the lane. The lane re-reads `houge.kill`, `houge.parked` and the disarm posture before every forward phase (fence,
  fetch, install, restart); a restore always runs (§5.3).
- `com.houge.upgrade`: a launchd calendar job, weekly, Sunday 03:00 in the Mac's timezone (Australia/Sydney today; a
  timezone change moves it). Its plist template and `src/upgrade/` are on the protected list (`PROTECTED_DIRS`). `/upgrade check` runs it now; `/upgrade status`
  shows the journal.
- Per-tool budgets: no gate duration is recorded anywhere (task 0.5). The lane's first run is a **measure run**: every
  check runs against today's versions as candidates, nothing is promoted, and the durations become the budgets (until
  then: omp 30 min, agy 3 min under the fence, codex 5 min, Claude Code 1 min). Checks other than agy's run before the
  fence, so the budget does not hold intake.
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
3. omp's per-version state besides `natives/` (this week: `run/session-owners`), in the root and in the `houge` profile,
   and whether the vault store changes across a version (a migration makes §5.3's backup restore mandatory).
4. Vault and gateway restart timing and their health checks; the fence's safe-point wait on a busy daemon.
5. Each gate's duration on a quiet machine (per-tool budgets).
6. The codex writer check on a fixture repo, timed.
7. agy's in-place check duration (it runs under the fence) and the fence's acquisition time on a busy daemon.

## 10. Testing

Unit (`tests/upgrade/`): registry parsing; candidate binding; drift; the fence (every entry stops admitting, intake stored
and replayed once, expiry enforced by the daemon, survives a restart); promote order with each verification; restore from
the kept artifact (checksum mismatch refuses); journal reconciliation for each phase (a lane killed after `installed`, after
each `restarted:*`); exit-code mapping; muting the lane's own incidents; every card route. ADR conformance (`tests/adr/0036-*`):
no candidate is installed before its checks pass, except `inPlaceOnly` tools and drift, whose checks run under the
fence; a run that did not reach `verified` ends restored; a kill or disarm never stops a begun restore; a restore never installs an unchecksummed artifact; the lane obeys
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
8. The ADR 0011 merge rule, AGENTS.md's protected-surface invariant, ADR 0035 and ADR 0019 amendments; autonomous merge
   and push are not built before those rules change in the same branch.
9. The hard lines as refusals (Rev 0.1 §7.1): no credential or token into a child env or a passthrough; the kill switch
   (`houge.kill`, `/kill`, `/disarm`, tombstone handling) untouchable; the guard and its tests untouchable.
10. The stop rule (at most 5 fix rounds, rounds 4–5 on a stronger tier of each family, named per family) and a card on
    stop; the fix-run cap, sized by a probe of this week's three fixes; the cards for a refusal and for the stop rule.
11. A floor widening (as this week's omp fix had to be) ships with its ADR amendment and a `/changes` line naming it.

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

**Rev 0.2 re-reviews.** Fable N1 (the vault store copy duplicates refresh tokens) → §4.1 rig over the live vault, R3;
N2 exit map → §4.6 table; N3 fence entries → §5.2 spawn seams and the answered list; N4 npm tools → §3.1, §3.5, §2;
N5 shared root state → §4.1 scratch planner profile, R6, §9.3; N6 in-place contradictions and the agy loop → §4.3, §10;
N7 → §5.2 (run_id, boot recognises its own run), §5.1 (one vault restart), §2 (codex consumers), §6 (`src/upgrade/`
protected), §3.1 (vendor checksum); N8 → §11.9–11; I5 → §3.6 (18.22.2 fetched as the good artifact). Codex: kill/disarm
blocking a restore → §5.3, §6; fence expiry → §5.2 release only from a verified state; partial restarts → §5.4 policy;
exit codes → §4.6; vault backup order → §5.1; admission points → §5.2; watch history → §5.5; "no run in flight" before a
daemon kickstart → §5.1.

Final codex pass on Rev 0.4: the probe's exit codes → §4.6 (2 inconclusive, 3 no verdict); admission before
dispatch and claim → §5.2.

## 13. Task 0 results folded in (Rev 0.4)

0.1a omp's release asset fetches and verifies against `SHA256SUMS.txt` (the `.p7s` signature is not yet verified: open);
`--version` does not extract natives → §4.1, §5.1. 0.1b npm prefixes, integrity in the lockfile, Claude Code's new layout →
§3.5. 0.1c agy is `inPlaceOnly`; a second omp-owned agy exists → §3.2. 0.2 switches → §3.2. 0.3 omp state and the vault
schema constant → §4.1, R6. 0.4 restart order, health and timing → §5.1. 0.5 no recorded durations → §6 measure run. 0.6 the
codex writer check works in isolation → §4.5. 0.7 agy's self-test is about 10 s wall (three parallel calls) → §6. Still
open: the fence's acquisition time on a busy daemon (measured by the live gate, §10) and the agy updater's URL (not probed:
it could trigger an install).

## Residuals

- R1 Paco's own interactive agy can self-update the shared binary; Houge's children run with auto-update off. A new agy
  is caught by the per-version self-test before any leg, and by the daily drift check for the full lane checks.
- R2 agy's outside read may finish inside agy before Houge's kill (ADR 0032 7.11, accepted 2026-12-08).
- R3 The vault never runs the candidate before promote; its first run on a new version is in production, covered by
  the store backup taken while it is stopped and the restore (§5.1, §5.3).
- R4 Claude Code's check proves the binary starts, not that the orchestrator works.
- R5 A red candidate stays unfixed until slice B ships (or an orchestrator session fixes it).
- R6 A candidate may write shared root state before its verdict (`~/.omp/natives/<v>`, `run/session-owners`, what
  task 0.3 finds); none of it is loaded by a production process of the old version.
