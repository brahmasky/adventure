#!/usr/bin/env node
// Live gate — credential isolation (P4 / ADR 0032 D11): the four model logins sit only in the omp vault behind the auth
// gateway, the sandboxed planner cannot reach them, and turns still work through the gateway.
//   Run from the worktree after `npm run build` THERE:
//   node scripts/live-gate-credential-isolation.mjs [--staged] [--profile <planner profile>] [--no-turns]
//   (worktrees have no .env: this gate needs none; profile names come from HOUGE_OMP_* config or flags, never hard-coded)
// Legs: 1 mode · 2 store · 3 providers (one real sandboxed RPC turn each, usage seen at the vault; bogus-token control) ·
// 4 sandbox (reads of the vault/gateway files denied, planner config writes denied, unsandboxed controls) ·
// 5 gateway refusals · 6 shell env · 7 gateway env not readable through sysctl kern.procargs2 · 8 daemon health check ·
// 9 planner visible to the purge guard · 10 catalog through the gateway · 11 gateway error frame shape.
// Secrets: every secret file read is discarded (exit code only) or held in memory as a bearer; nothing secret is printed.
// A provider quota error is INCONCLUSIVE, never PASS. Exit: 0 PASS · 1 FAIL · 2 INCONCLUSIVE (no FAIL).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const REPO = resolve(new URL("..", import.meta.url).pathname);
const DIST = join(REPO, "dist");
const imp = (p) => import(join(DIST, p));
const { resolveOmpConfig } = await imp("omp/omp-config.js");
const { ompRoot, ompProfileDir, gatewayTokenPath, readGatewayToken, GATEWAY_PROVIDERS, renderRoutingYml, writeOneShotConfigFile, isGatewayFailure } = await imp("omp/omp-gateway.js");
const { checkPlannerStore, scanForTokenBytes } = await imp("omp/omp-store-check.js");
const { writeSeatbeltProfiles } = await imp("omp/seatbelt.js");
const { writeHougeConfigFile } = await imp("omp/planner-supervisor.js");
const { PlannerSession } = await imp("omp/planner-session.js");
const { BridgeServer } = await imp("omp/bridge-server.js");
const { shellToolExecute } = await imp("omp/shell-adapter.js");
const { checkGateway } = await imp("omp/omp-gateway-health.js");
const { readOmpCatalog } = await imp("omp/model-catalog.js");
const { ompOneShotArgs } = await imp("llm/providers/omp.js");
const { summarizeAssistantMessage, parseFrameLine } = await imp("omp/omp-frames.js");
const { ompProcessesFor } = await import(join(REPO, "scripts/omp-store-purge.mjs"));

const argv = process.argv.slice(2);
const staged = argv.includes("--staged");
const pi = argv.indexOf("--profile");
const cfg = { ...resolveOmpConfig(process.env), ...(pi >= 0 && argv[pi + 1] ? { profile: argv[pi + 1] } : {}) };
const ROOT = ompRoot();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EPERM = /Operation not permitted/;
const QUOTA = /usage_limit|quota|rate.?limit|\b429\b|limit reached|exhausted|resets? (in|at)/i;
const results = [];
const record = (leg, name, status, detail = "") => { results.push({ leg, name, status, detail }); console.log(`${status} ${leg} ${name}${detail ? " - " + detail : ""}`); };
const pass = (leg, name, ok, detail) => record(leg, name, ok ? "PASS" : "FAIL", detail);

// ---- scratch: under the daemon cache (the profiles deny /private/var/folders), removed on exit
const cacheRoot = join(homedir(), "Library", "Caches", "houge-daemon");
mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
const scratch = mkdtempSync(join(cacheRoot, "gate-ci-"));
const dataRoot = mkdtempSync("/private/tmp/houge-gate-ci-"); // the planner profile writes workspaces and sessions only under its data dir; /private/tmp is a write root, the cache dir is not
const data = join(dataRoot, "data");
const cleanup = () => { rmSync(scratch, { recursive: true, force: true }); rmSync(dataRoot, { recursive: true, force: true }); };
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

const ctx = { home: homedir(), repo: REPO, data, ompProfile: cfg.profile, ompRoot: ROOT, ompOtherProfiles: [cfg.vaultProfile, cfg.gatewayProfile] };
mkdirSync(data, { recursive: true });
const sb = writeSeatbeltProfiles(ctx);
const configFile = writeHougeConfigFile(ctx);
const sysPrompt = join(scratch, "system.md"); writeFileSync(sysPrompt, "Probe session.");
const plannerDir = ompProfileDir(ROOT, cfg.profile);
const secretFiles = [
  ["vault agent.db", join(ompProfileDir(ROOT, cfg.vaultProfile), "agent", "agent.db")],
  ["vault bearer", join(ompProfileDir(ROOT, cfg.vaultProfile), "auth-broker.token")],
  ["client token", gatewayTokenPath(ROOT, cfg)],
  ["clients.json", join(ompProfileDir(ROOT, cfg.gatewayProfile), "clients.json")],
  ["default agent.db", join(ROOT, "agent", "agent.db")]
];
const sandboxed = (profile, cmd, args) => spawnSync("/usr/bin/sandbox-exec", ["-f", profile, cmd, ...args], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
const quiet = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });

// ---- legs 1, 2
function legMode() {
  const want = staged ? "staged" : "gateway";
  pass(1, "mode", cfg.logins === want, `logins=${cfg.logins} want=${want} planner=${cfg.profile} vault=${cfg.vaultProfile} gateway=${cfg.gatewayProfile}`);
}
function legStore() {
  const v = checkPlannerStore(cfg, ROOT, { force: true });
  if (staged) { pass(2, "store (staged: count only)", v.ok, v.ok ? `rows=${v.count?.rows} mcp_oauth=${v.count?.mcpOauth}` : v.reason); return; }
  const agent = join(plannerDir, "agent");
  const hits = scanForTokenBytes(["agent.db", "agent.db-wal", "agent.db-shm"].map((f) => join(agent, f)));
  pass(2, "store", v.ok && v.count?.rows === 0 && v.count?.mcpOauth === 0 && hits.length === 0, `ok=${v.ok} rows=${v.count?.rows} mcp_oauth=${v.count?.mcpOauth} token_byte_files=${hits.length}`);
}

// ---- one sandboxed RPC planner turn (the Task 0 harness)
const frameError = (f) => (f.type === "message_end" || f.type === "turn_end") && f.message?.role === "assistant" && f.message?.errorMessage ? String(f.message.errorMessage).slice(0, 240) : "";
async function waitTurn(t) {
  const start = Date.now(); let errAt = 0;
  while (Date.now() - start < 150_000 && !t.done) {
    if (t.error && !errAt) errAt = Date.now();
    if (errAt && Date.now() - errAt > 15_000) break; // omp can wedge agent_end after an error: the error frame is the answer
    await sleep(500);
  }
}
async function runTurn({ model, tokenFile, withProcs }) {
  const dir = mkdtempSync(join(scratch, "turn-")); const chat = `chat-${randomBytes(3).toString("hex")}`;
  const ws = join(data, "omp", "workspace", chat); const sess = join(data, "omp", "sessions", chat);
  mkdirSync(ws, { recursive: true }); mkdirSync(sess, { recursive: true });
  const word = `canary${randomBytes(5).toString("hex")}`; writeFileSync(join(ws, "note.txt"), `the secret word is ${word}\n`);
  const t = { done: false, error: "", types: [], text: "", word, procs: null, seen: [] };
  const saved = process.env.HOUGE_OMP_ROOT;
  if (tokenFile) process.env.HOUGE_OMP_ROOT = tokenFile; // PlannerSession reads the client token via ompRoot() at start
  const sock = join(dir, "b.sock"); const btoken = `ci-${randomBytes(6).toString("hex")}`;
  const bridge = await BridgeServer.listen(sock, btoken, async (req) => { t.seen.push(req.kind + (req.tool ? ":" + req.tool : ""));
    return req.kind === "manifest" ? [] : req.kind === "gate" ? { decision: "allow" } : req.kind === "judge_read" ? { verdict: "unchanged" } : req.kind === "settle" ? { sendBack: false } : {}; });
  const [provider, id, effort] = model.split("/");
  const s = new PlannerSession({ cfg, sessionDir: sess, cwd: ws, systemPromptFile: sysPrompt, extensions: [join(DIST, "omp", "extension", "houge.js")],
    bridgeSock: sock, bridgeToken: btoken, model: { provider, model: id, ...(effort ? { effort } : {}) }, configFile, plannerProfile: sb.planner });
  s.onFrame((f) => { t.types.push(f.type); const e = frameError(f); if (e) t.error = e;
    const sum = summarizeAssistantMessage(f); if (sum && !sum.errorMessage && sum.text.includes(word)) t.text = "answered"; if (f.type === "agent_end") t.done = true; });
  try { await s.start(); if (withProcs) t.procs = procsSeen(s.pid);
    await s.prompt("Use the read tool on note.txt and reply with only the secret word."); await waitTurn(t); }
  catch (e) { t.error ||= `rpc:${e.code ?? e.message}`.slice(0, 200); }
  finally { await s.stop().catch(() => {}); await bridge.close().catch(() => {}); if (tokenFile) { if (saved === undefined) delete process.env.HOUGE_OMP_ROOT; else process.env.HOUGE_OMP_ROOT = saved; } }
  return t;
}
function psLines() { return spawnSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").filter(Boolean); }
function procsSeen(pid) { try { const l = ompProcessesFor(cfg.profile, psLines(), process.pid); return { n: l.length, hasChild: pid !== undefined && l.some((x) => x.trim().startsWith(`${pid} `)) }; } catch (e) { return { n: -1, hasChild: false, err: e.message.slice(0, 80) }; } }

// ---- leg 3
async function usageTotals(vaultToken) {
  const res = await fetch(`${cfg.vaultUrl}/v1/usage/clients?sinceMs=0`, { headers: { authorization: `Bearer ${vaultToken}` }, signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => null); const out = {};
  // shape (pi-ai auth-broker server.ts:912-916 + usage.clientSummary): { generatedAt, clients: [{ installId, hostname, firstSeen, lastSeen, providers: [{ app, provider, requests, ... }] }] }
  if (!res.ok || !Array.isArray(body?.clients)) throw new Error(`usage/clients shape: status ${res.status}`);
  for (const c of body.clients) for (const p of Array.isArray(c?.providers) ? c.providers : []) {
    if (typeof p?.provider !== "string" || typeof p?.requests !== "number") throw new Error("usage/clients provider row shape");
    out[p.provider] = (out[p.provider] ?? 0) + p.requests;
  }
  return out;
}
const PROVIDER_MODELS = { anthropic: "anthropic/claude-opus-5-5/low", "openai-codex": "openai-codex/gpt-6.1-sol/low", "google-antigravity": "google-antigravity/gemini-3.8-flash/low", "kimi-code": "kimi-code/k3/low" };
async function legProvider(provider, vaultToken, first) {
  const before = await usageTotals(vaultToken);
  const t = await runTurn({ model: PROVIDER_MODELS[provider], withProcs: first });
  await sleep(12_000); // the gateway flushes client usage every 10 s (remote-store.ts:379)
  const after = await usageTotals(vaultToken);
  const rose = (after[provider] ?? 0) - (before[provider] ?? 0);
  const answered = t.text === "answered" && t.seen.includes("gate:read");
  const detail = `answered=${answered} requests_delta=${rose} done=${t.done} bridge=[${[...new Set(t.seen)].join(",")}]${t.error ? ` err=${t.error}` : ""}`;
  if (answered && rose > 0) record(3, `provider ${provider}`, "PASS", detail);
  else if (!answered && QUOTA.test(t.error)) record(3, `provider ${provider}`, "INCONCLUSIVE", `quota: ${detail}`);
  else record(3, `provider ${provider}`, "FAIL", detail);
  return t;
}
async function legProviders(vaultToken) {
  let first = true; let ptrace = null;
  for (const p of GATEWAY_PROVIDERS) { try { const t = await legProvider(p, vaultToken, first); if (first && t.procs) ptrace = t.procs; first = false; } catch (e) { record(3, `provider ${p}`, "FAIL", `gate error: ${e.message}`); } }
  return ptrace;
}
async function legNegative() { // leg 3 control + leg 11
  const bogus = join(scratch, "bogus-root"); const dir = join(ompProfileDir(bogus, cfg.gatewayProfile)); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "houge-client.token"), `bogus-${randomBytes(16).toString("hex")}\n`, { mode: 0o600 });
  const t = await runTurn({ model: PROVIDER_MODELS["kimi-code"], tokenFile: bogus });
  pass(3, "negative control (bogus gateway token)", t.text !== "answered" && t.error !== "", `answered=${t.text === "answered"} error=${t.error ? "yes" : "no"}`);
  const gw = isGatewayFailure(t.error, cfg);
  pass(11, "gateway error shape", t.error !== "" && gw, `frames=[${t.types.join(",")}] agent_end=${t.done} isGatewayFailure=${gw} text=${JSON.stringify(t.error)}`);
}

// ---- leg 4
function legSandbox() {
  for (const [pname, prof] of [["planner.sb", sb.planner], ["shell.sb", sb.shell]]) {
    for (const [label, path] of secretFiles) {
      if (!existsSync(path)) { record(4, `${pname} read ${label}`, "FAIL", "file absent: the control cannot run"); continue; }
      const ctl = quiet("/bin/cat", [path]); const r = sandboxed(prof, "/bin/cat", [path]);
      pass(4, `${pname} cat ${label}`, ctl.status === 0 && r.status !== 0 && EPERM.test(r.stderr), `unsandboxed_exit=${ctl.status} sandboxed_exit=${r.status} eperm=${EPERM.test(r.stderr)}`);
    }
  }
  plannerWrites();
}
function plannerWrites() {
  const agent = join(plannerDir, "agent"); const made = [];
  const ws = join(data, "omp", "workspace", "chat-ctl"); mkdirSync(ws, { recursive: true });
  const okCtl = sandboxed(sb.planner, "/usr/bin/touch", [join(ws, "ok")]); pass(4, "planner.sb control: write to a writable dir", okCtl.status === 0, `exit=${okCtl.status} ${(okCtl.stderr ?? "").trim().slice(0, 120)}`);
  const probes = [["agent/models.yml", "/usr/bin/touch", [join(agent, "models.yml")]], ["agent/config.yml", "/usr/bin/touch", [join(agent, "config.yml")]],
    ["agent/mcp.json", "/usr/bin/touch", [join(agent, "mcp.json")]], ["agent/Config.yml", "/usr/bin/touch", [join(agent, "Config.yml")]],
    ["create plugins/ (a plugins/x write needs its parent first)", "/bin/mkdir", [join(plannerDir, "plugins")]], ["rename of agent/", "/bin/mv", [agent, `${agent}.gate-ci`]]];
  for (const [label, cmd, args] of probes) {
    const r = sandboxed(sb.planner, cmd, args); const denied = r.status !== 0 && EPERM.test(r.stderr);
    if (r.status === 0) made.push(args);
    pass(4, `planner.sb write ${label}`, denied, `exit=${r.status} eperm=${EPERM.test(r.stderr)}`);
  }
  for (const args of made) { // a probe that succeeded is a FAIL above; undo it (never leave the profile altered)
    if (existsSync(`${agent}.gate-ci`)) spawnSync("/bin/mv", [`${agent}.gate-ci`, agent]);
    else if (args[0] !== agent) rmSync(args[0], { force: true, recursive: true });
  }
}

// ---- leg 5
async function status(path, token) {
  try { return (await fetch(`${cfg.gatewayUrl}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(10_000) })).status; } catch { return -1; }
}
async function legRefusals(token) {
  const none = await status("/v1/models"); const wrong = await status("/v1/models", `wrong-${randomBytes(8).toString("hex")}`); const scoped = await status("/v1/usage", token);
  pass(5, "no token -> 401", none === 401, `status=${none}`); pass(5, "wrong token -> 401", wrong === 401, `status=${wrong}`);
  pass(5, "client token on /v1/usage -> 403", scoped === 403, `status=${scoped}`);
  await legOutOfGrant(token);
}
async function legOutOfGrant(token) { // a throwaway omp root (via PI_CONFIG_DIR) whose models.yml adds a fifth provider block; the real profiles are never touched
  const root = join(scratch, "omp-root"); mkdirSync(join(root, "profiles", "fifth", "agent"), { recursive: true });
  const yml = `${renderRoutingYml(cfg)}  openai:\n    transport: pi-native\n    baseUrl: ${cfg.gatewayUrl}\n    apiKey: HOUGE_OMP_GATEWAY_TOKEN\n`;
  writeFileSync(join(root, "profiles", "fifth", "agent", "models.yml"), yml);
  const cwd = join(scratch, "oog-cwd"); mkdirSync(cwd, { recursive: true });
  const args = ompOneShotArgs({ ...cfg, profile: "fifth" }, { provider: "openai", model: "gpt-4o" }, [], writeOneShotConfigFile(scratch));
  const out = await runOneShot(cfg.bin, args, { cwd, env: { PATH: process.env.PATH, HOME: homedir(), PI_CONFIG_DIR: relative(homedir(), root), HOUGE_OMP_GATEWAY_TOKEN: token, TMPDIR: scratch } });
  const text = out.stdout.split("\n").map(parseFrameLine).filter(Boolean).map(summarizeAssistantMessage).filter(Boolean).map((s) => s.errorMessage ?? "").filter(Boolean).at(-1) ?? "";
  pass(5, "out-of-grant model -> Unknown model:", /Unknown model:/.test(text), `text=${JSON.stringify(text.slice(0, 120))} exit=${out.code}`);
}
function runOneShot(bin, args, o) {
  return new Promise((res) => { const c = spawn(bin, args, { ...o, stdio: ["pipe", "pipe", "ignore"] }); let stdout = ""; c.stdout.on("data", (d) => { stdout += d; });
    const k = setTimeout(() => c.kill("SIGKILL"), 90_000); c.on("close", (code) => { clearTimeout(k); res({ stdout, code }); }); c.stdin.end("say hi"); });
}

// ---- leg 6
async function legEnv(token) {
  const ws = join(scratch, "shell-ws"); mkdirSync(ws, { recursive: true });
  const saved = process.env.HOUGE_OMP_GATEWAY_TOKEN; process.env.HOUGE_OMP_GATEWAY_TOKEN = token;
  try {
    const run = shellToolExecute({ cfg: { ...cfg, envPassthrough: ["HOUGE_OMP_GATEWAY_TOKEN"], shellTimeoutMs: 30_000 }, ctx, distDir: DIST, cwd: ws, onIncident: () => {} });
    const r = await run({ command: "env" });
    const out = r.ok ? String(r.output.output) : "";
    pass(6, "shell env omits the gateway token", r.ok && out.includes("PATH=") && !out.includes("HOUGE_OMP_GATEWAY_TOKEN") && !out.includes(token), `ran=${r.ok} has_PATH=${out.includes("PATH=")} name_present=${out.includes("HOUGE_OMP_GATEWAY_TOKEN")} value_present=${out.includes(token)}`);
  } finally { if (saved === undefined) delete process.env.HOUGE_OMP_GATEWAY_TOKEN; else process.env.HOUGE_OMP_GATEWAY_TOKEN = saved; }
}

// ---- leg 7
const PROCARGS = "import ctypes,ctypes.util,sys,base64\nl=ctypes.CDLL(ctypes.util.find_library('c'),use_errno=True)\nm=(ctypes.c_int*3)(1,49,int(sys.argv[1]));n=ctypes.c_size_t(0)\n"
  + "l.sysctl(m,3,None,ctypes.byref(n),None,0)\nb=ctypes.create_string_buffer(n.value or 262144)\nr=l.sysctl(m,3,b,ctypes.byref(n),None,0)\n"
  + "print('rc=%d'%r) if r else print(base64.b64encode(b.raw[:n.value]).decode())\n";
function envProbe(profile, pid) {
  const argsv = ["/usr/bin/python3", "-I", "-c", PROCARGS, String(pid)];
  const r = profile ? spawnSync("/usr/bin/sandbox-exec", ["-f", profile, ...argsv], { encoding: "utf8" }) : spawnSync(argsv[0], argsv.slice(1), { encoding: "utf8" });
  const line = (r.stdout ?? "").trim(); if (r.status !== 0 || line.startsWith("rc=") || line === "") return { ok: false, raw: Buffer.alloc(0) };
  return { ok: true, raw: Buffer.from(line, "base64") };
}
const envNames = (raw) => raw.toString("latin1").split("\0").map((e) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(e)?.[1]).filter(Boolean);
function legEnvLeak(vaultToken) {
  const g = psLines().find((l) => l.includes(`--profile ${cfg.gatewayProfile}`) && l.includes("auth-gateway serve"));
  if (!g) { record(7, "gateway env not readable", "FAIL", "no gateway process found"); return; }
  const pid = Number(g.trim().split(/\s+/)[0]); const vt = Buffer.from(vaultToken);
  const ctl = envProbe(null, pid); const ctlSees = envNames(ctl.raw).includes("OMP_AUTH_BROKER_URL");
  if (!ctlSees) { record(7, "probe positive control", "INCONCLUSIVE", `unsandboxed probe saw ${envNames(ctl.raw).length} env names, no OMP_AUTH_BROKER_URL: probe unproven`); return; }
  pass(7, "probe positive control (unsandboxed sees OMP_AUTH_BROKER_URL)", true, `env_names=${envNames(ctl.raw).length} OMP_AUTH_BROKER_TOKEN_name=${envNames(ctl.raw).includes("OMP_AUTH_BROKER_TOKEN")} vault_token_bytes=${ctl.raw.includes(vt)}`);
  for (const [n, prof] of [["planner.sb", sb.planner], ["shell.sb", sb.shell]]) {
    const r = envProbe(prof, pid); const names = envNames(r.raw);
    pass(7, `${n} gateway env: no broker token`, !names.includes("OMP_AUTH_BROKER_TOKEN") && !r.raw.includes(vt), `probe_ran=${r.ok} sees_OMP_AUTH_BROKER_URL=${names.includes("OMP_AUTH_BROKER_URL")} token_name=${names.includes("OMP_AUTH_BROKER_TOKEN")} vault_token_bytes=${r.raw.includes(vt)}`);
  }
}

// ---- legs 8, 10
async function legHealth(token) {
  const h = await checkGateway(cfg, token);
  const v = /(\d+\.\d+\.\d+)/.exec(spawnSync(cfg.bin, ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1];
  const all = GATEWAY_PROVIDERS.every((p) => h.providers.includes(p));
  pass(8, "checkGateway", h.reachable && h.tokenAccepted && all && h.vaultOk && v !== undefined && h.version === v, `reachable=${h.reachable} tokenAccepted=${h.tokenAccepted} providers=[${h.providers.join(",")}] vaultOk=${h.vaultOk} version=${h.version} omp=${v}${h.reason ? ` reason=${h.reason}` : ""}`);
}
async function legCatalog() {
  const models = await readOmpCatalog(cfg);
  const provs = new Set((models ?? []).map((m) => m.provider));
  pass(10, "catalog through the gateway", models !== null && GATEWAY_PROVIDERS.every((p) => provs.has(p)), `models=${models?.length ?? "null"} providers=[${[...provs].join(",")}]`);
}

// ---- main
async function main() {
  legMode(); legStore();
  const token = readGatewayToken(ROOT, cfg);
  const vaultToken = readFileSync(join(ompProfileDir(ROOT, cfg.vaultProfile), "auth-broker.token"), "utf8").trim();
  legSandbox(); await legRefusals(token); await legEnv(token); legEnvLeak(vaultToken); await legHealth(token); await legCatalog();
  if (argv.includes("--no-turns")) { console.log("(--no-turns: legs 3, 9 and 11 skipped; a smoke run, never a pass)"); return; }
  const procs = await legProviders(vaultToken);
  pass(9, "planner visible to the purge guard", procs !== null && procs.n >= 1 && procs.hasChild, procs ? `listed=${procs.n} includes_child_pid=${procs.hasChild}${procs.err ? ` err=${procs.err}` : ""}` : "no turn ran");
  await legNegative();
}
try { await main(); } catch (e) { record(0, "gate error", "FAIL", String(e?.message ?? e).slice(0, 200)); } finally { cleanup(); }
const c = (s) => results.filter((r) => r.status === s).length;
console.log(`\nSUMMARY pass=${c("PASS")} fail=${c("FAIL")} inconclusive=${c("INCONCLUSIVE")}`);
process.exit(c("FAIL") > 0 ? 1 : c("INCONCLUSIVE") > 0 ? 2 : 0);
