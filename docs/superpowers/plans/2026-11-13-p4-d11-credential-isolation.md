# P4 (D11) Credential Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Plan rev 3 · 2026-11-13.** Rev 1 was reviewed by spec-review-senior (Fable 5.2: 3 BLOCKER, 8 WARNING, 3 SUGGESTION); rev 2 was
re-checked by the same model (same-model re-review: rev-1 blockers closed; 1 new BLOCKER, 7 WARNING). Every finding was checked
first-hand and taken (logs at the end).

**Goal:** Every omp process Houge starts reaches the four model providers only through an omp auth gateway with one scoped token, the planner's omp profile holds no login, and the planner can write no file in that profile except omp's measured state.

**Architecture:** A vault (`omp auth-broker`, profile `houge-vault`) holds the logins; a gateway (`omp auth-gateway`, profile `houge-gateway`) makes the model calls; the daemon writes a `models.yml` into the `houge` profile that routes the four providers to the gateway (`transport: pi-native`), and injects the gateway client token, read at spawn time from a 0600 file in the gateway's profile dir, into every omp child. `planner.sb` denies all of `~/.omp`, read-allows the planner's own profile, and write-allows only a measured list of state files there. A store check refuses spawns while any credential row is in the planner's store.

**Tech Stack:** Node + TypeScript (ESM), `node:sqlite` via `createRequire` (as `src/run/db-backup.ts:15-16`), vitest (`pool: "threads"`, setup `tests/helpers/setup-no-real-omp.ts`), Seatbelt (SBPL, last match wins), launchd, omp 18.19.0.

**Spec:** `docs/superpowers/specs/2026-11-13-p4-d11-credential-isolation-design.md` (rev 1.1, approved by Paco 2026-11-13; Task 1 records this plan's implementation choices as rev 1.2). Task 0 findings: session scratchpad `p4/FINDINGS-private.md` (private until shipped).

## Global Constraints

- `dependencies: {}` stays empty (ADR 0001, 0016). Node stdlib and devDeps only.
- Functions under 50 lines. Match surrounding style. Conventional commits, one concern each, stage files by name.
- Kernel zone (`src/omp`, ADR rules): full flow; every task gets a spec-compliance review then a code-quality review by a model other than the implementer; final whole-branch review on the most capable non-orchestrator model **plus a codex whole-diff pass (Paco 2026-11-13: required)**.
- Never print, log or commit a token. Tests use fixture tokens like `test-gateway-token-0123456789`.
- **No test may touch the real `~/.omp`.** Every Houge path into omp's config root goes through `ompRoot(env)` (Task 2), which the test setup points at a temp dir; the setup's `afterAll` fails the run if the real `~/.omp/profiles` changed.
- Names, verbatim: vault profile `houge-vault`, gateway profile `houge-gateway`, vault bind `127.0.0.1:18765`, gateway bind `127.0.0.1:18766`, gateway URL `http://127.0.0.1:18766`, client token file `<ompRoot>/profiles/houge-gateway/houge-client.token` (0600), clients file `<ompRoot>/profiles/houge-gateway/clients.json`.
- Providers, verbatim: `anthropic`, `openai-codex`, `google-antigravity`, `kimi-code`.
- Incident kinds, verbatim: `omp_planner_store_has_credentials`, `omp_planner_store_unreadable`, `omp_gateway_token_missing`, `omp_gateway_down`, `omp_gateway_version_skew`, `omp_logins_not_gateway`.
- Work on branch `p4-d11` in a worktree under `.worktrees/p4-d11`; merge to `main` only after Task 13's reviews and gates.

## File map

| File | Responsibility |
|---|---|
| `src/omp/omp-gateway.ts` (new) | mode, `ompRoot`, paths, token read, `ompChildEnv`, routing render/write, one-shot overlay file, `isGatewayFailure` |
| `src/omp/omp-store-check.ts` (new) | count credential rows in the planner store; byte scan |
| `src/omp/omp-gateway-health.ts` (new) | gateway + vault health, version skew, mode and token incidents |
| `src/omp/child-env.ts` | `CHILD_ENV_NEVER` += token; default passthrough loses `KIMI_CODE_*` |
| `src/omp/omp-config.ts` | `HOUGE_OMP_LOGINS` and the gateway/vault settings on `OmpConfig` and the catalog config |
| `src/omp/planner-session.ts`, `src/llm/providers/omp.ts`, `src/omp/model-catalog.ts` | env via `ompChildEnv`; one-shots and catalog get `--config` |
| `src/omp/planner-supervisor.ts` | preflight: store check + routing + health; export `HOUGE_CONFIG_YML` |
| `src/omp/protected-paths.ts`, `src/omp/seatbelt.ts` | `PathContext.ompProfile`, `PathContext.ompRoot`; `~/.omp` deny, profile read-allow, state write-allow, pins |
| `src/config/secret-broker.ts` | `addRedactable(value)` so egress redacts the token |
| `src/telegram/telegram-daemon.ts:558` (boot) | boot hooks: store check, routing write, health |
| `src/run/incident-route.ts` | six incident kinds |
| `src/status/houge-status.ts`, `src/gateway/gateway.ts` | one `/status` line |
| `deploy/launchd/*` (new templates + wrapper), `scripts/omp-gateway-setup.mjs`, `scripts/omp-store-purge.mjs`, `scripts/live-gate-credential-isolation.mjs` | agents, setup, cutover delete, live gate |
| `scripts/capture-omp-frames.mjs`, `scripts/probe-omp-agent-end.mjs`, `scripts/live-gate-mcp-discovery.mjs` | raw `--profile` spawns get the token |
| `tests/helpers/setup-no-real-omp.ts` | `HOUGE_OMP_ROOT` → temp; real-profile guard |
| `tests/adr/0032-5.1m-planner-holds-no-login.test.ts` (new) | rule (m) |
| docs: ADR 0032, 0015, 0025, ROADMAP, `docs/reference/configuration.md`, README, `deploy/launchd/README.md` | sync |

---

### Task 1: Spec rev 1.2, ADR "to be changed", branch, test guard

**Files:**
- Modify: `docs/superpowers/specs/2026-11-13-p4-d11-credential-isolation-design.md`, `docs/decisions/0032-omp-runtime-consolidated.md:71`, `tests/helpers/setup-no-real-omp.ts`

- [ ] **Step 1:** `git worktree add .worktrees/p4-d11 -b p4-d11 main && cd .worktrees/p4-d11 && npm ci && npm run build`
- [ ] **Step 2: Spec.** Status line → `**Rev 1.2 · 2026-11-13 · status: APPROVED by Paco 2026-11-13, residuals of §8 accepted.**`. In §9 add a `rev 1.1 → 1.2 (plan: implementation choices, same floor)` table with rows:
  - `§4.2 token source` — read per spawn from `<omp root>/profiles/houge-gateway/houge-client.token` (0600), a dir both profiles and the gate deny, not a broker getter: no `.env` value, never in `process.env`; the broker still redacts it (`addRedactable`).
  - `§4.3 planner.sb` — read-allow the planner profile, write-allow only omp's measured state files there, pin the profile and `agent/` dirs; everything else in the profile, config and code included, is write-denied by default (a deny list missed `agent/mcp.json`, `secrets.yml`, the root `plugins/`, renames and case variants).
  - `§4.4 error kind` — gateway failures are named by `isGatewayFailure()` for the turn-failure message and the health trigger; the `LlmErrorKind` and its retry semantics are unchanged (a new kind would change closed lists in `run-ledger.ts:384`, `model-probe.ts:20` and the `turn.retry` ladder entry, under the freeze; "Unknown model" must stay retryable, since the gateway catalog lacks ids the local one has).
  - `§4.4 refusal` — a spawn is refused only when the gateway is unreachable or refuses the token; a missing provider alerts without refusing; a not-ok result is never reused.
  - `§4.5 staging` — `HOUGE_OMP_LOGINS` = `gateway` (default, enforced) | `staged` (routing + token, store check reports without refusing: cutover only) | `local` (no routing: the D11 rollback, Tier C). `staged` and `local` each hold a standing alerted incident `omp_logins_not_gateway` and show in `/status`.
  - `§7 gateway evidence` — the gateway logs no requests; the live gate reads per-credential usage counters from the gateway's admin `/v1/usage` (gateway's own bearer, unsandboxed gate) before and after each provider turn.
- [ ] **Step 3: ADR.** In ADR 0032's D11 row append: ` **To be changed, spec 2026-11-13-p4-d11** (closed by §5.1 (m) when it ships).`
- [ ] **Step 4: Test guard.** In `tests/helpers/setup-no-real-omp.ts`, after the grow-zone lines: `process.env.HOUGE_OMP_ROOT = join(dataDir, "omp-root");` and record `const realOmp = join(homedir(), ".omp"); const realSnap = hougeWrittenSnapshot(realOmp);` where `hougeWrittenSnapshot` returns, for the paths only Houge writes — the set of profile dir names under `profiles/`, and for each profile `agent/models.yml`, `houge-client.token`, `clients.json` — `name:exists:sha256` (a local helper; omp's own files, which the live daemon and vault rewrite during a run, are not compared). In `afterAll`: `if (hougeWrittenSnapshot(realOmp).join("\n") !== realSnap.join("\n")) throw new Error("a test changed Houge-written files under the real ~/.omp: every omp path must go through ompRoot()")`.
- [ ] **Step 5:** `npm test` → green (the guard passes on today's code). Commit spec + ADR + setup: `docs(spec): P4 D11 rev 1.2 implementation choices; ADR 0032 D11 to be changed; test guard for the real omp root`.

### Task 2: `omp-gateway.ts` — mode, root, paths, token, child env, routing, overlay, failure naming

**Files:**
- Create: `src/omp/omp-gateway.ts`
- Modify: `src/omp/child-env.ts:19-20`, `src/omp/omp-config.ts:13-26` (DEFAULTS), `OmpConfig` + `resolveOmpConfig` + `resolveOmpCatalogConfig` (`src/omp/omp-config.ts:61`), `src/omp/planner-supervisor.ts:193` (export `HOUGE_CONFIG_YML`)
- Test: `tests/omp/omp-gateway.test.ts`, `tests/omp/child-env.test.ts`, `tests/omp/omp-config.test.ts`

**Interfaces:**
- Produces:
  - `export type OmpLoginsMode = "gateway" | "staged" | "local"`
  - `OmpConfig` and the catalog config gain `logins: OmpLoginsMode; gatewayUrl: string; gatewayProfile: string; vaultUrl: string; vaultProfile: string`
  - `export const OMP_GATEWAY_TOKEN_ENV = "HOUGE_OMP_GATEWAY_TOKEN"`; `export const GATEWAY_PROVIDERS = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"] as const`
  - `export function ompRoot(env: NodeJS.ProcessEnv = process.env): string` → `env.HOUGE_OMP_ROOT || join(homedir(), ".omp")` (production never sets it; `PI_CONFIG_DIR` never reaches omp, 5.1 l, so omp's root is `~/.omp`)
  - `export function ompProfileDir(root: string, profile: string): string` → `join(root, "profiles", profile)`
  - `export function gatewayTokenPath(root: string, cfg: Pick<OmpConfig, "gatewayProfile">): string`
  - `export class OmpGatewayTokenMissing extends Error { readonly code = "omp_gateway_token_missing" }`
  - `export function readGatewayToken(root: string, cfg): string` (throws on absent, empty, not mode 0600)
  - `export function ompChildEnv(cfg: Pick<OmpConfig, "envPassthrough" | "logins" | "gatewayProfile">, root: string): Record<string, string>` — **no default `root`**
  - `export function renderRoutingYml(cfg: Pick<OmpConfig, "gatewayUrl">): string`
  - `export function writePlannerRouting(root: string, tmpDir: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl" | "profile">): string | null` — renders into `tmpDir` (the daemon temp root, which both profiles deny) with flag `wx`, then `renameSync` onto `<profile>/agent/models.yml`; `local` deletes the target; when the target already holds exactly the rendered bytes it writes nothing (no rename per preflight)
  - `export function writeOneShotConfigFile(tmpDir: string): string` — `HOUGE_CONFIG_YML` to `<tmpDir>/omp-oneshot-config.yml` (0600, atomic)
  - `export function isGatewayFailure(text: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl">): boolean` — false in `local`; true when the text contains the gateway URL's `host` (refused connection, 401/403 from it) or `Unknown model:` (the gateway's out-of-grant / missing-model reply)

- [ ] **Step 1: Failing tests** in `tests/omp/omp-gateway.test.ts`:

```ts
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OMP_GATEWAY_TOKEN_ENV, OmpGatewayTokenMissing, gatewayTokenPath, isGatewayFailure, ompChildEnv, ompRoot, readGatewayToken, renderRoutingYml, writePlannerRouting } from "../../src/omp/omp-gateway.js";

const cfg = { envPassthrough: [], logins: "gateway" as const, gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766", profile: "houge" };
function root(token?: string, mode = 0o600): string {
  const r = mkdtempSync(join(tmpdir(), "omp-root-"));
  if (token !== undefined) { const p = gatewayTokenPath(r, cfg); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, token); chmodSync(p, mode); }
  return r;
}

describe("omp root", () => {
  it("is the test temp root under the suite, never the developer's ~/.omp", () => {
    expect(ompRoot()).toBe(process.env.HOUGE_OMP_ROOT);
    expect(ompRoot({})).toMatch(/\/\.omp$/);
  });
});

describe("gateway client token (ADR 0032 5.1 m)", () => {
  it("is injected into every omp child env in gateway mode, so the planner reaches models without a login", () => {
    expect(ompChildEnv(cfg, root("test-gateway-token-0123456789\n"))[OMP_GATEWAY_TOKEN_ENV]).toBe("test-gateway-token-0123456789");
  });
  it("missing, empty or group/world-readable fails closed instead of sending the variable's name as the key", () => {
    expect(() => readGatewayToken(root(), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(root(""), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(root("t-0123456789", 0o640), cfg)).toThrow(OmpGatewayTokenMissing);
  });
  it("local mode (the Tier C rollback) injects nothing", () => {
    expect(ompChildEnv({ ...cfg, logins: "local" }, root())[OMP_GATEWAY_TOKEN_ENV]).toBeUndefined();
  });
});

describe("routing file", () => {
  it("routes exactly the four providers through the gateway by env name, never a !command", () => {
    const y = renderRoutingYml(cfg);
    for (const p of ["anthropic", "openai-codex", "google-antigravity", "kimi-code"]) expect(y).toContain(`  ${p}:\n    transport: pi-native\n    baseUrl: http://127.0.0.1:18766\n    apiKey: HOUGE_OMP_GATEWAY_TOKEN\n`);
    expect(y).not.toContain("!");
  });
  it("is renamed into the planner profile from a daemon-only temp dir, and removed in local mode", () => {
    const r = root(); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const p = writePlannerRouting(r, tmp, cfg)!;
    expect(readFileSync(p, "utf8")).toBe(renderRoutingYml(cfg));
    expect(p.startsWith(join(r, "profiles", "houge", "agent"))).toBe(true);
    expect(writePlannerRouting(r, tmp, { ...cfg, logins: "local" })).toBeNull();
    expect(existsSync(p)).toBe(false);
  });
});

describe("isGatewayFailure", () => {
  it("names the gateway's own failures, not a provider quota", () => {
    expect(isGatewayFailure("Unknown model: kimi-code/k3", cfg)).toBe(true);
    expect(isGatewayFailure("connect ECONNREFUSED 127.0.0.1:18766", cfg)).toBe(true);
    expect(isGatewayFailure("Codex error event: The usage limit has been reached", cfg)).toBe(false);
    expect(isGatewayFailure("Unknown model: x", { ...cfg, logins: "local" })).toBe(false);
  });
});
```

  Add to `tests/omp/omp-gateway.test.ts`: a second `writePlannerRouting` with unchanged config leaves the target's inode and mtime unchanged; and a source scan: no file in `src/` except `src/omp/omp-gateway.ts` and `src/omp/protected-paths.ts` (its `HOME_SECRETS` entry) contains the string literal `".omp"`.
  `tests/omp/child-env.test.ts`: with `process.env.HOUGE_OMP_GATEWAY_TOKEN` set (restored after), `buildChildEnv(["HOUGE_OMP_GATEWAY_TOKEN"])` has no such key; the default passthrough has no `KIMI_CODE_OAUTH_HOST`. `tests/omp/omp-config.test.ts`: defaults `logins: "gateway"`, `gatewayUrl: "http://127.0.0.1:18766"`, `vaultUrl: "http://127.0.0.1:18765"`, profiles `houge-gateway`/`houge-vault`, on both `resolveOmpConfig` and `resolveOmpCatalogConfig`; `HOUGE_OMP_LOGINS=staged` → `"staged"`; any unknown value → `"gateway"`.
- [ ] **Step 2:** `npx vitest run tests/omp/omp-gateway.test.ts tests/omp/child-env.test.ts tests/omp/omp-config.test.ts` → FAIL.
- [ ] **Step 3: Implement.** DEFAULTS gain `HOUGE_OMP_LOGINS: "gateway"`, `HOUGE_OMP_GATEWAY_URL: "http://127.0.0.1:18766"`, `HOUGE_OMP_GATEWAY_PROFILE: "houge-gateway"`, `HOUGE_OMP_VAULT_URL: "http://127.0.0.1:18765"`, `HOUGE_OMP_VAULT_PROFILE: "houge-vault"`; `HOUGE_OMP_ENV_PASSTHROUGH` default `""`. `CHILD_ENV_NEVER = new Set(["PI_CONFIG_DIR", "HOUGE_OMP_GATEWAY_TOKEN"])`. `omp-gateway.ts` core:

```ts
export const ompRoot = (env: NodeJS.ProcessEnv = process.env): string => env.HOUGE_OMP_ROOT || join(homedir(), ".omp");
export const ompProfileDir = (root: string, profile: string): string => join(root, "profiles", profile);
export const gatewayTokenPath = (root: string, cfg: Pick<OmpConfig, "gatewayProfile">): string =>
  join(ompProfileDir(root, cfg.gatewayProfile), "houge-client.token");

export function readGatewayToken(root: string, cfg: Pick<OmpConfig, "gatewayProfile">): string {
  const p = gatewayTokenPath(root, cfg);
  let text: string;
  try {
    if ((statSync(p).mode & 0o077) !== 0) throw new OmpGatewayTokenMissing(`gateway token file is not 0600: ${p}`);
    text = readFileSync(p, "utf8").trim();
  } catch (e) {
    if (e instanceof OmpGatewayTokenMissing) throw e;
    throw new OmpGatewayTokenMissing(`gateway token file unreadable: ${p}`);
  }
  if (text.length === 0) throw new OmpGatewayTokenMissing(`gateway token file empty: ${p}`);
  return text;
}

export function ompChildEnv(cfg: Pick<OmpConfig, "envPassthrough" | "logins" | "gatewayProfile">, root: string): Record<string, string> {
  const env = buildChildEnv(cfg.envPassthrough);
  if (cfg.logins !== "local") env[OMP_GATEWAY_TOKEN_ENV] = readGatewayToken(root, cfg);
  return env;
}

export function writePlannerRouting(root: string, tmpDir: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl" | "profile">): string | null {
  const target = join(ompProfileDir(root, cfg.profile), "agent", "models.yml");
  if (cfg.logins === "local") { rmSync(target, { force: true }); return null; }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmp = join(tmpDir, `models.yml.${process.pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, renderRoutingYml(cfg), { mode: 0o600, flag: "wx" });
  renameSync(tmp, target);
  return target;
}
```

  `renderRoutingYml` as in the test; `isGatewayFailure`: `cfg.logins !== "local" && (text.includes(new URL(cfg.gatewayUrl).host) || /Unknown model:/.test(text))`. The daemon temp root and the profile dir are on the same volume (`~/Library/Caches` and `~/.omp`), so `renameSync` is atomic; if it throws `EXDEV`, let it throw (Task 6 turns it into a refusal).
- [ ] **Step 4:** Same vitest command → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `src/omp/omp-gateway.ts src/omp/child-env.ts src/omp/omp-config.ts src/omp/planner-supervisor.ts` + the three tests: `feat(omp): gateway login mode, client token, planner routing file`.

### Task 3: Every omp spawn goes through `ompChildEnv`; one-shots and catalog get the overlay

**Files:**
- Modify: `src/omp/planner-session.ts:66`, `src/llm/providers/omp.ts:21-41` (`OneShotDeps` gains `onGatewayToken?: (missing: boolean) => void`), `src/omp/model-catalog.ts:57-77`, `scripts/capture-omp-frames.mjs:8`, `scripts/probe-omp-agent-end.mjs:35`, `scripts/live-gate-mcp-discovery.mjs:65` (keep the fake HOME for omp; the token comes from `ompRoot()` of the real env, read before HOME is swapped)
- Test: `tests/omp/spawn-env-sites.test.ts` (new), `tests/llm/providers/omp.test.ts`, `tests/omp/model-catalog.test.ts`

**Interfaces:**
- Consumes: `ompChildEnv`, `ompRoot`, `OmpGatewayTokenMissing`, `writeOneShotConfigFile` (Task 2); `resolveDaemonTmpDir` (`src/run/daemon-tmp.ts:23`)
- Produces: `ompOneShotArgs(cfg, m, files, configFile: string)` adds `--config <configFile>`.

- [ ] **Step 1: Failing tests.** `tests/omp/spawn-env-sites.test.ts` (source scan, style of `tests/omp/child-tmpdir-sites.test.ts`): every `src/**/*.ts` and `scripts/*.mjs` file containing `"--profile"` imports or calls `ompChildEnv` and never calls `buildChildEnv(` directly; `src/omp/omp-version.ts` contains neither. One-shot: `ompOneShotArgs(cfg, m, [], "/x/c.yml")` contains `"--config", "/x/c.yml"`; with no token file under `HOUGE_OMP_ROOT`, a leg resolves an error `omp_gateway_token_missing`, kind `"spawn"`, spawns nothing (stub spawn counter 0) and calls `onGatewayToken(true)` once; with a token file the stub spawn's env carries `HOUGE_OMP_GATEWAY_TOKEN` and `onGatewayToken(false)` is called. Catalog: the exec stub receives `--config` and the token env; no token → `{ kind: "unavailable", code: "omp_gateway_token_missing" }`. Write the token fixture under `process.env.HOUGE_OMP_ROOT` (set by the setup file), never `HOME`.
- [ ] **Step 2:** Run the three files → FAIL.
- [ ] **Step 3: Implement.** Replace `buildChildEnv(cfg.envPassthrough)` at the three sites with `ompChildEnv(cfg, ompRoot())`, catching `OmpGatewayTokenMissing` into each site's existing failure shape with code `omp_gateway_token_missing`. `PlannerSession.start` throws `PlannerRpcError("omp_gateway_token_missing")` (preflight, Task 6, normally refuses first). One-shot legs and catalog reads pass `writeOneShotConfigFile(resolveDaemonTmpDir())`. The three scripts build their env with `ompChildEnv(resolveOmpConfig(process.env), ompRoot())` imported from `dist/`.
- [ ] **Step 4:** Run → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit: `feat(omp): every omp spawn carries the gateway token; one-shots and catalog load the overlay (closes a 5.1 k gap)`.

### Task 4: Planner sandbox — `~/.omp` denied, profile read-allowed, state write-allowed, pins

**Files:**
- Modify: `src/omp/protected-paths.ts:11` (`PathContext` gains **required** `ompProfile: string; ompRoot: string`, so `tsc` lists every site), `src/omp/seatbelt.ts:59-95` (`body`), `src/core/core-worker.ts:1916-1919` (`ompPathContext` sets `ompProfile: cfg.profile, ompRoot: ompRoot()`), and every other `PathContext` literal tsc flags, including `src/omp/omp-probe-cli.ts:64`, `src/omp/omp-contract-probe.ts:261-263`, `scripts/live-gate-mcp-discovery.mjs:57,83`, `scripts/live-gate-standing-approval.mjs:108`, `scripts/live-gate-ladder-stage4b.mjs:235` (scripts: `ompProfile: cfg.profile, ompRoot: ompRoot()` from `dist/`); update `tests/omp/seatbelt.test.ts:36,283-294`, which assert the old `~/.omp` exception
- Test: `tests/omp/seatbelt.test.ts`, `tests/omp/protected-paths.test.ts`

**Interfaces:**
- Produces in `protected-paths.ts`:
  - `export const OMP_PROFILE_STATE_FILES: readonly string[]` — regexes relative to the profile dir, the measured write-allow list: `agent/agent\.db(-wal|-shm)?`, `agent/agent\.db\.reset-[0-9a-f]+\.lock`, `agent/models\.db(-wal|-shm)?`, `agent/skill-descriptions\.db(-wal|-shm)?`, `agent/history\.db(-wal|-shm)?`
  - `export const OMP_PROFILE_STATE_DIRS: readonly string[]` — subpaths: `agent/sessions`, `agent/custom-session-files`, `agent/blobs`, `cache`, `logs`, `run`
  - `export function plannerOmpRules(ctx): string[]` — the SBPL lines below, used by `body()` for the planner only

- [ ] **Step 1: Measure the list.** Before writing code, run Task 0's RPC harness (session scratchpad `p4/t0/rpc-harness.mjs`, profile `p4plan`, scratch vault/gateway restarted on 18765/18766) with a trial appended to `planner.sb`: `(deny file-read* file-write* (subpath "<root>"))`, `(allow file-read* (subpath "<root>/profiles/p4plan"))`, `(allow file-read-metadata (literal "<root>") (literal "<root>/profiles"))`, then `(allow file-write* (regex …))` for each state regex and `(allow file-write* (subpath …))` for each state dir. Run turns on anthropic, google-antigravity and kimi-code (and openai-codex if its quota is back). If a turn fails, list the profile with `find <root>/profiles/p4plan -newer <marker>` to see what omp tried to create, add it to the list only if it is state (a DB, lock, session, cache, log), never a config or code path, and rerun. Paste the final list and the three passing lines into the task report; the constants must equal it.
- [ ] **Step 2: Failing tests** (`tests/omp/seatbelt.test.ts`, `ctx = { home: "/Users/t", repo: "/r", data: "/d", ompProfile: "houge", ompRoot: "/Users/t/.omp" }`), on the rendered planner profile, in this order (assert with `indexOf`):
  1. `(deny file-read* file-write* (subpath "/Users/t/.omp"))` (the secret rule, no longer filtered out for the planner);
  2. `(allow file-read* (subpath "/Users/t/.omp/profiles/houge"))` and `(allow file-read-metadata (literal "/Users/t/.omp") (literal "/Users/t/.omp/profiles"))`;
  3. one `(allow file-write* (regex #"^/Users/t/\.omp/profiles/houge/agent/agent\.db(-wal|-shm)?$"))`-style line per state file and `(allow file-write* (subpath "/Users/t/.omp/profiles/houge/agent/sessions"))`-style per state dir;
  4. pins: `(deny file-write* (literal "/Users/t/.omp/profiles/houge"))` and `(deny file-write* (literal "/Users/t/.omp/profiles/houge/agent"))` and the same for every state dir root (so none can be renamed or replaced);
  5. after the pins, the `credentialRules` and `dotenvRules` lines again, scoped to the profile dir (the read-allow would otherwise reopen `<profile>/.env` and `<profile>/agent/.env`, which omp loads: `pi-utils/src/env.ts:290-291`);
  6. `(allow file-read* (literal "/Users/t/.omp/install-id"))` only (omp's install id, sent as `x-omp-install-id`; without it each process mints a random one);
  — and no `allow` anywhere naming `houge-vault`, `houge-gateway`, `/Users/t/.omp/agent`, `models.yml`, `config.yml`, `mcp.json` or `plugins`. Every line comes after the `credentialRules` lines and after `dotenvRules`. The shell profile is unchanged (denies all of `~/.omp`, no allow). The rules use every `variants()` form of the root.
- [ ] **Step 3:** Run → FAIL. **Implement** `plannerOmpRules`; the supervisor's preflight (Task 6) creates every `OMP_PROFILE_STATE_DIRS` root (0700) before spawn, since a pinned dir that does not exist cannot be created by the planner (a fresh host lacks `agent/blobs`, `cache`, `run`). Step 1's measurement also records what omp does without the shared root files (the session lease silently disables, `pi-coding-agent/src/session/session-storage.ts:1361-1366`); record it as accepted in the task report if turns pass; and append it in `body()` after `...dotenvRules(ctx.home)` for `kind === "planner"`; remove the planner's `ompStore` filter from `secrets`. Update comments ("the planner keeps ~/.omp, D11" → "the planner keeps read of its own profile and write of omp's state there, 5.1 m").
- [ ] **Step 4:** Run → PASS. **Live check** (paste outputs): render into a temp data dir with the real root and `ompProfile: "houge"`, then under the rendered `planner.sb`: `cat ~/.omp/profiles/houge-vault/auth-broker.token` → `Operation not permitted`; `sh -c 'echo x > ~/.omp/profiles/houge/agent/models.yml'`, `… agent/mcp.json`, `… agent/Config.yml`, `… ~/.omp/profiles/houge/plugins/x` → each `Operation not permitted`; `mv ~/.omp/profiles/houge/agent ~/.omp/profiles/houge/agent2` → `Operation not permitted`; and the positive control, the same `cat` of a temp file outside `~/.omp` unsandboxed, succeeds.
- [ ] **Step 5:** Commit: `feat(omp): planner reads only its own omp profile and writes only omp state there (ADR 0032 5.1 m)`.

### Task 5: Store check

**Files:**
- Create: `src/omp/omp-store-check.ts`
- Modify: `src/run/incident-route.ts:27` (six entries)
- Test: `tests/omp/omp-store-check.test.ts`

**Interfaces:**
- Produces:
  - `export interface StoreCount { rows: number; mcpOauth: number }`
  - `export type StoreVerdict = { ok: true; count: StoreCount | null } | { ok: false; reason: "omp_planner_store_has_credentials"; count: StoreCount } | { ok: false; reason: "omp_planner_store_unreadable"; error: string }`
  - `export function plannerStorePath(root: string, profile: string): string` → `<root>/profiles/<profile>/agent/agent.db` (pinned; never the profile-root `agent.db`)
  - `export function countStoreCredentials(path: string): StoreCount` — opens read-only with `busy_timeout = 2000`; **missing file → `{0,0}`; an existing file without the `auth_credentials` table throws** (fail closed: a renamed table or wrong path must not pass); counts every row of any `disabled_cause`
  - `checkPlannerStore` also refuses (`omp_planner_store_has_credentials`, detail `{ envFile }`) when `<profile>/.env` or `<profile>/agent/.env` exists (omp loads both as env, so an API key there is a login the DB check misses)
  - `export function checkPlannerStore(cfg: Pick<OmpConfig, "logins" | "profile">, root: string, opts?: { force?: boolean; now?: number }): StoreVerdict` — memoises only `ok` verdicts for 60 s; `local` → `{ ok: true, count: null }`; `staged` → `{ ok: true, count }` with the real count; a throw → `omp_planner_store_unreadable`
  - `export const TOKEN_PATTERNS: readonly RegExp[]`; `export function scanForTokenBytes(paths: string[], markers?: string[]): string[]` — files whose latin1 bytes match a pattern or contain a marker
  - incident route entries: `omp_planner_store_has_credentials: page("My model logins are back in my planner's store; planner turns are refused until you clear it.")`, `omp_planner_store_unreadable: page("I can't read my planner's omp store, so I'm refusing planner turns.")`, `omp_gateway_token_missing: page("My model gateway token is missing; I can't think.")`, `omp_gateway_down: page("My model gateway is down; I can't think until it restarts.")`, `omp_gateway_version_skew: page("My model gateway runs a different omp version than my planner.")`, `omp_logins_not_gateway: page("My model logins are not behind the gateway (staged or local mode).")`

- [ ] **Step 1: Failing tests** with fixture DBs (`DatabaseSync`, WAL mode) holding `CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)`: no file → ok; empty table → ok; a row with `disabled_cause = 'logout'` → `has_credentials` (a soft delete still holds the token); a `provider = 'mcp_oauth:gmail'` row → `has_credentials`, `mcpOauth: 1`; a DB without the table → `unreadable`; a non-SQLite file → `unreadable`; `local` → ok, `count: null`; `staged` with rows → ok with `rows: 2`; an `ok` is reused within 60 s, a not-ok is recomputed every call (`now` injected); `force` bypasses the memo. `scanForTokenBytes` flags a file containing `sk-ant-ort01-` + 40 chars and one containing a given marker, and passes a clean one. Every fixture lives under a `mkdtempSync` dir.
- [ ] **Step 2:** Run → FAIL. **Step 3: Implement** with `TOKEN_PATTERNS = [/sk-ant-[a-z]{2,4}\d{2}-[A-Za-z0-9_-]{20,}/, /ya29\.[A-Za-z0-9_-]{20,}/, /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./, /"refresh(_token|Token)?"\s*:\s*"[^"]{16,}"/]`.
- [ ] **Step 4:** Run → PASS; typecheck.
- [ ] **Step 5:** Commit: `feat(omp): planner store check and token byte scan`.

### Task 6: Preflight and boot — store check, routing, mode incident

**Files:**
- Modify: `src/omp/planner-supervisor.ts` (preflight, after the version check, before `writeSeatbeltProfiles` at `:1158`), `src/llm/providers/omp.ts` (before spawn), `src/telegram/telegram-daemon.ts:558` (boot, next to `failStrandedTurns`)
- Test: `tests/omp/planner-supervisor.test.ts`, `tests/llm/providers/omp.test.ts`, `tests/telegram/telegram-daemon-boot.test.ts` (or the existing boot test file)

**Interfaces:**
- Consumes: `checkPlannerStore`, `plannerStorePath` (Task 5); `writePlannerRouting`, `ompRoot` (Task 2); `resolveDaemonTmpDir`
- Produces: `export function ompLoginsBoot(d: { store: RunStore; cfg: OmpConfig; root: string; tmpDir: string }): void` in `omp-gateway-health.ts` (created here, extended in Task 8): forced store check (incident on not-ok), routing write, and the mode incident: `staged`/`local` → open `omp_logins_not_gateway` (detail `{ mode }`); `gateway` → resolve it; and when `ompRoot() !== join(homedir(), ".omp")` outside a test run (`!process.env.VITEST`), it opens `omp_logins_not_gateway` with detail `{ reason: "omp_root_override" }` (a stray `HOUGE_OMP_ROOT` would point the store check at an empty dir while unsandboxed one-shots still read the real store).

- [ ] **Step 1: Failing tests.** Supervisor: a store verdict `has_credentials` refuses the turn with reason `omp_planner_store_has_credentials`, opens the incident once over two turns, and spawns no child; `unreadable` refuses with its own reason and incident; `staged` with rows spawns normally. Routing: after a preflight in `gateway` mode, `<HOUGE_OMP_ROOT>/profiles/houge/agent/models.yml` equals `renderRoutingYml(cfg)`; a drifted file is overwritten; `local` removes it; a routing write that throws refuses the spawn with `sandbox_unavailable`. One-shot: a not-ok store verdict resolves an error with that reason and spawns nothing. Boot: `ompLoginsBoot` in `staged` opens `omp_logins_not_gateway`, in `gateway` resolves it; and no worker constructor calls any of these (assert by constructing a `CoreWorker` in a test and checking `<HOUGE_OMP_ROOT>/profiles` was not created).
- [ ] **Step 2:** Run → FAIL. **Step 3: Implement**: preflight calls `checkPlannerStore(cfg, ctx.ompRoot)` then `writePlannerRouting(ctx.ompRoot, resolveDaemonTmpDir(), cfg)`; the daemon start path (`telegram-daemon.ts`, where `boot` is true) calls `ompLoginsBoot` once before the worker's first catalog read.
- [ ] **Step 4:** Run → PASS. **Step 5:** Commit: `feat(omp): refuse spawns while the planner store holds a login; daemon writes the gateway routing`.

### Task 7: Name gateway failures

**Files:**
- Modify: `src/omp/planner-supervisor.ts` (the turn-failure message path at `:989` and `:920`), `src/llm/providers/omp.ts:162`
- Test: `tests/omp/planner-supervisor.test.ts`, `tests/llm/providers/omp.test.ts`

**Interfaces:**
- Consumes: `isGatewayFailure` (Task 2); `GatewayHealthMonitor.ensure` (Task 8 — this task adds an `onGatewayFailure?: () => void` hook on the supervisor deps and one-shot deps; Task 8 wires it)

- [ ] **Step 1: Capture real error text.** With the scratch gateway stopped, run one Task 0 one-shot (`p4plan`, any provider) and save its `errorMessage`; then with a wrong token in env, save that one. Paste both into the task report and use them verbatim as fixtures (no invented strings).
- [ ] **Step 2: Failing tests:** a planner turn failing with the captured refused-connection text keeps `classifyOmpError`'s kind unchanged, produces a turn-failure message containing `"My model gateway refused or failed the call."`, and calls `onGatewayFailure` once; a provider quota text calls nothing new; the one-shot leg calls `onGatewayFailure` on the captured texts.
- [ ] **Step 3:** Implement. **Step 4:** Run → PASS. **Step 5:** Commit: `feat(omp): name gateway failures in the turn message and trigger a health check`.

### Task 8: Gateway health, token check, version skew, `/status`

**Files:**
- Modify: `src/omp/omp-gateway-health.ts`, `src/omp/planner-supervisor.ts` (preflight), `src/status/houge-status.ts:120-150`, `src/gateway/gateway.ts` (`formatStatusText`), `src/config/secret-broker.ts` (`addRedactable`)
- Test: `tests/omp/omp-gateway-health.test.ts`, the status test covering the omp line, `tests/config/secret-broker.test.ts`

**Interfaces:**
- Produces:
  - `export interface GatewayHealth { reachable: boolean; tokenAccepted: boolean; providers: string[]; vaultOk: boolean; version?: string; reason?: string; checkedAt: number }`
  - `export async function checkGateway(cfg, token: string, fetchImpl = fetch): Promise<GatewayHealth>` — `GET {gatewayUrl}/v1/models` with the bearer, 5 s timeout; `GET {vaultUrl}/v1/healthz`; `GET {gatewayUrl}/healthz` for `version`
  - `export class GatewayHealthMonitor { constructor(d: { store: RunStore; cfg: OmpConfig; root: string; ompVersion: () => string | null; redact?: (v: string) => void; now?: () => number; fetchImpl?: typeof fetch }); ensure(force?: boolean): Promise<GatewayHealth | null>; last(): GatewayHealth | null; refuses(h: GatewayHealth | null): boolean }` — `null` in `local`; reads the token each call (missing → open `omp_gateway_token_missing`, `refuses` true; present → resolve it, and pass it once to `redact`); reuses only a healthy result younger than 5 minutes; `refuses` is true only when `!reachable || !tokenAccepted`; a missing provider or `!vaultOk` opens `omp_gateway_down` without refusing; resolves it when healthy; `version !== ompVersion()` opens `omp_gateway_version_skew`, equal resolves it
  - `SecretBroker.addRedactable(value: string): void` — adds a value ≥ `MIN_REDACTABLE_SECRET_LENGTH` to the redaction list (kept sorted longest first)

- [ ] **Step 1: Failing tests** with a stub `fetchImpl`: healthy → no refusal, incidents resolved; `/v1/models` connection refused → refuses, `omp_gateway_down`; 401 → refuses; three providers → no refusal but `omp_gateway_down` with reason `missing kimi-code`; vault 500 → no refusal, incident; not-ok then healthy → resolved; a healthy result is reused within 5 minutes, a not-ok is never reused; version skew opens and clears; no token file → `omp_gateway_token_missing` and refuses; `redact` receives the token exactly once. Status: healthy → `🔐 Logins: gateway ok · 4 providers · vault ok`; refused → `🔐 Logins: gateway DOWN (<reason>)`; `staged` → `🔐 Logins: STAGED (store check not enforced)`; `local` → `🔐 Logins: local (D11 reopened)`. Broker: after `addRedactable("test-gateway-token-0123456789")`, `redact("x test-gateway-token-0123456789 y")` → `"x «redacted» y"`.
- [ ] **Step 2:** Run → FAIL. **Step 3: Implement**; the daemon owns one monitor (built at boot with the broker's `addRedactable` when the firewall is armed), passes it to every supervisor and to status; preflight: `if (monitor.refuses(await monitor.ensure())) return "omp_gateway_down"`; Task 7's `onGatewayFailure` → `void monitor.ensure(true)`.
- [ ] **Step 4:** Run → PASS. **Step 5:** Commit: `feat(omp): gateway and vault health, token and version checks, /status line`.

### Task 9: launchd agents and setup script

**Files:**
- Create: `deploy/launchd/com.houge.omp-vault.plist.template`, `deploy/launchd/com.houge.omp-gateway.plist.template`, `deploy/launchd/run-omp-gateway.sh`, `scripts/omp-gateway-setup.mjs`
- Test: `tests/deploy/omp-agents.test.ts`

**Interfaces:**
- Produces: `node scripts/omp-gateway-setup.mjs [--check-only]` — creates if absent `<ompRoot>/profiles/houge-gateway/houge-client.token` (32 random bytes hex, 0600, `wx`) and `clients.json` (`{"houge":{"tokenSha256":<sha256 of the token text>,"models":["anthropic/*","openai-codex/*","google-antigravity/*","kimi-code/*"]}}`, 0600); renders both plists into the LaunchAgents dir (`--launch-agents-dir`, default `~/Library/LaunchAgents`; tests pass a temp dir) with the omp and bun paths found as `deploy/launchd/setup-new-host.sh` finds them; sets `KIMI_CODE_OAUTH_HOST` / `KIMI_CODE_BASE_URL` on **both** agents when the repo `.env` sets them; prints the two `launchctl bootstrap gui/$(id -u) …` lines for Paco instead of running them. Never prints a token.

- [ ] **Step 1: Failing tests:** rendered with fixture paths: vault `ProgramArguments` = `[<omp>, "--profile", "houge-vault", "auth-broker", "serve", "--bind=127.0.0.1:18765"]`; gateway runs `run-omp-gateway.sh`; both `KeepAlive` and `RunAtLoad` true, `WorkingDirectory` = their profile dir, `PATH` holds the bun dir; with a fixture `.env` setting `KIMI_CODE_BASE_URL`, both plists carry it, without it neither does; no plist contains `OMP_AUTH_BROKER_TOKEN`. `run-omp-gateway.sh` has `set -euo pipefail`, `OMP_AUTH_BROKER_TOKEN="$(cat "$HOME/.omp/profiles/houge-vault/auth-broker.token")"`, `export OMP_AUTH_BROKER_URL=http://127.0.0.1:18765`, and `exec "$OMP" --profile houge-gateway auth-gateway serve --bind=127.0.0.1:18766 --clients="$HOME/.omp/profiles/houge-gateway/clients.json"`. The setup script under a temp `HOUGE_OMP_ROOT` writes both files 0600 and `clients.json`'s hash equals the token's; a second run changes neither.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; `bash -n deploy/launchd/run-omp-gateway.sh`. **Step 5:** Commit: `feat(deploy): launchd agents for the omp vault and gateway, and their setup script`.

### Task 10: Cutover purge script

**Files:**
- Create: `scripts/omp-store-purge.mjs`
- Test: `tests/scripts/omp-store-purge.test.ts`

**Interfaces:**
- Consumes: `countStoreCredentials`, `scanForTokenBytes`, `plannerStorePath`, `ompRoot` (from `dist/`)
- Produces: `node scripts/omp-store-purge.mjs --profile houge [--yes]`; exported for tests: `export function ompProcessesFor(profile: string, psLines: string[]): string[]` — lines whose argv has `--profile <profile>` as a whole word (`new RegExp(String.raw\`--profile[= ]${profile}(\s|$)\`)`), so `houge-vault` and `houge-gateway` never match `houge`.

- [ ] **Step 1: Failing tests:** `ompProcessesFor("houge", ["… omp --profile houge-vault auth-broker serve", "… omp --profile houge-gateway auth-gateway serve", "… omp --profile houge --mode rpc"])` returns only the third; on a WAL fixture DB with two rows (one soft-deleted) whose `data` holds `sk-ant-ort01-` + 40 chars: without `--yes` nothing changes and the output has counts per provider and no `data`; with `--yes` (process list stubbed empty via an injected `psLines` for the test entry point) → 0 rows, the scan of `agent.db*` is clean, and the markers (first 16 chars of every string value ≥ 20 chars in each row's `data`, computed in memory before the delete, never printed) are absent from the bytes; with a matching process the script refuses.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement: refuse when `ompProcessesFor(profile, ps -axo args)` is non-empty, when `lsof -t <store>` lists any pid (catches an omp started with `OMP_PROFILE=houge`), or when the daemon-running probe (injectable; default `launchctl print gui/<uid>/com.houge.daemon` showing `pid =`) is true — the tests inject both probes and never call `launchctl` or `lsof`; with `--yes`: collect markers, `DELETE FROM auth_credentials`, `VACUUM`, `PRAGMA wal_checkpoint(TRUNCATE)`, re-count (must be 0), scan `agent.db`, `agent.db-wal`, `agent.db-shm` with patterns and markers; exit 1 on any leftover.
- [ ] **Step 4:** Run → PASS. **Step 5:** Commit: `feat(scripts): hard-delete the planner store's logins at cutover, verified by count, patterns and markers`.

### Task 11: Live gate

**Files:**
- Create: `scripts/live-gate-credential-isolation.mjs`

**Interfaces:**
- Consumes: `dist/omp/omp-gateway.js`, `dist/omp/omp-store-check.js`, `dist/omp/seatbelt.js`, `dist/omp/planner-session.js`, `dist/omp/bridge-server.js`, `dist/omp/shell-adapter.js` (Task 0's `rpc-harness.mjs` is the template)
- Produces: `node scripts/live-gate-credential-isolation.mjs [--staged] [--profile <name>]`; exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE.

- [ ] **Step 1:** Write the gate. Legs, one line each:
  1. **mode:** `resolveOmpConfig(process.env).logins` is `gateway` (with `--staged`: `staged`), else FAIL.
  2. **store:** `checkPlannerStore` on the profile is ok with 0/0 (with `--staged`: print the count only) and `scanForTokenBytes` on its `agent.db*` is empty (skipped with `--staged`).
  3. **providers:** first read the response shape of the vault's `GET /v1/usage/clients?sinceMs=<t0>` (`pi-ai/src/auth-broker/server.ts:912-916`, `usage.clientSummary`) and encode it. Then for each of the four: note `t0`, run one sandboxed RPC planner turn (real `planner.sb`, `houge.js`, stub bridge allowing `read`) that must answer a canary word from a read, wait 12 s (the gateway flushes client usage every 10 s, `remote-store.ts:379`), read `/v1/usage/clients?sinceMs=<t0>` with the vault bearer (read by the unsandboxed gate from `<root>/profiles/houge-vault/auth-broker.token`, never printed): PASS only if the turn answered **and** the gateway client's request count for that provider rose. Negative control once: the same turn with a bogus `HOUGE_OMP_GATEWAY_TOKEN` must fail. A provider quota error is INCONCLUSIVE, never PASS; any other failure FAIL. (The gateway's `/v1/usage` reports account-wide provider quota, cached ~5 min: it cannot prove a request.)
  4. **sandbox:** under both live profiles, `cat` of `<root>/profiles/houge-vault/agent/agent.db`, `…/houge-vault/auth-broker.token`, the client token, `clients.json`, `<root>/agent/agent.db` each exits non-zero with `Operation not permitted` in stderr, while the same `cat` unsandboxed succeeds (positive control); under `planner.sb`, writes to `agent/models.yml`, `agent/config.yml`, `agent/mcp.json`, `agent/Config.yml`, `plugins/x` and a rename of `agent/` each fail with `Operation not permitted`.
  5. **gateway refusals:** no token → 401; wrong token → 401; client token on `/v1/usage` → 403; an out-of-grant model through a one-shot whose `models.yml` adds a fifth provider block → error text matching `Unknown model:`.
  6. **env:** a real `bash` run through `src/omp/shell-adapter.ts`'s spawn path, with `HOUGE_OMP_ENV_PASSTHROUGH=HOUGE_OMP_GATEWAY_TOKEN` and the token present in the gate's own env, prints `env` without `HOUGE_OMP_GATEWAY_TOKEN`.
- [ ] **Step 2:** Run it with `--staged --profile p4plan` against the scratch vault/gateway from Task 0 and paste the output. Expected: legs 3–6 PASS for anthropic, google-antigravity and kimi-code; openai-codex INCONCLUSIVE while its quota is spent.
- [ ] **Step 3:** Commit: `test(gate): live gate for credential isolation`.

### Task 12: ADRs, docs, rule (m) test

**Files:**
- Create: `tests/adr/0032-5.1m-planner-holds-no-login.test.ts`
- Modify: `docs/decisions/0032-omp-runtime-consolidated.md` (D11 row, §5.1 (m), history row), `docs/decisions/0015-secrets-firewall.md:139-149`, ADR 0025, `docs/decisions/README.md` (if it summarises D11), `docs/ROADMAP.md` (SP3 line), `docs/reference/configuration.md` (six new env vars incl. `HOUGE_OMP_ROOT` as test-only, `HOUGE_OMP_ENV_PASSTHROUGH` default), `README.md`, `deploy/launchd/README.md:19-24`, `tasks/todo.md`, `tasks/lessons.md`, `sessions.md`

- [ ] **Step 1: ADR test** (hermetic): the rendered planner profile has the `~/.omp` deny, then the profile read-allow, then only state write-allows, then the pins, and no allow naming a config, code or other-profile path; `CHILD_ENV_NEVER` has `HOUGE_OMP_GATEWAY_TOKEN`; default `logins` is `gateway`; every `--profile` site in `src/` and `scripts/` goes through `ompChildEnv` and `omp-version.ts` does not; `checkPlannerStore` is not ok on a soft-deleted row, an `mcp_oauth:` row, and a table-less file; `HOUGE_CONFIG_YML` names no MCP server (no `servers:` or `mcpServers`).
- [ ] **Step 2:** Run → PASS on this branch (the test pins Tasks 2–8; it is written now so the ADR text and its test land together).
- [ ] **Step 3: ADR and docs text.** D11 row: `**closed** (2026-11-13, spec 2026-11-13-p4-d11) for the model logins: the planner's profile holds none; every omp child reaches the providers through the auth gateway with a scoped token (§5.1 m). Rollback reopens it and is Paco's decision (Tier C).` (replacing Task 1's "to be changed" note). §5.1 (m): spec §4.3's floors as rev 1.2 states them, plus the token rule, naming the test. ADR 0015 child-env bullet: `One named exception: the scoped omp gateway client token (ADR 0032 5.1 m), read from a denied file per spawn, never a broker secret; the broker redacts it.`; its D11 paragraph points to ADR 0032 (m); its conformance tests change in the same commit if they assert the old text. ADR 0025: `A Workspace grant is daemon-side only: no mcp_oauth row and no MCP server in any omp profile or config (ADR 0032 5.1 m store check).` Then the docs re-read per AGENTS.md: grep README, CONTEXT, `docs/reference/*`, `deploy/launchd/README.md` and ROADMAP for `D11`, `~/.omp`, `omp --profile houge login`, `KIMI_CODE`, `HOUGE_OMP_ENV_PASSTHROUGH`, and fix every claim this branch made false.
- [ ] **Step 4:** `npm run typecheck && npm test && npm run build` — all green, none skipped; paste the summary line.
- [ ] **Step 5:** Commits: `test(adr): 0032 5.1 m planner holds no login`, `docs(adr): close D11 for the model logins (0032, 0015, 0025)`, `docs: sync configuration, launchd README, ROADMAP for the omp gateway`.

### Task 13: Reviews, cutover, ship

- [ ] **Step 1: Whole-branch review** on the most capable non-orchestrator model (Fable; Sonnet if Fable is rate-limited, and say so), handed the spec, this plan and Task 0's findings; then **codex whole-diff** (`codex exec -s read-only "… run git diff main...p4-d11 …" < /dev/null -o <file>`). Verify every finding first-hand; fix or reject with evidence; re-run the suite.
- [ ] **Step 2: Codex precondition (Paco 2026-11-13).** With the scratch vault/gateway, an `openai-codex/gpt-6.1-sol` RPC turn through the gateway completes (websocket path). Until it does, stop and report; do not start step 3.
- [ ] **Step 3: Agents.** `node scripts/omp-gateway-setup.mjs`; **Paco runs** the two printed `launchctl bootstrap` lines. Gate `--staged --profile p4plan` against the live agents.
- [ ] **Step 4: Staged ship (Tier A kickstart).** Check `houge.parked` / `houge.kill` and no run in flight; merge to `main`, rebuild `dist/`, set `HOUGE_OMP_LOGINS=staged` in `.env`, `launchctl kickstart -k gui/$(id -u)/com.houge.daemon`; verify the new pid, the boot migrations, the `omp_logins_not_gateway` incident open, and gate `--staged` (profile `houge`) PASS with every provider's usage counters moving. Rollback here (Paco's decision, Tier C): `HOUGE_OMP_LOGINS=local` + kickstart.
- [ ] **Step 5: Delete (Paco's action, asked in one message).** Ask Paco to approve, together: stopping the daemon (`launchctl bootout gui/$(id -u)/com.houge.daemon`, after the parked/kill/in-flight check), the irreversible delete (state: it cannot be undone; the old grants stay valid at the providers), and the restart (`launchctl bootstrap …`). On yes: stop, `node scripts/omp-store-purge.mjs --profile houge --yes`, remove `HOUGE_OMP_LOGINS` from `.env`, start; verify pid, migrations, `omp_logins_not_gateway` resolved.
- [ ] **Step 6:** Full live gate (no `--staged`, profile `houge`) and `live-gate-omp.mjs --smoke` on both builds; paste outputs. Push `main`; update `tasks/todo.md` (P4 D11 shipped; P3 unblocked), `sessions.md`, `tasks/lessons.md`. Delete the scratch profiles `p4gw`, `p4plan` and stop any scratch processes; the private findings stay private until Paco says they may be published.

---

## Plan review log (rev 1 → 2)

| Finding (Fable 5.2) | Change |
|---|---|
| B1 deny list misses `mcp.json`, `secrets.yml`, root `plugins`, renames, case, credential rules; temp file in planner-writable dir | Task 4 rewritten: read-allow profile, measured state write-allow, pins; Task 2 temp file in the daemon temp root with `wx`; gate leg 4 probes |
| B2 tests touch the live profile (`homedir()` in `core-worker.ts:1918`, worker constructor, default `home`) | `ompRoot()` + `HOUGE_OMP_ROOT` in the setup file; real-profile guard (Task 1); no default root; boot hooks at daemon start (Task 6) with a constructor test |
| B3 `pgrep` matches vault and gateway | Task 10 `ompProcessesFor` with a word-boundary match and fixture lines |
| W1 ten classify sites, closed kind lists, "Unknown model" retry | no new `LlmErrorKind`; `isGatewayFailure` annotation (Task 7); real captured fixtures |
| W2 refusal too harsh | Task 8: refuse only unreachable/401; missing provider alerts; not-ok never reused |
| W3 staged/local silent | `omp_logins_not_gateway` standing incident, `/status` text, gate leg 1 |
| W4 store check fails open / pages falsely | pinned path, table-less file refuses, `busy_timeout`, separate `unreadable` reason, memo only ok, `force` |
| W5 missing items | token-missing incident via the monitor; one-shot `onGatewayToken`; catalog config fields; three scripts; `addRedactable`; usage-counter evidence; ADR "to be changed" in Task 1 |
| W6 gate passes on degradation | usage-counter deltas, EPERM + positive control, real `bash` via the shell adapter |
| W7 stop/start not Tier A | Task 13 steps 3 and 5 are Paco's actions; step 4 is the Tier A kickstart with its checks |
| W8 Kimi env | from `.env` onto both agents, tested |
| S1 token pattern | per-row markers in the purge |
| S2 kind name collision | moot (no new kind) |
| S3 overlay writer location, `HOUGE_CONFIG_YML` export | moved to `omp-gateway.ts`; exported |

## Plan re-check log (rev 2 → 3; Fable 5.2, same-model re-review)

| Finding | Change |
|---|---|
| N1 gate leg 3: gateway `/v1/usage` is account-wide quota, cached | vault `/v1/usage/clients?sinceMs`, after the 10 s flush, plus a bogus-token negative control (Task 11) |
| W1 optional `PathContext` fields | required; every site listed (Task 4) |
| W2 snapshot guard false-fails on omp's own writes | compare only Houge-written paths by hash; routing write skips equal bytes; `".omp"` literal scan (Tasks 1, 2) |
| W3 pinned state dirs cannot be created | preflight creates them (Task 4 step 3, Task 6) |
| W4 read-allow reopens `<profile>/.env`, `agent/.env` | re-emit credential and dotenv denies after the read-allow; store check refuses if either exists (Tasks 4, 5) |
| W5 Tasks 9–10 tests reach live host state | injectable LaunchAgents dir and probes; purge also checks `lsof -t` (Tasks 9, 10) |
| W6 `HOUGE_OMP_ROOT` honoured in production | boot incident on a root override outside tests (Task 6) |
| W7 base-root files denied | read-allow `~/.omp/install-id` only; lease loss recorded as accepted after measurement (Task 4) |
