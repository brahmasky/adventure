import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../..", import.meta.url).pathname;
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const sources = [...walk(join(ROOT, "src")).filter((f) => f.endsWith(".ts")), ...readdirSync(join(ROOT, "scripts")).filter((n) => n.endsWith(".mjs")).map((n) => join(ROOT, "scripts", n))]
  .map((f) => [relative(ROOT, f), readFileSync(f, "utf8")] as const);

// Files naming "--profile" that do not spawn omp with a Houge env. One line of reason each.
const ALLOW: Record<string, string> = {
  "scripts/live-gate-omp.mjs": "a `ps` line filter for planner processes; spawns nothing with --profile",
  "scripts/omp-store-purge.mjs": "parses its own `--profile` flag and matches it in `ps` lines; opens the store file, spawns no omp",
  "scripts/live-gate-credential-isolation.mjs": "parses its own `--profile` flag naming the planner profile; spawns no omp with `--profile` itself (its probes are sandbox-exec, ps and `omp --version`)"
};

describe("omp spawn sites — every omp spawn builds its env through ompChildEnv (the gateway token reaches the child)", () => {
  const spawners = sources.filter(([f, t]) => t.includes('"--profile"') && !(f in ALLOW));
  it("finds the known spawn sites (the scan is not vacuous)", () => {
    expect(spawners.map(([f]) => f)).toEqual(expect.arrayContaining(["src/llm/providers/omp.ts", "src/omp/planner-session.ts", "src/omp/model-catalog.ts"]));
  });
  it("each file naming --profile uses ompChildEnv and never calls buildChildEnv( directly", () => {
    expect(spawners.filter(([, t]) => !t.includes("ompChildEnv")).map(([f]) => f)).toEqual([]);
    expect(spawners.filter(([, t]) => /\bbuildChildEnv\(/.test(t)).map(([f]) => f)).toEqual([]);
  });
  it("omp-version.ts (--version only, no login) uses neither", () => {
    const t = sources.find(([f]) => f === "src/omp/omp-version.ts")?.[1] ?? "";
    expect(t).not.toContain("ompChildEnv");
    expect(t).not.toContain("buildChildEnv");
  });
});
