import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderRoutingYml } from "../../src/omp/omp-gateway.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { OMP_PROFILE_STATE_DIRS } from "../../src/omp/protected-paths.js";
import { setSharedOmpVersionCacheForTest } from "../../src/omp/omp-version-cache.js";
import { createQueuedTurnRun } from "../helpers/runs.js";
import { cleanups, fakeSession, harness, req, type Outcome } from "../helpers/supervisor-harness.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };

afterEach(async () => { vi.unstubAllEnvs(); setSharedOmpVersionCacheForTest(null); for (const c of cleanups.splice(0)) await c(); });

const failedOf = (o: Outcome, run_id: string) => o.failed.find((f) => (f as { run_id: string }).run_id === run_id) as { error_type: string; error_ref: string } | undefined;
const incidentKinds = (o: Outcome) => o.incidents.map((i) => (i as { k: string }).k);
const PREFLIGHT = { skipPreflightForTest: false as const };

/** The harness's ctx.ompRoot is `<data>/.omp`; the planner profile is `houge`. */
function planted(data: string, rows: number, schema = true): void {
  const dir = join(data, ".omp", "profiles", "houge", "agent");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "agent.db"));
  db.exec(schema ? "CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)" : "CREATE TABLE other (x INTEGER)"); // no schema: tables but no auth_credentials
  for (let i = 0; i < rows; i++) db.exec(`INSERT INTO auth_credentials VALUES ('r${i}','anthropic','{}',NULL,${i})`);
  db.close();
}
const modelsYml = (data: string) => join(data, ".omp", "profiles", "houge", "agent", "models.yml");

describe("PlannerSupervisor preflight — planner store and gateway routing (ADR 0032 D11)", () => {
  it("a login in the planner store refuses the turn, spawns no child, and reports the incident on both turns", async () => {
    const session = fakeSession();
    const { store, sup, outcome, data } = harness(session, {}, PREFLIGHT);
    planted(data, 2);
    for (let i = 0; i < 2; i++) {
      const run_id = createQueuedTurnRun(store);
      sup.submit(req(run_id)); await sup.whenIdle();
      expect(failedOf(outcome, run_id)).toMatchObject({ error_type: "planner_exit", error_ref: "omp_planner_store_has_credentials" });
    }
    expect(session.options).toHaveLength(0);
    expect(incidentKinds(outcome)).toEqual(["omp_planner_store_has_credentials", "omp_planner_store_has_credentials"]);
    expect(outcome.incidents[0]).toMatchObject({ d: { chat_id: "42", rows: 2, mcp_oauth: 0, env_file: false } });
  });

  it("a login planted after a clean preflight refuses the next one inside 60 s: every spawn re-checks the store", () => {
    const { sup, data } = harness(fakeSession(), {}, { skipPreflightForTest: true });
    const preflight = () => (sup as never as { preflightLogins(): string | null }).preflightLogins();
    expect(preflight()).toBeNull();
    planted(data, 1);
    expect(preflight()).toBe("omp_planner_store_has_credentials");
  });

  it("outside a test run a set HOUGE_OMP_ROOT refuses every spawn with sandbox_unavailable", async () => {
    const session = fakeSession();
    const { store, sup, outcome } = harness(session, {}, { skipPreflightForTest: true });
    vi.stubEnv("VITEST", "");
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toMatchObject({ error_ref: "sandbox_unavailable" });
    expect(outcome.incidents[0]).toMatchObject({ k: "sandbox_unavailable", d: { reason: "omp_root_override" } });
    expect(session.options).toHaveLength(0);
  });

  it("an unreadable store refuses with its own reason and incident", async () => {
    const session = fakeSession();
    const { store, sup, outcome, data } = harness(session, {}, PREFLIGHT);
    planted(data, 0, false); // a store without the table: fail closed
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toMatchObject({ error_ref: "omp_planner_store_unreadable" });
    expect(incidentKinds(outcome)).toEqual(["omp_planner_store_unreadable"]);
    expect(session.options).toHaveLength(0);
  });

  it("staged mode spawns normally with rows in the store", async () => {
    const { store, sup, outcome, data } = harness(fakeSession(), { HOUGE_OMP_LOGINS: "staged" }, { skipPreflightForTest: true });
    planted(data, 3);
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toBeUndefined();
    expect(outcome.done).toHaveLength(1);
  });

  it("a clean store tells the sink so the open store incident can resolve", async () => {
    let oks = 0;
    const { store, sup } = harness(fakeSession(), {}, { skipPreflightForTest: true });
    (sup as never as { d: { outcome: { storeOk?: () => void } } }).d.outcome.storeOk = () => { oks++; };
    sup.submit(req(createQueuedTurnRun(store))); await sup.whenIdle();
    expect(oks).toBe(1);
  });

  it("writes the routing file, overwrites a drifted one, and local removes it", async () => {
    const { store, sup, data } = harness(fakeSession(), {}, { skipPreflightForTest: true });
    mkdirSync(join(data, ".omp", "profiles", "houge", "agent"), { recursive: true });
    writeFileSync(modelsYml(data), "providers: {}\n"); // drifted: the spawn's preflight overwrites it
    sup.submit(req(createQueuedTurnRun(store))); await sup.whenIdle();
    expect(readFileSync(modelsYml(data), "utf8")).toBe(renderRoutingYml(resolveOmpConfig({}), join(data, ".omp")));
    expect(statSync(modelsYml(data)).mode & 0o777).toBe(0o600);

    const local = harness(fakeSession(), { HOUGE_OMP_LOGINS: "local" }, { skipPreflightForTest: true });
    mkdirSync(join(local.data, ".omp", "profiles", "houge", "agent"), { recursive: true });
    writeFileSync(modelsYml(local.data), "stale");
    local.sup.submit(req(createQueuedTurnRun(local.store))); await local.sup.whenIdle();
    expect(existsSync(modelsYml(local.data))).toBe(false);
  });

  it("a routing write that throws refuses the spawn with sandbox_unavailable", async () => {
    const session = fakeSession();
    const { store, sup, outcome, data } = harness(session, {}, { skipPreflightForTest: true });
    mkdirSync(join(data, ".omp", "profiles", "houge", "agent", "models.yml"), { recursive: true }); // a directory cannot be renamed over by a file
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toMatchObject({ error_ref: "sandbox_unavailable" });
    expect(incidentKinds(outcome)).toEqual(["sandbox_unavailable"]);
    expect(session.options).toHaveLength(0);
  });

  it("refuses when the planner profile is the vault or the gateway profile, any case", async () => {
    for (const profile of ["houge-vault", "Houge-Gateway"]) {
      const session = fakeSession();
      const { store, sup, outcome } = harness(session, { HOUGE_OMP_PROFILE: profile }, { skipPreflightForTest: true });
      const run_id = createQueuedTurnRun(store);
      sup.submit(req(run_id)); await sup.whenIdle();
      expect(failedOf(outcome, run_id)).toMatchObject({ error_ref: "sandbox_unavailable" });
      expect(session.options).toHaveLength(0);
    }
  });

  it("refuses when the context's omp root is not the root the child and the store check use", async () => {
    const session = fakeSession();
    const other = mkdtempSync(join(tmpdir(), "hsv-other-")); // writable and clean: only the equality check can refuse
    const { store, sup, outcome } = harness(session, {}, { ctx: { home: other, repo: other, data: other, ompProfile: "houge", ompRoot: other, ompOtherProfiles: ["houge-vault", "houge-gateway"] } });
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toMatchObject({ error_ref: "sandbox_unavailable" });
    expect(session.options).toHaveLength(0);
  });

  it("two harnesses restore HOUGE_OMP_ROOT to its original value, last-in first-out", async () => {
    const before = process.env.HOUGE_OMP_ROOT;
    harness(); harness();
    for (const c of cleanups.splice(0)) await c();
    expect(process.env.HOUGE_OMP_ROOT).toBe(before);
  });

  // planner.sb allows omp only the WAL files of its databases (no rollback journal), so a fresh profile cannot start unless they exist in WAL mode.
  it("creates a missing omp database in WAL mode (header bytes 18-19 = 2, 0600) and never touches an existing one", async () => {
    const { store, sup, data } = harness(fakeSession(), {}, { skipPreflightForTest: true });
    const agent = join(data, ".omp", "profiles", "houge", "agent"); mkdirSync(agent, { recursive: true });
    const keep = join(agent, "models.db"); writeFileSync(keep, "not a database, left exactly as is"); const before = readFileSync(keep);
    sup.submit(req(createQueuedTurnRun(store))); await sup.whenIdle();
    for (const f of ["agent.db", "skill-descriptions.db", "history.db"]) {
      const bytes = readFileSync(join(agent, f));
      expect([bytes[18], bytes[19]], f).toEqual([2, 2]);
      expect(statSync(join(agent, f)).mode & 0o777, f).toBe(0o600);
    }
    expect(readFileSync(keep).equals(before)).toBe(true);
  });

  it("creates omp's pinned state dirs on the planner profile so the Seatbelt pins have something to pin", async () => {
    const { store, sup, data } = harness(fakeSession(), {}, { skipPreflightForTest: true });
    sup.submit(req(createQueuedTurnRun(store))); await sup.whenIdle();
    for (const d of ["agent", ...OMP_PROFILE_STATE_DIRS]) expect(statSync(join(data, ".omp", "profiles", "houge", d)).isDirectory()).toBe(true);
  });
});

describe("PlannerSupervisor preflight — gateway health (ADR 0032 D11)", () => {
  const monitorOf = (refuse: boolean, calls: string[] = []) => ({
    ensure: async (force?: boolean) => { calls.push(force ? "forced" : "ensure"); return refuse ? ({ reachable: false, tokenAccepted: false, providers: [], vaultOk: false, checkedAt: 1 }) : null; },
    refuses: (h: unknown) => h !== null
  });

  it("a refusing monitor ends the turn omp_gateway_down and spawns no child", async () => {
    const session = fakeSession();
    const { store, sup, outcome } = harness(session, {}, { ...PREFLIGHT, gatewayMonitor: monitorOf(true) });
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toMatchObject({ error_type: "planner_exit", error_ref: "omp_gateway_down" });
    expect(session.options).toHaveLength(0);
  });

  it("a monitor that does not refuse lets the turn spawn", async () => {
    const calls: string[] = [];
    const { store, sup, outcome } = harness(fakeSession(), {}, { gatewayMonitor: monitorOf(false, calls), skipPreflightForTest: true });
    const run_id = createQueuedTurnRun(store);
    sup.submit(req(run_id)); await sup.whenIdle();
    expect(failedOf(outcome, run_id)).toBeUndefined();
    expect(calls).toEqual(["ensure"]);
  });
});
