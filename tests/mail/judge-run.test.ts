import { afterEach, describe, expect, it, vi } from "vitest";
import type { GmailMetadata } from "../../src/mail/envelope.js";
import type { MailJudge } from "../../src/mail/judge.js";
import { judgePass, judgeStored, retryDueJudges } from "../../src/mail/judge-run.js";
import { triageOne, type TriageDeps } from "../../src/mail/triage.js";
import { RunStore } from "../../src/run/run-store.js";
import { drainOutbox } from "../helpers/omp-worker.js";

// Spec 2026-11-25 §3.1, §3.4, §3.5 and rulings R2, R4, R5, R7: store first, then one judge call per mail with no other mail's text; each
// attempt is claimed before the call; a failed judge never cards and never files a mail away — it stays listed, is retried on
// 5/10/20/40/60/hourly, becomes judge_failed after 24 h, and an outage pages mail_judge_failing; the next success resolves the page.
const T0 = new Date("2026-11-26T02:00:00.000Z"); // 13:00 Sydney
const NOTIFY = JSON.stringify({ notify: true, reason: "Bill due Friday" });
const SKIP = JSON.stringify({ notify: false, reason: "Newsletter" });
const answering = (answer: string): MailJudge => async () => ({ ok: true, answer });
const DOWN: MailJudge = async () => ({ ok: false, aborted: false });
function meta(id: string, o: { from?: string; subject?: string; snippet?: string; thread?: string } = {}): GmailMetadata {
  return { id, threadId: o.thread ?? `t-${id}`, snippet: o.snippet ?? "snippet text", labelIds: ["INBOX", "UNREAD"], internalDate: String(T0.getTime() - 60_000),
    payload: { headers: [{ name: "From", value: o.from ?? "Ann <ann@example.com>" }, { name: "Subject", value: o.subject ?? "Invoice due" }] } };
}
function harness(judge: MailJudge, o: Partial<TriageDeps> = {}) {
  const store = RunStore.openInMemory();
  const clock = { now: T0 };
  const prompts: string[] = [];
  store.setMailState({ enabled: true, enabled_at: T0.toISOString() }); // R2 pages only while mail is on
  const d: TriageDeps = { store, chatId: "555", pacoAddress: "paco@example.com", env: { HOUGE_TELEGRAM_CHAT_ID: "555", HOUGE_MAIL_ENABLED: "1" }, now: () => clock.now,
    brokerRedact: (s) => s, judge: async (p, s) => { prompts.push(p); return judge(p, s); }, fetchBody: async () => null, ...o };
  return { store, clock, prompts, d, row: () => (store as any).db.prepare("SELECT item_id, lane, reason_code, judge_attempts, judge_next_at, judge_reason, decision_id FROM mail_items").get() };
}
const mins = (n: number) => new Date(T0.getTime() + n * 60_000);
const kinds = (store: RunStore) => store.listOpenIncidents().map((i) => i.kind);
afterEach(() => vi.restoreAllMocks());

describe("one judge call per mail, no other mail's text", () => {
  it("the second mail's prompt carries the first mail only as a tapped address", async () => {
    const h = harness(answering(NOTIFY));
    await triageOne(h.d, meta("m1", { from: "Alpha <alpha@example.com>", subject: "Alpha-Planted-Subject", snippet: "alpha planted snippet" }), { known_sender: false, backfill: false });
    const first = (h.store as any).db.prepare("SELECT item_id FROM mail_items").get().item_id;
    h.store.insertMailLabel({ label_id: "l1", item_id: first, label: "wrong_urgency", created_at: T0.toISOString() });
    await triageOne(h.d, meta("m2"), { known_sender: false, backfill: false });
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).not.toContain("Alpha-Planted-Subject");
    expect(h.prompts[1]).not.toContain("alpha planted snippet");
    expect(h.prompts[1]).toContain("- alpha@example.com: Not needed");
    h.store.close();
  });
  it("a notify is stored judge_notify with its reason and one card; a skip is judge_skip, listed, no card", async () => {
    const a = harness(answering(NOTIFY));
    expect(await triageOne(a.d, meta("m1"), { known_sender: false, backfill: false })).toEqual({ stored: true, lane: "ping", reason: "judge_notify", notified: true });
    expect(a.row()).toMatchObject({ lane: "ping", reason_code: "judge_notify", judge_reason: "Bill due Friday", judge_next_at: null });
    expect(String(drainOutbox(a.store).get("mail:m1")!.text)).toContain("Bill due Friday");
    const b = harness(answering(SKIP));
    expect(await triageOne(b.d, meta("m1"), { known_sender: false, backfill: false })).toEqual({ stored: true, lane: "inbox", reason: "judge_skip", notified: false });
    expect(drainOutbox(b.store).size).toBe(0);
    a.store.close(); b.store.close();
  });
});

describe("a failed judge is loud, never a silent 'nothing important'", () => {
  it("stays judge_pending with a 5-min retry claimed before the call, no card, one fail row, and no decision_fallback page even after three in an hour", async () => {
    const h = harness(DOWN);
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toEqual({ stored: true, lane: "inbox", reason: "judge_pending", notified: false });
    expect(h.row()).toMatchObject({ lane: "inbox", reason_code: "judge_pending", judge_attempts: 1, judge_next_at: mins(5).toISOString() });
    expect(drainOutbox(h.store).size).toBe(0);
    for (const id of ["m2", "m3"]) await triageOne(h.d, meta(id), { known_sender: false, backfill: false });
    expect(h.store.listDecisionsBetween("1970-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z").map((r) => [r.rung, r.verdict, r.fallback_rung])).toEqual([
      ["fail", "inbox", "model"], ["fail", "inbox", "model"], ["fail", "inbox", "model"]]);
    expect(kinds(h.store)).not.toContain("decision_fallback");
    h.store.close();
  });
  it("retries on 5, 10, 20, 40, 60, then hourly; at most 10 due items a tick, oldest first", async () => {
    const h = harness(DOWN);
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const next = Date.parse(h.row().judge_next_at);
      waits.push(Math.round((next - h.clock.now.getTime()) / 60_000));
      h.clock.now = new Date(next);
      expect(await retryDueJudges(h.d, h.clock.now, 90_000)).toBe(1);
    }
    expect(waits).toEqual([5, 10, 20, 40, 60, 60]);
    const many = harness(DOWN);
    for (let i = 0; i < 12; i++) await triageOne(many.d, meta(`n${String(i).padStart(2, "0")}`), { known_sender: false, backfill: false });
    many.clock.now = mins(6);
    expect(await retryDueJudges(many.d, many.clock.now, 90_000)).toBe(10);
    h.store.close(); many.store.close();
  });
  it("fresh mail is judged first and never waits behind a backlog: 15 due retries plus 2 fresh items run both fresh and exactly 10 retries", async () => {
    const h = harness(DOWN);
    for (let i = 0; i < 15; i++) await triageOne(h.d, meta(`r${String(i).padStart(2, "0")}`), { known_sender: false, backfill: false });
    h.clock.now = mins(6);
    for (const id of ["f1", "f2"]) await triageOne(h.d, meta(id), { known_sender: false, backfill: false, judge: false });
    expect(await judgePass(h.d, h.clock.now, 900_000)).toEqual({ judged: 12, pinged: 0 });
    const attempts = (h.store as any).db.prepare("SELECT gmail_message_id AS id, judge_attempts AS n FROM mail_items").all() as { id: string; n: number }[];
    expect(attempts.filter((r) => r.id.startsWith("f")).map((r) => r.n)).toEqual([1, 1]);
    expect(attempts.filter((r) => r.id.startsWith("r") && r.n === 2)).toHaveLength(10);
    h.store.close();
  });
  it("the 24 h cutoff holds even when the next try is after it: an hourly-backoff item becomes judge_failed at 24 h", async () => {
    const h = harness(DOWN);
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    const id = h.row().item_id;
    h.store.claimMailJudge({ item_id: id, reason_code: "judge_pending", judge_attempts: 23, judge_next_at: mins(24 * 60 + 30).toISOString() });
    h.clock.now = mins(24 * 60);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(h.row()).toMatchObject({ reason_code: "judge_failed", judge_next_at: null, lane: "inbox" });
    expect(h.prompts).toHaveLength(1);
    h.store.close();
  });
  it("after 24 h the item is judge_failed: listed, not due, never carded", async () => {
    const h = harness(DOWN);
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    h.clock.now = mins(24 * 60);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(h.row()).toMatchObject({ reason_code: "judge_failed", judge_next_at: null, lane: "inbox" });
    expect(h.store.dueMailJudgeItems(mins(48 * 60).toISOString(), 10)).toEqual([]);
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("an outage (R2) opens mail_judge_failing once an item waits past the window, and the next successful judge resolves it", async () => {
    let up = false;
    const h = harness(async () => (up ? { ok: true, answer: NOTIFY } : { ok: false, aborted: false }), { policy: { overdueMs: 4 * 60_000 } });
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    expect(kinds(h.store)).toEqual([]);
    h.clock.now = mins(5);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(kinds(h.store)).toEqual(["mail_judge_failing"]);
    up = true;
    h.clock.now = mins(15);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(kinds(h.store)).toEqual([]);
    expect(h.row()).toMatchObject({ reason_code: "judge_notify" });
    h.store.close();
  });
});

describe("the edges", () => {
  it("R4: a write that throws after the call leaves the item claimed (attempts 1, next try in 5 min), never due again at once", async () => {
    const h = harness(answering(NOTIFY));
    vi.spyOn(h.store, "settleMailJudge").mockImplementation(() => { throw Object.assign(new Error("disk"), { code: "SQLITE_IOERR" }); });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ stored: true, reason: "judge_pending", notified: false });
    expect(h.row()).toMatchObject({ reason_code: "judge_pending", judge_attempts: 1, judge_next_at: mins(5).toISOString() });
    expect(h.store.dueMailJudgeItems(mins(1).toISOString(), 10)).toEqual([]);
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("an aborted call (the daemon stopping) is a claimed attempt: it waits its backoff, no card", async () => {
    const h = harness(async () => ({ ok: false, aborted: true }));
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    expect(h.row()).toMatchObject({ reason_code: "judge_pending", judge_attempts: 1, judge_next_at: mins(5).toISOString() });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("R5: judge: false stores the mail pending and due, with no model call; the pass judges it", async () => {
    const h = harness(answering(NOTIFY));
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false, judge: false })).toEqual({ stored: true, lane: "inbox", reason: "judge_pending", notified: false });
    expect(h.prompts).toHaveLength(0);
    expect(h.row()).toMatchObject({ judge_attempts: 0, judge_next_at: T0.toISOString() });
    expect(await judgePass(h.d, T0, 90_000)).toEqual({ judged: 1, pinged: 1 });
    h.store.close();
  });
  it("R7: a retried item Paco read meanwhile is settled judge_skip ('already read'), no card; a first attempt is not re-checked", async () => {
    let up = false;
    const checks: string[] = [];
    const h = harness(async () => (up ? { ok: true, answer: NOTIFY } : { ok: false, aborted: false }),
      { stillUnread: async (id) => { checks.push(id); return false; } });
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    expect(checks).toEqual([]);
    up = true;
    h.clock.now = mins(5);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(checks).toEqual(["m1"]);
    expect(h.row()).toMatchObject({ lane: "inbox", reason_code: "judge_skip", judge_reason: "already read" });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("R7 covers every card on a retried item: an always rule made meanwhile cannot card a mail Paco has read", async () => {
    const checks: string[] = [];
    let calls = 0;
    const h = harness(async () => { calls += 1; return { ok: false, aborted: false }; }, { stillUnread: async (id) => { checks.push(id); return false; } });
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    h.store.upsertSenderRule({ rule_id: "r1", address: "ann@example.com", action: "always", source_item_id: null, created_at: T0.toISOString() });
    h.clock.now = mins(6);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(calls).toBe(1);
    expect(checks).toEqual(["m1"]);
    expect(h.row()).toMatchObject({ lane: "inbox", reason_code: "judge_skip", judge_reason: "already read" });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("a body fetch that throws falls back to the snippet and the mail is still judged", async () => {
    const h = harness(answering(NOTIFY), { fetchBody: async () => { throw new Error("socket"); } });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ reason: "judge_notify" });
    expect(h.prompts[0]).toContain("Body: unavailable");
    expect(h.prompts[0]).toContain("Snippet: snippet text");
    h.store.close();
  });
  it("a never rule Paco made before the retry decides it; the judge is not called again", async () => {
    let calls = 0;
    const h = harness(async () => { calls += 1; return { ok: false, aborted: false }; });
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    h.store.upsertSenderRule({ rule_id: "r1", address: "ann@example.com", action: "never", source_item_id: null, created_at: T0.toISOString() });
    h.clock.now = mins(6);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(calls).toBe(1);
    expect(h.row()).toMatchObject({ reason_code: "rule_never", lane: "inbox" });
    h.store.close();
  });
  it("a backlog judged late still folds: six cards sent now, the seventh folds", async () => {
    let up = false;
    const h = harness(async () => (up ? { ok: true, answer: NOTIFY } : { ok: false, aborted: false }));
    for (let i = 1; i <= 7; i++) await triageOne(h.d, meta(`m${i}`), { known_sender: false, backfill: false });
    up = true;
    h.clock.now = mins(180);
    await retryDueJudges(h.d, h.clock.now, 900_000);
    const reasons = (h.store as any).db.prepare("SELECT reason_code FROM mail_items ORDER BY received_at, item_id").all().map((r: { reason_code: string }) => r.reason_code);
    expect(reasons.filter((r: string) => r === "judge_notify")).toHaveLength(6);
    expect(reasons.filter((r: string) => r === "folded")).toHaveLength(1);
    h.store.close();
  });
  it("judgeStored on an item that is no longer pending changes nothing", async () => {
    const h = harness(answering(NOTIFY));
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    const before = h.row();
    expect(await judgeStored(h.d, before.item_id)).toMatchObject({ stored: true, reason: "judge_notify" });
    expect(h.prompts).toHaveLength(1);
    h.store.close();
  });
});

// Final-review fix round (brief items 1-5): once per fault, failures outside the model rung, the daemon's stop, a purge mid-judge,
// and a sender rule tapped while the call runs.
const incidentsOpened = (store: RunStore) => ((store as any).db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE kind = 'mail_judge_failing'").get() as { n: number }).n;
const decisionRows = (store: RunStore) => store.listDecisionsBetween("1970-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
const cardText = (store: RunStore) => [...drainOutbox(store).values()].map((p) => String(p.text));
/** Walks the clock to the item's next try and runs a pass, until `untilMin` minutes after T0. */
async function retryUntil(h: ReturnType<typeof harness>, untilMin: number): Promise<void> {
  for (let next = Date.parse(h.row().judge_next_at); next <= mins(untilMin).getTime(); next = Date.parse(h.row().judge_next_at ?? "2999-01-01")) {
    h.clock.now = new Date(next);
    await retryDueJudges(h.d, h.clock.now, 90_000);
  }
}

describe("final review: a failed attempt outside the model rung is counted (Fable 2)", () => {
  it("a settle that always throws leaves a fail row each attempt, so after 60 min mail_judge_failing opens; no card", async () => {
    const h = harness(answering(NOTIFY));
    vi.spyOn(h.store, "settleMailJudge").mockImplementation(() => { throw Object.assign(new Error("disk"), { code: "SQLITE_IOERR" }); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    expect(decisionRows(h.store).map((r) => r.rung)).toEqual(["fail"]);
    await retryUntil(h, 61);
    expect(kinds(h.store)).toEqual([]);
    await retryUntil(h, 140);
    expect(kinds(h.store)).toEqual(["mail_judge_failing"]);
    expect(drainOutbox(h.store).size).toBe(1); // the page only, never a card
    h.store.close();
  });
  it("a prompt build that throws is a failed attempt too (a fail row, the claim stands), and the log line carries a code only", async () => {
    const h = harness(answering(NOTIFY));
    vi.spyOn(h.store, "mailJudgeFacts").mockImplementation(() => { throw new Error("quoted mail text"); });
    const logs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { logs.push(a.join(" ")); });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ stored: true, reason: "judge_pending" });
    expect(decisionRows(h.store).map((r) => [r.rung, r.fallback_reason])).toEqual([["fail", "threw"]]);
    expect(h.row()).toMatchObject({ judge_attempts: 1, judge_next_at: mins(5).toISOString() });
    expect(logs.join("\n")).not.toContain("quoted mail text");
    h.store.close();
  });
});

describe("final review: any throw after the claim is a failed attempt (Fable 2, advisor)", () => {
  it("a sender-rule read that throws after the answer (its third read: triage, stateOfRow, then here) still leaves exactly one fail row for the attempt", async () => {
    const h = harness(answering(NOTIFY));
    const real = h.store.senderRule.bind(h.store);
    let calls = 0;
    vi.spyOn(h.store, "senderRule").mockImplementation((a: string) => { calls += 1; if (calls >= 3) throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }); return real(a); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ stored: true, reason: "judge_pending" });
    expect(decisionRows(h.store).map((r) => r.rung)).toEqual(["fail"]);
    expect(h.row()).toMatchObject({ reason_code: "judge_pending", judge_attempts: 1 });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
});

describe("final review: the daemon's stop is not a failure (Fable 5)", () => {
  it("an abort on a 61-minute-old item records no fail row and opens no incident; the claim still stands", async () => {
    const h = harness(async () => ({ ok: false, aborted: true }));
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false, judge: false });
    h.clock.now = mins(61);
    await judgePass(h.d, h.clock.now, 90_000);
    expect(decisionRows(h.store)).toEqual([]);
    expect(kinds(h.store)).toEqual([]);
    expect(h.row()).toMatchObject({ reason_code: "judge_pending", judge_attempts: 1, judge_next_at: mins(66).toISOString() });
    h.store.close();
  });
});

describe("final review: one page per fault (Fable 1)", () => {
  it("one poison mail, one ordinary mail every 2 h, a pass every 5 min for 23 h: mail_judge_failing opens exactly once", async () => {
    const h = harness(async (p) => (p.includes("Poison-Subject") ? { ok: false, aborted: false } : { ok: true, answer: SKIP }));
    await triageOne(h.d, meta("poison", { subject: "Poison-Subject" }), { known_sender: false, backfill: false });
    for (let t = 5; t <= 23 * 60; t += 5) {
      h.clock.now = mins(t);
      if (t % 120 === 0) await triageOne(h.d, meta(`ok${t}`), { known_sender: false, backfill: false, judge: false });
      await judgePass(h.d, h.clock.now, 90_000);
    }
    expect(incidentsOpened(h.store)).toBe(1);
    h.store.close();
  });
});

describe("final review: a purge during the call (Fable 6)", () => {
  it("a settle on an item purged meanwhile stores no reason, and its card carries no reason line", async () => {
    let h!: ReturnType<typeof harness>;
    h = harness(async () => {
      const id = h.row().item_id as string;
      h.store.clearMailItemText([id], T0.toISOString());
      return { ok: true, answer: NOTIFY };
    });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ reason: "judge_notify", notified: true });
    expect(h.row()).toMatchObject({ judge_reason: null });
    const text = cardText(h.store)[0] ?? "";
    expect(text).not.toContain("Bill due Friday");
    expect(text.split("\n")[0]).not.toContain(" · ");
    h.store.close();
  });
});

describe("final review: a sender rule tapped while the call runs wins (codex 1)", () => {
  const tapRule = (h: ReturnType<typeof harness>, action: "always" | "never") =>
    h.store.upsertSenderRule({ rule_id: `r-${action}`, address: "ann@example.com", action, source_item_id: null, created_at: T0.toISOString() });
  it("never: the notify answer is settled rule_never in /inbox, no card", async () => {
    let h!: ReturnType<typeof harness>;
    h = harness(async () => { tapRule(h, "never"); return { ok: true, answer: NOTIFY }; });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ lane: "inbox", reason: "rule_never", notified: false });
    expect(h.row()).toMatchObject({ lane: "inbox", reason_code: "rule_never", judge_reason: null });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
  it("always: the skip answer still cards, as the rule's card", async () => {
    let h!: ReturnType<typeof harness>;
    h = harness(async () => { tapRule(h, "always"); return { ok: true, answer: SKIP }; });
    expect(await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false })).toMatchObject({ lane: "ping", reason: "rule_always", notified: true });
    const text = cardText(h.store)[0] ?? "";
    expect(text).toContain("your always-ping rule");
    expect(text).not.toContain("Newsletter");
    h.store.close();
  });
  it("always on a retried item: R7 still re-checks UNREAD, and a mail Paco read is not carded", async () => {
    let calls = 0;
    const checks: string[] = [];
    let h!: ReturnType<typeof harness>;
    h = harness(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, aborted: false };
      tapRule(h, "always");
      return { ok: true, answer: SKIP };
    }, { stillUnread: async (id) => { checks.push(id); return false; } });
    await triageOne(h.d, meta("m1"), { known_sender: false, backfill: false });
    h.clock.now = mins(5);
    await retryDueJudges(h.d, h.clock.now, 90_000);
    expect(checks).toEqual(["m1"]);
    expect(h.row()).toMatchObject({ lane: "inbox", reason_code: "judge_skip", judge_reason: "already read" });
    expect(drainOutbox(h.store).size).toBe(0);
    h.store.close();
  });
});
