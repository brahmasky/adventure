import { judgeAnswer, mailFloors, type MailTriageDetail, type MailTriageState, type MailVerdict } from "../decisions/entries/mail-triage.js";
import { afterStrictRecord } from "../decisions/record.js";
import type { RungResult } from "../decisions/types.js";
import { errorCode } from "../domain/error-code.js";
import type { MailItemRow } from "../run/run-store.js";
import { redactMailText, type MailItemState } from "./envelope.js";
import { buildJudgePrompt, DEFAULT_JUDGE_POLICY, judgeBackoffMs, MAIL_JUDGE_IN_FLIGHT, MAIL_JUDGE_REASON_MAX, MAIL_JUDGE_RETRY_PER_TICK, MAIL_JUDGE_TAPS, type JudgePolicy } from "./judge.js";
import { pageJudgeFailing, resolveJudgeFailing } from "./judge-health.js";
import type { TriageDeps, TriageOutcome } from "./triage.js";
import { ago, decideQueued, ENTRY, enqueueCard, enqueueFold, flush, logRefused, routeOf, storedRow, THREAD_WINDOW_MS, writeFailed, type Decision, type Queued, type Routed } from "./write.js";

/**
 * Spec 2026-11-25 §3.2, §3.5: judge one stored `judge_pending` item. The ladder runs again (a sender rule Paco made meanwhile decides
 * first, with no model call). Before any model call the attempt is CLAIMED (ruling R4): attempts + 1 and the next try written on their
 * own, so a throw later in settle or defer can never leave the item due now; past 24 h the claim marks it `judge_failed` and no call is
 * made. The prompt is built by code from this mail alone, Paco's memory and his last taps. An answer settles the row and its card in one
 * transaction (a sender rule Paco made during the call still wins; a retried item's card first re-checks UNREAD, R7); a failed attempt,
 * wherever it failed, notes its fail row and checks the outage page; a call the daemon's stop cut records nothing.
 */
export async function judgeStored(d: TriageDeps, item_id: string): Promise<TriageOutcome> {
  const row = d.store.getMailItem(item_id);
  if (!row) return { stored: false, error: "write" };
  if (row.reason_code !== "judge_pending") return outcomeOf(row);
  const s = stateOfRow(d, row, d.now());
  const needsModel = "abstain" in mailFloors(s);
  if (needsModel && !claim(d, row, d.now())) return outcomeOf(d.store.getMailItem(item_id) ?? row);
  const stop = { aborted: false };
  let next: () => TriageOutcome | Promise<TriageOutcome>;
  try {
    const { r, queued } = await decideQueued(s, needsModel ? () => askJudge(d, s, stop) : undefined);
    if (r.rung === "fail") return stop.aborted ? PENDING : defer(d, row, queued, d.now()); // the daemon's stop is no failure (Fable 5): the claim stands
    const read = await readMeanwhile(d, row, withRuleNow(d, s, r).r); // a rule tapped during the call decides whether R7 runs
    const settled = settle(d, s, row, r, queued, d.now(), read);
    next = () => settled ?? (needsModel ? failAttempt(d, s, row) : outcomeOf(row));
  } catch (e) { // any other throw after the claim is a failed attempt too (Fable 2), unless the daemon is stopping
    if (!needsModel || d.signal?.aborted === true) throw e;
    console.error(`mail: judge attempt failed: ${errorCode(e)} item=${row.item_id}`);
    next = () => failAttempt(d, s, row);
  }
  return next();
}

/**
 * The model rung: the prompt is built inside it, so a throw there is a failed attempt with its fail row (Fable 2), logged by code
 * only (the runner's own catch would log the message, which may quote mail). `stop.aborted` marks a call the daemon's stop cut.
 */
async function askJudge(d: TriageDeps, s: MailTriageState, stop: { aborted: boolean }): Promise<RungResult<MailVerdict, MailTriageDetail>> {
  let prompt: string;
  try {
    prompt = await promptFor(d, s.item);
  } catch (e) {
    console.error(`mail: judge prompt failed: ${errorCode(e)} item=${s.item.item_id}`);
    return { failed: "threw" };
  }
  const res = await d.judge(prompt, d.signal);
  if (res.ok) return judgeAnswer(res.answer);
  stop.aborted = res.aborted || d.signal?.aborted === true;
  return { failed: "outage" };
}

/** Fable 2: a claimed attempt whose settle threw records its fail row in its own write, so R2 counts it; a throw there is logged by `defer`. */
async function failAttempt(d: TriageDeps, s: MailTriageState, row: MailItemRow): Promise<TriageOutcome> {
  const { queued } = await decideQueued({ ...s, rule: null }, async () => ({ failed: "threw" as const }));
  return defer(d, row, queued, d.now());
}

export interface PassResult { judged: number; pinged: number }

/**
 * The tick's judge pass (rulings R5 and fix round 1): first every expired item (stored 24 h ago) becomes `judge_failed`, whatever its
 * next try; then the never-attempted items, oldest first, bounded only by the deadline; then at most 10 due retries, oldest first —
 * so a backlog of retries never holds fresh mail back. Three in flight; the first always runs, later ones stop at the tick deadline or
 * the daemon's stop and stay due for the next tick.
 */
export async function judgePass(d: TriageDeps, startedAt: Date, deadlineMs: number): Promise<PassResult> {
  const now = d.now();
  d.store.expireMailJudgeItems(new Date(now.getTime() - policyOf(d).giveUpMs).toISOString());
  const due = [...d.store.dueMailJudgeItems(now.toISOString(), -1, "fresh"), ...d.store.dueMailJudgeItems(now.toISOString(), MAIL_JUDGE_RETRY_PER_TICK, "retry")];
  const out: PassResult = { judged: 0, pinged: 0 };
  let next = 0;
  const take = (): MailItemRow | undefined => {
    if (next >= due.length) return undefined;
    if (next > 0 && (d.signal?.aborted === true || d.now().getTime() - startedAt.getTime() >= deadlineMs)) return undefined;
    return due[next++];
  };
  const worker = async (): Promise<void> => {
    for (let row = take(); row !== undefined; row = take()) {
      const id = row.item_id;
      const t = await judgeStored(d, id).catch((e: unknown): null => { console.error(`mail: judge failed: ${errorCode(e)} item=${id}`); return null; });
      out.judged += 1;
      if (t?.stored === true && t.notified) out.pinged += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAIL_JUDGE_IN_FLIGHT, due.length) }, worker));
  return out;
}

/** Retries only (no new mail this tick): the number judged. */
export const retryDueJudges = async (d: TriageDeps, startedAt: Date, deadlineMs: number): Promise<number> => (await judgePass(d, startedAt, deadlineMs)).judged;

const outcomeOf = (row: MailItemRow): TriageOutcome => ({ stored: true, lane: row.lane, reason: row.reason_code, notified: false });
const PENDING: TriageOutcome = { stored: true, lane: "inbox", reason: "judge_pending", notified: false };
const policyOf = (d: TriageDeps): JudgePolicy => ({ ...DEFAULT_JUDGE_POLICY, ...d.policy });

/** R4: count the attempt and set the next try BEFORE the model call; past 24 h, `judge_failed` and no call. False = do not call. */
function claim(d: TriageDeps, row: MailItemRow, now: Date): boolean {
  const policy = policyOf(d);
  if (now.getTime() - Date.parse(row.created_at) >= policy.giveUpMs) {
    d.store.claimMailJudge({ item_id: row.item_id, reason_code: "judge_failed", judge_attempts: row.judge_attempts, judge_next_at: null });
    return false;
  }
  const attempts = row.judge_attempts + 1;
  const judge_next_at = new Date(now.getTime() + judgeBackoffMs(attempts, policy.backoffMin)).toISOString();
  return d.store.claimMailJudge({ item_id: row.item_id, reason_code: "judge_pending", judge_attempts: attempts, judge_next_at });
}

/** The stored row back into the ladder's state: its text was redacted at store; the thread window is re-read now; never backfill (a floor). */
function stateOfRow(d: TriageDeps, row: MailItemRow, now: Date): MailTriageState {
  const item: MailItemState = { item_id: row.item_id, gmail_message_id: row.gmail_message_id, thread_id: row.gmail_thread_id, from_address: row.from_address,
    from_name: row.from_name, known_sender: row.known_sender, subject: row.subject, snippet: row.snippet, labels: [...row.labels], important: row.important,
    received_at: row.received_at, thread_pinged_6h: d.store.threadPingedSince(row.gmail_thread_id, ago(now, THREAD_WINDOW_MS)), backfill: false };
  return { item, rule: d.store.senderRule(row.from_address)?.action ?? null };
}

async function promptFor(d: TriageDeps, item: MailItemState): Promise<string> {
  const body = await d.fetchBody(item.gmail_message_id).catch(() => null); // best effort: a body failure never fails the judge (§3.3)
  return buildJudgePrompt({ item, body, facts: d.store.mailJudgeFacts(d.chatId), taps: d.store.recentMailTaps(MAIL_JUDGE_TAPS), brokerRedact: d.brokerRedact, now: d.now() });
}

/** R7: a retried item (its first attempt ran before this one) about to be carded — by the judge or by a rule made meanwhile — is re-checked; true only when Gmail says it is read now. */
async function readMeanwhile(d: TriageDeps, row: MailItemRow, r: Decision): Promise<boolean> {
  if (r.verdict !== "ping" || row.judge_attempts < 1 || d.stillUnread === undefined) return false;
  return (await d.stillUnread(row.gmail_message_id).catch(() => null)) === false;
}

const READ_MEANWHILE: Routed = { lane: "inbox", reason: "judge_skip", foldDue: false, thread_followup: false, refused: false };

/**
 * Codex 1: Paco's sender rule as it stands now, after the judge's await. A rule made meanwhile overrides the verdict with its own floor
 * answer (no reason line: the card says it is the rule's); the flushed decision row stays the model's answer.
 */
function withRuleNow(d: TriageDeps, s: MailTriageState, r: Decision): { s: MailTriageState; r: Decision } {
  const rule = d.store.senderRule(s.item.from_address)?.action ?? null;
  if (rule === null || rule === s.rule) return { s, r };
  const ruled: MailTriageState = { ...s, rule };
  const f = mailFloors(ruled);
  return "abstain" in f ? { s, r } : { s: ruled, r: { ...r, verdict: f.verdict, reason: f.reason ?? null, detail: f.detail ?? { judge_reason: null } } };
}

/**
 * An answered decision: the row update, its strict decision row and (for a card) the card in one transaction, routed by the sender
 * rule as read inside it (codex 1); then resolve the page. Null when the write threw (rolled back).
 */
function settle(d: TriageDeps, s: MailTriageState, row: MailItemRow, r: Decision, queued: Queued, now: Date, read: boolean): TriageOutcome | null {
  const nowIso = now.toISOString();
  let routed: Routed;
  try {
    routed = d.store.inTransaction(() => {
      const ruled = withRuleNow(d, s, r);
      const readNow = read && ruled.r.verdict === "ping";
      const out = readNow ? READ_MEANWHILE : routeOf(d.store, ruled.s, ruled.r, now);
      const judge_reason = readNow ? "already read" : ruled.r.rung === "model" ? redactMailText(ruled.r.detail?.judge_reason ?? undefined, MAIL_JUDGE_REASON_MAX, d.brokerRedact) : null;
      const decision_id = flush(d.store, queued, nowIso);
      if (!d.store.settleMailJudge({ item_id: row.item_id, lane: out.lane, reason_code: out.reason, judge_reason, thread_followup: out.thread_followup, decision_id }))
        throw Object.assign(new Error("mail item no longer pending"), { code: "MAIL_JUDGE_SETTLED" });
      if (out.refused) logRefused(d.store, row.item_id, nowIso);
      if (out.lane === "ping") enqueueCard(d, storedRow(d.store, row.item_id), now);
      if (out.foldDue) enqueueFold(d, now);
      return out;
    });
  } catch (e) {
    writeFailed(d, row.item_id, e, nowIso); // the claim already moved the next try: no hot loop (R4)
    return null;
  }
  afterStrictRecord(d.store, ENTRY, queued.r, nowIso, d.env);
  if (r.rung === "model") resolveJudgeFailing(d.store, now);
  return { stored: true, lane: routed.lane, reason: routed.reason, notified: routed.lane === "ping" };
}

/** A failed judge: its fail row noted on the still-pending item (the claim already set attempts and the next try), then the outage check. */
function defer(d: TriageDeps, row: MailItemRow, queued: Queued, now: Date): TriageOutcome {
  const nowIso = now.toISOString();
  try {
    d.store.inTransaction(() => {
      const decision_id = flush(d.store, queued, nowIso);
      if (!d.store.noteMailJudgeDecision(row.item_id, decision_id)) throw Object.assign(new Error("mail item no longer pending"), { code: "MAIL_JUDGE_SETTLED" });
    });
  } catch (e) {
    writeFailed(d, row.item_id, e, nowIso);
    return outcomeOf(row);
  }
  afterStrictRecord(d.store, ENTRY, queued.r, nowIso, d.env);
  pageJudgeFailing(d.store, { chatId: d.chatId, env: d.env, now, windowMs: policyOf(d).overdueMs });
  return PENDING;
}
