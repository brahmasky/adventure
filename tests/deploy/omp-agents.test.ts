import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// P4 D11 task 9: the vault and gateway launchd agents and the setup script that renders them. The agents must carry no
// secret (the broker token is read by the wrapper at start), and a second setup run must change nothing (the token is
// the gateway's client credential: regenerating it would lock the daemon out until clients.json is rewritten).
const SCRIPT = "scripts/omp-gateway-setup.mjs";
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "houge-agents-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// Real (empty) executables: the script requires --omp-bin / --bun-bin to be absolute existing files.
let FX = "", OMP = "", BUN = "";
beforeAll(() => {
  FX = mkdtempSync(join(tmpdir(), "houge-fx-"));
  OMP = join(FX, "omp", "bin", "omp"); BUN = join(FX, "bun", "bin", "bun");
  for (const f of [OMP, BUN]) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 }); }
});
afterAll(() => rmSync(FX, { recursive: true, force: true }));

interface RunOpts { extra?: string[]; env?: Record<string, string>; noEnvFlag?: boolean; omp?: string; script?: string; allowWorktree?: boolean }
function run(root: string, agents: string, envText: string | null, o: RunOpts = {}) {
  const envFile = join(root, "fixture.env");
  if (envText !== null) writeFileSync(envFile, envText);
  const args = [o.script ?? SCRIPT, "--launch-agents-dir", agents, "--omp-bin", o.omp ?? OMP, "--bun-bin", BUN];
  if (!o.noEnvFlag) args.push("--env-file", envFile);
  if (o.allowWorktree !== false) args.push("--allow-worktree");
  return spawnSync("node", [...args, ...(o.extra ?? [])], { encoding: "utf8", env: { ...process.env, HOUGE_OMP_ROOT: root, ...o.env } });
}
const plist = (agents: string, name: string): string => readFileSync(join(agents, `com.houge.omp-${name}.plist`), "utf8");
const strings = (xml: string): string[] => [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? "");
const hashes = (...files: string[]): string[] => files.map((f) => createHash("sha256").update(readFileSync(f)).digest("hex"));

describe("omp-gateway-setup: rendered agents", () => {
  it("vault runs the broker on loopback under its own profile, kept alive, with bun on PATH", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "").status).toBe(0);
    const x = plist(agents, "vault");
    expect(strings(x).slice(strings(x).indexOf(OMP), strings(x).indexOf(OMP) + 6)).toEqual(
      [OMP, "--profile", "houge-vault", "auth-broker", "serve", "--bind=127.0.0.1:18765"]);
    expect(x).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(x).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(strings(x)).toContain(join(root, "profiles", "houge-vault"));
    expect(strings(x).find((s) => s.includes(join(FX, "bun", "bin")))).toBeDefined();
    expect(execFileSync("plutil", ["-lint", join(agents, "com.houge.omp-vault.plist")], { encoding: "utf8" })).toContain("OK");
  });
  it("gateway runs omp directly with the broker URL in its env and no token anywhere", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "").status).toBe(0);
    const x = plist(agents, "gateway");
    const s = strings(x), i = s.indexOf(OMP);
    expect(s.slice(i, i + 7)).toEqual([OMP, "--profile", "houge-gateway", "auth-gateway", "serve", "--bind=127.0.0.1:18766",
      `--clients=${join(root, "profiles", "houge-gateway", "clients.json")}`]);
    expect(x).toMatch(/<key>OMP_AUTH_BROKER_URL<\/key>\s*<string>http:\/\/127\.0\.0\.1:18765<\/string>/);
    expect(x).not.toContain("run-omp-gateway");
    expect(x).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(x).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(s).toContain(join(root, "profiles", "houge-gateway"));
    expect(s.find((v) => v.includes(join(FX, "bun", "bin")))).toBeDefined();
  });
  it("carries the Kimi endpoint overrides on both agents when .env sets them, on neither otherwise", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "OTHER_SECRET=zzz\nKIMI_CODE_BASE_URL=https://kimi.example/v1\nKIMI_CODE_OAUTH_HOST=https://auth.kimi.example\n").status).toBe(0);
    for (const n of ["vault", "gateway"]) {
      expect(plist(agents, n)).toMatch(/<key>KIMI_CODE_BASE_URL<\/key>\s*<string>https:\/\/kimi\.example\/v1<\/string>/);
      expect(plist(agents, n)).toMatch(/<key>KIMI_CODE_OAUTH_HOST<\/key>\s*<string>https:\/\/auth\.kimi\.example<\/string>/);
      expect(plist(agents, n)).not.toContain("zzz");
    }
    const root2 = tmp(), agents2 = tmp();
    run(root2, agents2, "OTHER=1\n");
    for (const n of ["vault", "gateway"]) expect(plist(agents2, n)).not.toContain("KIMI_CODE");
  });
  it("never puts any token in a plist: not the name, not the vault token, not the client token", () => {
    const root = tmp(), agents = tmp();
    mkdirSync(join(root, "profiles", "houge-vault"), { recursive: true });
    writeFileSync(join(root, "profiles", "houge-vault", "auth-broker.token"), "vault-tok-fixture-9f8e7d\n");
    expect(run(root, agents, "").status).toBe(0);
    const client = readFileSync(join(root, "profiles", "houge-gateway", "houge-client.token"), "utf8").trim();
    for (const n of ["vault", "gateway"]) {
      const x = plist(agents, n);
      expect(x).not.toContain("OMP_AUTH_BROKER_TOKEN");
      expect(x).not.toContain("vault-tok-fixture-9f8e7d");
      expect(x).not.toContain(client);
    }
  });
});

describe("omp-gateway-setup: the gateway reads the vault token from a file", () => {
  const link = (root: string): string => join(root, "profiles", "houge-gateway", "auth-broker.token");
  it("links it relatively to the vault's token, and a second run leaves it", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "").status).toBe(0);
    expect(lstatSync(link(root)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link(root))).toBe("../houge-vault/auth-broker.token");
    const ino = lstatSync(link(root)).ino;
    expect(run(root, agents, "").status).toBe(0);
    expect(lstatSync(link(root)).ino).toBe(ino);
  });
  it("refuses a different file already there, never overwrites it, and names paths not contents", () => {
    const root = tmp(), agents = tmp();
    mkdirSync(join(root, "profiles", "houge-gateway"), { recursive: true });
    writeFileSync(link(root), "precious-secret-xyz");
    const r = run(root, agents, "");
    expect(r.status).toBe(1);
    expect(readFileSync(link(root), "utf8")).toBe("precious-secret-xyz");
    expect(r.stdout + r.stderr).toContain(link(root));
    expect(r.stdout + r.stderr).not.toContain("precious-secret-xyz");
  });
  it("refuses a link pointing elsewhere", () => {
    const root = tmp(), agents = tmp();
    mkdirSync(join(root, "profiles", "houge-gateway"), { recursive: true });
    symlinkSync("/etc/hosts", link(root));
    expect(run(root, agents, "").status).toBe(1);
    expect(readlinkSync(link(root))).toBe("/etc/hosts");
  });
});

describe("omp-gateway-setup: token and clients", () => {
  it("writes the token and clients.json 0600, the hash matching, and a second run changes nothing", () => {
    const root = tmp(), agents = tmp();
    const gw = join(root, "profiles", "houge-gateway");
    const [tokenFile, clientsFile] = [join(gw, "houge-client.token"), join(gw, "clients.json")];
    const files = [tokenFile, clientsFile, join(agents, "com.houge.omp-vault.plist"), join(agents, "com.houge.omp-gateway.plist")];
    const first = run(root, agents, "");
    expect(first.status).toBe(0);
    for (const f of [tokenFile, clientsFile]) expect(statSync(f).mode & 0o777).toBe(0o600);
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const clients = JSON.parse(readFileSync(clientsFile, "utf8"));
    expect(clients).toEqual({ houge: { tokenSha256: createHash("sha256").update(token).digest("hex"),
      models: ["anthropic/*", "openai-codex/*", "google-antigravity/*", "kimi-code/*"] } });
    expect(first.stdout + first.stderr).not.toContain(token);
    const before = hashes(...files);
    const second = run(root, agents, "");
    expect(second.status).toBe(0);
    expect(hashes(...files)).toEqual(before);
    expect(second.stdout + second.stderr).not.toContain(token);
    expect(readdirSync(agents).sort()).toEqual(["com.houge.omp-gateway.plist", "com.houge.omp-vault.plist"]);
  });
  it("prints the two bootstrap lines instead of running them", () => {
    const root = tmp(), agents = tmp();
    const out = run(root, agents, "").stdout;
    expect(out.match(/launchctl bootstrap gui\/\$\(id -u\) .*com\.houge\.omp-(vault|gateway)\.plist/g)).toHaveLength(2);
  });
  it("--check-only writes nothing", () => {
    const root = tmp(), agents = tmp();
    run(root, agents, "", { extra: ["--check-only"] });
    expect(readdirSync(agents)).toEqual([]);
    expect(readdirSync(root).filter((f) => f !== "fixture.env")).toEqual([]);
  });
});

describe("omp-gateway-setup: clients.json must match the token", () => {
  const gwOf = (root: string): string => join(root, "profiles", "houge-gateway");
  it("a token regenerated alone leaves a stale hash: exit 1 naming both paths, clients.json untouched", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "").status).toBe(0);
    const clients = readFileSync(join(gwOf(root), "clients.json"), "utf8");
    rmSync(join(gwOf(root), "houge-client.token"));
    const r = run(root, agents, "");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(join(gwOf(root), "clients.json"));
    expect(r.stderr).toContain(join(gwOf(root), "houge-client.token"));
    expect(readFileSync(join(gwOf(root), "clients.json"), "utf8")).toBe(clients);
  });
  it.each([["invalid JSON", "not json"], ["no houge entry", '{"other":{"tokenSha256":"aa","models":[]}}']])("%s: exit 1, also with --check-only", (_n, body) => {
    const root = tmp(), agents = tmp();
    run(root, agents, "");
    writeFileSync(join(gwOf(root), "clients.json"), body);
    expect(run(root, agents, "").status).toBe(1);
    const c = run(root, tmp(), "", { extra: ["--check-only"] });
    expect(c.status).toBe(1);
    expect(readFileSync(join(gwOf(root), "clients.json"), "utf8")).toBe(body);
  });
  it("an empty token file is refused with advice that deletes both files", () => {
    const root = tmp(), agents = tmp();
    run(root, agents, "");
    writeFileSync(join(gwOf(root), "houge-client.token"), "");
    const r = run(root, agents, "");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/delete both/);
  });
});

describe("omp-gateway-setup: where it runs and what it is given", () => {
  it("refuses to render from a repo under .worktrees/ without --allow-worktree", () => {
    const root = tmp(), agents = tmp(), proj = tmp();
    const base = join(realpathSync(proj), ".worktrees", "x");
    mkdirSync(join(base, "scripts"), { recursive: true });
    copyFileSync(SCRIPT, join(base, "scripts", "omp-gateway-setup.mjs"));
    cpSync("deploy/launchd", join(base, "deploy", "launchd"), { recursive: true });
    const script = join(base, "scripts", "omp-gateway-setup.mjs");
    const refused = run(root, agents, "", { script, allowWorktree: false });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--allow-worktree");
    expect(readdirSync(agents)).toEqual([]);
    const ok = run(root, agents, "", { script });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`project dir: ${base}`);
  });
  it("takes the .env path from HOUGE_ENV_FILE, an explicit --env-file winning", () => {
    const root = tmp(), agents = tmp(), agents2 = tmp();
    const viaEnv = join(root, "via-env.env");
    writeFileSync(viaEnv, "KIMI_CODE_BASE_URL=https://from-env-var.example\n");
    expect(run(root, agents, null, { noEnvFlag: true, env: { HOUGE_ENV_FILE: viaEnv } }).status).toBe(0);
    expect(plist(agents, "vault")).toContain("https://from-env-var.example");
    run(root, agents2, "KIMI_CODE_BASE_URL=https://from-flag.example\n", { env: { HOUGE_ENV_FILE: viaEnv } });
    expect(plist(agents2, "vault")).toContain("https://from-flag.example");
    expect(plist(agents2, "vault")).not.toContain("from-env-var");
  });
  it("makes a profile dir that already exists 0755 owner-only", () => {
    const root = tmp(), agents = tmp();
    for (const p of ["houge-vault", "houge-gateway"]) { mkdirSync(join(root, "profiles", p), { recursive: true }); chmodSync(join(root, "profiles", p), 0o755); }
    expect(run(root, agents, "").status).toBe(0);
    for (const p of ["houge-vault", "houge-gateway"]) expect(statSync(join(root, "profiles", p)).mode & 0o777).toBe(0o700);
  });
  it("warns loudly that HOUGE_OMP_ROOT is set, since the agents and omp use ~/.omp", () => {
    const root = tmp();
    expect(run(root, tmp(), "").stderr).toMatch(/HOUGE_OMP_ROOT is set/);
  });
  it.each([["a relative path", "bin/omp"], ["a missing file", "/nonexistent/omp"]])("rejects --omp-bin as %s", (_n, bin) => {
    const root = tmp(), agents = tmp();
    const r = run(root, agents, "", { omp: bin });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--omp-bin");
    expect(readdirSync(agents)).toEqual([]);
  });
  it("escapes XML in an env value, keeps the logs in the profile dir, and lints", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "KIMI_CODE_BASE_URL=https://k.example/?a=1&b=<2>\n").status).toBe(0);
    for (const n of ["vault", "gateway"]) {
      const x = plist(agents, n);
      expect(x).toContain("https://k.example/?a=1&amp;b=&lt;2&gt;");
      expect(execFileSync("plutil", ["-lint", join(agents, `com.houge.omp-${n}.plist`)], { encoding: "utf8" })).toContain("OK");
      const logs = [...x.matchAll(/<key>Standard(?:Out|Error)Path<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? "");
      expect(logs).toHaveLength(2);
      for (const l of logs) expect(l.startsWith(join(root, "profiles", `houge-${n}`) + "/")).toBe(true);
    }
  });
});
