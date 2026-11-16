import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import type { OmpConfig } from "./omp-config.js";
import { ompRoot, writePlannerRouting } from "./omp-gateway.js";
import { checkPlannerStore, type StoreVerdict } from "./omp-store-check.js";

/** One subject per condition, whoever sees it (a planner spawn, a one-shot leg, the boot check): one fingerprint, one page. */
export const STORE_INCIDENT_SUBJECT = "omp:planner_store";
export const LOGINS_INCIDENT_SUBJECT = "omp:logins";
export const STORE_INCIDENT_KINDS: ReadonlySet<string> = new Set(["omp_planner_store_has_credentials", "omp_planner_store_unreadable"]);
const LOGINS_INCIDENT_KINDS: ReadonlySet<string> = new Set(["omp_logins_not_gateway"]);

type Refused = Exclude<StoreVerdict, { ok: true }>;

/** Counts and flags only: never a path or an fs message (M-6), never a credential. */
export function storeIncidentDetail(v: Refused): Record<string, unknown> {
  if (v.reason === "omp_planner_store_unreadable") return { reason: "store_unreadable" };
  return { rows: v.count.rows, mcp_oauth: v.count.mcpOauth, env_file: v.envFile !== undefined };
}

/** Logs the refusal's error code only (an fs message or a path would leak into logs): the incident row carries counts. */
export function logStoreRefusal(v: Refused): void {
  if (v.reason === "omp_planner_store_unreadable") console.error(`[omp-store] planner store unreadable: ${v.code ?? "unknown"}`);
}

/** Resolves the other store kind, then opens this one (alerted once; the open row is the throttle). */
export function openStoreIncident(store: RunStore, kind: Refused["reason"], detail: Record<string, unknown>): void {
  const other = kind === "omp_planner_store_unreadable" ? "omp_planner_store_has_credentials" : "omp_planner_store_unreadable";
  resolveOpenIncidents(store, new Set([other]));
  openAlertedIncident(store, { kind, subject: STORE_INCIDENT_SUBJECT, detail });
}

/** Opens (alerted once; the open row is the throttle) the incident for a refused store verdict, or resolves both store kinds on ok. */
export function reportStoreVerdict(store: RunStore, v: StoreVerdict): void {
  if (v.ok) { resolveOpenIncidents(store, STORE_INCIDENT_KINDS); return; }
  logStoreRefusal(v);
  openStoreIncident(store, v.reason, storeIncidentDetail(v));
}

function reportMode(store: RunStore, cfg: Pick<OmpConfig, "logins">, root: string): void {
  // A stray HOUGE_OMP_ROOT would point the store check at an empty dir while unsandboxed one-shots still read the real store.
  const overridden = root !== ompRoot({}) && !process.env.VITEST;
  if (cfg.logins === "gateway" && !overridden) { resolveOpenIncidents(store, LOGINS_INCIDENT_KINDS); return; }
  const detail: Record<string, unknown> = cfg.logins === "gateway" ? { reason: "omp_root_override" } : { mode: cfg.logins };
  if (cfg.logins !== "gateway" && overridden) detail.reason = "omp_root_override";
  const open = store.findOpenIncident(store.incidentFingerprint("omp_logins_not_gateway", LOGINS_INCIDENT_SUBJECT));
  if (open && open.detail_json !== JSON.stringify(detail)) resolveOpenIncidents(store, LOGINS_INCIDENT_KINDS); // a changed mode refreshes the detail; the reopen is flap-damped, so no second page
  openAlertedIncident(store, { kind: "omp_logins_not_gateway", subject: LOGINS_INCIDENT_SUBJECT, detail });
}

/**
 * Daemon boot, once, before the first catalog read: a forced store check (incident on not-ok), the gateway routing
 * written to the planner profile, and the mode incident. A routing write that fails is logged; every spawn's preflight
 * writes it again and refuses on a second failure.
 */
export function ompLoginsBoot(d: { store: RunStore; cfg: Pick<OmpConfig, "logins" | "profile" | "gatewayUrl">; root: string; tmpDir: string }): void {
  reportStoreVerdict(d.store, checkPlannerStore(d.cfg, d.root, { force: true }));
  try { writePlannerRouting(d.root, d.tmpDir, d.cfg); } catch (e) {
    console.error(`[omp-logins] routing write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
  }
  reportMode(d.store, d.cfg, d.root);
}
