/**
 * Rule: ADR 0032 role invariants (spec 2026-11-18 §5): who may serve which role. A wrong list routes a planner turn to
 * agy (no tool wall there), a chat turn to Codex (the self-write writer), or leaves a role with only Kimi when it exits.
 * Changing this rule changes this test in the same commit.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_ROLES, JUDGE_SEATS, PLANNER_ROLES, ROLE_LEGS, ROLE_NAMES, STATIC_ROLE_LISTS, roleSelectors, type RoleName
} from "../../src/omp/model-roles.js";
import { parseModelString } from "../../src/omp/model-string.js";
import { tierDef } from "../../src/omp/model-tiers.js";

const providerOf = (role: RoleName) => ROLE_LEGS[role].map((l) => tierDef(l.tier).provider);
/** Every selector a role can run, resolved legs (seed heads) and the static list. */
function allSelectors(role: RoleName): Array<{ provider: string }> {
  const seats = role === "judges" ? Array.from({ length: JUDGE_SEATS }, (_, s) => s) : [undefined];
  return [...seats.flatMap((s) => roleSelectors(role, s, "resolved")), ...STATIC_ROLE_LISTS[role].map(parseModelString)];
}

describe("ADR 0032 role invariants", () => {
  // Paco 2026-10-07: Kimi is not renewed next year; a multi-leg role with only k3 empties the day the catalog drops it.
  it("every multi-leg role keeps a non-Kimi leg", () => {
    const multi = ROLE_NAMES.filter((r) => ROLE_LEGS[r].length > 1);
    expect(multi.length).toBeGreaterThan(5);
    for (const role of multi) expect(providerOf(role).some((p) => p !== "kimi-code"), role).toBe(true);
  });

  // The grow review audits a Claude-written diff; a Claude reviewer there is the author reviewing itself.
  it("grow_review has no Claude leg, in legs or in the static list", () => {
    expect(providerOf("grow_review")).not.toContain("anthropic");
    expect(allSelectors("grow_review").map((m) => m.provider)).not.toContain("anthropic");
  });

  // Codex is the self-write writer: no chat seat is ever routed to it.
  it("no chat role has an openai-codex leg", () => {
    for (const role of CHAT_ROLES) {
      expect(allSelectors(role).map((m) => m.provider), role).not.toContain("openai-codex");
      expect(providerOf(role), `${role} tiers`).not.toContain("openai-codex"); // a null-seed tier yields no selector above
    }
  });

  // agy runs outside omp's tool wall (a text-only agent, a latch on breach): a planner turn never goes there.
  it("no planner role has an agy-cli leg, in legs or in the static list", () => {
    expect([...PLANNER_ROLES].sort()).toEqual(["default", "fast", "thinking"]);
    for (const role of PLANNER_ROLES) {
      expect(allSelectors(role).map((m) => m.provider), role).not.toContain("agy-cli");
      expect(providerOf(role), `${role} tiers`).not.toContain("agy-cli"); // gemini-pro's seed is null: no selector above
    }
  });

  // agy is the costliest-to-contain leg and the last resort: behind every cross-family (Kimi / Claude / GPT) leg.
  it("agy-cli is last among a role's legs, so it runs only when every cross-family leg before it failed", () => {
    const withAgy = ROLE_NAMES.filter((r) => providerOf(r).includes("agy-cli"));
    expect(withAgy.sort()).toEqual(["grow_review", "judges", "reader", "tiny", "vision"]); // not vacuous: these roles have agy
    for (const role of withAgy) {
      const ps = providerOf(role);
      expect(ps.lastIndexOf("agy-cli"), role).toBe(ps.length - 1);
      expect(ps.filter((p) => p !== "agy-cli").length, role).toBeGreaterThan(0);
    }
    for (const role of ROLE_NAMES) {
      const ps = STATIC_ROLE_LISTS[role].map((s) => parseModelString(s).provider);
      if (ps.includes("agy-cli")) expect(ps.indexOf("agy-cli"), `static ${role}`).toBe(ps.length - 1);
    }
  });
});
