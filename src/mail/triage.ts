import { randomUUID } from "node:crypto";
import { mailFloors, type MailTriageState } from "../decisions/entries/mail-triage.js";
import { afterStrictRecord } from "../decisions/record.js";
import { errorCode } from "../domain/error-code.js";
import type { MailItemInsert, MailLane, MailReason } from "../run/run-store.js";
import { buildItemState, type GmailMetadata, type MailItemState } from "./envelope.js";
import type { JudgePolicy, MailJudge } from "./judge.js";
import { judgeStored } from "./judge-run.js";
import { ago, decideQueued, ENTRY, enqueueCard, enqueueFold, flush, logRefused, routeOf, storedRow, THREAD_WINDOW_MS, writeFailed,
  type Decision, type Queued, type Routed, type WriteDeps } from "./write.js";

export { DecisionFlushFailed, MAIL_FOLD_LIMIT } from "./write.js";

/**
 * The mail write path (spec 2026-11-09 §3.4; spec 2026-11-25 §3.1). One new mail: build the envelope; when a code floor decides
 * (own address, already read, a sender rule, backfill), ONE transaction stores the item, its decision row and, for a card, its card.
 * Otherwise the item is stored at once as `inbox`/`judge_pending` (due now; the cursor and the resync anchor behave as before and the
 * mail is never lost), then judged (judge-run.ts). A mail is never carded without its decision row.
 */
export interface TriageDeps extends WriteDeps {
  now: () => Date;
  /** The secret broker's redactor (identity when the firewall is off); every untrusted text field passes it before any write or prompt. */
  brokerRedact: (s: string) => string;
  /** The `mail_judge` seat: one call per mail, the chain walked inside, never throws. */
  judge: MailJudge;
  /** Best-effort start of the body (format=full), null when unavailable; held in memory for the call only. */
  fetchBody: (gmail_message_id: string) => Promise<string | null>;
  signal?: AbortSignal;
  /** The retry policy (backoff, give-up, page window); the defaults are the spec's, the live gate shortens them. */
  policy?: Partial<JudgePolicy>;
  /** R7: before a retried item is carded, is the mail still unread? (one metadata fetch; null = unknown, the card goes out). Absent = no check. */
  stillUnread?: (gmail_message_id: string) => Promise<boolean | null>;
}
export type TriageOutcome = { stored: true; lane: MailLane; reason: MailReason; notified: boolean } | { stored: false; error: "decision" | "write" };

/** `x.judge: false` (the poller, ruling R5): a mail the floors pass is stored pending and due, without a model call; the judge pass follows. */
export async function triageOne(d: TriageDeps, m: GmailMetadata, x: { known_sender: boolean; backfill: boolean; judge?: boolean }): Promise<TriageOutcome> {
  const now = d.now();
  const item_id = `mi_${randomUUID()}`;
  const thread_pinged_6h = d.store.threadPingedSince(m.threadId, ago(now, THREAD_WINDOW_MS));
  const item = buildItemState(m, { item_id, known_sender: x.known_sender, thread_pinged_6h, backfill: x.backfill, brokerRedact: d.brokerRedact, now });
  const s: MailTriageState = { item, rule: d.store.senderRule(item.from_address)?.action ?? null };
  if ("abstain" in mailFloors(s)) return storePending(d, s, now, x.judge !== false);
  const { r, queued } = await decideQueued(s); // a floor answers: the model rung is never reached
  return writeFloored(d, s, r, queued, routeOf(d.store, s, r, now), now);
}

/** Spec 2026-11-25 §3.1 step 3: stored alone first (no decision row yet), due now so a crash before the judge leaves it to the retry pass. */
async function storePending(d: TriageDeps, s: MailTriageState, now: Date, judgeNow: boolean): Promise<TriageOutcome> {
  const nowIso = now.toISOString();
  try {
    d.store.insertMailItem({ ...rowOf(s.item, { lane: "inbox", reason: "judge_pending", thread_followup: false }, null, nowIso), judge_next_at: nowIso });
  } catch (e) {
    console.error(`mail: pending item write failed: ${errorCode(e)} item=${s.item.item_id}`);
    return { stored: false, error: "write" };
  }
  return judgeNow ? judgeStored(d, s.item.item_id) : { stored: true, lane: "inbox", reason: "judge_pending", notified: false };
}

/** A floor decided: the one transaction (item, strict decision row, refused line, card, fold), then the recorder's bookkeeping. */
function writeFloored(d: TriageDeps, s: MailTriageState, r: Decision, queued: Queued, routed: Routed, now: Date): TriageOutcome {
  const nowIso = now.toISOString();
  try {
    d.store.inTransaction(() => {
      const decision_id = flush(d.store, queued, nowIso);
      d.store.insertMailItem(rowOf(s.item, routed, decision_id, nowIso));
      if (routed.refused) logRefused(d.store, s.item.item_id, nowIso);
      if (routed.lane === "ping") enqueueCard(d, storedRow(d.store, s.item.item_id), now);
      if (routed.foldDue) enqueueFold(d, now);
    });
  } catch (e) {
    return { stored: false, error: writeFailed(d, s.item.item_id, e, nowIso) };
  }
  afterStrictRecord(d.store, ENTRY, queued.r, nowIso, d.env);
  return { stored: true, lane: routed.lane, reason: routed.reason, notified: routed.lane === "ping" };
}

function rowOf(item: MailItemState, routed: Pick<Routed, "lane" | "reason" | "thread_followup">, decision_id: string | null, nowIso: string): MailItemInsert {
  return {
    item_id: item.item_id, gmail_message_id: item.gmail_message_id, gmail_thread_id: item.thread_id, from_address: item.from_address, from_name: item.from_name,
    known_sender: item.known_sender, labels: item.labels, important: item.important, received_at: item.received_at, subject: item.subject, snippet: item.snippet,
    lane: routed.lane, kind: null, reason_code: routed.reason, thread_followup: routed.thread_followup, decision_id, notification_id: null, created_at: nowIso
  };
}
