import { openAlertedIncident, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import type { OmpConfig } from "./omp-config.js";
import { GATEWAY_PROVIDERS, OmpGatewayTokenMissing, ompRoot, readGatewayToken, writePlannerRouting } from "./omp-gateway.js";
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
export function ompLoginsBoot(d: { store: RunStore; cfg: Pick<OmpConfig, "logins" | "profile" | "gatewayUrl" | "gatewayProfile">; root: string; tmpDir: string }): void {
  reportStoreVerdict(d.store, checkPlannerStore(d.cfg, d.root, { force: true }));
  try { writePlannerRouting(d.root, d.tmpDir, d.cfg); } catch (e) {
    console.error(`[omp-logins] routing write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
  }
  reportMode(d.store, d.cfg, d.root);
}

/** One subject for the gateway condition, whoever sees it (the monitor, a one-shot leg, a planner spawn): one fingerprint, one page. */
export const GATEWAY_INCIDENT_SUBJECT = "omp:gateway";
const GATEWAY_DOWN_KINDS: ReadonlySet<string> = new Set(["omp_gateway_down"]);
const GATEWAY_TOKEN_KINDS: ReadonlySet<string> = new Set(["omp_gateway_token_missing"]);
const GATEWAY_SKEW_KINDS: ReadonlySet<string> = new Set(["omp_gateway_version_skew"]);
const CHECK_TIMEOUT_MS = 5_000;
/** A healthy result is reused this long; a not-ok one never. */
export const GATEWAY_HEALTH_TTL_MS = 5 * 60_000;

export interface GatewayHealth {
  reachable: boolean; tokenAccepted: boolean; providers: string[]; /** Providers listed beyond GATEWAY_PROVIDERS (e.g. a leftover grant): shown, never a reason. */ extra?: string[]; vaultOk: boolean; version?: string; reason?: string; checkedAt: number;
}

type HealthCfg = Pick<OmpConfig, "gatewayUrl" | "vaultUrl">;
type Probe = { ok: boolean; status: number | null; body: unknown };

/** One GET; never throws, never carries a message (a transport error is `status: null`). The body is parsed and left for the caller to validate. */
async function probe(fetchImpl: typeof fetch, url: string, timeoutMs: number, token?: string): Promise<Probe> {
  try {
    const res = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs), ...(token !== undefined ? { headers: { authorization: `Bearer ${token}` } } : {}) });
    let body: unknown = null;
    try { body = await res.json(); } catch { /* not JSON: validated away below */ }
    return { ok: res.ok, status: res.status, body };
  } catch { return { ok: false, status: null, body: null }; }
}

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/** The distinct `owned_by` of the /v1/models items, or null when the body is not the models list shape. */
function providersOf(body: unknown): string[] | null {
  const data = record(body)?.data;
  if (!Array.isArray(data)) return null;
  return [...new Set(data.map((m) => record(m)?.owned_by).filter((p): p is string => typeof p === "string"))];
}

const isOk = (p: Probe): boolean => p.ok && record(p.body)?.ok === true;
const okVersion = (p: Probe): string | undefined => {
  const v = record(p.body)?.version;
  return isOk(p) && typeof v === "string" ? v : undefined;
};

function modelsVerdict(models: Probe): { reachable: boolean; tokenAccepted: boolean; providers: string[]; reason?: string } {
  if (models.status === 401 || models.status === 403) return { reachable: true, tokenAccepted: false, providers: [], reason: "token rejected" };
  const providers = models.ok ? providersOf(models.body) : null;
  if (providers === null) return { reachable: false, tokenAccepted: false, providers: [], reason: models.status === null ? "gateway unreachable" : "gateway answered badly" };
  return { reachable: true, tokenAccepted: true, providers };
}

/** GET `{gatewayUrl}/v1/models` with the bearer, `{vaultUrl}/v1/healthz`, `{gatewayUrl}/healthz` (the version), 5 s each. Never throws. */
export async function checkGateway(cfg: HealthCfg, token: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now, timeoutMs = CHECK_TIMEOUT_MS): Promise<GatewayHealth> {
  const [models, vault, gw] = await Promise.all([
    probe(fetchImpl, `${cfg.gatewayUrl}/v1/models`, timeoutMs, token), probe(fetchImpl, `${cfg.vaultUrl}/v1/healthz`, timeoutMs), probe(fetchImpl, `${cfg.gatewayUrl}/healthz`, timeoutMs)
  ]);
  const v = modelsVerdict(models);
  const vaultOk = isOk(vault);
  const missing = GATEWAY_PROVIDERS.filter((p) => !v.providers.includes(p));
  const extra = v.providers.filter((p) => !(GATEWAY_PROVIDERS as readonly string[]).includes(p));
  const reason = v.reason ?? (missing.length > 0 ? `missing ${missing.join(", ")}` : !vaultOk ? "vault down" : undefined);
  const version = okVersion(gw); // the gateway's own /healthz: the vault's version never stands in
  return { reachable: v.reachable, tokenAccepted: v.tokenAccepted, providers: v.providers, extra, vaultOk, ...(version !== undefined ? { version } : {}),
    ...(reason !== undefined ? { reason } : {}), checkedAt: now() };
}

export interface GatewayMonitorDeps {
  store: RunStore; cfg: Pick<OmpConfig, "logins" | "gatewayUrl" | "vaultUrl" | "gatewayProfile">; root: string; ompVersion: () => string | null;
  now?: () => number; fetchImpl?: typeof fetch; timeoutMs?: number;
}

const failCode = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? (e instanceof Error ? e.name : "error");
/** While the gateway is not healthy it is checked again this often, spawn or no spawn (spec 4.4: cleared on recovery). */
export const GATEWAY_RECHECK_MS = 60_000;
const healthy = (h: GatewayHealth): boolean => h.reason === undefined && h.vaultOk && h.reachable && h.tokenAccepted;

/** The gateway and vault watcher (ADR 0032 D11). `ensure` never rejects; incident writes never throw out of it. */
export class GatewayHealthMonitor {
  private lastHealth: GatewayHealth | null = null;
  private lastToken: string | null = null;
  private closed = false;
  private inflight: Promise<GatewayHealth | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly d: GatewayMonitorDeps) {}

  last(): GatewayHealth | null { return this.lastHealth; }

  /** True only for a gateway that cannot serve (down, or it rejects the token); a missing provider or a vault fault pages without refusing. */
  refuses(h: GatewayHealth | null): boolean { return h !== null && (!h.reachable || !h.tokenAccepted); }

  /** True while the recovery timer runs. */
  rechecking(): boolean { return this.timer !== null; }

  /** Daemon shutdown: the recovery timer stops. */
  close(): void { this.closed = true; this.stopRecheck(); }

  /** The one-shot leg's token read (`onGatewayToken`): missing opens the token incident, present resolves it. */
  tokenSeen(missing: boolean): void {
    this.guarded(() => {
      if (missing) openAlertedIncident(this.d.store, { kind: "omp_gateway_token_missing", subject: GATEWAY_INCIDENT_SUBJECT, detail: {} });
      else resolveOpenIncidents(this.d.store, GATEWAY_TOKEN_KINDS);
    });
  }

  /** The health now: null in `local`; the cached healthy result under 5 minutes old unless forced; one in-flight check shared by every caller. */
  ensure(force = false): Promise<GatewayHealth | null> {
    if (this.d.cfg.logins === "local") return Promise.resolve(null);
    if (this.inflight) return this.inflight;
    const p = this.run(force).catch((e: unknown): GatewayHealth => {
      console.error(`[omp-gateway] health check failed (${failCode(e)})`); // fail closed: a check that broke is not a healthy gateway
      return { reachable: false, tokenAccepted: false, providers: [], vaultOk: false, reason: "health check failed", checkedAt: Date.now() };
    }).finally(() => { this.inflight = null; });
    this.inflight = p;
    return p;
  }

  private async run(force: boolean): Promise<GatewayHealth> {
    const now = this.d.now ?? Date.now;
    const token = this.readToken();
    if (token === null) return this.settle({ reachable: false, tokenAccepted: false, providers: [], vaultOk: false, reason: "token missing", checkedAt: now() }, true);
    const cached = this.lastHealth;
    if (!force && cached && token === this.lastToken && healthy(cached) && now() - cached.checkedAt < GATEWAY_HEALTH_TTL_MS) {
      this.guarded(() => this.reportSkew(cached)); // omp may have been upgraded since the check
      return cached;
    }
    this.lastToken = token;
    return this.settle(await checkGateway(this.d.cfg, token, this.d.fetchImpl ?? fetch, now, this.d.timeoutMs), false);
  }

  /** The token, read every call; null when missing (the token incident is opened here). */
  private readToken(): string | null {
    let token: string;
    try { token = readGatewayToken(this.d.root, this.d.cfg); } catch (e) {
      if (!(e instanceof OmpGatewayTokenMissing)) console.error(`[omp-gateway] token read failed (${failCode(e)})`);
      this.tokenSeen(true);
      this.lastToken = null;
      return null;
    }
    this.tokenSeen(false);
    return token;
  }

  private settle(h: GatewayHealth, tokenMissing: boolean): GatewayHealth {
    this.lastHealth = h;
    this.guarded(() => this.report(h, tokenMissing));
    if (healthy(h)) this.stopRecheck(); else this.startRecheck();
    return h;
  }

  private report(h: GatewayHealth, tokenMissing: boolean): void {
    const { store } = this.d;
    if (healthy(h)) resolveOpenIncidents(store, GATEWAY_DOWN_KINDS);
    else if (!tokenMissing) this.openDown(h.reason ?? "vault down");
    this.reportSkew(h);
  }

  /** One open `omp_gateway_down` per outage, its reason following the condition: a changed reason refreshes the row (the reopen is flap-damped, so no second page). */
  private openDown(reason: string): void {
    const { store } = this.d;
    const detail = { reason };
    const open = store.findOpenIncident(store.incidentFingerprint("omp_gateway_down", GATEWAY_INCIDENT_SUBJECT));
    if (open && open.detail_json !== JSON.stringify(detail)) resolveOpenIncidents(store, GATEWAY_DOWN_KINDS);
    openAlertedIncident(store, { kind: "omp_gateway_down", subject: GATEWAY_INCIDENT_SUBJECT, detail });
  }

  private reportSkew(h: GatewayHealth): void {
    const mine = this.d.ompVersion();
    if (!h.reachable || !h.tokenAccepted || h.version === undefined || mine === null) return;
    if (h.version === mine) resolveOpenIncidents(this.d.store, GATEWAY_SKEW_KINDS);
    else openAlertedIncident(this.d.store, { kind: "omp_gateway_version_skew", subject: GATEWAY_INCIDENT_SUBJECT, detail: { gateway: h.version, planner: mine } });
  }

  private startRecheck(): void {
    if (this.timer !== null || this.closed) return; // closed is sticky: a check in flight at shutdown must not restart it
    this.timer = setInterval(() => { void this.ensure(true); }, GATEWAY_RECHECK_MS);
    this.timer.unref();
  }

  private stopRecheck(): void {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  /** The hook can fire during /kill or shutdown, when the store is closing: an incident write that fails is logged by code only. */
  private guarded(fn: () => void): void {
    try { fn(); } catch (e) { console.error(`[omp-gateway] incident not recorded (${failCode(e)})`); }
  }
}

let installed: GatewayHealthMonitor | null = null;
/** The daemon's one monitor, so a one-shot leg and `/status` reach it without a dependency chain. Null clears it. */
export function installGatewayMonitor(m: GatewayHealthMonitor | null): void { installed = m; }
export const gatewayMonitor = (): GatewayHealthMonitor | null => installed;

/** `/status`: one line for the logins mode and the monitor's last result. */
export function gatewayLoginsLine(mode: OmpConfig["logins"], h: GatewayHealth | null): string {
  if (mode === "local") return "🔐 Logins: local (D11 reopened)";
  if (mode === "staged") return "🔐 Logins: STAGED (store check not enforced)";
  if (h === null) return "🔐 Logins: gateway not checked yet";
  if (!h.reachable || !h.tokenAccepted) return `🔐 Logins: gateway DOWN (${h.reason ?? "unreachable"})`;
  const extra = h.extra && h.extra.length > 0 ? ` · extra grant ${h.extra.join(", ")}` : "";
  return `🔐 Logins: gateway ok · ${h.providers.length} providers · vault ${h.vaultOk ? "ok" : "DOWN"}${extra}`;
}
