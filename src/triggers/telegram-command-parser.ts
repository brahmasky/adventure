import type { TaskEventType } from "../domain/types.js";
import { REVIEW_PREFIX } from "../decisions/digest.js";
import { ROLE_NAMES, type RoleName } from "../omp/model-roles.js";

export type TelegramCommand =
  | { type: "turn"; goal: string }
  | { type: "run"; program: string; goal: string }
  | { type: "status"; run_id?: string; view?: "decisions" | "changes" }
  | { type: "usage" }
  | { type: "radar"; radar_number?: number }
  | { type: "idea"; idea_action: "show" }
  | { type: "idea"; idea_action: "pick"; idea_number: number }
  | { type: "help" }
  | { type: "unknown_command"; attempted: string }
  | { type: "lessons"; scope?: string }
  | { type: "grow"; action: "list" | "undo" | "trust"; name?: string; reason?: string }
  | { type: "forget"; scope: string }
  | { type: "schedule_admin"; action: "list" }
  | { type: "schedule_admin"; action: "cancel"; schedule_id: string }
  | { type: "approve"; approval_id: string }
  | { type: "deny"; approval_id: string }
  | { type: "kill"; reason?: string }
  | { type: "disarm" }
  | { type: "rearm" }
  | { type: "fresh" }
  | { type: "approvals" }
  | { type: "inbox"; all: boolean }
  | { type: "mail"; action: "on" | "off" | "status" }
  | { type: "mail_undo"; rule_id: string }
  | { type: "memories"; query?: string }
  | { type: "forget_memory"; id: number }
  | { type: "models"; action: "list" }
  | { type: "models"; action: "set"; role: RoleName; seat?: number; pattern: string }
  | { type: "models"; action: "reset"; role: RoleName; seat?: number }
  | { type: "agy"; action: "status" | "clear" };

export type TelegramCommandParseResult =
  | { ok: true; command: TelegramCommand }
  | { ok: false; error: { code: "TELEGRAM_COMMAND_INVALID" | "TELEGRAM_COMMAND_UNSUPPORTED"; message: string } };

export function parseTelegramCommand(text: string): TelegramCommandParseResult {
  const trimmed = text.trim();
  if (!trimmed) return invalid("Telegram message is empty");

  // Natural-language front door (ADR 0010): any message that is NOT a known control
  // command becomes a `turn` run, carrying the text verbatim. The worker classifies
  // intent (answer/research/clarify) on the LLM chain — no command prefix required.
  if (!trimmed.startsWith("/")) return { ok: true, command: { type: "turn", goal: trimmed } };

  const firstSpace = trimmed.search(/\s/);
  const rawCommand = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  const command = rawCommand.split("@")[0] ?? "";

  // Structured commands tokenize with shell-style quoting.
  const words = splitShellWords(trimmed);
  if (!words.ok) return words;
  const rest = words.words.slice(1);

  if (command === "/run") return parseRun(rest);
  if (command === "/status") return parseStatus(rest);
  // `/changes` is `/status changes` (spec 2026-11-03 §7): the background change log, same status event.
  if (command === "/changes") return rest.length === 0 ? { ok: true, command: { type: "status", view: "changes" } } : invalid("/changes takes no arguments");
  if (command === "/usage") return { ok: true, command: { type: "usage" } };
  // Idea Radar R1/R2: read-only viewers over the ideas store (no run, no budget — /usage
  // twins). /idea is a silent alias for the /radar week/pick branches since the merge.
  if (command === "/radar") return parseRadar(rest);
  if (command === "/idea") return parseIdea(rest);
  if (command === "/help") return { ok: true, command: { type: "help" } };
  if (command === "/lessons") return parseLessons(rest);
  if (command === "/grow") return parseGrow(rest);
  if (command === "/skills") return { ok: true, command: { type: "grow", action: "list" } }; // one-release alias of /grow
  if (command === "/forget") return parseForget(rest);
  if (command === "/schedule") return parseSchedule(rest);
  if (command === "/approve") return requiredApproval("approve", rest);
  if (command === "/deny") return requiredApproval("deny", rest);
  if (command === "/approvals") return parseNoArgs("approvals", rest);
  // SP2 mail triage (spec 2026-11-09 §3.6): the inbox view, the switch, and the undo of a sender rule.
  if (command === "/inbox") return parseInbox(rest);
  if (command === "/mail") return parseMail(rest);
  if (command === "/mail_undo") return parseMailUndo(rest);
  // Paco's own memory (2026-10-02): view what Houge remembers, retire one fact (with an Undo card).
  if (command === "/memories") return parseMemories(rest);
  // L2: /forget_memory is the name (a Telegram command allows no hyphen); /forget-memory stays a typed alias.
  if (command === "/forget_memory" || command === "/forget-memory") return parseForgetMemory(rest);
  // Model roles (spec §4.2): list, set one role's (or one judge seat's) override pattern, reset. Gated by the allowlist upstream.
  if (command === "/models") return parseModels(rest);
  // Spec 2026-11-18 §3.2: the Google reader's latch, its status and Paco's clear (a real self-test first). Slash-only.
  if (command === "/agy") return parseAgy(rest);
  // Kill switch + disarm posture (ADR 0018). These MUST be explicit branches: unknown
  // slash text falls through to a natural-language turn below, and a stop command must
  // never be re-interpreted by a model — unforgeable = slash-only + the allowlist auth.
  if (command === "/kill") return parseKill(rest);
  if (command === "/disarm") return parseNoArgs("disarm", rest);
  if (command === "/rearm") return parseNoArgs("rearm", rest);
  // Spec 2026-11-02 §6.2: a new planner transcript at the next start; slash-only, never a turn the model reads.
  if (command === "/fresh") return parseNoArgs("fresh", rest);
  // Unknown slash-prefixed text: if the first token is a CLEAN command word (letters,
  // digits, underscore only — no inner slashes or dots), the user attempted a command
  // that doesn't exist (a typo/removed command). Guide them with the command list rather
  // than hallucinating an LLM answer. Slashy natural text (file paths like `/usr/bin/x`
  // or `/etc/hosts …`) fails this and still falls through to a verbatim `turn`.
  if (/^\/[A-Za-z][A-Za-z0-9_]*$/.test(command)) {
    return { ok: true, command: { type: "unknown_command", attempted: command } };
  }
  return { ok: true, command: { type: "turn", goal: trimmed } };
}

function parseInbox(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "inbox", all: false } };
  return words.length === 1 && words[0]?.toLowerCase() === "all" ? { ok: true, command: { type: "inbox", all: true } } : invalid("/inbox takes no argument, or `all`");
}

function parseMail(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "mail", action: "status" } };
  const a = words[0]?.toLowerCase();
  return words.length === 1 && (a === "on" || a === "off" || a === "status") ? { ok: true, command: { type: "mail", action: a } } : invalid("/mail takes on, off or status");
}

function parseAgy(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "agy", action: "status" } };
  return words.length === 1 && words[0]?.toLowerCase() === "clear" ? { ok: true, command: { type: "agy", action: "clear" } } : invalid("/agy takes no argument, or `clear`");
}

function parseMailUndo(words: string[]): TelegramCommandParseResult {
  const id = words[0] ?? "";
  return words.length === 1 && MAIL_RULE_ID.test(id) ? { ok: true, command: { type: "mail_undo", rule_id: id } } : invalid("/mail_undo requires a rule id (mr_…)");
}

function parseRun(words: string[]): TelegramCommandParseResult {
  const [program, ...goalWords] = words;
  const goal = goalWords.join(" ").trim();
  if (!program) return invalid("/run requires a program");
  if (!goal) return invalid("/run requires a goal");
  return { ok: true, command: { type: "run", program, goal } };
}

function parseStatus(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "status" } };
  if (words.length > 1) return invalid("/status requires at most one run id");
  // `/status decisions`: the last decision rows (Paco 2026-10-14). Run ids are `run_<uuid>`, so the word never shadows one.
  if (words[0]?.toLowerCase() === "decisions") return { ok: true, command: { type: "status", view: "decisions" } };
  if (words[0]?.toLowerCase() === "changes") return { ok: true, command: { type: "status", view: "changes" } };
  const run_id = words[0];
  return run_id ? { ok: true, command: { type: "status", run_id } } : { ok: true, command: { type: "status" } };
}

function parseLessons(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "lessons" } };
  if (words.length > 1) return invalid("/lessons requires at most one scope");
  const scope = words[0];
  return scope
    ? { ok: true, command: { type: "lessons", scope } }
    : { ok: true, command: { type: "lessons" } };
}

function parseGrow(words: string[]): TelegramCommandParseResult {
  const action = words[0]?.toLowerCase();
  if (words.length === 0 || (action === "list" && words.length === 1)) return { ok: true, command: { type: "grow", action: "list" } };
  if (action !== "undo" && action !== "trust") return invalid("/grow takes nothing (or: list), or: undo <name> [reason], or: trust <name>");
  const name = words[1] ?? "";
  if (!/^[a-z0-9-]{3,48}$/.test(name)) return invalid("/grow undo|trust requires a skill name");
  const reason = action === "undo" ? words.slice(2).join(" ") : "";
  return { ok: true, command: { type: "grow", action, name, ...(reason ? { reason } : {}) } };
}

function parseForget(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return invalid("/forget requires a scope");
  if (words.length > 1) return invalid("/forget requires exactly one scope");
  return { ok: true, command: { type: "forget", scope: words[0]! } };
}

/** The one usage line every malformed /radar invocation gets — the whole family, spelled out. */
const RADAR_FAMILY_USAGE = "/radar 用法: /radar · /radar <编号> · /radar week · /radar pick <编号>";

/**
 * The `/radar` FAMILY (Idea Radar R1/R2 + the /idea merge): bare lists the numbered top-10
 * board; `/radar <n>` opens card n's detail view; `/radar week` renders the latest weekly
 * shortlist snapshot; `/radar pick <n>` picks rank n in that snapshot. The last two emit the
 * SAME `idea` command shapes `/idea` produced pre-merge — routing, gating, and idempotency
 * keys downstream are untouched, and `/idea` survives as a silent alias (parseIdea).
 * Ordinals must be pure positive integers — the list/snapshot ordinals ARE the addressing
 * scheme, so anything else (including an unknown subcommand) is a typo we name with the
 * family usage line rather than reinterpret (the `/schedule cancel <arg>` error idiom).
 */
function parseRadar(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "radar" } };
  const [sub, ...rest] = words;
  if (sub === "week") {
    if (rest.length !== 0) return invalid(RADAR_FAMILY_USAGE);
    return { ok: true, command: { type: "idea", idea_action: "show" } };
  }
  if (sub === "pick") {
    const arg = rest[0];
    if (rest.length !== 1 || !arg || !/^[1-9][0-9]*$/.test(arg)) {
      return invalid("/radar pick requires exactly one 编号");
    }
    return { ok: true, command: { type: "idea", idea_action: "pick", idea_number: Number(arg) } };
  }
  if (words.length !== 1 || !sub || !/^[1-9][0-9]*$/.test(sub)) {
    return invalid(RADAR_FAMILY_USAGE);
  }
  return { ok: true, command: { type: "radar", radar_number: Number(sub) } };
}

/**
 * `/idea` — a silent ALIAS for the /radar family since the merge: bare ≡ `/radar week`
 * (the latest weekly shortlist snapshot); `/idea pick <n>` ≡ `/radar pick <n>`. Emits the
 * exact same command shapes as parseRadar's week/pick branches, so nothing downstream can
 * tell the surfaces apart (idempotency keys stay per-update, as always). `pick` requires
 * exactly one pure positive integer — ranks are frozen in the snapshot.
 */
function parseIdea(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "idea", idea_action: "show" } };
  if (words[0] === "pick") {
    const arg = words[1];
    if (words.length !== 2 || !arg || !/^[1-9][0-9]*$/.test(arg)) {
      return invalid("/idea pick requires exactly one 编号");
    }
    return { ok: true, command: { type: "idea", idea_action: "pick", idea_number: Number(arg) } };
  }
  return invalid("/idea takes no arguments, or: /idea pick <编号>");
}

/**
 * `/schedule` (bare) lists this chat's schedules; `/schedule cancel <编号或 id>` disables
 * one. The argument rides through as a string — a list number (`#N` from the list) OR a
 * full `sch_<uuid>`; the gateway decides which (a pure integer resolves the Nth listed
 * schedule, anything else is an exact id match), so the parser stays intentionally loose.
 */
function parseSchedule(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "schedule_admin", action: "list" } };
  if (words[0] === "cancel") {
    const schedule_id = words[1];
    if (words.length !== 2 || !schedule_id) return invalid("/schedule cancel requires exactly one 编号或 id");
    return { ok: true, command: { type: "schedule_admin", action: "cancel", schedule_id } };
  }
  return invalid("/schedule takes no arguments, or: /schedule cancel <编号或 id>");
}

/** `/memories [query…]` — everything after the command is the optional search query. */
function parseMemories(words: string[]): TelegramCommandParseResult {
  const query = words.join(" ").trim().slice(0, 200);
  return { ok: true, command: { type: "memories", ...(query ? { query } : {}) } };
}

/** `/forget_memory <id>` (alias `/forget-memory`) — exactly one positive fact id. */
function parseForgetMemory(words: string[]): TelegramCommandParseResult {
  const [id] = words;
  if (words.length !== 1 || !id || !/^[1-9][0-9]{0,15}$/.test(id)) return invalid("/forget_memory requires exactly one fact id");
  return { ok: true, command: { type: "forget_memory", id: Number(id) } };
}

const MODELS_USAGE = "/models usage: /models · /models set <role> <pattern> · /models set judges <n> <pattern> · /models reset <role> [n]";
const MODELS_PATTERN_MAX = 64;

/**
 * `/models` (spec §4.2). The role must be one of ROLE_NAMES; only judges take a seat (0-based, the ROLE_LEGS.judges index). A
 * role-level `set judges <pattern>` parses so the handler can refuse it with its reason. The parser never echoes the words back.
 */
function parseModels(words: string[]): TelegramCommandParseResult {
  if (words.length === 0) return { ok: true, command: { type: "models", action: "list" } };
  const [verb, roleWord, ...rest] = words;
  if ((verb !== "set" && verb !== "reset") || !roleWord) return invalid(MODELS_USAGE);
  const role = ROLE_NAMES.find((r) => r === roleWord.toLowerCase());
  if (!role) return invalid(`/models: unknown role; roles are ${ROLE_NAMES.join(", ")}`);
  const seated = role === "judges" && /^[0-9]{1,2}$/.test(rest[0] ?? "") && (verb === "reset" || rest.length === 2);
  const seat = seated ? Number(rest[0]) : undefined;
  const args = seated ? rest.slice(1) : rest;
  const at = seat !== undefined ? { seat } : {};
  if (verb === "reset") return args.length === 0 ? { ok: true, command: { type: "models", action: "reset", role, ...at } } : invalid(MODELS_USAGE);
  const [pattern] = args;
  if (args.length !== 1 || !pattern) return invalid(MODELS_USAGE);
  if (pattern.length > MODELS_PATTERN_MAX) return invalid(`/models set: a pattern is at most ${MODELS_PATTERN_MAX} characters`);
  return { ok: true, command: { type: "models", action: "set", role, ...at, pattern } };
}

/** `/kill [reason…]` — everything after the command is an optional free-text reason. */
function parseKill(words: string[]): TelegramCommandParseResult {
  const reason = words.join(" ").trim();
  return { ok: true, command: { type: "kill", ...(reason ? { reason } : {}) } };
}

/** `/disarm`, `/rearm`, `/approvals` and `/fresh` take no arguments — reject extras so a typo can't half-apply. */
function parseNoArgs(type: Extract<TaskEventType, "disarm" | "rearm" | "approvals" | "fresh">, words: string[]): TelegramCommandParseResult {
  if (words.length > 0) return invalid(`/${type} takes no arguments`);
  return { ok: true, command: { type } };
}

function requiredApproval(type: Extract<TaskEventType, "approve" | "deny">, words: string[]): TelegramCommandParseResult {
  const [approval_id] = words;
  if (words.length > 1) return invalid(`/${type} requires exactly one approval id`);
  return approval_id ? { ok: true, command: { type, approval_id } } : invalid(`/${type} requires an approval id`);
}

function invalid(message: string): TelegramCommandParseResult {
  return { ok: false, error: { code: "TELEGRAM_COMMAND_INVALID", message } };
}

/**
 * Self-write inline-button actions (Phase 3.3). A callback button's `callback_data`
 * follows the convention `selfwrite:<action>:<run-id>` where action ∈ view|merge|discard.
 */
export type SelfWriteCallbackAction = "view" | "merge" | "discard";

export interface SelfWriteCallback {
  action: SelfWriteCallbackAction;
  runId: string;
}

const SELF_WRITE_CALLBACK_ACTIONS: ReadonlySet<string> = new Set(["view", "merge", "discard"]);

/**
 * Parse a Telegram `callback_data` string of the form `selfwrite:<action>:<run-id>`.
 * Tolerant: returns `null` for anything that is not a well-formed self-write callback
 * (wrong prefix, unknown action, missing/empty run id) so an unrelated callback is
 * simply ignored rather than misrouted.
 */
export function parseSelfWriteCallback(data: unknown): SelfWriteCallback | null {
  if (typeof data !== "string") return null;
  // Split into exactly three parts; the run id may itself contain no `:` (run ids
  // are token-shaped, e.g. `run_x`). Anything with extra colons is rejected.
  const parts = data.split(":");
  if (parts.length !== 3) return null;
  const [prefix, action, runId] = parts;
  if (prefix !== "selfwrite") return null;
  if (!action || !SELF_WRITE_CALLBACK_ACTIONS.has(action)) return null;
  if (!runId) return null;
  return { action: action as SelfWriteCallbackAction, runId };
}

/**
 * Approval-card inline buttons (live gate 2026-10-01): `approval:<approve|deny>:<approval-id>`. A tap is the
 * typed `/approve <id>` or `/deny <id>` command; anything not well-formed returns null and is ignored.
 */
export interface ApprovalCallback {
  type: "approve" | "deny";
  approval_id: string;
}

export function parseApprovalCallback(data: unknown): ApprovalCallback | null {
  if (typeof data !== "string") return null;
  const parts = data.split(":");
  if (parts.length !== 3) return null;
  const [prefix, type, approval_id] = parts;
  if (prefix !== "approval" || (type !== "approve" && type !== "deny") || !approval_id) return null;
  return { type, approval_id };
}

/** The Undo button on a memory change card (2026-10-02): `memory:undo:mc_<uuid>`; anything else returns null. */
export function parseMemoryUndoCallback(data: unknown): { change_id: string } | null {
  if (typeof data !== "string") return null;
  const m = /^memory:undo:(mc_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(data);
  return m ? { change_id: m[1]! } : null;
}

const LC_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MEMLANE_UNDO = new RegExp(`^memlane:undo:(lc_${LC_UUID})$`);
/** Dig deeper (stage B): `lane:ask:` on new cards, `memlane:ask:` on cards already in chats. */
const LANE_ASK = new RegExp(`^(?:lane|memlane):ask:(run_${LC_UUID})$`);

/** Lane card taps (ADR 0029 §5.6, stage B §6). Exact shapes only (each ≤ 52 bytes, under Telegram's 64); anything else is TELEGRAM_COMMAND_INVALID downstream. */
export function parseMemLaneCallback(data: unknown): { action: "undo"; change_id: string } | { action: "ask"; run_id: string } | null {
  if (typeof data !== "string") return null;
  const undo = MEMLANE_UNDO.exec(data);
  if (undo) return { action: "undo", change_id: undo[1]! };
  const ask = LANE_ASK.exec(data);
  return ask ? { action: "ask", run_id: ask[1]! } : null;
}

const DEC_REVIEW = new RegExp(`^${REVIEW_PREFIX}(dec_${LC_UUID}):(ok|bad)$`);

/** Old digest review taps (answered closed): `dec:rv:<decision_id>:<ok|bad>`, at most 51 bytes; anything else returns null. */
export function parseDecisionReviewCallback(data: unknown): { decision_id: string; label: "ok" | "bad" } | null {
  if (typeof data !== "string") return null;
  const m = DEC_REVIEW.exec(data);
  return m ? { decision_id: m[1]!, label: m[2] as "ok" | "bad" } : null;
}

export const PR_PREFIX = "dec:pr:";
export const LM_PREFIX = "dec:lm:";
const DEC_PROPOSAL = new RegExp(`^${PR_PREFIX}(pr_${LC_UUID}):(acc|dis|rev)$`);
const DEC_STANDING = new RegExp(`^dec:sa:(sa_${LC_UUID}):(revoke)$`);
const DEC_MOVE = new RegExp(`^${LM_PREFIX}(lm_${LC_UUID}):(revoke)$`);
export type ImprovementTap =
  | { kind: "pr"; id: string; action: "acc" | "dis" | "rev" }
  | { kind: "lm"; id: string; action: "revoke" }
  | { kind: "sa"; id: string; action: "revoke" };

/** 2b-ii §6.3: the three improvement tap families (`dec:sa:` is Stage 4A's Revoke, 53 bytes); at most 64 bytes; anything else is null (a stale `dec:sk:` job button included, ADR 0035). */
export function parseImprovementCallback(data: unknown): ImprovementTap | null {
  if (typeof data !== "string") return null;
  const pr = DEC_PROPOSAL.exec(data);
  if (pr) return { kind: "pr", id: pr[1]!, action: pr[2] as "acc" | "dis" | "rev" };
  const lm = DEC_MOVE.exec(data);
  if (lm) return { kind: "lm", id: lm[1]!, action: "revoke" };
  const sa = DEC_STANDING.exec(data);
  return sa ? { kind: "sa", id: sa[1]!, action: "revoke" } : null;
}

const DEC_JEV_ACCEPT = /^dec:jv:([0-9a-f]{8}):(0|[1-9]\d{0,8}):acc$/;

/** Jev version check §2.6: the Accept button on a drift / insufficient card, `dec:jv:<8 hex of sha256(model)>:<generation>:acc` (≤ 29 bytes); anything else is null. */
export function parseJevAcceptCallback(data: unknown): { model_hash: string; generation: number } | null {
  if (typeof data !== "string") return null;
  const m = DEC_JEV_ACCEPT.exec(data);
  return m ? { model_hash: m[1]!, generation: Number(m[2]) } : null;
}

const MAIL_RULE_ID = new RegExp(`^mr_${LC_UUID}$`);
const MAIL_ITEM_CB = new RegExp(`^mail:(wu|never|always|shp):(mi_${LC_UUID})$`);
const MAIL_PAGE_CB = /^mail:page:([1-9]\d{0,3})$/;
export type MailTap = { action: "wu" | "never" | "always" | "shp"; item_id: string } | { action: "page"; page: number };

/** SP2 mail (spec 2026-11-09 §3.6): `mail:<wu|never|always|shp>:<mi_uuid>` (at most 48 bytes) and `mail:page:<n>` (at most 14); anything else is null. */
export function parseMailCallback(data: unknown): MailTap | null {
  if (typeof data !== "string") return null;
  const item = MAIL_ITEM_CB.exec(data);
  if (item) return { action: item[1] as "wu" | "never" | "always" | "shp", item_id: item[2]! };
  const page = MAIL_PAGE_CB.exec(data);
  return page ? { action: "page", page: Number(page[1]) } : null;
}

const MODEL_TIER_CB = /^mt:([a-z@-]{1,24}):(?:([0-9a-f]{12}):use|no)$/;

/** An empty-tier card's tap (spec 2026-11-02 §4.4): the tier and the proposal's hash, or null for "Not now". */
export function parseModelTierCallback(data: unknown): { tier: string; hash: string | null } | null {
  if (typeof data !== "string") return null;
  const m = MODEL_TIER_CB.exec(data);
  return m ? { tier: m[1]!, hash: m[2] ?? null } : null;
}

type SplitShellWordsResult = { ok: true; words: string[] } | { ok: false; error: { code: "TELEGRAM_COMMAND_INVALID"; message: string } };

function splitShellWords(input: string): SplitShellWordsResult {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;

  for (const character of input) {
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (/\s/.test(character)) {
      if (current) words.push(current);
      current = "";
    } else {
      current += character;
    }
  }

  if (quote) return invalidSplit("Unterminated quote");
  if (current) words.push(current);
  return { ok: true, words };
}

function invalidSplit(message: string): SplitShellWordsResult {
  return { ok: false, error: { code: "TELEGRAM_COMMAND_INVALID", message } };
}
