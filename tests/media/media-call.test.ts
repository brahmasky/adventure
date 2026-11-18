import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonTmpRoot } from "../../src/run/daemon-tmp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMediaCall, voiceChain } from "../../src/media/media-ingest.js";
import { agyLegDeps } from "../../src/llm/providers/agy-selftest.js";
import { RunStore } from "../../src/run/run-store.js";
import type { LlmProvider } from "../../src/llm/types.js";
import { FAKE_OMP_BIN, pinOmpEnv } from "../helpers/omp-env.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import { parseModelChain } from "../../src/omp/model-string.js";

// Ruling 2 (live probe 2026-09-30): omp reads a photo as an image block, but inlines an .opus voice
// note as TEXT and the model hallucinated a transcript. So a photo must reach omp and a voice note never.
pinOmpEnv();
const PINNED = ["HOUGE_AGY_BIN", "HOUGE_LLM_MEDIA_PROVIDERS", "HOUGE_LLM_TIMEOUT_MS_MEDIA"] as const;
const saved: Record<string, string | undefined> = {};
let work: string;
let mediaDir: string;
let store: RunStore;
beforeEach(() => {
  for (const k of PINNED) { saved[k] = process.env[k]; delete process.env[k]; }
  work = mkdtempSync(path.join(os.tmpdir(), "houge-mcall-"));
  mediaDir = mkdtempSync(path.join(daemonTmpRoot(), "houge-media-"));
  store = RunStore.openInMemory();
  writeFileSync(path.join(work, "s.json"), JSON.stringify({ "*": { frames: "oneshot-image.jsonl" } }));
  process.env.HOUGE_OMP_BIN = FAKE_OMP_BIN;
  process.env.HOUGE_OMP_SANDBOX = "0";
  process.env.HOUGE_OMP_ENV_PASSTHROUGH = "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG";
  process.env.FAKE_OMP_SCENARIO = path.join(work, "s.json");
  process.env.FAKE_OMP_ARGV_LOG = path.join(work, "argv.log");
});
afterEach(() => {
  store.close();
  rmSync(work, { recursive: true, force: true });
  rmSync(mediaDir, { recursive: true, force: true });
  for (const k of PINNED) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const ompSpawns = () => (existsSync(path.join(work, "argv.log")) ? readFileSync(path.join(work, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] }) : []);
const attempts = (run_id: string) => store.getLedgerEvents(run_id).filter((e) => e.event_type === "llm_attempt").map((e) => e.payload);

describe("buildMediaCall — which leg reads a photo and which hears a voice note", () => {
  // The photo seat is the Vision role: a /models vision override must change which model reads the image.
  it("a photo runs on the Vision role the resolver hands it (chains.media)", async () => {
    const file = path.join(mediaDir, "media.jpg");
    writeFileSync(file, "jpeg");
    const chains = { ...staticRoleChains(), media: parseModelChain("kimi-code/k3:low") };
    await buildMediaCall({ store, run_id: "run_vis", kind: "photo", env: process.env, chains })({ question: "describe", system: "reader", media: { path: file, mime: "image/jpeg" } });
    expect(ompSpawns()[0]?.argv).toContain("kimi-code/k3");
  });

  // Paco 2026-11-12: with one Vision leg a refused login meant no photo at all. The default list now ends on Kimi.
  it("a photo whose first leg is refused (auth) is read by the next Vision leg, and both legs are audited", async () => {
    const file = path.join(mediaDir, "media.jpg");
    writeFileSync(file, "jpeg");
    writeFileSync(path.join(work, "s.json"), JSON.stringify({
      "anthropic/claude-sonnet-5-5": { text: "", stopReason: "error", errorMessage: "403 This service has been disabled in this account" },
      "*": { frames: "oneshot-image.jsonl" }
    }));
    // The default list now ends on agy (not omp); the walk across two omp legs runs on an explicit chain.
    const chains = { ...staticRoleChains(), media: parseModelChain("anthropic/claude-sonnet-5-5:low,kimi-code/k3:low") };
    const r = await buildMediaCall({ store, run_id: "run_walk", kind: "photo", env: process.env, chains })({ question: "describe", system: "reader", media: { path: file, mime: "image/jpeg" } });
    expect(r).toMatchObject({ ok: true, output: { provider: "kimi-code" } });
    expect(ompSpawns().map((s) => s.argv[s.argv.indexOf("--model") + 1])).toEqual(["anthropic/claude-sonnet-5-5", "kimi-code/k3"]);
    expect(ompSpawns()[1]?.argv).toContain(`@${file}`); // the Kimi leg got the image, not just the question
    expect(attempts("run_walk").map((a) => [a.provider, a.outcome, a.error_kind])).toEqual([["anthropic", "error", "auth"], ["kimi-code", "ok", undefined]]);
  });

  it("a photo is ONE omp one-shot on cfg.media with the image as an @path argument, audited as reader", async () => {
    const file = path.join(mediaDir, "media.jpg");
    writeFileSync(file, "jpeg");
    const call = buildMediaCall({ store, run_id: "run_photo", kind: "photo", env: process.env });
    const r = await call({ question: "describe", system: "reader", media: { path: file, mime: "image/jpeg" } });
    expect(r).toMatchObject({ ok: true, output: { answer: "It is a solid bright red rectangular image.", provider: "kimi-code" } });
    const spawns = ompSpawns();
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv).toContain(`@${file}`);
    expect(spawns[0]?.argv).toContain("kimi-code/k3"); // the default Vision list leads with Kimi
    expect(attempts("run_photo")).toEqual([expect.objectContaining({ role: "reader", outcome: "ok", family: "kimi" })]);
  });

  it("a voice note NEVER reaches omp: it goes to the voice leg only, audited as media_transcribe", async () => {
    const file = path.join(mediaDir, "media.opus");
    writeFileSync(file, "ogg");
    const seen: string[] = [];
    const voiceLeg: LlmProvider = { name: "agy-cli", supportsMedia: () => true, answer: async (req) => { seen.push(req.media?.path ?? ""); return { ok: true, provider: "agy-cli", model: "flash", answer: "the transcript" }; } };
    const call = buildMediaCall({ store, run_id: "run_voice", kind: "voice", env: process.env, voiceLeg });
    const r = await call({ question: "transcribe", system: "s", media: { path: file, mime: "audio/ogg" } });
    expect(r).toMatchObject({ ok: true, output: { answer: "the transcript" } });
    expect(seen).toEqual([file]);
    expect(ompSpawns()).toEqual([]);
    expect(attempts("run_voice")).toEqual([expect.objectContaining({ role: "media_transcribe", provider: "agy-cli", outcome: "ok" })]);
  });

  it("the default voice chain is agy-cli alone: a missing agy is an unavailable agy row, never an omp fallback", async () => {
    process.env.HOUGE_AGY_BIN = "/nonexistent/houge-tests/agy";
    const file = path.join(mediaDir, "media.opus");
    writeFileSync(file, "ogg");
    const r = await buildMediaCall({ store, run_id: "run_v2", kind: "voice", env: process.env })({ question: "t", media: { path: file, mime: "audio/ogg" } });
    expect(r.ok).toBe(false);
    expect(ompSpawns()).toEqual([]);
    expect(attempts("run_v2")).toEqual([expect.objectContaining({ provider: "agy-cli", outcome: "unavailable" })]);
  });

  it("never throws on a stale voice list: pi (retired) and unknown names are dropped with ONE warning; agy-cli still serves", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.HOUGE_LLM_MEDIA_PROVIDERS = "pi,agy-cli,whisper";
    expect(voiceChain(process.env, agyLegDeps(store)).map((p) => p.name)).toEqual(["agy-cli"]);
    expect(voiceChain(process.env, agyLegDeps(store)).map((p) => p.name)).toEqual(["agy-cli"]);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("HOUGE_LLM_MEDIA_PROVIDERS"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("pi (retired)");
    expect(lines[0]).toContain("whisper (unknown)");
    warn.mockRestore();
  });

  it("no usable voice leg: the call returns the normal media failure, never throws, spawns nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.HOUGE_LLM_MEDIA_PROVIDERS = "pi";
    const file = path.join(mediaDir, "media.opus");
    writeFileSync(file, "ogg");
    const call = buildMediaCall({ store, run_id: "run_none", kind: "voice", env: process.env });
    expect(await call({ question: "t", media: { path: file, mime: "audio/ogg" } })).toEqual({ ok: false, error: "no media-capable leg" });
    expect(ompSpawns()).toEqual([]);
    vi.restoreAllMocks();
  });
});
