#!/usr/bin/env node
// P4 D11 cutover: hard-delete the planner omp store's model logins (they now live in the vault), verified three ways
// (row count, token patterns, byte markers). IRREVERSIBLE. Never prints the `data` column or a token.
//   node scripts/omp-store-purge.mjs --profile houge [--yes]      (without --yes: dry run, counts per provider only)
// Refuses while a planner omp runs (ps --profile match, lsof holder of the store files) or the daemon runs.
// Exit 0 only when clean; 1 leftover after the delete; 2 bad usage; 3 refusal (incl. a failed probe or no store); 4 unexpected error.
// Dry run opens the store read-only; SQLite may still create or refresh agent.db-shm / -wal (no data is written; a
// no-side-effect open would need immutable=1, which ignores the WAL and would miscount).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getuid } from "node:process";
import { fileURLToPath } from "node:url";
import { countStoreCredentials, findEnvFile, plannerStorePath, scanForTokenBytes } from "../dist/omp/omp-store-check.js";
import { ompRoot } from "../dist/omp/omp-gateway.js";

const PROFILE_RE = /^[a-z][a-z0-9-]*$/;

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(.*)$/;
const INTERPRETERS = new Set(["bun", "node", "env"]);
/** The command a ps line runs, by position only: argv[0], unwrapping `sandbox-exec -f|-p|-D <x>` and an interpreter
 *  (`bun`, `node`, `env` plus its VAR=value and flag arguments). `omp` elsewhere in the line (a `zsh -c` wrapper) is not the command. */
function commandOf(args) {
  const t = args.trim().split(/\s+/);
  let i = 0;
  for (let hops = 0; hops < 6 && i < t.length; hops++) {
    const b = basename(t[i]);
    if (b === "sandbox-exec") { i++; while (/^-[fpD]$/.test(t[i] ?? "")) i += 2; } else if (INTERPRETERS.has(b)) {
      i++; while (i < t.length && (t[i].startsWith("-") || (b === "env" && /^\w+=/.test(t[i])))) i++;
    } else break;
  }
  return t[i] ?? "";
}
const isOmp = (args) => { const c = commandOf(args); return basename(c) === "omp" || c.includes("/@oh-my-pi/"); };

/** ps `pid ppid args` lines whose command (see commandOf) is omp and which carry the whole-word `--profile <profile>` /
 *  `--profile=<profile>`. Only the script's own pid is skipped (an omp ancestor on the profile refuses). Throws unless the
 *  script's own pid is in the listing: a ps output that cannot see us cannot be trusted. houge-vault / houge-gateway never match. */
export function ompProcessesFor(profile, psLines, selfPid = process.pid) {
  if (!PROFILE_RE.test(profile)) throw new Error(`invalid profile: ${JSON.stringify(profile)}`);
  const re = new RegExp(String.raw`--profile[= ]${profile}(\s|$)`);
  const rows = psLines.map((line) => ({ line, m: PS_LINE.exec(line) })).filter((r) => r.m);
  if (!rows.some((r) => Number(r.m[1]) === selfPid)) throw new Error("ps output does not list the script's own pid");
  return rows.filter((r) => Number(r.m[1]) !== selfPid && isOmp(r.m[3]) && re.test(r.m[3])).map((r) => r.line);
}

export function parseArgs(argv) {
  const o = { profile: "houge", yes: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--yes") o.yes = true;
    else if (argv[i] === "--profile") { if (++i >= argv.length) throw new Error("--profile needs a value"); o.profile = argv[i]; }
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!PROFILE_RE.test(o.profile)) throw new Error(`--profile must be a lowercase name (a-z, 0-9, -), got ${JSON.stringify(o.profile)}`);
  return o;
}

const TIMEOUT_MS = 10_000;
const realExec = (file, args, opts) => spawnSync(file, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...opts });

/** Run a probe binary; a spawn error, timeout or signal throws (every probe fails closed). */
function sh(exec, file, args) {
  const r = exec(file, args, { timeout: TIMEOUT_MS });
  if (r.error) throw new Error(`${file} failed: ${r.error.code ?? r.error.message}`);
  if (r.status === null || r.status === undefined) throw new Error(`${file} was killed (${r.signal ?? "no status"})`);
  return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "").trim() };
}

/** Probes over an injectable exec(file, args, {timeout}) -> {status, stdout, stderr, error}. Each throws unless it can
 *  positively say "nothing there": the caller treats a throw as a refusal. */
export function makeProbes(exec = realExec) {
  return {
    psLines: () => {
      const r = sh(exec, "/bin/ps", ["-axo", "pid=,ppid=,args="]);
      if (r.status !== 0) throw new Error(`ps exited ${r.status}`);
      return r.stdout.split("\n").filter(Boolean);
    },
    lsofPids: (paths) => {
      const present = paths.filter((p) => existsSync(p));
      if (present.length === 0) return [];
      const r = sh(exec, "/usr/sbin/lsof", ["-t", ...present]);
      const pids = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      if (pids.length) return pids;
      if (r.status === 1 && r.stderr === "") return [];
      throw new Error(`lsof exited ${r.status}: ${r.stderr || "no output"}`);
    },
    daemonRunning: () => {
      const r = sh(exec, "/bin/launchctl", ["print", `gui/${getuid()}/com.houge.daemon`]);
      if (r.status === 113 && /Could not find service/.test(r.stderr)) return false;
      if (r.status === 0) return true; // loaded (running, or KeepAlive will respawn it): unload it first
      throw new Error(`launchctl print exited ${r.status}: ${r.stderr || "no output"}`);
    }
  };
}
export const defaultProbes = makeProbes();

const agentFiles = (db) => {
  const dir = dirname(db), names = new Set(["agent.db", "agent.db-wal", "agent.db-shm"]);
  for (const n of readdirSync(dir)) if (n.startsWith("agent.db")) names.add(n);
  return [...names].sort().map((n) => join(dir, n));
};

function refusal(profile, paths, probes) {
  try {
    const procs = ompProcessesFor(profile, probes.psLines());
    if (procs.length) return `${procs.length} omp process(es) run with --profile ${profile} (pids: ${procs.map((l) => l.trim().split(/\s+/)[0]).join(", ")}); stop them first`;
    const pids = probes.lsofPids(paths);
    if (pids.length) return `process(es) hold the store open (pids: ${pids.join(", ")}); stop them first`;
    if (probes.daemonRunning()) return "the houge daemon is loaded or running (com.houge.daemon); unload it first";
  } catch (e) { return `a safety probe failed, so nothing can be assumed idle: ${e.message}`; }
  return null;
}

function providerCounts(path) {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return db.prepare("SELECT provider, COUNT(*) AS n FROM auth_credentials GROUP BY provider ORDER BY provider").all();
  } finally { db.close(); }
}

/** A key that holds a secret in an omp credential's JSON (the access/refresh pair, an api key, an id token). Email, account and org ids are identity: omp copies those into usage_history, so they are never markers. */
const SECRET_KEY = /^(access|refresh|token|accessToken|refreshToken|apiKey|api_key|key|secret|idToken|id_token)$/i;

/** 16 chars from inside the value (past the first 8, which tokens of one issuer share), so a shared prefix is no marker. */
const markerOf = (v) => v.slice(Math.min(8, v.length - 16), Math.min(8, v.length - 16) + 16);

/** Markers: a slice of every string under a secret-named key, recursively, in each row's data (a non-JSON row: the data itself). Never printed. */
function collectMarkers(db) {
  const markers = new Set();
  const walk = (v, secret) => {
    if (typeof v === "string") { if (secret && v.length >= 20) markers.add(markerOf(v)); } else if (Array.isArray(v)) v.forEach((x) => walk(x, secret));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, secret || SECRET_KEY.test(k));
  };
  for (const row of db.prepare("SELECT data FROM auth_credentials").all()) {
    const raw = typeof row.data === "string" ? row.data : Buffer.from(row.data ?? "").toString("latin1");
    try { walk(JSON.parse(raw), false); } catch { walk(raw, true); }
  }
  return [...markers];
}

function purge(path, state) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    const markers = collectMarkers(db);
    state.deleteStarted = true;
    db.exec("DELETE FROM auth_credentials");
    db.exec("VACUUM");
    const cp = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return { markers, checkpointBusy: Number(cp?.busy ?? 0) !== 0 };
  } finally { db.close(); }
}

/** Verify after the purge: scan every agent.db* file first (the re-count opens the store and rewrites -shm), then re-count. */
function verify(path, markers, checkpointBusy) {
  const left = [];
  if (checkpointBusy) left.push("the WAL checkpoint was blocked by another connection (a reader still holds the old pages)");
  const hits = scanForTokenBytes(agentFiles(path), markers);
  if (hits.length) left.push(`token pattern or marker bytes in: ${hits.join(", ")}`);
  const rows = countStoreCredentials(path).rows;
  if (rows > 0) left.push(`${rows} row(s) remain`);
  return left;
}

function execute(path, counts, hooks, state) {
  const out = [];
  const { markers, checkpointBusy } = purge(path, state);
  hooks.afterPurge?.();
  const left = verify(path, markers, checkpointBusy);
  if (left.length) return { code: 1, out: [...left.map((l) => `LEFTOVER: ${l}`), "Inspect the file(s) named above by hand and remove the copy. Re-running --yes re-deletes rows but cannot re-check markers (none remain), so a clean re-run does not prove the earlier leftover is gone."] };
  if (markers.length === 0) out.push("WARNING: marker check not possible (no rows); pattern scan only. A copy of an opaque token outside a credential-shaped field is not detectable now.");
  out.push(`purged ${counts.length} provider(s); ${markers.length} marker(s) checked; ${agentFiles(path).length} files scanned clean`);
  return { code: 0, out };
}

/** Testable entry: returns {code, out}; probes and hooks (afterPurge, tests only) are injected. */
export function runPurgeWith(argv, env, probes, hooks) {
  let o;
  try { o = parseArgs(argv); } catch (e) { return { code: 2, out: `omp-store-purge: ${e.message}` }; }
  const path = plannerStorePath(ompRoot(env), o.profile);
  const out = [`store: ${path}`];
  if (!existsSync(path)) return { code: 3, out: `REFUSED: no store at ${path} (check --profile and HOUGE_OMP_ROOT)` };
  const why = refusal(o.profile, agentFiles(path), probes);
  if (why) return { code: 3, out: [...out, `REFUSED: ${why}`].join("\n") };
  const state = { deleteStarted: false };
  try {
    const counts = providerCounts(path);
    for (const c of counts) out.push(`  ${c.provider}: ${c.n}`);
    out.push(`total rows: ${counts.reduce((a, c) => a + Number(c.n), 0)}`);
    const envFile = findEnvFile(ompRoot(env), o.profile);
    if (envFile) out.push(`WARNING: the profile holds a .env at ${envFile} (omp loads it as env, so a key there is a login the row count misses; every planner turn is refused after the purge until it is removed)`);
    if (!o.yes) return { code: 0, out: [...out, "dry run: no rows changed (pass --yes to hard-delete)"].join("\n") };
    const r = execute(path, counts, hooks, state);
    return { code: r.code, out: [...out, ...r.out].join("\n") };
  } catch (e) {
    const when = state.deleteStarted ? "after the DELETE started: re-run --yes to finish and verify" : "before the DELETE: nothing was changed";
    return { code: 4, out: [...out, `ERROR ${when}: ${e.message}`].join("\n") };
  }
}
export const runPurge = (argv, env = process.env, probes = defaultProbes) => runPurgeWith(argv, env, probes, {});

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let r;
  try { r = runPurge(process.argv.slice(2)); } catch (e) { r = { code: 4, out: `omp-store-purge: ${e.message}` }; }
  (r.code === 0 ? console.log : console.error)(r.out);
  process.exit(r.code);
}
