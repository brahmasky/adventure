import { spawn, type ChildProcess } from "node:child_process";
import type { LlmAuditSink, LlmErrorKind } from "../audit.js";
import type { LlmResult } from "../types.js";
import type { StoreVerdict } from "../../omp/omp-store-check.js";
import { gateOmpSpawn } from "../../omp/omp-spawn-gate.js";
import { isGatewayFailure, ompChildEnv, ompRoot, OmpGatewayTokenMissing, writeOneShotConfigFile } from "../../omp/omp-gateway.js";
import { childTmpRoot, resolveDaemonTmpDir } from "../../run/daemon-tmp.js";
import type { OmpConfig } from "../../omp/omp-config.js";
import type { OmpCheckFailure, OmpCheckResult } from "../../omp/omp-version.js";
import type { StreamSpawnImpl } from "../../omp/child-env.js";
import type { AgyLegDeps } from "./agy-guard.js";
import { runAgyLeg, type AgyLegInput, type AgyLegResult } from "./agy-leg.js";
import { sharedOmpVersionCache } from "../../omp/omp-version-cache.js";
import { gatewayMonitor } from "../../omp/omp-gateway-health.js";
import { classifyOmpError, ONESHOT_WALK_KINDS, parseFrameLine, summarizeAssistantMessage, type AssistantSummary } from "../../omp/omp-frames.js";
import { familyOf, formatModelString, type ModelFamily, type ModelString } from "../../omp/model-string.js";
import { resolveModelRolesMode } from "../../omp/model-roles.js";

export interface OneShotInput {
  seat: string; chain: ModelString[]; prompt: string; files?: string[];
  correlationId: string; timeoutMs?: number; plannerFamily?: ModelFamily;
  /** The daemon's stop: aborting kills the in-flight leg's process group and ends the call (no later leg; the leg is audited error{shutdown}). */
  signal?: AbortSignal;
  /** Epoch ms bounding the whole chain: each leg's timeout is what it leaves (audited `timeout`), and no leg starts after it. */
  deadlineAt?: number;
  /** Spec 2026-11-25 §3.2: a per-leg check of the answer. A leg whose answer fails it (or makes it throw) is audited `invalid_output` and the chain walks on. */
  accept?: (answer: string) => boolean;
  /** Providers dropped from the chain before the walk (the quarantine keeps `agy-cli` off Gmail and google_api reads). */
  excludeProviders?: readonly string[];
}
export interface OneShotDeps {
  cfg: OmpConfig; audit: LlmAuditSink; versionCheck?: () => OmpCheckResult | Promise<OmpCheckResult>;
  /** Every version check's outcome, pass or refuse — the caller opens or clears its omp incidents. */
  onVersionCheck?: (check: OmpCheckResult) => void;
  /** Each leg's client-token read: true when the token file was missing (the leg did not spawn), false when it was present. */
  onGatewayToken?: (missing: boolean) => void;
  /** The planner-store verdict, pass or refuse (ADR 0032 D11): the caller opens or clears its store incident. */
  onStoreCheck?: (verdict: StoreVerdict) => void;
  /** A failed leg's error text is the auth gateway's own (isGatewayFailure): the caller may run its health check. */
  onGatewayFailure?: () => void;
  /** REQUIRED, like `audit` (src/llm/audit.ts records why an optional hook was removed): the guard every agy-cli leg runs under. */
  agy: AgyLegDeps & { spawn?: StreamSpawnImpl };
}

const STDOUT_CAP_BYTES = 8 * 1024 * 1024;

export function ompOneShotArgs(cfg: OmpConfig, m: ModelString, files: string[], configFile: string): string[] {
  const args = ["--profile", cfg.profile, "--config", configFile, "-p", "--mode", "json", "--no-session", "--no-tools",
    "--no-extensions", "--no-skills", "--no-rules", "--model", `${m.provider}/${m.model}`];
  if (m.effort) args.push("--thinking", m.effort);
  for (const f of files) args.push(`@${f}`);
  return args;
}

interface LegOutcome { summary: AssistantSummary | null; error?: string; timedOut: boolean; latencyMs: number; aborted?: boolean }

/** After omp exits (or is killed), how long its stdout may still drain before the leg settles without it. */
export const LEG_EXIT_GRACE_MS = 500;

interface LegState { out: string; err: string; bytes: number; timedOut: boolean; settled: boolean; code: number | null | undefined }

interface LegSpawn { env: Record<string, string>; configFile: string }

/** The leg's child env (allowlist plus the gateway client token) and overlay file; a missing token is the leg's spawn error, not a throw. */
function legSpawn(cfg: OmpConfig, onGatewayToken?: (missing: boolean) => void): LegSpawn | LegOutcome {
  const started = Date.now();
  try {
    const env = ompChildEnv(cfg, ompRoot());
    onGatewayToken?.(false);
    return { env, configFile: writeOneShotConfigFile(resolveDaemonTmpDir()) };
  } catch (e) {
    if (!(e instanceof OmpGatewayTokenMissing)) return { summary: null, error: `spawn error: ${e instanceof Error ? e.message : String(e)}`, timedOut: false, latencyMs: Date.now() - started };
    onGatewayToken?.(true);
    return { summary: null, error: `spawn error: ${e.code}`, timedOut: false, latencyMs: Date.now() - started };
  }
}

function legOutcome(st: LegState, started: number): LegOutcome {
  const summaries = st.out.split("\n").map(parseFrameLine).filter((f) => f !== null).map(summarizeAssistantMessage).filter((s) => s !== null);
  const error = st.timedOut ? "timed out" : st.code !== 0 ? `exit ${st.code ?? "signal"}: ${st.err.slice(0, 300)}` : undefined;
  return { summary: summaries.at(-1) ?? null, ...(error ? { error } : {}), timedOut: st.timedOut, latencyMs: Date.now() - started };
}

/** SIGKILL omp's whole process group (it is the group leader): a helper that inherited stdout dies with it. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
}

/**
 * One leg. Settles exactly once (explicit flag): on `close`, or on `exit` plus LEG_EXIT_GRACE_MS when a helper still
 * holds stdout, or on the timeout plus the same grace after the group kill — never on a helper's lifetime (B11).
 */
function runLeg(cfg: OmpConfig, m: ModelString, input: OneShotInput, spawnEnv: LegSpawn): Promise<LegOutcome> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cfg.bin, ompOneShotArgs(cfg, m, input.files ?? [], spawnEnv.configFile), {
      // TMPDIR: <cache>/children, a sibling of the clean rooms (never inside one), not planner-writable /tmp or os.tmpdir()
      env: { ...spawnEnv.env, TMPDIR: childTmpRoot() }, stdio: ["pipe", "pipe", "pipe"], detached: true
    });
    const st: LegState = { out: "", err: "", bytes: 0, timedOut: false, settled: false, code: undefined };
    let drain: ReturnType<typeof setTimeout> | undefined;
    const settle = (o?: LegOutcome) => {
      if (st.settled) return;
      st.settled = true; clearTimeout(timer); clearTimeout(drain); input.signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy(); child.stderr.destroy();
      resolve(o ?? legOutcome(st, started));
    };
    // A settled leg (an abort) arms nothing more: a kill after it could hit a reused pid.
    const settleAfterGrace = () => { if (st.settled) return; clearTimeout(drain); drain = setTimeout(() => { killGroup(child); settle(); }, LEG_EXIT_GRACE_MS); };
    const timer = setTimeout(() => { st.timedOut = true; killGroup(child); settleAfterGrace(); }, input.timeoutMs ?? cfg.oneshotTimeoutMs);
    const onAbort = () => { killGroup(child); settle({ summary: null, timedOut: false, latencyMs: Date.now() - started, aborted: true }); };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => { st.bytes += d.length; if (st.bytes <= STDOUT_CAP_BYTES) st.out += d.toString("utf8"); else killGroup(child); });
    child.stderr.on("data", (d: Buffer) => { if (st.err.length < 4096) st.err += d.toString("utf8"); });
    child.stdin.on("error", () => { /* child exited before reading stdin; exit/close settles */ });
    child.on("error", (e) => settle({ summary: null, error: `spawn error: ${e.message}`, timedOut: st.timedOut, latencyMs: Date.now() - started }));
    child.on("exit", (code) => { st.code = code; settleAfterGrace(); });
    child.on("close", (code) => { if (st.code === undefined) st.code = code; settle(); });
    child.stdin.end(input.prompt);
  });
}

function legFailure(o: LegOutcome): string | null {
  if (o.timedOut) return "timed out";
  if (o.summary?.stopReason === "error" || o.summary?.errorMessage) return o.summary.errorMessage ?? "error";
  if (o.error) return o.error;
  if (!o.summary || o.summary.text.trim().length === 0) return "produced no answer";
  return null;
}

/** The failure text an unaccepted answer stands for; classified as `invalid_output` below, never by classifyOmpError. */
const INVALID_OUTPUT = "invalid_output";

/** True when the leg's answer passes the caller's check (none = passes); a throwing check fails closed. */
function accepted(input: OneShotInput, answer: string): boolean {
  if (input.accept === undefined) return true;
  try { return input.accept(answer) === true; } catch { return false; }
}

/** The leg's input under the chain's deadline: its timeout is what the deadline leaves; null once nothing is left. */
function legUnderDeadline(input: OneShotInput, cfg: OmpConfig): OneShotInput | null {
  if (input.deadlineAt === undefined) return input;
  const left = input.deadlineAt - Date.now();
  return left <= 0 ? null : { ...input, timeoutMs: Math.min(input.timeoutMs ?? cfg.oneshotTimeoutMs, left) };
}

/**
 * omp cannot hear audio: it inlines Ogg bytes as TEXT and the model invents a transcript (ruling 2,
 * live probe 2026-09-30). Code-owned refusal at the chokepoint — voice belongs to the agy-cli leg.
 */
export const OMP_AUDIO_REFUSED = "omp one-shot refuses audio (voice runs on the agy-cli leg)";
const AUDIO_FILE = /\.(opus|ogg|oga|mp3|wav|m4a|aac|flac|amr|weba)$/i;

/** A call the daemon's stop cut short: not a model failure (its leg, if one ran, is audited error{shutdown}). */
const ABORTED: LlmResult = { ok: false, provider: "omp", error: "aborted: the daemon is stopping", aborted: true };

/**
 * D10 as a skip rule (spec 2026-10-06 §8), resolved mode only. A reader call that knows the planner's family runs its
 * candidates of another family first, then the rest, each group in list order. When every candidate shares the family
 * the order stands, and every leg is flagged family_collapse below, as before. `HOUGE_MODEL_ROLES=static` (read per
 * call) keeps the list order exactly, as before stage A (spec §4.3).
 */
function readerOrder(input: OneShotInput): ModelString[] {
  if (input.seat !== "reader" || input.plannerFamily === undefined) return input.chain;
  if (resolveModelRolesMode(process.env) === "static") return input.chain;
  const cross = input.chain.filter((m) => familyOf(m) !== input.plannerFamily);
  return [...cross, ...input.chain.filter((m) => familyOf(m) === input.plannerFamily)];
}

function notifyGatewayFailure(deps: OneShotDeps): void {
  try { deps.onGatewayFailure?.(); } catch (e) { console.error(`[omp-oneshot] onGatewayFailure threw (${e instanceof Error ? e.name : "error"})`); }
}

/** The daemon's gateway monitor answers the hooks a caller left unset: every one-shot, whoever calls it, reports a missing token and a gateway failure. */
function withGatewayHooks(deps: OneShotDeps): OneShotDeps {
  const m = gatewayMonitor();
  if (m === null) return deps;
  return { ...deps, onGatewayToken: deps.onGatewayToken ?? ((missing) => m.tokenSeen(missing)), onGatewayFailure: deps.onGatewayFailure ?? (() => { void m.ensure(true); }) };
}

/** omp's gates for one call: the version check, then the spawn gate; a refusal skips the omp legs only (spec 2026-11-18 §3.5). */
type OmpGate = { ok: true } | { ok: false; reason: string; omp_check?: OmpCheckFailure };

/** Runs once per call, before the first omp leg: `onVersionCheck` and `onStoreCheck` fire once, so the incidents open as before. */
async function ompGateOnce(deps: OneShotDeps): Promise<OmpGate> {
  const version = await (deps.versionCheck ?? (() => sharedOmpVersionCache(deps.cfg).current()))(); // one exec per omp binary (spec §3); never blocks the loop
  deps.onVersionCheck?.(version);
  // No leg ran, so no audit row: the structured check rides out for the caller's incident (ruling 6).
  if (!version.ok) return { ok: false, reason: version.reason, omp_check: version };
  const gate = gateOmpSpawn(deps.cfg, ompRoot(), resolveDaemonTmpDir()); // fresh store check, routing written, no root override: before every spawn (5.1 m)
  if (gate.store) { const v = gate.store; try { deps.onStoreCheck?.(v); } catch (e) { console.error(`[omp-oneshot] store incident not recorded: ${e instanceof Error ? e.name : "error"}`); } } // the refusal below stands either way
  return gate.ok ? { ok: true } : { ok: false, reason: gate.code }; // no leg ran: nothing is audited
}

/** How one leg ended: the call's result, or its `<provider/id>: <kind>` entry and whether the walk goes on. */
type Step = { result: LlmResult } | { entry: string; walkOn: boolean; attempted: boolean } | { skipped: string };

function auditBase(input: OneShotInput, m: ModelString, i: number, latencyMs: number) {
  const family = familyOf(m);
  return {
    provider: m.provider, role: "", latency_ms: latencyMs, family, leg_index: i,
    attempt_group: input.correlationId, request_key: `${input.correlationId}:${i}`,
    ...(input.plannerFamily !== undefined && input.plannerFamily === family ? { family_collapse: true } : {})
  };
}

const collapseOf = (input: OneShotInput, m: ModelString) =>
  input.plannerFamily !== undefined ? { family_collapse: familyOf(m) === input.plannerFamily } : {};

async function runOmpLegAudited(input: OneShotInput, leg: OneShotInput, m: ModelString, i: number, deps: OneShotDeps): Promise<Step> {
  const prep = legSpawn(deps.cfg, deps.onGatewayToken);
  const o = "configFile" in prep ? await runLeg(deps.cfg, m, leg, prep) : prep;
  const base = auditBase(input, m, i, o.latencyMs);
  if (o.aborted) {
    // The leg ran, so it is audited — as error{shutdown}, the one kind the llm_leg_failing sweep ignores.
    deps.audit.record({ ...base, outcome: "error", model: m.model, error_kind: "shutdown" });
    return { result: ABORTED };
  }
  const failure = legFailure(o) ?? (o.summary && !accepted(input, o.summary.text) ? INVALID_OUTPUT : null);
  if (failure === null && o.summary) {
    deps.audit.record({ ...base, outcome: "ok", model: o.summary.model ?? m.model,
      ...(o.summary.usage ? { usage: o.summary.usage } : {}),
      ...(o.summary.credentialId !== undefined ? { credential_id: o.summary.credentialId } : {}),
      ...(o.summary.ttftMs !== undefined ? { ttft_ms: o.summary.ttftMs } : {}) });
    return { result: { ok: true, provider: m.provider, model: o.summary.model ?? m.model, answer: o.summary.text,
      ...(o.summary.usage ? { usage: o.summary.usage } : {}), ...collapseOf(input, m) } };
  }
  const kind: LlmErrorKind = o.timedOut ? "timeout" : failure === INVALID_OUTPUT ? "invalid_output" : classifyOmpError(failure ?? "");
  deps.audit.record({ ...base, outcome: "error", model: m.model, error_kind: kind });
  if (failure !== null && isGatewayFailure(failure, deps.cfg)) notifyGatewayFailure(deps);
  // A refusal or an unknown failure is final for the call (spec §8); an answer the caller rejected walks on (spec 2026-11-25 §3.2).
  return { entry: `${formatModelString(m)}: ${kind}`, walkOn: kind === "invalid_output" || ONESHOT_WALK_KINDS.has(kind), attempted: true };
}

export const AGY_PROVIDER = "agy-cli";
const isAgyLeg = (m: ModelString): boolean => m.provider === AGY_PROVIDER;

/** The agy leg's input: houge-media for the one file (null for more than one), the chain's deadline, what it leaves as the timeout. */
function agyLegInput(input: OneShotInput, leg: OneShotInput, m: ModelString, cfg: OmpConfig): AgyLegInput | null {
  const files = input.files ?? [];
  if (files.length > 1) return null;
  const timeoutMs = leg.timeoutMs ?? cfg.oneshotTimeoutMs;
  return {
    agent: files[0] !== undefined ? "houge-media" : "houge-text", model: m.model, ...(m.effort ? { effort: m.effort } : {}),
    prompt: input.prompt, ...(files[0] !== undefined ? { media: { path: files[0] } } : {}),
    timeoutMs, deadlineAt: input.deadlineAt ?? Date.now() + timeoutMs, ...(input.signal ? { signal: input.signal } : {})
  };
}

/** The leg's result; deps missing at runtime (an untyped caller) or a second file fail `transport` without a spawn, the latch first. */
async function agyResult(legIn: AgyLegInput | null, deps: OneShotDeps): Promise<AgyLegResult> {
  const refuse = (error: string): AgyLegResult => ({ ok: false, kind: "transport", error, latencyMs: 0, manageTask: 0 });
  if (!deps.agy) return refuse("agy deps missing"); // fail closed, never a TypeError
  if (legIn !== null) return runAgyLeg(legIn, deps.agy);
  let latched: boolean;
  try { latched = deps.agy.latched(); } catch { latched = true; }
  return latched ? { ok: false, kind: "containment", error: "agy is latched off", latencyMs: 0, manageTask: 0, skipped: true }
    : refuse("an agy leg takes at most one media file");
}

/** An agy leg, audited like an omp leg; a skipped one (latched, widened settings, agy unavailable) spawned nothing and is never audited. */
async function runAgyLegAudited(input: OneShotInput, leg: OneShotInput, m: ModelString, i: number, deps: OneShotDeps): Promise<Step> {
  const legIn = agyLegInput(input, leg, m, deps.cfg);
  const r = await agyResult(legIn, deps);
  if (!r.ok && r.skipped) return { skipped: `${formatModelString(m)}: ${r.kind}` };
  const base = { ...auditBase(input, m, i, r.latencyMs), ...(r.manageTask > 0 ? { manage_task: r.manageTask } : {}) };
  if (r.ok && !accepted(input, r.answer)) {
    deps.audit.record({ ...base, outcome: "error", model: m.model, error_kind: "invalid_output" });
    return { entry: `${formatModelString(m)}: invalid_output`, walkOn: true, attempted: true };
  }
  if (r.ok) {
    deps.audit.record({ ...base, outcome: "ok", model: r.model, ...(r.usage ? { usage: r.usage } : {}) });
    return { result: { ok: true, provider: AGY_PROVIDER, model: r.model, answer: r.answer, ...(r.usage ? { usage: r.usage } : {}), ...collapseOf(input, m) } };
  }
  if (r.kind === "shutdown") {
    deps.audit.record({ ...base, outcome: "error", model: m.model, error_kind: "shutdown" });
    return { result: ABORTED };
  }
  deps.audit.record({ ...base, outcome: "error", model: m.model, error_kind: r.kind });
  return { entry: `${formatModelString(m)}: ${r.kind}`, walkOn: true, attempted: legIn !== null && Boolean(deps.agy) }; // every agy failure but shutdown walks on
}

interface Walk { errors: string[]; attempted: boolean; skipped: number; gate?: OmpGate }

/**
 * The failed call's result (spec §3.5 result shapes). E always ends with the last leg's `<provider/id>: <kind>` (probeKindOf
 * reads it); a refused omp gate goes before E as `omp: R`, and with no agy leg attempted the refusal is returned as before.
 */
function failedResult(seat: string, w: Walk, legs: number): LlmResult {
  const e = w.errors.join("; ");
  const g = w.gate;
  if (g === undefined || g.ok) {
    const allSkipped = legs > 0 && w.skipped === legs;
    return { ok: false, provider: "omp", error: `all ${seat} legs failed — ${e}`, ...(allSkipped ? { unavailable: true } : {}) };
  }
  const check = g.omp_check ? { omp_check: g.omp_check } : {};
  if (!w.attempted) return g.omp_check ? { ok: false, provider: "omp", error: g.reason, unavailable: true, ...check } : { ok: false, provider: "omp", error: g.reason };
  return { ok: false, provider: "omp", error: `all ${seat} legs failed — omp: ${g.reason}; ${e}`, unavailable: true, ...check };
}

export async function spawnOneShot(input: OneShotInput, rawDeps: OneShotDeps): Promise<LlmResult> {
  const deps = withGatewayHooks(rawDeps);
  if ((input.files ?? []).some((f) => AUDIO_FILE.test(f))) return { ok: false, provider: "omp", error: OMP_AUDIO_REFUSED };
  if (input.signal?.aborted) return ABORTED;
  const chain = readerOrder(input).filter((m) => !(input.excludeProviders ?? []).includes(m.provider));
  const w: Walk = { errors: [], attempted: false, skipped: 0 };
  // A chain with no agy leg (an empty one included) checks omp up front, as before agy legs existed.
  if (!chain.some(isAgyLeg)) w.gate = await ompGateOnce(deps);
  for (const [i, m] of chain.entries()) {
    if (!isAgyLeg(m) && !(w.gate ??= await ompGateOnce(deps)).ok) continue; // refused: this omp leg is skipped, unaudited
    if (input.signal?.aborted) return ABORTED;
    const leg = legUnderDeadline(input, deps.cfg);
    if (leg === null) { w.errors.push(`${formatModelString(m)}: deadline`); break; } // never ran, so never audited
    const step = isAgyLeg(m) ? await runAgyLegAudited(input, leg, m, i, deps) : await runOmpLegAudited(input, leg, m, i, deps);
    if ("result" in step) return step.result;
    if ("skipped" in step) { w.skipped += 1; w.errors.push(step.skipped); continue; }
    if (isAgyLeg(m) && step.attempted) w.attempted = true;
    w.errors.push(step.entry);
    if (!step.walkOn) break;
  }
  return failedResult(input.seat, w, chain.length);
}
