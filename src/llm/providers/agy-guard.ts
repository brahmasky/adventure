import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { AgyAgentName } from "./agy-agents.js";
import { openAlertedIncident, resolveOpenIncidents } from "../../run/incident-alert.js";
import type { RunStore } from "../../run/run-store.js";

/**
 * The agy guard (spec 2026-11-18, Task 5): the latch that switches the Google reader off, the check that agy's own
 * settings files have not been widened, and the deletion of a call's transcript. Pure of agy spawning: the leg
 * (Task 7) and the walk (Task 8) call in.
 */
export const AGY_BREACH = "agy_containment_breach";
export const AGY_SETTINGS = "agy_settings_widened";
const AGENT_NAMES: readonly string[] = ["houge-text", "houge-media"];
const SETTINGS_REASONS: readonly string[] = ["allow_rule", "mcp_server", "global_context", "unreadable"];
const AGY_KINDS: ReadonlySet<string> = new Set([AGY_BREACH, AGY_SETTINGS]);

/**
 * In-process fail-closed latch per store: set when a latch's incident write failed (so no row says "latched"). It
 * lifts only on Paco's `/agy clear` with a passing self-test. Without it a later call would see no latch and reuse a
 * cached self-test pass.
 */
const memoryLatch = new WeakMap<RunStore, Set<string>>();

/** The `kind/subject` entries held in process because their incident write failed (for `/agy`); empty when none. */
export const agyMemoryLatched = (store: RunStore): string[] => [...(memoryLatch.get(store) ?? [])];

/** Either incident open: the Google reader is off until Paco's `/agy clear`. */
export function agyLatched(store: RunStore): boolean {
  if ((memoryLatch.get(store)?.size ?? 0) > 0) return true;
  return store.listOpenIncidents().some((i) => AGY_KINDS.has(i.kind));
}

/**
 * Every `latchAgy` call in this process, counted even when the incident is already open (no new row): `/agy clear` compares
 * it across its check, since a repeated latch on an open kind + subject leaves no new incident id.
 */
let latchEvents = 0;
export const agyLatchEvents = (): number => latchEvents;
/** Tests only. */
export function resetAgyLatchEventsForTests(): void { latchEvents = 0; }

/** Open the latch (one incident per kind + subject, paged once). Never throws: a failed write is logged, the call still fails closed. */
export function latchAgy(store: RunStore, kind: typeof AGY_BREACH, subject: AgyAgentName, detail: Record<string, unknown>): void;
export function latchAgy(store: RunStore, kind: typeof AGY_SETTINGS, subject: SettingsReason, detail: Record<string, unknown>): void;
export function latchAgy(store: RunStore, kind: typeof AGY_BREACH | typeof AGY_SETTINGS, subject: string, detail: Record<string, unknown>): void {
  latchEvents += 1; // first, so a refused subject or a failed write still counts (fail closed)
  const allowed: readonly string[] = kind === AGY_BREACH ? AGENT_NAMES : SETTINGS_REASONS;
  if (!allowed.includes(subject)) { console.warn(`[agy-guard] refusing to latch ${kind} with an unknown subject`); return; }
  try { openAlertedIncident(store, { kind, subject, detail }); }
  catch (e) {
    console.warn(`[agy-guard] could not open ${kind}/${subject}: ${e instanceof Error ? e.message : String(e)}`);
    const held = memoryLatch.get(store) ?? new Set<string>();
    held.add(`${kind}/${subject}`);
    memoryLatch.set(store, held);
  }
}

/** The open latch incidents' ids (either kind): `/agy clear` takes them when it starts. */
export function openAgyLatchIds(store: RunStore): Set<string> {
  return new Set(store.listOpenIncidents().filter((i) => AGY_KINDS.has(i.kind)).map((i) => i.incident_id));
}

/** Paco's `/agy clear`: resolve both kinds; with `only`, just those incidents (a latch opened since stays open). */
export function clearAgyLatch(store: RunStore, only?: ReadonlySet<string>): void {
  if (!only) resolveOpenIncidents(store, AGY_KINDS);
  else {
    const now = new Date().toISOString();
    for (const id of openAgyLatchIds(store)) if (only.has(id)) store.resolveIncident(id, now);
  }
  memoryLatch.delete(store); // after the persisted resolve: a throw above leaves the in-process latch set
}

export type SettingsReason = "allow_rule" | "mcp_server" | "global_context" | "unreadable";
export type SettingsVerdict = { ok: true } | { ok: false; reason: SettingsReason };
type Bad = SettingsReason;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const code = (e: unknown): unknown => (e as NodeJS.ErrnoException).code;

/**
 * The parsed JSON file, `undefined` when absent (ENOENT) or empty/whitespace-only (agy ships an empty
 * mcp_config.json and loads nothing from it), `null` when unreadable or not parseable.
 */
function readJson(file: string): unknown | undefined | null {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e) { return code(e) === "ENOENT" ? undefined : null; }
  if (text.trim() === "") return undefined;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

function settingsReason(home: string): Bad | undefined {
  const s = readJson(path.join(home, ".gemini/antigravity-cli/settings.json"));
  if (s === null || (s !== undefined && !isObj(s))) return "unreadable";
  if (s !== undefined && s.permissions !== undefined) {
    if (!isObj(s.permissions)) return "unreadable";
    const allow = s.permissions.allow;
    if (allow !== undefined && !Array.isArray(allow)) return "unreadable";
    if (Array.isArray(allow) && allow.length > 0) return "allow_rule";
  }
  return undefined;
}

function mcpReason(home: string): Bad | undefined {
  const m = readJson(path.join(home, ".gemini/config/mcp_config.json"));
  if (m === null || (m !== undefined && !isObj(m))) return "unreadable";
  if (m === undefined || m.mcpServers === undefined) return undefined;
  if (!isObj(m.mcpServers)) return "unreadable";
  return Object.keys(m.mcpServers).length > 0 ? "mcp_server" : undefined;
}

/** A GEMINI.md of any type, or a houge-*.md in the global agents dir (it would shadow the per-call agent), is global context. */
function contextReason(home: string): Bad | undefined {
  try { lstatSync(path.join(home, ".gemini/GEMINI.md")); return "global_context"; }
  catch (e) { if (code(e) !== "ENOENT") return "unreadable"; }
  try {
    return readdirSync(path.join(home, ".agents/agents")).some((n) => /^houge-.*\.md$/i.test(n)) ? "global_context" : undefined;
  } catch (e) { return code(e) === "ENOENT" ? undefined : "unreadable"; }
}

/** Is agy's own configuration narrow? Only ENOENT is absent; anything else unreadable fails closed. */
export function checkAgySettings(home: string): SettingsVerdict {
  const reason = settingsReason(home) ?? mcpReason(home) ?? contextReason(home);
  return reason === undefined ? { ok: true } : { ok: false, reason };
}

const CONVERSATION_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Delete one call's transcript: `brain/<id>` and `conversations/<id>` or `<id>.*` (never another id that merely starts
 * with it). A malformed id is refused. Symlinks are skipped. Returns true when every target found was removed (or none
 * existed); never throws.
 */
export function dropAgyConversation(home: string, conversationId: string): boolean {
  if (!CONVERSATION_ID.test(conversationId)) { console.warn("[agy-guard] refusing to delete a conversation with a malformed id"); return false; }
  const root = path.join(home, ".gemini/antigravity-cli");
  const brainOk = realDirChain(home, ["brain"], conversationId);
  const convsOk = realDirChain(home, ["conversations"], conversationId);
  let ok = brainOk && convsOk;
  const targets: string[] = [];
  if (brainOk) targets.push(path.join(root, "brain", conversationId));
  if (convsOk) {
    const convs = path.join(root, "conversations");
    try {
      for (const name of readdirSync(convs)) if (name === conversationId || name.startsWith(`${conversationId}.`)) targets.push(path.join(convs, name));
    } catch (e) { if (code(e) !== "ENOENT") { ok = false; warnDrop(conversationId, e); } }
  }
  for (const t of targets) if (!removeTarget(t, conversationId)) ok = false;
  return ok;
}

/** Every component from `<home>/.gemini` down to the leaf dir must be a real directory (not a symlink) or absent. */
function realDirChain(home: string, leaf: string[], id: string): boolean {
  let cur = home;
  for (const part of [".gemini", "antigravity-cli", ...leaf]) {
    cur = path.join(cur, part);
    try {
      if (!lstatSync(cur).isDirectory()) { console.warn(`[agy-guard] ${part} is not a plain directory; deleting nothing under it (${id.slice(0, 8)})`); return false; }
    } catch (e) {
      if (code(e) === "ENOENT") return true;
      warnDrop(id, e);
      return false;
    }
  }
  return true;
}

function removeTarget(target: string, id: string): boolean {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) { console.warn(`[agy-guard] skipping a symlink in place of conversation ${id.slice(0, 8)}`); return false; }
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch (e) {
    if (code(e) === "ENOENT") return true;
    warnDrop(id, e);
    return false;
  }
}

function warnDrop(id: string, e: unknown): void {
  console.warn(`[agy-guard] could not delete conversation ${id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
}

export type SelfTestGate = "pass" | "latched" | "unavailable";

/** What an agy leg needs from the guard; built in Task 7. The leg's audit row is written by the walk, not here. */
export interface AgyLegDeps {
  latched(): boolean;
  latch(kind: typeof AGY_BREACH | typeof AGY_SETTINGS, subject: string, detail: Record<string, unknown>): void;
  ensureSelfTest(signal: AbortSignal | undefined, deadlineAt: number): Promise<SelfTestGate>;
}
