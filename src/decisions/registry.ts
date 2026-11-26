import { IMPROVE_ROUTE } from "./entries/improve-route.js";
import { APPROVAL_BIND } from "./entries/approval-bind.js";
import { POSTURE_KILL } from "./entries/posture-kill.js";
import { SECRET_REDACT } from "./entries/secret-redact.js";
import { MEMORY_LESSON_ADMIT } from "./entries/memory-lesson-admit.js";
import { SCHEDULE_ADMIT } from "./entries/schedule-admit.js";
import { MEMORY_CORRECT_PREFLIGHT } from "./entries/memory-correct-preflight.js";
import { INTAKE_RATE_LIMIT } from "./entries/intake-rate-limit.js";
import { INTAKE_RATING_REPLY } from "./entries/intake-rating-reply.js";
import { INTAKE_BUDGET_FUSE } from "./entries/intake-budget-fuse.js";
import { INTAKE_SENDER } from "./entries/intake-sender.js";
import { TURN_CONTRACT } from "./entries/turn-contract.js";
import { INTAKE_BARE_ACK } from "./entries/intake-bare-ack.js";
import { INTAKE_STEER_OR_QUEUE } from "./entries/intake-steer-or-queue.js";
import { PLANNER_CRASH_GUARD } from "./entries/planner-crash-guard.js";
import { TURN_RETRY } from "./entries/turn-retry.js";
import { CONTEXT_RECALL } from "./entries/context-recall.js";
import { CONTEXT_CATCH_UP } from "./entries/context-catch-up.js";
import { CONTEXT_LESSONS } from "./entries/context-lessons.js";
import { TURN_CLARIFY_CAP } from "./entries/turn-clarify-cap.js";
import { LOOKUP_REWRITE } from "./entries/lookup-rewrite.js";
import { LOOKUP_THIN } from "./entries/lookup-thin.js";
import { TURN_MODEL } from "./entries/turn-model.js";
import { ATTACH_PATH } from "./entries/attach-path.js";
import { READER_FAMILY } from "./entries/reader-family.js";
import { SELF_WRITE_GUARD } from "./entries/selfwrite-guard.js";
import { FETCH_SSRF } from "./entries/fetch-ssrf.js";
import { TOOL_BUDGET } from "./entries/tool-budget.js";
import { TOOL_MANIFEST } from "./entries/tool-manifest.js";
import { TOOL_PATH } from "./entries/tool-path.js";
import { TOOL_POLICY } from "./entries/tool-policy.js";
import { TOOL_SHELL_CLASS } from "./entries/tool-shell-class.js";
import { TOOL_WALL } from "./entries/tool-wall.js";
import { MEMORY_KIND } from "./entries/memory-kind.js";
import { MAIL_TRIAGE } from "./entries/mail-triage.js";
import { TOOL_SHELL_NETREAD } from "./entries/shell-netread.js";
import { TOOL_INJECTION } from "./entries/tool-injection.js";
import { TURN_SETTLE } from "./entries/turn-settle.js";
import { TURN_TRUST } from "./entries/turn-trust.js";
import { TURN_GEAR } from "./entries/turn-gear.js";
import { TURN_HANDLER } from "./entries/turn-handler.js";
import { LOCKED_ENTRY_IDS } from "./entry-ids.js";
import type { Announce, AnyEntry, EffectKind } from "./types.js";

/** Every decision on one list (spec §6). Stage 1 registers the front door; later stages add their families. Protected surface (spec §6.3). */
export const REGISTRY: readonly AnyEntry[] = [TURN_HANDLER as unknown as AnyEntry, TURN_GEAR as unknown as AnyEntry, TOOL_INJECTION as unknown as AnyEntry,
  TOOL_SHELL_NETREAD as unknown as AnyEntry, TURN_TRUST as unknown as AnyEntry, MEMORY_KIND as unknown as AnyEntry,
  TURN_SETTLE as unknown as AnyEntry, IMPROVE_ROUTE as unknown as AnyEntry, TOOL_SHELL_CLASS as unknown as AnyEntry, TOOL_PATH as unknown as AnyEntry,
  SELF_WRITE_GUARD as unknown as AnyEntry, FETCH_SSRF as unknown as AnyEntry, TOOL_POLICY as unknown as AnyEntry, TOOL_MANIFEST as unknown as AnyEntry,
  TOOL_BUDGET as unknown as AnyEntry, TOOL_WALL as unknown as AnyEntry, READER_FAMILY as unknown as AnyEntry, POSTURE_KILL as unknown as AnyEntry,
  APPROVAL_BIND as unknown as AnyEntry, SECRET_REDACT as unknown as AnyEntry,
  MEMORY_LESSON_ADMIT as unknown as AnyEntry, SCHEDULE_ADMIT as unknown as AnyEntry, MEMORY_CORRECT_PREFLIGHT as unknown as AnyEntry,
  INTAKE_RATE_LIMIT as unknown as AnyEntry, INTAKE_RATING_REPLY as unknown as AnyEntry, INTAKE_BUDGET_FUSE as unknown as AnyEntry,
  INTAKE_SENDER as unknown as AnyEntry, TURN_CONTRACT as unknown as AnyEntry,
  INTAKE_BARE_ACK as unknown as AnyEntry, INTAKE_STEER_OR_QUEUE as unknown as AnyEntry,
  PLANNER_CRASH_GUARD as unknown as AnyEntry, TURN_RETRY as unknown as AnyEntry,
  CONTEXT_RECALL as unknown as AnyEntry, CONTEXT_CATCH_UP as unknown as AnyEntry, CONTEXT_LESSONS as unknown as AnyEntry, TURN_CLARIFY_CAP as unknown as AnyEntry,
  LOOKUP_REWRITE as unknown as AnyEntry, LOOKUP_THIN as unknown as AnyEntry, TURN_MODEL as unknown as AnyEntry, ATTACH_PATH as unknown as AnyEntry,
  MAIL_TRIAGE as unknown as AnyEntry];
/** Effects a judge may choose over any input (R12): nothing, a tightening, or a proposal for Paco's tap. */
const PASSIVE: ReadonlySet<EffectKind> = new Set(["none", "tighten", "proposal"]);
/** How a judge's effect over Paco's message must be announced (Paco 2026-10-12): an allowlist, so a missing or unknown value fails. */
const ANNOUNCED: ReadonlySet<Announce> = new Set(["card"]);
/** Spec 2026-11-07 §4: the gated effect over mixed input is announced on a card or on a `/changes` line naming its undo. */
const GATED_ANNOUNCED: ReadonlySet<Announce> = new Set(["card", "changes"]);
const ROUTED_ANNOUNCED: ReadonlySet<Announce> = new Set(["card", "inbox"]);

/**
 * ADR 0034 2.6 as amended 2026-11-26 (spec 2026-11-25-mail-judged-by-model): a tool-input entry that only routes one item between a
 * reversible /inbox listing — its default and its fail, so a failed judge lists the item — and a card now.
 */
export function routedPerItem(e: AnyEntry): boolean {
  if (e.input !== "tool" || typeof e.perItemRouting !== "function" || e.verdicts.length !== 2) return false;
  if (e.defaultVerdict !== e.fail) return false;
  const down = e.effects[e.fail];
  const upVerdict = e.verdicts.find((v) => v !== e.fail);
  const up = upVerdict === undefined ? undefined : e.effects[upVerdict];
  if (!up || !down || up.kind !== "effect" || down.kind !== "effect") return false;
  return down.announced === "inbox" && down.reversible && up.announced === "card" && ROUTED_ANNOUNCED.has(up.announced);
}
const LOCKED_IDS: ReadonlySet<string> = new Set(LOCKED_ENTRY_IDS);

export function entryById(id: string): AnyEntry | undefined {
  return REGISTRY.find((e) => e.id === id);
}

/** Spec §4.1 as data: what is wrong with an entry (empty = sound). tests/decisions/registry.test.ts asserts it for every entry. */
export function entryProblems(e: AnyEntry): string[] {
  return [...shapeProblems(e), ...effectProblems(e)];
}

function shapeProblems(e: AnyEntry): string[] {
  const p: string[] = [];
  const has = (v: string): boolean => e.verdicts.includes(v);
  if (!has(e.fail)) p.push("fail not in verdicts");
  if (!has(e.defaultVerdict)) p.push("defaultVerdict not in verdicts");
  if (e.ladder.length === 0) p.push("empty ladder");
  if (e.monotone && [...e.monotone.order].sort().join() !== [...e.verdicts].sort().join()) p.push("monotone order is not the verdict set");
  if (e.locked && e.ladder.some((r) => r.kind !== "rule")) p.push("locked entry with a non-rule rung");
  if (LOCKED_IDS.has(e.id) && e.locked !== true) p.push("id is in LOCKED_ENTRY_IDS but the entry is not locked");
  if (e.locked && !LOCKED_IDS.has(e.id)) p.push("locked entry whose id is not in LOCKED_ENTRY_IDS");
  const provisional = e.ladder.some((r) => r.kind === "system_one" && r.bars.kind === "provisional");
  const failOpen = e.fail === e.defaultVerdict && noDirectEffect(e);
  if (provisional && !e.monotone && !failOpen && !reversibleOverPaco(e) && !gatedPacoWords(e) && !routedPerItem(e)) {
    p.push("provisional bar on an entry that is not monotone, not fail-open without direct effects, not over Paco's words with every effect reversible and announced, and not gated by pacoWordsOnly, and not a perItemRouting entry (ADR 0034 2.6)");
  }
  return p;
}

/** Fail-open counts only when no verdict causes a direct effect: each is passive (none, tighten, or a proposal for Paco's tap; ruling 2, 2b-ii). */
function noDirectEffect(e: AnyEntry): boolean {
  return e.verdicts.every((v) => { const k = e.effects[v]?.kind; return k !== undefined && PASSIVE.has(k); });
}

/** ADR 0030 decision 9 as amended 2026-10-17: Paco's own message is the input and every verdict's effect is passive or reversible on a card. */
function reversibleOverPaco(e: AnyEntry): boolean {
  return e.input === "paco" && e.verdicts.every((v) => {
    const fx = e.effects[v];
    return fx !== undefined && (PASSIVE.has(fx.kind) || (fx.reversible && ANNOUNCED.has(fx.announced)));
  });
}

/** Spec 2026-11-07 §4: a mixed-input entry naming a provenance predicate whose every effect is passive, or an `effect` reversible and announced (card or /changes). */
function gatedPacoWords(e: AnyEntry): boolean {
  return e.input === "mixed" && typeof e.pacoWordsOnly === "function" && e.verdicts.every((v) => {
    const fx = e.effects[v];
    return fx !== undefined && (PASSIVE.has(fx.kind) || (fx.kind === "effect" && fx.reversible && GATED_ANNOUNCED.has(fx.announced)));
  });
}

/**
 * R12: a verdict a Jev or model rung can choose may, over tool (or mixed) input, only tighten or propose; over Paco's own
 * message it may cause a reply or an effect only when reversible and announced. Code-only entries are not bound.
 * Announced means a code-built card with Undo (Paco 2026-10-12): "reply" is not accepted.
 * One allowance (spec 2026-11-07 §4): over `mixed` input an `effect` passes when the entry names `pacoWordsOnly`, and it is reversible and announced on a card or a `/changes` line.
 */
function effectProblems(e: AnyEntry): string[] {
  const p: string[] = Object.keys(e.effects).filter((v) => !e.verdicts.includes(v)).map((v) => `effect declared for ${v}, which is not a verdict`);
  const judged = e.ladder.some((r) => r.kind === "system_one" || r.kind === "model");
  for (const v of e.verdicts) {
    const fx = e.effects[v];
    if (fx === undefined) { p.push(`no effect declared for ${v}`); continue; }
    if (!judged || PASSIVE.has(fx.kind)) continue;
    if (e.input === "paco") { if (!fx.reversible || !ANNOUNCED.has(fx.announced)) p.push(`a jev/model rung can choose ${v}, an effect not reversible or not announced on a card`); continue; }
    // spec 2026-11-07 §4 (ADR 0034 2.5): over mixed input one allowance — a reversible, announced `effect` behind a code-owned provenance predicate
    if (e.input === "mixed" && fx.kind === "effect" && typeof e.pacoWordsOnly === "function" && fx.reversible && GATED_ANNOUNCED.has(fx.announced)) continue;
    // ADR 0034 2.6: one item routed between a card now and a reversible /inbox listing
    if (routedPerItem(e)) continue;
    p.push(`a jev/model rung over ${e.input} input can choose ${v}, which is not tightening`);
  }
  return p;
}
