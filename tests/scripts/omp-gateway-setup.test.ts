import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain .mjs script, no declarations
import { GRANT_MODELS, parseArgs, pollGrant, rewriteGrant } from "../../scripts/omp-gateway-setup.mjs";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "houge-grant-")); dirs.push(d); return d; };

const FOUR = ["anthropic/*", "openai-codex/*", "google-antigravity/*", "kimi-code/*"];
const THREE = ["anthropic/*", "openai-codex/*", "kimi-code/*"];
const OTHER = { tokenSha256: "b".repeat(64), models: ["kimi-code/*"], note: { nested: [1, 2] } };
function clients(extra: Record<string, unknown> = { other: OTHER }): string {
  const p = join(tmp(), "clients.json");
  writeFileSync(p, `${JSON.stringify({ houge: { tokenSha256: "a".repeat(64), models: FOUR }, ...extra }, null, 2)}\n`, { mode: 0o600 });
  return p;
}

describe("GRANT_MODELS", () => {
  it("is the three providers and never names Google", () => {
    expect(GRANT_MODELS).toEqual(THREE);
    expect(JSON.stringify(GRANT_MODELS)).not.toContain("google");
  });
});

describe("rewriteGrant", () => {
  it("replaces only houge.models; every other key and client is value-identical; the file stays 0600 with no temp left", () => {
    const p = clients();
    const before = JSON.parse(readFileSync(p, "utf8"));
    rewriteGrant(p, THREE);
    const after = JSON.parse(readFileSync(p, "utf8"));
    expect(after.houge.models).toEqual(THREE);
    expect(after.houge.tokenSha256).toBe(before.houge.tokenSha256);
    expect(after.other).toEqual(before.other);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(p, ".."))).toEqual(["clients.json"]);
  });
  it("refuses a missing file and a file with no houge entry, changing nothing", () => {
    expect(() => rewriteGrant(join(tmp(), "clients.json"), THREE)).toThrow(/clients\.json/);
    const d = tmp(), p = join(d, "clients.json");
    const text = `${JSON.stringify({ other: OTHER })}\n`;
    writeFileSync(p, text, { mode: 0o600 });
    expect(() => rewriteGrant(p, THREE)).toThrow(/houge/);
    expect(readFileSync(p, "utf8")).toBe(text);
    expect(readdirSync(d)).toEqual(["clients.json"]);
  });
  it("refuses invalid JSON", () => {
    const d = tmp(), p = join(d, "clients.json");
    writeFileSync(p, "{");
    expect(() => rewriteGrant(p, THREE)).toThrow(/JSON/);
  });
  it("refuses models that are not plain provider/* patterns", () => {
    expect(() => rewriteGrant(clients(), ["anthropic"])).toThrow(/models/);
  });
});

const listing = (...owners: string[]) => new Response(JSON.stringify({ object: "list", data: owners.map((o) => ({ id: `${o}/m`, owned_by: o })) }), { status: 200 });
function fakeClock() {
  let t = 0;
  return { clock: { now: () => t, sleep: async (ms: number) => { t += ms; } }, at: () => t };
}

describe("pollGrant", () => {
  it("succeeds as soon as no google-antigravity model is listed, sending the bearer to /v1/models", async () => {
    const { clock } = fakeClock(); const seen: { url: string; auth: string | null }[] = []; let n = 0;
    const f = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return ++n < 3 ? listing("anthropic", "google-antigravity") : listing("anthropic", "kimi-code");
    }) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "tok-1", f, clock)).toBe(true);
    expect(n).toBe(3);
    expect(seen[0]).toEqual({ url: "http://gw.test/v1/models", auth: "Bearer tok-1" });
  });
  it("fails after 30 s while Google is still listed, polling every 2 s", async () => {
    const { clock, at } = fakeClock(); let n = 0;
    const f = (async () => { n++; return listing("google-antigravity"); }) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "t", f, clock)).toBe(false);
    expect(at()).toBeGreaterThanOrEqual(30_000);
    expect(at()).toBeLessThan(33_000);
    expect(n).toBeGreaterThanOrEqual(15);
  });
  it("an unreachable or erroring gateway is not success: it keeps polling and then fails", async () => {
    const { clock } = fakeClock();
    const f = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "t", f, clock)).toBe(false);
    const g = (async () => new Response("x", { status: 500 })) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "t", g, fakeClock().clock)).toBe(false);
  });
  it("an empty model list is not success (an unconfigured gateway must not read as Google gone)", async () => {
    const f = (async () => listing()) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "t", f, fakeClock().clock)).toBe(false);
  });
  it("a body that is not the models list is not success", async () => {
    const f = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect(await pollGrant("http://gw.test", "t", f, fakeClock().clock)).toBe(false);
  });
});

describe("parseArgs --grant", () => {
  it("accepts --grant and --gateway-url; the default url is the code constant", () => {
    expect(parseArgs(["--grant"])).toMatchObject({ grant: true, gatewayUrl: "http://127.0.0.1:18766" });
    expect(parseArgs(["--grant", "--gateway-url", "http://127.0.0.1:1"]).gatewayUrl).toBe("http://127.0.0.1:1");
  });
});

describe("parseArgs --poll-timeout-ms", () => {
  it("refuses a non-numeric or non-positive value", () => {
    for (const bad of ["abc", "0", "-5", "", "NaN", "Infinity"]) expect(() => parseArgs(["--grant", "--poll-timeout-ms", bad]), bad).toThrow(/poll-timeout-ms/);
    expect(parseArgs(["--poll-timeout-ms", "500"]).pollTimeoutMs).toBe(500);
  });
});

describe("--grant as a CLI (temp root, dead gateway url)", () => {
  it("rewrites the grant without a tool lookup, a plist, or .env, then exits 1 because the gateway never confirms", () => {
    const root = tmp(), agents = tmp();
    const gw = join(root, "profiles", "houge-gateway"); mkdirSync(gw, { recursive: true });
    writeFileSync(join(gw, "houge-client.token"), "tok-cli-test\n", { mode: 0o600 }); chmodSync(join(gw, "houge-client.token"), 0o600);
    writeFileSync(join(gw, "clients.json"), `${JSON.stringify({ houge: { tokenSha256: "a".repeat(64), models: FOUR } })}\n`, { mode: 0o600 });
    const r = spawnSync(process.execPath, ["scripts/omp-gateway-setup.mjs", "--grant", "--gateway-url", "http://127.0.0.1:1", "--poll-timeout-ms", "1", "--launch-agents-dir", agents],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOUGE_OMP_ROOT: root }, timeout: 60_000 });
    expect(JSON.parse(readFileSync(join(gw, "clients.json"), "utf8")).houge.models).toEqual(THREE);
    expect(readdirSync(agents)).toEqual([]);
    expect(r.stdout + r.stderr).not.toMatch(/MISS|omp version|tok-cli-test/);
    expect(r.status).toBe(1);
  });
});
