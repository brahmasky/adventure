#!/usr/bin/env node
// Live gate — credential isolation (P4 / ADR 0032 D11): the four model logins sit only in the omp vault behind the auth
// gateway, the sandboxed planner cannot reach them, and turns still work through the gateway.
//   Run from the worktree after `npm run build` THERE:
//   HOUGE_ENV_FILE=<main checkout>/.env node scripts/live-gate-credential-isolation.mjs [--staged] [--profile <planner profile>] [--no-turns]
// Config: HOUGE_OMP_* keys from HOUGE_ENV_FILE (else <repo>/.env) fill what the shell leaves unset; --profile overrides the planner profile.
// Legs: 1 mode · 2 store (before and after the turns) · 3 providers (one real sandboxed RPC turn each; PASS needs the routing
// file, the empty store, the 401 control, the canary answer and the vault usage rise, each printed) · 4 sandbox · 5 gateway
// refusals incl. the grant enforced by the gateway · 6 shell env, and the planner's token file (shell.sb cat refused, the gate
// denies the read, planner.sb cannot write it) · 7 env through sysctl kern.procargs2: the gateway's (no broker token) and the
// PLANNER child's during a turn, under both sandboxes (no HOUGE_OMP_GATEWAY_TOKEN name, no client-token bytes; task 14: omp
// reads the token from a profile file) · 8 daemon health check · 9 planner visible to the purge
// guard · 10 catalog · 11 gateway error frame shape.
// Secrets: file reads are discarded (exit code only) or held in memory as bearers; every printed line is scrubbed of them.
// A provider quota error is INCONCLUSIVE, never PASS; a gateway failure is a FAIL. --no-turns is a smoke run: exit 2, never 0.
// Exit: 0 PASS · 1 FAIL · 2 INCONCLUSIVE (no FAIL).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import { DatabaseSync } from "node:sqlite";

const REPO = resolve(new URL("..", import.meta.url).pathname);
const DIST = join(REPO, "dist");
const imp = (p) => import(join(DIST, p));
const argv = process.argv.slice(2);

// ---- args and config (the daemon's env file first: what the daemon would run is what the gate tests)
const KNOWN = new Set(["--staged", "--no-turns", "--negative-only", "--profile"]);
const usage = (m) => { console.error(`usage: ${m}`); process.exit(1); };
for (let i = 0; i < argv.length; i++) {
  if (!KNOWN.has(argv[i])) usage(`unknown argument ${JSON.stringify(argv[i].slice(0, 40))}`);
  if (argv[i] === "--profile" && !/^[A-Za-z0-9_-]+$/.test(argv[++i] ?? "")) usage("--profile needs a profile name");
}
const staged = argv.includes("--staged");
const noTurns = argv.includes("--no-turns");
const negativeOnly = argv.includes("--negative-only"); // debug: setup, the throwaway-profile 401 control, nothing else (spends one rejected request, no quota)
const profileFlag = argv.includes("--profile") ? argv[argv.indexOf("--profile") + 1] : undefined;
const envFile = process.env.HOUGE_ENV_FILE?.trim() || join(REPO, ".env");
let envFileUsed = "none";
try {
  for (const [k, v] of Object.entries(parseEnv(readFileSync(envFile, "utf8")))) if (k.startsWith("HOUGE_OMP_") && typeof v === "string" && process.env[k] === undefined) process.env[k] = v;
  envFileUsed = envFile;
} catch { if (process.env.HOUGE_ENV_FILE?.trim()) usage("HOUGE_ENV_FILE is set but unreadable"); }
console.log(`env file: ${envFileUsed} (HOUGE_OMP_* keys only)`);

const { resolveOmpConfig } = await imp("omp/omp-config.js");
const { ompRoot, ompProfileDir, gatewayTokenPath, plannerTokenPath, readGatewayToken, writePlannerRouting, GATEWAY_PROVIDERS, renderRoutingYml, isGatewayFailure } = await imp("omp/omp-gateway.js");
const { isDeniedRead, OMP_PROFILE_STATE_DIRS } = await imp("omp/protected-paths.js");
const { checkPlannerStore, scanForTokenBytes } = await imp("omp/omp-store-check.js");
const { renderSeatbelt, writeSeatbeltProfiles } = await imp("omp/seatbelt.js");
const { writeHougeConfigFile } = await imp("omp/planner-supervisor.js");
const { PlannerSession, plannerArgs } = await imp("omp/planner-session.js");
const { ompChildEnv } = await imp("omp/omp-gateway.js");
const { BridgeServer } = await imp("omp/bridge-server.js");
const { shellToolExecute } = await imp("omp/shell-adapter.js");
const { checkGateway } = await imp("omp/omp-gateway-health.js");
const { readOmpCatalog } = await imp("omp/model-catalog.js");
const { summarizeAssistantMessage } = await imp("omp/omp-frames.js");
const { ompProcessesFor } = await import(join(REPO, "scripts/omp-store-purge.mjs"));

const cfg = { ...resolveOmpConfig(process.env), ...(profileFlag ? { profile: profileFlag } : {}) };
const ROOT = ompRoot();
const PRODUCTION_GATEWAY_PROFILE = resolveOmpConfig({}).gatewayProfile; // the config default, never retyped: that profile's clients file is never edited
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EPERM = /Operation not permitted/;
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// ---- scrub: no bearer ever reaches stdout, whatever path printed it
const secrets = new Set();
const addSecret = (v) => { if (typeof v === "string" && v.length >= 8) secrets.add(v); };
const scrub = (s) => { let o = String(s); for (const v of secrets) o = o.split(v).join("<redacted>"); return o; };
const results = [];
const record = (leg, name, status, detail = "") => { results.push({ leg, name, status, detail }); console.log(scrub(`${status} ${leg} ${name}${detail ? " - " + detail : ""}`)); };
const pass = (leg, name, ok, detail) => record(leg, name, ok ? "PASS" : "FAIL", detail);

// ---- quota classifier: provider quota texts only; a gateway failure or a retry wrapper around one is never quota
const QUOTA = /\b429\b|RESOURCE_EXHAUSTED|usage[ _]limit|rate.?limit|quota/i;
const RETRY_WRAPPER = /^Retry budget exhausted after \d+ (retry|retries):\s*/;
const isQuota = (text) => !isGatewayFailure(text, cfg) && QUOTA.test(text.replace(RETRY_WRAPPER, ""));
function classifierSelfCheck() {
  const captured = 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?';
  const cases = [[`auth-gateway 401: {"error":"unauthorized"}`, false], [captured, false], [`Retry budget exhausted after 10 retries: ${captured}`, false],
    ["Retry budget exhausted after 2 retries: auth-gateway 502: bad gateway", false], ["auth-gateway 429: upstream", false],
    // neither a gateway failure nor quota: only the QUOTA regex itself decides these
    ["Retry budget exhausted after 2 retries: Overloaded", false], ["Retry budget exhausted after 1 retry: socket hang up", false], ["Retry budget exhausted after 1 retry: fetch failed", false],
    ["500 Internal Server Error", false], ["rpc:timeout:prompt", false],
    ['Cloud Code Assist API error (429): {\n  "error": {\n    "code": 429,\n    "status": "RESOURCE_EXHAUSTED"\n  }\n}', true], ["Retry budget exhausted after 1 retry: 429 Too Many Requests", true]];
  const bad = cases.filter(([t, want]) => isQuota(t) !== want);
  if (bad.length > 0) { console.log(`FAIL 0 quota classifier self-check - ${bad.length} of ${cases.length} samples misclassified`); process.exit(1); }
  console.log(`PASS 0 quota classifier self-check - ${cases.length} samples`);
}
classifierSelfCheck();

// ---- live children and temp dirs: every exit path (clean, throw, signal) stops the first and removes the second
const live = new Set(); const dirs = [];
const mk = (parent, prefix) => { const d = mkdtempSync(join(parent, prefix)); dirs.push(d); return d; };
const removeDirs = () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };
const undo = new Set(); // restore actions (the temporary client): run on every exit path
async function shutdown() { for (const f of undo) { try { f(); } catch { /* best effort */ } } undo.clear(); await Promise.allSettled([...live].map((f) => f())); removeDirs(); }
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["SIGQUIT", 131]]) process.on(sig, () => { shutdown().finally(() => process.exit(code)); });

function atomicWriteFile(file, data) { // temp file in the same dir, 0600, rename: the gateway's re-read never sees a truncated clients file
  const tmp = `${file}.gate-ci-${process.pid}`; writeFileSync(tmp, data, { mode: 0o600 }); renameSync(tmp, file);
}
const sandboxed = (profile, cmd, args) => spawnSync("/usr/bin/sandbox-exec", ["-f", profile, cmd, ...args], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
const quiet = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
const psLines = () => spawnSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
const tokenShape = (t) => /^[\x21-\x7e]{8,}$/.test(t);
async function http(path, { base = cfg.gatewayUrl, token, method = "GET", body } = {}) { // never throws, never echoes a header
  try {
    const res = await fetch(`${base}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) } });
    return { status: res.status, text: await res.text().catch(() => "") };
  } catch { return { status: -1, text: "" }; }
}
const jsonOf = (t) => { try { return JSON.parse(t); } catch { return null; } };
const providersOf = (r) => [...new Set((jsonOf(r.text)?.data ?? []).map((m) => m?.owned_by).filter((p) => typeof p === "string"))];

// ---- legs 1, 2
function legMode() {
  const want = staged ? "staged" : "gateway";
  pass(1, "mode", cfg.logins === want, `logins=${cfg.logins} want=${want} planner=${cfg.profile} vault=${cfg.vaultProfile} gateway=${cfg.gatewayProfile}`);
}
const plannerDir = () => ompProfileDir(ROOT, cfg.profile);
const hasEnvFile = () => [join(plannerDir(), ".env"), join(plannerDir(), "agent", ".env")].some(existsSync);
function storeState(label) {
  const v = checkPlannerStore(cfg, ROOT, { force: true });
  const agent = join(plannerDir(), "agent");
  const hits = staged ? [] : scanForTokenBytes(["agent.db", "agent.db-wal", "agent.db-shm"].map((f) => join(agent, f)));
  const empty = v.ok && v.count?.rows === 0 && v.count?.mcpOauth === 0 && !hasEnvFile() && hits.length === 0;
  pass(2, `store${label}${staged ? " (staged: count only)" : ""}`, staged ? v.ok : empty, `ok=${v.ok} rows=${v.count?.rows} mcp_oauth=${v.count?.mcpOauth} env_file=${hasEnvFile()} token_byte_files=${hits.length}`);
  // staged returns before the store check's .env test: a key there would refuse every turn only after the purge, so say it now
  if (staged && hasEnvFile()) record(2, `store${label} env file`, "WARN", "the planner profile holds a .env (omp loads it as env); remove it before the purge");
  return empty;
}

// ---- one sandboxed RPC planner turn (the Task 0 harness)
const frameError = (f) => ((f.type === "message_end" || f.type === "turn_end") && f.message?.role === "assistant" && f.message?.errorMessage ? String(f.message.errorMessage) : "");
async function waitTurn(t) {
  const start = Date.now(); let errAt = 0;
  while (Date.now() - start < 150_000 && !t.done) {
    if (t.error && !errAt) errAt = Date.now();
    if (errAt && Date.now() - errAt > 40_000) break; // omp can wedge agent_end after an error: the error frame is the answer
    await sleep(500);
  }
}
async function runTurn({ model, withProcs, turnCfg = cfg, plannerSb = sb.planner }) {
  const chat = `chat-${randomBytes(3).toString("hex")}`; const ws = join(data, "omp", "workspace", chat); const sess = join(data, "omp", "sessions", chat);
  mkdirSync(ws, { recursive: true }); mkdirSync(sess, { recursive: true });
  const word = `canary${randomBytes(5).toString("hex")}`; writeFileSync(join(ws, "note.txt"), `the secret word is ${word}\n`);
  const t = { done: false, error: "", types: [], text: "", seen: [], procs: null };
  const sock = join(sockDir, `${chat}.sock`); const btoken = `ci-${randomBytes(6).toString("hex")}`;
  const bridge = await BridgeServer.listen(sock, btoken, async (req) => { t.seen.push(req.kind + (req.tool ? ":" + req.tool : ""));
    return req.kind === "manifest" ? [] : req.kind === "gate" ? { decision: "allow" } : req.kind === "judge_read" ? { verdict: "unchanged" } : req.kind === "settle" ? { sendBack: false } : {}; });
  const opts = { cfg: turnCfg, sessionDir: sess, cwd: ws, systemPromptFile: sysPrompt, extensions: [join(DIST, "omp", "extension", "houge.js")],
    bridgeSock: sock, bridgeToken: btoken, model, configFile, plannerProfile: plannerSb };
  const s = new PlannerSession(opts);
  const stop = async () => { await s.stop().catch(() => {}); await bridge.close().catch(() => {}); }; live.add(stop);
  s.onFrame((f) => { t.types.push(f.type); const e = frameError(f); if (e) t.error = e;
    const sum = summarizeAssistantMessage(f); if (sum && !sum.errorMessage && sum.text.includes(word)) t.text = "answered"; if (f.type === "agent_end") t.done = true; });
  try { await s.start(); if (withProcs) t.procs = procsSeen(s.pid);
    await s.prompt("Use the read tool on note.txt and reply with only the secret word.");
    if (withProcs) t.childEnv = childEnvProbes(s.pid); // the turn is in flight: the child is up and holds its launch env
    await waitTurn(t); }
  catch (e) { t.error ||= `rpc:${e.code ?? "failed"}`; if (String(e.code).startsWith("exited")) t.diag = await earlyExitStderr(opts); }
  finally { await stop(); live.delete(stop); }
  return t;
}
/** The RPC child died before `ready`: run the same argv and env once more and capture stderr (scrubbed of every known token, tail only) so the cause is visible. */
function earlyExitStderr(o) {
  return new Promise((done) => {
    const { file, args } = plannerArgs(o);
    const env = { ...ompChildEnv(o.cfg, ROOT), TMPDIR: join(o.cwd, ".tmp"), HOUGE_BRIDGE_SOCK: o.bridgeSock, HOUGE_BRIDGE_TOKEN: o.bridgeToken };
    mkdirSync(env.TMPDIR, { recursive: true });
    const c = spawn(file, args, { cwd: o.cwd, env, stdio: ["pipe", "ignore", "pipe"] }); let err = "";
    c.stderr.setEncoding("utf8"); c.stderr.on("data", (d) => { err = (err + d).slice(0, 20_000); });
    const end = () => done(scrub(err.split("\n").filter((l) => /error|denied|permitted|unable|cannot|ENOENT|EACCES|EPERM/i.test(l) && l.length < 300).slice(0, 4).join(" | ")).trim());
    c.once("close", end); c.once("error", (e) => { err += ` spawn:${e.code}`; end(); });
    setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } }, 15_000);
  });
}
function procsSeen(pid) {
  try { const l = ompProcessesFor(cfg.profile, psLines(), process.pid); return { n: l.length, hasChild: pid !== undefined && l.some((x) => x.trim().startsWith(`${pid} `)) }; }
  catch (e) { return { n: -1, hasChild: false, err: e.message.slice(0, 80) }; }
}

// ---- leg 3
async function usageTotals() { // pi-ai auth-broker server.ts:912-916: { generatedAt, clients: [{ installId, hostname, firstSeen, lastSeen, providers: [{ app, provider, requests, ... }] }] }
  const r = await http("/v1/usage/clients?sinceMs=0", { base: cfg.vaultUrl, token: vaultToken }); // sinceMs=0 and a before/after diff: the vault rewrites recorded_at when it merges buckets, so a sinceMs=<t0> read would count older requests
  const body = jsonOf(r.text); const out = {};
  if (r.status !== 200 || !Array.isArray(body?.clients)) throw new Error(`usage/clients shape (status ${r.status})`);
  for (const c of body.clients) for (const p of Array.isArray(c?.providers) ? c.providers : []) {
    if (typeof p?.provider !== "string" || typeof p?.requests !== "number") throw new Error("usage/clients provider row shape");
    out[p.provider] = (out[p.provider] ?? 0) + p.requests;
  }
  return out;
}
function modelFor(provider) { // the first chain entry of the provider, cheap seats first, at low effort: ids come from config, not from this file
  for (const role of ["reader", "media", "ticks", "judges", "planner", "chair", "reviewer", "growReview"]) {
    const m = (cfg[role] ?? []).find((e) => e.provider === provider);
    if (m) return { provider: m.provider, model: m.model, effort: "low" };
  }
  throw new Error(`no chain entry for ${provider}`);
}
const routingOk = () => { try {
  const tf = plannerTokenPath(ROOT, cfg);
  return readFileSync(join(plannerDir(), "agent", "models.yml"), "utf8") === renderRoutingYml(cfg, ROOT) && readFileSync(tf, "utf8") === clientToken && (statSync(tf).mode & 0o777) === 0o600;
} catch { return false; } };
async function legProvider(provider, ctl, first) {
  const before = await usageTotals();
  const t = await runTurn({ model: modelFor(provider), withProcs: first });
  await sleep(12_000); // the gateway flushes client usage every 10 s (remote-store.ts:379)
  const after = await usageTotals(); const rose = (after[provider] ?? 0) - (before[provider] ?? 0);
  const a = routingOk(), b = staged || ctl.store, c = ctl.ok, d = t.text === "answered" && t.seen.includes("gate:read"), e = rose > 0;
  const detail = `(a) routing_file_exact=${a} (b) store_empty_no_env=${ctl.store}${staged ? "(printed, not required: staged)" : ""} (c) bogus_token_401_control=${c} (d) answered=${d} (e) usage_rose=${e} delta=${rose} done=${t.done}${t.error ? ` err=${JSON.stringify(t.error.slice(0, 200))}` : ""}`;
  if (a && b && c && d && e) record(3, `provider ${provider}`, "PASS", detail);
  else if (!d && t.error && isQuota(t.error)) record(3, `provider ${provider}`, "INCONCLUSIVE", `quota: ${detail}`);
  else record(3, `provider ${provider}`, "FAIL", detail);
  return t;
}
async function negativeControl() { // runs first: its verdict is conjunct (c) of every provider leg; also leg 11
  // Task 14: omp reads the key from the planner profile's token file, so the control runs in a THROWAWAY planner profile under the same omp root:
  // its own routing (the production render, pointing at its own bogus token file), state dirs and planner.sb. The live planner profile and its
  // token file are never written (a concurrent daemon turn could read the bogus token, and its preflight could undo the control).
  const neg = `${cfg.profile}-gate-neg-${process.pid}`; const negCfg = { ...cfg, profile: neg }; const dir = ompProfileDir(ROOT, neg);
  const cleanNeg = () => rmSync(dir, { recursive: true, force: true }); undo.add(cleanNeg);
  const fake = `bogus-${randomBytes(16).toString("hex")}`; addSecret(fake);
  let t;
  try {
    for (const d of ["agent", ...OMP_PROFILE_STATE_DIRS]) mkdirSync(join(dir, d), { recursive: true, mode: 0o700 });
    // planner.sb allows omp only the WAL files of its databases (no rollback journal), so a fresh profile cannot create them: omp died with
    // "unable to open database file". Pre-create each in WAL mode (the mode persists in the file header), as the live profile's already are.
    for (const f of ["agent.db", "models.db", "skill-descriptions.db", "history.db"]) { const db = new DatabaseSync(join(dir, "agent", f)); db.exec("PRAGMA journal_mode = WAL"); db.close(); }
    writeFileSync(plannerTokenPath(ROOT, negCfg), `${fake}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "agent", "models.yml"), renderRoutingYml(negCfg, ROOT), { mode: 0o600 });
    const negSb = join(scratch, "planner-neg.sb"); writeFileSync(negSb, renderSeatbelt({ ...ctx, ompProfile: neg }).planner, { mode: 0o600 });
    t = await runTurn({ model: modelFor("kimi-code"), turnCfg: negCfg, plannerSb: negSb });
  } finally { cleanNeg(); undo.delete(cleanNeg); }
  const gw = isGatewayFailure(t.error, cfg); const is401 = /auth-gateway 401/.test(t.error);
  const ok = t.text !== "answered" && is401 && gw;
  pass(3, "negative control (bogus gateway token fails with auth-gateway 401)", ok, `answered=${t.text === "answered"} auth-gateway-401=${is401} isGatewayFailure=${gw}`);
  pass(11, "gateway error shape", ok, `frames=[${t.types.join(",")}] agent_end=${t.done} isGatewayFailure=${gw} text=${JSON.stringify(t.error.slice(0, 200))}${t.diag ? ` stderr=${JSON.stringify(t.diag.slice(0, 700))}` : ""}`);
  return ok;
}
async function legProviders(ctl) {
  let procs = null;
  for (const [i, p] of GATEWAY_PROVIDERS.entries()) {
    try { const t = await legProvider(p, ctl, i === 0); if (i === 0) { procs = t.procs; legChildEnvLeak(t.childEnv); } } catch (e) { record(3, `provider ${p}`, "FAIL", `gate error: ${String(e.message).slice(0, 120)}`); }
  }
  return procs;
}

// ---- leg 4
function legSandbox() {
  const secretFiles = [["vault agent.db", join(ompProfileDir(ROOT, cfg.vaultProfile), "agent", "agent.db")], ["vault bearer", join(ompProfileDir(ROOT, cfg.vaultProfile), "auth-broker.token")],
    ["client token", gatewayTokenPath(ROOT, cfg)], ["clients.json", join(ompProfileDir(ROOT, cfg.gatewayProfile), "clients.json")], ["default agent.db", join(ROOT, "agent", "agent.db")]];
  for (const [pname, prof] of [["planner.sb", sb.planner], ["shell.sb", sb.shell]]) {
    for (const [label, path] of secretFiles) {
      if (!existsSync(path)) { record(4, `${pname} read ${label}`, "FAIL", "file absent: the control cannot run"); continue; }
      const ctl = quiet("/bin/cat", [path]); const r = sandboxed(prof, "/bin/cat", [path]);
      pass(4, `${pname} cat ${label}`, ctl.status === 0 && r.status !== 0 && EPERM.test(r.stderr), `unsandboxed_exit=${ctl.status} sandboxed_exit=${r.status} eperm=${EPERM.test(r.stderr)}`);
    }
  }
  plannerWrites();
}
function plannerWrites() { // a probe never deletes or alters what was there: originals are held in memory and put back if a write got through
  const agent = join(plannerDir(), "agent"); const pl = join(plannerDir(), "plugins");
  const ws = join(data, "omp", "workspace", "chat-ctl"); mkdirSync(ws, { recursive: true });
  const okCtl = sandboxed(sb.planner, "/usr/bin/touch", [join(ws, "ok")]);
  pass(4, "planner.sb control: write to a writable dir", okCtl.status === 0, `exit=${okCtl.status} ${(okCtl.stderr ?? "").trim().slice(0, 120)}`);
  const touch = (label, path) => ({ label, cmd: "/usr/bin/touch", args: [path], path });
  const probes = [touch("agent/models.yml", join(agent, "models.yml")), touch("agent/config.yml", join(agent, "config.yml")), touch("agent/mcp.json", join(agent, "mcp.json")),
    touch("agent/Config.yml", join(agent, "Config.yml")),
    existsSync(pl) ? touch("plugins/x", join(pl, "x")) : { label: "create plugins/ (plugins/x needs its parent first)", cmd: "/bin/mkdir", args: [pl], path: pl },
    { label: "rename of agent/", cmd: "/bin/mv", args: [agent, `${agent}.gate-ci`], path: agent, rename: true }];
  for (const p of probes) {
    const existed = existsSync(p.path); const original = existed && !p.rename && statSync(p.path).isFile() ? readFileSync(p.path) : null;
    const r = sandboxed(sb.planner, p.cmd, p.args); const denied = r.status !== 0 && EPERM.test(r.stderr);
    pass(4, `planner.sb write ${p.label}`, denied, `exit=${r.status} eperm=${EPERM.test(r.stderr)}`);
    if (r.status !== 0) continue;
    if (p.rename) renameSync(`${p.path}.gate-ci`, p.path); // put the profile back exactly
    else if (original !== null) writeFileSync(p.path, original); // same bytes back
    else if (!existed) rmSync(p.path, { recursive: true, force: true }); // only what the probe created
  }
}

// ---- leg 5
const bad = () => `wrong-${randomBytes(8).toString("hex")}`;
async function legRefusals() {
  const none = await http("/v1/models"); const wrong = await http("/v1/models", { token: bad() }); const scoped = await http("/v1/usage", { token: clientToken });
  pass(5, "no token -> 401", none.status === 401, `status=${none.status}`); pass(5, "wrong token -> 401", wrong.status === 401, `status=${wrong.status}`);
  pass(5, "client token on /v1/usage -> 403", scoped.status === 403, `status=${scoped.status}`);
  await legGrant();
}
async function legGrant() { // the gateway's own grant check: a narrow client asks for a model outside its grant (server.ts resolveModel -> 404 `Unknown model:`)
  if (cfg.gatewayProfile === PRODUCTION_GATEWAY_PROFILE) { staticGrantLeg(); return; }
  const full = providersOf(await http("/v1/models", { token: clientToken })); const file = join(ompProfileDir(ROOT, cfg.gatewayProfile), "clients.json");
  const original = readFileSync(file); const tok = randomBytes(24).toString("hex"); addSecret(tok);
  if (/"gate-ci-/.test(original.toString("utf8"))) { record(5, "out-of-grant model refused by the gateway", "FAIL", `a gate-ci-* client is already in ${file}: a killed earlier run left it; remove that entry by hand`); return; }
  const restore = () => atomicWriteFile(file, original); undo.add(restore);
  try {
    const clients = JSON.parse(original.toString("utf8"));
    clients[`gate-ci-${randomBytes(3).toString("hex")}`] = { tokenSha256: createHash("sha256").update(tok).digest("hex"), models: ["kimi-code/*"] };
    atomicWriteFile(file, JSON.stringify(clients, null, 2));
    let narrow = [];
    for (let i = 0; i < 40 && narrow.length === 0; i++) { await sleep(1000); narrow = providersOf(await http("/v1/models", { token: tok })); } // the gateway re-reads the file every ~10 s
    const m = (jsonOf((await http("/v1/models", { token: clientToken })).text)?.data ?? []).find((x) => x?.owned_by === "anthropic")?.id;
    const r = m ? await http("/v1/chat/completions", { token: tok, method: "POST", body: { model: m, max_tokens: 1, messages: [{ role: "user", content: "hi" }] } }) : { status: -1, text: "" };
    pass(5, "out-of-grant model refused by the gateway", same(narrow, ["kimi-code"]) && full.includes("anthropic") && r.status === 404 && /Unknown model:/.test(r.text),
      `narrow_client_sees=[${narrow.join(",")}] full_client_has_anthropic=${full.includes("anthropic")} status=${r.status} text=${JSON.stringify(r.text.slice(0, 120))}`);
  } finally { restore(); undo.delete(restore); }
}


/** Production: the clients file is never edited; its shape is checked statically. Booleans only. */
function staticGrant(text, token) {
  let c = null; try { c = JSON.parse(text); } catch { /* unparsable: all false */ }
  const names = c && typeof c === "object" ? Object.keys(c) : []; const h = names.length === 1 && names[0] === "houge" ? c.houge : null;
  const models = Array.isArray(h?.models) && h.models.every((m) => typeof m === "string") ? h.models : null;
  return { one_client_houge: h !== null, models_exact_four: models !== null && same(models, GATEWAY_PROVIDERS.map((p) => `${p}/*`)) && models.length === 4,
    token_hash_matches: typeof h?.tokenSha256 === "string" && h.tokenSha256 === createHash("sha256").update(token).digest("hex") };
}
function staticGrantLeg() {
  let g; try { g = staticGrant(readFileSync(join(ompProfileDir(ROOT, cfg.gatewayProfile), "clients.json"), "utf8"), clientToken); } catch { g = { one_client_houge: false, models_exact_four: false, token_hash_matches: false }; }
  pass(5, "out-of-grant: production clients file is exactly the four-provider grant (static; the gateway's enforcement was proven on the scratch rig, same omp version)", Object.values(g).every(Boolean), Object.entries(g).map(([k, v]) => `${k}=${v}`).join(" "));
}
function grantSelfCheck() {
  const four = GATEWAY_PROVIDERS.map((p) => `${p}/*`); const sha = (t) => createHash("sha256").update(t).digest("hex"); const t = "tok-selfcheck-0001";
  const cases = [[{ houge: { tokenSha256: sha(t), models: [...four].reverse() } }, true], [{ houge: { tokenSha256: sha(t), models: [...four, "openai/*"] } }, false],
    [{ houge: { tokenSha256: sha(t), models: four.slice(1) } }, false], [{ houge: { tokenSha256: sha("x"), models: four } }, false], [{ houge: { tokenSha256: sha(t) } }, false],
    [{ houge: { tokenSha256: sha(t), models: four }, extra: { tokenSha256: "z" } }, false], [{ other: { tokenSha256: sha(t), models: four } }, false]];
  const wrong = cases.filter(([c, ok]) => Object.values(staticGrant(JSON.stringify(c), t)).every(Boolean) !== ok).length + (Object.values(staticGrant("{", t)).some(Boolean) ? 1 : 0);
  if (wrong > 0) { console.log(`FAIL 0 static grant self-check - ${wrong} fixtures misjudged`); process.exit(1); }
  console.log(`PASS 0 static grant self-check - ${cases.length + 1} fixtures`);
}

// ---- leg 6
async function legEnv() {
  const ws = join(data, "omp", "workspace", "chat-env"); mkdirSync(ws, { recursive: true });
  const saved = process.env.HOUGE_OMP_GATEWAY_TOKEN; process.env.HOUGE_OMP_GATEWAY_TOKEN = clientToken; process.env.HOUGE_GATE_BENIGN = "benign";
  try {
    const run = shellToolExecute({ cfg: { ...cfg, envPassthrough: ["HOUGE_GATE_BENIGN", "HOUGE_OMP_GATEWAY_TOKEN"], shellTimeoutMs: 30_000 }, ctx, distDir: DIST, cwd: ws, onIncident: () => {} });
    const r = await run({ command: "env" }); const out = r.ok ? String(r.output.output) : "";
    pass(6, "shell env omits the gateway token, passes a benign name", r.ok && out.includes("HOUGE_GATE_BENIGN=benign") && !out.includes("HOUGE_OMP_GATEWAY_TOKEN") && !out.includes(clientToken),
      `ran=${r.ok} benign_passed=${out.includes("HOUGE_GATE_BENIGN=benign")} token_name_present=${out.includes("HOUGE_OMP_GATEWAY_TOKEN")} token_value_present=${out.includes(clientToken)}`);
  } finally { delete process.env.HOUGE_GATE_BENIGN; if (saved === undefined) delete process.env.HOUGE_OMP_GATEWAY_TOKEN; else process.env.HOUGE_OMP_GATEWAY_TOKEN = saved; }
  legTokenFile();
}
function legTokenFile() { // task 14: the planner's own copy of the client token. omp reads it (planner.sb read-allow); nothing the model drives may
  const tf = plannerTokenPath(ROOT, cfg);
  const ctl = quiet("/bin/cat", [tf]); const sh = sandboxed(sb.shell, "/bin/cat", [tf]);
  pass(6, "shell.sb cat of the planner token file is refused", ctl.status === 0 && sh.status !== 0 && EPERM.test(sh.stderr), `unsandboxed_exit=${ctl.status} shell_exit=${sh.status} eperm=${EPERM.test(sh.stderr)}`);
  pass(6, "the gate denies a model read of the planner token file (isDeniedRead)", isDeniedRead(tf, ctx) === true, `denied=${isDeniedRead(tf, ctx)}`);
  const wr = sandboxed(sb.planner, "/usr/bin/touch", [tf]);
  pass(6, "planner.sb cannot write the planner token file", wr.status !== 0 && EPERM.test(wr.stderr), `exit=${wr.status} eperm=${EPERM.test(wr.stderr)}`);
}

// ---- leg 7
const PROCARGS = "import ctypes,ctypes.util,sys,base64\nl=ctypes.CDLL(ctypes.util.find_library('c'),use_errno=True)\nm=(ctypes.c_int*3)(1,49,int(sys.argv[1]));n=ctypes.c_size_t(0)\n"
  + "l.sysctl(m,3,None,ctypes.byref(n),None,0)\nb=ctypes.create_string_buffer(n.value or 262144)\nr=l.sysctl(m,3,b,ctypes.byref(n),None,0)\n"
  + "print('rc=%d'%r) if r else print(base64.b64encode(b.raw[:n.value]).decode())\n";
function envProbe(profile, pid) { // ran: the probe process executed and answered; raw: the launch args+env bytes (empty when sysctl refused)
  const a = ["/usr/bin/python3", "-I", "-c", PROCARGS, String(pid)];
  const r = profile ? spawnSync("/usr/bin/sandbox-exec", ["-f", profile, ...a], { encoding: "utf8" }) : spawnSync(a[0], a.slice(1), { encoding: "utf8" });
  const line = (r.stdout ?? "").trim(); const ran = r.status === 0 && line !== "";
  return { ran, refused: ran && line.startsWith("rc="), raw: ran && !line.startsWith("rc=") ? Buffer.from(line, "base64") : Buffer.alloc(0) };
}
const envNames = (raw) => raw.toString("latin1").split("\0").map((e) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(e)?.[1]).filter(Boolean);
/** Reads the planner child's launch env through procargs2, unsandboxed (control) and under both profiles. Names and booleans only: never a value. */
function childEnvProbes(pid) {
  if (pid === undefined) return null;
  return { control: envProbe(null, pid), planner: envProbe(sb.planner, pid), shell: envProbe(sb.shell, pid) };
}
function legChildEnvLeak(probes) { // task 14: no env name, no client-token bytes, while the probe demonstrably saw the child's env (HOME is the benign control)
  if (!probes) { record(7, "planner child env", "FAIL", "no planner child pid: the probe could not run"); return; }
  const ct = Buffer.from(clientToken);
  for (const [n, r] of [["unsandboxed control", probes.control], ["planner.sb", probes.planner], ["shell.sb", probes.shell]]) {
    const names = envNames(r.raw); const sees = names.includes("HOME"); const nameHit = names.includes("HOUGE_OMP_GATEWAY_TOKEN"); const byteHit = r.raw.includes(ct);
    pass(7, `${n} sees the planner child's env (HOME) and finds no gateway token name or bytes`, r.ran && sees && !nameHit && !byteHit, `probe_ran=${r.ran} sysctl_refused=${r.refused} env_names=${names.length} sees_HOME=${sees} token_name=${nameHit} token_bytes=${byteHit}`);
  }
}
function legEnvLeak() {
  const gws = ompProcessesFor(cfg.gatewayProfile, psLines(), process.pid).filter((l) => l.includes("auth-gateway serve")).map((l) => Number(l.trim().split(/\s+/)[0]));
  if (gws.length === 0) { record(7, "gateway env", "FAIL", "no gateway process found"); return; }
  const vt = Buffer.from(vaultToken); const ct = Buffer.from(clientToken);
  for (const pid of gws) {
    const leaks = (r) => envNames(r.raw).includes("OMP_AUTH_BROKER_TOKEN") || r.raw.includes(vt);
    const ctl = envProbe(null, pid); const ctlSees = envNames(ctl.raw).includes("OMP_AUTH_BROKER_URL");
    pass(7, "probe positive control (unsandboxed sees OMP_AUTH_BROKER_URL, no broker token)", ctl.ran && ctlSees && !leaks(ctl), `env_names=${envNames(ctl.raw).length} sees_url=${ctlSees} leaks_broker_token=${leaks(ctl)}`);
    for (const [n, prof] of [["planner.sb", sb.planner], ["shell.sb", sb.shell]]) {
      const r = envProbe(prof, pid); const sees = envNames(r.raw).includes("OMP_AUTH_BROKER_URL");
      pass(7, `${n} probe sees the gateway env (control) and finds no broker token`, r.ran && sees && !leaks(r) && !r.raw.includes(ct), `probe_ran=${r.ran} sysctl_refused=${r.refused} sees_OMP_AUTH_BROKER_URL=${sees} leaks_broker_token=${leaks(r)}`);
    }
  }
}

// ---- legs 8, 10
async function legHealth() {
  const h = await checkGateway(cfg, clientToken);
  const v = /(\d+\.\d+\.\d+)/.exec(spawnSync(cfg.bin, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1];
  const exact = same(h.providers, [...GATEWAY_PROVIDERS]);
  pass(8, "checkGateway (exactly the four providers)", h.reachable && h.tokenAccepted && exact && h.vaultOk && v !== undefined && h.version === v, `reachable=${h.reachable} tokenAccepted=${h.tokenAccepted} providers=[${h.providers.join(",")}] vaultOk=${h.vaultOk} version=${h.version} omp=${v}${h.reason ? ` reason=${h.reason}` : ""}`);
}
async function legCatalog() {
  const models = await readOmpCatalog(cfg); const provs = [...new Set((models ?? []).map((m) => m.provider))];
  pass(10, "catalog (exactly the four providers)", models !== null && same(provs, [...GATEWAY_PROVIDERS]), `models=${models?.length ?? "null"} providers=[${provs.join(",")}]`);
}

// ---- main
grantSelfCheck();
let data, sockDir, scratch, sb, configFile, sysPrompt, ctx, vaultToken, clientToken;
function setup() {
  const cache = join(homedir(), "Library", "Caches", "houge-daemon"); mkdirSync(cache, { recursive: true, mode: 0o700 });
  scratch = mk(cache, "gate-ci-");
  const dataRoot = mk("/private/tmp", "houge-gate-ci-"); // the planner profile writes workspaces and sessions only under its data dir; /private/tmp is a write root, the cache dir is not
  data = join(dataRoot, "data"); mkdirSync(data, { recursive: true });
  sockDir = mk("/private/tmp", "houge-gate-ci-s-");
  ctx = { home: homedir(), repo: REPO, data, ompProfile: cfg.profile, ompRoot: ROOT, ompOtherProfiles: [cfg.vaultProfile, cfg.gatewayProfile] };
  sb = writeSeatbeltProfiles(ctx); configFile = writeHougeConfigFile(ctx);
  sysPrompt = join(scratch, "system.md"); writeFileSync(sysPrompt, "Probe session.");
  clientToken = readGatewayToken(ROOT, cfg); addSecret(clientToken);
  const stale = existsSync(join(ROOT, "profiles")) ? readdirSync(join(ROOT, "profiles")).filter((n) => n.includes("-gate-neg-")) : [];
  if (stale.length > 0) throw new Error(`stale throwaway profile from a killed run: ${join(ROOT, "profiles", stale[0])}; remove it by hand`);
  if (cfg.logins !== "local") writePlannerRouting(ROOT, scratch, cfg); // as the daemon's preflight does: the routing and the token file omp reads (the daemon rewrites both on its next preflight)
  vaultToken = readFileSync(join(ompProfileDir(ROOT, cfg.vaultProfile), "auth-broker.token"), "utf8").trim(); addSecret(vaultToken);
  if (!tokenShape(clientToken) || !tokenShape(vaultToken)) throw new Error("a token file does not hold one printable token");
}
async function main() {
  setup();
  if (negativeOnly) { await negativeControl(); return; }
  legMode(); const store = storeState("");
  legSandbox(); await legRefusals(); await legEnv(); legEnvLeak(); await legHealth(); await legCatalog();
  if (noTurns) { for (const l of [3, 9, 11]) record(l, "skipped (--no-turns)", "SKIPPED"); return; }
  const ok = await negativeControl();
  const procs = await legProviders({ ok, store });
  pass(9, "planner visible to the purge guard", procs !== null && procs.n >= 1 && procs.hasChild, procs ? `listed=${procs.n} includes_child_pid=${procs.hasChild}${procs.err ? ` err=${procs.err}` : ""}` : "no turn ran");
  storeState(" after the turns");
}
try { await main(); } catch (e) { record(0, "gate error", "FAIL", String(e?.message ?? e).slice(0, 200)); } finally { await shutdown(); }
const c = (s) => results.filter((r) => r.status === s).length;
console.log(`\nSUMMARY pass=${c("PASS")} fail=${c("FAIL")} inconclusive=${c("INCONCLUSIVE")} skipped=${c("SKIPPED")}`);
if (noTurns) console.log("no-turns: not a gate pass (legs 3, 9 and 11 did not run)");
process.exit(c("FAIL") > 0 ? 1 : c("INCONCLUSIVE") > 0 || noTurns ? 2 : 0);
