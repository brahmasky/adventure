import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { GoogleApiDeps } from "../../src/capabilities/google-api.js";
import type { GoogleAuthClient } from "../../src/capabilities/google-auth.js";
import { mailStale, runMailTick, type PollDeps } from "../../src/mail/poller.js";
import { detectViolations, runInvariantSweep } from "../../src/run/invariant-sweep.js";
import { RunStore } from "../../src/run/run-store.js";

// Spec 2026-11-09 §7 and Rev 1.1: the sweep is the backstop for a poller that stopped running (mail_poll_failing, through the
// poller's own stale predicate so it never flaps what the poller opened) and the backstop for a judge outage on mail
// (mail_judge_failing, ruling R2, through the poller's one judge predicate).
const NOW = "2026-11-09T12:00:00.000Z";
const ENV = { HOUGE_MAIL_ENABLED: "1", HOUGE_INVARIANT_SWEEP_ENABLED: "1", HOUGE_INVARIANT_SWEEP_INTERVAL_MINUTES: "5" } as NodeJS.ProcessEnv;
const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();
const kinds = (store: RunStore, env = ENV) => detectViolations(store, NOW, env).filter((v) => v.kind.startsWith("mail_")).map((v) => v.kind);
const on = (store: RunStore, patch: Parameters<RunStore["setMailState"]>[0]) => store.setMailState({ enabled: true, enabled_at: ago(600), ...patch });
const decide = (store: RunStore, rung: "fail" | "system_one", min = 10) => store.insertDecision({ entry_id: "mail.triage", entry_version: 1, run_id: null, tool_call_id: null, stage: "pre_tool" as never,
  rung: rung as never, verdict: "later", p: null, reason_code: null, fallback_reason: null, fallback_rung: null, armed_mode: "on", latency_ms: 1, created_at: ago(min) });

describe("mail_poll_failing in the sweep", () => {
  it("one violation when enabled and the last success is over 2 h old; none when fresh, when disabled, or when the env switch is off", () => {
    const store = RunStore.openInMemory();
    on(store, { last_ok_at: ago(150) });
    expect(kinds(store)).toEqual(["mail_poll_failing"]);
    expect(detectViolations(store, NOW, ENV).find((v) => v.kind === "mail_poll_failing")).toMatchObject({ subject: "paco", detail: { minutes: 150 } });
    store.setMailState({ last_ok_at: ago(30) });
    expect(kinds(store)).toEqual([]);
    store.setMailState({ last_ok_at: ago(150), enabled: false });
    expect(kinds(store)).toEqual([]);
    store.setMailState({ enabled: true });
    expect(kinds(store, {} as NodeJS.ProcessEnv)).toEqual([]);
    store.close();
  });
  it("with no success ever, staleness counts from the switch-on", () => {
    const store = RunStore.openInMemory();
    on(store, { last_ok_at: null, enabled_at: ago(121) });
    expect(kinds(store)).toEqual(["mail_poll_failing"]);
    store.setMailState({ enabled_at: ago(60) });
    expect(kinds(store)).toEqual([]);
    store.close();
  });
  it("the poller opens it with last_ok_at null (stale via enabled_at); a sweep keeps it open, no flap, and resolves it only once mailStale is false", async () => {
    const store = RunStore.openInMemory();
    on(store, { last_ok_at: null, enabled_at: ago(130) });
    const auth: GoogleAuthClient = { getAccessToken: async () => "ya29.t", invalidate: () => undefined };
    const down = { fetchImpl: (async () => new Response("{}", { status: 503 })) as typeof fetch, now: () => new Date(NOW) } as GoogleApiDeps;
    const d: PollDeps = { store, chatId: "555", pacoAddress: "paco@example.com", env: ENV, now: () => new Date(NOW), brokerRedact: (s) => s,
      judge: async () => ({ ok: false, aborted: false }), gmail: { deps: down, auth }, hasRefreshToken: true, signal: new AbortController().signal };
    expect((await runMailTick(d)).ran).toBe(true);
    expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["mail_poll_failing"]);
    const first = runInvariantSweep({ store, now: NOW, env: ENV, chat_id: "555" });
    expect(first).toMatchObject({ resolved: 0 });
    expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["mail_poll_failing"]);
    expect(store.listOpenIncidents().filter((i) => i.kind === "mail_poll_failing")).toHaveLength(1);
    // the world recovers: a success stamps last_ok_at, so mailStale is false and the next sweep resolves it
    store.setMailState({ last_ok_at: NOW });
    expect(mailStale(store.mailState(), ENV, new Date(NOW))).toBe(false);
    const later = new Date(Date.parse(NOW) + 10 * 60_000).toISOString();
    expect(runInvariantSweep({ store, now: later, env: ENV, chat_id: "555" }).resolved).toBe(1);
    expect(store.listOpenIncidents()).toEqual([]);
    store.close();
  });
});

describe("mail_judge_failing in the sweep (spec 2026-11-25 §3.5, ruling R2)", () => {
  const pendingItem = (store: RunStore, min: number) => store.insertMailItem({ item_id: `mi_${min}`, gmail_message_id: `g${min}`, gmail_thread_id: `t${min}`,
    from_address: "a@example.com", from_name: null, known_sender: false, labels: ["INBOX", "UNREAD"], important: false, received_at: ago(min), subject: null,
    snippet: null, lane: "inbox", kind: null, reason_code: "judge_pending", thread_followup: false, decision_id: null, notification_id: null, created_at: ago(min) });
  const judged = (store: RunStore, rung: "fail" | "model", min: number) => store.insertDecision({ entry_id: "mail.triage", entry_version: 2, run_id: null, tool_call_id: null,
    stage: "inbound", rung, verdict: "inbox", p: null, reason_code: null, fallback_reason: null, fallback_rung: null, armed_mode: "on", latency_ms: 1, created_at: ago(min) });
  it("mail on, an item pending over 60 min, a failure and no success in 60 min: one violation; a success clears it", () => {
    const store = RunStore.openInMemory();
    on(store, { last_ok_at: ago(1) }); // a fresh poll: mail_poll_failing stays out of this test
    pendingItem(store, 61);
    judged(store, "fail", 5);
    expect(kinds(store)).toEqual(["mail_judge_failing"]);
    expect(detectViolations(store, NOW, ENV).find((v) => v.kind === "mail_judge_failing")).toMatchObject({ detail: { pending: 1, oldest_item: "mi_61" } });
    judged(store, "model", 1);
    expect(kinds(store)).toEqual([]);
    store.close();
  });
  it("the sweep never resolves it: an open incident stays open, silently, while no failure is in the window (backoff); only a judge success resolves it", () => {
    const store = RunStore.openInMemory();
    on(store, { last_ok_at: ago(1) });
    pendingItem(store, 120);
    judged(store, "fail", 5);
    expect(runInvariantSweep({ store, now: NOW, env: ENV, chat_id: "555" }).opened).toBe(1);
    const later = new Date(Date.parse(NOW) + 90 * 60_000).toISOString(); // the failure is 95 min old: the predicate is false
    store.setMailState({ last_ok_at: later });
    const r = runInvariantSweep({ store, now: later, env: ENV, chat_id: "555" });
    expect(r.resolved).toBe(0);
    expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["mail_judge_failing"]);
    const resolvedMsgs = ((store as unknown as { db: DatabaseSync }).db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE idempotency_key LIKE 'incident_resolved:%'").get() as { n: number }).n;
    expect(resolvedMsgs).toBe(0);
    store.close();
  });
  it("never with mail off, and Jev-era fail rows never count; the sweep opens it on a judge failure", () => {
    const store = RunStore.openInMemory();
    pendingItem(store, 90);
    judged(store, "fail", 2);
    expect(kinds(store)).toEqual([]); // the stored switch is off
    on(store, { last_ok_at: ago(1) });
    expect(runInvariantSweep({ store, now: NOW, env: ENV, chat_id: "555" }).opened).toBe(1);
    store.close();
    const v1 = RunStore.openInMemory();
    on(v1, { last_ok_at: ago(1) });
    pendingItem(v1, 90);
    for (let i = 0; i < 5; i++) decide(v1, "fail"); // entry_version 1 rows only: no v2 failure in the window
    expect(kinds(v1)).toEqual([]);
    expect(runInvariantSweep({ store: v1, now: NOW, env: ENV, chat_id: "555" }).opened).toBe(0);
    v1.close();
  });
});
