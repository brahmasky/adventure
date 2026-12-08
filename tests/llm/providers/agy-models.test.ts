import { afterEach, describe, expect, it, vi } from "vitest";
import { invalidateAgyVoiceModel, parseAgyCatalog, parseAgyModels, pickVoiceModel, readAgyCatalog, resetAgyModelCacheForTest, resolveAgyVoiceModel } from "../../../src/llm/providers/agy-models.js";
import { agyHome } from "../../../src/llm/providers/agy-agents.js";
import { childTmpRoot, daemonTmpRoot } from "../../../src/run/daemon-tmp.js";
import type { SpawnImpl, SpawnResult } from "../../../src/omp/child-env.js";

// Live `agy models` output shape (probed 2026-10-07): a progress line, then `<id>\t<display name>`, newest first.
const LISTING = [
  "Fetching available models...",
  "gemini-3.9-flash-high\tGemini 3.9 Flash (High)",
  "gemini-3.9-flash-low\tGemini 3.9 Flash (Low)",
  "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
  "gemini-3.1-pro-low\tGemini 3.1 Pro (Low)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  ""
].join("\n");

const ok = (stdout: string): SpawnResult => ({ stdout, stderr: "", code: 0, timedOut: false });

afterEach(() => resetAgyModelCacheForTest());

describe("agy voice model — resolved from agy's own catalog, never a pinned version (Paco, 2026-10-07)", () => {
  it("parses id and display name per line and skips the progress line", () => {
    expect(parseAgyModels(LISTING).slice(0, 2)).toEqual([
      { id: "gemini-3.9-flash-high", name: "Gemini 3.9 Flash (High)" },
      { id: "gemini-3.9-flash-low", name: "Gemini 3.9 Flash (Low)" }
    ]);
  });

  // The pin went stale the day a newer Flash shipped; the newest Flash at low effort follows the catalog instead.
  it("picks the first (newest) Gemini Flash at low effort, by display name (what --model takes today)", () => {
    expect(pickVoiceModel(parseAgyModels(LISTING))).toBe("Gemini 3.9 Flash (Low)");
  });

  it("returns null when the catalog has no Gemini Flash low model", () => {
    expect(pickVoiceModel(parseAgyModels("claude-opus-5-5-low\tClaude Opus 5.5 (Low)\n"))).toBeNull();
  });

  // agy 1.5.25 dropped Flash for Hydrogen/Neon/Carbon; voice must follow Hydrogen (the flash tier) and never fall onto a pro-tier line.
  it("agy 1.5.25 listing: picks Hydrogen low; with it excluded returns null (agy's default), never Neon or Carbon", () => {
    const L = [
      "Fetching available models...",
      ...["neon", "carbon", "hydrogen"].flatMap((c) => ["low", "medium", "high"].map((e) => `gemini-4-${c}-${e}\tGemini 4 ${c[0]!.toUpperCase()}${c.slice(1)} (${e[0]!.toUpperCase()}${e.slice(1)})`)),
      "agy-orchestrator\tAgy Orchestrator",
      "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
      ""
    ].join("\n");
    expect(pickVoiceModel(parseAgyModels(L))).toBe("Gemini 4 Hydrogen (Low)");
    expect(pickVoiceModel(parseAgyModels(L), new Set(["Gemini 4 Hydrogen (Low)"]))).toBeNull();
  });

  // One `agy models` per process window, not per voice note: the listing costs seconds.
  it("caches the resolution: two calls spawn the listing once", async () => {
    const spawnImpl = vi.fn<SpawnImpl>(async () => ok(LISTING));
    expect(await resolveAgyVoiceModel("agy", spawnImpl)).toBe("Gemini 3.9 Flash (Low)");
    expect(await resolveAgyVoiceModel("agy", spawnImpl)).toBe("Gemini 3.9 Flash (Low)");
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl.mock.calls[0]![1]).toEqual(["models"]);
    expect(spawnImpl.mock.calls[0]![2].env.TMPDIR).toBe(childTmpRoot());
  });

  // A failed listing must not fail the voice note: no model is passed and agy uses its own default. The failure is
  // remembered for 10 min, so a stalled `agy models` costs one voice note its timeout, not every one.
  it("a failed listing resolves to null, is cached briefly, and is retried after 10 minutes", async () => {
    const failing = vi.fn<SpawnImpl>(async () => ({ stdout: "", stderr: "boom", code: 1, timedOut: false }));
    expect(await resolveAgyVoiceModel("agy", failing, 0)).toBeNull();
    const good = vi.fn<SpawnImpl>(async () => ok(LISTING));
    expect(await resolveAgyVoiceModel("agy", good, 9 * 60_000)).toBeNull();
    expect(good).not.toHaveBeenCalled();
    expect(await resolveAgyVoiceModel("agy", good, 11 * 60_000)).toBe("Gemini 3.9 Flash (Low)");
  });

  // agy listing newest-first is an observation, not a contract: the highest version wins whatever the order.
  it("picks by version number, not list order (3.10 beats 3.9)", () => {
    const shuffled = "gemini-3.6-flash-low\tGemini 3.6 Flash (Low)\ngemini-3.10-flash-low\tGemini 3.10 Flash (Low)\ngemini-3.9-flash-low\tGemini 3.9 Flash (Low)\n";
    expect(pickVoiceModel(parseAgyModels(shuffled))).toBe("Gemini 3.10 Flash (Low)");
  });

  // The name rides argv as --model's value; a name agy prints that looks like a flag or carries odd bytes is dropped.
  it("drops display names that are not a plain model name", () => {
    expect(parseAgyModels("gemini-4.0-flash-low\t--dangerously-skip-permissions\ngemini-3.9-flash-low\tGemini 3.9 Flash (Low)\n"))
      .toEqual([{ id: "gemini-3.9-flash-low", name: "Gemini 3.9 Flash (Low)" }]);
  });

  it("invalidate drops a cached success so the next call lists again", async () => {
    const spawnImpl = vi.fn<SpawnImpl>(async () => ok(LISTING));
    expect(await resolveAgyVoiceModel("agy", spawnImpl)).toBe("Gemini 3.9 Flash (Low)");
    invalidateAgyVoiceModel("Gemini 3.9 Flash (Low)");
    // a stale listing still shows the refused name: it is skipped for the next-best Flash low, never cached again
    expect(await resolveAgyVoiceModel("agy", spawnImpl)).toBe("Gemini 3.8 Flash (Low)");
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });
});

// The agy 1.5.10 listing shape (probed 2026-11-18): a progress line, then `<id>\t<display name>`, one line per effort.
const ROLE_LISTING = [
  "Fetching available models...",
  "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
  "gemini-4-argon-low\tGemini 4 Argon (Low)",
  "gemini-4-argon-high\tGemini 4 Argon (High)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
  "gemini-pro-orchestrator-g1-pro\tGemini Pro Orchestrator",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
  ""
].join("\n");

// Spec 2026-11-18 §3.3: Google is reached only through agy, so agy's own listing is the Gemini half of the role catalog.
// One entry per base id with its efforts; agy's Claude and GPT-OSS ids are never Houge candidates; an id without an effort
// suffix is not a selector agy's --model/--effort split can carry.
describe("parseAgyCatalog — agy's listing as role-catalog entries", () => {
  it("groups the effort suffixes into one agy-cli entry per Gemini base id, efforts in order; skips the rest", () => {
    expect(parseAgyCatalog(ROLE_LISTING)).toEqual([
      { provider: "agy-cli", id: "gemini-3.8-flash", thinking: ["low", "medium", "high"] },
      { provider: "agy-cli", id: "gemini-4-argon", thinking: ["low", "high"] },
      { provider: "agy-cli", id: "gemini-4-hydrogen", thinking: ["low", "medium", "high", "xhigh"] }
    ]);
  });

  it("orders efforts by level, not by listing order", () => {
    expect(parseAgyCatalog("gemini-4-argon-high\tA (High)\ngemini-4-argon-low\tA (Low)\n")).toEqual([
      { provider: "agy-cli", id: "gemini-4-argon", thinking: ["low", "high"] }
    ]);
  });

  // agy's ids are third-party text that becomes a selector's model segment: an id that does not round-trip through
  // `agy-cli/<id>` unchanged (a `:` read as an effort, a `/`, a space) is never an entry.
  it("skips an id that does not round-trip as a selector model: a ':', a '/', a space; keeps the good ids", () => {
    const listing = ["gemini-x:low-high\tA (High)", "gemini-3.8-flash:high-low\tB (Low)", "gemini-a/b-low\tC (Low)", "gemini-x -low\tD (Low)",
      "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)", "gemini-3.8-flash-high\tGemini 3.8 Flash (High)"].join("\n");
    expect(parseAgyCatalog(listing)).toEqual([{ provider: "agy-cli", id: "gemini-3.8-flash", thinking: ["low", "high"] }]);
  });

  // An exit-0 listing with no Gemini id is that source failing (spec §3.3), not "agy offers nothing".
  it.each([["Fetching available models...\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n"], [""], ["gemini-pro-orchestrator-g1-pro\tGemini Pro Orchestrator\n"]])(
    "is null with no usable Gemini entry: %j", (raw) => {
      expect(parseAgyCatalog(raw)).toBeNull();
    });
});

describe("readAgyCatalog — one bounded `agy models`, never the real agy home in a test", () => {
  it("runs `<agy> models` under agy's home, the child temp root and the daemon temp cwd, bounded; parses the listing", async () => {
    const spawnImpl = vi.fn<SpawnImpl>(async () => ok(ROLE_LISTING));
    expect((await readAgyCatalog(spawnImpl))?.map((m) => m.id)).toEqual(["gemini-3.8-flash", "gemini-4-argon", "gemini-4-hydrogen"]);
    const [file, args, opts] = spawnImpl.mock.calls[0]!;
    expect(file).toBe(process.env.HOUGE_AGY_BIN);
    expect(args).toEqual(["models"]);
    expect(opts).toMatchObject({ timeoutMs: 10_000, maxBytes: 65_536, cwd: daemonTmpRoot(), input: "" });
    expect(opts.env.HOME).toBe(agyHome());
    expect(opts.env.TMPDIR).toBe(childTmpRoot());
  });

  it.each([
    ["a non-zero exit", { stdout: ROLE_LISTING, stderr: "", code: 1, timedOut: false }],
    ["a timeout", { stdout: ROLE_LISTING, stderr: "", code: null, timedOut: true }],
    ["a spawn error", { stdout: "", stderr: "", code: null, timedOut: false, spawnError: { code: "ENOENT", message: "x" } }],
    ["no Gemini id", ok("claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n")]
  ])("is null on %s", async (_label, result) => {
    expect(await readAgyCatalog(async () => result as SpawnResult)).toBeNull();
  });

  // The two halves of one role-catalog read resolve from the same env (an injected env never mixes with process.env's agy).
  it("takes agy's binary, home and passthrough from the env it is given", async () => {
    const spawnImpl = vi.fn<SpawnImpl>(async () => ok(ROLE_LISTING));
    // buildChildEnv takes values from the process env (as the omp half does); the passthrough NAMES come from the given env.
    vi.stubEnv("HOUGE_TEST_AGY_PASS", "p1");
    const env = { ...process.env, HOUGE_AGY_BIN: "/injected/agy-bin", HOUGE_AGY_HOME: "/injected/agy-home", HOUGE_AGY_ENV_PASSTHROUGH: "HOUGE_TEST_AGY_PASS" };
    await readAgyCatalog(spawnImpl, env);
    vi.unstubAllEnvs();
    const [file, , opts] = spawnImpl.mock.calls[0]!;
    expect(file).toBe("/injected/agy-bin");
    expect(opts.env.HOME).toBe("/injected/agy-home");
    expect(opts.env.HOUGE_TEST_AGY_PASS).toBe("p1");
  });

  it("is null, never a throw, when the spawn itself throws", async () => {
    expect(await readAgyCatalog(async () => { throw new Error("EAGAIN"); })).toBeNull();
  });
});
