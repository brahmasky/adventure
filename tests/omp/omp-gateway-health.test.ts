import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { renderRoutingYml } from "../../src/omp/omp-gateway.js";
import { ompLoginsBoot, reportStoreVerdict } from "../../src/omp/omp-gateway-health.js";
import { checkPlannerStore } from "../../src/omp/omp-store-check.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };

let root: string; let tmp: string; let store: RunStore;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "houge-health-")); tmp = join(root, "tmp"); store = RunStore.openInMemory(); });
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

function addLogin(): void {
  mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
  const db = new DatabaseSync(join(root, "profiles", "houge", "agent", "agent.db"));
  db.exec("CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)");
  db.exec("INSERT INTO auth_credentials VALUES ('a','anthropic','{}',NULL,1)");
  db.close();
}
const kinds = () => store.listOpenIncidents().map((i) => i.kind);
const boot = (logins: string) => ompLoginsBoot({ store, cfg: resolveOmpConfig({ HOUGE_OMP_LOGINS: logins }), root, tmpDir: tmp });

describe("ompLoginsBoot (ADR 0032 D11)", () => {
  it("gateway mode: writes the routing file the planner profile reads, and opens nothing on a clean store", () => {
    boot("gateway");
    expect(readFileSync(join(root, "profiles", "houge", "agent", "models.yml"), "utf8")).toBe(renderRoutingYml(resolveOmpConfig({})));
    expect(kinds()).toEqual([]);
  });

  it("gateway mode with a login in the planner store opens omp_planner_store_has_credentials, counts only", () => {
    addLogin();
    boot("gateway");
    const [inc] = store.listOpenIncidents();
    expect(inc?.kind).toBe("omp_planner_store_has_credentials");
    expect(JSON.parse(inc!.detail_json)).toEqual({ rows: 1, mcp_oauth: 0, env_file: false });
  });

  it("staged opens omp_logins_not_gateway with the mode; a later gateway boot resolves it", () => {
    boot("staged");
    expect(store.listOpenIncidents().map((i) => [i.kind, JSON.parse(i.detail_json)])).toEqual([["omp_logins_not_gateway", { mode: "staged" }]]);
    boot("gateway");
    expect(kinds()).toEqual([]);
  });

  it("local opens omp_logins_not_gateway and removes the routing file", () => {
    boot("gateway");
    boot("local");
    expect(kinds()).toEqual(["omp_logins_not_gateway"]);
    expect(existsSync(join(root, "profiles", "houge", "agent", "models.yml"))).toBe(false);
  });

  it("reporting the same refusal twice opens one incident; an ok verdict resolves it", () => {
    addLogin();
    const cfg = resolveOmpConfig({});
    const bad = checkPlannerStore(cfg, root, { force: true });
    reportStoreVerdict(store, bad); reportStoreVerdict(store, bad);
    expect(kinds()).toEqual(["omp_planner_store_has_credentials"]);
    reportStoreVerdict(store, { ok: true, count: { rows: 0, mcpOauth: 0 } });
    expect(kinds()).toEqual([]);
  });

  it("a routing write that fails does not stop the boot", () => {
    writeFileSync(join(root, "profiles"), "not a dir");
    expect(() => boot("gateway")).not.toThrow();
  });
});

describe("omp root override (outside a test run)", () => {
  it("a non-default root opens omp_logins_not_gateway{omp_root_override} even in gateway mode", () => {
    const saved = process.env.VITEST; delete process.env.VITEST;
    try { boot("gateway"); } finally { process.env.VITEST = saved; }
    expect(store.listOpenIncidents().map((i) => [i.kind, JSON.parse(i.detail_json)])).toEqual([["omp_logins_not_gateway", { reason: "omp_root_override" }]]);
  });
});

describe("boot fixes (review round 1)", () => {
  it("the boot check bypasses the 60 s memo: a login planted after an ok verdict is seen", () => {
    const cfg = resolveOmpConfig({});
    expect(checkPlannerStore(cfg, root).ok).toBe(true); // memoised
    addLogin();
    boot("gateway");
    expect(kinds()).toEqual(["omp_planner_store_has_credentials"]);
  });

  it("reporting unreadable after has_credentials leaves only the newer incident open", () => {
    addLogin();
    reportStoreVerdict(store, checkPlannerStore(resolveOmpConfig({}), root, { force: true }));
    reportStoreVerdict(store, { ok: false, reason: "omp_planner_store_unreadable", error: "x", code: "ERR_SQLITE_ERROR" });
    expect(kinds()).toEqual(["omp_planner_store_unreadable"]);
  });

  it("the mode incident follows the mode: staged then local updates the detail", () => {
    boot("staged"); boot("local");
    expect(store.listOpenIncidents().map((i) => JSON.parse(i.detail_json))).toEqual([{ mode: "local" }]);
  });

  it("an unreadable store logs the error code only, never a message or a path", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      reportStoreVerdict(store, { ok: false, reason: "omp_planner_store_unreadable", error: `cannot open ${root}/profiles/houge/agent/agent.db`, code: "ERR_SQLITE_ERROR" });
      const logged = spy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).toContain("ERR_SQLITE_ERROR");
      expect(logged).not.toContain(root);
    } finally { spy.mockRestore(); }
  });

  it("the omp root override page text does not claim a mode", async () => {
    const { INCIDENT_ROUTE } = await import("../../src/run/incident-route.js");
    expect(INCIDENT_ROUTE.omp_logins_not_gateway.says).toBe("My model logins are not behind the gateway.");
  });
});

// ---- Task 8: gateway and vault health monitor (ADR 0032 D11). Fixtures are the shapes captured from omp 18.19.0. ----
import { chmodSync } from "node:fs";
import { gatewayTokenPath } from "../../src/omp/omp-gateway.js";
import { GatewayHealthMonitor, checkGateway, gatewayLoginsLine, installGatewayMonitor, gatewayMonitor } from "../../src/omp/omp-gateway-health.js";

const TOKEN = "test-gateway-token-0123456789";
const gwCfg = () => resolveOmpConfig({ HOUGE_OMP_LOGINS: "gateway" });
const model = (owned_by: string) => ({ id: `${owned_by}/m`, object: "model", owned_by, api: "x", display_name: "m", input_modalities: ["text"], context_length: 1, max_output_tokens: 1 });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
interface Rig { providers: string[]; modelsStatus: number | "refused"; vaultStatus: number | "refused"; version: string; calls: string[]; auth: (string | null)[] }
function rig(over: Partial<Rig> = {}): { r: Rig; fetchImpl: typeof fetch } {
  const r: Rig = { providers: ["anthropic", "openai-codex", "google-antigravity", "kimi-code"], modelsStatus: 200, vaultStatus: 200, version: "18.19.0", calls: [], auth: [], ...over };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url); r.calls.push(`${u.port}${u.pathname}`);
    const h = new Headers(init?.headers); r.auth.push(h.get("authorization"));
    if (u.port === "18765") { if (r.vaultStatus === "refused") throw new TypeError("fetch failed"); return r.vaultStatus === 200 ? json(200, { ok: true, version: r.version }) : json(r.vaultStatus, { error: "x" }); }
    if (u.pathname === "/healthz") { if (r.modelsStatus === "refused") throw new TypeError("fetch failed"); return json(200, { ok: true, version: r.version }); }
    if (r.modelsStatus === "refused") throw new TypeError("fetch failed");
    if (r.modelsStatus === 401) return json(401, { error: "unauthorized" });
    if (r.modelsStatus !== 200) return json(r.modelsStatus, { error: "boom" });
    return json(200, { object: "list", data: r.providers.flatMap((p) => [model(p), model(p)]) });
  }) as unknown as typeof fetch;
  return { r, fetchImpl };
}
function writeToken(text = TOKEN): void {
  const p = gatewayTokenPath(root, gwCfg());
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${text}\n`, { mode: 0o600 }); chmodSync(p, 0o600);
}
function monitor(fetchImpl: typeof fetch, over: { logins?: string; ompVersion?: () => string | null; now?: () => number; redact?: (v: string) => void } = {}): GatewayHealthMonitor {
  return new GatewayHealthMonitor({ store, cfg: resolveOmpConfig({ HOUGE_OMP_LOGINS: over.logins ?? "gateway" }), root, ompVersion: over.ompVersion ?? (() => "18.19.0"),
    ...(over.redact ? { redact: over.redact } : {}), ...(over.now ? { now: over.now } : {}), fetchImpl });
}
const incident = (kind: string) => store.listOpenIncidents().find((i) => i.kind === kind);

describe("checkGateway", () => {
  it("reads providers from owned_by, the vault, and the version", async () => {
    const { r, fetchImpl } = rig();
    const h = await checkGateway(gwCfg(), TOKEN, fetchImpl);
    expect(h).toMatchObject({ reachable: true, tokenAccepted: true, vaultOk: true, version: "18.19.0" });
    expect([...h.providers].sort()).toEqual(["anthropic", "google-antigravity", "kimi-code", "openai-codex"]);
    expect(h.reason).toBeUndefined();
    expect(r.auth[r.calls.indexOf("18766/v1/models")]).toBe(`Bearer ${TOKEN}`);
  });
  it("a refused connection is unreachable; a 401 is reachable with a rejected token", async () => {
    expect(await checkGateway(gwCfg(), TOKEN, rig({ modelsStatus: "refused" }).fetchImpl)).toMatchObject({ reachable: false, tokenAccepted: false });
    expect(await checkGateway(gwCfg(), TOKEN, rig({ modelsStatus: 401 }).fetchImpl)).toMatchObject({ reachable: true, tokenAccepted: false });
  });
  it("a gateway 500 on /v1/models is not reachable-and-fine", async () => {
    expect(await checkGateway(gwCfg(), TOKEN, rig({ modelsStatus: 500 }).fetchImpl)).toMatchObject({ reachable: false });
  });
  it("a missing provider names it; a vault 500 is vaultOk false", async () => {
    const h = await checkGateway(gwCfg(), TOKEN, rig({ providers: ["anthropic", "openai-codex", "google-antigravity"] }).fetchImpl);
    expect(h.reason).toBe("missing kimi-code");
    expect((await checkGateway(gwCfg(), TOKEN, rig({ vaultStatus: 500 }).fetchImpl)).vaultOk).toBe(false);
  });
  it("an unparseable /v1/models body is not trusted", async () => {
    const f = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect(await checkGateway(gwCfg(), TOKEN, f)).toMatchObject({ reachable: false });
  });
});

describe("GatewayHealthMonitor", () => {
  beforeEach(() => writeToken());

  it("healthy: no refusal, incidents resolved, redact gets the token exactly once", async () => {
    store.openIncident({ kind: "omp_gateway_down", subject: "omp:gateway", detail: {} });
    const redact = vi.fn(); const m = monitor(rig().fetchImpl, { redact });
    const h = await m.ensure(); await m.ensure(true);
    expect(m.refuses(h)).toBe(false);
    expect(kinds()).toEqual([]);
    expect(redact.mock.calls).toEqual([[TOKEN]]);
  });
  it("connection refused: refuses and opens omp_gateway_down", async () => {
    const m = monitor(rig({ modelsStatus: "refused" }).fetchImpl);
    expect(m.refuses(await m.ensure())).toBe(true);
    expect(kinds()).toContain("omp_gateway_down");
  });
  it("a 401 refuses", async () => {
    const m = monitor(rig({ modelsStatus: 401 }).fetchImpl);
    expect(m.refuses(await m.ensure())).toBe(true);
    expect(kinds()).toContain("omp_gateway_down");
  });
  it("a missing provider opens the incident without refusing, naming it", async () => {
    const m = monitor(rig({ providers: ["anthropic", "openai-codex", "google-antigravity"] }).fetchImpl);
    expect(m.refuses(await m.ensure())).toBe(false);
    expect(JSON.parse(incident("omp_gateway_down")!.detail_json!)).toMatchObject({ reason: "missing kimi-code" });
  });
  it("a vault 500 opens the incident without refusing", async () => {
    const m = monitor(rig({ vaultStatus: 500 }).fetchImpl);
    expect(m.refuses(await m.ensure())).toBe(false);
    expect(kinds()).toContain("omp_gateway_down");
  });
  it("not ok then healthy resolves the incident", async () => {
    const { r, fetchImpl } = rig({ modelsStatus: "refused" });
    const m = monitor(fetchImpl);
    await m.ensure(); expect(kinds()).toContain("omp_gateway_down");
    r.modelsStatus = 200;
    await m.ensure(); expect(kinds()).toEqual([]);
  });
  it("a healthy result is reused for 5 minutes; a not-ok one never", async () => {
    let t = 1_000_000; const { r, fetchImpl } = rig();
    const m = monitor(fetchImpl, { now: () => t });
    await m.ensure(); const n = r.calls.length;
    t += 4 * 60_000; await m.ensure(); expect(r.calls.length).toBe(n);
    t += 2 * 60_000; await m.ensure(); expect(r.calls.length).toBeGreaterThan(n);
    r.modelsStatus = "refused"; await m.ensure(true); const k = r.calls.length;
    await m.ensure(); expect(r.calls.length).toBeGreaterThan(k);
  });
  it("version skew opens and clears, and never refuses", async () => {
    let v: string | null = "18.20.0";
    const m = monitor(rig().fetchImpl, { ompVersion: () => v });
    expect(m.refuses(await m.ensure())).toBe(false);
    expect(kinds()).toContain("omp_gateway_version_skew");
    v = "18.19.0"; await m.ensure(true);
    expect(kinds()).toEqual([]);
  });
  it("no token file: opens omp_gateway_token_missing and refuses; the token returning resolves it", async () => {
    rmSync(gatewayTokenPath(root, gwCfg()));
    const m = monitor(rig().fetchImpl);
    expect(m.refuses(await m.ensure())).toBe(true);
    expect(kinds()).toContain("omp_gateway_token_missing");
    writeToken(); expect(m.refuses(await m.ensure())).toBe(false);
    expect(kinds()).toEqual([]);
  });
  it("local: returns null, checks nothing, never refuses", async () => {
    const { r, fetchImpl } = rig();
    const m = monitor(fetchImpl, { logins: "local" });
    const h = await m.ensure(true);
    expect(h).toBeNull(); expect(m.refuses(h)).toBe(false); expect(r.calls).toEqual([]);
  });
  it("concurrent forced checks share one in-flight check", async () => {
    const { r, fetchImpl } = rig(); const m = monitor(fetchImpl);
    await Promise.all([m.ensure(true), m.ensure(true), m.ensure(true)]);
    expect(r.calls.filter((c) => c === "18766/v1/models")).toHaveLength(1);
  });
  it("never rejects, even on a closed store", async () => {
    const m = monitor(rig({ modelsStatus: "refused" }).fetchImpl);
    store.close();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try { expect(m.refuses(await m.ensure(true))).toBe(true); } finally { spy.mockRestore(); }
    store = RunStore.openInMemory(); // afterEach closes it
  });
  it("tokenSeen(missing) opens and resolves the token incident (the one-shot hook)", () => {
    const m = monitor(rig().fetchImpl);
    m.tokenSeen(true); expect(kinds()).toContain("omp_gateway_token_missing");
    m.tokenSeen(false); expect(kinds()).toEqual([]);
  });
  it("the token never reaches an incident detail or a log line", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = monitor(rig({ modelsStatus: 401 }).fetchImpl); await m.ensure();
    const all = JSON.stringify(store.listOpenIncidents()) + JSON.stringify(spy.mock.calls);
    spy.mockRestore();
    expect(all).not.toContain(TOKEN);
  });
});

describe("gatewayLoginsLine (/status)", () => {
  const healthy = { reachable: true, tokenAccepted: true, providers: ["a", "b", "c", "d"], vaultOk: true, checkedAt: 1 };
  it("renders each mode", () => {
    expect(gatewayLoginsLine("gateway", healthy)).toBe("🔐 Logins: gateway ok · 4 providers · vault ok");
    expect(gatewayLoginsLine("gateway", { ...healthy, reachable: false, tokenAccepted: false, reason: "gateway unreachable" })).toBe("🔐 Logins: gateway DOWN (gateway unreachable)");
    expect(gatewayLoginsLine("gateway", { ...healthy, vaultOk: false })).toBe("🔐 Logins: gateway ok · 4 providers · vault DOWN");
    expect(gatewayLoginsLine("gateway", null)).toBe("🔐 Logins: gateway not checked yet");
    expect(gatewayLoginsLine("staged", healthy)).toBe("🔐 Logins: STAGED (store check not enforced)");
    expect(gatewayLoginsLine("local", null)).toBe("🔐 Logins: local (D11 reopened)");
  });
  it("the installed monitor is process-wide and replaceable", () => {
    const m = monitor(rig().fetchImpl); installGatewayMonitor(m);
    expect(gatewayMonitor()).toBe(m); installGatewayMonitor(null); expect(gatewayMonitor()).toBeNull();
  });
});
