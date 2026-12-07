import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMailJudgeSeat } from "../../src/mail/judge-seat.js";
import { OMP_ENV_VARS } from "../../src/omp/omp-config.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import { RunStore } from "../../src/run/run-store.js";

// Spec 2026-11-25 §3.2: the seat is a one-shot over the mail_judge chain with the verdict checked per leg; an invalid Opus answer walks
// on through the live planner chain (R1: Opus, the google-antigravity Opus leg, Kimi) to Kimi, every leg audited under role mail_judge.
const FAKE = new URL("../fixtures/fake-omp.mjs", import.meta.url).pathname;
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
  for (const k of [...OMP_ENV_VARS, "FAKE_OMP_SCENARIO", "FAKE_OMP_ARGV_LOG", "HOUGE_MODEL_ROLES", "HOUGE_MAIL_JUDGE_CHAIN"]) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), "houge-mail-seat-"));
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe("createMailJudgeSeat", () => {
  it("walks an invalid leg on to a valid one (the default chain: Opus then Kimi since Google left omp); every leg audited as mail_judge", async () => {
    const sc = join(dir, "scenario.json");
    writeFileSync(sc, JSON.stringify({ "anthropic/claude-opus-5-5": { text: "It seems important!" }, "kimi-code/k3": { text: '{"notify":false,"reason":"Newsletter"}' } }));
    const env = { HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO,FAKE_OMP_ARGV_LOG", FAKE_OMP_SCENARIO: sc, FAKE_OMP_ARGV_LOG: join(dir, "argv.log") };
    Object.assign(process.env, env);
    const store = RunStore.openInMemory();
    const seat = createMailJudgeSeat({ store, env, chains: staticRoleChains, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(await seat("prompt")).toEqual({ ok: true, answer: '{"notify":false,"reason":"Newsletter"}' });
    const rows = (store as any).db.prepare("SELECT json_extract(payload_json,'$.role') AS role, json_extract(payload_json,'$.error_kind') AS kind FROM ledger_events WHERE event_type = 'llm_attempt' ORDER BY rowid").all();
    expect(rows).toEqual([{ role: "mail_judge", kind: "invalid_output" }, { role: "mail_judge", kind: null }]);
    store.close();
  });
  it("HOUGE_MAIL_JUDGE_CHAIN overrides the chain the seat walks (the chain comes from seatChain over cfg.mailJudge, not the role list)", async () => {
    const sc = join(dir, "scenario.json");
    writeFileSync(sc, JSON.stringify({ "*": { text: "invalid" }, "kimi-code/k3": { text: '{"notify":true,"reason":"Bill due"}' } }));
    const env = { HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO", FAKE_OMP_SCENARIO: sc, HOUGE_MAIL_JUDGE_CHAIN: "kimi-code/k3:low" };
    Object.assign(process.env, env);
    const store = RunStore.openInMemory();
    const seat = createMailJudgeSeat({ store, env, chains: staticRoleChains, versionCheck: () => ({ ok: true, version: "18.4.4" }) });
    expect(await seat("prompt")).toEqual({ ok: true, answer: '{"notify":true,"reason":"Bill due"}' });
    const rows = (store as any).db.prepare("SELECT json_extract(payload_json,'$.role') AS role, json_extract(payload_json,'$.error_kind') AS kind FROM ledger_events WHERE event_type = 'llm_attempt'").all();
    expect(rows).toEqual([{ role: "mail_judge", kind: null }]); // one leg: the override, not the three-leg planner chain
    store.close();
  });
  it("an agy-cli leg in the chain is never taken: mail bodies never reach agy's stores (spec 2026-11-18 §3.2 step 7)", async () => {
    const sc = join(dir, "scenario.json");
    writeFileSync(sc, JSON.stringify({ "kimi-code/k3": { text: '{"notify":true,"reason":"Bill due"}' } }));
    const env = { HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO", FAKE_OMP_SCENARIO: sc, HOUGE_MAIL_JUDGE_CHAIN: "agy-cli/gemini-3.8-pro,kimi-code/k3:low" };
    Object.assign(process.env, env);
    const store = RunStore.openInMemory();
    const touched: string[] = []; // any guard or spawn call means the agy leg was walked
    const agy = { latched: () => { touched.push("latched"); return false; }, latch: () => { touched.push("latch"); },
      ensureSelfTest: async () => { touched.push("selftest"); return "pass" as const; }, spawn: async () => { touched.push("spawn"); throw new Error("must not spawn agy"); } };
    const seat = createMailJudgeSeat({ store, env, chains: staticRoleChains, versionCheck: () => ({ ok: true, version: "18.4.4" }), agy });
    expect(await seat("prompt")).toEqual({ ok: true, answer: '{"notify":true,"reason":"Bill due"}' });
    expect(touched).toEqual([]);
    const rows = (store as any).db.prepare("SELECT json_extract(payload_json,'$.provider') AS provider FROM ledger_events WHERE event_type = 'llm_attempt'").all();
    expect(rows).toEqual([{ provider: "kimi-code" }]);
    store.close();
  });
  it("a config that cannot resolve is a failed call, not a throw", async () => {
    const store = RunStore.openInMemory();
    const seat = createMailJudgeSeat({ store, env: { HOUGE_OMP_LEASE_TTL_S: "1" }, chains: staticRoleChains });
    expect(await seat("prompt")).toEqual({ ok: false, aborted: false });
    store.close();
  });
});
