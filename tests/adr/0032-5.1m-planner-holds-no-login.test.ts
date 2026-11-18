import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHILD_ENV_NEVER } from "../../src/omp/child-env.js";
import { HOUGE_CONFIG_YML } from "../../src/omp/omp-config-overlay.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { checkPlannerStore, plannerStorePath } from "../../src/omp/omp-store-check.js";
import { OMP_GATEWAY_TOKEN_ENV, ompChildEnv, plannerTokenPath, renderRoutingYml } from "../../src/omp/omp-gateway.js";
import { renderSeatbelt } from "../../src/omp/seatbelt.js";

// ADR 0032 5.1 (m): the planner's profile holds no model login; every omp child reaches the providers through the auth
// gateway with a scoped token read from a denied file; the gateway's own env holds no token. Hermetic: no real ~/.omp.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
const ctx = { home: "/Users/p", repo: "/Users/p/Projects/adventure", data: "/Users/p/Projects/adventure", ompProfile: "houge", ompRoot: "/Users/p/.omp", ompOtherProfiles: ["houge-vault", "houge-gateway"] };
const read = (p: string): string => readFileSync(join(process.cwd(), p), "utf8");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("ADR 0032 5.1 (m): rendered planner profile", () => {
  const sb = renderSeatbelt(ctx).planner.split("\n");
  const idx = (needle: string, from = 0): number => sb.findIndex((l, i) => i >= from && l.includes(needle));

  it("denies ~/.omp, then re-allows read of the profile, then only state write-allows, then the pins", () => {
    const deny = idx('(deny file-read* file-write* (subpath "/Users/p/.omp"))');
    const readAllow = idx('(allow file-read* (subpath "/Users/p/.omp/profiles/houge"))');
    const writeAllows = sb.map((l, i) => (l.startsWith("(allow file-write*") && l.includes("/.omp/profiles/") ? i : -1)).filter((i) => i >= 0);
    const pin = idx('(deny file-write* (literal "/Users/p/.omp/profiles/houge"))');
    expect(deny).toBeGreaterThan(-1);
    expect(readAllow).toBeGreaterThan(deny);
    expect(writeAllows.length).toBeGreaterThan(0);
    for (const i of writeAllows) { expect(i).toBeGreaterThan(readAllow); expect(i).toBeLessThan(pin); }
    expect(pin).toBeGreaterThan(Math.max(...writeAllows));
  });
  // Rendered allows are mostly regexes with an escaped dot (`\.omp`, `models\.db`): read them with the escapes removed, or a
  // name like `models.yml` slips past a plain-text match.
  const plain = (l: string): string => l.replace(/\\/g, "");
  const ompAllows = sb.filter((l) => l.startsWith("(allow") && /\\?\.omp/.test(l)).map(plain);
  it("no allow names a config, code or other-profile path, in plain or regex form", () => {
    expect(ompAllows.length).toBeGreaterThan(5);
    for (const l of ompAllows) {
      expect(l, l).not.toMatch(/houge-vault|houge-gateway|\/\.omp\/agent|models\.yml|config\.yml|\.env|extensions|plugins|hooks|rules|skills|mcp\.json|secrets\.yml|clients\.json|\.token/);
    }
  });
  it("the write allows under ~/.omp are exactly omp's measured state, a literal list written here", () => {
    const profile = "/Users/p/.omp/profiles/houge";
    const expected = [
      ...["agent/agent.db(-wal|-shm)?", "agent/agent.db.reset-[0-9a-f]+.lock", "agent/models.db(-wal|-shm)?", "agent/skill-descriptions.db(-wal|-shm)?", "agent/history.db(-wal|-shm)?"]
        .map((f) => `(allow file-write* (regex #"^${profile}/${f}$"))`),
      ...["agent/sessions", "agent/custom-session-files", "agent/blobs", "cache", "logs", "run"].map((d) => `(allow file-write* (subpath "${profile}/${d}"))`)
    ];
    expect(ompAllows.filter((l) => l.startsWith("(allow file-write*"))).toEqual(expected);
  });
  it("the shell profile has no allow in ~/.omp at all", () => {
    expect(renderSeatbelt(ctx).shell.split("\n").filter((l) => l.startsWith("(allow") && l.includes("/.omp/profiles"))).toEqual([]);
  });
});

describe("ADR 0032 5.1 (m): token rules", () => {
  it("HOUGE_OMP_GATEWAY_TOKEN is in CHILD_ENV_NEVER, so no passthrough hands it to a child", () => {
    expect(CHILD_ENV_NEVER.has("HOUGE_OMP_GATEWAY_TOKEN")).toBe(true);
  });
  // Task 14: any same-user process reads another's env (sysctl kern.procargs2), so the token reaches omp from a file it reads itself.
  it("no omp child env carries the token, even when the daemon env holds it and passthrough names it", () => {
    const root = mkdtempSync(join(tmpdir(), "houge-adr-tok-")); dirs.push(root);
    const cfg = resolveOmpConfig({});
    const tokenFile = join(root, "profiles", cfg.gatewayProfile, "houge-client.token");
    mkdirSync(join(tokenFile, ".."), { recursive: true });
    writeFileSync(tokenFile, "adr-token-0123456789abcdef", { mode: 0o600 });
    const saved = process.env[OMP_GATEWAY_TOKEN_ENV];
    process.env[OMP_GATEWAY_TOKEN_ENV] = "adr-token-0123456789abcdef";
    try {
      const env = ompChildEnv({ ...cfg, envPassthrough: [OMP_GATEWAY_TOKEN_ENV] }, root);
      expect(Object.keys(env)).not.toContain(OMP_GATEWAY_TOKEN_ENV);
      expect(Object.values(env)).not.toContain("adr-token-0123456789abcdef");
    } finally { if (saved === undefined) delete process.env[OMP_GATEWAY_TOKEN_ENV]; else process.env[OMP_GATEWAY_TOKEN_ENV] = saved; }
  });
  it("the routing reads the key with `!cat` of the planner profile's token file, never an env name", () => {
    const cfg = resolveOmpConfig({});
    const y = renderRoutingYml(cfg, "/Users/p/.omp");
    expect(plannerTokenPath("/Users/p/.omp", cfg)).toBe("/Users/p/.omp/profiles/houge/agent/houge-gateway.token");
    expect(y.match(/apiKey: "!cat '\/Users\/p\/\.omp\/profiles\/houge\/agent\/houge-gateway\.token'"/g)).toHaveLength(3);
    expect(y).not.toContain(OMP_GATEWAY_TOKEN_ENV);
  });
  it("planner.sb gives the planner no write to the token file: no write allow matches it, and the shell profile has no .omp allow", () => {
    const target = "/Users/p/.omp/profiles/houge/agent/houge-gateway.token";
    const planner = renderSeatbelt(ctx).planner.split("\n").filter((l) => l.startsWith("(allow file-write*"));
    for (const l of planner) {
      const re = /\(regex #"([^"]*)"\)/.exec(l);
      const sub = /\(subpath "([^"]*)"\)/.exec(l);
      if (re) expect(new RegExp(re[1]!).test(target), l).toBe(false);
      if (sub) expect(target === sub[1] || target.startsWith(`${sub[1]}/`) && sub[1]!.startsWith("/Users/p/.omp"), l).toBe(false);
    }
  });
  it("logins default to gateway; an unknown value stays gateway (fail secure)", () => {
    expect(resolveOmpConfig({}).logins).toBe("gateway");
    expect(resolveOmpConfig({ HOUGE_OMP_LOGINS: "nonsense" }).logins).toBe("gateway");
  });
  it("the gateway agent's launchd env holds no token and no wrapper script runs it", () => {
    const t = read("deploy/launchd/com.houge.omp-gateway.plist.template");
    const env = t.slice(t.indexOf("<key>EnvironmentVariables</key>"), t.indexOf("</dict>", t.indexOf("<key>EnvironmentVariables</key>")));
    expect([...env.matchAll(/<key>([^<]*)<\/key>/g)].map((m) => m[1]).filter((k) => k !== "EnvironmentVariables")).toEqual(["PATH", "OMP_AUTH_BROKER_URL"]);
    expect(t).not.toMatch(/<key>OMP_AUTH_BROKER_TOKEN<\/key>/);
    expect(t).not.toMatch(/\.sh<|run-omp-gateway|wrapper/);
    expect(t).toContain("<string>auth-gateway</string>");
  });
  it("both omp launchd templates carry no OMP_AUTH_BROKER_TOKEN value", () => {
    for (const n of ["com.houge.omp-gateway.plist.template", "com.houge.omp-vault.plist.template"]) {
      expect(read(`deploy/launchd/${n}`), n).not.toMatch(/<key>OMP_AUTH_BROKER_TOKEN<\/key>/);
    }
  });
});

/** Every file in src/ and scripts/ that names `"--profile",` as a spawn argument (a CLI flag parsed by a script is not that shape). */
function profileSpawnSites(): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|mjs)$/.test(e) && /["']--profile["']\s*,/.test(readFileSync(p, "utf8"))) out.push(p);
    }
  };
  for (const d of ["src", "scripts"]) walk(join(process.cwd(), d));
  return out.map((p) => p.slice(process.cwd().length + 1)).sort();
}

/** Source without comments (a `//` only where whitespace precedes it, so a URL in a string survives). */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
/** What an `env:` option may be built from: the child env helper's result, or an object that spreads one (never process.env). */
const ENV_VALUE = /^(\{\s*\.\.\.(?!process\.env)[\w.]*[eE]nv\b|\{\s*\.\.\.this\.childEnv\(\)|ENV\b|env\b|(g\.m\.)?ompChildEnv\()/;

describe("ADR 0032 5.1 (m): every omp child env goes through ompChildEnv", () => {
  it("each --profile spawn site calls ompChildEnv in code, and every env it hands a child comes from it", () => {
    const sites = profileSpawnSites();
    expect(sites.length).toBeGreaterThan(3); // the scan finds the sites it should
    for (const f of sites) {
      const c = code(read(f));
      expect(c, `${f}: ompChildEnv( must be called in code, not only named in a comment`).toContain("ompChildEnv(");
      expect(c, f).not.toMatch(/buildChildEnv\(/);
      for (const m of c.matchAll(/\b(?:const|let)\s+(env|ENV)\s*=\s*([^;\n]*)/g)) {
        expect(m[2], `${f}: \`${m[1]} =\` must come from ompChildEnv`).toMatch(/ompChildEnv\(|\.\.\.this\.childEnv\(\)/);
      }
      for (const m of c.matchAll(/\benv:\s*(.{0,60})/g)) {
        const inSpawn = /\b(spawn|spawnSync|execFile|execFileSync|execFileAsync|exec)\(/.test(c.slice(Math.max(0, m.index - 500), m.index)); // an `env:` option of some other call is not a child env
        if (inSpawn) expect(m[1], `${f}: env: ${m[1]}`).toMatch(ENV_VALUE);
      }
    }
  });
  it("the version check spawns bare omp: no profile, no gateway token", () => {
    const v = read("src/omp/omp-version.ts");
    expect(v).not.toMatch(/--profile|ompChildEnv|GATEWAY_TOKEN/);
  });
  // Named non-spawn exceptions: scripts that only parse or grep for "--profile" (omp-store-purge.mjs reads its own flag and
  // matches ps lines; live-gate-omp.mjs greps ps output; live-gate-credential-isolation.mjs parses its own flag).
});

describe("ADR 0032 5.1 (m): store check and overlay", () => {
  const SCHEMA = "CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)";
  const gateway = { logins: "gateway", profile: "houge" } as const;
  function fixture(rows: Array<[string, string | null]>, schema: string | null = SCHEMA): string {
    const root = mkdtempSync(join(tmpdir(), "houge-adr-m-")); dirs.push(root);
    mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
    const db = new DatabaseSync(plannerStorePath(root, "houge"));
    if (schema) db.exec(schema);
    rows.forEach(([provider, cause], i) => db.exec(`INSERT INTO auth_credentials VALUES ('${i}','${provider}','{}',${cause === null ? "NULL" : `'${cause}'`},${i})`));
    db.close();
    return root;
  }
  it("a soft-deleted row is not ok: it still holds the token", () => {
    expect(checkPlannerStore(gateway, fixture([["anthropic", "logout"]]), { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_has_credentials" });
  });
  it("an mcp_oauth row is not ok (ADR 0025: no Workspace grant in omp)", () => {
    expect(checkPlannerStore(gateway, fixture([["mcp_oauth:workspace", null]]), { force: true })).toMatchObject({ ok: false, count: { mcpOauth: 1 } });
  });
  it("a store file without the table is not ok (fail closed)", () => {
    expect(checkPlannerStore(gateway, fixture([], "CREATE TABLE other (x INTEGER)"), { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
  });
  it("an empty store is ok", () => { expect(checkPlannerStore(gateway, fixture([]), { force: true }).ok).toBe(true); });
  it("HOUGE_CONFIG_YML names no MCP server", () => {
    expect(HOUGE_CONFIG_YML).not.toMatch(/servers:|mcpServers/);
  });
  it("the ADR states the rule and closes D11", () => {
    const adr = read("docs/decisions/0032-omp-runtime-consolidated.md");
    expect(adr).toContain("(m) *Added 2026-11-13:* the planner holds no model login");
    expect(adr).toContain("tests/adr/0032-5.1m-planner-holds-no-login.test.ts");
    expect(adr).toMatch(/\| D11 \|[^\n]*\*\*closed\*\* \(2026-11-13, spec 2026-11-13-p4-d11\)/);
  });
});
