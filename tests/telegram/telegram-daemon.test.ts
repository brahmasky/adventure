import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evolutionLaneSettled,
  resetEvolutionLaneForTests,
  tryStartEvolutionPipeline
} from "../../src/core/evolution-lane.js";
import { readFileSync } from "node:fs";
import { parseOmpCatalog } from "../../src/omp/model-catalog.js";
import type { ProbeFn } from "../../src/omp/model-probe.js";
import { tierCallbackData } from "../../src/gateway/model-tier-commands.js";
import { parseRatingHistory, RunStore } from "../../src/run/run-store.js";
import { invariantSweepInput, JEV_JOB_SHUTDOWN_CAP_MS, ROLES_TICK_SHUTDOWN_CAP_MS, TIER_TAP_SHUTDOWN_CAP_MS, runTelegramDaemon as runDaemon, settledWithin, sweepAndRearm } from "../../src/telegram/telegram-daemon.js";
import { jevJobSettled, resetJevJobForTests } from "../../src/decisions/jev-version-job.js";
import type { JevResult } from "../../src/jev/jev-client.js";
import { seedJevAnchor } from "../helpers/jev-anchor.js";
import {
  RATING_ACK_COMMENT_TEXT,
  RATING_ACK_TEXT,
  RATING_ASK_TEXT,
  RATING_ATTRIBUTION_DISCIPLINE
} from "../../src/capabilities/session-rating.js";
import { RADAR_EXTRACT_DISCIPLINE } from "../../src/capabilities/idea-radar.js";
import { LESSON_CONSOLIDATE_DISCIPLINE } from "../../src/capabilities/lesson-consolidate.js";
import { PLANNER_EXIT_TEXT } from "../../src/omp/planner-supervisor.js";
import { RoleResolver } from "../../src/omp/role-resolver.js";
import { FAKE_AGY_CATALOG, NO_OMP_PROBE, pinOmpEnv, tmpOmpDist, useFakeOmp, NO_AGY_SELFTEST } from "../helpers/omp-env.js";
import { until } from "../helpers/omp-worker.js";
import { gatewayMonitor } from "../../src/omp/omp-gateway-health.js";
import { setGatewayFixture } from "../helpers/gateway-fixture.js";
import { createQueuedTurnRun } from "../helpers/runs.js";
import { withAgyGemini } from "../helpers/model-roles.js";
// The fake omp passes the boot version check: every daemon here runs without the contract probe (NO_OMP_PROBE).
const runTelegramDaemon: typeof runDaemon = (o) => runDaemon({ ...NO_OMP_PROBE, ...NO_AGY_SELFTEST, ...o, omp: { ...FAKE_AGY_CATALOG, ...o.omp } });

// PINNED_ENV (ROADMAP §3.5): no omp variable from the real .env reaches this suite; turns never reach a real omp.
pinOmpEnv();

let dirs: string[] = [];
function projectRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "houge-daemon-"));
  dirs.push(dir);
  return dir;
}
// This suite drives turns down the inner loop (ADR 0013 — the only `turn` path). The
// scheduler flag (B10b) shapes the per-cycle tick — pin it to its default (tests arm it
// locally), hermetic against a daemon env that would flip it.
// HOUGE_RADAR_ENABLED is pinned too: an ambient armed radar flag would make idle cycles
// fetch REAL sources (the radar test arms it locally with an injected radarFetch).
// HOUGE_RADAR_PANEL_ENABLED likewise: an ambient armed panel flag would make idle cycles
// call REAL judge seats (the panel test arms it locally with injected panelSeats).
const PINNED_ENV = [
  "HOUGE_SCHEDULER_ENABLED",
  "HOUGE_SCHEDULER_MAX_PER_CHAT",
  "HOUGE_RADAR_ENABLED",
  "HOUGE_RADAR_PANEL_ENABLED",
  // Multimodal ingest (spec 2026-09-29): an ambient armed flag would route media updates
  // into the ingest step; the media tests arm it locally.
  "HOUGE_MEDIA_INGEST_ENABLED",
  "HOUGE_LLM_MEDIA_PROVIDERS",
  "HOUGE_MODEL_ROLES"
] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  // These cases assert the chat's exact traffic; the daily roles tick's empty-tier card (the fake omp's catalog has no pro tier) is not under test here.
  savedEnv = {};
  for (const key of PINNED_ENV) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HOUGE_MODEL_ROLES = "static"; // restored by afterEach with the rest of PINNED_ENV
});
afterEach(() => {
  for (const key of PINNED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const ALLOWLIST = {
  users: [{ telegram_user_id: 111, identity_id: "paco" }],
  chats: [{ telegram_chat_id: 222, label: "private", allowed_identity_ids: ["paco"] }]
};

function askUpdate(update_id: number, text: string) {
  return {
    update_id,
    message: { message_id: update_id, text, from: { id: 111 }, chat: { id: 222 } }
  };
}

/**
 * The LLM fake for the daemon's non-turn calls (ticks, rating attribution, /ask): echoes the
 * question. Turns run on the fake omp planner (see `fakeOmp`), never through this adapter.
 */
const okAnswer = (input: Record<string, unknown>) => {
  const question = typeof input.question === "string" ? input.question : "";
  return { ok: true as const, output: { question, answer: `A:${question}`, model: "fake" } };
};
const worker_runs_failed = (store: RunStore) =>
  store.getLedgerEvents().filter((e) => e.event_type === "run_failed").map((e) => String(e.payload.error_type));

/**
 * Turns run on the planner (Task 13): the fake omp answers "A: ECHO:<message>" (so each turn's text
 * shows up in its reply) from a tmp data dir with the shell wrapper copied in (rulings 4 and 6).
 */
function fakeOmp(root: string, scenario: Record<string, unknown> = { "*": { rpcText: "A:", rpcEcho: true } }) {
  useFakeOmp(scenario, root);
  return { dataDir: root, distDir: tmpOmpDist(root), ...FAKE_AGY_CATALOG };
}

/**
 * One full idle cycle, then stop: the first poll returns nothing and the cycle's ticks run; the second poll
 * aborts. Aborting on the FIRST poll would hand every tick an already-stopped signal, and the ticks return
 * early on a stop (live 2026-10-02: a slow tick must not outlive launchd's ExitTimeOut).
 */
function stopOnSecondPoll(controller: AbortController): () => Promise<never[]> {
  let polls = 0;
  return async () => {
    polls += 1;
    if (polls >= 2) controller.abort();
    return [];
  };
}

/** Turns are detached: stop the daemon only once `done` holds (a stuck turn fails the assertions, never hangs the suite). */
async function stopWhen(controller: AbortController, done: () => boolean): Promise<never[]> {
  await until(done).catch(() => undefined);
  controller.abort();
  return [];
}

describe("runTelegramDaemon", () => {
  it("boots with a down gateway: omp_gateway_down is open before any turn, and the daemon still runs", async () => {
    setGatewayFixture({ mode: "down" });
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const root = projectRoot();
    try {
      const result = await runDaemon({ ...NO_AGY_SELFTEST, store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => okAnswer(input), telegramClient: { getUpdates: stopOnSecondPoll(controller), sendMessage: async () => ({ message_id: 1 }) } });
      expect(result.cycles).toBeGreaterThanOrEqual(1);
      expect(store.listOpenIncidents().map((i) => i.kind)).toContain("omp_gateway_down");
      expect(gatewayMonitor()?.last()?.reachable).toBe(false); // the monitor the daemon built saw it down...
      expect(gatewayMonitor()?.rechecking()).toBe(false);      // ...and its recovery timer was stopped at shutdown
    } finally { store.close(); }
  });

  it("loops over multiple poll batches, answering each turn, and records the heartbeat", async () => {
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const sent: string[] = [];
    let calls = 0;
    const root = projectRoot();
    try {
      const result = await runTelegramDaemon({
        store,
        projectRoot: root,
        omp: fakeOmp(root),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [askUpdate(50, "question one")];
            // the second message waits for the first reply (sent mid-turn it would be steered in)
            if (calls === 2) { await until(() => sent.length >= 1); return [askUpdate(51, "question two")]; }
            return stopWhen(controller, () => sent.length >= 2); // stop after two answered batches
          },
          sendMessage: async ({ text }) => {
            sent.push(text);
            return { message_id: sent.length };
          }
        }
      });

      expect(result.cycles).toBeGreaterThanOrEqual(2);
      // The reply is the LLM answer (here echoing the composed question); each turn's
      // message text shows up in its reply.
      expect(sent.some((t) => t.includes("question one"))).toBe(true);
      expect(sent.some((t) => t.includes("question two"))).toBe(true);
      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("shutdown mid-turn stops the planner child and flushes the turn's terminal notification before exit", async () => {
    // Under omp a turn is detached: shutdown no longer waits it out (a turn can wait 30 min on an
    // approval); the supervisor stops the child, the run fails planner_exit, and the reply that says
    // so is flushed on the way out — never a silent drop.
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const sent: string[] = [];
    const root = projectRoot();
    let calls = 0;
    try {
      const result = await runTelegramDaemon({
        store,
        projectRoot: root,
        omp: fakeOmp(root, { "*": { rpcHangAfterPrompt: true } }),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [askUpdate(60, "a question")];
            return stopWhen(controller, () => store.getLedgerEvents().some((e) => e.event_type === "loop_started"));
          },
          sendMessage: async ({ text }) => {
            sent.push(text);
            return { message_id: sent.length };
          }
        }
      });
      expect(result.cycles).toBeGreaterThanOrEqual(1);
      expect(sent).toContain(PLANNER_EXIT_TEXT);
      expect(worker_runs_failed(store)).toEqual(["planner_exit"]);
    } finally {
      store.close();
    }
  });

  it("backs off exponentially on repeated Telegram errors and records the last error", async () => {
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const delays: number[] = [];
    let calls = 0;
    try {
      await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        backoff: { baseMs: 1000, maxMs: 60_000 },
        sleep: async (ms) => {
          delays.push(ms);
        },
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls <= 3) throw new Error("Telegram getUpdates failed: HTTP 502");
            controller.abort();
            return [];
          },
          sendMessage: async () => ({ message_id: 1 })
        }
      });

      expect(delays).toEqual([1000, 2000, 4000]);
      expect(store.getPollHeartbeat()?.last_error).toContain("502");
    } finally {
      store.close();
    }
  });
});

describe("runTelegramDaemon — ⓪·3g background evolution lane", () => {
  beforeEach(() => resetEvolutionLaneForTests());
  afterEach(async () => {
    await evolutionLaneSettled();
    resetEvolutionLaneForTests();
  });

  /** Occupy the lane with a controllable fake pipeline whose outcome lands in the outbox. */
  function occupyLane(store: RunStore): { release: () => void; resolved: () => boolean } {
    let release!: () => void;
    let resolved = false;
    const started = tryStartEvolutionPipeline({
      current: { run_id: "run_bg", tool: "self_write_propose", started_at: new Date().toISOString() },
      capMs: 60_000,
      run: () =>
        new Promise((resolve) => {
          release = () => {
            resolved = true;
            resolve({ text: "🐒 Fixed the background thing" });
          };
        }),
      onTimeout: () => ({ text: "timeout" }),
      onError: (d) => ({ text: d }),
      // Mirror production wiring: the outcome is a DURABLE outbox notification.
      deliver: (outcome) => {
        store.enqueueNotification({
          topic: "reply",
          target: { kind: "telegram", chat_id: "222" },
          intent_type: "final_report",
          idempotency_key: "lane:test:completion",
          correlation_id: "lane:test",
          payload: { text: outcome.text }
        });
      }
    });
    expect(started).toBe(true);
    return { release, resolved: () => resolved };
  }

  it("keeps answering messages while a pipeline is in flight (the deaf-lane fix)", async () => {
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const sent: string[] = [];
    let calls = 0;
    let answeredWhileInFlight = false;
    try {
      const lane = occupyLane(store);
      const root = projectRoot();
      await runTelegramDaemon({
        store,
        projectRoot: root,
        omp: fakeOmp(root),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [askUpdate(90, "hello while busy")];
            await until(() => sent.some((t) => t.includes("hello while busy"))).catch(() => undefined);
            // By the second poll the message got a full answer WHILE the pipeline
            // was still un-resolved — the poll loop never blocked on the lane.
            answeredWhileInFlight = sent.some((t) => t.includes("hello while busy")) && !lane.resolved();
            lane.release();
            controller.abort();
            return [];
          },
          sendMessage: async ({ text }) => {
            sent.push(text);
            return { message_id: sent.length };
          }
        }
      });
      expect(answeredWhileInFlight).toBe(true);
    } finally {
      store.close();
    }
  });

  it("shutdown AWAITS the in-flight pipeline and flushes its completion notification before exiting", async () => {
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const sent: string[] = [];
    try {
      const lane = occupyLane(store);
      let sawShutdownWait = false;
      await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            // Abort with the pipeline STILL in flight; release it a beat later —
            // the daemon must wait for it rather than exit.
            controller.abort();
            setTimeout(() => {
              sawShutdownWait = !lane.resolved();
              lane.release();
            }, 20);
            return [];
          },
          sendMessage: async ({ text }) => {
            sent.push(text);
            return { message_id: sent.length };
          }
        }
      });
      // The release fired while the pipeline was still pending (the daemon was waiting on it) …
      expect(sawShutdownWait).toBe(true);
      // … the daemon only returned after the pipeline resolved …
      expect(lane.resolved()).toBe(true);
      // … and its completion notification was dispatched before exit.
      expect(sent.some((t) => t.includes("🐒 Fixed the background thing"))).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("runTelegramDaemon — reload-marker boot confirmation (⓪·2c U2)", () => {
  const SHA = "abcdef1234567890abcdef1234567890abcdef12";

  /** Run one daemon pass that aborts on the first getUpdates; collect sent messages. */
  async function bootOnce(
    store: RunStore,
    resolveHead: () => string,
    resolveDistStale?: () => boolean
  ): Promise<string[]> {
    const controller = new AbortController();
    const sent: string[] = [];
    await runTelegramDaemon({
      store,
      projectRoot: projectRoot(),
      allowlist: ALLOWLIST,
      stopSignal: controller.signal,
      longPollTimeoutSeconds: 0,
      resolveHead,
      ...(resolveDistStale ? { resolveDistStale } : {}),
      llmAdapter: async (input) => okAnswer(input),
      telegramClient: {
        getUpdates: async () => {
          controller.abort();
          return [];
        },
        sendMessage: async ({ text }) => {
          sent.push(text);
          return { message_id: sent.length };
        }
      }
    });
    return sent;
  }

  it("marker present → boot confirmation delivered at startup: ✅ 重启成功 + short sha + subject", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "fix clock skill", branch: "houge/selfwrite/run_9" });
      const sent = await bootOnce(store, () => SHA);
      const confirmations = sent.filter((t) => t.includes("重启成功"));
      expect(confirmations).toHaveLength(1);
      expect(confirmations[0]).toBe("✅ 重启成功 — 现在运行 abcdef1「fix clock skill」");
      expect(confirmations[0]).not.toContain("不一致");
    } finally {
      store.close();
    }
  });

  it("exactly-once: consumption deletes the marker, so a second restart stays silent", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "s", branch: "b" });
      const first = await bootOnce(store, () => SHA);
      expect(first.some((t) => t.includes("重启成功"))).toBe(true);
      const second = await bootOnce(store, () => SHA);
      expect(second.some((t) => t.includes("重启成功"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it("HEAD no longer matching the marker (reset after merge) still notifies, with the mismatch note", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "s", branch: "b" });
      const sent = await bootOnce(store, () => "0000000000000000000000000000000000000000");
      const confirmation = sent.find((t) => t.includes("重启成功"));
      expect(confirmation).toBeDefined();
      expect(confirmation).toContain("（当前 HEAD 与合并记录不一致）");
    } finally {
      store.close();
    }
  });

  it("stale dist at boot (src newer than dist) → the confirmation carries the rebuild warning", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "s", branch: "b" });
      const sent = await bootOnce(store, () => SHA, () => true);
      const confirmation = sent.find((t) => t.includes("重启成功"));
      expect(confirmation).toBeDefined();
      expect(confirmation).toContain("运行中的代码可能是旧的");
      expect(confirmation).toContain("重新 build 并重启");
    } finally {
      store.close();
    }
  });

  it("fresh dist at boot → no stale warning (probe injected false)", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "s", branch: "b" });
      const sent = await bootOnce(store, () => SHA, () => false);
      const confirmation = sent.find((t) => t.includes("重启成功"));
      expect(confirmation).toBeDefined();
      expect(confirmation).not.toContain("可能是旧的");
    } finally {
      store.close();
    }
  });

  it("no marker → no message", async () => {
    const store = RunStore.openInMemory();
    try {
      const sent = await bootOnce(store, () => SHA);
      expect(sent.some((t) => t.includes("重启成功"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it("a marker store error NEVER crashes startup — the daemon still polls", async () => {
    const store = RunStore.openInMemory();
    try {
      (store as unknown as { consumeReloadMarker: () => never }).consumeReloadMarker = () => {
        throw new Error("db locked");
      };
      const sent = await bootOnce(store, () => SHA);
      expect(sent.some((t) => t.includes("重启成功"))).toBe(false);
      // The loop ran (heartbeat recorded) despite the marker error.
      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("runTelegramDaemon — the signal path (⓪·3 S2)", () => {
  const RATING_ENV_VARS = [
    "HOUGE_RATING_ENABLED",
    "HOUGE_RATING_MIN_TURNS",
    "HOUGE_SESSION_LULL_MINUTES",
    "HOUGE_RATING_COOLDOWN_HOURS",
    "HOUGE_RATING_PENDING_MINUTES",
    "HOUGE_LESSON_DECAY_DAYS",
    "HOUGE_LESSON_PRUNE_THRESHOLD",
    "HOUGE_LESSON_REPEAT_DAYS"
  ] as const;
  let savedEnv: Record<string, string | undefined> = {};
  beforeEach(() => {
    savedEnv = {};
    for (const key of RATING_ENV_VARS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of RATING_ENV_VARS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  function minutesAgo(minutes: number): string {
    return new Date(Date.now() - minutes * 60_000).toISOString();
  }

  /** One full idle cycle (the first poll returns nothing and the ticks run; the second poll stops); collect sent messages. */
  async function idleCycle(store: RunStore, llmAdapter = async (input: Record<string, unknown>) => okAnswer(input)): Promise<string[]> {
    const controller = new AbortController();
    const sent: string[] = [];
    await runTelegramDaemon({
      store,
      projectRoot: projectRoot(),
      allowlist: ALLOWLIST,
      stopSignal: controller.signal,
      longPollTimeoutSeconds: 0,
      llmAdapter,
      telegramClient: {
        getUpdates: stopOnSecondPoll(controller),
        sendMessage: async ({ text }) => {
          sent.push(text);
          return { message_id: sent.length };
        }
      }
    });
    return sent;
  }

  it("session lull + substance → the rating ask rides the poll loop and is delivered", async () => {
    const store = RunStore.openInMemory();
    try {
      for (let i = 0; i < 3; i += 1) {
        store.recordChatTurn({
          chat_id: "222",
          run_id: `run_${i}`,
          role: "user",
          text: `q${i}`,
          created_at: minutesAgo(40 - i)
        });
      }
      const sent = await idleCycle(store);
      expect(sent).toContain(RATING_ASK_TEXT);
      expect(store.getPendingRating("222")?.active).toBe(true);
    } finally {
      store.close();
    }
  });

  it("mid-conversation (no lull) → no ask; the daemon behaves exactly as before", async () => {
    const store = RunStore.openInMemory();
    try {
      for (let i = 0; i < 3; i += 1) {
        store.recordChatTurn({
          chat_id: "222",
          run_id: `run_${i}`,
          role: "user",
          text: `q${i}`,
          created_at: minutesAgo(3 - i)
        });
      }
      const sent = await idleCycle(store);
      expect(sent).not.toContain(RATING_ASK_TEXT);
      expect(store.getPendingRating("222")).toBeNull();
      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("the decay tick rides the poll loop (idempotent for the rest of the day)", async () => {
    const store = RunStore.openInMemory();
    try {
      await idleCycle(store);
      // The daemon's cycle already ran today's tick.
      expect(store.runLessonDecayTick(new Date().toISOString()).ran).toBe(false);
    } finally {
      store.close();
    }
  });

  // Spec 2026-11-02 §5 (B3, N5): the daily reminder runs before the model ticks in the REAL tick, so a stalled or failing
  // model-roles catalog read (the first await of the tick) cannot delay it. The boot read (call 0) is let through.
  describe("the daily incident reminder in the daemon tick", () => {
    const reminderKeys = (store: RunStore) => (store as unknown as { db: { prepare(q: string): { all(): Array<{ idempotency_key: string }> } } }).db
      .prepare(`SELECT idempotency_key FROM notification_outbox WHERE idempotency_key LIKE 'incident_remind:%'`).all().map((r) => r.idempotency_key);
    const openOld = (store: RunStore) => store.openIncident({ kind: "role_unresolved", subject: "judges:2", detail: {}, now: new Date(Date.now() - 30 * 3_600_000).toISOString() });
    const runDaemonWith = (store: RunStore, controller: AbortController, getUpdates: () => Promise<never[]>) => runTelegramDaemon({
      store, projectRoot: projectRoot(), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
      llmAdapter: async (input: Record<string, unknown>) => okAnswer(input),
      telegramClient: { getUpdates, sendMessage: async () => ({ message_id: 1 }) }
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it("a catalog read that never resolves: the reminder is already enqueued while the model tick is stalled", async () => {
      delete process.env.HOUGE_MODEL_ROLES; // resolved mode: the roles tick awaits the catalog first
      const store = RunStore.openInMemory();
      let release!: () => void; let calls = 0;
      vi.spyOn(RoleResolver.prototype, "refreshCatalog").mockImplementation(() => (calls++ === 0 ? Promise.resolve(false)
        : new Promise<boolean>((resolve) => { release = () => resolve(false); })));
      try {
        openOld(store);
        const controller = new AbortController();
        const done = runDaemonWith(store, controller, stopOnSecondPoll(controller));
        await until(() => calls >= 2); // the tick is parked inside the roles tick's catalog read
        expect(reminderKeys(store)).toHaveLength(1);
        release();
        await done;
      } finally { store.close(); }
    });

    it("a catalog read that fails: the reminder is still enqueued", async () => {
      delete process.env.HOUGE_MODEL_ROLES;
      const store = RunStore.openInMemory();
      let calls = 0; // the boot read resolves false (a failed read, as the real resolver reports it); the tick's read then throws
      vi.spyOn(RoleResolver.prototype, "refreshCatalog").mockImplementation(() => (calls++ === 0 ? Promise.resolve(false) : Promise.reject(new Error("catalog down"))));
      try {
        openOld(store);
        await idleCycle(store);
        expect(reminderKeys(store)).toHaveLength(1);
      } finally { store.close(); }
    });
  });

  it("a signal-path store error NEVER crashes the loop — the heartbeat still lands", async () => {
    const store = RunStore.openInMemory();
    try {
      (store as unknown as { runLessonDecayTick: () => never }).runLessonDecayTick = () => {
        throw new Error("db locked");
      };
      await idleCycle(store);
      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("the lesson-consolidate tick is wired into the signal path (armed → merges dupes)", async () => {
    const saved = process.env.HOUGE_LESSON_CONSOLIDATE_ENABLED;
    process.env.HOUGE_LESSON_CONSOLIDATE_ENABLED = "1";
    const store = RunStore.openInMemory();
    try {
      const a = store.addLesson({ scope: "ask", text: "be concise", source: "user_feedback" });
      const b = store.addLesson({ scope: "ask", text: "keep it short", source: "user_feedback" });
      // The tick's llmAnswer rides the injected daemon adapter; answer the consolidate call with
      // a valid clusters JSON, and fall back to okAnswer for every other (loop/intent) call.
      const clusters = JSON.stringify({ clusters: [{ ids: [a, b], text: "be concise; keep it short merged", avoid: null }] });
      await idleCycle(store, async (input) => {
        const system = typeof input.system === "string" ? input.system : "";
        if (system.includes(LESSON_CONSOLIDATE_DISCIPLINE)) {
          return { ok: true as const, output: { question: "", answer: clusters, model: "fake" } };
        }
        return okAnswer(input);
      });
      // 2 dupes collapsed to 1, and the tick emitted its ledger event.
      expect(store.getActiveLessons("ask")).toHaveLength(1);
      expect(store.getLedgerEvents().filter((e) => e.event_type === "lesson_consolidate_tick")).toHaveLength(1);
    } finally {
      store.close();
      if (saved === undefined) delete process.env.HOUGE_LESSON_CONSOLIDATE_ENABLED;
      else process.env.HOUGE_LESSON_CONSOLIDATE_ENABLED = saved;
    }
  });

  it("the idea-radar tick is wired into the signal path (armed → card inserted + ledger)", async () => {
    const saved = process.env.HOUGE_RADAR_ENABLED;
    process.env.HOUGE_RADAR_ENABLED = "1";
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    try {
      // Hermetic sources: only the Algolia URLs answer (injected radarFetch — no real network).
      const hnBody = JSON.stringify({
        hits: [{ objectID: "9001", title: "Show HN: cron for humans", points: 10, num_comments: 3 }]
      });
      const radarFetch = async (input: { url: string }) =>
        input.url.includes("hn.algolia.com")
          ? ({
              ok: true as const,
              result: { url: input.url, status: 200, content_type: "application/json", content: hnBody, truncated: false, bytes: 1 }
            })
          : ({ ok: false as const, error: "offline in tests" });
      const extract = JSON.stringify({
        cards: [{ verdict: "new", title: "Cron for humans", summary: "s", item_refs: ["hn_front:9001"] }]
      });
      await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        radarFetch,
        llmAdapter: async (input) => {
          const system = typeof input.system === "string" ? input.system : "";
          if (system.includes(RADAR_EXTRACT_DISCIPLINE)) {
            return { ok: true as const, output: { question: "", answer: extract, model: "fake" } };
          }
          return okAnswer(input);
        },
        telegramClient: {
          getUpdates: stopOnSecondPoll(controller),
          sendMessage: async () => ({ message_id: 1 })
        }
      });
      // The tick rode the cycle: card landed, marker stamped, ledger event emitted.
      expect(store.listActiveIdeas(10).map((c) => c.slug)).toEqual(["cron-for-humans"]);
      expect(store.getRadarLastRun()).not.toBeNull();
      expect(store.getLedgerEvents().filter((e) => e.event_type === "idea_radar_tick")).toHaveLength(1);
    } finally {
      store.close();
      if (saved === undefined) delete process.env.HOUGE_RADAR_ENABLED;
      else process.env.HOUGE_RADAR_ENABLED = saved;
    }
  });

  it("the idea-panel tick is wired into the signal path (armed → latch + snapshot + ledger)", async () => {
    const saved = process.env.HOUGE_RADAR_PANEL_ENABLED;
    process.env.HOUGE_RADAR_PANEL_ENABLED = "1";
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    try {
      // Seed the thin-board floor (3 active cards, distinct momenta).
      for (const [slug, n] of [["a", 3], ["b", 2], ["c", 1]] as const) {
        store.insertIdeaCard({
          slug,
          title: `Idea ${slug}`,
          summary: `summary ${slug}`,
          sources: {
            hn_front: Array.from({ length: n }, (_, i) => ({
              id: `hn_front:${slug}-${i}`,
              url: `https://news.ycombinator.com/item?id=${slug}${i}`,
              title: `item ${slug}-${i}`
            }))
          },
          now: "2026-07-20T10:00:00.000Z"
        });
      }
      // Hermetic seats (prod builds pinned kimi/gemini adapters + real spawns; tests inject):
      // two judges vote → quorum holds; codex + chair fail → mean-score fallback publishes.
      const scores = JSON.stringify({
        scores: [1, 2, 3].map((card) => ({ card, score: 5, reason: `r${card}` }))
      });
      await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        panelSeats: {
          judges: {
            kimi: async () => ({ ok: true, answer: scores }),
            gemini: async () => ({ ok: true, answer: scores })
          },
          codexJudge: async () => ({ ok: false, unavailable: true }),
          chair: async () => ({ ok: false, unavailable: true })
        },
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: stopOnSecondPoll(controller),
          sendMessage: async () => ({ message_id: 1 })
        }
      });
      // The tick rode the cycle: weekly latch stamped, snapshot upserted, ledger event emitted.
      expect(store.getPanelLastRun()).not.toBeNull();
      const snapshot = store.getLatestShortlist();
      expect(snapshot).not.toBeNull();
      expect(snapshot!.cards).toHaveLength(3);
      const events = store.getLedgerEvents().filter((e) => e.event_type === "idea_panel_tick");
      expect(events).toHaveLength(1);
    } finally {
      store.close();
      if (saved === undefined) delete process.env.HOUGE_RADAR_PANEL_ENABLED;
      else process.env.HOUGE_RADAR_PANEL_ENABLED = saved;
    }
  });

  /** Pending ask + one in-window run that applied the lesson (attribution seed). */
  function seedPendingSession(store: RunStore, lesson: number): void {
    store.writePendingRating({ chat_id: "222", asked_at: minutesAgo(10), window_start: minutesAgo(120) });
    store.recordChatTurn({ chat_id: "222", run_id: "run_w1", role: "user", text: "q", created_at: minutesAgo(60) });
    store.recordLoopStarted("run_w1", {
      manifest: ["llm_answer"],
      hint: "ask",
      applied_artifacts: { lesson_scopes: ["ask"], lesson_ids: [lesson], skill_scopes: [] }
    });
  }

  /** Run the daemon over one update; the attribution pass names `lesson` culprit. */
  async function captureCycle(store: RunStore, lesson: number, text: string, waitForReply = false): Promise<string[]> {
    const controller = new AbortController();
    const sent: string[] = [];
    const root = projectRoot();
    let calls = 0;
    await runTelegramDaemon({
      store,
      projectRoot: root,
      omp: fakeOmp(root),
      allowlist: ALLOWLIST,
      stopSignal: controller.signal,
      longPollTimeoutSeconds: 0,
      llmAdapter: async (input) => {
        if (input.system === RATING_ATTRIBUTION_DISCIPLINE) {
          return {
            ok: true,
            output: { question: input.question, answer: `{"culprit_lesson_id":${lesson},"reason":"没用"}`, model: "fake" }
          };
        }
        return okAnswer(input);
      },
      telegramClient: {
        getUpdates: async () => {
          calls += 1;
          if (calls === 1) return [askUpdate(70, text)];
          if (waitForReply) return stopWhen(controller, () => sent.some((t) => t.includes("ECHO:")));
          controller.abort();
          return [];
        },
        sendMessage: async ({ text: out }) => {
          sent.push(out);
          return { message_id: sent.length };
        }
      }
    });
    return sent;
  }

  it("captures a bare-digit rating end-to-end: code-owned ack delivered, culprit flagged", async () => {
    const store = RunStore.openInMemory();
    try {
      const lesson = store.addLesson({ scope: "ask", text: "结尾加俏皮话", source: "user_feedback" });
      seedPendingSession(store, lesson);
      const sent = await captureCycle(store, lesson, "1");

      // The code-owned ack was delivered — never a model answer; no run for the digit.
      expect(sent).toContain(RATING_ACK_TEXT);
      expect(store.getLastSessionRating("222")).toMatchObject({ rating: 1, comment: null });
      const row = store.getLesson(lesson)!;
      expect(row.corrected_count).toBe(1);
      expect(row.reuse_value).toBeCloseTo(0.5); // low capture adds no credit; the culprit flag pays −0.5
      expect(parseRatingHistory(row.rating_history).some((e) => e.flag === "culprit")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("a processRatingSignal THROW never crashes the poll loop (⓪·3f P2): rating already durable, ack sent, heartbeat lands", async () => {
    const store = RunStore.openInMemory();
    try {
      const lesson = store.addLesson({ scope: "ask", text: "结尾加俏皮话", source: "user_feedback" });
      seedPendingSession(store, lesson);
      const controller = new AbortController();
      const sent: string[] = [];
      let calls = 0;
      const result = await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        // The attribution follow-up throws OUTRIGHT (not ok:false) — the worst case.
        llmAdapter: async (input) => {
          if (input.system === RATING_ATTRIBUTION_DISCIPLINE) throw new Error("attribution chain exploded");
          return okAnswer(input);
        },
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [askUpdate(80, "1")];
            controller.abort();
            return [];
          },
          sendMessage: async ({ text }) => {
            sent.push(text);
            return { message_id: sent.length };
          }
        }
      });

      // The rating was captured + acked BEFORE the follow-up threw — nothing lost.
      expect(sent).toContain(RATING_ACK_TEXT);
      expect(store.getLastSessionRating("222")).toMatchObject({ rating: 1, comment: null });
      // The attribution pass never landed: no culprit flag, no correction.
      const row = store.getLesson(lesson)!;
      expect(row.corrected_count).toBe(0);
      expect(parseRatingHistory(row.rating_history).some((e) => e.flag === "culprit")).toBe(false);
      // The loop survived: the cycle finished cleanly and the OK heartbeat landed.
      expect(result.cycles).toBeGreaterThanOrEqual(1);
      expect(result.consecutive_failures).toBe(0);
      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
      expect(store.getPollHeartbeat()?.last_error).toBeNull();
    } finally {
      store.close();
    }
  });

  it("digit + comment end-to-end: the comment runs as the turn (real answer, no ack) AND the culprit is flagged", async () => {
    const store = RunStore.openInMemory();
    try {
      const lesson = store.addLesson({ scope: "ask", text: "结尾加俏皮话", source: "user_feedback" });
      seedPendingSession(store, lesson);
      const sent = await captureCycle(store, lesson, "1 帮我查一下明天的天气", true);

      // The piggy-backed request got a REAL answer (the fake chain echoes the question);
      // no code-owned ack was sent — the swallow case is dead.
      expect(sent).not.toContain(RATING_ACK_TEXT);
      expect(sent).not.toContain(RATING_ACK_COMMENT_TEXT);
      expect(sent.some((t) => t.includes("帮我查一下明天的天气"))).toBe(true);
      // The chat record shows the comment text (what the model saw).
      const userTurns = store.getRecentChatTurns("222", 10).filter((t) => t.role === "user");
      expect(userTurns.at(-1)?.text).toBe("帮我查一下明天的天气");
      // The rating + comment were banked and the attribution follow-up still ran.
      expect(store.getLastSessionRating("222")).toMatchObject({ rating: 1, comment: "帮我查一下明天的天气" });
      const row = store.getLesson(lesson)!;
      expect(row.corrected_count).toBe(1);
      expect(parseRatingHistory(row.rating_history).some((e) => e.flag === "culprit")).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("runTelegramDaemon — scheduler tick (B10b, ADR 0017)", () => {
  /** One full idle cycle whose tick may fire a schedule; the second poll stops the daemon (once the fired turn answered, when armed). */
  async function idleSchedulerCycle(store: RunStore): Promise<string[]> {
    const controller = new AbortController();
    const sent: string[] = [];
    const root = projectRoot();
    let calls = 0;
    await runTelegramDaemon({
      store,
      projectRoot: root,
      omp: fakeOmp(root),
      allowlist: ALLOWLIST,
      stopSignal: controller.signal,
      longPollTimeoutSeconds: 0,
      llmAdapter: async (input) => okAnswer(input),
      telegramClient: {
        // the first cycle's tick fires the schedule; its detached turn answers before the second poll stops the daemon
        getUpdates: async () => {
          calls += 1;
          if (calls === 1) return [];
          return process.env.HOUGE_SCHEDULER_ENABLED === "1" ? stopWhen(controller, () => sent.length > 0) : (controller.abort(), []);
        },
        sendMessage: async ({ text }) => {
          sent.push(text);
          return { message_id: sent.length };
        }
      }
    });
    return sent;
  }

  it("fires a due schedule end-to-end: the fired turn runs on the planner and its report reaches the chat", async () => {
    process.env.HOUGE_SCHEDULER_ENABLED = "1";
    const store = RunStore.openInMemory();
    try {
      const task = store.addScheduledTask({
        chat_id: "222", // the allowlisted chat
        goal: "AI周报：搜HN/X本周AI新闻并总结",
        spec_json: '{"kind":"daily","at":"08:00"}',
        tz: "Australia/Sydney",
        next_run_at: new Date(Date.now() - 60_000).toISOString() // due
      });

      const sent = await idleSchedulerCycle(store);

      // The scheduled goal ran as a turn and its answer was DELIVERED this cycle.
      expect(sent.some((t) => t.includes("AI周报"))).toBe(true);
      // The fire is audited and the cursor advanced into the future (no refire loop).
      const fired = store.getLedgerEvents().filter((e) => e.event_type === "schedule_fired");
      expect(fired.length).toBe(1);
      expect(fired[0]!.payload.schedule_id).toBe(task.schedule_id);
      const after = store.getScheduledTask(task.schedule_id)!;
      expect(Date.parse(after.next_run_at)).toBeGreaterThan(Date.now());
      expect(after.state).toBe("enabled");
    } finally {
      store.close();
    }
  });

  it("flag OFF (default): the same due schedule never fires — the daemon tick is inert", async () => {
    const store = RunStore.openInMemory();
    try {
      store.addScheduledTask({
        chat_id: "222",
        goal: "AI周报：搜HN/X本周AI新闻并总结",
        spec_json: '{"kind":"daily","at":"08:00"}',
        tz: "Australia/Sydney",
        next_run_at: new Date(Date.now() - 60_000).toISOString()
      });

      const sent = await idleSchedulerCycle(store);

      expect(sent).toEqual([]);
      expect(store.getLedgerEvents().filter((e) => e.event_type === "schedule_fired")).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("park marker retirement (ADR 0018 revival)", () => {
  it("clears the park marker on the first successful cycle — so the NEXT gap is reported for real", async () => {
    // The parked process leaves houge.parked so the post-revival sweep can classify the heartbeat
    // gap as deliberate. Once the daemon has demonstrably completed a cycle, that evidence must
    // go, or a later crash would be misread as another park.
    const { clearParkMarker, readParkMarker, writeParkMarker } = await import("../../src/run/tombstone.js");
    const markerDir = mkdtempSync(join(tmpdir(), "houge-daemon-park-"));
    const saved = process.env.HOUGE_PARK_MARKER_PATH;
    process.env.HOUGE_PARK_MARKER_PATH = join(markerDir, "houge.parked");
    writeParkMarker({ parked_at: "2026-09-04T11:41:08.000Z", by: "paco" });
    expect(readParkMarker()).not.toBeNull();

    const store = RunStore.openInMemory();
    const controller = new AbortController();
    let calls = 0;
    try {
      await runTelegramDaemon({
        store,
        projectRoot: projectRoot(),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls >= 2) controller.abort(); // one full successful cycle, then stop
            return [];
          },
          sendMessage: async () => ({ message_id: 1 })
        }
      });

      expect(store.getPollHeartbeat()?.last_success_at).not.toBeNull();
      expect(readParkMarker()).toBeNull();
    } finally {
      store.close();
      clearParkMarker();
      if (saved === undefined) delete process.env.HOUGE_PARK_MARKER_PATH;
      else process.env.HOUGE_PARK_MARKER_PATH = saved;
      rmSync(markerDir, { recursive: true, force: true });
    }
  });
});

describe("runTelegramDaemon — the audit chokepoint (slice 2)", () => {
  it("slice 2: a daemon turn records run-scoped llm_attempt rows (one per planner model request, spec §8)", async () => {
    // The turn rides the planner now: its model requests are audited from the omp frames
    // (request_key <run_id>:<n>), not from an injected chain.
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const root = projectRoot();
    let calls = 0;
    const sent: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined); // the no-key golden ticks log their skip; assert it, keep output pristine
    try {
      await runTelegramDaemon({
        store,
        projectRoot: root,
        omp: fakeOmp(root, { "*": { rpcText: "stub answer" } }),
        allowlist: ALLOWLIST,
        stopSignal: controller.signal,
        longPollTimeoutSeconds: 0,
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [askUpdate(50, "question one")];
            return stopWhen(controller, () => sent.length > 0);
          },
          sendMessage: async ({ text }) => { sent.push(text); return { message_id: 1 }; }
        }
      });
      // The daily golden-set ticks audit their own attempts (roles "injection", "memory_kind", "settle" and the roles tick's model "probe", no run); this test is about the planner's run-scoped rows.
      const attempts = store.getLedgerEvents().filter((e) => e.event_type === "llm_attempt" && e.payload.role !== "injection" && e.payload.role !== "memory_kind" && e.payload.role !== "settle" && e.payload.role !== "probe");
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.every((e) => typeof e.run_id === "string")).toBe(true);
      expect(err.mock.calls.flat().some((l) => String(l).includes("memory.kind golden set skipped"))).toBe(true);
      expect(attempts.every((e) => e.payload.outcome === "ok" && String(e.payload.request_key).startsWith(`${e.run_id}:`))).toBe(true);
    } finally {
      err.mockRestore();
      store.close();
    }
  });

  it("hands the client's downloadFile to the worker: flag ON → a voice update reaches the downloader; flag OFF → it does not and today's acknowledgement is sent", async () => {
    for (const flag of ["true", "false"]) {
      process.env.HOUGE_MEDIA_INGEST_ENABLED = flag;
      const store = RunStore.openInMemory();
      const controller = new AbortController();
      const sent: string[] = [];
      const downloadFile = vi.fn(async () => ({ bytes: new Uint8Array([1]) }));
      let calls = 0;
      const root = projectRoot();
      try {
        await runTelegramDaemon({
          store,
          projectRoot: root,
          omp: fakeOmp(root),
          allowlist: ALLOWLIST,
          stopSignal: controller.signal,
          longPollTimeoutSeconds: 0,
          llmAdapter: async (input) => okAnswer(input),
          telegramClient: {
            getUpdates: async () => {
              calls += 1;
              if (calls === 1) {
                return [{ update_id: 32, message: { message_id: 1, voice: { file_id: "v", file_unique_id: "u", duration: 3 }, from: { id: 111 }, chat: { id: 222 } } }];
              }
              return stopWhen(controller, () => sent.length > 0); // the ingest runs inside the detached turn
            },
            sendMessage: async ({ text }) => { sent.push(text); return { message_id: sent.length }; },
            downloadFile
          }
        });
        if (flag === "true") {
          // The injected LLM adapter means no real media leg: the download happens, then the run fails leg_failed — loudly.
          expect(downloadFile).toHaveBeenCalledTimes(1);
          expect(sent.some((t) => /couldn't transcribe/.test(t))).toBe(true);
        } else {
          expect(downloadFile).not.toHaveBeenCalled();
          expect(sent.some((t) => t.includes("我暂时看不了图片内容"))).toBe(true);
        }
      } finally {
        store.close();
      }
    }
  });
});

describe("the daemon's sweep wiring (M9)", () => {
  const allowlist = { users: [], chats: [{ telegram_chat_id: 222, label: "p", allowed_identity_ids: ["paco"] }] };
  it("checks disk_free_low on the omp data dir (houge.sqlite's directory) and pages the operator chat", () => {
    const store = RunStore.openInMemory();
    try {
      expect(invariantSweepInput({ store, allowlist, projectRoot: "/repo", omp: { dataDir: "/data" } }, "t")).toMatchObject({ dataDir: "/data", chat_id: "222", now: "t" });
      expect(invariantSweepInput({ store, allowlist, projectRoot: "/repo" }, "t").dataDir).toBe("/repo");
    } finally {
      store.close();
    }
  });

  it("boot fails the turns a crash left queued and the expired planner leases, and the replies go out (B1)", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    const sent: string[] = [];
    const queued = createQueuedTurnRun(store, "never dispatched"); const running = createQueuedTurnRun(store, "mid-turn at the crash");
    store.claimRun(running, "planner:555:dead", 1);
    await new Promise((r) => setTimeout(r, 1_100)); // the dead owner's lease runs out
    try {
      const controller = new AbortController();
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
        telegramClient: { getUpdates: async () => stopWhen(controller, () => sent.length >= 2), sendMessage: async ({ text }) => { sent.push(text); return { message_id: sent.length }; } } });
      expect([store.getRunState(queued), store.getRunState(running)]).toEqual(["failed", "failed"]);
      expect(sent).toEqual([PLANNER_EXIT_TEXT, PLANNER_EXIT_TEXT]);
    } finally {
      store.close();
    }
  });

  it("a planner lease that expires while the daemon runs is failed on the recovery timer, not left running (B1)", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    const sent: string[] = [];
    try {
      const controller = new AbortController();
      let run = "";
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
        leaseRecoveryMs: 50,
        telegramClient: {
          getUpdates: async () => {
            if (!run) { run = createQueuedTurnRun(store, "owner hung"); store.claimRun(run, "planner:555:hung", 1); }
            return stopWhen(controller, () => sent.length >= 1);
          },
          sendMessage: async ({ text }) => { sent.push(text); return { message_id: sent.length }; }
        } });
      expect(store.getRunState(run)).toBe("failed");
      expect(sent).toEqual([PLANNER_EXIT_TEXT]);
    } finally {
      store.close();
    }
  });

  it("boot reads the Jev anchor from the project root, not the cwd (a root holding files is read; one without opens jev_anchor_missing)", async () => {
    const run = async (root: string): Promise<string[]> => {
      const store = RunStore.openInMemory();
      try {
        const controller = new AbortController(); controller.abort();
        await runDaemon({ ...NO_AGY_SELFTEST, store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal,
          telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
        return store.listOpenIncidents().map((i) => i.kind).filter((k) => k.startsWith("jev_anchor"));
      } finally { store.close(); }
    };
    expect(await run(projectRoot())).toEqual(["jev_anchor_missing"]);
    const withFiles = projectRoot();
    mkdirSync(join(withFiles, ".houge", "jev-tree"), { recursive: true });
    for (const f of ["replay.jsonl", "replay-permuted.jsonl", "labels.jsonl"]) writeFileSync(join(withFiles, ".houge", "jev-tree", f), "");
    expect(await run(withFiles)).toEqual(["jev_anchor_insufficient"]); // files found and read: no turns kept
  });

  it("boot resolves the golden drift incidents an older Jev version check opened per model (final fix D2); the daily tick's own stays", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    try {
      store.openIncident({ kind: "decision_golden_drift", subject: "tool.injection:jev-old", detail: {}, now: "2026-10-22T00:00:00.000Z" });
      store.openIncident({ kind: "decision_golden_drift", subject: "tool.injection", detail: {}, now: "2026-10-22T00:00:00.000Z" });
      const controller = new AbortController(); controller.abort();
      await runDaemon({ ...NO_AGY_SELFTEST, store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(store.listOpenIncidents().filter((i) => i.kind === "decision_golden_drift").map((i) => i.subject)).toEqual(["tool.injection"]);
    } finally {
      store.close();
    }
  });

  it("boot validates the omp config: a malformed value opens omp_config_invalid before the first poll (B4)", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    process.env.HOUGE_OMP_LEASE_TTL_S = "20";
    try {
      const controller = new AbortController(); controller.abort();
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
      // boot also imports the Jev anchor and seeds the grow zone: this fixture project root has neither reference files nor grow-seed/, so those incidents are expected and are not the subject
      expect(store.listOpenIncidents().filter((i) => i.kind !== "jev_anchor_missing" && i.kind !== "grow_seed_failed").map((i) => [i.kind, JSON.parse(i.detail_json).invalid])).toEqual([["omp_config_invalid", ["HOUGE_OMP_LEASE_TTL_S"]]]);
    } finally {
      store.close();
    }
  });

  // Decision 4 / spec §4: the daemon reads omp's catalog once before the first turn. An unreadable catalog must be
  // visible (one ledger note) and must leave every role on its code list, never an empty chain.
  it("boot reads omp's model catalog once before the first poll; an unreadable catalog leaves one note", async () => {
    process.env.HOUGE_MODEL_ROLES = "resolved"; // the catalog read is the subject (the suite default is static)
    const store = RunStore.openInMemory();
    const root = projectRoot();
    try {
      const controller = new AbortController(); controller.abort();
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root, { modelsExit: 1 }), allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(store.getLedgerEvents().filter((e) => e.event_type === "model_catalog_unavailable").map((e) => e.payload)).toEqual([{ reason: "read_failed", source: "omp" }]);
    } finally {
      store.close();
    }
  });

  it("a readable catalog at boot leaves no unavailable note", async () => {
    process.env.HOUGE_MODEL_ROLES = "resolved"; // the catalog read is the subject (the suite default is static)
    const store = RunStore.openInMemory();
    const root = projectRoot();
    try {
      const controller = new AbortController(); controller.abort();
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(store.getLedgerEvents().filter((e) => e.event_type === "model_catalog_unavailable")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("boot names a still-set retired HOUGE_OMP_* chain variable once (a stale .env is visible, never fatal)", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    process.env.HOUGE_OMP_PLANNER = "kimi-code/k3"; // restored by pinOmpEnv
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const controller = new AbortController(); controller.abort();
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(warn.mock.calls.flat().filter((l) => String(l).includes("HOUGE_OMP_PLANNER"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
      store.close();
    }
  });

  // F14: one failed boot read must not leave the roles a day on stale lists. The poll loop offers the resolver its
  // hourly retry each cycle; the resolver owns the window (tests/omp/role-resolver.test.ts).
  it("each poll cycle offers the resolver its hourly retry of a failed catalog read", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    const roles = new RoleResolver({ store, env: () => ({}), readCatalog: async () => null });
    let offered = 0;
    roles.retryFailedRead = () => { offered += 1; return null; };
    try {
      const controller = new AbortController();
      await runTelegramDaemon({ store, projectRoot: root, omp: { ...fakeOmp(root), roles }, allowlist: ALLOWLIST, stopSignal: controller.signal,
        telegramClient: { getUpdates: stopOnSecondPoll(controller), sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(offered).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
    }
  });

  it("a sweep that runs clears every planner's crash latch (spec §7: 'until the next sweep or /rearm'); a throttled one does not (B3)", () => {
    const store = RunStore.openInMemory();
    const env = { HOUGE_INVARIANT_SWEEP_ENABLED: "1", HOUGE_INVARIANT_SWEEP_INTERVAL_MINUTES: "5" };
    try {
      const reset = vi.fn();
      const worker = { plannerSupervisors: () => [{ resetCrashGuard: reset }, { resetCrashGuard: reset }] };
      const input = { store, now: "2026-10-01T00:00:00.000Z", env };
      expect(sweepAndRearm(input, worker).swept).toBe(true);
      expect(reset).toHaveBeenCalledTimes(2);
      expect(sweepAndRearm({ ...input, now: "2026-10-01T00:01:00.000Z" }, worker).swept).toBe(false);
      expect(reset).toHaveBeenCalledTimes(2);
    } finally {
      store.close();
    }
  });
});

// Final fix G1/G2 (testing Imp): the Jev version check's daemon wiring. Deleting the tick call, awaiting it, passing the
// wrong signal or dropping the chat would leave every unit test green; only these see it.
describe("runTelegramDaemon — the Jev version check wiring (final fix G1, G2)", () => {
  const CAND = "jev-cand";
  afterEach(() => resetJevJobForTests());
  const serve = (store: RunStore) => store.llmAuditSink({ correlation_id: "t", role: "triage" }).record({ provider: "jev", role: "", outcome: "ok", model: CAND, latency_ms: 1 });

  it("a poll cycle starts the check without awaiting it; the hung client is called; the stop signal ends the check", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    try {
      seedJevAnchor(store, "jev-anchor"); serve(store);
      const controller = new AbortController();
      let calls = 0; let polls = 0;
      const hung = async (): Promise<JevResult> => { // parked until the daemon stops; then reports another id, so nothing is recorded
        calls += 1;
        await new Promise<void>((r) => { if (controller.signal.aborted) r(); else controller.signal.addEventListener("abort", () => r(), { once: true }); });
        return { ok: true, model: "jev-elsewhere", answers: {}, input_tokens: 1, latency_ms: 1 };
      };
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal, jevCheckClient: () => hung,
        telegramClient: { getUpdates: async () => { polls += 1; if (polls >= 2) { await until(() => calls > 0); controller.abort(); } return []; },
          sendMessage: async () => ({ message_id: 1 }) } as never });
      expect(polls).toBeGreaterThanOrEqual(2); // the cycle returned while the check's first ask was parked
      expect(calls).toBe(1);
      await jevJobSettled();
      const row = store.getJevModel(CAND)!;
      expect(row.state).toBe("checking"); // stopped, resumable
      expect(store.listJevCheckRuns(CAND, row.generation, "tree")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("the allowlist's chat reaches the check: an insufficient card goes to it and binds Accept to it", async () => {
    const store = RunStore.openInMemory();
    const root = projectRoot();
    try {
      serve(store); // no anchor: the check ends insufficient at once, no Jev call
      const controller = new AbortController();
      const sent: Array<{ chat_id: unknown; text: string }> = [];
      let polls = 0;
      const never = (): never => { throw new Error("no Jev call expected"); };
      await runTelegramDaemon({ store, projectRoot: root, omp: fakeOmp(root), allowlist: ALLOWLIST, stopSignal: controller.signal, jevCheckClient: () => never,
        telegramClient: { getUpdates: async () => ((polls += 1) >= 2 ? stopWhen(controller, () => sent.some((m) => m.text.includes("cannot be checked"))) : []),
          sendMessage: async (m: { chat_id: unknown; text: string }) => { sent.push(m); return { message_id: sent.length }; } } as never });
      expect(sent.filter((m) => m.text.includes("cannot be checked")).map((m) => String(m.chat_id))).toEqual(["222"]);
      expect(JSON.parse(store.getJevModel(CAND)!.detail_json!)).toMatchObject({ card_chat: "222" });
    } finally {
      store.close();
    }
  });

  it("shutdown waits for the check at most JEV_JOB_SHUTDOWN_CAP_MS: at the cap on a pending job, at once on a settled one, a rejection swallowed, no timer left", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      void settledWithin(new Promise<void>(() => undefined), JEV_JOB_SHUTDOWN_CAP_MS).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(JEV_JOB_SHUTDOWN_CAP_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      let early = false;
      void settledWithin(Promise.resolve(), JEV_JOB_SHUTDOWN_CAP_MS).then(() => { early = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(early).toBe(true);
      await expect(settledWithin(Promise.reject(new Error("job failed")), JEV_JOB_SHUTDOWN_CAP_MS)).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(JEV_JOB_SHUTDOWN_CAP_MS).toBe(5_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runTelegramDaemon — boot record (houge_status, 2026-10-02)", () => {
  // Live 2026-10-02: after a self-write reload Houge could not tell it had restarted. The daemon now
  // records each boot once, with a reason derived only from what it already knows at boot.
  const SHA = "4431d13aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const CODE = {
    head_sha: SHA, head_subject: "fix(x): y", head_committed_at: "2026-10-02T07:00:00.000Z",
    build_input_committed_at: "2026-10-02T06:00:00.000Z", dist_built_at: "2026-10-02T07:30:00.000Z", src_newer_than_dist: true
  };
  const HOST_UP = () => "2026-01-01T00:00:00.000Z";
  let markerDir: string;
  let savedPark: string | undefined;
  beforeEach(() => {
    markerDir = mkdtempSync(join(tmpdir(), "houge-daemon-boot-"));
    savedPark = process.env.HOUGE_PARK_MARKER_PATH;
    process.env.HOUGE_PARK_MARKER_PATH = join(markerDir, "houge.parked");
  });
  afterEach(() => {
    if (savedPark === undefined) delete process.env.HOUGE_PARK_MARKER_PATH;
    else process.env.HOUGE_PARK_MARKER_PATH = savedPark;
    rmSync(markerDir, { recursive: true, force: true });
  });

  async function boot(store: RunStore, now = "2026-10-02T07:34:00.000Z"): Promise<void> {
    const controller = new AbortController();
    await runTelegramDaemon({
      store, projectRoot: projectRoot(), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
      now: () => now, resolveHead: () => SHA, resolveDistStale: () => false, resolveBootCode: () => CODE, hostBootedAt: HOST_UP,
      llmAdapter: async (input) => okAnswer(input),
      telegramClient: { getUpdates: async () => { controller.abort(); return []; }, sendMessage: async () => ({ message_id: 1 }) }
    });
  }

  it("a self-write reload boot records the merged sha, the code facts and this pid", async () => {
    const store = RunStore.openInMemory();
    try {
      store.writeReloadMarker({ sha: SHA, subject: "fix clock skill", branch: "houge/selfwrite/run_9", merged_at: "2026-10-02T07:33:00.000Z" });
      await boot(store);
      expect(store.getLatestDaemonBoot()).toMatchObject({
        started_at: "2026-10-02T07:34:00.000Z", pid: process.pid, reason: "self_write_reload", reload_sha: SHA,
        reload_subject: "fix clock skill", reload_branch: "houge/selfwrite/run_9", ...CODE
      });
    } finally {
      store.close();
    }
  });

  it("a clean stop is recorded, so the next boot is a kickstart; a boot after an unrecorded stop is a crash recovery", async () => {
    const store = RunStore.openInMemory();
    try {
      await boot(store, "2026-10-02T07:34:00.000Z");
      expect(store.getLatestDaemonBoot()?.stopped_at).not.toBeNull();
      await boot(store, "2026-10-02T08:00:00.000Z");
      expect(store.getLatestDaemonBoot()).toMatchObject({ started_at: "2026-10-02T08:00:00.000Z", reason: "kickstart" });
      store.recordDaemonBoot({ ...CODE, boot_id: "crashed", started_at: "2026-10-02T08:30:00.000Z", pid: 1, reason: "kickstart",
        reload_sha: null, reload_subject: null, reload_branch: null, reload_merged_at: null });
      await boot(store, "2026-10-02T09:00:00.000Z");
      expect(store.getLatestDaemonBoot()).toMatchObject({ started_at: "2026-10-02T09:00:00.000Z", reason: "crash_recovery" });
    } finally {
      store.close();
    }
  });

  it("a park marker at boot is a revive after /kill", async () => {
    const { writeParkMarker } = await import("../../src/run/tombstone.js");
    const store = RunStore.openInMemory();
    try {
      await boot(store);
      writeParkMarker({ parked_at: "2026-10-02T07:40:00.000Z" });
      await boot(store, "2026-10-02T08:00:00.000Z");
      expect(store.getLatestDaemonBoot()?.reason).toBe("revive_after_kill");
    } finally {
      store.close();
    }
  });

  it("the very first boot on this DB is unknown, and a marker store error never stops the boot record", async () => {
    const store = RunStore.openInMemory();
    try {
      (store as unknown as { consumeReloadMarker: () => never }).consumeReloadMarker = () => { throw new Error("db locked"); };
      await boot(store);
      expect(store.getLatestDaemonBoot()?.reason).toBe("unknown");
    } finally {
      store.close();
    }
  });
});

describe("runTelegramDaemon — shutdown during a slow tick (live 2026-10-02 01:06)", () => {
  // A kickstart landed mid-distill (sequential 7–13 s model calls); the poll loop awaited the whole tick and
  // launchd's 40 s ExitTimeOut SIGKILLed the daemon: no clean stop, the next boot read crash_recovery. The CLI
  // turns SIGTERM into exactly this abort of the stop signal (cli.ts), so the test aborts it mid-tick.
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.HOUGE_EPISODIC_ENABLED; process.env.HOUGE_EPISODIC_ENABLED = "1"; });
  afterEach(() => { if (saved === undefined) delete process.env.HOUGE_EPISODIC_ENABLED; else process.env.HOUGE_EPISODIC_ENABLED = saved; });

  it("a stop during a slow distill returns after the in-flight call, records a clean stop, and commits no part of the window", async () => {
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const CALL_MS = 400;
    const facts = Array.from({ length: 8 }, (_, i) => ({ fact: `Paco owns bike ${i}` }));
    let abortedAt = 0;
    try {
      store.addEpisodicFact({ chat_id: "222", fact: "Paco owns a car", created_at: new Date(Date.now() - 3 * 86_400_000).toISOString() });
      store.recordChatTurn({ chat_id: "222", run_id: "r1", role: "user", text: "I own eight bikes", created_at: new Date(Date.now() - 90 * 60_000).toISOString() });
      await runTelegramDaemon({
        store, projectRoot: projectRoot(), allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0,
        llmAdapter: async (input) => {
          await new Promise((resolve) => setTimeout(resolve, CALL_MS));
          const system = String(input.system ?? "");
          if (!system.includes("DURABLE episodic facts")) return { ok: true as const, output: { question: "", answer: '{"verdict":"ADD"}', model: "fake" } };
          abortedAt = Date.now();
          controller.abort(); // SIGTERM while the extract call is in flight; eight reconcile calls would follow
          return { ok: true as const, output: { question: "", answer: JSON.stringify({ facts }), model: "fake" } };
        },
        telegramClient: { getUpdates: async () => [], sendMessage: async () => ({ message_id: 1 }) }
      });
      expect(abortedAt).toBeGreaterThan(0);
      expect(Date.now() - abortedAt).toBeLessThan(CALL_MS * 2);
      expect(store.getLatestDaemonBoot()?.stopped_at).not.toBeNull();
      expect(store.getEpisodicDistillWatermark("222")).toBeNull();
      expect(store.getActiveEpisodicFacts("222").map((f) => f.fact)).toEqual(["Paco owns a car"]);
    } finally {
      store.close();
    }
  });
  it("a stop aborts an in-flight empty-tier tap probe: the daemon exits within the shutdown cap and no model_probe row exists (review W5)", async () => {
    // Resolved: a static-mode tap is refused before any probe (final review Minor 2). The daily tick then probes too, on the same
    // seam, and its probes also settle only on the stop; `probing` tracks the tap's selector alone.
    vi.stubEnv("HOUGE_MODEL_ROLES", "resolved");
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const root = projectRoot();
    // Spec 2026-11-03 §6.1: argon is the pro tier's own member now; the empty tier needs a Gemini no tier reads for the card to offer.
    const catalog = [...withAgyGemini(parseOmpCatalog(readFileSync(new URL("../fixtures/omp-catalog-2026-11-02.json", import.meta.url).pathname, "utf8"))!).filter((m) => m.id !== "gemini-exp-1"),
      { provider: "agy-cli", id: "gemini-exp-1", thinking: null }];
    const roles = new RoleResolver({ store, env: () => ({ HOUGE_MODEL_ROLES: "resolved" }), readCatalog: async () => catalog });
    let probing = false;
    // Settles only when the daemon's stop reaches it: a probe that ignored the signal would be held to the cap instead.
    const modelProbe: ProbeFn = (sel, signal) => { if (sel === "agy-cli/gemini-exp-1") probing = true; return new Promise((r) => signal?.addEventListener("abort", () => r("aborted"), { once: true })); };
    const tapUpdate = { update_id: 90, callback_query: { id: "cbq_tier", from: { id: 111 }, message: { message_id: 5, chat: { id: 222 } }, data: tierCallbackData("gemini-pro", "gemini-exp-1") } };
    let calls = 0;
    try {
      const t0 = Date.now(); let stoppedAt = 0;
      await runTelegramDaemon({
        store, projectRoot: root, omp: { ...fakeOmp(root), roles }, allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0, modelProbe,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            calls += 1;
            if (calls === 1) return [tapUpdate];
            await until(() => probing); stoppedAt = Date.now(); controller.abort(); return [];
          },
          sendMessage: async () => ({ message_id: 1 })
        }
      });
      expect(probing).toBe(true);
      expect(Date.now() - stoppedAt).toBeLessThan(TIER_TAP_SHUTDOWN_CAP_MS + 1_000);
      expect(Date.now() - t0).toBeGreaterThan(0);
      expect(store.getLedgerEvents().filter((e) => e.event_type === "model_probe")).toEqual([]);
      expect(store.latestModelRoleOverrides().has("judges:2")).toBe(false);
    } finally {
      store.close();
      vi.unstubAllEnvs();
    }
  });
});

describe("runTelegramDaemon — the daily roles tick runs off the poll loop (final review I1)", () => {
  // The tick probes one model at a time, up to 60 s each on a slow provider. Awaited in the poll loop, that held every
  // message (a /kill included) for minutes once a day. Detached, it must also never run twice: its 24 h latch is written
  // only when it settles, so without an in-flight guard every poll cycle would start another tick probing the same models.
  it("a probe that never answers does not hold intake, a later poll starts no second tick, and the stop ends it within the cap", async () => {
    vi.stubEnv("HOUGE_MODEL_ROLES", "resolved");
    const store = RunStore.openInMemory();
    const controller = new AbortController();
    const root = projectRoot();
    const catalog = withAgyGemini(parseOmpCatalog(readFileSync(new URL("../fixtures/omp-catalog-2026-11-02.json", import.meta.url).pathname, "utf8"))!);
    let reads = 0;
    const roles = new RoleResolver({ store, env: () => ({ HOUGE_MODEL_ROLES: "resolved" }), readCatalog: async () => { reads += 1; return catalog; } });
    const probes: string[] = [];
    // Settles only when the daemon's stop reaches it: the tick is parked in its first probe for the whole test.
    const modelProbe: ProbeFn = (sel, signal) => { probes.push(sel); return new Promise((r) => signal?.addEventListener("abort", () => r("aborted"), { once: true })); };
    const notNow = { update_id: 91, callback_query: { id: "cbq_nn", from: { id: 111 }, message: { message_id: 5, chat: { id: 222 } }, data: "mt:gemini-pro:no" } };
    const sent: string[] = [];
    let polls = 0; let stoppedAt = 0;
    const stall = setTimeout(() => controller.abort(), 4_000); // an awaited tick never reaches poll 2: stop it so the assertions fail, not hang
    try {
      await runTelegramDaemon({
        store, projectRoot: root, omp: { ...fakeOmp(root), roles }, allowlist: ALLOWLIST, stopSignal: controller.signal, longPollTimeoutSeconds: 0, modelProbe,
        llmAdapter: async (input) => okAnswer(input),
        telegramClient: {
          getUpdates: async () => {
            polls += 1;
            if (polls === 1) return [];
            if (polls === 2) { await until(() => probes.length > 0); return [notNow]; }
            if (polls === 3) return []; // one more full cycle while the first tick is still probing
            stoppedAt = Date.now(); controller.abort(); return [];
          },
          sendMessage: async ({ text }) => { sent.push(text); return { message_id: sent.length }; }
        }
      });
      expect(polls).toBe(4);
      expect(sent).toContain("👍 Not now: judges:2 stays empty; the daily reminder lists it until it is filled.");
      expect([probes.length, reads]).toEqual([1, 2]); // the boot read and one tick's read; no second tick
      expect(Date.now() - stoppedAt).toBeLessThan(ROLES_TICK_SHUTDOWN_CAP_MS + 1_000);
      expect(store.getLedgerEvents().filter((e) => e.event_type === "model_roles_resolved" || e.event_type === "model_probe")).toEqual([]);
    } finally {
      clearTimeout(stall);
      store.close();
      vi.unstubAllEnvs();
    }
  });
});
