import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildOmpPanelSeats, PANEL_JUDGE_SEAT_INDEX, resolvedPanelChains } from "../../src/capabilities/idea-panel-seats.js";
import { parseOmpCatalog } from "../../src/omp/model-catalog.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { formatModelString, parseModelChain } from "../../src/omp/model-string.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import { RunStore } from "../../src/run/run-store.js";
import { FAKE_OMP_BIN, pinOmpEnv } from "../helpers/omp-env.js";
import { withAgyGemini } from "../helpers/model-roles.js";

// The panel seats on omp (spec §8, ruling 8): each judge is pinned to ONE `HOUGE_OMP_JUDGES` string
// by index (never a chain — a healthy-leg fallback would void the quorum's model diversity), and the
// chair rides `HOUGE_OMP_CHAIR`. The old contained claude/codex spawns are gone with the claude CLI.
pinOmpEnv();
let dir: string;
let store: RunStore;
beforeEach(() => {
  dir = mkdtempSync(join(os.tmpdir(), "houge-seats-"));
  store = RunStore.openInMemory();
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

function fake(scenario: Record<string, unknown>): NodeJS.ProcessEnv {
  writeFileSync(join(dir, "s.json"), JSON.stringify(scenario));
  process.env.FAKE_OMP_SCENARIO = join(dir, "s.json");
  process.env.FAKE_OMP_ARGV_LOG = join(dir, "argv.log");
  return { HOUGE_OMP_BIN: FAKE_OMP_BIN, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" };
}
const spawns = () => (existsSync(join(dir, "argv.log")) ? readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string }) : []);
const modelOf = (argv: string[]) => argv[argv.indexOf("--model") + 1];
const rows = (role: string) => store.getLedgerEventsByCorrelation("tick:idea_panel").filter((e) => e.event_type === "llm_attempt" && e.payload.role === role).map((e) => e.payload);

describe("buildOmpPanelSeats — the four panel seats on omp", () => {
  it("each judge seat spawns exactly its own HOUGE_OMP_JUDGES string, one leg, digest on stdin; the empty static seat 2 answers failed with no spawn", async () => {
    const env = fake({ "*": { text: '{"scores":[]}' } });
    const cfg = resolveOmpConfig(env);
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env });
    expect(await seats.judges.kimi({ question: "DIGEST-K", system: "lens" })).toEqual({ ok: true, answer: '{"scores":[]}' });
    await seats.codexJudge({ digest: "DIGEST-C", system: "lens" });
    // Static judge seat 2 is empty (spec 2026-11-02 D4-A): that seat fails alone, and nothing is spawned for it.
    expect(await seats.judges.gemini({ question: "DIGEST-G", system: "lens" })).toEqual({ ok: false });
    const want = (name: keyof typeof PANEL_JUDGE_SEAT_INDEX) => { const m = cfg.judges[PANEL_JUDGE_SEAT_INDEX[name]]!; return `${m.provider}/${m.model}`; };
    expect(spawns().map((s) => modelOf(s.argv))).toEqual([want("kimi"), want("codex")]);
    expect(spawns()[0]?.stdin).toBe("lens\n\nDIGEST-K");
    expect(rows("judge")).toHaveLength(2);
  });

  it("judgeModels names each seat's model; an empty seat is null (spec 2026-11-02 §12)", () => {
    const m = (x: string) => parseModelChain(x)[0]!;
    const chains = { ...staticRoleChains(), judges: [m("kimi-code/k3.1-pro"), m("openai-codex/gpt-6.1-sol"), undefined] } as never;
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env: fake({}), chains });
    expect(seats.judgeModels).toEqual({ kimi: "kimi-code/k3.1-pro", codex: "openai-codex/gpt-6.1-sol", gemini: null });
  });

  it("a dead judge model is a failed seat, NEVER a fall-through to another model (quorum diversity)", async () => {
    const env = fake({ "kimi-code/k3": { exit: 1, stderr: "429 usage limit reached" }, "*": { text: "other model" } });
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env });
    expect(await seats.judges.kimi({ question: "d", system: "s" })).toEqual({ ok: false });
    expect(spawns()).toHaveLength(1);
    expect(rows("judge")).toEqual([expect.objectContaining({ provider: "kimi-code", outcome: "error", error_kind: "quota" })]);
  });

  it("the chair runs on cfg.chair and is audited as chair", async () => {
    const env = fake({ "*": { text: '{"picks":[]}' } });
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env });
    expect(await seats.chair({ digest: "D", system: "S" })).toEqual({ ok: true, answer: '{"picks":[]}' });
    const chairModel = resolveOmpConfig(env).chair[0]!;
    expect(modelOf(spawns()[0]!.argv)).toBe(`${chairModel.provider}/${chairModel.model}`);
    expect(rows("chair")).toEqual([expect.objectContaining({ outcome: "ok", family: "claude" })]);
  });

  it("an omp that cannot be asked makes every seat unavailable (the tick's mean-score fallback), with no spawn", async () => {
    const env = fake({ "*": { text: "never" } });
    const refuse = () => ({ ok: false as const, kind: "not_runnable" as const, version: null, reason: "omp not runnable" });
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env, versionCheck: refuse });
    expect(await seats.chair({ digest: "D", system: "S" })).toEqual({ ok: false, unavailable: true });
    expect(spawns()).toEqual([]);
  });

  it("a judge index past the resolved seats is unavailable instead of borrowing another seat's model", async () => {
    const env = fake({ "*": { text: "x" } });
    const chains = { ...staticRoleChains(), judges: parseModelChain("kimi-code/k3") };
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env, chains });
    expect(await seats.codexJudge({ digest: "d", system: "s" })).toEqual({ ok: false, unavailable: true });
    expect(spawns()).toEqual([]);
    expect(formatModelString(resolveOmpConfig(env, chains).judges[0]!)).toBe("kimi-code/k3");
  });

  // A per-seat /models override (`judges:<n>`) must reach the weekly panel: the seats run on the resolver's chains.
  it("each judge seat runs on its index of the chains the resolver hands it", async () => {
    const env = fake({ "*": { text: '{"scores":[]}' } });
    const chains = { ...staticRoleChains(), judges: parseModelChain("kimi-code/k3,openai-codex/gpt-6.1-sol,anthropic/claude-opus-5-5") };
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env, chains });
    await seats.codexJudge({ digest: "D", system: "lens" });
    expect(spawns().map((s) => modelOf(s.argv))).toEqual(["openai-codex/gpt-6.1-sol"]);
  });
});

describe("buildOmpPanelSeats — the daemon's stop", () => {
  it("a seat built with the stop signal spawns nothing once it has aborted", async () => {
    const env = fake({ "*": { text: '{"scores":[]}' } });
    const seats = buildOmpPanelSeats({ store, correlation_id: "tick:idea_panel", env, signal: AbortSignal.abort() });
    expect(await seats.judges.kimi({ question: "D", system: "lens" })).toEqual({ ok: false });
    expect(await seats.chair({ digest: "D", system: "chair" })).toEqual({ ok: false });
    expect(spawns()).toEqual([]);
  });
});

describe("resolvedPanelChains — the CLI's panel resolves its seats as the daemon's does (final review, codex)", () => {
  // `houge radar-panel` built its seats on the static lists, whose judge seat 2 is empty (D4-A): after Paco tapped
  // "Use gemini-4-argon" the daemon's panel had three judges and a manual run still had two, with no model recorded.
  const FIX = () => withAgyGemini(parseOmpCatalog(readFileSync(new URL("../fixtures/omp-catalog-2026-11-02.json", import.meta.url).pathname, "utf8"))!);
  it("Paco's judges:2 override fills the gemini seat; a failed catalog read leaves the static lists (seat 2 empty)", async () => {
    store.recordModelRoleOverride({ key: "judges:2", pattern: "gemini-4-argon", actor: "paco" });
    const env = { ...fake({}), HOUGE_MODEL_ROLES: "resolved" };
    const seats = async (read: () => Promise<ReturnType<typeof FIX> | null>) =>
      buildOmpPanelSeats({ store, correlation_id: "cli:radar-panel", env, chains: await resolvedPanelChains(store, env, read) }).judgeModels;
    expect((await seats(async () => FIX()))?.gemini).toMatch(/^agy-cli\/gemini-4-argon(:|$)/);
    expect((await seats(async () => null))?.gemini).toBeNull();
  });
});
