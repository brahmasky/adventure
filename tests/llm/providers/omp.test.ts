// tests/llm/providers/omp.test.ts
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OMP_ENV_VARS, resolveOmpConfig } from "../../../src/omp/omp-config.js";
import { parseModelChain } from "../../../src/omp/model-string.js";
import { LEG_EXIT_GRACE_MS, ompOneShotArgs, spawnOneShot } from "../../../src/llm/providers/omp.js";
import { childTmpRoot } from "../../../src/run/daemon-tmp.js";
import { GatewayHealthMonitor, installGatewayMonitor } from "../../../src/omp/omp-gateway-health.js";
import { RunStore } from "../../../src/run/run-store.js";
import { gatewayFixtureCalls, setGatewayFixture } from "../../helpers/gateway-fixture.js";
import { recordingSink } from "../../helpers/llm-audit.js";
import { maxLoopGap, slowVersionBin } from "../../helpers/event-loop.js";
import { plantStore } from "../../helpers/planted-store.js";
import { INERT_AGY } from "../../helpers/agy-deps.js";

const FAKE = new URL("../../fixtures/fake-omp.mjs", import.meta.url).pathname;
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
  for (const k of [...OMP_ENV_VARS, "FAKE_OMP_SCENARIO", "FAKE_OMP_ARGV_LOG", "HOUGE_MODEL_ROLES"]) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), "houge-omp-oneshot-"));
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

function setup(scenario: object) {
  const sc = join(dir, "scenario.json");
  writeFileSync(sc, JSON.stringify(scenario));
  process.env.FAKE_OMP_SCENARIO = sc;
  process.env.FAKE_OMP_ARGV_LOG = join(dir, "argv.log");
  return resolveOmpConfig({ HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
}
const argvLog = () => readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("omp one-shot seat — every non-planner LLM call in Houge", () => {
  // The cascade's Tiny call runs on the user's path while Jev and the child start: a synchronous omp --version
  // (0.7–0.8 s live) froze the event loop for every concurrent turn and timer (live gate, 2026-10-09).
  it("the default version check leaves the event loop free while omp answers", async () => {
    const cfg = resolveOmpConfig({ HOUGE_OMP_BIN: slowVersionBin(800), HOUGE_OMP_SANDBOX: "0" });
    const seen: unknown[] = [];
    const { gap } = await maxLoopGap(() => spawnOneShot({ seat: "ticks", chain: [], prompt: "x", correlationId: "c" },
      { cfg, agy: INERT_AGY, audit: recordingSink(), onVersionCheck: (v) => seen.push(v) }));
    expect(seen).toEqual([{ ok: true, version: "18.7.0" }]); // the default check really ran, on the slow binary
    expect(gap).toBeLessThan(400);
  });

  it("returns the first leg's answer and writes exactly one ok audit row with family and request_key", async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "digest ok" } });
    const audit = recordingSink();
    const r = await spawnOneShot(
      { seat: "reader", chain: cfg.reader, prompt: "summarise", correlationId: "tick:test:1" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(r).toMatchObject({ ok: true, answer: "digest ok", provider: "google-antigravity" });
    expect(audit.attempts).toHaveLength(1);
    expect(audit.attempts[0]).toMatchObject({ outcome: "ok", family: "gemini", request_key: "tick:test:1:0", credential_id: 1 });
  });

  it("falls through a quota failure to the next leg and audits both — a dead leg must be visible, not silent", async () => {
    const cfg = setup({
      "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" },
      "kimi-code/k3": { text: "from kimi" }
    });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
    expect(audit.attempts.map((a) => [a.outcome, a.error_kind])).toEqual([["error", "quota"], ["ok", undefined]]);
  });

  // Real omp 18.19.0 texts, captured 2026-11-16 against the scratch gateway (task-7-captured-errors.md).
  it.each([
    ["wrong token", 'auth-gateway 401: {"error":"unauthorized"}', "auth"],
    ["refused", "ECONNREFUSED: Unable to connect. Is the computer able to access the url?", "transport"],
    ["retry budget exhausted", "Retry budget exhausted after 10 retries: ECONNREFUSED: Unable to connect. Is the computer able to access the url?", "transport"]
  ])("a leg that fails with the gateway's %s text calls onGatewayFailure once per leg, kind unchanged", async (_n, errorMessage, kind) => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage }, "kimi-code/k3": { text: "from kimi" } });
    const audit = recordingSink(); let calls = 0;
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayFailure: () => { calls++; } });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
    expect(audit.attempts.map((a) => [a.outcome, a.error_kind])).toEqual([["error", kind], ["ok", undefined]]);
    expect(calls).toBe(1);
  });

  it("two refused legs call onGatewayFailure twice (per leg, not per call)", async () => {
    const errorMessage = "ECONNREFUSED: Unable to connect. Is the computer able to access the url?";
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage }, "kimi-code/k3": { text: "", stopReason: "error", errorMessage }, "*": { text: "third leg" } });
    let calls = 0;
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayFailure: () => { calls++; } });
    expect(r).toMatchObject({ ok: true, answer: "third leg" });
    expect(calls).toBe(2);
  });

  it("a provider quota failure never calls onGatewayFailure", async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" }, "kimi-code/k3": { text: "from kimi" } });
    let calls = 0;
    await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayFailure: () => { calls++; } });
    expect(calls).toBe(0);
  });

  it("a throwing onGatewayFailure never changes the call's outcome", async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?" }, "kimi-code/k3": { text: "from kimi" } });
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayFailure: () => { throw new Error("boom"); } });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
  });

  it.each([
    ["model_refusal", "the request was blocked: refusal"],
    ["other", "the model returned something unexpected"]
  ])("stops the chain on a %s failure — a later leg must never silently answer what this seat refused (spec §8, B8)", async (kind, errorMessage) => {
    const cfg = setup({
      "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage },
      "kimi-code/k3": { text: "from kimi" }
    });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(r.ok).toBe(false);
    expect(audit.attempts.map((a) => [a.model, a.error_kind])).toEqual([["gemini-3.8-flash", kind]]);
    expect(argvLog()).toHaveLength(1);
  });

  it("classifies a bad model from stderr when omp exits 1 with empty stdout, then the next leg serves", async () => {
    const cfg = setup({
      "google-antigravity/gemini-3.8-flash": { exit: 1, stderr: 'Model "x" not found' },
      "kimi-code/k3": { text: "from kimi" }
    });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
    expect(audit.attempts.map((a) => [a.outcome, a.error_kind])).toEqual([["error", "model_missing"], ["ok", undefined]]);
  });

  it("falls through a model omp refuses at process start (live 18.4.4 stderr: Model \"…\" not found + hint) to the next leg", async () => {
    const cfg = setup({ rpcBadModelAtStart: ["google-antigravity/gemini-3.8-flash"], "kimi-code/k3": { text: "from kimi" } });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(r).toMatchObject({ ok: true, answer: "from kimi" });
    expect(audit.attempts.map((a) => [a.model, a.outcome, a.error_kind])).toEqual([["gemini-3.8-flash", "error", "model_missing"], ["k3", "ok", undefined]]);
  });

  it("loads the one-shot config overlay: --config <file> follows the profile", () => {
    const cfg = resolveOmpConfig({});
    const args = ompOneShotArgs(cfg, cfg.reader[0]!, [], "/x/c.yml");
    expect(args.slice(args.indexOf("--config"), args.indexOf("--config") + 2)).toEqual(["--config", "/x/c.yml"]);
  });

  it("keeps the gateway client token out of the leg env (omp reads its profile file) and reports it present", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    const seen: boolean[] = [];
    await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayToken: (m) => seen.push(m) });
    expect(argvLog()[0].envKeys).not.toContain("HOUGE_OMP_GATEWAY_TOKEN"); // task 14: omp reads the token from its profile file
    expect(argvLog()[0].argv).toContain("--config");
    expect(seen).toEqual([false]);
  });

  it("with no client token file spawns nothing, audits a spawn error omp_gateway_token_missing, and reports it missing once", async () => {
    vi.stubEnv("HOUGE_OMP_ROOT", mkdtempSync(join(tmpdir(), "houge-omp-empty-root-")));
    try {
      const cfg = setup({ "*": { text: "ok" } });
      const audit = recordingSink(); const seen: boolean[] = [];
      const r = await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }), onGatewayToken: (m) => seen.push(m) });
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.error).toContain("spawn");
      expect(existsSync(join(dir, "argv.log"))).toBe(false); // nothing spawned
      expect(audit.attempts.map((a) => [a.outcome, a.error_kind])).toEqual([["error", "spawn"]]);
      expect(seen).toEqual([true]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("runs the one-shot with TMPDIR=<cache>/children — a sibling of the clean rooms, never their parent", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(argvLog()[0].tmpdir).toBe(childTmpRoot());
  });

  it("never hands a one-shot seat a daemon secret: its env is the allowlist, not process.env (ADR 0015, testing I-1)", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    process.env.HOUGE_TEST_CANARY_SECRET = "canary-oneshot";
    try {
      await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    } finally { delete process.env.HOUGE_TEST_CANARY_SECRET; }
    const [call] = argvLog();
    expect(call.envKeys).toContain("FAKE_OMP_SCENARIO"); // the passthrough reached it: the log really lists the child's env
    expect(call.envKeys).not.toContain("HOUGE_TEST_CANARY_SECRET");
  });

  it("delivers the prompt on stdin, never argv, and disables every tool and extension", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "--help me", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    const [call] = argvLog();
    expect(call.stdin).toBe("--help me");
    expect(call.argv).not.toContain("--help me");
    for (const f of ["-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules"]) expect(call.argv).toContain(f);
    expect(call.argv.slice(call.argv.indexOf("--profile"), call.argv.indexOf("--profile") + 2)).toEqual(["--profile", "houge"]);
  });

  it("marks family_collapse on a reader leg that shares the planner's family (D10: proceed, but audited)", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    const audit = recordingSink();
    await spawnOneShot(
      { seat: "reader", chain: parseModelChain("kimi-code/k3"), prompt: "x", correlationId: "c", plannerFamily: "kimi" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(audit.attempts[0]).toMatchObject({ outcome: "ok", family_collapse: true });
  });

  // Spec 2026-10-06 §8: D10 becomes a skip rule in resolved mode (the default). The wall between planner and reader holds
  // when the reader's model is from another family, so a reader chain that starts on the planner's family must run its
  // cross-family candidates first.
  it("D10 skip rule: a reader chain that starts on the planner's family runs its cross-family candidates first", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    const audit = recordingSink();
    await spawnOneShot(
      { seat: "reader", chain: parseModelChain("anthropic/claude-opus-5-5:low,google-antigravity/gemini-3.8-flash:low,kimi-code/k3:low"),
        prompt: "x", correlationId: "c", plannerFamily: "claude" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(argvLog().map((c: { argv: string[] }) => c.argv[c.argv.indexOf("--model") + 1])).toEqual(["google-antigravity/gemini-3.8-flash"]);
    expect(audit.attempts[0]).toMatchObject({ outcome: "ok", family: "gemini" });
    expect(audit.attempts[0]?.family_collapse).toBeUndefined();
  });

  it("D10 skip rule: once every cross-family leg has failed, the same-family leg still answers, flagged family_collapse", async () => {
    const cfg = setup({
      "google-antigravity/gemini-3.8-flash": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" },
      "kimi-code/k3": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" },
      "anthropic/claude-opus-5-5": { text: "from claude" }
    });
    const audit = recordingSink();
    const r = await spawnOneShot(
      { seat: "reader", chain: parseModelChain("anthropic/claude-opus-5-5:low,google-antigravity/gemini-3.8-flash:low,kimi-code/k3:low"),
        prompt: "x", correlationId: "c", plannerFamily: "claude" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(r).toMatchObject({ ok: true, answer: "from claude" });
    expect(audit.attempts.map((a) => [a.model, a.outcome, a.family_collapse]))
      .toEqual([["gemini-3.8-flash", "error", undefined], ["k3", "error", undefined], ["claude-opus-5-5", "ok", true]]);
  });

  it("D10 skip rule: when every candidate shares the planner's family, the order stands and every leg is flagged", async () => {
    const cfg = setup({ "kimi-code/k3": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" }, "kimi-code/k3-256k": { text: "ok" } });
    const audit = recordingSink();
    await spawnOneShot(
      { seat: "reader", chain: parseModelChain("kimi-code/k3:low,kimi-code/k3-256k:low"), prompt: "x", correlationId: "c", plannerFamily: "kimi" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(audit.attempts.map((a) => [a.model, a.family_collapse])).toEqual([["k3", true], ["k3-256k", true]]);
  });

  it("only the reader seat is reordered: any other seat runs its chain as listed", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    await spawnOneShot(
      { seat: "chair", chain: parseModelChain("anthropic/claude-opus-5-5:low,google-antigravity/gemini-3.8-flash:low"), prompt: "x", correlationId: "c", plannerFamily: "claude" },
      { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(argvLog().map((c: { argv: string[] }) => c.argv[c.argv.indexOf("--model") + 1])).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("HOUGE_MODEL_ROLES=static keeps the reader chain's order exactly, flagging the same-family leg as before stage A (§4.3)", async () => {
    process.env.HOUGE_MODEL_ROLES = "static"; // restored by this file's afterEach
    const cfg = setup({ "*": { text: "ok" } });
    const audit = recordingSink();
    await spawnOneShot(
      { seat: "reader", chain: parseModelChain("anthropic/claude-opus-5-5:low,google-antigravity/gemini-3.8-flash:low"), prompt: "x", correlationId: "c", plannerFamily: "claude" },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) }
    );
    expect(argvLog().map((c: { argv: string[] }) => c.argv[c.argv.indexOf("--model") + 1])).toEqual(["anthropic/claude-opus-5-5"]);
    expect(audit.attempts[0]).toMatchObject({ outcome: "ok", family: "claude", family_collapse: true });
  });

  it("refuses every leg when omp cannot report a version", async () => {
    const cfg = setup({ "*": { text: "ok" } });
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c" },
      { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: false, kind: "no_version" as const, version: null, reason: "omp --version printed no version" }) });
    expect(r).toMatchObject({ ok: false, unavailable: true });
  });

  // The timeout is per leg, so it must also fit the NEXT leg's node start on a loaded machine (300 ms failed 7/8 runs under
  // CPU load, final review C4): 2 s still ends the 30 s hang far below the test timeout.
  it("times out a hung leg and moves on", { timeout: 20_000 }, async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { sleepMs: 30_000, text: "late" }, "kimi-code/k3": { text: "on time" } });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c", timeoutMs: 2_000 }, { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(r).toMatchObject({ ok: true, answer: "on time" });
    expect(audit.attempts[0]).toMatchObject({ outcome: "error", error_kind: "timeout" });
  });

  // Daemon shutdown (live 2026-10-02: a 7–13 s tick call outlived launchd's 40 s ExitTimeOut). The stop aborts the
  // in-flight leg. The leg ran, so it is audited, as error{shutdown}: the one kind the llm_leg_failing sweep
  // ignores (a provider's own "aborted" error still counts).
  it("an abort kills the in-flight leg at once, tries no later leg and audits it as shutdown", { timeout: 20_000 }, async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { sleepMs: 30_000, text: "late" }, "kimi-code/k3": { text: "next" } });
    const audit = recordingSink();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const t0 = Date.now();
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c", timeoutMs: 10_000, signal: controller.signal },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(Date.now() - t0).toBeLessThan(300 + LEG_EXIT_GRACE_MS + 1_500);
    expect(r).toMatchObject({ ok: false, aborted: true });
    expect(audit.attempts).toHaveLength(1);
    expect(audit.attempts[0]).toMatchObject({ outcome: "error", error_kind: "shutdown", model: "gemini-3.8-flash", leg_index: 0 });
    expect(argvLog()).toHaveLength(1);
  });

  it("after an abort, the child's later exit arms no second group kill (its pid may be reused by then)", { timeout: 20_000 }, async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { sleepMs: 30_000, text: "late" } });
    const kill = vi.spyOn(process, "kill");
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      await spawnOneShot({ seat: "reader", chain: cfg.reader.slice(0, 1), prompt: "x", correlationId: "c", timeoutMs: 10_000, signal: controller.signal },
        { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
      await new Promise((res) => setTimeout(res, LEG_EXIT_GRACE_MS + 500));
      const groupKills = kill.mock.calls.filter(([pid]) => typeof pid === "number" && pid < 0);
      expect(groupKills).toHaveLength(1);
    } finally {
      kill.mockRestore();
    }
  });

  it("an already-aborted call spawns nothing, not even the version check", async () => {
    const cfg = setup({ "google-antigravity/gemini-3.8-flash": { text: "never" } });
    const audit = recordingSink();
    let checked = 0;
    const r = await spawnOneShot({ seat: "reader", chain: cfg.reader, prompt: "x", correlationId: "c", signal: AbortSignal.abort() },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => { checked += 1; return { ok: true, version: "18.4.4" }; } });
    expect(r).toMatchObject({ ok: false, aborted: true });
    expect(checked).toBe(0);
    expect(audit.attempts).toEqual([]);
    expect(existsSync(join(dir, "argv.log"))).toBe(false);
  });

  /** A fake omp that leaves a grandchild holding its stdout (a lingering helper); the grandchild writes its pid. */
  function lingeringBin(body: string): { cfg: ReturnType<typeof resolveOmpConfig>; pidFile: string } {
    const bin = join(dir, "omp-linger.sh"); const pidFile = join(dir, "helper.pid");
    writeFileSync(bin, `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\ncat >/dev/null\n${body}\n`); chmodSync(bin, 0o755);
    return { cfg: resolveOmpConfig({ HOUGE_OMP_BIN: bin, HOUGE_OMP_SANDBOX: "0" }), pidFile };
  }
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const ANSWER = `echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"stopReason":"stop","model":"k3","provider":"kimi-code"}}'`;

  it("settles on omp's exit plus a bounded grace when a helper still holds stdout — the poll loop is never frozen by it (B11)", async () => {
    const { cfg, pidFile } = lingeringBin(`${ANSWER}\nexit 0`);
    const t0 = Date.now();
    const r = await spawnOneShot({ seat: "ticks", chain: parseModelChain("kimi-code/k3"), prompt: "x", correlationId: "c", timeoutMs: 5_000 },
      { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(Date.now() - t0).toBeLessThan(LEG_EXIT_GRACE_MS + 4_000); // the helper lives 30 s
    expect(r).toMatchObject({ ok: true, answer: "ok" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false); // the helper that held the pipe was killed with omp's process group
  });

  it("a hung leg is bounded by timeout plus grace and its whole process group is killed (B11)", async () => {
    const { cfg, pidFile } = lingeringBin("sleep 30");
    const t0 = Date.now();
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "ticks", chain: parseModelChain("kimi-code/k3"), prompt: "x", correlationId: "c", timeoutMs: 2_000 },
      { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(Date.now() - t0).toBeLessThan(2_000 + LEG_EXIT_GRACE_MS + 3_000); // the leg sleeps 30 s
    expect(r.ok).toBe(false);
    expect(audit.attempts[0]).toMatchObject({ outcome: "error", error_kind: "timeout" });
    expect(existsSync(pidFile)).toBe(true);
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("an abort kills the leg's whole process group: a helper holding its stdout dies with it", async () => {
    const { cfg, pidFile } = lingeringBin("sleep 30");
    const controller = new AbortController();
    const until = Date.now() + 3_000;
    const started = (async () => { while (!existsSync(pidFile) && Date.now() < until) await new Promise((res) => setTimeout(res, 20)); controller.abort(); })();
    const r = await spawnOneShot({ seat: "ticks", chain: parseModelChain("kimi-code/k3"), prompt: "x", correlationId: "c", timeoutMs: 10_000, signal: controller.signal },
      { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    await started;
    expect(r).toMatchObject({ ok: false, aborted: true });
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });
});

describe("one-shot seat — planner store check (ADR 0032 D11)", () => {
  it("a login in the planner store refuses the call with that reason, reports it, and spawns nothing", async () => {
    const cfg = setup({ "kimi-code/k3": { text: "must not run" } });
    const root = join(dir, "omp-root");
    const { mkdirSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
    mkdirSync(join(root, "profiles", "houge", "agent"), { recursive: true });
    mkdirSync(join(root, "profiles", "houge-gateway"), { recursive: true });
    writeFileSync(join(root, "profiles", "houge-gateway", "houge-client.token"), "test-gateway-token-0123456789", { mode: 0o600 });
    const db = new DatabaseSync(join(root, "profiles", "houge", "agent", "agent.db"));
    db.exec("CREATE TABLE auth_credentials (id TEXT PRIMARY KEY, provider TEXT, data TEXT, disabled_cause TEXT, updated_at INTEGER)");
    db.exec("INSERT INTO auth_credentials VALUES ('a','anthropic','{}',NULL,1)");
    db.close();
    const prev = process.env.HOUGE_OMP_ROOT; process.env.HOUGE_OMP_ROOT = root;
    const audit = recordingSink(); const seen: unknown[] = [];
    try {
      const r = await spawnOneShot({ seat: "ticks", chain: parseModelChain("kimi-code/k3"), prompt: "x", correlationId: "c" },
        { cfg, agy: INERT_AGY, audit, versionCheck: () => ({ ok: true, version: "18.4.4" }), onStoreCheck: (v) => seen.push(v) });
      expect(r).toMatchObject({ ok: false, error: "omp_planner_store_has_credentials" });
      expect(seen).toMatchObject([{ ok: false, reason: "omp_planner_store_has_credentials" }]);
      expect(audit.attempts).toHaveLength(0);
      expect(existsSync(join(dir, "argv.log"))).toBe(false); // the fake omp never ran
    } finally { if (prev === undefined) delete process.env.HOUGE_OMP_ROOT; else process.env.HOUGE_OMP_ROOT = prev; }
  });

  describe("with the daemon's gateway monitor installed (no hook passed)", () => {
    let store: RunStore;
    beforeEach(() => { store = RunStore.openInMemory(); });
    let installed: GatewayHealthMonitor | null = null;
    afterEach(() => { installed?.close(); installed = null; installGatewayMonitor(null); store.close(); vi.unstubAllEnvs(); });
    const install = (cfg: ReturnType<typeof setup>) => { installed = new GatewayHealthMonitor({ store, cfg, root: process.env.HOUGE_OMP_ROOT!, ompVersion: () => null }); installGatewayMonitor(installed); };

    it("a missing client token opens omp_gateway_token_missing, and a present one resolves it", async () => {
      const cfg = setup({ "*": { text: "ok" } }); install(cfg);
      const empty = mkdtempSync(join(tmpdir(), "houge-omp-empty-root-"));
      const real = process.env.HOUGE_OMP_ROOT!;
      vi.stubEnv("HOUGE_OMP_ROOT", empty);
      await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
      expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["omp_gateway_token_missing"]);
      vi.stubEnv("HOUGE_OMP_ROOT", real);
      await spawnOneShot({ seat: "ticks", chain: cfg.ticks, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
      expect(store.listOpenIncidents()).toEqual([]);
    });

    it("a leg that fails on the gateway runs the monitor's forced check; and a down gateway opens omp_gateway_down", async () => {
      const cfg = setup({ "*": { text: "", stopReason: "error", errorMessage: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?" } }); install(cfg);
      setGatewayFixture({ mode: "down" });
      await spawnOneShot({ seat: "ticks", chain: cfg.ticks.slice(0, 1), prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ({ ok: true, version: "18.4.4" }) });
      await vi.waitFor(() => expect(store.listOpenIncidents().map((i) => i.kind)).toContain("omp_gateway_down"));
      expect(gatewayFixtureCalls().some((c) => c.endsWith("/v1/models"))).toBe(true);
    });
  });
});

describe("one-shot seat — every spawn is gated (ADR 0032 5.1 m: fresh store check, routing written, no root override)", () => {
  const ok = { ok: true as const, version: "18.4.4" };
  const chain = () => parseModelChain("kimi-code/k3");
  function ownRoot(): string {
    const root = join(dir, "omp-root-gate");
    mkdirSync(join(root, "profiles", "houge-gateway"), { recursive: true });
    writeFileSync(join(root, "profiles", "houge-gateway", "houge-client.token"), "test-gateway-token-0123456789", { mode: 0o600 });
    return root;
  }
  const withRoot = async (root: string, fn: () => Promise<void>) => {
    const prev = process.env.HOUGE_OMP_ROOT; process.env.HOUGE_OMP_ROOT = root;
    try { await fn(); } finally { if (prev === undefined) delete process.env.HOUGE_OMP_ROOT; else process.env.HOUGE_OMP_ROOT = prev; }
  };
  afterEach(() => { vi.unstubAllEnvs(); });

  it("a login planted between two calls inside 60 s refuses the second: no ok memo on a spawn path", async () => {
    const cfg = setup({ "kimi-code/k3": { text: "fine" } });
    const root = ownRoot();
    await withRoot(root, async () => {
      const call = () => spawnOneShot({ seat: "ticks", chain: chain(), prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ok });
      expect(await call()).toMatchObject({ ok: true });
      plantStore(root, 1);
      expect(await call()).toMatchObject({ ok: false, error: "omp_planner_store_has_credentials" });
    });
  });

  it("outside a test run a set HOUGE_OMP_ROOT refuses the call and spawns nothing", async () => {
    const cfg = setup({ "kimi-code/k3": { text: "must not run" } });
    vi.stubEnv("VITEST", "");
    const r = await spawnOneShot({ seat: "ticks", chain: chain(), prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ok });
    expect(r).toMatchObject({ ok: false, error: "omp_root_override" });
    expect(existsSync(join(dir, "argv.log"))).toBe(false);
  });

  it("staged with rows present writes the routing file before the leg spawns", async () => {
    const base = setup({ "kimi-code/k3": { text: "routed" } });
    const cfg = { ...base, logins: "staged" as const };
    const root = ownRoot(); plantStore(root, 2);
    await withRoot(root, async () => {
      const r = await spawnOneShot({ seat: "ticks", chain: chain(), prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ok });
      expect(r).toMatchObject({ ok: true });
      expect(readFileSync(join(root, "profiles", "houge", "agent", "models.yml"), "utf8")).toContain("baseUrl:");
    });
  });

  it("a routing write that fails refuses the call: no leg runs on local logins", async () => {
    const cfg = { ...setup({ "kimi-code/k3": { text: "must not run" } }), logins: "staged" as const };
    const root = ownRoot(); plantStore(root, 2);
    mkdirSync(join(root, "profiles", "houge", "agent", "models.yml"), { recursive: true }); // a file cannot be renamed over a directory
    await withRoot(root, async () => {
      const r = await spawnOneShot({ seat: "ticks", chain: chain(), prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: () => ok });
      expect(r).toMatchObject({ ok: false, error: "omp_routing_write_failed" });
      expect(existsSync(join(dir, "argv.log"))).toBe(false);
    });
  });
});
