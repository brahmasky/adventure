import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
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
  | { ok: false; reason: "omp_planner_store_unreadable"; error: string };

const MEMO_MS = 60_000;
const memo = new Map<string, { at: number; verdict: StoreVerdict & { ok: true } }>();

export const plannerStorePath = (root: string, profile: string): string => join(ompProfileDir(root, profile), "agent", "agent.db");

export function countStoreCredentials(path: string): StoreCount {
  if (!existsSync(path)) return { rows: 0, mcpOauth: 0 };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const row = db.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(provider LIKE 'mcp_oauth:%'), 0) AS mcp FROM auth_credentials").get();
    return { rows: Number(row?.rows ?? 0), mcpOauth: Number(row?.mcp ?? 0) };
  } finally { db.close(); }
}

function findEnvFile(root: string, profile: string): string | null {
  const dir = ompProfileDir(root, profile);
  return [join(dir, ".env"), join(dir, "agent", ".env")].find((p) => existsSync(p)) ?? null;
}

function computeVerdict(cfg: Pick<OmpConfig, "logins" | "profile">, root: string): StoreVerdict {
  if (cfg.logins === "local") return { ok: true, count: null };
  try {
    const envFile = findEnvFile(root, cfg.profile);
    const count = countStoreCredentials(plannerStorePath(root, cfg.profile));
    if (envFile) return { ok: false, reason: "omp_planner_store_has_credentials", count, envFile };
    if (cfg.logins === "staged") return { ok: true, count };
    return count.rows > 0 ? { ok: false, reason: "omp_planner_store_has_credentials", count } : { ok: true, count };
  } catch (err) {
    return { ok: false, reason: "omp_planner_store_unreadable", error: err instanceof Error ? err.message : String(err) };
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

/** Files whose bytes (read as latin1) match a token pattern or contain a marker. Unreadable paths are skipped. */
export function scanForTokenBytes(paths: string[], markers: string[] = []): string[] {
  const hits: string[] = [];
  for (const p of paths) {
    let text: string;
    try { text = readFileSync(p, "latin1"); } catch { continue; }
    if (TOKEN_PATTERNS.some((re) => re.test(text)) || markers.some((m) => m !== "" && text.includes(m))) hits.push(p);
  }
  return hits;
}
