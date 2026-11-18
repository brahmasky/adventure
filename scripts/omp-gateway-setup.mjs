#!/usr/bin/env node
// P4 D11 setup: the gateway's client token + clients.json, and the two launchd agents (omp vault, omp gateway).
// Idempotent: a second run changes nothing (the token is the daemon's gateway credential; it is never regenerated).
// It prints the two `launchctl bootstrap` lines for Paco and runs nothing. It never prints a token, and from the repo
// .env it reads only KIMI_CODE_OAUTH_HOST / KIMI_CODE_BASE_URL.
//   node scripts/omp-gateway-setup.mjs [--check-only] [--launch-agents-dir DIR] [--env-file FILE] [--omp-bin P] [--bun-bin P] [--allow-worktree]
//   node scripts/omp-gateway-setup.mjs --grant [--gateway-url URL] [--poll-timeout-ms N]
// --grant is its own mode: it narrows houge.models in clients.json to the three providers (every other key untouched), then polls the
// gateway (re-reads the file every 10 s) until no google-antigravity model is listed. No tool lookup, no plist, no .env read.
// The gateway holds no vault token in its env (any same-user process can read another's env): it reads
// <gateway profile>/auth-broker.token, which this script links to the vault's token file. Paths here are the ~/.omp layout
// the agents and omp use; HOUGE_OMP_ROOT redirects only this script (tests), and it says so loudly.
// Paths are recomputed here, identically to src/omp/omp-gateway.ts (ompRoot / gatewayTokenPath), so the script needs no dist/.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const PROJECT_DIR = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..");
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const KIMI_KEYS = ["KIMI_CODE_OAUTH_HOST", "KIMI_CODE_BASE_URL"];
export const GRANT_MODELS = ["anthropic/*", "openai-codex/*", "kimi-code/*"];
const MODELS = GRANT_MODELS;
const GATEWAY_URL = "http://127.0.0.1:18766";
const POLL_EVERY_MS = 2_000, POLL_TIMEOUT_MS = 30_000;

export function parseArgs(argv) {
  const o = { checkOnly: false, agentsDir: join(homedir(), "Library", "LaunchAgents"), envFile: process.env.HOUGE_ENV_FILE || join(PROJECT_DIR, ".env"), omp: null, bun: null, allowWorktree: false, grant: false, gatewayUrl: GATEWAY_URL, pollTimeoutMs: POLL_TIMEOUT_MS };
  const val = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check-only") o.checkOnly = true;
    else if (argv[i] === "--launch-agents-dir") o.agentsDir = val(i++);
    else if (argv[i] === "--env-file") o.envFile = val(i++);
    else if (argv[i] === "--allow-worktree") o.allowWorktree = true;
    else if (argv[i] === "--grant") o.grant = true;
    else if (argv[i] === "--gateway-url") o.gatewayUrl = val(i++);
    else if (argv[i] === "--poll-timeout-ms") { o.pollTimeoutMs = Number(val(i++)); if (!Number.isFinite(o.pollTimeoutMs) || o.pollTimeoutMs <= 0) throw new Error("--poll-timeout-ms must be a positive number"); }
    else if (argv[i] === "--omp-bin") o.omp = val(i++);
    else if (argv[i] === "--bun-bin") o.bun = val(i++);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return o;
}

/** `command -v`: the first executable file named `name` on PATH, or null. */
export function findTool(name, pathVar = process.env.PATH ?? "") {
  for (const d of pathVar.split(delimiter).filter(Boolean)) {
    try { accessSync(join(d, name), constants.X_OK); return join(d, name); } catch { /* next dir */ }
  }
  return null;
}

/** omp must run and print an x.y.z version (the runtime refuses every spawn otherwise). Returns the version or null. */
function ompVersion(bin) {
  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return /omp\/(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
  } catch { return null; }
}

const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Only the two Kimi endpoint overrides are read from .env; every other value is dropped unread. */
export function kimiEnv(envFile) {
  if (!existsSync(envFile)) return {};
  const parsed = parseEnv(readFileSync(envFile, "utf8"));
  return Object.fromEntries(KIMI_KEYS.filter((k) => parsed[k]).map((k) => [k, parsed[k]]));
}

export function renderPlist(template, v) {
  const extra = Object.entries(v.kimi).map(([k, x]) => `        <key>${k}</key>\n        <string>${xmlEscape(x)}</string>\n`).join("");
  const fill = { __OMP_BIN__: v.omp, __CLIENTS_PATH__: join(v.profileDir, "clients.json"), __PROFILE_DIR__: v.profileDir, __BIN_PATH__: v.binPath };
  let out = template.replace("__EXTRA_ENV__\n", () => extra);
  for (const [k, x] of Object.entries(fill)) out = out.split(k).join(xmlEscape(x));
  return out;
}

/** Write `text` at `path` (0600 or the given mode) only when it differs; returns whether it changed. */
function writeIfChanged(path, text, mode) {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return true;
}

/** The gateway's omp reads its broker token from <its profile>/auth-broker.token; that is a relative link to the vault's, so no env ever holds it. */
const BROKER_LINK_TARGET = "../houge-vault/auth-broker.token";
function ensureBrokerLink(gwDir, create) {
  const link = join(gwDir, "auth-broker.token");
  let st = null;
  try { st = lstatSync(link); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (st === null) { if (create) symlinkSync(BROKER_LINK_TARGET, link); return create ? "created" : "would create"; }
  if (st.isSymbolicLink() && readlinkSync(link) === BROKER_LINK_TARGET) return "present";
  throw new Error(`${link} exists and is not a link to ${BROKER_LINK_TARGET}; move it aside (it was not touched) and rerun`);
}

/** The gateway's client token (created once with `wx`, never overwritten) and clients.json (created if absent). */
function ensureCredentials(gwDir, create) {
  const tokenPath = join(gwDir, "houge-client.token"), clientsPath = join(gwDir, "clients.json");
  const made = [];
  if (create && !existsSync(tokenPath)) { writeFileSync(tokenPath, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); made.push("houge-client.token"); }
  if (!existsSync(tokenPath)) return made; // check-only on a fresh host: nothing to compare yet
  chmodIf(create, tokenPath, 0o600);
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new Error(`${tokenPath} is empty: delete both it and ${clientsPath}, then rerun`);
  const hash = createHash("sha256").update(token).digest("hex");
  if (!existsSync(clientsPath)) {
    if (create) { writeFileSync(clientsPath, `${JSON.stringify({ houge: { tokenSha256: hash, models: MODELS } }, null, 2)}\n`, { flag: "wx", mode: 0o600 }); made.push("clients.json"); }
    return made;
  }
  chmodIf(create, clientsPath, 0o600);
  checkClientsMatch(clientsPath, tokenPath, hash);
  return made;
}

const chmodIf = (doIt, path, mode) => { if (doIt) chmodSync(path, mode); };

/** A stale or malformed clients.json would 401 every daemon call with no hint: refuse, never rewrite (it may hold other clients). */
function checkClientsMatch(clientsPath, tokenPath, hash) {
  const fix = `delete ${clientsPath} and rerun, or set houge.tokenSha256 by hand (the gateway re-reads the file every 10 s)`;
  let entry;
  try { entry = JSON.parse(readFileSync(clientsPath, "utf8"))?.houge; } catch { throw new Error(`${clientsPath} is not valid JSON: ${fix}`); }
  if (!entry || typeof entry !== "object") throw new Error(`${clientsPath} has no "houge" entry: ${fix}`);
  if (entry.tokenSha256 !== hash) throw new Error(`${clientsPath} houge.tokenSha256 does not match ${tokenPath}: ${fix}`);
}

/** An explicit binary must be an absolute path to an existing file (a relative one would resolve against launchd's cwd). */
function checkBin(flag, p) {
  if (p !== null && (!isAbsolute(p) || !existsSync(p))) throw new Error(`${flag} must be an absolute path to an existing file: ${p}`);
}

/** The repo's plists no longer point into it, but a worktree has no .env, so the Kimi overrides would silently drop: refuse unless told. */
function guardWorktree(o) {
  if (PROJECT_DIR.split(sep).includes(".worktrees") && !o.allowWorktree) {
    throw new Error(`${PROJECT_DIR} is under .worktrees/ (no .env of its own): run from the main checkout, or pass --allow-worktree with --env-file or HOUGE_ENV_FILE`);
  }
}

function findTools(o) {
  const omp = o.omp ?? findTool("omp"), bun = o.bun ?? findTool("bun");
  let bad = false;
  for (const [name, p] of [["omp", omp], ["bun", bun]]) {
    console.log(`${p ? "ok  " : "MISS"} ${name} ${p ?? `(not on PATH; pass --${name}-bin)`}`);
    bad ||= !p;
  }
  if (omp && !o.omp) {
    const v = ompVersion(omp);
    console.log(v ? `ok   omp version ${v}` : "BAD  omp --version printed no x.y.z version");
    bad ||= !v;
  }
  if (bad) process.exit(1);
  return { omp, bun };
}

function installAgents(o, v, dirs) {
  mkdirSync(o.agentsDir, { recursive: true });
  const installed = [];
  for (const name of ["vault", "gateway"]) {
    const tpl = readFileSync(join(PROJECT_DIR, "deploy/launchd", `com.houge.omp-${name}.plist.template`), "utf8");
    const out = join(o.agentsDir, `com.houge.omp-${name}.plist`);
    const changed = writeIfChanged(out, renderPlist(tpl, { ...v, profileDir: dirs[name] }), 0o644);
    console.log(`${changed ? "wrote    " : "unchanged"} ${out}`);
    installed.push(out);
  }
  return installed;
}

/** Replace only `houge.models` in clients.json: same-directory 0600 temp, then rename. Refuses a missing file, bad JSON, or no houge entry. */
export function rewriteGrant(path, models) {
  if (!Array.isArray(models) || !models.every((m) => typeof m === "string" && /^[a-z][a-z0-9-]*\/\*$/.test(m))) throw new Error("models must be provider/* patterns");
  if (!existsSync(path)) throw new Error(`${path} does not exist (run the setup first)`);
  let c;
  try { c = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`${path} is not valid JSON`); }
  if (!c || typeof c !== "object" || !c.houge || typeof c.houge !== "object") throw new Error(`${path} has no "houge" entry`);
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...c, houge: { ...c.houge, models } }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Poll GET <url>/v1/models with the client token until no google-antigravity model is listed (true) or the timeout passes (false).
 *  A transport error, a non-2xx or a body that is not the models list is "not yet". The token is only ever sent, never printed. */
export async function pollGrant(url, token, fetchImpl = fetch, clock = realClock, timeoutMs = POLL_TIMEOUT_MS) {
  const start = clock.now();
  for (;;) {
    try {
      const res = await fetchImpl(`${url}/v1/models`, { method: "GET", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
      const data = res.ok ? (await res.json())?.data : null;
      if (Array.isArray(data) && data.length > 0 && !data.some((m) => m?.owned_by === "google-antigravity")) return true;
    } catch { /* not yet */ }
    if (clock.now() - start >= timeoutMs) return false;
    await clock.sleep(POLL_EVERY_MS);
  }
}

async function grantMain(o) {
  const root = process.env.HOUGE_OMP_ROOT || join(homedir(), ".omp");
  const gw = join(root, "profiles", "houge-gateway");
  rewriteGrant(join(gw, "clients.json"), GRANT_MODELS);
  console.log(`clients.json: houge.models = ${GRANT_MODELS.join(", ")}`);
  const token = readFileSync(join(gw, "houge-client.token"), "utf8").trim();
  const ok = await pollGrant(o.gatewayUrl, token, fetch, realClock, o.pollTimeoutMs);
  console.log(ok ? "gateway no longer lists google-antigravity" : `gateway still lists google-antigravity (or is unreachable) after ${o.pollTimeoutMs / 1000} s`);
  if (!ok) process.exit(1);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.grant) return grantMain(o);
  guardWorktree(o);
  checkBin("--omp-bin", o.omp);
  checkBin("--bun-bin", o.bun);
  const root = process.env.HOUGE_OMP_ROOT || join(homedir(), ".omp");
  if (process.env.HOUGE_OMP_ROOT) console.error(`WARNING: HOUGE_OMP_ROOT is set (${root}); the agents and omp use ~/.omp, so outside a test this setup would not match them`);
  console.log(`project dir: ${PROJECT_DIR}\nenv file:    ${o.envFile}${existsSync(o.envFile) ? "" : " (missing: no Kimi overrides)"}`);
  const { omp, bun } = findTools(o);
  const kimi = kimiEnv(o.envFile);
  console.log(`kimi overrides: ${Object.keys(kimi).join(", ") || "none"}`);
  const create = !o.checkOnly;
  const dirs = { vault: join(root, "profiles", "houge-vault"), gateway: join(root, "profiles", "houge-gateway") };
  if (create) for (const d of Object.values(dirs)) { mkdirSync(d, { recursive: true }); chmodSync(d, 0o700); }
  if (existsSync(dirs.gateway)) {
    console.log(`vault token link: ${ensureBrokerLink(dirs.gateway, create)}`);
    console.log(`credentials created: ${ensureCredentials(dirs.gateway, create).join(", ") || "none"}`);
  }
  if (!create) { console.log("check only: nothing written"); return; }
  const binPath = [...new Set([dirname(bun), dirname(omp), ...SYSTEM_PATH])].join(":");
  const installed = installAgents(o, { omp, binPath, kimi }, dirs);
  console.log("\nStart them yourself (vault first; log in three times under houge-vault before the daemon uses the gateway):");
  for (const p of installed) console.log(`  launchctl bootstrap gui/$(id -u) ${p}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { await main(); } catch (e) { console.error(`omp-gateway-setup: ${e.message}`); process.exit(1); }
}
