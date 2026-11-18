import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_TIMEOUT_MS, parseOmpCatalog, readOmpCatalog, readOmpCatalogResult, readRoleCatalog, type ExecFileAsync } from "../../src/omp/model-catalog.js";
import type { SpawnImpl } from "../../src/omp/child-env.js";
import { childTmpRoot } from "../../src/run/daemon-tmp.js";
import { CATALOG_FIXTURE } from "../helpers/model-roles.js";
import { NO_OMP_BIN } from "../helpers/omp-env.js";

const cfg = { bin: "/fake/omp", profile: "houge", envPassthrough: [] as string[], logins: "gateway" as const, gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766" };

// The catalog is the authority for resolution (Decision 1), and it is third-party output. A shape omp changes, or a
// read that hangs or throws, must leave the roles on their last good catalog and never stall or crash the daemon.
describe("parseOmpCatalog — omp's catalog is validated, never trusted", () => {
  it("keeps provider, id and thinking for every entry the selector syntax can carry", () => {
    const c = parseOmpCatalog(readFileSync(CATALOG_FIXTURE, "utf8"));
    expect(c?.find((m) => m.provider === "kimi-code" && m.id === "k3")).toEqual({ provider: "kimi-code", id: "k3", thinking: ["low", "high", "max"] });
    expect(c?.find((m) => m.id === "claude-3-haiku-20240307")?.thinking).toBeNull();
    expect(c?.some((m) => m.provider === "ollama")).toBe(false); // "gemma4:latest" is not a provider/id selector
    expect(c?.some((m) => m.provider === "google" && m.id === "gemini-3.8-flash")).toBe(true); // kept here; the allow-list drops it
  });

  it.each([["not json"], ["{}"], ['{"models":"x"}'], ['{"models":[]}'], ['{"models":[{"provider":1,"id":"k3"}]}']])(
    "returns null for %s, so the resolver keeps its last good catalog", (raw) => {
      expect(parseOmpCatalog(raw)).toBeNull();
    });

  it("carries cost.output and timeBased.effectiveRates as price; an entry without cost has no price key (spec §4.4)", () => {
    const c = parseOmpCatalog(JSON.stringify({ models: [
      { provider: "google-antigravity", id: "gemini-4-argon", thinking: null, cost: { output: 10, timeBased: { effectiveRates: [{ effectiveFrom: 0, output: 10 }, { effectiveFrom: 5, output: 20 }, { effectiveFrom: "x", output: 1 }] } } },
      { provider: "anthropic", id: "claude-opus-5-5", thinking: null }
    ] }));
    expect(c).toEqual([
      { provider: "google-antigravity", id: "gemini-4-argon", thinking: null, price: { output: 10, rates: [{ from: 0, output: 10 }, { from: 5, output: 20 }] } },
      { provider: "anthropic", id: "claude-opus-5-5", thinking: null }
    ]);
  });
  // omp's ids become selectors verbatim: an id that does not round-trip through `provider/id` (a ':' read as an effort) is dropped.
  it("drops an entry whose provider/id does not round-trip as a selector", () => {
    const c = parseOmpCatalog(JSON.stringify({ models: [
      { provider: "kimi-code", id: "k3:high", thinking: null },
      { provider: "kimi-code", id: "k3", thinking: null }
    ] }));
    expect(c).toEqual([{ provider: "kimi-code", id: "k3", thinking: null }]);
  });
  it("drops an entry with a malformed thinking field and filters unknown levels out of a good one", () => {
    const c = parseOmpCatalog(JSON.stringify({ models: [
      { provider: "kimi-code", id: "k3", thinking: "high" },
      { provider: "anthropic", id: "claude-opus-5-5", thinking: ["low", "turbo", "high"] }
    ] }));
    expect(c).toEqual([{ provider: "anthropic", id: "claude-opus-5-5", thinking: ["low", "high"] }]);
  });
});

describe("readOmpCatalog — one bounded, session-less read that never throws", () => {
  it("runs `omp --profile <p> models --json` with a timeout and the allowlisted child env (no secret reaches omp)", async () => {
    process.env.HOUGE_TEST_CATALOG_SECRET = "canary-cat-1";
    const calls: Array<{ file: string; args: string[]; opts: Parameters<ExecFileAsync>[2] }> = [];
    const exec: ExecFileAsync = async (file, args, opts) => {
      calls.push({ file, args, opts });
      return { stdout: readFileSync(CATALOG_FIXTURE, "utf8"), stderr: "" };
    };
    try {
      expect((await readOmpCatalog(cfg, exec))?.length).toBeGreaterThan(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.file).toBe("/fake/omp");
      expect(calls[0]?.args.slice(0, 2)).toEqual(["--profile", "houge"]);
      expect(calls[0]?.args.slice(-2)).toEqual(["models", "--json"]);
      const ci = calls[0]?.args.indexOf("--config") ?? -1;
      expect(ci).toBeGreaterThan(1); // the overlay: no telemetry or update checks for the catalog read either
      expect(calls[0]?.args[ci + 1]).toMatch(/omp-oneshot-config\.yml$/);
      expect(calls[0]?.opts?.env?.HOUGE_OMP_GATEWAY_TOKEN).toBeUndefined(); // task 14: the token is read from the profile file, never an env
      expect(calls[0]?.opts?.timeout).toBe(CATALOG_TIMEOUT_MS);
      expect(calls[0]?.opts?.env?.TMPDIR).toBe(childTmpRoot());
      expect(Object.values(calls[0]?.opts?.env ?? {})).not.toContain("canary-cat-1");
    } finally {
      delete process.env.HOUGE_TEST_CATALOG_SECRET;
    }
  });

  it("returns null when omp exits non-zero, times out, or prints something that is not a catalog", async () => {
    const fail: ExecFileAsync = async () => { throw Object.assign(new Error("Command failed"), { status: 1 }); };
    const killed: ExecFileAsync = async () => { throw Object.assign(new Error("timed out"), { signal: "SIGTERM" }); };
    const garbage: ExecFileAsync = async () => ({ stdout: "Usage: omp models [--json]", stderr: "" });
    for (const exec of [fail, killed, garbage]) expect(await readOmpCatalog(cfg, exec)).toBeNull();
  });

  it("returns null for a missing binary through the real exec helper", async () => {
    expect(await readOmpCatalog({ ...cfg, bin: NO_OMP_BIN })).toBeNull();
  });
});

// Spec §4.1 check 1: an omp that answers but in a new shape is drift; an omp that cannot answer is not.
describe("readOmpCatalogResult — gateway token", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("without a client token file is unavailable omp_gateway_token_missing and runs nothing", async () => {
    vi.stubEnv("HOUGE_OMP_ROOT", mkdtempSync(join(tmpdir(), "houge-cat-root-")));
    let ran = 0;
    const exec: ExecFileAsync = async () => { ran++; return { stdout: "", stderr: "" }; };
    expect(await readOmpCatalogResult(cfg, exec)).toEqual({ kind: "unavailable", code: "omp_gateway_token_missing" });
    expect(ran).toBe(0);
  });
});

describe("readOmpCatalogResult", () => {
  it("splits ok, unparsed and unavailable", async () => {
    const exec = (stdout: string) => (async () => ({ stdout, stderr: "" })) as unknown as ExecFileAsync;
    expect(await readOmpCatalogResult(cfg, exec(JSON.stringify({ models: [{ provider: "p", id: "m" }] })))).toMatchObject({ kind: "ok", models: [{ provider: "p", id: "m" }] });
    expect(await readOmpCatalogResult(cfg, exec(JSON.stringify({ items: [] })))).toEqual({ kind: "unparsed" });
    const fail = (async () => { throw Object.assign(new Error("x"), { code: "ETIMEDOUT" }); }) as unknown as ExecFileAsync;
    expect(await readOmpCatalogResult(cfg, fail)).toEqual({ kind: "unavailable", code: "ETIMEDOUT" });
    expect(await readOmpCatalog(cfg, fail)).toBeNull();
  });
});

// The probe's stop signal must reach the catalog child: a stuck `omp models` would otherwise outlive the probe and the
// daemon shutdown by up to CATALOG_TIMEOUT_MS.
describe("readOmpCatalogResult — the stop signal", () => {
  it("hands the signal to exec", async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    const exec = (async (_f: string, _a: string[], o?: { signal?: AbortSignal }) => { seen = o?.signal; return { stdout: "{}", stderr: "" }; }) as unknown as ExecFileAsync;
    await readOmpCatalogResult(cfg, exec, ac.signal);
    expect(seen).toBe(ac.signal);
  });

  it("an abort kills a hung child at once and reads as unavailable ABORT_ERR (real exec helper)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "catalog-abort-"));
    const bin = join(dir, "omp");
    writeFileSync(bin, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 50);
    try {
      expect(await readOmpCatalogResult({ ...cfg, bin }, undefined, ac.signal)).toEqual({ kind: "unavailable", code: "ABORT_ERR" });
      expect(Date.now() - t0).toBeLessThan(2_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// Spec 2026-11-18 §3.3: one reader for every role-catalog caller: omp's listing and agy's, read independently, so one
// source's failure never hides the other's list.
describe("readRoleCatalog — omp and agy, read apart", () => {
  const AGY = "Fetching available models...\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\n";
  const agyOk: SpawnImpl = async () => ({ stdout: AGY, stderr: "", code: 0, timedOut: false });
  const agyDown: SpawnImpl = async () => ({ stdout: "", stderr: "", code: 1, timedOut: false });
  const ompOk: ExecFileAsync = (async () => ({ stdout: readFileSync(CATALOG_FIXTURE, "utf8"), stderr: "" })) as unknown as ExecFileAsync;
  const ompDown: ExecFileAsync = (async () => { throw Object.assign(new Error("x"), { code: 1 }); }) as unknown as ExecFileAsync;

  it("returns both sources' lists", async () => {
    const r = await readRoleCatalog(cfg, { exec: ompOk, agySpawn: agyOk });
    expect(r.omp?.length).toBeGreaterThan(0);
    expect(r.agy).toEqual([{ provider: "agy-cli", id: "gemini-3.8-flash", thinking: ["low", "high"] }]);
  });

  it("hands its env to the agy half (the same env the omp half was resolved from)", async () => {
    const spawn = vi.fn<SpawnImpl>(agyOk);
    await readRoleCatalog(cfg, { exec: ompOk, agySpawn: spawn, env: { ...process.env, HOUGE_AGY_HOME: "/injected/home" } });
    expect(spawn.mock.calls[0]![2].env.HOME).toBe("/injected/home");
  });

  it("one source failing leaves the other's list", async () => {
    const a = await readRoleCatalog(cfg, { exec: ompDown, agySpawn: agyOk });
    expect(a.omp).toBeNull();
    expect(a.agy).toHaveLength(1);
    const b = await readRoleCatalog(cfg, { exec: ompOk, agySpawn: agyDown });
    expect(b.omp?.length).toBeGreaterThan(0);
    expect(b.agy).toBeNull();
  });

  it("reads both at once, not one after the other", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let agyStarted = false;
    const slowOmp = (async () => { await gate; return { stdout: readFileSync(CATALOG_FIXTURE, "utf8"), stderr: "" }; }) as unknown as ExecFileAsync;
    const agy: SpawnImpl = async (...a) => { agyStarted = true; release(); return agyOk(...a); };
    const r = await readRoleCatalog(cfg, { exec: slowOmp, agySpawn: agy });
    expect(agyStarted).toBe(true);
    expect(r.omp).not.toBeNull();
  });
});
