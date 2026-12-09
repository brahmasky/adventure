// Policy: the voice leg. A voice note is transcribed by ONE contained agy call under the `houge-media`
// agent, run through `runAgyLeg` (the same helper, latch and stream judge the walk uses; spec 3.6): the
// pinned agent file, the argv, the env, the media-dir cwd and the allowlist that lets the model read only
// the audio file's realpath are all fixed there, not here. This module only picks the model, folds the
// system prompt into the question, runs the leg, and maps its structured result onto an `LlmResult`
// carrying `error_kind`, so the chain audits the leg's own verdict (a breach is `containment`) rather
// than a classification of its error text.
import type { LlmProvider, LlmRequest, LlmResult } from "../types.js";
import { defaultSpawnImpl, type SpawnImpl } from "../../omp/child-env.js";
import { agyBinary } from "./agy-agents.js";
import { AGY_OWN_DEFAULT, UNAVAILABLE_MARKERS } from "./agy-constants.js";
import { runAgyLeg, type AgyLegResult, type AgyLegRunDeps } from "./agy-leg.js";
import { AGY_SELFTEST_CALL_MS } from "./agy-selftest.js";
import { invalidateAgyVoiceModel, resolveAgyVoiceModel } from "./agy-models.js";

export const AGY_DEFAULT_TIMEOUT_MS = 60_000;
export { AGY_OWN_DEFAULT, UNAVAILABLE_MARKERS };
/** Added to the voice deadline: a first note after an agy update runs the self-test inline (45 s call plus its 5 s affordability margin and slack). */
export const AGY_VOICE_DEADLINE_MARGIN_MS = AGY_SELFTEST_CALL_MS + 15_000;

/** What the Gemini leg reads via its `view_file` tool (spike 2026-09-28). */
const AGY_MEDIA_MIMES: ReadonlySet<string> = new Set(["audio/ogg", "image/jpeg", "image/png"]);

export interface AgyCliProviderConfig {
  /** The latch / self-test / spawn deps the leg runs with (`agyLegDeps(store)` in production). */
  agy: AgyLegRunDeps;
  model?: string;
  timeoutMs?: number;
  /** The one-shot spawner for the `agy models` listing. */
  spawnImpl?: SpawnImpl;
}

/** The leg's failure as the chain's result: `unavailable` when nothing was served (latched, gated, no binary, signed out). */
function toLlmResult(r: AgyLegResult, model: string | null): LlmResult {
  if (r.ok) return { ok: true, provider: "agy-cli", model: model ?? AGY_OWN_DEFAULT, answer: r.answer, ...(r.usage ? { usage: r.usage } : {}) };
  const unavailable = r.skipped === true || r.kind === "transport" || r.kind === "auth";
  return { ok: false, provider: "agy-cli", error: r.error, error_kind: r.kind, ...(unavailable ? { unavailable: true } : {}), ...(r.skipped ? { skipped: true as const } : {}) };
}

/** A leg that never ran (latched, or the gate said unavailable): the chain falls through without an audit row. */
function skippedResult(): LlmResult {
  return { ok: false, provider: "agy-cli", error: "agy is latched off", error_kind: "containment", unavailable: true, skipped: true };
}

const isInvalidModel = (r: LlmResult): boolean => !r.ok && r.error_kind === "model_missing";

export function createAgyCliProvider(config: AgyCliProviderConfig): LlmProvider {
  const spawnImpl = config.spawnImpl ?? defaultSpawnImpl;
  const binary = (): string => agyBinary(config.agy.env ?? process.env);

  return {
    name: "agy-cli",
    supportsMedia: (mime) => AGY_MEDIA_MIMES.has(mime),
    /**
     * No pinned version (2026-10-07): an explicit model, else HOUGE_AGY_MODEL, else the newest flash-tier (Flash or Hydrogen) low in
     * `agy models` (null: no --model, agy's own default). A RESOLVED model agy then refuses as invalid is dropped from the
     * cache, excluded from later picks, and the call is retried once on a fresh resolution (or agy's own default); an
     * explicit or env model is the operator's and is not retried.
     */
    async answer(req: LlmRequest): Promise<LlmResult> {
      let latched: boolean;
      try { latched = config.agy.latched(); } catch { latched = true; }
      if (latched) return skippedResult(); // no `agy models` listing while agy is latched off
      const explicit = req.model ?? config.model ?? (process.env.HOUGE_AGY_MODEL?.trim() || undefined);
      if (explicit !== undefined) return answerWith(req, explicit);
      const resolved = await resolveAgyVoiceModel(binary(), spawnImpl);
      const first = await answerWith(req, resolved);
      if (resolved === null || !isInvalidModel(first)) return first;
      invalidateAgyVoiceModel(resolved);
      // the refused name is excluded now: the retry runs on the next-best flash-tier low, or with no --model (agy's default)
      return answerWith(req, await resolveAgyVoiceModel(binary(), spawnImpl));
    }
  };

  async function answerWith(req: LlmRequest, model: string | null): Promise<LlmResult> {
    // agy --print has no --system-prompt: the Houge-controlled persona is folded in ahead of the question.
    const prompt = [req.system, req.question]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n\n");
    const timeoutMs = config.timeoutMs ?? AGY_DEFAULT_TIMEOUT_MS;
    const leg = await runAgyLeg({
      agent: "houge-media", model, prompt, timeoutMs, deadlineAt: Date.now() + timeoutMs + AGY_VOICE_DEADLINE_MARGIN_MS,
      ...(req.media ? { media: { path: req.media.path } } : {}),
      ...(req.signal ? { signal: req.signal } : {})
    }, config.agy);
    return toLlmResult(leg, model);
  }
}
