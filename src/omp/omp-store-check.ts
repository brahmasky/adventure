import { createRequire } from "node:module";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { OmpConfig } from "./omp-config.js";
import { ompProfileDir } from "./omp-gateway.js";

/**
 * The planner-store check (ADR 0032 D11): the planner's own omp store must hold no model logins when they live
 * behind the gateway. Counts every `auth_credentials` row (a soft-deleted row still holds the token) and refuses
 * a `.env` in the profile (omp loads it as env, so an API key there is a login the DB check misses). Fails closed:
 * an existing store without the table, or one that cannot be opened, is `unreadable`, never `ok`.
 */
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    exec(sql: string): void;
    prepare(sql: string): { get(): Record<string, unknown> | undefined };
    close(): void;
  };
};

export interface StoreCount { rows: number; mcpOauth: number }
export type StoreVerdict =
  | { ok: true; count: StoreCount | null }
  | { ok: false; reason: "omp_planner_store_has_credentials"; count: StoreCount; envFile?: string }
  | { ok: false; reason: "omp_planner_store_unreadable"; error: string; code?: string };

/** The ok memo serves reads that start no process. Every spawn (planner preflight, one-shot, catalog, probe) passes `force: true` (5.1 m: before every spawn). */
const MEMO_MS = 60_000;
const memo = new Map<string, { at: number; verdict: StoreVerdict & { ok: true } }>();

export const plannerStorePath = (root: string, profile: string): string => join(ompProfileDir(root, profile), "agent", "agent.db");

/** True if the path exists, false only on ENOENT/ENOTDIR; any other stat error (EACCES, ...) throws: fail closed. */
function present(path: string): boolean {
  try { statSync(path); return true; } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

export function countStoreCredentials(path: string): StoreCount {
  if (!present(path)) return { rows: 0, mcpOauth: 0 };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    // a database with no table at all (the WAL shell the preflight creates for omp) holds no credential; one with tables but no auth_credentials still throws below
    if (Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()?.n) === 0) return { rows: 0, mcpOauth: 0 };
    const row = db.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(substr(provider, 1, 10) = 'mcp_oauth:'), 0) AS mcp FROM auth_credentials").get();
    const rows = Number(row?.rows), mcpOauth = Number(row?.mcp);
    if (typeof row?.rows !== "number" && typeof row?.rows !== "bigint" || !Number.isFinite(rows) || !Number.isFinite(mcpOauth)) {
      throw new Error("auth_credentials count query returned a non-number");
    }
    return { rows, mcpOauth };
  } finally { db.close(); }
}

/** The profile's `.env` (omp loads it as env, so a key there is a login the DB count misses), or null. */
export function findEnvFile(root: string, profile: string): string | null {
  const dir = ompProfileDir(root, profile);
  return [join(dir, ".env"), join(dir, "agent", ".env")].find(present) ?? null;
}

function computeVerdict(cfg: Pick<OmpConfig, "logins" | "profile">, root: string): StoreVerdict {
  if (cfg.logins === "local") return { ok: true, count: null };
  try {
    const count = countStoreCredentials(plannerStorePath(root, cfg.profile));
    if (cfg.logins === "staged") return { ok: true, count };
    const envFile = findEnvFile(root, cfg.profile);
    if (envFile) return { ok: false, reason: "omp_planner_store_has_credentials", count, envFile };
    return count.rows > 0 ? { ok: false, reason: "omp_planner_store_has_credentials", count } : { ok: true, count };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: "omp_planner_store_unreadable", error: err instanceof Error ? err.message : String(err), ...(typeof code === "string" ? { code } : {}) };
  }
}

export function checkPlannerStore(cfg: Pick<OmpConfig, "logins" | "profile">, root: string, opts: { force?: boolean; now?: number } = {}): StoreVerdict {
  const now = opts.now ?? Date.now();
  const key = `${root}\0${cfg.profile}\0${cfg.logins}`;
  const hit = memo.get(key);
  if (!opts.force && hit && now - hit.at < MEMO_MS) return hit.verdict;
  const verdict = computeVerdict(cfg, root);
  if (verdict.ok) memo.set(key, { at: now, verdict }); else memo.delete(key);
  return verdict;
}

export const TOKEN_PATTERNS: readonly RegExp[] = [
  /sk-ant-[a-z]{2,4}\d{2}-[A-Za-z0-9_-]{20,}/,
  /ya29\.[A-Za-z0-9_-]{20,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  /"refresh(_token|Token)?"\s*:\s*"[^"]{16,}"/
];

/** Files whose bytes (read as latin1) match a token pattern or contain a marker. A missing path is skipped; any other read error flags the path (fail closed). */
export function scanForTokenBytes(paths: string[], markers: string[] = []): string[] {
  const hits: string[] = [];
  for (const p of paths) {
    let text: string;
    try { text = readFileSync(p, "latin1"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") hits.push(p);
      continue;
    }
    if (TOKEN_PATTERNS.some((re) => re.test(text)) || markers.some((m) => m !== "" && text.includes(m))) hits.push(p);
  }
  return hits;
}
