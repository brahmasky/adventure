import type { LlmUsage } from "../run/llm-usage.js";

/**
 * The audit chokepoint contract (spec 2026-09-04 §"Slice 2"; review 2026-09-06 B1).
 *
 * Every LLM leg attempt in Houge — `answerWithChain` legs and the spawn seats outside the chain —
 * is reported through ONE of these. It is a REQUIRED constructor parameter wherever an adapter or
 * seat is built: the opt-in per-provider usage hook it replaced (deleted 2026-09-06) is what
 * produced defect D4 (whole call paths recording nothing because nobody passed the hook). A
 * required parameter cannot be forgotten; the compiler enforces coverage, and
 * `tests/llm/audit-coverage.test.ts` scans the source so a bypass cannot land quietly.
 *
 * NON-NEGOTIABLE: an attempt carries counts and metadata ONLY — never prompt or response bodies.
 */

export type LlmAttemptOutcome = "ok" | "error" | "unavailable";

/**
 * Bounded classifier for a failed attempt. Never raw provider text — the ledger must not carry
 * bytes that could be untrusted. Derived from OUR OWN bounded provider strings, plus — for the
 * agy leg — a length-capped, whitespace-flattened excerpt of agy's own error text (see
 * `errorExcerpt` in `src/llm/providers/agy-cli.ts`): the excerpt is bounded so substring matching
 * stays safe, but it is not a closed enumeration.
 */
export type LlmErrorKind =
  | "auth" | "model_missing" | "timeout" | "spawn" | "transport" | "parse" | "other"
  | "quota" | "model_refusal" | "aborted" | "wall_collapse"
  /** The daemon's own stop cut the request: never a provider failure, so the llm_leg_failing sweep ignores it. */
  | "shutdown"
  // Jev (ADR 0029 §3.3): outages are told apart so each opens its own incident; 422 is a question bug, never retried.
  | "rate_limited" | "overloaded" | "malformed_question"
  // A leg answered, but its answer failed the caller's accept check (spec 2026-11-25 §3.2): the chain walks on.
  | "invalid_output"
  /** agy: the Google reader did something outside its fence (a tool call, a write, a widened setting); the leg is latched off. */
  | "containment";

/**
 * `unavailable` (review S1, codex #11) means the provider was NOT constructively callable: binary
 * absent, not authenticated, model retired, API key unset. Timeout, non-zero exit, over-cap and
 * parse failures are `error` — the provider was reachable and the request itself failed. Both
 * fall through the chain identically; the distinction is diagnostic, and it feeds the sweep.
 */
export interface LlmAttempt {
  provider: string;
  /** The call's purpose (`LlmCallRole`). The chain passes ""; the scoped sink fills it. */
  role: string;
  outcome: LlmAttemptOutcome;
  /** Required by convention when `outcome === "ok"` (review S2); the store sink warns if absent. */
  model?: string;
  latency_ms?: number;
  /** Present only on `ok`. `thinking_tokens` is informational — ALREADY inside `output_tokens`. */
  usage?: LlmUsage;
  error_kind?: LlmErrorKind;
  /** One id per chain invocation (review W3) so "agy failed, pi served" is reconstructable. */
  attempt_group?: string;
  /** 0-based position of this leg within the invocation. */
  leg_index?: number;
  /** omp: which stored OAuth credential served this request (profile-local integer id). */
  credential_id?: number;
  /** omp: time to first token, ms. */
  ttft_ms?: number;
  /** Model family (spec §8). Present on every omp row. */
  family?: import("../omp/model-string.js").ModelFamily;
  /** D10: true when this reader call ran on the planner's family. */
  family_collapse?: boolean;
  /** One per model request; durable dedupe key (spec §8 Audit). */
  request_key?: string;
  /** Jev tree spec §6: the `jev_verdicts` id on the FIRST attempt of a routed planner turn (the verdict → model call join). */
  routed_by?: string;
  /** Planner compose rows: the thinking level of the selector the attempt ran on, after the clamp (plan F15). */
  effort?: import("../omp/model-string.js").OmpEffort;
  /** agy: the number of the manage_task call the attempt hit (> 0 only); written to the row only when positive. */
  manage_task?: number;
}

export interface LlmAuditSink {
  /** Best-effort by contract: implementations swallow their own failures and log a warning. */
  record(attempt: LlmAttempt): void;
}

/**
 * Map one of our provider error strings (or an agy error excerpt, see above) to a bounded kind.
 * Classify at the LEG boundary, never on the chain's joined aggregate (codex #10) — the aggregate
 * destroys provider-specific cause. Order matters: the earlier match wins.
 */
export function classifyLlmError(message: string): LlmErrorKind {
  const m = message.toLowerCase();
  if (m.includes("enoent") || m.includes("spawn error") || m.includes("spawn failed")) return "spawn";
  if (m.includes("timed out") || m.includes("timeout")) return "timeout";
  if (m.includes("invalid model selection")) return "model_missing";
  if (
    m.includes("not authenticated") ||
    m.includes("not logged in") ||
    m.includes("log in") ||
    m.includes("api key") ||
    m.includes("api_key") ||
    m.includes("unauthenticated") ||
    m.includes("sign in")
  ) {
    return "auth";
  }
  if (
    m.includes("no json envelope") ||
    m.includes("produced no answer") ||
    m.includes("exceeded") ||
    m.includes("missing message content")
  ) {
    return "parse";
  }
  if (m.includes("http ") || m.includes("fetch failed") || m.includes("request failed") || m.includes("network")) {
    return "transport";
  }
  return "other";
}
