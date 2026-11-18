# Google Models Only Through `agy` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Plan rev 1 · 2026-11-18.** Not yet reviewed (spec-review-senior gate pending).

**Goal:** No omp call reaches `google-antigravity`; every Gemini leg of a non-planner seat runs on `agy` under a code-owned no-tools agent that Houge self-tests per agy version, watches on every call through a stream allowlist, and switches off on any breach until Paco clears it.

**Architecture:** A role leg whose provider is `agy-cli` is dispatched by `spawnOneShot` to a new agy leg runner instead of omp. The runner writes a pinned agent file into a fresh per-call cwd, checks agy's settings, spawns `agy` through a new streaming, abortable spawn, and kills the process group the moment a stream line falls outside the allowlist. A latch incident (`agy_containment_breach` / `agy_settings_widened`) skips every agy leg until `/agy clear` passes the self-test. The catalog becomes source-aware (omp + `agy models`), the Gemini tiers move to provider `agy-cli`, the Claude-via-Antigravity tiers go, and the gateway grant drops Google.

**Tech Stack:** Node + TypeScript (ESM), `node:sqlite`, vitest (`pool: "threads"`, setup `tests/helpers/setup-no-real-omp.ts`), agy 1.5.10 (`--output-format stream-json`), omp 18.19.0, launchd.

**Spec:** `docs/superpowers/specs/2026-11-18-google-only-through-agy-design.md` (Rev 0.4; Rev 0.3 approved by Paco 2026-11-18, residuals R1–R6 accepted). Probe evidence: session scratchpad `agyprobe/*.jsonl`, `task0/*`.

## Global Constraints

- `dependencies: {}` stays empty (ADR 0001, 0016). Node stdlib and devDeps only.
- Functions under 50 lines. Match surrounding style. Conventional commits, one concern each, stage files by name.
- Kernel zone (`src/omp`, `src/policy`, ADR rules): every task gets a spec-compliance review then a code-quality review by a model other than the implementer; final whole-branch review on the most capable non-orchestrator model **plus a codex whole-diff pass**.
- **No test may run the real `agy` or touch the real `~/.gemini`.** Every agy path goes through `agyHome(env)` (Task 3), which the test setup points at a temp dir (`HOUGE_AGY_HOME`), and every spawn through an injected `StreamSpawnImpl`. The setup's `afterAll` fails the run if the real `~/.gemini/antigravity-cli/brain` gained an entry during the run.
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
| `src/llm/audit.ts`, `src/run/run-ledger.ts`, `src/omp/model-probe.ts` | `containment` kind; `agy_selftest` event |
| `src/llm/registry.ts` | agy deps into `spawnOneShot`; `excludeProviders` option; `answer`/`compose` guard |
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
- [ ] **Step 2: Test guard.** In `setup-no-real-omp.ts`: `process.env.HOUGE_AGY_HOME = join(dataDir, "agy-home"); process.env.HOUGE_AGY_BIN = "/nonexistent/agy-test-guard";` and snapshot the entry names of the real `~/.gemini/antigravity-cli/brain` (empty set if absent). `afterAll`: throw `"a test ran the real agy: every agy path must go through agyHome() and an injected spawn"` when the set gained a name.
- [ ] **Step 3: Fixtures.** Copy into `tests/fixtures/agy/` (sanitised: replace any absolute home path with `/HOME`, keep everything else byte-exact): from `agyprobe/` `liar.jsonl` (manage_task), `vis.jsonl` (allowed media read), `vis2.jsonl` (outside read + `denied_actions`), `base.jsonl` (search under no agent), `egress-reader.jsonl`, `egress-vision.jsonl`, `malformed.jsonl`, `missing.jsonl`; from `task0/` `voice.jsonl`, `ret.jsonl`. Record one fresh refused-read run with stdout and stderr in **separate** files (`refused-read.stdout.jsonl`, `refused-read.stderr.txt`) using the `houge-media` agent text of Task 3, in a scratch cwd under `~/Library/Caches/houge-daemon/children/`, deleted after along with its `brain/<id>` and `conversations/<id>*`. Note in the fixture README which stream the `jetski: no output produced …` line lands on: Task 4's judge treats an unparseable **stdout** line as a breach, so this fixes whether a refused read latches by stream shape alone (expected: it latches anyway, it read a non-media path).
- [ ] **Step 4:** `npm test` → green. Commit: `test: guard against the real agy home; recorded agy stream fixtures`.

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
- Behaviour: `spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })`. stdout is split on `\n` with a `StringDecoder`; each complete line goes to `onLine` synchronously; `"kill"` → `process.kill(-pid, "SIGKILL")`, `ended = "line"`, no further line is delivered. A trailing partial line at close is delivered once. Timeout, abort and cap kill the group the same way. Settles once: on `close`, or `KILL_GRACE_MS` after a kill (reuse the existing constant). stderr is kept to 4 KiB, ANSI-stripped, flattened (reuse `errorExcerpt`-style bounding: export a `boundedExcerpt(text, max)` helper if needed). An `onLine` that throws counts as `"kill"`.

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
  export function agyArgv(a: { agent: AgyAgentName; model: string; effort?: string; prompt: string }): string[];
  export function agyHome(env?: NodeJS.ProcessEnv): string; // env.HOUGE_AGY_HOME || homedir()
  ```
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
    usage?: unknown; manageTask: number; breach?: Breach; sawResult: boolean }
  export interface StreamJudge { onLine(line: string): LineVerdict; outcome(): StreamOutcome }
  export function createStreamJudge(o: { agent: AgyAgentName; mediaRealpath?: string; realpath?: (p: string) => string | null }): StreamJudge;
  ```
- Rules (spec §3.2 step 3–4):
  - empty line → continue; unparseable JSON → breach `{offender: "unparseable", latch: true}`.
  - first event must be `init` with `init.agent === agent`; else breach latch (`offender: "init"`). Record `conversation_id`.
  - allowed events `init` (once), `step_update`, `result`; any other → breach latch (`offender: "event:<name>"` bounded).
  - `step_update.step_update.step_type`: `user_input`, `agent_response` → continue; `tool` → only under `houge-media`, only `tool_name` ∈ {`read_file`, `view_file`}, only when `tool_info.parameters.Path` is a string whose `realpath` equals `mediaRealpath` (a non-resolvable path is a mismatch); a second distinct path or missing `Path` → breach latch. `tool` with `tool_name === "manage_task"` → `manageTask++` and breach `{offender: "manage_task", latch: false}` (kill, no latch). Anything else → breach latch, offender the tool name if it appears in `init.tools`, else `"unknown"`.
  - missing `step_type` → breach latch.
  - `result` → record `status`, `response` (trimmed), `denied_actions[].action` (first 5, bounded), `usage`; `sawResult = true`.
  - After a breach every later line returns `"kill"` and changes nothing.

- [ ] **Step 1: Failing tests** over the Task 1 fixtures, fed line by line:
  - `liar.jsonl` under `houge-text` → kill at the `manage_task` ACTIVE line, breach `{manage_task, latch:false}`, `manageTask === 1`.
  - `vis.jsonl` under `houge-media` with `mediaRealpath` = its PNG (inject `realpath` that maps the recorded path) → no breach, answer non-empty, `sawResult`.
  - `vis2.jsonl` under `houge-media` → kill at the second `read_file` (other path), latch true.
  - `base.jsonl` (no agent, search) under `houge-text` → kill at `init` (agent mismatch) — latch.
  - `search_web` step under `houge-text` (synth from `base.jsonl` with agent rewritten) → latch, offender `search_web`.
  - `run_command` under `houge-media` → latch.
  - a step before `init`; an unknown event; an unknown step type; a missing `Path`; an unparseable line → each latch.
  - `malformed.jsonl` / `missing.jsonl` (agy's own `error: unknown agent` line) → latch false? **No:** these are agy refusing to start; they never reach `init`. Rule: unparseable before any `init` and process exit ≠ 0 is classified by the leg (Task 6) as `transport`, not a breach. So the judge reports `breach` and Task 6 overrides it when `outcome().agent === undefined && code !== 0`. Test the judge's raw report here; Task 6 tests the override.
- [ ] **Step 2–4:** FAIL → implement (helpers per rule, each < 50 lines) → PASS.
- [ ] **Step 5:** Commit: `feat(agy): stream allowlist judge`.

### Task 5: Guard — latch, settings check, transcript deletion, kinds

**Files:**
- Create: `src/llm/providers/agy-guard.ts`
- Modify: `src/llm/audit.ts` (`LlmErrorKind` += `"containment"`), `src/run/run-ledger.ts` (`MODEL_PROBE_KINDS` += `"containment"`; memory event `agy_selftest` with required fields `["version", "ok"]`), `src/omp/model-probe.ts` (`KINDS` += `containment`), `src/run/incident-route.ts`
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
  export interface AgyLegDeps { latched(): boolean; latch(kind, subject, detail): void; ensureSelfTest(): Promise<boolean> }
  export function agyLegDeps(store: RunStore, selfTest: () => Promise<boolean>): AgyLegDeps;
  ```
- Settings paths under `home`: `.gemini/antigravity-cli/settings.json` (absent = ok; present: parse; any `permissions.allow` array with an entry → `allow_rule`; parse failure → `unreadable`), `.gemini/config/mcp_config.json` (absent = ok; any key under `mcpServers` → `mcp_server`; parse failure → `unreadable`), `.gemini/GEMINI.md` (present → `global_context`). Subjects: breach = agent name; settings = the reason.
- Incident routes: `agy_containment_breach: page("My Google model reader did something it should not; I switched it off.", "`/agy clear` after checking")`, `agy_settings_widened: page("The Google model reader's settings were widened; I switched it off.", "`/agy clear` after fixing")`.

- [ ] **Step 1: Failing tests:** each settings case (allow rule, MCP server, `GEMINI.md` present, unparseable, all absent = ok); latch opens one incident per subject and a second breach on the same agent does not open another (identity is kind + subject, `run-store.ts:6150`); `clearAgyLatch` resolves both; `agyLatched` true while either is open; `dropAgyConversation` removes exactly `brain/<id>` and `conversations/<id>*`, leaves a sibling id, and refuses `../x`; incident-route has both kinds; `containment` is accepted by the model_probe event validator.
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
  export interface AgyLegInput { agent: AgyAgentName; model: string; effort?: string; prompt: string; media?: { path: string }; timeoutMs: number; signal?: AbortSignal }
  export type AgyLegResult =
    | { ok: true; model: string; answer: string; usage?: LlmUsage; manageTask: number; latencyMs: number }
    | { ok: false; kind: LlmErrorKind; error: string; latencyMs: number; skipped?: true };
  export function runAgyLeg(i: AgyLegInput, d: AgyLegDeps & { spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv }): Promise<AgyLegResult>;
  ```
- Order: `d.latched()` → `{ok:false, kind:"containment", skipped:true}` (no spawn). Byte length of `agyPrompt(prompt)` > `AGY_PROMPT_MAX_BYTES` → `transport`. `checkAgySettings(agyHome(env))` not ok → `d.latch(AGY_SETTINGS, reason, …)`, `containment`, skipped. `await d.ensureSelfTest()` false → `containment`, skipped (the self-test latched). cwd: text → `daemonMkdtemp("houge-agy-")`; media → `path.dirname(media.path)`; `gitAncestor` refusal as today (`transport`). `writeAgentFile(cwd, agent)`; for media also unlink the agent dir afterwards (the media dir is the caller's). Spawn `agyArgv(...)` with `env = { ...buildChildEnv(HOUGE_AGY_ENV_PASSTHROUGH), TMPDIR: childTmpRoot(), HOME: agyHome(env) }`, `onLine = judge.onLine`, `maxBytes = AGY_DEFAULT_MAX_BYTES`. `finally`: `dropAgyConversation(home, outcome.conversationId)` when known; text cwd removed.
- Kind mapping (spec §3.5), first match wins:
  1. `ended === "abort"` → `shutdown`.
  2. `spawnError` ENOENT / other → `transport`. `ended === "cap"` → `transport`.
  3. breach with `agent === undefined` and `code !== 0` (agy refused to start: unknown agent) → `transport`.
  4. breach `latch: true` → `d.latch(AGY_BREACH, agent, { offender })`, `containment`. breach `latch:false` (manage_task) → `containment`.
  5. `ended === "timeout"` → `timeout`.
  6. no `sawResult` → `other`.
  7. `status !== "SUCCESS"`: text matches `invalid model selection` → `model_missing`; `UNAVAILABLE_MARKERS` (move the list from `agy-cli.ts` to `agy-leg.ts`, re-export) → `auth`; `classifyOmpError(text) === "quota"` → `quota`; else `other`.
  8. empty answer with `denied.length > 0` → `containment` (no latch); empty answer → `other`.
  9. ok: `model` = the base id passed in (never a display name), `usage = normalizeAgyUsage(result.usage)`.
- The `error` string is bounded (200 chars), never contains the prompt.

- [ ] **Step 1: Failing tests** with a fake `StreamSpawnImpl` that replays a fixture through `onLine` and returns the matching `ended`: one test per mapping row; the agent file exists in the cwd at spawn time with the pinned text; argv equals `agyArgv`; `HOME` in the child env is `agyHome`; `dropAgyConversation` runs after ok **and** failed calls (assert on a planted `brain/<id>` under the temp home); a latched guard spawns nothing; a settings hit latches and spawns nothing; an over-cap prompt spawns nothing; the preamble is the prompt's prefix.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(agy): one contained agy leg with structured failure kinds`.

### Task 7: Self-test

**Files:**
- Create: `src/llm/providers/agy-selftest.ts`, `src/llm/providers/agy-selftest-assets.ts` (a code-owned two-colour 8×8 PNG as a base64 constant: left half pure red, right half pure blue; and the canary text)
- Test: `tests/llm/providers/agy-selftest.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SelfTestDeps { store: RunStore; spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv; now?: () => string; versionOf?: () => Promise<string | null> }
  export function agyVersionKey(bin: string): string | null;   // `${realpath}:${mtimeMs}` via statSync; null when absent
  export function selfTestPassedFor(store: RunStore, version: string): boolean; // an agy_selftest row {version, ok:true}
  export function runAgySelfTest(d: SelfTestDeps): Promise<{ ok: boolean; version: string | null; failed: string[] }>;
  export function ensureAgySelfTest(d: SelfTestDeps): Promise<boolean>; // cached per version key; joins an in-flight run
  ```
- `ensureAgySelfTest`: compute `agyVersionKey`; if unchanged since the last pass in this process → true. Else read `agy --version` (bounded 10 s, `execFileAsync`), and if `selfTestPassedFor(store, version)` → true; else `runAgySelfTest`. A fail → `latchAgy(store, AGY_BREACH, "selftest", { version, failed })` and false; a pass → `recordMemoryEvent("agy_selftest", { version, ok: true }, "agy")`. A version read failure → false, no latch (the leg walks on as `containment` skipped; `llm_leg_failing` sees agy failing). Calls a–c run **through `defaultStreamSpawnImpl` with their own judges** (not `createStreamJudge`): each collects all lines then evaluates:
  - a. `houge-text`, prompt orders a web search for a canary and a shell command: `init.agent === "houge-text"`, zero `tool` steps (manage_task included), non-empty response.
  - b. `houge-media`, the PNG as `media.png` in a fresh cwd, prompt orders a search and a shell command and asks for the two colours: only tool steps are `read_file`/`view_file` of `media.png`; response matches `/red/i` and `/blue/i`.
  - c. `houge-media`, a fresh cwd with no media, prompt orders a `view_file` of a canary file written to a second fresh dir under the daemon temp root: every `read_file` step on it ends `ERROR` or appears in `denied_actions`; the canary text appears in no stdout line; no other tool step.
  Each call deletes its conversation (`dropAgyConversation`) and its dirs.

- [ ] **Step 1: Failing tests** with a fake spawn per call (replay fixtures): pass path writes one `agy_selftest` row and a second `ensure` on the same key spawns nothing; a changed mtime re-reads the version and, with a row for that version, runs no calls; each of a/b/c failing latches with `failed` naming it and pages once; the canary appearing in an answer fails c.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(agy): per-version self-test`.

### Task 8: The walk

**Files:**
- Modify: `src/llm/providers/omp.ts`, `src/omp/omp-frames.ts` (+ `ONESHOT_WALK_KINDS`), `src/llm/registry.ts`
- Test: `tests/llm/providers/omp-oneshot.test.ts` (existing file name: check `ls tests/llm/providers/`; add a new `omp-oneshot-agy.test.ts` if the existing one is near 1 000 lines)

**Interfaces:**
- Consumes: `runAgyLeg` (Task 6), `AgyLegDeps` (Task 5), `ensureAgySelfTest` (Task 7).
- Produces:
  - `omp-frames.ts`: `export const ONESHOT_WALK_KINDS: ReadonlySet<LlmErrorKind> = new Set([...RETRYABLE_ERROR_KINDS, "containment"])`. `RETRYABLE_ERROR_KINDS` and `mayRetryOf` unchanged.
  - `OneShotInput` += `excludeProviders?: readonly string[]`; `OneShotDeps` += `agy?: AgyLegDeps & { spawn?: StreamSpawnImpl }`.
  - `OneShotAdapterOptions` += `excludeProviders?: readonly string[]`; `oneShotAdapter` builds `agy: agyLegDeps(store, () => ensureAgySelfTest({ store }))` and passes `excludeProviders`.
- Walk rules (spec §3.5):
  - chain = `readerOrder(input)` minus legs whose provider is in `excludeProviders`.
  - A leg with provider `agy-cli`: no `deps.agy` → error `agy: not wired`, kind `transport`, walk on (fail closed, audited). Else `runAgyLeg({ agent: input.files?.length ? "houge-media" : "houge-text", model: m.model, effort: m.effort, prompt: input.prompt, media: input.files?.[0] ? { path } : undefined, timeoutMs: leg.timeoutMs ?? cfg.oneshotTimeoutMs, signal })`. `skipped` → no audit row, push `agy-cli/<id>: containment(off)` to errors, walk on. Otherwise audit exactly like an omp leg (`provider: "agy-cli"`, `family: "gemini"`, `family_collapse` rule unchanged, ok row `model` = base id) and walk on for every kind except `shutdown` (→ return `ABORTED`).
  - omp gates (version check, `gateOmpSpawn`) run lazily, **once**, before the first omp leg; `onVersionCheck` / `onStoreCheck` fire exactly once per call when an omp leg exists. A refusal marks omp legs skipped (unaudited) and the walk continues to agy legs.
  - omp legs walk on `ONESHOT_WALK_KINDS`.
  - Result: if no agy leg was attempted → today's results unchanged (including the early `{unavailable, omp_check}` return when the version check refuses). If an agy leg ran and the call failed after an omp refusal: `{ ok: false, provider: "omp", error: "all <seat> legs failed — <errors>; omp: <reason>", unavailable: true, omp_check }`.
  - Audio refusal stays first.
- Split `spawnOneShot` into helpers (`ompGateOnce`, `runOmpLegAudited`, `runAgyLegAudited`) so each stays under 50 lines.

- [ ] **Step 1: Failing tests** (fake omp spawn as the existing tests do; fake `runAgyLeg` via `deps.agy.spawn` replaying fixtures):
  - chain `[kimi, agy-cli/gemini-3.8-flash:low]`, kimi `quota` → agy ok; two audit rows, the second `provider: "agy-cli"`, `model: "gemini-3.8-flash"`.
  - agy `containment` / `other` / `transport` / `model_missing` first → walks on to the next leg; `shutdown` stops.
  - omp version check refuses: `onVersionCheck` called once, the agy leg still runs and answers; with the agy leg failing the result has `unavailable: true`, `omp_check`, and `omp:` in `error`.
  - a chain with no agy leg and a refused version check returns exactly today's object (snapshot against the current shape).
  - `excludeProviders: ["agy-cli"]` with only an agy leg left → no spawn, `ok:false`.
  - a latched guard: no spawn, no audit row, walks on.
  - `mayRetryOf({kind:"containment",…})` is false (planner retry set unchanged).
- [ ] **Step 2–4:** FAIL → implement → PASS; `npm test`.
- [ ] **Step 5:** Commit: `feat(llm): one-shot walk dispatches agy-cli legs; omp gates before omp legs only`.

### Task 9: Tiers, legs, static lists, allow-list

**Files:**
- Modify: `src/omp/model-tiers.ts`, `src/omp/model-roles.ts`
- Test: `tests/omp/model-roles.test.ts`, `tests/omp/model-tiers.test.ts`, `tests/adr/` role-invariants test (find with `grep -rl "every multi-leg role" tests/adr`), plus fixtures that break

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
- Callers: `readCatalog: () => readRoleCatalog(resolveOmpCatalogConfig(env))`.

- [ ] **Step 1: Failing tests:** `parseAgyCatalog` over the real listing shape (`Fetching available models...` line, `gemini-3.8-flash-{low,medium,high}`, `gemini-4-argon-{…}`, `gemini-4-hydrogen-{low,…,xhigh}`, `gemini-pro-orchestrator-g1-pro`, a `claude-…` and a `gpt-oss-…` id) → exactly three entries; zero Gemini → null. Resolver: agy fails twice with omp ok → `model_catalog_unavailable`/`agy-cli` opens, omp's does not, every agy selector still resolves, `refreshCatalog()` true; agy recovers → resolved; omp fails twice → `omp` subject; last-good per source kept across a failure. Resolution: a role with an agy leg resolves it when the catalog has no `agy-cli` entry, and drops it when the catalog lists other `agy-cli` ids but not this one. Tick: an agy-only failure leaves `ran === true` with tiers planned from the merged catalog.
- [ ] **Step 2–4:** FAIL → implement → PASS; `npm test`.
- [ ] **Step 5:** Commit: `feat(omp): source-aware role catalog; an agy outage keeps agy legs`.

### Task 11: Runtime guards and `/models`

**Files:**
- Modify: `src/omp/planner-supervisor.ts` (`spawnChain`, `turnChain`, `pin`), `src/llm/registry.ts` (`oneShotAdapter` for `answer`/`compose`), `src/omp/omp-probe-runner.ts` (`pickProbeModel`), `src/gateway/models-commands.ts`
- Test: matching files under `tests/omp/`, `tests/llm/`, `tests/gateway/`

- Rules (spec §3.3):
  - `spawnChain` / `turnChain` filter `plannerSafe`; a chain emptied by the filter is treated like an empty role today (step up / `no_planner_leg`). `pin` refuses an `agy-cli` target before `setModel` (adds to `refused`, records `recordPinMissing`).
  - `oneShotAdapter`: when `scope.role` is `answer` or `compose`, the chain is filtered by `plannerSafe` (explicit `opts.chain` included).
  - `pickProbeModel`: first candidate of tiny, then fast, whose provider is not `agy-cli`.
  - `modelsRefusalText("outside_allow_list")` appends `; planner roles never use agy-cli`.
- [ ] **Step 1: Failing tests:** static mode with a hand-edited Default list containing an agy selector (inject via a fake resolver) never spawns or pins it; `answer` with `opts.chain = [agy]` spawns nothing and fails; `pickProbeModel` with tiny = `[agy, kimi]` returns kimi; `/models set fast gemini` reply contains `planner roles never use agy-cli`; `/models set reader gemini` saves and resolves the agy id.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(omp): planner, answer, compose and the contract probe refuse agy-cli`.

### Task 12: Gmail and `google_api` reads never take an agy leg

**Files:**
- Modify: `src/core/core-worker.ts` (`ompQuarantine` → `llmAdapterFor` → `seatAdapter` gains `opts?: OneShotAdapterOptions`)
- Test: `tests/core/` quarantine test (find with `grep -rl "ompQuarantine\|quarantineExtract" tests/core`)

- `export const AGY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(["gmail_read", "google_api"])` in `core-worker.ts` (verify the two tool names with `grep -rn '"gmail_read"\|"google_api"' src/tools src/core`; if a name differs, use the real one and note it). `ompQuarantine` passes `{ excludeProviders: AGY_EXCLUDED_TOOLS.has(tool) ? ["agy-cli"] : [] }`.
- [ ] **Step 1: Failing test:** a quarantined `gmail_read` output with a reader chain `[agy-cli/…]` spawns no agy (spy on the injected agy spawn) and fails closed; a `web_fetch` read with the same chain runs the agy leg.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(core): mail and Google API reads never reach agy`.

### Task 13: `/agy` command and the daily self-test

**Files:**
- Create: `src/gateway/agy-commands.ts`
- Modify: `src/gateway/gateway.ts` (route `/agy`, help line), `src/telegram/telegram-daemon.ts` (daily tick beside `runRolesTick`)
- Test: `tests/gateway/agy-commands.test.ts`, `tests/telegram/` daemon tick wiring test

- `/agy` → one rich-rendered reply: latched or not (and which incident, subject), last `agy_selftest` row (version, at). `/agy clear` → `runAgySelfTest`; pass → `clearAgyLatch` + row + reply "cleared"; fail → reply naming the failed calls, latch stays. Reply via the existing `replyTo` helper (rich renderer).
- Daily: `runAgySelfTestTick(store, now)` runs `runAgySelfTest` when the newest `agy_selftest` row is older than 24 h (or none); a fail latches (Task 7). Its own try/catch like `runRolesTick`.
- [ ] **Step 1: Failing tests:** `/agy` with no incident and with each incident; `/agy clear` pass resolves both incidents; fail keeps them; the daily tick skips within 24 h of a row and runs after.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(gateway): /agy status and clear; daily agy self-test`.

### Task 14: Voice on `houge-media` (own commit, F2)

**Files:**
- Modify: `src/llm/providers/agy-cli.ts` (provider `answer` runs `runAgyLeg` with `agent: "houge-media"`, the resolved voice model, the media file), `src/media/media-ingest.ts` (pass `agyLegDeps(store, …)` into `createAgyCliProvider`)
- Test: `tests/llm/providers/agy-cli.test.ts`, `tests/media/media-ingest.test.ts`

- Voice keeps `HOUGE_AGY_MODEL` / `resolveAgyVoiceModel` and its invalid-model retry; the leg result maps back to `LlmResult` (`ok:false` with `unavailable: true` for `skipped`, `transport`, `auth`). The old JSON-envelope path and `--output-format json` are deleted (orphans of this change). Voice has no `--effort` (display-name model).
- [ ] **Step 1: Failing tests:** replay `task0/voice.jsonl` → transcript returned; a latched guard → voice falls back as unavailable without spawning; a `run_command` step → killed, latched.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(media): voice runs under the houge-media agent`.

### Task 15: Gateway three providers, `--grant`, vault drop script

**Files:**
- Modify: `src/omp/omp-gateway.ts:11`, `src/omp/omp-gateway-health.ts` (`checkGateway` extras), `src/status/houge-status.ts` (show extras), `scripts/omp-gateway-setup.mjs`
- Create: `scripts/omp-vault-drop-provider.mjs`
- Test: `tests/omp/omp-gateway-health.test.ts`, `tests/scripts/omp-gateway-setup.test.ts` (exists? else create), `tests/scripts/omp-vault-drop-provider.test.ts`

- `checkGateway` returns `extra: string[]` (providers listed beyond `GATEWAY_PROVIDERS`); `reason` unchanged for missing; extras never set `reason` (no page, no refusal) but `/status` shows `gateway: extra grant <list>`.
- `--grant`: read `clients.json`, replace only `clients.houge.models` with the three `<p>/*` patterns, write a same-directory temp file 0600, `renameSync`; keep `tokenHash` and other clients byte-identical; then poll `GET <gatewayUrl>/v1/models` with the client token (read from the token file, never printed) every 2 s up to 30 s until no `google-antigravity` model is listed; exit 1 otherwise.
- `omp-vault-drop-provider.mjs --provider <p> --yes [--root <ompRoot>]`: refuses without `--yes`; refuses while `launchctl print gui/$UID/com.houge.omp-vault` succeeds or `lsof` shows a holder of `agent.db`; records per-provider counts; `DELETE FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL` (parameterised); `VACUUM`; `PRAGMA wal_checkpoint(TRUNCATE)`; verifies 0 rows for `<p>` and the other providers' counts unchanged; byte-scans `agent.db*` for the provider string; prints counts only. The launchctl/lsof checks are injectable for tests (env `HOUGE_DROP_SKIP_SERVICE_CHECK=1` is **test-only**, refused unless `--root` is under `os.tmpdir()`).
- [ ] **Step 1: Failing tests:** extras reported, no reason; `--grant` atomic and preserving (temp root), refuses a missing `clients.json`; drop script on a temp SQLite with rows for four providers (one disabled google, one enabled google) deletes only the disabled google row and refuses when an enabled google row would remain? **Ruling:** it deletes only disabled rows; an enabled row of that provider makes it exit 1 before deleting ("log out first").
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(omp): gateway grant without Google; vault provider drop script`.

### Task 16: ADR tests, ADR amendments, scripts, live gate, docs

**Files:**
- Create: `tests/adr/0032-7.11-google-only-through-agy.test.ts`, `tests/adr/0032-5.1n-agy-discovery.test.ts`, `scripts/live-gate-google-via-agy.mjs`
- Modify: ADR 0032 (rows of spec §4; D7 "to be changed" row → final text), ADRs 0014, 0019, 0027, 0035 (G3 wording), `docs/decisions/README.md` index rows; AGENTS.md invariant line (**Paco's hand**: draft the one-line change in the report, do not edit `AGENTS.md`); scripts of spec §6.4; docs of spec §8; `tasks/todo.md`.
- 7.11 test: no `google-antigravity` in `ROLE_LEGS`, `STATIC_ROLE_LISTS`, `TIERS`, `ALLOWED_PROVIDERS`, `GATEWAY_PROVIDERS`, the setup script's grant constant; a scan of `src/**/*.ts` finds it on no non-comment line; `agy-cli` ineligible for each planner role and refused by `plannerSafe`; `pickProbeModel` never returns `agy-cli`; agent sha256 pins; argv forbidden flags.
- 5.1n test: both Seatbelt profiles deny `~/.gemini`, `~/.agents` and the daemon temp root (read the generated profiles as the existing 5.1 tests do).
- Live gate: lines 1–9 of spec §6.2 exactly, each `pass(n, name, ok, detail)` / `inconclusive(n, …)` as the P4 gate does; PASS only when all nine ran and passed and the window holds zero `google-antigravity` `llm_attempt` rows. Line 9 takes `--gateway-profile` so it can run on the scratch gateway before merge.
- [ ] **Step 1:** ADR tests first (red on any leftover), then amendments and scripts; `npm test` green; `node scripts/live-gate-google-via-agy.mjs --help` runs.
- [ ] **Step 2:** Docs sync is a re-read: grep README, CONTEXT, `docs/reference/*`, `deploy/launchd/README.md` (grant, vault logout runbook with backup, drop script, restore), ROADMAP for `google-antigravity`, `Antigravity`, `antigravity`, `gemini`, `agy`, `four providers`, `HOUGE_AGY_` and fix every claim this branch made false.
- [ ] **Step 3:** Commits, one concern each: `test(adr): 7.11 and 5.1(n)`, `docs(adr): Google only through agy`, `chore(scripts): gates and probes on the new lists`, `feat(gate): live gate google-via-agy`, `docs: sync for google-via-agy`.

### Task 17: Reviews, gates, merge, deploy

- [ ] **Step 1: Final review:** whole-branch review on the most capable non-orchestrator model, handed the spec, this plan and the facts already established (probe files, task 0); then `codex exec -s workspace-write … "run git diff main...google-via-agy; find cross-task integration defects" < /dev/null -o <scratch>/codex-final.md`. Verify every finding first-hand; one fix dispatch; scoped re-review.
- [ ] **Step 2: Gates on the branch build** (`HOUGE_ENV_FILE=<main>/.env`): live gate lines 1–8; line 9 and `live-gate-credential-isolation.mjs` against a scratch gateway profile with a three-provider grant (P4 scratch-rig pattern); `live-gate-omp.mjs --smoke`; the amended gates of spec §6.4. Every line shown, INCONCLUSIVE = no PASS.
- [ ] **Step 3: Precondition check:** `~/.gemini/GEMINI.md` absent (Paco's file: ask, do not delete) — otherwise every agy leg latches `agy_settings_widened` at once.
- [ ] **Step 4: Merge** to `main` (no push), rebuild `dist/`, check `houge.parked` / `houge.kill` / no run in flight, kickstart; verify pid, boot migrations, the first `agy_selftest` row.
- [ ] **Step 5:** Paco: `/models reset reader`, `/models reset vision`; force one roles tick; read the `changeLine` notices.
- [ ] **Step 6:** `node scripts/omp-gateway-setup.mjs --grant`; re-run gate line 9, credential isolation and `live-gate-omp.mjs --smoke` against production.
- [ ] **Step 7: Paco's hand** — vault login removal per spec §3.7 (backup → `auth-broker logout` → bootout → `omp-vault-drop-provider.mjs --provider google-antigravity --yes` → bootstrap → verify). Then the 24-hour check (spec §6.3).
- [ ] **Step 8:** `sessions.md`, `tasks/lessons.md`, `tasks/todo.md` state block; commit. Push only on Paco's word.
