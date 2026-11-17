import { createRequire } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPlannerStore, countStoreCredentials, plannerStorePath, scanForTokenBytes } from "../../src/omp/omp-store-check.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "houge-store-check-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const SCHEMA = "CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)";
const OTHER = "CREATE TABLE other (x INTEGER)"; // tables, but no auth_credentials
const dbPath = (): string => plannerStorePath(root, "houge");
function makeDb(rows: Array<[string, string, string | null]> = [], schema: string | null = SCHEMA): void {
  mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
  const db = new DatabaseSync(dbPath());
  db.exec("PRAGMA journal_mode = WAL");
  if (schema) db.exec(schema);
  rows.forEach(([id, provider, cause], i) =>
    db.exec(`INSERT INTO auth_credentials VALUES ('${id}','${provider}','{}',${cause === null ? "NULL" : `'${cause}'`},${i})`));
  db.close();
}
const staged = { logins: "staged", profile: "houge" } as const;
const gateway = { logins: "gateway", profile: "houge" } as const;

describe("plannerStorePath", () => {
  it("pins the agent-dir store, never the profile-root agent.db", () => {
    expect(plannerStorePath("/r", "p")).toBe("/r/profiles/p/agent/agent.db");
  });
});

describe("countStoreCredentials", () => {
  it("an empty database (no table at all, as the preflight creates it) counts zero", () => {
    makeDb([], null);
    expect(countStoreCredentials(dbPath())).toEqual({ rows: 0, mcpOauth: 0 });
    expect(checkPlannerStore(gateway, root, { force: true })).toEqual({ ok: true, count: { rows: 0, mcpOauth: 0 } });
  });
  it("a missing file counts zero", () => { expect(countStoreCredentials(dbPath())).toEqual({ rows: 0, mcpOauth: 0 }); });
  it("throws when the file exists without the table (fail closed)", () => {
    makeDb([], OTHER);
    expect(() => countStoreCredentials(dbPath())).toThrow();
  });
});

describe("checkPlannerStore", () => {
  // Task 14: the gateway client token file sits in the planner's agent dir; it is Houge's own copy, not a login, and not a purge target.
  it("passes with the gateway token file beside an empty agent.db: it is not a login", () => {
    makeDb();
    writeFileSync(join(root, "profiles", "houge", "agent", "houge-gateway.token"), "client-token-0123456789", { mode: 0o600 });
    expect(checkPlannerStore(gateway, root, { force: true })).toEqual({ ok: true, count: { rows: 0, mcpOauth: 0 } });
  });
  it("passes with no file", () => { expect(checkPlannerStore(gateway, root, { force: true })).toEqual({ ok: true, count: { rows: 0, mcpOauth: 0 } }); });
  it("passes with an empty table", () => { makeDb(); expect(checkPlannerStore(gateway, root, { force: true }).ok).toBe(true); });
  it("refuses a soft-deleted row: it still holds the token", () => {
    makeDb([["a", "anthropic", "logout"]]);
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_has_credentials", count: { rows: 1, mcpOauth: 0 } });
  });
  it("counts mcp_oauth rows", () => {
    makeDb([["a", "mcp_oauth:gmail", null]]);
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, count: { rows: 1, mcpOauth: 1 } });
  });
  it("is unreadable when the table is missing", () => {
    makeDb([], OTHER);
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
  });
  it("is unreadable for a non-SQLite file", () => {
    mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
    writeFileSync(dbPath(), "this is not sqlite at all, just text padding padding padding");
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
  });
  it("local mode is ok with a null count, even with rows", () => {
    makeDb([["a", "anthropic", null]]);
    expect(checkPlannerStore({ logins: "local", profile: "houge" }, root, { force: true })).toEqual({ ok: true, count: null });
  });
  it("staged mode is ok and reports the real count", () => {
    makeDb([["a", "anthropic", null], ["b", "openai", null]]);
    expect(checkPlannerStore(staged, root, { force: true })).toEqual({ ok: true, count: { rows: 2, mcpOauth: 0 } });
  });
  it.each(["", "agent"])("refuses a .env in %j: an API key there is a login the DB misses", (sub) => {
    const dir = join(root, "profiles", "houge", sub);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".env"), "X=1");
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_has_credentials", envFile: join(dir, ".env") });
  });
  it("staged mode never refuses, a profile .env included", () => {
    mkdirSync(join(root, "profiles", "houge"), { recursive: true });
    writeFileSync(join(root, "profiles", "houge", ".env"), "X=1");
    expect(checkPlannerStore(staged, root, { force: true })).toEqual({ ok: true, count: { rows: 0, mcpOauth: 0 } });
  });
  // A self-referencing symlink makes stat fail with ELOOP at exactly one path, so each test reaches one stat site only.
  it("an unstatable agent.db is unreadable (DB stat site alone)", () => {
    mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
    symlinkSync(dbPath(), dbPath());
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
  });
  it.each(["", "agent"])("an unstatable %j/.env is unreadable (.env stat site alone, DB absent)", (sub) => {
    const dir = join(root, "profiles", "houge", sub);
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(dir, ".env"), join(dir, ".env"));
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
  });
  it("a chmod-000 agent dir is unreadable, not ok 0/0", () => {
    makeDb([["a", "anthropic", null]]);
    const dir = join(root, "profiles", "houge", "agent");
    chmodSync(dir, 0o000);
    try { expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" }); }
    finally { chmodSync(dir, 0o755); }
  });
  it("staged with an unreadable store is unreadable, not ok", () => {
    makeDb([], OTHER);
    expect(checkPlannerStore(staged, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" });
    const dir = join(root, "profiles", "houge", "agent");
    chmodSync(dir, 0o000);
    try { expect(checkPlannerStore(staged, root, { force: true })).toMatchObject({ ok: false, reason: "omp_planner_store_unreadable" }); }
    finally { chmodSync(dir, 0o755); }
  });
  it("counts mcp_oauth: exactly and case-sensitively", () => {
    makeDb([["a", "mcpXoauth:x", null], ["b", "MCP_OAUTH:x", null], ["c", "mcp_oauth:y", null]]);
    expect(checkPlannerStore(gateway, root, { force: true })).toMatchObject({ ok: false, count: { rows: 3, mcpOauth: 1 } });
  });
  it("reuses an ok for 60 s, recomputes a not-ok every call, and force bypasses the memo", () => {
    const r = mkdtempSync(join(tmpdir(), "houge-store-memo-"));
    try {
      expect(checkPlannerStore(gateway, r, { now: 1_000 }).ok).toBe(true);
      const p = plannerStorePath(r, "houge");
      mkdirSync(join(r, "profiles", "houge", "agent"), { recursive: true });
      const db = new DatabaseSync(p); db.exec(SCHEMA); db.exec("INSERT INTO auth_credentials VALUES ('a','x','{}',NULL,0)"); db.close();
      expect(checkPlannerStore(gateway, r, { now: 30_000 }).ok).toBe(true);
      expect(checkPlannerStore(gateway, r, { now: 30_000, force: true }).ok).toBe(false);
      expect(checkPlannerStore(gateway, r, { now: 31_000 }).ok).toBe(false);
      expect(checkPlannerStore(gateway, r, { now: 32_000 }).ok).toBe(false);
      expect(checkPlannerStore(gateway, r, { now: 100_000 }).ok).toBe(false);
      const clear = new DatabaseSync(p); clear.exec("DELETE FROM auth_credentials"); clear.close();
      expect(checkPlannerStore(gateway, r, { now: 100_500 }).ok).toBe(true);
    } finally { rmSync(r, { recursive: true, force: true }); }
  });
  it("an ok older than 60 s is recomputed", () => {
    const r = mkdtempSync(join(tmpdir(), "houge-store-memo2-"));
    try {
      expect(checkPlannerStore(gateway, r, { now: 1_000 }).ok).toBe(true);
      mkdirSync(join(r, "profiles", "houge", "agent"), { recursive: true });
      writeFileSync(join(r, "profiles", "houge", ".env"), "K=v");
      expect(checkPlannerStore(gateway, r, { now: 62_000 }).ok).toBe(false);
    } finally { rmSync(r, { recursive: true, force: true }); }
  });
});

describe("scanForTokenBytes", () => {
  it("flags a token pattern and a marker, passes a clean file", () => {
    const tok = join(root, "tok"); const mark = join(root, "mark"); const clean = join(root, "clean");
    writeFileSync(tok, `x sk-ant-ort01-${"a".repeat(40)} y`);
    writeFileSync(mark, "hello FIXTURE-MARKER-123 world");
    writeFileSync(clean, "nothing to see");
    expect(scanForTokenBytes([tok, mark, clean], ["FIXTURE-MARKER-123"])).toEqual([tok, mark]);
  });
  it("flags a path it cannot read (fail closed), skips only a missing one", () => {
    expect(scanForTokenBytes([root, join(root, "nope")])).toEqual([root]);
  });
  it("skips a missing path rather than throwing", () => { expect(scanForTokenBytes([join(root, "nope")])).toEqual([]); });
});
