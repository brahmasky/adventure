import { HOUGE_GMAIL_ADDRESS, type MailItemState } from "../../mail/envelope.js";
import { MAIL_JUDGE_MAX_DEADLINE_MS, parseJudgeVerdict } from "../../mail/judge.js";
import type { Entry, RungAbstain, RungAnswer, RungResult, VerdictEffect } from "../types.js";

/**
 * `mail.triage` (spec 2026-11-25-mail-judged-by-model; ADR 0034 2.6 as amended 2026-11-26): one new mail, a card now or a listing in
 * /inbox. Ladder: code floors (own address, already read, Paco's sender rules, backfill), then the mail judge, a model rung on the
 * `mail_judge` seat. `fail` and default are the inbox lane: a failed judge leaves the item `judge_pending` (listed, not checked),
 * retried and paged through `mail_judge_failing` — never a card, never filed as unimportant.
 */
export const MAIL_TRIAGE_ID = "mail.triage";
export type MailVerdict = "ping" | "inbox";
export interface MailTriageState { item: MailItemState; rule: "always" | "never" | null }
/** The judge's reason line: free text, never the row's reason code; the write path redacts and stores it, the card shows it inert. */
export type MailTriageDetail = { judge_reason: string | null };

export const MAIL_REASONS: readonly string[] = ["own_output", "already_read", "rule_never", "rule_always", "backfill", "judge_notify", "judge_skip"];
/** The runner's bound on the model rung: the longest chain's deadline (six legs, R1) plus slack, so the runner never cuts a later leg short. */
export const MAIL_JUDGE_RUNG_MS = MAIL_JUDGE_MAX_DEADLINE_MS + 5_000;

const CARD: VerdictEffect = { kind: "effect", reversible: false, announced: "card", what: "a mail card is sent to Paco now, with the judge's inert reason line (silent in quiet hours or as a thread follow-up)" };
const INBOX: VerdictEffect = { kind: "effect", reversible: true, announced: "inbox", what: "the mail is listed in /inbox with a 'should have pinged' tap (a failed judge lists it as not checked and retries it)" };

type FloorResult = RungAnswer<MailVerdict, MailTriageDetail> | RungAbstain<MailVerdict, MailTriageDetail>;
const NONE: MailTriageDetail = { judge_reason: null };

/** The code floors, in order (spec §3.1 step 2): facts or Paco's explicit rules, never an importance judgment; no model call. */
export function mailFloors(s: MailTriageState): FloorResult {
  if (s.item.from_address === HOUGE_GMAIL_ADDRESS) return { verdict: "inbox", reason: "own_output", detail: NONE };
  if (!s.item.labels.includes("UNREAD")) return { verdict: "inbox", reason: "already_read", detail: NONE };
  if (s.rule === "never") return { verdict: "inbox", reason: "rule_never", detail: NONE };
  if (s.rule === "always") return { verdict: "ping", reason: "rule_always", detail: NONE };
  if (s.item.backfill) return { verdict: "inbox", reason: "backfill", detail: NONE };
  return { abstain: true };
}

/** The model rung's mapping: a valid verdict routes and carries its reason line in `detail`; anything else is a parse failure. */
export function judgeAnswer(answer: string): RungResult<MailVerdict, MailTriageDetail> {
  const v = parseJudgeVerdict(answer);
  if (v === null) return { failed: "parse" };
  return { verdict: v.notify ? "ping" : "inbox", reason: v.notify ? "judge_notify" : "judge_skip", detail: { judge_reason: v.reason } };
}

/** The one state shape perItemRouting accepts, typed against MailTriageState so a new field cannot silently make every real state refuse. */
const SHAPE: Readonly<Record<keyof MailTriageState, true>> = { item: true, rule: true };
const KEYS: ReadonlySet<string> = new Set(Object.keys(SHAPE));
/** ADR 0034 2.6: routing is per item. One call, one item: the state carries nothing past `item` and `rule`. */
export function perItemRouting(s: MailTriageState, verdict: string): boolean {
  if (verdict !== "ping" && verdict !== "inbox") return false;
  if (typeof s !== "object" || s === null || Object.keys(s).some((k) => !KEYS.has(k))) return false;
  const item = s.item as unknown;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  const id = (item as { item_id?: unknown }).item_id;
  return typeof id === "string" && id.length > 0;
}

export const MAIL_TRIAGE: Entry<MailTriageState, MailVerdict, MailTriageDetail> = {
  id: MAIL_TRIAGE_ID, version: 2, stage: "inbound", input: "tool",
  question: "Does this mail need Paco now (a card), or can it wait in /inbox?",
  verdicts: ["ping", "inbox"],
  ladder: [
    { kind: "rule", name: "mail_floors", decide: mailFloors },
    { kind: "model", name: "mail_judge", role: "mail_judge", prompt: { id: "mail.triage.judge", version: 1 }, timeoutMs: MAIL_JUDGE_RUNG_MS }
  ],
  fail: "inbox", defaultVerdict: "inbox", alwaysRecord: true,
  outcomes: [], armed: { rule: "on", model: "on" },
  effects: { ping: CARD, inbox: INBOX },
  perItemRouting,
  reasonCodes: MAIL_REASONS
};
