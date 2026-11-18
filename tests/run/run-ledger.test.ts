import { describe, expect, it } from "vitest";
import { createLedgerEvent, validateLedgerEvent } from "../../src/run/run-ledger.js";
import { RunStore } from "../../src/run/run-store.js";

describe("Run Ledger events", () => {
  it("creates event envelopes with correlation ids", () => {
    const event = createLedgerEvent({
      run_id: "run_1",
      correlation_id: "cli_1",
      event_type: "run_created",
      actor: "gateway",
      sequence: 1,
      payload: {
        source: "cli",
        idempotency_key: "cli:1",
        program: "research-brief",
        goal_hash: "abc",
        requester: { kind: "user", id: "paco" }
      }
    });

    expect(event.event_id).toMatch(/^evt_/);
    expect(validateLedgerEvent(event).ok).toBe(true);
  });

  it("validates an llm_call event with its required token-count fields", () => {
    const event = createLedgerEvent({
      run_id: "run_1",
      correlation_id: "run_1",
      event_type: "llm_call",
      actor: "capability_runner",
      sequence: 1,
      payload: {
        provider: "claude",
        model: "sonnet",
        role: "reviewer",
        input_tokens: 5,
        output_tokens: 120,
        cached_input_tokens: 6000
      }
    });
    expect(validateLedgerEvent(event).ok).toBe(true);
  });

  it("rejects an llm_call event missing a required token field", () => {
    const event = createLedgerEvent({
      run_id: "run_1",
      correlation_id: "run_1",
      event_type: "llm_call",
      actor: "capability_runner",
      sequence: 1,
      payload: { provider: "claude", model: "sonnet", role: "reviewer", input_tokens: 5 }
    });
    expect(validateLedgerEvent(event)).toEqual({
      ok: false,
      error: "llm_call missing required payload field: output_tokens"
    });
  });

  it("validates an episodic_consolidate_tick event with its required count fields (Phase M B4)", () => {
    const event = createLedgerEvent({
      correlation_id: "episodic-consolidate",
      event_type: "episodic_consolidate_tick",
      actor: "system",
      sequence: 1,
      payload: { facts_decayed: 3, pruned_ids: [7], clusters_merged: 1, promoted_ids: [2, 5] }
    });
    expect(validateLedgerEvent(event).ok).toBe(true);
  });

  it("rejects an episodic_consolidate_tick event missing a required count field", () => {
    const event = createLedgerEvent({
      correlation_id: "episodic-consolidate",
      event_type: "episodic_consolidate_tick",
      actor: "system",
      sequence: 1,
      payload: { facts_decayed: 3, pruned_ids: [], clusters_merged: 0 }
    });
    expect(validateLedgerEvent(event)).toEqual({
      ok: false,
      error: "episodic_consolidate_tick missing required payload field: promoted_ids"
    });
  });

  it("rejects missing required payload fields", () => {
    const event = createLedgerEvent({
      run_id: "run_1",
      correlation_id: "cli_1",
      event_type: "policy_decision",
      actor: "capability_runner",
      sequence: 2,
      payload: { decision: "allow" }
    });

    expect(validateLedgerEvent(event)).toEqual({
      ok: false,
      error: "policy_decision missing required payload field: tool_call_id"
    });
  });

  if (false) {
    // @ts-expect-error ledger event envelopes require correlation ids.
    createLedgerEvent({
      run_id: "run_1",
      event_type: "run_created",
      actor: "gateway",
      sequence: 1,
      payload: {
        source: "cli",
        idempotency_key: "cli:1",
        program: "research-brief",
        goal_hash: "abc",
        requester: { kind: "user", id: "paco" }
      }
    });
  }

  it("persists validated events in append-only order", () => {
    const store = RunStore.openInMemory();
    try {
      const first = createLedgerEvent({
        run_id: "run_1",
        correlation_id: "cli_1",
        event_type: "run_created",
        actor: "gateway",
        sequence: 1,
        payload: {
          source: "cli",
          idempotency_key: "cli:1",
          program: "research-brief",
          goal_hash: "abc",
          requester: { kind: "user", id: "paco" }
        }
      });
      const second = createLedgerEvent({
        run_id: "run_1",
        correlation_id: "cli_1",
        event_type: "report_written",
        actor: "core",
        sequence: 2,
        payload: {
          report_ref: "runs/run_1/report.md",
          report_hash: "hash",
          partial: false
        }
      });

      store.appendLedgerEvent(first);
      store.appendLedgerEvent(second);

      expect(store.getLedgerEvents("run_1").map((event) => event.event_type)).toEqual([
        "run_created",
        "report_written"
      ]);
    } finally {
      store.close();
    }
  });

  it("rejects invalid events before ledger persistence", () => {
    const store = RunStore.openInMemory();
    try {
      const event = createLedgerEvent({
        run_id: "run_1",
        correlation_id: "cli_1",
        event_type: "policy_decision",
        actor: "capability_runner",
        sequence: 1,
        payload: { decision: "allow" }
      });

      expect(() => store.appendLedgerEvent(event)).toThrow(
        "policy_decision missing required payload field: tool_call_id"
      );
      expect(store.getLedgerEvents("run_1")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("validates an llm_attempt event: provider/role/outcome required, tokens optional", () => {
    const ok = createLedgerEvent({
      correlation_id: "tick:episodic_distill",
      event_type: "llm_attempt",
      actor: "capability_runner",
      sequence: 1,
      payload: { provider: "agy-cli", role: "distill", outcome: "unavailable", error_kind: "model_missing", latency_ms: 12 }
    });
    expect(validateLedgerEvent(ok)).toEqual({ ok: true });

    const missing = createLedgerEvent({
      correlation_id: "tick:episodic_distill",
      event_type: "llm_attempt",
      actor: "capability_runner",
      sequence: 2,
      payload: { provider: "agy-cli", role: "distill" }
    });
    expect(validateLedgerEvent(missing).ok).toBe(false);
  });

  it("ADR 0029 events require their enum/number fields and accept null for a skipped triage (never text)", () => {
    const ok = validateLedgerEvent(createLedgerEvent({ correlation_id: "r", event_type: "triage", actor: "core", sequence: 1,
      payload: { status: "skipped", category: null, route_lane: "planner", role: "default", verdict_id: "jv_x", confidence: null, top_prob: null, margin: null,
        lang: "zh", decision: "fallback", verdict: "jev_skipped", skip_reason: "no_key" } }));
    expect(ok.ok).toBe(true);
    // the tree's denominator row must name its verdict: the §9 join reads it
    const noVerdict = validateLedgerEvent(createLedgerEvent({ correlation_id: "r", event_type: "triage", actor: "core", sequence: 2,
      payload: { status: "skipped", category: null, route_lane: "planner", role: "default", confidence: null, top_prob: null, margin: null, lang: "zh",
        decision: "fallback", verdict: "jev_skipped" } }));
    expect(noVerdict.ok).toBe(false);
    const missing = validateLedgerEvent(createLedgerEvent({ correlation_id: "r", event_type: "lesson_saved", actor: "core", sequence: 3, payload: { lesson_id: 51 } }));
    expect(missing.ok).toBe(false);
  });

  // Stage A ledger types (spec §4–§6): ids, enums and numbers only. A missing field must fail the write, or a later
  // reader (the change notice, the sweep) silently miscounts.
  it("stage A events require their fields", () => {
    type StageA = "routed_escalation" | "model_roles_resolved" | "model_catalog_unavailable" | "model_role_override" | "quote_unresolved"
      | "model_roles_fallback";
    const ev = (event_type: StageA, payload: Record<string, unknown>) =>
      validateLedgerEvent(createLedgerEvent({ correlation_id: "r", event_type, actor: "core", sequence: 1, payload }));
    expect(ev("routed_escalation", { from: "fast", to: "default", kind: "quota" }).ok).toBe(true);
    expect(ev("routed_escalation", { from: "fast", to: "default" }).ok).toBe(false);
    expect(ev("model_roles_resolved", { resolved_at: "2026-10-07T00:00:00.000Z", catalog_ok: true, roles: [] }).ok).toBe(true);
    // the tick's 24 h latch reads resolved_at, and an outage row must say so, or it becomes the diff baseline
    expect(ev("model_roles_resolved", { roles: [] }).ok).toBe(false);
    expect(ev("model_catalog_unavailable", { reason: "read_failed" }).ok).toBe(true);
    expect(ev("model_catalog_unavailable", { reason: "read_failed", source: "agy-cli" }).ok).toBe(true); // which source failed (spec 2026-11-18 §3.3)
    expect(ev("model_catalog_unavailable", {}).ok).toBe(false);
    expect(ev("model_role_override", { key: "thinking", pattern: "opus", actor: "paco" }).ok).toBe(true);
    expect(ev("model_role_override", { key: "thinking", pattern: "opus" }).ok).toBe(false);
    expect(ev("quote_unresolved", { reason: "no_mapping" }).ok).toBe(true);
    expect(ev("quote_unresolved", {}).ok).toBe(false);
    expect(ev("model_roles_fallback", { role: "default" }).ok).toBe(true);
    expect(ev("model_roles_fallback", {}).ok).toBe(false);
  });
});

describe("triage_override.lane (stage B §6)", () => {
  // The per-lane tap count reads this field; null must stay legal, or a tap on a card from before Jev (no verdict row) would
  // throw inside the admission and Paco's re-ask would be lost.
  const ev = (payload: Record<string, unknown>) => createLedgerEvent({ correlation_id: "memory", event_type: "triage_override", actor: "system", sequence: 1, payload });
  it("is required, and null is allowed", () => {
    expect(validateLedgerEvent(ev({ run_id: "a", new_run_id: "b", change_id: null, lane: null }))).toEqual({ ok: true });
    expect(validateLedgerEvent(ev({ run_id: "a", new_run_id: "b", change_id: null, lane: "answer" }))).toEqual({ ok: true });
    expect(validateLedgerEvent(ev({ run_id: "a", new_run_id: "b", change_id: null }))).toEqual({ ok: false, error: "triage_override missing required payload field: lane" });
  });
  // loop_started.applied_artifacts is free-form; the lane catch-up ids must ride in it without tripping validation.
  it("loop_started accepts catch_up_run_ids inside applied_artifacts", () => {
    const e = createLedgerEvent({ correlation_id: "c", event_type: "loop_started", actor: "system", sequence: 1,
      payload: { manifest: "m", hint: "h", applied_artifacts: { catch_up_run_ids: ["run_1"] } } });
    expect(validateLedgerEvent(e)).toEqual({ ok: true });
  });
});
