import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import { resolveMailEnabled } from "./flag.js";
import { MAIL_JUDGE_OVERDUE_MS } from "./judge.js";

/**
 * Spec 2026-11-25 §3.5 as ruled (R2): `mail_judge_failing` is a judge OUTAGE. One predicate, shared by the poller (it pages at once) and
 * the invariant sweep (the backstop, every 12 h by default), like `mailStale`.
 */
export const MAIL_JUDGE_FAILING = "mail_judge_failing";
const KINDS: ReadonlySet<string> = new Set([MAIL_JUDGE_FAILING]);

/** Fable 1: one page per fault. A fault is named by its oldest pending item; while the last page that named it resolved within this long, that item never pages again. */
export const MAIL_JUDGE_REPAGE_MS = 24 * 60 * 60_000;
export interface JudgeFailing { pending: number; oldest_item: string }

/**
 * The pending mails older than `windowMs` (their count and the oldest's id) when all five hold, else null: mail is on (both switches,
 * no auth pause — that fault pages mail_auth_lost); a judge attempt failed within the window (so daemon downtime or /mail off, which
 * record no failure, never page); no judge succeeded within the window (a recovering judge draining its backlog never re-opens it);
 * some item is older than the window; and the last `mail_judge_failing` resolved in the past 24 h did not name the same oldest item
 * (a lone mail the chain cannot answer pages once, not after every other mail's success). The sweep reads this same predicate.
 */
export function mailJudgeFailing(store: RunStore, env: NodeJS.ProcessEnv, now: Date, windowMs: number = MAIL_JUDGE_OVERDUE_MS): JudgeFailing | null {
  const st = store.mailState();
  if (!st.enabled || !resolveMailEnabled(env) || st.last_error_code === "auth") return null;
  const since = new Date(now.getTime() - windowMs).toISOString();
  if (store.countMailJudgeFails(since) === 0) return null;
  const ok = store.lastMailJudgeSuccessAt();
  if (ok !== null && ok >= since) return null;
  const oldest = store.oldestMailJudgeOverdue(since);
  if (oldest === null || pagedBefore(store, oldest, now)) return null;
  return { pending: store.countMailJudgeOverdue(since), oldest_item: oldest };
}

function pagedBefore(store: RunStore, oldest: string, now: Date): boolean {
  const last = store.findRecentlyResolvedIncident(store.incidentFingerprint(MAIL_JUDGE_FAILING, "paco"), new Date(now.getTime() - MAIL_JUDGE_REPAGE_MS).toISOString());
  if (!last) return false;
  try {
    return (JSON.parse(last.detail_json) as { oldest_item?: unknown }).oldest_item === oldest;
  } catch {
    return false; // an unreadable detail names no item: page
  }
}

/** Opens (and pages) the incident when the predicate holds; false when it does not, or one is already open (never re-paged while open). */
export function pageJudgeFailing(store: RunStore, x: { chatId: string | null; env: NodeJS.ProcessEnv; now: Date; windowMs?: number }): boolean {
  const f = mailJudgeFailing(store, x.env, x.now, x.windowMs);
  if (f === null) return false;
  return openAlertedIncident(store, { kind: "mail_judge_failing", subject: "paco", detail: { ...f }, chat_id: x.chatId, env: x.env, now: x.now.toISOString() });
}

/** The next successful judge resolves it (spec §3.5). */
export function resolveJudgeFailing(store: RunStore, now: Date): number {
  return resolveOpenIncidents(store, KINDS, "paco", now.toISOString());
}
