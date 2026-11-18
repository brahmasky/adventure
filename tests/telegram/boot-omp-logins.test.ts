import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStore } from "../../src/run/run-store.js";
import { CoreWorker } from "../../src/core/core-worker.js";
import { RoleResolver } from "../../src/omp/role-resolver.js";
import { runTelegramDaemon } from "../../src/telegram/telegram-daemon.js";
import { ompRoot } from "../../src/omp/omp-gateway.js";
import { ompWorker } from "../helpers/omp-worker.js";
import { pinOmpEnv, shortTmp, NO_AGY_SELFTEST } from "../helpers/omp-env.js";

pinOmpEnv();
let tmp: { dir: string; cleanup: () => void }; let store: RunStore; let worker: CoreWorker | undefined;
beforeEach(() => { tmp = shortTmp("hbl-"); store = RunStore.openInMemory(); });
afterEach(async () => { await worker?.shutdownPlanners(); worker = undefined; store.close(); tmp.cleanup(); });

describe("boot wiring of the omp logins check (ADR 0032 D11)", () => {
  const runDaemon = async (): Promise<void> => {
    const controller = new AbortController();
    await runTelegramDaemon({ ...NO_AGY_SELFTEST,
      store, projectRoot: tmp.dir, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
      allowlist: { users: [{ telegram_user_id: 111, identity_id: "paco" }], chats: [{ telegram_chat_id: 222, label: "private", allowed_identity_ids: ["paco"] }] },
      llmAdapter: async (input) => ({ ok: true as const, output: { question: input.question, answer: "A", model: "fake" } }),
      telegramClient: { getUpdates: async () => { controller.abort(); return []; }, sendMessage: async () => ({ message_id: 1 }) }
    });
  };

  it("the daemon runs the logins boot before the first catalog read (the routing must be in place first)", async () => {
    const order: string[] = [];
    const sBoot = vi.spyOn(CoreWorker.prototype, "bootOmpLogins").mockImplementation(() => { order.push("bootOmpLogins"); });
    const sCat = vi.spyOn(RoleResolver.prototype, "refreshCatalog").mockImplementation(async () => { order.push("refreshCatalog"); return false; });
    const controller = new AbortController();
    try {
      await runTelegramDaemon({ ...NO_AGY_SELFTEST,
        store, projectRoot: tmp.dir, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
        allowlist: { users: [{ telegram_user_id: 111, identity_id: "paco" }], chats: [{ telegram_chat_id: 222, label: "private", allowed_identity_ids: ["paco"] }] },
        llmAdapter: async (input) => ({ ok: true as const, output: { question: input.question, answer: "A", model: "fake" } }),
        telegramClient: { getUpdates: async () => { controller.abort(); return []; }, sendMessage: async () => ({ message_id: 1 }) }
      });
    } finally { sBoot.mockRestore(); sCat.mockRestore(); }
    expect(order.indexOf("bootOmpLogins")).toBeGreaterThan(-1);
    expect(order.indexOf("bootOmpLogins")).toBeLessThan(order.indexOf("refreshCatalog"));
  });

  it("the logins boot still runs when the omp config is otherwise invalid (it needs none of the invalid fields)", async () => {
    vi.stubEnv("HOUGE_OMP_LEASE_TTL_S", "20"); // below the minimum: validateOmpConfig is false
    const sBoot = vi.spyOn(CoreWorker.prototype, "bootOmpLogins").mockImplementation(() => undefined);
    const sCat = vi.spyOn(RoleResolver.prototype, "refreshCatalog").mockImplementation(async () => false);
    try { await runDaemon(); expect(sBoot).toHaveBeenCalledTimes(1); } finally { sBoot.mockRestore(); sCat.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("constructing a worker touches no omp profile: only the daemon boot writes the routing", () => {
    const profiles = join(ompRoot(), "profiles", "houge");
    worker = ompWorker(store, tmp.dir);
    expect(existsSync(profiles)).toBe(false); // no store check, no state dirs, no routing from a constructor
    worker.bootOmpLogins();
    expect(existsSync(join(profiles, "agent", "models.yml"))).toBe(true);
  });
});
