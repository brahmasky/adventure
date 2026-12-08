import { beforeEach, describe, expect, it, vi } from "vitest";
import { seatChain } from "../../src/llm/registry.js";
import { mailJudgeDefault, resetMailJudgeWarningsForTests, resolveMailJudgeChain, resolveOmpConfig } from "../../src/omp/omp-config.js";
import { formatModelString, parseModelChain } from "../../src/omp/model-string.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";

// Spec 2026-11-25 §3.2 and ruling R1: the default is the live planner chain, then the reader role's agy Gemini legs (Gemini joins
// this seat with google-via-agy; Paco 2026-11-25); HOUGE_MAIL_JUDGE_CHAIN overrides it; a bad value never throws (plan C2).
const PLANNER = parseModelChain("anthropic/claude-opus-5-5:medium,kimi-code/k3:low");
const fmt = (c: readonly { provider: string; model: string; effort?: string }[]) => c.map((m) => formatModelString(m as never));

describe("the mail_judge seat chain", () => {
  beforeEach(() => resetMailJudgeWarningsForTests());
  it("defaults to the live planner chain then the reader's agy Gemini legs, Gemini last (spec 2026-11-25 §3.2; spec 2026-11-18 §3.4)", () => {
    const reader = parseModelChain("kimi-code/k3:low,openai-codex/gpt-6.1-sol:low,agy-cli/gemini-3.8-flash:low");
    expect(fmt(mailJudgeDefault({ ...staticRoleChains(), planner: PLANNER, reader }))).toEqual(["anthropic/claude-opus-5-5:medium", "kimi-code/k3:low", "agy-cli/gemini-3.8-flash:low"]);
    const s = staticRoleChains();
    expect(fmt(resolveOmpConfig({}, s).mailJudge)).toEqual([...fmt(s.planner), ...fmt(s.reader.filter((m) => m.provider === "agy-cli"))]);
    expect(resolveOmpConfig({}, s).mailJudge.at(-1)!.provider).toBe("agy-cli");
  });
  it("follows the live chains it is handed, not the static ones (R1)", () => {
    const live = parseModelChain("kimi-code/k3:low");
    expect(fmt(resolveOmpConfig({}, { ...staticRoleChains(), planner: live, reader: live }).mailJudge)).toEqual(["kimi-code/k3:low"]);
  });
  it("the same malformed value warns once, however often the config is rebuilt", () => {
    const warn = vi.fn();
    resolveMailJudgeChain({ HOUGE_MAIL_JUDGE_CHAIN: "not a model" }, PLANNER, warn);
    resolveMailJudgeChain({ HOUGE_MAIL_JUDGE_CHAIN: "not a model" }, PLANNER, warn);
    expect(warn).toHaveBeenCalledTimes(1);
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
