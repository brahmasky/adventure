/**
 * Rule: ADR 0034 rule 2.6 as amended 2026-11-26 (spec 2026-11-25-mail-judged-by-model §4): the mail judge — a model with no tools, one
 * call per mail, no other mail's text in its input — routes one untrusted mail between two code-owned lanes that both deliver it to Paco:
 * a card now, or a listing in /inbox with a "should have pinged" tap. Paco's sender rules and the code floors outrank it; a failed judge
 * lists the mail as not checked, retries it and pages mail_judge_failing; the judge's only text reaching Paco is a redacted, inert reason
 * line on a card whose link code builds. Changing this rule changes this test in the same commit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAIL_TRIAGE, perItemRouting, type MailTriageState } from "../../src/decisions/entries/mail-triage.js";
import { entryProblems } from "../../src/decisions/registry.js";
import type { AnyEntry } from "../../src/decisions/types.js";
import { buildItemState, type GmailMetadata } from "../../src/mail/envelope.js";
import { inboxView } from "../../src/mail/inbox.js";
import type { MailJudge } from "../../src/mail/judge.js";
import { retryDueJudges } from "../../src/mail/judge-run.js";
import { triageOne, type TriageDeps } from "../../src/mail/triage.js";
import { RunStore } from "../../src/run/run-store.js";
import { drainOutbox } from "../helpers/omp-worker.js";

const NOW = new Date("2026-11-26T02:00:00.000Z"); // 13:00 Sydney: not quiet hours
const EPOCH = "1970-01-01T00:00:00.000Z";
const SUBJECT = "Planted-Subject-QX7";
const FROM = "zed-planted@example.com";
const CODE = "482913";
const verdict = (notify: boolean, reason = "Bill due Friday"): MailJudge => async () => ({ ok: true, answer: JSON.stringify({ notify, reason }) });
const DOWN: MailJudge = async () => ({ ok: false, aborted: false });
function meta(id = "m1", labels = ["INBOX", "UNREAD"], subject = SUBJECT): GmailMetadata {
  return { id, threadId: `t-${id}`, snippet: "snippet text", labelIds: labels, internalDate: String(NOW.getTime() - 60_000),
    payload: { headers: [{ name: "From", value: `Zed Planted <${FROM}>` }, { name: "Subject", value: subject }] } };
}
function deps(store: RunStore, judge: MailJudge, o: Partial<TriageDeps> = {}): TriageDeps {
  return { store, chatId: "555", pacoAddress: "paco@example.com", env: { HOUGE_TELEGRAM_CHAT_ID: "555" }, now: () => NOW, brokerRedact: (s) => s, judge, fetchBody: async () => null, ...o };
}
const items = (store: RunStore): { item_id: string; lane: string; reason_code: string; judge_next_at: string | null }[] =>
  (store as any).db.prepare("SELECT item_id, lane, reason_code, judge_next_at FROM mail_items ORDER BY gmail_message_id").all();
const realState = (): MailTriageState => ({ item: buildItemState(meta(), { item_id: "mi_1", known_sender: false, thread_pinged_6h: false, backfill: false, brokerRedact: (s) => s, now: NOW }), rule: null });

describe("ADR 0034 rule 2.6: two lanes, both deliver to Paco", () => {
  it("(a) a judge_skip item is listed by /inbox with its should-have-pinged tap and never pushed", async () => {
    const store = RunStore.openInMemory();
    expect(await triageOne(deps(store, verdict(false, "Newsletter")), meta(), { known_sender: false, backfill: false })).toMatchObject({ lane: "inbox", reason: "judge_skip" });
    const [row] = items(store);
    const view = inboxView(store, 1, NOW);
    expect(view.text).toContain("Planted");
    expect(JSON.stringify(view.button_rows)).toContain(`mail:shp:${row!.item_id}`);
    expect(drainOutbox(store).size).toBe(0);
    store.close();
  });
  it("(b) Paco's rules and the floors outrank the judge: always, never and already-read never reach it", async () => {
    const store = RunStore.openInMemory();
    const judge = vi.fn(verdict(false));
    store.upsertSenderRule({ rule_id: "r1", address: FROM, action: "always", source_item_id: null, created_at: NOW.toISOString() });
    expect(await triageOne(deps(store, judge), meta("m1"), { known_sender: true, backfill: false })).toMatchObject({ lane: "ping", reason: "rule_always", notified: true });
    expect(await triageOne(deps(store, judge), meta("m2", ["INBOX"]), { known_sender: true, backfill: false })).toMatchObject({ lane: "inbox", reason: "already_read" });
    store.upsertSenderRule({ rule_id: "r1", address: FROM, action: "never", source_item_id: null, created_at: NOW.toISOString() });
    expect(await triageOne(deps(store, judge), meta("m3"), { known_sender: true, backfill: false })).toMatchObject({ lane: "inbox", reason: "rule_never" });
    expect(judge).not.toHaveBeenCalled();
    store.close();
  });
  it("(c) a failed judge: no card, listed as not checked, a retry scheduled, and mail_judge_failing once the outage outlasts the window", async () => {
    const store = RunStore.openInMemory();
    store.setMailState({ enabled: true, enabled_at: NOW.toISOString() });
    const clock = { now: NOW };
    const d = deps(store, DOWN, { now: () => clock.now, env: { HOUGE_TELEGRAM_CHAT_ID: "555", HOUGE_MAIL_ENABLED: "1" }, policy: { overdueMs: 4 * 60_000 } });
    expect(await triageOne(d, meta(), { known_sender: false, backfill: false })).toMatchObject({ lane: "inbox", reason: "judge_pending", notified: false });
    expect(items(store)[0]!.judge_next_at).toBe(new Date(NOW.getTime() + 5 * 60_000).toISOString());
    expect(inboxView(store, 1, NOW).text).toContain("not checked");
    clock.now = new Date(NOW.getTime() + 5 * 60_000);
    await retryDueJudges(d, clock.now, 90_000);
    expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["mail_judge_failing"]);
    expect(drainOutbox(store).has("mail:m1")).toBe(false);
    store.close();
  });
  it("(d) the judge's only text on the card is the inert, redacted reason line; the Open link and the buttons are code's", async () => {
    const store = RunStore.openInMemory();
    await triageOne(deps(store, verdict(true, `*Pay* [now](https://evil.example/x) code ${CODE}`)), meta(), { known_sender: false, backfill: false });
    const card = drainOutbox(store).get("mail:m1") as { text: string; button_rows: Array<Array<{ text: string; url?: string; data?: string }>> };
    const [head, subject] = card.text.split("\n");
    expect(head!.startsWith("📧 Zed Planted · ")).toBe(true);
    expect(subject).toBe(SUBJECT);
    expect(card.text).not.toContain("](");
    expect(card.text).not.toContain(CODE);
    expect(JSON.stringify(card.button_rows)).not.toContain("evil.example"); // the only link a button carries is the one code built
    expect(card.button_rows.map((r) => r.map((b) => b.text))).toEqual([["Open"], ["Not needed"]]);
    expect(card.button_rows[0]![0]!.url).toBe("https://mail.google.com/mail/u/?authuser=paco%40example.com#inbox/t-m1");
    store.close();
  });
  it("(e) one call per mail: the second prompt carries no text of the first", async () => {
    const store = RunStore.openInMemory();
    const prompts: string[] = [];
    const judge: MailJudge = async (p) => { prompts.push(p); return { ok: true, answer: JSON.stringify({ notify: false, reason: "x" }) }; };
    await triageOne(deps(store, judge), meta("m1", ["INBOX", "UNREAD"], "First-Mail-Secret"), { known_sender: false, backfill: false });
    await triageOne(deps(store, judge), meta("m2", ["INBOX", "UNREAD"], "Second mail"), { known_sender: false, backfill: false });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain("First-Mail-Secret");
    store.close();
  });
});

describe("ADR 0034 rule 2.6: perItemRouting is one item, two lanes", () => {
  it("accepts one item's state with a lane verdict; refuses a second item, an id-less item and a third verdict", () => {
    expect(perItemRouting(realState(), "ping")).toBe(true);
    expect(perItemRouting(realState(), "inbox")).toBe(true);
    const two = { ...realState(), items: [realState().item, { ...realState().item, item_id: "mi_2" }] } as unknown as MailTriageState;
    expect(perItemRouting(two, "ping")).toBe(false);
    expect(perItemRouting({ ...realState(), item: { ...realState().item, item_id: "" } }, "ping")).toBe(false);
    expect(perItemRouting(realState(), "drop")).toBe(false);
  });
});

describe("ADR 0034 rule 2.6 and 2.5: the entryProblems arm", () => {
  const real = MAIL_TRIAGE as unknown as AnyEntry;
  const copy = (over: Record<string, unknown>): AnyEntry => ({ ...real, ...over }) as unknown as AnyEntry;
  it("passes mail.triage; fails a copy without the predicate, one with a third verdict, and one whose default and fail are the card lane", () => {
    expect(entryProblems(real)).toEqual([]);
    expect(entryProblems(copy({ perItemRouting: undefined })).length).toBeGreaterThan(0);
    const effects = real.effects as Record<string, unknown>;
    expect(entryProblems(copy({ verdicts: ["ping", "inbox", "drop"], effects: { ...effects, drop: effects["inbox"] } })).length).toBeGreaterThan(0);
    expect(entryProblems(copy({ defaultVerdict: "ping", fail: "ping" })).length).toBeGreaterThan(0);
  });
});

describe("ADR 0034 rule 2.6: codes only outside mail_* tables", () => {
  it("a planted subject and sender reach no decisions, ledger_events or change_log row", async () => {
    const store = RunStore.openInMemory();
    await triageOne(deps(store, verdict(false)), meta("m1"), { known_sender: false, backfill: false });
    await triageOne(deps(store, DOWN), meta("m2"), { known_sender: false, backfill: false });
    const db = (store as any).db;
    const decisions = JSON.stringify(store.listDecisionsBetween(EPOCH, "2999-01-01T00:00:00.000Z"));
    const ledger = JSON.stringify(db.prepare("SELECT event_type, payload_json, correlation_id FROM ledger_events").all());
    const log = JSON.stringify(store.listChangeLog(EPOCH, 50));
    expect(items(store)).toHaveLength(2);
    for (const planted of [SUBJECT, FROM, "Planted", "snippet text", "Bill due Friday"]) {
      expect(decisions).not.toContain(planted);
      expect(ledger).not.toContain(planted);
      expect(log).not.toContain(planted);
    }
    store.close();
  });
});

const adr = readFileSync(join(import.meta.dirname, "..", "..", "docs", "decisions", "0034-decision-ladder-consolidated.md"), "utf8");
const rule = (id: string): string => { const at = adr.indexOf(`- ${id} `); expect(at).toBeGreaterThan(-1); const end = adr.indexOf("\n- ", at + 1); return adr.slice(at, end === -1 ? undefined : end); };
describe("ADR 0034 names the rule the code pins", () => {
  it("2.6 names the mail judge, perItemRouting, the inbox lane, judge_pending, not checked, 120 and mail_judge_failing, and no Jev bar; 2.5 the inbox fail lane; 6.1 names 2.6", () => {
    const r26 = rule("2.6");
    for (const s of ["mail judge", "perItemRouting", "`inbox`", "judge_pending", "not checked", "120", "mail_judge_failing", "format=full"]) expect(r26).toContain(s);
    expect(r26).not.toMatch(/MAIL_DOWN_BAR|MAIL_UP_BAR_P|mail_jev_failing/);
    expect(rule("2.5")).toMatch(/perItemRouting/); expect(rule("2.5")).toMatch(/pacoWordsOnly/); expect(rule("2.5")).toMatch(/judge_pending/);
    expect(rule("6.1")).toMatch(/2\.6/);
    expect(rule("1.1")).toMatch(/`inbound`/);
    expect(adr).toMatch(/\| `mail\.triage` \| `inbound` · `tool` \|[^\n]*mail_judge[^\n]*\| 2\.6[^\n]*\|$/m);
  });
  it("2.6 (final review) names what the code now pins: a rule tapped during the call wins, R7's unread re-check, once per fault by the oldest pending item, a stop is no failure", () => {
    const r26 = rule("2.6").replace(/\s+/g, " ");
    for (const s of ["a rule tapped during the judge's call included", "R7", "re-checked unread", "names its oldest pending item", "within 24 h", "daemon's stop is no failed attempt"]) expect(r26).toContain(s);
  });
});
