import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgySelfTestRun } from "../../src/gateway/agy-commands.js";
import { RunStore } from "../../src/run/run-store.js";
import { runTelegramDaemon } from "../../src/telegram/telegram-daemon.js";
import type { TelegramUpdate } from "../../src/triggers/telegram-trigger-adapter.js";
import { FAKE_AGY_CATALOG, pinOmpEnv } from "../helpers/omp-env.js";

// Spec 2026-11-18 §3.2 step 5: the daily self-test is the canary that a dead agy is seen within a day. It runs on its own
// detached job (an awaited 45 s call once got the daemon SIGKILLed through a kickstart), and shutdown waits for it and for
// an in-flight `/agy clear`, so a stop never leaves an agy child or a half-written verdict behind.
pinOmpEnv();

let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; vi.unstubAllEnvs(); });
const ALLOWLIST = { users: [{ telegram_user_id: 111, identity_id: "paco" }], chats: [{ telegram_chat_id: 222, label: "private", allowed_identity_ids: ["paco"] }] };
const clearMsg: TelegramUpdate = { update_id: 7001, message: { message_id: 7001, text: "/agy clear", from: { id: 111 }, chat: { id: 222 } } };

async function runDaemon(store: RunStore, agySelfTest: AgySelfTestRun, first: TelegramUpdate[] = []): Promise<AbortSignal> {
  const root = mkdtempSync(join(tmpdir(), "houge-daemon-agy-")); dirs.push(root);
  const stop = new AbortController(); let polls = 0;
  await runTelegramDaemon({ omp: FAKE_AGY_CATALOG, store, projectRoot: root, allowlist: ALLOWLIST, stopSignal: stop.signal, longPollTimeoutSeconds: 0, agySelfTest,
    llmAdapter: async (input) => ({ ok: true as const, output: { question: input.question, answer: "A", model: "fake" } }),
    telegramClient: { getUpdates: async () => { polls += 1; if (polls >= 2 && !stop.signal.aborted) stop.abort(); return polls === 1 ? first : []; }, sendMessage: async () => ({ message_id: 1 }) } });
  return stop.signal;
}

/** A run that hangs until the stop, then takes a little longer to clean up before it settles "aborted". */
function slowAbortRun(done: { at: number | null }): AgySelfTestRun {
  return (signal) => new Promise((resolve) => {
    signal?.addEventListener("abort", () => setTimeout(() => { done.at = Date.now(); resolve("aborted"); }, 50), { once: true });
  });
}
const freshRow = (store: RunStore) => store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok: false, failed: ["a"] }, "agy_selftest:x");

describe("runTelegramDaemon: the daily agy self-test", () => {
  it("with no row, a cycle runs the injected self-test once, with the daemon's stop signal", async () => {
    const store = RunStore.openInMemory();
    const signals: Array<AbortSignal | undefined> = [];
    const stop = await runDaemon(store, async (s) => { signals.push(s); return { ok: true, version: "1.5.10" }; });
    expect(signals).toEqual([stop]);
    store.close();
  });

  it("within 24 h of the newest row (a failing one), no cycle runs it", async () => {
    const store = RunStore.openInMemory();
    freshRow(store);
    const run = vi.fn<AgySelfTestRun>(async () => ({ ok: true, version: "1.5.10" }));
    await runDaemon(store, run);
    expect(run).not.toHaveBeenCalled();
    store.close();
  });

  it("shutdown waits for an in-flight tick", async () => {
    const store = RunStore.openInMemory();
    const done = { at: null as number | null };
    await runDaemon(store, slowAbortRun(done));
    expect(done.at).not.toBeNull();
    store.close();
  });

  it("shutdown waits for an in-flight /agy clear, which sends no verdict", async () => {
    const store = RunStore.openInMemory();
    freshRow(store); // the tick skips: only the clear runs
    const done = { at: null as number | null };
    await runDaemon(store, slowAbortRun(done), [clearMsg]);
    expect(done.at).not.toBeNull();
    const texts = (store as unknown as { db: { prepare(s: string): { all(): Array<{ payload_json: string }> } } }).db
      .prepare("SELECT payload_json FROM notification_outbox WHERE idempotency_key LIKE 'telegram:%:agy%'").all().map((r) => (JSON.parse(r.payload_json) as { text: string }).text);
    expect(texts).toHaveLength(1); // "checking agy…" only
    store.close();
  });
});
