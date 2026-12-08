import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMailJudgeSeat } from "../../src/mail/judge-seat.js";
import { OMP_ENV_VARS } from "../../src/omp/omp-config.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import { RunStore } from "../../src/run/run-store.js";
import { fakeAgy, replayAgy, type AgySpawnCall } from "../helpers/agy-deps.js";

// Spec 2026-11-25 §3.2: the seat is a one-shot over the mail_judge chain with the verdict checked per leg; an invalid Opus answer walks
// on through the live planner chain (Opus, Kimi) and then the reader role's agy Gemini leg, every leg audited under role mail_judge.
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
  it("the default chain ends on the agy Gemini leg, which gets the mail prompt and its verdict checked (spec 2026-11-25 §3.2: the Gmail exclusion is lifted for this seat)", async () => {
    const sc = join(dir, "scenario.json");
    writeFileSync(sc, JSON.stringify({ "*": { text: "not a verdict" } }));
    const env = { HOUGE_OMP_BIN: FAKE, HOUGE_OMP_SANDBOX: "0", HOUGE_OMP_ENV_PASSTHROUGH: "FAKE_OMP_SCENARIO", FAKE_OMP_SCENARIO: sc };
    Object.assign(process.env, env);
    const store = RunStore.openInMemory();
    const calls: AgySpawnCall[] = [];
    const seat = createMailJudgeSeat({ store, env, chains: staticRoleChains, versionCheck: () => ({ ok: true, version: "18.4.4" }), agy: fakeAgy(replayAgy("text-ok", calls)) });
    expect(await seat("MAIL-PROMPT-7731")).toEqual({ ok: false, aborted: false }); // the replayed agy answer is no verdict either
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.args)).toContain("MAIL-PROMPT-7731");
    const rows = (store as any).db.prepare("SELECT json_extract(payload_json,'$.provider') AS provider, json_extract(payload_json,'$.error_kind') AS kind FROM ledger_events WHERE event_type = 'llm_attempt' ORDER BY rowid").all();
    expect(rows).toEqual([{ provider: "anthropic", kind: "invalid_output" }, { provider: "kimi-code", kind: "invalid_output" }, { provider: "agy-cli", kind: "invalid_output" }]);
    store.close();
  });
  it("a config that cannot resolve is a failed call, not a throw", async () => {
    const store = RunStore.openInMemory();
    const seat = createMailJudgeSeat({ store, env: { HOUGE_OMP_LEASE_TTL_S: "1" }, chains: staticRoleChains });
    expect(await seat("prompt")).toEqual({ ok: false, aborted: false });
    store.close();
  });
});
