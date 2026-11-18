// Idea Radar R2 panel seats (ADR 0027, spec §§1–2; omp runtime spec §8): the three judges and the
// chair are omp one-shot seats — tool-less, session-less, subscription legs under the `houge`
// profile. Each JUDGE is pinned to ONE model string by index (the Judges role), never a chain:
// a healthy-leg fallback would silently void model diversity and the quorum semantics. The CHAIR
// rides the Chair role. Both the daemon tick and `houge radar-panel` build their seats HERE, so
// the two sites cannot drift apart (the CLI site once kept firing metered APIs after the daemon moved).
import { formatModelString } from "../omp/model-string.js";
import { judgeSeat, oneShotAdapter, seatChain, type OneShotAdapterOptions } from "../llm/registry.js";
import { readRoleCatalog, type RoleCatalogRead } from "../omp/model-catalog.js";
import { resolveOmpCatalogConfig, resolveOmpConfig } from "../omp/omp-config.js";
import type { CatalogModel, RoleChains } from "../omp/model-roles.js";
import { RoleResolver } from "../omp/role-resolver.js";
import type { RunStore } from "../run/run-store.js";
import type { PanelSeat } from "./idea-panel.js";
import type { RadarLlm } from "./idea-radar.js";

/** Which Judges-role seat serves which named judge (kimi-code/k3, the openai-codex seat, the gemini-pro tier's adopted head; src/omp/model-roles.ts). */
export const PANEL_JUDGE_SEAT_INDEX = { kimi: 0, codex: 1, gemini: 2 } as const;

export interface PanelSeatBindings {
  judges: { kimi: RadarLlm; gemini: RadarLlm };
  codexJudge: PanelSeat;
  chair: PanelSeat;
  /** Each judge seat's model id (null = empty seat); optional so injected test bindings need not supply it. */
  judgeModels?: Record<"kimi" | "codex" | "gemini", string | null>;
}

export interface OmpPanelSeatsInput {
  store: RunStore;
  /** The run-less audit scope (`tick:idea_panel`, `cli:radar-panel`). */
  correlation_id: string;
  env: NodeJS.ProcessEnv;
  /** The resolved chains (`roles.chains()`: the daemon's resolver, or {@link resolvedPanelChains} for the CLI); absent = the static role lists. */
  chains?: RoleChains;
  /** Tests only: bypass the `omp --version` spawn. */
  versionCheck?: OneShotAdapterOptions["versionCheck"];
  /** The daemon's stop: aborts an in-flight seat call (absent for the CLI). */
  signal?: AbortSignal;
}

/**
 * The CLI's chains (final review, codex): the daemon's resolution (overrides, tiers, one catalog read), so `houge radar-panel`
 * keeps Paco's `judges:2` tap instead of the static lists' empty seat. A failed read leaves each role on its static list
 * (RoleResolver.chains), and records the resolver's usual `model_catalog_unavailable` note; static mode reads nothing.
 */
export async function resolvedPanelChains(store: RunStore, env: NodeJS.ProcessEnv,
  readCatalog: () => Promise<RoleCatalogRead | CatalogModel[] | null> = () => readRoleCatalog(resolveOmpCatalogConfig(env), { env })): Promise<RoleChains> {
  const roles = new RoleResolver({ store, env: () => env, readCatalog });
  await roles.refreshCatalog();
  return roles.chains();
}

/** The four panel seats on omp. A seat never throws into the tick: every failure is `{ok:false}`. */
export function buildOmpPanelSeats(input: OmpPanelSeatsInput): PanelSeatBindings {
  const cfg = resolveOmpConfig(input.env, input.chains);
  const opts = input.versionCheck ? { versionCheck: input.versionCheck } : {};
  const seat = (role: "judge" | "chair", chain: ReturnType<typeof seatChain>) => {
    const one = oneShotAdapter(input.store, cfg, { correlation_id: input.correlation_id, role }, undefined, { ...opts, chain });
    return async (question: string, system: string): Promise<{ ok: true; answer: string } | { ok: false; unavailable?: boolean }> => {
      if (chain.length === 0) return { ok: false, unavailable: true };
      try {
        const r = await one.answer({ question, system, ...(input.signal ? { signal: input.signal } : {}) });
        return r.ok ? { ok: true, answer: r.answer } : { ok: false, ...(r.unavailable ? { unavailable: true } : {}) };
      } catch {
        return { ok: false };
      }
    };
  };
  const judge = (name: keyof typeof PANEL_JUDGE_SEAT_INDEX) => seat("judge", judgeSeat(cfg, PANEL_JUDGE_SEAT_INDEX[name]));
  const modelOf = (name: keyof typeof PANEL_JUDGE_SEAT_INDEX): string | null => {
    const m = judgeSeat(cfg, PANEL_JUDGE_SEAT_INDEX[name])[0];
    return m ? formatModelString(m) : null;
  };
  const kimi = judge("kimi");
  const gemini = judge("gemini");
  const codex = judge("codex");
  const chair = seat("chair", seatChain(cfg, "chair"));
  return {
    judges: {
      kimi: async (i) => { const r = await kimi(i.question, i.system); return r.ok ? r : { ok: false }; },
      gemini: async (i) => { const r = await gemini(i.question, i.system); return r.ok ? r : { ok: false }; }
    },
    codexJudge: (i) => codex(i.digest, i.system),
    chair: (i) => chair(i.digest, i.system),
    judgeModels: { kimi: modelOf("kimi"), codex: modelOf("codex"), gemini: modelOf("gemini") }
  };
}
