# P4 (D11) Credential Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every omp process Houge starts reaches the four model providers only through an omp auth gateway with one scoped token, the planner's omp profile holds no login, and the planner can open no file that holds a token or that omp loads as config or code.

**Architecture:** A vault (`omp auth-broker`, profile `houge-vault`) holds the logins; a gateway (`omp auth-gateway`, profile `houge-gateway`) makes the model calls; the daemon writes a `models.yml` into the `houge` profile that routes the four providers to the gateway (`transport: pi-native`), and injects the gateway client token, read at spawn time from a file in the gateway's profile dir, into every omp child. `planner.sb` denies all of `~/.omp` except the planner's own profile, and write-denies that profile's config and code files. A store check refuses spawns while any credential row is in the planner's store.

**Tech Stack:** Node + TypeScript (ESM), `node:sqlite` via `createRequire` (as `src/run/db-backup.ts`), vitest, Seatbelt (SBPL), launchd, omp 18.19.0.

**Spec:** `docs/superpowers/specs/2026-11-13-p4-d11-credential-isolation-design.md` (rev 1.1, approved by Paco 2026-11-13; this plan records two implementation choices as rev 1.2, Task 1). Task 0 findings: session scratchpad `p4/FINDINGS-private.md` (private until shipped).

## Global Constraints

- `dependencies: {}` stays empty (ADR 0001, 0016). Node stdlib and devDeps only.
- Functions under 50 lines. Match surrounding style. Conventional commits, one concern each, stage files by name.
- Kernel zone (`src/omp`, ADR rules): full flow; every task gets a spec-compliance review then a code-quality review by a model other than the implementer; final whole-branch review on the most capable non-orchestrator model **plus a codex whole-diff pass (Paco 2026-11-13: required)**.
- Never print, log or commit a token. Tests use fixture tokens like `test-gateway-token-0123456789`.
- Profile names, ports and URLs, verbatim: vault profile `houge-vault`, gateway profile `houge-gateway`, vault bind `127.0.0.1:18765`, gateway bind `127.0.0.1:18766`, gateway URL `http://127.0.0.1:18766`, client token file `~/.omp/profiles/houge-gateway/houge-client.token` (0600), clients file `~/.omp/profiles/houge-gateway/clients.json`.
- The four providers, verbatim: `anthropic`, `openai-codex`, `google-antigravity`, `kimi-code`.
- Incident kinds, verbatim: `omp_planner_store_has_credentials`, `omp_gateway_token_missing`, `omp_gateway_down`, `omp_gateway_version_skew`.
- Error kind, verbatim: `gateway`.
- Work on branch `p4-d11` in a worktree under `.worktrees/p4-d11`; merge to `main` only after Task 12's reviews and gates.

## File map

| File | Responsibility |
|---|---|
| `src/omp/omp-gateway.ts` (new) | mode, paths, token read, `ompChildEnv`, `models.yml` render/write |
| `src/omp/omp-store-check.ts` (new) | count credential rows in a profile store; byte scan |
| `src/omp/omp-gateway-health.ts` (new) | gateway + vault health, version skew, incidents |
| `src/omp/child-env.ts` | `CHILD_ENV_NEVER` += token; default passthrough loses `KIMI_CODE_*` |
| `src/omp/omp-config.ts` | `HOUGE_OMP_LOGINS` and the gateway/vault settings on `OmpConfig` |
| `src/omp/planner-session.ts`, `src/llm/providers/omp.ts`, `src/omp/model-catalog.ts` | env via `ompChildEnv`; one-shots and catalog get `--config` |
| `src/omp/planner-supervisor.ts` | preflight: store check + health; writes routing |
| `src/omp/omp-frames.ts`, `src/llm/audit.ts` | `gateway` error kind |
| `src/omp/protected-paths.ts`, `src/omp/seatbelt.ts` | `PathContext.ompProfile`; `~/.omp` default-deny + re-allow + config write denies |
| `src/run/incident-route.ts` | four incident kinds |
| `src/status/houge-status.ts`, `src/gateway/gateway.ts` | one `/status` line |
| `deploy/launchd/com.houge.omp-vault.plist.template`, `com.houge.omp-gateway.plist.template`, `run-omp-gateway.sh` (new) | the two agents |
| `scripts/omp-gateway-setup.mjs`, `scripts/omp-store-purge.mjs`, `scripts/live-gate-credential-isolation.mjs` (new) | setup, cutover delete, live gate |
| `tests/adr/0032-5.1m-planner-holds-no-login.test.ts` (new) | rule (m) |
| docs: ADR 0032, 0015, 0025, ROADMAP, `docs/reference/configuration.md`, README, `deploy/launchd/README.md` | sync |

---

### Task 1: Spec rev 1.2 and branch

**Files:**
- Modify: `docs/superpowers/specs/2026-11-13-p4-d11-credential-isolation-design.md`

- [ ] **Step 1:** `git worktree add .worktrees/p4-d11 -b p4-d11 main && cd .worktrees/p4-d11 && npm ci && npm run build`
- [ ] **Step 2:** In the spec, change the status line to `**Rev 1.2 · 2026-11-13 · status: APPROVED by Paco 2026-11-13, residuals of §8 accepted.**` and add two rows to the §9 change log, under a `rev 1.1 → 1.2 (plan, implementation choices; same floor)` heading:
  - `§4.2 token source | plan | the client token is read at spawn time from ~/.omp/profiles/houge-gateway/houge-client.token (0600), a dir both profiles and the gate deny, instead of a secret-broker getter: no .env value, never in process.env, one helper for all spawn sites (the broker route would thread a value through a dozen resolveOmpConfig callers that read a stripped env).`
  - `§4.5 staging | plan | HOUGE_OMP_LOGINS = gateway (default, enforced) | staged (routing + token, store check reports rows without refusing: cutover step 3 only) | local (no routing: the D11 rollback, Tier C).`
  Replace §4.2's first two bullets' "typed getter" wording with the file source.
- [ ] **Step 3:** Commit: `git add docs/superpowers/specs/2026-11-13-p4-d11-credential-isolation-design.md && git commit -m "docs(spec): P4 D11 rev 1.2 token file source and staged mode"`

### Task 2: `omp-gateway.ts` — mode, paths, token, child env, routing file

**Files:**
- Create: `src/omp/omp-gateway.ts`
- Modify: `src/omp/child-env.ts:19-20` (`CHILD_ENV_NEVER`), `src/omp/omp-config.ts:13-26` (DEFAULTS), `src/omp/omp-config.ts` (`OmpConfig` type + `resolveOmpConfig`)
- Test: `tests/omp/omp-gateway.test.ts`, `tests/omp/child-env.test.ts`, `tests/omp/omp-config.test.ts`

**Interfaces:**
- Produces:
  - `export type OmpLoginsMode = "gateway" | "staged" | "local"`
  - `OmpConfig` gains `logins: OmpLoginsMode; gatewayUrl: string; gatewayProfile: string; vaultUrl: string; vaultProfile: string`
  - `export const OMP_GATEWAY_TOKEN_ENV = "HOUGE_OMP_GATEWAY_TOKEN"`
  - `export const GATEWAY_PROVIDERS = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"] as const`
  - `export function ompProfileDir(home: string, profile: string): string` → `join(home, ".omp", "profiles", profile)`
  - `export function gatewayTokenPath(home: string, cfg: Pick<OmpConfig, "gatewayProfile">): string`
  - `export class OmpGatewayTokenMissing extends Error { readonly code = "omp_gateway_token_missing" }`
  - `export function readGatewayToken(home: string, cfg): string` (throws `OmpGatewayTokenMissing` when absent, empty, or not mode 0600)
  - `export function ompChildEnv(cfg: Pick<OmpConfig, "envPassthrough" | "logins" | "gatewayProfile">, home?: string): Record<string, string>` → `buildChildEnv(cfg.envPassthrough)`, plus `{ [OMP_GATEWAY_TOKEN_ENV]: token }` unless `logins === "local"`
  - `export function renderRoutingYml(cfg: Pick<OmpConfig, "gatewayUrl">): string`
  - `export function writePlannerRouting(home: string, cfg): string | null` → writes `<profile dir>/agent/models.yml` atomically (0600) for `gateway`/`staged`, deletes it for `local`; returns the path or null

- [ ] **Step 1: Write failing tests** in `tests/omp/omp-gateway.test.ts`:

```ts
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OMP_GATEWAY_TOKEN_ENV, OmpGatewayTokenMissing, gatewayTokenPath, ompChildEnv, readGatewayToken, renderRoutingYml, writePlannerRouting } from "../../src/omp/omp-gateway.js";

const cfg = { envPassthrough: [], logins: "gateway" as const, gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766", profile: "houge" };
function home(token?: string, mode = 0o600): string {
  const h = mkdtempSync(join(tmpdir(), "gw-"));
  if (token !== undefined) { const p = gatewayTokenPath(h, cfg); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, token); chmodSync(p, mode); }
  return h;
}

describe("gateway client token (ADR 0032 5.1 m)", () => {
  it("is injected into every omp child env in gateway mode, so the planner can reach models without a login", () => {
    expect(ompChildEnv(cfg, home("test-gateway-token-0123456789\n"))[OMP_GATEWAY_TOKEN_ENV]).toBe("test-gateway-token-0123456789");
  });
  it("missing, empty or world-readable fails closed instead of sending the variable's name as the key", () => {
    expect(() => readGatewayToken(home(), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(home(""), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(home("t-0123456789", 0o644), cfg)).toThrow(OmpGatewayTokenMissing);
  });
  it("local mode (the Tier C rollback) injects nothing", () => {
    expect(ompChildEnv({ ...cfg, logins: "local" }, home())[OMP_GATEWAY_TOKEN_ENV]).toBeUndefined();
  });
});

describe("routing file", () => {
  it("routes exactly the four providers through the gateway by env name, never a !command", () => {
    const y = renderRoutingYml(cfg);
    for (const p of ["anthropic", "openai-codex", "google-antigravity", "kimi-code"]) expect(y).toContain(`  ${p}:\n    transport: pi-native\n    baseUrl: http://127.0.0.1:18766\n    apiKey: HOUGE_OMP_GATEWAY_TOKEN\n`);
    expect(y).not.toContain("!");
  });
  it("is written into the planner profile in gateway mode and removed in local mode", () => {
    const h = home();
    const p = writePlannerRouting(h, cfg)!;
    expect(readFileSync(p, "utf8")).toBe(renderRoutingYml(cfg));
    expect(writePlannerRouting(h, { ...cfg, logins: "local" })).toBeNull();
    expect(existsSync(p)).toBe(false);
  });
});
```

  In `tests/omp/child-env.test.ts` add: `expect(buildChildEnv(["HOUGE_OMP_GATEWAY_TOKEN"])).not.toHaveProperty("HOUGE_OMP_GATEWAY_TOKEN")` with `process.env.HOUGE_OMP_GATEWAY_TOKEN` set in the test (restore after), and that the default passthrough no longer contains `KIMI_CODE_OAUTH_HOST`. In `tests/omp/omp-config.test.ts` add: defaults resolve to `logins: "gateway"`, `gatewayUrl: "http://127.0.0.1:18766"`, `vaultUrl: "http://127.0.0.1:18765"`, profiles `houge-gateway`/`houge-vault`; `HOUGE_OMP_LOGINS=staged` → `"staged"`; an unknown value → `"gateway"` (fail secure).
- [ ] **Step 2:** `npx vitest run tests/omp/omp-gateway.test.ts tests/omp/child-env.test.ts tests/omp/omp-config.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement.** `omp-config.ts` DEFAULTS gain `HOUGE_OMP_LOGINS: "gateway"`, `HOUGE_OMP_GATEWAY_URL: "http://127.0.0.1:18766"`, `HOUGE_OMP_GATEWAY_PROFILE: "houge-gateway"`, `HOUGE_OMP_VAULT_URL: "http://127.0.0.1:18765"`, `HOUGE_OMP_VAULT_PROFILE: "houge-vault"`; `HOUGE_OMP_ENV_PASSTHROUGH` default becomes `""`. `child-env.ts`: `CHILD_ENV_NEVER = new Set(["PI_CONFIG_DIR", "HOUGE_OMP_GATEWAY_TOKEN"])` and its doc comment names both reasons. `omp-gateway.ts`:

```ts
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { buildChildEnv } from "./child-env.js";
import type { OmpConfig } from "./omp-config.js";

export type OmpLoginsMode = "gateway" | "staged" | "local";
export const OMP_GATEWAY_TOKEN_ENV = "HOUGE_OMP_GATEWAY_TOKEN";
export const GATEWAY_PROVIDERS = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"] as const;
export class OmpGatewayTokenMissing extends Error { readonly code = "omp_gateway_token_missing"; }

export const ompProfileDir = (home: string, profile: string): string => join(home, ".omp", "profiles", profile);
export const gatewayTokenPath = (home: string, cfg: Pick<OmpConfig, "gatewayProfile">): string =>
  join(ompProfileDir(home, cfg.gatewayProfile), "houge-client.token");

/** The scoped client token (ADR 0032 5.1 m): read per spawn from the gateway's denied profile dir, never from env. */
export function readGatewayToken(home: string, cfg: Pick<OmpConfig, "gatewayProfile">): string {
  const p = gatewayTokenPath(home, cfg);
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

export function ompChildEnv(cfg: Pick<OmpConfig, "envPassthrough" | "logins" | "gatewayProfile">, home: string = homedir()): Record<string, string> {
  const env = buildChildEnv(cfg.envPassthrough);
  if (cfg.logins !== "local") env[OMP_GATEWAY_TOKEN_ENV] = readGatewayToken(home, cfg);
  return env;
}

export function renderRoutingYml(cfg: Pick<OmpConfig, "gatewayUrl">): string {
  const block = (p: string) => `  ${p}:\n    transport: pi-native\n    baseUrl: ${cfg.gatewayUrl}\n    apiKey: ${OMP_GATEWAY_TOKEN_ENV}\n`;
  return `# Written by the Houge daemon (ADR 0032 5.1 m). The planner cannot write this file.\nproviders:\n${GATEWAY_PROVIDERS.map(block).join("")}`;
}

export function writePlannerRouting(home: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl" | "profile">): string | null {
  const p = join(ompProfileDir(home, cfg.profile), "agent", "models.yml");
  if (cfg.logins === "local") { rmSync(p, { force: true }); return null; }
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, renderRoutingYml(cfg), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  return p;
}
```

  `resolveOmpConfig` parses `HOUGE_OMP_LOGINS` with `["gateway","staged","local"].includes(v) ? v : "gateway"`.
- [ ] **Step 4:** Same vitest command → PASS. Then `npm run typecheck`.
- [ ] **Step 5:** Commit `src/omp/omp-gateway.ts src/omp/child-env.ts src/omp/omp-config.ts` + the three tests: `feat(omp): gateway login mode, client token and planner routing file`.

### Task 3: Every omp spawn goes through `ompChildEnv`; one-shots and catalog get the overlay

**Files:**
- Modify: `src/omp/planner-session.ts:66`, `src/llm/providers/omp.ts:28-41`, `src/omp/model-catalog.ts:61-62`, `src/omp/planner-supervisor.ts:206-212` (export `HOUGE_CONFIG_YML` writer reuse)
- Test: `tests/omp/spawn-env-sites.test.ts` (new), `tests/llm/providers/omp.test.ts`, `tests/omp/model-catalog.test.ts`

**Interfaces:**
- Consumes: `ompChildEnv`, `OmpGatewayTokenMissing` (Task 2)
- Produces: `export function writeOneShotConfigFile(): string` in `src/omp/planner-supervisor.ts`, writing `HOUGE_CONFIG_YML` to `join(childTmpRoot(), "..", "omp-oneshot-config.yml")` (the daemon temp root, read-denied to both profiles); `ompOneShotArgs(cfg, m, files, configFile)` gains a `configFile` arg that adds `--config <configFile>`.

- [ ] **Step 1: Failing tests.** `tests/omp/spawn-env-sites.test.ts` is a source scan (the same style as `tests/omp/child-tmpdir-sites.test.ts`): every `src/**/*.ts` file containing `"--profile"` must import `ompChildEnv` and must not call `buildChildEnv(` directly, except `src/omp/omp-version.ts`, which must contain neither (the version spawn gets no token). One-shot test: `ompOneShotArgs(cfg, m, [], "/x/c.yml")` contains `"--config", "/x/c.yml"`; when `ompChildEnv` throws `OmpGatewayTokenMissing`, the one-shot leg resolves `{ error: "omp_gateway_token_missing" }` with kind `"spawn"` and spawns nothing (stub spawn counter = 0). Catalog test: the exec stub receives `--config` and an env with `HOUGE_OMP_GATEWAY_TOKEN` (use a temp HOME with a 0600 token file and `vi.stubEnv("HOME", h)`); a missing token returns `{ kind: "unavailable", code: "omp_gateway_token_missing" }`.
- [ ] **Step 2:** Run the three files → FAIL.
- [ ] **Step 3: Implement.** Replace each `buildChildEnv(cfg.envPassthrough)` at the three sites with `ompChildEnv(cfg)`; wrap in `try/catch (e) { if (e instanceof OmpGatewayTokenMissing) … }` returning each site's existing failure shape with code `omp_gateway_token_missing`. Planner: `PlannerSession.start` throws `PlannerRpcError("omp_gateway_token_missing")` (the supervisor's preflight, Task 5, normally catches it first). Add `writeOneShotConfigFile` next to `writeHougeConfigFile` (same atomic 0600 write) and call it once per one-shot leg and per catalog read.
- [ ] **Step 4:** Run → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit: `feat(omp): every omp spawn carries the gateway token; one-shots and catalog load the overlay (closes a 5.1 k gap)`.

### Task 4: Planner sandbox — `~/.omp` default-deny, profile re-allow, config/code write denies

**Files:**
- Modify: `src/omp/protected-paths.ts:11` (`PathContext` gains `ompProfile?: string`), `src/omp/seatbelt.ts:59-95` (`body`)
- Test: `tests/omp/seatbelt.test.ts`, `tests/omp/protected-paths.test.ts`

**Interfaces:**
- Produces: `export const OMP_PROFILE_CODE_FILES = ["models.yml", "config.yml", "models.json", "settings.json"]` and `export const OMP_PROFILE_CODE_DIRS = ["extensions", "tools", "hooks", "plugins", "rules", "skills", "commands", "agents", "prompts", "themes"]` in `protected-paths.ts`; `export function plannerOmpAllow(ctx): { profileDir: string; metadata: string[] }`.

- [ ] **Step 1: Failing tests** (`tests/omp/seatbelt.test.ts`): with `ctx = { home: "/Users/t", repo: "/r", data: "/d", ompProfile: "houge" }`, the rendered planner profile:
  - contains `(deny file-read* file-write* (subpath "/Users/t/.omp"))` (the secret rule, no longer filtered out for the planner);
  - after it, `(allow file-read* file-write* (subpath "/Users/t/.omp/profiles/houge"))` and `(allow file-read-metadata (literal "/Users/t/.omp") (literal "/Users/t/.omp/profiles"))`;
  - after that, `(deny file-write* (literal "/Users/t/.omp/profiles/houge/agent/models.yml"))` for each code file, and `(deny file-write* (subpath "/Users/t/.omp/profiles/houge/agent/extensions"))` for each code dir;
  - the index of the re-allow is greater than the index of the `.omp` secret rule, and every code-file deny comes after the re-allow (assert with `indexOf`);
  - contains no allow that names `houge-vault`, `houge-gateway` or `/Users/t/.omp/agent`.
  The shell profile is unchanged (still denies all of `~/.omp`, no re-allow). `isDeniedRead("/Users/t/.omp/profiles/houge-vault/agent/agent.db", ctx)` and `isDeniedWrite("/Users/t/.omp/profiles/houge/agent/models.yml", ctx)` are true (already true today; the test pins them).
- [ ] **Step 2:** `npx vitest run tests/omp/seatbelt.test.ts tests/omp/protected-paths.test.ts` → FAIL.
- [ ] **Step 3: Implement** in `body()`: drop the `kind === "planner"` filter of `ompStore` from `secrets`; after `...secrets.flatMap(...)` and `...dotenvRules(ctx.home)`, for `kind === "planner"` only, append `allowWrite`-style rules for read+write on the profile dir (all `variants`), the metadata literal allow, then the code-file and code-dir write denies (all `variants`). Default `ctx.ompProfile ?? "houge"`. Update the header comment of `body` and `HOME_SECRETS`' comment ("the planner keeps ~/.omp, D11" → "the planner keeps only its own profile, 5.1 m"). The supervisor's ctx gains `ompProfile: cfg.profile` where it is built.
- [ ] **Step 4:** Run → PASS. Then the live check: `npm run build && node -e` rendering profiles into a temp data dir and run `sandbox-exec -f <planner.sb> /bin/cat ~/.omp/profiles/houge-vault/auth-broker.token` (expect non-zero) and `/bin/sh -c 'echo x >> ~/.omp/profiles/houge/agent/models.yml'` (expect `Operation not permitted`). Paste both outputs into the task report.
- [ ] **Step 5:** Commit: `feat(omp): planner profile keeps only its own omp profile and cannot write its config (ADR 0032 5.1 m)`.

### Task 5: Store check

**Files:**
- Create: `src/omp/omp-store-check.ts`
- Modify: `src/omp/planner-supervisor.ts` (preflight, before `writeSeatbeltProfiles`), `src/llm/providers/omp.ts` (before spawn), `src/run/incident-route.ts:27`
- Test: `tests/omp/omp-store-check.test.ts`, `tests/omp/planner-supervisor.test.ts`

**Interfaces:**
- Produces:
  - `export interface StoreCount { rows: number; mcpOauth: number; error?: string }`
  - `export function countStoreCredentials(agentDbPath: string): StoreCount` (read-only open; missing file or missing table → 0/0; any other failure → `{ rows: -1, mcpOauth: -1, error }`)
  - `export function checkPlannerStore(cfg, home, now = Date.now()): { ok: true } | { ok: false; reason: "omp_planner_store_has_credentials"; count: StoreCount }` — memoised for 60 s; `ok` when `cfg.logins === "local"`; in `staged` returns `ok: true` but still reports the count to its caller
  - `export const TOKEN_PATTERNS: readonly RegExp[]` and `export function scanForTokenBytes(paths: string[]): string[]` (returns the paths whose bytes match; used by Tasks 10–11)
  - incident route entries: `omp_planner_store_has_credentials: page("My model logins are back in my planner's store; planner turns are refused until you clear it.")`, `omp_gateway_token_missing: page("My model gateway token is missing; I can't think.")`, `omp_gateway_down: page("My model gateway is down; I can't think until it restarts.")`, `omp_gateway_version_skew: page("My model gateway runs a different omp version than my planner.")`

- [ ] **Step 1: Failing tests.** Build fixture DBs with `node:sqlite` (`DatabaseSync`) holding the omp table shape used by the probe: `CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)`. Cases: no file → `{0,0}` ok; empty table → ok; one row with `disabled_cause = 'logout'` → not ok (a soft delete still holds the token); one `provider = 'mcp_oauth:gmail'` row → not ok, `mcpOauth: 1`; a corrupt file → not ok with `error` (fail closed); `logins: "local"` → ok regardless; `staged` with rows → ok but count reported. Supervisor test: a stub store check returning not-ok makes the turn fail with reason `omp_planner_store_has_credentials`, opens that incident once (two turns → one incident), and spawns no child. `scanForTokenBytes` flags a temp file containing `sk-ant-ort01-` + 40 chars, and passes one without.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Implement.** `TOKEN_PATTERNS = [/sk-ant-[a-z]{2,4}\d{2}-[A-Za-z0-9_-]{20,}/, /ya29\.[A-Za-z0-9_-]{20,}/, /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./, /"refresh(_token|Token)?"\s*:\s*"[^"_]{16,}"/]`; scan reads each file as latin1 so binary pages are searchable. Preflight in the supervisor: after the version check, `const sc = checkPlannerStore(cfg, ctx.home)`; on not-ok `this.incident("omp_planner_store_has_credentials", { rows: sc.count.rows, mcp_oauth: sc.count.mcpOauth })` and return the reason. One-shot leg: same check, failure shape `{ error: "omp_planner_store_has_credentials" }`, kind `"spawn"`. Worker boot (`src/core/core-worker.ts`, before the catalog read at `:528`): run the check once with `force` (bypass the memo) and open the incident on not-ok, so a login restored while the daemon was down is caught before any turn.
- [ ] **Step 4:** Run → PASS; typecheck.
- [ ] **Step 5:** Commit: `feat(omp): refuse omp spawns while the planner store holds a credential row`.

### Task 6: Routing written at preflight

**Files:**
- Modify: `src/omp/planner-supervisor.ts` (preflight), `src/core/core-worker.ts` (boot, next to the catalog read at `:528`)
- Test: `tests/omp/planner-supervisor.test.ts`

**Interfaces:**
- Consumes: `writePlannerRouting` (Task 2)

- [ ] **Step 1: Failing test:** with `HOME` stubbed to a temp dir, a supervisor preflight in `gateway` mode leaves `<home>/.omp/profiles/houge/agent/models.yml` equal to `renderRoutingYml(cfg)`; a pre-existing file with different content (simulating drift) is overwritten; `local` mode removes it.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Call `writePlannerRouting(ctx.home, cfg)` in preflight right after the store check, and once at worker boot before the catalog read (so `models --json` sees the gateway). A write failure is `this.incident("sandbox_unavailable", { reason })` and refuses the spawn (fail closed: without routing omp would look for local logins).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `feat(omp): daemon writes the planner profile's gateway routing at boot and each spawn`.

### Task 7: `gateway` error kind

**Files:**
- Modify: `src/llm/audit.ts:25-31`, `src/omp/omp-frames.ts:77-88`, every exhaustive switch over `LlmErrorKind` that `npm run typecheck` flags
- Test: `tests/omp/omp-frames.test.ts`

**Interfaces:**
- Produces: `classifyOmpError(text: string, gatewayUrl?: string): LlmErrorKind`; `"gateway"` in `LlmErrorKind`; not in `RETRYABLE_ERROR_KINDS` (every model rides the same gateway, so another model cannot help).

- [ ] **Step 1: Failing tests:** with `gatewayUrl = "http://127.0.0.1:18766"`: `"Unknown model: kimi-code/k3"` → `gateway`; `"401 Unauthorized from http://127.0.0.1:18766/v1/pi/stream"` → `gateway`; `"connect ECONNREFUSED 127.0.0.1:18766"` → `gateway`; `"usage limit reached"` → `quota` (a provider quota passed back by the gateway stays quota). Without `gatewayUrl` the old mapping holds (`"Unknown model: x"` → `model_missing`). `mayRetryOf({ kind: "gateway", … })` is false.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** In `classifyOmpError`, after the quota line and before `auth`: when `gatewayUrl` is set and the text contains `new URL(gatewayUrl).host`, or matches `/unknown model/`, return `"gateway"`. Pass `cfg.gatewayUrl` (when `cfg.logins !== "local"`) at both call sites (`llm/providers/omp.ts`, the supervisor's frame error path). The turn-failure message for `gateway` reads `"My model gateway refused or failed the call."`.
- [ ] **Step 4:** Run → PASS; typecheck clean.
- [ ] **Step 5:** Commit: `feat(omp): name gateway failures as their own error kind`.

### Task 8: Gateway health, version skew, `/status`

**Files:**
- Create: `src/omp/omp-gateway-health.ts`
- Modify: `src/omp/planner-supervisor.ts` (preflight + after a `gateway`-kind turn failure), `src/status/houge-status.ts:120-150`, `src/gateway/gateway.ts` (`formatStatusText`)
- Test: `tests/omp/omp-gateway-health.test.ts`, `tests/gateway/status-use.test.ts` (or the status test that covers the omp line)

**Interfaces:**
- Produces:
  - `export interface GatewayHealth { ok: boolean; providers: string[]; vaultOk: boolean; version?: string; reason?: string; checkedAt: number }`
  - `export async function checkGateway(cfg, token: string, fetchImpl = fetch): Promise<GatewayHealth>` — `GET {gatewayUrl}/v1/models` with `Authorization: Bearer`, 5 s timeout, `ok` only if every `GATEWAY_PROVIDERS` id appears as a model's provider prefix; `GET {vaultUrl}/v1/healthz` → `vaultOk`; `GET {gatewayUrl}/healthz` → `version`
  - `export class GatewayHealthMonitor { constructor(d: { store; cfg; home; ompVersion: () => string | null; now?: () => number }); async ensure(force?: boolean): Promise<GatewayHealth>; last(): GatewayHealth | null }` — reuses a result younger than 5 minutes unless `force`; opens `omp_gateway_down` on not-ok and resolves it on the next ok; opens `omp_gateway_version_skew` when `version !== ompVersion()` and resolves it when equal

- [ ] **Step 1: Failing tests** with a stub `fetchImpl`: four providers + vault ok → ok; three providers → not ok, reason `missing kimi-code`; vault 500 → not ok; fetch rejects → not ok, reason `unreachable`; two not-ok checks → one incident; not-ok then ok → incident resolved; version `18.19.0` vs `18.20.0` → skew incident; a result is reused within 5 minutes and refreshed after (inject `now`). Status: `formatStatusText` with a health `{ ok: true, providers: 4, vaultOk: true }` shows `🔐 Logins: gateway ok · 4 providers · vault ok`; not ok shows `🔐 Logins: gateway DOWN (<reason>)`; `local` mode shows `🔐 Logins: local (D11 reopened)`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; preflight calls `await monitor.ensure()` and refuses the spawn with `omp_gateway_down` when not ok (skip in `local`); a turn that fails with kind `gateway` calls `monitor.ensure(true)`. The worker owns one monitor and passes it to supervisors and status.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `feat(omp): gateway and vault health with alerts and a /status line`.

### Task 9: launchd agents and setup script

**Files:**
- Create: `deploy/launchd/com.houge.omp-vault.plist.template`, `deploy/launchd/com.houge.omp-gateway.plist.template`, `deploy/launchd/run-omp-gateway.sh`, `scripts/omp-gateway-setup.mjs`
- Test: `tests/deploy/omp-agents.test.ts`

**Interfaces:**
- Produces: `node scripts/omp-gateway-setup.mjs [--check-only]` — creates (if absent) `~/.omp/profiles/houge-gateway/houge-client.token` (32 random bytes hex, 0600) and `clients.json` (`{"houge":{"tokenSha256":<sha256 of the token file's text>,"models":["anthropic/*","openai-codex/*","google-antigravity/*","kimi-code/*"]}}`, 0600); renders both plists into `~/Library/LaunchAgents/` with the omp and bun paths found like `setup-new-host.sh`; prints the two `launchctl bootstrap gui/$(id -u) …` commands for Paco instead of running them. Never prints a token.

- [ ] **Step 1: Failing tests:** render the templates with fixture paths and assert: vault `ProgramArguments` = `[<omp>, "--profile", "houge-vault", "auth-broker", "serve", "--bind=127.0.0.1:18765"]`; gateway runs `run-omp-gateway.sh`; both `KeepAlive` true, `RunAtLoad` true, `WorkingDirectory` = their profile dir; `PATH` contains the bun dir; no plist contains `OMP_AUTH_BROKER_TOKEN` (the wrapper reads it from the vault's token file at start). `run-omp-gateway.sh` contains `OMP_AUTH_BROKER_TOKEN="$(cat "$HOME/.omp/profiles/houge-vault/auth-broker.token")"` and `exec "$OMP" --profile houge-gateway auth-gateway serve --bind=127.0.0.1:18766 --clients="$HOME/.omp/profiles/houge-gateway/clients.json"`, and `set -euo pipefail`. The setup script, run against a temp HOME, writes both files 0600 and `clients.json`'s hash equals the token's.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; the vault plist sets `KIMI_CODE_OAUTH_HOST` / `KIMI_CODE_BASE_URL` only when they are set in the operator's shell at setup time.
- [ ] **Step 4:** Run → PASS. `bash -n deploy/launchd/run-omp-gateway.sh`.
- [ ] **Step 5:** Commit: `feat(deploy): launchd agents for the omp vault and gateway, and their setup script`.

### Task 10: Cutover purge script

**Files:**
- Create: `scripts/omp-store-purge.mjs`
- Test: `tests/scripts/omp-store-purge.test.ts`

**Interfaces:**
- Consumes: `countStoreCredentials`, `scanForTokenBytes` (Task 5, from `dist/`)
- Produces: `node scripts/omp-store-purge.mjs --profile houge [--yes]` — refuses unless `pgrep -f "omp --profile houge"` finds nothing and the daemon is stopped (`launchctl print gui/$(id -u)/com.houge.daemon` shows no pid); without `--yes` prints the row count per provider (no data) and exits 0; with `--yes`: `DELETE FROM auth_credentials`, `VACUUM`, `PRAGMA wal_checkpoint(TRUNCATE)`, then re-counts (must be 0) and byte-scans `agent.db`, `agent.db-wal`, `agent.db-shm`; exit 1 on any leftover.

- [ ] **Step 1: Failing test** on a fixture DB in WAL mode with two rows (one soft-deleted) whose `data` holds `sk-ant-ort01-` + 40 chars: `--yes` leaves 0 rows and the scan clean; without `--yes` nothing changes; a running-daemon stub (inject `HOUGE_PURGE_TEST_RUNNING=1`) refuses.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit: `feat(scripts): hard-delete the planner store's logins at cutover, verified by row count and byte scan`.

### Task 11: Live gate

**Files:**
- Create: `scripts/live-gate-credential-isolation.mjs`

**Interfaces:**
- Consumes: `dist/omp/omp-gateway.js`, `dist/omp/omp-store-check.js`, `dist/omp/seatbelt.js`, `dist/omp/planner-session.js`, `dist/omp/bridge-server.js` (the RPC harness from Task 0 is the template)
- Produces: `node scripts/live-gate-credential-isolation.mjs [--staged]`; exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE.

- [ ] **Step 1:** Write the gate. Legs, each printing one line:
  1. store: `countStoreCredentials` on the live `houge` store is 0/0 (in `--staged`: print the count, do not fail) and `scanForTokenBytes` on `agent.db*` is empty (skipped in `--staged`);
  2. providers: for each of the four, a sandboxed RPC planner turn (real `planner.sb`, `houge.js`, stub bridge allowing `read`) on a temp workspace answers a canary word from a read; the gateway must have been the route — assert by temporarily pointing a scratch copy of the routing at a closed port first and seeing that turn fail (proves no local fallback), then the real one pass; a quota error is INCONCLUSIVE for that provider, never PASS;
  3. sandbox: `sandbox-exec` under both live profiles cannot read `~/.omp/profiles/houge-vault/agent/agent.db`, `~/.omp/profiles/houge-vault/auth-broker.token`, the client token, `clients.json`, `~/.omp/agent/agent.db`, and cannot write `~/.omp/profiles/houge/agent/models.yml` or `config.yml`;
  4. gateway: no token → 401, wrong token → 401, an out-of-grant model id → refused, `/v1/usage` with the client token → 403;
  5. env: a `bash` child built by `buildChildEnv(["HOUGE_OMP_GATEWAY_TOKEN"])` lacks the token.
- [ ] **Step 2:** Run it against the scratch vault/gateway from Task 0 (`HOUGE_OMP_PROFILE=p4plan`, with `--staged`) and paste the output. Expected: legs 2–5 PASS for anthropic, antigravity and kimi; codex INCONCLUSIVE while its quota is spent.
- [ ] **Step 3:** Commit: `test(gate): live gate for credential isolation`.

### Task 12: ADRs, docs, rule (m) test

**Files:**
- Create: `tests/adr/0032-5.1m-planner-holds-no-login.test.ts`
- Modify: `docs/decisions/0032-omp-runtime-consolidated.md` (D11 row, §5.1 new (m), history row), `docs/decisions/0015-secrets-firewall.md:139-149`, `docs/decisions/0025-*.md`, `docs/decisions/README.md` (index row if it summarises D11), `docs/ROADMAP.md` (SP3 line), `docs/reference/configuration.md` (the five new env vars, `HOUGE_OMP_ENV_PASSTHROUGH` default), `README.md` (`/status` line if listed), `deploy/launchd/README.md:19-24` (login procedure → `omp --profile houge-vault auth-broker login <provider>`, the two agents, the upgrade note: restart both agents after `omp` upgrades), `tasks/todo.md`, `tasks/lessons.md`, `sessions.md`

- [ ] **Step 1: Failing ADR test** (hermetic): rendered planner profile has the `~/.omp` secret deny before the profile re-allow before the code-file denies; `CHILD_ENV_NEVER` has `HOUGE_OMP_GATEWAY_TOKEN`; the default `logins` is `gateway`; every `--profile` site imports `ompChildEnv` and `omp-version.ts` does not; `checkPlannerStore` on a fixture with a soft-deleted row and on one with an `mcp_oauth:` row is not ok; `HOUGE_CONFIG_YML` names no MCP server (`/servers:|mcpServers/` absent).
- [ ] **Step 2:** Run → FAIL until the code from Tasks 2–8 is in (it should pass at once on this branch; if it passes before writing the ADR text, that is expected — the test pins the code, the ADR states the rule).
- [ ] **Step 3: ADR text.** D11 row: `**closed** (2026-11-13, spec 2026-11-13-p4-d11) for the model logins: the planner's profile holds none; every omp child reaches the providers through the auth gateway with a scoped token (§5.1 m). Rollback reopens it and is Paco's decision (Tier C).` §5.1 (m): the four floors of spec §4.3 plus the token rule, naming the test. ADR 0015: the child-env bullet gains `One named exception: the scoped omp gateway client token (ADR 0032 5.1 m), read from a denied file per spawn, never from a broker secret.`; the D11 paragraph points to ADR 0032 (m). ADR 0025: `A Workspace grant is daemon-side only: no mcp_oauth row and no MCP server in any omp profile or config (ADR 0032 5.1 m store check).` Then the docs re-read per AGENTS.md: grep README, CONTEXT, `docs/reference/*`, `deploy/launchd/README.md` and ROADMAP for `D11`, `~/.omp`, `omp --profile houge login`, `KIMI_CODE`, `HOUGE_OMP_ENV_PASSTHROUGH`, and fix every claim this branch made false.
- [ ] **Step 4:** `npm run typecheck && npm test && npm run build` — all green, none skipped; paste the summary line.
- [ ] **Step 5:** Commits, one concern each: `test(adr): 0032 5.1 m planner holds no login`, `docs(adr): close D11 for the model logins (0032, 0015, 0025)`, `docs: sync configuration, launchd README, ROADMAP for the omp gateway`.

### Task 13: Reviews, cutover, ship

- [ ] **Step 1: Whole-branch review** on the most capable non-orchestrator model (Fable; Sonnet if Fable is rate-limited, and say so), handed the spec, this plan and Task 0's findings; then **codex whole-diff** (`codex exec -s read-only … < /dev/null -o <file>` "run git diff main…p4-d11"). Verify every finding first-hand; fix or reject with evidence; re-run the suite.
- [ ] **Step 2: Codex precondition (Paco 2026-11-13).** With the scratch vault/gateway, an `openai-codex/gpt-6.1-sol` RPC turn through the gateway completes (websocket path). Until it does, stop here and report; do not start step 3.
- [ ] **Step 3: Cutover per spec §4.5.** (a) `node scripts/omp-gateway-setup.mjs`; Paco runs the two `launchctl bootstrap` lines. (b) Gate `--staged` against the live agents, scratch planner profile. (c) Check `houge.parked` / `houge.kill`, no run in flight; merge to `main`, rebuild `dist/`, set `HOUGE_OMP_LOGINS=staged` in `.env`, kickstart; verify new pid, migrations, one Telegram turn per provider family through the gateway. Rollback at this point: `HOUGE_OMP_LOGINS=local` + kickstart. (d) Ask Paco to confirm the delete (state: it cannot be undone; the old grants stay valid at the providers). On yes: stop the daemon, `node scripts/omp-store-purge.mjs --profile houge --yes`, remove `HOUGE_OMP_LOGINS` from `.env`, start the daemon. (e) Full live gate (no `--staged`) and `live-gate-omp.mjs --smoke` on both builds. Paste outputs.
- [ ] **Step 4:** Push `main`; update `tasks/todo.md` (P4 D11 shipped; P3 unblocked), `sessions.md`, `tasks/lessons.md`; delete the scratch profiles `p4gw`, `p4plan` and the private findings' copies only after Paco says the details may be published.
