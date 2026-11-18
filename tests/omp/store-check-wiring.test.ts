import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreWorker } from "../../src/core/core-worker.js";
import { Gateway } from "../../src/gateway/gateway.js";
import { buildTypedTaskEvent } from "../../src/domain/types.js";
import { oneShotAdapter } from "../../src/llm/registry.js";
import { readOmpCatalogResult } from "../../src/omp/model-catalog.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { runOmpContractProbe } from "../../src/omp/omp-contract-probe.js";
import { STORE_INCIDENT_SUBJECT } from "../../src/omp/omp-gateway-health.js";
import { allowRootOverrideForFixture, ompRootOverridden } from "../../src/omp/omp-spawn-gate.js";
import { RunStore } from "../../src/run/run-store.js";
import { drainOutbox, ompWorker, until } from "../helpers/omp-worker.js";
import { pinOmpEnv, shortTmp, useFakeOmp } from "../helpers/omp-env.js";
import { INERT_AGY } from "../helpers/agy-deps.js";
import { plantStore } from "../helpers/planted-store.js";

// The reader chain now ends on an agy leg; with omp refused the walk would reach it, so the leg is latched off (skipped, unaudited).
const AGY_OFF = { ...INERT_AGY, latched: () => true };
pinOmpEnv();
let root: string; let tmp: { dir: string; cleanup: () => void }; let store: RunStore; let worker: CoreWorker | undefined; let savedRoot: string | undefined; let savedChat: string | undefined;
beforeEach(() => {
  savedRoot = process.env.HOUGE_OMP_ROOT; savedChat = process.env.HOUGE_TELEGRAM_CHAT_ID;
  root = mkdtempSync(join(tmpdir(), "houge-wiring-"));
  mkdirSync(join(root, "profiles", "houge-gateway"), { recursive: true });
  writeFileSync(join(root, "profiles", "houge-gateway", "houge-client.token"), "test-gateway-token-0123456789", { mode: 0o600 });
  process.env.HOUGE_OMP_ROOT = root; process.env.HOUGE_TELEGRAM_CHAT_ID = "555";
  tmp = shortTmp("hsw-"); store = RunStore.openInMemory();
});
afterEach(async () => {
  await worker?.shutdownPlanners(); worker = undefined; store.close(); tmp.cleanup(); rmSync(root, { recursive: true, force: true });
  if (savedRoot === undefined) delete process.env.HOUGE_OMP_ROOT; else process.env.HOUGE_OMP_ROOT = savedRoot;
  if (savedChat === undefined) delete process.env.HOUGE_TELEGRAM_CHAT_ID; else process.env.HOUGE_TELEGRAM_CHAT_ID = savedChat;
});

const open = () => store.listOpenIncidents().filter((i) => i.kind.startsWith("omp_planner_store"));

function turnIn(chat: string): string {
  const intake = new Gateway(store).intake(buildTypedTaskEvent({
    source: "telegram", type: "turn", program: "turn", goal: "hi", requested_by: { kind: "user", id: "paco" },
    notify: { kind: "telegram", chat_id: chat }, idempotency_key: `wiring:${chat}:${Math.random()}`, source_reference: "telegram:update:1:message:1"
  }));
  if (!intake.ok) throw new Error("intake failed");
  return intake.run_id;
}

describe("planner store incident wiring through the worker (ADR 0032 D11)", () => {
  it("two chats and the boot raise ONE incident on the shared subject and page once; a clean store resolves it on the next spawn", async () => {
    useFakeOmp({ "*": { rpcText: "ok" } }, tmp.dir);
    plantStore(root, 1);
    worker = ompWorker(store, tmp.dir);
    const a = turnIn("555"), b = turnIn("556");
    worker.submitTurn(a); worker.submitTurn(b);
    await until(() => store.getRunState(a) === "failed" && store.getRunState(b) === "failed");
    worker.bootOmpLogins();
    expect(open().map((i) => [i.kind, i.subject])).toEqual([["omp_planner_store_has_credentials", STORE_INCIDENT_SUBJECT]]);
    expect([...drainOutbox(store).keys()].filter((k) => k.startsWith("incident_opened:"))).toHaveLength(1);

    plantStore(root, 0);
    const c = turnIn("555");
    worker.submitTurn(c);
    await until(() => store.getRunState(c) === "completed");
    expect(open()).toEqual([]);
  });

  it("a store seen unreadable and then holding logins by the planner path alone leaves only the newer incident open", async () => {
    useFakeOmp({ "*": { rpcText: "ok" } }, tmp.dir);
    mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
    writeFileSync(join(root, "profiles", "houge", "agent", "agent.db"), "not a database");
    worker = ompWorker(store, tmp.dir);
    const a = turnIn("555");
    worker.submitTurn(a);
    await until(() => store.getRunState(a) === "failed");
    expect(open().map((i) => i.kind)).toEqual(["omp_planner_store_unreadable"]);
    plantStore(root, 2);
    const b = turnIn("555");
    worker.submitTurn(b);
    await until(() => store.getRunState(b) === "failed");
    expect(open().map((i) => i.kind)).toEqual(["omp_planner_store_has_credentials"]);
  });
});

describe("one-shot store incident wiring", () => {
  const scope = { correlation_id: "tick:t", role: "distill" } as const;
  it("a planted login opens the incident and refuses; a clean store resolves it", async () => {
    plantStore(root, 1);
    const cfg = resolveOmpConfig({});
    const a = oneShotAdapter(store, cfg, scope, undefined, { agy: AGY_OFF, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(await a.answer({ question: "Q" })).toMatchObject({ ok: false, error: "omp_planner_store_has_credentials" });
    expect(open().map((i) => i.subject)).toEqual([STORE_INCIDENT_SUBJECT]);
    plantStore(root, 0);
    await a.answer({ question: "Q" }); // the omp binary is absent: the leg fails, the verdict was ok
    expect(open()).toEqual([]);
  });

  it("a RunStore failure while reporting still returns a refusal, never a rejection", async () => {
    plantStore(root, 1);
    const a = oneShotAdapter(store, resolveOmpConfig({}), scope, undefined, { agy: AGY_OFF, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    const spy = vi.spyOn(store, "findOpenIncident").mockImplementation(() => { throw new Error("db closed"); });
    try { expect(await a.answer({ question: "Q" })).toMatchObject({ ok: false, error: "omp_planner_store_has_credentials" }); } finally { spy.mockRestore(); }
  });
});

describe("the contract probe and the catalog read check the store first (spec §4.3)", () => {
  it("the probe records an inconclusive result and starts no child and no catalog read", async () => {
    plantStore(root, 1);
    let opened = 0, catalogs = 0;
    const data = mkdtempSync(join(tmpdir(), "probe-store-"));
    try {
      const r = await runOmpContractProbe({
        cfg: resolveOmpConfig({}), ctx: { home: data, repo: data, data, ompProfile: "houge", ompRoot: root, ompOtherProfiles: ["houge-vault", "houge-gateway"] },
        version: "18.7.0", model: { provider: "kimi-code", model: "k3", effort: "low" },
        session: () => { opened++; throw new Error("must not start a child"); },
        catalog: async () => { catalogs++; return { kind: "unavailable", code: "x" }; },
        prepare: () => ({ configFile: join(data, "c.yml"), plannerProfile: join(data, "p.sb") })
      });
      expect(r.result).toBe("inconclusive");
      expect(r.checks.catalog).toBe("inconclusive:omp_planner_store_has_credentials");
      expect(opened + catalogs).toBe(0);
    } finally { rmSync(data, { recursive: true, force: true }); }
  });

  it("the catalog read refuses without running omp", async () => {
    plantStore(root, 1);
    const exec = vi.fn();
    const r = await readOmpCatalogResult({ bin: "/fake/omp", profile: "houge", envPassthrough: [], logins: "gateway", gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766" }, exec as never);
    expect(r).toEqual({ kind: "unavailable", code: "omp_planner_store_has_credentials" });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("the catalog read and the probe gate every spawn like the planner does (ADR 0032 5.1 m)", () => {
  const ccfg = { bin: "/fake/omp", profile: "houge", envPassthrough: [] as string[], logins: "gateway" as const, gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766" };
  const okExec = (async () => ({ stdout: JSON.stringify({ models: [{ provider: "p", id: "m" }] }), stderr: "" })) as never;
  afterEach(() => { vi.unstubAllEnvs(); });

  it("a login planted between two reads inside 60 s refuses the second: no ok memo", async () => {
    expect((await readOmpCatalogResult(ccfg, okExec)).kind).toBe("ok");
    plantStore(root, 1);
    expect(await readOmpCatalogResult(ccfg, okExec)).toEqual({ kind: "unavailable", code: "omp_planner_store_has_credentials" });
  });

  it("outside a test run a set HOUGE_OMP_ROOT makes the catalog unavailable without running omp", async () => {
    vi.stubEnv("VITEST", "");
    const exec = vi.fn();
    expect(await readOmpCatalogResult(ccfg, exec as never)).toEqual({ kind: "unavailable", code: "omp_root_override" });
    expect(exec).not.toHaveBeenCalled();
  });

  // Task 14 (final-fix concern 1): the stage4 fixtures run outside vitest on their own temp root. The seam is an in-process call, never an env var a production .env could set.
  it("no env var lifts the root-override refusal; only the in-process fixture setter does", () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("HOUGE_OMP_ROOT", root);
    for (const v of ["1", "true"]) { vi.stubEnv("HOUGE_OMP_ROOT_FIXTURE", v); expect(ompRootOverridden()).toBe(true); }
    allowRootOverrideForFixture();
    try { expect(ompRootOverridden()).toBe(false); } finally { allowRootOverrideForFixture(false); }
    expect(ompRootOverridden()).toBe(true);
  });

  it("staged with rows present writes the routing file before the read; a failed write is unavailable", async () => {
    const staged = { ...ccfg, logins: "staged" as const };
    plantStore(root, 2);
    expect((await readOmpCatalogResult(staged, okExec)).kind).toBe("ok");
    const yml = join(root, "profiles", "houge", "agent", "models.yml");
    expect(readFileSync(yml, "utf8")).toContain("baseUrl: http://127.0.0.1:18766");
    rmSync(yml); mkdirSync(yml); // a file cannot be renamed over a directory
    const exec = vi.fn();
    expect(await readOmpCatalogResult(staged, exec as never)).toEqual({ kind: "unavailable", code: "omp_routing_write_failed" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("the probe refuses a planted login at once and a root override outside a test run, starting nothing", async () => {
    const data = mkdtempSync(join(tmpdir(), "probe-gate-"));
    const input = () => ({
      cfg: resolveOmpConfig({}), ctx: { home: data, repo: data, data, ompProfile: "houge", ompRoot: root, ompOtherProfiles: ["houge-vault", "houge-gateway"] },
      version: "18.7.0", model: { provider: "kimi-code", model: "k3", effort: "low" as const },
      session: () => { throw new Error("must not start a child"); },
      catalog: async () => ({ kind: "unavailable" as const, code: "x" }),
      prepare: () => ({ configFile: join(data, "c.yml"), plannerProfile: join(data, "p.sb") })
    });
    try {
      plantStore(root, 0);
      await runOmpContractProbe(input()).catch(() => undefined); // an ok verdict is memoized; the next call must not reuse it
      plantStore(root, 1);
      expect((await runOmpContractProbe(input())).checks.catalog).toBe("inconclusive:omp_planner_store_has_credentials");
      plantStore(root, 0);
      vi.stubEnv("VITEST", "");
      expect((await runOmpContractProbe(input())).checks.catalog).toBe("inconclusive:omp_root_override");
    } finally { rmSync(data, { recursive: true, force: true }); }
  });
});
