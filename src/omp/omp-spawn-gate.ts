import type { OmpConfig } from "./omp-config.js";
import { OmpGatewayTokenMissing, writePlannerRouting } from "./omp-gateway.js";
import { checkPlannerStore, type StoreVerdict } from "./omp-store-check.js";

/**
 * The gate every omp process Houge starts under the planner profile passes first (ADR 0032 5.1 m): outside a test run a
 * set HOUGE_OMP_ROOT refuses (the store check would read an empty dir while omp reads the real store), the planner
 * store is checked fresh (never the 60 s memo), and the gateway routing file is written. The planner's preflight does
 * the same three steps itself; the one-shot, the catalog read and the contract probe call this.
 */
export const OMP_ROOT_OVERRIDE = "omp_root_override";
export const OMP_ROUTING_WRITE_FAILED = "omp_routing_write_failed";

let fixtureRootAllowed = false;
/**
 * Test-only seam, an in-process call and never an env var (a production .env could set one): scripts/stage4-supervisor-fixture.mjs
 * calls it for a fixture that runs outside vitest on its own temp root. The daemon never does. `false` withdraws it.
 */
export function allowRootOverrideForFixture(allowed = true): void { fixtureRootAllowed = allowed; }

/** True outside a test run when HOUGE_OMP_ROOT is set. Production never sets it (PI_CONFIG_DIR never reaches omp, 5.1 l). */
export const ompRootOverridden = (env: NodeJS.ProcessEnv = process.env): boolean => !env.VITEST && Boolean(env.HOUGE_OMP_ROOT) && !fixtureRootAllowed;

export type SpawnGate =
  | { ok: true; store: StoreVerdict }
  | { ok: false; code: string; store?: StoreVerdict };

export function gateOmpSpawn(cfg: Pick<OmpConfig, "logins" | "profile" | "gatewayUrl" | "gatewayProfile">, root: string, tmpDir: string): SpawnGate {
  if (ompRootOverridden()) return { ok: false, code: OMP_ROOT_OVERRIDE };
  const store = checkPlannerStore(cfg, root, { force: true });
  if (!store.ok) return { ok: false, code: store.reason, store };
  try { writePlannerRouting(root, tmpDir, cfg); } catch (e) {
    // A missing token file is not a routing failure: the caller's ompChildEnv refuses the spawn with its own, alerted code (omp_gateway_token_missing).
    if (e instanceof OmpGatewayTokenMissing) return { ok: true, store };
    console.error(`[omp-spawn-gate] routing write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
    return { ok: false, code: OMP_ROUTING_WRITE_FAILED, store };
  }
  return { ok: true, store };
}
