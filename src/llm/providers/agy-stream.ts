// Policy: the agy stream allowlist judge. agy is agentic, so every stdout line is judged as it
// arrives: the first event must be `init` for the agent we started, later events are step updates
// and one result, and a tool step is allowed only as the one media read under `houge-media`.
// `init.tools` is the full registry and never allows anything; it only names an offender. A breach
// answers "kill" for that line and every later one. agy's own refusal (a lone error `result` before
// any tool step) is terminal, not a breach (spec section 3.2 step 3 exception).
import { realpathSync } from "node:fs";
import path from "node:path";
import type { LineVerdict } from "../../omp/child-env.js";
import { AGY_MEDIA_AGENT, type AgyAgentName } from "./agy-agents.js";

export interface Breach { offender: string; latch: boolean }
export interface StreamOutcome {
  conversationId?: string; agent?: string; status?: string; answer: string; denied: string[];
  errorText?: string; usage?: unknown; manageTask: number; toolSteps: number; breach?: Breach; sawResult: boolean;
}
export interface StreamJudge { onLine(line: string): LineVerdict; outcome(): StreamOutcome }
/** `mediaPath` is the path the leg was given (lexical); `mediaRealpath` is what it resolved to before the spawn. */
export interface StreamJudgeOpts { agent: AgyAgentName; mediaRealpath?: string; mediaPath?: string; realpath?: (p: string) => string | null }

const READ_TOOLS = new Set(["read_file", "view_file"]);
const ERROR_TEXT_MAX = 200;
const DENIED_MAX = 5;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Bounded, lowercase, `[a-z0-9_:-]` only: an offender name is stored and shown, never trusted. */
function bound(s: string, max = 64): string {
  return s.toLowerCase().replace(/[^a-z0-9_:-]/g, "_").slice(0, max);
}

function defaultRealpath(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

interface State {
  out: StreamOutcome; sawInit: boolean; registry: Set<string>; stepIds: Set<number>; ended: boolean;
}

function recordConversation(st: State, ev: Obj): void {
  if (st.out.conversationId) return;
  const nested = isObj(ev[String(ev.event)]) ? (ev[String(ev.event)] as Obj).conversation_id : undefined;
  const id = str(ev.conversation_id) || str(nested);
  if (id) st.out.conversationId = id;
}

function breach(st: State, offender: string, latch = true): LineVerdict {
  st.out.breach = { offender: bound(offender), latch };
  return "kill";
}

function judgeInit(st: State, o: StreamJudgeOpts, ev: Obj): LineVerdict {
  const init = isObj(ev.init) ? ev.init : {};
  if (st.sawInit || init.agent !== o.agent) return breach(st, "init");
  st.sawInit = true;
  st.out.agent = o.agent;
  if (Array.isArray(init.tools)) for (const t of init.tools) if (typeof t === "string") st.registry.add(t);
  return "continue";
}

function judgeResult(st: State, ev: Obj): LineVerdict {
  const r = isObj(ev.result) ? ev.result : {};
  const status = str(r.status);
  if (status !== undefined) st.out.status = status;
  st.out.sawResult = true;
  st.ended = true;
  if (status !== "SUCCESS" && st.out.toolSteps === 0) st.out.errorText = (str(r.error) ?? "").slice(0, ERROR_TEXT_MAX);
  st.out.answer = (str(r.response) ?? "").trim();
  if (Array.isArray(r.denied_actions)) {
    for (const d of r.denied_actions.slice(0, DENIED_MAX)) {
      const a = isObj(d) ? str(d.action) : undefined;
      if (a) st.out.denied.push(bound(a));
    }
  }
  st.out.usage = r.usage;
  return "continue";
}

function judgeRead(st: State, o: StreamJudgeOpts, step: Obj): LineVerdict {
  const params = isObj(step.tool_info) && isObj(step.tool_info.parameters) ? step.tool_info.parameters : {};
  const p = str(params.Path);
  // A relative path would resolve against the daemon cwd, never against agy's: not judged, refused.
  if (p === undefined || !path.isAbsolute(p) || o.mediaRealpath === undefined) return breach(st, "path");
  const resolved = (o.realpath ?? defaultRealpath)(p);
  // The media file itself, gone (the stage deadline removed its dir): containment, never an escape, so no latch.
  if (resolved === null && isMediaPath(p, o)) return breach(st, "path", false);
  // Every accepted read equals the one media realpath, so a second distinct path is a mismatch here.
  if (resolved === null || resolved !== o.mediaRealpath) return breach(st, "path");
  return "continue";
}

/** Lexically the media path: the one the leg was given, or its realpath (agy may report either). */
function isMediaPath(p: string, o: StreamJudgeOpts): boolean {
  const lexical = path.resolve(p);
  return lexical === o.mediaRealpath || (o.mediaPath !== undefined && lexical === path.resolve(o.mediaPath));
}

function judgeTool(st: State, o: StreamJudgeOpts, step: Obj): LineVerdict {
  const name = str(step.tool_name) ?? "";
  const idx = typeof step.step_index === "number" ? step.step_index : -1;
  if (!st.stepIds.has(idx)) { st.stepIds.add(idx); st.out.toolSteps++; }
  if (name === "manage_task") { st.out.manageTask++; return breach(st, "manage_task", false); }
  if (o.agent === AGY_MEDIA_AGENT && READ_TOOLS.has(name)) return judgeRead(st, o, step);
  return breach(st, st.registry.has(name) ? name : "unknown");
}

function judgeStep(st: State, o: StreamJudgeOpts, ev: Obj): LineVerdict {
  const step = isObj(ev.step_update) ? ev.step_update : {};
  const type = str(step.step_type);
  if (type === "user_input" || type === "agent_response") return "continue";
  if (type === "tool") return judgeTool(st, o, step);
  return breach(st, type === undefined ? "step:missing" : `step:${type}`);
}

function judgeEvent(st: State, o: StreamJudgeOpts, ev: Obj): LineVerdict {
  const name = str(ev.event);
  if (name === "result" && !isObj(ev.result)) return breach(st, "result_shape");
  const isError = name === "result" && isObj(ev.result) && ev.result.status !== "SUCCESS";
  if (isError && st.out.toolSteps === 0) return judgeResult(st, ev);
  if (!st.sawInit && name !== "init") return breach(st, "init");
  if (name === "init") return judgeInit(st, o, ev);
  if (name === "step_update") return judgeStep(st, o, ev);
  if (name === "result") return judgeResult(st, ev);
  return breach(st, `event:${name ?? "none"}`);
}

export function createStreamJudge(o: StreamJudgeOpts): StreamJudge {
  const st: State = {
    out: { answer: "", denied: [], manageTask: 0, toolSteps: 0, sawResult: false },
    sawInit: false, registry: new Set(), stepIds: new Set(), ended: false
  };
  return {
    onLine(line: string): LineVerdict {
      if (st.out.breach) return "kill";
      if (line.trim() === "") return "continue";
      if (st.ended) return breach(st, "after_result");
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { return breach(st, "unparseable"); }
      if (!isObj(ev)) return breach(st, "unparseable");
      recordConversation(st, ev);
      return judgeEvent(st, o, ev);
    },
    outcome: () => ({ ...st.out, denied: [...st.out.denied], ...(st.out.breach ? { breach: { ...st.out.breach } } : {}) })
  };
}
