/**
 * Rule: ADR 0032 7.11 (docs/decisions/0032-omp-runtime-consolidated.md): Google models reach Houge only through agy, never
 * through omp. Google refused every omp call on the Antigravity login from 2026-11-14, and its terms call omp's use of that
 * login a breach; agy is Google's own client. An agy leg runs outside omp's tool wall, so it is never a planner leg and
 * runs only under a pinned Houge agent file with a fixed argv. Changing this rule changes this test in the same commit.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_FILE_TEXT, AGY_MEDIA_AGENT, AGY_TEXT_AGENT, agyArgv } from "../../src/llm/providers/agy-agents.js";
import {
  ALLOWED_PROVIDERS, JUDGE_SEATS, PLANNER_ROLES, ROLE_LEGS, ROLE_NAMES, STATIC_ROLE_LISTS, matchOverride, plannerSafe, resolveRole,
  type CatalogModel
} from "../../src/omp/model-roles.js";
import { parseModelString, type ModelString } from "../../src/omp/model-string.js";
import { PROVIDER_LABEL, SEED_HEADS, TIERS, tierDef } from "../../src/omp/model-tiers.js";
import { GATEWAY_PROVIDERS } from "../../src/omp/omp-gateway.js";
import { pickProbeModel } from "../../src/omp/omp-probe-runner.js";
// @ts-expect-error plain .mjs script, no declarations
import { GRANT_MODELS } from "../../scripts/omp-gateway-setup.mjs";
import { googleOmpLines } from "./conformance.js";

const GOOGLE = "google-antigravity";
const root = join(import.meta.dirname, "..", "..");
const walk = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = join(dir, d.name);
    return d.isDirectory() ? walk(rel) : d.name.endsWith(".ts") ? [rel] : [];
  });
const srcText = (p: string): string => readFileSync(join(root, p), "utf8");

describe("ADR 0032 7.11: no omp list names Google", () => {
  it("no tier, role leg, static selector, allow-list entry, gateway provider or grant pattern names google-antigravity", () => {
    expect(TIERS.map((t) => t.provider)).not.toContain(GOOGLE);
    expect(TIERS.map((t) => t.id).filter((id) => id.includes("antigravity"))).toEqual([]);
    expect(Object.keys(SEED_HEADS).filter((id) => id.includes("antigravity"))).toEqual([]);
    expect(Object.keys(PROVIDER_LABEL)).not.toContain(GOOGLE);
    for (const role of ROLE_NAMES) {
      expect(ROLE_LEGS[role].map((l) => tierDef(l.tier).provider), role).not.toContain(GOOGLE);
      expect(STATIC_ROLE_LISTS[role].map((s) => parseModelString(s).provider), `static ${role}`).not.toContain(GOOGLE);
    }
    expect(ALLOWED_PROVIDERS).not.toContain(GOOGLE);
    expect(ALLOWED_PROVIDERS).toContain("agy-cli");
    expect([...GATEWAY_PROVIDERS as readonly string[]].sort()).toEqual(["anthropic", "kimi-code", "openai-codex"]);
    expect((GRANT_MODELS as string[]).filter((m) => m.startsWith(`${GOOGLE}/`) || m.includes("antigravity"))).toEqual([]);
  });

  it("the ADR states the rule, and D7 no longer accepts the Antigravity login", () => {
    const adr = srcText("docs/decisions/0032-omp-runtime-consolidated.md");
    expect(adr).toContain("7.11 **Google models reach Houge only through `agy`, never through omp**");
    expect(adr).toContain("a Gmail thread's text can\nstill reach agy indirectly, through Tiny's later prompts");
    expect(adr).not.toContain("To be changed, spec 2026-11-18-google-only-through-agy");
    expect(adr).not.toMatch(/`google-antigravity`, `kimi-code`, `openai-codex`\)/); // 7.4's old allow-list
  });

  it("the Gemini tiers run on agy-cli", () => {
    expect(tierDef("gemini-flash").provider).toBe("agy-cli");
    expect(tierDef("gemini-pro").provider).toBe("agy-cli");
  });

  it("no executable line under src/ names google-antigravity or an @antigravity tier", () => {
    const files = walk("src").map((path) => ({ path, text: srcText(path) }));
    expect(files.length).toBeGreaterThan(200);
    expect(googleOmpLines(files)).toEqual([]);
  });

  it("the scan bites on a code line, a trailing comment and a tier id, and skips a whole-line comment", () => {
    const f = (text: string) => googleOmpLines([{ path: "src/x.ts", text }]);
    expect(f('const p = "google-antigravity";')).toEqual(["src/x.ts:1"]);
    expect(f('const p = "kimi-code";\nconst q = x; // google-antigravity')).toEqual(["src/x.ts:2"]);
    expect(f('leg("opus@antigravity")')).toEqual(["src/x.ts:1"]);
    expect(f("// the old provider google-antigravity\n * google-antigravity in a doc block\n/* google-antigravity */")).toEqual([]);
  });
});

describe("ADR 0032 7.11: agy-cli is never a planner leg", () => {
  const catalog: CatalogModel[] = [
    { provider: "anthropic", id: "claude-opus-5-5", thinking: ["low", "medium", "high"] },
    { provider: "kimi-code", id: "k3", thinking: ["low", "high"] },
    { provider: "agy-cli", id: "gemini-4-hydrogen", thinking: ["low", "high"] },
    { provider: "agy-cli", id: "gemini-4-argon", thinking: ["low", "high"] }
  ];
  const isAgy = (m: { provider: string }) => m.provider === "agy-cli";

  it("a planner role never resolves to agy-cli, by an override, a catalog or the static list", () => {
    for (const role of PLANNER_ROLES) {
      expect(matchOverride("gemini", role, catalog), role).toEqual([]);
      expect(matchOverride("agy-cli", role, catalog), role).toEqual([]);
      for (const override of ["gemini", "agy-cli/gemini-4-hydrogen", null]) {
        const resolved = resolveRole({ role, catalog, override, refused: new Set(), mode: "resolved" });
        expect(resolved.length, `${role} ${override}`).toBeGreaterThan(0);
        expect(resolved.filter(isAgy), `${role} ${override}`).toEqual([]);
      }
      expect(resolveRole({ role, catalog: null, override: null, refused: new Set(), mode: "static" }).filter(isAgy), `static ${role}`).toEqual([]);
    }
  });

  it("a non-planner role does take agy-cli (the rule is not vacuous)", () => {
    expect(matchOverride("gemini", "reader", catalog).map((m) => m.provider)).toEqual(["agy-cli", "agy-cli"]);
    expect(resolveRole({ role: "reader", catalog, override: null, refused: new Set(), mode: "resolved" }).map((m) => m.provider).at(-1)).toBe("agy-cli");
    expect(tierDef(ROLE_LEGS.judges[JUDGE_SEATS - 1]!.tier).provider).toBe("agy-cli");
  });

  it("the runtime guard refuses agy-cli and admits every omp provider", () => {
    expect(plannerSafe({ provider: "agy-cli" })).toBe(false);
    for (const p of GATEWAY_PROVIDERS) expect(plannerSafe({ provider: p }), p).toBe(true);
  });

  // Static mode and explicit chains bypass eligibility; these are the seams that hold the line at run time.
  it("planner spawn, planner pins and the answer/compose dispatch apply the guard", () => {
    const sup = srcText("src/omp/planner-supervisor.ts");
    expect(sup).toMatch(/private spawnChain\(\)[^\n]*\.filter\(plannerSafe\)/);
    expect(sup).toMatch(/candidates\(role, \{ refused: this\.refused, effort \}\)\.filter\(plannerSafe\)/);
    expect(sup).toMatch(/private async pin\([^)]*\)[^\n]*\{\n\s*if \(!plannerSafe\(target\)\)/);
    expect(srcText("src/llm/registry.ts")).toMatch(/scope\.role === "answer" \|\| scope\.role === "compose" \? picked\.filter\(plannerSafe\)/);
  });

  it("the omp contract probe never picks agy-cli", () => {
    const agy: ModelString = { provider: "agy-cli", model: "gemini-4-hydrogen", effort: "low" };
    const kimi: ModelString = { provider: "kimi-code", model: "k3", effort: "low" };
    const sonnet: ModelString = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "low" };
    const roles = (tiny: ModelString[], fast: ModelString[]) => ({ candidates: (r: string) => (r === "tiny" ? tiny : r === "fast" ? fast : []) });
    expect(pickProbeModel(roles([agy, kimi], [sonnet]))).toEqual(kimi);
    expect(pickProbeModel(roles([agy], [agy, sonnet]))).toEqual(sonnet);
    expect(pickProbeModel(roles([agy], [agy]))).toBeNull();
  });
});

describe("ADR 0032 7.11: agy runs only under a pinned Houge agent file and a fixed argv", () => {
  const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

  it("the agent files hash to the reviewed pins and grant no tool (text) or view_file only (media)", () => {
    expect(sha(AGENT_FILE_TEXT["houge-text"])).toBe("5cd6a4c7d709e1ed1c209f575956d4d731c369837163fe24e7226876c20da4d2");
    expect(sha(AGENT_FILE_TEXT["houge-media"])).toBe("a2e881d643ab2a7d5ecdf4ae872dda17efa7be451e07e387e6c255b75df6a0a7");
    expect(AGENT_FILE_TEXT["houge-text"].split("\n").filter((l) => l.startsWith("tools:"))).toEqual(["tools: []"]);
    expect(AGENT_FILE_TEXT["houge-media"].split("\n").filter((l) => l.startsWith("tools:"))).toEqual(["tools: [view_file]"]);
  });

  it("the argv never holds a flag that widens agy, whatever the prompt says", () => {
    const FORBIDDEN = ["--dangerously-skip-permissions", "--settings", "--add-dir", "--continue", "--conversation"];
    for (const agent of [AGY_TEXT_AGENT, AGY_MEDIA_AGENT]) {
      for (const prompt of ["P", ...FORBIDDEN]) {
        const argv = agyArgv({ agent, model: "gemini-4-hydrogen", effort: "low", prompt });
        expect(argv.at(-1)).toBe(prompt);
        expect(argv.at(-2)).toBe("--print");
        for (const flag of FORBIDDEN) expect(argv.slice(0, -1), `${agent} ${flag}`).not.toContain(flag);
        expect(argv.slice(0, 2)).toEqual(["--agent", agent]);
        expect(argv).toContain("--sandbox");
        expect(argv).toContain("--disable-slash-commands");
      }
    }
  });
});
