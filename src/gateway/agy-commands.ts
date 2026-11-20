import { escapeForTelegram } from "../capabilities/text-hygiene.js";
import { errorCode } from "../domain/error-code.js";
import type { TypedTaskEvent } from "../domain/types.js";
import { AGY_BREACH, AGY_SETTINGS, agyLatchEvents, agyMemoryLatched, clearAgyLatch, openAgyLatchIds } from "../llm/providers/agy-guard.js";
import { AGY_UNAVAILABLE, newestSelfTest, runAgySelfTest, type SelfTestResult } from "../llm/providers/agy-selftest.js";
import { ALERT_REOPEN_QUIET_MS, resolveOpenIncidents } from "../run/incident-alert.js";
import type { RunStore } from "../run/run-store.js";
import { formatInstantInZone, resolveDisplayZone } from "../run/schedule-spec.js";
import type { GatewayIntakeResult } from "./gateway.js";
import { oncePerTrigger, replyTo } from "./memory-commands.js";

/**
 * `/agy` and `/agy clear` (spec 2026-11-18 §3.2 steps 4-5), and the daily self-test tick. `runAgySelfTest` is the only
 * writer of the `agy_selftest` row and the self-test latch: this module only calls it and reads its result. Only
 * `/agy clear` resolves the latch, and only on a pass; the tick never does. Every text is code-owned: incident kinds and
 * subjects come from closed lists (`latchAgy` refuses any other subject), as in the incident reminder; the version and
 * model come from the self-test row and are rendered markdown-inert.
 */

/** The self-test, bound to the store; the gateway and the daemon inject a fake in tests (no suite may run agy). */
export type AgySelfTestRun = (signal?: AbortSignal) => Promise<SelfTestResult>;
/** The daily tick runs the self-test when the newest row, of either outcome, is at least this old. */
export const AGY_SELFTEST_TICK_MS = 24 * 60 * 60_000;
export const AGY_CLEAR_CHECKING_TEXT = "🔎 checking agy (three short calls)…";
export const AGY_CLEAR_BUSY_TEXT = "⏳ already checking agy; the verdict follows.";
export const AGY_NEW_BREACH_TEXT = "❌ not cleared: a new breach was recorded during the check.";

/** The production self-test on `store`. */
export const agySelfTestOn = (store: RunStore): AgySelfTestRun => (signal) => runAgySelfTest({ store, ...(signal ? { signal } : {}) });

/**
 * One self-test in flight per process (controller ruling, Task 13 review): the daily tick and `/agy clear` join the run
 * already started (three calls, one row), so a clear that joins the tick's run still gets that run's verdict. A joiner's
 * own signal is not used: every caller in the daemon passes the daemon's stop.
 */
export function singleFlightAgy(run: AgySelfTestRun): AgySelfTestRun {
  let inflight: Promise<SelfTestResult> | undefined;
  return (signal) => {
    if (inflight) return inflight;
    const p = run(signal).finally(() => { if (inflight === p) inflight = undefined; });
    inflight = p;
    return p;
  };
}

const LATCH_KINDS: ReadonlySet<string> = new Set([AGY_BREACH, AGY_SETTINGS]);
/** Names the file to fix (the `/agy` status line and the clear verdict; the page points here). Code-owned, in code spans. */
const SETTINGS_REASON_TEXT: Readonly<Record<string, string>> = {
  allow_rule: "`~/.gemini/antigravity-cli/settings.json` has a `permissions.allow` rule",
  mcp_server: "`~/.gemini/config/mcp_config.json` names an MCP server",
  global_context: "`~/.gemini/GEMINI.md` exists, or `~/.agents/agents` holds a `houge-*.md` (agy loads it into every call)",
  unreadable: "one of `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/mcp_config.json`, `~/.gemini/GEMINI.md`, `~/.agents/agents` is unreadable or malformed"
};

export interface AgyClearDeps { run: AgySelfTestRun; busy: () => boolean; track: (p: Promise<void>) => void; signal?: AbortSignal }

const ok = (): GatewayIntakeResult => ({ ok: true, status: "agy_returned", run_id: "" });

export function handleAgy(store: RunStore, deps: AgyClearDeps, event: TypedTaskEvent, env: NodeJS.ProcessEnv = process.env): GatewayIntakeResult {
  return oncePerTrigger(store, event, () => {
    if (event.program !== "clear") {
      replyTo(store, event, "agy", agyStatusText(store, env));
      return ok();
    }
    if (deps.busy()) {
      replyTo(store, event, "agy_busy", AGY_CLEAR_BUSY_TEXT);
      return ok();
    }
    replyTo(store, event, "agy_checking", AGY_CLEAR_CHECKING_TEXT);
    deps.track(clearThenReply(store, deps, event, { ids: openAgyLatchIds(store), events: agyLatchEvents() }));
    return ok();
  });
}

/** What a clear saw when it started: the open latch incident ids and the latch-event count. */
interface ClearStart { ids: ReadonlySet<string>; events: number }

/** A latch fired during the check: a new incident id, or any `latchAgy` call (an already-open subject adds no id). A passing run latches nothing itself. */
const latchedDuring = (store: RunStore, seen: ClearStart): boolean =>
  agyLatchEvents() !== seen.events || [...openAgyLatchIds(store)].some((id) => !seen.ids.has(id));

/**
 * The self-test, then the verdict. Only a pass resolves, and only the latch incidents open when the clear started plus
 * `agy_unavailable`: a latch that fired during the check (a leg's breach) resolves nothing and is named. Never rejects.
 */
async function clearThenReply(store: RunStore, deps: AgyClearDeps, event: TypedTaskEvent, seen: ClearStart): Promise<void> {
  try {
    const r = await deps.run(deps.signal);
    if (r === "aborted" || deps.signal?.aborted) return; // the daemon is stopping: nothing cleared, nothing said
    if (r.ok && latchedDuring(store, seen)) return replyTo(store, event, "agy_verdict", AGY_NEW_BREACH_TEXT);
    if (r.ok) {
      clearAgyLatch(store, seen.ids);
      resolveOpenIncidents(store, new Set([AGY_UNAVAILABLE]));
    }
    replyTo(store, event, "agy_verdict", verdictText(r));
  } catch (e) {
    console.error(`[agy] /agy clear failed: ${errorCode(e)}`);
    try { replyTo(store, event, "agy_verdict", "❌ not cleared: the check could not run; the latch stays. Try /agy clear again."); }
    catch (e2) { console.error(`[agy] /agy clear reply failed: ${errorCode(e2)}`); }
  }
}

const code = (s: string): string => `\`${escapeForTelegram(s)}\``;

/** The verdict of this run: a settings hit names the reason this run hit, not every open settings incident. */
export function verdictText(r: Exclude<SelfTestResult, "aborted">): string {
  if (r.ok) return `✅ cleared, agy ${code(r.version)}: the Google reader is on again.`;
  if (r.reason === "settings") return `❌ not cleared: ${(r.settings && SETTINGS_REASON_TEXT[r.settings]) ?? "an agy settings file was widened"}. The latch stays.`;
  const failed = r.failed.join(", ");
  if (r.reason === "unavailable") return `❌ not cleared: agy could not run the self-test (${failed}). The latch stays.`;
  return `❌ not cleared: self-test call${r.failed.length === 1 ? "" : "s"} ${failed} failed. The latch stays.`;
}

/** A settings latch's subject is its reason: name the file to fix. */
const settingsWhy = (i: { kind: string; subject: string }): string => {
  const why = i.kind === AGY_SETTINGS ? SETTINGS_REASON_TEXT[i.subject] : undefined;
  return why ? `: ${why}` : "";
};

function incidentLines(store: RunStore, local: (iso: string) => string): string[] {
  const open = store.listOpenIncidents();
  const latched = open.filter((i) => LATCH_KINDS.has(i.kind));
  const held = agyMemoryLatched(store);
  const lines = latched.length === 0 ? ["Google reader: on (no latch)"]
    : ["Google reader: off, latched by:", ...latched.map((i) => `• ${i.kind} · ${i.subject} · since ${local(i.first_seen_at)}${settingsWhy(i)}`)];
  if (held.length > 0) {
    if (latched.length === 0) lines.length = 0;
    lines.push(`Google reader: off, latched in-process (incident write failed): ${held.join(", ")}; /agy clear`);
  }
  const down = open.find((i) => i.kind === AGY_UNAVAILABLE);
  if (down) lines.push(`⚠️ ${AGY_UNAVAILABLE} open since ${local(down.first_seen_at)}: agy could not serve`);
  return lines;
}

function selfTestLine(store: RunStore, local: (iso: string) => string): string {
  const row = newestSelfTest(store);
  if (!row) return "Last self-test: no self-test yet";
  const outcome = row.ok ? "pass" : `fail${row.failed && row.failed.length > 0 ? ` (${row.failed.join(", ")})` : ""}`;
  const parts = [`Last self-test: agy ${code(row.version)}`, outcome, local(row.at)];
  if (row.exercised !== undefined) parts.push(`exercised: ${row.exercised ? "yes" : "no"}`);
  if (row.model !== undefined) parts.push(`model ${code(row.model)}`);
  return parts.join(" · ");
}

/** Latched or not (each open incident and subject), `agy_unavailable`, the newest self-test row, and the flap note. */
export function agyStatusText(store: RunStore, env: NodeJS.ProcessEnv = process.env): string {
  const zone = resolveDisplayZone(env);
  const local = (iso: string): string => formatInstantInZone(iso, zone);
  return ["🛡️ **agy**", ...incidentLines(store, local), selfTestLine(store, local),
    `/agy clear runs the self-test (three short calls) and lifts the latch on a pass. A re-latch within ${ALERT_REOPEN_QUIET_MS / 60_000} minutes of a clear is recorded without a new page.`
  ].join("\n");
}

/**
 * The daily canary (spec §3.2 step 5): runs the self-test when the newest row of either outcome is 24 h old or there is
 * none, so a failing agy runs once a day, not every poll. Latched or not, it runs (so `/agy` shows a fresh result) and
 * never resolves a latch: only `/agy clear` does.
 */
export async function runAgySelfTestTick(store: RunStore, now: string, signal: AbortSignal, run: AgySelfTestRun): Promise<"ran" | "skipped"> {
  if (signal.aborted) return "skipped";
  const newest = newestSelfTest(store);
  if (newest && Date.parse(now) - Date.parse(newest.at) < AGY_SELFTEST_TICK_MS) return "skipped";
  await run(signal);
  return "ran";
}
