// Policy: ONE contained agy call. Everything that decides what agy may do is fixed here, in code: the
// pinned agent file, the argv, the env, the cwd and the stream judge; the model's prompt decides none of it.
// The leg's failures are structured (`LlmErrorKind`), so the walk above it can route and audit them.
// A latched guard, a widened agy setting or an over-cap prompt spawns nothing. The transcript agy leaves
// behind is deleted after every call, ok or failed.
import { realpathSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { LlmErrorKind } from "../audit.js";
import { buildChildEnv, defaultStreamSpawnImpl, type StreamSpawnImpl, type StreamSpawnResult } from "../../omp/child-env.js";
import { classifyOmpError } from "../../omp/omp-frames.js";
import { childTmpRoot, daemonMkdtemp, gitAncestor } from "../../run/daemon-tmp.js";
import { normalizeAgyUsage, type LlmUsage } from "../../run/llm-usage.js";
import {
  AGY_PROMPT_MAX_BYTES, agyArgv, agyBinary, agyHome, agyPrompt, mediaReadLine, resolveAgyBinary, writeAgentFile,
  type AgyAgentName
} from "./agy-agents.js";
import { AGY_BREACH, AGY_SETTINGS, checkAgySettings, dropAgyConversation, type AgyLegDeps } from "./agy-guard.js";
import { AGY_DEFAULT_MAX_BYTES, AGY_GIT_CWD_REFUSED, AGY_OWN_DEFAULT, UNAVAILABLE_MARKERS } from "./agy-constants.js";
import { createStreamJudge, type StreamOutcome } from "./agy-stream.js";
export { UNAVAILABLE_MARKERS };

const ERROR_MAX = 200;

export interface AgyLegInput {
  agent: AgyAgentName; model: string | null; effort?: string; prompt: string;
  media?: { path: string }; timeoutMs: number; deadlineAt: number; signal?: AbortSignal;
}
export type AgyLegResult =
  | { ok: true; model: string; answer: string; usage?: LlmUsage; manageTask: number; latencyMs: number }
  | { ok: false; kind: LlmErrorKind; error: string; latencyMs: number; manageTask: number; skipped?: true };
export type AgyLegRunDeps = AgyLegDeps & { spawn?: StreamSpawnImpl; env?: NodeJS.ProcessEnv };

type Failure = Extract<AgyLegResult, { ok: false }>;
type Verdict = { kind: LlmErrorKind; error: string } | undefined;

const bound = (s: string): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > ERROR_MAX ? `${flat.slice(0, ERROR_MAX)}…` : flat;
};
const hasMarker = (text: string): boolean => UNAVAILABLE_MARKERS.some((m) => text.toLowerCase().includes(m));
const isAbort = (e: unknown): boolean => e instanceof Error && e.name === "AbortError";

function fail(t0: number, kind: LlmErrorKind, error: string, extra: { manageTask?: number; skipped?: true } = {}): Failure {
  return { ok: false, kind, error: bound(error), latencyMs: Date.now() - t0, manageTask: extra.manageTask ?? 0, ...(extra.skipped ? { skipped: true } : {}) };
}

/** agy's own terminal error (row 5): the text says which failure it is. */
function classifyTerminal(text: string): Verdict {
  const t = text.toLowerCase();
  const msg = `agy status error: ${text}`;
  if (t.includes("invalid model selection")) return { kind: "model_missing", error: msg };
  if (t.includes("unknown agent")) return { kind: "transport", error: msg };
  if (hasMarker(t)) return { kind: "auth", error: msg };
  if (classifyOmpError(text) === "quota") return { kind: "quota", error: msg };
  return { kind: "other", error: msg };
}

/** First match wins (spec 3.5), rows 1-4 on how the child ended, rows 5-7 on what it said. */
function classify(res: StreamSpawnResult, out: StreamOutcome, agent: AgyAgentName, d: AgyLegDeps): Verdict {
  if (res.ended === "abort") return { kind: "shutdown", error: "agy call aborted" };
  if (res.spawnError) return { kind: "transport", error: `agy spawn error: ${res.spawnError.code ?? "unknown"}` };
  if (res.ended === "cap") return { kind: "transport", error: `agy output exceeded ${AGY_DEFAULT_MAX_BYTES} byte cap` };
  if (out.breach) {
    if (out.breach.latch) d.latch(AGY_BREACH, agent, { offender: out.breach.offender });
    return { kind: "containment", error: `agy containment breach: ${out.breach.offender}` };
  }
  if (res.ended === "timeout") return { kind: "timeout", error: "agy timed out" };
  if (out.status !== undefined && out.status !== "SUCCESS") {
    return out.toolSteps > 0
      ? { kind: "other", error: `agy status ${out.status} after a tool step` }
      : classifyTerminal(out.errorText ?? "");
  }
  if (!out.sawResult) {
    return hasMarker(res.stderrExcerpt)
      ? { kind: "auth", error: `agy not signed in: ${res.stderrExcerpt}` }
      : { kind: "other", error: `agy produced no result (exit ${res.code ?? "null"}): ${res.stderrExcerpt}` };
  }
  if (out.answer.length === 0) {
    return out.denied.length > 0
      ? { kind: "containment", error: `agy produced no answer; tool actions denied: ${out.denied.join(", ")}` }
      : { kind: "other", error: "agy produced no answer (empty response)" };
  }
  return undefined;
}

/** Text: a fresh empty dir under the daemon temp root. Media: the caller's media dir (refused inside a git repo). */
async function prepareCwd(i: AgyLegInput): Promise<{ cwd: string; owned: boolean } | { error: string }> {
  let cwd: string;
  if (i.media) cwd = path.dirname(i.media.path);
  else {
    try { cwd = await daemonMkdtemp("houge-agy-"); }
    catch (e) { return { error: `agy workdir setup failed: ${e instanceof Error ? e.message : String(e)}` }; }
  }
  if (gitAncestor(cwd) !== null) {
    if (!i.media) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return { error: AGY_GIT_CWD_REFUSED };
  }
  return { cwd, owned: !i.media };
}

/** The gates that spawn nothing: latch, prompt cap, agy's own settings, the self-test. */
async function gate(i: AgyLegInput, d: AgyLegRunDeps, body: string, home: string, t0: number): Promise<Failure | undefined> {
  let latched: boolean;
  try { latched = d.latched(); } catch { latched = true; }
  if (latched) return fail(t0, "containment", "agy is latched off", { skipped: true });
  if (Buffer.byteLength(agyPrompt(body), "utf8") > AGY_PROMPT_MAX_BYTES) return fail(t0, "transport", `agy prompt exceeds ${AGY_PROMPT_MAX_BYTES} bytes`);
  const settings = checkAgySettings(home);
  if (!settings.ok) {
    d.latch(AGY_SETTINGS, settings.reason, { reason: settings.reason });
    return fail(t0, "containment", `agy settings widened: ${settings.reason}`, { skipped: true });
  }
  try {
    const g = await d.ensureSelfTest(i.signal, i.deadlineAt);
    if (g === "latched") return fail(t0, "containment", "agy is latched off", { skipped: true });
    // Skipped, not audited: agy_unavailable already pages this outage, and a row would also open llm_leg_failing (task 8 ruling).
    if (g === "unavailable") return fail(t0, "transport", "agy is unavailable (self-test could not run)", { skipped: true });
  } catch (e) {
    return isAbort(e) ? fail(t0, "shutdown", "agy call aborted") : fail(t0, "transport", `agy self-test failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return undefined;
}

/** Immediately before the spawn: the self-test await can be long, so the latch and agy's settings are read again. */
function recheck(d: AgyLegRunDeps, home: string, t0: number): Failure | undefined {
  let latched: boolean;
  try { latched = d.latched(); } catch { latched = true; }
  if (latched) return fail(t0, "containment", "agy is latched off", { skipped: true });
  const settings = checkAgySettings(home);
  if (settings.ok) return undefined;
  d.latch(AGY_SETTINGS, settings.reason, { reason: settings.reason });
  return fail(t0, "containment", `agy settings widened: ${settings.reason}`, { skipped: true });
}

function mediaReal(file: string): string | null {
  try { return realpathSync(file); } catch { return null; }
}

/** Spawns agy in `cwd` and returns how it ended with what the judge saw. */
async function spawnAgy(i: AgyLegInput, d: AgyLegRunDeps, cwd: string, body: string, mediaRealpath: string | undefined, env: NodeJS.ProcessEnv): Promise<{ res: StreamSpawnResult; out: StreamOutcome }> {
  const judge = createStreamJudge({ agent: i.agent, ...(mediaRealpath && i.media ? { mediaRealpath, mediaPath: i.media.path } : {}) });
  const args = agyArgv({ agent: i.agent, model: i.model, ...(i.effort === undefined ? {} : { effort: i.effort }), prompt: agyPrompt(body) });
  const childEnv = { ...buildChildEnv(env.HOUGE_AGY_ENV_PASSTHROUGH), TMPDIR: childTmpRoot(), HOME: agyHome(env) };
  writeAgentFile(cwd, i.agent);
  const res = await (d.spawn ?? defaultStreamSpawnImpl)(resolveAgyBinary(env) ?? agyBinary(env), args, {
    cwd, env: childEnv, timeoutMs: i.timeoutMs, maxBytes: AGY_DEFAULT_MAX_BYTES,
    ...(i.signal ? { signal: i.signal } : {}), onLine: judge.onLine
  });
  return { res, out: judge.outcome() };
}

function cleanup(cwd: string, owned: boolean, home: string, conversationId: string | undefined): void {
  if (conversationId && !dropAgyConversation(home, conversationId)) {
    console.warn(`[agy-leg] transcript ${conversationId.slice(0, 8)} was not fully deleted`);
  }
  try {
    if (owned) rmSync(cwd, { recursive: true, force: true });
    else rmSync(path.join(cwd, ".agents"), { recursive: true, force: true }); // the media dir itself is the caller's
  } catch { /* best-effort: a leaked temp dir never fails a good answer */ }
}

export async function runAgyLeg(i: AgyLegInput, d: AgyLegRunDeps): Promise<AgyLegResult> {
  const t0 = Date.now();
  const env = d.env ?? process.env;
  const home = agyHome(env);
  const body = i.media ? `${i.prompt}\n\n${mediaReadLine(i.media.path)}` : i.prompt;
  const gated = await gate(i, d, body, home, t0);
  if (gated) return gated;
  // A lazy self-test spent from the chain's budget: the spawn gets what the deadline still leaves, never more.
  const left = i.deadlineAt - Date.now();
  if (left <= 0) return fail(t0, "timeout", "agy leg had no time left after the self-test");
  const leg = { ...i, timeoutMs: Math.min(i.timeoutMs, left) };
  const real = i.media ? mediaReal(i.media.path) : undefined;
  if (real === null) return fail(t0, "transport", "agy media file could not be resolved");
  const dir = await prepareCwd(i);
  if ("error" in dir) return fail(t0, "transport", dir.error);
  let conversationId: string | undefined;
  try {
    const rechecked = recheck(d, home, t0); // last statement before the spawn; the finally below cleans up a refusal
    if (rechecked) return rechecked;
    const { res, out } = await spawnAgy(leg, d, dir.cwd, body, real, env);
    conversationId = out.conversationId;
    const v = classify(res, out, i.agent, d);
    if (v) return fail(t0, v.kind, v.error, { manageTask: out.manageTask });
    const usage = normalizeAgyUsage(out.usage);
    return { ok: true, model: i.model ?? AGY_OWN_DEFAULT, answer: out.answer, ...(usage ? { usage } : {}), manageTask: out.manageTask, latencyMs: Date.now() - t0 };
  } catch (e) {
    return fail(t0, "transport", `agy leg failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    cleanup(dir.cwd, dir.owned, home, conversationId);
  }
}
