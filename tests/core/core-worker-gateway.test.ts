import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecretBroker, REDACTED_PLACEHOLDER } from "../../src/config/secret-broker.js";
import { type CoreWorker } from "../../src/core/core-worker.js";
import { buildTypedTaskEvent } from "../../src/domain/types.js";
import { Gateway } from "../../src/gateway/gateway.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { gatewayTokenPath, ompChildEnv, ompRoot, setGatewayTokenObserver } from "../../src/omp/omp-gateway.js";
import { installGatewayMonitor } from "../../src/omp/omp-gateway-health.js";
import { RunStore } from "../../src/run/run-store.js";
import { collectHougeStatus, renderHougeStatus } from "../../src/status/houge-status.js";
import { FIXTURE_GATEWAY_TOKEN, setGatewayFixture } from "../helpers/gateway-fixture.js";
import { pinEnabledFlags, pinOmpEnv, shortTmp, useFakeOmp } from "../helpers/omp-env.js";
import { drainOutbox, ompWorker, until } from "../helpers/omp-worker.js";
import { createQueuedTurnRun } from "../helpers/runs.js";

pinOmpEnv();
pinEnabledFlags();
let tmp: { dir: string; cleanup: () => void };
let store: RunStore;
let worker: CoreWorker | undefined;
beforeEach(() => {
  tmp = shortTmp("hcg-");
  process.env.HOUGE_TOMBSTONE_PATH = join(tmp.dir, "houge.kill");
  process.env.FAKE_OMP_ARGV_LOG = join(tmp.dir, "argv.log");
  store = RunStore.openInMemory();
});
afterEach(async () => {
  await worker?.shutdownPlanners();
  worker?.stopGatewayMonitor();
  worker = undefined;
  installGatewayMonitor(null); setGatewayTokenObserver(null);
  vi.unstubAllEnvs();
  store.close();
  tmp.cleanup();
});
const kinds = () => store.listOpenIncidents().map((i) => i.kind);
const logins = (text: string) => text.split("\n").find((l) => l.startsWith("🔐"));

describe("CoreWorker gateway monitor wiring (ADR 0032 D11)", () => {
  it("boot registers the gateway token with the broker before any child spawns, and a rotation on a one-shot read is registered too", () => {
    const broker = createSecretBroker({});
    worker = ompWorker(store, tmp.dir, { broker });
    expect(broker.redact(`k ${FIXTURE_GATEWAY_TOKEN}`)).toBe(`k ${FIXTURE_GATEWAY_TOKEN}`); // nothing learned yet
    worker.bootOmpLogins();
    expect(broker.redact(`k ${FIXTURE_GATEWAY_TOKEN}`)).toBe(`k ${REDACTED_PLACEHOLDER}`);
    const rotated = "test-gateway-token-ROTATED-9876543210";
    writeFileSync(gatewayTokenPath(ompRoot(), resolveOmpConfig({})), rotated, { mode: 0o600 });
    ompChildEnv(resolveOmpConfig({}), ompRoot()); // a one-shot's env read, no monitor involved
    expect(broker.redact(`k ${rotated}`)).toBe(`k ${REDACTED_PLACEHOLDER}`);
    writeFileSync(gatewayTokenPath(ompRoot(), resolveOmpConfig({})), FIXTURE_GATEWAY_TOKEN, { mode: 0o600 });
  });

  it("the boot check opens omp_gateway_down before any turn when the gateway is down", async () => {
    setGatewayFixture({ mode: "down" });
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    await worker.checkGatewayAtBoot();
    expect(kinds()).toContain("omp_gateway_down");
  });

  it("the boot check raises omp_gateway_token_missing when the token file is missing", async () => {
    vi.stubEnv("HOUGE_OMP_ROOT", mkdtempSync(join(tmpdir(), "houge-empty-root-")));
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    await worker.checkGatewayAtBoot();
    expect(kinds()).toContain("omp_gateway_token_missing");
  });

  it("the boot check never throws, whatever the store does", async () => {
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    store.close();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try { await expect(worker.checkGatewayAtBoot()).resolves.toBeUndefined(); } finally { spy.mockRestore(); }
    store = RunStore.openInMemory();
  });

  it("a healthy boot check shows on /status and houge_status", async () => {
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    await worker.checkGatewayAtBoot();
    expect(kinds()).toEqual([]);
    const line = "🔐 Logins: gateway ok · 4 providers · vault ok";
    expect(logins(renderHougeStatus(collectHougeStatus({ store, env: process.env, dataDir: tmp.dir, chatId: "555", pid: 1 })))).toBe(line);
    const intake = new Gateway(store, undefined, tmp.dir, undefined, { dataDir: tmp.dir }).intake(buildTypedTaskEvent({ source: "telegram", type: "status", requested_by: { kind: "user", id: "paco" },
      notify: { kind: "telegram", chat_id: "222" }, idempotency_key: "telegram:gw", source_reference: "telegram:update:gw" }), "2026-11-16T10:00:00.000Z");
    expect(intake.ok).toBe(true);
    expect(logins(String([...drainOutbox(store).values()][0]?.text))).toBe(line);
  });

  it("a down gateway shows DOWN on /status", async () => {
    setGatewayFixture({ mode: "unauthorized" });
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    await worker.checkGatewayAtBoot();
    expect(logins(renderHougeStatus(collectHougeStatus({ store, env: process.env, dataDir: tmp.dir, chatId: "555", pid: 1 })))).toBe("🔐 Logins: gateway DOWN (token rejected)");
  });

  it("a planner turn with the gateway down is refused before any child spawns: the gateway notice, omp_gateway_down open", async () => {
    useFakeOmp({ "*": { rpcText: "never" } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    worker.bootOmpLogins();
    setGatewayFixture({ mode: "down" });
    const run = createQueuedTurnRun(store, "hello");
    worker.submitTurn(run);
    await until(() => store.getRunState(run) === "failed");
    expect(store.getLedgerEvents(run).filter((e) => e.event_type === "run_failed")[0]?.payload).toMatchObject({ error_type: "planner_exit", error_ref: "omp_gateway_down" });
    expect(String(drainOutbox(store).get(`${run}:final_report`)?.text)).toContain("My model gateway refused or failed the call");
    expect(kinds()).toContain("omp_gateway_down");
  });
});
