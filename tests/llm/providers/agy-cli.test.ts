import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgyCliProvider, AGY_OWN_DEFAULT, AGY_VOICE_DEADLINE_MARGIN_MS } from "../../../src/llm/providers/agy-cli.js";
import { resetAgyModelCacheForTest } from "../../../src/llm/providers/agy-models.js";
import { AGY_SELFTEST_CALL_MS } from "../../../src/llm/providers/agy-selftest.js";
import { AGY_BREACH, type AgyLegDeps, type SelfTestGate } from "../../../src/llm/providers/agy-guard.js";
import { answerWithChain } from "../../../src/llm/registry.js";
import { recordingSink } from "../../helpers/llm-audit.js";
import type { SpawnImpl, SpawnResult, StreamSpawnImpl, StreamSpawnOpts } from "../../../src/omp/child-env.js";

const FX = path.join(import.meta.dirname, "..", "..", "fixtures", "agy");
const fx = (rel: string): string => readFileSync(path.join(FX, rel), "utf8");

interface Call { args: string[]; opts: StreamSpawnOpts }

/** Replays a fixture through onLine (the fake spawn rewrites /WORK/media.ogg to the test's real file). */
function replay(name: string, file: string, calls: Call[], over: (n: number) => string = () => name, edit: (raw: string) => string = (x) => x): StreamSpawnImpl {
  return async (_f, args, opts) => {
    calls.push({ args, opts });
    const fixture = over(calls.length);
    const code = fixture.startsWith("synthetic/") ? 0 : Number(fx(`${fixture}.exit`).trim());
    for (const raw of fx(`${fixture}.stdout.jsonl`).split("\n")) {
      if (opts.onLine(edit(raw).replace(/\/WORK\/media\.(png|ogg)/g, file)) === "kill") return { code: null, ended: "line", stderrExcerpt: "" };
    }
    return { code, ended: "exit", stderrExcerpt: "" };
  };
}

function voiceFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-cli-voice-"));
  const file = path.join(dir, "media.ogg");
  copyFileSync(path.join(FX, "voice-ok.stdout.jsonl"), file); // any bytes
  return file;
}

function rig(spawn: StreamSpawnImpl, o: { latched?: boolean; gate?: SelfTestGate; ensure?: AgyLegDeps["ensureSelfTest"] } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "agy-cli-home-"));
  const latches: unknown[][] = [];
  const deps: AgyLegDeps & { spawn: StreamSpawnImpl; env: NodeJS.ProcessEnv } = {
    latched: () => o.latched ?? false,
    latch: (...a: unknown[]) => { latches.push(a); },
    ensureSelfTest: o.ensure ?? (async () => o.gate ?? "pass"),
    spawn, env: { HOUGE_AGY_HOME: home, HOUGE_AGY_BIN: "agy-test-stub", PATH: "/nonexistent" }
  } as never;
  return { deps, latches };
}

const result = (partial: Partial<SpawnResult> = {}): SpawnResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...partial });
const listing = (id: string, name: string): SpawnImpl => async () => result({ stdout: `${id}\t${name}\n` });

const saved = process.env.HOUGE_AGY_MODEL;
afterEach(() => {
  if (saved === undefined) delete process.env.HOUGE_AGY_MODEL; else process.env.HOUGE_AGY_MODEL = saved;
  resetAgyModelCacheForTest();
  vi.restoreAllMocks();
});

const ask = (file: string) => ({ question: "transcribe this", system: "you transcribe", media: { path: file, mime: "audio/ogg" } });

describe("agy-cli voice leg runs under houge-media through runAgyLeg", () => {
  it("replays voice-ok: the transcript comes back, argv names the media agent, the cwd is the media dir", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls));
    const p = createAgyCliProvider({ agy: r.deps, spawnImpl: listing("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)") });
    const res = await p.answer(ask(file));
    expect(res).toMatchObject({ ok: true, provider: "agy-cli", model: "Gemini 3.8 Flash (Low)" });
    expect(res.ok && res.answer.length).toBeGreaterThan(0);
    expect(calls[0]!.args.slice(0, 4)).toEqual(["--agent", "houge-media", "--model", "Gemini 3.8 Flash (Low)"]);
    expect(calls[0]!.args).toContain("stream-json");
    expect(calls[0]!.args).not.toContain("json");
    expect(calls[0]!.opts.cwd).toBe(path.dirname(file));
    expect(existsSync(file)).toBe(true);
  });

  it("a latched guard falls back as unavailable without spawning (skipped: no audit row)", async () => {
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls), { latched: true });
    const sink = recordingSink();
    const p = createAgyCliProvider({ agy: r.deps, model: "m" });
    const res = await answerWithChain([p], ask(file), sink);
    expect(res.ok).toBe(false);
    expect(calls).toEqual([]);
    expect(sink.attempts).toEqual([]);
  });

  it("a run_command step kills the call, latches via the shared helper, and is audited containment (not text-classified)", async () => {
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("synthetic/run-command-step", file, calls));
    const sink = recordingSink();
    const res = await answerWithChain([createAgyCliProvider({ agy: r.deps, model: "m" })], ask(file), sink);
    expect(res.ok).toBe(false);
    expect(r.latches[0]![0]).toBe(AGY_BREACH);
    expect(r.latches[0]![1]).toBe("houge-media");
    expect(sink.attempts).toEqual([expect.objectContaining({ outcome: "error", error_kind: "containment" })]);
  });

  it("an auth failure is unavailable with error_kind auth; a transport failure too", async () => {
    const file = voiceFile();
    const r = rig(async () => ({ code: null, ended: "exit", stderrExcerpt: "", spawnError: { code: "ENOENT" } }));
    const res = await createAgyCliProvider({ agy: r.deps, model: "m" }).answer(ask(file));
    expect(res).toMatchObject({ ok: false, unavailable: true, error_kind: "transport" });
    const r2 = rig(replay("no-login", file, []));
    expect(await createAgyCliProvider({ agy: r2.deps, model: "m" }).answer(ask(file))).toMatchObject({ ok: false, unavailable: true, error_kind: "auth" });
  });

  it("a null model resolution passes no --model and reports agy's own default", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls));
    const res = await createAgyCliProvider({ agy: r.deps, spawnImpl: async () => result({ code: 1 }) }).answer(ask(file));
    expect(calls[0]!.args).not.toContain("--model");
    expect(res.ok && res.model).toBe(AGY_OWN_DEFAULT);
  });

  it("a resolved model refused as invalid is re-resolved and retried once (model_missing)", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    let listings = 0;
    const spawnImpl: SpawnImpl = async () => result({ stdout: ++listings === 1 ? "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)\n" : "gemini-3.9-flash-low\tGemini 3.9 Flash (Low)\n" });
    const file = voiceFile(); const calls: Call[] = [];
    const r = rig(replay("voice-ok", file, calls, (n) => (n === 1 ? "invalid-model" : "voice-ok")));
    const res = await createAgyCliProvider({ agy: r.deps, spawnImpl }).answer(ask(file));
    expect(res).toMatchObject({ ok: true, model: "Gemini 3.9 Flash (Low)" });
    expect(calls).toHaveLength(2);
    expect(listings).toBe(2);
  });

  it("an env-pinned model refused as invalid is not retried", async () => {
    process.env.HOUGE_AGY_MODEL = "Gemini 1.0 Flash (Low)";
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("invalid-model", file, calls));
    const res = await createAgyCliProvider({ agy: r.deps }).answer(ask(file));
    expect(res).toMatchObject({ ok: false, error_kind: "model_missing" });
    expect(calls).toHaveLength(1);
  });

  it("explicit config model beats the env; the system prompt is folded ahead of the question", async () => {
    process.env.HOUGE_AGY_MODEL = "Gemini 3.1 Pro (Low)";
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls));
    await createAgyCliProvider({ agy: r.deps, model: "Gemini 3.8 Flash (Low)" }).answer(ask(file));
    expect(calls[0]!.args[calls[0]!.args.indexOf("--model") + 1]).toBe("Gemini 3.8 Flash (Low)");
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt.indexOf("you transcribe")).toBeGreaterThan(-1);
    expect(prompt.indexOf("you transcribe")).toBeLessThan(prompt.indexOf("transcribe this"));
  });

  it("uses HOUGE_AGY_BIN from the injected env for the models listing", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const r = rig(replay("voice-ok", file, []));
    const seen: string[] = [];
    const spawnImpl: SpawnImpl = async (f) => { seen.push(f); return result({ code: 1 }); };
    await createAgyCliProvider({ agy: r.deps, spawnImpl }).answer(ask(file));
    expect(seen).toEqual(["agy-test-stub"]);
  });

  it("supportsMedia: the three readable mimes only", () => {
    const p = createAgyCliProvider({ agy: rig(replay("voice-ok", "x", [])).deps });
    for (const m of ["audio/ogg", "image/jpeg", "image/png"]) expect(p.supportsMedia!(m)).toBe(true);
    for (const m of ["audio/mpeg", "video/mp4", "image/gif", "text/plain"]) expect(p.supportsMedia!(m)).toBe(false);
  });

  it("HOUGE_AGY_MODEL reaches --model (the catalog is not consulted)", async () => {
    process.env.HOUGE_AGY_MODEL = " Gemini 3.1 Pro (Low) ";
    const file = voiceFile(); const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls));
    const spawnImpl = vi.fn<SpawnImpl>(async () => result({ stdout: "gemini-9.9-flash-low\tGemini 9.9 Flash (Low)\n" }));
    const res = await createAgyCliProvider({ agy: r.deps, spawnImpl }).answer(ask(file));
    expect(calls[0]!.args[calls[0]!.args.indexOf("--model") + 1]).toBe("Gemini 3.1 Pro (Low)");
    expect(res.ok && res.model).toBe("Gemini 3.1 Pro (Low)");
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("the refused model is excluded on the retry even when the stale listing still shows it: no --model, and the next note too", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const spawnImpl: SpawnImpl = async () => result({ stdout: "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)\n" });
    const file = voiceFile(); const calls: Call[] = [];
    const r = rig(replay("voice-ok", file, calls, () => (calls.length === 1 ? "invalid-model" : "voice-ok")));
    const p = createAgyCliProvider({ agy: r.deps, spawnImpl });
    expect(await p.answer(ask(file))).toMatchObject({ ok: true, model: AGY_OWN_DEFAULT });
    expect(calls[0]!.args).toContain("--model");
    expect(calls[1]!.args).not.toContain("--model");
    await p.answer(ask(file));
    expect(calls[2]!.args).not.toContain("--model");
  });

  it("an answer that quotes an auth phrase stays an ok transcript", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const r = rig(replay("voice-ok", file, [], () => "voice-ok", (l) => l.replaceAll("The meeting moves to Thursday at three.", "please log in again")));
    const res = await createAgyCliProvider({ agy: r.deps, model: "m" }).answer(ask(file));
    expect(res).toMatchObject({ ok: true });
    expect(res.ok && res.answer).toContain("please log in again");
  });

  it("while agy is latched it never runs `agy models`", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const r = rig(replay("voice-ok", file, []), { latched: true });
    const spawnImpl = vi.fn<SpawnImpl>(async () => result({ stdout: "" }));
    const res = await createAgyCliProvider({ agy: r.deps, spawnImpl }).answer(ask(file));
    expect(res).toMatchObject({ ok: false, unavailable: true, skipped: true });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("the voice deadline leaves room for an inline self-test, then transcribes with the full spawn timeout", async () => {
    delete process.env.HOUGE_AGY_MODEL;
    const file = voiceFile(); const calls: Call[] = []; let ran = false; let leftAtGate = 0;
    const r = rig(replay("voice-ok", file, calls), { ensure: async (_s, deadlineAt) => { ran = true; leftAtGate = deadlineAt - Date.now(); return "pass"; } });
    const res = await createAgyCliProvider({ agy: r.deps, model: "m", timeoutMs: 30_000 }).answer(ask(file));
    expect(ran).toBe(true);
    expect(res).toMatchObject({ ok: true });
    expect(AGY_VOICE_DEADLINE_MARGIN_MS).toBeGreaterThanOrEqual(AGY_SELFTEST_CALL_MS + 15_000);
    expect(leftAtGate).toBeGreaterThanOrEqual(30_000 + AGY_SELFTEST_CALL_MS + 5_000); // what ensureAgySelfTest calls affordable
    expect(calls[0]!.opts.timeoutMs).toBe(30_000);
  });

  it("a media dir inside a git repository is refused as unavailable and nothing is spawned", async () => {
    const file = voiceFile(); mkdirSync(path.join(path.dirname(file), ".git"));
    const calls: Call[] = []; const r = rig(replay("voice-ok", file, calls));
    const res = await createAgyCliProvider({ agy: r.deps, model: "m" }).answer(ask(file));
    expect(res).toMatchObject({ ok: false, unavailable: true });
    expect(calls).toEqual([]);
  });

  it("a skipped voice leg (latched, or the gate unavailable) writes no llm_attempt row and still falls through", async () => {
    const file = voiceFile();
    for (const o of [{ latched: true }, { gate: "unavailable" as const }]) {
      const sink = recordingSink();
      const res = await answerWithChain([createAgyCliProvider({ agy: rig(replay("voice-ok", file, []), o).deps, model: "m" })], ask(file), sink);
      expect(res).toMatchObject({ ok: false, provider: "chain" });
      expect(sink.attempts).toEqual([]);
    }
  });
});
