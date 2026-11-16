import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { CoreWorker } from "../../src/core/core-worker.js";
import { ompRoot } from "../../src/omp/omp-gateway.js";
import { ompWorker } from "../helpers/omp-worker.js";
import { pinOmpEnv, shortTmp } from "../helpers/omp-env.js";

pinOmpEnv();
const src = readFileSync(join(import.meta.dirname, "..", "..", "src", "telegram", "telegram-daemon.ts"), "utf8");
const bootPlanners = src.slice(src.indexOf("function bootPlanners"));
let tmp: { dir: string; cleanup: () => void }; let store: RunStore; let worker: CoreWorker | undefined;
beforeEach(() => { tmp = shortTmp("hbl-"); store = RunStore.openInMemory(); });
afterEach(async () => { await worker?.shutdownPlanners(); worker = undefined; store.close(); tmp.cleanup(); });

describe("boot wiring of the omp logins check (ADR 0032 D11)", () => {
  it("bootPlanners runs the logins boot once, after the config check and before the first recovery", () => {
    const at = (re: RegExp) => bootPlanners.search(re);
    expect(at(/validateOmpConfig\(\)\) worker\.bootOmpLogins\(\)/)).toBeGreaterThan(-1);
    expect(at(/bootOmpLogins/)).toBeLessThan(at(/recoverPlannerRuns\(worker, now\(\), true\)/));
  });

  it("constructing a worker touches no omp profile: only the daemon boot writes the routing", () => {
    const profiles = join(ompRoot(), "profiles", "houge");
    worker = ompWorker(store, tmp.dir);
    expect(existsSync(join(profiles, "agent", "models.yml"))).toBe(false);
    worker.bootOmpLogins();
    expect(existsSync(join(profiles, "agent", "models.yml"))).toBe(true);
  });
});
