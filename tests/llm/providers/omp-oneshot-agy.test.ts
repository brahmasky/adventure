// The one-shot walk with agy-cli legs (spec 2026-11-18 §3.5): an agy leg runs through runAgyLeg, not omp; omp's gates run
// once, before the first omp leg, and a refusal skips only the omp legs. Every agy spawn here is a replayed fixture.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OMP_ENV_VARS, resolveOmpConfig } from "../../../src/omp/omp-config.js";
import { parseModelChain } from "../../../src/omp/model-string.js";
import { ONESHOT_WALK_KINDS, RETRYABLE_ERROR_KINDS, mayRetryOf } from "../../../src/omp/omp-frames.js";
import { probeKindOf, probeOutcomeOf } from "../../../src/omp/model-probe.js";
import { OMP_AUDIO_REFUSED, spawnOneShot, type OneShotDeps, type OneShotInput } from "../../../src/llm/providers/omp.js";
import { oneShotAdapter } from "../../../src/llm/registry.js";
import { RunStore } from "../../../src/run/run-store.js";
import type { OmpCheckResult } from "../../../src/omp/omp-version.js";
import type { LlmResult } from "../../../src/llm/types.js";
import { recordingSink } from "../../helpers/llm-audit.js";
import { endedAgy, fakeAgy, replayAgy, type AgySpawnCall } from "../../helpers/agy-deps.js";

const FAKE = new URL("../../fixtures/fake-omp.mjs", import.meta.url).pathname;
const AGY = "agy-cli/gemini-3.8-flash:low";
const OK_VERSION: OmpCheckResult = { ok: true, version: "18.4.4" };
const REFUSED: OmpCheckResult = { ok: false, kind: "not_runnable", version: null, reason: "omp not runnable: ENOENT" };
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
  for (const k of [...OMP_ENV_VARS, "FAKE_OMP_SCENARIO", "FAKE_OMP_ARGV_LOG", "HOUGE_MODEL_ROLES"]) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), "houge-oneshot-agy-"));
});
afterEach(() => { vi.unstubAllEnvs(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

function setup(scenario: object) {
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
  process.env.FAKE_OMP_SCENARIO = join(dir, "scenario.json");
  process.env.FAKE_OMP_ARGV_LOG = join(dir, "argv.log");
  return resolveOmpConfig({ HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
}
const ompRan = () => existsSync(join(dir, "argv.log"));
const KIMI_QUOTA = { "kimi-code/k3": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" } };

interface Run { r: LlmResult; audit: ReturnType<typeof recordingSink>; checks: OmpCheckResult[]; stores: unknown[] }
async function walk(chainCsv: string, agy: OneShotDeps["agy"], o: { scenario?: object; version?: OmpCheckResult; input?: Partial<OneShotInput> } = {}): Promise<Run> {
  const cfg = setup(o.scenario ?? {});
  const audit = recordingSink(); const checks: OmpCheckResult[] = []; const stores: unknown[] = [];
  const r = await spawnOneShot({ seat: "reader", chain: parseModelChain(chainCsv), prompt: "summarise", correlationId: "c", ...o.input },
    { cfg, audit, agy, versionCheck: () => o.version ?? OK_VERSION, onVersionCheck: (v) => checks.push(v), onStoreCheck: (v) => stores.push(v) });
  return { r, audit, checks, stores };
}
const rows = (a: Run["audit"]) => a.attempts.map((x) => [x.provider, x.outcome, x.error_kind]);

describe("one-shot walk: an agy-cli leg runs through runAgyLeg", () => {
  it("kimi quota, then the agy leg answers: two audit rows, the second agy-cli with the base model id", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit } = await walk(`kimi-code/k3,${AGY}`, fakeAgy(replayAgy("text-ok", calls)), { scenario: KIMI_QUOTA });
    expect(r).toMatchObject({ ok: true, provider: "agy-cli", model: "gemini-3.8-flash" });
    expect(rows(audit)).toEqual([["kimi-code", "error", "quota"], ["agy-cli", "ok", undefined]]);
    expect(audit.attempts[1]).toMatchObject({ model: "gemini-3.8-flash", family: "gemini", leg_index: 1, request_key: "c:1", attempt_group: "c" });
    expect(audit.attempts[1]!.usage).toBeDefined();
    expect(calls[0]!.args.slice(0, 6)).toEqual(["--agent", "houge-text", "--model", "gemini-3.8-flash", "--effort", "low"]);
  });

  it.each([
    ["containment", replayAgy("synthetic/search-web-step")],
    ["other", endedAgy({ code: 1, ended: "exit", stderrExcerpt: "boom" })],
    ["transport", endedAgy({ code: null, ended: "exit", stderrExcerpt: "", spawnError: { code: "ENOENT" } })],
    ["model_missing", replayAgy("invalid-model")],
    ["timeout", endedAgy({ code: null, ended: "timeout", stderrExcerpt: "" })]
  ])("an agy %s failure walks on to the next leg (an agy leg has no side effect to protect)", async (kind, spawn) => {
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(spawn), { scenario: { "kimi-code/k3": { text: "from kimi" } } });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
    expect(rows(audit)).toEqual([["agy-cli", "error", kind], ["kimi-code", "ok", undefined]]);
  });

  it("an agy answer the caller's accept rejects is audited invalid_output and the walk goes on (spec 2026-11-25 §3.2)", async () => {
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(replayAgy("text-ok")), { scenario: { "kimi-code/k3": { text: "from kimi" } }, input: { accept: (a) => a === "from kimi" } });
    expect(r).toMatchObject({ ok: true, provider: "kimi-code", answer: "from kimi" });
    expect(rows(audit)).toEqual([["agy-cli", "error", "invalid_output"], ["kimi-code", "ok", undefined]]);
  });
  it("an agy shutdown stops the call: audited error{shutdown}, no later leg", async () => {
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(endedAgy({ code: null, ended: "abort", stderrExcerpt: "" })), { scenario: { "kimi-code/k3": { text: "x" } } });
    expect(r).toMatchObject({ ok: false, aborted: true });
    expect(rows(audit)).toEqual([["agy-cli", "error", "shutdown"]]);
    expect(ompRan()).toBe(false);
  });

  it("a manage_task kill is counted on the agy error row (no latch) and the walk goes on", async () => {
    const agy = fakeAgy(replayAgy("synthetic/manage-task-step"));
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, agy, { scenario: { "kimi-code/k3": { text: "k" } } });
    expect(r).toMatchObject({ ok: true, answer: "k" });
    expect(audit.attempts[0]).toMatchObject({ provider: "agy-cli", error_kind: "containment", manage_task: 1 });
    expect(agy.latches).toEqual([]);
  });

  it("a latched guard spawns nothing, writes no audit row, and walks on", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(replayAgy("text-ok", calls), { latched: true }), { scenario: { "kimi-code/k3": { text: "k" } } });
    expect(r).toMatchObject({ ok: true, answer: "k" });
    expect(calls).toHaveLength(0);
    expect(rows(audit)).toEqual([["kimi-code", "ok", undefined]]);
  });

  it("an omp failure outside the walk set still ends the call, even with an agy leg behind it", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit } = await walk(`kimi-code/k3,${AGY}`, fakeAgy(replayAgy("text-ok", calls)), { scenario: { "kimi-code/k3": { text: "", stopReason: "error", errorMessage: "refusal by policy" } } });
    expect(r).toMatchObject({ ok: false, error: "all reader legs failed — kimi-code/k3: model_refusal" });
    expect(calls).toHaveLength(0);
    expect(rows(audit)).toEqual([["kimi-code", "error", "model_refusal"]]);
  });

  it("a media leg runs houge-media in the file's dir; more than one file is `transport`, audited, no spawn", async () => {
    const media = join(mkdtempSync(join(tmpdir(), "houge-oneshot-media-")), "photo.png");
    writeFileSync(media, "png");
    const calls: AgySpawnCall[] = [];
    const one = await walk(AGY, fakeAgy(endedAgy({ code: 1, ended: "exit", stderrExcerpt: "" }, calls)), { input: { files: [media] } });
    expect(calls[0]!.args.slice(0, 2)).toEqual(["--agent", "houge-media"]);
    expect(calls[0]!.opts.cwd).toBe(dirname(media));
    expect(rows(one.audit)).toEqual([["agy-cli", "error", "other"]]);
    const two = await walk(`${AGY},kimi-code/k3`, fakeAgy(endedAgy({ code: 1, ended: "exit", stderrExcerpt: "" }, calls)), { scenario: { "kimi-code/k3": { text: "k" } }, input: { files: [media, media] } });
    expect(calls).toHaveLength(1);
    expect(rows(two.audit)).toEqual([["agy-cli", "error", "transport"], ["kimi-code", "ok", undefined]]);
  });

  it("audio is still refused first: no leg, no audit, no agy spawn", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit, checks } = await walk(AGY, fakeAgy(replayAgy("voice-ok", calls)), { input: { files: ["/tmp/x/voice.ogg"] } });
    expect(r).toEqual({ ok: false, provider: "omp", error: OMP_AUDIO_REFUSED });
    expect([calls.length, audit.attempts.length, checks.length]).toEqual([0, 0, 0]);
  });

  it("the agy leg's timeout is what the chain deadline leaves, and its deadline is the chain's", async () => {
    const calls: AgySpawnCall[] = [];
    const deadlineAt = Date.now() + 2_000;
    await walk(AGY, fakeAgy(replayAgy("text-ok", calls)), { input: { deadlineAt, timeoutMs: 60_000 } });
    expect(calls[0]!.opts.timeoutMs).toBeLessThanOrEqual(2_000);
  });

  it("family_collapse applies to agy legs unchanged (family gemini)", async () => {
    const { r, audit } = await walk(AGY, fakeAgy(replayAgy("text-ok")), { input: { plannerFamily: "gemini" } });
    expect(r).toMatchObject({ ok: true, family_collapse: true });
    expect(audit.attempts[0]).toMatchObject({ family: "gemini", family_collapse: true });
  });
});

describe("one-shot walk: task 8 review fixes", () => {
  it("agy deps missing at runtime (an untyped caller): the agy leg is audited transport and the walk moves on, never a TypeError", async () => {
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, undefined as unknown as OneShotDeps["agy"], { scenario: { "kimi-code/k3": { text: "k" } } });
    expect(r).toMatchObject({ ok: true, answer: "k" });
    expect(rows(audit)).toEqual([["agy-cli", "error", "transport"], ["kimi-code", "ok", undefined]]);
  });

  it("a self-test that reports agy unavailable skips the leg: no spawn, no row (agy_unavailable already pages)", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(replayAgy("text-ok", calls), { gate: "unavailable" }), { scenario: { "kimi-code/k3": { text: "k" } } });
    expect(r).toMatchObject({ ok: true, answer: "k" });
    expect(calls).toHaveLength(0);
    expect(rows(audit)).toEqual([["kimi-code", "ok", undefined]]);
  });

  it("the walk's signal reaches the agy spawn: an abort mid-leg ends the call ABORTED, one shutdown row, no later leg", async () => {
    const c = new AbortController();
    const spawn = async (_f: string, _a: string[], opts: { signal?: AbortSignal }) => new Promise<{ code: number | null; ended: "abort" | "exit"; stderrExcerpt: string }>((res) => {
      const done = setTimeout(() => res({ code: 1, ended: "exit", stderrExcerpt: "" }), 400); // no signal: the leg ends `other` and the walk goes on
      opts.signal?.addEventListener("abort", () => { clearTimeout(done); res({ code: null, ended: "abort", stderrExcerpt: "" }); }, { once: true });
      setTimeout(() => c.abort(), 20);
    });
    const { r, audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(spawn), { scenario: { "kimi-code/k3": { text: "k" } }, input: { signal: c.signal } });
    expect(r).toMatchObject({ ok: false, aborted: true });
    expect(rows(audit)).toEqual([["agy-cli", "error", "shutdown"]]);
    expect(ompRan()).toBe(false);
  });

  it("manage_task is absent from an agy row when the count is 0", async () => {
    const { audit } = await walk(`${AGY},kimi-code/k3`, fakeAgy(replayAgy("invalid-model")), { scenario: { "kimi-code/k3": { text: "k" } } });
    const ok = await walk(AGY, fakeAgy(replayAgy("text-ok")));
    expect("manage_task" in audit.attempts[0]!).toBe(false);
    expect("manage_task" in ok.audit.attempts[0]!).toBe(false);
  });

  it("a latched guard is checked before the two-file refusal: no row", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit } = await walk(AGY, fakeAgy(replayAgy("text-ok", calls), { latched: true }), { input: { files: ["/tmp/a.png", "/tmp/b.png"] } });
    expect(r).toMatchObject({ ok: false, unavailable: true });
    expect([calls.length, audit.attempts.length]).toEqual([0, 0]);
  });
});

describe("one-shot walk: excludeProviders", () => {
  it("excluding agy-cli from an agy-only chain spawns nothing and fails (the omp check still runs: no agy leg is left)", async () => {
    const calls: AgySpawnCall[] = [];
    const { r, audit, checks } = await walk(AGY, fakeAgy(replayAgy("text-ok", calls)), { input: { excludeProviders: ["agy-cli"] } });
    expect(r.ok).toBe(false);
    expect([calls.length, audit.attempts.length, checks.length]).toEqual([0, 0, 1]);
    expect(ompRan()).toBe(false);
  });

  it("an excluded agy leg is never reached behind a failing omp leg", async () => {
    const calls: AgySpawnCall[] = [];
    const { r } = await walk(`kimi-code/k3,${AGY}`, fakeAgy(replayAgy("text-ok", calls)), { scenario: KIMI_QUOTA, input: { excludeProviders: ["agy-cli"] } });
    expect(r).toMatchObject({ ok: false, error: "all reader legs failed — kimi-code/k3: quota" });
    expect(calls).toHaveLength(0);
  });
});

describe("one-shot walk: omp gates run once, before the first omp leg", () => {
  it("two omp legs around an agy leg: onVersionCheck and onStoreCheck fire exactly once", async () => {
    const { r, checks, stores } = await walk(`kimi-code/k3,${AGY},openai-codex/gpt-6.1-sol`, fakeAgy(replayAgy("invalid-model")),
      { scenario: { ...KIMI_QUOTA, "openai-codex/gpt-6.1-sol": { text: "sol" } } });
    expect(r).toMatchObject({ ok: true, answer: "sol" });
    expect([checks.length, stores.length]).toEqual([1, 1]);
  });

  it("an agy leg that answers before any omp leg: the omp check never runs", async () => {
    const { r, checks, stores } = await walk(`${AGY},kimi-code/k3`, fakeAgy(replayAgy("text-ok")));
    expect(r).toMatchObject({ ok: true, provider: "agy-cli" });
    expect([checks.length, stores.length]).toEqual([0, 0]);
  });
});

// Spec §3.5 result shapes, one test per row. R = the refusal's reason, E = the joined `<provider/id>: <kind>` list.
describe("one-shot walk: result shapes", () => {
  const latched = () => fakeAgy(replayAgy("text-ok"), { latched: true });
  const failing = () => fakeAgy(replayAgy("invalid-model"));
  const answering = () => fakeAgy(replayAgy("text-ok"));
  const rootOverride = () => vi.stubEnv("VITEST", ""); // gateOmpSpawn refuses omp_root_override outside a test run

  it("none refused, no agy leg: today's `all <seat> legs failed — E`", async () => {
    const { r } = await walk("kimi-code/k3", answering(), { scenario: KIMI_QUOTA });
    expect(r).toEqual({ ok: false, provider: "omp", error: "all reader legs failed — kimi-code/k3: quota" });
    expect(probeOutcomeOf(r)).toEqual({ result: "inconclusive", kind: "quota" });
  });

  it("none refused, every leg skipped (only agy legs, latched): unavailable added, no audit row", async () => {
    const { r, audit, checks } = await walk(AGY, latched());
    expect(r).toEqual({ ok: false, provider: "omp", error: `all reader legs failed — ${AGY}: containment`, unavailable: true });
    expect(probeKindOf(r.ok ? "" : r.error)).toBe("containment");
    expect(probeOutcomeOf(r)).toEqual({ result: "inconclusive", kind: "unavailable" });
    expect([audit.attempts.length, checks.length]).toEqual([0, 0]);
  });

  it("none refused, an agy leg skipped and an omp leg failed: no unavailable", async () => {
    const { r } = await walk(`${AGY},kimi-code/k3`, latched(), { scenario: KIMI_QUOTA });
    expect(r).toEqual({ ok: false, provider: "omp", error: `all reader legs failed — ${AGY}: containment; kimi-code/k3: quota` });
  });

  it("none refused, agy attempted and answered: ok", async () => {
    const { r } = await walk(`kimi-code/k3,${AGY}`, answering(), { scenario: KIMI_QUOTA });
    expect(r).toMatchObject({ ok: true, provider: "agy-cli" });
  });

  it("none refused, agy attempted, all failed: `all <seat> legs failed — E`, ending in the last leg's kind", async () => {
    const { r } = await walk(`kimi-code/k3,${AGY}`, failing(), { scenario: KIMI_QUOTA });
    expect(r).toEqual({ ok: false, provider: "omp", error: `all reader legs failed — kimi-code/k3: quota; ${AGY}: model_missing` });
    expect(probeOutcomeOf(r)).toEqual({ result: "model_missing", kind: "model_missing" });
  });

  it("version refused, none attempted: today's early return, unchanged", async () => {
    for (const chain of ["kimi-code/k3", `kimi-code/k3,${AGY}`]) {
      const { r, audit } = await walk(chain, latched(), { version: REFUSED });
      expect(r).toEqual({ ok: false, provider: "omp", error: REFUSED.reason, unavailable: true, omp_check: REFUSED });
      expect(probeOutcomeOf(r)).toEqual({ result: "inconclusive", kind: "unavailable" });
      expect(audit.attempts).toHaveLength(0);
    }
    expect(ompRan()).toBe(false);
  });

  it("version refused, agy attempted and answered: ok; the omp leg is skipped, unaudited", async () => {
    const { r, audit, checks } = await walk(`kimi-code/k3,${AGY}`, answering(), { version: REFUSED });
    expect(r).toMatchObject({ ok: true, provider: "agy-cli" });
    expect(rows(audit)).toEqual([["agy-cli", "ok", undefined]]);
    expect(checks).toEqual([REFUSED]);
    expect(ompRan()).toBe(false);
  });

  it("version refused, agy attempted, all failed: `omp: R` before E, unavailable and omp_check kept", async () => {
    const { r } = await walk(`kimi-code/k3,${AGY}`, failing(), { version: REFUSED });
    expect(r).toEqual({ ok: false, provider: "omp", error: `all reader legs failed — omp: ${REFUSED.reason}; ${AGY}: model_missing`, unavailable: true, omp_check: REFUSED });
    expect(probeKindOf(r.ok ? "" : r.error)).toBe("model_missing");
    expect(probeOutcomeOf(r)).toEqual({ result: "inconclusive", kind: "unavailable" });
  });

  it("gate refused, none attempted: today's `{ error: gate.code }`, unchanged", async () => {
    rootOverride();
    const { r } = await walk(`kimi-code/k3,${AGY}`, latched());
    expect(r).toEqual({ ok: false, provider: "omp", error: "omp_root_override" });
    expect(ompRan()).toBe(false);
  });

  it("gate refused, agy attempted and answered: ok", async () => {
    rootOverride();
    const { r } = await walk(`kimi-code/k3,${AGY}`, answering());
    expect(r).toMatchObject({ ok: true, provider: "agy-cli" });
    expect(ompRan()).toBe(false);
  });

  it("gate refused, agy attempted, all failed: `omp: <gate.code>` before E, unavailable", async () => {
    rootOverride();
    const { r } = await walk(`kimi-code/k3,${AGY}`, failing());
    expect(r).toEqual({ ok: false, provider: "omp", error: `all reader legs failed — omp: omp_root_override; ${AGY}: model_missing`, unavailable: true });
    expect(probeKindOf(r.ok ? "" : r.error)).toBe("model_missing");
    expect(probeOutcomeOf(r)).toEqual({ result: "inconclusive", kind: "unavailable" });
  });
});

describe("oneShotAdapter forwards the agy deps and excludeProviders", () => {
  it("an injected agy dep runs the agy leg; excludeProviders drops it", async () => {
    const cfg = setup({});
    const store = RunStore.openInMemory();
    const calls: AgySpawnCall[] = [];
    const opts = { chain: parseModelChain(AGY), versionCheck: () => OK_VERSION, agy: fakeAgy(replayAgy("text-ok", calls)) };
    const ok = await oneShotAdapter(store, cfg, { correlation_id: "t", role: "reader" }, undefined, opts).answer({ question: "q" });
    expect(ok).toMatchObject({ ok: true, provider: "agy-cli" });
    const ex = await oneShotAdapter(store, cfg, { correlation_id: "t", role: "reader" }, undefined, { ...opts, excludeProviders: ["agy-cli"] }).answer({ question: "q" });
    expect(ex.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("the planner's retry set is unchanged", () => {
  it("containment walks the one-shot chain but is never a planner retry", () => {
    expect(ONESHOT_WALK_KINDS.has("containment")).toBe(true);
    for (const k of RETRYABLE_ERROR_KINDS) expect(ONESHOT_WALK_KINDS.has(k)).toBe(true);
    expect(ONESHOT_WALK_KINDS.size).toBe(RETRYABLE_ERROR_KINDS.size + 1);
    expect(RETRYABLE_ERROR_KINDS.has("containment")).toBe(false);
    expect(mayRetryOf({ kind: "containment", routed: true, usedTool: false, retriedOther: false })).toBe(false);
  });
});

