import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };

/** (Re)creates the planner profile's omp store under `root` with `rows` logins (0: the table, no rows). Tests only: `root` is always a temp dir. */
export function plantStore(root: string, rows: number, profile = "houge"): void {
  const dir = join(root, "profiles", profile, "agent");
  mkdirSync(dir, { recursive: true });
  for (const f of ["agent.db", "agent.db-wal", "agent.db-shm"]) rmSync(join(dir, f), { force: true });
  const db = new DatabaseSync(join(dir, "agent.db"));
  db.exec("CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)");
  for (let i = 0; i < rows; i++) db.exec(`INSERT INTO auth_credentials VALUES ('r${i}','anthropic','{}',NULL,${i})`);
  db.close();
}
