import { decide } from "../decisions/decide.js";
import { MAIL_TRIAGE, MAIL_TRIAGE_ID, perItemRouting, type MailTriageDetail, type MailTriageState, type MailVerdict } from "../decisions/entries/mail-triage.js";
import { recordStrict } from "../decisions/record.js";
import type { AnyDecideResult, AnyEntry, DecideResult, DecisionRecorder, RungExecutors } from "../decisions/types.js";
import { errorCode } from "../domain/error-code.js";
import { openAlertedIncident } from "../run/incident-alert.js";
import type { MailItemRow, MailLane, MailReason, NotificationQueueResult, RunStore } from "../run/run-store.js";
import { foldCardPayload, inQuietHours, mailCardPayload } from "./card.js";
import { mailQuietWindow } from "./flag.js";

/**
 * The mail write path's shared pieces (spec 2026-11-09 §3.4, §7; spec 2026-11-25 §3.1): the queued decide, the routing gate with the
 * fold and thread rules (code, after the verdict), the strict decision flush, the card and fold enqueues, and the rollback handling.
 * Used by the floors path (triage.ts) and the judge path (judge-run.ts).
 */
export interface WriteDeps { store: RunStore; chatId: string; pacoAddress: string; env: NodeJS.ProcessEnv }
/** §3.4 fold: this many cards sent in the last hour send the next ones to /inbox. */
export const MAIL_FOLD_LIMIT = 6;
const FOLD_WINDOW_MS = 60 * 60_000;
export const THREAD_WINDOW_MS = 6 * 60 * 60_000;
export const ENTRY = MAIL_TRIAGE as unknown as AnyEntry;
/** The entry's own codes as item reasons; `judge_pending`/`judge_failed`, `folded` and `routing_refused` are code's. */
const ITEM_REASONS: ReadonlySet<string> = new Set<MailReason>(["own_output", "already_read", "rule_never", "rule_always", "backfill", "judge_notify", "judge_skip"]);

export type Decision = DecideResult<MailVerdict, MailTriageDetail>;
export type Queued = { r: AnyDecideResult; ctx: { run_id: string | null; tool_call_id: string | null } };
export type Routed = { lane: MailLane; reason: MailReason; foldDue: boolean; thread_followup: boolean; refused: boolean };
type ModelExec = RungExecutors<MailTriageState, MailVerdict, MailTriageDetail>["model"];
export const ago = (now: Date, ms: number): string => new Date(now.getTime() - ms).toISOString();

/** A failed decision insert inside the transaction; the only error that opens decision_record_failed. Its message carries the cause's code, never its text. */
export class DecisionFlushFailed extends Error {
  constructor(cause: unknown) {
    super(`mail.triage decision flush failed: ${errorCode(cause)}`, { cause });
    this.name = "DecisionFlushFailed";
  }
}

/** The runner with a recorder that only queues, so the judge's model call completes before any row is written. */
export async function decideQueued(s: MailTriageState, model?: ModelExec): Promise<{ r: Decision; queued: Queued }> {
  let queued: Queued | undefined;
  const recorder: DecisionRecorder = { record: (_entry, r, ctx) => { queued = { r, ctx }; return null; } };
  const r = await decide(MAIL_TRIAGE, s, { run_id: null, tool_call_id: s.item.item_id, recorder, exec: { model } });
  if (queued === undefined) throw new Error("mail.triage: the runner recorded nothing");
  return { r, queued };
}

/** An answered decision → lane and reason through the routing gate, then the fold and the thread follow-up (code, not a decision). */
export function routeOf(store: RunStore, s: MailTriageState, r: Decision, now: Date): Routed {
  const base = { foldDue: false, thread_followup: false, refused: false };
  const refused: Routed = { ...base, lane: "inbox", reason: "routing_refused", refused: true };
  if (!perItemRouting(s, r.verdict)) return refused;
  const reason = r.reason !== null && ITEM_REASONS.has(r.reason) ? (r.reason as MailReason) : null;
  if (reason === null) return refused;
  if (r.verdict === "inbox") return { ...base, lane: "inbox", reason };
  if (store.countMailPingsSince(ago(now, FOLD_WINDOW_MS)) >= MAIL_FOLD_LIMIT) return { ...base, lane: "inbox", reason: "folded", foldDue: true };
  // re-read after the judge's await: two mails of one thread judged together must not both sound (one sound per thread per 6 h)
  return { ...base, lane: "ping", reason, thread_followup: s.item.thread_pinged_6h || store.threadPingedSince(s.item.thread_id, ago(now, THREAD_WINDOW_MS)) };
}

export function flush(store: RunStore, queued: Queued, nowIso: string): string | null {
  try {
    return recordStrict(store, ENTRY, queued.r, queued.ctx, nowIso);
  } catch (e) {
    throw new DecisionFlushFailed(e);
  }
}

/** The row as stored (inside the caller's transaction), for the card; a missing row is a write error that rolls back. */
export function storedRow(store: RunStore, item_id: string): MailItemRow {
  const row = store.getMailItem(item_id);
  if (!row) throw Object.assign(new Error("mail item vanished"), { code: "MAIL_ITEM_MISSING" });
  return row;
}

/** A chat enqueue inside the transaction is `queued` or `duplicate`; anything else (a conflict) throws and rolls the item back. */
function chatQueued(res: NotificationQueueResult, what: string): Extract<NotificationQueueResult, { status: "queued" | "duplicate" }> {
  if (res.status === "queued" || res.status === "duplicate") return res;
  throw new Error(`mail ${what} enqueue: ${res.status}`);
}

export function enqueueCard(d: WriteDeps, row: MailItemRow, now: Date): void {
  const payload = mailCardPayload({ item: row, pacoAddress: d.pacoAddress, quiet: quietNow(d, now) });
  const res = chatQueued(d.store.enqueueNotification({ topic: "mail_card", target: { kind: "telegram", chat_id: d.chatId }, intent_type: "progress",
    idempotency_key: `mail:${row.gmail_message_id}`, correlation_id: row.item_id, payload }), "card");
  d.store.setMailItemNotification(row.item_id, res.record.notification_id);
}

/**
 * One fold card per UTC hour bucket; the key doubles as correlation id and the payload is fixed for the bucket (`quiet` is read
 * at the bucket's first instant, so a quiet-hours edge inside the hour cannot change it), so the second fold is `duplicate`. A
 * `conflict` (a card for this hour already exists with another build's text) also means "already sent": the item is kept
 * (codex B2); the fold card is a courtesy, never a reason to roll a folded item back.
 */
export function enqueueFold(d: WriteDeps, now: Date): void {
  const bucket = now.toISOString().slice(0, 13);
  const key = `mail:fold:${bucket}`;
  const res = d.store.enqueueNotification({ topic: "mail_card", target: { kind: "telegram", chat_id: d.chatId }, intent_type: "progress",
    idempotency_key: key, correlation_id: key, payload: foldCardPayload(quietNow(d, new Date(`${bucket}:00:00.000Z`))) });
  if (res.status !== "queued" && res.status !== "duplicate" && res.status !== "conflict") throw new Error(`mail fold card enqueue: ${res.status}`);
}

const quietNow = (d: WriteDeps, now: Date): boolean => inQuietHours(now, mailQuietWindow(d.env), "Australia/Sydney");


/** §3.4: a refused routing is stored and logged inside the same transaction (a log intent answers `logged` or `duplicate_log`). */
export function logRefused(store: RunStore, item_id: string, nowIso: string): void {
  const res = store.enqueueNotification({ topic: "decision_internal", idempotency_key: `mail:refused:${item_id}`, correlation_id: item_id, text: "mail.triage: routing refused for one item", now: nowIso });
  if (res.status !== "logged" && res.status !== "duplicate_log") throw new Error(`mail refused log: ${res.status}`);
}


/**
 * After the rollback: only a failed decision flush is the recorder's incident (subject = entry id, so afterRecord resolves it on the
 * next success); anything else is a write error, retried next tick. Log lines carry codes and the item id only (a thrown error may quote mail).
 */
export function writeFailed(d: WriteDeps, item_id: string, e: unknown, nowIso: string): "decision" | "write" {
  if (!(e instanceof DecisionFlushFailed)) {
    console.error(`mail: item write failed, rolled back: ${errorCode(e)} item=${item_id}`);
    return "write";
  }
  console.error(`mail: ${e.message} item=${item_id}`);
  try {
    openAlertedIncident(d.store, { kind: "decision_record_failed", subject: MAIL_TRIAGE_ID, detail: { entry: MAIL_TRIAGE_ID, item: item_id }, chat_id: d.chatId, env: d.env, now: nowIso });
  } catch (e2) {
    console.error(`mail: decision_record_failed could not open: ${errorCode(e2)}`);
  }
  return "decision";
}
