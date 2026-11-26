import { describe, expect, it } from "vitest";
import { decide } from "../../src/decisions/decide.js";
import { judgeAnswer, MAIL_JUDGE_RUNG_MS, MAIL_REASONS, MAIL_TRIAGE, mailFloors, perItemRouting, type MailTriageState } from "../../src/decisions/entries/mail-triage.js";
import { ENTRY_IDS } from "../../src/decisions/entry-ids.js";
import { entryById, entryProblems } from "../../src/decisions/registry.js";
import type { AnyDecideResult, AnyEntry, DecisionRecorder } from "../../src/decisions/types.js";
import { HOUGE_GMAIL_ADDRESS, type MailItemState } from "../../src/mail/envelope.js";
import { MAIL_JUDGE_MAX_DEADLINE_MS } from "../../src/mail/judge.js";

// Spec 2026-11-25 §3.1–§3.2: code floors first (own address, already read, Paco's never/always rule, backfill) — facts or his explicit
// rules, never an importance judgment — then the mail judge, a model rung. A judge failure is `fail` = the inbox lane, never a card.
const ITEM: MailItemState = { item_id: "mi_1", gmail_message_id: "g1", thread_id: "t1", from_address: "a@example.com", from_name: "A", known_sender: false,
  subject: "Hello", snippet: "hi", labels: ["INBOX", "UNREAD"], important: false, received_at: "2026-11-26T01:00:00.000Z", thread_pinged_6h: false, backfill: false };
const st = (o: Partial<MailTriageState> = {}, i: Partial<MailItemState> = {}): MailTriageState => ({ item: { ...ITEM, ...i }, rule: null, ...o });
const recorder = (): { rec: DecisionRecorder; rows: AnyDecideResult[] } => {
  const rows: AnyDecideResult[] = [];
  return { rows, rec: { record: (_e, r) => { rows.push(r); return null; } } };
};

describe("the mail.triage entry (version 2)", () => {
  it("is sound and registered: floors, then the mail_judge model rung; fail and default are the inbox lane", () => {
    expect(entryProblems(MAIL_TRIAGE as unknown as AnyEntry)).toEqual([]);
    expect(ENTRY_IDS).toContain("mail.triage");
    expect(entryById("mail.triage")).toBe(MAIL_TRIAGE as unknown as AnyEntry);
    expect(MAIL_TRIAGE).toMatchObject({ version: 2, input: "tool", fail: "inbox", defaultVerdict: "inbox", alwaysRecord: true, armed: { rule: "on", model: "on" } });
    expect(MAIL_TRIAGE.ladder.map((r) => [r.kind, r.name])).toEqual([["rule", "mail_floors"], ["model", "mail_judge"]]);
    expect(MAIL_TRIAGE.ladder[1]).toMatchObject({ role: "mail_judge", timeoutMs: MAIL_JUDGE_RUNG_MS });
    expect(MAIL_JUDGE_RUNG_MS).toBeGreaterThan(MAIL_JUDGE_MAX_DEADLINE_MS); // the runner's timer never cuts the longest chain's last leg short (R1)
    expect([...MAIL_REASONS]).toEqual(["own_output", "already_read", "rule_never", "rule_always", "backfill", "judge_notify", "judge_skip"]);
  });
});

describe("mailFloors", () => {
  it("in order: own address, already read (before Paco's always rule), never, always, backfill; else abstain", () => {
    expect(mailFloors(st({ rule: "always" }, { from_address: HOUGE_GMAIL_ADDRESS }))).toMatchObject({ verdict: "inbox", reason: "own_output" });
    expect(mailFloors(st({ rule: "always" }, { labels: ["INBOX"] }))).toMatchObject({ verdict: "inbox", reason: "already_read" });
    expect(mailFloors(st({ rule: "never" }))).toMatchObject({ verdict: "inbox", reason: "rule_never" });
    expect(mailFloors(st({ rule: "always" }, { backfill: true }))).toMatchObject({ verdict: "ping", reason: "rule_always" });
    expect(mailFloors(st({}, { backfill: true }))).toMatchObject({ verdict: "inbox", reason: "backfill" });
    expect(mailFloors(st())).toEqual({ abstain: true });
  });
});

describe("judgeAnswer", () => {
  it("notify → ping/judge_notify, skip → inbox/judge_skip, the reason line in detail; anything else is a parse failure", () => {
    expect(judgeAnswer('{"notify":true,"reason":"Bill due"}')).toEqual({ verdict: "ping", reason: "judge_notify", detail: { judge_reason: "Bill due" } });
    expect(judgeAnswer('{"notify":false,"reason":"Newsletter"}')).toEqual({ verdict: "inbox", reason: "judge_skip", detail: { judge_reason: "Newsletter" } });
    expect(judgeAnswer("ping him")).toEqual({ failed: "parse" });
  });
});

describe("the ladder end to end", () => {
  it("a floor never reaches the model; an answer is rung model; a failure is rung fail with the inbox verdict", async () => {
    const a = recorder();
    let calls = 0;
    const model = async () => { calls += 1; return judgeAnswer('{"notify":true,"reason":"Bill due"}'); };
    expect(await decide(MAIL_TRIAGE, st({ rule: "never" }), { run_id: null, recorder: a.rec, exec: { model } })).toMatchObject({ verdict: "inbox", rung: "rule", reason: "rule_never" });
    expect(calls).toBe(0);
    expect(await decide(MAIL_TRIAGE, st(), { run_id: null, recorder: a.rec, exec: { model } })).toMatchObject({ verdict: "ping", rung: "model", reason: "judge_notify", detail: { judge_reason: "Bill due" } });
    expect(await decide(MAIL_TRIAGE, st(), { run_id: null, recorder: a.rec, exec: { model: async () => ({ failed: "outage" as const }) } }))
      .toMatchObject({ verdict: "inbox", rung: "fail", fallbackReason: "outage", fallbackRung: "model" });
    expect(a.rows).toHaveLength(3);
  });
});

describe("perItemRouting (ADR 0034 2.6)", () => {
  it("one item, two lanes: a second item, an id-less item, an extra key or a third verdict is refused", () => {
    expect(perItemRouting(st(), "ping")).toBe(true);
    expect(perItemRouting(st(), "inbox")).toBe(true);
    expect(perItemRouting({ ...st(), jev: {} } as unknown as MailTriageState, "ping")).toBe(false);
    expect(perItemRouting(st({}, { item_id: "" }), "ping")).toBe(false);
    expect(perItemRouting(st(), "drop")).toBe(false);
  });
});
