import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundedExcerpt, defaultStreamSpawnImpl, type LineVerdict, type StreamSpawnOpts } from "../../src/omp/child-env.js";

const node = process.execPath;
let tmp = "";
let marker = "";
beforeAll(() => { tmp = mkdtempSync(join(tmpdir(), "stream-spawn-")); marker = join(tmp, "marker"); });
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

const run = (script: string, onLine: (l: string) => LineVerdict, extra: Partial<StreamSpawnOpts> = {}) =>
  defaultStreamSpawnImpl(node, ["-e", script], { cwd: tmp, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 5_000, maxBytes: 65_536, onLine, ...extra });

describe("defaultStreamSpawnImpl", () => {
  it("delivers each line as it arrives and stops the child the moment a line is refused (a tool step must not run on)", async () => {
    const seen: string[] = [];
    const r = await run(`console.log("a"); console.log("b"); setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "x") }, 300)`,
      (l) => { seen.push(l); return l === "b" ? "kill" : "continue"; });
    expect(seen).toEqual(["a", "b"]);
    expect(r.ended).toBe("line");
    await new Promise((res) => setTimeout(res, 500));
    expect(existsSync(marker)).toBe(false);
  });

  it("delivers no line after a kill verdict even when several lines arrive in one chunk", async () => {
    const seen: string[] = [];
    const r = await run(`process.stdout.write("a\\nb\\nc\\nd\\n")`, (l) => { seen.push(l); return l === "b" ? "kill" : "continue"; });
    expect(seen).toEqual(["a", "b"]);
    expect(r.ended).toBe("line");
  });

  it("delivers a trailing partial line once at close, and reports a clean exit", async () => {
    const seen: string[] = [];
    const r = await run(`process.stdout.write("a\\npartial")`, (l) => { seen.push(l); return "continue"; });
    expect(seen).toEqual(["a", "partial"]);
    expect(r).toMatchObject({ ended: "exit", code: 0 });
  });

  it("kills the whole process group, so a grandchild holding stdout cannot keep the leg alive", async () => {
    const t0 = Date.now();
    const r = await run(`require("child_process").spawn("sleep", ["30"], { stdio: "inherit" }); console.log("go"); setInterval(() => {}, 1000)`,
      () => "kill");
    expect(r.ended).toBe("line");
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  it("an abort kills the child and settles ended=abort", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await run(`setInterval(() => {}, 1000)`, () => "continue", { signal: ac.signal });
    expect(r.ended).toBe("abort");
  });

  it("an already-aborted signal kills before the first line is delivered", async () => {
    const ac = new AbortController();
    ac.abort();
    const seen: string[] = [];
    const r = await run(`console.log("a"); setInterval(() => {}, 1000)`, (l) => { seen.push(l); return "continue"; }, { signal: ac.signal });
    expect(r.ended).toBe("abort");
    expect(seen).toEqual([]);
  });

  it("a timeout kills the child and settles ended=timeout", async () => {
    const r = await run(`setInterval(() => {}, 1000)`, () => "continue", { timeoutMs: 300 });
    expect(r.ended).toBe("timeout");
  });

  it("a byte cap kills the child and settles ended=cap", async () => {
    const r = await run(`setInterval(() => process.stdout.write("x".repeat(1000) + "\\n"), 10)`, () => "continue", { maxBytes: 4_000 });
    expect(r.ended).toBe("cap");
  });

  it("ENOENT is a spawnError, never a throw", async () => {
    const r = await defaultStreamSpawnImpl("/nonexistent/agy-bin", [], { cwd: tmp, env: {}, timeoutMs: 1_000, maxBytes: 1_000, onLine: () => "continue" });
    expect(r.spawnError?.code).toBe("ENOENT");
    expect(r.code).toBeNull();
  });

  it("an onLine that throws is treated as kill", async () => {
    const r = await run(`console.log("a"); setInterval(() => {}, 1000)`, () => { throw new Error("boom"); });
    expect(r.ended).toBe("line");
  });

  it("keeps stderr to 4 KiB, ANSI-stripped and flattened", async () => {
    const r = await run(`process.stderr.write("\\x1b[31mred\\x1b[0m\\nline2 " + "y".repeat(10000))`, () => "continue");
    expect(r.stderrExcerpt.startsWith("red line2 y")).toBe(true);
    expect(r.stderrExcerpt).not.toMatch(/\x1b|\n/);
    expect(r.stderrExcerpt.length).toBeLessThanOrEqual(4_097);
  });
});

describe("boundedExcerpt", () => {
  it("flattens whitespace and bounds with an ellipsis", () => {
    expect(boundedExcerpt("a\n b", 10)).toBe("a b");
    expect(boundedExcerpt("abcdef", 3)).toBe("abc…");
  });
});
