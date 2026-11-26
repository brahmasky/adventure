import { describe, expect, it } from "vitest";
import { legVerdict } from "../../scripts/mail-judge-gate-lib.mjs";

// Final review (codex 2, Fable 4): the live gate must not pass on a silently degraded chain. Line 1 reads the per-leg llm_attempt
// outcomes of its own calls: the chain's first leg answering none of them is a FAIL (the head model is silently down and a fallback
// carried the replay), unless that leg's provider is visibly down (an auth or quota error), which is INCONCLUSIVE and says so.
const ok = (leg: number, provider = "anthropic") => ({ leg_index: leg, provider, outcome: "ok" });
const err = (leg: number, error_kind: string, provider = "anthropic") => ({ leg_index: leg, provider, outcome: "error", error_kind });

describe("legVerdict", () => {
  it("the first leg answered: no verdict of its own, and a per-leg count line", () => {
    const v = legVerdict([ok(0), ok(0), err(0, "invalid_output"), ok(1, "kimi-code")]);
    expect(v.status).toBeNull();
    expect(v.line).toBe("legs: 0 anthropic ok 2 invalid_output 1 · 1 kimi-code ok 1");
  });
  it("the first leg answered none while a later leg carried every mail: FAIL (silent degradation)", () => {
    const v = legVerdict([err(0, "invalid_output"), ok(1, "kimi-code"), err(0, "timeout"), ok(1, "kimi-code")]);
    expect(v.status).toBe("FAIL");
    expect(v.why).toMatch(/first leg \(anthropic\) answered 0/);
  });
  it("the first leg's provider visibly down (auth or quota): INCONCLUSIVE, stated", () => {
    for (const kind of ["auth", "quota"]) {
      const v = legVerdict([err(0, kind), ok(1, "kimi-code")]);
      expect(v.status).toBe("INCONCLUSIVE");
      expect(v.why).toContain(kind);
    }
  });
  it("no attempt rows at all is a FAIL: the gate cannot show which leg answered", () => {
    expect(legVerdict([]).status).toBe("FAIL");
  });
});
