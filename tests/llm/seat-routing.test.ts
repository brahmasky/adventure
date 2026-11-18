// tests/llm/seat-routing.test.ts
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { familyOf, parseModelChain } from "../../src/omp/model-string.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import { judgeSeat, oneShotAdapter, seatBudgetMs, seatChain, tickSeat } from "../../src/llm/registry.js";
import { RunStore } from "../../src/run/run-store.js";
import { LEG_EXIT_GRACE_MS, OMP_AUDIO_REFUSED, spawnOneShot } from "../../src/llm/providers/omp.js";
import { FAKE_OMP_BIN, pinOmpEnv } from "../helpers/omp-env.js";
import { INERT_AGY } from "../helpers/agy-deps.js";
// A Tiny/Reader chain ends on an agy leg; where omp is refused the walk would reach it, so tests latch it off (skipped, unaudited).
const AGY_OFF = { ...INERT_AGY, latched: () => true };

pinOmpEnv();

describe("seat routing — which subscription model serves each non-planner call (spec §8)", () => {
  const cfg = resolveOmpConfig({});
  it("puts the high-volume reader on Kimi first, Gemini Flash (agy) last, and never on the planner's first model", () => {
    expect(seatChain(cfg, "reader")[0]?.model).toBe("k3");
    expect(seatChain(cfg, "reader").at(-1)).toMatchObject({ provider: "agy-cli", model: "gemini-3.8-flash" });
    expect(seatChain(cfg, "reader").map((m) => m.model)).not.toContain(cfg.planner[0]?.model);
  });
  it("runs memory ticks on k3 at low effort, Gemini Flash (agy) behind it", () => {
    expect(seatChain(cfg, "distill")).toEqual([{ provider: "kimi-code", model: "k3", effort: "low" }, { provider: "agy-cli", model: "gemini-3.8-flash", effort: "low" }]);
    for (const role of ["consolidate", "extract", "attribution", "frame", "verify"] as const) expect(seatChain(cfg, role)).toEqual(cfg.ticks);
  });
  it("keeps the reviewer on a different family from the codex writer", () => {
    expect(seatChain(cfg, "reviewer").map(familyOf)).not.toContain("gpt");
  });
  it("gives each judge seat exactly ONE string by index — a judge never falls back to another model (quorum diversity)", () => {
    expect(cfg.judges.map((_, i) => judgeSeat(cfg, i))).toEqual(cfg.judges.map((m) => [m]));
    expect(judgeSeat(cfg, cfg.judges.length)).toEqual([]);
  });
  it("puts the panel chair on cfg.chair and the photo reader on cfg.media", () => {
    expect(seatChain(cfg, "chair")).toEqual(cfg.chair);
    expect(seatChain(cfg, "media_transcribe")).toEqual(cfg.media);
  });
  // Decision 14 (Rev 4): the cascade runs on the Tiny role, the cheap chain, never the planner's
  it("runs the cascade on the Tiny chain (cfg.ticks)", () => {
    expect(seatChain(cfg, "cascade")).toEqual(cfg.ticks);
  });
  // Stage B §3: the lane seat has no default chain. A caller that forgot `opts.chain` must fail loudly, never fall to the
  // Tiny chain (cfg.ticks) and answer Paco on the wrong model.
  it("refuses a lane call without its chain", () => {
    expect(() => seatChain(cfg, "lane")).toThrow(/lane seat needs its chain/);
  });
  it("refuses to route the codex writer through omp", () => {
    expect(() => seatChain(cfg, "writer")).toThrow(/codex/);
  });
  it("budgets a seat for every leg timing out, so the runner cap never kills a healthy fall-through", () => {
    expect(seatBudgetMs(cfg, "reader")).toBe(cfg.reader.length * cfg.oneshotTimeoutMs);
  });
});

describe("oneShotAdapter — the audited one-shot call every seat makes", () => {
  let dir: string;
  let store: RunStore;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "houge-seat-")); store = RunStore.openInMemory(); });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  function fakeCfg(scenario: object) {
    writeFileSync(join(dir, "s.json"), JSON.stringify(scenario));
    process.env.FAKE_OMP_SCENARIO = join(dir, "s.json");
    process.env.FAKE_OMP_ARGV_LOG = join(dir, "argv.log");
    return resolveOmpConfig({ HOUGE_OMP_BIN: FAKE_OMP_BIN, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
  }
  const argv = () => readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string });

  it("folds the system prompt ahead of the question on stdin and audits the leg under the scope's role", async () => {
    const cfg = fakeCfg({ "*": { text: "fine" } });
    const r = await oneShotAdapter(store, cfg, { correlation_id: "tick:t", role: "distill" }).answer({ question: "Q", system: "S" });
    expect(r).toMatchObject({ ok: true, answer: "fine" });
    expect(argv()[0]?.stdin).toBe("S\n\nQ");
    expect(argv()[0]?.argv).toContain("kimi-code/k3");
    const rows = store.getLedgerEventsByCorrelation("tick:t").filter((e) => e.event_type === "llm_attempt");
    expect(rows.map((e) => e.payload)).toEqual([expect.objectContaining({ role: "distill", outcome: "ok", family: "kimi" })]);
  });
  // Decision 14: the cascade's 20 s is a bound on the whole Tiny chain. A per-leg timeout alone would let a hung first
  // leg hand the user a second full leg, and cutting the leg from outside would audit it as `shutdown`, which the
  // llm_leg_failing sweep ignores. The chain deadline times the leg out honestly and starts no later leg.
  it("deadlineMs bounds the whole chain: the hung leg is audited timeout at the deadline and no later leg starts", { timeout: 20_000 }, async () => {
    const cfg = fakeCfg({ "kimi-code/k3": { sleepMs: 30_000, text: "late" }, "google-antigravity/gemini-3.8-flash": { text: "never asked" } });
    const tiny = { ...cfg, oneshotTimeoutMs: 5_000, ticks: parseModelChain("kimi-code/k3:low,google-antigravity/gemini-3.8-flash:low") };
    const t0 = Date.now();
    const r = await oneShotAdapter(store, tiny, { correlation_id: "cli:cascade", role: "cascade" }, undefined, { deadlineMs: 1_500 })
      .answer({ question: "Q", system: "S" });
    expect(Date.now() - t0).toBeLessThan(1_500 + LEG_EXIT_GRACE_MS + 2_000);
    expect(r.ok).toBe(false);
    expect(argv()).toHaveLength(1);
    const rows = store.getLedgerEventsByCorrelation("cli:cascade").filter((e) => e.event_type === "llm_attempt");
    expect(rows.map((e) => e.payload)).toEqual([expect.objectContaining({ role: "cascade", outcome: "error", error_kind: "timeout", model: "k3" })]);
  });

  // Stage B §4: the verdict → model-call join must hold on whichever leg answered, so every leg's attempt carries routed_by
  // (the planner's supervisor stamps only the first; a lane's compose may fall through to its second Fast candidate).
  it("routed_by rides on every leg's attempt row", async () => {
    const cfg = fakeCfg({ "anthropic/claude-sonnet-5-5": { text: "", stopReason: "error", errorMessage: "429 usage limit reached" },
      "google-antigravity/gemini-3.8-flash": { text: "ok" } });
    const chain = parseModelChain("anthropic/claude-sonnet-5-5:low,google-antigravity/gemini-3.8-flash:low");
    const r = await oneShotAdapter(store, cfg, { correlation_id: "cli:lane", role: "lane" }, undefined, { chain, routed_by: "jv_1" }).answer({ question: "Q" });
    expect(r).toMatchObject({ ok: true, answer: "ok" });
    const rows = store.getLedgerEventsByCorrelation("cli:lane").filter((e) => e.event_type === "llm_attempt").map((e) => e.payload);
    expect(rows.map((p) => [p.role, p.model, p.outcome, p.routed_by])).toEqual([["lane", "claude-sonnet-5-5", "error", "jv_1"], ["lane", "gemini-3.8-flash", "ok", "jv_1"]]);
  });
  // Spec 2026-11-18 §3.3: answer/compose answer Paco directly like a planner turn; a hand-set chain must never reach agy-cli.
  it("answer with an explicit agy-only chain spawns nothing and fails", async () => {
    const cfg = fakeCfg({ "*": { text: "never" } });
    const chain = parseModelChain("agy-cli/gemini-3.1-pro:low");
    const r = await oneShotAdapter(store, cfg, { correlation_id: "cli:ans", role: "answer" }, undefined, { chain, agy: INERT_AGY }).answer({ question: "Q" });
    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, "argv.log"))).toBe(false);
    expect(store.getLedgerEventsByCorrelation("cli:ans").filter((e) => e.event_type === "llm_attempt")).toEqual([]);
  });
  it("compose drops the agy leg from a mixed chain and runs the rest", async () => {
    const cfg = fakeCfg({ "*": { text: "fine" } });
    const chain = parseModelChain("agy-cli/gemini-3.1-pro:low,kimi-code/k3:low");
    const r = await oneShotAdapter(store, cfg, { correlation_id: "cli:cmp", role: "compose" }, undefined, { chain, agy: INERT_AGY }).answer({ question: "Q" });
    expect(r).toMatchObject({ ok: true, answer: "fine" });
    expect(argv()[0]?.argv).toContain("kimi-code/k3");
    // no agy leg was even attempted: an unfiltered chain would audit a failed agy-cli attempt before kimi
    const rows = store.getLedgerEventsByCorrelation("cli:cmp").filter((e) => e.event_type === "llm_attempt").map((e) => e.payload as { provider: string });
    expect(rows.map((p) => p.provider)).toEqual(["kimi-code"]);
  });
  it("a lane call with no chain option rejects before any leg runs", async () => {
    const cfg = fakeCfg({ "*": { text: "never" } });
    await expect(oneShotAdapter(store, cfg, { correlation_id: "cli:lane2", role: "lane" }).answer({ question: "Q" })).rejects.toThrow(/lane seat/);
    expect(existsSync(join(dir, "argv.log"))).toBe(false);
  });

  it("an omp that cannot be asked opens ONE omp_unavailable incident per check kind and leaves no audit row", async () => {
    const cfg = fakeCfg({ "*": { text: "never" } });
    const refuse = () => ({ ok: false as const, kind: "not_runnable" as const, version: null, reason: "omp not runnable" });
    const seat = oneShotAdapter(store, cfg, { correlation_id: "tick:v", role: "extract" }, undefined, { agy: AGY_OFF, versionCheck: refuse });
    for (let i = 0; i < 3; i += 1) expect(await seat.answer({ question: "q" })).toMatchObject({ ok: false, unavailable: true });
    const open = store.listOpenIncidents().filter((i) => i.kind === "omp_unavailable");
    expect(open.map((i) => i.subject)).toEqual(["omp:not_runnable"]);
    expect(store.getLedgerEventsByCorrelation("tick:v").filter((e) => e.event_type === "llm_attempt")).toEqual([]);
  });

  it("fix round 2: an unavailable omp opens + alerts, a later good check clears it silently; a recurrence inside the quiet window is recorded, not re-paged (B3)", async () => {
    const cfg = fakeCfg({ "*": { text: "fine" } });
    process.env.HOUGE_TELEGRAM_CHAT_ID = "777";
    try {
      const refuse = () => ({ ok: false as const, kind: "not_runnable" as const, version: null, reason: "omp not runnable" });
      const pass = () => ({ ok: true as const, version: "18.7.0" });
      const seat = (versionCheck: typeof refuse | typeof pass) => oneShotAdapter(store, cfg, { correlation_id: "tick:c", role: "extract" }, undefined, { agy: AGY_OFF, versionCheck }).answer({ question: "q" });
      const alerts = () => { const out: string[] = []; for (let n = store.claimNextNotification("x", 30); n; n = store.claimNextNotification(`x${out.length}`, 30)) out.push(String(n.payload.text)); return out; };
      await seat(refuse);
      await seat(refuse);
      expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["omp_unavailable"]);
      expect(alerts()).toHaveLength(1);
      await seat(pass);
      expect(store.listOpenIncidents()).toEqual([]);
      expect(alerts()).toEqual([]); // cleared silently
      await seat(refuse);
      expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["omp_unavailable"]);
      expect(alerts()).toEqual([]); // flap damping (ALERT_REOPEN_QUIET_MS): a later recurrence pages again (tests/run/incident-alert.test.ts)
    } finally {
      delete process.env.HOUGE_TELEGRAM_CHAT_ID;
    }
  });

  it("I2: a check that never READ a version opens omp_unavailable — even when the reason text looks like a version", async () => {
    const cfg = fakeCfg({ "*": { text: "never" } });
    const refuse = () => ({ ok: false as const, kind: "not_runnable" as const, version: null, reason: "omp not runnable" });
    await oneShotAdapter(store, cfg, { correlation_id: "tick:u", role: "extract" }, undefined, { agy: AGY_OFF, versionCheck: refuse }).answer({ question: "q" });
    expect(store.listOpenIncidents().map((i) => [i.kind, i.subject])).toEqual([["omp_unavailable", "omp:not_runnable"]]);
  });

  it("I2: a refused check carries a structured omp_check out of spawnOneShot (no regex over the error text)", async () => {
    const cfg = fakeCfg({ "*": { text: "never" } });
    const refuse = () => ({ ok: false as const, kind: "no_version" as const, version: null, reason: "printed nothing" });
    const r = await oneShotAdapter(store, cfg, { correlation_id: "tick:s", role: "extract" }, undefined, { agy: AGY_OFF, versionCheck: refuse }).answer({ question: "q" });
    expect(r).toMatchObject({ ok: false, unavailable: true, omp_check: { kind: "no_version" } });
  });

  it("M7: every tick call runs under its own tick:<name>:<uuid> correlation (spec §8)", async () => {
    fakeCfg({ "*": { text: "fine" } });
    Object.assign(process.env, { HOUGE_OMP_BIN: FAKE_OMP_BIN, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
    const seat = tickSeat(store, "episodic_distill", "distill");
    expect(await seat({ question: "q", system: "s" })).toEqual({ ok: true, answer: "fine" });
    await seat({ question: "q", system: "s" });
    const ids = store.getLedgerEvents().filter((e) => e.event_type === "llm_attempt").map((e) => e.correlation_id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^tick:episodic_distill:[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(2);
  });

  // A /models override must reach the daemon's ticks without a restart: tickSeat reads its chains at call time.
  it("a tick seat runs on the chains its resolver hands it at call time", async () => {
    fakeCfg({ "*": { text: "fine" } });
    Object.assign(process.env, { HOUGE_OMP_BIN: FAKE_OMP_BIN, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
    let ticks = parseModelChain("kimi-code/k3:low");
    const seat = tickSeat(store, "episodic_distill", "distill", process.env, () => ({ ...staticRoleChains(), ticks }));
    await seat({ question: "q", system: "s" });
    ticks = parseModelChain("openai-codex/gpt-6.1-sol:low");
    await seat({ question: "q", system: "s" });
    expect(argv().map((c) => c.argv[c.argv.indexOf("--model") + 1])).toEqual(["kimi-code/k3", "openai-codex/gpt-6.1-sol"]);
  });

  it("a tick call under the daemon's stop spawns nothing and records no attempt (a shutdown is not a failing leg)", async () => {
    fakeCfg({ "*": { text: "fine" } });
    Object.assign(process.env, { HOUGE_OMP_BIN: FAKE_OMP_BIN, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
    const seat = tickSeat(store, "episodic_distill", "distill");
    expect(await seat({ question: "q", system: "s", signal: AbortSignal.abort() })).toEqual({ ok: false });
    expect(existsSync(join(dir, "argv.log"))).toBe(false);
    expect(store.getLedgerEvents().filter((e) => e.event_type === "llm_attempt")).toEqual([]);
  });

  it("M4: audio never reaches omp — an audio/* attachment is refused code-owned at the adapter, and an audio file at spawnOneShot", async () => {
    const cfg = fakeCfg({ "*": { text: "invented transcript" } });
    const seat = oneShotAdapter(store, cfg, { correlation_id: "tick:a", role: "reader" });
    expect(await seat.answer({ question: "q", media: { path: "/tmp/houge-media-x/media.opus", mime: "audio/ogg" } })).toEqual({ ok: false, provider: "omp", error: OMP_AUDIO_REFUSED });
    expect(await spawnOneShot({ seat: "reader", chain: cfg.media, prompt: "q", files: ["/tmp/x/voice.ogg"], correlationId: "c" }, { cfg, agy: INERT_AGY, audit: store.llmAuditSink({ correlation_id: "tick:a", role: "reader" }) }))
      .toEqual({ ok: false, provider: "omp", error: OMP_AUDIO_REFUSED });
    expect(existsSync(join(dir, "argv.log"))).toBe(false); // nothing spawned, not even the version check
    expect(store.getLedgerEventsByCorrelation("tick:a")).toEqual([]);
  });

  // D10 skip rule (spec 2026-10-06 §8): a cross-family reader leg would run first, so the collapse needs a reader chain
  // whose every candidate shares the planner's family.
  it("a reader whose every candidate is on the planner's family still answers and records family_collapse + a wall_collapse event (D10)", async () => {
    const cfg = { ...fakeCfg({ "*": { text: "digest" } }), reader: parseModelChain("google-antigravity/gemini-3.8-flash:low") };
    const r = await oneShotAdapter(store, cfg, { correlation_id: "tick:w", role: "reader" }, "gemini").answer({ question: "q" });
    expect(r.ok).toBe(true);
    const events = store.getLedgerEventsByCorrelation("tick:w");
    expect(events.find((e) => e.event_type === "llm_attempt")?.payload).toMatchObject({ family_collapse: true });
    expect(events.filter((e) => e.event_type === "wall_collapse")).toHaveLength(1);
  });
});
