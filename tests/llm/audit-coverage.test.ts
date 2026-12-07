import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * NOTE: this guard is LEXICAL, not scope-aware. It regex-matches the text following a
 * seat call site for an `audit`/`llmAuditSink(` substring —
 * it does not resolve identifiers or trace where a value came from. Two shapes would fool it in
 * opposite directions:
 *   - a wrapper like `audit: buildSink()` would FALSE-NEGATIVE (pass) even if `buildSink` does
 *     not build its sink from `store.llmAuditSink(...)` at all;
 *   - a hoisted `const audit = store.llmAuditSink(...)` reused via shorthand `{ audit }` at the
 *     call site would FALSE-POSITIVE (fail) even though the sink IS store-built, because the
 *     literal text `llmAuditSink(` does not appear near the call site.
 * Neither shape exists in src today. The convention this guard enforces is deliberately narrow:
 * call `llmAuditSink(` inline, at the construction site, every time.
 */

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, acc);
    else if (entry.endsWith(".ts")) acc.push(full);
  }
  return acc;
}
const files = sourceFiles(join(process.cwd(), "src"));
const read = (f: string) => readFileSync(f, "utf8");
/** The text of the call's argument list: from the `(` at `open` to its matching `)` (parens counted; no string in src's call sites holds one). */
function argSpan(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

describe("audit chokepoint coverage (structural, not by convention)", () => {
  it("no onUsage hook survives anywhere in src/", () => {
    expect(files.filter((f) => read(f).includes("onUsage"))).toEqual([]);
  });

  it("no production file imports the tests-only sinks", () => {
    expect(files.filter((f) => read(f).includes("helpers/llm-audit"))).toEqual([]);
  });

  it("the omp one-shot seat audits EVERY leg through a REQUIRED sink (ok, error and shutdown all recorded)", () => {
    const omp = read(join(process.cwd(), "src", "llm", "providers", "omp.ts"));
    expect(omp).toMatch(/audit: LlmAuditSink;/); // required, never `audit?:`
    expect(omp.match(/deps\.audit\.record\(/g) ?? []).toHaveLength(7); // three in the omp leg helper, four in the agy one (its accept check)
    const helper = (name: string) => omp.slice(omp.indexOf(`async function ${name}(`), omp.indexOf("\n}\n", omp.indexOf(`async function ${name}(`)));
    for (const [name, n] of [["runOmpLegAudited", 3], ["runAgyLegAudited", 4]] as const) {
      const body = helper(name);
      expect(body.match(/deps\.audit\.record\(/g) ?? [], name).toHaveLength(n);
      expect(body, name).toMatch(/deps\.audit\.record\(\{ \.\.\.base, outcome: "ok"/);
      expect(body, name).toMatch(/deps\.audit\.record\(\{ \.\.\.base, outcome: "error", model: m\.model, error_kind: (?:kind|r\.kind) \}\)/);
      expect(body, name).toMatch(/deps\.audit\.record\(\{ \.\.\.base, outcome: "error", model: m\.model, error_kind: "shutdown" \}\)/);
    }
    // the agy leg's fourth record: an answer the caller's accept rejected (spec 2026-11-25 §3.2)
    expect(helper("runAgyLegAudited")).toMatch(/deps\.audit\.record\(\{ \.\.\.base, outcome: "error", model: m\.model, error_kind: "invalid_output" \}\)/);
  });

  // spec 2026-11-18 §3.5: the agy guard is REQUIRED like the sink, so no caller can walk an agy-cli leg without its latch.
  it("every spawnOneShot( call in src passes agy: inside the call's argument span, and the field is required", () => {
    expect(read(join(process.cwd(), "src", "llm", "providers", "omp.ts"))).toMatch(/\n  agy: AgyLegDeps & \{ spawn\?: StreamSpawnImpl \};/);
    const offenders: string[] = [];
    let sites = 0;
    for (const f of files) {
      if (f.endsWith(join("src", "llm", "providers", "omp.ts"))) continue;
      const text = read(f);
      for (let i = text.indexOf("spawnOneShot("); i !== -1; i = text.indexOf("spawnOneShot(", i + 1)) {
        if (text.slice(Math.max(0, i - 40), i).includes("import")) continue;
        sites += 1;
        if (!/\bagy:/.test(argSpan(text, i + "spawnOneShot".length))) offenders.push(`${f}@${i}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBe(4); // registry, diff-reviewer, telegram-daemon, mail judge seat
  });

  it("every spawnOneShot( call in scripts/*.mjs passes agy: too (a live gate or eval would throw at an agy leg otherwise)", () => {
    const dir = join(process.cwd(), "scripts");
    const offenders: string[] = [];
    let sites = 0;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs")).map((n) => join(dir, n))) {
      const text = read(f);
      for (let i = text.indexOf("spawnOneShot("); i !== -1; i = text.indexOf("spawnOneShot(", i + 1)) {
        sites += 1;
        if (!/\bagy:/.test(argSpan(text, i + "spawnOneShot".length))) offenders.push(`${f}@${i}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBeGreaterThanOrEqual(4);
  });

  it("every spawnOneShot( call site builds its sink inline from the store, or forwards the caller's REQUIRED sink explicitly", () => {
    const offenders: string[] = [];
    let sites = 0;
    for (const f of files) {
      if (f.endsWith(join("src", "llm", "providers", "omp.ts"))) continue;
      const text = read(f);
      for (let i = text.indexOf("spawnOneShot("); i !== -1; i = text.indexOf("spawnOneShot(", i + 1)) {
        if (text.slice(Math.max(0, i - 40), i).includes("import")) continue;
        sites += 1;
        if (!/audit:\s*(?:(?:stampRoutedBy\()?[A-Za-z_.]*llmAuditSink\(|input\.audit\b)/.test(argSpan(text, i + "spawnOneShot".length))) offenders.push(`${f}@${i}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBeGreaterThan(0);
  });

  it("reviewDiff's sink is required, and every reviewDiff({…}) call in src passes a store-built one", () => {
    const reviewer = read(join(process.cwd(), "src", "capabilities", "diff-reviewer.ts"));
    const iface = reviewer.slice(reviewer.indexOf("export interface ReviewDiffInput"), reviewer.indexOf("interface NodeError"));
    expect(iface).toMatch(/\n  audit: LlmAuditSink;/); // required, never `audit?:`
    const offenders: string[] = [];
    let sites = 0;
    for (const f of files) {
      const text = read(f);
      for (let i = text.indexOf("reviewDiff({"); i !== -1; i = text.indexOf("reviewDiff({", i + 1)) {
        sites += 1;
        if (!/audit:\s*[A-Za-z_.]*llmAuditSink\(/.test(text.slice(i, i + 400))) offenders.push(`${f}@${i}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBeGreaterThan(0);
  });

  it("oneShotAdapter builds its sink from the store for the call's scope (no caller can pass a discarding one)", () => {
    const registry = read(join(process.cwd(), "src", "llm", "registry.ts"));
    const body = registry.slice(registry.indexOf("export function oneShotAdapter("), registry.indexOf("function reportVersionMismatch("));
    expect(body).toContain("store.llmAuditSink(scope)");
  });

  it("the planner supervisor writes its llm_attempt rows only through the store's sink", () => {
    const sup = read(join(process.cwd(), "src", "omp", "planner-supervisor.ts"));
    expect(sup).toContain("llmAuditSink(");
    expect(sup).not.toMatch(/appendLedgerEvent\([^)]*llm_attempt/);
  });

  it("nothing writes llm_call any more (llm_attempt supersedes it; history stays readable)", () => {
    expect(files.filter((f) => /["']llm_call["']\s*,\s*["']capability_runner["']/.test(read(f)))).toEqual([]);
    expect(files.filter((f) => read(f).includes("recordLlmCall("))).toEqual([]);
  });

  it("answerWithChain is never called with a discarding inline sink", () => {
    expect(files.filter((f) => /answerWithChain\([^)]*\{\s*record:\s*\(\)\s*=>\s*\{\s*\}\s*\}/.test(read(f)))).toEqual([]);
  });

  it("every createJevClient( call site in src passes a store-built sink and meteredBreached (Jev spec 2026-09-25)", () => {
    const offenders: string[] = [];
    let sites = 0;
    for (const f of files) {
      if (f.endsWith(join("src", "jev", "jev-client.ts"))) continue;
      const text = read(f);
      let i = text.indexOf("createJevClient(");
      while (i !== -1) {
        sites += 1;
        const window = text.slice(i, i + 900);
        if (!/audit:\s*[A-Za-z_.]*llmAuditSink\(/.test(window) || !/meteredBreached:/.test(window)) offenders.push(`${f}@${i}`);
        i = text.indexOf("createJevClient(", i + 1);
      }
    }
    expect(offenders).toEqual([]);
    expect(sites).toBeGreaterThan(0); // the CLI site exists — a guard over zero sites guards nothing
  });
});
