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
