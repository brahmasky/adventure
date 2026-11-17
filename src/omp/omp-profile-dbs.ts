import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };

/** The databases omp opens in a profile's agent dir (`OMP_PROFILE_STATE_FILES`). planner.sb lets omp write only their WAL variants, no rollback journal. */
export const OMP_PROFILE_DBS: readonly string[] = ["agent.db", "models.db", "skill-descriptions.db", "history.db"];

/**
 * Creates each absent omp database as an empty WAL-mode file (0600), so a fresh profile can start under planner.sb: SQLite
 * would otherwise need a rollback journal the profile does not allow ("unable to open database file", omp exits before ready).
 * An existing file is never opened or touched. An empty database holds no table, so no credential (omp-store-check).
 */
export function ensureOmpDatabases(agentDir: string): string[] {
  const made: string[] = [];
  for (const f of OMP_PROFILE_DBS) {
    const path = join(agentDir, f);
    if (existsSync(path)) continue;
    const db = new DatabaseSync(path);
    try { db.exec("PRAGMA journal_mode = WAL"); } finally { db.close(); }
    chmodSync(path, 0o600);
    made.push(f);
  }
  return made;
}
