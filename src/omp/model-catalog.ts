import { gateOmpSpawn } from "./omp-spawn-gate.js";
import { execFileAsync } from "../run/exec-file-async.js";
import { childTmpRoot, resolveDaemonTmpDir } from "../run/daemon-tmp.js";
import { ompChildEnv, ompRoot, OmpGatewayTokenMissing, writeOneShotConfigFile } from "./omp-gateway.js";
import { parseModelString, type OmpEffort } from "./model-string.js";
import type { CatalogModel, CatalogPrice } from "./model-roles.js";
import type { OmpConfig } from "./omp-config.js";
import type { SpawnImpl } from "./child-env.js";
import { readAgyCatalog } from "../llm/providers/agy-models.js";

/** The exec seam (tests inject a fake; production is the promisified execFile). */
export type ExecFileAsync = typeof execFileAsync;
/** One catalog read never holds boot or a tick longer than this (the child is SIGTERMed). */
export const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
const EFFORTS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** `cost.output` and `cost.timeBased.effectiveRates` (spec §4.4, plan P8); null when `cost` has no finite output. */
function priceOf(cost: unknown): CatalogPrice | null {
  if (typeof cost !== "object" || cost === null) return null;
  const { output, timeBased } = cost as Record<string, unknown>;
  if (typeof output !== "number" || !Number.isFinite(output)) return null;
  const raw = typeof timeBased === "object" && timeBased !== null ? (timeBased as { effectiveRates?: unknown }).effectiveRates : undefined;
  const rates = Array.isArray(raw) ? raw.flatMap((r) => {
    const { effectiveFrom, output: o } = (typeof r === "object" && r !== null ? r : {}) as Record<string, unknown>;
    return typeof effectiveFrom === "number" && typeof o === "number" && Number.isFinite(o) ? [{ from: effectiveFrom, output: o }] : [];
  }) : [];
  return { output, rates };
}

/** True when `provider/id` parses back to exactly this pair with no effort (an id with a `:` never does). */
function roundTrips(provider: string, id: string): boolean {
  try { const s = parseModelString(`${provider}/${id}`); return s.provider === provider && s.model === id && s.effort === undefined; } catch { return false; }
}

/** One catalog entry, or null. An id the selector syntax cannot carry (e.g. ollama's `name:tag`) is never a candidate. */
function catalogEntry(raw: unknown): CatalogModel | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { provider, id, thinking, cost } = raw as Record<string, unknown>;
  if (typeof provider !== "string" || typeof id !== "string") return null;
  if (!roundTrips(provider, id)) return null;
  const priced = (e: CatalogModel): CatalogModel => { const p = priceOf(cost); return p ? { ...e, price: p } : e; };
  if (thinking === null || thinking === undefined) return priced({ provider, id, thinking: null });
  if (!Array.isArray(thinking)) return null;
  const levels = thinking.filter((t): t is OmpEffort => typeof t === "string" && EFFORTS.has(t));
  return priced({ provider, id, thinking: levels.length > 0 ? levels : null });
}

/** `omp models --json` output → validated entries; null when it is not `{models: [...]}` with at least one usable entry. */
export function parseOmpCatalog(json: string): CatalogModel[] | null {
  let doc: unknown;
  try { doc = JSON.parse(json); } catch { return null; }
  const models = typeof doc === "object" && doc !== null ? (doc as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return null;
  const out = models.map(catalogEntry).filter((m): m is CatalogModel => m !== null);
  return out.length > 0 ? out : null;
}

export type CatalogRead = { kind: "ok"; models: CatalogModel[] } | { kind: "unparsed" } | { kind: "unavailable"; code: string };

/**
 * readOmpCatalog with the two failures apart: omp answered in a shape we cannot parse (drift) vs could not answer. Never
 * throws. `signal` kills the child (the probe's stop signal); an abort is `unavailable` with code ABORT_ERR.
 */
export async function readOmpCatalogResult(cfg: Pick<OmpConfig, "bin" | "profile" | "envPassthrough" | "logins" | "gatewayProfile" | "gatewayUrl">, exec: ExecFileAsync = execFileAsync,
  signal?: AbortSignal): Promise<CatalogRead> {
  let stdout: string;
  const gate = gateOmpSpawn(cfg, ompRoot(), resolveDaemonTmpDir()); // an omp child under the planner profile: no read while the store holds a login (spec §4.3), routing written first
  if (!gate.ok) return { kind: "unavailable", code: gate.code };
  try {
    const env = { ...ompChildEnv(cfg, ompRoot()), TMPDIR: childTmpRoot() };
    const configFile = writeOneShotConfigFile(resolveDaemonTmpDir());
    ({ stdout } = await exec(cfg.bin, ["--profile", cfg.profile, "--config", configFile, "models", "--json"], { timeout: CATALOG_TIMEOUT_MS, maxBuffer: CATALOG_MAX_BYTES, env,
      ...(signal ? { signal } : {}) }));
  } catch (error) {
    if (error instanceof OmpGatewayTokenMissing) return { kind: "unavailable", code: error.code };
    const e = error as { code?: unknown; signal?: unknown };
    return { kind: "unavailable", code: String(e.code ?? e.signal ?? "error") };
  }
  const models = parseOmpCatalog(stdout);
  return models ? { kind: "ok", models } : { kind: "unparsed" };
}

/**
 * One session-less `omp --profile <p> models --json` (spec §4; Decision 1: the catalog is the authority). Bounded by
 * CATALOG_TIMEOUT_MS, run under the allowlisted child env like every omp spawn (ADR 0015). Never throws: any failure is
 * null, and the caller keeps its last good catalog and ledgers the miss.
 */
export async function readOmpCatalog(cfg: Pick<OmpConfig, "bin" | "profile" | "envPassthrough" | "logins" | "gatewayProfile" | "gatewayUrl">, exec: ExecFileAsync = execFileAsync): Promise<CatalogModel[] | null> {
  const r = await readOmpCatalogResult(cfg, exec);
  if (r.kind === "unavailable") console.warn(`[model-catalog] omp models failed: ${r.code}`);
  return r.kind === "ok" ? r.models : null;
}

/** The role catalog per source (spec 2026-11-18 §3.3): omp's `models --json` and `agy models`; null = that source failed. */
export interface RoleCatalogRead { omp: CatalogModel[] | null; agy: CatalogModel[] | null }

/**
 * The one role-catalog reader for every RoleResolver caller: omp and agy read in parallel, each bounded by its own
 * timeout, so one source's failure or stall never hides the other's list. `env` is what agy's half resolves from (the
 * caller resolved `cfg` from the same env). Never throws.
 */
export async function readRoleCatalog(cfg: Pick<OmpConfig, "bin" | "profile" | "envPassthrough" | "logins" | "gatewayProfile" | "gatewayUrl">,
  deps: { exec?: ExecFileAsync; agySpawn?: SpawnImpl; env?: NodeJS.ProcessEnv } = {}): Promise<RoleCatalogRead> {
  const [omp, agy] = await Promise.all([readOmpCatalog(cfg, deps.exec ?? execFileAsync), readAgyCatalog(deps.agySpawn, deps.env)]);
  return { omp, agy };
}
