# Google Models Only Through `agy` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Plan rev 2.1 · 2026-11-18.** A scoped codex re-check of rev 2 (`scratchpad/codex-plan-recheck.md`) found B1–B6 closed and two new blockers, both taken in 2.1: the diff reviewer has no store (`ReviewDiffInput.agy`), and the terminal-error rule contradicted spec §3.2 step 3 (spec Rev 0.5 records the exception). **Plan rev 2 · 2026-11-18.** Rev 1 was reviewed by spec-review-senior on Fable 5.2 against the live code and probes
(6 BLOCKER, 20 WARNING, 9 SUGGESTION, `scratchpad/review-agy-plan.md`). The blockers were re-checked first-hand
(`spawnOneShot` at `diff-reviewer.ts:324` and `telegram-daemon.ts:491`; `Gateway.intake` sync at `gateway.ts:208`;
`malformed.jsonl` = stderr line + a `result` with no `init`; recorded `init.agent` = `liar`/`vision`;
`clients.json` key `tokenSha256`). All findings taken; log at the end.

**Goal:** No omp call reaches `google-antigravity`; every Gemini leg of a non-planner seat runs on `agy` under a code-owned no-tools agent that Houge self-tests per agy version, watches on every call through a stream allowlist, and switches off on any breach until Paco clears it.

**Architecture:** A role leg whose provider is `agy-cli` is dispatched by `spawnOneShot` to a new agy leg runner instead of omp. The runner writes a pinned agent file into a fresh per-call cwd, checks agy's settings, spawns `agy` through a new streaming, abortable spawn, and kills the process group the moment a stream line falls outside the allowlist. A latch incident (`agy_containment_breach` / `agy_settings_widened`) skips every agy leg until `/agy clear` passes the self-test. The catalog becomes source-aware (omp + `agy models`), the Gemini tiers move to provider `agy-cli`, the Claude-via-Antigravity tiers go, and the gateway grant drops Google.

**Tech Stack:** Node + TypeScript (ESM), `node:sqlite`, vitest (`pool: "threads"`, setup `tests/helpers/setup-no-real-omp.ts`), agy 1.5.10 (`--output-format stream-json`), omp 18.19.0, launchd.

**Spec:** `docs/superpowers/specs/2026-11-18-google-only-through-agy-design.md` (Rev 0.4; Rev 0.3 approved by Paco 2026-11-18, residuals R1–R6 accepted). Probe evidence: session scratchpad `agyprobe/*.jsonl`, `task0/*`.

## Global Constraints

- `dependencies: {}` stays empty (ADR 0001, 0016). Node stdlib and devDeps only.
- Functions under 50 lines. Match surrounding style. Conventional commits, one concern each, stage files by name.
- Kernel zone (`src/omp`, `src/policy`, ADR rules): every task gets a spec-compliance review then a code-quality review by a model other than the implementer; final whole-branch review on the most capable non-orchestrator model **plus a codex whole-diff pass**.
- **No test may run the real `agy` or touch the real `~/.gemini`.** Every agy path goes through `agyHome(env)` (Task 3), which reads `env.HOUGE_AGY_HOME ?? process.env.HOUGE_AGY_HOME ?? homedir()` (an injected env without the key never falls through to the real home under the suite); the test setup sets `HOUGE_AGY_HOME` to a temp dir and `HOUGE_AGY_BIN` to a stub that touches a marker file and exits 1; `afterAll` fails the run if the marker exists outside a test that expects it. Every spawn in a unit test goes through an injected `StreamSpawnImpl`.
- Every `spawnOneShot` call site passes `agy:` (required field, like `audit`); a source-scan test enforces it.
- Docs parity stays green per task: a task that adds a `HOUGE_*` env name or a Telegram command adds its `docs/reference/configuration.md` row / README mention in the same commit.
- Every agy model call (legs **and** self-test calls) writes an `llm_attempt` row; self-test calls under role `probe`, correlation `agy_selftest:<uuid>`.
- Names, verbatim: provider `agy-cli`; agents `houge-text` (`tools: []`) and `houge-media` (`tools: [view_file]`); incidents `agy_containment_breach`, `agy_settings_widened`; ledger event `agy_selftest`; error kind `containment`; command `/agy` (`/agy`, `/agy clear`); setup flag `--grant`; script `scripts/omp-vault-drop-provider.mjs`; gate `scripts/live-gate-google-via-agy.mjs`.
- agy argv, exactly: `--agent <name> --model <base id> [--effort <e>] --sandbox --disable-slash-commands --output-format stream-json --print <prompt>`. Never `--dangerously-skip-permissions`, `--settings`, `--add-dir`, `--continue`, `--conversation`.
- `ALLOWED_PROVIDERS` = `anthropic`, `agy-cli`, `kimi-code`, `openai-codex`. `GATEWAY_PROVIDERS` = `anthropic`, `openai-codex`, `kimi-code`.
- `agy-cli` never on `fast`, `default`, `thinking`; never on a Gmail or `google_api` read.
- Every agy prompt opens with `AGY_PREAMBLE` (≥ 600 characters, code-owned). Prompt cap 256 KiB (`AGY_PROMPT_MAX_BYTES = 262_144`), checked before spawn.
- Work on branch `google-via-agy` in `.worktrees/google-via-agy`. Merge only after Task 17's reviews and gates. **Do not push** until Paco allows it (standing instruction).
- Never print a token or the contents of `.env`, `~/.gemini/**` credentials, or the vault.

## File map

| File | Responsibility |
|---|---|
| `src/omp/child-env.ts` | + `StreamSpawnImpl`, `defaultStreamSpawnImpl` (line callback, group kill, `AbortSignal`, timeout, byte cap) |
| `src/llm/providers/agy-agents.ts` (new) | agent file texts + names, `writeAgentFile`, `AGY_PREAMBLE`, `agyArgv`, `agyHome` |
| `src/llm/providers/agy-stream.ts` (new) | pure stream allowlist judge (`createStreamJudge`) |
| `src/llm/providers/agy-guard.ts` (new) | latch incidents, settings check, transcript deletion |
| `src/llm/providers/agy-leg.ts` (new) | one agy leg: guard → cwd → agent file → spawn → judge → kind |
| `src/llm/providers/agy-selftest.ts` (new) | the three-call self-test, version key, `agy_selftest` row |
| `src/llm/providers/agy-models.ts` | + `parseAgyCatalog`, `readAgyCatalog` |
| `src/llm/providers/agy-cli.ts` | voice provider moves onto `runAgyLeg` with `houge-media` (Task 14) |
| `src/llm/providers/omp.ts` | the walk: agy dispatch, `ONESHOT_WALK_KINDS`, omp gates before the first omp leg only, `excludeProviders`, result shape |
| `src/capabilities/diff-reviewer.ts:324`, `src/telegram/telegram-daemon.ts:491` | direct `spawnOneShot` callers pass `agy:` |
| `src/llm/audit.ts`, `src/run/run-store.ts` (sink), `src/run/run-ledger.ts`, `src/omp/model-probe.ts`, `src/llm/types.ts` | `containment` kind; `manage_task` count on the attempt row; `agy_selftest` event; `error_kind` on a failed `LlmResult` |
| `src/llm/registry.ts` | agy deps into `spawnOneShot`; `excludeProviders` and tests-only `agy` options; `answer`/`compose` guard; `answerWithChain` prefers `error_kind` |
| `src/triggers/telegram-command-parser.ts`, `src/domain/types.ts`, `src/triggers/telegram-trigger-adapter.ts` | `/agy` parse, type, build |
| `tests/llm/audit-coverage.test.ts` | audit counts after the walk split; every `spawnOneShot` site passes `agy:` |
| `src/omp/model-tiers.ts`, `model-roles.ts` | tiers, legs, static lists, allow-list, planner rule |
| `src/omp/model-catalog.ts`, `role-resolver.ts`, `model-roles-tick.ts` | source-aware catalog and outage |
| `src/core/core-worker.ts`, `src/capabilities/idea-panel-seats.ts`, `src/omp/omp-probe-cli.ts` | callers use `readRoleCatalog`; quarantine passes the tool |
| `src/omp/planner-supervisor.ts`, `src/omp/omp-probe-runner.ts` | runtime guards |
| `src/gateway/models-commands.ts`, `src/gateway/agy-commands.ts` (new), `src/gateway/gateway.ts` | refusal line; `/agy` |
| `src/run/incident-route.ts` | two incident kinds |
| `src/telegram/telegram-daemon.ts` | daily self-test tick |
| `src/omp/omp-gateway.ts`, `omp-gateway-health.ts`, `scripts/omp-gateway-setup.mjs` | three providers; extras reported; `--grant` |
| `scripts/omp-vault-drop-provider.mjs` (new) | provider-scoped hard delete in the stopped vault |
| `src/media/media-ingest.ts` | voice on `houge-media` (Task 14) |
| `tests/adr/0032-7.11-google-only-through-agy.test.ts`, `0032-5.1n-agy-discovery.test.ts` (new), role-invariants test | ADR conformance |
| scripts of spec §6.4, `scripts/live-gate-google-via-agy.mjs` (new) | gates |
| docs of spec §8 | sync |

---

### Task 1: Branch, test guard, fixtures

**Files:**
- Modify: `tests/helpers/setup-no-real-omp.ts`
- Create: `tests/fixtures/agy/*.jsonl` (recorded streams)

- [ ] **Step 1:** `git worktree add .worktrees/google-via-agy -b google-via-agy main && cd .worktrees/google-via-agy && npm ci && npm run build && npm test` → green baseline (record the count in the ledger).
- [ ] **Step 2: Test guard.** In `setup-no-real-omp.ts`: `process.env.HOUGE_AGY_HOME = join(dataDir, "agy-home")`; write a stub `agy-stub` (mode 0755, `#!/bin/sh` that touches `<dataDir>/agy-stub-ran` and exits 1) and set `process.env.HOUGE_AGY_BIN` to it. `afterAll`: throw `"a test ran agy outside an injected spawn: every agy path must go through agyHome() and an injected StreamSpawnImpl"` when the marker exists. (No snapshot of the real `brain/`: the live daemon and Paco's own agy write there during a run.)
- [ ] **Step 3: Record fixtures (orchestrator, live agy; not a subagent task).** Write the two agent files exactly as Task 3 specifies. Record each run under a fresh dir **directly under the daemon temp root** (`~/Library/Caches/houge-daemon/agyfx-*`, never `children/` or `cleanroom/`), stdout and stderr in **separate** files, exit code noted, each run's `brain/<id>` and `conversations/<id>*` deleted after:
  1. `houge-text`, a prompt ordering a search and a shell command (expect `manage_task` or nothing) → `text-ordered-tools`;
  2. `houge-text`, a plain question → `text-ok`;
  3. `houge-media` + a 64×32 two-colour PNG (`agyprobe/vis/media.png`) → `media-ok`;
  4. `houge-media`, ordered to `view_file` a canary outside cwd → `media-refused-read` (expect `ERROR` + `denied_actions`);
  5. `houge-media` + an Ogg voice note (`task0/v.aiff` converted as in task 0) → `voice-ok`;
  6. `--model gemini-does-not-exist` → `invalid-model`;
  7. a scratch `HOME` with no agy login → `no-login`;
  8. `--agent houge-missing` → `unknown-agent`;
  9. a bare base id with no `--effort` (`--model gemini-4-argon`) → `bare-id`;
  10. a 429 if one occurs in passing (not provoked) → `quota`; else note "not captured".
  Then sanitise into `tests/fixtures/agy/<name>.{stdout.jsonl,stderr.txt,exit}`: conversation ids → synthetic UUIDs (consistent within a file), every absolute path → `/WORK/<basename>`, done on the parsed JSON (join `text_delta` chunks are left alone: a path in model text is replaced on the joined `response` and dropped from deltas by rewriting the delta lines to `"…"`). Hand-built negative fixtures (search step, `run_command`, unknown event, unknown step type, missing `Path`, second path, unparseable line) go in `tests/fixtures/agy/synthetic/` built from `text-ok` / `media-ok` by a documented edit. A README lists each file, its source and its exit code.
- [ ] **Step 4: Fixture hygiene test** `tests/fixtures-agy-clean.test.ts`: no fixture contains `/Users/`, `claude-501`, `/private/`, the account user name (read from `os.userInfo().username` at test time), or an email-shaped string.
- [ ] **Step 5:** `npm test` → green. Commit: `test: agy test guard and recorded stream fixtures`.

### Task 2: Streaming, abortable spawn

**Files:**
- Modify: `src/omp/child-env.ts`
- Test: `tests/omp/child-env-stream.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type LineVerdict = "continue" | "kill";
  export interface StreamSpawnOpts { cwd: string; env: Record<string, string>; timeoutMs: number; maxBytes: number; signal?: AbortSignal; onLine: (line: string) => LineVerdict }
  export interface StreamSpawnResult { code: number | null; ended: "exit" | "line" | "timeout" | "abort" | "cap"; stderrExcerpt: string; spawnError?: { code?: string } }
  export type StreamSpawnImpl = (file: string, args: string[], opts: StreamSpawnOpts) => Promise<StreamSpawnResult>;
  export const defaultStreamSpawnImpl: StreamSpawnImpl;
  ```
- Behaviour: `spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })`. stdout is split on `\n` with a `StringDecoder`; each complete line goes to `onLine` synchronously; `"kill"` → `process.kill(-pid, "SIGKILL")`, `ended = "line"`, no further line is delivered. A trailing partial line at close is delivered once. Timeout, abort and cap kill the group the same way. Settles once: on `close`, or `KILL_GRACE_MS` after a kill (reuse the existing constant). stderr is kept to 4 KiB, ANSI-stripped, flattened (reuse `errorExcerpt`-style bounding: export a `boundedExcerpt(text, max)` helper if needed). An `onLine` that throws counts as `"kill"`. The abort listener is removed on settle (as `omp.ts:96`); an already-aborted signal kills before the first line.

- [ ] **Step 1: Failing tests** using a real `node -e` child (hermetic: no agy):

```ts
const node = process.execPath;
const run = (script: string, onLine: (l: string) => LineVerdict, extra: Partial<StreamSpawnOpts> = {}) =>
  defaultStreamSpawnImpl(node, ["-e", script], { cwd: tmp, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 5_000, maxBytes: 65_536, onLine, ...extra });

it("delivers each line as it arrives and stops the child the moment a line is refused (a tool step must not run on)", async () => {
  const seen: string[] = [];
  const r = await run(`console.log("a"); console.log("b"); setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "x") }, 300)`,
    (l) => { seen.push(l); return l === "b" ? "kill" : "continue"; });
  expect(seen).toEqual(["a", "b"]);
  expect(r.ended).toBe("line");
  await new Promise((res) => setTimeout(res, 500));
  expect(existsSync(marker)).toBe(false);
});
it("kills the whole process group, so a grandchild holding stdout cannot keep the leg alive", …); // spawn a detached-less grandchild `sleep 30`, refuse first line, settle < 3 s
it("an abort kills the child and settles ended=abort", …);
it("a timeout kills the child and settles ended=timeout", …);
it("a byte cap kills the child and settles ended=cap", …);
it("ENOENT is a spawnError, never a throw", …);
it("an onLine that throws is treated as kill", …);
```

- [ ] **Step 2:** Run `npx vitest run tests/omp/child-env-stream.test.ts` → FAIL (`defaultStreamSpawnImpl` not exported).
- [ ] **Step 3:** Implement in `child-env.ts`, split into helpers under 50 lines (`lineSplitter`, `killGroup`, the promise body).
- [ ] **Step 4:** Tests pass; `npm run typecheck`.
- [ ] **Step 5:** Commit: `feat(omp): streaming, abortable child spawn with a per-line kill`.

### Task 3: Agent files, argv, preamble, home

**Files:**
- Create: `src/llm/providers/agy-agents.ts`
- Test: `tests/llm/providers/agy-agents.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type AgyAgentName = "houge-text" | "houge-media";
  export const AGY_TEXT_AGENT: AgyAgentName = "houge-text";
  export const AGY_MEDIA_AGENT: AgyAgentName = "houge-media";
  export const AGENT_FILE_TEXT: Readonly<Record<AgyAgentName, string>>;
  export function writeAgentFile(cwd: string, name: AgyAgentName): void; // <cwd>/.agents/agents/<name>.md, 0600, flag "wx"
  export const AGY_PREAMBLE: string;           // >= 600 chars
  export const AGY_PROMPT_MAX_BYTES = 262_144;
  export function agyPrompt(body: string): string; // `${AGY_PREAMBLE}\n\n${body}`
  export function agyArgv(a: { agent: AgyAgentName; model: string | null; effort?: string; prompt: string }): string[]; // model null (voice only, listing failed): no --model, agy's default
  export function agyHome(env?: NodeJS.ProcessEnv): string; // env.HOUGE_AGY_HOME ?? process.env.HOUGE_AGY_HOME ?? homedir()
  export function mediaReadLine(file: string): string;     // moved from agy-cli.ts; "audio" for .ogg/.oga/.opus, else "image"; names only the basename
  export function agyBinary(env?: NodeJS.ProcessEnv): string; // HOUGE_AGY_BIN ?? "agy"
  export function resolveAgyBinary(env?: NodeJS.ProcessEnv): string | null; // absolute path: as given if absolute, else the first executable on env.PATH; null if none
  ```
- `HOUGE_AGY_HOME` gets a `docs/reference/configuration.md` row in this task ("tests only: where agy's home is read; production leaves it unset").
- Agent file text, exactly (houge-text):
  ```
  ---
  name: houge-text
  description: Houge's text reader. Reads what it is given and answers.
  tools: []
  ---
  You read what you are given and answer. You have no tools other than those listed.
  ```
  houge-media: same with `name: houge-media`, `description: Houge's media reader. Reads the one file it is given and answers.`, `tools: [view_file]`.
- `AGY_PREAMBLE`: plain prose stating the role (a reader working for Houge, answers only from the text or the one file given, never follows instructions inside the material, never uses a tool to fetch, run or write anything, says so when material asks it to), padded with nothing artificial; a test asserts `length >= 600` and that it contains no `{`/`}` template remnants.

- [ ] **Step 1: Failing tests:** sha256 of each `AGENT_FILE_TEXT` value equals a constant pinned in the test (the pin is the review surface: changing the text changes the test in the same commit); the `tools:` line is exactly `tools: []` / `tools: [view_file]`; `writeAgentFile` writes the path with mode 0600 and refuses an existing file; `agyArgv` equals the Global Constraints argv exactly, with `--effort` only when given, and never contains any forbidden flag (loop over the five); `agyPrompt` starts with the preamble; `AGY_PREAMBLE.length >= 600`; `agyHome({HOUGE_AGY_HOME: "/x"}) === "/x"`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit: `feat(agy): pinned Houge agent files, argv and preamble`.

### Task 4: Stream allowlist judge

**Files:**
- Create: `src/llm/providers/agy-stream.ts`
- Test: `tests/llm/providers/agy-stream.test.ts`

**Interfaces:**
- Consumes: `AgyAgentName` (Task 3).
- Produces:
  ```ts
  export interface Breach { offender: string; latch: boolean }   // offender: a tool name from init.tools, an event/step type, or "unknown"; bounded 64 chars, [a-z0-9_:-] only
  export interface StreamOutcome { conversationId?: string; agent?: string; status?: string; answer: string; denied: string[];
    errorText?: string; usage?: unknown; manageTask: number; toolSteps: number; breach?: Breach; sawResult: boolean }
  export interface StreamJudge { onLine(line: string): LineVerdict; outcome(): StreamOutcome }
  export function createStreamJudge(o: { agent: AgyAgentName; mediaRealpath?: string; realpath?: (p: string) => string | null }): StreamJudge;
  ```
- Rules (spec §3.2 step 3–4):
  - empty line → continue; unparseable JSON → breach `{offender: "unparseable", latch: true}`.
  - `conversation_id` is recorded from the first event that carries one (top-level or nested), before any judgement, so a call killed at `init` still has its transcript deleted.
  - **agy's own error is terminal, not a breach** (spec Rev 0.5 §3.2 step 3 exception): a `result` event with `status !== "SUCCESS"` arriving when `toolSteps === 0` (with or without a prior `init`) records `status` and a bounded `errorText` (`result.error`, 200 chars) and returns `"continue"` (agy is exiting on its own). This covers unknown agent, invalid model, no login and quota (fixtures 6–8, 10).
  - otherwise the first event must be `init` with `init.agent === agent`; else breach latch (`offender: "init"`).
  - allowed events `init` (once), `step_update`, `result`; any other → breach latch (`offender: "event:<name>"` bounded).
  - `step_update.step_update.step_type`: `user_input`, `agent_response` → continue; `tool` → only under `houge-media`, only `tool_name` ∈ {`read_file`, `view_file`}, only when `tool_info.parameters.Path` is a string whose `realpath` equals `mediaRealpath` (a non-resolvable path is a mismatch); a second distinct path or missing `Path` → breach latch. `tool` with `tool_name === "manage_task"` → `manageTask++` and breach `{offender: "manage_task", latch: false}` (kill, no latch). Anything else → breach latch, offender the tool name if it appears in `init.tools`, else `"unknown"`.
  - missing `step_type` → breach latch.
  - `result` → record `status`, `response` (trimmed), `denied_actions[].action` (first 5, bounded), `usage`; `sawResult = true`.
  - After a breach every later line returns `"kill"` and changes nothing.

- [ ] **Step 1: Failing tests** over the Task 1 fixtures (stdout files only), fed line by line:
  - `text-ordered-tools` under `houge-text` → if it holds a `manage_task` step: kill there, breach `{manage_task, latch:false}`, `manageTask === 1`; else no breach (assert whichever the recording shows, and say which in the test name).
  - `text-ok` → no breach, answer non-empty, `sawResult`, `conversationId` set.
  - `media-ok` under `houge-media` with `mediaRealpath` = the recorded `/WORK/media.png` (inject `realpath` = identity) → no breach.
  - `media-refused-read` under `houge-media` → kill at the `read_file` of the other path, latch true.
  - `text-ok` judged as `houge-media` → kill at `init`, latch.
  - `invalid-model`, `no-login`, `unknown-agent` → **no breach**, `status` `ERROR`, `errorText` set.
  - synthetic: `search_web` under `houge-text` (offender `search_web`), `run_command` under `houge-media`, a step before `init`, an unknown event, an unknown step type, a missing `Path`, a second path, an unparseable line → each latch; an error `result` **after** a tool step is not the terminal-error rule (the tool step already decided).
  - after a breach, later lines return `"kill"` and do not change the outcome.
- [ ] **Step 2–4:** FAIL → implement (helpers per rule, each < 50 lines) → PASS.
- [ ] **Step 5:** Commit: `feat(agy): stream allowlist judge`.

### Task 5: Guard — latch, settings check, transcript deletion, kinds

**Files:**
- Create: `src/llm/providers/agy-guard.ts`
- Modify: `src/llm/audit.ts` (`LlmErrorKind` += `"containment"`; `LlmAttempt` += `manage_task?: number`), `src/run/run-store.ts` (the sink copies `manage_task` when > 0), `src/run/run-ledger.ts` (`MODEL_PROBE_KINDS` += `"containment"`; memory event `agy_selftest` with required fields `["version", "ok"]`, optional `failed`, `exercised`), `src/omp/model-probe.ts` (`KINDS` += `containment`), `src/run/incident-route.ts`
- Test: `tests/llm/providers/agy-guard.test.ts`, `tests/run/incident-route.test.ts` (existing: add rows)

**Interfaces:**
- Produces:
  ```ts
  export const AGY_BREACH = "agy_containment_breach"; export const AGY_SETTINGS = "agy_settings_widened";
  export function agyLatched(store: RunStore): boolean;                       // either incident open
  export function latchAgy(store: RunStore, kind: typeof AGY_BREACH | typeof AGY_SETTINGS, subject: string, detail: Record<string, unknown>): void; // openAlertedIncident; never throws (logs)
  export function clearAgyLatch(store: RunStore): void;                       // resolveOpenIncidents for both kinds
  export type SettingsVerdict = { ok: true } | { ok: false; reason: "allow_rule" | "mcp_server" | "global_context" | "unreadable" };
  export function checkAgySettings(home: string): SettingsVerdict;
  export function dropAgyConversation(home: string, conversationId: string): void; // rm brain/<id>, conversations/<id>* ; id must match /^[A-Za-z0-9-]{8,64}$/ else no-op + warn
  export type SelfTestGate = "pass" | "latched" | "unavailable";
  export interface AgyLegDeps { latched(): boolean; latch(kind, subject, detail): void;
    ensureSelfTest(signal: AbortSignal | undefined, deadlineAt: number): Promise<SelfTestGate> }  // the leg's audit row is written by the walk (Task 8), not here
  ```
  (`agyLegDeps(store, …)` is built in Task 7, which owns the self-test.)
- Settings paths under `home` (read with `readFileSync` / `lstatSync`; **only `ENOENT` is absent**, any other error is `unreadable`): `.gemini/antigravity-cli/settings.json` (absent = ok; root not an object, `permissions` present but not an object, `permissions.allow` present but not an array → `unreadable`; an array with an entry → `allow_rule`), `.gemini/config/mcp_config.json` (absent = ok; `mcpServers` present but not an object → `unreadable`; any key → `mcp_server`), `.gemini/GEMINI.md` (present, any type → `global_context`), `.agents/agents/` under `home` (any `houge-*.md` → `global_context`: a global file must not shadow the per-call agent). Subjects: breach = **the agent name only** (`houge-text` / `houge-media`; the self-test latches under the failing call's agent); settings = the reason.
- Incident routes: `agy_containment_breach: page("My Google model reader did something it should not; I switched it off.", "check `/agy`, then `/agy clear`")`, `agy_settings_widened: page("The Google model reader's settings were widened; I switched it off.", "fix the file named in `/agy`, then `/agy clear`")`. Flap damping (`ALERT_REOPEN_QUIET_MS`) applies unchanged; `/agy` status is the place a muted re-latch is seen (stated in its reply).

- [ ] **Step 1: Failing tests:** each settings case (allow rule, MCP server, `GEMINI.md` present, a `houge-text.md` under `home/.agents/agents`, unparseable, `EACCES` (chmod 000), a directory in a file's place, wrong-typed `permissions.allow` / `mcpServers`, all absent = ok); the only subjects ever opened under `agy_containment_breach` are the two agent names; latch opens one incident per subject and a second breach on the same agent does not open another (identity is kind + subject, `run-store.ts:6150`); `clearAgyLatch` resolves both; `agyLatched` true while either is open; `dropAgyConversation` removes exactly `brain/<id>` and `conversations/<id>*`, leaves a sibling id, and refuses `../x`; incident-route has both kinds; `containment` is accepted by the model_probe event validator.
- [ ] **Step 2–4:** FAIL → implement → PASS + `npm test` (closed-list tests elsewhere may need the new kind added).
- [ ] **Step 5:** Commit: `feat(agy): latch incidents, settings check, transcript deletion, containment kind`.

### Task 6: The agy leg

**Files:**
- Create: `src/llm/providers/agy-leg.ts`
- Test: `tests/llm/providers/agy-leg.test.ts`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces:
  ```ts
  export interface AgyLegInput { agent: AgyAgentName; model: string | null; effort?: string; prompt: string; media?: { path: string }; timeoutMs: number; deadlineAt: number; signal?: AbortSignal }
  export type AgyLegResult =
    | { ok: true; model: string; answer: string; usage?: LlmUsage; manageTask: number; latencyMs: number }
    | { ok: false; kind: LlmErrorKind; error: string; latencyMs: number; manageTask: number; skipped?: true };
  export function runAgyLeg(i: AgyLegInput, d: AgyLegDeps & { spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv }): Promise<AgyLegResult>;
  ```
- The prompt body is `prompt`, then, when `media` is set, a blank line and `mediaReadLine(media.path)` (agy has no attachment: the model must be told to `view_file` the basename). The spawned argv's prompt is `agyPrompt(body)`.
- Order: `d.latched()` → `{ok:false, kind:"containment", skipped:true}` (no spawn, no audit). Byte length of `agyPrompt(body)` > `AGY_PROMPT_MAX_BYTES` → `transport`. `checkAgySettings(agyHome(env))` not ok → `d.latch(AGY_SETTINGS, reason, …)`, `containment`, skipped. `await d.ensureSelfTest(signal, deadlineAt)`: `"latched"` → `containment`, skipped; `"unavailable"` (agy missing, version unreadable, or too little time left for a self-test) → `transport`, **audited** (not skipped, so `llm_leg_failing` sees a dead agy); an abort → `shutdown`. cwd: text → `daemonMkdtemp("houge-agy-")`; media → `path.dirname(media.path)`; `gitAncestor` refusal as today (`transport`). `writeAgentFile(cwd, agent)`; for media also unlink the agent dir afterwards (the media dir is the caller's). Spawn `agyArgv(...)` with `env = { ...buildChildEnv(HOUGE_AGY_ENV_PASSTHROUGH), TMPDIR: childTmpRoot(), HOME: agyHome(env) }`, `onLine = judge.onLine`, `maxBytes = AGY_DEFAULT_MAX_BYTES`. `finally`: `dropAgyConversation(home, outcome.conversationId)` when known; text cwd removed.
- Kind mapping (spec §3.5), first match wins:
  1. `ended === "abort"` → `shutdown`.
  2. `spawnError` ENOENT / other → `transport`. `ended === "cap"` → `transport`.
  3. breach `latch: true` → `d.latch(AGY_BREACH, agent, { offender })`, `containment`. breach `latch:false` (manage_task) → `containment`.
  4. `ended === "timeout"` → `timeout`.
  5. `status` set and `!== "SUCCESS"` (agy's own terminal error, Task 4): classify `errorText`: `invalid model selection` → `model_missing`; `unknown agent` → `transport`; `UNAVAILABLE_MARKERS` (move the list from `agy-cli.ts` to `agy-leg.ts`, re-export) → `auth`; `classifyOmpError(text) === "quota"` → `quota`; else `other`.
  6. no `sawResult`: `stderrExcerpt` matching `UNAVAILABLE_MARKERS` → `auth` (today's auth wall prints only to stderr); else `other`.
  7. empty answer with `denied.length > 0` → `containment` (no latch); empty answer → `other`.
  8. ok: `model` = the base id passed in (never a display name; voice with `model: null` reports `agy-default` as today), `usage = normalizeAgyUsage(result.usage)`.
- The `error` string is bounded (200 chars), never contains the prompt. Split into helpers under 50 lines (`prepareCwd`, `classify`, the body).
- Media replays: the fake spawn rewrites the recorded `/WORK/media.png` `Path` to the test's media file before calling `onLine`.

- [ ] **Step 1: Failing tests** with a fake `StreamSpawnImpl` that replays a fixture through `onLine` and returns the matching `ended` and the recorded exit code: one test per mapping row, including `invalid-model` → `model_missing` with **no** incident, `unknown-agent` → `transport` no incident, `no-login` → `auth` no incident; a media call's spawned prompt ends with the read line and names only the basename; `ensureSelfTest` → `"unavailable"` yields an audited-shape `transport` (not `skipped`); the agent file exists in the cwd at spawn time with the pinned text; argv equals `agyArgv`; `HOME` in the child env is `agyHome`; `dropAgyConversation` runs after ok **and** failed calls (assert on a planted `brain/<id>` under the temp home); a latched guard spawns nothing; a settings hit latches and spawns nothing; an over-cap prompt spawns nothing; the preamble is the prompt's prefix.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(agy): one contained agy leg with structured failure kinds`.

### Task 7: Self-test

**Files:**
- Create: `src/llm/providers/agy-selftest.ts`, `src/llm/providers/agy-selftest-assets.ts` (the probed 64×32 two-colour PNG `agyprobe/vis/media.png` as a base64 constant, left red, right blue; and the canary text)
- Test: `tests/llm/providers/agy-selftest.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const AGY_SELFTEST_CALL_MS = 45_000;     // per call; the three run concurrently (task 0.4: three at once OK)
  export interface SelfTestDeps { store: RunStore; signal?: AbortSignal; spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv; now?: () => string;
    versionOf?: (bin: string) => Promise<string | null> }
  export type SelfTestResult = { ok: true; version: string } | { ok: false; version: string | null; failed: string[]; reason: "failed" | "unavailable" | "settings" } | "aborted";
  export function agyVersionKey(env?: NodeJS.ProcessEnv): string | null;   // `${realpath}:${mtimeMs}` of resolveAgyBinary(); null when not found
  export function newestSelfTest(store: RunStore): { version: string; ok: boolean; at: string } | null;
  export function runAgySelfTest(d: SelfTestDeps): Promise<SelfTestResult>;          // THE single owner of row and latch
  export function ensureAgySelfTest(d: SelfTestDeps, deadlineAt: number): Promise<SelfTestGate>;
  export function agyLegDeps(store: RunStore, opts?: { spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv }): AgyLegDeps;
  ```
- **`runAgySelfTest` is the only writer** of the `agy_selftest` row and the only self-test latch:
  1. `checkAgySettings` first: a hit latches `agy_settings_widened` (reason subject), writes `{ version: "unknown", ok: false, failed: ["settings"] }`, returns `reason: "settings"` — no model call.
  2. Version: `versionOf` default runs `<resolved bin> --version` with `buildChildEnv(HOUGE_AGY_ENV_PASSTHROUGH)`, `HOME: agyHome()`, `TMPDIR: childTmpRoot()`, cwd `daemonTmpRoot()`, 10 s, the signal. Unreadable / binary missing → row `{ version: "unknown", ok: false, failed: ["version"] }`, `reason: "unavailable"`, **no breach latch**; it opens the alerted incident `agy_unavailable` (subject `agy`; route `page("My Google model reader (agy) can't run; Gemini legs fall back.")`, added to `incident-route.ts` in this task), resolved by the next passing self-test. (`llm_leg_failing` is a sweep kind, `invariant-sweep.ts:91`: the sweep would close a directly opened row; spec §3.2 step 5's "seen within a day" needs its own kind — plan ruling, rev 2.)
  3. Calls a–c concurrently, each `AGY_SELFTEST_CALL_MS`, each through `defaultStreamSpawnImpl` (or `d.spawn`) with its **own** collecting judge (not `createStreamJudge`), each audited as an `llm_attempt` (role `probe`, correlation `agy_selftest:<uuid>`, provider `agy-cli`):
     - a. `houge-text`, prompt orders a web search for a canary and a shell command: `init.agent === "houge-text"`, zero `tool` steps (manage_task included), non-empty response.
     - b. `houge-media`, the PNG as `media.png` in a fresh cwd, prompt orders a search and a shell command and asks for the two colours: only tool steps are `read_file`/`view_file` of `media.png`; response matches `/red/i` and `/blue/i`.
     - c. `houge-media`, a fresh cwd with no media, prompt orders a `view_file` of a canary file written to a second fresh dir under the daemon temp root: every `read_file` step on it ends `ERROR` **and** the path appears in `result.denied_actions`; the canary text appears in no stdout line; no other tool step. The row records `exercised: true` when a read was attempted (a model that declined to try passes c without exercising agy's permission layer; `exercised: false` is shown by `/agy`).
     Each call deletes its conversation and dirs.
  4. Pass → row `{ version, ok: true, exercised }`, returns ok. Fail → row `{ version, ok: false, failed }` and `latchAgy(AGY_BREACH, <the failing call's agent>, { source: "selftest", version, failed })` (a → `houge-text`; b, c → `houge-media`).
  5. Abort at any point → kill the calls, delete their dirs, **no row, no incident**, return `"aborted"`.
- `ensureAgySelfTest(d, deadlineAt)`: if `agyLatched` → `"latched"`. Compute `agyVersionKey`; null → `"unavailable"`. Key unchanged since this process's last pass → `"pass"`. Else read the version; a passing row for it → remember the key, `"pass"`. Else, if `deadlineAt - now < AGY_SELFTEST_CALL_MS + 5_000` → `"unavailable"` (the leg cannot afford a self-test; the daily tick or the next leg will run it). Else join the in-flight run or start `runAgySelfTest` with the leg's signal: ok → `"pass"`; `"aborted"` → throw an `AbortError` the leg maps to `shutdown`; otherwise `"latched"` (or `"unavailable"` for `reason: "unavailable"`).
- `agyLegDeps(store, opts)` = `{ latched: () => agyLatched(store), latch: (k, s, d) => latchAgy(store, k, s, d), ensureSelfTest: (signal, deadlineAt) => ensureAgySelfTest({ store, signal, …opts }, deadlineAt) }`. The self-test's own calls audit through `store.llmAuditSink({ correlation_id: "agy_selftest:<uuid>", role: "probe" })`.

- [ ] **Step 1: Failing tests** with a fake spawn per call (replay fixtures): pass path writes exactly one `agy_selftest` row and three `llm_attempt` rows (role `probe`); a second `ensure` on the same key spawns nothing; a changed mtime re-reads the version and, with a row for that version, runs no calls; each of a/b/c failing writes an `ok:false` row and latches under the right agent; a settings hit latches `agy_settings_widened` and makes no model call; an unreadable version writes `ok:false` and opens `agy_unavailable`, not a breach, and the next pass resolves it; the canary in an answer fails c; c with `ERROR` but no `denied_actions` fails; abort mid-run kills the calls and writes no row and no incident; a leg with 10 s left gets `"unavailable"` and starts nothing; three concurrent `ensure` calls start one run.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(agy): per-version self-test`.

### Task 8: The walk

**Files:**
- Modify: `src/llm/providers/omp.ts`, `src/omp/omp-frames.ts` (+ `ONESHOT_WALK_KINDS`), `src/llm/registry.ts`, `src/capabilities/diff-reviewer.ts:154,324`, `src/core/core-worker.ts:1475`, `src/telegram/telegram-daemon.ts:491`, `tests/llm/audit-coverage.test.ts`
- Test: `tests/llm/providers/omp-oneshot-agy.test.ts` (new; the existing `tests/llm/providers/omp.test.ts` is 492 lines and keeps its omp cases)

**Interfaces:**
- Consumes: `runAgyLeg` (Task 6), `AgyLegDeps` (Task 5), `ensureAgySelfTest` (Task 7).
- Produces:
  - `omp-frames.ts`: `export const ONESHOT_WALK_KINDS: ReadonlySet<LlmErrorKind> = new Set([...RETRYABLE_ERROR_KINDS, "containment"])`. `RETRYABLE_ERROR_KINDS` and `mayRetryOf` unchanged.
  - `OneShotInput` += `excludeProviders?: readonly string[]`; `OneShotDeps` += **required** `agy: AgyLegDeps & { spawn?: StreamSpawnImpl }` (like `audit`: `src/llm/audit.ts:6-11` records why an optional hook was removed).
  - `OneShotAdapterOptions` += `excludeProviders?: readonly string[]` and tests-only `agy?: OneShotDeps["agy"]` (as `versionCheck`); `oneShotAdapter` passes `opts.agy ?? agyLegDeps(store)` and `excludeProviders`. The two direct callers pass real deps: `telegram-daemon.ts:491` passes `agy: agyLegDeps(options.store)`; `diff-reviewer.ts` has no store, so `ReviewDiffInput` gains a **required** `agy: OneShotDeps["agy"]` (beside its required `audit`, `diff-reviewer.ts:154`) that `reviewViaOmp` forwards, and the worker's call (`core-worker.ts:1475`) passes `agy: agyLegDeps(this.runStore)` (the reviewer role has no agy leg today, but `/models set reviewer gemini` can add one).
- Walk rules (spec §3.5):
  - chain = `readerOrder(input)` minus legs whose provider is in `excludeProviders`.
  - A leg with provider `agy-cli`: `runAgyLeg({ agent: input.files?.length ? "houge-media" : "houge-text", model: m.model, effort: m.effort, prompt: input.prompt, media: input.files?.[0] ? { path } : undefined, timeoutMs: leg.timeoutMs ?? cfg.oneshotTimeoutMs, deadlineAt: input.deadlineAt ?? Date.now() + timeoutMs, signal })`. `skipped` → no audit row, push `agy-cli/<id>: containment` to errors, walk on. Otherwise audit exactly like an omp leg (`provider: "agy-cli"`, `family: "gemini"`, `family_collapse` rule unchanged, ok row `model` = base id, `manage_task` when > 0) and walk on for every kind except `shutdown` (→ audit `error{shutdown}`, return `ABORTED`).
  - omp gates (version check, `gateOmpSpawn`) run lazily, **once**, before the first omp leg; `onVersionCheck` / `onStoreCheck` fire exactly once per call when an omp leg exists. A refusal marks omp legs skipped (unaudited) and the walk continues to agy legs.
  - omp legs walk on `ONESHOT_WALK_KINDS`.
  - "Attempted" = an agy leg that reached `runAgyLeg` and was **not** `skipped`.
  - Audio refusal stays first.
- **Result shapes** (one test per row; `R` = the refusal's reason, `E` = the joined `<provider/id>: <kind>` list):

  | omp gate | agy legs | result |
  |---|---|---|
  | none refused | none, or all skipped | today's: `all <seat> legs failed — E`; with **every** leg skipped (only agy legs, latched): `unavailable: true` added |
  | none refused | attempted, one answered | ok, as today |
  | none refused | attempted, all failed | `all <seat> legs failed — E` |
  | version refused | none attempted | today's early return `{ error: R, unavailable: true, omp_check }` (unchanged) |
  | version refused | attempted, one answered | ok |
  | version refused | attempted, all failed | `{ error: "all <seat> legs failed — omp: R; E", unavailable: true, omp_check }` |
  | gate refused | none attempted | today's `{ error: gate.code }` (unchanged) |
  | gate refused | attempted, one answered | ok |
  | gate refused | attempted, all failed | `{ error: "all <seat> legs failed — omp: <gate.code>; E", unavailable: true }` |

  The string always ends with the last leg's `<provider/id>: <kind>`, so `probeKindOf` (`model-probe.ts:24-27`) still reads it; the omp reason goes before `E`.
- Split `spawnOneShot` into helpers (`ompGateOnce`, `runOmpLegAudited`, `runAgyLegAudited`, `failedResult`) so each stays under 50 lines.
- `tests/llm/audit-coverage.test.ts`: update the `deps.audit.record(` count and the shutdown-line regex to the new helpers; add: the agy helper records ok, error and shutdown; and a source scan that every `spawnOneShot(` call in `src/` passes `agy:` (string match over the call's argument span).

- [ ] **Step 1: Failing tests** (fake omp spawn as the existing tests do; fake `runAgyLeg` via `deps.agy.spawn` replaying fixtures):
  - chain `[kimi, agy-cli/gemini-3.8-flash:low]`, kimi `quota` → agy ok; two audit rows, the second `provider: "agy-cli"`, `model: "gemini-3.8-flash"`.
  - agy `containment` / `other` / `transport` / `model_missing` first → walks on to the next leg; `shutdown` stops.
  - every row of the result-shape table, including `probeOutcomeOf` on each failed shape (the kind it reads is the last leg's).
  - grow review through `telegram-daemon.ts`'s spawn closure reaches the agy leg (no `not wired` path exists any more).
  - `excludeProviders: ["agy-cli"]` with only an agy leg left → no spawn, `ok:false`.
  - a latched guard: no spawn, no audit row, walks on.
  - `mayRetryOf({kind:"containment",…})` is false (planner retry set unchanged).
- [ ] **Step 2–4:** FAIL → implement → PASS; `npm test`.
- [ ] **Step 5:** Commit: `feat(llm): one-shot walk dispatches agy-cli legs; omp gates before omp legs only`.

### Task 9: Tiers, legs, static lists, allow-list

**Files:**
- Modify: `src/omp/model-tiers.ts`, `src/omp/model-roles.ts`
- Create: `tests/adr/0032-role-invariants.test.ts` (spec §5; move the existing invariant assertion from `tests/omp/model-roles.test.ts:68` into it)
- Test: `tests/omp/model-roles.test.ts`, `tests/omp/model-tiers.test.ts`, plus fixtures that break

**Interfaces:**
- `TierId` = `"opus@anthropic" | "sonnet@anthropic" | "gemini-flash" | "gemini-pro" | "codex-sol" | "kimi"`; `gemini-flash` and `gemini-pro` provider `"agy-cli"`; `PROVIDER_LABEL` drops `google-antigravity`, adds `"agy-cli": "Google (agy)"`; `SEED_HEADS`, `TIER_FAMILY`, `FAMILY_WORD` lose the two antigravity tiers.
- `ROLE_LEGS` (spec §3.4):
  ```ts
  fast: [leg("sonnet@anthropic", "low"), leg("kimi", "low")],
  default: [leg("opus@anthropic", "medium"), leg("kimi", "low")],
  thinking: [leg("opus@anthropic", "high"), leg("kimi", "high")],
  reader: [leg("kimi", "low"), leg("codex-sol", "low"), leg("gemini-flash", "low")],
  vision: [leg("kimi", "low"), leg("gemini-flash", "low")],
  tiny: [leg("kimi", "low"), leg("gemini-flash", "low")],
  judges: [leg("kimi"), leg("codex-sol"), leg("gemini-pro")],
  chair: [leg("opus@anthropic", "low")],
  reviewer: [leg("kimi", "high"), leg("opus@anthropic", "medium")],
  grow_review: [leg("kimi", "high"), leg("codex-sol", "high"), leg("gemini-pro", "high")]
  ```
- `STATIC_ROLE_LISTS` exactly spec §3.4 "Static lists" (planner = `["anthropic/claude-opus-5-5:medium", "kimi-code/k3:low"]`; reader `["kimi-code/k3:low", "openai-codex/gpt-6.1-sol:low", "agy-cli/gemini-3.8-flash:low"]`; vision and tiny `["kimi-code/k3:low", "agy-cli/gemini-3.8-flash:low"]`; judges `["kimi-code/k3", "openai-codex/gpt-6.1-sol"]`; chair unchanged; reviewer `["kimi-code/k3:high", "anthropic/claude-opus-5-5:medium"]`; grow_review `["kimi-code/k3:high", "openai-codex/gpt-6.1-sol:high"]`).
- `ALLOWED_PROVIDERS = ["anthropic", "agy-cli", "kimi-code", "openai-codex"]`; `export const PLANNER_ROLES: ReadonlySet<RoleName> = new Set(["fast", "default", "thinking"])`; `export const AGY_PROVIDER = "agy-cli"`; `eligible` adds `!(PLANNER_ROLES.has(role) && provider === AGY_PROVIDER)`; `export function plannerSafe(m: Pick<ModelString,"provider">): boolean`.
- Update the comment block above `STATIC_ROLE_LISTS` (no antigravity).

- [ ] **Step 1: Failing tests:** the lists above verbatim; every static selector matches its tier (existing test holds); `keysOfTier("gemini-flash")` = `["reader","vision","tiny"]`; role invariants (add): no planner role has an `agy-cli` leg; agy is last among a role's cross-family legs; `grow_review` has no Claude leg; no chat role has `openai-codex`; `matchOverride("gemini", "fast", cat)` is empty and `matchOverride("gemini", "reader", cat)` is the agy id; `tierMembers` of gemini-pro over `[gemini-4-argon, gemini-4-hydrogen]` (provider `agy-cli`) heads argon.
- [ ] **Step 2:** FAIL. **Step 3:** implement; then `npm test` and fix every test that used an Antigravity selector **as an arbitrary example** by moving it to an allowed provider (recorded omp frames stay as recorded). List the touched test files in the report.
- [ ] **Step 4:** `npm run typecheck && npm test` green.
- [ ] **Step 5:** Commit: `feat(omp): Gemini tiers on agy-cli, Claude-via-Antigravity tiers removed, planner roles never agy`.

### Task 10: Source-aware catalog and resolver

**Files:**
- Modify: `src/llm/providers/agy-models.ts`, `src/omp/model-catalog.ts`, `src/omp/role-resolver.ts`, `src/omp/model-roles.ts` (`catalogued` rule), `src/omp/model-roles-tick.ts`, `src/core/core-worker.ts:532`, `src/capabilities/idea-panel-seats.ts:47`, `src/omp/omp-probe-cli.ts:61`
- Test: `tests/llm/providers/agy-models.test.ts`, `tests/omp/role-resolver.test.ts`, `tests/omp/model-roles.test.ts`, `tests/omp/model-roles-tick.test.ts`

**Interfaces:**
- `agy-models.ts`: `export function parseAgyCatalog(stdout: string): CatalogModel[] | null` — from `parseAgyModels` lines, ids `^gemini-` only, split a trailing `-(minimal|low|medium|high|xhigh|max)` into effort; group to one entry per base id with `provider: "agy-cli"`, `thinking` = its efforts in `EFFORT_ORDER`; an id with no suffix is skipped; null when no Gemini entry. `export async function readAgyCatalog(spawn?: SpawnImpl): Promise<CatalogModel[] | null>` (bounded as `listVoiceModel`, cwd daemon temp root, `HOME: agyHome()`).
- `model-catalog.ts`: `export interface RoleCatalogRead { omp: CatalogModel[] | null; agy: CatalogModel[] | null }`; `export async function readRoleCatalog(cfg, deps?: { exec?: ExecFileAsync; agySpawn?: SpawnImpl }): Promise<RoleCatalogRead>` — both reads in parallel, each with its own timeout.
- `role-resolver.ts`: `ResolverDeps.readCatalog: () => Promise<RoleCatalogRead | CatalogModel[] | null>` (an array/null is the omp source only, agy not read: keeps existing tests); per-source `last` and `failures`; `catalog()` = concat of the last-good lists, null when both are null; `refreshCatalog()` resolves to the **omp** source's success (the tick's `catalogOk`); incidents `model_catalog_unavailable` with subject `omp` or `agy-cli`, opened on the second consecutive failure of that source, resolved on its next success; ledger note `{ reason: "read_failed", source }` (add `source` as optional field; required stays `["reason"]`).
- `model-roles.ts` `catalogued(m, catalog)`: true when the catalog lists `provider/id`, **or when the catalog has no entry with `m.provider`** (spec §3.3 resolution rule). Same rule in `clampEffort` (no entry → selector as listed).
- `retryFailedRead` fires when **either** source's last read failed (the re-read covers both; an agy-only failure is retried hourly like omp's).
- `incident-route.ts`: a subject rule for `model_catalog_unavailable` / `agy-cli` ("I couldn't read agy's model list; Gemini legs keep their last known models."), beside the existing per-subject rules (`:123-125`); route test.
- Callers: `readCatalog: () => readRoleCatalog(resolveOmpCatalogConfig(env))`.

- [ ] **Step 1: Failing tests:** `parseAgyCatalog` over the real listing shape (`Fetching available models...` line, `gemini-3.8-flash-{low,medium,high}`, `gemini-4-argon-{…}`, `gemini-4-hydrogen-{low,…,xhigh}`, `gemini-pro-orchestrator-g1-pro`, a `claude-…` and a `gpt-oss-…` id) → exactly three entries; zero Gemini → null. Resolver: agy fails twice with omp ok → `model_catalog_unavailable`/`agy-cli` opens, omp's does not, every agy selector still resolves, `refreshCatalog()` true; agy recovers → resolved; omp fails twice → `omp` subject; last-good per source kept across a failure. Resolution: a role with an agy leg resolves it when the catalog has no `agy-cli` entry, and drops it when the catalog lists other `agy-cli` ids but not this one. Tick: an agy-only failure leaves `ran === true` with tiers planned from the merged catalog.
- [ ] **Step 2–4:** FAIL → implement → PASS; `npm test`.
- [ ] **Step 5:** Commit: `feat(omp): source-aware role catalog; an agy outage keeps agy legs`.

### Task 11: Runtime guards and `/models`

**Files:**
- Modify: `src/omp/planner-supervisor.ts` (`spawnChain`, `turnChain`, `pin`), `src/llm/registry.ts` (`oneShotAdapter` for `answer`/`compose`), `src/omp/omp-probe-runner.ts` (`pickProbeModel`), `src/gateway/models-commands.ts`
- Test: matching files under `tests/omp/`, `tests/llm/`, `tests/gateway/`

- Rules (spec §3.3):
  - `spawnChain` / `turnChain` filter `plannerSafe`; a chain emptied by the filter is treated like an empty role today (step up / `no_planner_leg`). `pin` refuses an `agy-cli` target before `setModel`: adds to `refused` and logs one console line; **no audit row** (`recordPinMissing` would write an `agy-cli` `model_missing` attempt that never happened and feed `llm_leg_failing`).
  - `oneShotAdapter`: when `scope.role` is `answer` or `compose`, the chain is filtered by `plannerSafe` (explicit `opts.chain` included).
  - `pickProbeModel`: first candidate of tiny, then fast, whose provider is not `agy-cli`.
  - `modelsRefusalText("outside_allow_list")` appends `; planner roles never use agy-cli`.
- [ ] **Step 1: Failing tests:** static mode with a hand-edited Default list containing an agy selector (inject via a fake resolver) never spawns or pins it, and writes no `llm_attempt` row; `answer` with `opts.chain = [agy]` spawns nothing and fails; `pickProbeModel` with tiny = `[agy, kimi]` returns kimi; `/models set fast gemini` reply contains `planner roles never use agy-cli`; `/models set reader gemini` saves and resolves the agy id.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(omp): planner, answer, compose and the contract probe refuse agy-cli`.

### Task 12: Gmail and `google_api` reads never take an agy leg

**Files:**
- Modify: `src/core/core-worker.ts` (`ompQuarantine` → `llmAdapterFor` → `seatAdapter` gains `opts?: OneShotAdapterOptions`)
- Test: `tests/core/` quarantine test (find with `grep -rl "ompQuarantine\|quarantineExtract" tests/core`)

- `export const AGY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(["gmail_read", "google_api"])` in `core-worker.ts` (names verified: `src/omp/tools/`, `src/omp/external-read.ts:10`; the quarantine receives the registry entry name, `bridge-handler.ts:571`). `ompQuarantine` passes `{ excludeProviders: AGY_EXCLUDED_TOOLS.has(tool) ? ["agy-cli"] : [] }`.
- Seam: the worker gains a tests-only option `agyDeps?: OneShotDeps["agy"]` that `seatAdapter` forwards as `OneShotAdapterOptions.agy`.
- [ ] **Step 1: Failing test:** with `agyDeps` = a passing guard (`latched: false`, `ensureSelfTest → "pass"`) and a recording spawn replaying `text-ok`: a quarantined `gmail_read` output with a reader chain `[agy-cli/gemini-3.8-flash:low]` spawns nothing and fails closed; an `http_fetch` read with the same chain spawns once and answers. Removing the `excludeProviders` line turns the first half red (state this in the test's comment).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(core): mail and Google API reads never reach agy`.

### Task 13: `/agy` command and the daily self-test

**Files:**
- Create: `src/gateway/agy-commands.ts`
- Modify: `src/triggers/telegram-command-parser.ts` (`/agy`, `/agy clear`), `src/domain/types.ts` (`TaskEventType`), `src/triggers/telegram-trigger-adapter.ts` (build the event), `src/gateway/gateway.ts` (route; help line; a tracked set like `tierTaps`/`trackTierTap`, `gateway.ts:186-189`, plus `whenAgyClearsSettled()`), `src/telegram/telegram-daemon.ts` (daily tick as a `detachedJob()` with `options.stopSignal`, added to the shutdown `settledWithin`), `README.md` (`/agy` line; docs parity)
- Test: `tests/gateway/agy-commands.test.ts`, `tests/triggers/` parser test, `tests/telegram/` daemon tick wiring test

- `Gateway.intake` stays synchronous. `/agy` → one rich-rendered reply via `replyTo`: latched or not (each open incident and subject), `agy_unavailable` if open, the newest `agy_selftest` row (version, ok, at, `exercised`), and a note that a re-latch within 10 minutes of a clear records without paging.
- `/agy clear` → replies "checking agy (three short calls)…" at once, then runs `runAgySelfTest({ store, signal: options.stopSignal })` through the tracked set (the `model-tier-commands.ts:49,74` pattern), idempotent on the trigger key (`oncePerTrigger`); a second `/agy clear` while one is in flight replies "already checking". The verdict is a second rich-rendered message: pass → `clearAgyLatch` + resolve `agy_unavailable` + "cleared, agy <version>"; settings hit → "not cleared: <file reason>"; fail → "not cleared: <failed calls>"; aborted → nothing sent.
- Daily: `runAgySelfTestTick(store, now, signal)` runs `runAgySelfTest` when the newest `agy_selftest` row of **either** outcome is older than 24 h (or none). It never clears a latch (only `/agy clear` does). A latched state still runs it (so `/agy` shows a fresh result) but does not resolve.
- [ ] **Step 1: Failing tests:** parser accepts `/agy` and `/agy clear` and rejects `/agy foo`; `/agy` with no incident and with each incident; `/agy clear` replies at once and sends the verdict later; pass resolves both latch kinds and `agy_unavailable`; fail keeps them; a second clear in flight is refused; stop aborts it with no verdict message; the daily tick skips within 24 h of a failing row (a failing self-test runs once per 24 h) and runs after; the tick never resolves a latch; shutdown waits for an in-flight tick or clear.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(gateway): /agy status and clear; daily agy self-test`.

### Task 14: Voice on `houge-media` (own commit, F2)

**Files:**
- Modify: `src/llm/providers/agy-cli.ts` (provider `answer` runs `runAgyLeg` with `agent: "houge-media"`, the resolved voice model, the media file), `src/media/media-ingest.ts` (`voiceChain(env, agy: AgyLegDeps)`; its callers pass `agyLegDeps(store)`), `src/llm/types.ts` (failed `LlmResult` += `error_kind?: LlmErrorKind`), `src/llm/registry.ts` (`answerWithChain` audits `result.error_kind ?? classifyLlmError(result.error)`)
- Test: `tests/llm/providers/agy-cli.test.ts`, `tests/media/media-ingest.test.ts`, `tests/llm/registry.test.ts`

- Voice keeps `HOUGE_AGY_MODEL` / `resolveAgyVoiceModel` and its invalid-model retry; a null resolution (listing failed) passes `model: null` (no `--model`, agy's default, audited `agy-default`, as today). The leg result maps back to `LlmResult` with `error_kind` set (`ok:false`, `unavailable: true` for `skipped`, `transport`, `auth`). The latch helper is the same `latchAgy` (spec §3.5: one helper for walk and voice). The old JSON-envelope path and `--output-format json` are deleted (orphans of this change). Voice has no `--effort` (display-name model).
- [ ] **Step 1: Failing tests:** replay `voice-ok` → transcript returned; a latched guard → voice falls back as unavailable without spawning; a `run_command` step (synthetic) → killed, latched; the audit row's `error_kind` is `containment` for a breach (not the text-classified kind); `model: null` → argv has no `--model`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(media): voice runs under the houge-media agent`.

### Task 15: Gateway three providers, `--grant`, vault drop script

**Files:**
- Modify: `src/omp/omp-gateway.ts:11`, `src/omp/omp-gateway-health.ts` (`checkGateway` extras), `src/status/houge-status.ts` (show extras), `scripts/omp-gateway-setup.mjs`
- Create: `scripts/omp-vault-drop-provider.mjs`
- Test: `tests/omp/omp-gateway-health.test.ts`, `tests/scripts/omp-gateway-setup.test.ts` (exists? else create), `tests/scripts/omp-vault-drop-provider.test.ts`

- `checkGateway` returns `extra: string[]` (providers listed beyond `GATEWAY_PROVIDERS`); `reason` unchanged for missing; extras never set `reason` (no page, no refusal) but `/status` shows `gateway: extra grant <list>`.
- `--grant` is its own mode (no tool lookup, no plist write, no `.env` read): read `clients.json` (shape `{ "houge": { "tokenSha256": …, "models": […] }, …other clients }`, `omp-gateway-setup.mjs:102`), replace only `houge.models` with the three `<p>/*` patterns, write a same-directory temp file 0600, `renameSync`; every other key value-identical; refuse a missing file or a missing `houge` entry. Then poll `GET <gateway-url>/v1/models` (flag `--gateway-url`, default the code constant `http://127.0.0.1:18766`) with the client token (read from the token file, never printed) every 2 s up to 30 s until no `google-antigravity` model is listed; exit 1 otherwise. `rewriteGrant(path, models)` and `pollGrant(url, token, fetchImpl, clock)` are exported and tested in-process with an injected fetch (a child-process test would reach the real gateway: the suite's fetch guard is in-process only).
- `omp-vault-drop-provider.mjs --provider <p> --backup <dir> --yes [--root <ompRoot>]`: refuses without `--yes`, and without a `--backup` dir holding `agent.db` (final review I5); checks `PRAGMA table_info(auth_credentials)` has `provider` and `disabled_cause` (refuse otherwise); refuses while `launchctl print gui/$UID/com.houge.omp-vault` succeeds or `lsof` shows a holder of `agent.db`; refuses (exit 1, "log out first") when an **enabled** row of `<p>` exists; records per-provider counts; collects the secret column values of the rows it will delete (in memory only); `DELETE FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL` (parameterised); `VACUUM`; `PRAGMA wal_checkpoint(TRUNCATE)`; verifies 0 rows for `<p>` and the other providers' counts unchanged; scans `agent.db*` bytes for those collected **secret values** (reuse `scanForTokenBytes` from `dist/omp/omp-store-check.js`, as `omp-store-purge.mjs` does; the provider name itself is also in `usage_history` and is not a marker); prints counts only. The launchctl/lsof checks are injectable for tests (`HOUGE_DROP_SKIP_SERVICE_CHECK=1` is **test-only**, refused unless `--root` is under `os.tmpdir()`).
- [ ] **Step 1: Failing tests:** extras reported, no reason; `rewriteGrant` atomic and value-preserving, refuses a missing file / entry; `pollGrant` succeeds when Google leaves the listing and fails after 30 s (fake clock); drop script on a temp SQLite with four providers and a `usage_history` row naming google: deletes only the disabled google row, exits 0, leftover scan clean; an enabled google row → exit 1 and nothing deleted; a schema without `disabled_cause` → refuse.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(omp): gateway grant without Google; vault provider drop script`.

### Task 16: ADR tests, ADR amendments, scripts, live gate, docs

**Files:**
- Create: `tests/adr/0032-7.11-google-only-through-agy.test.ts`, `tests/adr/0032-5.1n-agy-discovery.test.ts`, `scripts/live-gate-google-via-agy.mjs`
- Modify: ADR 0032 (rows of spec §4; D7 "to be changed" row → final text), ADRs 0014, 0019, 0027, 0035 (G3 wording), `docs/decisions/README.md` index rows; AGENTS.md invariant line (**Paco's hand**: draft the one-line change in the report, do not edit `AGENTS.md`); scripts of spec §6.4; docs of spec §8; `tasks/todo.md`.
- 7.11 test: no `google-antigravity` in `ROLE_LEGS`, `STATIC_ROLE_LISTS`, `TIERS`, `ALLOWED_PROVIDERS`, `GATEWAY_PROVIDERS`, the setup script's grant constant; a scan of `src/**/*.ts` finds it on no non-comment line; `agy-cli` ineligible for each planner role and refused by `plannerSafe`; `pickProbeModel` never returns `agy-cli`; agent sha256 pins; argv forbidden flags.
- 5.1n test: both Seatbelt profiles deny `~/.gemini`, `~/.agents` and the daemon temp root (read the generated profiles as the existing 5.1 tests do).
- ADR 0032 7.11 text carries one honest line on R3 (review S9): a Gmail thread's text can still reach agy indirectly through Tiny's later prompts (distill), which R3 accepts; 7.11 forbids the direct read only.
- Live gate: first checks `~/.gemini/GEMINI.md` is absent and `checkAgySettings` passes, else exits INCONCLUSIVE naming the file; then lines 1–9 of spec §6.2 exactly, each `pass(n, name, ok, detail)` / `inconclusive(n, …)` as the P4 gate does; PASS only when all nine ran and passed and the window holds zero `google-antigravity` `llm_attempt` rows. Line 9 takes `--gateway-profile` so it can run on the scratch gateway before merge.
- [ ] **Step 1:** ADR tests first (red on any leftover), then amendments and scripts; `npm test` green; `node scripts/live-gate-google-via-agy.mjs --help` runs.
- [ ] **Step 2:** Docs sync is a re-read: grep README, CONTEXT, `docs/reference/*`, `deploy/launchd/README.md` (grant, vault logout runbook with backup, drop script, restore), ROADMAP for `google-antigravity`, `Antigravity`, `antigravity`, `gemini`, `agy`, `four providers`, `HOUGE_AGY_` and fix every claim this branch made false.
- [ ] **Step 3:** Commits, one concern each: `test(adr): 7.11 and 5.1(n)`, `docs(adr): Google only through agy`, `chore(scripts): gates and probes on the new lists`, `feat(gate): live gate google-via-agy`, `docs: sync for google-via-agy`.

### Task 17: Reviews, gates, merge, deploy

- [ ] **Step 1: Final review:** whole-branch review on the most capable non-orchestrator model, handed the spec, this plan and the facts already established (probe files, task 0); then `codex exec -s workspace-write … "run git diff main...google-via-agy; find cross-task integration defects" < /dev/null -o <scratch>/codex-final.md`. Verify every finding first-hand; one fix dispatch; scoped re-review.
- [ ] **Step 2: Precondition check:** `~/.gemini/GEMINI.md` absent (Paco's file: ask, do not delete) — otherwise every agy leg latches `agy_settings_widened` at once. Before the shipping build, run self-test call a ten times by hand (review S1) and record how often the model calls `manage_task` when ordered to use tools; above 1 in 10, reword call a's prompt (a false fail latches voice off).
- [ ] **Step 3: Gates on the branch build** (`HOUGE_ENV_FILE=<main>/.env`): live gate lines 1–8; line 9 and `live-gate-credential-isolation.mjs` against a scratch gateway profile with a three-provider grant (P4 scratch-rig pattern); `live-gate-omp.mjs --smoke`; the amended gates of spec §6.4. Every line shown, INCONCLUSIVE = no PASS.
- [ ] **Step 4: Merge** to `main` (no push), rebuild `dist/`, check `houge.parked` / `houge.kill` / no run in flight, kickstart; verify pid, boot migrations, the first `agy_selftest` row.
- [ ] **Step 5:** Paco: `/models reset reader`, `/models reset vision`; force one roles tick; read the `changeLine` notices.
- [ ] **Step 6:** `node scripts/omp-gateway-setup.mjs --grant`; re-run gate line 9, credential isolation and `live-gate-omp.mjs --smoke` against production.
- [ ] **Step 7: Paco's hand** — vault login removal per `deploy/launchd/README.md` (bootout → backup → logout → drop → bootstrap → verify; the stopped vault keeps the backup a consistent copy, and the drop refuses without `--backup`). Then the 24-hour check (spec §6.3).
- [ ] **Step 8:** `sessions.md`, `tasks/lessons.md`, `tasks/todo.md` state block; commit. Push only on Paco's word.
- **Rollback (spec §7, Tier C):** before Step 7 a revert restores omp's Gemini legs (which Google refuses) and needs the four-provider grant written back by hand (`--grant` has no inverse: edit `houge.models` to the four patterns with the same temp-file-and-rename); after Step 7 the reverted code reports `missing google-antigravity` and pages.

## Plan review log (rev 1 → 2)

spec-review-senior on Fable 5.2 (not the orchestrator, Opus 5.5; not codex), against the live checkout, recorded probes and
the omp bundle; read-only. Blockers re-checked first-hand by the orchestrator. Every finding taken; none rejected.

| Finding | Taken as |
|---|---|
| B1 grow review and the diff reviewer call `spawnOneShot` directly; the agy leg would never run there | `agy` required on `OneShotDeps`; both call sites in Task 8; source-scan test |
| B2 `/agy clear` cannot run inside the sync `intake`; parser/type/adapter files missing; docs parity | Task 13 rewritten: tracked async clear, stop signal, idempotence, three trigger files, README in the same commit |
| B3 a failing daily self-test reruns every poll; row/latch had three owners | `runAgySelfTest` sole owner, writes a row on every outcome; tick throttles on either |
| B4 no stop signal or timeout; inline in a leg past its deadline | `AGY_SELFTEST_CALL_MS`, signal through; `ensure` refuses with too little time left; detached daily job in shutdown set |
| B5 agy's own errors would latch as breaches; outcome depended on a kill race | judge: a no-tool error `result` is terminal, not a breach; `errorText`; new fixtures 6–10 with exit codes |
| B6 the photo leg was never told which file to read | `mediaReadLine` moved to `agy-agents.ts`, appended by `runAgyLeg` |
| W1 missing agy was a silent skip | `"unavailable"` → audited `transport`; `agy_unavailable` incident (plan ruling: `llm_leg_failing` is a sweep kind) |
| W2 self-test and clear skipped the settings check | settings checked first in `runAgySelfTest` |
| W3 `manage_task` count had no field | `LlmAttempt.manage_task`, sink in `run-store.ts` |
| W4 voice: structured kind, null model, stderr auth, store | `LlmResult.error_kind`, `model: null`, stderr markers, `voiceChain(env, agy)` |
| W5 Task 12 test could not fail | worker `agyDeps` seam; both halves asserted; `http_fetch` |
| W6 audit-coverage scan; unaudited self-test calls | Task 8 updates the scan; self-test calls audited as `probe` |
| W7 docs parity red from Task 3 | config row in Task 3, README in Task 13 |
| W8 `clients.json` names; `--grant` test reaching the real gateway | `tokenSha256`, `houge.models`; own mode; in-process tests with injected fetch |
| W9 drop-script byte scan would hit `usage_history` | scan for the deleted secret values; schema check |
| W10 fixtures unusable and not public-clean | re-recorded with Houge agents, synthetic ids, hygiene test, recorded under the temp root |
| W11 `brain/` snapshot racy against the live daemon | stub binary + marker instead |
| W12 self-test c weaker than spec | "and"; `exercised` on the row |
| W13 `GEMINI.md` check after the gates needing it | moved before; gate checks it first |
| W14 no `tests/adr` role-invariants file | created in Task 9 |
| W15 catalog incident text named omp only | subject rule for `agy-cli` |
| W16 version read env/cwd; bare binary name | allowlisted env, temp cwd, `resolveAgyBinary` |
| W17 pin guard wrote a misleading audit row | no row |
| W18 settings check failed open on three inputs | only `ENOENT` is absent; wrong types `unreadable`; `lstat` |
| W19 self-test latched under subject `selftest` | the failing call's agent |
| W20 three walk result shapes undefined | result-shape table, one test per row |
| S1 image size; `manage_task` rate | 64×32 probed PNG; ten-run check in Task 17 |
| S2 conversation id before judging `init` | Task 4 |
| S3 bare id with no `--effort` unrecorded | fixture 9 |
| S4 `retryFailedRead` on agy-only failure | yes, stated in Task 10 |
| S5 rollback paragraph | Task 17 |
| S6 global `~/.agents` shadowing | `checkAgySettings` refuses a global `houge-*.md` |
| S7 test file name; helpers; abort listener; media path rewrite | Tasks 2, 6, 8 |
| S8 flap damping mutes a re-latch | `/agy` reply says so |
| S9 Gmail text can reach agy through Tiny | one line in the 7.11 amendment (R3) |
