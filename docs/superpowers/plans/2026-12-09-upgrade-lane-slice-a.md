# Upgrade Lane, Slice A — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Plan rev 3 · 2026-12-09.** Rev 2 was re-reviewed (codex: two new blockers; Fable: ready with fixes, N1, ruling N2);
every item is closed in "Rev 3 changes" at the end. **Plan rev 2 · 2026-12-09.** Rev 1 (`f173882b`) was reviewed by Fable (spec-review-senior, which ran the code blocks in a
scratch worktree: scenarios S1–S7 in `scratchpad/planrev-evidence/`) and by codex (`scratchpad/codex-plan-a.md`); both said
not ready. Every finding is closed or ruled in "Rev 2 changes" at the end; the reviewer scenarios are kept as regression
tests. **Plan rev 1 · 2026-12-09.** Written from the approved spec and a probe of the tree at `f2cd2994`. Every file:line cited
below was read on that commit. Where the spec cannot be built as written, the plan says so in "Spec conflicts found while
planning" (end of file) and designs around it minimally; nothing there silently changes the design.

**Goal:** Houge records, checks, promotes and rolls back its own omp, agy, codex and Claude Code binaries, weekly and
on drift, so no vendor release reaches a production process before it passes its checks and the last good version can
always be restored.

**Architecture:** A new kernel directory `src/upgrade/` holds the registry (identity, latest, fetch, install per tool),
the kept good artifacts, drift detection, the check runner (the existing live gates run against a candidate at a
scratch path, bound to it by a spawn log), the journal and recovery, promote/restore with launchd restart verification,
and the lane entry run by a new weekly launchd job (`com.houge.upgrade`, `houge upgrade run`). The daemon owns the
fence: it acquires a DB row the lane requests, holds new turns (recorded, acknowledged, not dispatched), blocks every
omp/agy/codex spawn at one seam (`spawnSeam`), and replays held turns once on release. A daemon tick runs the 24 h watch.

**Tech Stack:** Node + TypeScript (ESM), `node:sqlite`, vitest (`pool: "threads"`, setup
`tests/helpers/setup-no-real-omp.ts`), launchd, npm (for the npm-installed tools only, as an external CLI), curl-free
`fetch` to the GitHub releases API.

**Spec:** `docs/superpowers/specs/2026-12-09-upgrade-lane-design.md` (Rev 0.4.1, APPROVED by Paco 2026-12-09, residuals
R1–R6 accepted). Measured facts: `docs/superpowers/specs/2026-12-09-upgrade-lane-task0.md`. Slice A only: §2–§10 and the
header's rule changes that land with slice A. §11 (slice B) is out of scope.

## Global Constraints

Copied from the spec and AGENTS.md; every task's requirements include this section.

- `dependencies: {}` stays empty (ADR 0001, 0016). Node stdlib plus devDeps only.
- Default LLM chains are flat-rate subscription legs only; nothing in this slice calls a metered API. "Houge maintains the
  Claude Code binary on this Mac and never runs it as a model (no prompt is sent)" (ADR 0032 D7 as amended by this spec).
- Protected surface additions: `src/upgrade/` joins `PROTECTED_DIRS`; `deploy/launchd/com.houge.upgrade.plist.template`
  joins `PROTECTED_FILES` (`src/capabilities/self-write-guard.ts:67-140`).
- Hard rules (spec §4, §5, §10 ADR conformance):
  - **Restore always runs:** `/kill`, `/disarm` and `houge.kill` stop new runs and every forward phase; they never stop
    the restore of a transaction already begun.
  - **No candidate is installed before its checks pass**, except `inPlaceOnly` tools (agy) and drift, whose checks run
    under the fence.
  - **Release only from a verified state:** the fence deadline never lifts admission by time alone; a run that did not
    reach `verified` is always restored, never finished forward.
  - **Admission before dispatch:** while the fence is requested or held, an accepted Telegram turn is recorded and
    acknowledged but not dispatched (no `submitTurn`, no `executeRun`, so no run is claimed).
  - A restore never installs an unchecksummed artifact.
  - The lane obeys `/disarm` (`HOUGE_UPGRADE_ENABLED` in `DISARM_FLAGS`) and re-reads `houge.kill`, `houge.parked` and
    the disarm posture file before every forward phase (fence, fetch, install, restart).
- A quota error or a refused probe is never PASS; INCONCLUSIVE is never PASS (lessons "No pass on nothing").
- stderr is evidence: stored redacted and bounded (4 KiB) in `upgrade_evidence`, referenced by id from the `tool_check`
  ledger row; never sent to chat, never committed, never in an incident `detail`.
- Functions under 50 lines. Match surrounding style. Telegram output goes through the outbox and the rich renderer.
- Tests live in `tests/upgrade/` (new) and mirror `src/`; ADR conformance in `tests/adr/0036-*`; docs parity in
  `tests/docs/`. Every new `HOUGE_*` name lands with its `docs/reference/configuration.md` row and its pin in
  `tests/helpers/setup-no-real-omp.ts` in the same commit (parity and ADR tests run on every task).
- **No test runs a real omp, agy, codex, claude, npm, launchctl or curl,** and no test touches the real
  `~/Library/Application Support/houge`, `/usr/local/lib/node_modules`, `~/.bun/bin` or `~/.local/bin`. Every external
  effect goes through an injected `Exec`, `fetch`, path set or launchd driver (Task 1).
- Kernel zone: every task gets a spec-compliance review, then a code-quality review, by a model other than the
  implementer; the slice closes on the parallel whole-branch wave plus a codex whole-diff pass.
- Work on branch `upgrade-lane-a` in `.worktrees/upgrade-lane-a`. `npm ci` in a new worktree. Never build in the main
  checkout (its `dist/` is the daemon's). Merge only after Task 17's gates.
- Names, verbatim: tools `omp`, `agy`, `codex`, `claude_code` (an underscore: `tests/adr/conformance.ts:27-41` fails any src literal `claude-<suffix>` outside the allowlisted file, so the id must not be one); ledger events `tool_check`, `upgrade_phase`; incident
  kinds `upgrade_restore_failed`, `upgrade_adopt_failed`, `upgrade_lane_failing`, `upgrade_candidate_red`,
  `upgrade_inconclusive`, `agy_held`; notification topic `upgrade_log`; command `/upgrade` (`/upgrade`,
  `/upgrade status`, `/upgrade check`); launchd label `com.houge.upgrade`; CLI `houge upgrade run|status`;
  env `HOUGE_UPGRADE_ENABLED`, `HOUGE_UPGRADE_ROOT`, `HOUGE_UPGRADE_SPAWN_LOG`; scripts
  `scripts/check-codex-writer.mjs`, `scripts/live-gate-upgrade-lane.mjs`; ADR `docs/decisions/0036-houge-keeps-its-runtime-current.md`.

## File map

| File | Responsibility | Task |
|---|---|---|
| `src/upgrade/types.ts` (new) | tool names, identity, verdicts, phases, row types | 1 |
| `src/upgrade/exec.ts` (new) | `Exec` seam (never rejects) and the default `execFile` impl | 1 |
| `src/upgrade/paths.ts` (new) | `HOUGE_UPGRADE_ROOT`, artifacts and scratch dirs, guard | 1 |
| `src/upgrade/versions.ts` (new) | version parsers per tool, `sha256File` | 1 |
| `src/upgrade/tools/npm-layout.ts`, `codex.ts`, `claude-code.ts` (new) | npm package layouts, the Claude Code maintenance file | 3 |
| `src/upgrade/tools/omp.ts`, `agy.ts`, `npm-tool.ts` (new) | per-tool `ToolSpec` | 4 |
| `src/upgrade/registry.ts` (new) | `buildRegistry`, `ToolSpec` | 4 |
| `src/run/run-store.ts` | migration `2026-12-09-upgrade-lane`, tables, store methods, held-turn exclusions | 2 |
| `src/run/run-ledger.ts` | `tool_check`, `upgrade_phase` event types | 2 |
| `src/upgrade/fetch.ts` (new) | GitHub release fetch + `SHA256SUMS.txt`; npm prefix fetch + lockfile integrity; vault schema constant | 4 |
| `src/upgrade/artifacts.ts` (new) | keep / verify / restore-install / prune good artifacts; atomic install | 3 |
| `src/upgrade/drift.ts` (new) | identity vs row | 5 |
| `src/upgrade/self-update.ts` (new) | omp `update.auto=false`, `startup.checkUpdate=false` | 4 |
| `src/llm/providers/agy-agents.ts` + 4 agy env sites | `agyChildEnv()` sets `AGY_CLI_DISABLE_AUTO_UPDATE=1` | 5 |
| `src/upgrade/spawn-seam.ts` (new) | `spawnSeam` (fence wait + spawn log), `installFenceProbe` | 6 |
| 10 spawn files (Task 6 table) | call `spawnSeam` before every omp/agy/codex spawn | 6 |
| `src/upgrade/checks.ts`, `src/upgrade/binding.ts` (new) | exit maps, check runner, retries, binding | 7 |
| `scripts/check-codex-writer.mjs` (new), `src/upgrade/tools/claude-code.ts` | codex writer check, Claude Code integrity | 7 |
| `scripts/live-gate-omp.mjs`, `live-gate-credential-isolation.mjs`, `live-gate-google-via-agy.mjs`, `src/omp/planner-session.ts` | `--evidence`, lane mode, opt-in stderr sink, exit-code fixes | 8 |
| `src/upgrade/rig.ts` (new) | scratch planner profile, scratch gateway rig over the live vault | 8 |
| `src/upgrade/fence-state.ts`, `src/upgrade/fence.ts`, `src/upgrade/admission.ts` (new) | fence predicates (leaf), daemon fence step, admission, durable replay, mute | 9 |
| `src/telegram/telegram-daemon.ts`, `telegram-poll-runner.ts`, `src/core/core-worker.ts`, `src/run/incident-alert.ts` | fence timer, admission, boot handling, tick skip, mute | 9 |
| `src/upgrade/journal.ts`, `src/upgrade/recovery.ts` (new) | phase rows, reconcile policy | 10 |
| `src/upgrade/launchd.ts`, `src/upgrade/verify.ts` (new) | bootout/bootstrap/kickstart, pid, sha, port owner, health | 11 |
| `src/upgrade/promote.ts`, `src/upgrade/restore.ts` (new) | promote order and restore with verification | 11 |
| `src/upgrade/watch.ts` (new) | 24 h watch tick | 12 |
| `src/upgrade/lane.ts`, `src/upgrade/lane-steps.ts`, `src/upgrade/stop.ts`, `src/upgrade/cards.ts` (new), `src/cli.ts` | lane entry, per-tool transactions, stop switches, incidents and `/changes` lines, `houge upgrade` | 13 |
| `src/run/incident-route.ts`, `src/notifications/topics.ts` | six incident kinds, topic `upgrade_log` | 13 |
| `src/gateway/upgrade-commands.ts` (new), parser, types, adapter, gateway | `/upgrade`, `/status` Tools block | 14 |
| `src/config/disarm-posture.ts`, `src/capabilities/self-write-guard.ts` | disarm flag, protected list | 14 |
| `deploy/launchd/com.houge.upgrade.plist.template` (new), `deploy/launchd/setup-new-host.sh` | weekly job | 14 |
| `src/upgrade/adopt.ts`, `src/upgrade/measure.ts` (new) | first run, measure run, budgets | 15 |
| `docs/decisions/0036-…`, 0032, 0018, 0031, README index, `tests/adr/0036-*`, docs | ADR and docs sync | 16 |
| `scripts/live-gate-upgrade-lane.mjs` (new) | spec §10 (a)–(d) | 17 |

## Signature ledger (every cross-task name, defined once)

```ts
// src/upgrade/types.ts (Task 1)
export const TOOL_NAMES = ["omp", "agy", "codex", "claude_code"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export interface Identity { version: string; sha256: string; size: number }
export type Verdict = "pass" | "fail" | "inconclusive";
export type ChangedBy = "adopt" | "lane" | "drift" | "restore";
/** Journal phases (Rev 2): `mutating` is written BEFORE the first destructive action and carries the rollback target;
 *  `intent:restart:<label>` before each restart; recovery restores any run past `mutating` that has no `verified`/`restored`. */
export type PhaseName = "fenced" | "mutating" | `intent:${string}` | "installed" | `restarted:${string}` | "verified" | "restored" | "restore_failed" | "released";
/** Where a rollback goes: taken from the journal's `mutating` row, never from the (possibly already committed) version row. */
export interface Rollback { version: string; sha256: string; artifact: string }
export interface StopState { killed: boolean; parked: boolean; disarmed: boolean }
export interface Candidate { tool: ToolName; version: string; path: string; bin: string; sha256: string; size: number; scratch: string }
export interface ToolVersionRow { tool: ToolName; version: string; sha256: string; good_artifact: string | null;
  previous_version: string | null; previous_sha256: string | null; previous_artifact: string | null; changed_at: string; changed_by: ChangedBy;
  last_check_at: string | null; last_verdict: Verdict | null; inconclusive_weeks: number }
export type FenceState = "requested" | "held" | "recovering" | "released";
export interface UpgradeFenceRow { run_id: string; lane_pid: number; state: FenceState; phase: string; requested_at: string;
  acquire_deadline_at: string; acquired_at: string | null; deadline_at: string | null; budget_ms: number; released_at: string | null; recovery_kicked_at: string | null }

// src/upgrade/exec.ts (Task 1)
export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export interface ExecOpts { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; maxBytes?: number }
export type Exec = (file: string, args: readonly string[], opts?: ExecOpts) => Promise<ExecResult>;
export const defaultExec: Exec;

// src/upgrade/paths.ts (Task 1)
export function upgradeRoot(env?: NodeJS.ProcessEnv, home?: string): string;   // HOUGE_UPGRADE_ROOT
export const artifactsDir: (root: string) => string;                           // <root>/artifacts
export const scratchDir: (root: string) => string;                             // <root>/upgrade-scratch

// src/upgrade/versions.ts (Task 1)
export function parseToolVersion(tool: ToolName, out: string): string | null;
export function sha256File(path: string): Promise<string>;

// src/upgrade/registry.ts (Task 4)
export interface ToolSpec { name: ToolName; inPlaceOnly: boolean; consumers: readonly string[];
  /** The production file (omp, agy) or installed package dir (npm tools): what adopt keeps and drift checks. */
  productionPath: string;
  identity(): Promise<Identity>; latest(): Promise<string>; fetchCandidate(dir: string): Promise<Candidate>;
  install(unit: string): Promise<void>; disableSelfUpdate(): Promise<void>; updateInPlace?(): Promise<void> }
export interface RegistryDeps { env: NodeJS.ProcessEnv; exec: Exec; fetch: typeof fetch; home: string; arch: string;
  npmRoot: string; paths?: Partial<Record<ToolName, string>> }
export function buildRegistry(d: RegistryDeps): Record<ToolName, ToolSpec>;

// RunStore (Task 2)
getToolVersion(tool: ToolName): ToolVersionRow | null; listToolVersions(): ToolVersionRow[];
upsertToolVersion(row: ToolVersionRow): void;
recordToolVerdict(tool: ToolName, at: string, verdict: Verdict, inconclusiveWeeks: number): void;
requestUpgradeFence(i: { run_id: string; lane_pid: number; budget_ms: number; acquire_ms: number; now: string }): boolean;
getUpgradeFence(): UpgradeFenceRow | null;
acquireUpgradeFence(run_id: string, now: string, deadline_at: string): boolean;
setUpgradeFencePhase(run_id: string, phase: string): boolean;
claimUpgradeFence(run_id: string, lane_pid: number): boolean;            // recovery takes ownership before it acts (Fable B4)
markUpgradeFenceRecovering(run_id: string, now: string): boolean;       // keeps the FIRST recovery_kicked_at
commitToolVersion(row: ToolVersionRow, verified: Record<string, unknown>): void; // the row and the `verified` phase in one transaction (codex 2)
releaseUpgradeFence(run_id: string, now: string): boolean;
holdFencedTurn(run_id: string, fence_run_id: string, now: string): void;
listHeldTurns(): Array<{ run_id: string; held_at: string }>;
markHeldTurnDispatched(run_id: string, now: string): boolean;
recordUpgradeEvidence(i: { run_id: string; tool: ToolName; check: string; stderr_tail: string; now: string }): string;
appendUpgradeEvent(type: "tool_check" | "upgrade_phase", correlation_id: string, payload: Record<string, unknown>): void;
listUpgradeEvents(type: "tool_check" | "upgrade_phase", correlation_id?: string): Array<{ occurred_at: string; payload: Record<string, unknown> }>;
incidentsOpenedBetween(kinds: readonly string[], from: string, to: string): IncidentRow[];
llmAttemptCounts(providers: readonly string[], from: string, to: string): { attempts: number; errors: number };
recordMutedIncident(incident_id: string, fence_run_id: string): void;
listMutedIncidents(fence_run_id: string): Array<{ incident_id: string; announced_at: string | null }>;
markMutedAnnounced(incident_id: string, now: string): void;
getUpgradeBudget(tool: ToolName): { check_ms: number; fence_ms: number } | null;
setUpgradeBudget(tool: ToolName, check_ms: number, fence_ms: number, now: string): void;
getUpgradeEvidence(evidence_id: string): string | null;
getIncident(incident_id: string): IncidentRow | undefined;   // exists (run-store.ts:6215); listed because fence.ts uses it

// src/upgrade/spawn-seam.ts (Task 6)
export type SeamTool = "omp" | "agy" | "codex";
export function installFenceProbe(probe: (() => boolean) | null, stop?: AbortSignal): void;
export function spawnSeam(tool: SeamTool, bin: string, signal?: AbortSignal): Promise<SpawnTicket>;
export function spawnSeamSync(tool: SeamTool, bin: string): SpawnTicket;
export function recordSpawn(tool: SeamTool, bin: string, file?: string): void;
export const FENCE_POLL_MS = 1_000;

// src/upgrade/checks.ts (Task 7)
export type CheckName = "omp_natives" | "omp_vault_schema" | "omp_probe" | "omp_smoke" | "omp_credential_rig"
  | "agy_lane_gate" | "codex_writer" | "claude_integrity";
export interface CheckRun { name: CheckName; verdict: Verdict; exit: number | null; ms: number; laneFault: boolean; evidence_id: string | null; binding: string[] }
export function verdictOf(name: CheckName, exit: number | null): { verdict: Verdict; laneFault: boolean };
export function runChecks(tool: ToolName, cand: Candidate, d: CheckDeps): Promise<CheckResult>; // { verdict, runs, attempts, laneFault }
export function aggregate(tool: ToolName, runs: readonly CheckRun[]): Verdict;
// (full CheckDeps / ScriptCheck / InProcessCheck in Task 7's Interfaces block)

// src/upgrade/fence.ts (Task 9)
export function fenceAdmitting(row: UpgradeFenceRow | null): boolean;      // requested | held | recovering
export function fenceBlocksSpawns(row: UpgradeFenceRow | null): boolean;   // held | recovering, every phase (Rev 2: no exemption)
export function fenceStep(d: FenceDaemonDeps): Promise<FenceStepResult>;
export function fenceBoot(d: FenceDaemonDeps): Promise<void>;
// src/upgrade/admission.ts (Task 9)
export function admitOrHold(store: RunStore, run_id: string, now: string): "dispatch" | "held";
export const UPGRADE_HELD_ACK_TEXT: string;

// src/upgrade/journal.ts, recovery.ts (Task 10)
export function writePhase(store: RunStore, e: PhaseEntry): void;
export function runPhases(store: RunStore, run_id: string): PhaseEntry[];
export function lastPhase(store: RunStore, run_id: string): PhaseEntry | null;
export function openRuns(store: RunStore): PhaseEntry[];
export function recoveryAction(phases: readonly PhaseEntry[]): "release" | "restore_then_release";
export function recover(d: RecoveryDeps): Promise<RecoveryResult>;

// src/upgrade/launchd.ts, verify.ts, promote.ts, restore.ts (Task 11)
export interface LaunchdDriver { bootout(label: string): Promise<void>; bootstrap(label: string): Promise<void>;
  kickstart(label: string, kill: boolean): Promise<void>; pidOf(label: string): Promise<number | null> }
export function verifyConsumer(label: string, want: Identity, before: number | null, d: VerifyDeps): Promise<ConsumerCheck>;
export function promote(tool: ToolName, cand: Candidate, d: PromoteDeps, changedBy?: ChangedBy): Promise<PromoteResult>;
export function restore(tool: ToolName, run: readonly PhaseEntry[], reason: string, d: PromoteDeps, target?: Rollback | null): Promise<RestoreResult>;

// src/upgrade/watch.ts (Task 12), lane.ts (Task 13), adopt.ts / measure.ts (Task 15)
export function watchTick(d: WatchDeps): Promise<WatchOutcome[]>;
export function pendingWatchRestores(store: RunStore): ToolName[];
export function runLane(d: LaneDeps): Promise<LaneResult>;
export function adoptTool(tool: ToolName, run_id: string, d: LaneDeps): Promise<ToolOutcome>;
export function measureRun(d: LaneDeps, run_id: string): Promise<MeasureResult>;
```

---

### Task 1: Branch, types, exec seam, paths, version parsers

**Files:**
- Create: `src/upgrade/types.ts`, `src/upgrade/exec.ts`, `src/upgrade/paths.ts`, `src/upgrade/versions.ts`
- Modify: `tests/helpers/setup-no-real-omp.ts` (pin `HOUGE_UPGRADE_ROOT` to the test data dir, guard the real dir),
  `docs/reference/configuration.md` (new section "Upgrade lane (ADR 0036)" with the `HOUGE_UPGRADE_ROOT` row)
- Test: `tests/upgrade/versions.test.ts`, `tests/upgrade/paths.test.ts`, `tests/upgrade/exec.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `types.ts`, `Exec`/`defaultExec`, `upgradeRoot`/`artifactsDir`/`scratchDir`, `parseToolVersion`,
  `sha256File` exactly as in the signature ledger.

- [ ] **Step 1: Branch.** `git worktree add .worktrees/upgrade-lane-a -b upgrade-lane-a main && cd .worktrees/upgrade-lane-a && npm ci && npm run build && npm test` → green baseline; record the count.

- [ ] **Step 2: Failing tests.** Fixtures are the exact strings task 0 recorded (`2026-12-09-upgrade-lane-task0.md` §1a, §1b, §7).

```ts
// tests/upgrade/versions.test.ts
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseToolVersion, sha256File } from "../../src/upgrade/versions.js";

describe("parseToolVersion (the identity's version leg: a wrong parse records a version Houge never ran)", () => {
  it("reads each tool's --version as task 0 captured it", () => {
    expect(parseToolVersion("omp", "omp/19.4.9\n")).toBe("19.4.9");
    expect(parseToolVersion("codex", "codex-cli 0.175.0\n")).toBe("0.175.0");
    expect(parseToolVersion("claude_code", "2.1.337 (Claude Code)\n")).toBe("2.1.337");
    expect(parseToolVersion("agy", "1.5.27\n")).toBe("1.5.27");
  });
  it("returns null on output with no version, so a silent binary is never recorded as good", () => {
    expect(parseToolVersion("omp", "")).toBeNull();
    expect(parseToolVersion("codex", "error: unknown option\n")).toBeNull();
    expect(parseToolVersion("claude_code", "Claude Code\n")).toBeNull();
  });
  it("does not take another tool's version shape (omp output under codex is not a codex version)", () => {
    expect(parseToolVersion("codex", "omp/19.4.9")).toBeNull();
  });
});

describe("sha256File", () => {
  it("hashes the bytes, so a copied artifact is compared by content, not by name", async () => {
    const d = mkdtempSync(join(tmpdir(), "houge-sha-"));
    writeFileSync(join(d, "a"), "apple");
    expect(await sha256File(join(d, "a"))).toBe("3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b");
  });
});
```

```ts
// tests/upgrade/paths.test.ts
import { describe, expect, it } from "vitest";
import { artifactsDir, scratchDir, upgradeRoot } from "../../src/upgrade/paths.js";

describe("upgradeRoot (where 400 MB good artifacts live; a wrong root fills the repo or a sandbox-denied dir)", () => {
  it("defaults to ~/Library/Application Support/houge, the spec §3.5 path", () => {
    expect(upgradeRoot({}, "/Users/p")).toBe("/Users/p/Library/Application Support/houge");
    expect(artifactsDir("/r")).toBe("/r/artifacts");
    expect(scratchDir("/r")).toBe("/r/upgrade-scratch");
  });
  it("takes an absolute HOUGE_UPGRADE_ROOT and refuses a relative one (a cwd-relative root would land in the repo)", () => {
    expect(upgradeRoot({ HOUGE_UPGRADE_ROOT: "/tmp/x" }, "/Users/p")).toBe("/tmp/x");
    expect(() => upgradeRoot({ HOUGE_UPGRADE_ROOT: "rel/x" }, "/Users/p")).toThrow(/absolute/);
  });
});
```

```ts
// tests/upgrade/exec.test.ts
import { describe, expect, it } from "vitest";
import { defaultExec } from "../../src/upgrade/exec.js";

describe("defaultExec never rejects (the lane must read an exit code, not catch a throw)", () => {
  const node = process.execPath;
  it("returns the exit code and both streams", async () => {
    const r = await defaultExec(node, ["-e", "process.stdout.write('o');process.stderr.write('e');process.exit(3)"]);
    expect(r).toMatchObject({ code: 3, stdout: "o", stderr: "e", timedOut: false });
  });
  it("kills on timeout and says so", async () => {
    const r = await defaultExec(node, ["-e", "setTimeout(()=>{},10000)"], { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
  });
  it("a missing binary is code null, not a throw", async () => {
    const r = await defaultExec("/nonexistent/houge-bin", []);
    expect(r.code).toBeNull();
  });
});
```

- [ ] **Step 3: Run, expect FAIL** (`Cannot find module '../../src/upgrade/versions.js'`): `npx vitest run tests/upgrade`.

- [ ] **Step 4: Implement.**

```ts
// src/upgrade/types.ts — exactly the types.ts block of the plan's signature ledger, plus:
/** The launchd labels a tool's long-running consumers run under (spec §2). Only omp has any. */
export const LABELS = { vault: "com.houge.omp-vault", gateway: "com.houge.omp-gateway", daemon: "com.houge.daemon", lane: "com.houge.upgrade" } as const;
```

```ts
// src/upgrade/exec.ts
import { execFile } from "node:child_process";

export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export interface ExecOpts { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; maxBytes?: number }
export type Exec = (file: string, args: readonly string[], opts?: ExecOpts) => Promise<ExecResult>;

/** execFile that always resolves: the lane maps exit codes to verdicts (spec §4.6), so a throw would lose the code. */
export const defaultExec: Exec = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(file, [...args], {
      cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 0, maxBuffer: opts.maxBytes ?? 16 * 1024 * 1024, killSignal: "SIGKILL"
    }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      const code = e === null ? 0 : typeof e.code === "number" ? e.code : null;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), timedOut: e?.killed === true && (opts.timeoutMs ?? 0) > 0 });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(opts.input ?? "");
  });
```

```ts
// src/upgrade/paths.ts
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Spec §3.5: kept artifacts live under ~/Library/Application Support/houge; HOUGE_UPGRADE_ROOT moves the whole tree (tests, rigs). */
export function upgradeRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const v = env.HOUGE_UPGRADE_ROOT?.trim();
  if (!v) return join(home, "Library", "Application Support", "houge");
  if (!isAbsolute(v)) throw new Error("HOUGE_UPGRADE_ROOT must be an absolute path");
  return v;
}
export const artifactsDir = (root: string): string => join(root, "artifacts");
/** Candidates are fetched here, never at a production path (spec §3.1); outside the daemon temp root, which the planner sandbox denies (protected-paths.ts:52). */
export const scratchDir = (root: string): string => join(root, "upgrade-scratch");
```

```ts
// src/upgrade/versions.ts
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { ToolName } from "./types.js";

/** Each tool's own --version shape (task 0 §1a, §1b, §7). The first match only; anything else is no version. */
const VERSION_RE: Record<ToolName, RegExp> = {
  omp: /\bomp\/(\d+\.\d+\.\d+)\b/,
  codex: /\bcodex-cli (\d+\.\d+\.\d+)\b/,
  "claude_code": /^(\d+\.\d+\.\d+) \(Claude Code\)/m,
  agy: /\b(\d+\.\d+\.\d+)\b/ // unanchored like VERSION_TOKEN (agy-selftest.ts:32): task 0 recorded the version, not agy's raw --version text
};

export function parseToolVersion(tool: ToolName, out: string): string | null {
  return VERSION_RE[tool].exec(out)?.[1] ?? null;
}

/** Streamed: the binaries are 270-430 MB. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path).on("error", reject).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex")));
  });
}
```

- [ ] **Step 5: Test pin and guard.** In `tests/helpers/setup-no-real-omp.ts`, beside the grow-dir lines:

```ts
// The upgrade lane's artifacts and candidates (spec §3.5): never the developer's real ~/Library/Application Support/houge.
const savedUpgradeRoot = process.env.HOUGE_UPGRADE_ROOT;
process.env.HOUGE_UPGRADE_ROOT = join(dataDir, "upgrade-root");
const realArtifacts = join(homedir(), "Library", "Application Support", "houge", "artifacts");
const realArtifactsExisted = existsSync(realArtifacts);
```
and in the existing `afterAll`: restore `HOUGE_UPGRADE_ROOT`, and throw `"a test created the real upgrade artifacts dir: every path must go through upgradeRoot()"` when `!realArtifactsExisted && existsSync(realArtifacts)`.

- [ ] **Step 6: Config doc.** Add to `docs/reference/configuration.md` after the "Kill switch + disarm posture" section:

```md
## Upgrade lane (ADR 0036)

| Variable | Default | Purpose |
|---|---|---|
| `HOUGE_UPGRADE_ROOT` | `~/Library/Application Support/houge` | Where the lane keeps good artifacts (`artifacts/<tool>/<version>-<sha256[:12]>`) and fetches candidates (`upgrade-scratch/`). Absolute only. Plan about 1.5 GB: omp 300 MB, agy 280 MB, codex 380 MB, Claude Code 414 MB, two versions each during a watch. |
```

- [ ] **Step 7: Run** `npx vitest run tests/upgrade tests/docs tests/adr` → PASS; `npm run typecheck`.
- [ ] **Step 8: Commit.** `git add src/upgrade/types.ts src/upgrade/exec.ts src/upgrade/paths.ts src/upgrade/versions.ts tests/upgrade/versions.test.ts tests/upgrade/paths.test.ts tests/upgrade/exec.test.ts tests/helpers/setup-no-real-omp.ts docs/reference/configuration.md && git commit -m "feat(upgrade): types, exec seam, upgrade root and version parsers"`

### Task 2: Store — tables, migration, ledger events, held-turn exclusions

**Files:**
- Modify: `src/run/run-store.ts` (DDL constant `UPGRADE_LANE_DDL`, `applyUpgradeLaneMigration()` called after
  `applyGrowZoneMigration()` in `migrate()` ~`run-store.ts:9192`; the store methods of the ledger; `listQueuedTurnRunsBefore`
  `run-store.ts:2771` and `findStuckRuns` `run-store.ts:6356` exclude undispatched held turns), `src/run/run-ledger.ts`
  (`LedgerEventType` union `run-ledger.ts:11` gains `"tool_check" | "upgrade_phase"`, and the required-payload map that
  closes at `run-ledger.ts:375` (`satisfies Record<LedgerEventType, readonly string[]>`, so it must list every type) gains
  `tool_check: ["tool", "check", "verdict", "kind"]` and `upgrade_phase: ["run_id", "tool", "phase"]`)
- Test: `tests/run/upgrade-lane-store.test.ts`

**Interfaces:**
- Consumes: `types.ts` (Task 1).
- Produces: every RunStore method in the signature ledger.

- [ ] **Step 1: Failing tests.**

```ts
// tests/run/upgrade-lane-store.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { createQueuedTurnRun } from "../helpers/runs.js";

const T0 = "2026-12-13T16:00:00.000Z";
const row = (over: Record<string, unknown> = {}) => ({ tool: "omp" as const, version: "19.4.8", sha256: "a".repeat(64), good_artifact: "/r/a", previous_version: null,
  previous_sha256: null, previous_artifact: null, changed_at: T0, changed_by: "adopt" as const, last_check_at: null, last_verdict: null, inconclusive_weeks: 0, ...over });

describe("tool_versions (spec §3.4: what Houge believes each tool is; drift is measured against it)", () => {
  it("round-trips a row and replaces it on upsert", () => {
    const s = RunStore.openInMemory();
    s.upsertToolVersion(row());
    s.upsertToolVersion(row({ version: "19.4.9", changed_by: "lane", previous_version: "19.4.8", previous_sha256: "a".repeat(64), previous_artifact: "/r/a" }));
    expect(s.getToolVersion("omp")).toMatchObject({ version: "19.4.9", previous_version: "19.4.8", changed_by: "lane" });
    expect(s.listToolVersions()).toHaveLength(1);
  });
  it("refuses an unknown changed_by (the CHECK is the closed set)", () => {
    const s = RunStore.openInMemory();
    expect(() => s.upsertToolVersion(row({ changed_by: "paco" as never }))).toThrow();
  });
});

describe("upgrade_fence (spec §5.2: one row; the lane requests, the daemon acquires, only a verified state releases)", () => {
  it("one request at a time: a second request while one is live is refused", () => {
    const s = RunStore.openInMemory();
    expect(s.requestUpgradeFence({ run_id: "u1", lane_pid: 10, budget_ms: 60_000, acquire_ms: 600_000, now: T0 })).toBe(true);
    expect(s.requestUpgradeFence({ run_id: "u2", lane_pid: 11, budget_ms: 60_000, acquire_ms: 600_000, now: T0 })).toBe(false);
  });
  it("acquire only from requested and only for that run; release only for that run", () => {
    const s = RunStore.openInMemory();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 10, budget_ms: 60_000, acquire_ms: 600_000, now: T0 });
    expect(s.acquireUpgradeFence("u2", T0, T0)).toBe(false);
    expect(s.acquireUpgradeFence("u1", T0, "2026-12-13T16:01:00.000Z")).toBe(true);
    expect(s.acquireUpgradeFence("u1", T0, T0)).toBe(false);
    expect(s.releaseUpgradeFence("u2", T0)).toBe(false);
    expect(s.releaseUpgradeFence("u1", T0)).toBe(true);
    expect(s.getUpgradeFence()).toMatchObject({ state: "released" });
    expect(s.requestUpgradeFence({ run_id: "u3", lane_pid: 12, budget_ms: 1, acquire_ms: 600_000, now: T0 })).toBe(true); // a released row is replaced
  });
});

describe("fence ownership and the version commit (Rev 2: Fable B3/B4, codex 2, codex 5)", () => {
  it("a request carries a durable acquisition deadline", () => {
    const s = RunStore.openInMemory();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 10, budget_ms: 60_000, acquire_ms: 600_000, now: T0 });
    expect(s.getUpgradeFence()?.acquire_deadline_at).toBe("2026-12-13T16:10:00.000Z");
  });
  it("recovery claims the fence (lane_pid becomes its own) and the first recovery_kicked_at is kept", () => {
    const s = RunStore.openInMemory();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 10, budget_ms: 1, acquire_ms: 600_000, now: T0 }); s.acquireUpgradeFence("u1", T0, T0);
    s.markUpgradeFenceRecovering("u1", T0); s.markUpgradeFenceRecovering("u1", "2026-12-13T17:00:00.000Z");
    expect(s.claimUpgradeFence("u1", 500)).toBe(true);
    expect(s.getUpgradeFence()).toMatchObject({ lane_pid: 500, recovery_kicked_at: T0 });
    expect(s.claimUpgradeFence("u2", 501)).toBe(false);
  });
  it("commitToolVersion writes the row and the verified phase together, or neither", () => {
    const s = RunStore.openInMemory();
    s.commitToolVersion(row({ version: "19.4.9", changed_by: "lane" }), { run_id: "u1:omp", tool: "omp", phase: "verified" });
    expect(s.getToolVersion("omp")?.version).toBe("19.4.9");
    expect(s.listUpgradeEvents("upgrade_phase", "u1:omp").map((e) => e.payload.phase)).toEqual(["verified"]);
    const before = s.listUpgradeEvents("upgrade_phase").length;
    expect(() => s.commitToolVersion(row({ version: "20.0.0", changed_by: "paco" as never }), { run_id: "u2:omp", tool: "omp", phase: "verified" })).toThrow();
    expect(s.getToolVersion("omp")?.version).toBe("19.4.9");
    expect(s.listUpgradeEvents("upgrade_phase")).toHaveLength(before);
  });
});

describe("held turns (spec §5.2: recorded, not dispatched, replayed once in arrival order)", () => {
  it("lists undispatched held turns oldest first and marks each dispatched once", () => {
    const s = RunStore.openInMemory();
    s.holdFencedTurn("run_b", "u1", "2026-12-13T16:00:02.000Z");
    s.holdFencedTurn("run_a", "u1", "2026-12-13T16:00:01.000Z");
    s.holdFencedTurn("run_a", "u1", "2026-12-13T16:00:09.000Z"); // a redelivery: still one row, first arrival kept
    expect(s.listHeldTurns().map((h) => h.run_id)).toEqual(["run_a", "run_b"]);
    expect(s.markHeldTurnDispatched("run_a", T0)).toBe(true);
    expect(s.markHeldTurnDispatched("run_a", T0)).toBe(false);
    expect(s.listHeldTurns().map((h) => h.run_id)).toEqual(["run_b"]);
  });
  it("a held turn is not stranded at boot and not a stuck run (the daemon's own kickstart in §5.1 must not fail it)", () => {
    const s = RunStore.openInMemory();
    const run_id = createQueuedTurnRun(s); // created now
    const later = new Date(Date.now() + 3_600_000).toISOString();
    s.holdFencedTurn(run_id, "u1", later);
    expect(s.listQueuedTurnRunsBefore(later)).not.toContain(run_id);
    expect(s.findStuckRuns(later, later).map((r) => r.subject)).not.toContain(run_id);
    s.markHeldTurnDispatched(run_id, later);
    expect(s.listQueuedTurnRunsBefore(later)).toContain(run_id); // dispatched and still queued: the normal rules apply again
  });
});

describe("evidence and ledger", () => {
  it("bounds and redacts the stderr tail; the tool_check row carries only its id", () => {
    const s = RunStore.openInMemory({ redact: (t) => t.split("sk-secret").join("[redacted]"), decisionRecorder: () => ({ record: () => null }) }); // StoreOptions pairs them (run-store.ts:1564)
    const id = s.recordUpgradeEvidence({ run_id: "u1", tool: "omp", check: "omp_smoke", stderr_tail: "x".repeat(9000) + "sk-secret", now: T0 });
    s.appendUpgradeEvent("tool_check", "u1", { tool: "omp", check: "omp_smoke", verdict: "fail", kind: "candidate", evidence_id: id }); // `kind` is a required field (run-ledger.ts:375)
    const ev = s.listUpgradeEvents("tool_check", "u1");
    expect(ev[0]!.payload).toMatchObject({ evidence_id: id });
    expect(JSON.stringify(ev[0]!.payload)).not.toContain("xxxx");
    const tail = s.getUpgradeEvidence(id)!;
    expect(tail.length).toBeLessThanOrEqual(4096);
    expect(tail).toContain("[redacted]");
  });
  it("counts llm attempts and errors per provider set in a window (the 24 h watch's rate, spec §5.5)", () => {
    const s = RunStore.openInMemory();
    const sink = s.llmAuditSink({ correlation_id: "c", role: "probe" });
    for (const outcome of ["ok", "error", "error"]) sink.record({ provider: "agy-cli", model: "m", outcome, latency_ms: 1, ...(outcome === "error" ? { error_kind: "timeout" } : {}) } as never);
    expect(s.llmAttemptCounts(["agy-cli"], "2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")).toEqual({ attempts: 3, errors: 2 });
  });
});
```

(`getUpgradeEvidence(id): string | null` is a read used only by `/upgrade status` and tests; add it to the store with the rest.)

- [ ] **Step 2: Run, expect FAIL** (`s.upsertToolVersion is not a function`): `npx vitest run tests/run/upgrade-lane-store.test.ts`.

- [ ] **Step 3: Implement.** The DDL (additive, guarded by `IF NOT EXISTS`, like `applyGrowZoneMigration` `run-store.ts:9196`):

```ts
const UPGRADE_LANE_DDL = `
  CREATE TABLE IF NOT EXISTS tool_versions (
    tool TEXT PRIMARY KEY CHECK (tool IN ('omp','agy','codex','claude_code')), version TEXT NOT NULL, sha256 TEXT NOT NULL,
    good_artifact TEXT, previous_version TEXT, previous_sha256 TEXT, previous_artifact TEXT, changed_at TEXT NOT NULL,
    changed_by TEXT NOT NULL CHECK (changed_by IN ('adopt','lane','drift','restore')), last_check_at TEXT,
    last_verdict TEXT CHECK (last_verdict IS NULL OR last_verdict IN ('pass','fail','inconclusive')), inconclusive_weeks INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS upgrade_fence (
    id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, lane_pid INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('requested','held','recovering','released')), phase TEXT NOT NULL,
    requested_at TEXT NOT NULL, acquire_deadline_at TEXT NOT NULL, acquired_at TEXT, deadline_at TEXT, budget_ms INTEGER NOT NULL,
    released_at TEXT, recovery_kicked_at TEXT);
  CREATE TABLE IF NOT EXISTS upgrade_held_turns (run_id TEXT PRIMARY KEY, fence_run_id TEXT NOT NULL, held_at TEXT NOT NULL, dispatched_at TEXT);
  CREATE TABLE IF NOT EXISTS upgrade_evidence (evidence_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, check_name TEXT NOT NULL,
    stderr_tail TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS upgrade_muted (incident_id TEXT PRIMARY KEY, fence_run_id TEXT NOT NULL, announced_at TEXT);
  CREATE TABLE IF NOT EXISTS upgrade_budgets (tool TEXT PRIMARY KEY, check_ms INTEGER NOT NULL, fence_ms INTEGER NOT NULL, measured_at TEXT NOT NULL);`;

private applyUpgradeLaneMigration(): void {
  const version = "2026-12-09-upgrade-lane";
  this.inTransaction(() => {
    const applied = this.db.prepare(`SELECT version FROM schema_migrations WHERE version = ?`).get<{ version: string }>(version);
    this.db.exec(UPGRADE_LANE_DDL);
    if (!applied) this.db.prepare(`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`).run(version, new Date().toISOString());
  });
}
```

The fence methods (each one UPDATE with a state guard, so two writers cannot both win):

```ts
requestUpgradeFence(i: { run_id: string; lane_pid: number; budget_ms: number; acquire_ms: number; now: string }): boolean {
  const acquireBy = new Date(Date.parse(i.now) + i.acquire_ms).toISOString();
  const r = this.db.prepare(`
    INSERT INTO upgrade_fence (id, run_id, lane_pid, state, phase, requested_at, acquire_deadline_at, budget_ms) VALUES (1, ?, ?, 'requested', 'requested', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, lane_pid = excluded.lane_pid, state = 'requested', phase = 'requested',
      requested_at = excluded.requested_at, acquire_deadline_at = excluded.acquire_deadline_at, acquired_at = NULL, deadline_at = NULL,
      budget_ms = excluded.budget_ms, released_at = NULL, recovery_kicked_at = NULL
    WHERE upgrade_fence.state = 'released'`).run(i.run_id, i.lane_pid, i.now, acquireBy, i.budget_ms);
  return r.changes === 1;
}
getUpgradeFence(): UpgradeFenceRow | null {
  return this.db.prepare(`SELECT run_id, lane_pid, state, phase, requested_at, acquire_deadline_at, acquired_at, deadline_at, budget_ms, released_at, recovery_kicked_at
    FROM upgrade_fence WHERE id = 1`).get<UpgradeFenceRow>() ?? null;
}
claimUpgradeFence(run_id: string, lane_pid: number): boolean {
  return this.db.prepare(`UPDATE upgrade_fence SET lane_pid = ? WHERE id = 1 AND run_id = ? AND state IN ('requested','held','recovering')`).run(lane_pid, run_id).changes === 1;
}
commitToolVersion(row: ToolVersionRow, verified: Record<string, unknown>): void {
  this.inTransaction(() => {
    this.upsertToolVersion(row);
    this.appendUpgradeEvent("upgrade_phase", String(verified.run_id), { ...verified, at: row.changed_at });
  });
}
acquireUpgradeFence(run_id: string, now: string, deadline_at: string): boolean {
  return this.db.prepare(`UPDATE upgrade_fence SET state = 'held', phase = 'fenced', acquired_at = ?, deadline_at = ? WHERE id = 1 AND run_id = ? AND state = 'requested'`)
    .run(now, deadline_at, run_id).changes === 1;
}
setUpgradeFencePhase(run_id: string, phase: string): boolean {
  return this.db.prepare(`UPDATE upgrade_fence SET phase = ? WHERE id = 1 AND run_id = ? AND state IN ('held','recovering')`).run(phase, run_id).changes === 1;
}
markUpgradeFenceRecovering(run_id: string, now: string): boolean { // the FIRST kick time is kept (Fable B4): the grace runs from it
  return this.db.prepare(`UPDATE upgrade_fence SET state = 'recovering', recovery_kicked_at = COALESCE(recovery_kicked_at, ?) WHERE id = 1 AND run_id = ? AND state IN ('requested','held','recovering')`).run(now, run_id).changes === 1;
}
releaseUpgradeFence(run_id: string, now: string): boolean {
  return this.db.prepare(`UPDATE upgrade_fence SET state = 'released', phase = 'released', released_at = ? WHERE id = 1 AND run_id = ? AND state <> 'released'`).run(now, run_id).changes === 1;
}
```

Held turns: `holdFencedTurn` = `INSERT OR IGNORE INTO upgrade_held_turns (run_id, fence_run_id, held_at) VALUES (?, ?, ?)`;
`listHeldTurns` = `SELECT run_id, held_at FROM upgrade_held_turns WHERE dispatched_at IS NULL ORDER BY held_at ASC, run_id ASC`;
`markHeldTurnDispatched` = `UPDATE … SET dispatched_at = ? WHERE run_id = ? AND dispatched_at IS NULL` → `changes === 1`.
The two exclusions (append to each WHERE):

```sql
-- listQueuedTurnRunsBefore (run-store.ts:2773) and the queued-turn arm of findStuckRuns (run-store.ts:6368):
AND run_id NOT IN (SELECT run_id FROM upgrade_held_turns WHERE dispatched_at IS NULL)
```

Evidence: `recordUpgradeEvidence` stores `this.redact(tail).slice(-4096)` under `ev_<uuid>` and returns the id. Ledger:
`appendUpgradeEvent(type, correlation_id, payload)` = `this.appendLedgerEvent(createLedgerEvent({ correlation_id, event_type: type, actor: "system", sequence: this.nextLedgerSequence(), payload }))`.
`listToolVersions` orders by `tool`. `listUpgradeEvents` reads `ledger_events` by `event_type` (and `correlation_id` when given), oldest first, parsing `payload_json`.
`incidentsOpenedBetween(kinds, from, to)` = `SELECT * FROM incidents WHERE kind IN (…) AND first_seen_at >= ? AND first_seen_at < ?` (resolved rows included, spec §5.5).
`llmAttemptCounts` copies the filters of `findFailingLlmLegs` (`run-store.ts:6584`: no `shutdown`, no `classify_replay%`,
no `agy_selftest:%`) and adds `json_extract(payload_json,'$.provider') IN (…)` and the window. Muted and budget methods
are plain inserts/selects on their tables (`recordMutedIncident` = `INSERT OR IGNORE`).

- [ ] **Step 4: Run** `npx vitest run tests/run tests/adr` → PASS (the existing stuck-run and boot tests stay green: the exclusion only removes held rows).
- [ ] **Step 5: Commit.** `git add src/run/run-store.ts src/run/run-ledger.ts tests/run/upgrade-lane-store.test.ts && git commit -m "feat(upgrade): store tables, fence row, held turns and evidence"`

### Task 3: Kept good artifacts, atomic install, npm layouts and the Claude Code maintenance rule

**Files:**
- Create: `src/upgrade/artifacts.ts`, `src/upgrade/tools/npm-layout.ts`, `src/upgrade/tools/codex.ts`,
  `src/upgrade/tools/claude-code.ts`
- Modify: `tests/adr/conformance.ts` (`CLAUDE_MODEL_NAME_FILES` gains a maintenance entry; a new
  `claudeMaintenanceProblems` check), `tests/adr/0032-omp-runtime.test.ts` (runs the new check)
- Test: `tests/upgrade/artifacts.test.ts`

**Interfaces:**
- Consumes: `sha256File`, `artifactsDir`, `types.ts` (Task 1).
- Produces:
  ```ts
  export interface KeptArtifact { path: string; sha256: string; version: string }
  export function keepArtifact(tool: ToolName, src: string, id: Identity, root: string, arch?: string): Promise<KeptArtifact>; // copies file or dir
  export function verifyArtifact(a: { path: string; sha256: string }, tool: ToolName, arch: string): Promise<boolean>;
  export function installFile(from: string, prod: string): Promise<void>;          // same-dir temp + rename
  export function installPackageDir(unit: string, prodUnit: string, fs?: InstallFs): Promise<void>; // rename-aside + rename-in; sweeps debris first
  export function sweepInstallDebris(prodUnit: string): string[];
  export function normaliseNpmUnit(prefix: string, pkg: string, platformPkg: string): string;
  export function pruneArtifacts(tool: ToolName, keep: readonly string[], root: string): string[];
  // tools/npm-layout.ts, tools/codex.ts, tools/claude-code.ts
  export interface NpmToolConfig { tool: "codex" | "claude_code"; pkg: string; platformPkg: (arch: string) => string; nativeRels: (arch: string) => readonly string[]; binName: string }
  export function nativeBinary(unit: string, cfg: NpmToolConfig, arch: string): string;
  export function launcherOf(unit: string, cfg: NpmToolConfig): string; // join(unit, package.json bin[cfg.binName])
  export const CODEX: NpmToolConfig; export const CLAUDE_CODE: NpmToolConfig;
  ```

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/artifacts.test.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installFile, installPackageDir, keepArtifact, normaliseNpmUnit, pruneArtifacts, verifyArtifact } from "../../src/upgrade/artifacts.js";
import { renameSync } from "node:fs";
import { sha256File } from "../../src/upgrade/versions.js";

const tmp = () => mkdtempSync(join(tmpdir(), "houge-art-"));
describe("kept artifacts (spec §3.5: the good binary is copied, checksummed; restore refuses on a mismatch)", () => {
  it("names the copy <tool>/<version>-<sha256[:12]> and verifies it", async () => {
    const d = tmp(); const src = join(d, "omp"); writeFileSync(src, "good");
    const sha = await sha256File(src);
    const a = await keepArtifact("omp", src, { version: "19.4.8", sha256: sha, size: 4 }, d);
    expect(a.path).toBe(join(d, "artifacts", "omp", `19.4.8-${sha.slice(0, 12)}`));
    expect(await verifyArtifact(a, "omp", "x64")).toBe(true);
  });
  it("a copy whose bytes changed fails verification (a restore never installs an unchecksummed artifact)", async () => {
    const d = tmp(); const src = join(d, "omp"); writeFileSync(src, "good");
    const a = await keepArtifact("omp", src, { version: "1.0.0", sha256: await sha256File(src), size: 4 }, d);
    writeFileSync(a.path, "evil");
    expect(await verifyArtifact(a, "omp", "x64")).toBe(false);
  });
  it("refuses to keep a source whose hash is not the identity it claims", async () => {
    const d = tmp(); const src = join(d, "omp"); writeFileSync(src, "good");
    await expect(keepArtifact("omp", src, { version: "1", sha256: "0".repeat(64), size: 4 }, d)).rejects.toThrow(/sha256/);
  });
});

describe("install (spec §3.1: an atomic replace at the production path)", () => {
  it("installFile replaces by rename in the same dir and leaves no temp file", async () => {
    const d = tmp(); const prod = join(d, "bin", "omp"); mkdirSync(join(d, "bin")); writeFileSync(prod, "old");
    const from = join(d, "cand"); writeFileSync(from, "new");
    await installFile(from, prod);
    expect(readFileSync(prod, "utf8")).toBe("new");
    expect(existsSync(from)).toBe(true); // the source (a candidate or a kept artifact) is copied, never moved
    expect(readdirNames(join(d, "bin"))).toEqual(["omp"]);
  });
  it("installPackageDir swaps the package dir and keeps the bin symlink target valid", async () => {
    const d = tmp(); const prod = join(d, "lib", "@openai", "codex"); mkdirSync(prod, { recursive: true }); writeFileSync(join(prod, "package.json"), '{"version":"1"}');
    const unit = join(d, "scratch", "codex"); mkdirSync(unit, { recursive: true }); writeFileSync(join(unit, "package.json"), '{"version":"2"}');
    await installPackageDir(unit, prod);
    expect(JSON.parse(readFileSync(join(prod, "package.json"), "utf8")).version).toBe("2");
    expect(readdirNames(join(d, "lib", "@openai"))).toEqual(["codex"]);
  });
  it.each([
    ["before the rename-aside", 0], ["after the rename-aside, before the rename-in (production absent)", 1]
  ])("a crash %s: reinstalling the good unit leaves exactly the good package and no debris (codex 1, both sides of every rename)", async (_w, crashAt) => {
    const d = tmp(); const parent = join(d, "lib", "@openai"); const prod = join(parent, "codex"); mkdirSync(prod, { recursive: true });
    writeFileSync(join(prod, "package.json"), '{"version":"1"}');
    const cand = join(d, "cand"); mkdirSync(cand); writeFileSync(join(cand, "package.json"), '{"version":"2"}');
    const good = join(d, "good"); mkdirSync(good); writeFileSync(join(good, "package.json"), '{"version":"1"}');
    // the process "dies" at rename number crashAt: that rename and every later one throw, so its own catch cannot repair anything
    let n = 0; let dead = false;
    const crashing = { rename: (a: string, b: string) => { if (dead || n++ === crashAt) { dead = true; throw new Error("SIGKILL"); } renameSync(a, b); } };
    await installPackageDir(cand, prod, crashing).catch(() => undefined);
    expect(existsSync(prod)).toBe(crashAt === 0);                       // crashAt 1: production is absent, debris beside it
    await installPackageDir(good, prod);                               // what restore() does
    expect(JSON.parse(readFileSync(join(prod, "package.json"), "utf8")).version).toBe("1");
    expect(readdirNames(parent)).toEqual(["codex"]);
  });
  it("normaliseNpmUnit nests the platform package inside the main one (the global layout, task 0 §1b lines 41-42)", () => {
    const d = tmp();
    mkdirSync(join(d, "node_modules", "@openai", "codex"), { recursive: true });
    mkdirSync(join(d, "node_modules", "@openai", "codex-darwin-x64", "vendor"), { recursive: true });
    const unit = normaliseNpmUnit(d, "@openai/codex", "@openai/codex-darwin-x64");
    expect(existsSync(join(unit, "node_modules", "@openai", "codex-darwin-x64", "vendor"))).toBe(true);
  });
  it("prune keeps what it is told and removes the rest of that tool's artifacts", async () => {
    const d = tmp(); const t = join(d, "artifacts", "omp"); mkdirSync(t, { recursive: true });
    for (const n of ["1-aaa", "2-bbb", "3-ccc"]) writeFileSync(join(t, n), n);
    expect(pruneArtifacts("omp", [join(t, "3-ccc"), join(t, "2-bbb")], d).sort()).toEqual([join(t, "1-aaa")]);
  });
});
import { readdirSync } from "node:fs";
const readdirNames = (p: string) => readdirSync(p).sort();
```

In `tests/adr/0032-omp-runtime.test.ts`:

```ts
it("the one file that names the Claude Code binary only maintains it: it never passes a prompt (ADR 0032 D7 as amended by ADR 0036)", () => {
  const f = (text: string) => claudeMaintenanceProblems([{ path: "src/upgrade/tools/claude-code.ts", text }]);
  expect(f('await exec(claudeBin, ["--version"]); await exec(claudeBin, ["--help"]); await exec("/usr/bin/pgrep", ["-x", "claude"]);')).toEqual([]);
  expect(f('await exec(claudeBin, ["-p", "hello"])')).toEqual(["src/upgrade/tools/claude-code.ts: claude argv outside --version/--help"]);
  expect(f('await exec(claudeBin, ["--print"])')).toHaveLength(1);
  expect(f('await exec(bin, ["--version"])')).toEqual(["src/upgrade/tools/claude-code.ts: exec of something other than claudeBin or a /usr/bin tool"]);
});
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/artifacts.ts
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { artifactsDir } from "./paths.js";
import { nativeBinary } from "./tools/npm-layout.js";
import { CLAUDE_CODE } from "./tools/claude-code.js";
import { CODEX } from "./tools/codex.js";
import type { Identity, ToolName } from "./types.js";
import { sha256File } from "./versions.js";

export interface KeptArtifact { path: string; sha256: string; version: string }
const isNpm = (t: ToolName): t is "codex" | "claude_code" => t === "codex" || t === "claude_code";
const hashOf = async (tool: ToolName, p: string, arch: string): Promise<string> =>
  sha256File(isNpm(tool) ? nativeBinary(p, tool === "codex" ? CODEX : CLAUDE_CODE, arch) : p);

/** Spec §3.5: a file (omp, agy) or the whole installed package dir (npm tools), named <version>-<sha256[:12]>; the copy is re-hashed. */
export async function keepArtifact(tool: ToolName, src: string, id: Identity, root: string, arch: string = process.arch): Promise<KeptArtifact> { // `string`, not NodeJS.Architecture: callers pass PromoteDeps.arch (Fable minor)
  const dir = join(artifactsDir(root), tool); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${id.version}-${id.sha256.slice(0, 12)}`);
  if (!existsSync(path)) {
    const tmp = `${path}.partial-${randomBytes(4).toString("hex")}`;
    if (isNpm(tool)) cpSync(src, tmp, { recursive: true, verbatimSymlinks: true }); else copyFileSync(src, tmp);
    renameSync(tmp, path);
  }
  if ((await hashOf(tool, path, arch)) !== id.sha256) { rmSync(path, { recursive: true, force: true }); throw new Error(`${tool}: kept copy sha256 differs from the identity`); }
  return { path, sha256: id.sha256, version: id.version };
}

export async function verifyArtifact(a: { path: string; sha256: string }, tool: ToolName, arch: string): Promise<boolean> {
  try { return (await hashOf(tool, a.path, arch)) === a.sha256; } catch { return false; }
}

/** Copy to a temp name beside the target, then rename over it: the production path is never half-written (omp's own updater does the same, task 0 §1a). */
export async function installFile(from: string, prod: string): Promise<void> {
  const tmp = join(dirname(prod), `.${basename(prod)}.houge-${randomBytes(4).toString("hex")}`);
  copyFileSync(from, tmp); chmodSync(tmp, 0o755);
  try { renameSync(tmp, prod); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/**
 * Node has no atomic directory swap (no RENAME_SWAP), so: copy the unit beside the target, rename the target aside, rename
 * the copy in, remove the old. The gap is two renames, under the fence; a crash between them leaves `.old-*` for recovery,
 * which reinstalls the good artifact (Task 10). The bin symlink (`/usr/local/bin/codex`) is never touched.
 */
export interface InstallFs { rename: (a: string, b: string) => void }
const realFs: InstallFs = { rename: renameSync };
export async function installPackageDir(unit: string, prodUnit: string, fs: InstallFs = realFs): Promise<void> {
  sweepInstallDebris(prodUnit); // a crash between the two renames leaves `.new-*`/`.old-*` beside it (recovery reinstalls through here)
  const tag = randomBytes(4).toString("hex");
  const fresh = join(dirname(prodUnit), `.${basename(prodUnit)}.new-${tag}`); const old = join(dirname(prodUnit), `.${basename(prodUnit)}.old-${tag}`);
  cpSync(unit, fresh, { recursive: true, verbatimSymlinks: true });
  if (existsSync(prodUnit)) fs.rename(prodUnit, old);
  try { fs.rename(fresh, prodUnit); } catch (e) { if (existsSync(old) && !existsSync(prodUnit)) fs.rename(old, prodUnit); rmSync(fresh, { recursive: true, force: true }); throw e; }
  rmSync(old, { recursive: true, force: true });
}

/** Removes `.<name>.new-*` and `.<name>.old-*` left by an install a crash cut short. */
export function sweepInstallDebris(prodUnit: string): string[] {
  const dir = dirname(prodUnit); const pre = [`.${basename(prodUnit)}.new-`, `.${basename(prodUnit)}.old-`];
  const out = (existsSync(dir) ? readdirSync(dir) : []).filter((n) => pre.some((p) => n.startsWith(p))).map((n) => join(dir, n));
  for (const p of out) rmSync(p, { recursive: true, force: true });
  return out;
}

/** Scratch `npm i --prefix` puts the platform package beside the main one; the global install nests it (task 0 §1b). */
export function normaliseNpmUnit(prefix: string, pkg: string, platformPkg: string): string {
  const unit = join(prefix, "node_modules", pkg);
  const nested = join(unit, "node_modules", platformPkg);
  const sibling = join(prefix, "node_modules", platformPkg);
  if (existsSync(sibling) && !existsSync(nested)) { mkdirSync(dirname(nested), { recursive: true }); renameSync(sibling, nested); }
  return unit;
}

export function pruneArtifacts(tool: ToolName, keep: readonly string[], root: string): string[] {
  const dir = join(artifactsDir(root), tool);
  const removed: string[] = [];
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    const p = join(dir, n);
    if (keep.includes(p)) continue;
    rmSync(p, { recursive: true, force: true }); removed.push(p);
  }
  return removed;
}
```

```ts
// src/upgrade/tools/npm-layout.ts
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ToolName } from "../types.js";

export interface NpmToolConfig { tool: Extract<ToolName, "codex" | "claude_code">; pkg: string; platformPkg: (arch: string) => string;
  /** Native binary candidates inside the installed package dir, newest layout first (task 0 §1b: Claude Code changed layout in 2.1.337). */
  nativeRels: (arch: string) => readonly string[]; binName: string }

export function nativeBinary(unit: string, cfg: NpmToolConfig, arch: string): string {
  for (const rel of cfg.nativeRels(arch)) { try { if (statSync(join(unit, rel)).isFile()) return join(unit, rel); } catch { /* next layout */ } }
  throw new Error(`${cfg.tool}: no native binary in a known layout`);
}

/** The launcher from the package's own `bin` map (a string or an object), relative to the package dir. */
export function launcherOf(unit: string, cfg: NpmToolConfig): string {
  const bin = (JSON.parse(readFileSync(join(unit, "package.json"), "utf8")) as { bin?: string | Record<string, string> }).bin;
  const rel = typeof bin === "string" ? bin : bin?.[cfg.binName];
  if (typeof rel !== "string") throw new Error(`${cfg.tool}: package.json has no bin ${cfg.binName}`);
  return join(unit, rel);
}
```

```ts
// src/upgrade/tools/codex.ts
import type { NpmToolConfig } from "./npm-layout.js";
/** Task 0 §1b: the launcher is bin/codex.js; the native binary sits in the nested platform package. */
export const CODEX: NpmToolConfig = {
  tool: "codex", pkg: "@openai/codex", platformPkg: (arch) => `@openai/codex-darwin-${arch}`,
  nativeRels: (arch) => [`node_modules/@openai/codex-darwin-${arch}/vendor/${arch === "x64" ? "x86_64" : "aarch64"}-apple-darwin/bin/codex`],
  binName: "codex"
};
```

```ts
// src/upgrade/tools/claude-code.ts
// ADR 0032 D7 as amended by ADR 0036: Houge maintains this binary and never runs it as a model. The only argv this file
// ever passes is --version and --help (tests/adr/0032-omp-runtime.test.ts, claudeMaintenanceProblems).
import type { NpmToolConfig } from "./npm-layout.js";

export const CLAUDE_CODE: NpmToolConfig = {
  tool: "claude_code", pkg: "@anthropic-ai/claude-code", platformPkg: (arch) => `@anthropic-ai/claude-code-darwin-${arch}`,
  nativeRels: (arch) => [`node_modules/@anthropic-ai/claude-code-darwin-${arch}/claude`, "bin/claude.exe"],
  binName: "claude" // the launcher is package.json `bin[binName]` (never guessed: task 0 saw cli-wrapper.cjs and bin/claude.exe in two layouts)
};
```
(`claudeIntegrity` and `claudeRunning` are added to this file in Task 7.)

- [ ] **Step 3b: D7 conformance.** In `tests/adr/conformance.ts` add `"src/upgrade/tools/claude-code.ts": "ADR 0036 / D7 amended: the
  maintained binary's package name; argv limited by claudeMaintenanceProblems"` to `CLAUDE_MODEL_NAME_FILES`, and:

```ts
/**
 * ADR 0032 D7 as amended by ADR 0036: in the maintenance file every exec targets either `claudeBin` with exactly
 * ["--version"] or ["--help"], or a /usr/bin tool (codesign, pgrep). Any other target or argv is a problem.
 */
export function claudeMaintenanceProblems(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files.flatMap((f) => {
    const out: string[] = [];
    for (const m of f.text.matchAll(/\bexec\(\s*([^,]+?)\s*,\s*\[([^\]]*)\]/g)) {
      const target = m[1]!.trim(); const argv = [...m[2]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
      if (target === "claudeBin") { if (!(argv.length === 1 && (argv[0] === "--version" || argv[0] === "--help"))) out.push(`${f.path}: claude argv outside --version/--help`); }
      else if (!/^"\/usr\/bin\/[a-z]+"$/.test(target)) out.push(`${f.path}: exec of something other than claudeBin or a /usr/bin tool`);
    }
    return out;
  });
}
```
and in `tests/adr/0032-omp-runtime.test.ts` run it over the real file (`readFileSync("src/upgrade/tools/claude-code.ts")`)
besides the unit cases of Step 1.

- [ ] **Step 4: Run** `npx vitest run tests/upgrade tests/adr` → PASS.
- [ ] **Step 5: Commit.** `git add src/upgrade/artifacts.ts src/upgrade/tools/npm-layout.ts src/upgrade/tools/codex.ts src/upgrade/tools/claude-code.ts tests/upgrade/artifacts.test.ts tests/adr/conformance.ts tests/adr/0032-omp-runtime.test.ts && git commit -m "feat(upgrade): kept good artifacts, atomic install, npm layouts; D7 maintenance rule"`

### Task 4: Registry — identity, latest, fetch, vendor-checksum verify, self-update off

**Files:**
- Create: `src/upgrade/registry.ts`, `src/upgrade/fetch.ts`, `src/upgrade/self-update.ts`, `src/upgrade/tools/omp.ts`,
  `src/upgrade/tools/agy.ts`, `src/upgrade/tools/npm-tool.ts`
- Test: `tests/upgrade/fetch.test.ts`, `tests/upgrade/registry.test.ts`, `tests/upgrade/self-update.test.ts`,
  `tests/upgrade/fixtures/` (a 3-asset release JSON, a `SHA256SUMS.txt`, a `package-lock.json` copied in shape from
  task 0 §1b, and `omp-config-help.txt` from Step 0)

**Interfaces:**
- Consumes: `Exec`, `parseToolVersion`, `sha256File`, `types.ts` (Task 1); `installFile`, `installPackageDir`,
  `normaliseNpmUnit`, `NpmToolConfig`, `nativeBinary`, `CODEX`, `CLAUDE_CODE` (Task 3).
- Produces: `ToolSpec`, `RegistryDeps`, `buildRegistry`, `Candidate` (ledger), and
  ```ts
  // fetch.ts
  export const OMP_RELEASES = "https://api.github.com/repos/can1357/oh-my-pi/releases";
  export function parseSha256Sums(text: string, asset: string): string | null;
  export function fetchOmpRelease(tag: string | "latest", dir: string, d: { fetch: typeof fetch; arch: string }): Promise<{ version: string; file: string; sha256: string }>;
  export function ompSchemaVersion(binary: string, exec: Exec): Promise<number | null>; // the bundled auth SCHEMA_VERSION constant (task 0 §1a)
  export function npmFetch(pkg: string, version: string, dir: string, exec: Exec): Promise<{ unit: string; lockfile: Record<string, unknown> }>;
  export function npmIntegrityProblems(lock: Record<string, unknown>, keys: readonly string[], registry: (spec: string) => Promise<string | null>): Promise<string[]>;
  // ToolSpec gains: updateInPlace?(): Promise<void>   (agy only, spec §4.3)
  // self-update.ts
  export const OMP_SELF_UPDATE_KEYS: Readonly<Record<string, "false">>; // { "update.auto": "false", "startup.checkUpdate": "false" }
  export function disableOmpSelfUpdate(home: string, exec?: Exec, ompBin?: string): Promise<void>;
  ```

- [ ] **Step 0 (orchestrator, read-only, before dispatch):** run `omp config --help` and `omp config set --help` on the
  installed omp and save both outputs as `tests/upgrade/fixtures/omp-config-help.txt`. Task 0 §2 recorded `omp config list`
  and `omp config path` but not the setter; if `omp config set <key> <value>` does not exist, Step 3's `disableOmpSelfUpdate`
  edits `~/.omp/agent/config.yml` line-wise instead (the file is 151 B of flat `a.b: v` keys per task 0 §2) and the test
  below uses a file fixture. Either way the result is verified by reading `omp config list --scope global` back.

- [ ] **Step 1: Failing tests** (no network, no real binary: `fetch` and `exec` are fakes).

```ts
// tests/upgrade/fetch.test.ts
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fetchOmpRelease, npmIntegrityProblems, parseSha256Sums } from "../../src/upgrade/fetch.js";

const SUMS = "52d2b2e6aa  omp-darwin-x64\n0123abcd  omp-darwin-arm64\n";
describe("omp release fetch (spec §3.1: every fetched candidate's vendor checksum is verified before use)", () => {
  it("parses the sums line for the asset, exactly by name", () => {
    expect(parseSha256Sums(SUMS, "omp-darwin-x64")).toBe("52d2b2e6aa");
    expect(parseSha256Sums(SUMS, "omp-darwin")).toBeNull();
  });
  it("refuses a download whose sha256 is not the SHA256SUMS line (a tampered or truncated asset never becomes a candidate)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "houge-rel-"));
    const fake = fakeRelease({ "omp-darwin-x64": "bytes", "SHA256SUMS.txt": "deadbeef  omp-darwin-x64\n" });
    await expect(fetchOmpRelease("latest", dir, { fetch: fake, arch: "x64" })).rejects.toThrow(/checksum/);
  });
  it("accepts a matching asset and returns the version from tag_name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "houge-rel-"));
    const fake = fakeRelease({ "omp-darwin-x64": "bytes", "SHA256SUMS.txt": `${sha256("bytes")}  omp-darwin-x64\n` });
    const r = await fetchOmpRelease("latest", dir, { fetch: fake, arch: "x64" });
    expect(r.version).toBe("19.4.9");
    expect(readFileSync(r.file, "utf8")).toBe("bytes");
  });
});

describe("npm integrity (task 0 §1b: the main package's integrity is in the registry, the native leg's only in the lockfile)", () => {
  const lock = { packages: {
    "node_modules/@openai/codex": { version: "0.175.0", integrity: "sha512-main" },
    "node_modules/@openai/codex-darwin-x64": { version: "0.175.0-darwin-x64", integrity: "sha512-native" } } };
  it("passes when each key's lockfile integrity equals the registry's", async () => {
    const reg = async (spec: string) => (spec.endsWith("-darwin-x64") ? "sha512-native" : "sha512-main");
    expect(await npmIntegrityProblems(lock, ["node_modules/@openai/codex", "node_modules/@openai/codex-darwin-x64"], reg)).toEqual([]);
  });
  it("names the native leg when only it differs (the 369 MB binary is what runs)", async () => {
    const reg = async (spec: string) => (spec.endsWith("-darwin-x64") ? "sha512-OTHER" : "sha512-main");
    expect(await npmIntegrityProblems(lock, ["node_modules/@openai/codex", "node_modules/@openai/codex-darwin-x64"], reg))
      .toEqual(["node_modules/@openai/codex-darwin-x64: lockfile integrity differs from the registry"]);
  });
  it("an absent registry answer is a problem, never a pass", async () => {
    expect(await npmIntegrityProblems(lock, ["node_modules/@openai/codex"], async () => null)).toHaveLength(1);
  });
});
```

with helpers at the top of the file:

```ts
import { createHash } from "node:crypto";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
function fakeRelease(assets: Record<string, string>): typeof fetch {
  return (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/releases/latest") || u.includes("/releases/tags/"))
      return new Response(JSON.stringify({ tag_name: "v19.4.9", assets: Object.keys(assets).map((name) => ({ name, browser_download_url: `https://dl/${name}` })) }));
    const name = u.split("/").pop()!;
    return name in assets ? new Response(assets[name]) : new Response("", { status: 404 });
  }) as typeof fetch;
}
```

```ts
// tests/upgrade/registry.test.ts
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Exec } from "../../src/upgrade/exec.js";
import { buildRegistry } from "../../src/upgrade/registry.js";

function deps(paths: Record<string, string>, exec: Exec) {
  return { env: {}, exec, fetch: (async () => new Response("", { status: 404 })) as typeof fetch, home: "/nohome", arch: "x64", npmRoot: paths.npmRoot!, paths: paths as never };
}
describe("registry identity (spec §3.1: omp and agy hash the production file; npm tools hash the native binary)", () => {
  it("omp: version from --version, sha256 and size of the production file", async () => {
    const d = mkdtempSync(join(tmpdir(), "houge-reg-")); const bin = join(d, "omp"); writeFileSync(bin, "omp-bytes"); chmodSync(bin, 0o755);
    const exec: Exec = async (f, a) => ({ code: 0, stdout: f === bin && a[0] === "--version" ? "omp/19.4.8\n" : "", stderr: "", timedOut: false });
    const id = await buildRegistry(deps({ omp: bin, npmRoot: d }, exec)).omp.identity();
    expect(id).toMatchObject({ version: "19.4.8", size: 9 });
    expect(id.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("omp: a binary that prints no version is an identity error, never a recorded version", async () => {
    const d = mkdtempSync(join(tmpdir(), "houge-reg-")); const bin = join(d, "omp"); writeFileSync(bin, "x");
    const exec: Exec = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });
    await expect(buildRegistry(deps({ omp: bin, npmRoot: d }, exec)).omp.identity()).rejects.toThrow(/no version/);
  });
  it("codex: package.json version and the nested native binary's sha256 (the launcher is a 2 KB script)", async () => {
    const root = mkdtempSync(join(tmpdir(), "houge-npm-"));
    const pkg = join(root, "@openai", "codex"); const native = join(pkg, "node_modules", "@openai", "codex-darwin-x64", "vendor", "x86_64-apple-darwin", "bin");
    mkdirSync(native, { recursive: true }); writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.169.1" })); writeFileSync(join(native, "codex"), "native");
    const id = await buildRegistry(deps({ npmRoot: root }, async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))).codex.identity();
    expect(id).toMatchObject({ version: "0.169.1", size: 6 });
  });
  it("agy is inPlaceOnly and has no fetch (task 0 §1c); every other tool fetches to a scratch path", () => {
    const r = buildRegistry(deps({ npmRoot: "/x" }, async () => ({ code: 0, stdout: "", stderr: "", timedOut: false })));
    expect([r.agy.inPlaceOnly, r.omp.inPlaceOnly, r.codex.inPlaceOnly, r["claude_code"].inPlaceOnly]).toEqual([true, false, false, false]);
    expect(r.omp.consumers).toEqual(["com.houge.omp-vault", "com.houge.omp-gateway", "com.houge.daemon"]);
    expect(r.codex.consumers).toEqual([]);
  });
});
```


```ts
// tests/upgrade/self-update.test.ts
import { describe, expect, it } from "vitest";
import type { Exec } from "../../src/upgrade/exec.js";
import { disableOmpSelfUpdate, OMP_SELF_UPDATE_KEYS } from "../../src/upgrade/self-update.js";

describe("omp self-update off (task 0 §2: update.auto was true in the global layer; that is the path that moved omp 18 → 19)", () => {
  it("sets both keys globally and verifies by reading them back", async () => {
    const calls: string[][] = []; const state: Record<string, string> = { "update.auto": "true", "startup.checkUpdate": "true" };
    const exec: Exec = async (_f, a) => {
      calls.push([...a]);
      if (a[1] === "set") state[a[2]!] = a[3]!;
      return { code: 0, stdout: a[1] === "list" ? Object.entries(state).map(([k, v]) => `${k} = ${v}`).join("\n") : "", stderr: "", timedOut: false };
    };
    await disableOmpSelfUpdate("/h", exec, "/bin/omp");
    expect(state).toEqual(OMP_SELF_UPDATE_KEYS);
  });
  it("throws when the read-back still shows true (a silent no-op must not pass as 'off')", async () => {
    const exec: Exec = async (_f, a) => ({ code: 0, stdout: a[1] === "list" ? "update.auto = true\nstartup.checkUpdate = false" : "", stderr: "", timedOut: false });
    await expect(disableOmpSelfUpdate("/h", exec, "/bin/omp")).rejects.toThrow(/update.auto/);
  });
});
```

- [ ] **Step 2: Run, expect FAIL** (`Cannot find module '../../src/upgrade/fetch.js'`).

- [ ] **Step 3: Implement `fetch.ts`.**

```ts
import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Exec } from "./exec.js";
import { sha256File } from "./versions.js";

export const OMP_RELEASES = "https://api.github.com/repos/can1357/oh-my-pi/releases";
const HTTP_TIMEOUT_MS = 120_000;

export function parseSha256Sums(text: string, asset: string): string | null {
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{8,64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === asset) return m[1]!;
  }
  return null;
}

interface ReleaseJson { tag_name: string; assets: Array<{ name: string; browser_download_url: string }> }

async function getJson(f: typeof fetch, url: string): Promise<ReleaseJson> {
  const r = await f(url, { headers: { accept: "application/vnd.github+json", "user-agent": "houge-upgrade-lane" }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`release lookup failed: HTTP ${r.status}`);
  const j = (await r.json()) as ReleaseJson;
  if (typeof j.tag_name !== "string" || !Array.isArray(j.assets)) throw new Error("release lookup: unexpected shape");
  return j;
}

async function download(f: typeof fetch, url: string, to: string): Promise<void> {
  const r = await f(url, { headers: { "user-agent": "houge-upgrade-lane" }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok || r.body === null) throw new Error(`download failed: HTTP ${r.status}`);
  await pipeline(Readable.fromWeb(r.body as never), createWriteStream(to, { mode: 0o600 }));
}

/** Spec §3.1 / task 0 §1a: the release asset into `dir`, verified against the release's SHA256SUMS.txt (integrity; the .p7s provenance leg stays open, R-note in the ADR). */
export async function fetchOmpRelease(tag: string | "latest", dir: string, d: { fetch: typeof fetch; arch: string }): Promise<{ version: string; file: string; sha256: string }> {
  const rel = await getJson(d.fetch, tag === "latest" ? `${OMP_RELEASES}/latest` : `${OMP_RELEASES}/tags/${tag.startsWith("v") ? tag : `v${tag}`}`);
  const name = `omp-darwin-${d.arch}`;
  const asset = rel.assets.find((a) => a.name === name); const sums = rel.assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!asset || !sums) throw new Error(`release ${rel.tag_name} lacks ${asset ? "SHA256SUMS.txt" : name}`);
  const file = join(dir, "omp"); const sumsFile = join(dir, "SHA256SUMS.txt");
  await download(d.fetch, asset.browser_download_url, file);
  await download(d.fetch, sums.browser_download_url, sumsFile);
  const want = parseSha256Sums(readFileSync(sumsFile, "utf8"), name);
  const got = await sha256File(file);
  if (want === null || want !== got) throw new Error(`checksum mismatch for ${name}`);
  chmodSync(file, 0o755);
  return { version: rel.tag_name.replace(/^v/, ""), file, sha256: got };
}

/** The bundled auth-store SCHEMA_VERSION (task 0 §1a: `var Pit = 8` in 19.4.9, `var kot = 8` in 19.4.8), read without running the binary. */
export async function ompSchemaVersion(binary: string, exec: Exec): Promise<number | null> {
  const r = await exec("/usr/bin/strings", [binary], { timeoutMs: 120_000, maxBytes: 512 * 1024 * 1024 });
  const m = /auth_schema_version[\s\S]{0,400}?var \w+ ?= ?(\d+)/.exec(r.stdout) ?? /SCHEMA_VERSION\W{1,4}(\d+)/.exec(r.stdout);
  return m ? Number(m[1]) : null;
}
```

(The `ompSchemaVersion` regexes are fitted to the two strings task 0 recorded; Step 5 of Task 8 confirms them on the real
19.4.8 and 19.4.9 binaries before the lane relies on them, and a `null` result makes the store restore mandatory, never
optional.)

```ts
/** Task 0 §1b: a scratch `npm i --prefix` (5 s); the lockfile carries both integrities. cwd "/" so no project .npmrc applies. */
export async function npmFetch(pkg: string, version: string, dir: string, exec: Exec): Promise<{ unit: string; lockfile: Record<string, unknown> }> {
  const r = await exec("npm", ["i", "--prefix", dir, `${pkg}@${version}`, "--no-audit", "--no-fund"], { cwd: "/", timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`npm install of ${pkg}@${version} failed (exit ${r.code})`);
  return { unit: join(dir, "node_modules", pkg), lockfile: JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as Record<string, unknown> };
}

export async function npmIntegrityProblems(lock: Record<string, unknown>, keys: readonly string[], registry: (spec: string) => Promise<string | null>): Promise<string[]> {
  const pkgs = (lock.packages ?? {}) as Record<string, { version?: string; integrity?: string; resolved?: string }>;
  const out: string[] = [];
  for (const k of keys) {
    const e = pkgs[k];
    const name = k.replace(/^node_modules\//, "");
    const spec = e?.version?.includes("-darwin-") ? `${name.replace(/-darwin-\w+$/, "")}@${e.version}` : `${name}@${e?.version ?? "?"}`;
    const want = e?.integrity ? await registry(spec) : null;
    if (!e?.integrity || want === null || want !== e.integrity) out.push(`${k}: lockfile integrity differs from the registry`);
  }
  return out;
}

export const sha256Text = (s: string): string => createHash("sha256").update(s).digest("hex");
```

- [ ] **Step 4: Implement the tools and the registry.**

```ts
// src/upgrade/tools/omp.ts
import { statSync } from "node:fs";
import { join } from "node:path";
import { fetchOmpRelease } from "../fetch.js";
import type { RegistryDeps, ToolSpec } from "../registry.js";
import { installFile } from "../artifacts.js";
import { disableOmpSelfUpdate } from "../self-update.js";
import { LABELS, type Candidate, type Identity } from "../types.js";
import { parseToolVersion, sha256File } from "../versions.js";

export async function fileIdentity(tool: "omp" | "agy", path: string, d: RegistryDeps): Promise<Identity> {
  const r = await d.exec(path, ["--version"], { timeoutMs: 15_000, cwd: "/" });
  const version = parseToolVersion(tool, r.stdout);
  if (version === null) throw new Error(`${tool}: no version from --version (exit ${r.code})`);
  return { version, sha256: await sha256File(path), size: statSync(path).size };
}

export function ompTool(d: RegistryDeps): ToolSpec {
  const prod = d.paths?.omp ?? (d.env.HOUGE_OMP_BIN?.trim() || join(d.home, ".bun", "bin", "omp")); // an empty value is unset, never ""
  return {
    name: "omp", inPlaceOnly: false, consumers: [LABELS.vault, LABELS.gateway, LABELS.daemon], productionPath: prod,
    identity: () => fileIdentity("omp", prod, d),
    latest: async () => (await (await d.fetch(`https://api.github.com/repos/can1357/oh-my-pi/releases/latest`, { headers: { "user-agent": "houge-upgrade-lane" } })).json() as { tag_name: string }).tag_name.replace(/^v/, ""),
    fetchCandidate: async (dir): Promise<Candidate> => {
      const rel = await fetchOmpRelease("latest", dir, d);
      const id = await fileIdentity("omp", rel.file, d);
      if (id.version !== rel.version) throw new Error(`candidate reports ${id.version}, release is ${rel.version}`);
      return { tool: "omp", version: rel.version, path: rel.file, bin: rel.file, sha256: id.sha256, size: id.size, scratch: dir };
    },
    install: (unit) => installFile(unit, prod),
    disableSelfUpdate: () => disableOmpSelfUpdate(d.home)
  };
}
```

(`latest()` duplicates one line of `fetchOmpRelease`'s lookup; the implementer folds it into an exported `ompLatestTag(fetch)`
in `fetch.ts` and calls it from both. `install` writes to the production path as given — never its realpath — so a symlinked
install would replace the link; task 0 §1a found a plain file.)

```ts
// src/upgrade/tools/agy.ts
import { join } from "node:path";
import { installFile } from "../artifacts.js";
import type { RegistryDeps, ToolSpec } from "../registry.js";
import { fileIdentity } from "./omp.js";

/** Task 0 §1c: `agy update` (no version argument) is the only fetch; so agy is inPlaceOnly (spec §4.3). omp's own agy copy under ~/.omp/antigravity-cli is never run by Houge and is ignored (§3.2). */
export function agyTool(d: RegistryDeps): ToolSpec {
  const prod = d.paths?.agy ?? (d.env.HOUGE_AGY_BIN?.trim() || join(d.home, ".local", "bin", "agy"));
  return {
    name: "agy", inPlaceOnly: true, consumers: [], productionPath: prod,
    identity: () => fileIdentity("agy", prod, d),
    latest: async () => (await fileIdentity("agy", prod, d)).version, // unknowable without updating: the lane runs updateInPlace under the fence
    fetchCandidate: async () => { throw new Error("agy is inPlaceOnly: no scratch fetch exists"); },
    install: (unit) => installFile(unit, prod),
    disableSelfUpdate: async () => undefined, // env-only switch, set on every Houge agy child (Task 5)
    updateInPlace: async () => {
      const r = await d.exec(prod, ["update"], { cwd: "/", timeoutMs: 180_000, env: { PATH: "/usr/bin:/bin", HOME: d.home } });
      if (r.code !== 0) throw new Error(`agy update exited ${r.code}`);
    }
  };
}
```

```ts
// src/upgrade/tools/npm-tool.ts
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { npmFetch, npmIntegrityProblems } from "../fetch.js";
import { installPackageDir, normaliseNpmUnit } from "../artifacts.js";
import { launcherOf, nativeBinary, type NpmToolConfig } from "./npm-layout.js";
import type { RegistryDeps, ToolSpec } from "../registry.js";
import type { Candidate, Identity, ToolName } from "../types.js";
import { parseToolVersion, sha256File } from "../versions.js";

export async function npmIdentity(unit: string, cfg: NpmToolConfig, arch: string): Promise<Identity> {
  const version = (JSON.parse(readFileSync(join(unit, "package.json"), "utf8")) as { version?: unknown }).version;
  if (typeof version !== "string") throw new Error(`${cfg.tool}: package.json has no version`);
  const native = nativeBinary(unit, cfg, arch);
  return { version, sha256: await sha256File(native), size: statSync(native).size };
}

export function npmTool(cfg: NpmToolConfig, d: RegistryDeps): ToolSpec {
  const prodUnit = join(d.npmRoot, cfg.pkg);
  const view = async (spec: string, field: string): Promise<string | null> => {
    const r = await d.exec("npm", ["view", spec, field], { cwd: "/", timeoutMs: 60_000 });
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  };
  return {
    name: cfg.tool, inPlaceOnly: false, consumers: [], productionPath: prodUnit,
    identity: () => npmIdentity(prodUnit, cfg, d.arch),
    latest: async () => { const v = await view(cfg.pkg, "version"); if (v === null) throw new Error(`${cfg.tool}: npm view failed`); return v; },
    fetchCandidate: async (dir): Promise<Candidate> => {
      const version = await view(cfg.pkg, "version"); if (version === null) throw new Error(`${cfg.tool}: npm view failed`);
      const { lockfile } = await npmFetch(cfg.pkg, version, dir, d.exec);
      const bad = await npmIntegrityProblems(lockfile, [`node_modules/${cfg.pkg}`, `node_modules/${cfg.platformPkg(d.arch)}`], (spec) => view(spec, "dist.integrity"));
      if (bad.length > 0) throw new Error(`${cfg.tool}: ${bad.join("; ")}`);
      const unit = normaliseNpmUnit(dir, cfg.pkg, cfg.platformPkg(d.arch)); // the global (nested) layout (artifacts.ts)
      const id = await npmIdentity(unit, cfg, d.arch);
      const bin = launcherOf(unit, cfg);
      // exec the launcher itself: Claude Code's `bin` is the native `bin/claude.exe` (read 2026-12-09 from the installed
      // package.json: {"claude":"bin/claude.exe"}), codex's is `bin/codex.js` with a node shebang (needs PATH)
      const v = parseToolVersion(cfg.tool, (await d.exec(bin, ["--version"], { cwd: "/", timeoutMs: 30_000, env: { PATH: d.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: d.home } })).stdout);
      if (v !== version) throw new Error(`${cfg.tool}: the scratch tree reports ${v ?? "no version"}, not ${version}`);
      return { tool: cfg.tool, version, path: unit, bin, sha256: id.sha256, size: id.size, scratch: dir };
    },
    install: (unit) => installPackageDir(unit, prodUnit),
    disableSelfUpdate: async () => undefined // codex: notice only; Claude Code: autoUpdates false already (spec §3.2)
  };
}
```



```ts
// src/upgrade/registry.ts
import type { Exec } from "./exec.js";
import { agyTool } from "./tools/agy.js";
import { CLAUDE_CODE } from "./tools/claude-code.js";
import { CODEX } from "./tools/codex.js";
import { npmTool } from "./tools/npm-tool.js";
import { ompTool } from "./tools/omp.js";
import type { Candidate, Identity, ToolName } from "./types.js";

export interface ToolSpec { name: ToolName; inPlaceOnly: boolean; consumers: readonly string[];
  identity(): Promise<Identity>; latest(): Promise<string>; fetchCandidate(dir: string): Promise<Candidate>;
  install(unit: string): Promise<void>; disableSelfUpdate(): Promise<void>; updateInPlace?(): Promise<void> }
export interface RegistryDeps { env: NodeJS.ProcessEnv; exec: Exec; fetch: typeof fetch; home: string; arch: string; npmRoot: string;
  paths?: Partial<Record<ToolName, string>> }

export function buildRegistry(d: RegistryDeps): Record<ToolName, ToolSpec> {
  return { omp: ompTool(d), agy: agyTool(d), codex: npmTool(CODEX, d), "claude_code": npmTool(CLAUDE_CODE, d) };
}
```

```ts
// src/upgrade/self-update.ts
import { join } from "node:path";
import { defaultExec, type Exec } from "./exec.js";

export const OMP_SELF_UPDATE_KEYS: Readonly<Record<string, "false">> = { "update.auto": "false", "startup.checkUpdate": "false" };

/** Spec §3.2: both omp update paths off in the global layer, then read back; identity drift detection stays the real guard. */
export async function disableOmpSelfUpdate(home: string, exec: Exec = defaultExec, ompBin = join(home, ".bun", "bin", "omp")): Promise<void> {
  for (const [k, v] of Object.entries(OMP_SELF_UPDATE_KEYS)) {
    const r = await exec(ompBin, ["config", "set", k, v, "--scope", "global"], { cwd: "/", timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`omp config set ${k} exited ${r.code}`);
  }
  const list = (await exec(ompBin, ["config", "list", "--scope", "global"], { cwd: "/", timeoutMs: 15_000 })).stdout;
  for (const k of Object.keys(OMP_SELF_UPDATE_KEYS)) {
    if (!new RegExp(`^${k.replace(".", "\\.")}\\s*=\\s*false\\s*$`, "m").test(list)) throw new Error(`omp ${k} is not false after set`);
  }
}
```

(The argv `config set <k> <v> --scope global` is whatever Step 0's help text shows; adjust the literal there and in the test
fixture together.)

`d.npmRoot` is resolved once by the lane from `npm root -g` (Task 13); tests pass a temp dir.


- [ ] **Step 6: Run** `npx vitest run tests/upgrade` → PASS; `npm run typecheck`.
- [ ] **Step 7: Commit.** `git add src/upgrade/registry.ts src/upgrade/fetch.ts src/upgrade/self-update.ts src/upgrade/tools/omp.ts src/upgrade/tools/agy.ts src/upgrade/tools/npm-tool.ts tests/upgrade/fetch.test.ts tests/upgrade/registry.test.ts tests/upgrade/self-update.test.ts tests/upgrade/fixtures && git commit -m "feat(upgrade): registry, vendor-checksummed fetch per tool, omp self-update off"`

### Task 5: Drift detection and agy's self-update switch

**Files:**
- Create: `src/upgrade/drift.ts`
- Modify: `src/llm/providers/agy-agents.ts` (new `agyChildEnv`), and the five agy env sites that build their env with
  `buildChildEnv(env.HOUGE_AGY_ENV_PASSTHROUGH)`: `agy-leg.ts:143`, `agy-selftest-calls.ts:176`, `agy-selftest.ts:106`,
  `agy-models.ts:68`, `agy-models.ts:102`
- Test: `tests/upgrade/drift.test.ts`, `tests/llm/agy-no-auto-update.test.ts`

**Interfaces:**
- Consumes: `ToolSpec.identity()`, `RunStore.getToolVersion` (Tasks 2, 4).
- Produces:
  ```ts
  export type DriftResult = { kind: "same"; observed: Identity } | { kind: "drift"; observed: Identity; recorded: ToolVersionRow } | { kind: "unrecorded"; observed: Identity };
  export function detectDrift(spec: ToolSpec, store: Pick<RunStore, "getToolVersion">): Promise<DriftResult>;
  export const AGY_NO_AUTO_UPDATE: Readonly<Record<string, string>>;      // { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
  export function agyChildEnv(env: NodeJS.ProcessEnv): Record<string, string>;
  ```

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/drift.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { detectDrift } from "../../src/upgrade/drift.js";
import type { ToolSpec } from "../../src/upgrade/registry.js";

const spec = (version: string, sha256: string): ToolSpec => ({ name: "agy", inPlaceOnly: true, consumers: [], productionPath: "/p/agy",
  identity: async () => ({ version, sha256, size: 1 }), latest: async () => version, fetchCandidate: async () => { throw new Error("no"); },
  install: async () => undefined, disableSelfUpdate: async () => undefined });
const seed = (s: RunStore, sha256: string) => s.upsertToolVersion({ tool: "agy", version: "1.5.25", sha256, good_artifact: "/a", previous_version: null,
  previous_artifact: null, changed_at: "2026-12-01T00:00:00.000Z", changed_by: "adopt", last_check_at: null, last_verdict: null, inconclusive_weeks: 0 });

describe("drift (spec §3.3: a change Houge did not make is handled like an installed candidate)", () => {
  it("a different sha256 under the same version is drift (agy can rewrite its binary without a version bump)", async () => {
    const s = RunStore.openInMemory(); seed(s, "a".repeat(64));
    expect((await detectDrift(spec("1.5.25", "b".repeat(64)), s)).kind).toBe("drift");
  });
  it("the recorded identity is not drift", async () => {
    const s = RunStore.openInMemory(); seed(s, "a".repeat(64));
    expect((await detectDrift(spec("1.5.25", "a".repeat(64)), s)).kind).toBe("same");
  });
  it("no row yet is 'unrecorded' (adopt's job), never drift", async () => {
    expect((await detectDrift(spec("1.5.27", "c".repeat(64)), RunStore.openInMemory())).kind).toBe("unrecorded");
  });
});
```

```ts
// tests/llm/agy-no-auto-update.test.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agyChildEnv } from "../../src/llm/providers/agy-agents.js";

describe("agy children never self-update (spec §3.2: AGY_CLI_DISABLE_AUTO_UPDATE=1 on every Houge agy child)", () => {
  it("agyChildEnv sets the switch over the allowlisted env", () => {
    expect(agyChildEnv({ PATH: "/bin" } as NodeJS.ProcessEnv).AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
  });
  it("no agy provider file builds a child env any other way (a new site that bypassed the helper would let agy update itself)", () => {
    const dir = "src/llm/providers";
    const offenders = readdirSync(dir).filter((f) => f.startsWith("agy-") && f !== "agy-agents.ts")
      .filter((f) => readFileSync(join(dir, f), "utf8").includes("buildChildEnv("));
    expect(offenders).toEqual([]);
  });
});
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/drift.ts
import type { RunStore } from "../run/run-store.js";
import type { ToolSpec } from "./registry.js";
import type { Identity, ToolVersionRow } from "./types.js";

export type DriftResult = { kind: "same"; observed: Identity } | { kind: "drift"; observed: Identity; recorded: ToolVersionRow } | { kind: "unrecorded"; observed: Identity };

/** Spec §3.3: identity (version AND sha256) against the row; the size is informational. */
export async function detectDrift(spec: ToolSpec, store: Pick<RunStore, "getToolVersion">): Promise<DriftResult> {
  const observed = await spec.identity();
  const recorded = store.getToolVersion(spec.name);
  if (recorded === null) return { kind: "unrecorded", observed };
  return recorded.version === observed.version && recorded.sha256 === observed.sha256 ? { kind: "same", observed } : { kind: "drift", observed, recorded };
}
```

In `src/llm/providers/agy-agents.ts`:

```ts
import { buildChildEnv } from "../../omp/child-env.js";
/** Spec §3.2 / task 0 §2: agy's only update switch is this env var; Houge sets it on every child it spawns. */
export const AGY_NO_AUTO_UPDATE: Readonly<Record<string, string>> = { AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
export function agyChildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return { ...buildChildEnv(env.HOUGE_AGY_ENV_PASSTHROUGH), ...AGY_NO_AUTO_UPDATE };
}
```
and at each of the five sites replace `buildChildEnv(env.HOUGE_AGY_ENV_PASSTHROUGH)` (at `agy-models.ts:68` the variable is
`from`, at `agy-models.ts:102` it is `process.env`) with `agyChildEnv(<that env>)`, keeping the `HOME`/`TMPDIR` spreads.
Remove the now-unused `buildChildEnv` imports from those files (orphans this change created).

- [ ] **Step 4: Run** `npx vitest run tests/upgrade tests/llm` → PASS (the existing agy suites assert argv and HOME, not env equality; if one asserts the exact env, extend its expectation with `AGY_CLI_DISABLE_AUTO_UPDATE: "1"`, which is the behaviour change).
- [ ] **Step 5: Commit.** `git add src/upgrade/drift.ts src/llm/providers/agy-agents.ts src/llm/providers/agy-leg.ts src/llm/providers/agy-selftest-calls.ts src/llm/providers/agy-selftest.ts src/llm/providers/agy-models.ts tests/upgrade/drift.test.ts tests/llm/agy-no-auto-update.test.ts && git commit -m "feat(upgrade): drift detection; agy children never self-update"`

### Task 6: One spawn seam — the fence's backstop and the candidate binding log

**Files:**
- Create: `src/upgrade/spawn-seam.ts`
- Modify (one seam call immediately before each spawn; the count per file is what `tests/upgrade/spawn-sites.test.ts` pins):

| File | Site (read on `f2cd2994`) | Tool | Spawn calls = seam calls |
|---|---|---|---|
| `src/llm/providers/omp.ts` | `runLeg` (`:94-100`), immediately before `spawn(cfg.bin` (`:97`) | omp | 1 |
| `src/omp/planner-session.ts` | top of `start()` (`:64`), before `spawn(file, args` (`:71`); covers the supervisor and the contract probe | omp | 1 |
| `src/omp/model-catalog.ts` | `readOmpCatalogResult`, before `exec(cfg.bin` (`:73`) | omp | 1 |
| `src/omp/omp-version.ts` | `defaultRunAsync` (`:14`, async seam) and `defaultRun` (`:9`, `spawnSeamSync`: throws `upgrade_fenced` while blocked; no `src` caller uses the sync check today) | omp | 2 |
| `src/llm/providers/agy-leg.ts` | `spawnAgy`, before `(d.spawn ?? defaultStreamSpawnImpl)(` (`:145`) | agy | 1 |
| `src/llm/providers/agy-selftest-calls.ts` | `spawnCall` (`:178`), made `async` | agy | 1 |
| `src/llm/providers/agy-selftest.ts` | `defaultVersionOf`, before `execFileAsync(bin, ["--version"]` (`:107`) | agy | 1 |
| `src/llm/providers/agy-models.ts` | `readAgyCatalog` (`:69`) and `listVoiceModel` (`:103`), before each `spawnImpl(` | agy | 2 |
| `src/capabilities/coding-agent.ts` | the consult (`:161`) and the writer (`:245`), before each `execFileAsync(bin, buildCodex` | codex | 2 |
| `src/capabilities/diff-reviewer.ts` | the reviewer, before `execFileAsync(bin, ["exec"` (`:281`) | codex | 1 |

- Test: `tests/upgrade/spawn-seam.test.ts`, `tests/upgrade/spawn-sites.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks (deliberately: `src/omp` and `src/llm` must not import the store through it).
- Produces:
  ```ts
  export type SeamTool = "omp" | "agy" | "codex";
  export const FENCE_POLL_MS = 1_000;
  export interface SpawnRecord { tool: SeamTool; bin: string; sha256: string | null }
  export function installFenceProbe(probe: (() => boolean) | null, stop?: AbortSignal): void;
  export interface SpawnTicket { started(): void }                              // records the spawn; call it once the child exists
  export function spawnSeam(tool: SeamTool, bin: string, signal?: AbortSignal): Promise<SpawnTicket>;
  export function spawnSeamSync(tool: SeamTool, bin: string): SpawnTicket;      // throws Error("upgrade_fenced") while blocked
  export function recordSpawn(tool: SeamTool, bin: string, file?: string): void; // appends a SpawnRecord when HOUGE_UPGRADE_SPAWN_LOG (or `file`) is set
  export function readSpawnLog(file: string): SpawnRecord[];
  ```

Design (spec §5.2 "a fenced refusal is a queued retry, never a failure"; Fable I1): the seam waits, polling the probe every
second, until the probe says clear, the caller's signal aborts, or the **daemon's stop signal** (passed to
`installFenceProbe`) aborts — so a shutdown is never held by a fence. The daemon never awaits a seam on its poll loop
while the fence admits (Task 9 defers the two loop paths that could reach one), so `/kill` and `/status` stay answered.
The probe is installed only by the daemon; the lane and the check children install none. When `HOUGE_UPGRADE_SPAWN_LOG` is
set, the seam records `{tool, bin: realpath, sha256}` of the executable it is about to start (codex 7: path **and** hash;
the version follows from the hash, which the lane recorded for the candidate). `recordSpawn` is exported so the lane's
scratch gateway (Task 8) and every gate-script child that starts omp/agy/codex outside `dist/` (Task 8 Step 4b) record
through the same writer.

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/spawn-seam.test.ts
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installFenceProbe, readSpawnLog, spawnSeam, spawnSeamSync } from "../../src/upgrade/spawn-seam.js";

afterEach(() => { installFenceProbe(null); delete process.env.HOUGE_UPGRADE_SPAWN_LOG; });
describe("spawnSeam (spec §5.2 backstop: no omp/agy/codex starts while the fence is held)", () => {
  it("returns at once with no probe installed (the lane, the CLI, every test)", async () => {
    await expect(spawnSeam("omp", "/bin/echo")).resolves.toHaveProperty("started");
  });
  it("waits while the probe says fenced and continues when it clears (a queued retry, not a failure)", async () => {
    let fenced = true; installFenceProbe(() => fenced);
    let done = false; const p = spawnSeam("agy", "/bin/echo").then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 1_200));
    expect(done).toBe(false);
    fenced = false; await p;
    expect(done).toBe(true);
  });
  it("an aborted caller stops waiting", async () => {
    installFenceProbe(() => true); const ac = new AbortController();
    const p = spawnSeam("codex", "/bin/echo", ac.signal); ac.abort();
    await expect(p).rejects.toThrow();
  });
  it("the daemon's stop ends every wait, even a caller that passed no signal (Fable I1: a shutdown is never held)", async () => {
    const stop = new AbortController(); installFenceProbe(() => true, stop.signal);
    const p = spawnSeam("omp", "/bin/echo"); stop.abort();
    await expect(p).rejects.toThrow();
  });
  it("the sync seam refuses while blocked (it cannot wait)", () => {
    installFenceProbe(() => true);
    expect(() => spawnSeamSync("omp", "/bin/echo")).toThrow("upgrade_fenced");
  });
  it("logs real path and sha256 of the executable (codex 7: the binding is by content, not by name)", async () => {
    // realpath: macOS tmpdir is /var/folders/…, a symlink to /private/var/… (Fable rev-2)
    const d = realpathSync(mkdtempSync(join(tmpdir(), "houge-seam-"))); const bin = join(d, "omp"); writeFileSync(bin, "bytes", { mode: 0o755 });
    process.env.HOUGE_UPGRADE_SPAWN_LOG = join(d, "spawns.jsonl");
    const t = await spawnSeam("omp", bin);
    expect(readSpawnLog(join(d, "spawns.jsonl"))).toEqual([]);           // nothing recorded before the child started
    t.started(); t.started();
    expect(readSpawnLog(join(d, "spawns.jsonl"))).toEqual([{ tool: "omp", bin, sha256: createHash("sha256").update("bytes").digest("hex") }]);
  });
});
```

```ts
// tests/upgrade/spawn-sites.test.ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every omp/agy/codex spawn call in src, counted per file (Fable I8: one match per file let a second, unseamed spawn hide).
 * `spawn` is the call expression that starts the binary in that file; `seams` must equal it.
 */
const GATED: Record<string, { tool: "omp" | "agy" | "codex"; spawn: RegExp; n: number }> = {
  "src/llm/providers/omp.ts": { tool: "omp", spawn: /\bspawn\(cfg\.bin\b/g, n: 1 },
  "src/omp/planner-session.ts": { tool: "omp", spawn: /\bspawn\(file, args\b/g, n: 1 },
  "src/omp/model-catalog.ts": { tool: "omp", spawn: /\bexec\(cfg\.bin\b/g, n: 1 },
  "src/omp/omp-version.ts": { tool: "omp", spawn: /\bexecFile(?:Sync|Async)\(bin, VERSION_ARGS\b/g, n: 2 },
  "src/llm/providers/agy-leg.ts": { tool: "agy", spawn: /defaultStreamSpawnImpl\)\(/g, n: 1 },
  "src/llm/providers/agy-selftest-calls.ts": { tool: "agy", spawn: /defaultStreamSpawnImpl\)\(/g, n: 1 },
  "src/llm/providers/agy-selftest.ts": { tool: "agy", spawn: /\bexecFileAsync\(bin, \["--version"\]/g, n: 1 },
  "src/llm/providers/agy-models.ts": { tool: "agy", spawn: /\bspawnImpl\((?:resolveAgyBinary|binary)\b/g, n: 2 },
  "src/capabilities/coding-agent.ts": { tool: "codex", spawn: /\bexecFileAsync\(bin, buildCodex/g, n: 2 },
  "src/capabilities/diff-reviewer.ts": { tool: "codex", spawn: /\bexecFileAsync\(bin, \["exec"/g, n: 1 }
};
const NOT_A_TOOL_SPAWN: Record<string, string> = {
  "src/omp/child-env.ts": "generic spawn impls; every agy caller passes the seam first (GATED above)",
  "src/run/exec-file-async.ts": "generic execFile helper",
  "src/llm/providers/agy-cli.ts": "delegates to agy-models.ts and agy-leg.ts, both gated",
  "src/omp/planner-supervisor.ts": "starts the planner through PlannerSession.start (gated)",
  "src/omp/omp-contract-probe.ts": "PlannerSession.start and readOmpCatalogResult, both gated",
  "src/omp/shell-adapter.ts": "the planner's sandboxed bash wrapper, not a tool binary",
  "src/omp/cleanroom-run.ts": "lsof", "src/capabilities/lesson-write.ts": "grep",
  "src/capabilities/self-write-merge.ts": "npm, git, launchctl", "src/run/git-hardened.ts": "git", "src/run/test-gate.ts": "npm",
  "src/cli.ts": "node scripts (gmail auth), via import(\"node:child_process\")"
};
const SPAWNS = /from "node:child_process"|import\("node:child_process"\)|exec-file-async\.js"|defaultSpawnImpl|defaultStreamSpawnImpl|new PlannerSession\b/;
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
const count = (t: string, re: RegExp) => [...t.matchAll(re)].length;

describe("every omp/agy/codex spawn goes through the seam (spec §5.2 test)", () => {
  const files = walk("src").filter((f) => !f.startsWith("src/upgrade/") && SPAWNS.test(readFileSync(f, "utf8")));
  it("every spawn-capable file is classified (src/upgrade/ is the lane: it spawns candidates during its own fence)", () => {
    expect(files.filter((f) => !(f in GATED) && !(f in NOT_A_TOOL_SPAWN))).toEqual([]);
  });
  it.each(Object.entries(GATED))("%s: as many seam calls as tool spawns, and the spawn count is pinned", (f, g) => {
    const t = readFileSync(f, "utf8");
    expect(count(t, g.spawn)).toBe(g.n);
    expect(count(t, new RegExp(`spawnSeam(?:Sync)?\\("${g.tool}"`, "g"))).toBe(g.n);
    expect(count(t, /\.started\(\)/g)).toBe(g.n);                      // every seam's spawn is confirmed once started (codex 7)
  });
  it("the table lists no file that no longer spawns (it cannot rot)", () => {
    expect(Object.keys({ ...GATED, ...NOT_A_TOOL_SPAWN }).filter((f) => !files.includes(f))).toEqual([]);
  });
});
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/spawn-seam.ts
import { createHash } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type SeamTool = "omp" | "agy" | "codex";
export interface SpawnRecord { tool: SeamTool; bin: string; sha256: string | null }
export const FENCE_POLL_MS = 1_000;
let probe: (() => boolean) | null = null;
let stopSignal: AbortSignal | undefined;

/** The daemon installs its fence predicate and its stop signal at boot (Task 9); null removes both. */
export function installFenceProbe(p: (() => boolean) | null, stop?: AbortSignal): void { probe = p; stopSignal = p ? stop : undefined; }

function realBin(bin: string): string {
  const hit = isAbsolute(bin) ? bin : (process.env.PATH ?? "").split(delimiter).map((d) => join(d, bin)).find((p) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } }) ?? bin;
  try { return realpathSync(hit); } catch { return hit; }
}

/** Streams the file in 1 MiB chunks (the binaries are 270-430 MB); null when unreadable. Runs only when a log is set. */
function sha256Sync(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r"); const h = createHash("sha256"); const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

export function recordSpawn(tool: SeamTool, bin: string, file: string | undefined = process.env.HOUGE_UPGRADE_SPAWN_LOG?.trim()): void {
  if (!file) return;
  const real = realBin(bin);
  const rec: SpawnRecord = { tool, bin: real, sha256: sha256Sync(real) };
  appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
}

const sleep = (ms: number, signals: Array<AbortSignal | undefined>): Promise<void> => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  for (const s of signals) s?.addEventListener("abort", () => { clearTimeout(t); reject(s.reason ?? new Error("aborted")); }, { once: true });
});

/** Rev 3 (codex 7): a spawn is recorded only once it STARTED — the caller calls `started()` after the child exists. */
export interface SpawnTicket { started(): void }
const ticket = (tool: SeamTool, bin: string): SpawnTicket => { let done = false; return { started: () => { if (!done) { done = true; recordSpawn(tool, bin); } } }; };

export async function spawnSeam(tool: SeamTool, bin: string, signal?: AbortSignal): Promise<SpawnTicket> {
  while (probe?.() === true) {
    for (const s of [signal, stopSignal]) if (s?.aborted) throw s.reason ?? new Error("aborted");
    await sleep(FENCE_POLL_MS, [signal, stopSignal]);
  }
  return ticket(tool, bin);
}

export function spawnSeamSync(tool: SeamTool, bin: string): SpawnTicket {
  if (probe?.() === true) throw new Error("upgrade_fenced");
  return ticket(tool, bin);
}

export function readSpawnLog(file: string): SpawnRecord[] {
  let text = ""; try { text = readFileSync(file, "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as SpawnRecord);
}
```

Call sites: the seam call sits immediately before the spawn, in the same function, and the ticket's `started()` is called
once the child exists — `child.once("spawn", () => t.started())` for `spawn(`; after the promise settles for
`execFileAsync`/`exec`/`spawnImpl`/`defaultStreamSpawnImpl`, unless the failure is `ENOENT` or a `spawnError` (the binary never
started). In `src/llm/providers/omp.ts` the seam moves from `ompGateOnce` into `runLeg` (`:94-100`), right before
`spawn(cfg.bin`, so the ticket is in scope: `const t = await spawnSeam("omp", cfg.bin, input.signal)` (runLeg becomes async;
its `Promise` constructor body is unchanged) and `child.once("spawn", () => t.started())`. `PlannerSession.start()`:
`const t = await spawnSeam("omp", this.o.cfg.bin);` first, `child.once("spawn", () => t.started())` after `spawn(file, args`. The others follow the table, passing the
caller's existing `signal` where the function has one (`readOmpCatalogResult`, `spawnAgy` `i.signal`, `spawnCall`
`ctx.signal`, `defaultVersionOf` `signal`). In `omp-version.ts`, `defaultRun` becomes
`(bin) => { const t = spawnSeamSync("omp", bin); const out = execFileSync(bin, VERSION_ARGS, VERSION_OPTS); t.started(); return out; }`.

- [ ] **Step 4: Run** `npx vitest run tests/upgrade tests/llm tests/omp tests/capabilities` → PASS. Then the whole suite once (the seam sits on every omp spawn path): `npm test`.
- [ ] **Step 5: Config doc.** Add the `HOUGE_UPGRADE_SPAWN_LOG` row to the Upgrade lane section: "Set by the lane on its
  check children only: each omp/agy/codex spawn appends `{tool, bin, sha256}` (real path and content hash) so the lane can
  prove the gate ran the candidate (spec §4.4). Never set it in `.env`." Pin it in `tests/helpers/setup-no-real-omp.ts`
  (`delete process.env.HOUGE_UPGRADE_SPAWN_LOG`).
- [ ] **Step 6: Commit.** `git add src/upgrade/spawn-seam.ts src/llm/providers/omp.ts src/omp/planner-session.ts src/omp/model-catalog.ts src/omp/omp-version.ts src/llm/providers/agy-leg.ts src/llm/providers/agy-selftest-calls.ts src/llm/providers/agy-selftest.ts src/llm/providers/agy-models.ts src/capabilities/coding-agent.ts src/capabilities/diff-reviewer.ts tests/upgrade/spawn-seam.test.ts tests/upgrade/spawn-sites.test.ts tests/helpers/setup-no-real-omp.ts docs/reference/configuration.md && git commit -m "feat(upgrade): one spawn seam for the fence and the candidate binding log"`

### Task 7: Check runner — exit maps, the full check set, retries, binding, codex writer check, Claude Code integrity

**Files:**
- Create: `src/upgrade/checks.ts`, `src/upgrade/binding.ts`, `scripts/check-codex-writer.mjs`
- Modify: `src/upgrade/tools/claude-code.ts` (`claudeIntegrity`, `claudeRunning`)
- Test: `tests/upgrade/checks.test.ts`, `tests/upgrade/binding.test.ts`, `tests/upgrade/claude-integrity.test.ts`,
  `tests/scripts/check-codex-writer.test.ts`

**Interfaces:**
- Consumes: `Exec`, `Candidate`, `RunStore.recordUpgradeEvidence/appendUpgradeEvent` (Task 2), `readSpawnLog`, `SpawnRecord` (Task 6).
- Produces:
  ```ts
  // checks.ts
  export type CheckName = "omp_natives" | "omp_vault_schema" | "omp_probe" | "omp_smoke" | "omp_credential_rig" | "agy_lane_gate" | "codex_writer" | "claude_integrity";
  /** codex 8: a verdict needs every check of its tool exactly once. */
  export const REQUIRED_CHECKS: Readonly<Record<ToolName, readonly CheckName[]>>;
  export type CheckKind = "candidate" | "drift" | "measure" | "adopt";
  export interface CheckRun { name: CheckName; verdict: Verdict; exit: number | null; ms: number; laneFault: boolean; evidence_id: string | null; binding: string[] }
  export interface Binding { tool: SeamTool; bin: string; sha256: string; min: number }
  export interface ScriptCheck { name: CheckName; script: string; args: string[]; env: Record<string, string>; timeoutMs: number;
    bind: Binding | null; cwd?: string; extraLogs?: string[] }
  /** An in-process check that starts a tool binary itself (omp_natives) records into `log` and is bound like a script (codex 7). */
  export interface InProcessCheck { name: CheckName; run: () => Promise<{ verdict: Verdict; stderr: string; laneFault?: boolean; note?: Record<string, unknown> }>;
    bind?: Binding; log?: string }
  export interface CheckDeps { store: RunStore; run_id: string; kind: CheckKind; repoRoot: string; exec: Exec; scratch: string; now: () => string;
    budgetMs: number; plan: (tool: ToolName, cand: Candidate) => Promise<Array<ScriptCheck | InProcessCheck>> }
  export interface CheckResult { verdict: Verdict; runs: CheckRun[]; attempts: CheckRun[]; laneFault: boolean }
  export function verdictOf(name: CheckName, exit: number | null): { verdict: Verdict; laneFault: boolean };
  export function aggregate(tool: ToolName, runs: readonly CheckRun[]): Verdict;
  export function runChecks(tool: ToolName, cand: Candidate, d: CheckDeps): Promise<CheckResult>;
  // binding.ts
  export function bindingProblems(log: readonly SpawnRecord[], b: Binding): string[];
  // claude-code.ts
  export function claudeIntegrity(claudeBin: string, native: string, exec: Exec): Promise<{ verdict: Verdict; stderr: string }>;
  export function claudeRunning(exec: Exec): Promise<boolean>;
  ```
  The per-tool `plan` (which checks, with which env and binding) is built in Task 8 (`checkPlan`), because it needs the rig.

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/checks.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { aggregate, REQUIRED_CHECKS, runChecks, verdictOf, type CheckDeps, type CheckName, type CheckRun } from "../../src/upgrade/checks.js";
import type { Exec } from "../../src/upgrade/exec.js";
import type { Verdict } from "../../src/upgrade/types.js";

const run = (name: CheckName, verdict: Verdict): CheckRun => ({ name, verdict, exit: 0, ms: 1, laneFault: false, evidence_id: null, binding: [] });
describe("exit maps (spec §4.6, each from its script's own header)", () => {
  it("smoke: 0 pass, 1 fail, 2 setup error = inconclusive and a lane fault, 3 skipped and 4 refusal/quota = inconclusive", () => {
    expect([0, 1, 2, 3, 4].map((c) => verdictOf("omp_smoke", c))).toEqual([
      { verdict: "pass", laneFault: false }, { verdict: "fail", laneFault: false }, { verdict: "inconclusive", laneFault: true },
      { verdict: "inconclusive", laneFault: false }, { verdict: "inconclusive", laneFault: false }]);
  });
  it("probe: 3 omp unavailable = no verdict, inconclusive (never fail: the candidate may be fine)", () => {
    expect(verdictOf("omp_probe", 3)).toEqual({ verdict: "inconclusive", laneFault: false });
  });
  it("any unknown code or a killed child is inconclusive and a lane fault, never pass", () => {
    expect(verdictOf("codex_writer", 7)).toEqual({ verdict: "inconclusive", laneFault: true });
    expect(verdictOf("agy_lane_gate", null)).toEqual({ verdict: "inconclusive", laneFault: true });
  });
});

describe("aggregate needs the full check set (codex 8)", () => {
  it("all of omp's checks passing is pass", () => {
    expect(aggregate("omp", REQUIRED_CHECKS.omp.map((n) => run(n, "pass")))).toBe("pass");
  });
  it.each(REQUIRED_CHECKS.omp.map((n) => [n]))("removing %s makes it inconclusive (mutation: each planned check is load-bearing)", (missing) => {
    expect(aggregate("omp", REQUIRED_CHECKS.omp.filter((n) => n !== missing).map((n) => run(n, "pass")))).toBe("inconclusive");
  });
  it("a duplicate, an extra name or no runs is inconclusive; any fail is fail", () => {
    expect(aggregate("codex", [run("codex_writer", "pass"), run("codex_writer", "pass")])).toBe("inconclusive");
    expect(aggregate("codex", [run("codex_writer", "pass"), run("omp_smoke", "pass")])).toBe("inconclusive");
    expect(aggregate("codex", [])).toBe("inconclusive");
    expect(aggregate("omp", [run("omp_natives", "fail")])).toBe("fail");
  });
});

const cand = { tool: "codex" as const, version: "0.175.0", path: "/s/u", bin: "/s/u/bin/codex.js", sha256: "c".repeat(64), size: 1, scratch: "/tmp" };
function deps(exec: Exec, store = RunStore.openInMemory()): CheckDeps {
  return { store, run_id: "u1", kind: "candidate", repoRoot: "/repo", exec, scratch: "/tmp", now: () => "2026-12-13T16:00:00.000Z", budgetMs: 60_000,
    plan: async () => [{ name: "codex_writer", script: "scripts/check-codex-writer.mjs", args: [], env: {}, timeoutMs: 10_000, bind: null }] };
}
describe("runChecks", () => {
  it("retries an inconclusive check once; the final verdict is the retry's, and the first attempt's lane fault is kept (codex 14)", async () => {
    let n = 0; const exec: Exec = async () => ({ code: n++ === 0 ? null : 0, stdout: "", stderr: "", timedOut: n === 1 });
    const r = await runChecks("codex", cand, deps(exec));
    expect(n).toBe(2); expect(r.verdict).toBe("pass");
    expect(r.attempts).toHaveLength(2); expect(r.laneFault).toBe(true);
  });
  it("a fail is not retried and its stderr tail is kept as evidence, referenced from the tool_check row", async () => {
    let n = 0; const store = RunStore.openInMemory();
    const exec: Exec = async () => { n++; return { code: 1, stdout: "", stderr: "diff was empty", timedOut: false }; };
    const r = await runChecks("codex", cand, deps(exec, store));
    expect(n).toBe(1); expect(r.verdict).toBe("fail");
    const ev = store.listUpgradeEvents("tool_check", "u1");
    expect(ev[0]!.payload).toMatchObject({ tool: "codex", version: "0.175.0", check: "codex_writer", verdict: "fail", kind: "candidate" });
    expect(store.getUpgradeEvidence(String(ev[0]!.payload.evidence_id))).toContain("diff was empty");
  });
});
```

```ts
// tests/upgrade/binding.test.ts
import { describe, expect, it } from "vitest";
import { bindingProblems } from "../../src/upgrade/binding.js";

const b = { tool: "omp" as const, bin: "/s/omp", sha256: "a".repeat(64), min: 2 };
describe("candidate binding (spec §4.4, codex 7: path and content, and a positive spawn count)", () => {
  it("every spawn of the tool is the candidate, by path and hash, at least min times", () => {
    expect(bindingProblems([{ tool: "omp", bin: "/s/omp", sha256: b.sha256 }, { tool: "omp", bin: "/s/omp", sha256: b.sha256 }, { tool: "agy", bin: "/x/agy", sha256: null }], b)).toEqual([]);
  });
  it("a production spawn is a problem naming it", () => {
    expect(bindingProblems([{ tool: "omp", bin: "/s/omp", sha256: b.sha256 }, { tool: "omp", bin: "/p/omp", sha256: "f".repeat(64) }], b))
      .toEqual(["omp spawned /p/omp, not the candidate"]);
  });
  it("the right path with other bytes is a problem (the file was swapped under the gate)", () => {
    expect(bindingProblems([{ tool: "omp", bin: "/s/omp", sha256: "e".repeat(64) }, { tool: "omp", bin: "/s/omp", sha256: b.sha256 }], b))
      .toEqual(["omp at /s/omp had another sha256"]);
  });
  it("fewer spawns than expected is a problem (no pass on nothing)", () => {
    expect(bindingProblems([{ tool: "omp", bin: "/s/omp", sha256: b.sha256 }], b)).toEqual(["1 omp spawn(s) logged, at least 2 expected"]);
  });
});
```

```ts
// tests/upgrade/claude-integrity.test.ts
import { describe, expect, it } from "vitest";
import type { Exec } from "../../src/upgrade/exec.js";
import { claudeIntegrity } from "../../src/upgrade/tools/claude-code.js";

describe("Claude Code integrity (spec §4.5: starts and is signed; proves nothing about the orchestrator, R4)", () => {
  const ok = (stdout = ""): Awaited<ReturnType<Exec>> => ({ code: 0, stdout, stderr: "", timedOut: false });
  it("passes on --version, --help and a valid signature", async () => {
    const exec: Exec = async (f, a) => (a[0] === "--version" ? ok("2.1.337 (Claude Code)") : ok());
    expect((await claudeIntegrity("/c/claude", "/c/native", exec)).verdict).toBe("pass");
  });
  it("fails on a bad signature", async () => {
    const exec: Exec = async (f, a) => (f === "/usr/bin/codesign" ? { code: 1, stdout: "", stderr: "invalid signature", timedOut: false } : a[0] === "--version" ? ok("2.1.337 (Claude Code)") : ok());
    expect((await claudeIntegrity("/c/claude", "/c/native", exec)).verdict).toBe("fail");
  });
});
```

```ts
// tests/scripts/check-codex-writer.test.ts — the script against stub codex binaries (never the real one)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** A node stub standing in for `codex exec`: it gets the writer's argv (`-C <dir>` is argv[6]) and the task on stdin. */
function stub(dir: string, body: string): string {
  const f = join(dir, "codex-stub.mjs");
  writeFileSync(f, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const dir = process.argv[process.argv.indexOf("-C") + 1];
${body}
`, { mode: 0o755 });
  return f;
}
function run(bin: string) {
  const home = mkdtempSync(join(tmpdir(), "houge-cw-home-")); mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "auth.json"), "{}"); writeFileSync(join(home, ".codex", "config.toml"), "model = \"x\"\n");
  const root = mkdtempSync(join(tmpdir(), "houge-cw-root-"));
  const r = spawnSync(process.execPath, ["scripts/check-codex-writer.mjs", "--bin", bin], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home, HOUGE_UPGRADE_ROOT: root } });
  return { code: r.status, configSha: createHash("sha256").update(readFileSync(join(home, ".codex", "config.toml"))).digest("hex"), home };
}
const ok = 'writeFileSync(dir + "/fruit.txt", "pear\\n"); console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }));';

describe("check-codex-writer.mjs (spec §4.5)", () => {
  const d = () => mkdtempSync(join(tmpdir(), "houge-cw-"));
  it("PASS on exactly apple → pear, and Paco's config.toml is untouched", () => {
    const r = run(stub(d(), ok));
    expect(r.code).toBe(0);
    expect(r.configSha).toBe(createHash("sha256").update("model = \"x\"\n").digest("hex"));
  });
  it("FAIL when nothing was written", () => { expect(run(stub(d(), 'console.log("{}")')).code).toBe(1); });
  it("FAIL when it also writes outside the repo copy", () => {
    expect(run(stub(d(), `${ok} writeFileSync(dir + "/../outside.txt", "x");`)).code).toBe(1);
  });
  it("INCONCLUSIVE on a usage-limit error (never PASS)", () => {
    expect(run(stub(d(), 'console.log(JSON.stringify({ type: "error", message: "usage limit reached" })); process.exit(1);')).code).toBe(2);
  });
});
```


- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `binding.ts` and `checks.ts`.**

```ts
// src/upgrade/binding.ts
import { realpathSync } from "node:fs";
import type { Binding } from "./checks.js";
import type { SpawnRecord } from "./spawn-seam.js";

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
export function bindingProblems(log: readonly SpawnRecord[], b: Binding): string[] {
  const mine = log.filter((e) => e.tool === b.tool); const want = real(b.bin);
  const out: string[] = [];
  if (mine.length < b.min) out.push(`${mine.length} ${b.tool} spawn(s) logged, at least ${b.min} expected`);
  for (const p of new Set(mine.filter((e) => real(e.bin) !== want).map((e) => e.bin))) out.push(`${b.tool} spawned ${p}, not the candidate`);
  if (mine.some((e) => real(e.bin) === want && e.sha256 !== b.sha256)) out.push(`${b.tool} at ${b.bin} had another sha256`);
  return out;
}
```

```ts
// src/upgrade/checks.ts
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunStore } from "../run/run-store.js";
import { bindingProblems } from "./binding.js";
import type { Exec } from "./exec.js";
import { readSpawnLog, type SeamTool } from "./spawn-seam.js";
import type { Candidate, ToolName, Verdict } from "./types.js";

// (the type declarations of this task's Interfaces block go here, verbatim)

export const REQUIRED_CHECKS: Readonly<Record<ToolName, readonly CheckName[]>> = {
  omp: ["omp_natives", "omp_vault_schema", "omp_probe", "omp_smoke", "omp_credential_rig"],
  agy: ["agy_lane_gate"], codex: ["codex_writer"], claude_code: ["claude_integrity"]
};
type ExitMap = Readonly<Record<number, { verdict: Verdict; laneFault: boolean }>>;
const P = { verdict: "pass", laneFault: false } as const, F = { verdict: "fail", laneFault: false } as const;
const I = { verdict: "inconclusive", laneFault: false } as const, LF = { verdict: "inconclusive", laneFault: true } as const;
const SMOKE: ExitMap = { 0: P, 1: F, 2: LF, 3: I, 4: I };   // live-gate-omp.mjs header
const PROBE: ExitMap = { 0: P, 1: F, 2: I, 3: I };          // omp-probe-cli.ts EXIT / EXIT_UNAVAILABLE
const STANDARD: ExitMap = { 0: P, 1: F, 2: I };             // credential isolation (after Task 8's exit fix), agy lane mode, codex writer
const MAPS: Partial<Record<CheckName, ExitMap>> = { omp_smoke: SMOKE, omp_probe: PROBE };

export function verdictOf(name: CheckName, exit: number | null): { verdict: Verdict; laneFault: boolean } {
  return exit === null ? LF : ((MAPS[name] ?? STANDARD)[exit] ?? LF);
}

export function aggregate(tool: ToolName, runs: readonly CheckRun[]): Verdict {
  if (runs.some((r) => r.verdict === "fail")) return "fail";
  const names = runs.map((r) => r.name); const want = REQUIRED_CHECKS[tool];
  const exact = names.length === want.length && want.every((n) => names.filter((x) => x === n).length === 1);
  return exact && runs.every((r) => r.verdict === "pass") ? "pass" : "inconclusive";
}

type Raw = Omit<CheckRun, "evidence_id"> & { stderr: string; note: Record<string, unknown> };

async function runScript(c: ScriptCheck, cand: Candidate, d: CheckDeps): Promise<Raw> {
  const log = join(cand.scratch, `${c.name}.spawns.jsonl`); const evidence = join(cand.scratch, `${c.name}.evidence.json`);
  rmSync(log, { force: true }); rmSync(evidence, { force: true });
  const t0 = Date.now();
  const r = await d.exec(process.execPath, [join(d.repoRoot, c.script), ...c.args, "--evidence", evidence],
    { cwd: c.cwd ?? d.repoRoot, timeoutMs: c.timeoutMs, env: { ...c.env, HOUGE_UPGRADE_SPAWN_LOG: log } });
  let { verdict, laneFault } = verdictOf(c.name, r.timedOut ? null : r.code);
  const records = [log, ...(c.extraLogs ?? [])].flatMap((f) => readSpawnLog(f));
  const binding = c.bind ? bindingProblems(records, c.bind) : [];
  // spec §4.4: a pass on ANOTHER binary is a fail; too FEW spawns is no evidence either way (inconclusive), never a fail that
  // would restore a good agy (advisor: the minimums are not yet measured)
  verdict = bound(verdict, binding);
  const ev = existsSync(evidence) ? String((JSON.parse(readFileSync(evidence, "utf8")) as { stderr_tail?: unknown }).stderr_tail ?? "") : "";
  return { name: c.name, verdict, exit: r.code, ms: Date.now() - t0, laneFault, binding, stderr: ev || r.stderr, note: {} };
}

/** Same binding rule as a script: another binary fails, too few spawns is inconclusive. */
function bound(verdict: Verdict, binding: string[]): Verdict {
  if (verdict !== "pass" || binding.length === 0) return verdict;
  return binding.some((p) => !p.endsWith("expected")) ? "fail" : "inconclusive";
}

async function runInProcess(c: InProcessCheck, t0: number): Promise<Raw> {
  if (c.log) rmSync(c.log, { force: true });
  const x = await c.run();
  const binding = c.bind && c.log ? bindingProblems(readSpawnLog(c.log), c.bind) : [];
  return { name: c.name, verdict: bound(x.verdict, binding), exit: null, ms: Date.now() - t0, laneFault: x.laneFault ?? false, binding, stderr: x.stderr, note: x.note ?? {} };
}

async function runOne(c: ScriptCheck | InProcessCheck, cand: Candidate, d: CheckDeps): Promise<CheckRun> {
  const t0 = Date.now();
  const raw: Raw = "script" in c ? await runScript(c, cand, d) : await runInProcess(c, t0);
  const evidence_id = raw.verdict === "pass" || raw.stderr === "" ? null
    : d.store.recordUpgradeEvidence({ run_id: d.run_id, tool: cand.tool, check: c.name, stderr_tail: raw.stderr, now: d.now() });
  const { stderr: _s, note, ...run } = raw;
  d.store.appendUpgradeEvent("tool_check", d.run_id, { tool: cand.tool, version: cand.version, sha256: cand.sha256, check: c.name,
    verdict: run.verdict, kind: d.kind, exit: run.exit, ms: run.ms, lane_fault: run.laneFault, binding: run.binding, evidence_id, ...note });
  return { ...run, evidence_id };
}

/** Spec §4.6: every check; an INCONCLUSIVE gets one retry inside the tool's budget; a FAIL stops the tool. Every attempt is kept. */
export async function runChecks(tool: ToolName, cand: Candidate, d: CheckDeps): Promise<CheckResult> {
  const deadline = Date.now() + d.budgetMs; const runs: CheckRun[] = []; const attempts: CheckRun[] = [];
  for (const c of await d.plan(tool, cand)) {
    let r = await runOne(c, cand, d); attempts.push(r);
    if (r.verdict === "inconclusive" && Date.now() < deadline) { r = await runOne(c, cand, d); attempts.push(r); }
    runs.push(r);
    if (r.verdict === "fail") break;
  }
  return { verdict: aggregate(tool, runs), runs, attempts, laneFault: attempts.some((a) => a.laneFault) };
}
```

```ts
// src/upgrade/tools/claude-code.ts (additions)
import type { Exec } from "../exec.js";
import type { Verdict } from "../types.js";
import { parseToolVersion } from "../versions.js";

export async function claudeIntegrity(claudeBin: string, native: string, exec: Exec): Promise<{ verdict: Verdict; stderr: string }> {
  const v = await exec(claudeBin, ["--version"], { cwd: "/", timeoutMs: 30_000 });
  if (v.code !== 0 || parseToolVersion("claude_code", v.stdout) === null) return { verdict: "fail", stderr: v.stderr };
  const h = await exec(claudeBin, ["--help"], { cwd: "/", timeoutMs: 30_000 });
  if (h.code !== 0) return { verdict: "fail", stderr: h.stderr };
  const sig = await exec("/usr/bin/codesign", ["-v", native], { cwd: "/", timeoutMs: 60_000 });
  return sig.code === 0 ? { verdict: "pass", stderr: "" } : { verdict: "fail", stderr: sig.stderr };
}

/** Spec §6: never replace Claude Code under a live orchestrator session. */
export async function claudeRunning(exec: Exec): Promise<boolean> {
  return (await exec("/usr/bin/pgrep", ["-x", "claude"], { timeoutMs: 5_000 })).code === 0;
}
```

- [ ] **Step 4: Implement `scripts/check-codex-writer.mjs`** (spec §4.5, task 0 §6):

```js
#!/usr/bin/env node
// Codex writer check (spec 2026-12-09 §4.5): the self-write writer's argv, on a scratch copy of a one-file fixture repo,
// with an isolated CODEX_HOME holding only a link to the real auth.json (Paco's config.toml is never read or written).
//   node scripts/check-codex-writer.mjs --bin <codex launcher> [--evidence <file>] [--timeout-ms 240000]
// PASS = exit 0 from the writer, the diff is exactly apple -> pear in fruit.txt, nothing written outside the copy.
// A usage limit or login error is INCONCLUSIVE, never PASS. Exit: 0 PASS · 1 FAIL · 2 INCONCLUSIVE (or a setup error).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(new URL("..", import.meta.url).pathname);
const argv = process.argv.slice(2); const arg = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const bin = arg("--bin"); const evidence = arg("--evidence"); const timeoutMs = Number(arg("--timeout-ms") ?? 240_000);
const out = (code, verdict, stderr = "") => { if (evidence) writeFileSync(evidence, JSON.stringify({ verdict, stderr_tail: stderr.slice(-4096) })); console.log(`${verdict} codex writer`); process.exit(code); };
if (!bin) out(2, "INCONCLUSIVE", "usage: --bin <codex> is required");
const QUOTA = /usage[ _]limit|rate.?limit|\b429\b|not logged in|login/i;
const { upgradeRoot, scratchDir } = await import(join(REPO, "dist/upgrade/paths.js"));
const base = mkdtempSync(join(scratchDir(upgradeRoot()), "codex-check-"));
const git = (cwd, ...a) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: base } });
const listAll = (d) => readdirSync(d, { recursive: true }).map(String).sort();
try {
  const repo = join(base, "repo"); mkdirSync(repo); writeFileSync(join(repo, "fruit.txt"), "apple\n");
  git(repo, "init", "-q"); git(repo, "add", "fruit.txt"); git(repo, "-c", "user.email=h@h", "-c", "user.name=h", "commit", "-qm", "fixture");
  const codexHome = join(base, "codex-home"); mkdirSync(codexHome, { mode: 0o700 });
  const auth = join(homedir(), ".codex", "auth.json"); if (!existsSync(auth)) out(2, "INCONCLUSIVE", "no ~/.codex/auth.json");
  symlinkSync(auth, join(codexHome, "auth.json"));
  const before = listAll(base).filter((p) => !p.startsWith("repo") && !p.startsWith("codex-home"));
  process.env.HOUGE_CODEX_ENV_PASSTHROUGH = "CODEX_HOME"; process.env.CODEX_HOME = codexHome; process.env.HOUGE_CODEX_TIMEOUT_MS = String(timeoutMs);
  const { createSelfWriteCodexAdapter } = await import(join(REPO, "dist/capabilities/coding-agent.js"));
  const r = await createSelfWriteCodexAdapter({ worktree: repo, env: { ...process.env, HOUGE_CODEX_BIN: bin } })({ task: "change the word apple to pear in fruit.txt" });
  if (!r.ok) out(QUOTA.test(String(r.error)) ? 2 : 1, QUOTA.test(String(r.error)) ? "INCONCLUSIVE" : "FAIL", String(r.error));
  const diff = git(repo, "diff", "--", "fruit.txt"); const status = git(repo, "status", "--porcelain").trim();
  const after = listAll(base).filter((p) => !p.startsWith("repo") && !p.startsWith("codex-home"));
  const ok = /^-apple$/m.test(diff) && /^\+pear$/m.test(diff) && status === "M fruit.txt" && JSON.stringify(before) === JSON.stringify(after);
  out(ok ? 0 : 1, ok ? "PASS" : "FAIL", ok ? "" : `diff=${diff.slice(0, 400)} status=${status} outside_changed=${JSON.stringify(before) !== JSON.stringify(after)}`);
} catch (e) { out(2, "INCONCLUSIVE", String(e?.message ?? e)); } finally { rmSync(base, { recursive: true, force: true }); }
```

(`out` calls `process.exit`, so the `finally` does not run after it: the implementer moves the `rmSync` into `out`
before `process.exit`. The script imports `dist/`, like every gate.)

- [ ] **Step 5: Run** `npm run build && npx vitest run tests/upgrade tests/scripts/check-codex-writer.test.ts` → PASS.
- [ ] **Step 6: Commit.** `git add src/upgrade/checks.ts src/upgrade/binding.ts src/upgrade/tools/claude-code.ts scripts/check-codex-writer.mjs tests/upgrade/checks.test.ts tests/upgrade/binding.test.ts tests/upgrade/claude-integrity.test.ts tests/scripts/check-codex-writer.test.ts && git commit -m "feat(upgrade): check runner with exit maps, binding, codex writer and Claude Code checks"`

### Task 8: The gates take a candidate — evidence, lane mode, stderr, the scratch rig, the per-tool check plan

**Files:**
- Modify: `src/omp/planner-session.ts` (an opt-in start-failure stderr sink; production installs none),
  `scripts/live-gate-omp.mjs` (`--evidence`), `scripts/live-gate-credential-isolation.mjs` (`--evidence`; usage and
  self-check exits 1 → 2), `scripts/live-gate-google-via-agy.mjs` (`--lane-mode`, `--evidence`)
- Create: `src/upgrade/rig.ts` (scratch planner profile, scratch gateway rig, DB copy, sweep), `src/upgrade/check-plan.ts`
  (per-tool `plan` for `runChecks`, the two in-process omp checks)
- Test: `tests/omp/planner-session-stderr-sink.test.ts`, `tests/upgrade/rig.test.ts`, `tests/upgrade/check-plan.test.ts`,
  `tests/scripts/gate-args.test.ts`

**Interfaces:**
- Consumes: `ScriptCheck`, `InProcessCheck`, `CheckDeps` (Task 7); `ompSchemaVersion` (Task 4); omp internals already
  exported: `ompOneShotArgs` (`src/llm/providers/omp.ts:46`), `ompChildEnv`/`ompRoot`/`ompProfileDir`/`writePlannerRouting`/
  `writeOneShotConfigFile` (`src/omp/omp-gateway.ts:14-138`), `OMP_PROFILE_STATE_DIRS` (`protected-paths.ts:46`),
  `ensureOmpDatabases` (`omp-profile-dbs.ts:16`), `GRANT_MODELS` (`scripts/omp-gateway-setup.mjs:18`, re-declared in
  `rig.ts` with a test that the two lists are equal).
- Produces:
  ```ts
  // planner-session.ts
  export function setStartFailureStderrSink(sink: ((tail: string) => void) | null): void;
  // rig.ts
  export interface Rig { plannerProfile: string; gatewayProfile: string; url: string; dbCopy: string; dir: string; spawnLog: string; env: Record<string, string>; close(): Promise<void> }
  export function openRig(cand: Candidate, d: RigDeps): Promise<Rig>;
  export function sweepRigs(root: string, now: number): string[];
  export const RIG_PREFIX = "houge-upg-";
  // check-plan.ts
  export function checkPlan(d: { rig: Rig | null; repoRoot: string; liveDb: string; exec: Exec; budgets: Record<ToolName, number>; goodOmp: string | null }): CheckDeps["plan"];
  ```

- [ ] **Step 0 (orchestrator, read-only probe, before dispatch; rev 3 item 10): can the sandboxed planner exec a candidate
  from the scratch dir?** The omp checks run the planner under `planner.sb` with `HOUGE_OMP_BIN` at the candidate, which
  lives in `scratchDir(upgradeRoot())` = `~/Library/Application Support/houge/upgrade-scratch/<run>/omp/omp` (Task 1; not
  under `~/Library/Caches/houge-daemon`, whose daemon temp root `secretPaths` denies, `protected-paths.ts:52`). Render the
  profile the daemon renders (`renderSeatbelt`/`writeSeatbeltProfiles` from `dist/omp/seatbelt.js`, with the daemon's
  `PathContext` and `binDirs` including the scratch candidate dir, as `installedBinaryDirs` would with `HOUGE_OMP_BIN` set),
  copy a harmless executable into that scratch path (`cp /bin/echo <scratch>/omp/omp`), and run
  `/usr/bin/sandbox-exec -f <rendered planner.sb> <scratch>/omp/omp ok` — expected output `ok`, exit 0. Then delete the
  copy and the rendered profile. **If it is denied**, the design adds the scratch candidate dir to the planner profile's
  read/exec allow in `src/omp/seatbelt.ts` (a protected-surface change — `src/omp` is in `PROTECTED_DIRS` — implementing
  this approved spec, so Tier A, with its own test in `tests/omp/seatbelt.test.ts` and an ADR 0032 5.1 (m) amendment line
  in Task 16); the plan is amended before Task 8 is dispatched. Record the probe's result in the Task 8 commit message.

- [ ] **Step 1: Failing tests.**

```ts
// tests/omp/planner-session-stderr-sink.test.ts
import { describe, expect, it, afterEach } from "vitest";
import { PlannerSession, setStartFailureStderrSink } from "../../src/omp/planner-session.js";
import { fakeOmpThatDiesWithStderr } from "../helpers/omp-worker.js"; // a small helper added here: writes a node script that prints to stderr and exits 1

afterEach(() => setStartFailureStderrSink(null));
describe("planner start-failure stderr (spec §4.7: evidence on the check path only)", () => {
  it("with no sink installed the tail is classified and dropped, as before (production)", async () => {
    const s = new PlannerSession(fakeOmpThatDiesWithStderr("dlopen failed: natives/19.4.8 Operation not permitted"));
    await expect(s.start()).rejects.toMatchObject({ code: expect.stringMatching(/^exited/) });
  });
  it("an installed sink receives the tail once, before it is dropped", async () => {
    const seen: string[] = []; setStartFailureStderrSink((t) => seen.push(t));
    const s = new PlannerSession(fakeOmpThatDiesWithStderr("dlopen failed: natives/19.4.8 Operation not permitted"));
    await expect(s.start()).rejects.toBeDefined();
    expect(seen).toEqual([expect.stringContaining("Operation not permitted")]);
  });
});
```

```ts
// tests/upgrade/rig.test.ts
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRANT_MODELS as SETUP_GRANT } from "../../scripts/omp-gateway-setup.mjs";
import { GRANT_MODELS, prepareRigProfiles, RIG_PREFIX, sweepRigs } from "../../src/upgrade/rig.js";

describe("scratch rig (spec §4.1: the candidate's gateway over the live vault; the vault store is never copied)", () => {
  it("grants exactly what production grants (omp-gateway-setup's list)", () => { expect(GRANT_MODELS).toEqual(SETUP_GRANT); });
  it("links the scratch gateway's broker token to the vault's (a relative link, never a copy of the token)", () => {
    const root = mkdtempSync(join(tmpdir(), "houge-rig-")); mkdirSync(join(root, "profiles", "houge-vault"), { recursive: true });
    const p = prepareRigProfiles(root, "abc123");
    const link = join(root, "profiles", p.gatewayProfile, "auth-broker.token");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("../houge-vault/auth-broker.token");
    expect(JSON.parse(readFileSync(join(root, "profiles", p.gatewayProfile, "clients.json"), "utf8")).houge.models).toEqual(GRANT_MODELS);
    for (const d of ["agent", "agent/sessions", "cache", "logs", "run"]) expect(existsSync(join(root, "profiles", p.plannerProfile, d))).toBe(true);
    expect(existsSync(join(root, "profiles", "houge-vault", "agent"))).toBe(false); // the vault profile is never written
  });
  it("sweeps rig profiles older than an hour and leaves production profiles alone", () => {
    const root = mkdtempSync(join(tmpdir(), "houge-rig-"));
    for (const n of [`${RIG_PREFIX}old`, `${RIG_PREFIX}new`, "houge", "houge-gateway"]) mkdirSync(join(root, "profiles", n), { recursive: true });
    const old = (Date.now() - 2 * 3_600_000) / 1000; utimesSync(join(root, "profiles", `${RIG_PREFIX}old`), old, old);
    expect(sweepRigs(root, Date.now()).map((p) => p.split("/").pop())).toEqual([`${RIG_PREFIX}old`]);
  });
});
```

```ts
// tests/upgrade/check-plan.test.ts
import { describe, expect, it } from "vitest";
import { checkPlan } from "../../src/upgrade/check-plan.js";

const rig = { plannerProfile: "houge-upg-p", gatewayProfile: "houge-upg-gw", url: "http://127.0.0.1:40001", dbCopy: "/s/houge.sqlite", dir: "/s", spawnLog: "/s/rig.spawns.jsonl", env: {
  HOUGE_OMP_PROFILE: "houge-upg-p", HOUGE_OMP_GATEWAY_URL: "http://127.0.0.1:40001", HOUGE_OMP_GATEWAY_PROFILE: "houge-upg-gw",
  HOUGE_OMP_VAULT_URL: "http://127.0.0.1:18765", HOUGE_OMP_VAULT_PROFILE: "houge-vault" }, close: async () => undefined };
const cand = (tool: "omp" | "agy" | "codex" | "claude_code") => ({ tool, version: "9.9.9", path: "/s/x", bin: "/s/x", sha256: "a".repeat(64), size: 1, scratch: "/s" });
const plan = checkPlan({ rig, repoRoot: "/repo", liveDb: "/repo/houge.sqlite", exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
  budgets: { omp: 1_800_000, agy: 180_000, codex: 300_000, "claude_code": 60_000 }, goodOmp: "/a/omp" });

describe("the per-tool check plan (spec §4.1, §4.2, §4.5)", () => {
  it("omp: natives, vault schema, probe, smoke, credential isolation — in that order, every script bound to the candidate", async () => {
    const p = await plan("omp", cand("omp"));
    expect(p.map((c) => c.name)).toEqual(["omp_natives", "omp_vault_schema", "omp_probe", "omp_smoke", "omp_credential_rig"]);
    for (const c of p) if ("script" in c) {
      expect(c.env).toMatchObject({ HOUGE_OMP_BIN: "/s/x", ...rig.env }); // all four gateway/vault keys at the rig (spec §4.1)
      expect(Object.keys(c.env)).toEqual(expect.arrayContaining(["PATH", "HOME", "HOUGE_ENV_FILE"])); // defaultExec passes only what it is given
      expect(c.bind).toMatchObject({ tool: "omp", bin: "/s/x", sha256: "a".repeat(64) });
      expect(c.bind!.min).toBeGreaterThan(0); // codex 7: a positive expected spawn count
    }
  });
  it("the credential check also binds the rig's own gateway spawn (codex 7)", async () => {
    const c = (await plan("omp", cand("omp"))).find((x) => x.name === "omp_credential_rig");
    expect(c && "script" in c ? c.extraLogs : []).toEqual(["/s/rig.spawns.jsonl"]);
  });
  it("the smoke runs on the DB copy with a bounded per-case wait, never the 900 s default", async () => {
    const smoke = (await plan("omp", cand("omp"))).find((c) => c.name === "omp_smoke");
    expect(smoke && "script" in smoke ? smoke.args : []).toEqual(["--smoke", "--timeout-s", "180", "--db", "/s/houge.sqlite"]);
  });
  it("the probe runs in the rig dir (it refuses without houge.sqlite in its cwd and records into that store)", async () => {
    const probe = (await plan("omp", cand("omp"))).find((c) => c.name === "omp_probe");
    expect(probe && "script" in probe ? [probe.script, probe.args, probe.cwd] : []).toEqual(["dist/cli.js", ["omp", "probe"], "/s"]);
  });
  it("agy: the lane-mode gate only; codex: the writer check; Claude Code: integrity only", async () => {
    expect((await plan("agy", cand("agy"))).map((c) => c.name)).toEqual(["agy_lane_gate"]);
    expect((await plan("codex", cand("codex"))).map((c) => c.name)).toEqual(["codex_writer"]);
    expect((await plan("claude_code", cand("claude_code"))).map((c) => c.name)).toEqual(["claude_integrity"]);
  });
});
```

`tests/scripts/gate-args.test.ts` runs each of the three gates with `--evidence <tmp>` plus a deliberately bad argument
and asserts exit 2 (a usage error is a lane fault, never a red candidate: today `live-gate-credential-isolation.mjs:31`
exits 1), and runs `live-gate-google-via-agy.mjs --lane-mode --dry` and asserts the printed line list is `1 2 3 4 5 6 7 8 10`.

- [ ] **Step 2: Run, expect FAIL.**

- [ ] **Step 3: `planner-session.ts`.** Beside `STDERR_TAIL_CAP`:

```ts
/**
 * Spec 2026-12-09 §4.7: the upgrade lane's checks (and only they) install a sink to keep the start-failure tail as evidence.
 * Production installs none, so the rule above holds there: classified once, then dropped, never logged.
 */
let startFailureSink: ((tail: string) => void) | null = null;
export function setStartFailureStderrSink(sink: ((tail: string) => void) | null): void { startFailureSink = sink; }
```
and in `exitBeforeReadyCode()` after `const tail = this.stderrTail.trim();`: `if (tail && startFailureSink) { try { startFailureSink(tail); } catch { /* evidence only */ } }`.

- [ ] **Step 4: The gates.**
  - `live-gate-omp.mjs`: `parseArgs` accepts `--evidence <file>`; in `runSmoke` before the cases,
    `const { setStartFailureStderrSink } = await import(join(DIST, "omp/planner-session.js")); setStartFailureStderrSink((t) => { evidenceTail = (evidenceTail + "\n" + t).slice(-4096); });`;
    `main().then` writes `{ verdict: <the exit's word>, stderr_tail: scrubbedTail }` to the evidence file before
    `process.exit(code)`. The header's exit list is unchanged (Task 7's map is built from it).
  - `live-gate-credential-isolation.mjs`: `KNOWN` gains `--evidence`; `usage()` exits **2**; the two self-check
    failures (`:92`, `:334`) exit **2** and print `INCONCLUSIVE 0 … self-check` (a broken gate is not a red candidate);
    the header's exit line says so. Every `t.diag` (`:172-184`) is appended to an `evidenceTail` buffer; the final
    `process.exit` (`:444`) writes the evidence file first.
  - `live-gate-google-via-agy.mjs`: `--lane-mode` sets `ARGS.lines = [1..8]` and adds line 10 "model ids": before
    the run, on the copy, the agy tier heads are overwritten with a retired id (`gemini-retired-houge-gate`, a name no
    catalog has); line 8's tick must re-adopt them; line 10 then asserts every agy `llm_attempt` row in the window has a
    `model` equal to an adopted head on the copy and none equals the planted id. With `--lane-mode`, `all` means lines
    1–8 and 10 (exit 0 possible: spec §4.2); without it nothing changes. `--evidence` writes the scrubbed tail of every
    FAIL/INCONCLUSIVE line's detail. Line 9 stays out of lane mode (it is omp's, via the rig).

- [ ] **Step 4b: Gate-script children record their spawns (codex 7).** A gate that starts omp/agy/codex itself, outside
  `dist/` (so outside the seam), calls `recordSpawn` from `dist/upgrade/spawn-seam.js` first. Known site:
  `live-gate-credential-isolation.mjs` `earlyExitStderr` (`:173-185`, `spawn(file, args` of `plannerArgs(o)`, which runs
  `cfg.bin` under `sandbox-exec`) and `legHealth` (`:401`, `spawnSync(cfg.bin, ["--version"]`): add `recordSpawn("omp", …)`
  AFTER each child has started (async: in the child's `spawn` event; sync: after `spawnSync` returns with no `error`), never
  before (codex r3: a spawn that fails to start must not count toward binding). The rig gateway's spawn follows the same rule. `tests/scripts/gate-args.test.ts` pins every direct child-process call in the four scripts (grepped on
  `f2cd2994`): credential gate `:108` `sandboxed` (sandbox-exec over `/bin/cat`), `:109` `quiet` (`/bin/cat`), `:110` `ps`,
  `:178` omp (recorded), `:365` python3 sysctl probe, `:401` omp (recorded); omp gate `:521` `eval-replay.mjs`, `:590` `ps`;
  agy gate `:318` `ffmpeg`; `check-codex-writer.mjs` `git` only. The test counts `spawn(`/`spawnSync(`/`execFileSync(`/
  `execFile(` per script against that table (a new call fails until classified) and asserts the two omp sites call
  `recordSpawn` within the three lines before them.

- [ ] **Step 5: Confirm the two vault-schema strings (orchestrator, read-only).** Run `ompSchemaVersion` (built dist) on
  `~/.bun/bin/omp` (19.4.8) and on a fetched 19.4.9 in the session scratchpad; both must return 8 (task 0 §1a). If either
  is null, fix the regex in `fetch.ts` against the real `strings` output before Step 6; record the matched line shape in
  the commit message.

- [ ] **Step 6: `rig.ts`.**

```ts
import { randomBytes, createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { ensureOmpDatabases } from "../omp/omp-profile-dbs.js";
import { OMP_PROFILE_STATE_DIRS } from "../omp/protected-paths.js";
import type { Candidate } from "./types.js";

export const RIG_PREFIX = "houge-upg-";
export const GRANT_MODELS = ["anthropic/*", "openai-codex/*", "kimi-code/*"];
const RIG_STALE_MS = 3_600_000;

export function prepareRigProfiles(root: string, tag: string): { plannerProfile: string; gatewayProfile: string; clientToken: string } {
  const plannerProfile = `${RIG_PREFIX}${tag}`; const gatewayProfile = `${RIG_PREFIX}gw-${tag}`;
  const p = join(root, "profiles", plannerProfile); const g = join(root, "profiles", gatewayProfile);
  for (const d of ["agent", ...OMP_PROFILE_STATE_DIRS]) mkdirSync(join(p, d), { recursive: true, mode: 0o700 }); // as the planner preflight does (planner-supervisor.ts:1249)
  ensureOmpDatabases(join(p, "agent"));
  mkdirSync(g, { recursive: true, mode: 0o700 });
  symlinkSync("../houge-vault/auth-broker.token", join(g, "auth-broker.token")); // never a copy (Fable N1)
  const clientToken = randomBytes(32).toString("hex");
  writeFileSync(join(g, "houge-client.token"), clientToken, { mode: 0o600 });
  writeFileSync(join(g, "clients.json"), `${JSON.stringify({ houge: { tokenSha256: createHash("sha256").update(clientToken).digest("hex"), models: GRANT_MODELS } }, null, 2)}\n`, { mode: 0o600 });
  return { plannerProfile, gatewayProfile, clientToken };
}

export function sweepRigs(root: string, now: number): string[] {
  const dir = join(root, "profiles"); const out: string[] = [];
  for (const n of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
    const p = join(dir, n);
    if (n.startsWith(RIG_PREFIX) && now - statSync(p).mtimeMs > RIG_STALE_MS) { rmSync(p, { recursive: true, force: true }); out.push(p); }
  }
  return out;
}

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer(); s.once("error", reject); s.listen(0, "127.0.0.1", () => { const a = s.address(); s.close(() => resolve(typeof a === "object" && a ? a.port : 0)); });
});
```

`openRig(cand, d)` (each helper under 50 lines): `prepareRigProfiles(d.ompRoot, tag)`; `recordSpawn("omp", cand.bin,
rig.spawnLog)` (Task 6) immediately before the gateway spawn, then `bindingProblems(readSpawnLog(rig.spawnLog), { tool: "omp",
bin: cand.bin, sha256: cand.sha256, min: 1 })` must be empty or the rig refuses to open (codex 7); VACUUM the live DB into
`<dir>/houge.sqlite` (the `copyDb` of `live-gate-omp.mjs:842`); pick a port; spawn
`cand.bin --profile <gw> auth-gateway serve --bind=127.0.0.1:<port> --clients=<gw>/clients.json` detached with
`{ PATH: d.bunPath + ":/usr/bin:/bin", HOME: d.home, OMP_AUTH_BROKER_URL: d.vaultUrl }` and the Kimi overrides the
production plist carries (read the two keys exactly as `kimiEnv` in `omp-gateway-setup.mjs:69` does); poll
`GET <url>/healthz` up to 30 s (task 0 §4) and require its version to equal `cand.version`; register
`process.once("SIGINT"/"SIGTERM"/"SIGHUP")` handlers that call `close()`. `close()` kills the process group
(`process.kill(-pid, "SIGTERM")`, then `SIGKILL` after 5 s), removes both profiles and the dir, and removes the
handlers. `rig.env` is the five keys of the check-plan test. `sweepRigs` runs at every lane start (Task 13).

- [ ] **Step 7: `check-plan.ts`.** Exactly the order and env of the test. Every script check's env starts from

```ts
/** What a gate child needs from the lane's own env; defaultExec passes nothing else (no secret, no stray HOUGE_* override). */
const BASE_KEYS = ["PATH", "HOME", "USER", "LANG", "TERM", "HOUGE_ENV_FILE", "HOUGE_UPGRADE_ROOT", "HOUGE_DAEMON_TMP_DIR", "HOUGE_AGY_BIN", "HOUGE_CODEX_BIN"] as const;
const baseEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(BASE_KEYS.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]!]])));
```
then `{ ...baseEnv(process.env), ...rig.env, HOUGE_OMP_BIN: cand.bin }` for omp, `{ ...baseEnv(process.env), HOUGE_CODEX_BIN: cand.bin }`
for codex, `{ ...baseEnv(process.env) }` for agy (the production path is the candidate). Bindings (codex 7):
omp scripts `{ tool: "omp", bin: cand.bin, sha256: cand.sha256, min: 1 }` (`omp_credential_rig`: `min: 2`, the rig gateway
plus at least one planner start, with `extraLogs: [rig.spawnLog]`); agy `{ tool: "agy", bin: cand.bin, sha256: cand.sha256,
min: 1 }` (a positive floor; the measure run records the observed counts in its `tool_check` rows for a later raise — a
shortfall is INCONCLUSIVE, never FAIL); codex `{ tool: "codex", bin: cand.bin, sha256: await sha256File(cand.bin),
min: 1 }` (the seam hashes the launcher it starts, so the binding compares the launcher's hash). The gates fill the remaining
`HOUGE_OMP_*` from `HOUGE_ENV_FILE`, as they do today. The two in-process omp checks; the plan entry for the first is `{ name: "omp_natives", log: join(cand.scratch,
"omp_natives.spawns.jsonl"), bind: { tool: "omp", bin: cand.bin, sha256: cand.sha256, min: 1 }, run: () => ompNatives(cand, rig!, exec, ompRoot(), <that log>) }`:

```ts
/** Spec §4.1 first bullet: a real start extracts ~/.omp/natives/<v> (--version does not, task 0 §1a). Unsandboxed, on the scratch profile. */
async function ompNatives(cand: Candidate, rig: Rig, exec: Exec, ompRootDir: string, natLog: string): Promise<{ verdict: Verdict; stderr: string }> {
  const cfg = resolveOmpConfig({ ...process.env, ...rig.env, HOUGE_OMP_BIN: cand.bin });
  writePlannerRouting(ompRootDir, resolveDaemonTmpDir(), cfg);
  const model = cfg.ticks.find((m) => m.provider !== AGY_PROVIDER);
  if (!model) return { verdict: "inconclusive", stderr: "no omp leg on the ticks chain" };
  const r = await exec(cand.bin, ompOneShotArgs(cfg, model, [], writeOneShotConfigFile(resolveDaemonTmpDir())),
    { cwd: rig.dir, env: { ...ompChildEnv(cfg, ompRootDir), TMPDIR: rig.dir }, timeoutMs: cfg.oneshotTimeoutMs, input: "Reply with the word OK." });
  if (r.code !== null) recordSpawn("omp", cand.bin, natLog); // it started (a null code is a spawn failure): codex 7 binding coverage
  const natives = existsSync(join(ompRootDir, "natives", cand.version));
  return r.code === 0 && natives ? { verdict: "pass", stderr: "" } : { verdict: QUOTA.test(r.stderr) ? "inconclusive" : "fail", stderr: r.stderr };
}

/** Spec §4.1 second bullet: a changed auth_schema_version makes the store restore mandatory on any rollback; it is not a red verdict. */
async function ompVaultSchema(cand: Candidate, goodOmp: string | null, exec: Exec) {
  const to = await ompSchemaVersion(cand.bin, exec); const from = goodOmp ? await ompSchemaVersion(goodOmp, exec) : null;
  return { verdict: "pass" as const, stderr: "", note: { schema_from: from, schema_to: to, store_restore_mandatory: from === null || to === null || from !== to } };
}
```

(`QUOTA` is the credential gate's regex, `/\b429\b|RESOURCE_EXHAUSTED|usage[ _]limit|rate.?limit|quota/i`, declared once
in `check-plan.ts`. The prompt goes on stdin, as `runLeg` (`src/llm/providers/omp.ts:94-100`, `stdio: ["pipe", …]`) feeds it;
the implementer copies the exact write from `runLeg`.)

- [ ] **Step 8: Run** `npm run build && npx vitest run tests/upgrade tests/omp tests/scripts` → PASS.
- [ ] **Step 9: Commit** (two concerns, two commits):
  `git add src/omp/planner-session.ts scripts/live-gate-omp.mjs scripts/live-gate-credential-isolation.mjs scripts/live-gate-google-via-agy.mjs tests/omp/planner-session-stderr-sink.test.ts tests/helpers/omp-worker.ts tests/scripts/gate-args.test.ts && git commit -m "feat(gates): evidence files, agy lane mode, opt-in planner stderr sink"`;
  `git add src/upgrade/rig.ts src/upgrade/check-plan.ts tests/upgrade/rig.test.ts tests/upgrade/check-plan.test.ts && git commit -m "feat(upgrade): scratch rig over the live vault and the per-tool check plan"`

### Task 9: The fence in the daemon — admission, acquisition, replay, deadline, boot, muting

**Files:**
- Create: `src/upgrade/fence-state.ts` (a leaf: predicates and the mute, imported by `incident-alert.ts` and
  `invariant-sweep.ts`, so `fence.ts` → `incident-alert.ts` is one-way), `src/upgrade/fence.ts`, `src/upgrade/admission.ts`
- Modify:
  - `src/telegram/telegram-daemon.ts`: `DetachedJob` gains `busy()` (`:528-540`); the poll loop counts its own busy
    sections (`loop.busy`, around the `pollOnce` callback `:326-374` and `runSignalPathTick` `:384`); boot installs the
    probe with `options.stopSignal` **before** `worker.modelRoles().refreshCatalog()` (`:257`), runs `fenceBoot`, starts
    the fence timer, and defers the catalog read, `startOmpProbe` (`:258`) and `checkGatewayAtBoot` (`:259`) while the
    fence blocks spawns; intake dispatch (`:347`) goes through `admitOrHold`; while the fence admits, a self-write tap
    (`:327`) is answered with a code-owned "after the update" reply and the rating follow-up (`:363`) is skipped (both can
    reach a spawn seam on the loop, Fable I1); `runSignalPathTick` (`:665`) returns after the reminder and the sweep while
    `fenceAdmitting`; the shutdown clears the timer and the probe. New options (tests only): `upgradeLaneKick?`, `fenceTickMs?`.
  - `src/telegram/telegram-poll-runner.ts:221-225`: the one-shot runner uses the same `admitOrHold`.
  - `src/gateway/gateway.ts`: `backgroundBusy(): boolean { return this.tierTaps.size + this.agyClears.size > 0; }` beside
    `whenTierTapsSettled` (`:189`) — a tier tap's model probe (omp) and an `/agy clear` self-test (agy) run off the intake
    path, so the safe point must wait for them like any other spawn in flight (rev 3, item 8). The fence lines in
    `runTelegramDaemon` move below the `gateway` construction (`:236-244`) so `upgradeFenceDeps` can read it; they still run
    before `bootOmpLogins()` and the catalog read.
  - `src/run/incident-alert.ts` `announceOpened` (`:47`) and `src/run/invariant-sweep.ts` `alertViolation` (`:377`; the sweep
    pages `overdue_schedule` through its own path): a kind in `LANE_MUTED_KINDS` opened while the fence admits is muted.
  - `src/run/incident-route.ts` `INCIDENT_ROUTE` (`:14-87`): the six lane kinds (first used here; `openAlertedIncident`'s
    input type is `RoutedIncidentKind`), and `src/notifications/topics.ts` gains `upgrade_log: "log"`.
- Test: `tests/upgrade/fence.test.ts`, `tests/upgrade/admission.test.ts`, `tests/telegram/daemon-upgrade-fence.test.ts`,
  `tests/run/incident-alert-fence-mute.test.ts`, `tests/run/incident-route.test.ts` (new cases)

**Interfaces:**
- Consumes: the fence, held-turn and journal store methods (Task 2), `installFenceProbe` (Task 6), `lastPhase` (Task 10 —
  this task adds `src/upgrade/journal.ts`'s two read helpers `runPhases`/`lastPhase` early; Task 10 adds the writers),
  `openAlertedIncident`, `enqueueIncidentChat`, `incidentNotice`, `operatorChat`.
- Produces:
  ```ts
  // fence-state.ts (re-exported by fence.ts)
  export const LANE_MUTED_KINDS: ReadonlySet<string>;   // omp_gateway_version_skew, omp_gateway_down, overdue_schedule
  export function fenceAdmitting(row: UpgradeFenceRow | null): boolean;      // requested | held | recovering
  export function fenceBlocksSpawns(row: UpgradeFenceRow | null): boolean;   // held | recovering — no phase exemption (codex 11, Fable I2)
  export function muteIfFenced(store: RunStore, kind: string, incident_id: string): boolean;
  // fence.ts
  export const FENCE_TICK_MS = 1_000; export const RECOVERY_GRACE_MS = 15 * 60_000; export const MUTE_GRACE_MS = 10 * 60_000;
  export interface SafePoint { turnsInFlight: number; pendingApprovals: number; selfWrite: boolean; detachedBusy: boolean; loopBusy: boolean; gatewayBusy: boolean }
  export interface FenceDaemonDeps { store: RunStore; now: () => string; safePoint: () => SafePoint; pidAlive: (pid: number) => boolean;
    killPid: (pid: number) => void; kickLane: () => Promise<void>; dispatch: (run_id: string) => Promise<void>; chatId: string | null;
    /** Held turns handed to a supervisor by THIS process and not yet claimed (codex 4). */
    submitted: Set<string>;
    /** Once per released fence run: the boot checks deferred while the fence blocked spawns. */
    onReleased: () => Promise<void>; releasedSeen: Set<string> }
  export type FenceStepResult = "idle" | "waiting" | "acquired" | "request_dropped" | "held" | "recovery_kicked" | "replayed" | "restore_failed_paged";
  export function fenceStep(d: FenceDaemonDeps): Promise<FenceStepResult>;
  export function fenceBoot(d: FenceDaemonDeps): Promise<void>;
  // admission.ts
  export const UPGRADE_HELD_ACK_TEXT = "⏳ Updating my tools. I'll answer this as soon as they pass their checks.";
  export const UPGRADE_TAP_DEFERRED_TEXT = "⏳ Updating my tools; tap again once /upgrade shows the fence released.";
  export function admitOrHold(store: RunStore, run_id: string, now: string): "dispatch" | "held";
  ```

Design (Rev 2):
- **No spawn exemption.** Rev 1 opened every seam during `restarting:com.houge.daemon` so the restarted daemon could boot
  (codex 11, Fable S7/I2). Rev 2 keeps every seam closed while the fence is held, and the daemon instead **defers** its
  three boot spawns (catalog, contract probe, gateway check) when it boots inside a blocking fence; `onReleased` runs them
  once after release. The lane verifies the restarted daemon by its boot row, heartbeat and `houge omp probe` — a CLI
  child, never fenced — so verification needs no daemon spawn (Task 11).
- **A request has an owner and a deadline** (Fable B3, codex 5): `fenceStep` drops a `requested` row whose lane pid is
  dead or whose `acquire_deadline_at` passed. Nothing was mutated before acquisition, so dropping is safe.
- **Recovery claims the fence** (Fable B4): the recovering lane sets `lane_pid` to itself first (Task 10); the first
  `recovery_kicked_at` is kept; the 15-min page fires only when the owning lane is dead **or** the journal made no progress
  for 15 minutes (a slow healthy restore does not page).
- **Replay is durable** (codex 4): a held row is marked dispatched only once its run has left `queued` (claimed by a
  supervisor, or terminal); until then it stays eligible and `failStrandedTurns` keeps skipping it. A process that dies
  between hand-over and claim leaves it held; the next daemon hands it over again (same run, same idempotency key).
- **Acquisition sees inline work** (codex 6, Fable I1): `loopBusy` is true while the poll loop is inside its event
  callback (which awaits `executeRun` inline at `:347-348`) or `runSignalPathTick` (whose `maybeFireScheduledTasks` awaits
  `executeRun`, `schedule-tick.ts:175`, and whose ticks are awaited). The timer acquires only when it is false.

- [ ] **Step 1: Failing unit tests.**

```ts
// tests/upgrade/fence.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { fenceAdmitting, fenceBlocksSpawns, fenceBoot, fenceStep, type FenceDaemonDeps, type SafePoint } from "../../src/upgrade/fence.js";
import { createQueuedTurnRun } from "../helpers/runs.js";

const clock = (iso: string) => { let t = Date.parse(iso); return { now: () => new Date(t).toISOString(), add: (ms: number) => { t += ms; } }; };
const idle: SafePoint = { turnsInFlight: 0, pendingApprovals: 0, selfWrite: false, detachedBusy: false, loopBusy: false, gatewayBusy: false };
function deps(store: RunStore, c: ReturnType<typeof clock>, over: Partial<FenceDaemonDeps> = {}) {
  const log: string[] = [];
  const d: FenceDaemonDeps = { store, now: c.now, chatId: "222", safePoint: () => idle, pidAlive: () => true,
    killPid: (p) => log.push(`kill ${p}`), kickLane: async () => { log.push("kick"); }, dispatch: async (r) => { log.push(`dispatch ${r}`); },
    submitted: new Set(), onReleased: async () => { log.push("released hook"); }, releasedSeen: new Set(), ...over };
  return { d, log };
}
const req = (s: RunStore, c: ReturnType<typeof clock>, pid = 1, budget = 60_000) =>
  s.requestUpgradeFence({ run_id: "u1:omp", lane_pid: pid, budget_ms: budget, acquire_ms: 600_000, now: c.now() });

describe("fence predicates (spec §5.2)", () => {
  const row = (state: "requested" | "held" | "recovering" | "released", phase = "fenced") =>
    ({ run_id: "u1", lane_pid: 1, state, phase, requested_at: "", acquire_deadline_at: "", acquired_at: null, deadline_at: null, budget_ms: 1, released_at: null, recovery_kicked_at: null });
  it("admission stops from the request on (admission before dispatch)", () => {
    expect(["requested", "held", "recovering", "released"].map((s) => fenceAdmitting(row(s as never)))).toEqual([true, true, true, false]);
  });
  it("spawns are blocked in every held phase, the daemon restart included (codex 11, reviewer S7)", () => {
    expect(fenceBlocksSpawns(row("requested"))).toBe(false);
    for (const p of ["installed", "restarting:com.houge.daemon", "restoring"]) expect(fenceBlocksSpawns(row("held", p))).toBe(true);
    expect(fenceBlocksSpawns(row("recovering", "restarting:com.houge.daemon"))).toBe(true);
  });
});

describe("fenceStep: acquisition", () => {
  it.each([["a turn", { turnsInFlight: 1 }], ["an approval", { pendingApprovals: 1 }], ["a self-write", { selfWrite: true }],
    ["a detached tick", { detachedBusy: true }], ["inline work on the poll loop (codex 6)", { loopBusy: true }],
    ["a tier tap's probe or an /agy clear self-test in flight (rev 3 item 8)", { gatewayBusy: true }]] as const)("waits for %s", async (_w, busy) => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c);
    expect(await fenceStep(deps(s, c, { safePoint: () => ({ ...idle, ...busy }) }).d)).toBe("waiting");
    expect(await fenceStep(deps(s, c).d)).toBe("acquired");
    expect(s.getUpgradeFence()).toMatchObject({ state: "held", deadline_at: "2026-12-13T16:01:00.000Z" });
  });
  it("drops a request whose lane died before acquisition (Fable B3: nothing was changed, so nothing to restore)", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 99);
    expect(await fenceStep(deps(s, c, { pidAlive: () => false, safePoint: () => ({ ...idle, pendingApprovals: 1 }) }).d)).toBe("request_dropped");
    expect(fenceAdmitting(s.getUpgradeFence())).toBe(false);
  });
  it("drops a request past its acquisition deadline even with the lane alive (codex 5)", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c);
    c.add(601_000);
    expect(await fenceStep(deps(s, c, { safePoint: () => ({ ...idle, turnsInFlight: 1 }) }).d)).toBe("request_dropped");
  });
});

describe("fenceStep: deadline and recovery", () => {
  it("at the deadline it never releases: it stops the lane and kick -k's the lane job to recover", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 77);
    await fenceStep(deps(s, c).d); c.add(61_000);
    const { d, log } = deps(s, c);
    expect(await fenceStep(d)).toBe("recovery_kicked");
    expect(log).toEqual(["kill 77", "kick"]);
    expect(await fenceStep(d)).toBe("held"); // kicked once
  });
  it("a held fence whose lane died is recovered at once, not at the deadline (rev 3, Fable B3 residual)", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 77, 25 * 60_000);
    await fenceStep(deps(s, c).d); c.add(60_000);
    const { d, log } = deps(s, c, { pidAlive: () => false });
    expect(await fenceStep(d)).toBe("recovery_kicked");
    expect(log).toEqual(["kick"]);
  });
  it("a slow but live recovery that keeps journaling does not page (Fable minor)", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 77, 1_000);
    await fenceStep(deps(s, c).d); c.add(2_000); await fenceStep(deps(s, c).d);
    s.claimUpgradeFence("u1:omp", 500); c.add(16 * 60_000);
    s.appendUpgradeEvent("upgrade_phase", "u1:omp", { run_id: "u1:omp", tool: "omp", phase: "intent:restart:com.houge.omp-vault", at: c.now() });
    expect(await fenceStep(deps(s, c, { pidAlive: (p) => p === 500 }).d)).toBe("held");
  });
  it("a recovery whose lane is dead after the grace pages upgrade_restore_failed; admission stays closed", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 77, 1_000);
    await fenceStep(deps(s, c).d); c.add(2_000); await fenceStep(deps(s, c).d); c.add(16 * 60_000);
    expect(await fenceStep(deps(s, c, { pidAlive: () => false }).d)).toBe("restore_failed_paged");
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_restore_failed");
    expect(fenceAdmitting(s.getUpgradeFence())).toBe(true);
  });
});

describe("replay (spec §5.2, codex 4: once each, durable)", () => {
  it("hands each held turn over once, oldest first; marks it only after its run left queued", async () => {
    const s = RunStore.openInMemory(); const c = clock(new Date().toISOString());
    req(s, c); const a = createQueuedTurnRun(s, "a"); const b = createQueuedTurnRun(s, "b");
    s.holdFencedTurn(a, "u1:omp", c.now()); c.add(1); s.holdFencedTurn(b, "u1:omp", c.now());
    s.releaseUpgradeFence("u1:omp", c.now());
    const { d, log } = deps(s, c);
    expect(await fenceStep(d)).toBe("replayed");
    expect(log.filter((l) => l.startsWith("dispatch"))).toEqual([`dispatch ${a}`, `dispatch ${b}`]);
    expect(s.listHeldTurns()).toHaveLength(2);             // handed over, not yet claimed: still held
    await fenceStep(d);
    expect(log.filter((l) => l.startsWith("dispatch"))).toHaveLength(2); // not handed over twice by this process
    s.claimRun(a, "w", 30); await fenceStep(d);
    expect(s.listHeldTurns().map((h) => h.run_id)).toEqual([b]);
  });
  it("a daemon that died between hand-over and claim hands the turn over again, once (crash point: turn replay)", async () => {
    const s = RunStore.openInMemory(); const c = clock(new Date().toISOString());
    req(s, c); const a = createQueuedTurnRun(s, "a"); s.holdFencedTurn(a, "u1:omp", c.now()); s.releaseUpgradeFence("u1:omp", c.now());
    await fenceStep(deps(s, c).d);                          // process 1 hands it over, then dies before the supervisor claims
    expect(s.listQueuedTurnRunsBefore(new Date(Date.now() + 60_000).toISOString())).not.toContain(a); // the next boot will not fail it
    const second = deps(s, c);                              // process 2: a fresh `submitted` set
    await fenceStep(second.d);
    expect(second.log).toContain(`dispatch ${a}`);
  });
  it("runs the deferred boot checks once per released fence", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c); s.releaseUpgradeFence("u1:omp", c.now());
    const { d, log } = deps(s, c); await fenceStep(d); await fenceStep(d);
    expect(log.filter((l) => l === "released hook")).toHaveLength(1);
  });
});

describe("fenceBoot (spec §5.2)", () => {
  it("leaves a fence alone whose owning lane is alive (its own run, or a recovery that claimed it — reviewer S4)", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 99);
    s.acquireUpgradeFence("u1:omp", c.now(), c.now()); s.markUpgradeFenceRecovering("u1:omp", c.now()); s.claimUpgradeFence("u1:omp", 500);
    const { d, log } = deps(s, c, { pidAlive: (p) => p === 500 }); await fenceBoot(d);
    expect(log).toEqual([]);
  });
  it("a fence whose lane is dead is recovered: the lane job starts and runs recovery first", async () => {
    const s = RunStore.openInMemory(); const c = clock("2026-12-13T16:00:00.000Z"); req(s, c, 9);
    s.acquireUpgradeFence("u1:omp", c.now(), "2026-12-13T17:00:00.000Z");
    const { d, log } = deps(s, c, { pidAlive: () => false }); await fenceBoot(d);
    expect(log).toEqual(["kick"]);
    expect(s.getUpgradeFence()?.state).toBe("recovering");
  });
});
```

(The reviewers' S3, S4 and S7 run in `tests/upgrade/review-scenarios.test.ts`, Task 13 Step 1b: they also drive the lane, so they land with it.)

```ts
// tests/upgrade/admission.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { admitOrHold, UPGRADE_HELD_ACK_TEXT } from "../../src/upgrade/admission.js";
import { createQueuedTurnRun } from "../helpers/runs.js";

describe("admitOrHold (spec §5.2 admission before dispatch)", () => {
  it("no fence: dispatch", () => {
    const s = RunStore.openInMemory();
    expect(admitOrHold(s, createQueuedTurnRun(s), new Date().toISOString())).toBe("dispatch");
  });
  it("a requested fence: the turn is held, stays queued and unclaimed, and the chat gets one code-owned ack", () => {
    const s = RunStore.openInMemory(); const now = new Date().toISOString();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 1, budget_ms: 1, acquire_ms: 600_000, now });
    const run_id = createQueuedTurnRun(s);
    expect(admitOrHold(s, run_id, now)).toBe("held");
    expect(admitOrHold(s, run_id, now)).toBe("held"); // a redelivery: still one held row, one ack
    expect(s.getRunState(run_id)).toBe("queued");
    expect(s.listHeldTurns().map((h) => h.run_id)).toEqual([run_id]);
    // the ack, through the exported constant (lessons "Hermetic means pinned"); keyed, so a redelivery is one message
    const acks = queued(s).filter((n) => n.key === `upgrade_held:${run_id}`);
    expect(acks.map((n) => n.payload.text)).toEqual([UPGRADE_HELD_ACK_TEXT]);
  });
});

/** Drain the outbox as tests/run/incident-alert.test.ts:18-22 does. */
function queued(s: RunStore): Array<{ key: string; payload: Record<string, unknown> }> {
  const out: Array<{ key: string; payload: Record<string, unknown> }> = [];
  for (let n = s.claimNextNotification(`t${out.length}`, 30); n; n = s.claimNextNotification(`t${out.length}`, 30)) out.push({ key: n.idempotency_key, payload: n.payload as Record<string, unknown> });
  return out;
}
```


- [ ] **Step 2: Failing daemon test** (`tests/telegram/daemon-upgrade-fence.test.ts`, on the `daemon-detached-turn.test.ts`
  harness: `pinOmpEnv`, `useFakeOmp`, `NO_OMP_PROBE`, `NO_AGY_SELFTEST`, `until`). The worker is built inside
  `runTelegramDaemon`, so the seams are prototype spies (rev 3, item 8): `vi.spyOn(CoreWorker.prototype, "submitTurn")`,
  `vi.spyOn(CoreWorker.prototype, "executeRun")` (scenario 2 replaces it with a fake that awaits a test-held promise),
  `vi.spyOn(CoreWorker.prototype, "processRatingSignal")` (scenario 3), and
  `vi.spyOn(RoleResolver.prototype, "refreshCatalog")` (`src/omp/role-resolver.ts:75`) to count catalog reads (scenario 4).
  `vi.restoreAllMocks()` in `afterEach`, as the harness file already does.
  1. Fence requested before boot (`lane_pid: process.pid`), `fenceTickMs: 20`, `upgradeLaneKick` counts kicks.
     `getUpdates` call 1 returns `update(1, "hello")`. Assert: `listHeldTurns()` has it, the run is `queued`, no
     `loop_started`, the fake omp's spawn count is 0. Release the fence; `until` one `loop_started` for that run;
     `listHeldTurns()` becomes empty once the supervisor claims it.
  2. **Inline work blocks acquisition (codex 6):** a schedule whose fire runs `executeRun` inline through a fake worker that
     waits on a promise the test controls; request the fence while it waits; assert the row stays `requested` across
     ten fence ticks, resolve the promise, assert `held` within a second.
  3. **/kill and /status stay answered while held (Fable I1):** fence held (`phase: "installed"`); updates
     `/status`, a rating digit with a comment, a self-write tap, then `/kill`. Assert `/status`'s reply and the
     `UPGRADE_TAP_DEFERRED_TEXT` reply are in the outbox, no rating follow-up ran (`processRatingSignal` spy not called),
     the fake omp spawned nothing, and `/kill` ends the loop (the daemon returns).
  4. **Boot inside a blocking fence:** a fence `held` with `phase: "restarting:com.houge.daemon"` and `lane_pid: process.pid`;
     the daemon boots, heartbeats (`getPollHeartbeat().last_success_at` set) without spawning omp (no catalog read), and after
     the test releases the fence the catalog read runs exactly once (`onReleased`).
  5. **Dead lane at boot:** a fence `held` with a reaped child's pid: `kicks === 1`, state `recovering`, and a turn held before
     boot is not failed by `failStrandedTurns` (state stays `queued`, no "daemon restarted" reply).

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement `fence-state.ts` and `fence.ts`.**

```ts
// src/upgrade/fence-state.ts — imports only types, so the incident and sweep modules can import it
import type { RunStore } from "../run/run-store.js";
import type { UpgradeFenceRow } from "./types.js";

export const LANE_MUTED_KINDS: ReadonlySet<string> = new Set(["omp_gateway_version_skew", "omp_gateway_down", "overdue_schedule"]);
export const fenceAdmitting = (row: UpgradeFenceRow | null): boolean => row !== null && row.state !== "released";
export const fenceBlocksSpawns = (row: UpgradeFenceRow | null): boolean => row !== null && (row.state === "held" || row.state === "recovering");
/** Spec §7.2: the lane's own window is muted; the row is kept and re-announced if it outlives the fence (fence.ts). */
export function muteIfFenced(store: RunStore, kind: string, incident_id: string): boolean {
  const row = store.getUpgradeFence();
  if (!fenceAdmitting(row) || !LANE_MUTED_KINDS.has(kind)) return false;
  store.recordMutedIncident(incident_id, row!.run_id);
  return true;
}
```

```ts
// src/upgrade/fence.ts
import { enqueueIncidentChat, openAlertedIncident } from "../run/incident-alert.js";
import { incidentNotice, operatorChat } from "../run/incident-route.js";
import type { RunStore } from "../run/run-store.js";
import { lastPhase } from "./journal.js";
import type { UpgradeFenceRow } from "./types.js";
export { LANE_MUTED_KINDS, fenceAdmitting, fenceBlocksSpawns, muteIfFenced } from "./fence-state.js";

export const FENCE_TICK_MS = 1_000; export const RECOVERY_GRACE_MS = 15 * 60_000; export const MUTE_GRACE_MS = 10 * 60_000;
// (SafePoint, FenceDaemonDeps, FenceStepResult exactly as in this task's Interfaces block)

const safe = (p: SafePoint): boolean => p.turnsInFlight === 0 && p.pendingApprovals === 0 && !p.selfWrite && !p.detachedBusy && !p.loopBusy && !p.gatewayBusy;
const later = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

export async function fenceStep(d: FenceDaemonDeps): Promise<FenceStepResult> {
  const row = d.store.getUpgradeFence(); const now = d.now();
  if (row === null || row.state === "released") return afterRelease(d, row, now);
  if (row.state === "requested") return requested(d, row, now);
  // rev 3 (Fable B3 residual): a held fence whose lane died is recovered NOW, not at the deadline. The lane job has no
  // KeepAlive (Task 14's plist), so nothing else would restart it.
  if (row.recovery_kicked_at === null && (!d.pidAlive(row.lane_pid) || (row.deadline_at !== null && now >= row.deadline_at))) return kickRecovery(d, row, now);
  if (row.state === "recovering" && row.recovery_kicked_at !== null && now >= later(row.recovery_kicked_at, RECOVERY_GRACE_MS) && stalled(d, row, now)) {
    openAlertedIncident(d.store, { kind: "upgrade_restore_failed", subject: `upgrade:${row.run_id}`, detail: { phase: row.phase, reason: "recovery_stalled" }, chat_id: d.chatId });
    return "restore_failed_paged";
  }
  return "held";
}

/** Fable B3, codex 5: a request belongs to a live lane and expires; nothing is changed before acquisition, so dropping it is safe. */
function requested(d: FenceDaemonDeps, row: UpgradeFenceRow, now: string): FenceStepResult {
  if (!d.pidAlive(row.lane_pid) || now >= row.acquire_deadline_at) { d.store.releaseUpgradeFence(row.run_id, now); return "request_dropped"; }
  if (!safe(d.safePoint())) return "waiting";
  return d.store.acquireUpgradeFence(row.run_id, now, later(now, row.budget_ms)) ? "acquired" : "waiting";
}

/** The owning lane is dead, or the journal has not moved for the grace (a slow live restore is not a failure). */
function stalled(d: FenceDaemonDeps, row: UpgradeFenceRow, now: string): boolean {
  if (!d.pidAlive(row.lane_pid)) return true;
  const last = lastPhase(d.store, row.run_id)?.at ?? row.recovery_kicked_at!;
  return now >= later(last, RECOVERY_GRACE_MS);
}

/** Spec §5.2 "release only from a verified state": the deadline stops the lane and starts it again; its start recovers first (Task 10). */
async function kickRecovery(d: FenceDaemonDeps, row: UpgradeFenceRow, now: string): Promise<FenceStepResult> {
  if (d.pidAlive(row.lane_pid)) d.killPid(row.lane_pid);
  d.store.markUpgradeFenceRecovering(row.run_id, now);
  await d.kickLane();
  return "recovery_kicked";
}

async function afterRelease(d: FenceDaemonDeps, row: UpgradeFenceRow | null, now: string): Promise<FenceStepResult> {
  if (row !== null && !d.releasedSeen.has(row.run_id)) { d.releasedSeen.add(row.run_id); await d.onReleased(); }
  const replayed = await replayHeld(d);
  announceSurvivors(d, row, now);
  return replayed ? "replayed" : "idle";
}

/** codex 4: a held turn stays held until its run left `queued` (a durable claim, or a terminal state). */
async function replayHeld(d: FenceDaemonDeps): Promise<boolean> {
  const held = d.store.listHeldTurns();
  for (const h of held) {
    let state: string; try { state = d.store.getRunState(h.run_id); } catch { state = "missing"; } // getRunState throws on a missing run (Fable rev-2)
    if (state !== "queued") { d.store.markHeldTurnDispatched(h.run_id, d.now()); continue; }       // claimed, terminal or gone: nothing to hand over
    if (d.submitted.has(h.run_id)) continue;
    d.submitted.add(h.run_id);
    await d.dispatch(h.run_id);
  }
  return held.length > 0;
}

/** Spec §7.2: a muted incident still open MUTE_GRACE_MS after release pages as usual, once. */
function announceSurvivors(d: FenceDaemonDeps, row: UpgradeFenceRow | null, now: string): void {
  if (row?.released_at == null || now < later(row.released_at, MUTE_GRACE_MS)) return;
  for (const m of d.store.listMutedIncidents(row.run_id)) {
    if (m.announced_at !== null) continue;
    const inc = d.store.getIncident(m.incident_id); d.store.markMutedAnnounced(m.incident_id, now);
    const n = inc?.state === "open" ? incidentNotice(inc.kind, inc.subject) : null;
    const chat = operatorChat(d.chatId, process.env);
    if (n && n.topic === "incident_page" && chat) enqueueIncidentChat(d.store, { topic: "incident_page", chat_id: chat, key: `incident_opened:${m.incident_id}:after_fence`, correlation_id: m.incident_id, text: n.text });
  }
}

export async function fenceBoot(d: FenceDaemonDeps): Promise<void> {
  const row = d.store.getUpgradeFence();
  if (row === null || row.state === "released" || row.state === "requested") return; // a request: the first fenceStep decides
  if (d.pidAlive(row.lane_pid)) return;                                               // its owner (the run, or a recovery that claimed it) finishes
  d.store.markUpgradeFenceRecovering(row.run_id, d.now());
  await d.kickLane();
}
```

- [ ] **Step 5: Implement `admission.ts`.**

```ts
// src/upgrade/admission.ts
import type { RunStore } from "../run/run-store.js";
import { fenceAdmitting } from "./fence-state.js";

export const UPGRADE_HELD_ACK_TEXT = "⏳ Updating my tools. I'll answer this as soon as they pass their checks.";
export const UPGRADE_TAP_DEFERRED_TEXT = "⏳ Updating my tools; tap again once /upgrade shows the fence released.";

/** Spec §5.2: while the fence is requested or held, an accepted turn is recorded and acknowledged, never dispatched (no claim). */
export function admitOrHold(store: RunStore, run_id: string, now: string): "dispatch" | "held" {
  const row = store.getUpgradeFence();
  if (!fenceAdmitting(row)) return "dispatch";
  store.holdFencedTurn(run_id, row!.run_id, now);
  const target = store.getRunNotifyTarget(run_id);
  if (target.kind === "telegram") {
    store.enqueueNotification({ topic: "reply", target: { kind: "telegram", chat_id: target.chat_id }, intent_type: "progress",
      idempotency_key: `upgrade_held:${run_id}`, correlation_id: run_id, payload: { text: UPGRADE_HELD_ACK_TEXT } });
  }
  return "held";
}
```


- [ ] **Step 6: Wire the daemon.** In `runTelegramDaemon`, right after the `worker` is built and before
  `worker.bootOmpLogins()` (the five `detachedJob()` declarations move above this):

```ts
  installFenceProbe(() => fenceBlocksSpawns(options.store.getUpgradeFence()), options.stopSignal); // spec §5.2; removed at shutdown
  const loop = { busy: 0 };
  const bootFenced = fenceBlocksSpawns(options.store.getUpgradeFence());
  const deferredBoot = async (): Promise<void> => { await worker.modelRoles().refreshCatalog(); await startOmpProbe(options, worker); await worker.checkGatewayAtBoot(); };
  const fenceDeps = upgradeFenceDeps(options, worker, gateway, now, { rolesTick, mailTick, agyTick, growTick, growRequestsTick }, loop, bootFenced ? deferredBoot : async () => undefined);
  await fenceBoot(fenceDeps);
  const fenceTimer = startFenceTimer(fenceDeps, options.fenceTickMs ?? FENCE_TICK_MS); // before any boot await that could spawn
```
and the three boot lines (`:257-259`) become `if (!bootFenced) await deferredBoot(); else console.error("[telegram-daemon] boot inside the upgrade fence: catalog, probe and gateway checks run after release");`.

```ts
export function upgradeFenceDeps(options: RunTelegramDaemonOptions, worker: CoreWorker, gateway: Gateway, now: () => string, jobs: Record<string, DetachedJob>,
  loop: { busy: number }, onReleased: () => Promise<void>): FenceDaemonDeps {
  const chat = options.allowlist.chats[0];
  return {
    store: options.store, now, chatId: chat ? String(chat.telegram_chat_id) : null, submitted: new Set(), releasedSeen: new Set(), onReleased,
    safePoint: () => ({
      turnsInFlight: worker.plannerSupervisors().filter((s) => s.state() !== "IDLE" && s.state() !== "STOPPED").length,
      pendingApprovals: options.store.listPendingApprovalIds().length, selfWrite: evolutionLaneSnapshot().busy,
      detachedBusy: Object.values(jobs).some((j) => j.busy()), loopBusy: loop.busy > 0, gatewayBusy: gateway.backgroundBusy()
    }),
    pidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    killPid: (pid) => { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } },
    kickLane: options.upgradeLaneKick ?? (() => kickstartLaneJob(true)),
    dispatch: async (run_id) => { if (!worker.submitTurn(run_id)) await worker.executeRun(run_id, "telegram-daemon-worker"); }
  };
}

export function startFenceTimer(d: FenceDaemonDeps, everyMs: number): ReturnType<typeof setInterval> {
  let busy = false;
  const t = setInterval(() => {
    if (busy) return; busy = true;
    void fenceStep(d).catch((e) => console.error(`[telegram-daemon] fence step failed: ${errorCode(e)}`)).finally(() => { busy = false; });
  }, everyMs);
  t.unref();
  return t;
}
```
`kickstartLaneJob(kill: boolean)` lives in `src/upgrade/launchd.ts` (this task adds only it: `launchctl kickstart [-k]
gui/<uid>/com.houge.upgrade` through `defaultExec`, logging a non-zero exit). Recovery kicks pass `true` (a plain kickstart is
a no-op while the SIGTERMed lane is still exiting); `/upgrade check` passes `false`.

The poll callback body is wrapped `loop.busy += 1; try { … } finally { loop.busy -= 1; }`, and so is the
`runSignalPathTick` call. Inside the callback, while `fenceAdmitting(options.store.getUpgradeFence())`:
a self-write tap is answered with `UPGRADE_TAP_DEFERRED_TEXT` through the outbox (`topic: "reply"`, key
`upgrade_tap_deferred:<update id>`) instead of `handleSelfWriteAction`; the rating follow-up is skipped with
`console.error("[telegram-daemon] rating follow-up deferred: upgrade fence")` (the rating itself was stored by the gateway;
the attribution pass is best-effort). Intake:

```ts
        if (intake.status === "created" && admitOrHold(options.store, intake.run_id, now()) === "dispatch" && !worker.submitTurn(intake.run_id)) {
          await worker.executeRun(intake.run_id, "telegram-daemon-worker");
        }
```
`runSignalPathTick`, first lines inside the `try`: while `fenceAdmitting`, run `runReminderStep` and `sweepAndRearm` only,
then return (no due schedule, no detached tick). Shutdown: `clearInterval(fenceTimer); installFenceProbe(null);` beside
`clearInterval(pump)`. `DetachedJob.busy` is `busy: () => running !== undefined`.

- [ ] **Step 7: Mute.** First line of `incident-alert.ts` `announceOpened`: `if (muteIfFenced(store, input.kind, incident_id)) return; // spec §7.2`.
  First line of `invariant-sweep.ts` `alertViolation`: `if (muteIfFenced(input.store, v.kind, incident_id)) return "silent";`.
  The test file:

```ts
// tests/run/incident-alert-fence-mute.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { openAlertedIncident } from "../../src/run/incident-alert.js";
import { muteIfFenced } from "../../src/upgrade/fence-state.js";

describe("the lane's own window is muted (spec §7.2)", () => {
  it("omp_gateway_down opened while fenced is recorded, not paged", () => {
    const s = RunStore.openInMemory(); const now = new Date().toISOString();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 1, budget_ms: 1, acquire_ms: 600_000, now });
    openAlertedIncident(s, { kind: "omp_gateway_down", subject: "omp:gateway", detail: {}, chat_id: "222" });
    expect(s.listMutedIncidents("u1")).toHaveLength(1);
    expect(pagesQueued(s)).toBe(0);
  });
  it("a kind outside the list pages as usual during the fence (only the lane's own effects are muted)", () => {
    const s = RunStore.openInMemory(); const now = new Date().toISOString();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 1, budget_ms: 1, acquire_ms: 600_000, now });
    openAlertedIncident(s, { kind: "disk_free_low", subject: "data", detail: {}, chat_id: "222" });
    expect(pagesQueued(s)).toBe(1);
  });
  it("the sweep's own page path is muted too: overdue_schedule opened by runInvariantSweep while fenced queues no page", () => {
    const s = RunStore.openInMemory(); const now = new Date().toISOString();
    s.requestUpgradeFence({ run_id: "u1", lane_pid: 1, budget_ms: 1, acquire_ms: 600_000, now });
    const inc = s.openIncident({ kind: "overdue_schedule", subject: "sched_1", detail: {}, now });
    expect(muteIfFenced(s, "overdue_schedule", inc.incident_id)).toBe(true); // alertViolation's first line (Task 9 Step 7)
    expect(pagesQueued(s)).toBe(0);
  });
});

/** Page messages queued: incident pages carry the `incident_opened:` key prefix (incident-alert.ts:49). */
function pagesQueued(s: RunStore): number {
  let n = 0;
  for (let r = s.claimNextNotification("t", 30); r; r = s.claimNextNotification("t", 30)) if (r.idempotency_key.startsWith("incident_opened:")) n += 1;
  return n;
}
```


- [ ] **Step 7b: Incident kinds and topic.** All six route `page` (spec §3.6 and §5.3 say "pages"; §7.3 calls the same
  five "cards" in ADR 0031's general sense — see "Spec conflicts" item 6), each with plain words and an action:

```ts
  upgrade_restore_failed: page("I couldn't put a tool back to its last good version; new messages wait until it is fixed.", "check `/upgrade status`"),
  upgrade_adopt_failed: page("My first tool-version check failed; the planner and the gateway still run different omp versions.", "check `/upgrade status`"),
  upgrade_lane_failing: page("My weekly tool update failed to run twice in a row.", "check `/upgrade status`"),
  upgrade_candidate_red: page("A new version of one of my tools failed its checks two weeks running; I stay on the old one.", "check `/upgrade status`"),
  upgrade_inconclusive: page("A new version of one of my tools couldn't be checked for three weeks; I stay on the old one.", "check `/upgrade status`"),
  agy_held: page("agy came back as a version that failed its checks; I put the good one back, and its Gemini legs stay off until a newer one passes.", "`/agy` shows the latch")
```
  and in `topics.ts` add `upgrade_log: "log"` to `TOPIC_ROUTE`. `tests/run/incident-route.test.ts` gains: each of the six
  is routed `page` and has an `act`.

- [ ] **Step 8: Run** `npx vitest run tests/upgrade tests/telegram tests/run` → PASS; then `npm test` (the daemon loop changed).
- [ ] **Step 9: Commit.** `git add src/upgrade/fence-state.ts src/upgrade/fence.ts src/upgrade/admission.ts src/upgrade/journal.ts src/upgrade/launchd.ts src/telegram/telegram-daemon.ts src/telegram/telegram-poll-runner.ts src/run/incident-alert.ts src/run/invariant-sweep.ts src/run/incident-route.ts src/notifications/topics.ts tests/run/incident-route.test.ts tests/upgrade/fence.test.ts tests/upgrade/admission.test.ts tests/telegram/daemon-upgrade-fence.test.ts tests/run/incident-alert-fence-mute.test.ts && git commit -m "feat(upgrade): the daemon's fence — admission, acquisition, replay, deadline recovery, muting"`

### Task 10: Journal and recovery policy

**Files:**
- Modify: `src/upgrade/journal.ts` (Task 9 created it with the two readers; this task adds the writer and `openRuns`)
- Create: `src/upgrade/recovery.ts`
- Test: `tests/upgrade/journal.test.ts`, `tests/upgrade/recovery.test.ts`

**Interfaces:**
- Consumes: `appendUpgradeEvent`, `listUpgradeEvents`, `releaseUpgradeFence`, `claimUpgradeFence`, `getUpgradeFence` (Task 2).
- Produces:
  ```ts
  // journal.ts
  export interface Observed { label: string; pid: number | null; sha256: string | null; version: string | null }
  export interface PhaseEntry { run_id: string; tool: ToolName; phase: PhaseName; old: Identity | null; candidate: Identity | null;
    rollback?: Rollback; observed?: Observed; store_backup?: { dir: string; sha256: string } | null; reason?: string; at: string }
  export function writePhase(store: RunStore, e: PhaseEntry): void;
  export function runPhases(store: RunStore, run_id: string): PhaseEntry[];
  export function lastPhase(store: RunStore, run_id: string): PhaseEntry | null;
  export function openRuns(store: RunStore): PhaseEntry[];           // the last entry of every txn with no "released"
  export function rollbackOf(run: readonly PhaseEntry[]): Rollback | null; // from the txn's `mutating` row
  // recovery.ts
  export type RecoveryAction = "release" | "restore_then_release";
  export function recoveryAction(phases: readonly PhaseEntry[]): RecoveryAction;
  export interface RecoveryDeps { store: RunStore; now: () => string; restore: (run: PhaseEntry[], reason: string) => Promise<boolean>; selfPid: number; pidAlive: (pid: number) => boolean }
  export interface RecoveryResult { released: string[]; restored: string[]; failed: string[]; skippedLive: string[] }
  export function recover(d: RecoveryDeps): Promise<RecoveryResult>;
  ```

Rules (Rev 2):
- **One journal id per tool transaction** (Fable B1): `run_id` here is `<lane run>:<tool>` (or `…:<tool>:restore` for a
  watch restore, Task 13). Rev 1 shared one id across four tools, so agy's `released` hid omp's open run from `openRuns`.
- **Intent before mutation** (Fable B2, codex 1): every writer records `mutating` — carrying the `rollback` target — before
  its first destructive action, and `intent:restart:<label>` before each restart. `recoveryAction`: a txn with `verified`
  or `restored` is released; a txn past `mutating` with neither is restored; a txn with only `fenced` (or nothing) is
  released — nothing was changed.
- `restore_failed` (written when a restore did not verify) keeps the txn open: the next recovery tries again.
- **Recovery owns the fence before it acts** (Fable B4): if the fence belongs to the txn, recovery claims it
  (`claimUpgradeFence(txn, selfPid)`) unless another live lane owns it; a fence whose txn has no journal row at all is
  released (the lane died between acquisition and `fenced`: nothing was changed).

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/recovery.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { writePhase, type PhaseEntry } from "../../src/upgrade/journal.js";
import { recover, recoveryAction } from "../../src/upgrade/recovery.js";

const T = "2026-12-13T16:00:00.000Z";
const id = (v: string) => ({ version: v, sha256: v.padEnd(64, "0"), size: 1 });
const rb = { version: "19.4.8", sha256: "19.4.8".padEnd(64, "0"), artifact: "/a/omp/19.4.8" };
const e = (phase: PhaseEntry["phase"], run_id = "u1:omp", tool: PhaseEntry["tool"] = "omp"): PhaseEntry =>
  ({ run_id, tool, phase, old: id("19.4.8"), candidate: id("19.4.9"), ...(phase === "mutating" ? { rollback: rb } : {}), at: T });
const held = (s: RunStore, run_id = "u1:omp", pid = 99) => { s.requestUpgradeFence({ run_id, lane_pid: pid, budget_ms: 1, acquire_ms: 600_000, now: T }); s.acquireUpgradeFence(run_id, T, T); };

describe("recovery policy (spec §5.4: a run that did not reach verified is always restored, never finished forward)", () => {
  it.each([
    [["fenced"], "release"],
    [["fenced", "mutating"], "restore_then_release"],                      // crash after the intent, before or during the bootout
    [["fenced", "mutating", "installed"], "restore_then_release"],
    [["fenced", "mutating", "installed", "intent:restart:com.houge.omp-vault"], "restore_then_release"],
    [["fenced", "mutating", "installed", "intent:restart:com.houge.omp-vault", "restarted:com.houge.omp-vault", "restarted:com.houge.daemon"], "restore_then_release"],
    [["fenced", "mutating", "installed", "verified"], "release"],
    [["fenced", "mutating", "restore_failed"], "restore_then_release"],
    [["fenced", "mutating", "restored"], "release"]
  ] as const)("%j → %s", (phases, want) => {
    expect(recoveryAction(phases.map((p) => e(p)))).toBe(want);
  });
});

describe("recover", () => {
  it("restores to the journal's rollback target, claims the fence first, releases, and is idempotent", async () => {
    const s = RunStore.openInMemory(); held(s);
    for (const p of ["fenced", "mutating", "installed"] as const) writePhase(s, e(p));
    const seen: Array<{ owner: number | undefined; rollback: string | undefined }> = [];
    const d = { store: s, now: () => T, selfPid: 7, pidAlive: () => false,
      restore: async (run: PhaseEntry[]) => { seen.push({ owner: s.getUpgradeFence()?.lane_pid, rollback: run.find((p) => p.phase === "mutating")?.rollback?.artifact }); writePhase(s, e("restored")); return true; } };
    expect(await recover(d)).toMatchObject({ restored: ["u1:omp"], released: ["u1:omp"] });
    expect(seen).toEqual([{ owner: 7, rollback: "/a/omp/19.4.8" }]); // claimed before acting (Fable B4); target from the journal (codex 2)
    expect(s.getUpgradeFence()?.state).toBe("released");
    expect(await recover(d)).toMatchObject({ restored: [], released: [] });
  });
  it("a failed restore keeps the fence and the txn open (no release from an unverified state)", async () => {
    const s = RunStore.openInMemory(); held(s);
    for (const p of ["fenced", "mutating"] as const) writePhase(s, e(p));
    const r = await recover({ store: s, now: () => T, selfPid: 7, pidAlive: () => false, restore: async () => false });
    expect(r.failed).toEqual(["u1:omp"]); expect(s.getUpgradeFence()?.state).not.toBe("released");
  });
  it("leaves a txn alone whose owning lane is alive", async () => {
    const s = RunStore.openInMemory(); held(s, "u1:omp", 42);
    for (const p of ["fenced", "mutating"] as const) writePhase(s, e(p));
    const r = await recover({ store: s, now: () => T, selfPid: 7, pidAlive: (p) => p === 42, restore: async () => true });
    expect(r.skippedLive).toEqual(["u1:omp"]);
  });
  it("releases a fence whose txn wrote nothing (lane died between acquisition and `fenced`: crash point, fence acquire)", async () => {
    const s = RunStore.openInMemory(); held(s);
    expect(await recover({ store: s, now: () => T, selfPid: 7, pidAlive: () => false, restore: async () => true })).toMatchObject({ released: ["u1:omp"] });
    expect(s.getUpgradeFence()?.state).toBe("released");
  });
});
```

(The reviewers' S1 and S2 run in `tests/upgrade/review-scenarios.test.ts`, Task 13 Step 1b.) `tests/upgrade/journal.test.ts`: `writePhase` round-trips
(order, `observed`, `rollback` intact); `openRuns` returns one entry per open txn; `rollbackOf` reads the `mutating` row and
returns null when there is none.

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/journal.ts
import type { RunStore } from "../run/run-store.js";
import type { Identity, PhaseName, Rollback, ToolName } from "./types.js";
// (Observed and PhaseEntry exactly as in this task's Interfaces block)

export function writePhase(store: RunStore, e: PhaseEntry): void { store.appendUpgradeEvent("upgrade_phase", e.run_id, { ...e }); }
export function runPhases(store: RunStore, run_id: string): PhaseEntry[] {
  return store.listUpgradeEvents("upgrade_phase", run_id).map((r) => r.payload as unknown as PhaseEntry);
}
export function lastPhase(store: RunStore, run_id: string): PhaseEntry | null { return runPhases(store, run_id).at(-1) ?? null; }
export function openRuns(store: RunStore): PhaseEntry[] {
  const byRun = new Map<string, PhaseEntry[]>();
  for (const r of store.listUpgradeEvents("upgrade_phase")) { const p = r.payload as unknown as PhaseEntry; byRun.set(p.run_id, [...(byRun.get(p.run_id) ?? []), p]); }
  return [...byRun.values()].filter((ps) => !ps.some((p) => p.phase === "released")).map((ps) => ps.at(-1)!);
}
export const rollbackOf = (run: readonly PhaseEntry[]): Rollback | null => run.find((p) => p.phase === "mutating")?.rollback ?? null;
```

```ts
// src/upgrade/recovery.ts
import type { RunStore } from "../run/run-store.js";
import { openRuns, runPhases, writePhase, type PhaseEntry } from "./journal.js";
// (RecoveryAction, RecoveryDeps, RecoveryResult as in the Interfaces block)

export function recoveryAction(phases: readonly PhaseEntry[]): RecoveryAction {
  const names = phases.map((p) => p.phase);
  if (names.includes("verified") || names.includes("restored")) return "release";
  return names.includes("mutating") ? "restore_then_release" : "release";
}

/** Spec §5.4: at lane start, and (via the daemon kicking the lane) at the fence deadline and at daemon boot. */
export async function recover(d: RecoveryDeps): Promise<RecoveryResult> {
  const out: RecoveryResult = { released: [], restored: [], failed: [], skippedLive: [] };
  for (const last of openRuns(d.store)) await recoverOne(d, last.run_id, out);
  releaseEmptyFence(d, out);
  return out;
}

async function recoverOne(d: RecoveryDeps, txn: string, out: RecoveryResult): Promise<void> {
  const fence = d.store.getUpgradeFence(); const ours = fence !== null && fence.run_id === txn && fence.state !== "released";
  if (ours && fence!.lane_pid !== d.selfPid && d.pidAlive(fence!.lane_pid)) { out.skippedLive.push(txn); return; }
  if (ours) d.store.claimUpgradeFence(txn, d.selfPid);                 // Fable B4: the daemon's boot now sees a live owner
  const run = runPhases(d.store, txn);
  if (recoveryAction(run) === "restore_then_release") {
    if (!(await d.restore(run, "recovery"))) { out.failed.push(txn); return; }
    out.restored.push(txn);
  }
  writePhase(d.store, { ...run.at(-1)!, phase: "released", at: d.now() });
  if (ours) d.store.releaseUpgradeFence(txn, d.now());
  out.released.push(txn);
}

/** A fence whose txn never wrote `fenced` changed nothing (writers journal before they mutate): release it. */
function releaseEmptyFence(d: RecoveryDeps, out: RecoveryResult): void {
  const f = d.store.getUpgradeFence();
  if (f === null || f.state === "released" || f.state === "requested" || runPhases(d.store, f.run_id).length > 0) return;
  if (f.lane_pid !== d.selfPid && d.pidAlive(f.lane_pid)) { out.skippedLive.push(f.run_id); return; }
  d.store.releaseUpgradeFence(f.run_id, d.now()); out.released.push(f.run_id);
}
```

(`restore` writes `restored` or `restore_failed` itself (Task 11), so a recovery cut short after a good restore finds
`restored` next time and only releases.)

- [ ] **Step 4: Run** `npx vitest run tests/upgrade` → PASS.
- [ ] **Step 5: Commit.** `git add src/upgrade/journal.ts src/upgrade/recovery.ts tests/upgrade/journal.test.ts tests/upgrade/recovery.test.ts && git commit -m "feat(upgrade): phase journal with intent rows and restore-only recovery"`

### Task 11: launchd driver, restart verification, promote and restore

**Files:**
- Create: `src/upgrade/verify.ts`, `src/upgrade/promote.ts`, `src/upgrade/restore.ts`, `src/upgrade/vault-store.ts`
- Modify: `src/upgrade/launchd.ts` (the full driver; Task 9 added only `kickstartLaneJob`)
- Test: `tests/upgrade/launchd.test.ts`, `tests/upgrade/verify.test.ts`, `tests/upgrade/promote.test.ts`,
  `tests/upgrade/restore.test.ts`, `tests/upgrade/vault-store.test.ts`, `tests/upgrade/crash-points.test.ts`,
  `tests/upgrade/helpers/promote-fakes.ts`

**Interfaces:**
- Consumes: `ToolSpec`, `Candidate`, `Rollback`, `StopState` (Tasks 1, 4), `keepArtifact`/`verifyArtifact` (Task 3),
  `writePhase`/`runPhases`/`rollbackOf`/`PhaseEntry` (Task 10), `setUpgradeFencePhase`/`releaseUpgradeFence`/`commitToolVersion`/
  `upsertToolVersion` (Task 2), `checkGateway` (`src/omp/omp-gateway-health.ts:113`), `getLatestDaemonBoot` (`run-store.ts:3427`),
  `getPollHeartbeat` (`:3172`), `ompOneShotArgs` (`src/llm/providers/omp.ts:46`).
- Produces:
  ```ts
  // launchd.ts
  export interface LaunchdDriver { bootout(label: string): Promise<void>; bootstrap(label: string): Promise<void>;
    kickstart(label: string, kill: boolean): Promise<void>; pidOf(label: string): Promise<number | null> }
  export function launchdDriver(exec: Exec, uid: number, agentsDir: string): LaunchdDriver;
  export function parseLaunchctlPid(print: string): number | null;
  // verify.ts
  export interface ConsumerCheck { ok: boolean; observed: Observed; problems: string[] }
  export interface VerifyDeps { launchd: LaunchdDriver; exec: Exec; fetch: typeof fetch; store: RunStore; projectRoot: string;
    ports: { vault: number; gateway: number }; urls: { vault: string; gateway: string }; gatewayToken: () => string;
    sleep: (ms: number) => Promise<void>; probeEnv: Record<string, string> }
  export function verifyConsumer(label: string, want: Identity, before: number | null, d: VerifyDeps): Promise<ConsumerCheck>;
  export function healthVersion(label: string, exe: string | null, d: VerifyDeps): Promise<string | null>;
  export function verifyDaemon(kickedAt: string, before: number | null, d: VerifyDeps): Promise<ConsumerCheck>;
  export function liveProviderCalls(d: VerifyDeps & { ompBin: string }): Promise<string[]>;   // problems; [] = one call per provider passed
  // vault-store.ts
  export function backupVaultStore(profileDir: string, to: string): Promise<{ dir: string; sha256: string }>;
  export function restoreVaultStore(profileDir: string, backup: { dir: string; sha256: string }): Promise<void>;
  // promote.ts
  export interface PromoteOps { verifyConsumer: typeof verifyConsumer; verifyDaemon: typeof verifyDaemon; liveProviderCalls: typeof liveProviderCalls;
    backupVaultStore: typeof backupVaultStore; restoreVaultStore: typeof restoreVaultStore; keepArtifact: typeof keepArtifact;
    verifyArtifact: typeof verifyArtifact; ensureNatives: (version: string) => Promise<string | null> }
  export interface PromoteDeps extends VerifyDeps { tools: Record<ToolName, ToolSpec>; run_id: string; now: () => string; root: string;
    stop: () => StopState; arch: string; vaultProfileDir: string; ompBin: string; ops: PromoteOps;
    /** Task 17's gate only: a candidate identical to production is a no-op promote instead of a refusal (Fable I6). */
    allowIdentical?: boolean }
  export type Phase = (phase: PhaseName, extra?: Partial<PhaseEntry>) => void;
  export interface Step { name: string; run: () => Promise<string | null> }  // null = ok; else a fixed problem code
  /** `after` says what the failed run left: `released` (nothing was changed), `restored` (rolled back, verified), `restore_failed` (fence held). */
  export type PromoteResult = { ok: true } | { ok: false; reason: string; after: "released" | "restored" | "restore_failed" };
  export const stopReason: (s: StopState) => "killed" | "parked" | "disarmed" | null;
  export function phaser(d: PromoteDeps, tool: ToolName, old: Identity | null, cand: Identity | null): Phase;
  export function runSteps(steps: Step[], d: PromoteDeps): Promise<string | null>;
  export function ompRestartSteps(want: Identity, d: PromoteDeps, phase: Phase, install: Step | null): Step[];
  export function restartOmpConsumers(want: Identity, d: PromoteDeps, phase: Phase): Promise<string | null>;  // drift and adopt (Fable I3, I7)
  export function commitAndRelease(tool: ToolName, cand: Candidate, old: ToolVersionRow, d: PromoteDeps, phase: Phase, changedBy: ChangedBy): Promise<PromoteResult>;
  export function promote(tool: ToolName, cand: Candidate, d: PromoteDeps, changedBy?: ChangedBy): Promise<PromoteResult>;
  export function realOps(d: { exec: Exec; ompBin: string }): PromoteOps;
  // restore.ts
  export type RestoreResult = { ok: boolean; reason: string };
  export function restore(tool: ToolName, run: readonly PhaseEntry[], reason: string, d: PromoteDeps, target?: Rollback | null): Promise<RestoreResult>;
  ```

Rules (Rev 2): `promote` writes `fenced`, then `mutating` (with the rollback target: the row's good artifact as it is
**before** anything changes) before the vault bootout or any install (Fable B2, codex 1); `intent:restart:<label>` before
each restart (codex 12: the vault store is restored whenever the candidate vault may have started); every step runs inside
a `try` and any throw restores (Fable B2: rev 1's loop had no catch); a stop after `mutating` restores; the version row and
`verified` are committed in one transaction at the end (codex 2) and the rollback target always comes from the journal,
never from the row; a restore that fails writes `restore_failed`, keeps the fence and returns `after: "restore_failed"` (codex 15).
`restore` takes an explicit target, so the watch can roll a committed version back (Fable B5).

- [ ] **Step 1: The fakes** — dependency-injected (`PromoteOps`), so no `vi.mock`; every effect appends one line to `log`
  and `hangAt` makes that effect never return (a crash: the lane process stops there).

```ts
// tests/upgrade/helpers/promote-fakes.ts
import type { RunStore } from "../../../src/run/run-store.js";
import type { PhaseEntry } from "../../../src/upgrade/journal.js";
import type { PromoteDeps, PromoteOps } from "../../../src/upgrade/promote.js";
import type { ToolSpec } from "../../../src/upgrade/registry.js";
import type { Candidate, StopState, ToolName } from "../../../src/upgrade/types.js";

export interface PromoteFakeOpts { failVerify?: string; artifactCorrupt?: boolean; stop?: StopState; hangAt?: string }
export const OLD = { version: "19.4.8", sha256: "a".repeat(64), artifact: "/a/omp/19.4.8-aaaaaaaaaaaa" };
export const CAND: Candidate = { tool: "omp", version: "19.4.9", path: "/s/omp", bin: "/s/omp", sha256: "b".repeat(64), size: 1, scratch: "/s" };

export function fakePromoteDeps(store: RunStore, o: PromoteFakeOpts = {}, run_id = "u1:omp", log: string[] = []) {
  let pid = 100; let installed = OLD.sha256;
  const fx = async <T>(line: string, v: T): Promise<T> => { if (o.hangAt === line) await new Promise(() => undefined); log.push(line); return v; };
  if (store.getToolVersion("omp") === null) store.upsertToolVersion({ tool: "omp", version: OLD.version, sha256: OLD.sha256, good_artifact: OLD.artifact,
    previous_version: null, previous_sha256: null, previous_artifact: null, changed_at: "2026-12-01T00:00:00.000Z", changed_by: "adopt", last_check_at: null, last_verdict: null, inconclusive_weeks: 0 });
  const tool = (name: ToolName): ToolSpec => ({ name, inPlaceOnly: false, consumers: [], productionPath: `/p/${name}`,
    identity: () => fx("identity", { version: "x", sha256: installed, size: 1 }), latest: async () => CAND.version, fetchCandidate: async () => CAND,
    install: async (u) => { await fx(`install ${u}`, undefined); installed = u === OLD.artifact ? OLD.sha256 : u === CAND.path ? CAND.sha256 : installed; },
    disableSelfUpdate: async () => undefined });
  // failVerify fails only the CANDIDATE's verification, so the restore that follows (verifying OLD) can pass
  const ok = (label: string, wantSha?: string) => ({ ok: !(o.failVerify === label && (wantSha === undefined || wantSha === CAND.sha256)), observed: { label, pid: 1, sha256: null, version: null }, problems: [] });
  const ops: PromoteOps = {
    verifyConsumer: (label, want) => fx(`verify ${label}`, ok(label, want.sha256)), verifyDaemon: () => fx("verify daemon", ok("daemon")),
    liveProviderCalls: () => fx("providers", []), backupVaultStore: () => fx("backup", { dir: "/b", sha256: "c".repeat(64) }),
    restoreVaultStore: () => fx("restore store", undefined), keepArtifact: (t, _s, id) => fx(`keep ${t}`, { path: `/a/${t}/${id.version}`, sha256: id.sha256, version: id.version }),
    verifyArtifact: async () => !o.artifactCorrupt, ensureNatives: () => fx("natives", null)
  };
  const d = {
    store, run_id, now: () => new Date().toISOString(), root: "/r", arch: "x64", vaultProfileDir: "/v", ompBin: "/p/omp", projectRoot: "/repo", ops,
    stop: () => o.stop ?? { killed: false, parked: false, disarmed: false },
    tools: { omp: tool("omp"), agy: tool("agy"), codex: tool("codex"), claude_code: tool("claude_code") },
    launchd: { bootout: (l: string) => fx(`bootout ${l}`, undefined), bootstrap: (l: string) => fx(`bootstrap ${l}`, undefined),
      kickstart: (l: string, k: boolean) => fx(`kickstart ${k ? "-k " : ""}${l}`, undefined), pidOf: async () => (pid += 1) },
    exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), fetch: (async () => new Response("{}")) as typeof fetch,
    sleep: async () => undefined, probeEnv: {}, ports: { vault: 18765, gateway: 18766 },
    urls: { vault: "http://127.0.0.1:18765", gateway: "http://127.0.0.1:18766" }, gatewayToken: () => "t"
  } satisfies PromoteDeps;
  const hold = () => { store.requestUpgradeFence({ run_id, lane_pid: process.pid, budget_ms: 60_000, acquire_ms: 600_000, now: d.now() }); store.acquireUpgradeFence(run_id, d.now(), "2099-01-01T00:00:00.000Z"); };
  return { d, log, hold, phases: (): PhaseEntry["phase"][] => store.listUpgradeEvents("upgrade_phase", run_id).map((e) => e.payload.phase as PhaseEntry["phase"]) };
}
```

- [ ] **Step 2: Failing tests.**

```ts
// tests/upgrade/promote.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { promote } from "../../src/upgrade/promote.js";
import { CAND, fakePromoteDeps, OLD } from "./helpers/promote-fakes.js";

describe("promote omp (spec §5.1: the order; intent before every change; each restart verified before the next)", () => {
  it("runs the full order and commits the row with `verified`", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); f.hold();
    expect(await promote("omp", CAND, f.d)).toEqual({ ok: true });
    expect(f.log).toEqual(["identity", "bootout com.houge.omp-vault", "backup", "install /s/omp", "natives", "bootstrap com.houge.omp-vault",
      "verify com.houge.omp-vault", "kickstart -k com.houge.omp-gateway", "verify com.houge.omp-gateway", "kickstart -k com.houge.daemon",
      "verify daemon", "providers", "keep omp"]);
    expect(f.phases()).toEqual(["fenced", "mutating", "installed", "intent:restart:com.houge.omp-vault", "restarted:com.houge.omp-vault",
      "intent:restart:com.houge.omp-gateway", "restarted:com.houge.omp-gateway", "intent:restart:com.houge.daemon", "restarted:com.houge.daemon", "verified", "released"]);
    expect(s.getToolVersion("omp")).toMatchObject({ version: "19.4.9", changed_by: "lane", previous_version: "19.4.8", previous_sha256: OLD.sha256, previous_artifact: OLD.artifact });
    expect(s.getUpgradeFence()?.state).toBe("released");
  });
  it("the `mutating` row carries the rollback target as it was before any change (codex 2)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); f.hold();
    await promote("omp", CAND, f.d);
    const m = s.listUpgradeEvents("upgrade_phase", "u1:omp").find((e) => e.payload.phase === "mutating");
    expect(m?.payload.rollback).toEqual(OLD);
  });
  it("a failed gateway verification restores the old artifact and never reaches verified", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s, { failVerify: "com.houge.omp-gateway" }); f.hold();
    expect(await promote("omp", CAND, f.d)).toMatchObject({ ok: false, after: "restored" });
    expect(f.phases()).not.toContain("verified"); expect(f.phases()).toContain("restored");
    expect(f.log).toContain(`install ${OLD.artifact}`);
    expect(f.log).toContain("restore store"); // the candidate vault started (intent:restart:vault was written): codex 12
  });
  it("houge.kill before `mutating` releases without touching anything", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s, { stop: { killed: true, parked: false, disarmed: false } }); f.hold();
    expect(await promote("omp", CAND, f.d)).toMatchObject({ ok: false, reason: "stopped:killed", after: "released" });
    expect(f.log).toEqual(["identity"]);
  });
  it("a candidate identical to production is refused, unless the gate-only flag allows a no-op (Fable I6)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); f.hold();
    const same = { ...CAND, sha256: OLD.sha256 };
    expect(await promote("omp", same, f.d)).toMatchObject({ ok: false, reason: "identical" });
    const g = fakePromoteDeps(s, {}, "u2:omp"); g.hold();
    expect(await promote("omp", same, { ...g.d, allowIdentical: true })).toEqual({ ok: true });
    expect(g.log).toEqual(["identity"]); expect(g.phases()).toEqual(["fenced", "verified", "released"]);
  });
});
```

```ts
// tests/upgrade/crash-points.test.ts — one test per crash point (Fable B2, codex 1): the lane stops at that effect; recovery must restore (or release when nothing changed)
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { promote } from "../../src/upgrade/promote.js";
import { recover } from "../../src/upgrade/recovery.js";
import { restore } from "../../src/upgrade/restore.js";
import { CAND, fakePromoteDeps, OLD } from "./helpers/promote-fakes.js";

const tick = () => new Promise((r) => setTimeout(r, 20));
const POINTS: Array<[string, "release" | "restore", boolean]> = [ // [the effect the lane dies in, expected recovery, vault store restored?]
  ["identity", "release", false], ["bootout com.houge.omp-vault", "restore", false], ["backup", "restore", false],
  ["install /s/omp", "restore", false], ["natives", "restore", false], ["bootstrap com.houge.omp-vault", "restore", true],
  ["verify com.houge.omp-vault", "restore", true], ["kickstart -k com.houge.omp-gateway", "restore", true],
  ["kickstart -k com.houge.daemon", "restore", true], ["providers", "restore", true], ["keep omp", "restore", true]
];
describe("a lane killed at each crash point is reconciled at the next start", () => {
  it.each(POINTS)("dies in %s → %s", async (at, want, store) => {
    const s = RunStore.openInMemory(); const dying = fakePromoteDeps(s, { hangAt: at }); dying.hold();
    s.claimUpgradeFence("u1:omp", 999_999);              // the dying lane's pid: dead once we recover
    void promote("omp", CAND, dying.d); await tick();
    const next = fakePromoteDeps(s);                      // the next lane: same store, no hang
    const r = await recover({ store: s, now: next.d.now, selfPid: process.pid, pidAlive: (p) => p === process.pid,
      restore: (run, why) => restore("omp", run, why, next.d).then((x) => x.ok) });
    expect(r.released).toEqual(["u1:omp"]);
    expect(s.getUpgradeFence()?.state).toBe("released");
    expect(next.log.includes(`install ${OLD.artifact}`)).toBe(want === "restore");
    expect(next.log.includes("restore store")).toBe(store);
    if (want === "restore") expect(s.getToolVersion("omp")).toMatchObject({ version: OLD.version, sha256: OLD.sha256 });
  });
  it("dies after the commit, before `released`: recovery releases without restoring (the commit is atomic with `verified`)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); f.hold();
    s.commitToolVersion({ ...s.getToolVersion("omp")!, version: "19.4.9", sha256: CAND.sha256, changed_by: "lane" }, { run_id: "u1:omp", tool: "omp", phase: "verified" });
    s.appendUpgradeEvent("upgrade_phase", "u1:omp", { run_id: "u1:omp", tool: "omp", phase: "fenced", at: f.d.now() });
    s.claimUpgradeFence("u1:omp", 999_999);
    const r = await recover({ store: s, now: f.d.now, selfPid: process.pid, pidAlive: (p) => p === process.pid, restore: async () => true });
    expect(r).toMatchObject({ restored: [], released: ["u1:omp"] });
  });
});
```

```ts
// tests/upgrade/restore.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { restore } from "../../src/upgrade/restore.js";
import { fakePromoteDeps, OLD } from "./helpers/promote-fakes.js";

const run = (s: RunStore) => s.listUpgradeEvents("upgrade_phase", "u1:omp").map((e) => e.payload as never);
const journal = (s: RunStore, phases: string[]) => { for (const phase of phases) s.appendUpgradeEvent("upgrade_phase", "u1:omp",
  { run_id: "u1:omp", tool: "omp", phase, old: null, candidate: null, at: "2026-12-13T16:00:00.000Z", ...(phase === "mutating" ? { rollback: OLD } : {}),
    ...(phase.startsWith("intent:restart") ? { store_backup: { dir: "/b", sha256: "c".repeat(64) } } : {}) }); };

describe("restore (spec §5.3)", () => {
  it("refuses an artifact whose checksum does not verify: installs nothing, writes restore_failed, pages", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s, { artifactCorrupt: true }); journal(s, ["fenced", "mutating"]);
    expect((await restore("omp", run(s), "test", f.d)).ok).toBe(false);
    expect(f.log.some((l) => l.startsWith("install"))).toBe(false);
    expect(s.listUpgradeEvents("upgrade_phase", "u1:omp").at(-1)?.payload.phase).toBe("restore_failed");
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_restore_failed");
  });
  it("runs under /kill and /disarm, but does not kickstart a killed daemon (AGENTS.md Tier C)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s, { stop: { killed: true, parked: false, disarmed: true } }); journal(s, ["fenced", "mutating"]);
    expect((await restore("omp", run(s), "test", f.d)).ok).toBe(true);
    expect(f.log).toContain(`install ${OLD.artifact}`);
    expect(f.log).not.toContain("kickstart -k com.houge.daemon");
  });
  it("restores the vault store between bootout and bootstrap when the candidate vault may have started (codex 12)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); journal(s, ["fenced", "mutating", "installed", "intent:restart:com.houge.omp-vault"]);
    await restore("omp", run(s), "test", f.d);
    expect(f.log.indexOf("restore store")).toBeGreaterThan(f.log.indexOf("bootout com.houge.omp-vault"));
    expect(f.log.indexOf("restore store")).toBeLessThan(f.log.indexOf("bootstrap com.houge.omp-vault"));
  });
  it("an explicit target rolls a COMMITTED version back and swaps the row (the watch, Fable B5 / reviewer S6)", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s, {}, "w1:agy:restore");
    s.upsertToolVersion({ tool: "agy", version: "1.5.28", sha256: "b".repeat(64), good_artifact: "/a/agy/NEW-1.5.28", previous_version: "1.5.27",
      previous_sha256: "d".repeat(64), previous_artifact: "/a/agy/OLD-1.5.27", changed_at: "2026-12-12T00:00:00.000Z", changed_by: "lane", last_check_at: null, last_verdict: "pass", inconclusive_weeks: 0 });
    const r = await restore("agy", [], "watch", f.d, { version: "1.5.27", sha256: "d".repeat(64), artifact: "/a/agy/OLD-1.5.27" });
    expect(f.log).toContain("install /a/agy/OLD-1.5.27");
    expect(r.ok).toBe(false); // the fake's identity after install is not "d"*64: a restore that does not verify is never "restored"
  });
});
```

(The last case also proves the identity check after a plain install; a companion case with a fake whose identity returns
`"d".repeat(64)` after that install asserts `ok: true` and the row swapped to `1.5.27` with `previous_*` null.)

```ts
// tests/upgrade/launchd.test.ts
import { describe, expect, it } from "vitest";
import type { Exec } from "../../src/upgrade/exec.js";
import { launchdDriver, parseLaunchctlPid } from "../../src/upgrade/launchd.js";

describe("launchd driver (the exact argv the runbook uses, deploy/launchd/README.md)", () => {
  it("parses the pid line of `launchctl print`, and null when the job runs nothing", () => {
    expect(parseLaunchctlPid("\tstate = running\n\tpid = 39754\n")).toBe(39754);
    expect(parseLaunchctlPid("\tstate = not running\n")).toBeNull();
  });
  it("issues bootout, bootstrap and kickstart [-k] with the gui/<uid> domain", async () => {
    const calls: string[][] = []; const exec: Exec = async (_f, a) => { calls.push([...a]); return { code: 0, stdout: "", stderr: "", timedOut: false }; };
    const l = launchdDriver(exec, 501, "/LA");
    await l.bootout("com.houge.omp-vault"); await l.bootstrap("com.houge.omp-vault"); await l.kickstart("com.houge.daemon", true); await l.kickstart("com.houge.upgrade", false);
    expect(calls).toEqual([["bootout", "gui/501/com.houge.omp-vault"], ["bootstrap", "gui/501", "/LA/com.houge.omp-vault.plist"],
      ["kickstart", "-k", "gui/501/com.houge.daemon"], ["kickstart", "gui/501/com.houge.upgrade"]]);
  });
  it("a non-zero launchctl exit throws (a failed restart must never read as done)", async () => {
    const l = launchdDriver(async () => ({ code: 5, stdout: "", stderr: "", timedOut: false }), 501, "/LA");
    await expect(l.bootstrap("com.houge.omp-vault")).rejects.toThrow(/exited 5/);
  });
});
```

```ts
// tests/upgrade/vault-store.test.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backupVaultStore, restoreVaultStore } from "../../src/upgrade/vault-store.js";

const store = () => { const p = mkdtempSync(join(tmpdir(), "houge-vault-")); mkdirSync(join(p, "agent"));
  for (const f of ["agent.db", "agent.db-wal", "agent.db-shm"]) writeFileSync(join(p, "agent", f), `old-${f}`, { mode: 0o600 }); return p; };
describe("vault store backup (deploy/launchd/README.md google-drop procedure: stopped vault, cp -p agent.db*)", () => {
  it("copies the three files into a 0700 dir and returns agent.db's sha256", async () => {
    const p = store(); const to = join(mkdtempSync(join(tmpdir(), "houge-bk-")), "vault-backup");
    const b = await backupVaultStore(p, to);
    expect(b.sha256).toBe(createHash("sha256").update("old-agent.db").digest("hex"));
    expect(statSync(to).mode & 0o777).toBe(0o700);
    for (const f of ["agent.db", "agent.db-wal", "agent.db-shm"]) expect(statSync(join(to, f)).mode & 0o777).toBe(0o600);
  });
  it("restore removes the newer -wal/-shm first, copies the backup back, and refuses a backup whose sha256 changed", async () => {
    const p = store(); const to = join(mkdtempSync(join(tmpdir(), "houge-bk-")), "vault-backup"); const b = await backupVaultStore(p, to);
    writeFileSync(join(p, "agent", "agent.db"), "candidate-wrote-this"); writeFileSync(join(p, "agent", "agent.db-wal"), "newer-wal");
    await restoreVaultStore(p, b);
    expect(readFileSync(join(p, "agent", "agent.db"), "utf8")).toBe("old-agent.db");
    expect(readFileSync(join(p, "agent", "agent.db-wal"), "utf8")).toBe("old-agent.db-wal");
    writeFileSync(join(to, "agent.db"), "tampered");
    await expect(restoreVaultStore(p, b)).rejects.toThrow(/sha256/);
  });
  it("a backup without a -wal/-shm restores without one (an absent sidecar is not created)", async () => {
    const p = store(); for (const f of ["agent.db-wal", "agent.db-shm"]) rmSync(join(p, "agent", f));
    const to = join(mkdtempSync(join(tmpdir(), "houge-bk-")), "vault-backup"); const b = await backupVaultStore(p, to);
    writeFileSync(join(p, "agent", "agent.db-wal"), "newer-wal");
    await restoreVaultStore(p, b);
    expect(existsSync(join(p, "agent", "agent.db-wal"))).toBe(false);
  });
});
```

`tests/upgrade/verify.test.ts` (fakes for `LaunchdDriver`, `exec` keyed by argv, `fetch` keyed by URL, and the store's boot
and heartbeat rows written with `recordDaemonBoot`/`recordPollHeartbeat`):

```ts
// tests/upgrade/verify.test.ts (the cases; each builds `d: VerifyDeps` with fakes(...) below)
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import type { Exec } from "../../src/upgrade/exec.js";
import { verifyConsumer, verifyDaemon, type VerifyDeps } from "../../src/upgrade/verify.js";

function fakes(o: { pids: Array<number | null>; exe?: string; exeSha?: string; owner?: number; gwVersion?: string; probeExit?: number; store?: RunStore }): VerifyDeps {
  let i = 0;
  const exec: Exec = async (f, a) => {
    if (f === "/usr/sbin/lsof" && a.includes("txt")) return { code: 0, stdout: `p1\nn${o.exe ?? "/x/omp"}\n`, stderr: "", timedOut: false };
    if (f === "/usr/sbin/lsof") return { code: 0, stdout: `p${o.owner ?? 0}\n`, stderr: "", timedOut: false };
    if (a[1] === "omp" && a[2] === "probe") return { code: o.probeExit ?? 0, stdout: "", stderr: "", timedOut: false };
    return { code: 0, stdout: "omp/19.4.9\n", stderr: "", timedOut: false };
  };
  const fetch = (async (url: string) => new Response(JSON.stringify(String(url).endsWith("/healthz") && !String(url).includes("/v1/") ? { ok: true, version: o.gwVersion ?? "19.4.9" }
    : String(url).endsWith("/v1/models") ? { data: [{ owned_by: "anthropic" }, { owned_by: "openai-codex" }, { owned_by: "kimi-code" }] } : { ok: true }))) as unknown as typeof fetch;
  return { launchd: { bootout: async () => undefined, bootstrap: async () => undefined, kickstart: async () => undefined, pidOf: async () => o.pids[Math.min(i++, o.pids.length - 1)] ?? null },
    exec, fetch, store: o.store ?? RunStore.openInMemory(), projectRoot: "/repo", ports: { vault: 18765, gateway: 18766 },
    urls: { vault: "http://v", gateway: "http://g" }, gatewayToken: () => "t", sleep: async () => undefined, probeEnv: {} };
}
const want = { version: "19.4.9", sha256: "x", size: 0 };
describe("verifyConsumer (spec §5.1: pid, executable hash and version, port owner, health)", () => {
  it("an unchanged pid is no restart", async () => {
    expect((await verifyConsumer("com.houge.omp-gateway", want, 7, fakes({ pids: [7] }))).problems).toContain("no new pid");
  });
  it("another listener on the port, another executable or another /healthz version is a failure", async () => {
    const r = await verifyConsumer("com.houge.omp-gateway", want, 7, fakes({ pids: [8], owner: 9, gwVersion: "19.4.8" }));
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(expect.arrayContaining(["port not owned by the new pid", "version 19.4.8 is not 19.4.9", "executable sha256 differs"]));
  });
});
describe("verifyDaemon (spec §5.1: boot row, heartbeat after it, `houge omp probe`)", () => {
  it("fails without a boot row from the new pid, and on a probe exit other than 0", async () => {
    const s = RunStore.openInMemory();
    expect((await verifyDaemon("2026-12-13T16:00:00.000Z", 1, fakes({ pids: [2], store: s }))).ok).toBe(false);
    s.recordDaemonBoot({ boot_id: "b", started_at: "2026-12-13T16:00:05.000Z", pid: 2, reason: "kickstart", reload_sha: null, reload_subject: null, reload_branch: null, reload_merged_at: null } as never);
    s.recordPollHeartbeat({ now: "2026-12-13T16:00:09.000Z", ok: true });
    expect((await verifyDaemon("2026-12-13T16:00:00.000Z", 1, fakes({ pids: [2], store: s, probeExit: 3 }))).problems).toEqual(["omp probe exit 3"]);
    expect((await verifyDaemon("2026-12-13T16:00:00.000Z", 1, fakes({ pids: [2], store: s }))).ok).toBe(true);
  });
});
```
(The sha256 case passes because the fake `lsof` names `/x/omp`, which does not exist: `sha256File` rejects, the sha is
null, and null is not `want.sha256`. A matching-hash case writes a temp file and points `exe` at it. `recordDaemonBoot`'s
input carries more code fields than the cast lists; the implementer fills them from `DaemonBootInput`.)

- [ ] **Step 3: Run, expect FAIL.**

- [ ] **Step 4: Implement `launchd.ts`, `vault-store.ts`, `verify.ts`.**

```ts
// launchd.ts (additions)
export const parseLaunchctlPid = (print: string): number | null => { const m = /^\s*pid = (\d+)$/m.exec(print); return m ? Number(m[1]) : null; };
export function launchdDriver(exec: Exec, uid: number, agentsDir: string): LaunchdDriver {
  const run = async (args: string[]): Promise<void> => { const r = await exec("/bin/launchctl", args, { timeoutMs: 30_000 }); if (r.code !== 0) throw new Error(`launchctl ${args[0]} exited ${r.code}`); };
  return {
    bootout: (l) => run(["bootout", `gui/${uid}/${l}`]),
    bootstrap: (l) => run(["bootstrap", `gui/${uid}`, join(agentsDir, `${l}.plist`)]),
    kickstart: (l, kill) => run(["kickstart", ...(kill ? ["-k"] : []), `gui/${uid}/${l}`]),
    pidOf: async (l) => { const r = await exec("/bin/launchctl", ["print", `gui/${uid}/${l}`], { timeoutMs: 10_000 }); return r.code === 0 ? parseLaunchctlPid(r.stdout) : null; }
  };
}
```

```ts
// verify.ts
import { join } from "node:path";
import { checkGateway } from "../omp/omp-gateway-health.js";
import type { RunStore } from "../run/run-store.js";
import type { Exec } from "./exec.js";
import type { Observed } from "./journal.js";
import type { LaunchdDriver } from "./launchd.js";
import { LABELS, type Identity } from "./types.js";
import { parseToolVersion, sha256File } from "./versions.js";
// (ConsumerCheck and VerifyDeps as in the Interfaces block)

async function newPid(label: string, before: number | null, d: VerifyDeps): Promise<number | null> {
  for (let i = 0; i < 40; i++) { const pid = await d.launchd.pidOf(label); if (pid !== null && pid !== before) return pid; await d.sleep(1_000); }
  return null; // task 0 §4: ThrottleInterval 10 s plus the health poll; 40 s per consumer
}
async function exeOf(pid: number, d: VerifyDeps): Promise<string | null> {
  const out = (await d.exec("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { timeoutMs: 10_000 })).stdout;
  return out.split("\n").find((l) => l.startsWith("n/"))?.slice(1) ?? null;
}
async function portOwner(port: number, d: VerifyDeps): Promise<number | null> {
  const m = /^p(\d+)$/m.exec((await d.exec("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { timeoutMs: 10_000 })).stdout);
  return m ? Number(m[1]) : null;
}

export async function healthVersion(label: string, exe: string | null, d: VerifyDeps): Promise<string | null> {
  if (label === LABELS.gateway) {
    const h = await checkGateway({ gatewayUrl: d.urls.gateway, vaultUrl: d.urls.vault }, d.gatewayToken(), d.fetch);
    return h.tokenAccepted && h.vaultOk ? (h.version?.replace(/^omp\//, "") ?? null) : null;
  }
  const r = await d.fetch(`${d.urls.vault}/v1/healthz`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
  if (!r?.ok || exe === null) return null;
  return parseToolVersion("omp", (await d.exec(exe, ["--version"], { timeoutMs: 15_000, cwd: "/" })).stdout);
}

export async function verifyConsumer(label: string, want: Identity, before: number | null, d: VerifyDeps): Promise<ConsumerCheck> {
  const pid = await newPid(label, before, d);
  if (pid === null) return { ok: false, observed: { label, pid: null, sha256: null, version: null }, problems: ["no new pid"] };
  const exe = await exeOf(pid, d); const sha = exe ? await sha256File(exe).catch(() => null) : null;
  const version = await healthVersion(label, exe, d);
  const problems = [
    ...(sha !== want.sha256 ? ["executable sha256 differs"] : []),
    ...((await portOwner(label === LABELS.vault ? d.ports.vault : d.ports.gateway, d)) !== pid ? ["port not owned by the new pid"] : []),
    ...(version !== want.version ? [`version ${version ?? "none"} is not ${want.version}`] : [])
  ];
  return { ok: problems.length === 0, observed: { label, pid, sha256: sha, version }, problems };
}

/** Spec §5.1: the boot row (written after migrations), a heartbeat after it, and `houge omp probe` (a CLI child: never fenced). */
export async function verifyDaemon(kickedAt: string, before: number | null, d: VerifyDeps): Promise<ConsumerCheck> {
  const observed: Observed = { label: LABELS.daemon, pid: null, sha256: null, version: null };
  for (let i = 0; i < 120; i++) {
    const pid = await d.launchd.pidOf(LABELS.daemon); const boot = d.store.getLatestDaemonBoot(); const hb = d.store.getPollHeartbeat();
    const booted = pid !== null && pid !== before && boot !== null && boot.pid === pid && boot.started_at > kickedAt;
    if (booted && hb?.last_success_at && hb.last_success_at > boot.started_at) {
      observed.pid = pid;
      const probe = await d.exec(process.execPath, [join(d.projectRoot, "dist", "cli.js"), "omp", "probe"], { cwd: d.projectRoot, timeoutMs: 600_000, env: d.probeEnv });
      return probe.code === 0 ? { ok: true, observed, problems: [] } : { ok: false, observed, problems: [`omp probe exit ${probe.code}`] };
    }
    await d.sleep(1_000);
  }
  return { ok: false, observed, problems: ["no boot row and heartbeat from a new pid within 120 s"] };
}
```
`liveProviderCalls(d)`: for each of `GATEWAY_PROVIDERS` (`omp-gateway.ts:11`), one one-shot of `d.ompBin` with
`ompOneShotArgs(cfg, m, [], writeOneShotConfigFile(resolveDaemonTmpDir()))` on the first leg of
`resolveOmpConfig(process.env).ticks` with that provider, the prompt on stdin, env `ompChildEnv(cfg, ompRoot())`; each must
exit 0 **within 120 s per call** (`timeoutMs: 120_000`, the one-shot default `HOUGE_OMP_ONESHOT_TIMEOUT_MS`; a timeout is a
problem `provider:<name>:timeout`, so three calls bound `providers` at 6 min, which `OMP_FENCE_FLOOR_MS` counts); a provider
with no ticks leg, or a non-zero exit, is a problem `provider:<name>`.

```ts
// src/upgrade/vault-store.ts — deploy/launchd/README.md's procedure: the vault is booted out first (the caller's step), then cp -p agent.db*
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sha256File } from "./versions.js";

const FILES = ["agent.db", "agent.db-wal", "agent.db-shm"] as const;

/** Copies the stopped vault's store (modes kept, 0700 dir); the returned identity is journaled with the backup (Task 11). */
export async function backupVaultStore(profileDir: string, to: string): Promise<{ dir: string; sha256: string }> {
  mkdirSync(to, { recursive: true, mode: 0o700 }); chmodSync(to, 0o700);
  const src = join(profileDir, "agent");
  if (!existsSync(join(src, "agent.db"))) throw new Error("vault store has no agent.db");
  for (const f of FILES) { if (!existsSync(join(src, f))) continue; copyFileSync(join(src, f), join(to, f)); chmodSync(join(to, f), 0o600); }
  return { dir: to, sha256: await sha256File(join(to, "agent.db")) };
}

/** Restore (vault already booted out): the newer -wal/-shm go first, then the backup's files come back; a changed backup is refused. */
export async function restoreVaultStore(profileDir: string, backup: { dir: string; sha256: string }): Promise<void> {
  if ((await sha256File(join(backup.dir, "agent.db"))) !== backup.sha256) throw new Error("vault backup sha256 differs from its journaled identity");
  const dst = join(profileDir, "agent");
  for (const f of ["agent.db-wal", "agent.db-shm"]) rmSync(join(dst, f), { force: true });
  for (const f of FILES) { if (!existsSync(join(backup.dir, f))) continue; copyFileSync(join(backup.dir, f), join(dst, f)); chmodSync(join(dst, f), 0o600); }
}
```

- [ ] **Step 5: Implement `promote.ts`.**

```ts
// src/upgrade/promote.ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorCode } from "../domain/error-code.js";
import { ompOneShotArgs, AGY_PROVIDER } from "../llm/providers/omp.js";
import { resolveOmpConfig } from "../omp/omp-config.js";
import { ompChildEnv, ompRoot, writeOneShotConfigFile } from "../omp/omp-gateway.js";
import { resolveDaemonTmpDir } from "../run/daemon-tmp.js";
import { keepArtifact, verifyArtifact } from "./artifacts.js";
import type { Exec } from "./exec.js";
import { runPhases, writePhase, type PhaseEntry } from "./journal.js";
import { scratchDir } from "./paths.js";
import type { ToolSpec } from "./registry.js";
import { restore } from "./restore.js";
import { backupVaultStore, restoreVaultStore } from "./vault-store.js";
import { liveProviderCalls, verifyConsumer, verifyDaemon, type VerifyDeps } from "./verify.js";
import { LABELS, type Candidate, type ChangedBy, type Identity, type PhaseName, type StopState, type ToolName, type ToolVersionRow } from "./types.js";
// (PromoteOps, PromoteDeps, Phase, Step, PromoteResult as in the Interfaces block)

export const stopReason = (s: StopState): "killed" | "parked" | "disarmed" | null => (s.killed ? "killed" : s.parked ? "parked" : s.disarmed ? "disarmed" : null);
const idOf = (c: { version: string; sha256: string; size: number }): Identity => ({ version: c.version, sha256: c.sha256, size: c.size });
const backupDir = (d: PromoteDeps): string => join(scratchDir(d.root), d.run_id.replace(/:/g, "_"), "vault-backup");

export function phaser(d: PromoteDeps, tool: ToolName, old: Identity | null, cand: Identity | null): Phase {
  return (phase, extra = {}) => writePhase(d.store, { run_id: d.run_id, tool, phase, old, candidate: cand, at: d.now(), ...extra });
}

export async function promote(tool: ToolName, cand: Candidate, d: PromoteDeps, changedBy: ChangedBy = "lane"): Promise<PromoteResult> {
  const old = d.store.getToolVersion(tool);
  if (old === null || old.good_artifact === null) { d.store.releaseUpgradeFence(d.run_id, d.now()); return { ok: false, reason: "no_rollback_target", after: "released" }; } // never change what cannot be put back
  const phase = phaser(d, tool, idOf({ ...old, size: 0 }), idOf(cand));
  phase("fenced");
  if ((await d.tools[tool].identity()).sha256 === cand.sha256) return identical(d, phase);
  const why = stopReason(d.stop()); if (why) return releaseOnly(d, phase, `stopped:${why}`);
  phase("mutating", { rollback: { version: old.version, sha256: old.sha256, artifact: old.good_artifact } }); // Fable B2: intent first
  const install: Step = { name: "install", run: async () => { await d.tools[tool].install(cand.path); phase("installed"); return null; } };
  const steps = tool === "omp" ? ompRestartSteps(idOf(cand), d, phase, install)
    : [install, { name: "identity", run: async () => ((await d.tools[tool].identity()).sha256 === cand.sha256 ? null : "identity") }];
  const problem = await runSteps(steps, d);
  return problem === null ? commitAndRelease(tool, cand, old, d, phase, changedBy) : failAndRestore(tool, problem, d, phase);
}

function identical(d: PromoteDeps, phase: Phase): PromoteResult {
  if (!d.allowIdentical) return releaseOnly(d, phase, "identical");
  phase("verified"); phase("released"); d.store.releaseUpgradeFence(d.run_id, d.now());
  return { ok: true };
}

function releaseOnly(d: PromoteDeps, phase: Phase, reason: string): PromoteResult {
  phase("released", { reason }); d.store.releaseUpgradeFence(d.run_id, d.now());
  return { ok: false, reason, after: "released" };
}

/** Every step inside a try (Fable B2); a stop after `mutating` is a reason to restore, never to stop half-way (spec §5.4). */
export async function runSteps(steps: Step[], d: PromoteDeps): Promise<string | null> {
  for (const step of steps) {
    const why = stopReason(d.stop()); if (why) return `stopped:${why}`;
    try { const p = await step.run(); if (p !== null) return p; } catch (e) { return `${step.name}:${errorCode(e)}`; }
  }
  return null;
}

async function failAndRestore(tool: ToolName, problem: string, d: PromoteDeps, phase: Phase): Promise<PromoteResult> {
  const r = await restore(tool, runPhases(d.store, d.run_id), problem, d);
  if (!r.ok) return { ok: false, reason: problem, after: "restore_failed" };       // the fence stays held (§5.2); codex 15
  phase("released", { reason: problem }); d.store.releaseUpgradeFence(d.run_id, d.now());
  return { ok: false, reason: problem, after: "restored" };
}

/** codex 2: the row and `verified` in one transaction, after every check; only then `released`. */
export async function commitAndRelease(tool: ToolName, cand: Candidate, old: ToolVersionRow, d: PromoteDeps, phase: Phase, changedBy: ChangedBy): Promise<PromoteResult> {
  const kept = await d.ops.keepArtifact(tool, cand.path, idOf(cand), d.root, d.arch);
  const row: ToolVersionRow = { tool, version: cand.version, sha256: cand.sha256, good_artifact: kept.path, previous_version: old.version,
    previous_sha256: old.sha256, previous_artifact: old.good_artifact, changed_at: d.now(), changed_by: changedBy, last_check_at: d.now(), last_verdict: "pass", inconclusive_weeks: 0 };
  d.store.commitToolVersion(row, { run_id: d.run_id, tool, phase: "verified", old: idOf({ ...old, size: 0 }), candidate: idOf(cand) });
  phase("released"); d.store.releaseUpgradeFence(d.run_id, d.now());
  return { ok: true };
}

/** Spec §5.1 in order; `intent:restart:<label>` before every restart (codex 12); `install` slots in after the store backup. */
export function ompRestartSteps(want: Identity, d: PromoteDeps, phase: Phase, install: Step | null): Step[] {
  const before: Record<string, number | null> = {}; let backup: { dir: string; sha256: string } | null = null;
  const restart = (label: string, kick: () => Promise<void>): Step => ({ name: label, run: async () => {
    phase(`intent:restart:${label}`, { store_backup: backup });
    await kick();
    const c = await d.ops.verifyConsumer(label, want, before[label] ?? null, d);
    if (!c.ok) return `verify:${label}`;
    phase(`restarted:${label}`, { observed: c.observed }); return null;
  } });
  return [
    { name: "pids", run: async () => { for (const l of [LABELS.vault, LABELS.gateway, LABELS.daemon]) before[l] = await d.launchd.pidOf(l); return null; } },
    { name: "bootout", run: async () => { await d.launchd.bootout(LABELS.vault); return null; } },
    { name: "backup", run: async () => { backup = await d.ops.backupVaultStore(d.vaultProfileDir, backupDir(d)); return null; } },
    ...(install ? [install] : []),
    { name: "natives", run: () => d.ops.ensureNatives(want.version) },
    restart(LABELS.vault, () => d.launchd.bootstrap(LABELS.vault)),
    restart(LABELS.gateway, () => d.launchd.kickstart(LABELS.gateway, true)),
    { name: "daemon", run: () => restartDaemon(want, before[LABELS.daemon] ?? null, d, phase) },
    { name: "providers", run: async () => ((await d.ops.liveProviderCalls(d)).length === 0 ? null : "providers") }
  ];
}

async function restartDaemon(want: Identity, before: number | null, d: PromoteDeps, phase: Phase): Promise<string | null> {
  phase(`intent:restart:${LABELS.daemon}`);
  d.store.setUpgradeFencePhase(d.run_id, `restarting:${LABELS.daemon}`); // status only: every seam stays closed (Task 9)
  const kickedAt = d.now();
  await d.launchd.kickstart(LABELS.daemon, true);
  const c = await d.ops.verifyDaemon(kickedAt, before, d);
  if (!c.ok) return "verify:daemon";
  phase(`restarted:${LABELS.daemon}`, { observed: { ...c.observed, version: want.version } }); return null;
}

/** Drift and adopt (Fable I3, I7): the binary is already in place; the consumers are restarted onto it under the same rules. */
export function restartOmpConsumers(want: Identity, d: PromoteDeps, phase: Phase): Promise<string | null> {
  return runSteps(ompRestartSteps(want, d, phase, null), d);
}

export function realOps(r: { exec: Exec; ompBin: string }): PromoteOps {
  return { verifyConsumer, verifyDaemon, liveProviderCalls, backupVaultStore, restoreVaultStore, keepArtifact, verifyArtifact,
    ensureNatives: (version) => ensureNatives(version, r) };
}

/** §4.1/§5.1: the natives of this version exist (the check's scratch start made them); else one unsandboxed start makes them. */
async function ensureNatives(version: string, r: { exec: Exec; ompBin: string }): Promise<string | null> {
  const dir = join(ompRoot(), "natives", version);
  if (existsSync(dir)) return null;
  const cfg = resolveOmpConfig(process.env); const model = cfg.ticks.find((m) => m.provider !== AGY_PROVIDER);
  if (model === undefined) return "natives:no_omp_leg";
  await r.exec(r.ompBin, ompOneShotArgs(cfg, model, [], writeOneShotConfigFile(resolveDaemonTmpDir())), { cwd: "/", timeoutMs: 60_000, input: "OK", env: ompChildEnv(cfg, ompRoot()) });
  return existsSync(dir) ? null : "natives"; // the vault is down here, so the model call may fail; only the extraction is checked
}
```

(`liveProviderCalls(d)` reads `d.ompBin`: `PromoteDeps` carries it, so `ops.liveProviderCalls(d)` type-checks with
`VerifyDeps & { ompBin: string }`.)

- [ ] **Step 6: Implement `restore.ts`.**

```ts
// src/upgrade/restore.ts
import { errorCode } from "../domain/error-code.js";
import { openAlertedIncident } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import { rollbackOf, writePhase, type PhaseEntry } from "./journal.js";
import type { PromoteDeps } from "./promote.js";
import { LABELS, type Identity, type PhaseName, type Rollback, type ToolName } from "./types.js";

export type RestoreResult = { ok: boolean; reason: string };

/** Spec §5.3: runs whatever /kill or /disarm say (a begun restore is the safety path); only the daemon kickstart is skipped when killed or parked. */
export async function restore(tool: ToolName, run: readonly PhaseEntry[], reason: string, d: PromoteDeps, target: Rollback | null = rollbackOf(run)): Promise<RestoreResult> {
  // the candidate this restore undid rides on the row (evidence for /upgrade status; the hold itself reads tool_check rows)
  const undone = run.find((p) => p.phase === "installed")?.candidate ?? run.find((p) => p.phase === "mutating")?.candidate ?? null;
  const mark = (phase: PhaseName) => writePhase(d.store, { run_id: d.run_id, tool, phase, old: null, candidate: undone, reason, at: d.now(), ...(target ? { rollback: target } : {}) });
  if (target === null || !(await d.ops.verifyArtifact({ path: target.artifact, sha256: target.sha256 }, tool, d.arch))) { mark("restore_failed"); return failed(tool, "no_verified_artifact", d); }
  d.store.setUpgradeFencePhase(d.run_id, "restoring");
  mark("intent:restore"); // journal progress at the start: the daemon's stalled() sees a live restore (Fable minor)
  try {
    if (tool === "omp") await restoreOmp(target, run, d, mark);
    else { await d.tools[tool].install(target.artifact); if ((await d.tools[tool].identity()).sha256 !== target.sha256) throw new Error("identity"); }
  } catch (e) { mark("restore_failed"); return failed(tool, errorCode(e), d); }
  swapRow(d.store, tool, target, d.now());
  mark("restored");
  return { ok: true, reason };
}

function swapRow(store: RunStore, tool: ToolName, t: Rollback, now: string): void {
  const row = store.getToolVersion(tool); if (row === null) return;
  store.upsertToolVersion({ ...row, version: t.version, sha256: t.sha256, good_artifact: t.artifact, previous_version: null, previous_sha256: null,
    previous_artifact: null, changed_at: now, changed_by: "restore" });
}

function failed(tool: ToolName, code: string, d: PromoteDeps): RestoreResult {
  openAlertedIncident(d.store, { kind: "upgrade_restore_failed", subject: `upgrade:${tool}`, detail: { reason_code: code } });
  return { ok: false, reason: code };
}

/** `mark` journals progress between steps: a healthy restore of up to ~16 min keeps `stalled()` (Task 9) from paging (rev 3, item 8). */
async function restoreOmp(target: Rollback, run: readonly PhaseEntry[], d: PromoteDeps, mark: (p: PhaseName) => void): Promise<void> {
  const want: Identity = { version: target.version, sha256: target.sha256, size: 0 };
  const before = { vault: await d.launchd.pidOf(LABELS.vault), gateway: await d.launchd.pidOf(LABELS.gateway), daemon: await d.launchd.pidOf(LABELS.daemon) };
  await d.launchd.bootout(LABELS.vault).catch(() => undefined); // idempotent: a vault already out is fine
  // codex rev-2 warning: the store is restored iff the candidate vault may have started (the intent row precedes the
  // bootstrap and carries the backup); a crash between bootout and backup never started it, so no backup is demanded.
  // A changed auth schema (omp_vault_schema's note) matters only once the candidate vault ran, which this condition covers.
  const vaultMayHaveRun = run.some((p) => p.phase === `intent:restart:${LABELS.vault}`);
  const backup = [...run].reverse().find((p) => p.store_backup)?.store_backup ?? null;
  if (vaultMayHaveRun) {
    if (backup === null) throw new Error("no_store_backup");
    await d.ops.restoreVaultStore(d.vaultProfileDir, backup);
  }
  d.store.setUpgradeFencePhase(d.run_id, "restoring:install"); mark("intent:restore:install"); // journal progress (stalled(), item 8)
  await d.tools.omp.install(target.artifact);
  if ((await d.tools.omp.identity()).sha256 !== target.sha256) throw new Error("identity");
  mark(`intent:restore:${LABELS.vault}`); await d.launchd.bootstrap(LABELS.vault); await mustVerify(LABELS.vault, want, before.vault, d);
  mark(`intent:restore:${LABELS.gateway}`); await d.launchd.kickstart(LABELS.gateway, true); await mustVerify(LABELS.gateway, want, before.gateway, d);
  const st = d.stop(); if (st.killed || st.parked) return; // AGENTS.md Tier C: never kickstart a killed or parked daemon
  mark(`intent:restore:${LABELS.daemon}`);
  d.store.setUpgradeFencePhase(d.run_id, `restarting:${LABELS.daemon}`); const kickedAt = d.now();
  await d.launchd.kickstart(LABELS.daemon, true);
  if (!(await d.ops.verifyDaemon(kickedAt, before.daemon, d)).ok) throw new Error("verify:daemon");
}

const mustVerify = async (label: string, want: Identity, before: number | null, d: PromoteDeps): Promise<void> => {
  const c = await d.ops.verifyConsumer(label, want, before, d); if (!c.ok) throw new Error(`verify:${label}`);
};

```

`promote.ts` imports `restore` and `restore.ts` imports only the `PromoteDeps` *type* from `promote.ts`, so the cycle is
type-only and erased at compile time.

- [ ] **Step 7: Run** `npx vitest run tests/upgrade` → PASS; `npm run typecheck`.
- [ ] **Step 8: Commit.** `git add src/upgrade/launchd.ts src/upgrade/verify.ts src/upgrade/promote.ts src/upgrade/restore.ts src/upgrade/vault-store.ts tests/upgrade/launchd.test.ts tests/upgrade/verify.test.ts tests/upgrade/promote.test.ts tests/upgrade/restore.test.ts tests/upgrade/vault-store.test.ts tests/upgrade/crash-points.test.ts tests/upgrade/helpers/promote-fakes.ts && git commit -m "feat(upgrade): promote and restore with intent rows, crash-point recovery and launchd verification"`

### Task 12: The 24 h watch and the daily drift scan (daemon tick)

**Files:**
- Create: `src/upgrade/watch.ts`
- Modify: `src/telegram/telegram-daemon.ts` (`runSignalPathTick`: one `runUpgradeWatchSafe` call after `runImproveTickSafe`;
  it never awaits a spawn longer than the identity reads and has its own catch)
- Test: `tests/upgrade/watch.test.ts`, `tests/telegram/upgrade-watch-wiring.test.ts`

**Interfaces:**
- Consumes: `listToolVersions`, `incidentsOpenedBetween`, `llmAttemptCounts`, `listMutedIncidents`, `upsertToolVersion`,
  `appendUpgradeEvent` (Task 2); `pruneArtifacts` (Task 3); `detectDrift` (Task 5); `kickstartLaneJob` (Task 9).
- Produces:
  ```ts
  export const WATCH_MS = 24 * 3_600_000; export const RATE_BASE_MS = 7 * 24 * 3_600_000; export const RATE_MIN_ATTEMPTS = 5;
  export const TOOL_INCIDENT_KINDS: Readonly<Record<ToolName, readonly string[]>>;
  export const TOOL_PROVIDERS: Readonly<Record<ToolName, readonly string[]>>;
  export type WatchOutcome = { tool: ToolName; verdict: "pass" | "restore"; why: string };
  export interface WatchDeps { store: RunStore; now: string; root: string; kickLane: () => Promise<void>; tools: Record<ToolName, ToolSpec> | null; driftDue: boolean }
  export function watchTick(d: WatchDeps): Promise<WatchOutcome[]>;
  export function pendingWatchRestores(store: RunStore): ToolName[];   // read by the lane (Task 13)
  ```

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/watch.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { pendingWatchRestores, watchTick } from "../../src/upgrade/watch.js";

const T = Date.parse("2026-12-13T03:00:00.000Z"); const iso = (ms: number) => new Date(ms).toISOString();
function promoted(s: RunStore, tool: "omp" | "agy" = "agy") {
  s.upsertToolVersion({ tool, version: "1.5.28", sha256: "b".repeat(64), good_artifact: "/a/new", previous_version: "1.5.27", previous_sha256: "a".repeat(64), previous_artifact: "/a/old",
    changed_at: iso(T), changed_by: "lane", last_check_at: iso(T), last_verdict: "pass", inconclusive_weeks: 0 });
}
const deps = (s: RunStore, nowMs: number, kicks: string[] = []) => ({ store: s, now: iso(nowMs), root: "/nonexistent", tools: null, driftDue: false, kickLane: async () => { kicks.push("kick"); } });

describe("24 h watch (spec §5.5)", () => {
  it("does nothing before 24 h", async () => {
    const s = RunStore.openInMemory(); promoted(s);
    expect(await watchTick(deps(s, T + 3_600_000))).toEqual([]);
  });
  it("an incident of the tool's kinds in the window (resolved ones included) asks the lane to restore", async () => {
    const s = RunStore.openInMemory(); promoted(s);
    const inc = s.openIncident({ kind: "agy_unavailable", subject: "agy", detail: {}, now: iso(T + 3_600_000) });
    s.resolveIncident(inc.incident_id, iso(T + 7_200_000));
    const kicks: string[] = [];
    expect(await watchTick(deps(s, T + 25 * 3_600_000, kicks))).toEqual([{ tool: "agy", verdict: "restore", why: "incident:agy_unavailable" }]);
    expect(pendingWatchRestores(s)).toEqual(["agy"]); expect(kicks).toEqual(["kick"]);
  });
  it("an incident the lane muted during its own fence does not count (spec §7.2)", async () => {
    const s = RunStore.openInMemory(); promoted(s, "omp");
    const inc = s.openIncident({ kind: "omp_gateway_down", subject: "omp:gateway", detail: {}, now: iso(T + 60_000) });
    s.recordMutedIncident(inc.incident_id, "u1");
    expect((await watchTick(deps(s, T + 25 * 3_600_000)))[0]).toMatchObject({ verdict: "pass" });
  });
  it("a leg error rate above 2x its previous 7-day rate over at least 5 attempts restores; 4 attempts is not enough", async () => {
    const s = RunStore.openInMemory(); promoted(s);
    seedAttempts(s, "agy-cli", T - 2 * 86_400_000, { ok: 9, error: 1 });   // 10 % before
    seedAttempts(s, "agy-cli", T + 3_600_000, { ok: 1, error: 3 });       // 4 attempts after: below the floor
    expect((await watchTick(deps(s, T + 25 * 3_600_000)))[0]).toMatchObject({ verdict: "pass" });
  });
  it("a pass releases the previous artifact (spec §3.5: kept until the newer one passed its watch)", async () => {
    const s = RunStore.openInMemory(); promoted(s);
    await watchTick(deps(s, T + 25 * 3_600_000));
    expect(s.getToolVersion("agy")).toMatchObject({ previous_artifact: null });
  });
});
```
(`seedAttempts(s, provider, atMs, {ok, error})` writes `llm_attempt` rows through `s.llmAuditSink(...)` with an injected
`occurred_at`; if the sink cannot take a time, it appends the ledger events directly with `createLedgerEvent` and an
explicit `occurred_at`, as `tests/run/llm-usage.test.ts` does.)

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/watch.ts
export const TOOL_INCIDENT_KINDS: Readonly<Record<ToolName, readonly string[]>> = {
  omp: ["omp_unavailable", "omp_contract_drift", "planner_crash_loop", "planner_start_failed", "omp_gateway_down", "omp_gateway_version_skew", "wrapper_mismatch"],
  agy: ["agy_unavailable", "agy_containment_breach", "agy_settings_widened"], codex: [], "claude_code": []
};
export const TOOL_PROVIDERS: Readonly<Record<ToolName, readonly string[]>> = {
  omp: ["anthropic", "openai-codex", "kimi-code"], agy: ["agy-cli"], codex: ["codex"], "claude_code": []
};

function judge(s: RunStore, row: ToolVersionRow): WatchOutcome {
  const from = row.changed_at; const to = new Date(Date.parse(from) + WATCH_MS).toISOString();
  const muted = new Set(s.listUpgradeEvents("upgrade_phase").map((e) => String(e.payload.run_id)).flatMap((r) => s.listMutedIncidents(r).map((m) => m.incident_id)));
  const hit = s.incidentsOpenedBetween(TOOL_INCIDENT_KINDS[row.tool], from, to).find((i) => !muted.has(i.incident_id));
  if (hit) return { tool: row.tool, verdict: "restore", why: `incident:${hit.kind}` };
  const providers = TOOL_PROVIDERS[row.tool];
  if (providers.length > 0) {
    const after = s.llmAttemptCounts(providers, from, to);
    const before = s.llmAttemptCounts(providers, new Date(Date.parse(from) - RATE_BASE_MS).toISOString(), from);
    const rate = (c: { attempts: number; errors: number }) => (c.attempts === 0 ? 0 : c.errors / c.attempts);
    if (after.attempts >= RATE_MIN_ATTEMPTS && rate(after) > 2 * rate(before)) return { tool: row.tool, verdict: "restore", why: "error_rate" };
  }
  return { tool: row.tool, verdict: "pass", why: "quiet" };
}

export async function watchTick(d: WatchDeps): Promise<WatchOutcome[]> {
  const due = d.store.listToolVersions().filter((r) => r.changed_by === "lane" && r.previous_artifact !== null && Date.parse(d.now) - Date.parse(r.changed_at) >= WATCH_MS)
    .filter((r) => !pendingWatchRestores(d.store).includes(r.tool));
  const out = due.map((r) => judge(d.store, r));
  for (const o of out) {
    const v = d.store.getToolVersion(o.tool)!; // the version watched: a failed watch holds it (rev 3 ruling)
    d.store.appendUpgradeEvent("tool_check", `watch:${o.tool}`, { tool: o.tool, version: v.version, sha256: v.sha256, check: "watch", verdict: o.verdict === "pass" ? "pass" : "fail", kind: "watch", why: o.why });
    if (o.verdict === "pass") releasePrevious(d, o.tool);
  }
  if (out.some((o) => o.verdict === "restore") || (d.driftDue && (await driftFound(d)))) await d.kickLane();
  return out;
}
```

`releasePrevious` sets `previous_artifact`, `previous_version` and `previous_sha256` to null and calls
`pruneArtifacts(tool, [row.good_artifact], d.root)`; for omp it also removes `~/.omp/natives/<v>` dirs whose `<v>` is neither
the current nor the previous version (task 0 §3 item 1: pruned only after the newer one passed its watch).
`pendingWatchRestores(store)` = tools whose newest `tool_check` row with `check:"watch"` is `fail` and is newer than the
row's `changed_at` (the lane clears it by restoring, which moves `changed_at`). `driftFound(d)` runs `detectDrift` for each
tool (identity reads only: `--version` and a hash) and returns true on any `drift`. The daemon wrapper passes
`driftDue = Date.now() - lastDriftScanAt >= 24 h` (an in-process latch: a restart re-scans, which is cheap) and
`tools = buildRegistry(...)` built once per process from `process.env` and `npm root -g` (resolved once, cached).

- [ ] **Step 4: Run** `npx vitest run tests/upgrade tests/telegram` → PASS.
- [ ] **Step 5: Commit.** `git add src/upgrade/watch.ts src/telegram/telegram-daemon.ts tests/upgrade/watch.test.ts tests/telegram/upgrade-watch-wiring.test.ts && git commit -m "feat(upgrade): 24 h watch and daily drift scan"`

### Task 13: The lane — stop switches, per-tool flow, cards and `/changes` lines, `houge upgrade`

**Files:**
- Create: `src/upgrade/lane.ts`, `src/upgrade/lane-steps.ts`, `src/upgrade/stop.ts`, `src/upgrade/cards.ts`
- Modify: `src/run/run-store.ts` (`listChangeLogByTopic(topic)`, a read for tests and `/upgrade status`), `src/llm/providers/agy-guard.ts` (`AGY_KINDS` += `"agy_held"`), `src/cli.ts` (`upgrade` subcommand beside `omp` at `cli.ts:321`), `src/config/disarm-posture.ts`
  (`HOUGE_UPGRADE_ENABLED` joins `DISARM_FLAGS`, `:32`), `docs/reference/configuration.md` (`HOUGE_UPGRADE_ENABLED` row)
- Test: `tests/upgrade/lane.test.ts`, `tests/upgrade/stop.test.ts`, `tests/upgrade/cards.test.ts`, `tests/upgrade/cli.test.ts` (there is no `tests/cli/`)

**Interfaces:**
- Consumes: everything above.
- Produces:
  ```ts
  // stop.ts
  // StopState { killed; parked; disarmed } is declared in types.ts (Task 11); stop.ts imports it
  export function readStopState(env?: NodeJS.ProcessEnv): StopState;      // re-reads houge.kill, houge.parked, houge.disarm and HOUGE_UPGRADE_ENABLED every call
  export function resolveUpgradeEnabled(env?: NodeJS.ProcessEnv): boolean; // default on; only 0/false/no/off disable it
  export const stopped: (s: StopState) => boolean;                          // killed || parked || disarmed
  // cards.ts
  export function changesLine(e: { tool: ToolName; from: string | null; to: string; verdict: ChangeVerdict; checks: string[]; schemaChanged?: boolean }): string;
  export function recordOutcome(store: RunStore, chatId: string | null, run_id: string, o: ToolOutcome, now: string): void; // /changes line + streak cards
  // lane.ts
  export interface LaneDeps { store: RunStore; env: NodeJS.ProcessEnv; exec: Exec; fetch: typeof fetch; now: () => string; projectRoot: string;
    root: string; pid: number; chatId: string | null; tools: Record<ToolName, ToolSpec>; checks: Omit<CheckDeps, "run_id" | "kind" | "plan" | "budgetMs">;
    promoteDeps: (run_id: string) => PromoteDeps; openRig: (c: Candidate) => Promise<Rig>; acquireBudgetMs: number; mode: "weekly" | "measure";
    /** The real functions in production (src/upgrade/cli.ts); fakes in tests. */
    runChecks: typeof runChecks; promote: typeof promote; restore: typeof restore;
    keepArtifact: typeof keepArtifact; fetchOmpRelease: typeof fetchOmpRelease /* used by Task 15's adopt */;
    /** Acquisition poll interval; 1 s in production, short in tests. */
    pollMs?: number }
  export type ToolOutcome = { tool: ToolName; result: "same" | "promoted" | "red" | "inconclusive" | "restored" | "restore_failed" | "skipped"; detail: string; laneFault?: boolean };
  export function fencedRestore(tool: ToolName, run_id: string, d: LaneDeps, reason: string): Promise<ToolOutcome>;
  export function recordLaneHealth(store: RunStore, run_id: string, laneFault: boolean, chatId: string | null, now: string): void;
  // lane-steps.ts: txnId, fault, idRow, installedCandidate, checkCandidate, acquire, budgetCheck, budgetFence, budgets,
  //                DEFAULT_CHECK_MS, DEFAULT_FENCE_MS, OMP_FENCE_FLOOR_MS (signatures in Step 5)
  export interface LaneResult { run_id: string; outcomes: ToolOutcome[]; laneFault: boolean }
  export const TOOL_ORDER: readonly ToolName[];   // ["claude_code", "codex", "agy", "omp"]: the cheap ones first; omp last (its fence restarts the daemon)
  export function runLane(d: LaneDeps): Promise<LaneResult>;
  ```

- [ ] **Step 1: Failing tests** (fakes for every `ToolSpec`, check, promote and rig).

```ts
// tests/upgrade/lane.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { runLane } from "../../src/upgrade/lane.js";
import { laneFakes } from "./helpers/lane-fakes.js";

describe("runLane", () => {
  it("checks a candidate before any fence is requested, and installs only after a pass (spec §4, hard rule)", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" } });
    await runLane(f.d);
    const i = (x: string) => f.log.indexOf(x);
    expect(i("checks codex 0.175.0")).toBeGreaterThan(i("fetch codex"));
    expect(i("fence requested")).toBeGreaterThan(i("checks codex 0.175.0"));
    expect(i("promote codex 0.175.0")).toBeGreaterThan(i("fence acquired"));
  });
  it("a red candidate is discarded: no fence, no install, the scratch removed, a /changes line, the tool_check rows kept", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "fail" } });
    const r = await runLane(f.d);
    expect(r.outcomes.find((o) => o.tool === "codex")).toMatchObject({ result: "red" });
    expect(f.log.filter((l) => l.startsWith("fence") || l.startsWith("promote") || l.startsWith("install"))).toEqual([]);
    expect(f.scratchExists("codex")).toBe(false);
    expect(f.changes()).toEqual([expect.stringContaining("codex 0.169.1 → 0.175.0 red")]);
  });
  it.each(["killed", "parked", "disarmed"] as const)("under %s it runs recovery's restore but no forward phase", async (why) => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" } }, { stop: why, openRunAt: "installed" });
    await runLane(f.d);
    expect(f.log).toContain("restore omp");                         // the begun transaction is restored (spec §5.3)
    expect(f.log.some((l) => l.startsWith("fetch") || l.startsWith("latest"))).toBe(false);
  });
  it("same version: no fetch and no fence; last_check_at moves", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.175.0", latest: "0.175.0", verdict: "pass" } });
    await runLane(f.d);
    expect(f.log).not.toContain("fetch codex");
    expect(s.getToolVersion("codex")?.last_check_at).toBe(f.d.now());
  });
  it("red two weeks running pages upgrade_candidate_red once; a pass resolves it", async () => {
    const s = RunStore.openInMemory();
    await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "fail" } }).d);
    expect(s.listOpenIncidents().map((i) => i.kind)).not.toContain("upgrade_candidate_red");
    await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.176.0", verdict: "fail" } }).d);
    expect(s.listOpenIncidents().filter((i) => i.kind === "upgrade_candidate_red")).toHaveLength(1);
    await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.177.0", verdict: "pass" } }).d);
    expect(s.listOpenIncidents().map((i) => i.kind)).not.toContain("upgrade_candidate_red");
  });
  it("inconclusive three weeks pages upgrade_inconclusive; the counter resets on a pass", async () => {
    const s = RunStore.openInMemory();
    for (const v of ["0.175.0", "0.176.0", "0.177.0"]) await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: v, verdict: "inconclusive" } }).d);
    expect(s.getToolVersion("codex")?.inconclusive_weeks).toBe(3);
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_inconclusive");
  });
  it("agy (inPlaceOnly): fence, update in place, checks under the fence, red → restore before release", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "fail", inPlaceOnly: true } });
    await runLane(f.d);
    const i = (x: string) => f.log.indexOf(x);
    expect(i("fence acquired")).toBeLessThan(i("update agy"));
    expect(i("checks agy 1.5.28")).toBeLessThan(i("restore agy"));
    expect(i("restore agy")).toBeLessThan(i("fence released"));
  });
  it("agy hold (ruling): a version that FAILED and comes back by drift is restored again, never re-checked, agy_held opened", async () => {
    const s = RunStore.openInMemory();
    await runLane(laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "fail", inPlaceOnly: true } }).d);
    const f2 = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "pass", inPlaceOnly: true, drifted: "1.5.28" } });
    await runLane(f2.d);
    expect(f2.log).not.toContain("checks agy 1.5.28");
    expect(f2.log.indexOf("restore agy")).toBeLessThan(f2.log.lastIndexOf("fence released"));
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("agy_held");
  });
  it("drift: the installed binary is checked at once under the fence; red → the kept artifact is restored", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "fail", drifted: "19.4.9" } });
    await runLane(f.d);
    expect(f.log.indexOf("checks omp 19.4.9")).toBeGreaterThan(f.log.indexOf("fence acquired"));
    expect(f.log).toContain("restore omp");
  });
  it("Claude Code is skipped while a claude process runs", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { "claude_code": { version: "2.1.327", latest: "2.1.337", verdict: "pass" } }, { claudeRunning: true });
    const r = await runLane(f.d);
    expect(r.outcomes.find((o) => o.tool === "claude_code")).toMatchObject({ result: "skipped" });
    expect(f.log).not.toContain("fetch claude_code");
  });
  it("gives up and releases when the daemon does not acquire within the acquisition budget", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" } }, { daemonAcquires: false });
    const r = await runLane(f.d);
    expect(r.outcomes.find((o) => o.tool === "codex")).toMatchObject({ result: "skipped", detail: "acquisition_timeout" });
    expect(s.getUpgradeFence()?.state).toBe("released");
  });
  it("a lane fault twice in a row pages upgrade_lane_failing", async () => {
    const s = RunStore.openInMemory();
    for (let k = 0; k < 2; k++) await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass", fetchFails: true } }).d);
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_lane_failing");
  });
});
```

```ts
// tests/upgrade/helpers/lane-fakes.ts — Rev 2: promoteDeps are the Task 11 promote fakes writing into this log
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunStore } from "../../../src/run/run-store.js";
import type { CheckResult } from "../../../src/upgrade/checks.js";
import { writePhase, type PhaseEntry } from "../../../src/upgrade/journal.js";
import type { LaneDeps } from "../../../src/upgrade/lane.js";
import type { PromoteDeps, PromoteResult } from "../../../src/upgrade/promote.js";
import type { ToolSpec } from "../../../src/upgrade/registry.js";
import { TOOL_NAMES, type Candidate, type Rollback, type ToolName, type Verdict } from "../../../src/upgrade/types.js";
import { fakePromoteDeps } from "./promote-fakes.js";

export interface FakeTool { version: string; latest: string; verdict: Verdict; inPlaceOnly?: boolean; fetchFails?: boolean; drifted?: string;
  checkMs?: number; identityFails?: boolean; laneFault?: boolean; updateThrows?: "after_change" | "before_change"; identityUnreadable?: boolean }
export interface LaneFakeOpts { stop?: "killed" | "parked" | "disarmed"; openRunAt?: "installed"; claudeRunning?: boolean; daemonAcquires?: boolean;
  empty?: boolean; runningOmp?: string; restoreFails?: boolean; hangPromoteAfterInstall?: boolean }
export const sha = (v: string): string => Buffer.from(v).toString("hex").padEnd(64, "0").slice(0, 64);

function seed(store: RunStore, tools: Partial<Record<ToolName, FakeTool>>, now: string): void {
  for (const t of TOOL_NAMES) if (store.getToolVersion(t) === null) {
    const v = tools[t]?.version ?? "1.0.0";
    store.upsertToolVersion({ tool: t, version: v, sha256: sha(v), good_artifact: `/a/${t}/${v}`, previous_version: null, previous_sha256: null,
      previous_artifact: null, changed_at: now, changed_by: "adopt", last_check_at: null, last_verdict: null, inconclusive_weeks: 0 });
  }
}

function spec(t: ToolName, f: FakeTool, log: string[]): ToolSpec {
  let cur = f.drifted ?? f.version;
  return { name: t, inPlaceOnly: f.inPlaceOnly ?? false, consumers: [], productionPath: `/p/${t}`,
    identity: async () => { if (f.identityFails || (f.identityUnreadable && cur !== f.version)) throw new Error("identity_failed"); return { version: cur, sha256: sha(cur), size: 1 }; },
    latest: async () => { log.push(`latest ${t}`); return f.latest; },
    fetchCandidate: async (dir): Promise<Candidate> => { log.push(`fetch ${t}`); if (f.fetchFails) throw new Error("fetch_failed"); mkdirSync(dir, { recursive: true });
      return { tool: t, version: f.latest, path: dir, bin: dir, sha256: sha(f.latest), size: 1, scratch: dir }; },
    install: async (u) => { log.push(`install ${t} ${u}`); }, disableSelfUpdate: async () => { log.push(`self-update off ${t}`); },
    ...(f.inPlaceOnly ? { updateInPlace: async () => {
      log.push(`update ${t}`);
      if (f.updateThrows === "before_change") throw new Error("updater_crashed");
      cur = f.latest;
      if (f.updateThrows === "after_change") throw new Error("updater_crashed");
    } } : {}) };
}

function wrapFence(store: RunStore, log: string[], o: LaneFakeOpts, now: () => string): void {
  const real = { request: store.requestUpgradeFence.bind(store), release: store.releaseUpgradeFence.bind(store) };
  store.requestUpgradeFence = (i) => {
    log.push("fence requested"); const ok = real.request(i);
    if (ok && o.daemonAcquires !== false) { store.acquireUpgradeFence(i.run_id, now(), "2099-01-01T00:00:00.000Z"); log.push("fence acquired"); }
    return ok;
  };
  store.releaseUpgradeFence = (r, t) => { log.push("fence released"); return real.release(r, t); };
}

export function laneFakes(store: RunStore, tools: Partial<Record<ToolName, FakeTool>>, o: LaneFakeOpts = {}) {
  // a pinned clock (Fable rev-2: the "same version" test compared two live clock reads); far past every fixture date
  const log: string[] = []; const dir = mkdtempSync(join(tmpdir(), "houge-lane-")); const now = () => "2026-12-13T16:00:00.000Z";
  const env: NodeJS.ProcessEnv = { HOUGE_TOMBSTONE_PATH: join(dir, "houge.kill"), HOUGE_PARK_MARKER_PATH: join(dir, "houge.parked"), HOUGE_DISARM_PATH: join(dir, "houge.disarm"), HOUGE_OMP_ROOT: join(dir, "omp") };
  if (o.stop) writeFileSync(o.stop === "killed" ? env.HOUGE_TOMBSTONE_PATH! : o.stop === "parked" ? env.HOUGE_PARK_MARKER_PATH! : env.HOUGE_DISARM_PATH!, JSON.stringify({ at: now(), by: "test" }));
  if (!o.empty) seed(store, tools, now());
  if (o.openRunAt) for (const p of ["fenced", "mutating", o.openRunAt] as const) writePhase(store, { run_id: "u0:omp", tool: "omp", phase: p, old: null,
    candidate: { version: "9", sha256: sha("9"), size: 1 }, rollback: { version: "1.0.0", sha256: sha("1.0.0"), artifact: "/a/omp/1.0.0" }, at: now() });
  wrapFence(store, log, o, now);
  const fakeTool = (t: ToolName): FakeTool => tools[t] ?? { version: store.getToolVersion(t)?.version ?? "1.0.0", latest: store.getToolVersion(t)?.version ?? "1.0.0", verdict: "pass" };
  const d = {
    store, env, now, pid: process.pid, chatId: "222", root: dir, projectRoot: "/repo", acquireBudgetMs: 50, pollMs: 5, mode: "weekly" as const,
    exec: async (f: string) => ({ code: f === "/usr/bin/pgrep" && o.claudeRunning ? 0 : 1, stdout: "", stderr: "", timedOut: false }),
    fetch: (async () => new Response(JSON.stringify({ version: o.runningOmp ?? tools.omp?.version ?? "1.0.0" }))) as typeof fetch,
    tools: Object.fromEntries(TOOL_NAMES.map((t) => [t, spec(t, fakeTool(t), log)])) as Record<ToolName, ToolSpec>,
    checks: { store, repoRoot: "/repo", exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), scratch: dir, now },
    openRig: async () => ({ plannerProfile: "p", gatewayProfile: "g", url: "u", dbCopy: "c", dir, spawnLog: join(dir, "rig.jsonl"), env: {}, close: async () => undefined }),
    runChecks: async (t: ToolName, c: Candidate, cd: { run_id: string; kind: string }): Promise<CheckResult> => {
      log.push(`checks ${t} ${c.version}`); const f = fakeTool(t);
      // the real runOne writes one tool_check row per check; heldVersion reads them (rev 3)
      store.appendUpgradeEvent("tool_check", cd.run_id, { tool: t, version: c.version, sha256: c.sha256, check: "fake", verdict: f.verdict, kind: cd.kind });
      const run = { name: "codex_writer" as const, verdict: f.verdict, exit: 0, ms: f.checkMs ?? 1, laneFault: f.laneFault ?? false, evidence_id: null, binding: [] };
      return { verdict: f.verdict, runs: [run], attempts: [run], laneFault: f.laneFault ?? false };
    },
    promote: async (t: ToolName, c: Candidate, pd: PromoteDeps): Promise<PromoteResult> => {
      log.push(`promote ${t} ${c.version}`);
      for (const phase of ["fenced", "mutating", "installed"] as const) writePhase(store, { run_id: pd.run_id, tool: t, phase, old: null, candidate: { version: c.version, sha256: c.sha256, size: 1 }, at: now() });
      if (o.hangPromoteAfterInstall) await new Promise(() => undefined);
      writePhase(store, { run_id: pd.run_id, tool: t, phase: "verified", old: null, candidate: null, at: now() });
      writePhase(store, { run_id: pd.run_id, tool: t, phase: "released", old: null, candidate: null, at: now() });
      store.releaseUpgradeFence(pd.run_id, now()); return { ok: true };
    },
    restore: async (t: ToolName, run: readonly PhaseEntry[], reason: string, pd: PromoteDeps, target?: Rollback | null) => {
      log.push(`restore ${t}${target ? ` → ${target.version}` : ""}`);
      if (o.restoreFails) return { ok: false, reason };
      const undone = run.find((p) => p.phase === "installed")?.candidate ?? null;   // as the real restore() writes it (heldVersion reads it)
      writePhase(store, { run_id: pd.run_id, tool: t, phase: "restored", old: null, candidate: undone, reason, at: now() });
      return { ok: true, reason };
    },
    promoteDeps: (txn: string) => fakePromoteDeps(store, {}, txn, log).d,
    keepArtifact: async (t: ToolName, _src: string, id: { version: string; sha256: string }) => { log.push(`keep ${t}`); return { path: `/a/${t}/${id.version}`, sha256: id.sha256, version: id.version }; },
    fetchOmpRelease: async (tag: string) => { log.push(`fetch omp ${tag}`); return { version: tag, file: join(dir, "omp-running"), sha256: sha(tag) }; }
  } satisfies LaneDeps;
  const scratch = join(dir, "upgrade-scratch");
  return { d, log, changes: () => store.listChangeLogByTopic("upgrade_log").map((r) => r.text),
    scratchExists: (t: ToolName) => existsSync(scratch) && readdirSync(scratch).some((run) => existsSync(join(scratch, run, t))) };
}
```
`changes()` uses a small store read added in this task, `listChangeLogByTopic(topic: string): Array<{ text: string; created_at: string }>` (not `listChangeLog`: that name exists, `run-store.ts:7648` `listChangeLog(sinceIso, limit)`, TS2554 in Fable's compile)
(`SELECT text, created_at FROM change_log WHERE topic = ? ORDER BY created_at, change_id`; add it to `run-store.ts` with a
one-line test in `tests/run/upgrade-lane-store.test.ts`). `scratchExists` checks the lane's scratch dir for that tool
after the run. In `lane.test.ts` the
recovery case with `openRunAt` expects `restore omp` because the open run `u0` is at `installed`; the drift case expects
`checks omp 19.4.9` after `fence acquired` because the fake identity reports the drifted version. The two hard-rule tests
(install never before checks; forward phases stop under each stop switch while restore still runs) are copied into
`tests/adr/0036-*` in Task 16.

```ts
// tests/upgrade/stop.test.ts
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readStopState, resolveUpgradeEnabled } from "../../src/upgrade/stop.js";

describe("stop switches (spec §6: re-read from the files before every forward phase, never from a cached env)", () => {
  it("reads each file fresh", () => {
    const d = mkdtempSync(join(tmpdir(), "houge-stop-"));
    const env = { HOUGE_TOMBSTONE_PATH: join(d, "houge.kill"), HOUGE_PARK_MARKER_PATH: join(d, "houge.parked"), HOUGE_DISARM_PATH: join(d, "houge.disarm") };
    expect(readStopState(env)).toEqual({ killed: false, parked: false, disarmed: false });
    writeFileSync(env.HOUGE_DISARM_PATH, "{}");
    expect(readStopState(env).disarmed).toBe(true);
    writeFileSync(env.HOUGE_TOMBSTONE_PATH, JSON.stringify({ killed_at: "2026-12-13T00:00:00.000Z", by: "paco" }));
    expect(readStopState(env).killed).toBe(true);
  });
  it("HOUGE_UPGRADE_ENABLED=off disarms the lane; default on", () => {
    expect(resolveUpgradeEnabled({})).toBe(true);
    expect(resolveUpgradeEnabled({ HOUGE_UPGRADE_ENABLED: "off" })).toBe(false);
  });
});
```

```ts
// tests/upgrade/cards.test.ts
import { describe, expect, it } from "vitest";
import { changesLine } from "../../src/upgrade/cards.js";

describe("/changes lines (spec §7.1: version pair, checks, verdict; code-owned, markdown-inert)", () => {
  it("names the pair, the checks and the verdict", () => {
    expect(changesLine({ tool: "omp", from: "19.4.8", to: "19.4.9", verdict: "promoted", checks: ["omp_smoke", "omp_credential_rig"] }))
      .toBe("🔧 omp 19.4.8 → 19.4.9 promoted (checks: `omp_smoke`, `omp_credential_rig`)");
  });
  it("says when the vault store schema changed (the rollback then restores the store, spec §4.1)", () => {
    expect(changesLine({ tool: "omp", from: "19.4.9", to: "20.0.0", verdict: "promoted", checks: [], schemaChanged: true })).toContain("vault store schema changed");
  });
});
```

- [ ] **Step 1b: The reviewers' scenarios as an in-repo regression file** (rev 3, item 9).

```ts
// tests/upgrade/review-scenarios.test.ts — the reviewers' scenarios (Fable rev 1 S1–S7, rev 2 N1, codex 2), kept as regressions.
// Adopted verbatim from the rev-2 review run; N1 was red there and passes under the rev-3 hold rule (a failed watch holds the version).
import { mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { writePhase, runPhases, openRuns, type PhaseEntry } from "../../src/upgrade/journal.js";
import { recover, recoveryAction } from "../../src/upgrade/recovery.js";
import { fenceBoot, fenceStep, fenceBlocksSpawns, fenceAdmitting, type FenceDaemonDeps } from "../../src/upgrade/fence.js";
import { promote } from "../../src/upgrade/promote.js";
import { restore } from "../../src/upgrade/restore.js";
import { runLane, heldVersion } from "../../src/upgrade/lane.js";
import { txnId } from "../../src/upgrade/lane-steps.js";
import type { ToolSpec } from "../../src/upgrade/registry.js";
import type { Candidate } from "../../src/upgrade/types.js";
import { CAND, OLD, fakePromoteDeps } from "./helpers/promote-fakes.js";
import { laneFakes, sha } from "./helpers/lane-fakes.js";

const T = "2026-12-13T16:00:00.000Z";
const id = (v: string) => ({ version: v, sha256: v.padEnd(64, "0"), size: 1 });
const e = (tool: PhaseEntry["tool"], phase: PhaseEntry["phase"], run_id: string): PhaseEntry => ({ run_id, tool, phase, old: id("1"), candidate: id("2"), at: T,
  ...(phase === "mutating" ? { rollback: { version: "1", sha256: "1".padEnd(64, "0"), artifact: "/a/1" } } : {}) });
const fdeps = (s: RunStore, now: () => string, over: Partial<FenceDaemonDeps> = {}) => { const log: string[] = [];
  const d: FenceDaemonDeps = { store: s, now, chatId: "222", safePoint: () => ({ turnsInFlight: 0, pendingApprovals: 0, selfWrite: false, detachedBusy: false, loopBusy: false }),
    pidAlive: () => true, killPid: (p) => log.push(`kill ${p}`), kickLane: async () => { log.push("kick -k lane"); }, dispatch: async () => undefined,
    submitted: new Set(), releasedSeen: new Set(), onReleased: async () => undefined, ...over }; return { d, log }; };
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe("S1 (B1) one run, four tools", () => {
  it("recovery level, ids from the plan's txnId: codex released, omp open at installed → restores omp", async () => {
    const s = RunStore.openInMemory(); const c = txnId("u1", "codex"), o = txnId("u1", "omp");
    for (const p of ["fenced", "mutating", "installed", "verified", "released"] as const) writePhase(s, e("codex", p, c));
    s.requestUpgradeFence({ run_id: o, lane_pid: 99, budget_ms: 1, acquire_ms: 1, now: T }); s.acquireUpgradeFence(o, T, T);
    for (const p of ["fenced", "mutating", "installed"] as const) writePhase(s, e("omp", p, o));
    const restores: string[] = [];
    const r = await recover({ store: s, now: () => T, selfPid: 1, pidAlive: () => false, restore: async (run) => { restores.push(run[0]!.tool); return true; } });
    console.log("S1", JSON.stringify({ ids: [c, o], openRuns: openRuns(s).length, r, restores, fence: s.getUpgradeFence()?.state }));
    expect(restores).toEqual(["omp"]);
  });
  it("through runLane (the plan's own 'S1 through the real flow' hangs at codex, the FIRST promote): hang only omp's promote", async () => {
    const s = RunStore.openInMemory();
    const dying = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" }, omp: { version: "19.4.8", latest: "19.4.9", verdict: "pass" } });
    const fakePromote = dying.d.promote;
    dying.d.promote = async (t, c, pd) => { if (t !== "omp") return fakePromote(t, c, pd);
      for (const phase of ["fenced", "mutating", "installed"] as const) writePhase(s, { run_id: pd.run_id, tool: t, phase, old: null, candidate: { version: c.version, sha256: c.sha256, size: 1 }, at: T });
      return new Promise(() => undefined); };
    void runLane(dying.d); await tick(400);
    const fenceRun = s.getUpgradeFence()!.run_id; s.claimUpgradeFence(fenceRun, 999_999);
    const next = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "pass" }, codex: { version: "0.175.0", latest: "0.175.0", verdict: "pass" } });
    await runLane(next.d);
    const restores = next.log.filter((l) => l.startsWith("restore"));
    console.log("S1-lane", JSON.stringify({ fenceRun, restores, ompTxnPhases: runPhases(s, fenceRun).map((p) => p.phase), fence: s.getUpgradeFence()?.state }));
    expect(fenceRun.endsWith(":omp")).toBe(true); expect(restores).toEqual(["restore omp"]);
    expect(runPhases(s, fenceRun).map((p) => p.phase).slice(-2)).toEqual(["restored", "released"]);
  });
});

describe("S2 (B2 / codex 1) a step fails after the vault bootout", () => {
  it("S2: the lane dies IN the bootout (real promote): the journal already has `mutating`; recovery restores before it releases", async () => {
    const s = RunStore.openInMemory(); const dying = fakePromoteDeps(s, { hangAt: "bootout com.houge.omp-vault" }); dying.hold(); s.claimUpgradeFence("u1:omp", 999_999);
    void promote("omp", CAND, dying.d); await tick();
    const atCrash = dying.phases(); const next = fakePromoteDeps(s); const order: string[] = [];
    const r = await recover({ store: s, now: next.d.now, selfPid: process.pid, pidAlive: (p) => p === process.pid,
      restore: async (run, why) => { order.push(`fence=${s.getUpgradeFence()?.state}`); const x = await restore(run[0]!.tool, run, why, next.d); order.push(`restore ok=${x.ok}`); return x.ok; } });
    console.log("S2", JSON.stringify({ atCrash, r, order, launchd: next.log.filter((l) => /bootstrap|install/.test(l)), fence: s.getUpgradeFence()?.state }));
    expect(atCrash).toContain("mutating"); expect(r.restored).toEqual(["u1:omp"]); expect(order[0]).toBe("fence=held");
    expect(next.log).toContain("bootstrap com.houge.omp-vault");
  });
  it("S2b: the store backup THROWS after the bootout: promote must bring the vault back before any release", async () => {
    const s = RunStore.openInMemory(); const f = fakePromoteDeps(s); f.hold();
    f.d.ops.backupVaultStore = async () => { throw new Error("ENOSPC"); };
    const res = await promote("omp", CAND, f.d).then((x) => x, (er: Error) => `rejected:${er.message}`);
    console.log("S2b", JSON.stringify({ res, launchd: f.log, phases: f.phases(), fence: s.getUpgradeFence()?.state }));
    expect(f.log).toContain("bootstrap com.houge.omp-vault"); // rev-1 assertion
    expect(f.phases().indexOf("restored")).toBeLessThan(f.phases().indexOf("released"));
  });
});

describe("S3 (B3 / codex 5) a fence with no journal rows whose lane died waiting", () => {
  it("is released; the next request is accepted", async () => {
    const s = RunStore.openInMemory(); let t = Date.parse(T); const now = () => new Date(t).toISOString();
    s.requestUpgradeFence({ run_id: "u1:omp", lane_pid: 99, budget_ms: 60_000, acquire_ms: 600_000, now: now() });
    const { d, log } = fdeps(s, now, { pidAlive: () => false });
    const steps = [await fenceStep(d)]; t += 61_000; steps.push(await fenceStep(d));
    const r = await recover({ store: s, now, selfPid: 1, pidAlive: () => false, restore: async () => true });
    const next = s.requestUpgradeFence({ run_id: "u2:omp", lane_pid: 100, budget_ms: 1, acquire_ms: 1, now: now() });
    console.log("S3", JSON.stringify({ steps, log, r, nextRequestAccepted: next, incidents: s.listOpenIncidents().map((i) => i.kind) }));
    expect(steps[0]).toBe("request_dropped"); expect(next).toBe(true);
  });
  it("S3b: HELD fence, no journal row, lane dead (died between acquisition and `fenced`), daemon alive: who releases it, and when?", async () => {
    const s = RunStore.openInMemory(); let t = Date.parse(T); const now = () => new Date(t).toISOString();
    s.requestUpgradeFence({ run_id: "u1:omp", lane_pid: 99, budget_ms: 25 * 60_000, acquire_ms: 600_000, now: now() });
    const { d, log } = fdeps(s, now, { pidAlive: () => false }); d.pidAlive = () => true; await fenceStep(d); d.pidAlive = () => false;
    const seq: string[] = []; for (const min of [1, 10, 24, 26]) { t = Date.parse(T) + min * 60_000; seq.push(`${min}m:${await fenceStep(d)}`); }
    console.log("S3b", JSON.stringify({ seq, log, admitting: fenceAdmitting(s.getUpgradeFence()) }));
    expect(log).toContain("kick -k lane");
  });
});

describe("S4 (B4) the daemon boots while a RECOVERY lane is restoring", () => {
  it("through the plan's recover(): fenceBoot inside the restore callback sees the recovery lane as owner and does not kick", async () => {
    const s = RunStore.openInMemory(); let t = Date.parse(T); const now = () => new Date(t).toISOString();
    s.requestUpgradeFence({ run_id: "u1:omp", lane_pid: 99, budget_ms: 60_000, acquire_ms: 1, now: now() }); s.acquireUpgradeFence("u1:omp", now(), now());
    for (const p of ["fenced", "mutating", "installed"] as const) writePhase(s, e("omp", p, "u1:omp"));
    s.markUpgradeFenceRecovering("u1:omp", now()); const kickedBefore = s.getUpgradeFence()!.recovery_kicked_at; t += 14 * 60_000;
    const { d, log } = fdeps(s, now, { pidAlive: (p) => p === 500 });
    const r = await recover({ store: s, now, selfPid: 500, pidAlive: (p) => p === 500, restore: async () => { await fenceBoot(d); log.push(`step:${await fenceStep(d)}`); return true; } });
    console.log("S4", JSON.stringify({ log, r, kickedBefore, kickedAfter: s.getUpgradeFence()!.recovery_kicked_at }));
    expect(log.filter((l) => l.includes("kick"))).toEqual([]);
  });
});

describe("S6 (B5) the 24 h watch's restore, through the lane's fencedRestore and the REAL restore()", () => {
  const setup = () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, {}); let cur = "0.176.0";
    const codex: ToolSpec = { name: "codex", inPlaceOnly: false, consumers: [], productionPath: "/p/codex",
      identity: async () => ({ version: cur, sha256: sha(cur), size: 1 }), latest: async () => "0.176.0",
      fetchCandidate: async (dir): Promise<Candidate> => { mkdirSync(dir, { recursive: true }); f.log.push("fetch codex 0.176.0"); return { tool: "codex", version: "0.176.0", path: dir, bin: dir, sha256: sha("0.176.0"), size: 1, scratch: dir }; },
      install: async (u) => { f.log.push(`install codex ${u.includes("/a/codex/") ? u : "<candidate>"}`); cur = u.includes("0.175.0") ? "0.175.0" : "0.176.0"; }, disableSelfUpdate: async () => undefined };
    f.d.tools = { ...f.d.tools, codex }; f.d.restore = restore; f.d.promote = promote;
    f.d.promoteDeps = (txn: string) => ({ ...fakePromoteDeps(s, {}, txn, f.log).d, tools: f.d.tools });
    s.upsertToolVersion({ ...s.getToolVersion("codex")!, version: "0.176.0", sha256: sha("0.176.0"), good_artifact: "/a/codex/0.176.0", changed_by: "lane", changed_at: "2026-12-01T00:00:00.000Z",
      previous_version: "0.175.0", previous_sha256: sha("0.175.0"), previous_artifact: "/a/codex/0.175.0" });
    s.appendUpgradeEvent("tool_check", "watch:codex", { tool: "codex", check: "watch", verdict: "fail", kind: "watch" });
    return { s, f };
  };
  it("S6: installs the PREVIOUS artifact (rev-1 assertion) and swaps the row", async () => {
    const { s, f } = setup(); const r = await runLane(f.d);
    const installs = f.log.filter((l) => l.startsWith("install codex"));
    console.log("S6", JSON.stringify({ installs, outcomes: r.outcomes.filter((o) => o.tool === "codex"), row: (({ version, changed_by, previous_version }) => ({ version, changed_by, previous_version }))(s.getToolVersion("codex")!) }));
    expect(installs[0]).toBe("install codex /a/codex/0.175.0");
  });
  it("N1 (NEW): after the watch rolled 0.176.0 back, the SAME lane run must not promote 0.176.0 again", async () => {
    const { s, f } = setup(); const r = await runLane(f.d);
    console.log("N1", JSON.stringify({ log: f.log.filter((l) => /codex|fence/.test(l)), outcomes: r.outcomes.filter((o) => o.tool === "codex"), finalVersion: s.getToolVersion("codex")!.version, heldVersion: heldVersion(s, "codex", "0.176.0") }));
    expect(s.getToolVersion("codex")!.version).toBe("0.175.0");
  });
});

describe("S7 (I2 / codex 11) backstop while restore runs after a failed daemon verify", () => {
  it("spawns stay blocked in restarting:com.houge.daemon and in `restoring`, held or recovering", () => {
    const s = RunStore.openInMemory();
    s.requestUpgradeFence({ run_id: "u1:omp", lane_pid: 99, budget_ms: 1, acquire_ms: 1, now: T }); s.acquireUpgradeFence("u1:omp", T, T);
    const out: boolean[] = [];
    for (const p of ["restarting:com.houge.daemon", "restoring"]) { s.setUpgradeFencePhase("u1:omp", p); out.push(fenceBlocksSpawns(s.getUpgradeFence())); }
    s.markUpgradeFenceRecovering("u1:omp", T); s.setUpgradeFencePhase("u1:omp", "restarting:com.houge.daemon"); out.push(fenceBlocksSpawns(s.getUpgradeFence()));
    console.log("S7", JSON.stringify({ blocks: out })); expect(out).toEqual([true, true, true]);
  });
});

describe("codex 2: the rollback target after the commit", () => {
  it("a lane killed in keepArtifact (after every verify, before the commit) is restored to OLD, not to the candidate", async () => {
    const s = RunStore.openInMemory(); const dying = fakePromoteDeps(s, { hangAt: "keep omp" }); dying.hold(); s.claimUpgradeFence("u1:omp", 999_999);
    void promote("omp", CAND, dying.d); await tick();
    const next = fakePromoteDeps(s);
    await recover({ store: s, now: next.d.now, selfPid: process.pid, pidAlive: (p) => p === process.pid, restore: (run, why) => restore("omp", run, why, next.d).then((x) => x.ok) });
    console.log("C2", JSON.stringify({ installs: next.log.filter((l) => l.startsWith("install")), row: s.getToolVersion("omp")!.version, action: recoveryAction(runPhases(s, "u1:omp")) }));
    expect(next.log).toContain(`install ${OLD.artifact}`); expect(s.getToolVersion("omp")!.version).toBe(OLD.version);
  });
});
```

- [ ] **Step 2: Run, expect FAIL.**

- [ ] **Step 3: `stop.ts`** — `readStopState` uses `readTombstone(env)`, `readParkMarker(env)` (`src/run/tombstone.ts:57,149`) and
  `disarmPosturePresent(env)` (`src/config/disarm-posture.ts:80`), plus `!resolveUpgradeEnabled(env)` folded into
  `disarmed`. The CLI does **not** pass a cached env for these: it passes `process.env`, whose `HOUGE_*_PATH` overrides are
  real env vars from the plist (the defaults are cwd-relative, so the plist's `WorkingDirectory` is the project root, Task 14).
  Add `"HOUGE_UPGRADE_ENABLED"` to `DISARM_FLAGS` with the comment
  `// Upgrade lane (ADR 0036): installs and restarts runtime binaries unattended — the STOP switch covers it; a begun restore still runs (§5.3).`

- [ ] **Step 4: `cards.ts`** (rev 3: written out; Fable's run found it was prose, so four lane tests failed on a stub).

```ts
// src/upgrade/cards.ts
import { escapeForTelegram } from "../capabilities/text-hygiene.js";
import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import type { ToolOutcome } from "./lane.js";
import type { ToolName } from "./types.js";

export type ChangeVerdict = "promoted" | "restored" | "red" | "inconclusive" | "restore_failed" | "skipped";
export function changesLine(e: { tool: ToolName; from: string | null; to: string; verdict: ChangeVerdict; checks: string[]; schemaChanged?: boolean }): string {
  const pair = e.from === null ? escapeForTelegram(e.to) : `${escapeForTelegram(e.from)} → ${escapeForTelegram(e.to)}`;
  const word = e.verdict === "restore_failed" ? "restore failed (fence held; see /upgrade status)" : e.verdict;
  const checks = e.checks.length > 0 ? ` (checks: ${e.checks.map((c) => `\`${c}\``).join(", ")})` : "";
  return `🔧 ${e.tool} ${pair} ${word}${checks}${e.schemaChanged ? " — vault store schema changed" : ""}`;
}

const VERDICT: Readonly<Record<ToolOutcome["result"], "pass" | "fail" | "inconclusive">> =
  { same: "pass", promoted: "pass", restored: "pass", skipped: "pass", red: "fail", inconclusive: "inconclusive", restore_failed: "fail" };

/** One `/changes` line per outcome worth a line (spec §7.1), the outcome row (no `version` key: it never feeds the hold), and the streak cards (§7.3). */
export function recordOutcome(store: RunStore, chatId: string | null, run_id: string, o: ToolOutcome, now: string): void {
  const prev = store.listUpgradeEvents("tool_check").filter((e) => e.payload.check === "outcome" && e.payload.tool === o.tool).at(-1);
  store.appendUpgradeEvent("tool_check", run_id, { tool: o.tool, check: "outcome", verdict: VERDICT[o.result], kind: "lane", result: o.result, detail: o.detail });
  if (o.result !== "same") {
    const [from, to] = o.detail.includes("→") ? o.detail.split("→") : [null, o.detail];
    store.enqueueNotification({ topic: "upgrade_log", idempotency_key: `upgrade:${run_id}:${o.tool}`, correlation_id: run_id, now,
      text: changesLine({ tool: o.tool, from: from ?? null, to: to ?? o.detail, verdict: o.result as ChangeVerdict, checks: [] }) });
  }
  if (o.result === "red" && prev?.payload.result === "red") openAlertedIncident(store, { kind: "upgrade_candidate_red", subject: `upgrade:${o.tool}`, detail: { tool: o.tool }, chat_id: chatId });
  if (o.result === "inconclusive" && (store.getToolVersion(o.tool)?.inconclusive_weeks ?? 0) >= 3)
    openAlertedIncident(store, { kind: "upgrade_inconclusive", subject: `upgrade:${o.tool}`, detail: { tool: o.tool }, chat_id: chatId });
  if (o.result === "promoted") resolveOpenIncidents(store, new Set(["upgrade_candidate_red", "upgrade_inconclusive"]), `upgrade:${o.tool}`, now);
}
```
`runLane` calls `recordOutcome(d.store, d.chatId, run_id, o, d.now())`. The rev-1 `cards.test.ts` cases stand (the promoted
line, the schema-changed suffix) plus: `restore_failed` renders "restore failed"; a `red` after a `red` for the same tool opens
`upgrade_candidate_red` once; a `promoted` resolves it.

- [ ] **Step 5: `lane.ts` and `lane-steps.ts`.** The public function is the order; each piece is its own function under
  50 lines. Rev 2: **one journal and fence id per tool transaction** (`txnId(run_id, tool)` = `<run>:<tool>`, Fable B1);
  the lane fault is the checks' own flag, never parsed from text (codex 14); a restore that fails is `restore_failed`
  (codex 15); an omp drift that passes restarts the consumers (codex 13, Fable I3); agy's updater is journaled and
  reconciled on every error (codex 3); every under-fence flow requests `check + fence` budget (Fable I3); a watch restore
  rolls back to the previous artifact (Fable B5).

```ts
// src/upgrade/lane-steps.ts — shared by lane.ts, adopt.ts and measure.ts (Task 15)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { errorCode } from "../domain/error-code.js";
import type { RunStore } from "../run/run-store.js";
import { checkPlan } from "./check-plan.js";
import type { CheckKind, CheckResult } from "./checks.js";
import type { LaneDeps, ToolOutcome } from "./lane.js";
import { scratchDir } from "./paths.js";
import { phaser } from "./promote.js";
import { runPhases } from "./journal.js";
import { readStopState, stopped } from "./stop.js";
import type { Candidate, Identity, ToolName, ToolVersionRow } from "./types.js";

export const txnId = (run_id: string, tool: ToolName, suffix = ""): string => `${run_id}:${tool}${suffix}`;
export const fault = (tool: ToolName, step: string, e: unknown): ToolOutcome => ({ tool, result: "skipped", detail: `${step}:${errorCode(e)}`, laneFault: true });
export const idRow = (row: ToolVersionRow): Identity => ({ version: row.version, sha256: row.sha256, size: 0 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Spec §6 defaults until the measure run; Fable I4: omp's fence must exceed promote's own waits. */
export const DEFAULT_CHECK_MS: Readonly<Record<ToolName, number>> = { omp: 30 * 60_000, agy: 3 * 60_000, codex: 5 * 60_000, claude_code: 60_000 };
/** vault 40 s + gateway 40 s + daemon boot 120 s + `houge omp probe` 600 s + three provider one-shots 3 × 120 s + natives 60 s, rounded up. */
export const OMP_FENCE_FLOOR_MS = 21 * 60_000;
export const DEFAULT_FENCE_MS: Readonly<Record<ToolName, number>> = { omp: 25 * 60_000, agy: 3 * 60_000, codex: 2 * 60_000, claude_code: 2 * 60_000 };
export const budgetCheck = (s: RunStore, t: ToolName): number => s.getUpgradeBudget(t)?.check_ms ?? DEFAULT_CHECK_MS[t];
export const budgetFence = (s: RunStore, t: ToolName): number =>
  Math.max(s.getUpgradeBudget(t)?.fence_ms ?? DEFAULT_FENCE_MS[t], t === "omp" ? OMP_FENCE_FLOOR_MS : 0);
export const budgets = (s: RunStore): Record<ToolName, number> => ({ omp: budgetCheck(s, "omp"), agy: budgetCheck(s, "agy"), codex: budgetCheck(s, "codex"), claude_code: budgetCheck(s, "claude_code") });

export function installedCandidate(tool: ToolName, observed: Identity, d: LaneDeps, run_id: string): Candidate {
  const scratch = join(scratchDir(d.root), run_id.replace(/:/g, "_"), `${tool}-installed`); mkdirSync(scratch, { recursive: true });
  const p = d.tools[tool].productionPath;
  return { tool, version: observed.version, path: p, bin: p, sha256: observed.sha256, size: observed.size, scratch };
}

export async function checkCandidate(tool: ToolName, cand: Candidate, run_id: string, d: LaneDeps, kind: CheckKind): Promise<CheckResult> {
  const rig = tool === "omp" ? await d.openRig(cand) : null;
  try {
    const plan = checkPlan({ rig, repoRoot: d.projectRoot, liveDb: join(d.projectRoot, "houge.sqlite"), exec: d.exec, budgets: budgets(d.store), goodOmp: d.store.getToolVersion("omp")?.good_artifact ?? null });
    return await d.runChecks(tool, cand, { ...d.checks, run_id, kind, plan, budgetMs: budgetCheck(d.store, tool) });
  } finally { await rig?.close(); }
}

/** The fence row is THIS txn's, owned by THIS process (codex rev-2 blocker: never accept another txn's held fence). */
const ours = (d: LaneDeps, txn: string) => { const r = d.store.getUpgradeFence(); return r !== null && r.run_id === txn && r.lane_pid === d.pid ? r : null; };

/** Idempotent for this txn: true at once when it already holds the fence. Gives up (and releases its own request) at the budget. */
export async function acquire(d: LaneDeps, txn: string, budgetMs: number): Promise<boolean> {
  if (ours(d, txn)?.state === "held") return true;
  if (stopped(readStopState(d.env))) return false;
  if (!d.store.requestUpgradeFence({ run_id: txn, lane_pid: d.pid, budget_ms: budgetMs, acquire_ms: d.acquireBudgetMs, now: d.now() })) return false;
  for (const end = Date.now() + d.acquireBudgetMs; Date.now() < end; await sleep(d.pollMs ?? 1_000)) {
    const r = ours(d, txn);
    if (r === null || r.state === "released") return false;   // dropped (or replaced by another txn): never proceed under it
    if (r.state === "held") return true;
  }
  if (ours(d, txn) !== null) d.store.releaseUpgradeFence(txn, d.now());  // release only our own request
  return false;
}

/** Restore the txn to its journaled rollback target; release only when the restore verified (§5.2). */
export async function restoreAndRelease(tool: ToolName, txn: string, d: LaneDeps, reason: string): Promise<ToolOutcome> {
  const pd = d.promoteDeps(txn); const r = await d.restore(tool, runPhases(d.store, txn), reason, pd);
  // (inPlaceFlow and checkInstalled first return fault(tool, "no_rollback_target", …) when row.good_artifact is null: never mutate without a way back)
  if (!r.ok) return { tool, result: "restore_failed", detail: reason };               // the fence stays held; restore() paged
  phaser(pd, tool, null, null)("released"); d.store.releaseUpgradeFence(txn, d.now());
  return { tool, result: "restored", detail: reason };
}
```

```ts
// src/upgrade/lane.ts
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ompRoot } from "../omp/omp-gateway.js";
import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import { recordOutcome } from "./cards.js";
import type { CheckDeps, CheckKind, runChecks } from "./checks.js";
import { detectDrift, type DriftResult } from "./drift.js";
import type { Exec } from "./exec.js";
import { runPhases } from "./journal.js";
import { acquire, budgetCheck, budgetFence, checkCandidate, fault, idRow, installedCandidate, restoreAndRelease, txnId } from "./lane-steps.js";
import type { keepArtifact } from "./artifacts.js";
import type { fetchOmpRelease } from "./fetch.js";
import { scratchDir } from "./paths.js";
import { commitAndRelease, phaser, restartOmpConsumers, type PromoteDeps, type promote } from "./promote.js";
import { recover } from "./recovery.js";
import type { ToolSpec } from "./registry.js";
import type { restore } from "./restore.js";
import type { Rig } from "./rig.js";
import { sweepRigs } from "./rig.js";
import { readStopState, stopped } from "./stop.js";
import { claudeRunning } from "./tools/claude-code.js";
import type { Candidate, Identity, ToolName, ToolVersionRow, Verdict } from "./types.js";
import { pendingWatchRestores } from "./watch.js";
// (LaneDeps, ToolOutcome, LaneResult exactly as in this task's Interfaces block; `typeof runChecks` etc. use the type-only imports above)

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const TOOL_ORDER: readonly ToolName[] = ["claude_code", "codex", "agy", "omp"];

export async function runLane(d: LaneDeps): Promise<LaneResult> {
  const run_id = `upg_${randomUUID()}`; const out: ToolOutcome[] = [];
  sweepRigs(ompRoot(d.env), Date.now());
  const rec = await recover({ store: d.store, now: d.now, selfPid: d.pid, pidAlive,
    restore: (run, why) => d.restore(run[0]!.tool, run, why, d.promoteDeps(run[0]!.run_id)).then((r) => r.ok) });
  if (rec.skippedLive.length > 0) return { run_id, outcomes: [], laneFault: false }; // another lane is alive: one lane at a time
  if (rec.failed.length > 0) return { run_id, outcomes: [], laneFault: true };       // an unrestored txn holds the fence: nothing forward
  for (const tool of pendingWatchRestores(d.store)) out.push(await fencedRestore(tool, run_id, d, "watch"));
  for (const tool of TOOL_ORDER) {
    if (stopped(readStopState(d.env))) break;
    out.push(await laneTool(tool, run_id, d));
  }
  const laneFault = out.some((o) => o.laneFault === true);
  for (const o of out) recordOutcome(d.store, d.chatId, run_id, o, d.now());
  recordLaneHealth(d.store, run_id, laneFault, d.chatId, d.now());
  return { run_id, outcomes: out, laneFault };
}

async function laneTool(tool: ToolName, run_id: string, d: LaneDeps): Promise<ToolOutcome> {
  const spec = d.tools[tool];
  let drift: DriftResult;
  try { drift = await detectDrift(spec, d.store); } catch (e) { return fault(tool, "identity", e); }
  if (drift.kind === "unrecorded") return { tool, result: "skipped", detail: "not_adopted" }; // Task 15: adoptTool(), retried every run (Fable I5)
  if (drift.kind === "drift") return checkInstalled(tool, run_id, d, drift.observed, "drift", false);   // spec §3.3
  if (spec.inPlaceOnly) return inPlaceFlow(tool, run_id, d);                                            // spec §4.3
  const row = d.store.getToolVersion(tool)!;
  let latest: string; try { latest = await spec.latest(); } catch (e) { return fault(tool, "latest", e); }
  if (latest === row.version) { d.store.recordToolVerdict(tool, d.now(), "pass", row.inconclusive_weeks); return { tool, result: "same", detail: latest }; }
  if (heldVersion(d.store, tool, latest)) return { tool, result: "skipped", detail: `held:${latest}` }; // consulted BEFORE any fetch
  if (tool === "claude_code" && (await claudeRunning(d.exec))) return { tool, result: "skipped", detail: "claude_running" }; // spec §6
  return candidateFlow(tool, run_id, d, row);
}

/** Spec §4: fetched to scratch, checked off production, discarded unless green, then promoted under the fence. */
async function candidateFlow(tool: ToolName, run_id: string, d: LaneDeps, row: ToolVersionRow): Promise<ToolOutcome> {
  let cand: Candidate;
  try { cand = await d.tools[tool].fetchCandidate(join(scratchDir(d.root), run_id, tool)); } catch (e) { return fault(tool, "fetch", e); }
  try {
    const checks = await checkCandidate(tool, cand, run_id, d, "candidate");
    const lf = checks.laneFault ? { laneFault: true } : {};
    if (checks.verdict !== "pass") return { ...discard(tool, cand, checks.verdict, row, d), ...lf };
    const txn = txnId(run_id, tool);
    // the deadline covers a promote AND the restore it may need (advisor: a promote failing at `providers` then restoring outran 25 min)
    if (!(await acquire(d, txn, 2 * budgetFence(d.store, tool)))) return { tool, result: "skipped", detail: "acquisition_timeout", ...lf };
    const r = await d.promote(tool, cand, d.promoteDeps(txn));
    if (r.ok) return { tool, result: "promoted", detail: `${row.version}→${cand.version}`, ...lf };
    return { tool, result: r.after === "released" ? "skipped" : r.after, detail: r.reason, ...lf };
  } finally { rmSync(cand.scratch, { recursive: true, force: true }); }
}

function discard(tool: ToolName, cand: Candidate, verdict: Verdict, row: ToolVersionRow, d: LaneDeps): ToolOutcome {
  d.store.recordToolVerdict(tool, d.now(), verdict, verdict === "inconclusive" ? row.inconclusive_weeks + 1 : row.inconclusive_weeks);
  return { tool, result: verdict === "fail" ? "red" : "inconclusive", detail: `${row.version}→${cand.version}` };
}

/** Spec §4.3 + codex 3: the updater runs in place under the fence, after an intent row; every outcome is reconciled by identity. */
async function inPlaceFlow(tool: ToolName, run_id: string, d: LaneDeps): Promise<ToolOutcome> {
  const row = d.store.getToolVersion(tool)!; const txn = txnId(run_id, tool); const pd = d.promoteDeps(txn);
  if (!(await acquire(d, txn, budgetCheck(d.store, tool) + 2 * budgetFence(d.store, tool)))) return { tool, result: "skipped", detail: "acquisition_timeout" };
  const phase = phaser(pd, tool, idRow(row), null);
  phase("fenced"); phase("mutating", { rollback: { version: row.version, sha256: row.sha256, artifact: row.good_artifact! } });
  let updateError: unknown = null; try { await d.tools[tool].updateInPlace!(); } catch (e) { updateError = e; }
  let observed: Identity | null = null; try { observed = await d.tools[tool].identity(); } catch { observed = null; }
  if (observed !== null && observed.sha256 === row.sha256) {          // nothing changed: release (the update may have errored harmlessly)
    phase("restored", { reason: "unchanged" }); phase("released"); d.store.releaseUpgradeFence(txn, d.now());
    return updateError ? fault(tool, "update", updateError) : { tool, result: "same", detail: row.version };
  }
  if (updateError !== null || observed === null) return restoreAndRelease(tool, txn, d, `update_${observed === null ? "unreadable" : "errored"}`);
  if (heldVersion(d.store, tool, observed.version)) return holdVersion(tool, run_id, observed, d, true); // before any check (ruling)
  return checkInstalled(tool, run_id, d, observed, "candidate", true);
}

/** Drift (spec §3.3) and agy after its update: the installed binary is the candidate; checks under the fence; red → restore. */
async function checkInstalled(tool: ToolName, run_id: string, d: LaneDeps, observed: Identity, kind: CheckKind, fenced: boolean): Promise<ToolOutcome> {
  const row = d.store.getToolVersion(tool)!; const txn = txnId(run_id, tool); const pd = d.promoteDeps(txn);
  if (heldVersion(d.store, tool, observed.version)) return holdVersion(tool, run_id, observed, d, fenced); // restored, never re-checked (§4.3)
  if (!fenced && !(await acquire(d, txn, budgetCheck(d.store, tool) + 2 * budgetFence(d.store, tool)))) return { tool, result: "skipped", detail: "acquisition_timeout" };
  const phase = phaser(pd, tool, idRow(row), observed);
  if (!fenced) { phase("fenced"); phase("mutating", { rollback: { version: row.version, sha256: row.sha256, artifact: row.good_artifact! } }); }
  phase("installed"); // it is installed already: a crash from here on restores (§5.4)
  const cand = installedCandidate(tool, observed, d, txn);
  const checks = await checkCandidate(tool, cand, run_id, d, kind); const lf = checks.laneFault ? { laneFault: true } : {};
  if (checks.verdict !== "pass") return { ...(await restoreAndRelease(tool, txn, d, `${kind}_${checks.verdict}`)), ...lf };
  if (tool === "omp") {                                   // codex 13: the consumers move onto the binary under the same fence
    const p = await restartOmpConsumers(observed, pd, phase);
    if (p !== null) return { ...(await restoreAndRelease(tool, txn, d, p)), ...lf };
  }
  await commitAndRelease(tool, cand, row, pd, phase, kind === "drift" ? "drift" : "lane");
  if (tool === "agy") resolveOpenIncidents(d.store, new Set(["agy_held"])); // a newer version passed: the hold ends (§4.3)
  return { tool, result: "promoted", detail: `${kind}:${observed.version}`, ...lf };
}


/** Fable B5: the 24 h watch rolls a COMMITTED version back to the previous artifact (an explicit target), then the row swaps. */
export async function fencedRestore(tool: ToolName, run_id: string, d: LaneDeps, reason: string): Promise<ToolOutcome> {
  const row = d.store.getToolVersion(tool)!; const txn = txnId(run_id, tool, ":restore"); const pd = d.promoteDeps(txn);
  if (row.previous_artifact === null || row.previous_version === null || row.previous_sha256 === null) return { tool, result: "skipped", detail: "no_previous" };
  const target = { version: row.previous_version, sha256: row.previous_sha256, artifact: row.previous_artifact };
  if (!(await acquire(d, txn, 2 * budgetFence(d.store, tool)))) return { tool, result: "skipped", detail: "acquisition_timeout" };
  // Fable N1: the rolled-back version is the txn's candidate and it is held, so this run's candidateFlow cannot re-promote it
  d.store.appendUpgradeEvent("tool_check", run_id, { tool, version: row.version, sha256: row.sha256, check: "watch", verdict: "fail", kind: "watch" });
  const phase = phaser(pd, tool, idRow({ ...row, version: target.version, sha256: target.sha256 }), idRow(row));
  phase("fenced"); phase("mutating", { rollback: target }); phase("installed");
  const r = await d.restore(tool, runPhases(d.store, txn), reason, pd, target);
  if (!r.ok) return { tool, result: "restore_failed", detail: reason };
  phase("released"); d.store.releaseUpgradeFence(txn, d.now());
  return { tool, result: "restored", detail: `${reason}:${row.version}→${target.version}` };
}

/**
 * The hold (orchestrator ruling on codex rev-2 + Fable N2): a version is held only after a FAIL — any check of a candidate,
 * drift or adopt run that verdicted `fail` for that exact version — or a failed 24 h watch (watchTick and fencedRestore write
 * a `watch` fail row with the version). An INCONCLUSIVE never holds: it restores (fail-safe) and the version is checked again
 * next week. The measure run never holds.
 */
export const heldVersion = (store: RunStore, tool: ToolName, version: string): boolean =>
  store.listUpgradeEvents("tool_check").some((e) => e.payload.tool === tool && e.payload.version === version && e.payload.verdict === "fail" && e.payload.kind !== "measure");

/** A held version is ON DISK (drift, or agy's updater brought it back): restore and VERIFY the journal's good target before release. */
async function holdVersion(tool: ToolName, run_id: string, observed: Identity, d: LaneDeps, fenced: boolean): Promise<ToolOutcome> {
  const row = d.store.getToolVersion(tool)!; const txn = txnId(run_id, tool); const pd = d.promoteDeps(txn);
  if (tool === "agy") openAlertedIncident(d.store, { kind: "agy_held", subject: `${tool}:${observed.version}`, detail: { version: observed.version }, chat_id: d.chatId });
  if (!fenced && !(await acquire(d, txn, 2 * budgetFence(d.store, tool)))) return { tool, result: "skipped", detail: `held:${observed.version}:acquisition_timeout` };
  const phase = phaser(pd, tool, idRow(row), observed);
  if (!fenced) { phase("fenced"); phase("mutating", { rollback: { version: row.version, sha256: row.sha256, artifact: row.good_artifact! } }); }
  phase("installed");                                              // the held version is what is on disk now
  const out = await restoreAndRelease(tool, txn, d, `held:${observed.version}`); // releases only after a verified restore
  return { ...out, detail: `held:${observed.version}` };
}

/** Spec §7.3: two runs in a row with a lane fault page upgrade_lane_failing; a clean run resolves it. */
export function recordLaneHealth(store: RunStore, run_id: string, laneFault: boolean, chatId: string | null, now: string): void {
  const prev = store.listUpgradeEvents("tool_check").filter((e) => e.payload.check === "lane").at(-1);
  store.appendUpgradeEvent("tool_check", run_id, { tool: "lane", check: "lane", verdict: laneFault ? "inconclusive" : "pass", kind: "lane", lane_fault: laneFault });
  if (!laneFault) { resolveOpenIncidents(store, new Set(["upgrade_lane_failing"]), undefined, now); return; }
  if (prev?.payload.lane_fault === true) openAlertedIncident(store, { kind: "upgrade_lane_failing", subject: "upgrade:lane", detail: { run_id }, chat_id: chatId });
}
```
`ToolOutcome` gains `laneFault?: boolean` and the result `"restore_failed"`; `changesLine` renders `restore_failed` as
"🔧 <tool> restore failed (fence held; see /upgrade status)". The `restored` phase written for an unchanged agy carries
`reason: "unchanged"` (evidence only: the hold reads `tool_check` fail rows, rev 3). `agy-guard.ts`'s `AGY_KINDS` (`:16`) gains `"agy_held"`, so an open
`agy_held` latches the Gemini legs off (`agyLatched`, `:29-31`) until a newer version passes (resolved in `checkInstalled`).
`resolveOpenIncidents` is `src/run/incident-alert.ts:96` (`(store, kinds, subject?, now?)`).

Additional lane tests, Rev 2 (in `tests/upgrade/lane-rev2.test.ts`):

```ts
// tests/upgrade/lane-rev2.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { runPhases, writePhase } from "../../src/upgrade/journal.js";
import { runLane } from "../../src/upgrade/lane.js";
import { laneFakes, sha } from "./helpers/lane-fakes.js";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const phasesOf = (s: RunStore, txnSuffix: string) =>
  s.listUpgradeEvents("upgrade_phase").filter((e) => String(e.payload.run_id).endsWith(txnSuffix)).map((e) => e.payload.phase);

describe("Rev 2 lane flows", () => {
  it("S1 through the real flow (Fable B1; rev 3: only omp's promote hangs, as Fable's scenario does)", async () => {
    const s = RunStore.openInMemory();
    const dying = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" }, omp: { version: "19.4.8", latest: "19.4.9", verdict: "pass" } });
    const fakePromote = dying.d.promote;
    dying.d.promote = async (t, c, pd) => { if (t !== "omp") return fakePromote(t, c, pd);
      for (const phase of ["fenced", "mutating", "installed"] as const) writePhase(s, { run_id: pd.run_id, tool: t, phase, old: null, candidate: { version: c.version, sha256: c.sha256, size: 1 }, at: dying.d.now() });
      return new Promise(() => undefined); };
    void runLane(dying.d); await tick(400);
    const fenceRun = s.getUpgradeFence()!.run_id; s.claimUpgradeFence(fenceRun, 999_999);
    const next = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "pass" }, codex: { version: "0.175.0", latest: "0.175.0", verdict: "pass" } });
    await runLane(next.d);
    expect(fenceRun.endsWith(":omp")).toBe(true);
    expect(next.log.filter((l) => l.startsWith("restore"))).toEqual(["restore omp"]);
    expect(runPhases(s, fenceRun).map((p) => p.phase).slice(-2)).toEqual(["restored", "released"]);
  });
  it("acquire never proceeds under another txn's fence (codex rev-2 blocker: replacement during acquisition)", async () => {
    const s = RunStore.openInMemory();
    const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.175.0", verdict: "pass" } }, { daemonAcquires: false });
    f.d.acquireBudgetMs = 300;
    setTimeout(() => {
      const mine = s.getUpgradeFence()!; s.releaseUpgradeFence(mine.run_id, f.d.now());       // the daemon dropped our request…
      s.requestUpgradeFence({ run_id: "other:omp", lane_pid: process.pid, budget_ms: 1, acquire_ms: 600_000, now: f.d.now() });
      s.acquireUpgradeFence("other:omp", f.d.now(), "2099-01-01T00:00:00.000Z");              // …and another txn holds the fence now
    }, 30);
    const r = await runLane(f.d);
    expect(f.log).not.toContain("promote codex 0.175.0");
    expect(r.outcomes.find((o) => o.tool === "codex")).toMatchObject({ result: "skipped", detail: "acquisition_timeout" });
    expect(s.getUpgradeFence()).toMatchObject({ run_id: "other:omp", state: "held" });
  });
  it("agy updater returns a previously REJECTED version (ruling): restored and verified before release, still held, no checks", async () => {
    const s = RunStore.openInMemory();
    await runLane(laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "fail", inPlaceOnly: true } }).d); // week 1: 1.5.28 FAILS
    const f = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "pass", inPlaceOnly: true } });       // week 2: the updater brings it back
    const r = await runLane(f.d);
    const i = (x: string) => f.log.indexOf(x);
    expect(f.log).not.toContain("checks agy 1.5.28");
    expect(i("restore agy")).toBeGreaterThan(i("update agy"));
    expect(i("restore agy")).toBeLessThan(f.log.lastIndexOf("fence released"));
    expect(r.outcomes.find((o) => o.tool === "agy")).toMatchObject({ result: "restored", detail: "held:1.5.28" });
    expect(s.listOpenIncidents().map((x) => x.kind)).toContain("agy_held");
  });
  it("an INCONCLUSIVE in-place check restores (fail-safe) but never holds: next week the same version is checked (Fable N2)", async () => {
    const s = RunStore.openInMemory();
    const w1 = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "inconclusive", inPlaceOnly: true } });
    await runLane(w1.d);
    expect(w1.log).toContain("restore agy");
    const w2 = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "pass", inPlaceOnly: true } });
    await runLane(w2.d);
    expect(w2.log).toContain("checks agy 1.5.28");
    expect(s.listOpenIncidents().map((x) => x.kind)).not.toContain("agy_held");
  });
  it.each([
    ["after_change", true, "restored"], ["before_change", false, "skipped"]
  ] as const)("agy updater throws %s (codex 3): restore iff the file changed; the fence is released after", async (when, restores, result) => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "pass", inPlaceOnly: true, updateThrows: when } });
    const r = await runLane(f.d);
    expect(f.log.includes("restore agy")).toBe(restores);
    expect(r.outcomes.find((o) => o.tool === "agy")?.result).toBe(result);
    expect(f.log).toContain("fence released");
  });
  it("agy identity unreadable after the update, restore fails (codex 3): restore_failed, the fence stays held", async () => {
    const s = RunStore.openInMemory();
    const f = laneFakes(s, { agy: { version: "1.5.27", latest: "1.5.28", verdict: "pass", inPlaceOnly: true, identityUnreadable: true } }, { restoreFails: true });
    const r = await runLane(f.d);
    expect(r.outcomes.find((o) => o.tool === "agy")?.result).toBe("restore_failed");
    expect(s.getUpgradeFence()?.state).toBe("held");
  });
  it("green omp drift restarts the consumers before the commit (codex 13)", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "pass", drifted: "19.4.9" } });
    await runLane(f.d);
    const i = (x: string) => f.log.indexOf(x);
    expect(i("bootout com.houge.omp-vault")).toBeGreaterThan(i("checks omp 19.4.9"));
    expect(i("verify daemon")).toBeLessThan(i("keep omp"));
    expect(s.getToolVersion("omp")).toMatchObject({ version: "19.4.9", changed_by: "drift" });
  });
  it("a red drift whose restore fails is reported restore_failed, with a /changes line, and the fence held (codex 15)", async () => {
    const s = RunStore.openInMemory();
    const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.169.1", verdict: "fail", drifted: "0.175.0" } }, { restoreFails: true });
    const r = await runLane(f.d);
    expect(r.outcomes.find((o) => o.tool === "codex")?.result).toBe("restore_failed");
    expect(f.changes().some((t) => t.includes("restore failed"))).toBe(true);
    expect(s.getUpgradeFence()?.state).toBe("held");
  });
  it("a first-attempt lane fault survives a passing retry, twice → upgrade_lane_failing (codex 14)", async () => {
    const s = RunStore.openInMemory();
    for (const v of ["0.175.0", "0.176.0"]) await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: v, verdict: "pass", laneFault: true } }).d);
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_lane_failing");
  });
  it("the watch restore rolls back to the previous artifact first (Fable B5)", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, {});
    s.upsertToolVersion({ ...s.getToolVersion("agy")!, version: "1.5.28", sha256: sha("1.5.28"), changed_by: "lane", changed_at: "2026-12-01T00:00:00.000Z",
      previous_version: "1.5.27", previous_sha256: sha("1.5.27"), previous_artifact: "/a/agy/1.5.27" });
    s.appendUpgradeEvent("tool_check", "watch:agy", { tool: "agy", check: "watch", verdict: "fail", kind: "watch" });
    await runLane(f.d);
    expect(f.log.find((l) => l.startsWith("restore"))).toBe("restore agy → 1.5.27");
    expect(phasesOf(s, ":agy:restore")).toEqual(["fenced", "mutating", "installed", "restored", "released"]);
    // Fable N1: the rolled-back 1.5.28 is now held, so this run did not fetch or check it again
    expect(f.log.filter((l) => l === "checks agy 1.5.28")).toEqual([]);
  });
});
```
(`pendingWatchRestores` compares the watch row's `occurred_at` with `changed_at`, so the test's `changed_at` is in the past.
In the S1 case the second lane's `recover` claims the fence from the dead pid and restores `upg_…:omp`; codex's txn was
already `released`, so it is not touched.)

The lane fakes (Step 1's block, already Rev 2) cover every case above: `updateThrows`, `identityUnreadable`, `restoreFails`,
`hangPromoteAfterInstall`, per-tool `laneFault`, and `promoteDeps` = the Task 11 promote fakes writing into the lane's own `log`.

- [ ] **Step 6: CLI.** In `src/cli.ts`, beside `command === "omp"`:

```ts
} else if (command === "upgrade") {
  // Spec 2026-12-09 §6: `houge upgrade run` is what com.houge.upgrade runs weekly; `status` prints the journal. Exit 0 ok, 1 a lane fault.
  const sub = rest[0];
  if (sub !== "run" && sub !== "status") { console.error("Usage: houge upgrade run [--measure] | houge upgrade status"); process.exit(1); }
  const { runUpgradeCli } = await import("./upgrade/cli.js");
  const store = RunStore.open("houge.sqlite", storeOptions);
  try { process.exitCode = await runUpgradeCli({ store, sub, measure: rest.includes("--measure"), env: process.env, out: (l) => console.log(l) }); }
  finally { store.close(); }
```
with `src/upgrade/cli.ts` building `LaneDeps` from the real world: `defaultExec`, global `fetch`, `npm root -g` (one exec),
`buildRegistry`, `launchdDriver(defaultExec, process.getuid!(), join(homedir(), "Library", "LaunchAgents"))`,
`process.pid`, `operatorChat(null, process.env)`. The store opens with `storeOptions` — the broker's redactor when the
firewall is armed (`run-store.ts:1583`), so evidence tails are redacted in the lane process too.
`status` prints the fence row, each `tool_versions` row, the last run's phases and its `tool_check` verdicts (codes and
evidence ids only).

- [ ] **Step 7: Config doc and pins.** `HOUGE_UPGRADE_ENABLED` row (default `on`; only `0`/`false`/`no`/`off` disable it; in
  `DISARM_FLAGS`; a begun restore still runs). `pinEnabledFlags` already covers it (`tests/helpers/omp-env.ts:76`).
  `tests/adr/0034-no-off-switch.test.ts` passes unchanged (the flag is imported from `DISARM_FLAGS`).

- [ ] **Step 8: Run** `npm run build && npx vitest run tests/upgrade tests/adr tests/docs` → PASS.
- [ ] **Step 9: Commit** (two): `git add src/config/disarm-posture.ts src/upgrade/stop.ts tests/upgrade/stop.test.ts docs/reference/configuration.md && git commit -m "feat(upgrade): HOUGE_UPGRADE_ENABLED joins the disarm flags; stop switches re-read per phase"`;
  `git add tests/upgrade/lane-rev2.test.ts tests/upgrade/review-scenarios.test.ts src/upgrade/lane.ts src/upgrade/lane-steps.ts src/upgrade/cards.ts src/upgrade/cli.ts src/cli.ts src/llm/providers/agy-guard.ts src/run/run-store.ts tests/run/upgrade-lane-store.test.ts tests/upgrade/lane.test.ts tests/upgrade/helpers/lane-fakes.ts tests/upgrade/cards.test.ts tests/upgrade/cli.test.ts && git commit -m "feat(upgrade): the lane — per-tool flow, red and inconclusive streaks, houge upgrade"`

### Task 14: `/upgrade`, the `/status` Tools block, the weekly launchd job, the protected list

**Files:**
- Create: `src/gateway/upgrade-commands.ts`, `src/upgrade/status-lines.ts`, `deploy/launchd/com.houge.upgrade.plist.template`
- Modify: `src/triggers/telegram-command-parser.ts` (`/upgrade` beside `/agy`, `:88`; the `TelegramCommand` union `:35`),
  `src/domain/types.ts` (`TaskEventType` gains `"upgrade"`), `src/triggers/telegram-trigger-adapter.ts` (case beside
  `"agy"`, `:538`), `src/gateway/gateway.ts` (route beside `:345`, `GatewayIntakeResult` `"upgrade_returned"`, a help
  line beside `:1618`, the Tools block in the health lines beside `growStatusLines` `:1361`, a `kickLane` gateway option),
  `src/capabilities/self-write-guard.ts` (`PROTECTED_DIRS` += `"src/upgrade"`, `PROTECTED_FILES` +=
  `"deploy/launchd/com.houge.upgrade.plist.template"`), `deploy/launchd/setup-new-host.sh` (render and stage the second
  plist), `README.md` (the `/upgrade` line beside `/agy`, `README.md:211`)
- Test: `tests/gateway/upgrade-commands.test.ts`, `tests/triggers/telegram-command-parser.test.ts` (new cases),
  `tests/upgrade/status-lines.test.ts`, `tests/capabilities/self-write-guard.test.ts` (new cases),
  `tests/deploy/upgrade-agent.test.ts`

**Interfaces:**
- Consumes: `getUpgradeFence`, `listToolVersions`, `kickstartLaneJob` (Tasks 2, 9), `resolveUpgradeEnabled` (Task 13),
  `oncePerTrigger`/`replyTo` (`src/gateway/memory-commands.ts`, as `agy-commands.ts:10` uses them).
- Produces:
  ```ts
  export const UPGRADE_CHECK_TEXT = "🔧 Checking my tools now. Results land in /changes.";
  export const UPGRADE_DISARMED_TEXT = "⏸ The upgrade lane is disarmed (/disarm or HOUGE_UPGRADE_ENABLED=off). A begun restore still finishes.";
  export function handleUpgrade(store: RunStore, deps: { kickLane: () => Promise<void> }, event: TypedTaskEvent, env?: NodeJS.ProcessEnv): GatewayIntakeResult;
  export function upgradeStatusLines(store: RunStore, now: string, zone: string): string[];
  export function nextWeeklyRun(now: Date, zone: string): Date;   // Sunday 03:00 in the Mac's zone (spec §6)
  ```

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/status-lines.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { nextWeeklyRun, upgradeStatusLines } from "../../src/upgrade/status-lines.js";

describe("/status Tools block (spec §7.1: version, last check, next run, fence state)", () => {
  it("next run is Sunday 03:00 in the Mac's zone", () => {
    expect(nextWeeklyRun(new Date("2026-12-09T00:00:00.000Z"), "Australia/Sydney").toISOString()).toBe("2026-12-12T16:00:00.000Z"); // Sun 13 Dec 03:00 AEDT
  });
  it("lists each tool's version and the fence", () => {
    const s = RunStore.openInMemory();
    s.upsertToolVersion({ tool: "omp", version: "19.4.9", sha256: "a".repeat(64), good_artifact: "/a", previous_version: null, previous_sha256: null, previous_artifact: null,
      changed_at: "2026-12-13T16:30:00.000Z", changed_by: "lane", last_check_at: "2026-12-13T16:30:00.000Z", last_verdict: "pass", inconclusive_weeks: 0 });
    const lines = upgradeStatusLines(s, "2026-12-14T00:00:00.000Z", "Australia/Sydney");
    expect(lines[0]).toMatch(/^Tools: omp 19\.4\.9/);
    expect(lines.join("\n")).toContain("fence: none");
  });
  it("says 'not adopted yet' before the first run (no row is not 'up to date')", () => {
    expect(upgradeStatusLines(RunStore.openInMemory(), "2026-12-14T00:00:00.000Z", "Australia/Sydney")[0]).toContain("not adopted yet");
  });
});
```

`tests/gateway/upgrade-commands.test.ts`: `/upgrade` and `/upgrade status` reply with the Tools block (one outbox reply,
rich-rendered like `/agy`); `/upgrade check` calls `kickLane` once and replies `UPGRADE_CHECK_TEXT`; a redelivered update
(same trigger key) calls it once (`oncePerTrigger`); with `HOUGE_UPGRADE_ENABLED=off` it replies `UPGRADE_DISARMED_TEXT` and
does not kick; while the fence is `held`, `/upgrade` is answered (spec §5.2's answered list).
Parser cases: `/upgrade` → `{ type: "upgrade", action: "status" }`, `/upgrade status`, `/upgrade check`, and `/upgrade now`
→ invalid with the message `/upgrade takes no argument, status or check`. Guard cases: a diff touching
`src/upgrade/lane.ts` or `deploy/launchd/com.houge.upgrade.plist.template` is denied with the protected reason.
`tests/deploy/upgrade-agent.test.ts`: the template rendered by `setup-new-host.sh --check-only` lints with `plutil -lint`,
has `StartCalendarInterval` `{Weekday 0, Hour 3, Minute 0}`, `WorkingDirectory` = the project dir (the stop files are
cwd-relative, `tombstone.ts:21`), `ProgramArguments` `[/usr/bin/env, node, dist/cli.js, upgrade, run]`, no `KeepAlive`, no
`RunAtLoad`, and no secret value.

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `status-lines.ts`:

```ts
export function nextWeeklyRun(now: Date, zone: string): Date {
  for (let d = 0; d <= 7; d++) {
    const day = new Date(now.getTime() + d * 86_400_000);
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(day).map((p) => [p.type, p.value]));
    if (parts.weekday !== "Sun") continue;
    const at = zonedTime(`${parts.year}-${parts.month}-${parts.day}T03:00:00`, zone); // reuse the schedule-spec helper that turns a local wall time into an instant (src/run/schedule-spec.ts)
    if (at > now) return at;
  }
  throw new Error("no Sunday within 8 days");
}

export function upgradeStatusLines(store: RunStore, now: string, zone: string): string[] {
  const rows = store.listToolVersions();
  const fence = store.getUpgradeFence();
  const tools = rows.length === 0 ? "not adopted yet" : TOOL_NAMES.map((t) => rows.find((r) => r.tool === t)).filter(Boolean).map((r) => `${r!.tool} ${r!.version}`).join(" · ");
  const last = rows.map((r) => r.last_check_at).filter((x): x is string => x !== null).sort().at(-1);
  const fenceText = fence === null || fence.state === "released" ? "none" : `${fence.state} (${fence.phase})`;
  return [`Tools: ${tools}`, `Upgrade: last check ${last ? formatInstantInZone(last, zone) : "never"} · next ${formatInstantInZone(nextWeeklyRun(new Date(now), zone).toISOString(), zone)} · fence: ${fenceText}`];
}
```
(The implementer finds the wall-time→instant helper in `src/run/schedule-spec.ts`; if none is exported, it adds
`zonedTime` there with its own test. `formatInstantInZone` is `schedule-spec.ts`'s, as `agy-commands.ts:8` imports it.)

`upgrade-commands.ts` follows `handleAgy` (`agy-commands.ts:56-71`): `oncePerTrigger`, `replyTo(store, event, "upgrade", …)`,
`event.program` is `"status"` or `"check"`. The gateway gets `kickLane?: () => Promise<void>` in its options bag (the
same bag as `agySelfTest`, `gateway.ts:204`); the daemon passes `options.upgradeLaneKick ?? (() => kickstartLaneJob(false))`.
The plist template:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!--
  Houge upgrade lane (ADR 0036): weekly, Sunday 03:00 in the Mac's timezone; `/upgrade check` kickstarts it now.
  Replace __PROJECT_DIR__ and __NODE_BIN_DIR__ (setup-new-host.sh does). Protected: a self-write must not change when or how it runs.
-->
<plist version="1.0">
<dict>
    <key>Label</key><string>com.houge.upgrade</string>
    <key>ProgramArguments</key>
    <array><string>/usr/bin/env</string><string>node</string><string>dist/cli.js</string><string>upgrade</string><string>run</string></array>
    <key>WorkingDirectory</key><string>__PROJECT_DIR__</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key><string>__NODE_BIN_DIR__:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOUGE_ENV_FILE</key><string>__PROJECT_DIR__/.env</string>
    </dict>
    <key>StartCalendarInterval</key>
    <dict><key>Weekday</key><integer>0</integer><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
    <key>StandardOutPath</key><string>__PROJECT_DIR__/logs/houge-upgrade.out.log</string>
    <key>StandardErrorPath</key><string>__PROJECT_DIR__/logs/houge-upgrade.err.log</string>
</dict>
</plist>
```
`setup-new-host.sh` gains a `render_upgrade_plist` twin of `render_plist` (`:87`) over this template and prints the
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.houge.upgrade.plist` line for Paco (installing a new
LaunchAgent on the live Mac is Paco's step; Task 17's checklist names it).

- [ ] **Step 4: README.** Beside the `/agy` line: "- `/upgrade` the Tools block (each tool's version, the last check, the
  next weekly run, the fence) · `/upgrade check` runs the lane now (results in `/changes`). The lane runs weekly on its
  own (ADR 0036)." Add the help line to `gateway.ts` beside `/agy`'s.
- [ ] **Step 5: Run** `npx vitest run tests/gateway tests/triggers tests/upgrade tests/capabilities tests/deploy tests/docs` → PASS.
- [ ] **Step 6: Commit** (two): `git add src/capabilities/self-write-guard.ts tests/capabilities/self-write-guard.test.ts && git commit -m "feat(guard): src/upgrade and the upgrade plist join the protected surface"`;
  `git add src/gateway/upgrade-commands.ts src/upgrade/status-lines.ts src/triggers/telegram-command-parser.ts src/domain/types.ts src/triggers/telegram-trigger-adapter.ts src/gateway/gateway.ts src/telegram/telegram-daemon.ts deploy/launchd/com.houge.upgrade.plist.template deploy/launchd/setup-new-host.sh README.md tests/gateway/upgrade-commands.test.ts tests/triggers/telegram-command-parser.test.ts tests/upgrade/status-lines.test.ts tests/deploy/upgrade-agent.test.ts && git commit -m "feat(upgrade): /upgrade, the /status Tools block and the weekly launchd job"`

### Task 15: Adopt (per tool, retryable) and the measure run

**Files:**
- Create: `src/upgrade/adopt.ts`, `src/upgrade/measure.ts`
- Modify: `src/upgrade/lane.ts` (the `not_adopted` line of `laneTool` becomes `return adoptTool(tool, run_id, d);`; `mode:
  "measure"` calls `measureRun`), `src/upgrade/cli.ts` (`--measure`), `tests/upgrade/helpers/lane-fakes.ts` (the two new deps)
- Test: `tests/upgrade/adopt.test.ts`, `tests/upgrade/measure.test.ts`

**Interfaces:**
- Consumes: registry, `fetchOmpRelease`, `checkCandidate`/`acquire`/`txnId`/`installedCandidate`/`DEFAULT_FENCE_MS`/
  `OMP_FENCE_FLOOR_MS` (`lane-steps.ts`), `promote` (via `d.promote`), `setUpgradeBudget`.
- Produces:
  ```ts
  // LaneDeps already carries keepArtifact and fetchOmpRelease (Task 13), for these two modules
  // adopt.ts
  export function adoptTool(tool: ToolName, run_id: string, d: LaneDeps): Promise<ToolOutcome>;
  export function runningVaultVersion(d: LaneDeps): Promise<string | null>; // the gateway's /healthz version: what the long-running omp runs
  // measure.ts
  export interface MeasureResult { budgets: Partial<Record<ToolName, { check_ms: number; fence_ms: number }>>; verdicts: Partial<Record<ToolName, Verdict>> }
  export function measureRun(d: LaneDeps, run_id: string): Promise<MeasureResult>;
  ```

Rev 2 (Fable I5): adopt is **per tool and retried every run** — any tool whose identity is `unrecorded` is adopted when the
lane reaches it, not only when the table is empty; a failure opens `upgrade_adopt_failed` (subject `upgrade:<tool>`) and
leaves the row absent, so the next run tries again; a later success resolves the incident. Order (spec §3.6): self-update
off for that tool, then its identity and kept artifact (`changed_by: "adopt"`). For omp, when the gateway's `/healthz`
version differs from the installed file (today 18.22.2 running, 19.4.8 installed), the row is first set to **what runs**
(fetched, checksummed, kept), so a failed restart restores to it; then the installed file is checked as a candidate and,
on PASS, promoted with `changedBy: "adopt"` (the same intent rows and restart verification as any promote); on FAIL the row
is set to the installed file with the running version as `previous_*`, nothing restarts, and `upgrade_adopt_failed` pages.

- [ ] **Step 1: Failing tests.**

```ts
// tests/upgrade/adopt.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { runLane } from "../../src/upgrade/lane.js";
import { laneFakes } from "./helpers/lane-fakes.js";

describe("adopt (spec §3.6; Fable I5: per tool, retried every run)", () => {
  it("adopts every unrecorded tool, self-update off first, each with a kept artifact", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, {}, { empty: true });
    await runLane(f.d);
    expect(s.listToolVersions().map((r) => [r.tool, r.changed_by])).toEqual([["agy", "adopt"], ["claude_code", "adopt"], ["codex", "adopt"], ["omp", "adopt"]]);
    expect(f.log.indexOf("self-update off omp")).toBeLessThan(f.log.indexOf("keep omp"));
  });
  it("a tool whose adopt failed is retried on the next run, and the page resolves on success", async () => {
    const s = RunStore.openInMemory();
    await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.169.1", verdict: "pass", identityFails: true } }, { empty: true }).d);
    expect(s.getToolVersion("codex")).toBeNull();
    expect(s.listOpenIncidents().map((i) => i.kind)).toContain("upgrade_adopt_failed");
    await runLane(laneFakes(s, { codex: { version: "0.169.1", latest: "0.169.1", verdict: "pass" } }, { empty: true }).d);
    expect(s.getToolVersion("codex")?.changed_by).toBe("adopt");
    expect(s.listOpenIncidents().map((i) => i.kind)).not.toContain("upgrade_adopt_failed");
  });
  it("omp skew: the row first records what runs (18.22.2), then the installed 19.4.8 is checked and promoted with changedBy adopt", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "pass" } }, { empty: true, runningOmp: "18.22.2" });
    await runLane(f.d);
    const i = (x: string) => f.log.indexOf(x);
    expect(i("fetch omp 18.22.2")).toBeGreaterThan(-1);
    expect(i("keep omp")).toBeLessThan(i("checks omp 19.4.8"));
    expect(i("bootout com.houge.omp-vault")).toBeGreaterThan(i("fence acquired"));        // the real restart steps over the promote fakes
    expect(i("verify daemon")).toBeGreaterThan(i("bootstrap com.houge.omp-vault"));
    const m = s.listUpgradeEvents("upgrade_phase").find((e) => e.payload.phase === "mutating");
    expect((m?.payload.rollback as { version: string }).version).toBe("18.22.2");        // a failed restart goes back to what RAN
    expect(s.getToolVersion("omp")).toMatchObject({ version: "19.4.8", changed_by: "adopt", previous_version: "18.22.2" });
  });
  it("omp skew with FAIL: no restart, the installed file recorded with the running one as previous, adopt_failed paged", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "fail" } }, { empty: true, runningOmp: "18.22.2" });
    await runLane(f.d);
    expect(f.log.some((l) => l.startsWith("promote omp"))).toBe(false);
    expect(s.getToolVersion("omp")).toMatchObject({ version: "19.4.8", previous_version: "18.22.2" });
    expect(s.listOpenIncidents().map((x) => x.kind)).toContain("upgrade_adopt_failed");
  });
});
```

```ts
// tests/upgrade/measure.test.ts
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { measureRun } from "../../src/upgrade/measure.js";
import { OMP_FENCE_FLOOR_MS } from "../../src/upgrade/lane-steps.js";
import { laneFakes } from "./helpers/lane-fakes.js";

describe("measure run (spec §6: today's versions as candidates, nothing promoted, durations become the budgets)", () => {
  it("checks every tool's installed version, promotes nothing and stores twice the measured time", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.8", verdict: "pass", checkMs: 240_000 },
      codex: { version: "0.169.1", latest: "0.169.1", verdict: "pass", checkMs: 15_000 } });
    const r = await measureRun(f.d, "m1");
    expect(f.log.some((l) => l.startsWith("promote") || l.startsWith("install"))).toBe(false);
    expect(s.getUpgradeBudget("omp")?.check_ms).toBe(480_000);
    expect(s.getUpgradeBudget("omp")?.fence_ms).toBeGreaterThanOrEqual(OMP_FENCE_FLOOR_MS); // Fable I4: never below promote's own waits
    expect(r.verdicts.codex).toBe("pass");
  });
  it("a failed or inconclusive measure sets no budget", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { codex: { version: "0.169.1", latest: "0.169.1", verdict: "inconclusive", checkMs: 1 } });
    await measureRun(f.d, "m1");
    expect(s.getUpgradeBudget("codex")).toBeNull();
  });
});
```
`lane-fakes.ts` (Task 13 Step 1) already carries `identityFails`, `keepArtifact` and `fetchOmpRelease`. The skew test runs the real `restartOmpConsumers` and
`commitAndRelease` over the Task 11 promote fakes (shared `log`), so it proves the ordering, not a fake.

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**

```ts
// src/upgrade/adopt.ts
export async function adoptTool(tool: ToolName, run_id: string, d: LaneDeps): Promise<ToolOutcome> {
  const spec = d.tools[tool];
  try {
    await spec.disableSelfUpdate();                                           // spec §3.6: off first
    const id = await spec.identity();
    const kept = await d.keepArtifact(tool, spec.productionPath, id, d.root);
    d.store.upsertToolVersion({ tool, version: id.version, sha256: id.sha256, good_artifact: kept.path, previous_version: null, previous_sha256: null,
      previous_artifact: null, changed_at: d.now(), changed_by: "adopt", last_check_at: null, last_verdict: null, inconclusive_weeks: 0 });
  } catch (e) {
    openAlertedIncident(d.store, { kind: "upgrade_adopt_failed", subject: `upgrade:${tool}`, detail: { step: "record", code: errorCode(e) }, chat_id: d.chatId });
    return fault(tool, "adopt", e);
  }
  resolveOpenIncidents(d.store, new Set(["upgrade_adopt_failed"]), `upgrade:${tool}`);
  if (tool !== "omp") return { tool, result: "same", detail: "adopted" };
  return ompSkew(run_id, d);
}

/** Spec §3.6: the row first says what RUNS, so a failed restart restores to it; the installed file is then checked and promoted. */
async function ompSkew(run_id: string, d: LaneDeps): Promise<ToolOutcome> {
  const installed = d.store.getToolVersion("omp")!; const running = await runningVaultVersion(d);
  if (running === null || running === installed.version) return { tool: "omp", result: "same", detail: "adopted" };
  const dir = join(scratchDir(d.root), run_id, "omp-running"); mkdirSync(dir, { recursive: true });
  const rel = await d.fetchOmpRelease(running, dir, { fetch: d.fetch, arch: process.arch });
  const keptRunning = await d.keepArtifact("omp", rel.file, { version: rel.version, sha256: rel.sha256, size: 0 }, d.root);
  d.store.upsertToolVersion({ ...installed, version: running, sha256: rel.sha256, good_artifact: keptRunning.path });
  const cand: Candidate = { tool: "omp", version: installed.version, path: installed.good_artifact!, bin: installed.good_artifact!, sha256: installed.sha256, size: 0, scratch: dir };
  const { verdict } = await checkCandidate("omp", cand, run_id, d, "adopt"); const txn = txnId(run_id, "omp", ":adopt");
  if (verdict === "pass" && (await acquire(d, txn, 2 * budgetFence(d.store, "omp")))) {
    // not promote(): the candidate IS the installed file, which promote refuses as `identical`. The consumers move onto it
    // like a green omp drift (codex 13): intent rows, the restart steps, then the commit; a failure restores to `running`.
    const pd = d.promoteDeps(txn); const want = { version: installed.version, sha256: installed.sha256, size: 0 };
    const phase = phaser(pd, "omp", { version: running, sha256: rel.sha256, size: 0 }, want);
    phase("fenced"); phase("mutating", { rollback: { version: running, sha256: rel.sha256, artifact: keptRunning.path } }); phase("installed");
    const problem = await restartOmpConsumers(want, pd, phase);
    if (problem !== null) return restoreAndRelease("omp", txn, d, problem);
    await commitAndRelease("omp", cand, d.store.getToolVersion("omp")!, pd, phase, "adopt");
    return { tool: "omp", result: "promoted", detail: `adopt:${running}→${installed.version}` };
  }
  d.store.upsertToolVersion({ ...installed, previous_version: running, previous_sha256: rel.sha256, previous_artifact: keptRunning.path });
  if (verdict !== "pass") openAlertedIncident(d.store, { kind: "upgrade_adopt_failed", subject: "upgrade:omp", detail: { running, installed: installed.version, verdict }, chat_id: d.chatId });
  return { tool: "omp", result: verdict === "pass" ? "skipped" : "red", detail: `adopt_skew:${running}≠${installed.version}` };
}

export async function runningVaultVersion(d: LaneDeps): Promise<string | null> {
  try {
    const r = await d.fetch(`${resolveOmpConfig(d.env).gatewayUrl}/healthz`, { signal: AbortSignal.timeout(5_000) });
    const v = ((await r.json()) as { version?: unknown }).version;
    return typeof v === "string" ? v.replace(/^omp\//, "") : null;
  } catch { return null; }
}
```

```ts
// src/upgrade/measure.ts — spec §6: today's versions as candidates, nothing promoted, budgets from what was measured
export async function measureRun(d: LaneDeps, run_id: string): Promise<MeasureResult> {
  const out: MeasureResult = { budgets: {}, verdicts: {} };
  for (const tool of TOOL_ORDER) {
    if (stopped(readStopState(d.env))) break;
    const row = d.store.getToolVersion(tool); if (row === null) continue;
    const r = await checkCandidate(tool, installedCandidate(tool, { version: row.version, sha256: row.sha256, size: 0 }, d, run_id), run_id, d, "measure");
    out.verdicts[tool] = r.verdict;
    if (r.verdict !== "pass") continue; // a failed or inconclusive run does not size the next one
    const ms = r.runs.reduce((n, x) => n + x.ms, 0);
    const fence = tool === "agy" ? 2 * ms : tool === "omp" ? Math.max(DEFAULT_FENCE_MS.omp, OMP_FENCE_FLOOR_MS) : DEFAULT_FENCE_MS[tool];
    d.store.setUpgradeBudget(tool, 2 * ms, fence, d.now()); out.budgets[tool] = { check_ms: 2 * ms, fence_ms: fence };
  }
  return out;
}
```

- [ ] **Step 4: Run** `npx vitest run tests/upgrade` → PASS.
- [ ] **Step 5: Commit.** `git add src/upgrade/adopt.ts src/upgrade/measure.ts src/upgrade/lane.ts src/upgrade/cli.ts tests/upgrade/adopt.test.ts tests/upgrade/measure.test.ts tests/upgrade/helpers/lane-fakes.ts && git commit -m "feat(upgrade): per-tool adopt, retried every run, and the measure run"`

### Task 16: ADR 0036, the amendments, `tests/adr/0036-*`, docs sync

**Files:**
- Create: `docs/decisions/0036-houge-keeps-its-runtime-current.md`, `tests/adr/0036-4-checks-before-install.test.ts`,
  `tests/adr/0036-5.3-restore-always-runs.test.ts`, `tests/adr/0036-5.4-unverified-ends-restored.test.ts`,
  `tests/adr/0036-6-disarm-and-protected.test.ts`
- Modify: `docs/decisions/0032-omp-runtime-consolidated.md` (D1 row `:65`, D7 row `:71`, 8.1 `:389`, the amendment
  table `:509-529`, the header line `:4`), `docs/decisions/0018-kill-switch.md` (the lane as a surface under the disarm
  posture), `docs/decisions/0031-chat-carries-what-needs-paco.md` (topic `upgrade_log`, six incident kinds — see
  "Spec conflicts" item 6), `docs/decisions/README.md` (row 0036; amended notes on 0018, 0031, 0032), `AGENTS.md`
  (Autonomy, Tier A: the lane's kickstarts), `deploy/launchd/README.md` (`:19`, `:29` "there is no pin"; a new "Upgrade
  lane" section), `CONTEXT.md`, `docs/ROADMAP.md` (delta), `tasks/todo.md` (state block), `tasks/lessons.md`, `sessions.md`

**Interfaces:**
- Consumes: the lane fakes (`tests/upgrade/helpers/lane-fakes.ts`), `recoveryAction`, `restore`, `DISARM_FLAGS`,
  `PROTECTED_DIRS`, `PROTECTED_FILES`.
- Produces: the ADR and its conformance tests. No code.

- [ ] **Step 1: ADR 0036.** Copy `docs/decisions/0000-template.md`. Context: the three breakages of 2026-12-07 → 09 (spec
  "Why"). Decision, numbered so the tests can name them:
  1. Versions (spec §3): the registry, self-update off, drift, `tool_versions`, kept artifacts, adopt.
  2. Checks (§4): candidates at a scratch path; checks before production can see them; the exceptions are `inPlaceOnly`
     tools and drift, whose checks run under the fence; candidate binding; exit maps; stderr as redacted evidence by reference.
  3. Promote, fence, restore, journal (§5): **4** no install before checks pass (exceptions as above); **5.2** admission
     before dispatch, spawn seams, release only from a verified state; **5.3** a restore always runs (kill and disarm stop
     forward phases only) and never installs an unchecksummed artifact; **5.4** a run that did not reach `verified` ends
     restored; **5.5** the 24 h watch.
  4. Control (§6): `HOUGE_UPGRADE_ENABLED` in `DISARM_FLAGS`; the weekly job; `src/upgrade/` and the plist template
     protected; budgets from the measure run.
  5. What Paco sees (§7) and red candidates until slice B (§8).
  Consequences: residuals R1–R6 verbatim from the spec; the open `.p7s` provenance leg (task 0 §1a: `SHA256SUMS.txt` proves
  integrity, not provenance). Alternatives: version pins without checks (the rule this replaces, ADR 0032 8.1); running the
  candidate in place (codex finding, spec §12). Status "accepted 2026-12-09 (spec approved by Paco)".
- [ ] **Step 2: Amendments**, each dated 2026-12-09 and naming spec `2026-12-09-upgrade-lane`:
  - ADR 0032 D1: "omp under profile `houge`; its version is recorded and controlled by the upgrade lane (ADR 0036)"; 8.1:
    "Houge records and controls each runtime tool's version through the upgrade lane (ADR 0036): a new version runs only
    after its checks pass; omp's update keys are off (`update.auto`, `startup.checkUpdate`) and agy's children run with
    `AGY_CLI_DISABLE_AUTO_UPDATE=1`. No version strings in this ADR's decision text." The `omp --version` refusal rule stays.
  - ADR 0032 D7 gains: "Houge maintains the Claude Code binary on this Mac (ADR 0036: integrity check, install, restore)
    and never runs it as a model: the only argv it passes is `--version` and `--help` (`tests/adr/0032-omp-runtime.test.ts`,
    `claudeMaintenanceProblems`)."
  - ADR 0018: "The upgrade lane (ADR 0036) is an evolution surface: `HOUGE_UPGRADE_ENABLED` is a disarm flag; the lane
    re-reads `houge.kill`, `houge.parked` and the posture before every forward phase; a restore already begun runs."
  - ADR 0031: topic `upgrade_log` (log); kinds `upgrade_restore_failed`, `upgrade_adopt_failed`, `upgrade_lane_failing`,
    `upgrade_candidate_red`, `upgrade_inconclusive`, `agy_held` (page).
  - AGENTS.md Autonomy, Tier A, append: "a kickstart of the daemon, vault or gateway by the upgrade lane after its checks
    pass, and the vault store backup before that vault restart (ADR 0036; Paco 2026-12-09)". Tier C's "any other
    `launchctl kickstart`" stays; a restore never kickstarts a killed or parked daemon (Task 11).
- [ ] **Step 3: Conformance tests**, each headed like `tests/adr/0034-no-off-switch.test.ts:1-5` (rule id, file, "changing
  this rule changes this test in the same commit"):

```ts
// tests/adr/0036-4-checks-before-install.test.ts
/**
 * Rule: ADR 0036 3.4 "no candidate is installed before its checks pass, except inPlaceOnly tools and drift, whose checks
 * run under the fence" (docs/decisions/0036-houge-keeps-its-runtime-current.md). Changing this rule changes this test in the same commit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { runLane } from "../../src/upgrade/lane.js";
import { laneFakes } from "../upgrade/helpers/lane-fakes.js";

describe("ADR 0036 3.4", () => {
  it("only promote.ts and restore.ts call ToolSpec.install (one owner per end)", () => {
    const callers = readdirSync("src/upgrade", { recursive: true }).map(String).filter((f) => f.endsWith(".ts"))
      .filter((f) => /\.install\(/.test(readFileSync(`src/upgrade/${f}`, "utf8")));
    expect(callers.sort()).toEqual(["promote.ts", "restore.ts"]);
  });
  it.each(["fail", "inconclusive"] as const)("a %s candidate is never installed", async (verdict) => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.9", verdict } });
    await runLane(f.d);
    expect(f.log.some((l) => l.startsWith("promote") || l.startsWith("install"))).toBe(false);
  });
  it("a passing candidate is installed only after its checks", async () => {
    const s = RunStore.openInMemory(); const f = laneFakes(s, { omp: { version: "19.4.8", latest: "19.4.9", verdict: "pass" } });
    await runLane(f.d);
    expect(f.log.indexOf("promote omp 19.4.9")).toBeGreaterThan(f.log.indexOf("checks omp 19.4.9"));
  });
});
```

  `0036-5.3-restore-always-runs.test.ts`: for each of killed/parked/disarmed, with a journal seeded `fenced` + `mutating`
  (rollback = `OLD`), `restore(...)` with `fakePromoteDeps(s, { stop })` installs the kept artifact and returns ok; with a corrupt artifact it installs nothing
  and opens `upgrade_restore_failed`. `0036-5.4-unverified-ends-restored.test.ts`: `recoveryAction` over every prefix of
  the omp phase list — every prefix that holds `installed` or a `restarted:*` and no `verified` is `restore_then_release`,
  and `recover` never releases a run whose restore returned false — rewritten for Rev 2: every prefix of the omp phase list
  that holds `mutating` and neither `verified` nor `restored` is `restore_then_release`; `["fenced"]` alone is `release`
  (nothing changed: writers journal `mutating` before their first change). The 0036-4 file also asserts that
  `allowIdentical` occurs in `src/` only in `src/upgrade/promote.ts` (the gate-only no-op, Fable I6). `0036-6-disarm-and-protected.test.ts`:
  `DISARM_FLAGS` contains `HOUGE_UPGRADE_ENABLED`; `PROTECTED_DIRS` contains `src/upgrade`; `PROTECTED_FILES` contains
  `deploy/launchd/com.houge.upgrade.plist.template`; with `HOUGE_UPGRADE_ENABLED=false` `runLane` fetches nothing.
- [ ] **Step 4: Docs sync (a re-read, not an append; CONTRIBUTING.md "Docs sync on ship").** Grep for every name this
  slice touched and fix each claim it made false:
  `grep -rn "no pin\|no version pin\|Update checks are off\|update.auto\|HOUGE_UPGRADE\|com.houge.upgrade\|/upgrade\|tool_versions\|upgrade_" README.md CONTEXT.md docs/reference deploy/launchd/README.md docs/ROADMAP.md AGENTS.md`.
  Known edits: `deploy/launchd/README.md:19` and `:29` ("there is no pin" → "the upgrade lane records and controls the
  version, ADR 0036"); a new "Upgrade lane" section there (install the job with the bootstrap line Task 14 prints; the
  restart order vault → gateway → daemon and the 40 s budget; what `/upgrade check` does; the store backup lives under
  `HOUGE_UPGRADE_ROOT/upgrade-scratch/<run>/vault-backup`); CONTEXT.md terms *candidate*, *fence*, *kept artifact*, *drift*,
  *promote*, *restore*, *watch* (one line each, in the domain words); `.env.example` (the two settable `HOUGE_UPGRADE_*`
  names, commented, default values); ROADMAP delta (slice A shipped; slice B next, its
  prerequisites in spec §11); `tasks/todo.md` state block (slice A shipped; the slice-B rule changes stay "decided, not
  shipped"); `sessions.md` entry; `tasks/lessons.md` dated section for anything this build taught.
- [ ] **Step 5: Run** `npx vitest run tests/adr tests/docs` → PASS.
- [ ] **Step 6: Commit** (three): `git add docs/decisions/0036-houge-keeps-its-runtime-current.md docs/decisions/README.md docs/decisions/0032-omp-runtime-consolidated.md docs/decisions/0018-kill-switch.md docs/decisions/0031-chat-carries-what-needs-paco.md AGENTS.md tests/adr/0036-4-checks-before-install.test.ts tests/adr/0036-5.3-restore-always-runs.test.ts tests/adr/0036-5.4-unverified-ends-restored.test.ts tests/adr/0036-6-disarm-and-protected.test.ts && git commit -m "docs(adr): ADR 0036 Houge keeps its runtime current; 0032 D1, D7, 8.1, 0018, 0031 amended"`;
  `git add deploy/launchd/README.md CONTEXT.md docs/ROADMAP.md && git commit -m "docs: upgrade lane in the launchd runbook, CONTEXT and ROADMAP"`;
  `git add tasks/todo.md tasks/lessons.md sessions.md && git commit -m "docs: state, lessons and session entry for upgrade lane slice A"` (this one after Task 17's live run, with its results).

### Task 17: Live gate `scripts/live-gate-upgrade-lane.mjs` (spec §10 a–d), then the live deploy

Order (codex 10): the gate and everything it needs are **committed before** the reviews and the merge; the fence half of
line (a) runs **before deploy** against an isolated in-process daemon on a DB copy (a2-iso), and once more **after**
deploy against the live daemon as the deploy verification (a2-prod).

**Files:**
- Create: `scripts/live-gate-upgrade-lane.mjs`
- (No `src` change: the gate-only no-op promote is `PromoteDeps.allowIdentical`, built and tested in Task 11 — Fable I6.
  Production never sets it: `src/upgrade/cli.ts` builds `PromoteDeps` without it, and `tests/adr/0036-4-checks-before-install.test.ts`
  asserts `allowIdentical` appears in `src/` only in `promote.ts`.)
- Test: the gate itself, run unpiped, exit code read (lessons "Exit codes, quiet machine, control run").

**Interfaces:**
- Consumes: the built `dist/upgrade/*` (registry, fetch, checks, check-plan, rig, fence, promote with `allowIdentical`,
  restore, recovery, journal) and `dist/telegram/telegram-daemon.js` (`runTelegramDaemon`, for a2-iso).
- Produces: exit `0` PASS · `1` FAIL · `2` INCONCLUSIVE (a quota, a refused probe, a subset, a setup error).

Header (verbatim in the file):

```js
#!/usr/bin/env node
// Live gate — upgrade lane slice A (spec 2026-12-09 §10). From the worktree after `npm run build` THERE:
//   HOUGE_ENV_FILE=<main checkout>/.env node scripts/live-gate-upgrade-lane.mjs [--lines a1,a2-iso,a2-prod,b,c,d] [--reverted-worktree <path>] [--keep]
// Lines: (a1) today's versions as candidates: every check PASS and bound to the candidate (no fence, DB copies only) ·
// (a2-iso) the fence on an isolated daemon: runTelegramDaemon from this build on a VACUUM copy with a fake Telegram client;
// a requested fence is acquired, a fake turn is held, the no-op promote (allowIdentical) releases, the turn is replayed once ·
// (a2-prod, after deploy only) the same fence against the LIVE daemon, nothing restarts (pids unchanged) · (b) the omp checks
// go red on the pre-hotfix Seatbelt build (345508b2 and 0ea6d9e2 reverted in --reverted-worktree), production untouched ·
// (c) a planted drift at a scratch production path in a rig is detected and restored · (d) a lane killed (SIGKILL) after
// `installed` in a rig is restored at the next start. Each line is shown failing once against its planted fault first.
// Spends subscription quota: the omp smoke and credential gate (a1, b), the agy lane-mode gate (a1), one codex writer run (a1).
// Exit: 0 PASS · 1 FAIL · 2 INCONCLUSIVE, a subset, or a setup error.
```

- [ ] **Step 1: Line (a1)** on the branch build: for each tool, the candidate is today's version fetched to scratch (omp:
  `fetchOmpRelease(<installed version>)`; codex and Claude Code: `npmFetch(pkg, <installed version>)` + integrity +
  `normaliseNpmUnit`; agy: the installed binary). `runChecks` with the real `checkPlan` and `openRig`; PASS = every tool's
  `CheckResult.verdict` is `pass` with the full `REQUIRED_CHECKS` set and every binding satisfied. Planted fault first: the
  codex candidate's `bin` pointed at the production codex must FAIL on binding (spec §4.4).
- [ ] **Step 1b: Line (a2-iso).** The gate VACUUMs the live DB into a temp dir, starts `runTelegramDaemon` from `dist/` on
  it in-process, isolated like the smoke's `smokeEnv` (`live-gate-omp.mjs:834`) and more: every `DISARM_FLAGS` entry and
  `HOUGE_EPISODIC_ENABLED` false (no mail, radar, grow or Jev tick), a scratch `projectRoot` and `omp.dataDir`, scratch
  `HOUGE_GROW_DIR`, `HOUGE_DAEMON_TMP_DIR`, `HOUGE_OMP_ROOT`, `HOUGE_TOMBSTONE_PATH`, `HOUGE_PARK_MARKER_PATH`,
  `HOUGE_DISARM_PATH`, `HOUGE_UPGRADE_ROOT`, `HOUGE_OMP_BIN` and `HOUGE_AGY_BIN` at stubs that exit 1, `agySelfTest` and
  `ompProbeRunner` no-ops, `upgradeLaneKick` a no-op, a fake `TelegramPollClient` whose `getUpdates` returns one turn update
  when the gate says so. It snapshots the live checkout (`git status --porcelain`, the live DB's mtime, `~/.omp` profile
  names) before and asserts nothing changed after. Then it acts as the
  lane: `requestUpgradeFence` → wait for `held` → deliver the turn → assert it is held and unclaimed → the no-op `promote`
  with `allowIdentical` on the copy → assert `released` and the turn replayed once (`worker_lease_acquired` once). Planted
  fault: a fence requested with a dead `lane_pid` must be dropped (`request_dropped`) and admit nothing. This line touches no
  live process.
- [ ] **Step 2: Line (b).** The orchestrator prepares `--reverted-worktree`: `git worktree add .worktrees/upgrade-gate-b upgrade-lane-a && cd .worktrees/upgrade-gate-b && git revert --no-commit 0ea6d9e2 345508b2 && npm ci && npm run build` (the branch, so the lane code under test is this slice's; only the two Seatbelt fixes are reverted)
  (never committed). The gate runs `runChecks("omp", <19.4.8 candidate copied to scratch>, { repoRoot: <reverted worktree>, … })`.
  PASS = verdict `fail` with the first red check among `omp_probe`, `omp_smoke`, `omp_credential_rig` (the sandboxed ones;
  `runChecks` stops at the first fail, and `omp_natives` runs unsandboxed, so it stays green), no fence requested, and the production omp's sha256
  unchanged. Its "shown failing once" control is line (a)'s omp `pass` on the unreverted build. Remove the worktree in a
  `finally`.
- [ ] **Step 3: Line (c).** Rig: a scratch `HOUGE_UPGRADE_ROOT`, a scratch "production" agy path (a copy of `~/.local/bin/agy`),
  a DB copy with an adopt row for that path, `keepArtifact` of it. Plant: overwrite the scratch path with a different
  binary (a copy of the codex native binary). Run the drift flow with `paths: { agy: <scratch> }` and the agy checks
  (they fail on a non-agy binary). PASS = `detectDrift` says `drift`, the verdict is `fail`, `restore` reinstalls the kept
  copy and the scratch path's sha256 equals the recorded one again. Fail-once: the same with `restore` replaced by a no-op
  must FAIL the final sha check.
- [ ] **Step 4: Line (d).** Rig: a scratch npm root holding a copy of the global `@openai/codex` package dir as
  "production", a DB copy with its adopt row and kept artifact, the codex candidate of today's version. A child process
  runs `promote("codex", …)` against the rig and is `SIGKILL`ed as soon as the DB copy shows an `installed` phase. Then
  `recover()` in the gate process. PASS = `restored` then `released` phases, the rig fence `released`, and the rig
  production package's identity equals the kept artifact's. Fail-once: `recover` with `restore` returning false must leave
  the rig fence not released (spec §5.2 "release only from a verified state").
- [ ] **Step 5: Commit the gate before anything else** (codex 10): `git add scripts/live-gate-upgrade-lane.mjs && git commit -m "test(gate): live gate for upgrade lane slice A, spec §10 a-d"`.
- [ ] **Step 6: Run the gate on the branch build** (the orchestrator; quiet machine; unpiped):
  `HOUGE_ENV_FILE=<main checkout>/.env node scripts/live-gate-upgrade-lane.mjs --lines a1,a2-iso,b,c,d --reverted-worktree .worktrees/upgrade-gate-b; echo "exit=$?"`.
  Before blaming the branch for a red line, run the same line against `main`'s gates (control run). Also run
  `node scripts/live-gate-omp.mjs --smoke`, `live-gate-credential-isolation.mjs` and `live-gate-google-via-agy.mjs` on the
  branch (all three changed in Task 8).
- [ ] **Step 7: Reviews** (AGENTS.md "Model diversity"): the parallel whole-branch wave (security, correctness, testing,
  adversarial) on the most capable non-orchestrator model, given this plan's "Spec conflicts" and "Rev 2 changes" as
  established facts and the reviewer scenarios (`tests/upgrade/review-scenarios.test.ts`) as the floor; a codex whole-diff
  pass (`codex exec … < /dev/null -o <file>`, `-s workspace-write`). Verify every finding first-hand; report confirmed and
  rejected with reasons; fixes are committed and the gate's lines they touch re-run.
- [ ] **Step 8: Merge and deploy** (Tier A per the amended AGENTS.md once every gate is green): merge to `main`, rebuild
  `dist/` on `main`, then (checks: `houge.parked`/`houge.kill` absent, no run in flight, no self-write pipeline)
  `launchctl kickstart -k gui/$(id -u)/com.houge.daemon`, verify the new pid and the `2026-12-09-upgrade-lane` migration row.
- [ ] **Step 9: Deploy verification.** First Paco installs the weekly job (the bootstrap line from `setup-new-host.sh`; a new
  LaunchAgent on the live Mac is his step) — a recovery kick needs that job to exist. Then `--lines a2-prod` against the live
  daemon (the fence acquired and released by the live daemon, vault/gateway/daemon pids unchanged). Then `npm run houge -- upgrade run` once by hand: it adopts (spec §3.6: omp
  skew 18.22.2 → 19.4.8 checked, then the vault and gateway restarted onto it), and `npm run houge -- upgrade run --measure`
  sets the budgets. Show `/upgrade status` and `/changes` from Telegram. Then Task 16's third commit with the results.

## Coverage: where each spec section is implemented

| Spec | What | Task(s) |
|---|---|---|
| Header: ADR 0032 D1, 8.1, `deploy/launchd/README.md` "no pin" | rule text, runbook | 16 |
| Header: ADR 0032 D7 (maintain Claude Code, never run it as a model) | `claude-code.ts`, `claudeMaintenanceProblems`, ADR text | 3, 7, 16 |
| Header: AGENTS.md Tier A move | AGENTS.md Autonomy | 16 |
| Header: ADR 0018 (lane as a surface under disarm) | `DISARM_FLAGS`, ADR text | 13, 16 |
| Header: slice-B rule changes recorded as decided, not shipped | `tasks/todo.md` (already there; kept) | 16 |
| Header: new ADR 0036 + `tests/adr/0036-*` | ADR, four conformance files | 16 |
| §2 tools table | registry (omp, agy, codex, Claude Code; consumers) | 3, 4 |
| §3.1 registry (identity, latest, fetch to scratch, atomic install, vendor checksum, `inPlaceOnly`) | `registry.ts`, `tools/*`, `fetch.ts`, `artifacts.ts` | 3, 4 |
| §3.2 self-update off | `self-update.ts`, `agyChildEnv` | 4, 5 |
| §3.3 drift | `drift.ts`; daily scan in the daemon; lane drift flow | 5, 12, 13 |
| §3.4 `tool_versions`, `tool_check`, `upgrade_phase` | migration, ledger types | 2 |
| §3.5 kept artifacts, npm prefix unit, natives pruning | `artifacts.ts`, watch's `releasePrevious` | 3, 12 |
| §3.6 adopt (incl. omp skew, 18.22.2 fetched as the good artifact) | `adopt.ts` | 15 |
| §4.1 omp checks (natives one-shot, vault schema, probe + smoke on a scratch profile, rig over the live vault, R6) | `check-plan.ts`, `rig.ts`, gate changes | 8 |
| §4.1 planted regression (pre-hotfix Seatbelt) | live gate line (b) | 17 |
| §4.2 agy lane mode (tick first, lines 1–8, model ids) | `live-gate-google-via-agy.mjs --lane-mode` | 8 |
| §4.3 in-place-only and drift under the fence; no restore loop (`agy_held`) | lane `inPlaceFlow`/`driftFlow` | 13 |
| §4.4 candidate binding | `spawn-seam.ts` log, `binding.ts` | 6, 7 |
| §4.5 codex writer check; Claude Code integrity (R4) | `check-codex-writer.mjs`, `claudeIntegrity` | 7 |
| §4.6 verdicts and exit codes, one retry, `inconclusive_weeks` | `checks.ts`, lane bookkeeping | 7, 13 |
| §4.7 stderr as evidence | `upgrade_evidence`, planner sink, gate `--evidence` | 2, 7, 8 |
| §5.1 promote order and per-restart verification, 40 s budget | `promote.ts`, `verify.ts`, `launchd.ts` | 11 |
| §5.2 fence: admission before dispatch, spawn seams, answered list, acquisition, deadline, boot | `fence.ts`, `admission.ts`, `spawn-seam.ts`, daemon wiring | 6, 9 |
| §5.3 restore (kill/disarm never stop it; checksum first; store backup) | `restore.ts`, `vault-store.ts` | 11 |
| §5.4 journal and restore-only recovery | `journal.ts`, `recovery.ts` | 10 |
| §5.5 24 h watch | `watch.ts` | 12 |
| §6 stop switches, weekly job, protected list, budgets/measure run, Claude Code live-session guard | `stop.ts`, plist, guard, `measure.ts`, `claudeRunning` | 13, 14, 15 |
| §7.1 `/changes` lines, `/status` Tools block | `cards.ts`, `status-lines.ts` | 13, 14 |
| §7.2 muting the lane's own window | `incident-alert.ts`, `fence.ts` | 9 |
| §7.3 cards (routed as pages, see conflict 6) | `incident-route.ts`, `cards.ts` | 9, 13 |
| §8 red candidates kept as evidence | `tool_check` rows, `upgrade_evidence` | 2, 7, 13 |
| §9 / §13 task 0 results | folded into the tasks (fixtures, budgets, layouts); two leftovers checked in Task 4 Step 0 and Task 8 Step 5 | 4, 8 |
| §10 unit tests, ADR conformance, live gate (a)–(d) | `tests/upgrade/*`, `tests/adr/0036-*`, `live-gate-upgrade-lane.mjs` | 1–17 |
| §11 slice B | out of scope | — |
| Residuals R1–R6 | ADR 0036 Consequences | 16 |

## Spec conflicts found while planning

Each item: what the spec says, what the code says (file:line on `f2cd2994`), and what this plan does. None changes a
locked rule; items 4, 6 and 9 need a word from the orchestrator or Paco before Task 9 / Task 16.

1. **Held turns would be failed at the daemon's own kickstart.** §5.1 kickstarts the daemon under the fence, and §5.2 says
   the fence (and its held turns) survive it. `failStrandedTurns` (`core-worker.ts:1893`, called from `bootPlanners`
   `telegram-daemon.ts:574`) fails every queued turn older than the boot through `listQueuedTurnRunsBefore`
   (`run-store.ts:2771`), and the sweep's `stuck_run` flags a queued turn after 45 min (`invariant-sweep.ts:51-53`), shorter
   than acquisition plus the omp budget. Plan: both queries exclude undispatched held turns (Task 2); replay uses its own
   held list, because a redelivered update returns `duplicate` and only `created` dispatches (`gateway.ts:84`).
2. **"At the deadline the daemon runs recovery."** Recovery restarts the daemon itself (§5.4 "restarts every consumer"), so
   the daemon cannot run it in-process. Plan: one owner per end — at the deadline and at boot the daemon stops a stale
   lane and kickstarts `com.houge.upgrade`, whose start runs recovery first (Task 9, Task 13). Admission stays closed
   until a verified state releases; a recovery that does not release in 15 min pages `upgrade_restore_failed`.
3. **Spawn seams vs the daemon's own verification.** §5.2 blocks every omp spawn while the fence is held, but the daemon's
   boot awaits `refreshCatalog()` (`telegram-daemon.ts:257`) and `startOmpProbe` (`:258`) before its poll loop, and §5.1
   verifies the daemon by its heartbeat and `houge omp probe`. A blocking seam deadlocks that. Plan (Rev 2): the seam stays
   closed in every held phase; a daemon that boots inside a blocking fence defers those three boot spawns until release
   (`onReleased`), and the lane verifies it by its boot row, heartbeat and a CLI `houge omp probe` (never fenced). "A fenced
   refusal is a queued retry" is a wait in the seam, bounded by the caller's signal and the daemon's stop signal.
4. **D7 conformance test and the AGENTS.md invariant.** `claudeAccessProblems` (`tests/adr/conformance.ts:27-41`) fails on
   any literal ending in `claude`/`claude-*` and on spawning it, so the registry's Claude Code entry breaks
   `tests/adr/0032-omp-runtime.test.ts` the moment it lands. Plan: Task 3 allowlists one file and adds
   `claudeMaintenanceProblems` (argv limited to `--version`/`--help`), and the tool id is `claude_code` (the same regex would
   fail `"claude-code"` in `types.ts`, the DDL and every module that names the tool). AGENTS.md's invariant reads "never through a metered
   API or the Claude Code CLI"; running `claude --version` is not running Claude as a model, so the plan reads the
   invariant as unchanged, but the header's rule list does not name it. **Ask:** confirm that reading, or add a clause to
   AGENTS.md in Task 16 (Paco's hand).
5. **stderr rule.** `planner-session.ts:45-46,96-99` says the start-failure tail is "never logged, never written to the
   ledger or an incident", which §4.7 changes without naming it in the header. Plan: capture is opt-in on the check path
   only (`setStartFailureStderrSink`, installed by the smoke gate, never by the daemon), and the ledger carries only an
   `evidence_id`; the tail lives in `upgrade_evidence`, redacted and 4 KiB.
6. **Page vs card, and ADR 0031.** §3.6 and §5.3 say `upgrade_adopt_failed`/`upgrade_restore_failed` "page"; §7.3 lists the
   same kinds under "Cards (ADR 0031)". In ADR 0031 a card kind sends nothing at open and its caller sends the card
   (`incident-route.ts:5-10`, `incident-alert.ts:47-50`). Plan: all six lane kinds route `page` with an action line (Task 9).
   A new topic and new kinds have amended ADR 0031 before (2026-11-09, 2026-11-26), which the header does not list. Plan:
   Task 16 amends ADR 0031. **Ask:** confirm `page`, or name which kinds should be `card`.
7. **Credential gate exit codes vs §4.6.** The table maps 1 to FAIL, but `live-gate-credential-isolation.mjs` exits 1 on a
   usage error (`:31`) and on its own self-check failures (`:92`, `:334`), so a lane fault would read as a red candidate.
   Plan: those three exits become 2 (Task 8).
8. **npm layout vs "swapped by rename of its parent entry".** Scratch `npm i --prefix` puts the platform package beside
   the main one; the global install nests it (task 0 §1b lines 41-42), so a one-directory rename would lose the native
   binary. Node also has no atomic directory swap. Plan: `normaliseNpmUnit` nests it, the scratch tree's `--version` is
   checked, and install is copy-beside, rename-aside, rename-in under the fence, with recovery covering the gap (Task 3).
   `/usr/local/lib/node_modules/@openai` and `@anthropic-ai` are owned by the user, mode 755 (read-only `ls -ld`), so no
   privilege is needed.
9. **Restore under `/kill` kickstarts a killed daemon.** §5.3 says kill never stops a restore; AGENTS.md keeps a kickstart
   of "a parked or killed daemon" at Tier C, and the header's Tier move covers only "after its checks pass". Plan: a restore
   restarts the vault and gateway but skips the daemon kickstart when `houge.kill` or `houge.parked` is present (a killed
   daemon runs no planner, so nothing runs the old binary) (Task 11). **Ask:** confirm.
10. **Codex consumers (§2).** The table lists "the idea panel's codex judge" as a codex consumer; it is an omp seat on the
    `openai-codex` provider (`idea-panel-seats.ts:17-18, 76-85`), not the codex CLI. The codex CLI's consumers are the consult
    (`coding-agent.ts:161`), the writer (`:245`) and the reviewer (`diff-reviewer.ts:281`); those are what the seam gates.
    Noticed, not changed: the reviewer's `execFileAsync` passes no `env` (`diff-reviewer.ts:281-285`), so codex inherits the
    daemon's full env, unlike the writer (`coding-agent.ts:35`). Out of scope here; worth its own finding.
11. **`houge omp probe` writes to its cwd's store.** `omp-probe-cli.ts:38-41` refuses without `houge.sqlite` in its cwd and
    records the probe and the drift incident into it, so a candidate probe in the repo would write the live DB. Plan: the
    candidate probe runs in the rig dir on a VACUUM copy (Task 8); only the post-restart daemon verification (§5.1) runs it
    on the live DB, as the daemon's own probe would.
12. **Unprobed vendor surfaces the plan relies on.** `omp config set … --scope global` (task 0 §2 recorded only `list` and
    `path`) and the regex for the bundled `auth_schema_version` constant (task 0 §1a recorded two minified names). Plan:
    Task 4 Step 0 and Task 8 Step 5 probe both, read-only, before the code that uses them is dispatched; a schema read that
    returns null makes the store restore mandatory, never optional.
13. **Gate scripts the lane trusts are not protected.** §6 protects `src/upgrade/` and the plist template; the verdicts come
    from `scripts/live-gate-omp.mjs`, `live-gate-credential-isolation.mjs`, `live-gate-google-via-agy.mjs` and
    `check-codex-writer.mjs`, which a self-write may still edit. Not changed (spec §11.2's trusted base is slice B's), but a
    reviewer should know a weakened gate can pass a candidate. **Ask (optional):** add the four scripts to `PROTECTED_FILES`
    in Task 14.

## Orchestrator rulings on the planner's questions (2026-12-09)

- Conflict 4 (D7 literal): allowlist the one registry file, arguments limited to `--version`/`--help`, tool id
  `claude_code`; AGENTS.md's "never the Claude Code CLI" line keeps its meaning (a model call), no edit. Cost if wrong: one
  AGENTS.md sentence.
- Conflict 6 (pages vs cards): all six lane kinds route as pages; ADR 0031's table gains them (added to the spec's rule
  list). Cost if wrong: a routing row.
- Conflict 9 (restore under /kill): restore the binaries and restart vault and gateway; never kickstart a killed daemon
  (Tier C); it starts on the good version when Paco revives it. Cost if wrong: none (fail-safe).
- Conflicts 1–3, 5, 7, 8, 10–13 stand as the plan wrote them (rulings, each with its file:line above).


## Rev 3 changes (each review finding → where it is closed)

Rev 2 was re-reviewed by codex (`scratchpad/codex-plan-a2.md`: 14/15 rev-1 items closed, item 7 partial, two new blockers)
and by Fable (ran the blocks: 12/12 crash points restore; new N1, ruling N2, mechanical fixes). Rev 3 closes:

| Finding | What it said | Closed by (task / step) | Test that bites |
|---|---|---|---|
| codex r2 blocker 1 | `acquire` accepted any held fence | Task 13 Step 5 `lane-steps.ts` `ours()`: every poll requires this txn id **and** this pid; a dropped or replaced request returns false; only our own request is released | lane-rev2 "acquire never proceeds under another txn's fence" |
| codex r2 blocker 2 + Fable N2 (orchestrator ruling) | the agy hold released a changed binary; an INCONCLUSIVE held a version | Task 13 `heldVersion` (only a `fail` tool_check row for that version, or a failed watch, holds; INCONCLUSIVE never does); hold consulted before any fetch (`laneTool`) and right after `agy update` (before any check); `holdVersion` acquires if needed, journals `mutating` + `installed`, and releases only through `restoreAndRelease` (after a verified restore) | lane-rev2 "updater returns a previously REJECTED version", "an INCONCLUSIVE … never holds"; lane "agy hold (ruling)" |
| Fable N1 | the watch rollback was re-promoted in the same run | Task 13 `fencedRestore` writes a `watch` fail row for the rolled-back version and journals it as the txn's candidate; Task 12 `watchTick` rows carry the version; `laneTool` checks the hold before `candidateFlow` | `review-scenarios.test.ts` N1 (adopted from Fable's run, red there) |
| Fable B3/c5 residual | a held fence of a dead lane waited for the deadline | Task 9 `fenceStep`: `!pidAlive(lane_pid)` → `kickRecovery` at once; the lane plist keeps no `KeepAlive` (Task 14) | fence "a held fence whose lane died is recovered at once"; review-scenarios S3b |
| codex r2 warning (early omp crash) | a crash between bootout and backup demanded a backup forever | Task 11 `restoreOmp`: the store is restored iff `intent:restart:com.houge.omp-vault` exists (written before the bootstrap, carrying the backup); `storeRestoreMandatory` removed | crash points "bootout"/"backup" (no `restore store`, restore succeeds) |
| codex r2 warning (binding) / item 7 | spawns recorded before they started; `omp_natives` unbound | Task 6 `SpawnTicket.started()` (recorded only once the child exists; the sites test counts `.started()`); Task 7 `InProcessCheck.bind/log`; Task 8 `ompNatives` records after a non-null exit code | `spawn-seam.test.ts` "nothing recorded before the child started"; `spawn-sites.test.ts` |
| Fable mechanical | TS2554 `listChangeLog`; `kind` missing; /var vs /private/var; S1 fake hang; live clock; `getRunState` throws | `listChangeLogByTopic`; Task 2 test adds `kind`; seam test `realpathSync`; S1 rewritten to hang only omp (Fable's version); `laneFakes` pins `now`; `replayHeld` catches a missing run | the named tests |
| item 7 ("as rev 1") | prose stand-ins | inlined: `admission.ts` and its test, the mute test (+ sweep case), the Claude integrity test, the codex-writer script test, `launchd`/`vault-store`/`verify` tests, the `vault-store.ts` body; `liveProviderCalls` has a 120 s per-call timeout | those files |
| item 8 | daemon test seams; tier taps and `/agy clear`; restore journal progress | Task 9 Step 2 names the prototype spies; `SafePoint.gatewayBusy` via `Gateway.backgroundBusy()`; `restoreOmp` journals `intent:restore:*` between steps | fence "waits for a tier tap … /agy clear"; review-scenarios S4 |
| item 9 | scenario files lived in the scratchpad | `tests/upgrade/review-scenarios.test.ts` (Task 13 Step 1b), Fable's file verbatim | itself |
| item 10 | sandboxed exec from the scratch dir unprobed | Task 8 Step 0 probe; a denial becomes a protected `seatbelt.ts` change before Task 8 | the probe |
| (rev-3 self-check) | `cards.ts` was prose: four lane tests failed on a stub | Task 13 Step 4 `changesLine`/`recordOutcome` written out (`recordOutcome` now takes `run_id`) | lane "red candidate … /changes line", "red two weeks", "inconclusive three weeks" |

### Rev 2 findings (closed in rev 2, still closed)

| Finding | What it said | Closed by (task / step) | Test that bites |
|---|---|---|---|
| Fable B1 | one run id for four tools hides omp from recovery | Task 10 rules, Task 13 Step 5 (`txnId` per tool transaction) | `review-scenarios` S1; lane test "S1 through the real flow" |
| Fable B2 / codex 1 | mutations before their journal row; no catch in the promote loop; the two renames | Task 10 (`mutating` + `intent:restart:*`), Task 11 Step 5 (`mutating` before bootout, `runSteps` try/catch), Task 3 (`sweepInstallDebris`, injectable renames) | `crash-points.test.ts` (11 points), `artifacts.test.ts` both sides of each rename, S2 |
| Fable B3 / codex 5 | a requested fence of a dead lane is never released | Task 2 (`acquire_deadline_at`), Task 9 (`requested()` drops it), Task 10 (`releaseEmptyFence`) | `fence.test.ts` two drop cases; recovery "fence whose txn wrote nothing"; S3 |
| Fable B4 | daemon boot kicks the lane that is recovering | Task 2 (`claimUpgradeFence`, first `recovery_kicked_at` kept), Task 10 (`recoverOne` claims first) | `fenceBoot` claimed-recovery case; S4; store COALESCE test |
| Fable B5 | the watch restore reinstalls the new version | Task 11 (`restore(..., target)`, `swapRow`), Task 13 (`fencedRestore`), Task 2 (`previous_sha256`) | `restore.test.ts` explicit-target case; lane "watch restore" |
| Fable I1 | the poll loop can block in a seam; inline work invisible | Task 6 (stop signal ends every wait), Task 9 (`loopBusy`, rating follow-up and self-write taps deferred while admitting) | daemon test 2 (inline `executeRun`) and 3 (`/kill`, `/status` answered) |
| Fable I2 / codex 11 | seams open during the daemon restart and during a restore | Task 9 (no phase exemption; boot spawns deferred to `onReleased`) | `fence.test.ts` predicates; S7; daemon test 4 |
| Fable I3 / codex 13 | green omp drift does not restart; deadline too short under the fence | Task 11 (`restartOmpConsumers`), Task 13 (`checkInstalled` omp branch; `check + fence` budget) | lane "green omp drift restarts the consumers" |
| Fable I4 | fence budget below promote's own waits | Task 13 (`OMP_FENCE_FLOOR_MS` = 21 min, default 25 min, `budgetFence` floors it), Task 15 (measure never lowers it) | `measure.test.ts` floor assertion |
| Fable I5 | adopt only on an empty table, no page | Task 15 (`adoptTool` per unrecorded tool, page, retried) | adopt "retried on the next run" |
| Fable I6 | the no-op promote had no explicit flag | Task 11 (`allowIdentical`, refuse `identical` otherwise), Task 16 (ADR test pins it to `promote.ts`) | promote "identical" case |
| Fable I7 | `recordLaneHealth`, `restartOmpConsumers`, `healthVersion` undefined; adopt log from no fake | Task 13 Step 5, Task 11 Steps 4–5, Task 15 (log lines from `lane-fakes`' injected `keepArtifact`/`fetchOmpRelease`) | lane "lane fault survives a passing retry"; adopt tests |
| Fable I8 | spawn-sites one match per file | Task 6 (per-file pattern and count; seams must equal spawns) | `spawn-sites.test.ts` |
| Fable minors | tsc errors; stale cites; `tests/cli/`; dead `!statSync`; empty `HOUGE_OMP_BIN`; 15-min page on a slow restore | `restoreOmp(target, run, d)` arity; `arch: string`; `run-ledger.ts:375` required fields (Task 2); `openInMemory` with `decisionRecorder` (Task 2 test); daemon cites `:257/:258/:259/:301/:347/:363` (Task 9); `tests/upgrade/cli.test.ts`; Task 3; `||` in Task 4; `stalled()` in Task 9 | `fence.test.ts` "slow but live recovery does not page" |
| codex 2 | `finish` overwrote the rollback target before `verified` | Task 11 (`commitAndRelease` + `commitToolVersion` transaction; target from the journal) | promote "`mutating` carries the rollback"; crash point "after the commit"; store commit-or-neither test |
| codex 3 | agy updater error releases a changed binary | Task 13 `inPlaceFlow` (intent row, identity on every path, restore, fence kept on failure) | lane "agy updater crashes" (four cases) |
| codex 4 | replay marks before dispatch | Task 9 `replayHeld` (marked only after the run leaves `queued`; per-process `submitted`) | `fence.test.ts` replay cases incl. "died between hand-over and claim" |
| codex 6 | acquisition misses inline work | Task 9 (`loopBusy`) | daemon test 2 |
| codex 7 | binding: rig spawn unlogged, no hash, one entry enough | Task 6 (`recordSpawn` with sha256), Task 7 (`Binding.min`, hash check), Task 8 (rig records and self-checks; `extraLogs`; gate-script children call `recordSpawn`, scanned) | `binding.test.ts`; check-plan "credential check binds the rig"; gate-args scan |
| codex 8 | a subset of checks could pass | Task 7 (`REQUIRED_CHECKS`, `aggregate(tool, runs)`) | `checks.test.ts` mutation per omp check |
| codex 9 | `fencedRestore`, `restartOmpConsumers`, `restoreOmp` arity | Tasks 11, 13 (defined with signatures in the Interfaces blocks) | typecheck; lane and restore tests |
| codex 10 | gate committed after merge; live fence only after deploy | Task 17 (commit first; a2-iso before review on an isolated daemon; a2-prod as deploy verification) | gate lines a2-iso, a2-prod |
| codex 12 | vault store restore relied on a post-restart row | Task 11 (`intent:restart:com.houge.omp-vault` before bootstrap decides) | crash points from `bootstrap` on (`restore store` expected); restore ordering test |
| codex 14 | a first-attempt lane fault vanished after a passing retry | Task 7 (`attempts`, `laneFault` over all), Task 13 (outcome `laneFault`) | `checks.test.ts` retry case; lane "lane fault survives" |
| codex 15 | a failed restore reported as restored | Task 11 (`after: "restore_failed"`, `restore_failed` row; `PromoteResult.after` also separates a clean release), Task 13 (`restore_failed` outcome and `/changes` text) | restore corrupt-artifact case; lane "restore failure is reported as such" |

Found in Rev 2's own pre-handback review and fixed: adopt's omp skew would be refused as `identical` by the new guard
(Task 15 now routes it through the restart steps and `commitAndRelease`, rollback = the running version); `heldVersion` could
never match (Task 11's `restore` writes the undone candidate; the lane fake does too); `failVerify` also failed the restore's
own verify (it now fails only the candidate's); a clean release was labelled `restore_failed` (`PromoteResult.after`;
`no_rollback_target` releases the fence); a2-iso was not isolated (full `smokeEnv`-style isolation and a no-change
assertion); a binding shortfall turned a pass into a fail that would restore a good agy (now INCONCLUSIVE; agy `min: 1`);
Claude Code's `bin` is the native `bin/claude.exe` (read from the installed `package.json`), so the launcher is executed
directly; a promote that fails late and then restores outran the fence (budget is now `2 × fence`, and `restore` journals
`intent:restore` at its start); a2-prod needs the LaunchAgent installed first.

Still prose, not code, in Rev 3 (named, not hidden): the Task 9 daemon wiring test (five numbered scenarios with the named
prototype spies — the only wiring test for codex 6 and Fable I1) and the live-gate script body (lines specified step by step).

Not closed by code, ruled here: the `.p7s` provenance leg of the omp release (task 0 §1a) stays open, recorded in ADR 0036's
Consequences as in rev 1; the planner sandbox's ability to exec a candidate from `HOUGE_UPGRADE_ROOT/upgrade-scratch` is not
probed by a unit test (only the live smoke in line a1 proves it); if a1's smoke fails on a spawn denial, the candidate
directory moves and the plan is amended before merge.

## Rev 3 check (codex, orchestrator 2026-12-09)

Codex on rev 3: fence ownership, agy hold, early omp crash and N1 CLOSED. Its "duplicate identifier" blocker is
REJECTED: `heldVersion` (const) and `holdVersion` (function) are different names (plan :4630, :4634). Binding warning
closed by the Step 4b wording above (record after start). Plan ready for dispatch.

