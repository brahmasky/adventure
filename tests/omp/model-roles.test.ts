import { describe, expect, it } from "vitest";
import {
  ALLOWED_PROVIDERS, CHAT_ROLES, clampEffort, isOverrideKey, matchOverride, overrideCandidates, resolveModelRolesMode, resolveRole, JUDGE_SEATS, ROLE_LEGS, ROLE_NAMES,
  roleSelectors, STATIC_ROLE_LISTS, staticRoleChains, STEP_UP, type ResolveInput, type RoleName
} from "../../src/omp/model-roles.js";
import { formatModelString, parseModelString, type ModelString } from "../../src/omp/model-string.js";
import { tierDef } from "../../src/omp/model-tiers.js";
import { AGY_FIXTURE_MODELS, fixtureCatalog, SEED_LISTS } from "../helpers/model-roles.js";

const NONE: ReadonlySet<string> = new Set();
const resolved = (i: Partial<ResolveInput> & Pick<ResolveInput, "role">): string[] =>
  resolveRole({ catalog: fixtureCatalog(), override: null, refused: NONE, mode: "resolved", ...i }).map(formatModelString);
const f = (l: ModelString[]) => l.map(formatModelString).join(",");

// Spec 2026-10-06 §4: every seat now runs on a role resolved from these lists. A wrong list or a wrong filter routes a
// chat turn to Codex or to a metered provider. Both are hard lines, so the tests pin the lists and each filter.
describe("role lists (code-owned, spec §4)", () => {
  it("every selector parses, sits on an allowed provider, and no chat role names Codex (Codex stays the self-write writer)", () => {
    // Why: a wrong selector routes a chat turn to Codex or a metered provider (hard lines); the seeded resolution is what runs.
    for (const { role, seat } of ROLE_NAMES.flatMap((r): Array<{ role: RoleName; seat?: number }> => (r === "judges" ? Array.from({ length: JUDGE_SEATS }, (_, seat) => ({ role: r, seat })) : [{ role: r }]))) {
      for (const m of roleSelectors(role, seat)) {
        expect(ALLOWED_PROVIDERS).toContain(m.provider);
        if (CHAT_ROLES.has(role)) expect(m.provider).not.toBe("openai-codex");
      }
    }
  });

  // Spec §4.3: HOUGE_MODEL_ROLES=static is the rollback switch, so it must be the pre-stage-A model path seat for seat.
  // Re-pinned at the loud-degradation ship (spec 2026-11-02 §4.3, D4-A) to the seeded tier heads, judge seat 2 empty; a list edit that
  // touches static fails here. Two residual differences of static are accepted and live in the supervisor, not in these
  // lists (plan Decision 1): the per-child refused set (Q9) and the removed respawn-on-planner[0] rule (Task 8).
  it("the re-pinned static chains, string for string (the rollback adds and drops no model)", () => {
    const c = staticRoleChains();
    expect(f(c.planner)).toBe("anthropic/claude-opus-5-5:medium,kimi-code/k3:low");
    expect(f(c.reader)).toBe("kimi-code/k3:low,openai-codex/gpt-6.1-sol:low,agy-cli/gemini-4-hydrogen:low");
    expect(f(c.media)).toBe("kimi-code/k3:low,agy-cli/gemini-4-hydrogen:low");
    expect(f(c.ticks)).toBe("kimi-code/k3:low,agy-cli/gemini-4-hydrogen:low");
    expect(f(c.judges)).toBe("kimi-code/k3,openai-codex/gpt-6.1-sol");
    expect(f(c.chair)).toBe("anthropic/claude-opus-5-5:low");
    expect(f(c.reviewer)).toBe("kimi-code/k3:high,anthropic/claude-opus-5-5:medium");
    expect(f(c.growReview)).toBe("kimi-code/k3:high,openai-codex/gpt-6.1-sol:high");
  });

  it("static Fast and Thinking are the Default list: the rollback routes every turn to today's planner chain", () => {
    expect(STATIC_ROLE_LISTS.fast).toEqual(STATIC_ROLE_LISTS.default);
    expect(STATIC_ROLE_LISTS.thinking).toEqual(STATIC_ROLE_LISTS.default);
  });

  it("static lists parse and stay on allowed providers, with no chat role on Codex", () => {
    for (const role of ROLE_NAMES) {
      for (const s of STATIC_ROLE_LISTS[role]) {
        const m = parseModelString(s);
        expect(ALLOWED_PROVIDERS).toContain(m.provider);
        if (CHAT_ROLES.has(role)) expect(m.provider).not.toBe("openai-codex");
      }
    }
  });

  it("Fast, Thinking and Tiny are the Decision 3 lists (Rev 4: no k3 on Fast; gemini-4-hydrogen behind k3 on Tiny)", () => {
    expect(resolved({ role: "fast" })).toEqual(SEED_LISTS.fast);
    expect(resolved({ role: "thinking" })).toEqual(SEED_LISTS.thinking); // the Antigravity 4-6 leg is gone with the tier model
    expect(resolved({ role: "tiny" })).toEqual(SEED_LISTS.tiny);
  });

  it("a catalog that lists none of a role's selectors empties it in resolved mode (RoleResolver falls back, Task 7)", () => {
    // chair is the one single-leg role left (vision gained a Kimi leg, 2026-11-12)
    expect(resolved({ role: "chair", catalog: fixtureCatalog().filter((m) => !(m.provider === "anthropic" && m.id === "claude-opus-5-5")) })).toEqual([]);
  });

  it("every list selector is in the fixture catalog, so resolved mode over it returns the lists unchanged", () => {
    for (const role of ROLE_NAMES.filter((r) => r !== "judges")) expect(resolved({ role })).toEqual(SEED_LISTS[role]);
    for (let seat = 0; seat < JUDGE_SEATS; seat++) expect(resolved({ role: "judges", seat })).toEqual(SEED_LISTS[`judges:${seat}`]);
  });
});

describe("resolveRole — spec §4 steps 1–4", () => {
  it("applies the provider allow-list before matching: a google/ or moonshot/ twin is never a candidate", () => {
    expect(matchOverride("gemini-4-hydrogen", "vision", fixtureCatalog()).map((m) => `${m.provider}/${m.id}`)).toEqual(["agy-cli/gemini-4-hydrogen"]);
    expect(resolved({ role: "vision", override: "gemini-4-hydrogen" })).toEqual(["agy-cli/gemini-4-hydrogen:low", "kimi-code/k3:low"]);
    // the Antigravity login is no longer an allowed provider: a Claude id under it is no candidate on any role
    expect(matchOverride("claude-opus-4-6", "thinking", fixtureCatalog())).toEqual([]);
    expect(matchOverride("kimi-k3", "tiny", fixtureCatalog())).toEqual([]); // moonshot is metered
  });

  it("never routes a chat seat to Codex, while Reader and the judges may use it", () => {
    expect(matchOverride("gpt-6.1", "default", fixtureCatalog())).toEqual([]);
    expect(resolved({ role: "default", override: "gpt-6.1" })).toEqual(SEED_LISTS.default);
    expect(matchOverride("gpt-6.1", "reader", fixtureCatalog()).map((m) => m.id)).toEqual(["gpt-6.1-sol"]);
  });

  // Google is reached only through agy, and agy never serves a planner role (spec 2026-11-18 §3.3): /models set fast gemini is refused.
  it("a gemini pattern matches agy-cli on Reader but nothing on a planner role", () => {
    expect(matchOverride("gemini", "fast", fixtureCatalog())).toEqual([]);
    expect(matchOverride("gemini", "thinking", fixtureCatalog())).toEqual([]);
    expect(matchOverride("gemini", "reader", fixtureCatalog()).map((m) => `${m.provider}/${m.id}`)).toEqual(["agy-cli/gemini-4-hydrogen", "agy-cli/gemini-3.1-pro"]);
    expect(resolved({ role: "default", override: "gemini" })).toEqual(SEED_LISTS.default);
  });

  it("puts the override first, then the catalogued list, duplicates dropped; the override takes the list's effort for that model", () => {
    // A model the role's legs do not name takes the role's first selector's effort.
    expect(resolved({ role: "thinking", override: "claude-3-haiku" })).toEqual([
      "anthropic/claude-3-haiku-20240307:high", "anthropic/claude-opus-5-5:high", "kimi-code/k3:high"
    ]);
    // A pattern matching only an allowed provider's model yields it (the Antigravity twin is filtered out), with the list's effort for it.
    expect(resolved({ role: "default", override: "opus-5-5" })).toEqual(["anthropic/claude-opus-5-5:medium", "kimi-code/k3:low"]);
    expect(resolved({ role: "vision", override: "GEMINI-3.1-PRO" })).toEqual(["agy-cli/gemini-3.1-pro:low", "kimi-code/k3:low", "agy-cli/gemini-4-hydrogen:low"]);
  });

  it("drops a listed selector the catalog no longer lists (a retired model), matching provider/id without the :effort", () => {
    const noOpus = fixtureCatalog().filter((m) => !(m.provider === "anthropic" && m.id === "claude-opus-5-5"));
    // The Anthropic leg's adopted head left the catalog and it has no previous: the leg drops (tier model, spec §4.1).
    expect(resolved({ role: "default", catalog: noOpus })).toEqual(["kimi-code/k3:low"]);
  });

  it("skips what the running child refused, in the list and in the override alike", () => {
    expect(resolved({ role: "default", refused: new Set(["anthropic/claude-opus-5-5"]) }))
      .toEqual(["kimi-code/k3:low"]);
    expect(resolved({ role: "thinking", override: "claude-3-haiku", refused: new Set(["anthropic/claude-3-haiku-20240307"]) })[0]).toBe("anthropic/claude-opus-5-5:high");
  });

  it("static mode is the static list in order: no catalog check, no override, the static list kept whole (§4.3)", () => {
    expect(resolved({ role: "fast", mode: "static", catalog: [], override: "opus" })).toEqual(STATIC_ROLE_LISTS.default);
    expect(resolved({ role: "reader", mode: "static" })).toEqual(STATIC_ROLE_LISTS.reader);
    expect(resolved({ role: "judges", seat: 1, mode: "static" })).toEqual(["openai-codex/gpt-6.1-sol"]);
    expect(resolved({ role: "default", mode: "static", refused: new Set(["anthropic/claude-opus-5-5"]) }))
      .toEqual(["kimi-code/k3:low"]); // the refused set applies in static too (Q9)
  });

  it("with no catalog in resolved mode, keeps the whole list and applies an override only as an exact list match (Decision 4)", () => {
    expect(resolved({ role: "default", catalog: null })).toEqual(SEED_LISTS.default);
    expect(resolved({ role: "default", catalog: null, override: "KIMI-CODE/k3" })).toEqual([
      "kimi-code/k3:low", "anthropic/claude-opus-5-5:medium"
    ]);
    expect(resolved({ role: "default", catalog: null, override: "opus" })).toEqual(SEED_LISTS.default);
  });

  it("resolves each judge seat from its own index; a seat override leads that seat only", () => {
    expect(resolved({ role: "judges", seat: 1 })).toEqual(["openai-codex/gpt-6.1-sol"]);
    expect(resolved({ role: "judges", seat: 1, override: "gemini-3.1-pro" })).toEqual(["agy-cli/gemini-3.1-pro", "openai-codex/gpt-6.1-sol"]);
    expect(roleSelectors("judges")).toEqual([]); // no seat, no selectors: the judges never form one fallback chain
  });
});

describe("clampEffort — Decision 2", () => {
  const cat = fixtureCatalog();
  const k3 = parseModelString("kimi-code/k3:low");

  it("fits the routed effort to the model's catalogued levels, ties rounding up", () => {
    expect(clampEffort(k3, "medium", cat, "resolved")).toEqual({ provider: "kimi-code", model: "k3", effort: "high" });
    expect(clampEffort(k3, "low", cat, "resolved").effort).toBe("low");
    expect(clampEffort(parseModelString("agy-cli/gemini-3.1-pro"), "medium", cat, "resolved").effort).toBe("high");
  });

  it("with no routed effort, clamps the selector's own effort, and keeps a selector with none effort-less", () => {
    expect(clampEffort(parseModelString("anthropic/claude-opus-5-5:medium"), null, cat, "resolved").effort).toBe("medium");
    expect(clampEffort(parseModelString("kimi-code/k3"), null, cat, "resolved")).toEqual({ provider: "kimi-code", model: "k3" }); // a judge seat
    expect(clampEffort(parseModelString("anthropic/claude-opus-5-5:medium"), "high", cat, "resolved").effort).toBe("high");
  });

  it("strips the effort of a model whose catalog thinking is null: no set_thinking_level", () => {
    expect(clampEffort(parseModelString("anthropic/claude-3-haiku-20240307:low"), "high", cat, "resolved"))
      .toEqual({ provider: "anthropic", model: "claude-3-haiku-20240307" });
  });

  it("static mode and a missing catalog keep the selector as listed (routed effort is ledgered, not applied)", () => {
    expect(clampEffort(k3, "high", cat, "static")).toBe(k3);
    expect(clampEffort(k3, "high", null, "resolved")).toBe(k3);
  });
});

describe("mode, step-up and override keys", () => {
  it("HOUGE_MODEL_ROLES defaults to resolved; only 'static' (any case, trimmed) is the rollback", () => {
    expect(resolveModelRolesMode({})).toBe("resolved");
    expect(resolveModelRolesMode({ HOUGE_MODEL_ROLES: " STATIC " })).toBe("static");
    expect(resolveModelRolesMode({ HOUGE_MODEL_ROLES: "off" })).toBe("resolved");
  });

  it("an exhausted role steps up Fast → Default → Thinking → nothing (no_planner_leg)", () => {
    expect([STEP_UP.fast, STEP_UP.default, STEP_UP.thinking]).toEqual(["default", "thinking", null]);
  });

  it("accepts a role name or judges:<n> as an override key, nothing else", () => {
    expect(["thinking", "judges", "judges:0", "judges:2"].every(isOverrideKey)).toBe(true);
    expect(["planner", "judges:x", "judges:-1", "Thinking", ""].some(isOverrideKey)).toBe(false);
  });
});

// Spec 2026-11-18 §3.3 (extends P13): the catalog in hand may lack a whole source (agy unread at boot, or down). A
// selector whose provider has no entry is kept, never dropped, so an agy outage keeps every Gemini leg; a provider the
// catalog does list is still filtered, so a model agy stopped offering leaves the role.
describe("resolution with a provider absent from the catalog", () => {
  const noAgy = () => fixtureCatalog().filter((m) => m.provider !== "agy-cli");
  it("keeps the agy leg when the catalog has no agy-cli entry at all", () => {
    expect(resolved({ role: "vision", catalog: noAgy() })).toEqual(SEED_LISTS.vision);
    expect(resolved({ role: "tiny", catalog: noAgy() })).toEqual(SEED_LISTS.tiny);
  });
  it("drops the agy leg when the catalog lists other agy-cli ids but not this one", () => {
    const otherAgy = [...noAgy(), { provider: "agy-cli", id: "gemini-4-argon", thinking: ["low", "high"] as const }];
    expect(resolved({ role: "vision", catalog: otherAgy })).toEqual(["kimi-code/k3:low"]);
  });
  it("clampEffort leaves a selector whose provider the catalog does not list exactly as written", () => {
    const leg = parseModelString("agy-cli/gemini-4-hydrogen:low");
    expect(clampEffort(leg, "high", noAgy(), "resolved")).toEqual(leg);
  });
});

// Decision 4 per provider (task 10 fix round 1): with no catalog an exact `provider/id` override of the role's own legs is
// applied; the same holds for one provider absent from the catalog in hand (its source unread), whatever the other lists.
describe("an exact override on a provider absent from the catalog", () => {
  it("omp's providers absent (agy read only): an exact kimi-code/k3 override on Default still serves first", () => {
    expect(resolved({ role: "default", catalog: [...AGY_FIXTURE_MODELS], override: "kimi-code/k3" })[0]).toBe("kimi-code/k3:low");
    expect(overrideCandidates("default", undefined, "kimi-code/k3", [...AGY_FIXTURE_MODELS]).map(formatModelString)).toEqual(["kimi-code/k3:low"]);
  });
  it("agy absent (omp read only): an exact agy-cli/gemini-4-hydrogen override on Vision serves first", () => {
    const noAgy = fixtureCatalog().filter((m) => m.provider !== "agy-cli");
    expect(overrideCandidates("vision", undefined, "agy-cli/gemini-4-hydrogen", noAgy).map(formatModelString)).toEqual(["agy-cli/gemini-4-hydrogen:low"]);
  });
  it("a substring pattern on an absent provider matches nothing (only an exact provider/id is checkable without its list)", () => {
    expect(overrideCandidates("default", undefined, "k3", [...AGY_FIXTURE_MODELS])).toEqual([]);
  });
});
