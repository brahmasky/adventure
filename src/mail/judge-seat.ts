import { errorCode } from "../domain/error-code.js";
import { agyLegDeps } from "../llm/providers/agy-selftest.js";
import { spawnOneShot, type OneShotDeps } from "../llm/providers/omp.js";
import { reportOmpCheck, seatChain, tickCorrelationId } from "../llm/registry.js";
import { reportStoreVerdict } from "../omp/omp-gateway-health.js";
import { resolveOmpConfig } from "../omp/omp-config.js";
import type { RoleChains } from "../omp/model-roles.js";
import type { RunStore } from "../run/run-store.js";
import { isJudgeVerdict, MAIL_JUDGE_LEG_MS, MAIL_JUDGE_MAX_LEGS, mailJudgeDeadlineMs, type MailJudge } from "./judge.js";

/**
 * The `mail_judge` seat (spec 2026-11-25 §3.2): one throwaway sandboxed omp child with no tools per call, over the seat's chain
 * (`seatChain(cfg, "mail_judge")` = `cfg.mailJudge`: the live planner chain then the reader role's agy Gemini legs, unless HOUGE_MAIL_JUDGE_CHAIN overrides it; at most six legs), each leg's answer checked by `isJudgeVerdict` (an invalid leg is audited `invalid_output` and the chain walks
 * on), the whole chain under one deadline and the daemon's stop. `chains` is read per call, so a /models change reaches the next mail.
 */
export function createMailJudgeSeat(i: { store: RunStore; env: NodeJS.ProcessEnv; chains: () => RoleChains; deadlineMs?: number; versionCheck?: OneShotDeps["versionCheck"]; agy?: OneShotDeps["agy"] }): MailJudge {
  return async (prompt, signal) => {
    try {
      const cfg = resolveOmpConfig(i.env, i.chains());
      const chain = seatChain(cfg, "mail_judge").slice(0, MAIL_JUDGE_MAX_LEGS);
      const correlationId = tickCorrelationId("mail_judge");
      const r = await spawnOneShot( // R1: the deadline is sized for this chain's legs
        { seat: "mail_judge", chain, prompt, correlationId, timeoutMs: MAIL_JUDGE_LEG_MS, deadlineAt: Date.now() + (i.deadlineMs ?? mailJudgeDeadlineMs(chain.length)),
          accept: isJudgeVerdict, ...(signal ? { signal } : {}) }, // agy legs run here: spec 2026-11-25 §3.2 lifts the Gmail exclusion for this seat
        { cfg, agy: i.agy ?? agyLegDeps(i.store), audit: i.store.llmAuditSink({ correlation_id: correlationId, role: "mail_judge" }), onVersionCheck: (c) => reportOmpCheck(i.store, cfg, c),
          onStoreCheck: (v) => reportStoreVerdict(i.store, v), ...(i.versionCheck ? { versionCheck: i.versionCheck } : {}) });
      return r.ok ? { ok: true, answer: r.answer } : { ok: false, aborted: r.aborted === true };
    } catch (e) {
      console.error(`[mail-judge] seat failed: ${errorCode(e)}`); // a code only: an error may quote the prompt
      return { ok: false, aborted: false };
    }
  };
}
