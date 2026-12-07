import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnOneShot } from "../../../src/llm/providers/omp.js";
import { OMP_ENV_VARS, resolveOmpConfig } from "../../../src/omp/omp-config.js";
import { parseModelChain } from "../../../src/omp/model-string.js";
import { recordingSink } from "../../helpers/llm-audit.js";
import { INERT_AGY } from "../../helpers/agy-deps.js";

// Spec 2026-11-25 §3.2: the verdict is checked per leg. A leg whose answer fails `accept` is audited invalid_output and the chain walks
// on, so a model that answers prose never decides a mail and a later leg still can.
const FAKE = new URL("../../fixtures/fake-omp.mjs", import.meta.url).pathname;
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
  for (const k of [...OMP_ENV_VARS, "FAKE_OMP_SCENARIO", "FAKE_OMP_ARGV_LOG", "HOUGE_MODEL_ROLES"]) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), "houge-omp-accept-"));
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
function setup(scenario: object) {
  const sc = join(dir, "scenario.json");
  writeFileSync(sc, JSON.stringify(scenario));
  process.env.FAKE_OMP_SCENARIO = sc;
  process.env.FAKE_OMP_ARGV_LOG = join(dir, "argv.log");
  return resolveOmpConfig({ HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG" });
}
const CHAIN = parseModelChain("anthropic/claude-opus-5-5:medium,kimi-code/k3:low");
const isJson = (a: string): boolean => { try { JSON.parse(a); return true; } catch { return false; } };
const version = () => ({ ok: true as const, version: "18.4.4" });

describe("spawnOneShot accept", () => {
  it("an invalid first leg is audited invalid_output and the next leg answers", async () => {
    const cfg = setup({ "anthropic/claude-opus-5-5": { text: "Sure! It looks important." }, "kimi-code/k3": { text: '{"notify":true,"reason":"Bill due"}' } });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "mail_judge", chain: CHAIN, prompt: "x", correlationId: "c", accept: isJson }, { cfg, agy: INERT_AGY, audit, versionCheck: version });
    expect(r).toMatchObject({ ok: true, answer: '{"notify":true,"reason":"Bill due"}' });
    expect(audit.attempts.map((a) => [a.outcome, a.error_kind])).toEqual([["error", "invalid_output"], ["ok", undefined]]);
  });
  it("every leg invalid: ok false, the error names invalid_output, every leg audited", async () => {
    const cfg = setup({ "*": { text: "prose" } });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "mail_judge", chain: CHAIN, prompt: "x", correlationId: "c", accept: isJson }, { cfg, agy: INERT_AGY, audit, versionCheck: version });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toContain("invalid_output");
    expect(audit.attempts.map((a) => a.error_kind)).toEqual(["invalid_output", "invalid_output"]);
  });
  it("an accept that throws counts as invalid, never as a crash of the chain", async () => {
    const cfg = setup({ "*": { text: "{}" } });
    const audit = recordingSink();
    const r = await spawnOneShot({ seat: "mail_judge", chain: CHAIN, prompt: "x", correlationId: "c", accept: () => { throw new Error("boom"); } },
      { cfg, agy: INERT_AGY, audit, versionCheck: version });
    expect(r.ok).toBe(false);
    expect(audit.attempts.map((a) => a.error_kind)).toEqual(["invalid_output", "invalid_output"]);
  });
  it("without accept the first answer stands, as before", async () => {
    const cfg = setup({ "*": { text: "prose" } });
    expect(await spawnOneShot({ seat: "reader", chain: CHAIN, prompt: "x", correlationId: "c" }, { cfg, agy: INERT_AGY, audit: recordingSink(), versionCheck: version })).toMatchObject({ ok: true, answer: "prose" });
  });
});
