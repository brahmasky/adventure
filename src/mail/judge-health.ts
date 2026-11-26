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

/**
 * The number of mails pending longer than `windowMs` when all four hold, else null: mail is on (both switches, no auth pause — that
 * fault pages mail_auth_lost); a judge attempt failed within the window (so daemon downtime or /mail off, which record no failure, never
 * page); no judge succeeded within the window (a recovering judge draining its backlog never re-opens it); and some item is older than
 * the window. A lone poison mail on a quiet inbox may page once (accepted by the ruling).
 */
export function mailJudgeFailing(store: RunStore, env: NodeJS.ProcessEnv, now: Date, windowMs: number = MAIL_JUDGE_OVERDUE_MS): number | null {
  const st = store.mailState();
  if (!st.enabled || !resolveMailEnabled(env) || st.last_error_code === "auth") return null;
  const since = new Date(now.getTime() - windowMs).toISOString();
  if (store.countMailJudgeFails(since) === 0) return null;
  const ok = store.lastMailJudgeSuccessAt();
  if (ok !== null && ok >= since) return null;
  const n = store.countMailJudgeOverdue(since);
  return n > 0 ? n : null;
}

/** Opens (and pages) the incident when the predicate holds; false when it does not, or one is already open (never re-paged while open). */
export function pageJudgeFailing(store: RunStore, x: { chatId: string | null; env: NodeJS.ProcessEnv; now: Date; windowMs?: number }): boolean {
  const n = mailJudgeFailing(store, x.env, x.now, x.windowMs);
  if (n === null) return false;
  return openAlertedIncident(store, { kind: "mail_judge_failing", subject: "paco", detail: { pending: n }, chat_id: x.chatId, env: x.env, now: x.now.toISOString() });
}

/** The next successful judge resolves it (spec §3.5). */
export function resolveJudgeFailing(store: RunStore, now: Date): number {
  return resolveOpenIncidents(store, KINDS, "paco", now.toISOString());
}
