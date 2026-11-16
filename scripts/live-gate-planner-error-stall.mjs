#!/usr/bin/env node
// Live gate — planner error stall (hotfix 2026-11-16): omp 18.19 wedges its agent_end maintenance after a quota error with a
// long retry-after, so Houge must stop the wedged child, respawn it and answer from the next model.
//   Run from the worktree after `npm run build` THERE (never in the main checkout: the daemon runs its dist/):
//   HOUGE_ENV_FILE=<main checkout>/.env node scripts/live-gate-planner-error-stall.mjs [--db <path>] [--keep]
// One turn on a VACUUM copy of the live DB, its own data dir, a REAL omp child under the `houge` profile, Telegram tokens
// deleted, Jev and triage off. The wedge itself cannot be produced on demand, so it is simulated at the frame seam: on the
// FIRST child's first turn_start the supervisor is handed a forged 429 message_end and turn_end, the real generation is
// aborted, and every later frame of that child is dropped (exactly what Houge saw live: an error, a turn_end, silence).
// Everything after that is real: the stall timer, stopping the child, the respawn resuming the transcript from disk, the pin
// to the next model, RETRY_NOTE, and the next model's answer.
// PASS needs all of: the run completed; the reply answers the ORIGINAL question (contains "Renaissance"); a planner_error_stall
// incident; exactly two child starts; the first llm_attempt is error{quota} and the last is ok on a different model; the
// turn ended in under 120 s (frame_idle alone would take 180 s and fail). Exit: 0 PASS · 1 FAIL · 2 setup error.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";

const DIST = resolve(new URL("../dist", import.meta.url).pathname);
const REPO = resolve(new URL("..", import.meta.url).pathname);
const CHAT = "-4201";
const QUESTION = "文艺复兴的英文是什么? Reply with the English word only.";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = { root: null, keep: false, run: null };
function cleanup() {
  if (temp.run) rmSync(join(REPO, "runs", temp.run), { recursive: true, force: true });
  if (temp.root && !temp.keep) rmSync(temp.root, { recursive: true, force: true });
  else if (temp.root) console.log(`temp dir kept (--keep; it holds a live-DB copy, delete it when done): ${temp.root}`);
  temp.root = null;
}

function parseArgs(argv) {
  const a = { db: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") a.db = resolve(argv[++i]); else if (argv[i] === "--keep") a.keep = true; else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!DIST.includes("/.worktrees/")) throw new Error(`run from the worktree (this dist is ${DIST}); never build in the main checkout`);
  return a;
}

function copyDb(from, to) {
  if (!resolve(to).startsWith(`${temp.root}/`)) throw new Error(`refusing to write outside the gate's temp root: ${to}`);
  for (let attempt = 1; ; attempt++) {
    const src = new DatabaseSync(from, { readOnly: true });
    try { src.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`); return; }
    catch (e) { rmSync(to, { force: true }); if (attempt >= 5 || !/locked|busy/i.test(String(e?.message ?? e))) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000); }
    finally { src.close(); }
  }
}

/** The frame seam: the first PlannerSession instance is wedged after its first turn_start; later instances are untouched. */
const seam = { starts: 0, incidents: [], wedged: false };
function installSeam(m) {
  const S = m.PlannerSession.prototype; const P = m.PlannerSupervisor.prototype;
  const onFrame = S.onFrame; const start = S.start; const incident = P.incident;
  if ([onFrame, start, incident].some((f) => typeof f !== "function")) throw new Error("seam target missing from dist: rebuild");
  S.start = function (...a) { this.__gateChild = ++seam.starts; return start.apply(this, a); };
  S.onFrame = function (cb) {
    const self = this;
    return onFrame.call(this, (f) => {
      if (self.__gateChild !== 1) return cb(f);
      if (self.__gateDead) return undefined;
      cb(f);
      if (f?.type !== "turn_start") return undefined;
      self.__gateDead = true; seam.wedged = true;
      cb({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 {\"type\":\"rate_limit_error\"} usage limit reached (gate-forged)" } });
      cb({ type: "turn_end" });
      self.abort().catch(() => undefined); // stop the real generation; the transcript keeps the user message and an aborted reply
      return undefined;
    });
  };
  P.incident = function (kind, detail) { seam.incidents.push(kind); return incident.call(this, kind, detail); };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const paths = ["config/load-env.js", "run/run-store.js", "gateway/gateway.js", "core/core-worker.js", "domain/types.js", "omp/planner-supervisor.js", "omp/planner-session.js", "omp/workspace.js"];
  const m = Object.assign({}, ...(await Promise.all(paths.map((p) => import(join(DIST, p))))));
  if (m.ERROR_STALL_MS === undefined) throw new Error("ERROR_STALL_MS missing from dist: rebuild the hotfix");
  m.loadHougeEnv();
  const live = resolve(args.db ?? join(dirname(resolve(process.env.HOUGE_ENV_FILE ?? join(REPO, ".env"))), "houge.sqlite"));
  if (!existsSync(live)) throw new Error(`no DB at ${live} (pass --db)`);
  temp.root = mkdtempSync("/tmp/hg-stall-"); temp.keep = args.keep;
  for (const k of ["HOUGE_TELEGRAM_BOT_TOKEN", "HOUGE_TELEGRAM_USER_ID"]) delete process.env[k];
  Object.assign(process.env, { HOUGE_TELEGRAM_CHAT_ID: CHAT, HOUGE_EPISODIC_ENABLED: "false", HOUGE_WIKI_ENABLED: "false", HOUGE_JEV_ENABLED: "0",
    HOUGE_JEV_TRIAGE_ENABLED: "off", HOUGE_TOMBSTONE_PATH: join(temp.root, "houge.kill"), HOUGE_PARK_MARKER_PATH: join(temp.root, "houge.parked"),
    HOUGE_DISARM_PATH: join(temp.root, "houge.disarm"), HOUGE_DAEMON_TMP_DIR: join(temp.root, "daemon-tmp") });
  mkdirSync(join(temp.root, "daemon-tmp"), { recursive: true });
  const path = join(temp.root, "houge.sqlite"); copyDb(live, path);
  const data = join(temp.root, "data"); mkdirSync(m.chatWorkspace(data, CHAT), { recursive: true, mode: 0o700 });
  installSeam(m);
  console.log(`planner error stall gate — ${execFileSync("omp", ["--version"], { encoding: "utf8" }).trim()} — ERROR_STALL_MS ${m.ERROR_STALL_MS}`);

  const store = m.RunStore.open(path);
  const worker = new m.CoreWorker(store, REPO, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { dataDir: data, distDir: DIST });
  const n = Date.now();
  const r = new m.Gateway(store, undefined, undefined, undefined, { dataDir: data }).intake(m.buildTypedTaskEvent({
    source: "telegram", type: "turn", program: "turn", goal: QUESTION, requested_by: { kind: "user", id: "gate" },
    notify: { kind: "telegram", chat_id: CHAT }, idempotency_key: `gatestall:telegram:${n}`, source_reference: `gatestall:${n}` }));
  if (!r.ok || !r.run_id) throw new Error(`intake failed: ${JSON.stringify(r)}`);
  const run = r.run_id; temp.run = run;
  const t0 = Date.now(); worker.submitTurn(run);
  let state = "running";
  while (Date.now() - t0 < 300_000) { state = store.getRunState(run); if (state === "completed" || state === "failed") break; await sleep(500); }
  const ms = Date.now() - t0;
  const evs = store.getLedgerEvents(run);
  const attempts = evs.filter((e) => e.event_type === "llm_attempt").map((e) => e.payload).filter((a) => a.provider !== "jev"); // planner legs only: Jev rows (settle, audit) are not answers
  const reply = String(evs.filter((e) => e.event_type === "run_completed").map((e) => e.payload?.text ?? "").join("") || store.getChatTurns?.(CHAT)?.at?.(-1)?.text || "");
  const failed = evs.filter((e) => e.event_type === "run_failed").map((e) => `${e.payload.error_type}:${e.payload.error_ref}`);
  try { await worker.shutdownPlanners(); } catch { /* best effort */ }
  const turns = (() => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare("SELECT text FROM chat_turns WHERE run_id = ? AND role = 'assistant'").all(run); } catch { return []; } finally { db.close(); } })();
  store.close();
  const answer = reply || turns.map((t) => t.text).join(" ");
  const first = attempts[0]; const last = attempts.at(-1);
  const checks = [
    ["the seam wedged the first child", seam.wedged],
    ["run completed", state === "completed", `${state} ${failed.join(",")}`],
    ["reply answers the original question (Renaissance)", /renaissance/i.test(answer), JSON.stringify(answer.slice(0, 80))],
    ["planner_error_stall incident", seam.incidents.includes("planner_error_stall"), seam.incidents.join(",")],
    ["exactly two child starts", seam.starts === 2, String(seam.starts)],
    ["first llm_attempt error{quota}", first?.outcome === "error" && first?.error_kind === "quota", JSON.stringify(first && { o: first.outcome, k: first.error_kind, p: first.provider, m: first.model })],
    ["last planner llm_attempt ok on another model", last?.outcome === "ok" && `${last?.provider}/${last?.model}` !== `${first?.provider}/${first?.model}`, JSON.stringify(last && { o: last.outcome, p: last.provider, m: last.model })],
    ["ended under 120 s", ms < 120_000, `${(ms / 1000).toFixed(1)} s`]
  ];
  for (const [name, ok, detail] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  const bad = checks.filter(([, ok]) => !ok);
  console.log(`\nLIVE GATE: ${bad.length === 0 ? "PASS" : "FAIL"}`);
  return bad.length === 0 ? 0 : 1;
}

for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => { cleanup(); process.exit(code); });
main().then((c) => { cleanup(); process.exit(c); }, (e) => { console.error(`live gate setup error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`); cleanup(); process.exit(2); });
