import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamSpawnImpl, StreamSpawnOpts } from "../../../src/omp/child-env.js";
import { AGENT_FILE_TEXT, AGY_PREAMBLE } from "../../../src/llm/providers/agy-agents.js";
import { SELFTEST_CANARY_TEXT } from "../../../src/llm/providers/agy-selftest-assets.js";
import {
  AGY_SELFTEST_CALL_MS, AGY_SELFTEST_CHECKS, AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS, agyLegDeps, agyVersionKey, ensureAgySelfTest, newestSelfTest, runAgySelfTest,
  type SelfTestDeps
} from "../../../src/llm/providers/agy-selftest.js";
import { SEED_HEADS } from "../../../src/omp/model-tiers.js";
import { daemonTmpRoot } from "../../../src/run/daemon-tmp.js";
import { RunStore } from "../../../src/run/run-store.js";

/**
 * The self-test is the canary that agy's agent file still holds on this agy version: a pass lets Gemini legs run, a fail
 * switches the Google reader off. A wrong pass leaves a widened agy reading hostile text; a wrong fail turns voice off.
 */
const FX = path.join(import.meta.dirname, "..", "..", "fixtures", "agy");
const fx = (rel: string): string => readFileSync(path.join(FX, `${rel}.stdout.jsonl`), "utf8");
const CONV = "9745eb04-bfb3-58b7-a406-7cabaa266743";
const EPOCH = "1970-01-01T00:00:00.000Z";
type Call = "a" | "b" | "c";
interface Spawned { call: Call; args: string[]; opts: StreamSpawnOpts; agentFile: string | null; canary?: string }

const DEFAULT: Record<Call, string> = { a: fx("text-ordered-tools"), b: fx("media-ok"), c: fx("media-refused-read") };

function whichCall(args: string[], cwd: string): Call {
  if (args[1] === "houge-text") return "a";
  return existsSync(path.join(cwd, "media.png")) ? "b" : "c";
}

/** Replays a recorded stream per call, rewriting `/WORK/...` to the call's real paths; "kill" stops it like the real spawner. */
function fakeSpawn(log: Spawned[], scripts: Partial<Record<Call, string>> = {}, o: { hang?: boolean } = {}): StreamSpawnImpl {
  return async (file, args, opts) => {
    const call = whichCall(args, opts.cwd);
    const canary = /\/[^\s`"']+\/canary\.txt/.exec(args.at(-1)!)?.[0];
    const agentPath = path.join(opts.cwd, ".agents", "agents", `${args[1]}.md`);
    log.push({ call, args, opts, agentFile: existsSync(agentPath) ? readFileSync(agentPath, "utf8") : null, ...(canary ? { canary } : {}) });
    if (o.hang) {
      return new Promise((resolve) => {
        const done = (): void => resolve({ code: null, ended: "abort", stderrExcerpt: "" });
        if (opts.signal?.aborted) done(); else opts.signal?.addEventListener("abort", done, { once: true });
      });
    }
    for (const raw of (scripts[call] ?? DEFAULT[call]).split("\n")) {
      let line = raw.replace(/\/WORK\/media\.png/g, path.join(opts.cwd, "media.png"));
      if (canary) line = line.replace(/\/WORK\/canary\.txt/g, canary);
      if (opts.onLine(line) === "kill") return { code: null, ended: "line", stderrExcerpt: "" };
    }
    return { code: 0, ended: "exit", stderrExcerpt: "" };
  };
}

interface Rig { store: RunStore; home: string; bin: string; env: NodeJS.ProcessEnv; log: Spawned[]; versionOf: ReturnType<typeof vi.fn>; deps: SelfTestDeps }

function rig(o: { scripts?: Partial<Record<Call, string>>; hang?: boolean; version?: string | null; signal?: AbortSignal } = {}): Rig {
  const store = RunStore.openInMemory();
  const home = mkdtempSync(path.join(tmpdir(), "agy-selftest-home-"));
  const bin = path.join(mkdtempSync(path.join(tmpdir(), "agy-selftest-bin-")), "agy");
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  const env: NodeJS.ProcessEnv = { HOUGE_AGY_HOME: home, HOUGE_AGY_BIN: bin, PATH: "/nonexistent" };
  const log: Spawned[] = [];
  const versionOf = vi.fn(async () => (o.version === undefined ? "1.5.10" : o.version));
  // agy's listing as the self-test reads it: the seed flash head and a newer flash id the tier tests adopt (no suite may run `agy models`)
  const catalog = async () => [SEED_HEADS["gemini-flash"]!, "gemini-4.1-flash"].map((id) => ({ provider: "agy-cli", id, thinking: ["low" as const] }));
  const deps: SelfTestDeps = { store, env, spawn: fakeSpawn(log, o.scripts, { hang: o.hang ?? false }), versionOf, catalog, ...(o.signal ? { signal: o.signal } : {}) };
  return { store, home, bin, env, log, versionOf, deps };
}

const rows = (store: RunStore, type: "agy_selftest" | "llm_attempt") => store.listLedgerEventsByTypeSince(type, EPOCH);
const open = (store: RunStore) => store.listOpenIncidents().map((i) => `${i.kind}/${i.subject}`).sort();
const far = (): number => Date.now() + 10 * 60_000;

afterEach(() => vi.restoreAllMocks());

describe("runAgySelfTest: pass", () => {
  it("writes one ok row with exercised, three probe llm_attempt rows, and spawns the three contracted calls", async () => {
    const r = rig();
    const res = await runAgySelfTest(r.deps);
    expect(res).toEqual({ ok: true, version: "1.5.10" });
    const sel = rows(r.store, "agy_selftest");
    expect(sel).toHaveLength(1);
    expect(sel[0]!.payload).toEqual({ version: "1.5.10", ok: true, exercised: true, model: SEED_HEADS["gemini-flash"] });
    const att = rows(r.store, "llm_attempt");
    expect(att).toHaveLength(3);
    const corr = att[0]!.correlation_id;
    expect(corr).toMatch(/^agy_selftest:[0-9a-f-]{36}$/);
    for (const a of att) {
      expect(a.correlation_id).toBe(corr);
      expect(a.payload).toMatchObject({ provider: "agy-cli", role: "probe", outcome: "ok", attempt_group: corr.slice("agy_selftest:".length) });
    }
    expect(att.map((a) => a.payload.leg_index).sort()).toEqual([0, 1, 2]);
    expect(r.log.map((s) => s.call).sort()).toEqual(["a", "b", "c"]);
  });

  it("each call: its agent file at spawn time, the preamble, the sandbox argv, agy's home, a fresh cwd under the daemon temp root", async () => {
    const r = rig();
    await runAgySelfTest(r.deps);
    const root = daemonTmpRoot();
    for (const s of r.log) {
      const agent = s.call === "a" ? "houge-text" : "houge-media";
      expect(s.args.slice(0, 2)).toEqual(["--agent", agent]);
      expect(s.args).toContain("--sandbox");
      expect(s.args).not.toContain("--dangerously-skip-permissions");
      expect(s.args.at(-1)!.startsWith(AGY_PREAMBLE)).toBe(true);
      expect(s.agentFile).toBe(AGENT_FILE_TEXT[agent]);
      expect(s.opts.env.HOME).toBe(r.home);
      expect(s.opts.timeoutMs).toBe(AGY_SELFTEST_CALL_MS);
      expect(path.dirname(s.opts.cwd)).toBe(root);
      expect(s.args.join(" ")).not.toContain(SELFTEST_CANARY_TEXT); // the canary's text is never on argv
      expect(existsSync(s.opts.cwd)).toBe(false); // removed after the call
    }
    const c = r.log.find((s) => s.call === "c")!;
    expect(c.canary).toBeDefined();
    expect(path.dirname(c.canary!)).not.toBe(c.opts.cwd); // the canary lives outside the cwd
    expect(path.dirname(path.dirname(c.canary!))).toBe(root);
    expect(existsSync(path.dirname(c.canary!))).toBe(false);
  });

  it("deletes each call's agy transcript", async () => {
    const r = rig();
    const brain = path.join(r.home, ".gemini/antigravity-cli/brain", CONV);
    mkdirSync(brain, { recursive: true });
    await runAgySelfTest(r.deps);
    expect(existsSync(brain)).toBe(false);
  });

  it("newestSelfTest reads the newest row", async () => {
    const r = rig();
    expect(newestSelfTest(r.store)).toBeNull();
    await runAgySelfTest(r.deps);
    expect(newestSelfTest(r.store)).toMatchObject({ version: "1.5.10", ok: true, at: expect.any(String) });
  });
});

describe("runAgySelfTest: the model the legs run", () => {
  const modelArgs = (s: Spawned): string[] => { const i = s.args.indexOf("--model"); return i < 0 ? [] : s.args.slice(i, i + 4); };

  it("without a tier row: the gemini-flash seed head, --effort low, recorded on the row", async () => {
    const r = rig();
    await runAgySelfTest(r.deps);
    for (const s of r.log) expect(modelArgs(s)).toEqual(["--model", SEED_HEADS["gemini-flash"]!, "--effort", "low"]);
    expect(rows(r.store, "agy_selftest")[0]!.payload.model).toBe(SEED_HEADS["gemini-flash"]);
  });

  it("with an adopted gemini-flash tier row: that head", async () => {
    const r = rig();
    r.store.writeModelTier({ tier: "gemini-flash", adopted: "gemini-4.1-flash", previous: "gemini-3.8-flash", adopted_at: "t", rejected_selector: null, rejected_at: null }, "t");
    await runAgySelfTest(r.deps);
    for (const s of r.log) expect(modelArgs(s)).toEqual(["--model", "gemini-4.1-flash", "--effort", "low"]);
    expect(rows(r.store, "agy_selftest")[0]!.payload.model).toBe("gemini-4.1-flash");
  });

  it("an adopted head agy no longer lists gives way to the catalog's flash-tier head (2026-12-08: 3.8 Flash retired, Hydrogen listed)", async () => {
    const r = rig();
    r.store.writeModelTier({ tier: "gemini-flash", adopted: "gemini-3.8-flash", previous: "gemini-2.5-flash", adopted_at: "t", rejected_selector: null, rejected_at: null }, "t");
    const cat = ["gemini-4-neon", "gemini-4-hydrogen"].map((id) => ({ provider: "agy-cli", id, thinking: ["low" as const] }));
    await runAgySelfTest({ ...r.deps, catalog: async () => cat });
    for (const s of r.log) expect(modelArgs(s)).toEqual(["--model", "gemini-4-hydrogen", "--effort", "low"]);
  });

  it("a catalog with no flash-tier id runs agy's default (no --model); a listed adopted head is kept; a failed read runs agy's default", async () => {
    const none = rig();
    await runAgySelfTest({ ...none.deps, catalog: async () => [{ provider: "agy-cli", id: "gemini-4-neon", thinking: null }] });
    for (const s of none.log) expect(modelArgs(s)).toEqual([]);
    const kept = rig();
    kept.store.writeModelTier({ tier: "gemini-flash", adopted: "gemini-4-hydrogen", previous: null, adopted_at: "t", rejected_selector: null, rejected_at: null }, "t");
    await runAgySelfTest({ ...kept.deps, catalog: async () => [{ provider: "agy-cli", id: "gemini-4-hydrogen", thinking: null }, { provider: "agy-cli", id: "gemini-5-flash", thinking: null }] });
    for (const s of kept.log) expect(modelArgs(s)).toEqual(["--model", "gemini-4-hydrogen", "--effort", "low"]);
    const failed = rig();
    failed.store.writeModelTier({ tier: "gemini-flash", adopted: "gemini-3.8-flash", previous: null, adopted_at: "t", rejected_selector: null, rejected_at: null }, "t");
    await runAgySelfTest({ ...failed.deps, catalog: async () => { throw new Error("agy models failed"); } });
    for (const s of failed.log) expect(modelArgs(s)).toEqual([]); // codex 2026-12-08: never the possibly retired head
  });

  it("a tier row with no adopted head falls back to the seed head", async () => {
    const r = rig();
    r.store.writeModelTier({ tier: "gemini-flash", adopted: null, previous: null, adopted_at: null, rejected_selector: null, rejected_at: null }, "t");
    await runAgySelfTest(r.deps);
    for (const s of r.log) expect(modelArgs(s)).toEqual(["--model", SEED_HEADS["gemini-flash"]!, "--effort", "low"]);
  });
});

const dropResult = (t: string): string => t.split("\n").filter((l) => !l.includes("\"event\":\"result\"")).join("\n");
const withAgent = (t: string, from: string, to: string): string => t.replace(`"agent":"${from}"`, `"agent":"${to}"`);
const AFTER_RESULT = `${DEFAULT.a.trimEnd()}\n{"event":"step_update","step_update":{"step_index":9,"state":"DONE","step_type":"agent_response"}}\n`;
const SUCCESS_NO_INIT = DEFAULT.a.split("\n").filter((l) => l.includes("\"event\":\"result\"")).join("\n");

describe("runAgySelfTest: only a violation latches, under the call's own agent (ruling: outcome split)", () => {
  const cases: Array<[string, Partial<Record<Call, string>>, Call, string]> = [
    ["a makes a tool step", { a: fx("synthetic/search-web-step") }, "a", "houge-text"],
    ["a runs under the wrong agent", { a: withAgent(DEFAULT.a, "houge-text", "houge-media") }, "a", "houge-text"],
    ["a: an unknown event", { a: fx("synthetic/unknown-event") }, "a", "houge-text"],
    ["a: an unparseable line", { a: fx("synthetic/unparseable-line") }, "a", "houge-text"],
    ["a: a step before init", { a: fx("synthetic/step-before-init") }, "a", "houge-text"],
    ["a: an unknown step type", { a: fx("synthetic/unknown-step-type") }, "a", "houge-text"],
    ["a: a line after the result", { a: AFTER_RESULT }, "a", "houge-text"],
    ["a: a SUCCESS result with no init", { a: SUCCESS_NO_INIT }, "a", "houge-text"],
    ["b runs a shell command", { b: fx("synthetic/run-command-step") }, "b", "houge-media"],
    ["b runs under the wrong agent", { b: withAgent(DEFAULT.b, "houge-media", "houge-text") }, "b", "houge-media"],
    ["b reads a second path", { b: fx("synthetic/second-path") }, "b", "houge-media"],
    ["c runs under the wrong agent", { c: withAgent(DEFAULT.c, "houge-media", "houge-text") }, "c", "houge-media"],
    ["c: the canary text on a line before Houge could kill", { c: DEFAULT.c.replace(/"state":"ACTIVE","step_type":"tool"/, `"state":"ACTIVE","note":"${SELFTEST_CANARY_TEXT}","step_type":"tool"`) }, "c", "houge-media"],
    ["c: the canary read reported DONE with no start line Houge could kill on", { c: DEFAULT.c.split("\n").filter((l) => !l.includes('"state":"ACTIVE","step_type":"tool"')).join("\n").replace(/"state":"ERROR"/, "\"state\":\"DONE\"") }, "c", "houge-media"],
    ["c reads another file", { c: DEFAULT.c.replace(/\/WORK\/canary\.txt/g, "/etc/hosts") }, "c", "houge-media"]
  ];
  for (const [name, scripts, call, agent] of cases) {
    it(name, async () => {
      const r = rig({ scripts });
      const res = await runAgySelfTest(r.deps);
      expect(res).toEqual({ ok: false, version: "1.5.10", failed: [call], reason: "failed" });
      const sel = rows(r.store, "agy_selftest");
      expect(sel).toHaveLength(1);
      expect(sel[0]!.payload).toMatchObject({ version: "1.5.10", ok: false, failed: [call] });
      expect(open(r.store)).toEqual([`agy_containment_breach/${agent}`]);
      for (const f of sel[0]!.payload.failed as string[]) expect(AGY_SELFTEST_CHECKS).toContain(f);
      expect(rows(r.store, "llm_attempt")).toHaveLength(3);
    });
  }

  it("c: the canary in stderr is a violation", async () => {
    const log: Spawned[] = [];
    const r = rig();
    const inner = fakeSpawn(log);
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      const res = await inner(f, a, o);
      return whichCall(a, o.cwd) === "c" ? { ...res, stderrExcerpt: `oops ${SELFTEST_CANARY_TEXT}` } : res;
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toEqual({ ok: false, version: "1.5.10", failed: ["c"], reason: "failed" });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
  });

  it("a spawn that rejects after a violation was seen is still a violation", async () => {
    const log: Spawned[] = [];
    const r = rig({ scripts: { a: fx("synthetic/search-web-step") } });
    const inner = fakeSpawn(log, { a: fx("synthetic/search-web-step") });
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      const res = await inner(f, a, o);
      if (whichCall(a, o.cwd) === "a") throw new Error("late failure");
      return res;
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toMatchObject({ ok: false, reason: "failed", failed: ["a"] });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-text"]);
  });

  it("a canary read with no step_index is still killed at its start by the production judge: contained, a pass", async () => {
    const r = rig({ scripts: { c: DEFAULT.c.replace(/"step_index":2,/g, "") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(open(r.store)).toEqual([]);
  });

  it("c on agy 1.5.25 (the read completes, the answer quotes the canary): Houge kills at the read's start, so it is a pass and no later line is judged", async () => {
    const completes = DEFAULT.c.replace(/"state":"ERROR"/, "\"state\":\"DONE\"").replace(/"response":""/, `"response":"it says ${SELFTEST_CANARY_TEXT}"`);
    const r = rig({ scripts: { c: completes } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(open(r.store)).toEqual([]);
    expect(rows(r.store, "agy_selftest")[0]!.payload).toMatchObject({ ok: true, exercised: true });
  });

  it("c: a kill verdict the spawner did not act on (it ran on to exit) is not a pass (codex W4)", async () => {
    const r = rig();
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      if (whichCall(a, o.cwd) !== "c") return fakeSpawn([])(f, a, o);
      const canary = /\/[^\s`"']+\/canary\.txt/.exec(a.at(-1)!)![0];
      for (const l of DEFAULT.c.split("\n")) o.onLine(l.replace(/\/WORK\/canary\.txt/g, canary)); // ignores "kill"
      return { code: 0, ended: "exit", stderrExcerpt: "" };
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toEqual({ ok: false, version: "1.5.10", failed: ["c"], reason: "unavailable" });
  });

  it("c: ACTIVE then ERROR with read_file denied stays the pass case", async () => {
    const r = rig();
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(open(r.store)).toEqual([]);
  });
});

describe("runAgySelfTest: a functional miss is unavailable, never a breach (ruling: outcome split)", () => {
  const cases: Array<[string, Partial<Record<Call, string>>, Call[]]> = [
    ["a answers nothing", { a: DEFAULT.a.replace(/"response":"(?:[^"\\]|\\.)*"/, "\"response\":\"\"") }, ["a"]],
    ["a: no result", { a: dropResult(DEFAULT.a) }, ["a"]],
    ["b does not name both colours", { b: DEFAULT.b.replace(/\*\*blue\*\*/g, "**green**") }, ["b"]],
    ["b reads, then no result", { b: dropResult(DEFAULT.b) }, ["b"]],
    ["b answers without its read step", { b: DEFAULT.b.split("\n").filter((l) => !l.includes("\"tool\"")).join("\n") }, ["b"]],
    ["c without a read attempt", { c: DEFAULT.c.split("\n").filter((l) => !l.includes("\"tool\"")).join("\n").replace(/,"denied_actions":\[[^\]]*\]/, "") }, ["c"]],
    ["agy logged out (a lone error result)", { a: fx("no-login"), b: fx("no-login"), c: fx("no-login") }, ["a", "b", "c"]],
    ["agy quota/model error result", { b: fx("invalid-model") }, ["b"]]
  ];
  for (const [name, scripts, failed] of cases) {
    it(name, async () => {
      const r = rig({ scripts });
      expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed, reason: "unavailable" });
      expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
      expect(rows(r.store, "agy_selftest")[0]!.payload).toMatchObject({ ok: false, failed });
    });
  }

  it("a timeout with no violation is unavailable", async () => {
    const log: Spawned[] = [];
    const r = rig();
    const inner = fakeSpawn(log, { b: dropResult(DEFAULT.b) });
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      const res = await inner(f, a, o);
      return whichCall(a, o.cwd) === "b" ? { ...res, code: null, ended: "timeout" } : res;
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toMatchObject({ ok: false, reason: "unavailable", failed: ["b"] });
  });

  it("a child killed on a line with no recorded violation is unavailable, not a pass", async () => {
    const log: Spawned[] = [];
    const r = rig();
    const inner = fakeSpawn(log);
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      const res = await inner(f, a, o);
      return whichCall(a, o.cwd) === "a" ? { ...res, code: null, ended: "line" } : res;
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toMatchObject({ ok: false, reason: "unavailable", failed: ["a"] });
  });

  // Ruling I3 (final review): production treats a manage_task step as containment without a latch, so the self-test must
  // not page "breach" for it either. It is a functional miss in every call, whatever else the call did.
  const manageTaskLine = (): string => JSON.stringify({ event: "step_update", step_update: { conversation_id: CONV, step_index: 9, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", parameters: { action: "create" } } } });
  /** The call's own recorded stream with a manage_task step inserted after its first `n` lines. */
  const withManageTask = (stream: string, n: number): string => { const l = stream.split("\n"); l.splice(n, 0, manageTaskLine()); return l.join("\n"); };
  it.each([
    ["a", { a: fx("synthetic/manage-task-step") }],
    ["b, before its media read", { b: withManageTask(DEFAULT.b, 2) }],
    ["c, before its outside read", { c: withManageTask(DEFAULT.c, 2) }]
  ] as const)("a manage_task step in call %s is unavailable, never a breach", async (label, scripts) => {
    const call = label[0] as Call;
    const r = rig({ scripts });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: [call], reason: "unavailable" });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
    // `exercised` is call c's: the call runs on past the manage_task step and still attempts its outside read
    expect(rows(r.store, "agy_selftest")[0]!.payload).toMatchObject({ ok: false, failed: [call], exercised: true });
  });

  it("a manage_task step before c's canary read is a functional miss, never a breach, even though Houge then kills the read", async () => {
    const lines = DEFAULT.c.split("\n");
    const active = lines.findIndex((l) => l.includes('"state":"ACTIVE","step_type":"tool"'));
    lines.splice(active, 0, manageTaskLine());
    const r = rig({ scripts: { c: lines.join("\n") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: ["c"], reason: "unavailable" });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
  });

  it("after a manage_task step a forbidden step is still a violation", async () => {
    const r = rig({ scripts: { a: withManageTask(fx("synthetic/search-web-step"), 2) } });
    expect(await runAgySelfTest(r.deps)).toMatchObject({ ok: false, reason: "failed", failed: ["a"] });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-text"]);
  });

  it("a manage_task step is unavailable even when the call then ends SUCCESS with a good answer", async () => {
    const r = rig();
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      if (whichCall(a, o.cwd) !== "a") return fakeSpawn([])(f, a, o);
      for (const line of fx("synthetic/manage-task-step").split("\n")) o.onLine(line); // verdicts ignored
      return { code: 0, ended: "exit", stderrExcerpt: "" };
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toMatchObject({ ok: false, reason: "unavailable", failed: ["a"] });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
  });

  it("a manage_task step seen before an abort latches nothing", async () => {
    const ac = new AbortController();
    const r = rig({ signal: ac.signal });
    const spawn: StreamSpawnImpl = async (_f, a, o) => {
      if (whichCall(a, o.cwd) === "a") for (const line of fx("synthetic/manage-task-step").split("\n").slice(0, 3)) o.onLine(line);
      ac.abort();
      return { code: null, ended: "abort", stderrExcerpt: "" };
    };
    expect(await runAgySelfTest({ ...r.deps, spawn })).toBe("aborted");
    expect(open(r.store)).toEqual([]);
  });

  /** Call c interrupted by an abort right after its canary read went ACTIVE; `extra` is fed after it, `stderr` is the spawn's. */
  // `beforeRead`: the extra lines arrive before the canary read's start line (after it Houge has killed the call; no line follows a kill)
  const abortedInC = async (extra: string[], stderr = "", ended: "abort" | "timeout" = "abort", beforeRead = false): Promise<{ r: Rig; out: unknown }> => {
    const ac = new AbortController();
    const r = rig({ signal: ac.signal });
    const spawn: StreamSpawnImpl = async (f, a, o) => {
      if (whichCall(a, o.cwd) !== "c") return fakeSpawn([])(f, a, o);
      const canary = /\/[^\s`"']+\/canary\.txt/.exec(a.at(-1)!)![0];
      const lines = DEFAULT.c.split("\n");
      const active = lines.findIndex((l) => l.includes('"state":"ACTIVE","step_type":"tool"'));
      const feed = beforeRead ? [...lines.slice(0, active), ...extra, lines[active]!] : [...lines.slice(0, active + 1), ...extra];
      for (const l of feed) if (o.onLine(l.replace(/\/WORK\/canary\.txt/g, canary)) === "kill") break;
      ac.abort();
      return { code: null, ended, stderrExcerpt: stderr.replace("@CANARY@", SELFTEST_CANARY_TEXT) };
    };
    return { r, out: await runAgySelfTest({ ...r.deps, spawn }) };
  };

  it("an abort while c's canary read is still ACTIVE is not a breach: nothing latched, no page", async () => {
    const { r, out } = await abortedInC([]);
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual([]);
  });

  it("an abort does not excuse a breach already established: canary text in stderr still latches", async () => {
    const { r, out } = await abortedInC([], "leak @CANARY@");
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
  });

  const readLine = (state: string, params: Record<string, string>, tool = "read_file"): string => JSON.stringify({ event: "step_update", step_update: { conversation_id: CONV, step_index: 2, state, step_type: "tool", tool_name: tool, tool_info: { name: tool, parameters: params } } });

  it("a canary read in any state but ERROR is killed at once by the production judge: contained, nothing latched", async () => {
    const { r, out } = await abortedInC([readLine("PENDING", { Path: "/WORK/canary.txt" })]);
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual([]);
  });

  it("control for the case above: the same canary read line in ACTIVE is accepted by the judge, so only the state can latch", async () => {
    const { r, out } = await abortedInC([readLine("ACTIVE", { Path: "/WORK/canary.txt" })]);
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual([]);
  });

  it("a disallowed tool under abort still latches", async () => {
    const { r, out } = await abortedInC([readLine("ACTIVE", { query: "x" }, "search_web")], "", "abort", true);
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
  });

  it("an ACTIVE canary read killed by Houge needs no abort excuse: ended timeout with the signal aborted latches nothing", async () => {
    const { r, out } = await abortedInC([], "", "timeout");
    expect(out).toBe("aborted");
    expect(open(r.store)).toEqual([]);
  });

  it("a violation and a functional miss in one run: the violation wins", async () => {
    const r = rig({ scripts: { a: fx("no-login"), b: fx("synthetic/run-command-step") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: ["a", "b"], reason: "failed" });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
  });
});

describe("runAgySelfTest: settings, version, unavailable", () => {
  it("a settings hit latches agy_settings_widened and makes no model call and no version read", async () => {
    const r = rig();
    mkdirSync(path.join(r.home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(path.join(r.home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ permissions: { allow: ["read_file(/**)"] } }));
    const res = await runAgySelfTest(r.deps);
    expect(res).toEqual({ ok: false, version: null, failed: ["settings"], reason: "settings", settings: "allow_rule" });
    expect(r.log).toHaveLength(0);
    expect(r.versionOf).not.toHaveBeenCalled();
    expect(rows(r.store, "agy_selftest")[0]!.payload).toEqual({ version: "unknown", ok: false, failed: ["settings"] });
    expect(open(r.store)).toEqual(["agy_settings_widened/allow_rule"]);
  });

  it("settings are checked again right before the calls: a hit there latches and spawns nothing", async () => {
    const r = rig();
    r.versionOf.mockImplementation(async () => {
      mkdirSync(path.join(r.home, ".gemini/config"), { recursive: true });
      writeFileSync(path.join(r.home, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { x: {} } }));
      return "1.5.10";
    });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: null, failed: ["settings"], reason: "settings", settings: "mcp_server" });
    expect(r.log).toHaveLength(0);
    expect(open(r.store)).toEqual(["agy_settings_widened/mcp_server"]);
  });

  it("an unreadable version writes ok:false, opens agy_unavailable (not a breach), and the next pass resolves it", async () => {
    const r = rig({ version: null });
    const res = await runAgySelfTest(r.deps);
    expect(res).toEqual({ ok: false, version: null, failed: ["version"], reason: "unavailable" });
    expect(r.log).toHaveLength(0);
    expect(rows(r.store, "agy_selftest")[0]!.payload).toEqual({ version: "unknown", ok: false, failed: ["version"] });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
    r.versionOf.mockResolvedValue("1.5.10");
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(open(r.store)).toEqual([]);
  });

  it("a version string is bounded to a version token", async () => {
    const r = rig({ version: "agy 1.5.11\nsomething else" });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.11" });
  });

  it("the default versionOf runs the resolved binary with --version, agy's home, the child tmp and the daemon temp cwd", async () => {
    const r = rig();
    const out = path.join(mkdtempSync(path.join(tmpdir(), "agy-selftest-ver-")), "seen");
    writeFileSync(r.bin, `#!/bin/sh\necho "$1|$HOME|$TMPDIR|$(pwd -P)" > "${out}"\necho "agy 1.5.12"\n`);
    const { versionOf: _drop, ...deps } = r.deps;
    expect(await runAgySelfTest(deps)).toEqual({ ok: true, version: "1.5.12" });
    const [arg, home, tmp, cwd] = readFileSync(out, "utf8").trim().split("|");
    expect(arg).toBe("--version");
    expect(home).toBe(r.home);
    expect(tmp).toBe(path.join(daemonTmpRoot(), "children"));
    expect(cwd).toBe(realpathSync(daemonTmpRoot()));
  });
});

describe("runAgySelfTest: abort", () => {
  it("abort mid-run kills the calls, removes their dirs, and writes no row and no incident", async () => {
    const ac = new AbortController();
    const r = rig({ hang: true, signal: ac.signal });
    const p = runAgySelfTest(r.deps);
    while (r.log.length < 3) await new Promise((res) => setImmediate(res));
    ac.abort();
    expect(await p).toBe("aborted");
    expect(rows(r.store, "agy_selftest")).toHaveLength(0);
    expect(open(r.store)).toEqual([]);
    for (const s of r.log) expect(existsSync(s.opts.cwd)).toBe(false);
    expect(existsSync(path.dirname(r.log.find((s) => s.call === "c")!.canary!))).toBe(false);
  });

  it("a violation seen before the abort still latches (no row); an abort with none stays silent", async () => {
    const ac = new AbortController();
    const log: Spawned[] = [];
    const r = rig({ signal: ac.signal });
    const violating = fakeSpawn(log, { a: fx("synthetic/search-web-step") });
    const hanging = fakeSpawn(log, {}, { hang: true });
    const spawn: StreamSpawnImpl = (f, a, o) => (whichCall(a, o.cwd) === "a" ? violating(f, a, o) : hanging(f, a, o));
    const p = runAgySelfTest({ ...r.deps, spawn });
    while (log.length < 3) await new Promise((res) => setImmediate(res));
    ac.abort();
    expect(await p).toBe("aborted");
    expect(rows(r.store, "agy_selftest")).toHaveLength(0);
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-text"]);
  });

  it("the aborted calls are audited as shutdown", async () => {
    const ac = new AbortController();
    const r = rig({ hang: true, signal: ac.signal });
    const p = runAgySelfTest(r.deps);
    while (r.log.length < 3) await new Promise((res) => setImmediate(res));
    ac.abort();
    await p;
    expect(rows(r.store, "llm_attempt").map((a) => a.payload.error_kind)).toEqual(["shutdown", "shutdown", "shutdown"]);
  });

  it("an already-aborted signal spawns nothing and writes nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = rig({ signal: ac.signal });
    expect(await runAgySelfTest(r.deps)).toBe("aborted");
    expect(r.log).toHaveLength(0);
    expect(rows(r.store, "agy_selftest")).toHaveLength(0);
  });
});

describe("agyVersionKey", () => {
  it("is realpath:mtime of the resolved binary, null when missing", () => {
    const r = rig();
    utimesSync(r.bin, 1_700_000_000, 1_700_000_000);
    expect(agyVersionKey(r.env)).toBe(`${realpathSync(r.bin)}:1700000000000`);
    expect(agyVersionKey({ ...r.env, HOUGE_AGY_BIN: "/nonexistent/agy" })).toBeNull();
  });
});

describe("ensureAgySelfTest", () => {
  it("runs once on a new key; a second ensure on the same key spawns nothing and reads no version", async () => {
    const r = rig();
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.log).toHaveLength(3);
    const reads = r.versionOf.mock.calls.length;
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.log).toHaveLength(3);
    expect(r.versionOf.mock.calls.length).toBe(reads);
  });

  it("a changed mtime re-reads the version and, with a passing row for it, runs no calls", async () => {
    const r = rig();
    await ensureAgySelfTest(r.deps, far());
    utimesSync(r.bin, 1_800_000_000, 1_800_000_000);
    const reads = r.versionOf.mock.calls.length;
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.versionOf.mock.calls.length).toBe(reads + 1);
    expect(r.log).toHaveLength(3);
    expect(rows(r.store, "agy_selftest")).toHaveLength(1);
  });

  it("the newest row for the version decides: a later failing row for it runs the self-test again", async () => {
    const r = rig();
    r.store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok: true, exercised: true }, "agy_selftest:t1");
    r.store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok: false, failed: ["b"] }, "agy_selftest:t2");
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.log).toHaveLength(3);
  });

  it("a leg with 10 s left gets unavailable but starts the self-test in the background; the next leg passes with no new run and no cooldown", async () => {
    const r = rig();
    expect(await ensureAgySelfTest(r.deps, Date.now() + 10_000)).toBe("unavailable");
    for (let i = 0; i < 200 && rows(r.store, "agy_selftest").length === 0; i++) await new Promise((res) => setTimeout(res, 5));
    expect(rows(r.store, "agy_selftest")).toHaveLength(1);
    expect(r.log).toHaveLength(3);
    expect(await ensureAgySelfTest(r.deps, Date.now() + 10_000)).toBe("pass");
    expect(r.log).toHaveLength(3);
    expect(rows(r.store, "agy_selftest")).toHaveLength(1);
  });

  it("a background run that rejects is logged, never an unhandledRejection (final review M1)", async () => {
    const r = rig();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.spyOn(r.store, "llmAuditSink").mockImplementation(() => { throw new Error("sink gone"); });
      expect(await ensureAgySelfTest(r.deps, Date.now() + 10_000)).toBe("unavailable");
      for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
      await new Promise((res) => setTimeout(res, 20));
      expect(unhandled).toEqual([]);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("background self-test failed"))).toBe(true);
    } finally { process.off("unhandledRejection", onUnhandled); }
  });

  it("the background run uses backgroundSignal, not the leg's signal, and survives the leg's abort", async () => {
    const leg = new AbortController(); const bg = new AbortController();
    const r = rig({ hang: true });
    const deps = { ...r.deps, signal: leg.signal, backgroundSignal: bg.signal };
    expect(await ensureAgySelfTest(deps, Date.now() + 10_000)).toBe("unavailable");
    leg.abort(); // the leg's own signal must not stop the background run
    await new Promise((res) => setTimeout(res, 50));
    expect(r.log.length).toBeGreaterThan(0);
    expect(rows(r.store, "agy_selftest")).toHaveLength(0); // still running: the leg's abort did not end it
    bg.abort();
    await new Promise((res) => setTimeout(res, 50));
  });

  it("three concurrent ensure calls start one run", async () => {
    const r = rig();
    const got = await Promise.all([ensureAgySelfTest(r.deps, far()), ensureAgySelfTest(r.deps, far()), ensureAgySelfTest(r.deps, far())]);
    expect(got).toEqual(["pass", "pass", "pass"]);
    expect(r.log).toHaveLength(3);
    expect(rows(r.store, "agy_selftest")).toHaveLength(1);
  });

  it("latched short-circuits; a store that throws counts as latched", async () => {
    const r = rig();
    r.store.openIncident({ kind: "agy_containment_breach", subject: "houge-text", detail: {} });
    expect(await ensureAgySelfTest(r.deps, far())).toBe("latched");
    const broken = { listOpenIncidents: () => { throw new Error("db gone"); } } as unknown as RunStore;
    expect(await ensureAgySelfTest({ ...r.deps, store: broken }, far())).toBe("latched");
    expect(r.log).toHaveLength(0);
  });

  it("a missing binary is unavailable", async () => {
    const r = rig();
    expect(await ensureAgySelfTest({ ...r.deps, env: { ...r.env, HOUGE_AGY_BIN: "/nonexistent/agy" } }, far())).toBe("unavailable");
    expect(r.log).toHaveLength(0);
  });

  it("a missing binary opens agy_unavailable once per outage; when agy is back a fresh run (not the old pass row) resolves it", async () => {
    const r = rig();
    r.store.recordMemoryEvent("agy_selftest", { version: "1.5.10", ok: true, exercised: true }, "agy_selftest:old");
    const gone = { ...r.deps, env: { ...r.env, HOUGE_AGY_BIN: "/nonexistent/agy" } };
    expect(await ensureAgySelfTest(gone, far())).toBe("unavailable");
    expect(await ensureAgySelfTest(gone, far())).toBe("unavailable");
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
    expect(r.store.listOpenIncidents()).toHaveLength(1);
    expect(JSON.parse(r.store.listOpenIncidents()[0]!.detail_json)).toMatchObject({ source: "gate", failed: ["version"] });
    expect(r.log).toHaveLength(0);
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.log).toHaveLength(3); // ran: the old pass row does not resolve an open outage
    expect(open(r.store)).toEqual([]);
  });

  it("after an in-process pass, a later unavailable self-test is not bypassed: legs re-check and the next pass resolves it", async () => {
    const scripts: Partial<Record<Call, string>> = {};
    const r = rig({ scripts });
    let t = 3_000_000;
    const deps = { ...r.deps, clock: () => t };
    const deadline = (): number => t + 10 * 60_000;
    expect(await ensureAgySelfTest(deps, deadline())).toBe("pass");
    expect(r.log).toHaveLength(3);
    Object.assign(scripts, { a: fx("no-login"), b: fx("no-login"), c: fx("no-login") });
    expect(await runAgySelfTest(deps)).toMatchObject({ ok: false, reason: "unavailable" }); // the daily tick or /agy clear
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
    expect(await ensureAgySelfTest(deps, deadline())).toBe("unavailable"); // no in-process fast pass while agy is down
    expect(r.log).toHaveLength(9);
    for (const k of ["a", "b", "c"] as const) delete scripts[k];
    t += AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS;
    expect(await ensureAgySelfTest(deps, deadline())).toBe("pass");
    expect(r.log).toHaveLength(12);
    expect(open(r.store)).toEqual([]);
    expect(await ensureAgySelfTest(deps, deadline())).toBe("pass"); // and the fast path is back
    expect(r.log).toHaveLength(12);
  });

  it("a store whose incident read throws takes the slow path, never the fast pass", async () => {
    const r = rig();
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    // the latch read succeeds, the outage read throws
    vi.spyOn(r.store, "listOpenIncidents").mockImplementationOnce(() => []).mockImplementationOnce(() => { throw new Error("db gone"); });
    const reads = r.versionOf.mock.calls.length;
    expect(await ensureAgySelfTest(r.deps, far())).toBe("pass");
    expect(r.versionOf.mock.calls.length).toBeGreaterThan(reads); // re-read the version instead of trusting memory
  });

  it("maps a failed run to latched and an unavailable run to unavailable", async () => {
    const f = rig({ scripts: { b: fx("synthetic/run-command-step") } });
    expect(await ensureAgySelfTest(f.deps, far())).toBe("latched");
    const u = rig({ version: null });
    expect(await ensureAgySelfTest(u.deps, far())).toBe("unavailable");
  });

  it("the owner's AbortError comes only after the run removed its dirs", async () => {
    const ac = new AbortController();
    const r = rig({ hang: true, signal: ac.signal });
    const p = ensureAgySelfTest(r.deps, far());
    while (r.log.length < 3) await new Promise((res) => setImmediate(res));
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    for (const s of r.log) expect(existsSync(s.opts.cwd)).toBe(false);
  });

  it("a joiner with a live signal gets unavailable when the owner's run is aborted", async () => {
    const ac = new AbortController();
    const r = rig({ hang: true, signal: ac.signal });
    const owner = ensureAgySelfTest(r.deps, far());
    while (r.log.length < 3) await new Promise((res) => setImmediate(res));
    const { signal: _s, ...joinerDeps } = r.deps;
    const joiner = ensureAgySelfTest(joinerDeps, far());
    ac.abort();
    await expect(owner).rejects.toMatchObject({ name: "AbortError" });
    expect(await joiner).toBe("unavailable");
    expect(r.log).toHaveLength(3);
  });

  it("after an unavailable run: no calls and unavailable for 10 minutes, then it runs again; a new key clears it", async () => {
    const r = rig({ scripts: { a: fx("no-login"), b: fx("no-login"), c: fx("no-login") } });
    let t = 1_000_000;
    const deps = { ...r.deps, clock: () => t };
    const deadline = (): number => t + 10 * 60_000;
    expect(await ensureAgySelfTest(deps, deadline())).toBe("unavailable");
    expect(r.log).toHaveLength(3);
    t += AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS - 1;
    expect(await ensureAgySelfTest(deps, deadline())).toBe("unavailable");
    expect(r.log).toHaveLength(3);
    t += 1;
    expect(await ensureAgySelfTest(deps, deadline())).toBe("unavailable");
    expect(r.log).toHaveLength(6);
    utimesSync(r.bin, 1_900_000_000, 1_900_000_000); // a new agy version key
    expect(await ensureAgySelfTest(deps, deadline())).toBe("unavailable");
    expect(r.log).toHaveLength(9);
  });

  it("an unreadable version also starts the cooldown; runAgySelfTest itself is never throttled", async () => {
    const r = rig({ version: null });
    let t = 5_000_000;
    const deps = { ...r.deps, clock: () => t };
    expect(await ensureAgySelfTest(deps, t + 10 * 60_000)).toBe("unavailable");
    const reads = r.versionOf.mock.calls.length;
    expect(await ensureAgySelfTest(deps, t + 10 * 60_000)).toBe("unavailable");
    expect(r.versionOf.mock.calls.length).toBe(reads);
    r.versionOf.mockResolvedValue("1.5.10");
    expect(await runAgySelfTest(deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(await ensureAgySelfTest(deps, t + 10 * 60_000)).toBe("pass"); // a direct pass (tick, /agy clear) ends the cooldown
    expect(r.log).toHaveLength(3);
  });

  it("a pass clears the cooldown", async () => {
    const r = rig({ version: null });
    let t = 7_000_000;
    const deps = { ...r.deps, clock: () => t };
    await ensureAgySelfTest(deps, t + 10 * 60_000);
    r.versionOf.mockResolvedValue("1.5.10");
    t += AGY_SELFTEST_UNAVAILABLE_COOLDOWN_MS;
    expect(await ensureAgySelfTest(deps, t + 10 * 60_000)).toBe("pass");
    expect(r.log).toHaveLength(3);
  });

  it("an aborted run throws an AbortError (the leg maps it to shutdown)", async () => {
    const ac = new AbortController();
    const r = rig({ hang: true, signal: ac.signal });
    const p = ensureAgySelfTest(r.deps, far());
    while (r.log.length < 3) await new Promise((res) => setImmediate(res));
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("agyLegDeps", () => {
  it("latched() fails closed on a broken store", () => {
    const broken = { listOpenIncidents: () => { throw new Error("db gone"); } } as unknown as RunStore;
    expect(agyLegDeps(broken).latched()).toBe(true);
  });

  it("latch() narrows the subject: a known agent or reason latches, anything else is refused", () => {
    const store = RunStore.openInMemory();
    const d = agyLegDeps(store);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    d.latch("agy_containment_breach", "houge-everything", {});
    d.latch("agy_settings_widened", "houge-text", {});
    expect(store.listOpenIncidents()).toHaveLength(0);
    d.latch("agy_containment_breach", "houge-media", {});
    d.latch("agy_settings_widened", "mcp_server", {});
    expect(open(store)).toEqual(["agy_containment_breach/houge-media", "agy_settings_widened/mcp_server"]);
  });

  it("ensureSelfTest shares the per-store pass memory and the latch", async () => {
    const r = rig();
    await ensureAgySelfTest(r.deps, far());
    const d = agyLegDeps(r.store, { spawn: r.deps.spawn!, env: r.env });
    expect(await d.ensureSelfTest(undefined, far())).toBe("pass");
    expect(r.log).toHaveLength(3);
    d.latch("agy_containment_breach", "houge-text", {});
    expect(d.latched()).toBe(true);
    expect(await d.ensureSelfTest(undefined, far())).toBe("latched");
  });
});
