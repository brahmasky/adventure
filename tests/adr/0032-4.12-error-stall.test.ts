import { describe, expect, it } from "vitest";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { ERROR_STALL_MS, RETRY_NOTE, retryPrompt } from "../../src/omp/planner-supervisor.js";

// ADR 0032 4.12 / 4.7: behaviour is proven in tests/omp/planner-supervisor-stall.test.ts; this pins the rule's constants.
describe("ADR 0032 4.12 — error stall", () => {
  it("the stall gives up well before the frame watchdog would fail the turn", () => {
    expect(ERROR_STALL_MS).toBe(20_000);
    expect(ERROR_STALL_MS).toBeLessThan(resolveOmpConfig({}).frameIdleMs);
  });

  it("4.7: a retry after a stall respawn re-sends every steered text; a plain retry is RETRY_NOTE alone", () => {
    expect(retryPrompt(undefined)).toBe(RETRY_NOTE);
    const p = retryPrompt(["one", "two"]);
    expect(p.startsWith(RETRY_NOTE)).toBe(true);
    expect(p).toContain("one"); expect(p).toContain("two");
  });
});
