import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OMP_GATEWAY_TOKEN_ENV, OmpGatewayTokenMissing, gatewayTokenPath, isGatewayFailure, ompChildEnv, ompRoot, plannerTokenPath, readGatewayToken, renderRoutingYml, writeOneShotConfigFile, writePlannerRouting } from "../../src/omp/omp-gateway.js";
import { HOUGE_CONFIG_YML } from "../../src/omp/omp-config-overlay.js";

const cfg = { envPassthrough: [], logins: "gateway" as const, gatewayProfile: "houge-gateway", gatewayUrl: "http://127.0.0.1:18766", profile: "houge" };
function root(token?: string, mode = 0o600): string {
  const r = mkdtempSync(join(tmpdir(), "omp-root-"));
  if (token !== undefined) { const p = gatewayTokenPath(r, cfg); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, token); chmodSync(p, mode); }
  return r;
}

describe("omp root", () => {
  it("is the test temp root under the suite, never the developer's ~/.omp", () => {
    expect(ompRoot()).toBe(process.env.HOUGE_OMP_ROOT);
    expect(ompRoot({})).toMatch(/\/\.omp$/);
  });
});

describe("gateway client token (ADR 0032 5.1 m)", () => {
  // Task 14: any same-user process reads another's env (sysctl kern.procargs2), so no child env carries the token; omp reads it from a file.
  it("is never in a child env, in any mode, yet a missing token still refuses the spawn", () => {
    const r = root("test-gateway-token-0123456789\n");
    expect(OMP_GATEWAY_TOKEN_ENV in ompChildEnv(cfg, r)).toBe(false);
    expect(Object.values(ompChildEnv(cfg, r))).not.toContain("test-gateway-token-0123456789");
    expect(() => ompChildEnv(cfg, root())).toThrow(OmpGatewayTokenMissing);
  });
  it("missing, empty or group/world-readable fails closed instead of sending the variable's name as the key", () => {
    expect(() => readGatewayToken(root(), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(root(""), cfg)).toThrow(OmpGatewayTokenMissing);
    expect(() => readGatewayToken(root("t-0123456789", 0o640), cfg)).toThrow(OmpGatewayTokenMissing);
  });
  it("local mode (the Tier C rollback) injects nothing", () => {
    expect(ompChildEnv({ ...cfg, logins: "local" }, root())[OMP_GATEWAY_TOKEN_ENV]).toBeUndefined();
  });
});

describe("routing file", () => {
  it("routes exactly the three providers through the gateway, the key read by omp from the profile token file (!cat), never an env name", () => {
    const r = "/x/omp-root";
    const y = renderRoutingYml(cfg, r);
    const key = `!cat '${r}/profiles/houge/agent/houge-gateway.token'`;
    for (const p of ["anthropic", "openai-codex", "kimi-code"]) expect(y).toContain(`  ${p}:\n    transport: pi-native\n    baseUrl: http://127.0.0.1:18766\n    apiKey: "${key}"\n`);
    expect(y).not.toContain("HOUGE_OMP_GATEWAY_TOKEN");
    expect(y).not.toContain("google-antigravity");
  });
  it("refuses a token path a shell would read differently: a quote, a newline, $, backtick, ;", () => {
    for (const bad of ["/a'b", "/a\nb", "/a$b", "/a`b", "/a;b", "/a\"b", "/a&b"]) expect(() => renderRoutingYml(cfg, bad), bad).toThrow(/token path/);
    expect(() => renderRoutingYml(cfg, "/Users/a b/.omp-1_x")).not.toThrow();
  });
  it("writes the client token to a 0600 file in the planner profile, atomically and only when the bytes differ", () => {
    const r = root("test-gateway-token-0123456789\n"); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    writePlannerRouting(r, tmp, cfg);
    const tp = plannerTokenPath(r, cfg);
    expect(tp).toBe(join(r, "profiles", "houge", "agent", "houge-gateway.token"));
    expect(readFileSync(tp, "utf8")).toBe("test-gateway-token-0123456789"); // trimmed, no newline: what the gateway hashes
    expect(statSync(tp).mode & 0o777).toBe(0o600);
    expect(readdirSync(tmp)).toEqual([]);
    const before = statSync(tp);
    writePlannerRouting(r, tmp, cfg);
    expect(statSync(tp).ino).toBe(before.ino);
    writeFileSync(gatewayTokenPath(r, cfg), "rotated-gateway-token-9876543210", { mode: 0o600 });
    writePlannerRouting(r, tmp, cfg);
    expect(readFileSync(tp, "utf8")).toBe("rotated-gateway-token-9876543210");
    chmodSync(tp, 0o644); // drifted mode is repaired too
    writePlannerRouting(r, tmp, cfg);
    expect(statSync(tp).mode & 0o777).toBe(0o600);
  });
  it("stages the token temp file beside the target (never in tmpDir) and leaves none behind, even when the rename fails", () => {
    const r = root("test-gateway-token-0123456789"); const good = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const blocked = join(mkdtempSync(join(tmpdir(), "daemon-tmp-")), "file"); writeFileSync(blocked, "x"); // any use of this tmpDir throws ENOTDIR
    const dir = join(r, "profiles", "houge", "agent"); const tf = plannerTokenPath(r, cfg);
    writePlannerRouting(r, good, cfg); // the routing is in place, so the next call writes only the token
    rmSync(tf); mkdirSync(tf); // a directory where the file belongs: the rename fails
    expect(() => writePlannerRouting(r, blocked, cfg)).toThrow();
    expect(readdirSync(dir).sort()).toEqual(["houge-gateway.token", "models.yml"]);
    rmSync(tf, { recursive: true });
    writePlannerRouting(r, blocked, cfg); // tmpDir is unusable, yet the token file is written
    expect(readFileSync(tf, "utf8")).toBe("test-gateway-token-0123456789");
    expect(readdirSync(dir).sort()).toEqual(["houge-gateway.token", "models.yml"]);
  });
  it("writes no routing when the token is missing, and local mode removes the token file with the routing", () => {
    const r = root(); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    expect(() => writePlannerRouting(r, tmp, cfg)).toThrow(OmpGatewayTokenMissing);
    expect(existsSync(join(r, "profiles", "houge", "agent", "models.yml"))).toBe(false);
    const r2 = root("test-gateway-token-0123456789");
    writePlannerRouting(r2, tmp, cfg);
    writePlannerRouting(r2, tmp, { ...cfg, logins: "local" });
    expect(existsSync(plannerTokenPath(r2, cfg))).toBe(false);
  });
  it("is renamed into the planner profile from a daemon-only temp dir, and removed in local mode", () => {
    const r = root("test-gateway-token-0123456789"); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const p = writePlannerRouting(r, tmp, cfg)!;
    expect(readFileSync(p, "utf8")).toBe(renderRoutingYml(cfg, r));
    expect(p.startsWith(join(r, "profiles", "houge", "agent"))).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
    expect(writePlannerRouting(r, tmp, { ...cfg, logins: "local" })).toBeNull();
    expect(existsSync(p)).toBe(false);
  });
  // Final review I4 b: a models.yml Houge did not write is the operator's. The routing write keeps it once, and the rollback gives it back.
  it("backs up a models.yml it did not write once (0600), never over a backup, and local restores it instead of deleting", () => {
    const r = root("test-gateway-token-0123456789"); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const dir = join(r, "profiles", "houge", "agent"); mkdirSync(dir, { recursive: true });
    const yml = join(dir, "models.yml"), bak = join(dir, "models.yml.pre-houge");
    writeFileSync(yml, "providers:\n  mine: {}\n");
    writePlannerRouting(r, tmp, cfg);
    expect(readFileSync(yml, "utf8")).toBe(renderRoutingYml(cfg, r));
    expect(readFileSync(bak, "utf8")).toBe("providers:\n  mine: {}\n");
    expect(statSync(bak).mode & 0o777).toBe(0o600);
    writeFileSync(yml, "providers: {}\n"); // drifted again: the first backup stays the original
    writePlannerRouting(r, tmp, cfg);
    expect(readFileSync(bak, "utf8")).toBe("providers:\n  mine: {}\n");
    expect(writePlannerRouting(r, tmp, { ...cfg, logins: "local" })).toBeNull();
    expect(readFileSync(yml, "utf8")).toBe("providers:\n  mine: {}\n");
    expect(existsSync(bak)).toBe(false);
  });
  it("its own routing file is never backed up, so a later url change cannot become a 'restore' of stale routing", () => {
    const r = root("test-gateway-token-0123456789"); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    writePlannerRouting(r, tmp, cfg);
    writePlannerRouting(r, tmp, { ...cfg, gatewayUrl: "http://127.0.0.1:19999" });
    const dir = join(r, "profiles", "houge", "agent");
    expect(existsSync(join(dir, "models.yml.pre-houge"))).toBe(false);
    writePlannerRouting(r, tmp, { ...cfg, logins: "local" });
    expect(existsSync(join(dir, "models.yml"))).toBe(false);
  });
  it("an unchanged config rewrites nothing, so a preflight does not churn the planner profile", () => {
    const r = root("test-gateway-token-0123456789"); const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const p = writePlannerRouting(r, tmp, cfg)!;
    const before = statSync(p);
    writePlannerRouting(r, tmp, cfg);
    const after = statSync(p);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });
});

describe("one-shot overlay file", () => {
  it("is the planner config, 0600, written under the daemon temp dir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "daemon-tmp-"));
    const p = writeOneShotConfigFile(tmp);
    expect(p).toBe(join(tmp, "omp-oneshot-config.yml"));
    expect(readFileSync(p, "utf8")).toBe(HOUGE_CONFIG_YML);
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });
});

describe("isGatewayFailure", () => {
  it("names the gateway's own failures, not a provider quota", () => {
    expect(isGatewayFailure("Unknown model: kimi-code/k3", cfg)).toBe(true);
    expect(isGatewayFailure("connect ECONNREFUSED 127.0.0.1:18766", cfg)).toBe(true);
    expect(isGatewayFailure("Codex error event: The usage limit has been reached", cfg)).toBe(false);
    expect(isGatewayFailure("Unknown model: x", { ...cfg, logins: "local" })).toBe(false);
  });
});

describe("isGatewayFailure on the gateway's real error texts (captured 2026-11-16, omp 18.19.0)", () => {
  const WRONG_TOKEN = 'auth-gateway 401: {"error":"unauthorized"}';
  const REFUSED = "ECONNREFUSED: Unable to connect. Is the computer able to access the url?";
  const EXHAUSTED = `Retry budget exhausted after 10 retries: ${REFUSED}`;
  it.each([["wrong token", WRONG_TOKEN], ["refused", REFUSED], ["retry budget exhausted", EXHAUSTED]])("names %s in gateway and staged, never in local", (_n, text) => {
    expect(isGatewayFailure(text, cfg)).toBe(true);
    expect(isGatewayFailure(text, { ...cfg, logins: "staged" })).toBe(true);
    expect(isGatewayFailure(text, { ...cfg, logins: "local" })).toBe(false);
  });
  // omp 18.19.0 bundle strings (pi-coding-agent dist/cli.js, the auth-gateway client), not captured live.
  it.each(["auth-gateway returned empty body", "auth-gateway stream failed", "auth-gateway 502", "No credential available for provider kimi-code"])("names the bundle text %s in gateway, never in local", (text) => {
    expect(isGatewayFailure(text, cfg)).toBe(true);
    expect(isGatewayFailure(text, { ...cfg, logins: "local" })).toBe(false);
  });
  it("does not claim a provider quota or a provider's own 401", () => {
    expect(isGatewayFailure("429 usage limit reached", cfg)).toBe(false);
    expect(isGatewayFailure("401 invalid_grant: please re-login", cfg)).toBe(false);
  });
});

describe("isGatewayFailure on a bad URL", () => {
  it("never matches every error through an empty host", () => {
    for (const gatewayUrl of ["localhost:18766", "127.0.0.1:18766", ""]) expect(isGatewayFailure("Codex usage limit", { ...cfg, gatewayUrl })).toBe(false);
  });
});

describe("config-root literal", () => {
  // Files that name ".omp" for a reason other than building a config-root path:
  const ALLOWED: Record<string, string> = {
    "src/omp/omp-gateway.ts": "the one owner of the omp root",
    "src/omp/protected-paths.ts": "HOME_SECRETS entry, and the workspace .omp segment check",
    "src/grow/flags.ts": "grow-dir overlap avoid-list, a deny not a read of the root"
  };
  it("appears in no src/ file outside the owner and the named exceptions", () => {
    const hits: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && readFileSync(p, "utf8").includes('".omp"')) hits.push(p.slice(process.cwd().length + 1));
      }
    };
    walk(join(process.cwd(), "src"));
    expect(hits.filter((h) => !(h in ALLOWED)).sort()).toEqual([]);
  });
});

describe("gateway token observer (every read registers the value with the broker)", () => {
  it("is told each distinct token once, from any read path, including a rotation", async () => {
    const { setGatewayTokenObserver, readGatewayToken, ompChildEnv, gatewayTokenPath } = await import("../../src/omp/omp-gateway.js");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, dirname } = await import("node:path");
    const { resolveOmpConfig } = await import("../../src/omp/omp-config.js");
    const root = mkdtempSync(join(tmpdir(), "houge-observer-")); const cfg = resolveOmpConfig({});
    const put = (t: string) => { const f = gatewayTokenPath(root, cfg); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, t, { mode: 0o600 }); };
    const seen: string[] = [];
    try {
      setGatewayTokenObserver((t) => seen.push(t));
      put("test-gateway-token-AAAAAAAAAA"); readGatewayToken(root, cfg); ompChildEnv(cfg, root);
      put("test-gateway-token-BBBBBBBBBB"); ompChildEnv(cfg, root);
      expect(seen).toEqual(["test-gateway-token-AAAAAAAAAA", "test-gateway-token-BBBBBBBBBB"]);
      setGatewayTokenObserver(() => { throw new Error("boom"); });
      expect(() => readGatewayToken(root, cfg)).not.toThrow();
    } finally { setGatewayTokenObserver(null); rmSync(root, { recursive: true, force: true }); }
  });
});
