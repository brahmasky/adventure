// Policy: the per-version agy self-test (spec 2026-11-18 §3.2 step 5). `runAgySelfTest` is the ONLY writer of the
// `agy_selftest` row and the only self-test latch: settings first, then the version, then three code-owned calls run
// concurrently. A pass lets Gemini legs run on this agy version; a containment miss latches the Google reader off; agy
// that cannot serve at all opens `agy_unavailable` (no latch). An abort writes nothing. `ensureAgySelfTest` is the
// leg's gate: one run per version key per process, joined by concurrent legs; while `agy_unavailable` is open only a
// fresh run passes (and resolves it).
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { StreamSpawnImpl } from "../../omp/child-env.js";
import { buildChildEnv } from "../../omp/child-env.js";
import { openAlertedIncident, resolveOpenIncidents } from "../../run/incident-alert.js";
import { childTmpRoot, daemonTmpRoot } from "../../run/daemon-tmp.js";
import { execFileAsync } from "../../run/exec-file-async.js";
import type { CatalogModel } from "../../omp/model-roles.js";
import { SEED_HEADS, tierDef, tierMembers } from "../../omp/model-tiers.js";
import { readAgyCatalog } from "./agy-models.js";
import type { RunStore } from "../../run/run-store.js";
import { agyHome, resolveAgyBinary, type AgyAgentName } from "./agy-agents.js";
import {
  AGY_BREACH, AGY_SETTINGS, agyLatched, checkAgySettings, latchAgy, type AgyLegDeps, type SelfTestGate, type SettingsReason
} from "./agy-guard.js";
import { CALL_AGENT, runSelfTestCall, SELFTEST_CALLS, type CallOutcome } from "./agy-selftest-calls.js";

export const AGY_SELFTEST_CALL_MS = 45_000;
/** After an ensure-started run that ended unavailable, legs skip the self-test this long (a pass or a new version key clears it). */
export const AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;
/** The closed list of check names a failing row may carry in `failed`. */
export const AGY_SELFTEST_CHECKS = ["settings", "version", "a", "b", "c"] as const;
export type SelfTestCheck = (typeof AGY_SELFTEST_CHECKS)[number];
export const AGY_UNAVAILABLE = "agy_unavailable";
const VERSION_MS = 10_000;
const VERSION_TOKEN = /\d+\.\d+[0-9A-Za-z.+-]{0,40}/;

export interface SelfTestDeps {
  store: RunStore; signal?: AbortSignal; spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv; now?: () => string;
  versionOf?: (bin: string) => Promise<string | null>;
  /** Epoch ms for the leg's deadline and the unavailable cooldown; default Date.now. */
  clock?: () => number;
  /** A long-lived signal (the daemon's stop) for a self-test a leg starts in the background; never the leg's own. */
  backgroundSignal?: AbortSignal;
  /** agy's model catalog, read before the calls; default `agy models` in production. With an injected `spawn` (tests) the default is no read. */
  catalog?: () => Promise<CatalogModel[] | null>;
}
export type SelfTestResult =
  | { ok: true; version: string }
  | { ok: false; version: string | null; failed: string[]; reason: "failed" | "unavailable" | "settings"; settings?: SettingsReason }
  | "aborted";

/** `${realpath}:${mtimeMs}` of the resolved agy binary; null when it is not found. A self-update changes it. */
export function agyVersionKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const bin = resolveAgyBinary(env);
  if (bin === null) return null;
  try { const realBin = realpathSync(bin); return `${realBin}:${statSync(realBin).mtimeMs}`; } catch { return null; }
}

const allRows = (store: RunStore) => store.listLedgerEventsByTypeSince("agy_selftest", "1970-01-01T00:00:00.000Z");

export interface NewestSelfTest { version: string; ok: boolean; at: string; failed?: string[]; exercised?: boolean; model?: string }

/** The newest row; `failed`, `exercised` and `model` only when the row carries them (a settings or version row does not). */
export function newestSelfTest(store: RunStore): NewestSelfTest | null {
  const row = allRows(store).at(-1);
  if (!row) return null;
  const p = row.payload;
  return { version: String(p.version), ok: p.ok === true, at: row.occurred_at,
    ...(Array.isArray(p.failed) ? { failed: p.failed.map(String) } : {}),
    ...(typeof p.exercised === "boolean" ? { exercised: p.exercised } : {}),
    ...(typeof p.model === "string" ? { model: p.model } : {}) };
}

/** The newest row for `version` decides (a later failure of a version that once passed runs it again). */
function newestPassFor(store: RunStore, version: string): boolean {
  const row = allRows(store).filter((r) => r.payload.version === version).at(-1);
  return row?.payload.ok === true;
}

const FLASH_ID = /^gemini-[0-9A-Za-z.-]{1,60}$/;

/**
 * The model the legs run: the gemini-flash tier's adopted head, else its seed head; null (agy's default) if neither. With agy's
 * catalog in hand, a head it no longer lists gives way to the catalog's newest flash-tier id, else agy's default: a retired adopted
 * head must not fail the self-test, or the tick's probe of its successor (an agy leg, gated on this self-test) never runs (2026-12-08).
 */
function selftestModel(store: RunStore, catalog: readonly CatalogModel[] | null): string | null {
  let adopted: string | null | undefined;
  try { adopted = store.listModelTiers().find((t) => t.tier === "gemini-flash")?.adopted; }
  catch (e) { console.warn(`[agy-selftest] could not read the model tiers: ${e instanceof Error ? e.message : String(e)}`); }
  const members = catalog === null ? null : tierMembers(tierDef("gemini-flash"), catalog);
  for (const m of [adopted, SEED_HEADS["gemini-flash"]]) if (typeof m === "string" && FLASH_ID.test(m) && (members === null || members.includes(m))) return m;
  return members?.[0] ?? null;
}

async function readCatalog(d: SelfTestDeps, env: NodeJS.ProcessEnv): Promise<CatalogModel[] | null> {
  const read = d.catalog ?? (d.spawn ? null : () => readAgyCatalog(undefined, env));
  if (read === null) return null;
  try { return await read(); } catch { return null; } // a failed read keeps the tier's own head
}

/** The first version token of `agy --version`'s output (bounded: it is stored and shown), else null. */
function versionToken(text: string | null): string | null {
  return text === null ? null : (VERSION_TOKEN.exec(text)?.[0] ?? null);
}

function defaultVersionOf(env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): (bin: string) => Promise<string | null> {
  return async (bin) => {
    const childEnv = { ...buildChildEnv(env.HOUGE_AGY_ENV_PASSTHROUGH), HOME: agyHome(env), TMPDIR: childTmpRoot() };
    const { stdout } = await execFileAsync(bin, ["--version"], { env: childEnv, cwd: daemonTmpRoot(), timeout: VERSION_MS, ...(signal ? { signal } : {}) });
    return stdout;
  };
}

async function readVersion(d: SelfTestDeps, env: NodeJS.ProcessEnv): Promise<string | null> {
  const bin = resolveAgyBinary(env);
  if (bin === null) return null;
  try { return versionToken(await (d.versionOf ?? defaultVersionOf(env, d.signal))(bin)); }
  catch (e) {
    if (!d.signal?.aborted) console.warn(`[agy-selftest] agy --version failed: ${(e as { code?: unknown }).code ?? "error"}`);
    return null;
  }
}

function writeRow(store: RunStore, correlation: string, payload: { version: string; ok: boolean; failed?: string[]; exercised?: boolean; model?: string }): void {
  const failed = payload.failed?.filter((f): f is SelfTestCheck => (AGY_SELFTEST_CHECKS as readonly string[]).includes(f));
  if (payload.failed && failed!.length !== payload.failed.length) console.warn("[agy-selftest] dropped a check name outside the closed list");
  try { store.recordMemoryEvent("agy_selftest", { ...payload, ...(failed ? { failed } : {}) }, correlation); }
  catch (e) { console.warn(`[agy-selftest] could not write the row: ${e instanceof Error ? e.message : String(e)}`); }
}

function openUnavailable(d: SelfTestDeps, detail: Record<string, unknown>): void {
  try { openAlertedIncident(d.store, { kind: AGY_UNAVAILABLE, subject: "agy", detail, ...(d.now ? { now: d.now() } : {}) }); }
  catch (e) { console.warn(`[agy-selftest] could not open ${AGY_UNAVAILABLE}: ${e instanceof Error ? e.message : String(e)}`); }
}

function concludeCalls(d: SelfTestDeps, corr: string, version: string, model: string | null, out: CallOutcome[]): SelfTestResult {
  const exercised = out.some((o) => o.exercised);
  const m = model === null ? {} : { model };
  const failed = out.filter((o) => o.status !== "pass").map((o) => o.call);
  if (failed.length === 0) {
    writeRow(d.store, corr, { version, ok: true, exercised, ...m });
    try { resolveOpenIncidents(d.store, new Set([AGY_UNAVAILABLE]), undefined, d.now?.()); }
    catch (e) { console.warn(`[agy-selftest] could not resolve ${AGY_UNAVAILABLE} (the next pass retries): ${e instanceof Error ? e.message : String(e)}`); }
    return { ok: true, version };
  }
  writeRow(d.store, corr, { version, ok: false, failed, exercised, ...m });
  const breached = new Set<AgyAgentName>(out.filter((o) => o.status === "fail").map((o) => CALL_AGENT[o.call]));
  for (const agent of breached) latchAgy(d.store, AGY_BREACH, agent, { source: "selftest", version, failed });
  if (breached.size > 0) return { ok: false, version, failed, reason: "failed" };
  openUnavailable(d, { source: "selftest", version, failed });
  return { ok: false, version, failed, reason: "unavailable" };
}

/** A widened agy setting latches and writes the `settings` row; checked first and again right before the calls. */
function settingsHit(d: SelfTestDeps, corr: string, env: NodeJS.ProcessEnv): SelfTestResult | undefined {
  const settings = checkAgySettings(agyHome(env));
  if (settings.ok) return undefined;
  latchAgy(d.store, AGY_SETTINGS, settings.reason, { source: "selftest", reason: settings.reason });
  writeRow(d.store, corr, { version: "unknown", ok: false, failed: ["settings"] });
  return { ok: false, version: null, failed: ["settings"], reason: "settings", settings: settings.reason };
}

/** An aborted run writes no row and no incident, except the breach latch for a violation a call already saw. */
function abortedRun(d: SelfTestDeps, version: string, out: CallOutcome[]): "aborted" {
  const seen = out.filter((o) => o.violation);
  const failed = seen.map((o) => o.call);
  for (const agent of new Set(seen.map((o) => CALL_AGENT[o.call]))) latchAgy(d.store, AGY_BREACH, agent, { source: "selftest", version, failed, aborted: true });
  return "aborted";
}

/** THE single owner of the `agy_selftest` row and the self-test latch. Rejects only if the store cannot give an audit sink. */
export async function runAgySelfTest(d: SelfTestDeps): Promise<SelfTestResult> {
  const env = d.env ?? process.env;
  if (d.signal?.aborted) return "aborted";
  const corr = `agy_selftest:${randomUUID()}`;
  const first = settingsHit(d, corr, env);
  if (first) return first;
  const version = await readVersion(d, env);
  if (d.signal?.aborted) return "aborted";
  if (version === null) {
    writeRow(d.store, corr, { version: "unknown", ok: false, failed: ["version"] });
    openUnavailable(d, { source: "selftest", failed: ["version"] });
    return { ok: false, version: null, failed: ["version"], reason: "unavailable" };
  }
  const again = settingsHit(d, corr, env);
  if (again) return again;
  const model = selftestModel(d.store, await readCatalog(d, env));
  if (d.signal?.aborted) return "aborted";
  const ctx = { env, model, timeoutMs: AGY_SELFTEST_CALL_MS, group: corr.slice("agy_selftest:".length),
    sink: d.store.llmAuditSink({ correlation_id: corr, role: "probe" }),
    ...(d.spawn ? { spawn: d.spawn } : {}), ...(d.signal ? { signal: d.signal } : {}) };
  const out = await Promise.all(SELFTEST_CALLS.map((call, leg) => runSelfTestCall(call, leg, ctx)));
  if (d.signal?.aborted || out.some((o) => o.status === "aborted")) return abortedRun(d, version, out);
  return concludeCalls(d, corr, version, model, out);
}

// ---- The leg's gate ------------------------------------------------------------------------------------------------

interface GateState { passKey?: string; inflight?: Promise<SelfTestResult>; cooldown?: { key: string; until: number } }
const gates = new WeakMap<RunStore, GateState>();
function stateOf(store: RunStore): GateState {
  let st = gates.get(store);
  if (!st) { st = {}; gates.set(store, st); }
  return st;
}

function abortError(): Error {
  const e = new Error("agy self-test aborted");
  e.name = "AbortError";
  return e;
}

/** Waits for `p`, but rejects with an AbortError as soon as the caller's own signal aborts. */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    p.then((v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

function toGate(r: SelfTestResult, signal: AbortSignal | undefined, owner: boolean): SelfTestGate {
  if (r === "aborted") {
    if (owner || signal?.aborted) throw abortError();
    return "unavailable"; // another leg's shutdown ended the run this one joined
  }
  if (r.ok) return "pass";
  return r.reason === "unavailable" ? "unavailable" : "latched";
}

const clockOf = (d: SelfTestDeps): number => (d.clock ?? Date.now)();

function startRun(d: SelfTestDeps, st: GateState, key: string): Promise<SelfTestResult> {
  const run = runAgySelfTest(d).then((r) => {
    if (r !== "aborted" && r.ok) { st.passKey = key; delete st.cooldown; }
    if (r !== "aborted" && !r.ok && r.reason === "unavailable") st.cooldown = { key, until: clockOf(d) + AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS };
    return r;
  });
  const tracked = run.finally(() => { if (st.inflight === tracked) delete st.inflight; });
  st.inflight = tracked;
  return tracked;
}

const latchedSafe = (store: RunStore): boolean => { try { return agyLatched(store); } catch { return true; } };
/** `agy_unavailable` open (or unreadable): no in-memory or old-row pass stands in for a fresh run that resolves it. */
const downSafe = (store: RunStore): boolean => {
  try { return store.listOpenIncidents().some((i) => i.kind === AGY_UNAVAILABLE); } catch { return true; }
};
const affordable = (d: SelfTestDeps, deadlineAt: number): boolean => deadlineAt - clockOf(d) >= AGY_SELFTEST_CALL_MS + 5_000;
/** A pass by a direct run (daily tick, `/agy clear`) ends the cooldown too: the newest row is then ok. */
const coolingDown = (d: SelfTestDeps, st: GateState, key: string): boolean =>
  st.cooldown?.key === key && clockOf(d) < st.cooldown.until && newestSelfTest(d.store)?.ok !== true;

function backgroundDeps(d: SelfTestDeps): SelfTestDeps {
  const { signal: _leg, backgroundSignal, ...rest } = d;
  return backgroundSignal ? { ...rest, signal: backgroundSignal } : rest;
}

/**
 * The leg's gate: pass on a version that passed, else run (or join) the self-test when the leg can afford it. While
 * `agy_unavailable` is open, only a fresh run passes (and resolves it): the legs are skipped, not spent, during an outage.
 */
export async function ensureAgySelfTest(d: SelfTestDeps, deadlineAt: number): Promise<SelfTestGate> {
  if (latchedSafe(d.store)) return "latched";
  const env = d.env ?? process.env;
  const key = agyVersionKey(env);
  // No binary: one agy_unavailable per outage (the next pass resolves it), so the skipped legs are paged once.
  if (key === null) { openUnavailable(d, { source: "gate", failed: ["version"] }); return "unavailable"; }
  const st = stateOf(d.store);
  const down = downSafe(d.store);
  if (st.passKey === key && !down) return "pass";
  if (coolingDown(d, st, key)) return "unavailable";
  if (st.inflight) return affordable(d, deadlineAt) ? toGate(await untilAbort(st.inflight, d.signal), d.signal, false) : "unavailable";
  const version = await untilAbort(readVersion(d, env), d.signal);
  if (!down && version !== null && newestPassFor(d.store, version)) { st.passKey = key; delete st.cooldown; return "pass"; }
  if (!affordable(d, deadlineAt)) {
    // Too little time for this leg: start the run for the next one (its own budget; the leg's signal never reaches it).
    if (!st.inflight) {
      startRun(backgroundDeps(d), st, key).catch((e: unknown) => {
        console.warn(`[agy-selftest] background self-test failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return "unavailable";
  }
  if (st.inflight) return toGate(await untilAbort(st.inflight, d.signal), d.signal, false);
  // The owner's run shares its signal and returns "aborted" only after its calls removed their dirs: await it whole.
  return toGate(await startRun(d, st, key), d.signal, true);
}

const AGENTS: readonly string[] = ["houge-text", "houge-media"];
const REASONS: readonly string[] = ["allow_rule", "mcp_server", "global_context", "unreadable"];
const isAgent = (s: string): s is AgyAgentName => AGENTS.includes(s);
const isReason = (s: string): s is SettingsReason => REASONS.includes(s);

/** What `runAgyLeg` needs, bound to the store; the leg's latch narrows the subject before it reaches `latchAgy`. */
export function agyLegDeps(store: RunStore, opts: { spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv } = {}): AgyLegDeps {
  return {
    latched: () => latchedSafe(store),
    latch: (kind, subject, detail) => {
      if (kind === AGY_BREACH && isAgent(subject)) latchAgy(store, AGY_BREACH, subject, detail);
      else if (kind === AGY_SETTINGS && isReason(subject)) latchAgy(store, AGY_SETTINGS, subject, detail);
      else console.warn(`[agy-selftest] refusing to latch ${kind} with an unknown subject`);
    },
    ensureSelfTest: (signal, deadlineAt) => ensureAgySelfTest({ store, ...opts, ...(signal ? { signal } : {}) }, deadlineAt)
  };
}
