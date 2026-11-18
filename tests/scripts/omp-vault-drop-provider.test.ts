import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain .mjs script, no declarations
import { runDrop } from "../../scripts/omp-vault-drop-provider.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const GOOGLE_SECRET = "goog-refresh-secret-value-0123456789";
const GOOGLE_ACCESS = "goog-access-secret-value-abcdefghij";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const idle = (over: Record<string, unknown> = {}) => ({ serviceLoaded: () => false, lsofPids: () => [] as string[], ...over });

/** A vault store: four providers (google's row disabled unless `googleEnabled`), usage_history naming google. */
function fixture(opts: { googleEnabled?: boolean; schema?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "drop-root-")); dirs.push(root);
  const agent = join(root, "profiles", "houge-vault", "agent"); mkdirSync(agent, { recursive: true });
  const db = join(agent, "agent.db");
  const d = new DatabaseSync(db);
  d.exec("PRAGMA journal_mode = WAL");
  d.exec(opts.schema ?? "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT, disabled_cause TEXT)");
  d.exec("CREATE TABLE usage_history (id INTEGER PRIMARY KEY, provider TEXT, n INTEGER)");
  if (!opts.schema) {
    const ins = d.prepare("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (?,?,?,?)");
    ins.run("anthropic", "oauth", JSON.stringify({ access: "ant-access-0123456789abcdef", refresh: "ant-refresh-0123456789abcdef" }), null);
    ins.run("openai-codex", "oauth", JSON.stringify({ access: "cdx-access-0123456789abcdef" }), null);
    ins.run("kimi-code", "apikey", JSON.stringify({ key: "kimi-key-0123456789abcdefgh" }), null);
    ins.run("google-antigravity", "oauth", JSON.stringify({ access: GOOGLE_ACCESS, refresh: GOOGLE_SECRET }), opts.googleEnabled ? null : "logged out");
    d.prepare("INSERT INTO usage_history (provider, n) VALUES (?, ?)").run("google-antigravity", 3);
  }
  d.close();
  // The runbook's step 2: a copy of the stopped store, which the script requires before it deletes anything.
  const backup = mkdtempSync(join(tmpdir(), "drop-backup-")); dirs.push(backup);
  copyFileSync(db, join(backup, "agent.db"));
  return { root, db, backup };
}
const counts = (db: string): Record<string, number> => {
  const d = new DatabaseSync(db, { readOnly: true });
  try { return Object.fromEntries(d.prepare("SELECT provider, COUNT(*) AS n FROM auth_credentials GROUP BY provider").all().map((r: { provider: string; n: number }) => [r.provider, Number(r.n)])); } finally { d.close(); }
};
const args = (f: { root: string; backup: string }, extra: string[] = ["--yes"]) => ["--provider", "google-antigravity", "--root", f.root, "--backup", f.backup, ...extra];
const quiet = (out: string) => { for (const s of [GOOGLE_SECRET, GOOGLE_ACCESS, "ant-access", "kimi-key"]) expect(out).not.toContain(s); };

describe("omp-vault-drop-provider", () => {
  it("deletes only the disabled google row; the other providers and usage_history are untouched; exit 0; prints counts only", () => {
    const f = fixture();
    const r = runDrop(args(f), {}, idle());
    expect(r.code, r.out).toBe(0);
    expect(counts(f.db)).toEqual({ anthropic: 1, "openai-codex": 1, "kimi-code": 1 });
    const d = new DatabaseSync(f.db, { readOnly: true });
    expect(Number(d.prepare("SELECT COUNT(*) AS n FROM usage_history WHERE provider = 'google-antigravity'").get().n)).toBe(1);
    d.close();
    expect(r.out).toMatch(/google-antigravity: 1 -> 0/);
    quiet(r.out);
  });
  it("an enabled row of the provider: exit 1, log out first, nothing deleted", () => {
    const f = fixture({ googleEnabled: true });
    const r = runDrop(args(f), {}, idle());
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/log out first/);
    expect(counts(f.db)["google-antigravity"]).toBe(1);
    quiet(r.out);
  });
  it("a schema without disabled_cause is refused before anything is read or changed", () => {
    const f = fixture({ schema: "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, data TEXT)" });
    const d = new DatabaseSync(f.db); d.prepare("INSERT INTO auth_credentials (provider, data) VALUES (?, ?)").run("google-antigravity", "x"); d.close();
    const r = runDrop(args(f), {}, idle());
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/disabled_cause/);
    expect(counts(f.db)["google-antigravity"]).toBe(1);
  });
  it("refuses without --yes (dry run: counts, no delete)", () => {
    const f = fixture();
    const r = runDrop(args(f, []), {}, idle());
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/--yes/);
    expect(counts(f.db)["google-antigravity"]).toBe(1);
  });
  it("refuses while the vault service is loaded, or a process holds the store, or a probe throws", () => {
    for (const over of [{ serviceLoaded: () => true }, { lsofPids: () => ["42"] }, { serviceLoaded: () => { throw new Error("launchctl boom"); } }]) {
      const f = fixture();
      const r = runDrop(args(f), {}, idle(over));
      expect(r.code).toBe(3);
      expect(counts(f.db)["google-antigravity"]).toBe(1);
    }
  });
  it("a missing store is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "drop-empty-")); dirs.push(root);
    expect(runDrop(["--provider", "google-antigravity", "--root", root, "--backup", fixture().backup, "--yes"], {}, idle()).code).toBe(3);
  });
  it("refuses without --backup, and with a backup dir that holds no agent.db, before the store is touched (final review I5)", () => {
    const f = fixture();
    const none = runDrop(["--provider", "google-antigravity", "--root", f.root, "--yes"], {}, idle());
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/--backup/);
    const empty = mkdtempSync(join(tmpdir(), "drop-nobackup-")); dirs.push(empty);
    const r = runDrop(["--provider", "google-antigravity", "--root", f.root, "--backup", empty, "--yes"], {}, idle());
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/no agent\.db in the backup/);
    expect(counts(f.db)["google-antigravity"]).toBe(1);
  });
  it("refuses the vault's own store dir as the backup", () => {
    const f = fixture();
    const r = runDrop(["--provider", "google-antigravity", "--root", f.root, "--backup", join(f.root, "profiles", "houge-vault", "agent"), "--yes"], {}, idle());
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/the vault's own store/);
    expect(counts(f.db)["google-antigravity"]).toBe(1);
  });
  it("no row of the provider: says nothing to drop, exit 0, changes nothing (final review M12)", () => {
    const f = fixture();
    const d = new DatabaseSync(f.db); d.prepare("DELETE FROM auth_credentials WHERE provider = 'google-antigravity'").run(); d.close();
    const r = runDrop(args(f), {}, idle());
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/nothing to drop/);
    expect(r.out).not.toMatch(/secret value/);
    expect(counts(f.db)).toEqual({ anthropic: 1, "openai-codex": 1, "kimi-code": 1 });
  });
  it("a rerun after a leftover still checkpoints the WAL: the stray bytes are gone and it says nothing to drop", () => {
    const f = fixture();
    const first = runDrop(args(f), {}, idle(), { afterDelete: () => appendFileSync(`${f.db}-wal`, GOOGLE_SECRET) });
    expect(first.code).toBe(1);
    const again = runDrop(args(f), {}, idle());
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/nothing to drop: .*VACUUM and WAL checkpoint ran/);
    for (const file of [f.db, `${f.db}-wal`, `${f.db}-shm`]) {
      let bytes: Buffer;
      try { bytes = readFileSync(file); } catch { continue; }
      expect(bytes.includes(Buffer.from(GOOGLE_SECRET)), file).toBe(false);
    }
  });
  it("a deleted secret still in the files is a leftover: exit 1, naming the file, never the secret", () => {
    const f = fixture();
    const r = runDrop(args(f), {}, idle(), { afterDelete: () => appendFileSync(`${f.db}-wal`, GOOGLE_SECRET) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/LEFTOVER/);
    quiet(r.out);
  });
  it("the scan does not flag another provider's live token-shaped secret as a leftover", () => {
    const f = fixture();
    const d = new DatabaseSync(f.db);
    d.prepare("UPDATE auth_credentials SET data = ? WHERE provider = 'anthropic'").run(JSON.stringify({ access: "sk-ant-oat01-" + "A1b2C3d4E5".repeat(4) }));
    d.close();
    expect(runDrop(args(f), {}, idle()).code).toBe(0);
  });
  it("a secret under a key off the allowlist (access_token) is still proven absent through the raw-data marker", () => {
    const f = fixture();
    const d = new DatabaseSync(f.db);
    d.prepare("UPDATE auth_credentials SET data = ? WHERE provider = 'google-antigravity'").run(JSON.stringify({ access_token: GOOGLE_ACCESS }));
    d.close();
    const ok = fixture();
    const d2 = new DatabaseSync(ok.db);
    d2.prepare("UPDATE auth_credentials SET data = ? WHERE provider = 'google-antigravity'").run(JSON.stringify({ access_token: GOOGLE_ACCESS }));
    d2.close();
    expect(runDrop(args(f), {}, idle()).code).toBe(0);
    const r = runDrop(args(ok), {}, idle(), { afterDelete: () => appendFileSync(`${ok.db}-wal`, JSON.stringify({ access_token: GOOGLE_ACCESS })) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/LEFTOVER/);
    quiet(r.out);
  });
  it("rows deleted but no marker collected: exit 1, the delete is not called verified", () => {
    const f = fixture();
    const d = new DatabaseSync(f.db);
    d.prepare("UPDATE auth_credentials SET data = '' WHERE provider = 'google-antigravity'").run();
    d.close();
    const r = runDrop(args(f), {}, idle());
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no secret marker collected/);
  });
  it("rejects a provider name that is not a plain provider id", () => {
    const f = fixture();
    expect(runDrop(["--provider", "x' OR '1'='1", "--root", f.root, "--backup", f.backup, "--yes"], {}, idle()).code).toBe(2);
  });
});

describe("HOUGE_DROP_SKIP_SERVICE_CHECK is test-only", () => {
  it("is refused when --root is not under the OS temp dir (no store is opened)", () => {
    const r = runDrop(["--provider", "google-antigravity", "--root", "/Users/nobody/.omp", "--backup", fixture().backup, "--yes"], { HOUGE_DROP_SKIP_SERVICE_CHECK: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/HOUGE_DROP_SKIP_SERVICE_CHECK/);
  });
  it("is refused with no --root at all (the default root is the real one)", () => {
    const r = runDrop(["--provider", "google-antigravity", "--backup", fixture().backup, "--yes"], { HOUGE_DROP_SKIP_SERVICE_CHECK: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/HOUGE_DROP_SKIP_SERVICE_CHECK/);
  });
  it("works under a temp root through the CLI, and drops the row", () => {
    const f = fixture();
    const r = spawnSync(process.execPath, ["scripts/omp-vault-drop-provider.mjs", ...args(f)], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), HOUGE_DROP_SKIP_SERVICE_CHECK: "1" }, timeout: 30_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(counts(f.db)["google-antigravity"]).toBeUndefined();
    expect(realpathSync(f.root)).toContain(realpathSync(tmpdir()));
  });
});
