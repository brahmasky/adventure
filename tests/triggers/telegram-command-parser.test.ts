import { describe, expect, it } from "vitest";
import { parseMemLaneCallback, parseTelegramCommand } from "../../src/triggers/telegram-command-parser.js";

describe("parseTelegramCommand", () => {
  it("parses run, status, approve, and deny control commands", () => {
    expect(parseTelegramCommand('/run research-brief "compare gateway designs"')).toEqual({
      ok: true,
      command: { type: "run", program: "research-brief", goal: "compare gateway designs" }
    });
    expect(parseTelegramCommand("/status run_123")).toEqual({
      ok: true,
      command: { type: "status", run_id: "run_123" }
    });
    expect(parseTelegramCommand("/approve appr_abc")).toEqual({
      ok: true,
      command: { type: "approve", approval_id: "appr_abc" }
    });
    expect(parseTelegramCommand("/deny appr_abc")).toEqual({
      ok: true,
      command: { type: "deny", approval_id: "appr_abc" }
    });
  });

  it("routes plain-language text to a turn, taking the message verbatim (ADR 0010)", () => {
    expect(parseTelegramCommand("what's new with Claude this week?")).toEqual({
      ok: true,
      command: { type: "turn", goal: "what's new with Claude this week?" }
    });
    expect(parseTelegramCommand("  hello there  ")).toEqual({
      ok: true,
      command: { type: "turn", goal: "hello there" }
    });
  });

  it("parses /usage and /help as real control commands (no LLM turn)", () => {
    expect(parseTelegramCommand("/usage")).toEqual({ ok: true, command: { type: "usage" } });
    expect(parseTelegramCommand("/help")).toEqual({ ok: true, command: { type: "help" } });
    // The `@BotName` suffix is stripped before matching (group-chat mentions).
    expect(parseTelegramCommand("/usage@HougeBot")).toEqual({ ok: true, command: { type: "usage" } });
    expect(parseTelegramCommand("/help@HougeBot")).toEqual({ ok: true, command: { type: "help" } });
  });

  it("parses /radar as a real control command (Idea Radar R1 viewer)", () => {
    expect(parseTelegramCommand("/radar")).toEqual({ ok: true, command: { type: "radar" } });
    expect(parseTelegramCommand("/radar@HougeBot")).toEqual({ ok: true, command: { type: "radar" } });
  });

  it("parses /radar <n> as a detail request; anything non-ordinal is a named parse error (R2)", () => {
    expect(parseTelegramCommand("/radar 3")).toEqual({
      ok: true,
      command: { type: "radar", radar_number: 3 }
    });
    expect(parseTelegramCommand("/radar 12")).toEqual({
      ok: true,
      command: { type: "radar", radar_number: 12 }
    });
    // Quoted noise: shell-style tokenizing strips the quotes, the ordinal survives.
    expect(parseTelegramCommand('/radar "3"')).toEqual({
      ok: true,
      command: { type: "radar", radar_number: 3 }
    });
    const badArg = {
      ok: false,
      error: {
        code: "TELEGRAM_COMMAND_INVALID",
        message: "/radar 用法: /radar · /radar <编号> · /radar week · /radar pick <编号>"
      }
    };
    expect(parseTelegramCommand("/radar 0")).toEqual(badArg);
    expect(parseTelegramCommand("/radar -1")).toEqual(badArg);
    expect(parseTelegramCommand("/radar x")).toEqual(badArg);
    expect(parseTelegramCommand("/radar 1.5")).toEqual(badArg);
    expect(parseTelegramCommand("/radar 3 4")).toEqual(badArg);
  });

  it("parses /radar week and /radar pick <n> as the merged shortlist surfaces", () => {
    expect(parseTelegramCommand("/radar week")).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "show" }
    });
    expect(parseTelegramCommand("/radar pick 2")).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "pick", idea_number: 2 }
    });
    // Quoted noise: tokenizing strips the quotes, the rank survives.
    expect(parseTelegramCommand('/radar pick "2"')).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "pick", idea_number: 2 }
    });
    const badPick = {
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/radar pick requires exactly one 编号" }
    };
    expect(parseTelegramCommand("/radar pick")).toEqual(badPick);
    expect(parseTelegramCommand("/radar pick 0")).toEqual(badPick);
    expect(parseTelegramCommand("/radar pick x")).toEqual(badPick);
    expect(parseTelegramCommand("/radar pick 2 3")).toEqual(badPick);
    // `week` takes nothing after it; an unknown subcommand names the whole family.
    const family = {
      ok: false,
      error: {
        code: "TELEGRAM_COMMAND_INVALID",
        message: "/radar 用法: /radar · /radar <编号> · /radar week · /radar pick <编号>"
      }
    };
    expect(parseTelegramCommand("/radar week 2")).toEqual(family);
    expect(parseTelegramCommand("/radar junk")).toEqual(family);
  });

  it("/idea and /idea pick <n> are silent aliases — byte-identical command shapes", () => {
    expect(parseTelegramCommand("/idea")).toEqual(parseTelegramCommand("/radar week"));
    expect(parseTelegramCommand("/idea pick 3")).toEqual(parseTelegramCommand("/radar pick 3"));
  });

  it("parses /idea (show) and /idea pick <n>; loose args are named parse errors (R2)", () => {
    expect(parseTelegramCommand("/idea")).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "show" }
    });
    expect(parseTelegramCommand("/idea@HougeBot")).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "show" }
    });
    expect(parseTelegramCommand("/idea pick 2")).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "pick", idea_number: 2 }
    });
    // Quoted noise: tokenizing strips the quotes, the rank survives.
    expect(parseTelegramCommand('/idea pick "2"')).toEqual({
      ok: true,
      command: { type: "idea", idea_action: "pick", idea_number: 2 }
    });
    const badPick = {
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/idea pick requires exactly one 编号" }
    };
    expect(parseTelegramCommand("/idea pick")).toEqual(badPick);
    expect(parseTelegramCommand("/idea pick 0")).toEqual(badPick);
    expect(parseTelegramCommand("/idea pick x")).toEqual(badPick);
    expect(parseTelegramCommand("/idea pick 2 3")).toEqual(badPick);
    expect(parseTelegramCommand("/idea junk")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/idea takes no arguments, or: /idea pick <编号>" }
    });
  });

  it("routes a clean but unknown /command to unknown_command, not a hallucinated turn", () => {
    // A command-shaped first token (removed/typo'd command) → guide with the command list.
    expect(parseTelegramCommand("/nonsense")).toEqual({
      ok: true,
      command: { type: "unknown_command", attempted: "/nonsense" }
    });
    expect(parseTelegramCommand("/foo bar")).toEqual({
      ok: true,
      command: { type: "unknown_command", attempted: "/foo" }
    });
    // Removed commands (ADR 0010) are now unknown commands, not verbatim turns.
    expect(parseTelegramCommand("/ask compare Pi and Hermes")).toEqual({
      ok: true,
      command: { type: "unknown_command", attempted: "/ask" }
    });
    expect(parseTelegramCommand("/research latest SpaceX news")).toEqual({
      ok: true,
      command: { type: "unknown_command", attempted: "/research" }
    });
  });

  it("keeps slashy natural text (file paths) as a verbatim turn, not a command", () => {
    // Inner slashes/dots mean it is NOT a clean command word — preserve the message.
    expect(parseTelegramCommand("/usr/bin/foo is slow")).toEqual({
      ok: true,
      command: { type: "turn", goal: "/usr/bin/foo is slow" }
    });
    expect(parseTelegramCommand("/etc/hosts got edited")).toEqual({
      ok: true,
      command: { type: "turn", goal: "/etc/hosts got edited" }
    });
  });

  it("rejects malformed control commands with missing arguments", () => {
    expect(parseTelegramCommand("/run research-brief")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/run requires a goal" }
    });
    expect(parseTelegramCommand("/forget")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/forget requires a scope" }
    });
  });

  it("parses /lessons (optional scope) and /forget <scope> control commands", () => {
    expect(parseTelegramCommand("/lessons")).toEqual({
      ok: true,
      command: { type: "lessons" }
    });
    expect(parseTelegramCommand("/lessons research")).toEqual({
      ok: true,
      command: { type: "lessons", scope: "research" }
    });
    expect(parseTelegramCommand("/lessons research extra")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/lessons requires at most one scope" }
    });
    expect(parseTelegramCommand("/forget research")).toEqual({
      ok: true,
      command: { type: "forget", scope: "research" }
    });
    expect(parseTelegramCommand("/forget research extra")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/forget requires exactly one scope" }
    });
  });

  it("parses /grow: bare is the list, undo takes a name and a free-text reason, trust takes a name", () => {
    expect(parseTelegramCommand("/grow")).toEqual({ ok: true, command: { type: "grow", action: "list" } });
    expect(parseTelegramCommand("/grow list")).toEqual({ ok: true, command: { type: "grow", action: "list" } });
    expect(parseTelegramCommand("/grow undo unit-convert wrong unit")).toEqual({
      ok: true, command: { type: "grow", action: "undo", name: "unit-convert", reason: "wrong unit" }
    });
    expect(parseTelegramCommand("/grow undo unit-convert")).toEqual({ ok: true, command: { type: "grow", action: "undo", name: "unit-convert" } });
    expect(parseTelegramCommand("/grow trust unit-convert")).toEqual({ ok: true, command: { type: "grow", action: "trust", name: "unit-convert" } });
    // a trust never carries a reason: trailing words are dropped, not smuggled into the event
    expect(parseTelegramCommand("/grow trust unit-convert please")).toEqual({ ok: true, command: { type: "grow", action: "trust", name: "unit-convert" } });
  });

  it("rejects /grow undo|trust without a well-formed skill name, and any other /grow word", () => {
    const bad = { ok: false, error: { code: "TELEGRAM_COMMAND_INVALID", message: "/grow undo|trust requires a skill name" } };
    for (const text of ["/grow undo", "/grow trust", "/grow undo Bad_Name", "/grow trust ab", "/grow undo ../etc"]) {
      expect(parseTelegramCommand(text)).toEqual(bad);
    }
    expect(parseTelegramCommand("/grow nonsense")).toMatchObject({ ok: false, error: { code: "TELEGRAM_COMMAND_INVALID" } });
  });

  it("keeps /skills one release as an alias of the /grow list", () => {
    expect(parseTelegramCommand("/skills")).toEqual({ ok: true, command: { type: "grow", action: "list" } });
    expect(parseTelegramCommand("/skills retire old")).toEqual({ ok: true, command: { type: "grow", action: "list" } });
  });

  it("parses /schedule (bare = list) and /schedule cancel <编号或 id> (B10b)", () => {
    expect(parseTelegramCommand("/schedule")).toEqual({
      ok: true,
      command: { type: "schedule_admin", action: "list" }
    });
    // Full id — backward compat: the arg passes through as a string, gateway matches exactly.
    expect(parseTelegramCommand("/schedule cancel sch_abc")).toEqual({
      ok: true,
      command: { type: "schedule_admin", action: "cancel", schedule_id: "sch_abc" }
    });
    // A list number rides through the SAME string field — the gateway resolves #N.
    expect(parseTelegramCommand("/schedule cancel 1")).toEqual({
      ok: true,
      command: { type: "schedule_admin", action: "cancel", schedule_id: "1" }
    });
    expect(parseTelegramCommand("/schedule cancel")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/schedule cancel requires exactly one 编号或 id" }
    });
    expect(parseTelegramCommand("/schedule cancel sch_a sch_b")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/schedule cancel requires exactly one 编号或 id" }
    });
    expect(parseTelegramCommand("/schedule list")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/schedule takes no arguments, or: /schedule cancel <编号或 id>" }
    });
  });

  it("no longer parses /teach — its clean command word routes to unknown_command", () => {
    expect(parseTelegramCommand("/teach research: prefer filings")).toEqual({
      ok: true,
      command: { type: "unknown_command", attempted: "/teach" }
    });
  });

  it("keeps the kill-switch/disarm commands slash-only (regression: not unknown_command)", () => {
    expect(parseTelegramCommand("/kill")).toEqual({ ok: true, command: { type: "kill" } });
    expect(parseTelegramCommand("/kill runaway loop")).toEqual({
      ok: true,
      command: { type: "kill", reason: "runaway loop" }
    });
    expect(parseTelegramCommand("/disarm")).toEqual({ ok: true, command: { type: "disarm" } });
    expect(parseTelegramCommand("/rearm")).toEqual({ ok: true, command: { type: "rearm" } });
  });

  it("/fresh is a control command, never a turn the model reads (spec 2026-11-02 §6.2); extras are rejected", () => {
    expect(parseTelegramCommand("/fresh")).toEqual({ ok: true, command: { type: "fresh" } });
    expect(parseTelegramCommand("/fresh please").ok).toBe(false);
  });

  it("/agy is status, /agy clear runs the self-test; anything else is invalid, never a turn the model reads (spec 2026-11-18 §3.2)", () => {
    expect(parseTelegramCommand("/agy")).toEqual({ ok: true, command: { type: "agy", action: "status" } });
    expect(parseTelegramCommand("/agy@houge_bot clear")).toEqual({ ok: true, command: { type: "agy", action: "clear" } });
    expect(parseTelegramCommand("/agy CLEAR")).toEqual({ ok: true, command: { type: "agy", action: "clear" } });
    for (const bad of ["/agy foo", "/agy clear now", "/agy status"]) expect(parseTelegramCommand(bad), bad).toMatchObject({ ok: false });
  });

  it("takes a turn message literally, including apostrophes and quotes", () => {
    expect(parseTelegramCommand("what's new with Houge's design?")).toEqual({
      ok: true,
      command: { type: "turn", goal: "what's new with Houge's design?" }
    });
    expect(parseTelegramCommand('say "hello" then stop')).toEqual({
      ok: true,
      command: { type: "turn", goal: 'say "hello" then stop' }
    });
  });

  it("rejects malformed quoted input", () => {
    expect(parseTelegramCommand('/run research-brief "compare gateway designs')).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "Unterminated quote" }
    });
  });

  it("rejects extra tokens for single-id commands", () => {
    expect(parseTelegramCommand("/approve appr_abc please")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/approve requires exactly one approval id" }
    });
    expect(parseTelegramCommand("/deny appr_abc please")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/deny requires exactly one approval id" }
    });
    expect(parseTelegramCommand("/status run_123 extra")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/status requires at most one run id" }
    });
  });

  it("covers no-argument command branches", () => {
    expect(parseTelegramCommand("/approve")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/approve requires an approval id" }
    });
    expect(parseTelegramCommand("/deny")).toEqual({
      ok: false,
      error: { code: "TELEGRAM_COMMAND_INVALID", message: "/deny requires an approval id" }
    });
    expect(parseTelegramCommand("/status")).toEqual({
      ok: true,
      command: { type: "status" }
    });
  });
});

describe("/status decisions (Paco 2026-10-14)", () => {
  it("is the decisions view, in any case; a run id still asks for that run", () => {
    // Run ids are `run_<uuid>`, so the word can never shadow a real run; before this it answered "Run not found: decisions".
    expect(parseTelegramCommand("/status decisions")).toEqual({ ok: true, command: { type: "status", view: "decisions" } });
    expect(parseTelegramCommand("/status Decisions")).toEqual({ ok: true, command: { type: "status", view: "decisions" } });
    expect(parseTelegramCommand("/status run_123")).toEqual({ ok: true, command: { type: "status", run_id: "run_123" } });
    expect(parseTelegramCommand("/status decisions extra")).toMatchObject({ ok: false });
  });
});

describe("/changes (spec 2026-11-03 §7)", () => {
  it("/changes and /status changes are the status view; extra words are invalid", () => {
    const view = { ok: true, command: { type: "status", view: "changes" } };
    expect(parseTelegramCommand("/changes")).toEqual(view);
    expect(parseTelegramCommand("/status changes")).toEqual(view);
    expect(parseTelegramCommand("/changes x").ok).toBe(false);
  });
});

describe("parseMemLaneCallback (spec §5.6)", () => {
  const lc = "lc_12345678-1234-1234-1234-123456789abc"; const run = "run_12345678-1234-1234-1234-123456789abc";
  // Stage B §3: new cards send lane:ask:; cards already in chats send memlane:ask: and must keep working.
  it("parses undo, the lane ask and the legacy memlane ask, stays inside 64 bytes, and rejects anything else", () => {
    expect(parseMemLaneCallback(`memlane:undo:${lc}`)).toEqual({ action: "undo", change_id: lc });
    expect(parseMemLaneCallback(`lane:ask:${run}`)).toEqual({ action: "ask", run_id: run });
    expect(parseMemLaneCallback(`memlane:ask:${run}`)).toEqual({ action: "ask", run_id: run });
    expect(Buffer.byteLength(`memlane:undo:${lc}`)).toBeLessThanOrEqual(64);
    expect(parseMemLaneCallback("memlane:undo:evil")).toBeNull();
    expect(parseMemLaneCallback(`lane:undo:${lc}`)).toBeNull();
    expect(parseMemLaneCallback(`memlane:merge:${run}`)).toBeNull();
    expect(parseMemLaneCallback(42)).toBeNull();
  });
});
