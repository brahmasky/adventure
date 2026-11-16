import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// P4 D11 task 9: the vault and gateway launchd agents and the setup script that renders them. The agents must carry no
// secret (the broker token is read by the wrapper at start), and a second setup run must change nothing (the token is
// the gateway's client credential: regenerating it would lock the daemon out until clients.json is rewritten).
const SCRIPT = "scripts/omp-gateway-setup.mjs";
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "houge-agents-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(root: string, agents: string, envText: string | null, extra: string[] = []) {
  const envFile = join(root, "fixture.env");
  if (envText !== null) writeFileSync(envFile, envText);
  return spawnSync("node", [SCRIPT, "--launch-agents-dir", agents, "--omp-bin", "/fx/omp/bin/omp", "--bun-bin", "/fx/bun/bin/bun",
    "--env-file", envFile, ...extra], { encoding: "utf8", env: { ...process.env, HOUGE_OMP_ROOT: root } });
}
const plist = (agents: string, name: string): string => readFileSync(join(agents, `com.houge.omp-${name}.plist`), "utf8");
const strings = (xml: string): string[] => [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? "");
const hashes = (...files: string[]): string[] => files.map((f) => createHash("sha256").update(readFileSync(f)).digest("hex"));

describe("omp-gateway-setup: rendered agents", () => {
  it("vault runs the broker on loopback under its own profile, kept alive, with bun on PATH", () => {
    const root = tmp(), agents = tmp();
    expect(run(root, agents, "").status).toBe(0);
    const x = plist(agents, "vault");
    expect(strings(x).slice(strings(x).indexOf("/fx/omp/bin/omp"), strings(x).indexOf("/fx/omp/bin/omp") + 6)).toEqual(
      ["/fx/omp/bin/omp", "--profile", "houge-vault", "auth-broker", "serve", "--bind=127.0.0.1:18765"]);
    expect(x).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(x).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(strings(x)).toContain(join(root, "profiles", "houge-vault"));
    expect(strings(x).find((s) => s.includes("/fx/bun/bin"))).toBeDefined();
    expect(execFileSync("plutil", ["-lint", join(agents, "com.houge.omp-vault.plist")], { encoding: "utf8" })).toContain("OK");
  });
  it("gateway runs the wrapper, is handed omp by the plist, and works from its own profile dir", () => {
    const root = tmp(), agents = tmp();
    run(root, agents, "");
    const x = plist(agents, "gateway");
    expect(strings(x).some((s) => s.endsWith("/deploy/launchd/run-omp-gateway.sh"))).toBe(true);
    expect(x).toMatch(/<key>OMP<\/key>\s*<string>\/fx\/omp\/bin\/omp<\/string>/);
    expect(x).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(x).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(strings(x)).toContain(join(root, "profiles", "houge-gateway"));
    expect(strings(x).find((s) => s.includes("/fx/bun/bin"))).toBeDefined();
  });
  it("carries the Kimi endpoint overrides on both agents when .env sets them, on neither otherwise", () => {
    const root = tmp(), agents = tmp();
    run(root, agents, "OTHER_SECRET=zzz\nKIMI_CODE_BASE_URL=https://kimi.example/v1\nKIMI_CODE_OAUTH_HOST=https://auth.kimi.example\n");
    for (const n of ["vault", "gateway"]) {
      expect(plist(agents, n)).toMatch(/<key>KIMI_CODE_BASE_URL<\/key>\s*<string>https:\/\/kimi\.example\/v1<\/string>/);
      expect(plist(agents, n)).toMatch(/<key>KIMI_CODE_OAUTH_HOST<\/key>\s*<string>https:\/\/auth\.kimi\.example<\/string>/);
      expect(plist(agents, n)).not.toContain("zzz");
    }
    const root2 = tmp(), agents2 = tmp();
    run(root2, agents2, "OTHER=1\n");
    for (const n of ["vault", "gateway"]) expect(plist(agents2, n)).not.toContain("KIMI_CODE");
  });
  it("never puts the broker token in a plist", () => {
    const root = tmp(), agents = tmp();
    run(root, agents, "");
    for (const n of ["vault", "gateway"]) expect(plist(agents, n)).not.toContain("OMP_AUTH_BROKER_TOKEN");
  });
});

describe("run-omp-gateway.sh", () => {
  const sh = readFileSync("deploy/launchd/run-omp-gateway.sh", "utf8");
  it("reads the broker token at start, exports it and the URL, and execs the gateway on loopback", () => {
    expect(sh).toContain("set -euo pipefail");
    expect(sh).toContain('OMP_AUTH_BROKER_TOKEN="$(cat "$HOME/.omp/profiles/houge-vault/auth-broker.token")"');
    expect(sh).toMatch(/^export OMP_AUTH_BROKER_TOKEN$/m); // assigned alone is not inherited by the exec'd child
    expect(sh).toContain("export OMP_AUTH_BROKER_URL=http://127.0.0.1:18765");
    expect(sh).toContain('exec "$OMP" --profile houge-gateway auth-gateway serve --bind=127.0.0.1:18766 --clients="$HOME/.omp/profiles/houge-gateway/clients.json"');
  });
  it("hands the child the token and fails loud when OMP is unset", () => {
    const home = tmp(), bin = tmp();
    execFileSync("mkdir", ["-p", join(home, ".omp/profiles/houge-vault")]);
    writeFileSync(join(home, ".omp/profiles/houge-vault/auth-broker.token"), "tok-fixture\n");
    writeFileSync(join(bin, "omp"), '#!/bin/sh\necho "url=$OMP_AUTH_BROKER_URL tok=$OMP_AUTH_BROKER_TOKEN args=$*"\n', { mode: 0o755 });
    const ok = spawnSync("bash", ["deploy/launchd/run-omp-gateway.sh"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home, OMP: join(bin, "omp") } });
    expect(ok.stdout).toContain("url=http://127.0.0.1:18765 tok=tok-fixture args=--profile houge-gateway auth-gateway serve");
    const bad = spawnSync("bash", ["deploy/launchd/run-omp-gateway.sh"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
    expect(bad.status).not.toBe(0);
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
    run(root, agents, "", ["--check-only"]);
    expect(readdirSync(agents)).toEqual([]);
    expect(readdirSync(root).filter((f) => f !== "fixture.env")).toEqual([]);
  });
});
