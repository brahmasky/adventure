import { randomUUID } from "node:crypto";

export type LedgerActor =
  | "gateway"
  | "core"
  | "capability_runner"
  | "trigger_adapter"
  | "notification_outbox"
  | "system";

export type LedgerEventType =
  | "triage"
  | "ack_nudged"
  | "lesson_saved"
  | "fact_saved"
  | "memory_not_saved"
  | "lesson_change_undone"
  | "triage_override"
  | "turn_trust"
  | "turn_trust_final"
  | "routed_escalation"
  | "model_roles_resolved"
  | "model_catalog_unavailable"
  | "model_role_override"
  | "quote_unresolved"
  | "model_roles_fallback"
  | "omp_contract_probe"
  | "model_probe"
  | "agy_selftest"
  | "trigger_received"
  | "idempotency_conflict"
  | "schedule_fired"
  | "schedule_skipped_duplicate"
  | "run_created"
  | "contract_attached"
  | "worker_lease_acquired"
  | "worker_lease_released"
  | "worker_lease_expired"
  | "context_selected"
  | "budget_zone_changed"
  | "capability_requested"
  | "policy_decision"
  | "tool_started"
  | "tool_finished"
  | "approval_requested"
  | "approval_resolved"
  | "notification_queued"
  | "notification_delivered"
  | "notification_failed"
  | "report_written"
  | "lesson_proposed"
  | "reconciliation_required"
  | "eval_completed"
  | "run_completed"
  | "run_failed"
  | "run_cancelled"
  | "run_expired"
  | "global_budget_fuse"
  | "web_search_performed"
  | "http_fetch_performed"
  | "self_write_published"
  | "self_write_blocked"
  | "self_write_failed"
  | "external_work_published"
  | "external_work_failed"
  | "llm_call"
  | "llm_attempt"
  | "intent_shadow"
  | "media_ingested"
  | "loop_started"
  | "loop_step"
  | "loop_halted"
  | "lesson_decay_tick"
  | "lesson_consolidate_tick"
  | "lesson_write_capped"
  | "lesson_cross_theme"
  | "lesson_update_overflow"
  | "lesson_cross_scope"
  | "lesson_theme_unknown"
  | "planner_session_reset"
  | "planner_session_reset_degraded"
  | "episodic_distill_pass"
  | "episodic_consolidate_tick"
  | "wiki_page_saved"
  | "wiki_decay_tick"
  | "db_backup_completed"
  | "db_backup_failed"
  | "bounty_scan_completed"
  | "idea_radar_tick"
  | "idea_panel_tick"
  | "skill_reverify_tick"
  | "project_created"
  | "project_state_changed"
  | "incident_opened"
  | "incident_resolved"
  | "google_api_call_completed"
  | "wall_collapse"
  | "memory_corrected"
  | "lesson_dropped"
  | "lesson_render_failed"
  | "evidence_rejected"
  | "embedding_backfill"
  | "memory_migration"
  | "improve_signal_skipped"
  | "improve_tick"
  | "improvement_job"
  | "standing_streak" | "standing_sealing" | "standing_sealed" | "standing_granted" | "standing_used" | "standing_ended";

export interface LedgerEvent {
  event_id: string;
  run_id?: string;
  correlation_id: string;
  event_type: LedgerEventType;
  occurred_at: string;
  actor: LedgerActor;
  sequence: number;
  payload: Record<string, unknown>;
}

interface LedgerStatement {
  all<T = Record<string, unknown>>(...values: Array<string | number | null>): T[];
  run(...values: Array<string | number | null>): { changes: number };
}

export interface LedgerDatabase {
  prepare(sql: string): LedgerStatement;
}

const requiredPayloadFields = {
  trigger_received: ["source", "source_reference", "requester", "idempotency_key", "payload_hash"],
  idempotency_conflict: [
    "source",
    "idempotency_key",
    "existing_run_id",
    "stored_payload_hash",
    "incoming_payload_hash",
    "resolution"
  ],
  schedule_fired: ["schedule_id", "scheduled_time", "command_hash"],
  schedule_skipped_duplicate: [
    "schedule_id",
    "scheduled_time",
    "idempotency_key",
    "existing_run_id"
  ],
  run_created: ["source", "idempotency_key", "program", "goal_hash", "requester"],
  contract_attached: ["contract_hash", "program", "budget", "allowed_actions", "approval_gates"],
  worker_lease_acquired: ["worker_id", "lease_expires_at", "attempt_count"],
  worker_lease_released: ["worker_id", "reason"],
  worker_lease_expired: [
    "worker_id",
    "lease_expires_at",
    "active_tool_call_id",
    "recovery_action"
  ],
  context_selected: [
    "context_pack_id",
    "included_artifact_ids",
    "excluded_relevant_artifact_ids",
    "token_estimate"
  ],
  budget_zone_changed: ["previous_zone", "next_zone", "remaining_budget", "reason"],
  capability_requested: [
    "tool_call_id",
    "capability",
    "input_hash",
    "side_effect_level",
    "risk_level"
  ],
  policy_decision: ["tool_call_id", "decision", "reason", "policy_version"],
  tool_started: ["tool_call_id", "operation_id", "adapter_name", "input_hash", "timeout_ms"],
  tool_finished: ["tool_call_id", "status", "output_hash", "duration_ms", "bytes_out"],
  approval_requested: [
    "approval_id",
    "action_fingerprint",
    "action_summary",
    "side_effect_level",
    "expires_at"
  ],
  approval_resolved: ["approval_id", "decision", "requester", "resolved_at"],
  notification_queued: ["notification_id", "target", "intent_type", "idempotency_key"],
  notification_delivered: ["notification_id", "target", "adapter", "delivered_at"],
  notification_failed: ["notification_id", "target", "adapter", "error_ref", "retryable"],
  report_written: ["report_ref", "report_hash", "partial"],
  lesson_proposed: ["lesson_id", "source_run_id", "provenance", "target_artifact_type"],
  reconciliation_required: ["tool_call_id", "operation_id", "reason", "reconciliation_ref"],
  eval_completed: ["eval_suite", "passed", "failed_case_ids", "report_ref"],
  run_completed: ["report_ref", "budget_used", "duration_ms"],
  run_failed: ["error_type", "error_ref", "recoverable"],
  run_cancelled: ["reason", "requester", "report_ref"],
  run_expired: ["reason", "expired_at", "report_ref"],
  global_budget_fuse: ["breaches", "window_hours"],
  web_search_performed: ["query", "provider", "source_urls"],
  // Provenance audit for the loop's direct URL read (Phase 3.6 step ③) — parity with
  // web_search_performed; bytes rides as optional metadata.
  http_fetch_performed: ["url", "status"],
  // Phase 3 self-write audit trail (spec § Notification, surfacing + tracking). Each is the
  // structured signal for an outcome — the future read-only dashboard's data source.
  self_write_published: ["branch", "summary", "verdict", "gate_results"],
  self_write_blocked: ["attempted_paths", "context"],
  self_write_failed: ["reason", "last_output"],
  // Money-Work Phase P1 external-work audit trail (ADR 0023). Each is the structured signal
  // for an outcome — the local artifact's ledger record. patch_ref is the runs/<id>/patch.diff
  // path; NON-NEGOTIABLE: counts/metadata + the repo url ONLY — never the repo's code or diff.
  external_work_published: ["repo_url", "task", "patch_ref", "gate"],
  external_work_failed: ["repo_url", "task", "reason"],
  // Phase 3.1 real LLM telemetry (spec §"Real telemetry", backlog #3). Token usage captured at
  // the source for every LLM call. role ∈ writer|reviewer|classify|frame|answer. cached_input_tokens,
  // cost_usd, latency_ms are optional. NON-NEGOTIABLE: counts/metadata ONLY — never prompt/diff/response.
  llm_call: ["provider", "model", "role", "input_tokens", "output_tokens"],
  // Slice 2 audit chokepoint (spec 2026-09-04 §"Slice 2"). ONE row per leg ATTEMPT — success,
  // error, or unavailable — emitted by `answerWithChain` and by the spawn seats outside it.
  // outcome ∈ ok|error|unavailable; error_kind is a bounded classifier, never provider prose.
  // Optional: model, latency_ms, input_tokens, output_tokens, thinking_tokens,
  // cached_input_tokens, cost_usd, error_kind, attempt_group, leg_index. Counts/metadata ONLY —
  // never prompt or response content.
  llm_attempt: ["provider", "role", "outcome"],
  // Jev intent shadow (spec 2026-09-25 §"Live shadow" + 2026-09-26 amendments): ONE row per classified
  // turn while the shadow is armed — every status, so the report has a denominator. Labels, numbers,
  // a lang tag and a code-owned error string ONLY — never message text (bodies stay out of the ledger).
  // Historical only since 2026-10-06: the live intent shadow was removed (superseded by ADR 0029); rows stay readable.
  intent_shadow: ["status", "llm_intent", "llm_parsed", "lang"],
  // Multimodal ingest (spec 2026-09-29): ONE row per media turn, whatever happened. Kind, status,
  // counts and tags ONLY — never a transcript, caption, file id, file name or path.
  media_ingested: ["kind", "status", "source"],
  // Inner-loop observation hooks (ADR 0013, step ⓪·1). `loop_started.applied_artifacts`
  // is the attribution seed (which lesson/skill scope blocks were injected); `loop_step`
  // records each composed step (result_digest is the truncated transcript entry — never
  // full payloads); `loop_halted.reason` ∈ final|clarify|step_cap|denial|parse_cap|
  // clarify_cap|failed. `loop_step` also carries an OPTIONAL `reader_applied:true` when the
  // step's output passed through the Dual-LLM quarantined reader (ADR 0014) — not required. Stage B: applied_artifacts may
  // carry `catch_up_run_ids` (the lane runs whose catch-up lines the prompt held; written only when non-empty).
  loop_started: ["manifest", "hint", "applied_artifacts"],
  loop_step: ["step", "action", "capability", "ok", "result_digest"],
  loop_halted: ["reason", "steps"],
  // ⓪·3 S2 (ADR 0012 §1/§3): the daily reuse-value decay+prune pass — one summary per tick.
  lesson_decay_tick: ["lessons_decayed", "pruned_ids"],
  // Lesson-consolidation design (2026-07-23): one summary per daily preserve-all lesson-merge
  // tick that did work. `merges` is id-only ([{new_id, superseded_ids}]) — traceable for undo,
  // but no lesson text (the bodies-out-of-the-ledger invariant holds).
  lesson_consolidate_tick: ["scopes_processed", "clusters_merged", "lessons_superseded", "merges"],
  // Memory A1 §2/§5: a lesson write refused for size, an UPDATE across themes saved as an ADD, an unlisted theme. Ids/counts only.
  lesson_write_capped: ["verdict", "target_id", "chars", "avoid_chars"],
  lesson_cross_theme: ["candidate", "target"],
  // 2026-10-06: an UPDATE whose merge outgrew the cap saved the candidate alone (ids and the merged length only).
  lesson_update_overflow: ["candidate", "target", "merged_chars"],
  // Final-review B2: a SUPERSEDE/UPDATE across ask ↔ research (the new row takes the target's scope). Verdict + id only.
  lesson_cross_scope: ["verdict", "target_id"],
  lesson_theme_unknown: ["lesson_id"],
  // Memory A1 §6: a lesson change started a fresh omp session for a chat (reason + chat id only).
  planner_session_reset: ["reason"],
  // Final-review ruling A4: repeated failed resets now serve the resumed session (chat id + failure count only).
  planner_session_reset_degraded: ["chat_id", "failures"],
  // Phase M B2: one summary per executed episodic fast-path distill pass (run-less).
  episodic_distill_pass: ["facts_added", "superseded", "dropped", "turns_read"],
  // Phase M B4: one summary per daily episodic consolidate tick that did work (run-less).
  episodic_consolidate_tick: ["facts_decayed", "pruned_ids", "clusters_merged", "promoted_ids"],
  // Phase W (ADR 0020): one event per wiki page save (add/refine/unchanged); confidence
  // is null on an UNVERIFIED save; superseded_id rides as optional metadata on refine.
  wiki_page_saved: ["verb", "id", "topic_slug", "source_count", "confidence", "contradiction_count"],
  // Phase W W2: the daily wiki reuse-value decay+prune pass — one summary per executed tick.
  wiki_decay_tick: ["pages_decayed", "pruned_ids"],
  // Backlog #3 (ADR 0021): the periodic WAL-safe VACUUM INTO snapshot — one event per
  // landed snapshot; a failed attempt records the reason and the latch stays put (retry).
  db_backup_completed: ["path", "bytes", "kept_count", "duration_ms"],
  db_backup_failed: ["reason"],
  // Money-Work P2 (spec 2026-07-18): bounty intake + durable project state. Counts and
  // deterministic identifiers ONLY — never venue-derived free text (titles/labels stay
  // out of the ledger; the sanitized table lives in the turn transcript, not here).
  bounty_scan_completed: ["venue_count", "candidates", "scam_suspects", "new_sightings"],
  // Idea Radar R1 (spec 2026-07-24): one summary per non-dry tick that actually ran —
  // visibility over parsimony (once/day). Source keys + counts ONLY — card text stays
  // in the ideas rows, never the ledger.
  idea_radar_tick: ["sources_ok", "sources_failed", "cards_new", "cards_updated", "cards_archived"],
  // Idea Radar R2 (spec 2026-07-25 §4): ONE event per weekly panel tick covering ALL
  // outcomes — result ∈ ok|skipped|aborted; skip/abort paths zero the counts and set the
  // optional `reason` (thin_board|quorum). Counts + ids only, zero prose — card text and
  // judge rationales live in the ideas/radar_shortlists rows, never the ledger.
  idea_panel_tick: [
    "result",
    "judges_ok",
    "judges_failed",
    "chair_used",
    "cards_scored",
    "shortlist_ids",
    "week_key",
    "brief_written",
    // model ids per seat (spec 2026-11-02 §2), code-owned catalog strings
    "judge_models"
  ],
  // Historical (ADR 0035): the weekly skill re-verify tick is gone; this kind stays so old ledger rows still read.
  // One summary per tick, counts only, no skill text.
  skill_reverify_tick: ["checked", "passed", "flagged"],
  project_created: ["project_id", "source_url"],
  project_state_changed: ["project_id", "from", "to"],
  // Introspection slice A (ADR 0024): ids + counts only — the incident detail lives in the
  // incidents row, not the ledger.
  incident_opened: ["incident_id", "kind", "subject"],
  incident_resolved: ["incident_id", "kind", "subject", "open_minutes"],
  // ADR 0025: Google API surface (gmail_read / google_api). Counts and deterministic
  // identifiers ONLY — never mail content or API response text.
  google_api_call_completed: ["service", "op", "count", "extracted_codes", "extracted_links"],
  // omp runtime (D10): a chain leg answered from a different model family than the wall expects.
  // Ids and names only.
  wall_collapse: ["request_key", "family", "provider", "model"],
  // Self-service memory correction (2026-10-02): ids, kind, action and counts ONLY — never fact, query or correction text.
  memory_corrected: ["action", "kind", "old_ids", "count"],
  // Memory A1 (2026-10-02): a lesson the omp prompt could not fit. Ids and counts only.
  lesson_dropped: ["lesson_id", "chars", "cap"],
  // Final-review B5: the omp prompt was built with no lessons because the lesson read threw (a fixed code, never the message).
  lesson_render_failed: ["reason"],
  // Memory A1 §4: a fact whose evidence failed (reason + chat id only, never the fact).
  evidence_rejected: ["reason"],
  // Final-review C3: the daily tick's embedding backfill (counts only).
  embedding_backfill: ["facts_embedded", "pages_embedded", "failed"],
  // Memory A1 §8: one row per migration step (ids only).
  memory_migration: ["step", "old_ids", "new_ids"],
  // Jev System One, lane 1 (ADR 0029 §5.8). Enums, numbers and ids only — NEVER message text or provider detail.
  // `triage` is the per-turn denominator: written once per eligible Telegram turn after the outcome is known, in the same
  // transaction as the turn's jev_verdicts row (spec §6); a skipped call carries nulls for the answer numbers and a skip_reason.
  // `verdict` is the route reason; `category` / `route_lane` / `role` are what the tree routed; a turn that made the
  // cascade call adds `cascade_between` (two category enums, optional).
  triage: ["status", "category", "route_lane", "role", "verdict_id", "confidence", "top_prob", "margin", "lang", "decision", "verdict"],
  ack_nudged: ["approval_run_id"],
  lesson_saved: ["lesson_id", "change_id", "source"],
  // Memory write (spec 2026-10-15 §7): an explicit fact save. Ids and the store verb only, never the fact.
  fact_saved: ["fact_id", "verb", "change_id"],
  // Memory write (plan Rev 2 item 9): why a memory save wrote nothing — a closed reason and the caller (loop | lane), never text.
  memory_not_saved: ["reason", "source"],
  lesson_change_undone: ["change_id", "restored", "skipped"],
  // "Dig deeper" (stage B; formerly "Ask Houge anyway"): the override label; new_run_id is the re-submitted planner turn,
  // `lane` the corrected verdict's lane (null when the run had no verdict row).
  triage_override: ["run_id", "new_run_id", "change_id", "lane"],
  // Decision ladder stage 2a (spec §7.2): a rise of the turn's trust level (`level`: untrusted | hostile; `cause`:
  // wall_read | shell_netread | judge_timeout | injection_withheld | unjudged_outside | unjudged_local | judge_lost_outside |
  // carried_untrusted | carried_hostile | grow_read_untrusted), and the level a turn ended at, written at every end.
  turn_trust: ["level", "cause"],
  turn_trust_final: ["max_level"],
  // Jev decision tree, stage A (spec §4–§6). Ids, enums and numbers only — never message text, never omp's error text.
  // A routed turn stepped up a role at the retry boundary (written by the supervisor, Task 8).
  routed_escalation: ["from", "to", "kind"],
  // The daily tick's resolution of every role key (heads and candidate selectors), diffed for the change notice (Task 11).
  // `resolved_at` is the tick's instant (the 24 h latch; occurred_at is the real clock); `catalog_ok` false marks an outage,
  // which is never a diff baseline.
  model_roles_resolved: ["resolved_at", "catalog_ok", "roles"],
  // A role-catalog source failed or returned no parseable list (a fixed reason code; Task 7). An optional `source`
  // (omp | agy-cli, spec 2026-11-18 §3.3) names which; this list is required fields only, so `source` is not in it.
  model_catalog_unavailable: ["reason"],
  // Paco's /models set or reset: an append-only override row ("" pattern = reset; Task 7 writes, Task 11 validates).
  // An optional `via: "tap"` marks a tier-card tap (2026-11-03 §6.4); /models set omits it. This list is required fields only, so `via` is not in it.
  model_role_override: ["key", "pattern", "actor"],
  // A Telegram reply whose quoted message did not resolve to one stored turn (QuoteResolution reason; Task 10).
  quote_unresolved: ["reason"],
  // Resolved mode: a role that resolved empty ran on its static list instead (review fix F7; once per role per catalog read).
  model_roles_fallback: ["role"],
  // The contract probe's verdict per omp version (fixed outcome codes only, never omp's text).
  omp_contract_probe: ["version", "result", "checks"],
  // Spec 2026-11-02 §4.2: one probe before a tier adopts a model. Codes only (plan P17): purpose head|previous|tap,
  // result pass|model_missing|inconclusive, kind a closed failure code — never the model's reply or omp's text.
  model_probe: ["tier", "selector", "purpose", "result", "kind"],
  // The agy containment self-test verdict per agy version (version, ok; optional failed[] of closed check names, exercised boolean, model the calls ran; never agy text).
  agy_selftest: ["version", "ok"],
  improve_signal_skipped: ["signal", "code"],
  improve_tick: ["phase", "local_date"],
  // Historical (ADR 0035): the skill job is gone; old rows keep this kind.
  improvement_job: ["job_id", "from", "to", "attempt"],
  // Stage 4A standing approvals (ADR 0030 §8.3): ids, reasons and counts only; the command bytes never enter the ledger.
  standing_streak: ["standing_id", "run_id", "approval_id", "streak"],
  standing_sealing: ["standing_id", "run_id", "tool_call_id", "approval_id"],
  standing_sealed: ["standing_id", "run_id", "tool_call_id"],
  standing_granted: ["standing_id", "move_id"],
  standing_used: ["standing_id", "move_id", "run_id", "tool_call_id", "action_fingerprint"],
  standing_ended: ["standing_id", "reason"]
} as const satisfies Record<LedgerEventType, readonly string[]>;

export function createLedgerEvent(
  input: Omit<LedgerEvent, "event_id" | "occurred_at">
): LedgerEvent {
  return {
    ...input,
    event_id: `evt_${randomUUID()}`,
    occurred_at: new Date().toISOString()
  };
}

/** Closed codes of a `model_probe` event (plan P17): `ok` for a pass, else an `LlmErrorKind` value. Free text never enters the ledger. */
export const MODEL_PROBE_PURPOSES = ["head", "previous", "tap"] as const;
export const MODEL_PROBE_RESULTS = ["pass", "model_missing", "inconclusive"] as const;
export const MODEL_PROBE_KINDS = [
  "ok", "auth", "model_missing", "timeout", "spawn", "transport", "parse", "other", "quota", "model_refusal", "aborted",
  "wall_collapse", "shutdown", "rate_limited", "overloaded", "malformed_question", "containment"
] as const;

function modelProbeError(p: Record<string, unknown>): string | null {
  const closed: Array<[string, readonly string[]]> = [["purpose", MODEL_PROBE_PURPOSES], ["result", MODEL_PROBE_RESULTS], ["kind", MODEL_PROBE_KINDS]];
  for (const [field, allowed] of closed) {
    if (typeof p[field] !== "string" || !allowed.includes(p[field] as string)) return `model_probe ${field} is not a closed code`;
  }
  return null;
}

export function validateLedgerEvent(
  event: LedgerEvent
): { ok: true } | { ok: false; error: string } {
  for (const field of requiredPayloadFields[event.event_type]) {
    if (event.payload[field] === undefined) {
      return {
        ok: false,
        error: `${event.event_type} missing required payload field: ${field}`
      };
    }
  }

  if (event.event_type === "model_probe") {
    const error = modelProbeError(event.payload as Record<string, unknown>);
    if (error) return { ok: false, error };
  }

  return { ok: true };
}

export function appendLedgerEvent(db: LedgerDatabase, event: LedgerEvent): void {
  const validation = validateLedgerEvent(event);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  db.prepare(`
    INSERT INTO ledger_events (
      event_id,
      run_id,
      correlation_id,
      event_type,
      occurred_at,
      actor,
      sequence,
      payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.event_id,
    event.run_id ?? null,
    event.correlation_id,
    event.event_type,
    event.occurred_at,
    event.actor,
    event.sequence,
    JSON.stringify(event.payload)
  );
}

export function readLedgerEvents(db: LedgerDatabase, run_id?: string): LedgerEvent[] {
  const sql = run_id
    ? `
      SELECT event_id, run_id, correlation_id, event_type, occurred_at, actor, sequence, payload_json
      FROM ledger_events
      WHERE run_id = ?
      ORDER BY sequence ASC, occurred_at ASC, event_id ASC
    `
    : `
      SELECT event_id, run_id, correlation_id, event_type, occurred_at, actor, sequence, payload_json
      FROM ledger_events
      ORDER BY sequence ASC, occurred_at ASC, event_id ASC
    `;
  const rows = run_id
    ? db.prepare(sql).all<LedgerEventRow>(run_id)
    : db.prepare(sql).all<LedgerEventRow>();

  return rows.map(ledgerEventFromRow);
}

export function readLedgerEventsByCorrelation(db: LedgerDatabase, correlation_id: string): LedgerEvent[] {
  return db.prepare(`
    SELECT event_id, run_id, correlation_id, event_type, occurred_at, actor, sequence, payload_json
    FROM ledger_events
    WHERE correlation_id = ?
    ORDER BY sequence ASC, occurred_at ASC, event_id ASC
  `).all<LedgerEventRow>(correlation_id).map(ledgerEventFromRow);
}

/** 2b-ii §6.1 Watch: events of one type after `sinceIso` (run-less and run-bound alike), oldest first. */
export function readLedgerEventsByTypeSince(db: LedgerDatabase, event_type: LedgerEventType, sinceIso: string): LedgerEvent[] {
  return db.prepare(`
    SELECT event_id, run_id, correlation_id, event_type, occurred_at, actor, sequence, payload_json
    FROM ledger_events
    WHERE event_type = ? AND occurred_at > ?
    ORDER BY occurred_at ASC, sequence ASC, event_id ASC
  `).all<LedgerEventRow>(event_type, sinceIso).map(ledgerEventFromRow);
}

function ledgerEventFromRow(row: LedgerEventRow): LedgerEvent {
  const event: LedgerEvent = {
    event_id: row.event_id,
    correlation_id: row.correlation_id,
    event_type: row.event_type as LedgerEventType,
    occurred_at: row.occurred_at,
    actor: row.actor as LedgerActor,
    sequence: row.sequence,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>
  };
  if (row.run_id !== null) {
    event.run_id = row.run_id;
  }
  return event;
}

interface LedgerEventRow {
  event_id: string;
  run_id: string | null;
  correlation_id: string;
  event_type: string;
  occurred_at: string;
  actor: string;
  sequence: number;
  payload_json: string;
}
