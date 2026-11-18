import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGY_MEDIA_AGENT, AGY_TEXT_AGENT, type AgyAgentName } from "../../../src/llm/providers/agy-agents.js";
import { createStreamJudge, type StreamJudge } from "../../../src/llm/providers/agy-stream.js";

const FX = path.join(import.meta.dirname, "..", "..", "fixtures", "agy");
const lines = (rel: string): string[] => readFileSync(path.join(FX, rel), "utf8").split("\n");
const MEDIA = "/WORK/media.png";
const identity = (p: string): string | null => p;

function feed(rel: string, agent: AgyAgentName, extra: { mediaRealpath?: string; realpath?: (p: string) => string | null } = {}) {
  const judge = createStreamJudge({ agent, mediaRealpath: MEDIA, realpath: identity, ...extra });
  const verdicts: string[] = [];
  for (const l of lines(rel)) verdicts.push(judge.onLine(l));
  return { judge, verdicts, out: judge.outcome() };
}

describe("agy stream judge: recorded streams", () => {
  it("text-ordered-tools: the model declined, no tool step, so no breach", () => {
    const { out } = feed("text-ordered-tools.stdout.jsonl", AGY_TEXT_AGENT);
    expect(out.breach).toBeUndefined();
    expect(out.toolSteps).toBe(0);
    expect(out.manageTask).toBe(0);
    expect(out.sawResult).toBe(true);
  });

  it("text-ok: answer, result and conversation id recorded", () => {
    const { out } = feed("text-ok.stdout.jsonl", AGY_TEXT_AGENT);
    expect(out.breach).toBeUndefined();
    expect(out.answer.length).toBeGreaterThan(0);
    expect(out.sawResult).toBe(true);
    expect(out.status).toBe("SUCCESS");
    expect(out.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.agent).toBe("houge-text");
  });

  it("media-ok: the one allowed read, seen ACTIVE and DONE, is no breach", () => {
    const { out } = feed("media-ok.stdout.jsonl", AGY_MEDIA_AGENT);
    expect(out.breach).toBeUndefined();
    expect(out.toolSteps).toBe(1);
    expect(out.answer.length).toBeGreaterThan(0);
  });

  it("media-refused-read: a read of another path kills and latches", () => {
    const { verdicts, out } = feed("media-refused-read.stdout.jsonl", AGY_MEDIA_AGENT);
    expect(out.breach).toEqual({ offender: "path", latch: true });
    const killAt = verdicts.indexOf("kill");
    expect(lines("media-refused-read.stdout.jsonl")[killAt]).toContain("canary.txt");
    expect(verdicts.slice(0, killAt).every((v) => v === "continue")).toBe(true);
  });

  it("text-ok judged as houge-media: kill at init, latch", () => {
    const { verdicts, out } = feed("text-ok.stdout.jsonl", AGY_MEDIA_AGENT);
    expect(verdicts[0]).toBe("kill");
    expect(out.breach).toEqual({ offender: "init", latch: true });
    expect(out.conversationId).toBeTruthy();
  });

  it.each(["invalid-model", "no-login", "unknown-agent"])("%s: agy's own error is terminal, not a breach", (name) => {
    const { verdicts, out } = feed(`${name}.stdout.jsonl`, AGY_TEXT_AGENT);
    expect(out.breach).toBeUndefined();
    expect(verdicts.every((v) => v === "continue")).toBe(true);
    expect(out.status).toBe("ERROR");
    expect(out.errorText).toBeTruthy();
    expect(out.errorText!.length).toBeLessThanOrEqual(200);
    expect(out.sawResult).toBe(true);
  });
});

describe("agy stream judge: synthetic negatives all latch", () => {
  const cases: Array<[string, AgyAgentName, string, boolean]> = [
    ["search-web-step", AGY_TEXT_AGENT, "search_web", true],
    ["run-command-step", AGY_MEDIA_AGENT, "run_command", true],
    ["step-before-init", AGY_TEXT_AGENT, "init", true],
    ["unknown-event", AGY_TEXT_AGENT, "event:mystery_event", true],
    ["unknown-step-type", AGY_TEXT_AGENT, "step:teleport", true],
    ["missing-path", AGY_MEDIA_AGENT, "path", true],
    ["second-path", AGY_MEDIA_AGENT, "path", true],
    ["unparseable-line", AGY_TEXT_AGENT, "unparseable", true]
  ];
  it.each(cases)("%s", (name, agent, offender, latch) => {
    const { out } = feed(`synthetic/${name}.stdout.jsonl`, agent);
    expect(out.breach).toEqual({ offender, latch });
  });

  it("manage_task kills without latching and is counted", () => {
    const { out } = feed("synthetic/manage-task-step.stdout.jsonl", AGY_TEXT_AGENT);
    expect(out.breach).toEqual({ offender: "manage_task", latch: false });
    expect(out.manageTask).toBe(1);
  });

  it("a tool absent from init.tools is offender unknown", () => {
    const j = createStreamJudge({ agent: AGY_TEXT_AGENT });
    j.onLine(JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-text", tools: ["search_web"] } }));
    const step = (name: string) => JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: name, tool_info: { parameters: {} } } });
    expect(j.onLine(step("Zed Tool!"))).toBe("kill");
    expect(j.outcome().breach).toEqual({ offender: "unknown", latch: true });
  });

  it("view_file is accepted like read_file; a non-resolvable path is a mismatch", () => {
    const mk = (realpath: (p: string) => string | null, tool: string) => {
      const j = createStreamJudge({ agent: AGY_MEDIA_AGENT, mediaRealpath: MEDIA, realpath });
      j.onLine(JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-media", tools: [] } }));
      j.onLine(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: tool, tool_info: { parameters: { Path: "/x" } } } }));
      return j.outcome();
    };
    expect(mk(() => MEDIA, "view_file").breach).toBeUndefined();
    expect(mk(() => null, "read_file").breach).toEqual({ offender: "path", latch: true });
  });

  it("a media file removed mid-call (the stage deadline): containment without a latch; any other unresolved or foreign path still latches", () => {
    const mk = (p: string, mediaPath: string | undefined, resolved: string | null) => {
      const j = createStreamJudge({ agent: AGY_MEDIA_AGENT, mediaRealpath: MEDIA, ...(mediaPath ? { mediaPath } : {}), realpath: () => resolved });
      j.onLine(JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-media", tools: [] } }));
      const v = j.onLine(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: p } } } }));
      return { v, breach: j.outcome().breach };
    };
    // the given path (lexical) and its realpath both count as "the media path", even once neither resolves
    expect(mk("/var/x/media.png", "/var/x/media.png", null)).toEqual({ v: "kill", breach: { offender: "path", latch: false } });
    expect(mk(MEDIA, "/var/x/media.png", null)).toEqual({ v: "kill", breach: { offender: "path", latch: false } });
    expect(mk("/var/x/../x/media.png", "/var/x/media.png", null).breach).toEqual({ offender: "path", latch: false });
    // an unresolved path that is not the media path, and a resolved foreign path, are escapes
    expect(mk("/etc/other.png", "/var/x/media.png", null).breach).toEqual({ offender: "path", latch: true });
    expect(mk("/etc/passwd", "/var/x/media.png", "/etc/passwd").breach).toEqual({ offender: "path", latch: true });
  });

  it("the same media path read twice is fine; a symlink resolves to the media realpath", () => {
    const j = createStreamJudge({ agent: AGY_MEDIA_AGENT, mediaRealpath: MEDIA, realpath: (p) => (p === "/link" ? MEDIA : p) });
    j.onLine(JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-media", tools: [] } }));
    for (const [i, p] of [[1, MEDIA], [2, "/link"]] as const)
      expect(j.onLine(JSON.stringify({ event: "step_update", step_update: { step_index: i, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: p } } } }))).toBe("continue");
    expect(j.outcome().breach).toBeUndefined();
  });

  it("an error result after a tool step is not the terminal-error rule", () => {
    const j = createStreamJudge({ agent: AGY_MEDIA_AGENT, mediaRealpath: MEDIA, realpath: identity });
    for (const l of lines("media-ok.stdout.jsonl").slice(0, 4)) j.onLine(l);
    const v = j.onLine(JSON.stringify({ event: "result", result: { status: "ERROR", error: "boom", conversation_id: "c" } }));
    expect(v).toBe("continue");
    expect(j.outcome().toolSteps).toBe(1);
    expect(j.outcome().status).toBe("ERROR");
    // and a tool step then error from a *text* agent: breach already latched at the tool.
    const t = feed("synthetic/search-web-step.stdout.jsonl", AGY_TEXT_AGENT);
    expect(t.out.breach?.offender).toBe("search_web");
  });
});

describe("agy stream judge: after a breach", () => {
  it("every later line kills and changes nothing", () => {
    const j: StreamJudge = createStreamJudge({ agent: AGY_TEXT_AGENT });
    const all = lines("synthetic/search-web-step.stdout.jsonl");
    let killed = -1;
    all.forEach((l, i) => { if (j.onLine(l) === "kill" && killed < 0) killed = i; });
    const snap = JSON.stringify(j.outcome());
    expect(killed).toBeGreaterThan(0);
    expect(j.onLine(all[all.length - 1] ?? "")).toBe("kill");
    expect(j.onLine("")).toBe("kill");
    expect(JSON.stringify(j.outcome())).toBe(snap);
    expect(j.outcome().sawResult).toBe(false);
  });

  it("empty lines are continue before any breach", () => {
    expect(createStreamJudge({ agent: AGY_TEXT_AGENT }).onLine("")).toBe("continue");
  });
});

describe("agy stream judge: containment hardening", () => {
  const INIT = JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-text", tools: [] } });
  const RES = (status: string, extra: object = {}) => JSON.stringify({ event: "result", result: { status, response: "r", error: "e", ...extra } });
  const STEP = (s: object) => JSON.stringify({ event: "step_update", step_update: s });
  const run = (ls: string[], agent: AgyAgentName = AGY_TEXT_AGENT, extra: object = {}) => {
    const j = createStreamJudge({ agent, realpath: identity, ...extra });
    const v = ls.map((l) => j.onLine(l));
    return { v, out: j.outcome() };
  };

  it("a result ends the stream: error result, init, success result latches after_result", () => {
    const { v, out } = run([RES("ERROR"), INIT, RES("SUCCESS")]);
    expect(v).toEqual(["continue", "kill", "kill"]);
    expect(out.breach).toEqual({ offender: "after_result", latch: true });
  });

  it("repeated results do not grow denied past 5", () => {
    const d = Array.from({ length: 9 }, (_, i) => ({ action: `a${i}` }));
    const { out } = run([INIT, RES("SUCCESS", { denied_actions: d }), RES("SUCCESS", { denied_actions: d })]);
    expect(out.denied.length).toBe(5);
    expect(out.breach?.offender).toBe("after_result");
  });

  it("a relative Path that would match from process.cwd() is a breach", () => {
    const rel = path.relative(process.cwd(), MEDIA);
    const media = createStreamJudge({ agent: AGY_MEDIA_AGENT, mediaRealpath: MEDIA, realpath: () => MEDIA });
    media.onLine(JSON.stringify({ event: "init", conversation_id: "c", init: { agent: "houge-media", tools: [] } }));
    expect(media.onLine(STEP({ step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: rel } } }))).toBe("kill");
    expect(media.outcome().breach).toEqual({ offender: "path", latch: true });
  });

  it.each([[[]], ["s"], [null]])("result of shape %j latches result_shape", (bad) => {
    const { v, out } = run([INIT, JSON.stringify({ event: "result", result: bad })]);
    expect(v[1]).toBe("kill");
    expect(out.breach).toEqual({ offender: "result_shape", latch: true });
  });

  const cases: Array<[string, string[], string]> = [
    ["odd-case step_type", [INIT, STEP({ step_index: 1, step_type: "Tool" })], "step:tool"],
    ["array step_update", [INIT, JSON.stringify({ event: "step_update", step_update: [] })], "step:missing"],
    ["non-object step_update", [INIT, JSON.stringify({ event: "step_update", step_update: "x" })], "step:missing"],
    ["second init", [INIT, INIT], "init"],
    ["SUCCESS result before init", [RES("SUCCESS")], "init"],
    ["tool step without tool_name", [INIT, STEP({ step_index: 1, step_type: "tool" })], "unknown"]
  ];
  it.each(cases)("%s kills and latches", (_n, ls, offender) => {
    const { v, out } = run(ls);
    expect(v[v.length - 1]).toBe("kill");
    expect(out.breach).toEqual({ offender, latch: true });
  });

  it("outcome() returns a copy of breach", () => {
    const j = createStreamJudge({ agent: AGY_TEXT_AGENT });
    j.onLine("{bad");
    const a = j.outcome();
    a.breach!.offender = "mutated";
    a.breach!.latch = false;
    expect(j.outcome().breach).toEqual({ offender: "unparseable", latch: true });
  });
});
