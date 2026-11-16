import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain .mjs script, no declarations
import { ompProcessesFor, runPurge } from "../../scripts/omp-store-purge.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const TOKEN_A = "sk-ant-ort01-" + "A1b2C3d4E5".repeat(4);
const TOKEN_B = "ya29." + "Zz9Yy8Xx7W".repeat(3);
const probes = (over: Record<string, unknown> = {}) => ({ psLines: () => [], lsofPids: () => [], daemonRunning: () => false, ...over });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A WAL store with two rows (one soft-deleted). Returns the root and the three file paths. The live writer is
 *  still open when the files are copied, so the copy is a crash-state image whose -wal holds the token bytes. */
function fixture() {
  const src = mkdtempSync(join(tmpdir(), "purge-src-"));
  const root = mkdtempSync(join(tmpdir(), "purge-root-"));
  dirs.push(src, root);
  const agent = join(root, "profiles", "houge", "agent");
  mkdirSync(agent, { recursive: true });
  const live = new DatabaseSync(join(src, "agent.db"));
  live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  live.exec("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT, disabled_cause TEXT)");
  const ins = live.prepare("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (?,?,?,?)");
  ins.run("anthropic", "oauth", JSON.stringify({ access: TOKEN_A, refresh: "refresh-secret-value-0123456789", expires: 5 }), null);
  ins.run("openai-codex", "oauth", JSON.stringify({ access: TOKEN_B, refresh: "codex-refresh-secret-abcdefghij" }), "soft deleted");
  const db = join(agent, "agent.db");
  for (const s of ["", "-wal", "-shm"]) if (existsSync(join(src, `agent.db${s}`))) copyFileSync(join(src, `agent.db${s}`), `${db}${s}`);
  live.close();
  return { root, db, files: [db, `${db}-wal`, `${db}-shm`] };
}
const has = (p: string, s: string) => existsSync(p) && readFileSync(p, "latin1").includes(s);

describe("ompProcessesFor", () => {
  it("matches the profile as a whole word so the vault and gateway profiles never block a purge", () => {
    const lines = ["1 omp --profile houge-vault auth-broker serve", "2 omp --profile houge-gateway auth-gateway serve", "3 omp --profile houge --mode rpc", "4 omp --profile=houge"];
    expect(ompProcessesFor("houge", lines)).toEqual([lines[2], lines[3]]);
  });
});

describe("omp-store-purge", () => {
  it("fixture puts token bytes in the -wal before the purge (the test proves something)", () => {
    const f = fixture();
    expect(has(`${f.db}-wal`, TOKEN_A)).toBe(true);
  });

  it("dry run reports counts per provider, changes nothing and prints no data", () => {
    const f = fixture();
    const before = readFileSync(f.db);
    const r = runPurge(["--profile", "houge"], { HOUGE_OMP_ROOT: f.root }, probes());
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/anthropic\D+1/);
    expect(r.out).toMatch(/openai-codex\D+1/);
    expect(r.out).not.toContain(TOKEN_A);
    expect(r.out).not.toContain("sk-ant");
    expect(readFileSync(f.db).equals(before)).toBe(true);
    expect(new DatabaseSync(f.db, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM auth_credentials").get().n).toBe(2);
  });

  it("--yes hard-deletes every row (soft-deleted too) and no token or marker byte survives in db, -wal or -shm", () => {
    const f = fixture();
    const markers = [TOKEN_A.slice(0, 16), TOKEN_B.slice(0, 16), "refresh-secret-v", "codex-refresh-se"];
    for (const m of markers.slice(0, 2)) expect(f.files.some((p) => has(p, m))).toBe(true);
    const r = runPurge(["--profile", "houge", "--yes"], { HOUGE_OMP_ROOT: f.root }, probes());
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(TOKEN_A);
    expect(new DatabaseSync(f.db, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM auth_credentials").get().n).toBe(0);
    for (const m of markers) for (const p of f.files) expect(has(p, m), `${m} in ${p}`).toBe(false);
  });

  it("refuses, naming the cause and changing nothing, when a planner process, an lsof holder or the daemon is up", () => {
    const f = fixture();
    const before = readFileSync(f.db);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ psLines: () => ["77 /usr/bin/omp --profile houge --mode rpc"] }, /process/],
      [{ lsofPids: () => ["4242"] }, /4242/],
      [{ daemonRunning: () => true }, /daemon/]
    ];
    for (const [over, re] of cases) {
      const r = runPurge(["--profile", "houge", "--yes"], { HOUGE_OMP_ROOT: f.root }, probes(over));
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(re);
      expect(r.out).not.toContain(TOKEN_A);
    }
    expect(readFileSync(f.db).equals(before)).toBe(true);
  });

  it("exits 1 when a leftover remains: a token pattern in a sibling file of the store", () => {
    const f = fixture();
    const probe = probes({ afterPurge: () => require("node:fs").appendFileSync(`${f.db}-wal`, TOKEN_A) });
    const r = runPurge(["--profile", "houge", "--yes"], { HOUGE_OMP_ROOT: f.root }, probe);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/leftover|LEFTOVER/);
  });

  it("rejects a profile that is not a plain lowercase name, so it cannot inject into the process regex", () => {
    const f = fixture();
    for (const bad of ["a.*", "houge|x", "../x", "Houge", ""]) {
      expect(runPurge(["--profile", bad], { HOUGE_OMP_ROOT: f.root }, probes()).code).toBe(2);
    }
  });

  it("the CLI entry point exits 2 on an unknown flag, before touching anything", () => {
    const f = fixture();
    const r = spawnSync("node", ["scripts/omp-store-purge.mjs", "--profile", "houge", "--bogus"], { env: { ...process.env, HOUGE_OMP_ROOT: f.root }, encoding: "utf8" });
    expect(r.status).toBe(2);
  });
});
