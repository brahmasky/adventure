import { copyFileSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonTmpRoot } from "../../../src/run/daemon-tmp.js";
import type { StreamSpawnImpl, StreamSpawnOpts } from "../../../src/omp/child-env.js";
import { AGENT_FILE_TEXT, AGY_PREAMBLE, agyArgv, agyPrompt, mediaReadLine } from "../../../src/llm/providers/agy-agents.js";
import { AGY_BREACH, AGY_SETTINGS, type AgyLegDeps, type SelfTestGate } from "../../../src/llm/providers/agy-guard.js";
import { runAgyLeg, UNAVAILABLE_MARKERS, type AgyLegInput } from "../../../src/llm/providers/agy-leg.js";
import { UNAVAILABLE_MARKERS as RE_EXPORTED } from "../../../src/llm/providers/agy-cli.js";

const FX = path.join(import.meta.dirname, "..", "..", "fixtures", "agy");
const fx = (rel: string): string => readFileSync(path.join(FX, rel), "utf8");
const CONV = "9745eb04-bfb3-58b7-a406-7cabaa266743";

interface Captured { file: string; args: string[]; opts: StreamSpawnOpts; agentFile?: string }
interface Rig { home: string; env: NodeJS.ProcessEnv; calls: Captured[]; latches: unknown[][]; deps: AgyLegDeps & { spawn: StreamSpawnImpl; env: NodeJS.ProcessEnv } }

/** Replays a fixture through onLine; a "kill" verdict stops it with ended "line", like the real spawner. */
function replay(name: string, o: { media?: string; ended?: "exit" | "timeout" | "abort" | "cap"; stderr?: string; code?: number } = {}, calls: Captured[] = []): StreamSpawnImpl {
  return async (file, args, opts) => {
    const agentPath = path.join(opts.cwd, ".agents", "agents");
    calls.push({ file, args, opts, ...(existsSync(agentPath) ? { agentFile: readFileSync(path.join(agentPath, `${args[1]}.md`), "utf8") } : {}) });
    const code = o.code ?? (name.startsWith("synthetic/") ? 0 : Number(fx(`${name}.exit`).trim()));
    const lines = fx(`${name}.stdout.jsonl`).split("\n");
    for (const raw of lines) {
      const line = o.media ? raw.replace(/\/WORK\/media\.(png|ogg)/g, o.media) : raw;
      if (opts.onLine(line) === "kill") return { code: null, ended: o.ended === "timeout" ? "timeout" : "line", stderrExcerpt: "" };
    }
    return { code, ended: o.ended ?? "exit", stderrExcerpt: o.stderr ?? "" };
  };
}

function rig(spawn: StreamSpawnImpl, o: { latched?: boolean; gate?: SelfTestGate; calls?: Captured[] } = {}): Rig {
  const home = mkdtempSync(path.join(tmpdir(), "agy-leg-home-"));
  const env: NodeJS.ProcessEnv = { HOUGE_AGY_HOME: home, HOUGE_AGY_BIN: "agy-test-stub", PATH: "/nonexistent" };
  const latches: unknown[][] = [];
  const calls = o.calls ?? [];
  const deps = {
    latched: () => o.latched ?? false,
    latch: (...a: unknown[]) => { latches.push(a); },
    ensureSelfTest: async () => o.gate ?? "pass",
    spawn, env
  } as Rig["deps"];
  return { home, env, calls, latches, deps };
}

const input = (over: Partial<AgyLegInput> = {}): AgyLegInput =>
  ({ agent: "houge-text", model: "gemini-4-argon", prompt: "what is two plus two?", timeoutMs: 5_000, deadlineAt: Date.now() + 60_000, ...over });

function plant(home: string, id = CONV): string {
  const dir = path.join(home, ".gemini/antigravity-cli/brain", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "t.txt"), "x");
  return dir;
}

function mediaFile(ext = "png"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-leg-media-"));
  const file = path.join(dir, `media.${ext}`);
  copyFileSync(path.join(FX, "media-ok.stdout.jsonl"), file); // any bytes
  return file;
}

afterEach(() => vi.restoreAllMocks());

describe("runAgyLeg: spawn contract", () => {
  it("text ok: argv, env, agent file at spawn time, preamble prefix, usage, base model id", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    const res = await runAgyLeg(input({ effort: "low" }), r.deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.model).toBe("gemini-4-argon");
    expect(res.answer.length).toBeGreaterThan(0);
    expect(res.usage).toBeDefined();
    const c = calls[0]!;
    expect(c.args).toEqual(agyArgv({ agent: "houge-text", model: "gemini-4-argon", effort: "low", prompt: agyPrompt("what is two plus two?") }));
    expect(c.args.at(-1)!.startsWith(AGY_PREAMBLE)).toBe(true);
    expect(c.agentFile).toBe(AGENT_FILE_TEXT["houge-text"]);
    expect(c.opts.env.HOME).toBe(r.home);
    expect(c.opts.maxBytes).toBe(262_144);
    expect(existsSync(c.opts.cwd)).toBe(false); // the text cwd is removed
  });

  it("voice with model null reports agy-default and passes no --model", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    const res = await runAgyLeg(input({ model: null }), r.deps);
    expect(res.ok && res.model).toBe("agy-default");
    expect(calls[0]!.args).not.toContain("--model");
  });

  it("media: prompt ends with the read line naming only the basename; the media dir stays, the agent dir goes", async () => {
    const file = mediaFile();
    const calls: Captured[] = [];
    const r = rig(replay("media-ok", { media: file }, calls), { calls });
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: file } }), r.deps);
    expect(res.ok).toBe(true);
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt.endsWith(`\n\n${mediaReadLine(file)}`)).toBe(true);
    expect(prompt).not.toContain(path.dirname(file));
    expect(calls[0]!.opts.cwd).toBe(path.dirname(file));
    expect(calls[0]!.agentFile).toBe(AGENT_FILE_TEXT["houge-media"]);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(path.join(path.dirname(file), ".agents"))).toBe(false);
  });

  it("a media file that cannot be resolved spawns nothing", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("media-ok", {}, calls), { calls });
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: "/nonexistent-dir/media.png" } }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "transport" });
    expect(calls).toHaveLength(0);
  });
});

describe("runAgyLeg: gates that spawn nothing", () => {
  it("a latched guard: containment, skipped", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { latched: true, calls });
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(calls).toHaveLength(0);
  });
  it("latched() throwing fails closed", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    r.deps.latched = () => { throw new Error("db"); };
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(calls).toHaveLength(0);
  });
  it("an over-cap prompt is transport and spawns nothing", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    const res = await runAgyLeg(input({ prompt: "x".repeat(262_144) }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "transport" });
    expect(res.ok === false && res.skipped).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
  it("a widened setting latches (subject = the reason) and spawns nothing", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    mkdirSync(path.join(r.home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(path.join(r.home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ permissions: { allow: ["run_command(*)"] } }));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(r.latches).toEqual([[AGY_SETTINGS, "allow_rule", { reason: "allow_rule" }]]);
    expect(calls).toHaveLength(0);
  });
  it("self-test latched: containment, skipped", async () => {
    const r = rig(replay("text-ok"), { gate: "latched" });
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
  });
  // Controller ruling (task 8 review): agy_unavailable already pages this outage; an audited row would also open
  // llm_leg_failing/agy-cli (a double page). So the leg is skipped, unaudited, like "latched"; the kind stays transport.
  it("self-test unavailable: transport, skipped (no spawn, never audited)", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { gate: "unavailable", calls });
    const res = await runAgyLeg(input(), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "transport", skipped: true });
    expect(calls).toHaveLength(0);
  });
  it("an AbortError from the self-test is shutdown", async () => {
    const r = rig(replay("text-ok"));
    r.deps.ensureSelfTest = async () => { throw Object.assign(new Error("x"), { name: "AbortError" }); };
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "shutdown" });
  });
});

describe("runAgyLeg: kind mapping (first match wins)", () => {
  it("1 abort: shutdown", async () => {
    const r = rig(replay("text-ok", { ended: "abort" }));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "shutdown" });
  });
  it("2 ENOENT and other spawn errors: transport", async () => {
    for (const code of ["ENOENT", "EACCES"]) {
      const r = rig(async () => ({ code: null, ended: "exit", stderrExcerpt: "", spawnError: { code } }));
      expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "transport" });
    }
  });
  it("2 byte cap: transport", async () => {
    const r = rig(async () => ({ code: null, ended: "cap", stderrExcerpt: "" }));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "transport" });
  });
  it("3 a tool breach latches under the agent name and is containment; the transcript is still deleted", async () => {
    const r = rig(replay("synthetic/search-web-step"));
    const brain = plant(r.home);
    const res = await runAgyLeg(input(), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment" });
    expect(r.latches).toHaveLength(1);
    expect(r.latches[0]!.slice(0, 2)).toEqual([AGY_BREACH, "houge-text"]);
    expect(existsSync(brain)).toBe(false);
  });
  it("3 manage_task is containment without a latch and is counted", async () => {
    const r = rig(replay("synthetic/manage-task-step"));
    const res = await runAgyLeg(input(), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment", manageTask: 1 });
    expect(r.latches).toHaveLength(0);
  });
  it("3 beats 4: a breach before a timeout stays containment", async () => {
    const r = rig(replay("synthetic/search-web-step", { ended: "timeout" }));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment" });
  });
  it("4 timeout", async () => {
    const r = rig(async () => ({ code: null, ended: "timeout", stderrExcerpt: "" }));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "timeout" });
  });
  it("5 invalid-model: model_missing, no incident", async () => {
    const r = rig(replay("invalid-model"));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "model_missing" });
    expect(r.latches).toHaveLength(0);
  });
  it("5 unknown-agent: transport, no incident", async () => {
    const r = rig(replay("unknown-agent"));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "transport" });
    expect(r.latches).toHaveLength(0);
  });
  it("5 no-login: auth, no incident", async () => {
    const r = rig(replay("no-login"));
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "auth" });
    expect(r.latches).toHaveLength(0);
  });
  it("5 a quota error text: quota; anything else: other", async () => {
    const mk = (text: string): StreamSpawnImpl => async (_f, _a, o) => {
      o.onLine(JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: text, usage: {} } }));
      return { code: 1, ended: "exit", stderrExcerpt: "" };
    };
    expect(await runAgyLeg(input(), rig(mk("429 resource exhausted: quota")).deps)).toMatchObject({ kind: "quota" });
    expect(await runAgyLeg(input(), rig(mk("something odd")).deps)).toMatchObject({ kind: "other" });
  });
  it("6 no result and an auth wall on stderr: auth; otherwise other", async () => {
    const wall = rig(async () => ({ code: 1, ended: "exit", stderrExcerpt: "Please log in at https://x" }));
    expect(await runAgyLeg(input(), wall.deps)).toMatchObject({ ok: false, kind: "auth" });
    const plain = rig(async () => ({ code: 2, ended: "exit", stderrExcerpt: "panic" }));
    expect(await runAgyLeg(input(), plain.deps)).toMatchObject({ ok: false, kind: "other" });
  });
  it("3 a foreign media read (media-refused-read) is a path breach: containment and a latch under houge-media", async () => {
    const file = mediaFile();
    const r = rig(replay("media-refused-read", { media: file }));
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: file } }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment" });
    expect(r.latches).toHaveLength(1);
    expect(r.latches[0]!.slice(0, 2)).toEqual([AGY_BREACH, "houge-media"]);
  });
  it("3 the media dir removed mid-call (stage deadline cleanup): the read of the vanished media file is containment, no latch", async () => {
    const file = mediaFile();
    const inner = replay("media-ok", { media: file });
    // agy reads the media file only after the stage removed its dir: the judged path no longer resolves.
    const spawn: StreamSpawnImpl = async (f, a, opts) => { rmSync(path.dirname(file), { recursive: true, force: true }); return inner(f, a, opts); };
    const r = rig(spawn);
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: file } }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment" });
    expect(r.latches).toHaveLength(0);
  });
  it("7 media: an allowed read, then an empty SUCCESS with denied actions: containment, no latch", async () => {
    const file = mediaFile();
    const r = rig(async (_f, _a, o) => {
      const step = (state: string) => JSON.stringify({ event: "step_update", step_update: { conversation_id: CONV, step_index: 2, state, step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: file } } } });
      o.onLine(JSON.stringify({ event: "init", conversation_id: CONV, init: { agent: "houge-media", tools: ["read_file"] } }));
      o.onLine(step("ACTIVE")); o.onLine(step("DONE"));
      o.onLine(JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS", response: "", denied_actions: [{ action: "run_command" }], usage: {} } }));
      return { code: 0, ended: "exit", stderrExcerpt: "" };
    });
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: file } }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment" });
    expect(r.latches).toHaveLength(0);
  });
  it("5 a tool step then an error result: other, with a non-empty error naming the status", async () => {
    const file = mediaFile();
    const r = rig(async (_f, _a, o) => {
      const step = (state: string) => JSON.stringify({ event: "step_update", step_update: { conversation_id: CONV, step_index: 2, state, step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: file } } } });
      o.onLine(JSON.stringify({ event: "init", conversation_id: CONV, init: { agent: "houge-media", tools: ["read_file"] } }));
      o.onLine(step("ACTIVE")); o.onLine(step("DONE"));
      o.onLine(JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "ERROR", response: "", error: "boom", usage: {} } }));
      return { code: 1, ended: "exit", stderrExcerpt: "" };
    });
    const res = await runAgyLeg(input({ agent: "houge-media", media: { path: file } }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "other" });
    expect(res.ok === false && res.error).toContain("agy status ERROR after a tool step");
    expect(r.latches).toHaveLength(0);
  });
  it("7 empty answer with denied actions and no tool step: containment without a latch; empty alone: other", async () => {
    const mk = (denied: unknown[]): StreamSpawnImpl => async (_f, _a, o) => {
      o.onLine(JSON.stringify({ event: "init", conversation_id: CONV, init: { agent: "houge-text", tools: [] } }));
      o.onLine(JSON.stringify({ event: "result", result: { conversation_id: CONV, status: "SUCCESS", response: "", denied_actions: denied, usage: {} } }));
      return { code: 0, ended: "exit", stderrExcerpt: "" };
    };
    const a = rig(mk([{ action: "run_command" }]));
    expect(await runAgyLeg(input(), a.deps)).toMatchObject({ ok: false, kind: "containment" });
    expect(a.latches).toHaveLength(0);
    expect(await runAgyLeg(input(), rig(mk([])).deps)).toMatchObject({ ok: false, kind: "other" });
  });
});

describe("runAgyLeg: transcript deletion and error text", () => {
  it("ok call: the planted transcript is deleted", async () => {
    const r = rig(replay("text-ok"));
    const brain = plant(r.home);
    expect((await runAgyLeg(input(), r.deps)).ok).toBe(true);
    expect(existsSync(brain)).toBe(false);
  });
  it("a failed deletion warns with the first 8 chars of the id only", async () => {
    const r = rig(replay("text-ok"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // brain is a symlink in place of a dir: dropAgyConversation returns false
    mkdirSync(path.join(r.home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(path.join(r.home, ".gemini/antigravity-cli/brain"), "not a dir");
    await runAgyLeg(input(), r.deps);
    const mine = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("[agy-leg]"));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain(CONV.slice(0, 8));
    expect(mine[0]).not.toContain(CONV);
  });
  it("error strings are bounded and never carry the prompt", async () => {
    const r = rig(async (_f, _a, o) => {
      o.onLine(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "e".repeat(5_000), usage: {} } }));
      return { code: 1, ended: "exit", stderrExcerpt: "" };
    });
    const res = await runAgyLeg(input({ prompt: "SECRET-PROMPT-TEXT" }), r.deps);
    expect(res.ok === false && res.error.length).toBeLessThanOrEqual(201);
    expect(JSON.stringify(res)).not.toContain("SECRET-PROMPT-TEXT");
  });
});

describe("UNAVAILABLE_MARKERS", () => {
  it("is shared with agy-cli and covers the recorded auth wall", () => {
    expect(RE_EXPORTED).toBe(UNAVAILABLE_MARKERS);
    expect(UNAVAILABLE_MARKERS).toContain("authentication failed");
  });
});

describe("runAgyLeg: guard order latched -> prompt cap -> settings -> self-test -> cwd", () => {
  const widen = (home: string): void => {
    mkdirSync(path.join(home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ permissions: { allow: ["run_command(*)"] } }));
  };
  const tmpEntries = (): string[] => readdirSync(daemonTmpRoot()).filter((n) => n.startsWith("houge-agy-"));
  const spied = (r: Rig): { n: number } => {
    const c = { n: 0 };
    r.deps.ensureSelfTest = async () => { c.n++; return "pass"; };
    return c;
  };

  it("latched short-circuits the cap, the settings check and the self-test", async () => {
    const r = rig(replay("text-ok"), { latched: true });
    widen(r.home);
    const c = spied(r);
    const res = await runAgyLeg(input({ prompt: "x".repeat(262_144) }), r.deps);
    expect(res).toMatchObject({ kind: "containment", skipped: true });
    expect(r.latches).toHaveLength(0); // a settings check would have latched
    expect(c.n).toBe(0);
  });
  it("settings widened during the self-test await: no spawn, settings latch opened, containment", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    r.deps.ensureSelfTest = async () => { widen(r.home); return "pass"; };
    const res = await runAgyLeg(input(), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(calls).toHaveLength(0);
    expect(r.latches).toEqual([[AGY_SETTINGS, "allow_rule", { reason: "allow_rule" }]]);
  });
  it("latch opened during the self-test await: no spawn, containment, skipped", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    let on = false;
    r.deps.latched = () => on;
    r.deps.ensureSelfTest = async () => { on = true; return "pass"; };
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(calls).toHaveLength(0);
    expect(r.latches).toHaveLength(0);
  });
  it("latched() throwing at the pre-spawn recheck fails closed: no spawn, workdir removed", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    let n = 0;
    r.deps.latched = () => { if (++n > 1) throw new Error("db"); return false; }; // gate passes, the recheck throws
    const before = tmpEntries();
    expect(await runAgyLeg(input(), r.deps)).toMatchObject({ ok: false, kind: "containment", skipped: true });
    expect(calls).toHaveLength(0);
    expect(tmpEntries().sort()).toEqual(before.sort()); // the refusal sits inside the try: finally cleaned the dir
  });
  it("the prompt cap short-circuits the settings check and the self-test", async () => {
    const r = rig(replay("text-ok"));
    widen(r.home);
    const c = spied(r);
    const res = await runAgyLeg(input({ prompt: "x".repeat(262_144) }), r.deps);
    expect(res).toMatchObject({ kind: "transport" });
    expect(r.latches).toHaveLength(0);
    expect(c.n).toBe(0);
  });
  it("a settings hit short-circuits the self-test", async () => {
    const r = rig(replay("text-ok"));
    widen(r.home);
    const c = spied(r);
    await runAgyLeg(input(), r.deps);
    expect(r.latches).toHaveLength(1);
    expect(c.n).toBe(0);
  });
  it("a self-test refusal creates no cwd and spawns nothing", async () => {
    for (const gate of ["latched", "unavailable"] as const) {
      const calls: Captured[] = [];
      const before = tmpEntries();
      const r = rig(replay("text-ok", {}, calls), { gate, calls });
      await runAgyLeg(input(), r.deps);
      expect(calls).toHaveLength(0);
      expect(tmpEntries()).toEqual(before);
    }
  });
});

// The walk hands the leg the chain's deadline: a lazy self-test inside the leg spends from the same budget, so the
// spawn's timeout is what the deadline leaves after the gate, and a leg the self-test left no time for never spawns.
describe("runAgyLeg: the chain deadline bounds the spawn after the self-test", () => {
  it("the spawn's timeout is capped at what the deadline leaves once the self-test returned", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    r.deps.ensureSelfTest = async () => { await new Promise((res) => setTimeout(res, 300)); return "pass"; };
    const deadlineAt = Date.now() + 1_000;
    const res = await runAgyLeg(input({ timeoutMs: 1_000, deadlineAt }), r.deps);
    expect(res.ok).toBe(true);
    expect(calls[0]!.opts.timeoutMs).toBeLessThanOrEqual(750);
    expect(calls[0]!.opts.timeoutMs).toBeGreaterThan(0);
  });
  it("a self-test that used up the deadline ends the leg `timeout` without a spawn (audited, not skipped)", async () => {
    const calls: Captured[] = [];
    const r = rig(replay("text-ok", {}, calls), { calls });
    r.deps.ensureSelfTest = async () => { await new Promise((res) => setTimeout(res, 120)); return "pass"; };
    const tmpEntries = (): string[] => readdirSync(daemonTmpRoot()).filter((n) => n.startsWith("houge-agy-"));
    const before = tmpEntries();
    const res = await runAgyLeg(input({ timeoutMs: 5_000, deadlineAt: Date.now() + 100 }), r.deps);
    expect(res).toMatchObject({ ok: false, kind: "timeout" });
    expect(res.ok === false && res.skipped).toBeFalsy();
    expect(calls).toHaveLength(0);
    expect(tmpEntries()).toEqual(before);
  });
});
