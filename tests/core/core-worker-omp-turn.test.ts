import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureNotifyText, TURN_UNAVAILABLE_TEXT } from "../../src/core/omp-turn-wiring.js";
import { type CoreWorker } from "../../src/core/core-worker.js";
import { buildTypedTaskEvent } from "../../src/domain/types.js";
import { Gateway } from "../../src/gateway/gateway.js";
import { mediaFailureReply, type TelegramMediaRef } from "../../src/media/media-config.js";
import { KILLED_TEXT, PLANNER_EXIT_TEXT, PlannerSupervisor } from "../../src/omp/planner-supervisor.js";
import { RunStore } from "../../src/run/run-store.js";
import { pinEnabledFlags, pinOmpEnv, shortTmp, useFakeOmp } from "../helpers/omp-env.js";
import { drainOutbox, fakeLog, ompWorker, until } from "../helpers/omp-worker.js";
import { createQueuedTurnRun } from "../helpers/runs.js";
import { fixtureCatalog, pinnedRoles } from "../helpers/model-roles.js";

pinOmpEnv();
pinEnabledFlags();
const MEDIA_ENV = ["HOUGE_MEDIA_INGEST_ENABLED", "HOUGE_EPISODIC_ENABLED", "HOUGE_WIKI_ENABLED", "HOUGE_TOMBSTONE_PATH"] as const;
const saved: Record<string, string | undefined> = {};
let tmp: { dir: string; cleanup: () => void };
let store: RunStore;
let worker: CoreWorker | undefined;
beforeEach(() => {
  for (const k of MEDIA_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  tmp = shortTmp("hcw-");
  process.env.HOUGE_TOMBSTONE_PATH = join(tmp.dir, "houge.kill");
  process.env.FAKE_OMP_ARGV_LOG = join(tmp.dir, "argv.log");
  store = RunStore.openInMemory();
});
afterEach(async () => {
  await worker?.shutdownPlanners();
  worker = undefined;
  store.close();
  tmp.cleanup();
  for (const k of MEDIA_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const state = (run: string) => store.getRunState(run);
const events = (run: string, type: string) => store.getLedgerEvents(run).filter((e) => e.event_type === type);

function mediaRun(ref: TelegramMediaRef): string {
  const intake = new Gateway(store).intake(buildTypedTaskEvent({
    source: "telegram", type: "turn", program: "turn", goal: "[voice message]", requested_by: { kind: "user", id: "paco" },
    notify: { kind: "telegram", chat_id: "555" }, idempotency_key: `media:${ref.file_id}`, source_reference: "telegram:update:1:message:1",
    metadata: { telegram_update_id: 1, telegram_message_id: 1, media: ref }
  }));
  if (!intake.ok) throw new Error("intake failed");
  return intake.run_id;
}
const voice: TelegramMediaRef = { kind: "voice", file_id: "v1", file_unique_id: "vu1", mime_type: "audio/ogg", has_caption: false, file_size: 9000, duration: 7 };

describe("CoreWorker.submitTurn — turns run on the planner supervisor (Task 13)", () => {
  it("returns before the turn ends; the run later completes with a report and one final reply (the poll loop is never blocked by a turn)", async () => {
    useFakeOmp({ "*": { rpcText: "fake reply" } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store, "hello there");
    expect(worker.submitTurn(run)).toBe(true);
    expect(state(run)).not.toBe("completed"); // handed over, not executed inline
    await until(() => state(run) === "completed");
    expect(events(run, "report_written")).toHaveLength(1);
    expect(events(run, "run_completed")).toHaveLength(1);
    const reply = drainOutbox(store).get(`${run}:final_report`);
    expect(reply?.text).toBe("fake reply");
    // B10a no-double-record pin (replaces core-worker-turn-loop.test.ts › "B10a no-double-record pin"): the
    // thread holds exactly the user + assistant turns; the final_report enqueue adds none.
    expect(store.getRecentChatTurns("555", 10).map((t) => [t.role, t.text])).toEqual([["user", "hello there"], ["assistant", "fake reply"]]);
  });

  it("a voice note is transcribed first and the planner is prompted with the transcript; the reply opens with the echo line", async () => {
    process.env.HOUGE_MEDIA_INGEST_ENABLED = "true";
    useFakeOmp({ "*": { rpcText: "ok", rpcEcho: true } }, tmp.dir);
    worker = ompWorker(store, tmp.dir, { media: {
      downloadFile: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      mediaCall: async (input) => ({ ok: true, output: { question: input.question, answer: "transcribed", model: "m", provider: "p" } }),
      tmpRoot: tmp.dir
    } });
    const run = mediaRun(voice);
    worker.submitTurn(run);
    await until(() => state(run) === "completed");
    const prompts = fakeLog(join(tmp.dir, "argv.log")).map((l) => l.cmd as { type?: string; message?: string } | undefined).filter((c) => c?.type === "prompt");
    expect(prompts.map((c) => c?.message)).toEqual(["transcribed"]);
    expect(String(drainOutbox(store).get(`${run}:final_report`)?.text)).toMatch(/^🎙 I heard: “transcribed”\n\nok ECHO:transcribed$/);
  });

  it("a failed ingest fails the run through the media failure path: the old failure text, a partial report, no planner spawned", async () => {
    process.env.HOUGE_MEDIA_INGEST_ENABLED = "true";
    useFakeOmp({ "*": { rpcText: "never" } }, tmp.dir);
    worker = ompWorker(store, tmp.dir, { media: { downloadFile: async () => { throw new Error("download_failed: http"); }, tmpRoot: tmp.dir } });
    const run = mediaRun(voice);
    worker.submitTurn(run);
    await until(() => state(run) === "failed");
    expect(drainOutbox(store).get(`${run}:final_report`)?.text).toBe(failureNotifyText(mediaFailureReply("voice", "download_failed")));
    expect(events(run, "run_failed")[0]?.payload).toMatchObject({ error_type: "media_failed" });
    expect(events(run, "report_written")[0]?.payload).toMatchObject({ partial: true });
    expect(fakeLog(join(tmp.dir, "argv.log"))).toEqual([]);
  });

  it("live gate case 6: omp refuses planner[0] at spawn — the turn completes on the next string, audited [model_missing, ok], never 'bridge disconnected'", async () => {
    useFakeOmp({ rpcBadModelAtStart: ["anthropic/claude-opus-5-5"], "*": { rpcText: "from the second string" } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store, "hello");
    worker.submitTurn(run);
    await until(() => state(run) === "completed");
    expect(drainOutbox(store).get(`${run}:final_report`)?.text).toBe("from the second string");
    // The worker's resolver has read no catalog here, so Default is its whole resolved list (Decision 4): the second leg
    // is google-antigravity/claude-opus-5-5 (both legs are claude-opus-5-5, so the provider is asserted too).
    expect(events(run, "llm_attempt").map((e) => [e.payload.provider, e.payload.model, e.payload.error_kind]))
      .toEqual([["anthropic", "claude-opus-5-5", "model_missing"], ["google-antigravity", "claude-opus-5-5", undefined]]);
    expect(events(run, "run_failed")).toEqual([]);
    const spawned = fakeLog(join(tmp.dir, "argv.log")).filter((l) => Array.isArray(l.argv) && (l.argv as string[]).includes("rpc"));
    expect(spawned.map((l) => (l.argv as string[])[(l.argv as string[]).indexOf("--model") + 1])).toEqual(["anthropic/claude-opus-5-5", "google-antigravity/claude-opus-5-5"]);
  });

  // Live gate 2026-10-01, item 6: omp's open_session restores the model the session last used and overrides --model,
  // so the case-6 fallback answered on Opus 5.5, not 4.6. The supervisor pins the leg it spawned on with set_model
  // before the first prompt; the frames' model is the proof.
  it("a resumed session that restores another model: the first prompt still runs on the leg it spawned on (set_model first)", async () => {
    useFakeOmp({ rpcBadModelAtStart: ["anthropic/claude-opus-5-5"], rpcResumeModel: "anthropic/claude-opus-5-5", "*": { rpcText: "answered" } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store, "hello");
    worker.submitTurn(run);
    await until(() => state(run) === "completed");
    const cmds = fakeLog(join(tmp.dir, "argv.log")).map((l) => l.cmd as { type?: string; provider?: string; modelId?: string } | undefined).filter((c) => c !== undefined);
    const firstPrompt = cmds.findIndex((c) => c.type === "prompt");
    const pin = cmds.findIndex((c) => c.type === "set_model");
    expect(pin).toBeGreaterThan(-1);
    expect(pin).toBeLessThan(firstPrompt);
    expect(cmds[pin]).toMatchObject({ provider: "google-antigravity", modelId: "claude-opus-5-5" }); // same id, another provider: sameModel compares both
    expect(events(run, "llm_attempt").map((e) => [e.payload.provider, e.payload.model, e.payload.error_kind]))
      .toEqual([["anthropic", "claude-opus-5-5", "model_missing"], ["google-antigravity", "claude-opus-5-5", undefined]]);
  });

  it("a refused pin: the turn answers on the resumed model, and the planner family is that ACTUAL model's (D10)", async () => {
    useFakeOmp({ rpcResumeModel: "anthropic/claude-opus-5-5", rpcSetModelError: "no such model", "*": { rpcText: "answered" } }, tmp.dir);
    // Default resolves to k3 alone over a kimi-only catalog (the pre-roles HOUGE_OMP_PLANNER=kimi-code/k3).
    worker = ompWorker(store, tmp.dir, { roles: await pinnedRoles(store, fixtureCatalog().filter((m) => m.provider === "kimi-code")) });
    const run = createQueuedTurnRun(store, "hello");
    worker.submitTurn(run);
    await until(() => state(run) === "completed");
    expect(events(run, "llm_attempt").map((e) => e.payload.model)).toEqual(["claude-opus-5-5"]);
    expect(worker.plannerSupervisors()[0]?.plannerFamily()).toBe("claude");
  });

  it("a non-turn run is refused (false) and left untouched for the old executeRun path", () => {
    worker = ompWorker(store, tmp.dir);
    const intake = new Gateway(store).intake(buildTypedTaskEvent({
      source: "telegram", type: "run", program: "research-brief", goal: "brief", requested_by: { kind: "user", id: "paco" },
      notify: { kind: "telegram", chat_id: "555" }, idempotency_key: "rb", source_reference: "telegram:update:9:message:9"
    }));
    if (!intake.ok) throw new Error("intake failed");
    expect(worker.submitTurn(intake.run_id)).toBe(false);
    expect(state(intake.run_id)).toBe("queued");
    expect(worker.plannerSupervisors()).toEqual([]);
  });

  it("shutdownPlanners stops every child (no omp process outlives the daemon)", async () => {
    useFakeOmp({ "*": { rpcHangAfterPrompt: true } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    worker.submitTurn(createQueuedTurnRun(store));
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "prompt"));
    const pid = fakeLog(join(tmp.dir, "argv.log"))[0]?.pid as number;
    expect(() => process.kill(pid, 0)).not.toThrow();
    await worker.shutdownPlanners();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });

  it("a turn whose chat id is not numeric fails loudly (incident + reply) instead of throwing inside the supervisor", () => {
    worker = ompWorker(store, tmp.dir);
    const intake = new Gateway(store).intake(buildTypedTaskEvent({
      source: "schedule", type: "turn", program: "turn", goal: "weekly digest", requested_by: { kind: "user", id: "paco" },
      notify: { kind: "telegram", chat_id: "../../etc" }, idempotency_key: "sched-bad", source_reference: "schedule:sch_1"
    }));
    if (!intake.ok) throw new Error("intake failed");
    expect(worker.submitTurn(intake.run_id)).toBe(true);
    expect(state(intake.run_id)).toBe("failed");
    expect(drainOutbox(store).get(`${intake.run_id}:final_report`)?.text).toBe(TURN_UNAVAILABLE_TEXT);
    expect(store.listOpenIncidents().map((i) => i.kind)).toContain("planner_turn_refused");
    expect(worker.plannerSupervisors()).toEqual([]);
  });

  it("a malformed omp config never makes submitTurn throw: the run fails with the unavailable reply and one alerted incident (B4)", () => {
    process.env.HOUGE_OMP_LEASE_TTL_S = "20"; // under 3x the heartbeat: the config value still validated (restored by pinOmpEnv)
    process.env.HOUGE_TELEGRAM_CHAT_ID = "555";
    try {
      worker = ompWorker(store, tmp.dir);
      const a = createQueuedTurnRun(store, "one"); const b = createQueuedTurnRun(store, "two");
      expect(() => worker?.submitTurn(a)).not.toThrow();
      expect(worker.submitTurn(b)).toBe(true);
      expect([state(a), state(b)]).toEqual(["failed", "failed"]);
      const out = drainOutbox(store);
      expect(out.get(`${a}:final_report`)?.text).toBe(TURN_UNAVAILABLE_TEXT);
      expect(store.listOpenIncidents().map((i) => [i.kind, JSON.parse(i.detail_json ?? "{}").invalid])).toEqual([["omp_config_invalid", ["HOUGE_OMP_LEASE_TTL_S"]]]);
      expect([...out.keys()].filter((k) => k.startsWith("incident_opened:"))).toHaveLength(1); // paged once, not per message
    } finally {
      delete process.env.HOUGE_TELEGRAM_CHAT_ID;
    }
  });

  it("any throw while handing a turn over fails the run with the unavailable reply and pages planner_submit_failed as an EVENT (B4, N4)", () => {
    const spy = vi.spyOn(PlannerSupervisor.prototype, "submit").mockImplementation(() => { throw new Error("boom"); });
    process.env.HOUGE_TELEGRAM_CHAT_ID = "555";
    try {
      worker = ompWorker(store, tmp.dir);
      const run = createQueuedTurnRun(store, "hi"); const again = createQueuedTurnRun(store, "again");
      expect(worker.submitTurn(run)).toBe(true);
      worker.submitTurn(again);
      expect(state(run)).toBe("failed");
      const out = drainOutbox(store);
      expect(out.get(`${run}:final_report`)?.text).toBe(TURN_UNAVAILABLE_TEXT);
      expect(store.listOpenIncidents()).toEqual([]); // resolved once its alert is queued: never an open row that silences the next one
      expect([...out.keys()].filter((k) => k.startsWith("incident_opened:"))).toHaveLength(2);
    } finally {
      spy.mockRestore();
      delete process.env.HOUGE_TELEGRAM_CHAT_ID;
    }
  });

  it("the boot check pages a malformed omp config once, and a valid config resolves it (B4)", () => {
    process.env.HOUGE_OMP_LEASE_TTL_S = "20";
    worker = ompWorker(store, tmp.dir);
    expect(worker.validateOmpConfig()).toBe(false);
    expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["omp_config_invalid"]);
    delete process.env.HOUGE_OMP_LEASE_TTL_S;
    expect(worker.validateOmpConfig()).toBe(true);
    expect(store.listOpenIncidents()).toEqual([]);
  });
});

describe("merged (steered) runs — one reply, the parent's (ruling 7)", () => {
  it("a message steered into a live turn completes with its parent but sends nothing and reports no tool calls", async () => {
    useFakeOmp({ "*": { rpcText: "both", rpcFinishOnSteer: true } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const parent = createQueuedTurnRun(store, "first");
    worker.submitTurn(parent);
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "prompt"));
    const child = createQueuedTurnRun(store, "second");
    worker.submitTurn(child);
    await until(() => state(parent) === "completed" && state(child) === "completed");
    const out = drainOutbox(store);
    expect(out.get(`${parent}:final_report`)?.text).toBe("both STEERED:second");
    expect(out.has(`${child}:final_report`)).toBe(false);
    expect(events(child, "run_completed")[0]?.payload).toMatchObject({ budget_used: { tool_calls: 0 } });
  });

  it("when the parent is killed, the merged run fails merged_parent_failed and sends nothing", async () => {
    useFakeOmp({ "*": { rpcHangAfterPrompt: true } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const parent = createQueuedTurnRun(store, "first");
    worker.submitTurn(parent);
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "prompt"));
    const child = createQueuedTurnRun(store, "second");
    worker.submitTurn(child);
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "steer"));
    await Promise.all(worker.plannerSupervisors().map((s) => s.abortAll("killed")));
    await until(() => state(parent) === "failed" && state(child) === "failed");
    const out = drainOutbox(store);
    expect(out.get(`${parent}:final_report`)?.text).toBe(KILLED_TEXT);
    expect(out.has(`${child}:final_report`)).toBe(false);
    expect(events(child, "run_failed")[0]?.payload).toMatchObject({ error_type: "merged_parent_failed" });
  });
});

describe("media turns never steer (fix round 1, I-1)", () => {
  it("submitTurn marks a voice/photo run needsIngest (a plain text run is not marked)", () => {
    const seen: Array<{ run_id: string; needsIngest?: boolean }> = [];
    const spy = vi.spyOn(PlannerSupervisor.prototype, "submit").mockImplementation((r) => { seen.push(r); });
    worker = ompWorker(store, tmp.dir);
    const text = createQueuedTurnRun(store, "hi");
    const media = mediaRun(voice);
    worker.submitTurn(text); worker.submitTurn(media);
    spy.mockRestore();
    expect(seen.find((r) => r.run_id === text)?.needsIngest).toBeUndefined();
    expect(seen.find((r) => r.run_id === media)?.needsIngest).toBe(true);
  });

  it("a schedule-born turn's approvals are answered by the operator; a Paco turn carries no override (B2)", () => {
    const seen: Array<{ run_id: string; approver?: unknown }> = [];
    const spy = vi.spyOn(PlannerSupervisor.prototype, "submit").mockImplementation((r) => { seen.push(r); });
    worker = ompWorker(store, tmp.dir, { operator: { kind: "user", id: "paco" } });
    const text = createQueuedTurnRun(store, "hi");
    const intake = new Gateway(store).intake(buildTypedTaskEvent({
      source: "schedule", type: "turn", program: "turn", goal: "push notes", requested_by: { kind: "schedule", id: "sch_1" },
      notify: { kind: "telegram", chat_id: "555" }, idempotency_key: "schedule:sch_1:t", source_reference: "scheduled_tasks.sch_1"
    }));
    if (!intake.ok) throw new Error("intake failed");
    worker.submitTurn(text); worker.submitTurn(intake.run_id);
    spy.mockRestore();
    expect(seen.find((r) => r.run_id === text)?.approver).toBeUndefined();
    expect(seen.find((r) => r.run_id === intake.run_id)?.approver).toEqual({ kind: "user", id: "paco" });
  });
});

describe("shutdown with turns still queued (fix round 1, I-2)", () => {
  it("every queued turn fails planner_exit and its reply is queued for the exit flush", async () => {
    useFakeOmp({ "*": { rpcHangAfterPrompt: true } }, tmp.dir);
    worker = ompWorker(store, tmp.dir);
    const runs = [createQueuedTurnRun(store, "one"), createQueuedTurnRun(store, "two"), createQueuedTurnRun(store, "three")];
    for (const r of runs) worker.submitTurn(r);
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "prompt"));
    await worker.shutdownPlanners();
    const out = drainOutbox(store);
    for (const r of runs) {
      expect(state(r)).toBe("failed");
      expect(out.get(`${r}:final_report`)?.text).toBe(PLANNER_EXIT_TEXT);
    }
  });
});

describe("the daemon temp root must not sit in a git repo (round 2 N1)", () => {
  it("the boot check pages daemon_tmp_in_git_repo once and resolves it when the root is moved out", () => {
    const savedTmp = process.env.HOUGE_DAEMON_TMP_DIR;
    mkdirSync(join(tmp.dir, "repo", ".git"), { recursive: true });
    process.env.HOUGE_DAEMON_TMP_DIR = join(tmp.dir, "repo", "tmp");
    process.env.HOUGE_TELEGRAM_CHAT_ID = "555";
    try {
      worker = ompWorker(store, tmp.dir);
      expect(worker.checkDaemonTmp()).toBe(false);
      expect(worker.checkDaemonTmp()).toBe(false);
      expect(store.listOpenIncidents().map((i) => i.kind)).toEqual(["daemon_tmp_in_git_repo"]);
      expect([...drainOutbox(store).keys()].filter((k) => k.startsWith("incident_opened:"))).toHaveLength(1);
      process.env.HOUGE_DAEMON_TMP_DIR = join(tmp.dir, "outside");
      expect(worker.checkDaemonTmp()).toBe(true);
      expect(store.listOpenIncidents()).toEqual([]);
    } finally {
      if (savedTmp === undefined) delete process.env.HOUGE_DAEMON_TMP_DIR; else process.env.HOUGE_DAEMON_TMP_DIR = savedTmp;
      delete process.env.HOUGE_TELEGRAM_CHAT_ID;
    }
  });
});

describe("recovery of turns a crash stranded (final review B1)", () => {
  it("at boot every turn still queued from before it fails planner_exit 'daemon restarted' with the normal reply", () => {
    worker = ompWorker(store, tmp.dir);
    const runs = [createQueuedTurnRun(store, "one"), createQueuedTurnRun(store, "two")];
    expect(worker.failStrandedTurns(new Date(Date.now() + 1_000).toISOString())).toBe(2);
    const out = drainOutbox(store);
    for (const r of runs) {
      expect(state(r)).toBe("failed");
      expect(events(r, "run_failed")[0]?.payload).toMatchObject({ error_type: "planner_exit", error_ref: "daemon restarted" });
      expect(out.get(`${r}:final_report`)?.text).toBe(PLANNER_EXIT_TEXT);
    }
  });

  it("an expired planner lease fails lease_expired and Paco gets one reply; a run steered into it (same owner) sends nothing", async () => {
    worker = ompWorker(store, tmp.dir);
    const parent = createQueuedTurnRun(store, "parent");
    await new Promise((r) => setTimeout(r, 5)); // a steered message arrives during its parent's turn: strictly later
    const steered = createQueuedTurnRun(store, "steered");
    store.claimRun(parent, "planner:555:x", 1); store.claimRun(steered, "planner:555:x", 1);
    expect(worker.recoverPlannerLeases(new Date(Date.now() + 5_000).toISOString())).toBe(2);
    const out = drainOutbox(store);
    expect([state(parent), state(steered)]).toEqual(["failed", "failed"]);
    expect(out.get(`${parent}:final_report`)?.text).toBe(PLANNER_EXIT_TEXT);
    expect(out.has(`${steered}:final_report`)).toBe(false);
  });
});

describe("the outcome sink never lets a stale owner overwrite the winner's report (fix round 1, M-2)", () => {
  type Sink = { complete: (i: Record<string, unknown>) => void; fail: (i: Record<string, unknown>) => void };
  // The sink is private: tests reach it the way the supervisor does, through ompOutcomeSink(chatId).
  const sinkOf = (w: CoreWorker) => (w as unknown as { ompOutcomeSink: (chat: string) => Sink }).ompOutcomeSink("555");

  it("a complete or media_failed that loses finishRun writes no report file and leaves no temp file", () => {
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store);
    store.claimRun(run, "planner:555:winner", 120);
    const dir = join(tmp.dir, "project", "runs", run);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.md"), "WINNER");
    sinkOf(worker).complete({ run_id: run, worker_id: "planner:555:stale", text: "stale", attachments: [], duration_ms: 1, tool_calls: 0 });
    sinkOf(worker).fail({ run_id: run, worker_id: "planner:555:stale", error_type: "media_failed", error_ref: "x" });
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("WINNER");
    expect(readdirSync(dir)).toEqual(["report.md"]);
    expect(events(run, "report_written")).toEqual([]);
  });

  it("a report that cannot be written fails the run with an errno code, never the fs message or path (fix round 2, M-6)", () => {
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store);
    store.claimRun(run, "planner:555:winner", 120);
    mkdirSync(join(tmp.dir, "project", "runs"), { recursive: true });
    writeFileSync(join(tmp.dir, "project", "runs", run), "a file where the run's directory should be");
    sinkOf(worker).complete({ run_id: run, worker_id: "planner:555:winner", text: "x", attachments: [], duration_ms: 1, tool_calls: 0 });
    const ref = String(events(run, "run_failed")[0]?.payload.error_ref);
    expect(ref).toMatch(/^report_write_failed: [A-Z0-9_]+$/);
    expect(JSON.stringify(store.getLedgerEvents(run))).not.toContain(tmp.dir);
  });

  it("the winner's report is renamed into place and recorded once", () => {
    worker = ompWorker(store, tmp.dir);
    const run = createQueuedTurnRun(store);
    store.claimRun(run, "planner:555:winner", 120);
    sinkOf(worker).complete({ run_id: run, worker_id: "planner:555:winner", text: "the answer", attachments: [], duration_ms: 1, tool_calls: 0 });
    const dir = join(tmp.dir, "project", "runs", run);
    expect(readdirSync(dir)).toEqual(["report.md"]);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("the answer");
    expect(events(run, "report_written")).toHaveLength(1);
  });
});

describe("planner RPC failures carry fixed codes, never omp's error text (fix round 2, item 3)", () => {
  it("a steer omp refuses fails the steered run `steer_failed: command_failed:steer`; the text is in no ledger row or incident", async () => {
    useFakeOmp({ "*": { rpcHangAfterPrompt: true, rpcSteerError: "SECRET-ish text from /Users/p/.omp/agent" } }, tmp.dir);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    worker = ompWorker(store, tmp.dir);
    const parent = createQueuedTurnRun(store, "first");
    worker.submitTurn(parent);
    await until(() => fakeLog(join(tmp.dir, "argv.log")).some((l) => (l.cmd as { type?: string } | undefined)?.type === "prompt"));
    const steered = createQueuedTurnRun(store, "second");
    worker.submitTurn(steered);
    await until(() => state(steered) === "failed");
    expect(events(steered, "run_failed")[0]?.payload).toMatchObject({ error_type: "planner_exit", error_ref: "steer_failed: command_failed:steer" });
    await worker.shutdownPlanners();
    const everything = JSON.stringify([...store.getLedgerEvents(), ...store.listOpenIncidents()]);
    expect(everything).not.toContain("SECRET-ish");
    expect(log.mock.calls.flat().join("\n")).toContain("SECRET-ish"); // stderr may keep it for debugging (capped)
    log.mockRestore();
  });
});

describe("gateway preflight refusal reads as a gateway failure (ADR 0032 D11)", () => {
  it.each(["omp_gateway_down", "stall_respawn_failed: omp_gateway_down"])("%s is the gateway notice, not a crash", async (ref) => {
    const { plannerFailureText } = await import("../../src/core/omp-turn-wiring.js");
    const { GATEWAY_FAILURE_TEXT } = await import("../../src/omp/planner-supervisor.js");
    expect(plannerFailureText("planner_exit", ref)).toBe(GATEWAY_FAILURE_TEXT);
  });
});

// Final review I1: a refusal that is not a crash must not read "My runtime stopped unexpectedly. Nothing was retried".
describe("store, token and root refusals read as what they are (ADR 0032 D11)", () => {
  it.each(["omp_planner_store_has_credentials", "omp_planner_store_unreadable"] as const)("%s sends its incident page text, also from a stall respawn", async (kind) => {
    const { plannerFailureText } = await import("../../src/core/omp-turn-wiring.js");
    const { INCIDENT_ROUTE } = await import("../../src/run/incident-route.js");
    for (const ref of [kind, `stall_respawn_failed: ${kind}`]) {
      const text = plannerFailureText("planner_exit", ref);
      expect(text).toContain(INCIDENT_ROUTE[kind].says);
      expect(text).not.toContain("stopped unexpectedly");
    }
  });
  it.each(["start_failed: omp_gateway_token_missing", "stall_respawn_failed: omp_gateway_token_missing", "omp_gateway_token_missing"])("%s sends the gateway-token page text", async (ref) => {
    const { plannerFailureText } = await import("../../src/core/omp-turn-wiring.js");
    const { INCIDENT_ROUTE } = await import("../../src/run/incident-route.js");
    expect(plannerFailureText("planner_exit", ref)).toContain(INCIDENT_ROUTE.omp_gateway_token_missing.says);
  });
  it.each(["sandbox_unavailable", "stall_respawn_failed: sandbox_unavailable"])("the root-override refusal (%s) is the startup-check text, not a crash", async (ref) => {
    const { plannerFailureText, TURN_UNAVAILABLE_TEXT } = await import("../../src/core/omp-turn-wiring.js");
    expect(plannerFailureText("planner_exit", ref)).toBe(TURN_UNAVAILABLE_TEXT);
  });
  it("an unrelated start failure is still the crash text", async () => {
    const { plannerFailureText } = await import("../../src/core/omp-turn-wiring.js");
    expect(plannerFailureText("planner_exit", "start_failed: child 1 during start")).toContain("stopped unexpectedly");
  });
});
