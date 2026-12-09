// The voice leg's model, resolved from agy's own catalog (`agy models`) instead of a pinned version (Paco, 2026-10-07:
// no hard-coded model versions): the highest-versioned Gemini Flash or Hydrogen (the flash tier) at low effort.
import { childTmpRoot, daemonTmpRoot } from "../../run/daemon-tmp.js";
import { buildChildEnv, defaultSpawnImpl, type SpawnImpl } from "../../omp/child-env.js";
import { EFFORT_ORDER, type CatalogModel } from "../../omp/model-roles.js";
import { parseModelString, type OmpEffort } from "../../omp/model-string.js";
import { agyBinary, agyHome, resolveAgyBinary } from "./agy-agents.js";

export interface AgyModel { id: string; name: string }

/** One resolution per window: the listing costs seconds and the catalog moves in days, not per voice note. */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** A failed listing is remembered briefly, so a stalled `agy models` costs one voice note its timeout, not every one. */
const FAILURE_TTL_MS = 10 * 60 * 1000;
/** The live listing answers in about 2 s; the bound keeps a stall well inside the voice stage deadline. */
const LIST_TIMEOUT_MS = 10_000;
const LIST_MAX_BYTES = 65_536;
/** The voice model: the flash tier's family at low effort; Hydrogen is that tier since agy 1.5.25 (Paco 2026-12-08). */
const VOICE_MODEL_ID = /^gemini-(\d+(?:\.\d+)*)-(?:flash|hydrogen)-low$/;
/** A display name passed as `--model`: words, spaces, dots, dashes, parentheses; never a leading dash. */
const SAFE_NAME = /^[A-Za-z0-9][\w .()-]{0,63}$/;

let cache: { binary: string; model: string | null; at: number } | undefined;
/** Display names agy refused as retired, with when: excluded from picks for CACHE_TTL_MS even if a stale listing shows them. */
const rejected = new Map<string, number>();

/** `<id>\t<display name>` per line; anything else (the "Fetching…" progress line, an unsafe name) is skipped. */
export function parseAgyModels(stdout: string): AgyModel[] {
  return stdout.split("\n").flatMap((line) => {
    const [id, name, extra] = line.split("\t").map((s) => s.trim());
    return id && name && extra === undefined && SAFE_NAME.test(name) ? [{ id, name }] : [];
  });
}

/** A Gemini listing id: its base id and the effort suffix agy encodes in it (`gemini-4-argon-high`). */
const AGY_GEMINI_EFFORT = /^(gemini-.+)-(minimal|low|medium|high|xhigh|max)$/;

/** True when `agy-cli/<id>` parses back to exactly this id with no effort (a `:`, a `/` or a space never does). */
function roundTrips(id: string): boolean {
  try { const s = parseModelString(`agy-cli/${id}`); return s.model === id && s.effort === undefined; } catch { return false; }
}

/**
 * `agy models` as role-catalog entries (spec 2026-11-18 §3.3): Gemini ids only, one entry per base id with provider
 * `agy-cli` and its efforts in level order. An id with no effort suffix (the orchestrator) is skipped, as is a base id
 * that does not round-trip as a selector's model segment. Null when no Gemini entry is left: an exit-0 listing with none is that source failing.
 */
export function parseAgyCatalog(stdout: string): CatalogModel[] | null {
  const byBase = new Map<string, Set<OmpEffort>>();
  for (const { id } of parseAgyModels(stdout)) {
    const m = AGY_GEMINI_EFFORT.exec(id);
    if (!m) continue;
    const [, base, effort] = m as unknown as [string, string, OmpEffort];
    if (!roundTrips(base)) continue;
    byBase.set(base, (byBase.get(base) ?? new Set<OmpEffort>()).add(effort));
  }
  const out = [...byBase].map(([id, efforts]): CatalogModel => ({ provider: "agy-cli", id, thinking: EFFORT_ORDER.filter((e) => efforts.has(e)) }));
  return out.length > 0 ? out : null;
}

/**
 * One `agy models` for the role catalog, bounded like the voice listing, under agy's own home and the child temp root.
 * Binary, home and passthrough come from `env` (the env the caller resolved omp's half from). Null on any failure (exit,
 * timeout, spawn error, no Gemini entry); never throws. Tests inject the spawn.
 */
export async function readAgyCatalog(spawnImpl: SpawnImpl = defaultSpawnImpl, from: NodeJS.ProcessEnv = process.env): Promise<CatalogModel[] | null> {
  try {
    const env = { ...buildChildEnv(from.HOUGE_AGY_ENV_PASSTHROUGH), HOME: agyHome(from), TMPDIR: childTmpRoot() };
    const r = await spawnImpl(resolveAgyBinary(from) ?? agyBinary(from), ["models"], { timeoutMs: LIST_TIMEOUT_MS, cwd: daemonTmpRoot(), env, maxBytes: LIST_MAX_BYTES, input: "" });
    const models = r.code === 0 && !r.timedOut && !r.spawnError ? parseAgyCatalog(r.stdout) : null;
    if (models === null) console.warn(`[agy] model catalog read failed (exit ${r.code ?? "null"}${r.timedOut ? ", timed out" : ""})`);
    return models;
  } catch (error) {
    console.warn(`[agy] model catalog read failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Dotted numeric versions compared part by part: "3.10" is newer than "3.9". */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number); const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The display name (what `--model` takes, live since 2026-09-29) of the highest-versioned Gemini Flash or Hydrogen low; null if none. */
export function pickVoiceModel(models: readonly AgyModel[], exclude: ReadonlySet<string> = new Set()): string | null {
  let best: { version: string; name: string } | undefined;
  for (const m of models) {
    const v = exclude.has(m.name) ? undefined : VOICE_MODEL_ID.exec(m.id)?.[1];
    if (v !== undefined && (!best || compareVersions(v, best.version) > 0)) best = { version: v, name: m.name };
  }
  return best?.name ?? null;
}

/** One `agy models` read; null on any failure. Never throws. */
async function listVoiceModel(binary: string, spawnImpl: SpawnImpl, exclude: ReadonlySet<string>): Promise<string | null> {
  try {
    const env = { ...buildChildEnv(process.env.HOUGE_AGY_ENV_PASSTHROUGH), TMPDIR: childTmpRoot() };
    const r = await spawnImpl(binary, ["models"], { timeoutMs: LIST_TIMEOUT_MS, cwd: daemonTmpRoot(), env, maxBytes: LIST_MAX_BYTES, input: "" });
    return r.code === 0 && !r.timedOut && !r.spawnError ? pickVoiceModel(parseAgyModels(r.stdout), exclude) : null;
  } catch (error) {
    console.warn(`[agy] model listing failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The cached voice model, else a fresh `agy models` read. A success is cached 6 h; a failure (null: the caller passes no
 * `--model`, so agy uses its own default) is cached 10 min, then retried. Never throws.
 */
export async function resolveAgyVoiceModel(binary: string, spawnImpl: SpawnImpl, now: number = Date.now()): Promise<string | null> {
  if (cache && cache.binary === binary && now - cache.at < (cache.model === null ? FAILURE_TTL_MS : CACHE_TTL_MS)) return cache.model;
  for (const [name, at] of rejected) if (now - at >= CACHE_TTL_MS) rejected.delete(name);
  const model = await listVoiceModel(binary, spawnImpl, new Set(rejected.keys()));
  if (model === null) console.warn("[agy] no Gemini Flash or Hydrogen low model from `agy models`; using agy's default model");
  cache = { binary, model, at: now };
  return model;
}

/**
 * agy refused `model` as retired: drop the cache and exclude that name from picks for CACHE_TTL_MS, so a stale listing
 * that still shows it cannot cache it again (the next pick is the next-best flash-tier low, or null = agy's own default).
 */
export function invalidateAgyVoiceModel(model: string, now: number = Date.now()): void {
  cache = undefined;
  rejected.set(model, now);
}

/** @internal Tests only. */
export function resetAgyModelCacheForTest(): void {
  cache = undefined;
  rejected.clear();
}
