import { describe, expect, it } from "vitest";
import { RunStore, type MailItemInsert } from "../../src/run/run-store.js";

// Spec 2026-11-25 §3.5/§3.7: the judge's store seams. Each guards a behaviour: settle and claim only move a pending row (two ticks never
// double-settle), the due list is oldest first and bounded, the overdue count and last-rung read drive the one page, taps carry an
// address and a label only, facts come core first, and the fold counts a ping by the time it was routed (a late-judged backlog folds).
const T = "2026-11-26T02:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T) + min * 60_000).toISOString();
const item = (n: number, p: Partial<MailItemInsert> = {}): MailItemInsert => ({
  item_id: `mi_${n}`, gmail_message_id: `gm_${n}`, gmail_thread_id: `th_${n}`, from_address: `s${n}@example.com`, from_name: "S", known_sender: false,
  labels: ["INBOX", "UNREAD"], important: false, received_at: at(n), subject: `Subject ${n}`, snippet: `snippet ${n}`, lane: "inbox", kind: null,
  reason_code: "judge_pending", thread_followup: false, decision_id: null, notification_id: null, created_at: at(n), judge_next_at: at(n), ...p
});
const decision = (s: RunStore, rung: "model" | "fail" | "rule" | "system_one", min: number, entry_version = 2) => s.insertDecision({
  entry_id: "mail.triage", entry_version, run_id: null, tool_call_id: null, stage: "inbound", rung, verdict: "inbox", p: null, p_index: null, reask: null, p_first: null,
  reason_code: null, fallback_reason: null, fallback_rung: null, armed_mode: "on", latency_ms: 1, created_at: at(min) });

describe("settle and claim move a pending row only", () => {
  it("settle writes lane, reason, judge_reason and clears next_at; a second settle is refused", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1));
    expect(s.settleMailJudge({ item_id: "mi_1", lane: "ping", reason_code: "judge_notify", judge_reason: "Bill due Friday", thread_followup: false, decision_id: "dec_1" })).toBe(true);
    expect(s.getMailItem("mi_1")).toMatchObject({ lane: "ping", reason_code: "judge_notify", judge_reason: "Bill due Friday", judge_next_at: null, decision_id: "dec_1" });
    expect(s.settleMailJudge({ item_id: "mi_1", lane: "inbox", reason_code: "judge_skip", judge_reason: "x", thread_followup: false, decision_id: "dec_2" })).toBe(false);
    expect(s.getMailItem("mi_1")?.reason_code).toBe("judge_notify");
    s.close();
  });
  it("claim bumps attempts and next_at before the call (or marks judge_failed); a failed attempt's row is noted; refused once settled", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1));
    expect(s.claimMailJudge({ item_id: "mi_1", reason_code: "judge_pending", judge_attempts: 1, judge_next_at: at(6) })).toBe(true);
    expect(s.getMailItem("mi_1")).toMatchObject({ reason_code: "judge_pending", judge_attempts: 1, judge_next_at: at(6), lane: "inbox" });
    expect(s.noteMailJudgeDecision("mi_1", "dec_1")).toBe(true);
    expect(s.getMailItem("mi_1")?.decision_id).toBe("dec_1");
    expect(s.claimMailJudge({ item_id: "mi_1", reason_code: "judge_failed", judge_attempts: 2, judge_next_at: null })).toBe(true);
    expect(s.getMailItem("mi_1")).toMatchObject({ reason_code: "judge_failed", judge_attempts: 2, judge_next_at: null });
    expect(s.claimMailJudge({ item_id: "mi_1", reason_code: "judge_pending", judge_attempts: 3, judge_next_at: at(9) })).toBe(false);
    expect(s.noteMailJudgeDecision("mi_1", "dec_2")).toBe(false);
    s.close();
  });
});

describe("the retry queue and the page's inputs", () => {
  it("dueMailJudgeItems: pending only, next_at null or due, oldest received first, bounded", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(3));
    s.insertMailItem(item(1, { judge_next_at: null }));
    s.insertMailItem(item(2, { judge_next_at: at(30) }));
    s.insertMailItem(item(4, { reason_code: "judge_skip", judge_next_at: null }));
    expect(s.dueMailJudgeItems(at(10), 10).map((r) => r.item_id)).toEqual(["mi_1", "mi_3"]);
    expect(s.dueMailJudgeItems(at(30), 2).map((r) => r.item_id)).toEqual(["mi_1", "mi_2"]);
    s.close();
  });
  it("dueMailJudgeItems splits fresh (never attempted, unbounded) from retries (attempted, bounded): fresh mail never waits behind a backlog", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1, { judge_attempts: 2 }));
    s.insertMailItem(item(2, { judge_attempts: 1 }));
    s.insertMailItem(item(3));
    s.insertMailItem(item(4));
    expect(s.dueMailJudgeItems(at(10), -1, "fresh").map((r) => r.item_id)).toEqual(["mi_3", "mi_4"]);
    expect(s.dueMailJudgeItems(at(10), 1, "retry").map((r) => r.item_id)).toEqual(["mi_1"]);
    s.close();
  });
  it("expireMailJudgeItems marks every pending item stored at or before the cutoff judge_failed, whatever its next try", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1, { judge_attempts: 6, judge_next_at: at(500) }));
    s.insertMailItem(item(20));
    s.insertMailItem(item(2, { reason_code: "judge_notify", judge_next_at: null }));
    expect(s.expireMailJudgeItems(at(10))).toBe(1);
    expect(s.getMailItem("mi_1")).toMatchObject({ reason_code: "judge_failed", judge_next_at: null, lane: "inbox" });
    expect(s.getMailItem("mi_20")?.reason_code).toBe("judge_pending");
    expect(s.getMailItem("mi_2")?.reason_code).toBe("judge_notify");
    s.close();
  });
  it("countMailJudgeOverdue counts pending items stored before the cutoff; mailJudgeCounts splits pending and failed", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1));
    s.insertMailItem(item(50));
    s.insertMailItem(item(2, { reason_code: "judge_failed", judge_next_at: null }));
    s.insertMailItem(item(-500, { reason_code: "judge_failed", judge_next_at: null }));
    expect(s.countMailJudgeOverdue(at(30))).toBe(1);
    // since excludes the old failed row (window applies to failed) and pending counts over all time, including mi_1 stored before since
    expect(s.mailJudgeCounts(at(1.5))).toEqual({ pending: 2, failed: 1 });
    s.close();
  });
  it("failed is windowed on when the item failed (its latest decision row), not when it was stored: a day-old mail that failed now counts", () => {
    const s = RunStore.openInMemory();
    const dec = decision(s, "fail", 100);
    s.insertMailItem(item(-3000, { reason_code: "judge_failed", judge_next_at: null, decision_id: dec }));
    expect(s.mailJudgeCounts(at(90)).failed).toBe(1);
    expect(s.mailJudgeCounts(at(101)).failed).toBe(0);
    s.close();
  });
  it("a null settle keeps the decision link; noting a null decision changes nothing and says so", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1, { decision_id: "dec_1" }));
    expect(s.noteMailJudgeDecision("mi_1", null)).toBe(false);
    expect(s.getMailItem("mi_1")?.decision_id).toBe("dec_1");
    expect(s.settleMailJudge({ item_id: "mi_1", lane: "inbox", reason_code: "judge_skip", judge_reason: null, thread_followup: false, decision_id: null })).toBe(true);
    expect(s.getMailItem("mi_1")).toMatchObject({ reason_code: "judge_skip", decision_id: "dec_1" });
    s.close();
  });
  it("lastMailJudgeSuccessAt and countMailJudgeFails read v2 rows only; rule rows and Jev-era rows never count", () => {
    const s = RunStore.openInMemory();
    expect(s.lastMailJudgeSuccessAt()).toBeNull();
    decision(s, "fail", 1, 1);
    decision(s, "model", 1, 1);
    expect(s.countMailJudgeFails(at(0))).toBe(0);
    expect(s.lastMailJudgeSuccessAt()).toBeNull();
    decision(s, "fail", 2);
    decision(s, "rule", 3);
    expect(s.countMailJudgeFails(at(0))).toBe(1);
    expect(s.countMailJudgeFails(at(3))).toBe(0);
    decision(s, "model", 4);
    decision(s, "model", 2);
    expect(s.lastMailJudgeSuccessAt()).toBe(at(4));
    s.close();
  });
});

describe("the judge's context", () => {
  it("recentMailTaps: newest first, at most `limit`, address and label only, invalid senders skipped", () => {
    const s = RunStore.openInMemory();
    for (const n of [1, 2, 3]) s.insertMailItem(item(n, { reason_code: "judge_notify", lane: "ping" }));
    s.insertMailItem(item(4, { from_address: "invalid" }));
    s.insertMailLabel({ label_id: "l1", item_id: "mi_1", label: "wrong_urgency", created_at: at(10) });
    s.insertMailLabel({ label_id: "l2", item_id: "mi_2", label: "should_have_pinged", created_at: at(20) });
    s.insertMailLabel({ label_id: "l3", item_id: "mi_3", label: "wrong_urgency", created_at: at(30) });
    s.insertMailLabel({ label_id: "l4", item_id: "mi_4", label: "wrong_urgency", created_at: at(40) });
    expect(s.recentMailTaps(2)).toEqual([{ from_address: "s3@example.com", label: "wrong_urgency" }, { from_address: "s2@example.com", label: "should_have_pinged" }]);
    s.close();
  });
  it("mailJudgeFacts: active facts of the chat, core first, then oldest first", () => {
    const s = RunStore.openInMemory();
    s.addEpisodicFact({ fact: "old plain", chat_id: "555", created_at: at(1) });
    s.addEpisodicFact({ fact: "core pref", chat_id: "555", is_core: true, created_at: at(5) });
    s.addEpisodicFact({ fact: "new plain", chat_id: "555", created_at: at(3) });
    s.addEpisodicFact({ fact: "other chat", chat_id: "999", created_at: at(2) });
    const gone = s.addEpisodicFact({ fact: "retired", chat_id: "555", created_at: at(2) });
    s.retireEpisodicFactById(gone);
    expect(s.mailJudgeFacts("555")).toEqual(["core pref", "old plain", "new plain"]);
    s.close();
  });
});

describe("fold and thread keyed on the routing time (a late-judged backlog folds)", () => {
  it("a ping stored long ago but routed now (its decision row) counts in the last hour; with no decision row the item's own time counts", () => {
    const s = RunStore.openInMemory();
    const old = "2020-01-01T00:00:00.000Z";
    const dec = s.insertDecision({ entry_id: "mail.triage", entry_version: 2, run_id: null, tool_call_id: "mi_1", stage: "inbound", rung: "model", verdict: "ping", p: null,
      reason_code: "judge_notify", fallback_reason: null, fallback_rung: null, armed_mode: "on", latency_ms: 1, created_at: at(0) });
    s.insertMailItem(item(1, { lane: "ping", reason_code: "judge_notify", created_at: old, gmail_thread_id: "thr", decision_id: dec }));
    expect(s.countMailPingsSince(at(-60))).toBe(1);
    expect(s.threadPingedSince("thr", at(-60))).toBe(true);
    s.insertMailItem(item(2, { lane: "ping", reason_code: "rule_always", created_at: old, gmail_thread_id: "thr2" }));
    expect(s.countMailPingsSince(at(-60))).toBe(1);
    expect(s.threadPingedSince("thr2", at(-60))).toBe(false);
    s.close();
  });
  it("clearMailItemText also clears judge_reason", () => {
    const s = RunStore.openInMemory();
    s.insertMailItem(item(1, { judge_reason: "Bill due Friday" }));
    s.clearMailItemText(["mi_1"], at(100));
    expect(s.getMailItem("mi_1")).toMatchObject({ judge_reason: null, subject: null, snippet: null, from_name: null });
    s.close();
  });
});
