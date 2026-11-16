import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_STALL_MS, RETRY_NOTE } from "../../src/omp/planner-supervisor.js";
import type { OmpFrame } from "../../src/omp/omp-frames.js";
import { createQueuedTurnRun } from "../helpers/runs.js";
import { setSharedOmpVersionCacheForTest } from "../../src/omp/omp-version-cache.js";
import { cleanups, fakeSession, FAKE_CLOCK, harness, req, untilState, type Fake } from "../helpers/supervisor-harness.js";

afterEach(async () => { setSharedOmpVersionCacheForTest(null); for (const c of cleanups.splice(0)) await c(); });

/**
 * omp 18.19 (live 2026-11-14/15): a 429 with a ~29000 s retry-after wedges omp's agent_end maintenance in its quota
 * bookkeeping. The errored message_end and its turn_end arrive, then nothing: the public agent_end never comes. Before
 * this fix the turn sat until frame_idle (180 s) and failed without trying the next model, so Paco's questions and the
 * scheduled reports failed for the whole quota window. The supervisor must give up on the wedged child, respawn it (the
 * transcript resumes from disk) and run the ordinary turn.retry walk to the next model.
 */
function wedgedOnFirst(kind = "429 usage limit reached", after?: (e: (f: OmpFrame) => void, s: Fake) => void): Fake {
  let calls = 0;
  const session: Fake = fakeSession({ onPrompt: (_t, e) => {
    e({ type: "turn_start" });
    if (calls++ === 0) {
      session.assistant("", { stopReason: "error", errorMessage: kind });
      e({ type: "turn_end" }); // the real tail (pi-agent-core agent-loop): turn_end follows, then omp's maintenance hangs
      after?.(e, session);
      return;
    }
    session.assistant("from 4.6");
    e({ type: "agent_end" });
  } });
  return session;
}

async function advance(ms: number): Promise<void> { await vi.advanceTimersByTimeAsync(ms); }

/** Fake time moves only when the test moves it: step it (yielding to the real bridge socket) until the run has an outcome. */
async function untilOutcome(outcome: { done: unknown[]; failed: unknown[] }): Promise<void> {
  const end = performance.now() + 8_000;
  while (outcome.done.length + outcome.failed.length === 0 && performance.now() < end) { await advance(10); await new Promise((r) => setImmediate(r)); }
}

describe("PlannerSupervisor — a child wedged after a quota error (omp agent_end maintenance hang)", () => {
  it("respawns the wedged child after ERROR_STALL_MS and answers from the next model, well before frame_idle", async () => {
    const session = wedgedOnFirst();
    const { store, sup, outcome } = harness(session); const run_id = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(run_id)); await untilState(sup, "RUNNING"); await advance(10);
      await advance(ERROR_STALL_MS - 100);
      expect(session.options).toHaveLength(1); // not before the stall window: omp may still be deciding its own retry
      await advance(200);
      await untilOutcome(outcome);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(session.options).toHaveLength(2); // the wedged child was replaced, not prompted again
    expect(session.options[1]!.sessionDir).toBe(session.options[0]!.sessionDir); // the new child resumes the same transcript
    expect(session.prompts).toEqual(["hi", RETRY_NOTE]); // the resumed transcript holds the question: continue it
    expect(session.models.at(-1)).toBe("google-antigravity/claude-opus-4-6"); // the quota-failed leg is skipped
    expect(outcome.failed).toEqual([]);
    expect(outcome.done[0]).toMatchObject({ run_id, text: "from 4.6" });
    expect(outcome.incidents).toContainEqual(expect.objectContaining({ k: "planner_error_stall" }));
    const kinds = store.getLedgerEvents(run_id).filter((e) => e.event_type === "llm_attempt").map((e) => (e.payload as { error_kind?: string }).error_kind);
    expect(kinds).toEqual(["quota", undefined]);
  });

  it("omp's own retry (auto_retry_start) disarms the stall: no respawn while omp backs off past the window", async () => {
    let calls = 0;
    const session: Fake = fakeSession({ onPrompt: (_t, e) => {
      calls++;
      e({ type: "turn_start" });
      session.assistant("", { stopReason: "error", errorMessage: "429 rate limit" });
      e({ type: "turn_end" });
      e({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 45_000, errorMessage: "429" } as OmpFrame);
      setTimeout(() => { e({ type: "turn_start" }); session.assistant("after backoff"); e({ type: "agent_end" }); }, 45_000);
    } });
    const { store, sup, outcome } = harness(session); const run_id = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(run_id)); await untilState(sup, "RUNNING"); await advance(10);
      await advance(46_000);
      await untilOutcome(outcome);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(calls).toBe(1);
    expect(session.options).toHaveLength(1);
    expect(outcome.done[0]).toMatchObject({ run_id, text: "after backoff" });
  });

  it("a transport error is omp's to retry: silence after it is left to frame_idle, never a respawn", async () => {
    const session = wedgedOnFirst("fetch failed: socket hang up");
    const { store, sup, outcome } = harness(session, { HOUGE_OMP_FRAME_IDLE_MS: String(ERROR_STALL_MS * 3) }); const run_id = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(run_id)); await untilState(sup, "RUNNING"); await advance(10);
      await advance(ERROR_STALL_MS * 2);
      expect(session.options).toHaveLength(1);
      expect(outcome.failed).toEqual([]);
      await advance(ERROR_STALL_MS * 2);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(session.options).toHaveLength(1);
    expect(outcome.failed[0]).toMatchObject({ error_type: "frame_idle" });
  });

  it("the retried leg on the respawned child is watched: a silent new child still ends frame_idle", async () => {
    let calls = 0;
    const session: Fake = fakeSession({ onPrompt: (_t, e) => {
      e({ type: "turn_start" });
      if (calls++ === 0) { session.assistant("", { stopReason: "error", errorMessage: "429 usage limit reached" }); e({ type: "turn_end" }); }
      // the second child takes the prompt and then says nothing at all
    } });
    const { store, sup, outcome } = harness(session, { HOUGE_OMP_FRAME_IDLE_MS: String(ERROR_STALL_MS * 3) }); const run_id = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(run_id)); await untilState(sup, "RUNNING"); await advance(10);
      await advance(ERROR_STALL_MS + 100);
      await untilState(sup, "RUNNING"); // the retried leg runs on the new child (st RUNNING, watchdog armed)
      expect(session.options).toHaveLength(2);
      await advance(ERROR_STALL_MS * 3 + 100);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(outcome.failed[0]).toMatchObject({ run_id, error_type: "frame_idle" });
  });

  it("the retried leg is bound to the new child: its crash fails the turn planner_exit", async () => {
    let calls = 0;
    const session: Fake = fakeSession({ onPrompt: (_t, e) => {
      e({ type: "turn_start" });
      if (calls++ === 0) { session.assistant("", { stopReason: "error", errorMessage: "429 usage limit reached" }); e({ type: "turn_end" }); return; }
      setTimeout(() => session.exit(1), 50);
    } });
    const { store, sup, outcome } = harness(session); const run_id = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(run_id)); await untilState(sup, "RUNNING"); await advance(10);
      await advance(ERROR_STALL_MS + 100);
      await untilState(sup, "RUNNING");
      await advance(200);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(outcome.failed[0]).toMatchObject({ run_id, error_type: "planner_exit" });
  });

  it("a message steered into the wedged child is carried into the retry, never lost with the child", async () => {
    const session = wedgedOnFirst();
    const { store, sup, outcome } = harness(session); const a = createQueuedTurnRun(store); const b = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(a, "first question")); await untilState(sup, "RUNNING"); await advance(10);
      await advance(5_000);
      sup.submit(req(b, "and also this")); await advance(10); // inside the stall window: the turn is still live, so it steers
      expect(session.steers).toEqual(["and also this"]);
      await advance(ERROR_STALL_MS - 5_000 + 100); // just past the stall; then small steps so the respawn's I/O keeps up
      await untilOutcome(outcome);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(session.options).toHaveLength(2);
    expect(session.prompts[1]).toContain(RETRY_NOTE);
    expect(session.prompts[1]).toContain("and also this"); // the stopped child took the steer with it: the retry re-sends it
    expect(outcome.done.map((d) => (d as { run_id: string }).run_id).sort()).toEqual([a, b].sort());
  });

  it("a steer survives a second stall: every respawn re-sends it", async () => {
    let calls = 0;
    const session: Fake = fakeSession({ onPrompt: (_t, e) => {
      e({ type: "turn_start" });
      if (calls++ < 2) { session.assistant("", { stopReason: "error", errorMessage: "429 usage limit reached" }); e({ type: "turn_end" }); return; }
      session.assistant("answered both"); e({ type: "agent_end" });
    } });
    const { store, sup, outcome } = harness(session); const a = createQueuedTurnRun(store); const b = createQueuedTurnRun(store);
    vi.useFakeTimers(FAKE_CLOCK);
    try {
      sup.submit(req(a, "first question")); await untilState(sup, "RUNNING"); await advance(10);
      await advance(5_000);
      sup.submit(req(b, "and also this")); await advance(10);
      await advance(ERROR_STALL_MS - 5_000 + 100);
      await untilState(sup, "RUNNING"); await advance(10); // the first retry is out on child 2, which wedges too
      expect(session.options).toHaveLength(2);
      await advance(ERROR_STALL_MS - 100);
      await untilOutcome(outcome);
    } finally { vi.useRealTimers(); }
    await sup.whenIdle();
    expect(session.options).toHaveLength(3);
    expect(session.prompts[2]).toContain("and also this");
    expect(outcome.done.map((d) => (d as { run_id: string }).run_id).sort()).toEqual([a, b].sort());
  });
});
