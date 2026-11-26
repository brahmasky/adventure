import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { DecisionInsert, RunStore } from "../run/run-store.js";
import { MAIL_TRIAGE_ID } from "./entries/mail-triage.js";
import { TOOL_INJECTION_ID } from "./entries/tool-injection.js";
import { TOOL_POLICY } from "./entries/tool-policy.js";
import { TURN_SETTLE_ID } from "./entries/turn-settle.js";
import { FRONT_DOOR_ENTRIES } from "./entry-ids.js";
import { message } from "./decide.js";
import { RUNNER_REASON_CODES, type AnyDecideResult, type AnyEntry, type DecisionRecorder } from "./types.js";
import { enqueueUrgentCard } from "./urgent.js";

/** Spec §8.2: an entry falling back to `fail` this many times in this window pages once. */
export const DECISION_FALLBACK_LIMIT = 3;
export const DECISION_FALLBACK_WINDOW_MS = 60 * 60 * 1000;
/**
 * Paco 2026-11-07: a tick entry (stage `after_turn`, alwaysRecord, with a judge rung) whose last this-many runs ended
 * only in counted fallbacks pages decision_fallback_streak:<entry>, however far apart. The hourly rule needs three rows in
 * an hour, which a once-a-day tick with one or two groups never makes. A run is one `created_at` (a tick stamps its groups
 * alike). Per-turn entries keep the hourly log; rule-only entries are left out, since no answer of theirs could clear it.
 */
export const DECISION_FALLBACK_STREAK = 3;
/** Rows read for the streak: the tick decides at most 40 groups a run, so three runs fit. */
const STREAK_ROWS = 3 * 40 + 1;
/**
 * Plan ruling 9: entries whose Jev-rung failures already page through the Jev incidents (openJevIncident and the triage
 * jev_skip_rate). Their Jev failures do not count toward decision_fallback: one call, one page. tool.injection joins them
 * (Paco 2026-10-14, "no alert, just log"): its plain timeouts and outages are logged and counted in /status only; the
 * turn's trust rise is the safety answer, and 429/auth still page through the Jev incidents. turn.settle joins them
 * (2b-i ruling 14): a Jev failure settles the turn as today and the Jev incident is the page; its own budget,
 * todo_unavailable and pass_errored rows page through decision_health (settle-judge.ts).
 */
const JEV_PAGED_ELSEWHERE: ReadonlySet<string> = new Set([...FRONT_DOOR_ENTRIES, TOOL_INJECTION_ID, TURN_SETTLE_ID]);
/**
 * Spec 2026-11-25 §3.5: entries whose every judge failure, on any rung, pages through their own incident — mail.triage's through
 * mail_judge_failing — so none counts toward decision_fallback (one fault, one page).
 */
const FAILURES_PAGED_ELSEWHERE: ReadonlySet<string> = new Set([MAIL_TRIAGE_ID]);
const RECORD_FAILED: ReadonlySet<string> = new Set(["decision_record_failed"]);
const FALLBACK_KINDS = ["decision_fallback", "decision_fallback_streak"] as const;
const RUNNER_CODES: ReadonlySet<string> = new Set(RUNNER_REASON_CODES);

/** Spec §5.2: a row when the verdict is not the default, a rung past the first rule decided, a verdict that arrived late, Paco took part, or the entry always records. */
export function shouldRecord(entry: AnyEntry, r: AnyDecideResult): boolean {
  if (entry.alwaysRecord || r.verdict !== entry.defaultVerdict || r.armedMode !== "on") return true;
  if (r.rung !== "rule") return true;
  return r.walk.length > 1 || r.walk.some((o) => o.kind === "paco");
}

export interface RecorderOptions { env?: NodeJS.ProcessEnv; now?: () => string }

/**
 * The store-backed recorder. Never throws (every failure is logged and becomes an incident) and opens no transaction, so a
 * caller may run it inside its own (Task 8b writes the front door's rows inside settleTriage's).
 */
export function storeRecorder(store: RunStore, o: RecorderOptions = {}): DecisionRecorder {
  return {
    record: (entry, r, ctx) => {
      const now = (o.now ?? (() => new Date().toISOString()))();
      // tool.policy dedup: same verdict for the same (run_id, tool_call_id, entry_id) records no row.
      if (entry.id === TOOL_POLICY.id && ctx.run_id !== null && ctx.tool_call_id !== null) {
        const last = store.latestDecisionVerdict(ctx.run_id, ctx.tool_call_id, entry.id);
        if (last !== undefined && last === r.verdict) return null;
      }
      if (clears(entry.id, r)) clearFallback(store, entry.id, now); // only an answer from a rung that counts shows it is back
      if (!shouldRecord(entry, r)) return null;
      let id: string;
      try {
        id = store.insertDecision(rowOf(entry, r, ctx, now));
      } catch (e) {
        recordFailed(store, entry.id, e, o, now);
        return null;
      }
      afterRecord(store, entry, r, now, o.env);
      return id;
    }
  };
}

/** Spec 2026-11-09 §3.4: the mail write path's flush. Same row as storeRecorder, but it throws on a failed insert so the caller's transaction rolls back. Bookkeeping runs after commit via afterStrictRecord. */
export function recordStrict(store: RunStore, entry: AnyEntry, r: AnyDecideResult, ctx: { run_id: string | null; tool_call_id: string | null }, now: string): string | null {
  if (!shouldRecord(entry, r)) return null;
  return store.insertDecision(rowOf(entry, r, ctx, now));
}

/** The bookkeeping storeRecorder does around its insert, for a row recordStrict wrote; call it after the commit. */
export function afterStrictRecord(store: RunStore, entry: AnyEntry, r: AnyDecideResult, now: string, env?: NodeJS.ProcessEnv): void {
  if (clears(entry.id, r)) clearFallback(store, entry.id, now);
  afterRecord(store, entry, r, now, env);
}

function rowOf(entry: AnyEntry, r: AnyDecideResult, ctx: { run_id: string | null; tool_call_id: string | null }, now: string): DecisionInsert {
  const known = r.reason !== null && (entry.reasonCodes.includes(r.reason) || RUNNER_CODES.has(r.reason));
  return {
    entry_id: entry.id, entry_version: entry.version, run_id: ctx.run_id, tool_call_id: ctx.tool_call_id, stage: entry.stage, rung: r.rung, verdict: r.verdict,
    p: r.p ?? null, p_index: r.pIndex ?? null, reask: r.reask?.kind ?? null, p_first: r.reask?.pFirst ?? null, reason_code: known ? r.reason : null, fallback_reason: r.fallbackReason, fallback_rung: r.fallbackRung,
    armed_mode: r.armedMode, latency_ms: r.latencyMs, created_at: now
  };
}

function recordFailed(store: RunStore, entry_id: string, e: unknown, o: RecorderOptions, now: string): void {
  console.error(`decisions: ${entry_id} record failed: ${message(e)}`);
  try {
    openAlertedIncident(store, { kind: "decision_record_failed", subject: entry_id, detail: { entry: entry_id }, now, ...(o.env ? { env: o.env } : {}) });
  } catch (e2) {
    console.error(`decisions: decision_record_failed could not open: ${message(e2)}`);
  }
}

/**
 * Senior re-review W1: an answer clears decision_fallback only from a rung whose failures count toward it — any judge for
 * most entries, but only the cascade (model) for an entry whose Jev failures page elsewhere.
 */
function clears(entry_id: string, r: AnyDecideResult): boolean {
  return r.rung === "model" || (r.rung === "system_one" && !JEV_PAGED_ELSEWHERE.has(entry_id));
}

/** A named failure that counts toward decision_fallback (ruling 9): not budget, and not a Jev failure another incident pages. */
function countsAsFallback(entry_id: string, r: { rung: string; fallbackReason: string | null; fallbackRung: string | null }): boolean {
  if (r.rung !== "fail" || r.fallbackReason === null || r.fallbackReason === "budget") return false;
  if (FAILURES_PAGED_ELSEWHERE.has(entry_id)) return false;
  return !(JEV_PAGED_ELSEWHERE.has(entry_id) && r.fallbackRung === "system_one");
}

/** A tick entry the streak watches: records every decision, runs off the turn path, and has a judge rung whose answer clears it. */
function streakWatched(entry: AnyEntry): boolean {
  return entry.alwaysRecord === true && entry.stage === "after_turn" && entry.ladder.some((r) => r.kind === "system_one" || r.kind === "model");
}

/** Paco 2026-11-07: the last DECISION_FALLBACK_STREAK runs of a watched entry ended only in counted fallbacks: page once, to chat. */
function pageStreak(store: RunStore, entry: AnyEntry, now: string, env: NodeJS.ProcessEnv | undefined): void {
  if (!streakWatched(entry)) return;
  const runs = new Set<string>();
  for (const x of store.latestDecisionRungs(entry.id, STREAK_ROWS)) {
    if (!countsAsFallback(entry.id, { rung: x.rung, fallbackReason: x.fallback_reason, fallbackRung: x.fallback_rung })) break;
    runs.add(x.created_at);
  }
  if (runs.size < DECISION_FALLBACK_STREAK) return;
  openAlertedIncident(store, { kind: "decision_fallback_streak", subject: entry.id, detail: { entry: entry.id, streak: DECISION_FALLBACK_STREAK }, now, ...(env ? { env } : {}) });
}

function afterRecord(store: RunStore, entry: AnyEntry, r: AnyDecideResult, now: string, env: NodeJS.ProcessEnv | undefined): void {
  const entry_id = entry.id;
  try {
    resolveOpenIncidents(store, RECORD_FAILED, entry_id, now);
    if (!countsAsFallback(entry_id, r)) return;
    pageStreak(store, entry, now, env);
    const since = new Date(Date.parse(now) - DECISION_FALLBACK_WINDOW_MS).toISOString();
    const n = store.countDecisionFallbacks(entry_id, since, JEV_PAGED_ELSEWHERE.has(entry_id));
    if (n >= DECISION_FALLBACK_LIMIT) pageFallback(store, entry_id, n, now);
  } catch (e) {
    console.error(`decisions: ${entry_id} incident bookkeeping failed: ${message(e)}`);
  }
}

/**
 * Opens the row (a log kind: its own change_log line, no chat), then logs the code-built decision_internal card once per open incident
 * (spec 2026-11-03 §4.2). A log row is cheap and quiet, so flap damping does not apply: every open writes one.
 */
function pageFallback(store: RunStore, entry_id: string, n: number, now: string): void {
  const fingerprint = store.incidentFingerprint("decision_fallback", entry_id);
  const opened = openAlertedIncident(store, { kind: "decision_fallback", subject: entry_id, detail: { entry: entry_id, limit: DECISION_FALLBACK_LIMIT, window_min: 60 }, now });
  if (!opened) return;
  const incident = store.findOpenIncident(fingerprint);
  if (incident) enqueueUrgentCard(store, { key: `decision_fallback:${incident.incident_id}`, text: fallbackCardText(entry_id, n) }, "decision_internal");
}

/** Resolves an open decision_fallback (and decision_fallback_streak) on a counting rung's answer, recorded or not (spec §8.2 "the next answered call"). */
function clearFallback(store: RunStore, entry_id: string, now: string): void {
  try {
    for (const kind of FALLBACK_KINDS) {
      const open = store.findOpenIncident(store.incidentFingerprint(kind, entry_id));
      if (open) store.resolveIncident(open.incident_id, now);
    }
  } catch (e) {
    console.error(`decisions: ${entry_id} fallback resolve failed: ${message(e)}`);
  }
}

export function fallbackCardText(entry_id: string, n: number): string {
  return `⚠️ *${entry_id}* fell back to its fail answer ${n} times in the last hour (no rung answered). Houge keeps working on the fail path; the next answer from the failing rung clears this.`;
}
