import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { parseModelString } from "../../src/omp/model-string.js";
import { PlannerRpcError, PlannerSession, plannerArgs, type ExitInfo } from "../../src/omp/planner-session.js";

const FAKE = new URL("../fixtures/fake-omp.mjs", import.meta.url).pathname;
const sessions: PlannerSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.stop();
  delete process.env.FAKE_OMP_SCENARIO; delete process.env.FAKE_OMP_ARGV_LOG;
});

function make(scenario: object = {}, env: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const d = mkdtempSync(join(tmpdir(), "hps-"));
  writeFileSync(join(d, "sc.json"), JSON.stringify(scenario));
  process.env.FAKE_OMP_SCENARIO = join(d, "sc.json"); process.env.FAKE_OMP_ARGV_LOG = join(d, "argv.log");
  const cfg = resolveOmpConfig({ HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0",
    HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG", ...env });
  const s = new PlannerSession({ cfg, sessionDir: d, cwd: d, systemPromptFile: join(d, "sys.md"), extensions: ["/x/houge.js"],
    bridgeSock: join(d, "b.sock"), bridgeToken: "t", model: cfg.planner[0]!, configFile: join(d, "cfg.yml"), plannerProfile: join(d, "planner.sb"), ...extra });
  sessions.push(s);
  return { s, d };
}

const base = { sessionDir: "/s", cwd: "/w", systemPromptFile: "/p.md", bridgeSock: "/b", bridgeToken: "t", configFile: "/c.yml" };

describe("PlannerSession — one long-lived RPC child per chat (spec §4, §7)", () => {
  it("starts, opens the session dir, and reports whether it resumed", async () => {
    const { s } = make();
    expect(await s.start()).toMatchObject({ resumed: false, sessionId: "s1" });
  });

  it("keeps the gateway client token out of the child env (omp reads its profile file), and with no token file refuses to start omp_gateway_token_missing without spawning", async () => {
    const ok = make();
    await ok.s.start();
    expect(JSON.parse(readFileSync(join(ok.d, "argv.log"), "utf8").split("\n")[0]!).envKeys).not.toContain("HOUGE_OMP_GATEWAY_TOKEN"); // task 14: any same-user process reads another's env
    vi.stubEnv("HOUGE_OMP_ROOT", mkdtempSync(join(tmpdir(), "hps-empty-root-")));
    try {
      const bad = make();
      await expect(bad.s.start()).rejects.toMatchObject({ code: "omp_gateway_token_missing" });
      expect(existsSync(join(bad.d, "argv.log"))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it("new_session asks omp for a fresh transcript and reports whether omp cancelled it (memory A1 §6)", async () => {
    const { s, d } = make();
    await s.start();
    expect(await s.newSession()).toEqual({ cancelled: false });
    const cmds = readFileSync(join(d, "argv.log"), "utf8").trim().split("\n")
      .map((l) => (JSON.parse(l) as { cmd?: { type?: string } }).cmd?.type).filter((x): x is string => x !== undefined);
    expect(cmds).toEqual(["open_session", "new_session"]);
  });

  it("a cancelled new_session reads as cancelled; a refused one rejects with a fixed code", async () => {
    const a = make({ rpcNewSessionCancelled: true });
    await a.s.start();
    expect(await a.s.newSession()).toEqual({ cancelled: true });
    const b = make({ rpcNewSessionError: "no" });
    await b.s.start();
    await expect(b.s.newSession()).rejects.toMatchObject({ code: "command_failed:new_session" });
  });

  it("a new_session reply without a boolean `cancelled: false` is a failure, never a silent success", async () => {
    for (const data of [{}, { cancelled: "no" }, null]) {
      const { s } = make({ rpcNewSessionReply: data });
      await s.start();
      await expect(s.newSession()).rejects.toMatchObject({ code: "new_session_malformed" });
    }
  });

  it("gives the child TMPDIR=<workspace>/.tmp, created by the daemon — never os.tmpdir(), which the profiles deny (B13)", async () => {
    const { s, d } = make();
    await s.start();
    const first = JSON.parse(readFileSync(join(d, "argv.log"), "utf8").split("\n")[0] as string) as { tmpdir: string | null };
    expect(first.tmpdir).toBe(join(d, ".tmp"));
    expect(statSync(join(d, ".tmp")).isDirectory()).toBe(true);
  });

  it("never hands the planner child a daemon secret: its env is the allowlist, not process.env (ADR 0015, testing I-1)", async () => {
    process.env.HOUGE_TEST_CANARY_SECRET = "canary-planner";
    try {
      const { s, d } = make();
      await s.start();
      const first = JSON.parse(readFileSync(join(d, "argv.log"), "utf8").split("\n")[0] as string) as { envKeys: string[] };
      expect(first.envKeys).toContain("FAKE_OMP_SCENARIO"); // the passthrough reached it: the log really lists the child's env
      expect(first.envKeys).not.toContain("HOUGE_TEST_CANARY_SECRET");
    } finally { delete process.env.HOUGE_TEST_CANARY_SECRET; }
  });

  it("emits the turn's frames after prompt, ending with agent_end", async () => {
    const { s } = make();
    await s.start(); const types: string[] = []; s.onFrame((f) => types.push(f.type));
    await s.prompt("hi");
    await new Promise((r) => setTimeout(r, 200));
    expect(types).toEqual(expect.arrayContaining(["turn_start", "message_end", "agent_end"]));
  });

  it("never passes --no-ui/--no-session, loads exactly one extension entry, and always pins the profile and tool set", () => {
    const cfg = resolveOmpConfig({ HOUGE_OMP_BIN: "omp", HOUGE_OMP_SANDBOX: "1" });
    const { file, args } = plannerArgs({ ...base, cfg, extensions: ["/a/houge.js"], plannerProfile: "/planner.sb",
      model: parseModelString("anthropic/claude-opus-5-5:medium") });
    expect(file).toBe("/usr/bin/sandbox-exec"); // absolute: a planted sandbox-exec on PATH must never wrap the planner (A2)
    expect(args.slice(0, 3)).toEqual(["-f", "/planner.sb", "omp"]);
    expect(args).not.toContain("--no-ui");
    expect(args).not.toContain("--no-session"); // open_session needs persistence
    expect(args.filter((a) => a === "-e")).toHaveLength(1); // omp cache-busts each -e import
    expect(args).toEqual(expect.arrayContaining(["--profile", "houge", "--mode", "rpc", "--tools", "read,edit,write,todo", "--approval-mode", "yolo", "--thinking", "medium"]));
  });

  it("does not leak the bridge token or any daemon secret through argv", () => {
    const cfg = resolveOmpConfig({ HOUGE_OMP_BIN: "omp" });
    const { args } = plannerArgs({ ...base, cfg, extensions: [], bridgeToken: "SECRET-TOKEN", plannerProfile: "/p.sb",
      model: parseModelString("kimi-code/k3") });
    expect(args.join(" ")).not.toContain("SECRET-TOKEN");
  });

  it("setModel sends set_model then set_thinking_level, in that order — a fallback keeps the conversation", async () => {
    const { s, d } = make();
    await s.start(); await s.setModel(parseModelString("kimi-code/k3:low"));
    const cmds = readFileSync(join(d, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.cmd).map((x) => x.cmd.type);
    expect(cmds).toEqual(["open_session", "set_model", "set_thinking_level"]);
  });

  it("a refused set_model keeps omp's text as `detail` (≤ 200 chars) for the supervisor's classifier; `code` and `message` stay fixed", async () => {
    // spec §5: a pin omp answers `Model not found` is model_missing (walk on), anything else a failed pin — only the text tells them apart
    const { s } = make({ rpcSetModelError: "Model not found: anthropic/claude-sonnet-5-5" });
    await s.start();
    const err = await s.setModel(parseModelString("anthropic/claude-sonnet-5-5:low")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlannerRpcError);
    expect(err).toMatchObject({ code: "command_failed:set_model", message: "command_failed:set_model", detail: "Model not found: anthropic/claude-sonnet-5-5" });
    const long = make({ rpcSetModelError: "x".repeat(500) });
    await long.s.start();
    const capped = await long.s.setModel(parseModelString("kimi-code/k3")).catch((e: unknown) => e);
    expect((capped as PlannerRpcError).detail).toHaveLength(200);
  });

  // Spec §4.3: the probe child must run with no tools at all; the planner keeps read,edit,write.
  it("tools: none swaps --tools read,edit,write,todo for --no-tools", () => {
    const cfg = resolveOmpConfig({ HOUGE_OMP_BIN: "omp" });
    const opts = { ...base, cfg, extensions: [], plannerProfile: "/p.sb", model: parseModelString("kimi-code/k3") };
    const { args } = plannerArgs({ ...opts, tools: "none" });
    expect(args).toContain("--no-tools");
    expect(args).not.toContain("--tools");
    expect(plannerArgs(opts).args).toEqual(expect.arrayContaining(["--tools", "read,edit,write,todo"]));
  });

  // the probe's deliberate pin refusal must not put omp's text in the daemon log (spec §4.3)
  it("quietRpcErrors keeps a refused command's text out of the log; the rejection still carries it", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const quiet = make({ rpcSetModelError: "Model not found: x" }, {}, { quietRpcErrors: true });
      await quiet.s.start();
      const err = await quiet.s.setModel(parseModelString("kimi-code/k3")).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "command_failed:set_model", detail: "Model not found: x" });
      expect(spy).not.toHaveBeenCalled();
      const loud = make({ rpcSetModelError: "Model not found: x" });
      await loud.s.start();
      await loud.s.setModel(parseModelString("kimi-code/k3")).catch(() => undefined);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it("setThinkingLevel sends exactly one set_thinking_level command", async () => {
    const { s, d } = make();
    await s.start(); await s.setThinkingLevel("medium");
    const cmds = readFileSync(join(d, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.cmd).map((x) => x.cmd);
    expect(cmds.map((c) => c.type)).toEqual(["open_session", "set_thinking_level"]);
    expect(cmds[1]).toMatchObject({ type: "set_thinking_level", level: "medium" });
  });

  it("a model omp refuses at spawn rejects start() with the fixed code exited:model_missing; omp's stderr text is never exposed", async () => {
    const { s } = make({ rpcBadModelAtStart: ["anthropic/claude-opus-5-5"] });
    let exited: ExitInfo | undefined; s.onExit((i) => { exited = i; });
    const err = await s.start().then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(PlannerRpcError);
    expect((err as PlannerRpcError).code).toBe("exited:model_missing");
    const surfaced = `${(err as Error).message} ${(err as Error).stack ?? ""} ${JSON.stringify(err)}`;
    expect(surfaced).not.toMatch(/not found|list-models|claude-opus-5-5/);
    expect(exited).toMatchObject({ code: 1, stopped: false });
  });

  it("stderr that only mentions a model (not omp's exact `Model \"…\" not found` line) is exited:model_unconfirmed, never model_missing", async () => {
    const { s } = make({ rpcStderrAtStart: "fatal: unknown model registry entry, cannot continue\n" });
    await expect(s.start()).rejects.toMatchObject({ code: "exited:model_unconfirmed" });
  });

  it("an exit before ready with no stderr rejects start() with plain `exited`", async () => {
    const { s } = make({ "*": { exit: 1 } }, { HOUGE_OMP_BIN: "/usr/bin/false" });
    await expect(s.start()).rejects.toMatchObject({ code: "exited" });
  });

  it("rejects pending commands and fires onExit when the child dies mid-turn", async () => {
    const { s } = make({ "*": { rpcExitAfterPrompt: true } });
    await s.start(); let code: number | null | undefined; s.onExit((i) => { code = i.code; });
    await expect(s.prompt("hi")).rejects.toThrow(/exited/);
    await new Promise((r) => setTimeout(r, 300));
    expect(code).toBe(3);
  });

  it("stop() is idempotent and kills a hung child within 5 s", async () => {
    const { s } = make({ "*": { rpcHangAfterPrompt: true } });
    await s.start(); await s.prompt("hi");
    const t0 = Date.now(); await s.stop(); await s.stop();
    expect(Date.now() - t0).toBeLessThan(6_000);
  });

  it("reassembles a multibyte character split across stdout chunks (CJK traffic)", async () => {
    const { s } = make({ "*": { rpcSplitUtf8: true } });
    await s.start(); const texts: string[] = [];
    s.onFrame((f) => texts.push(JSON.stringify(f)));
    await s.prompt("hi");
    await new Promise((r) => setTimeout(r, 300));
    expect(texts.join("")).toContain("猴哥");
  });

  it("a command after the child exited rejects instead of crashing on EPIPE", async () => {
    const { s } = make({ "*": { rpcExitAfterPrompt: true } });
    await s.start(); await s.prompt("x").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    await expect(s.steer("late")).rejects.toThrow();
  });

  it("stop() on an already-dead child returns at once (no 5 s wait)", async () => {
    const { s } = make({ "*": { rpcExitAfterPrompt: true } });
    await s.start(); await s.prompt("x").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now(); await s.stop();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("a throwing onFrame callback does not stop later frames or other callbacks", async () => {
    const { s } = make();
    await s.start(); const types: string[] = [];
    s.onFrame(() => { throw new Error("boom"); });
    s.onFrame((f) => types.push(f.type));
    await s.prompt("hi");
    await new Promise((r) => setTimeout(r, 200));
    expect(types).toContain("agent_end");
  });

  it("kills the child and rejects waiters when a frame exceeds the buffer cap", async () => {
    const { s } = make({ "*": { rpcHuge: true } }, {}, { maxFrameBufferBytes: 50_000 });
    await s.start(); let info: { signal: string | null; stopped: boolean } | undefined;
    s.onExit((i) => { info = i; });
    const p = s.steer("x"); await p;
    await s.prompt("hi");
    await new Promise((r) => setTimeout(r, 300));
    expect(info).toMatchObject({ signal: "SIGKILL", stopped: false });
  });

  it("times out a command that gets no response, without killing the child", async () => {
    const { s } = make({ "*": { rpcNoReply: true } }, {}, { sendTimeoutMs: 150 });
    await s.start();
    await expect(s.prompt("hi")).rejects.toMatchObject({ name: "PlannerRpcError", code: "timeout:prompt" });
    expect(s.pid).toBeDefined();
    await expect(s.steer("still alive")).resolves.toBeUndefined();
  });

  it("onExit reports stopped=true only when stop() initiated it", async () => {
    const { s } = make(); await s.start(); let info: { stopped: boolean } | undefined;
    s.onExit((i) => { info = i; });
    await s.stop();
    expect(info?.stopped).toBe(true);
  });
});

describe("PlannerSession — the planner runs in its own process group (round 2, C's probe finding)", () => {
  const pgidOf = (pid: number) => Number(spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const helperPid = async (file: string) => { await vi.waitFor(() => { expect(existsSync(file)).toBe(true); }); return Number(readFileSync(file, "utf8")); };

  it("its pgid differs from the daemon's: Seatbelt's signal deny is per group, so a shared group could signal the daemon", async () => {
    const { s } = make();
    await s.start();
    expect(s.pid).toBeDefined();
    expect(pgidOf(s.pid as number)).toBe(s.pid); // its own group leader
    expect(pgidOf(s.pid as number)).not.toBe(pgidOf(process.pid));
  });

  it("stop() kills the whole group, bounded: a helper left in the group dies too (no orphans)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hps-grp-")); const file = join(dir, "helper.pid");
    const { s } = make({ rpcHelperPidFile: file });
    await s.start();
    const helper = await helperPid(file);
    expect(alive(helper)).toBe(true);
    const t0 = Date.now();
    await s.stop();
    expect(Date.now() - t0).toBeLessThan(7_000);
    await vi.waitFor(() => { expect(alive(helper)).toBe(false); });
  });

  it("a child that dies on its own takes its group's helpers with it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hps-grp-")); const file = join(dir, "helper.pid");
    const { s } = make({ rpcHelperPidFile: file, "*": { rpcExitAfterPrompt: true } });
    await s.start();
    const helper = await helperPid(file);
    await s.prompt("bye").catch(() => undefined);
    await vi.waitFor(() => { expect(alive(helper)).toBe(false); });
  });
});

describe("get_state (ladder 2b-i §5)", () => {
  it("returns todoPhases and the queue fields, validated", async () => {
    const { s } = make({ rpcGetState: { todoPhases: [{ name: "p", tasks: [{ content: "a", status: "pending" }] }], queuedMessageCount: 1, queuedMessages: { steering: ["x"], followUp: [], liveSteered: 0 } } });
    await s.start();
    expect(await s.getState()).toEqual({ todoPhases: [{ name: "p", tasks: [{ content: "a", status: "pending" }] }], queuedMessageCount: 1, queuedMessages: { steering: ["x"], followUp: [] } });
  });
  it("omp 18.12.3: the follow-up queue is read; liveSteered (a steer already in the stream) is not a queue entry", async () => {
    const { s } = make({ rpcGetState: { todoPhases: [], queuedMessageCount: 2, queuedMessages: { steering: [], followUp: ["later"], liveSteered: 1 } } });
    await s.start();
    expect(await s.getState()).toEqual({ todoPhases: [], queuedMessageCount: 2, queuedMessages: { steering: [], followUp: ["later"] } });
  });
  it("a reply without todoPhases[], a numeric queuedMessageCount or string-array queues rejects get_state_malformed", async () => {
    const q = { steering: [], followUp: [] };
    for (const data of [{}, { todoPhases: "x", queuedMessageCount: 0, queuedMessages: q }, { todoPhases: [], queuedMessageCount: "0", queuedMessages: q },
      { todoPhases: [], queuedMessageCount: 0 }, { todoPhases: [], queuedMessageCount: 0, queuedMessages: { steering: [] } },
      { todoPhases: [], queuedMessageCount: 0, queuedMessages: { steering: [1], followUp: [] } }, { todoPhases: [], queuedMessageCount: 0, queuedMessages: { steering: [], followUp: "x" } }]) {
      const { s } = make({ rpcGetState: data }); await s.start();
      await expect(s.getState()).rejects.toMatchObject({ code: "get_state_malformed" });
    }
  });
  it("is bounded at 1 s with the fixed code timeout:get_state", async () => {
    const { s } = make({ rpcGetStateDelayMs: 2_000 }); await s.start();
    const t0 = Date.now();
    await expect(s.getState()).rejects.toMatchObject({ code: "timeout:get_state" });
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
  it("the planner's tools are read, edit, write and todo", () => {
    expect(plannerArgs({ ...base, cfg: resolveOmpConfig({ HOUGE_OMP_SANDBOX: "0" }), extensions: [], model: parseModelString("anthropic/claude-opus-5-5"), plannerProfile: "/p" }).args).toContain("read,edit,write,todo");
  });
});
