import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { mailJudgeFailing, pageJudgeFailing, resolveJudgeFailing } from "../../src/mail/judge-health.js";
import { RunStore, type MailItemInsert } from "../../src/run/run-store.js";

// Spec 2026-11-25 §3.5 as ruled (R2): mail_judge_failing is a judge OUTAGE. It needs mail on (both switches, no auth pause), a failed
// attempt in the last 60 min, no success in the last 60 min, and a pending item older than 60 min. Downtime or /mail off never pages
// (no recorded failure); the open incident is the throttle; the next success resolves it.
const T = "2026-11-26T02:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T) + min * 60_000);
const pending = (n: number, createdMin: number): MailItemInsert => ({ item_id: `mi_${n}`, gmail_message_id: `g${n}`, gmail_thread_id: `t${n}`, from_address: "a@example.com",
  from_name: null, known_sender: false, labels: ["INBOX", "UNREAD"], important: false, received_at: at(createdMin).toISOString(), subject: null, snippet: null,
  lane: "inbox", kind: null, reason_code: "judge_pending", thread_followup: false, decision_id: null, notification_id: null, created_at: at(createdMin).toISOString() });
const attempt = (s: RunStore, rung: "model" | "fail", min: number) => s.insertDecision({ entry_id: "mail.triage", entry_version: 2, run_id: null, tool_call_id: null,
  stage: "inbound", rung, verdict: "inbox", p: null, reason_code: null, fallback_reason: rung === "fail" ? "outage" : null, fallback_rung: rung === "fail" ? "model" : null,
  armed_mode: "on", latency_ms: 1, created_at: at(min).toISOString() });
const ENV = { HOUGE_TELEGRAM_CHAT_ID: "555", HOUGE_MAIL_ENABLED: "1" } as NodeJS.ProcessEnv;
const on = (s: RunStore) => { s.setMailState({ enabled: true, enabled_at: at(-600).toISOString() }); return s; };
const pages = (s: RunStore) => ((s as unknown as { db: DatabaseSync }).db.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get() as { n: number }).n;
const open = (s: RunStore) => s.listOpenIncidents().map((i) => [i.kind, i.subject]);

describe("mailJudgeFailing (R2)", () => {
  it("all four conditions: an item over 60 min old, a failure in the window, no success in the window, mail on", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 50);
    expect(mailJudgeFailing(s, ENV, at(60))).toBeNull(); // the item is exactly 60 min old, not more
    expect(mailJudgeFailing(s, ENV, at(61))).toEqual({ pending: 1, oldest_item: "mi_1" });
    attempt(s, "model", 62);
    expect(mailJudgeFailing(s, ENV, at(63))).toBeNull(); // a success in the window: recovering, the backlog drains without a page
    s.close();
  });
  it("a success older than the window does not mask a fresh failure (the no-success window is real)", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "model", 10); // 120 min before `now`: outside the 60 min window
    attempt(s, "fail", 100);
    expect(mailJudgeFailing(s, ENV, at(130))).toMatchObject({ pending: 1 });
    s.close();
  });
  it("silence is not an outage: no failed attempt in the window (daemon down) never pages", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 1);
    expect(mailJudgeFailing(s, ENV, at(200))).toBeNull(); // the only failure is 199 min old
    s.close();
  });
  it("mail off (either switch) or an auth pause never pages", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 70);
    expect(mailJudgeFailing(s, ENV, at(75))).toMatchObject({ pending: 1 });
    expect(mailJudgeFailing(s, { HOUGE_MAIL_ENABLED: "0" } as NodeJS.ProcessEnv, at(75))).toBeNull();
    s.setMailState({ last_error_code: "auth" });
    expect(mailJudgeFailing(s, ENV, at(75))).toBeNull();
    s.setMailState({ last_error_code: null, enabled: false });
    expect(mailJudgeFailing(s, ENV, at(75))).toBeNull();
    s.close();
  });
  it("pages once (never again while open), resolves on success; the window is a parameter (the live gate's)", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 2);
    expect(pageJudgeFailing(s, { chatId: "555", env: ENV, now: at(3), windowMs: 2 * 60_000 })).toBe(true);
    attempt(s, "fail", 4);
    expect(pageJudgeFailing(s, { chatId: "555", env: ENV, now: at(4), windowMs: 2 * 60_000 })).toBe(false);
    expect(open(s)).toEqual([["mail_judge_failing", "paco"]]);
    expect(pages(s)).toBe(1); // one page per fault, not per trigger
    expect(resolveJudgeFailing(s, at(5))).toBe(1);
    expect(open(s)).toEqual([]);
    s.close();
  });
  it("once per fault (Fable 1): after a resolve, the same oldest pending item does not page again within 24 h; a new oldest item does", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 70);
    expect(pageJudgeFailing(s, { chatId: "555", env: ENV, now: at(70) })).toBe(true);
    expect(JSON.parse(s.listOpenIncidents()[0]!.detail_json)).toEqual({ pending: 1, oldest_item: "mi_1" });
    attempt(s, "model", 80); // another mail judged: resolves it; mi_1 is still pending
    resolveJudgeFailing(s, at(80));
    attempt(s, "fail", 150);
    expect(mailJudgeFailing(s, ENV, at(150))).toBeNull(); // the sweep reads this same predicate
    expect(pageJudgeFailing(s, { chatId: "555", env: ENV, now: at(150) })).toBe(false);
    s.insertMailItem(pending(0, -10)); // an older pending item is a different fault
    expect(mailJudgeFailing(s, ENV, at(150))).toEqual({ pending: 2, oldest_item: "mi_0" });
    s.close();
  });
  it("the same oldest item pages again once the last page is over 24 h old", () => {
    const s = on(RunStore.openInMemory());
    s.insertMailItem(pending(1, 0));
    attempt(s, "fail", 70);
    expect(pageJudgeFailing(s, { chatId: "555", env: ENV, now: at(70) })).toBe(true);
    resolveJudgeFailing(s, at(80));
    attempt(s, "fail", 80 + 24 * 60 + 1);
    expect(mailJudgeFailing(s, ENV, at(80 + 24 * 60 + 1))).toMatchObject({ oldest_item: "mi_1" });
    s.close();
  });
});
