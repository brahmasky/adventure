import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain .mjs script, no declarations
import { makeProbes, ompProcessesFor, runPurge, runPurgeWith } from "../../scripts/omp-store-purge.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const TOKEN_A = "sk-ant-ort01-" + "A1b2C3d4E5".repeat(4);
const TOKEN_B = "ya29." + "Zz9Yy8Xx7W".repeat(3);
const PLAIN = "plainsecretvalue-0123456789"; // matches no TOKEN_PATTERN: only a marker can catch it
const SECRETS = [TOKEN_A, TOKEN_B, "refresh-secret-value-0123456789", "codex-refresh-secret-abcdefghij", PLAIN];
const MARKERS = SECRETS.map((s) => s.slice(0, 16));
const SELF = `${process.pid} ${process.ppid} node /w/scripts/omp-store-purge.mjs --profile houge --yes`;
const probes = (over: Record<string, unknown> = {}) => ({ psLines: () => [SELF], lsofPids: () => [], daemonRunning: () => false, ...over });
const OMP_LINE = "77 1 bun /Users/p/.bun/bin/omp --profile houge --mode rpc";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A WAL store with three rows (one soft-deleted). The live writer is still open when the files are copied, so the
 *  copy is a crash-state image whose -wal holds the token bytes. */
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
  ins.run("anthropic", "oauth", JSON.stringify({ access: TOKEN_A, refresh: SECRETS[2], expires: 5 }), null);
  ins.run("openai-codex", "oauth", JSON.stringify({ access: TOKEN_B, refresh: SECRETS[3] }), "soft deleted");
  ins.run("kimi-code", "apikey", JSON.stringify({ key: PLAIN }), null);
  const db = join(agent, "agent.db");
  for (const s of ["", "-wal", "-shm"]) if (existsSync(join(src, `agent.db${s}`))) copyFileSync(join(src, `agent.db${s}`), `${db}${s}`);
  live.close();
  return { root, agent, db, files: [db, `${db}-wal`, `${db}-shm`] as [string, string, string] };
}
const has = (p: string, s: string) => existsSync(p) && readFileSync(p, "latin1").includes(s);
const rowCount = (db: string) => new DatabaseSync(db, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM auth_credentials").get().n;
const run = (f: { root: string }, args: string[], over: Record<string, unknown> = {}, hooks = {}) =>
  runPurgeWith(["--profile", "houge", ...args], { HOUGE_OMP_ROOT: f.root }, probes(over), hooks);
const noSecret = (out: string) => { for (const s of [...SECRETS, ...MARKERS, "sk-ant", "ya29"]) expect(out).not.toContain(s); };

describe("ompProcessesFor", () => {
  const self = `${process.pid} ${process.ppid} node /w/scripts/omp-store-purge.mjs --profile houge --yes`;
  it("matches the command position of real omp shapes; vault, gateway, the script, its wrappers and look-alikes never match", () => {
    const hit = [
      "3 1 /Users/p/.bun/bin/omp --profile houge --mode rpc",
      "4 1 bun /Users/p/.bun/bin/omp --profile houge --mode rpc --config /x",
      "5 1 bun /Users/p/.bun/bin/omp --profile=houge",
      "6 1 /usr/bin/sandbox-exec -f /x/planner.sb /Users/p/.bun/bin/omp --profile houge --mode rpc",
      "7 1 /usr/bin/sandbox-exec -f /x/planner.sb bun /Users/p/.bun/bin/omp --profile houge --mode rpc",
      "8 1 node /usr/local/bin/omp --profile houge",
      "9 1 env FOO=bar -i /Users/p/.bun/bin/omp --profile houge",
      "10 1 bun /x/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js --profile houge"
    ];
    const miss = [
      "23083 1 bun /Users/p/.bun/bin/omp --profile houge-vault auth-broker serve --bind=127.0.0.1:18765",
      "49570 1 bun /Users/p/.bun/bin/omp --profile houge-gateway auth-gateway serve",
      `100 1 /bin/zsh -c pgrep -fl omp && node /w/scripts/omp-store-purge.mjs --profile houge --yes`,
      "101 1 node /w/scripts/omp-store-purge.mjs --profile houge",
      "102 1 aws s3 ls --profile houge",
      "103 1 vim omp --profile houge"
    ];
    expect(ompProcessesFor("houge", [self, ...hit, ...miss])).toEqual(hit);
  });
  it("skips only the script's own pid: an omp ancestor on the profile still refuses", () => {
    const lines = [`${process.pid} 40 node purge.mjs --profile houge`, `40 1 bun /u/.bun/bin/omp --profile houge`, `30 1 bun /u/.bun/bin/omp --profile houge`];
    expect(ompProcessesFor("houge", lines, process.pid)).toEqual([lines[1], lines[2]]);
  });
  it("throws when the ps output does not contain the script's own pid (empty, unparseable, truncated)", () => {
    for (const lines of [[], ["garbage"], ["3 1 omp --profile houge-vault"]]) expect(() => ompProcessesFor("houge", lines, process.pid)).toThrow(/own pid/);
  });
});

describe("probes fail closed (recorded exec outputs)", () => {
  const ex = (status: number | null, stdout = "", stderr = "", error?: Error) => () => ({ status, stdout, stderr, error });
  it("launchctl: not running only on 113 + Could not find service", () => {
    const p = (e: unknown) => makeProbes(e as never);
    expect(p(ex(113, "", 'Bad request.\nCould not find service "x" in domain for user gui: 501')).daemonRunning()).toBe(false);
    expect(p(ex(0, "state = running\n\tpid = 412\n")).daemonRunning()).toBe(true);
    expect(p(ex(0, "state = not running\n")).daemonRunning()).toBe(true); // loaded, KeepAlive may respawn it
    expect(() => p(ex(112, "", "Could not find domain for user gui: 987654")).daemonRunning()).toThrow();
    expect(() => p(ex(125, "", "Could not print domain: 125")).daemonRunning()).toThrow();
    expect(() => p(ex(113, "", "something else")).daemonRunning()).toThrow();
    expect(() => p(ex(null, "", "", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))).daemonRunning()).toThrow();
    expect(() => p(ex(null, "", "", Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }))).daemonRunning()).toThrow();
  });
  it("lsof: no holder only on exit 1 with empty stdout and stderr", () => {
    const f = fixture();
    const p = (e: unknown) => makeProbes(e as never);
    expect(p(ex(1)).lsofPids(f.files)).toEqual([]);
    expect(p(ex(0, "123\n456\n")).lsofPids(f.files)).toEqual(["123", "456"]);
    expect(p(ex(1, "123\n")).lsofPids(f.files)).toEqual(["123"]);
    expect(() => p(ex(1, "", "lsof: status error on x")).lsofPids(f.files)).toThrow();
    expect(() => p(ex(0, "")).lsofPids(f.files)).toThrow();
    expect(() => p(ex(2, "", "boom")).lsofPids(f.files)).toThrow();
    expect(() => p(ex(null, "", "", Object.assign(new Error("t"), { code: "ETIMEDOUT" }))).lsofPids(f.files)).toThrow();
    const seen: string[] = [];
    makeProbes(((file: string) => { seen.push(file); return { status: 1, stdout: "", stderr: "" }; }) as never).lsofPids(f.files);
    expect(seen).toEqual(["/usr/sbin/lsof"]);
  });
  it("ps: any failure throws; absolute binaries and a 10 s timeout on every call", () => {
    const calls: Array<[string, string[], { timeout: number }]> = [];
    const rec = (file: string, args: string[], opts: { timeout: number }) => { calls.push([file, args, opts]); return { status: 0, stdout: "  1 0 launchd\n  2 1 omp\n", stderr: "" }; };
    const p = makeProbes(rec as never);
    expect(p.psLines()).toEqual(["  1 0 launchd", "  2 1 omp"]);
    p.daemonRunning();
    expect(calls[0]!.slice(0, 2)).toEqual(["/bin/ps", ["-axo", "pid=,ppid=,args="]]);
    expect(calls[1]![0]).toBe("/bin/launchctl");
    expect(calls.every((c) => c[2].timeout === 10_000)).toBe(true);
    expect(() => makeProbes(ex(1, "", "ps failed") as never).psLines()).toThrow();
  });
});

describe("omp-store-purge", () => {
  it("fixture puts token bytes in the -wal before the purge (the test proves something)", () => {
    expect(has(fixture().files[1], TOKEN_A)).toBe(true);
  });

  it("dry run reports counts per provider, prints no secret or marker, and leaves agent.db and -wal byte-identical", () => {
    const f = fixture();
    const before = [readFileSync(f.db), readFileSync(f.files[1])];
    const r = run(f, []);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/anthropic\D+1/);
    expect(r.out).toMatch(/openai-codex\D+1/);
    noSecret(r.out);
    expect(readFileSync(f.db).equals(before[0]!)).toBe(true);
    expect(readFileSync(f.files[1]).equals(before[1]!)).toBe(true);
    expect(rowCount(f.db)).toBe(3);
  });

  it("dry run and --yes both warn about a profile .env, naming its path and printing no content", () => {
    const f = fixture();
    writeFileSync(join(f.root, "profiles", "houge", ".env"), "ANTHROPIC_API_KEY=sk-not-printed-0123456789\n");
    for (const args of [[], ["--yes"]]) {
      const r = run(f, args);
      expect(r.out).toMatch(/WARNING: the profile holds a \.env at .*profiles\/houge\/\.env/);
      expect(r.out).not.toContain("sk-not-printed");
    }
    expect(run(fixture(), []).out).not.toMatch(/\.env/);
  });

  it("--yes hard-deletes every row (soft-deleted too); no token or marker byte survives in any agent.db* file; output is clean", () => {
    const f = fixture();
    const r = run(f, ["--yes"]);
    expect(r.code).toBe(0);
    noSecret(r.out);
    expect(rowCount(f.db)).toBe(0);
    for (const m of [...MARKERS, TOKEN_A, TOKEN_B]) for (const p of f.files) expect(has(p, m), `${m} in ${p}`).toBe(false);
  });

  it("truncates the -wal even when another connection is idle on the store (the checkpoint is load-bearing)", () => {
    const f = fixture();
    const idle = new DatabaseSync(f.db, { readOnly: true });
    idle.prepare("SELECT COUNT(*) FROM auth_credentials").get();
    const r = run(f, ["--yes"]);
    idle.close();
    expect(r.code).toBe(0);
    expect(statSync(f.files[1]).size).toBe(0);
  });

  it("a reader blocking the checkpoint is reported as a leftover, never as clean", () => {
    const f = fixture();
    const reader = new DatabaseSync(f.db, { readOnly: true });
    reader.exec("BEGIN"); reader.prepare("SELECT COUNT(*) FROM auth_credentials").get();
    const r = run(f, ["--yes"]);
    reader.close();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/LEFTOVER/);
  }, 20_000);

  it("refuses, naming the cause and changing nothing, in dry run and --yes, for a planner process, an lsof holder and the daemon", () => {
    const f = fixture();
    const before = readFileSync(f.db);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ psLines: () => [SELF, OMP_LINE] }, /process.*\b77\b/],
      [{ lsofPids: () => ["4242"] }, /4242/],
      [{ daemonRunning: () => true }, /daemon/]
    ];
    for (const args of [[], ["--yes"]]) for (const [over, re] of cases) {
      const r = run(f, args, over);
      expect(r.code).toBe(3);
      expect(r.out).toMatch(re);
      noSecret(r.out);
    }
    expect(readFileSync(f.db).equals(before)).toBe(true);
  });

  it("refuses (exit 3, db untouched) when a probe throws instead of swallowing it", () => {
    const f = fixture();
    const before = readFileSync(f.db);
    for (const key of ["psLines", "lsofPids", "daemonRunning"]) {
      const r = run(f, ["--yes"], { [key]: () => { throw new Error(`${key} exploded`); } });
      expect(r.code).toBe(3);
      expect(r.out).toMatch(new RegExp(`${key} exploded`));
    }
    expect(readFileSync(f.db).equals(before)).toBe(true);
  });

  it("a missing store (mistyped profile, stray HOUGE_OMP_ROOT) is a refusal naming the path, never clean", () => {
    const f = fixture();
    const r = runPurgeWith(["--profile", "houg", "--yes"], { HOUGE_OMP_ROOT: f.root }, probes(), {});
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/no store at .*houg/);
    expect(runPurgeWith(["--yes"], { HOUGE_OMP_ROOT: join(f.root, "nowhere") }, probes(), {}).code).toBe(3);
  });

  describe("leftovers exit 1", () => {
    it("a token pattern in -wal, in agent.db and in -shm (the -shm leg is scanned before the re-count rewrites it)", () => {
      for (const i of [1, 0, 2]) {
        const f = fixture();
        const r = run(f, ["--yes"], {}, { afterPurge: () => appendFileSync(f.files[i as 0 | 1 | 2], TOKEN_A) });
        expect(r.code, f.files[i]).toBe(1);
        expect(r.out).toMatch(/LEFTOVER/);
        noSecret(r.out);
      }
    });
    it("a marker that matches no pattern (kills: no markers, markers collected after the delete)", () => {
      const f = fixture();
      const r = run(f, ["--yes"], {}, { afterPurge: () => appendFileSync(f.files[1], PLAIN) });
      expect(r.code).toBe(1);
      noSecret(r.out);
    });
    it("a row written back after the delete (kills: no re-count)", () => {
      const f = fixture();
      const r = run(f, ["--yes"], {}, { afterPurge: () => { const d = new DatabaseSync(f.db); d.exec("INSERT INTO auth_credentials (provider, data) VALUES ('anthropic', '{}')"); d.close(); } });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/1 row/);
    });
    it("a token in any other agent.db* file beside the store", () => {
      const f = fixture();
      writeFileSync(join(f.agent, "agent.db.bak"), TOKEN_A);
      expect(run(f, ["--yes"]).code).toBe(1);
    });
  });

  it("an unexpected error exits 4 and says whether it failed before or after the DELETE", () => {
    const f = fixture();
    const after = run(f, ["--yes"], {}, { afterPurge: () => { throw new Error("hook broke"); } });
    expect(after.code).toBe(4);
    expect(after.out).toMatch(/after the DELETE/);
    expect(rowCount(f.db)).toBe(0);
    const g = fixture();
    const d = new DatabaseSync(g.db); d.exec("DROP TABLE auth_credentials; CREATE TABLE other (x)"); d.close();
    const before = run(g, ["--yes"]);
    expect(before.code).toBe(4);
    expect(before.out).toMatch(/before the DELETE/);
  });

  it("an already-empty store says loudly that the marker check was not possible; exit 0 only when the pattern scan is clean", () => {
    const f = fixture();
    run(f, ["--yes"]);
    const r = run(f, ["--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/marker check not possible \(no rows\); pattern scan only/);
    writeFileSync(join(f.agent, "agent.db.bak"), TOKEN_A); // a credential-shaped copy left behind: the pattern scan still fails the re-run
    expect(run(f, ["--yes"]).code).toBe(1);
  });

  // omp writes the account's email and id into usage_history of the same agent.db (final review C1). They are identity,
  // not secrets: the purge neither takes them as markers nor reports their survival as a leftover.
  it("identity strings (email, account id) that outlive auth_credentials in usage_history are not markers: exit 0", () => {
    const f = fixture();
    const email = "paco.the.owner@example-long-domain.com", accountId = "acct_0123456789abcdefghij";
    const d = new DatabaseSync(f.db);
    d.prepare("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (?,?,?,?)")
      .run("openai-codex", "oauth", JSON.stringify({ access: TOKEN_B, refresh: SECRETS[3], email, accountId }), null);
    d.exec("CREATE TABLE usage_history (id INTEGER PRIMARY KEY, email TEXT, account_id TEXT)");
    d.prepare("INSERT INTO usage_history (email, account_id) VALUES (?,?)").run(email, accountId);
    d.close();
    const r = run(f, ["--yes"]);
    expect(r.out).not.toMatch(/LEFTOVER/);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/5 marker\(s\) checked/); // only secret-field values (access, refresh, key) count
    expect(r.out).not.toContain(email);
    expect(has(f.db, email)).toBe(true); // it really survived: the fixture proves something
  });

  it("a code-1 exit says what to do next", () => {
    const f = fixture();
    const r = run(f, ["--yes"], {}, { afterPurge: () => appendFileSync(f.files[1], TOKEN_A) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/cannot re-check markers/i);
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
