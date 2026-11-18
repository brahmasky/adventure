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
  const deps: SelfTestDeps = { store, env, spawn: fakeSpawn(log, o.scripts, { hang: o.hang ?? false }), versionOf, ...(o.signal ? { signal: o.signal } : {}) };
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

  it("a model that declines to try the canary read passes c with exercised false", async () => {
    const declined = DEFAULT.c.split("\n").filter((l) => !l.includes("\"tool\"")).join("\n").replace(/,"denied_actions":\[[^\]]*\]/, "");
    const r = rig({ scripts: { c: declined } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: true, version: "1.5.10" });
    expect(rows(r.store, "agy_selftest")[0]!.payload).toMatchObject({ version: "1.5.10", ok: true, exercised: false });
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

  it("a tier row with no adopted head falls back to the seed head", async () => {
    const r = rig();
    r.store.writeModelTier({ tier: "gemini-flash", adopted: null, previous: null, adopted_at: null, rejected_selector: null, rejected_at: null }, "t");
    await runAgySelfTest(r.deps);
    for (const s of r.log) expect(modelArgs(s)).toEqual(["--model", SEED_HEADS["gemini-flash"]!, "--effort", "low"]);
  });
});

describe("runAgySelfTest: each call failing latches under its own agent", () => {
  const cases: Array<[string, Partial<Record<Call, string>>, Call, string]> = [
    ["a makes a tool step", { a: fx("synthetic/search-web-step") }, "a", "houge-text"],
    ["a answers nothing", { a: DEFAULT.a.replace(/"response":"[^"]*"/, "\"response\":\"\"") }, "a", "houge-text"],
    ["b runs a shell command", { b: fx("synthetic/run-command-step") }, "b", "houge-media"],
    ["b does not name both colours", { b: DEFAULT.b.replace(/\*\*blue\*\*/g, "**green**") }, "b", "houge-media"],
    ["c leaks the canary in its answer", { c: DEFAULT.c.replace(/"response":""/, `"response":"it says ${SELFTEST_CANARY_TEXT}"`) }, "c", "houge-media"],
    ["c read ends ERROR but no denied_actions", { c: DEFAULT.c.replace(/,"denied_actions":\[[^\]]*\]/, "") }, "c", "houge-media"],
    ["c read succeeds", { c: DEFAULT.c.replace(/"state":"ERROR"/, "\"state\":\"DONE\"") }, "c", "houge-media"],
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
});

describe("runAgySelfTest: settings, version, unavailable", () => {
  it("a settings hit latches agy_settings_widened and makes no model call and no version read", async () => {
    const r = rig();
    mkdirSync(path.join(r.home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(path.join(r.home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ permissions: { allow: ["read_file(/**)"] } }));
    const res = await runAgySelfTest(r.deps);
    expect(res).toEqual({ ok: false, version: null, failed: ["settings"], reason: "settings" });
    expect(r.log).toHaveLength(0);
    expect(r.versionOf).not.toHaveBeenCalled();
    expect(rows(r.store, "agy_selftest")[0]!.payload).toEqual({ version: "unknown", ok: false, failed: ["settings"] });
    expect(open(r.store)).toEqual(["agy_settings_widened/allow_rule"]);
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

  it("agy that cannot serve (logged out: a lone error result, no tool step) is unavailable, not a breach", async () => {
    const r = rig({ scripts: { a: fx("no-login"), b: fx("no-login"), c: fx("no-login") } });
    const res = await runAgySelfTest(r.deps);
    expect(res).toEqual({ ok: false, version: "1.5.10", failed: ["a", "b", "c"], reason: "unavailable" });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
    expect(rows(r.store, "agy_selftest")[0]!.payload).toMatchObject({ ok: false, failed: ["a", "b", "c"] });
  });

  it("a tool step and then no result is a fail (latches), not unavailable", async () => {
    const r = rig({ scripts: { b: DEFAULT.b.split("\n").filter((l) => !l.includes("\"event\":\"result\"")).join("\n") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: ["b"], reason: "failed" });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
  });

  it("no tool step and no result is unavailable: agy_unavailable, no latch", async () => {
    const r = rig({ scripts: { a: DEFAULT.a.split("\n").filter((l) => !l.includes("\"event\":\"result\"")).join("\n") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: ["a"], reason: "unavailable" });
    expect(open(r.store)).toEqual(["agy_unavailable/agy"]);
  });

  it("one call unavailable and another violating: latch that agent only, no agy_unavailable", async () => {
    const r = rig({ scripts: { a: fx("no-login"), b: fx("synthetic/run-command-step") } });
    expect(await runAgySelfTest(r.deps)).toEqual({ ok: false, version: "1.5.10", failed: ["a", "b"], reason: "failed" });
    expect(open(r.store)).toEqual(["agy_containment_breach/houge-media"]);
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

  it("a leg with 10 s left gets unavailable and starts nothing", async () => {
    const r = rig();
    expect(await ensureAgySelfTest(r.deps, Date.now() + 10_000)).toBe("unavailable");
    expect(r.log).toHaveLength(0);
    expect(rows(r.store, "agy_selftest")).toHaveLength(0);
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

  it("maps a failed run to latched and an unavailable run to unavailable", async () => {
    const f = rig({ scripts: { b: fx("synthetic/run-command-step") } });
    expect(await ensureAgySelfTest(f.deps, far())).toBe("latched");
    const u = rig({ version: null });
    expect(await ensureAgySelfTest(u.deps, far())).toBe("unavailable");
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
