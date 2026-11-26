import { describe, expect, it, vi } from "vitest";
import { seatChain } from "../../src/llm/registry.js";
import { resolveMailJudgeChain, resolveOmpConfig } from "../../src/omp/omp-config.js";
import { formatModelString, parseModelChain } from "../../src/omp/model-string.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";

// Spec 2026-11-25 §3.2 and ruling R1: the default is the live planner chain exactly (its google-antigravity Opus leg included: Paco
// accepted Google in the chain); HOUGE_MAIL_JUDGE_CHAIN overrides it; a bad value never throws (plan C2).
const PLANNER = parseModelChain("anthropic/claude-opus-5-5:medium,google-antigravity/claude-opus-5-5:medium,kimi-code/k3:low");
const fmt = (c: readonly { provider: string; model: string; effort?: string }[]) => c.map((m) => formatModelString(m as never));

describe("the mail_judge seat chain", () => {
  it("defaults to the planner chain exactly, google-antigravity leg included (R1)", () => {
    const all = ["anthropic/claude-opus-5-5:medium", "google-antigravity/claude-opus-5-5:medium", "kimi-code/k3:low"];
    expect(fmt(resolveMailJudgeChain({}, PLANNER))).toEqual(all);
    expect(fmt(resolveOmpConfig({}, staticRoleChains()).mailJudge)).toEqual(fmt(staticRoleChains().planner));
  });
  it("HOUGE_MAIL_JUDGE_CHAIN overrides it when every leg parses and is an allowed provider", () => {
    expect(fmt(resolveMailJudgeChain({ HOUGE_MAIL_JUDGE_CHAIN: "kimi-code/k3:low, anthropic/claude-opus-5-5" }, PLANNER))).toEqual(["kimi-code/k3:low", "anthropic/claude-opus-5-5"]);
  });
  it("a malformed value or a provider outside the allow-list is ignored with one warning, never a throw", () => {
    const warn = vi.fn();
    expect(fmt(resolveMailJudgeChain({ HOUGE_MAIL_JUDGE_CHAIN: "not a model" }, PLANNER, warn))).toEqual(fmt(PLANNER));
    expect(fmt(resolveMailJudgeChain({ HOUGE_MAIL_JUDGE_CHAIN: "openrouter/some-model" }, PLANNER, warn))).toEqual(fmt(PLANNER));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]![0])).toContain("HOUGE_MAIL_JUDGE_CHAIN");
  });
  it("seatChain routes the mail_judge role to cfg.mailJudge", () => {
    const cfg = resolveOmpConfig({ HOUGE_MAIL_JUDGE_CHAIN: "kimi-code/k3:low" }, staticRoleChains());
    expect(fmt(seatChain(cfg, "mail_judge"))).toEqual(["kimi-code/k3:low"]);
  });
});
