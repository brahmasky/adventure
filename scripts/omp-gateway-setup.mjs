#!/usr/bin/env node
// P4 D11 setup: the gateway's client token + clients.json, and the two launchd agents (omp vault, omp gateway).
// Idempotent: a second run changes nothing (the token is the daemon's gateway credential; it is never regenerated).
// It prints the two `launchctl bootstrap` lines for Paco and runs nothing. It never prints a token, and from the repo
// .env it reads only KIMI_CODE_OAUTH_HOST / KIMI_CODE_BASE_URL.
//   node scripts/omp-gateway-setup.mjs [--check-only] [--launch-agents-dir DIR] [--env-file FILE] [--omp-bin P] [--bun-bin P]
// Paths are recomputed here, identically to src/omp/omp-gateway.ts (ompRoot / gatewayTokenPath), so the script needs no dist/.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const KIMI_KEYS = ["KIMI_CODE_OAUTH_HOST", "KIMI_CODE_BASE_URL"];
const MODELS = ["anthropic/*", "openai-codex/*", "google-antigravity/*", "kimi-code/*"];

export function parseArgs(argv) {
  const o = { checkOnly: false, agentsDir: join(homedir(), "Library", "LaunchAgents"), envFile: join(PROJECT_DIR, ".env"), omp: null, bun: null };
  const val = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check-only") o.checkOnly = true;
    else if (argv[i] === "--launch-agents-dir") o.agentsDir = val(i++);
    else if (argv[i] === "--env-file") o.envFile = val(i++);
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

/** Token created once with `wx` (never overwritten); clients.json created if absent from the token's hash. */
function ensureCredentials(gwDir) {
  const tokenPath = join(gwDir, "houge-client.token"), clientsPath = join(gwDir, "clients.json");
  let made = [];
  try { writeFileSync(tokenPath, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); made.push("houge-client.token"); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
  chmodSync(tokenPath, 0o600);
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new Error(`${tokenPath} is empty; delete it and rerun`);
  const clients = { houge: { tokenSha256: createHash("sha256").update(token).digest("hex"), models: MODELS } };
  if (!existsSync(clientsPath)) { writeFileSync(clientsPath, `${JSON.stringify(clients, null, 2)}\n`, { flag: "wx", mode: 0o600 }); made.push("clients.json"); }
  chmodSync(clientsPath, 0o600);
  return made;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const root = process.env.HOUGE_OMP_ROOT || join(homedir(), ".omp");
  const omp = o.omp ?? findTool("omp"), bun = o.bun ?? findTool("bun");
  let bad = false;
  for (const [name, p] of [["omp", omp], ["bun", bun]]) { console.log(`${p ? "ok  " : "MISS"} ${name} ${p ?? "(not on PATH; pass --" + name + "-bin)"}`); bad ||= !p; }
  if (omp && !o.omp) { const v = ompVersion(omp); console.log(v ? `ok   omp version ${v}` : "BAD  omp --version printed no x.y.z version"); bad ||= !v; }
  if (bad) process.exit(1);
  const binPath = [...new Set([dirname(bun), dirname(omp), ...SYSTEM_PATH])].join(":");
  const kimi = kimiEnv(o.envFile);
  console.log(`kimi overrides: ${Object.keys(kimi).join(", ") || "none"}`);
  if (o.checkOnly) { console.log("check only: nothing written"); return; }
  const dirs = { vault: join(root, "profiles", "houge-vault"), gateway: join(root, "profiles", "houge-gateway") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  mkdirSync(o.agentsDir, { recursive: true });
  console.log(`vault token link: ${ensureBrokerLink(dirs.gateway, true)}`);
  console.log(`credentials created: ${ensureCredentials(dirs.gateway).join(", ") || "none (already present)"}`);
  const installed = [];
  for (const name of ["vault", "gateway"]) {
    const tpl = readFileSync(join(PROJECT_DIR, "deploy/launchd", `com.houge.omp-${name}.plist.template`), "utf8");
    const out = join(o.agentsDir, `com.houge.omp-${name}.plist`);
    console.log(`${writeIfChanged(out, renderPlist(tpl, { omp, binPath, kimi, profileDir: dirs[name] }), 0o644) ? "wrote    " : "unchanged"} ${out}`);
    installed.push(out);
  }
  console.log("\nStart them yourself (vault first; log in four times under houge-vault before the daemon uses the gateway):");
  for (const p of installed) console.log(`  launchctl bootstrap gui/$(id -u) ${p}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(`omp-gateway-setup: ${e.message}`); process.exit(1); }
}
