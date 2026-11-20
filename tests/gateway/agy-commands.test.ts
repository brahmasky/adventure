import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TypedTaskEvent } from "../../src/domain/types.js";
import { AGY_CLEAR_BUSY_TEXT, AGY_CLEAR_CHECKING_TEXT, AGY_SELFTEST_TICK_MS, runAgySelfTestTick, singleFlightAgy, verdictText, type AgySelfTestRun } from "../../src/gateway/agy-commands.js";
import { incidentNotice } from "../../src/run/incident-route.js";
import { Gateway } from "../../src/gateway/gateway.js";
import { AGY_BREACH, AGY_SETTINGS, latchAgy } from "../../src/llm/providers/agy-guard.js";
import { AGY_UNAVAILABLE, type SelfTestResult } from "../../src/llm/providers/agy-selftest.js";
import { RunStore } from "../../src/run/run-store.js";
import { isSelfWriteActionEvent, normalizeTelegramUpdate } from "../../src/triggers/telegram-trigger-adapter.js";

/**
 * `/agy` is how Paco sees whether the Google reader is switched off and why, and `/agy clear` is the only way to switch it
 * back on: a clear that resolved on a failing or aborted self-test would turn a reader that agy no longer contains back on.
 * The daily tick is the canary that a dead agy is seen within a day; it must never clear a latch, and a failing agy must
 * not be re-run every poll.
 */
let store: RunStore; let update = 1000;
beforeEach(() => { store = RunStore.openInMemory(); vi.stubEnv("HOUGE_TELEGRAM_CHAT_ID", ""); });
afterEach(() => { store.close(); vi.unstubAllEnvs(); });

const ALLOW = { users: [{ telegram_user_id: 111, identity_id: "paco" }], chats: [{ telegram_chat_id: 222, label: "p", allowed_identity_ids: ["paco"] }] };
function cmd(text: string, id = ++update): TypedTaskEvent {
  const r = normalizeTelegramUpdate({ update_id: id, message: { message_id: id, text, from: { id: 111 }, chat: { id: 222 } } }, ALLOW);
  if (!r.ok || isSelfWriteActionEvent(r.event)) throw new Error("expected a task event");
  return r.event;
}
const replies = () => (store as unknown as { db: { prepare(s: string): { all(): unknown[] } } }).db
  .prepare("SELECT payload_json FROM notification_outbox WHERE idempotency_key LIKE 'telegram:%:agy%' ORDER BY created_at, rowid").all()
  .map((r) => (JSON.parse((r as { payload_json: string }).payload_json) as { text: string }).text);
const openKinds = () => store.listOpenIncidents().map((i) => `${i.kind}/${i.subject}`).sort();

/** A controllable self-test: each call returns a promise the test settles, and records the signal it was given. */
function deferredRun() {
  const calls: Array<{ signal: AbortSignal | undefined; settle: (r: SelfTestResult) => void }> = [];
  const run: AgySelfTestRun = (signal) => new Promise((resolve) => { calls.push({ signal, settle: resolve }); });
  return { run, calls };
}
function gw(run: AgySelfTestRun, stop?: AbortController) {
  return new Gateway(store, undefined, undefined, undefined, { agySelfTest: run, ...(stop ? { stopSignal: stop.signal } : {}) });
}
const latchAll = () => {
  store.openIncident({ kind: AGY_BREACH, subject: "houge-text", detail: {} });
  store.openIncident({ kind: AGY_SETTINGS, subject: "global_context", detail: {} });
  store.openIncident({ kind: AGY_UNAVAILABLE, subject: "agy", detail: {} });
};

describe("/agy (status)", () => {
  it("with no incident and no self-test row: the reader is on, no self-test yet, and the flap note", () => {
    const r = gw(deferredRun().run).intake(cmd("/agy"));
    expect(r).toMatchObject({ ok: true, status: "agy_returned" });
    const [text] = replies();
    expect(replies()).toHaveLength(1);
    expect(text).toContain("Google reader: on");
    expect(text).toContain("no self-test yet");
    expect(text).not.toContain(AGY_UNAVAILABLE);
    expect(text).toMatch(/re-latch within 10 minutes of a clear .*without/);
  });

  it("a latch held only in process (its incident write failed) shows as off, with the way out", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const spy = vi.spyOn(store, "openIncident").mockImplementation(() => { throw new Error("disk full"); });
    latchAgy(store, AGY_SETTINGS, "allow_rule", {});
    spy.mockRestore();
    gw(deferredRun().run).intake(cmd("/agy"));
    const [text] = replies();
    expect(text).not.toContain("(no latch)");
    expect(text).toContain("Google reader: off, latched in-process (incident write failed)");
    expect(text).toContain(`${AGY_SETTINGS}/allow_rule`);
    expect(text).toContain("/agy clear");
  });

  it("names each open latch incident and subject, agy_unavailable, and the newest row's version, outcome, exercised and model", () => {
    latchAll();
    store.recordMemoryEvent("agy_selftest", { version: "1.4.0", ok: true, exercised: true }, "agy_selftest:a");
    store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok: false, failed: ["a", "c"], exercised: false, model: "gemini-3.8-flash-low" }, "agy_selftest:b");
    gw(deferredRun().run).intake(cmd("/agy"));
    const [text] = replies();
    expect(text).toContain("Google reader: off");
    expect(text).toContain(`${AGY_BREACH} · houge-text`);
    expect(text).toContain(`${AGY_SETTINGS} · global_context`);
    expect(text).toContain(AGY_UNAVAILABLE);
    expect(text).toContain("1.5.10");
    expect(text).not.toContain("1.4.0");
    expect(text).toContain("fail (a, c)");
    expect(text).toContain("exercised: no");
    expect(text).toContain("gemini-3.8-flash-low");
  });

  it("each latch kind alone turns the reader off; agy_unavailable alone does not", () => {
    for (const [kind, subject, off] of [[AGY_BREACH, "houge-media", true], [AGY_SETTINGS, "allow_rule", true], [AGY_UNAVAILABLE, "agy", false]] as const) {
      store.close(); store = RunStore.openInMemory();
      store.openIncident({ kind, subject, detail: {} });
      gw(deferredRun().run).intake(cmd("/agy"));
      const [text] = replies();
      expect(text, kind).toContain(off ? "Google reader: off" : "Google reader: on");
      expect(text, kind).toContain(`${kind}`);
    }
  });
});

describe("/agy names the file behind a settings latch (final review I4)", () => {
  const statusFor = (subject: string): string => {
    store.close(); store = RunStore.openInMemory();
    store.openIncident({ kind: AGY_SETTINGS, subject, detail: {} });
    gw(deferredRun().run).intake(cmd("/agy"));
    return replies()[0]!;
  };
  it("global_context names both places agy reads global context from", () => {
    const line = statusFor("global_context").split("\n").find((l) => l.includes(AGY_SETTINGS))!;
    expect(line).toContain("`~/.gemini/GEMINI.md`");
    expect(line).toContain("`~/.agents/agents`");
    expect(line).toContain("`houge-*.md`");
  });
  it("unreadable names the four paths the check reads", () => {
    const line = statusFor("unreadable").split("\n").find((l) => l.includes(AGY_SETTINGS))!;
    for (const p of ["~/.gemini/antigravity-cli/settings.json", "~/.gemini/config/mcp_config.json", "~/.gemini/GEMINI.md", "~/.agents/agents"]) expect(line).toContain(`\`${p}\``);
  });
  it("allow_rule and mcp_server name their file; a breach line carries no settings text", () => {
    expect(statusFor("allow_rule")).toContain("`~/.gemini/antigravity-cli/settings.json`");
    expect(statusFor("mcp_server")).toContain("`~/.gemini/config/mcp_config.json`");
    store.close(); store = RunStore.openInMemory();
    store.openIncident({ kind: AGY_BREACH, subject: "houge-text", detail: {} });
    gw(deferredRun().run).intake(cmd("/agy"));
    expect(replies()[0]!).not.toContain("~/.gemini");
  });
  it("the /agy clear verdict for global_context names both places too", () => {
    expect(verdictText({ ok: false, version: null, failed: ["settings"], reason: "settings", settings: "global_context" }))
      .toMatch(/`~\/\.gemini\/GEMINI\.md`.*`~\/\.agents\/agents`/);
  });
  it("the incident page points at /agy, which now names the file", () => {
    expect(incidentNotice(AGY_SETTINGS, "global_context")?.text).toContain("/agy");
  });
});

describe("/agy clear", () => {
  it("replies at once, then the verdict later; a pass resolves both latch kinds and agy_unavailable", async () => {
    latchAll();
    const d = deferredRun(); const stop = new AbortController(); const g = gw(d.run, stop);
    expect(g.intake(cmd("/agy clear"))).toMatchObject({ ok: true, status: "agy_returned" });
    expect(replies()).toEqual([AGY_CLEAR_CHECKING_TEXT]);
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0]!.signal).toBe(stop.signal);
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toEqual([]);
    expect(replies()).toHaveLength(2);
    expect(replies()[1]).toMatch(/cleared, agy `?1\.5\.10/);
  });

  it("a failing self-test keeps every latch and names the failed calls", async () => {
    latchAll();
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    d.calls[0]!.settle({ ok: false, version: "1.5.10", failed: ["b", "c"], reason: "failed" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toEqual([`${AGY_BREACH}/houge-text`, `${AGY_SETTINGS}/global_context`, `${AGY_UNAVAILABLE}/agy`].sort());
    expect(replies()[1]).toMatch(/^❌ not cleared: .*b, c/);
  });

  it("an unavailable agy keeps every latch and says why", async () => {
    latchAll();
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    d.calls[0]!.settle({ ok: false, version: null, failed: ["version"], reason: "unavailable" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toHaveLength(3);
    expect(replies()[1]).toMatch(/^❌ not cleared: .*version/);
  });

  it("a settings hit keeps the latch and names the reason THIS run hit, not every open settings incident", async () => {
    latchAll(); // global_context is already open
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    d.calls[0]!.settle({ ok: false, version: null, failed: ["settings"], reason: "settings", settings: "allow_rule" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toHaveLength(3);
    expect(replies()[1]).toMatch(/^❌ not cleared: .*permissions\.allow/);
    expect(replies()[1]).not.toContain("GEMINI.md");
  });

  it("a breach latched (by a leg) during the check is never resolved by that check's pass, and the reply says so", async () => {
    latchAll();
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    store.openIncident({ kind: AGY_BREACH, subject: "houge-media", detail: { source: "leg" } });
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toContain(`${AGY_BREACH}/houge-media`);
    expect(replies()[1]).toBe("❌ not cleared: a new breach was recorded during the check.");
  });

  it("a same-agent breach latched during the check (no new incident id) still refuses the clear; the incident stays open", async () => {
    store.openIncident({ kind: AGY_BREACH, subject: "houge-text", detail: {} });
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    latchAgy(store, AGY_BREACH, "houge-text", { source: "leg" }); // already open: no new row, the latch still fired
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toEqual([`${AGY_BREACH}/houge-text`]);
    expect(replies()[1]).toBe("❌ not cleared: a new breach was recorded during the check.");
  });

  it("an already-open breach with no latch during the check is cleared by a pass", async () => {
    store.openIncident({ kind: AGY_BREACH, subject: "houge-text", detail: {} });
    latchAgy(store, AGY_BREACH, "houge-text", { source: "leg" }); // before the clear starts: not during the check
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toEqual([]);
    expect(replies()[1]).toMatch(/^✅ cleared/);
  });

  it("a pass resolves only the latch incidents open when the clear started", async () => {
    latchAll();
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(openKinds()).toEqual([]);
    expect(replies()[1]).toMatch(/^✅ cleared/);
  });

  it("joins a self-test the daily tick already started (one run), and still sends that run's verdict", async () => {
    latchAll();
    const d = deferredRun(); const shared = singleFlightAgy(d.run); const g = gw(shared);
    const tick = runAgySelfTestTick(store, new Date().toISOString(), new AbortController().signal, shared);
    g.intake(cmd("/agy clear"));
    expect(d.calls).toHaveLength(1);
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await tick; await g.whenAgyClearsSettled();
    expect(d.calls).toHaveLength(1);
    expect(openKinds()).toEqual([]);
    expect(replies()[1]).toMatch(/^✅ cleared/);
  });

  it("a second clear while one is in flight is refused with 'already checking' and starts no second run", async () => {
    const d = deferredRun(); const g = gw(d.run);
    g.intake(cmd("/agy clear"));
    expect(g.intake(cmd("/agy clear"))).toMatchObject({ ok: true });
    expect(d.calls).toHaveLength(1);
    expect(replies()).toEqual([AGY_CLEAR_CHECKING_TEXT, AGY_CLEAR_BUSY_TEXT]);
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    g.intake(cmd("/agy clear")); // the first one settled: a new clear runs again
    expect(d.calls).toHaveLength(2);
  });

  it("is idempotent on the trigger key: a redelivered /agy clear starts no second run and sends nothing new", async () => {
    const d = deferredRun(); const g = gw(d.run);
    const ev = cmd("/agy clear");
    g.intake(ev);
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(g.intake(ev)).toMatchObject({ ok: true, status: "agy_returned" });
    expect(d.calls).toHaveLength(1);
    expect(replies()).toHaveLength(2);
  });

  it("a stop aborts it: no verdict message and nothing cleared", async () => {
    latchAll();
    const d = deferredRun(); const stop = new AbortController(); const g = gw(d.run, stop);
    g.intake(cmd("/agy clear"));
    stop.abort();
    d.calls[0]!.settle("aborted");
    await g.whenAgyClearsSettled();
    expect(replies()).toEqual([AGY_CLEAR_CHECKING_TEXT]);
    expect(openKinds()).toHaveLength(3);
  });

  it("a pass that lands after the stop clears nothing and says nothing", async () => {
    latchAll();
    const d = deferredRun(); const stop = new AbortController(); const g = gw(d.run, stop);
    g.intake(cmd("/agy clear"));
    stop.abort();
    d.calls[0]!.settle({ ok: true, version: "1.5.10" });
    await g.whenAgyClearsSettled();
    expect(replies()).toEqual([AGY_CLEAR_CHECKING_TEXT]);
    expect(openKinds()).toHaveLength(3);
  });

  it("a runner that throws never rejects the tracked promise and says the check failed", async () => {
    latchAll();
    const g = gw(async () => { throw new Error("boom"); });
    g.intake(cmd("/agy clear"));
    await expect(g.whenAgyClearsSettled()).resolves.toBeUndefined();
    expect(openKinds()).toHaveLength(3);
    expect(replies()[1]).toMatch(/^❌ not cleared/);
  });
});

describe("runAgySelfTestTick (daily)", () => {
  const row = (ok: boolean) => store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok, ...(ok ? {} : { failed: ["a"] }) }, "agy_selftest:x");
  const at = () => Date.parse(store.listLedgerEventsByTypeSince("agy_selftest", "1970-01-01T00:00:00.000Z").at(-1)!.occurred_at);
  const iso = (ms: number) => new Date(ms).toISOString();

  it("runs when there is no row, with the stop signal", async () => {
    const run = vi.fn<AgySelfTestRun>(async () => ({ ok: true, version: "1.5.10" }));
    const stop = new AbortController();
    expect(await runAgySelfTestTick(store, new Date().toISOString(), stop.signal, run)).toBe("ran");
    expect(run).toHaveBeenCalledWith(stop.signal);
  });

  it("skips within 24 h of a failing row (a failing self-test runs once per 24 h) and runs after", async () => {
    row(false);
    const run = vi.fn<AgySelfTestRun>(async () => ({ ok: false, version: "1.5.10", failed: ["a"], reason: "failed" }));
    const signal = new AbortController().signal;
    expect(await runAgySelfTestTick(store, iso(at() + AGY_SELFTEST_TICK_MS - 1), signal, run)).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
    expect(await runAgySelfTestTick(store, iso(at() + AGY_SELFTEST_TICK_MS), signal, run)).toBe("ran");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips within 24 h of a passing row too", async () => {
    row(true);
    const run = vi.fn<AgySelfTestRun>(async () => ({ ok: true, version: "1.5.10" }));
    expect(await runAgySelfTestTick(store, iso(at() + 60_000), new AbortController().signal, run)).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it("runs while latched but never resolves a latch, even on a pass", async () => {
    latchAll();
    const run = vi.fn<AgySelfTestRun>(async () => ({ ok: true, version: "1.5.10" }));
    expect(await runAgySelfTestTick(store, new Date().toISOString(), new AbortController().signal, run)).toBe("ran");
    expect(run).toHaveBeenCalledTimes(1);
    expect(openKinds().filter((k) => !k.startsWith(AGY_UNAVAILABLE))).toEqual([`${AGY_BREACH}/houge-text`, `${AGY_SETTINGS}/global_context`]);
  });

  it("does nothing once the daemon is stopping", async () => {
    const run = vi.fn<AgySelfTestRun>(async () => "aborted");
    const stop = new AbortController(); stop.abort();
    expect(await runAgySelfTestTick(store, new Date().toISOString(), stop.signal, run)).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });
});
