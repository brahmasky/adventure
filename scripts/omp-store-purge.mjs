#!/usr/bin/env node
// P4 D11 cutover: hard-delete the planner omp store's model logins (they now live in the vault), verified three ways
// (row count, token patterns, byte markers). IRREVERSIBLE. Never prints the `data` column or a token.
//   node scripts/omp-store-purge.mjs --profile houge [--yes]      (without --yes: dry run, counts per provider only)
// Refuses while a planner omp runs (ps --profile match, lsof holder of the store files) or the daemon runs.
// Exit 0 only when clean; 1 on any leftover; 2 on bad usage; 3 on a refusal.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getuid } from "node:process";
import { fileURLToPath } from "node:url";
import { countStoreCredentials, plannerStorePath, scanForTokenBytes } from "../dist/omp/omp-store-check.js";
import { ompRoot } from "../dist/omp/omp-gateway.js";

const PROFILE_RE = /^[a-z][a-z0-9-]*$/;

/** ps lines whose argv has `--profile <profile>` as a whole word: houge-vault / houge-gateway never match houge. */
export function ompProcessesFor(profile, psLines) {
  if (!PROFILE_RE.test(profile)) throw new Error(`invalid profile: ${JSON.stringify(profile)}`);
  const re = new RegExp(String.raw`--profile[= ]${profile}(\s|$)`);
  return psLines.filter((l) => re.test(l));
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

export const defaultProbes = {
  psLines: () => execFileSync("ps", ["-axo", "args"], { encoding: "utf8" }).split("\n"),
  lsofPids: (paths) => {
    const present = paths.filter((p) => existsSync(p));
    if (present.length === 0) return [];
    try { return execFileSync("lsof", ["-t", ...present], { encoding: "utf8" }).split("\n").filter(Boolean); } catch (err) {
      if (err.status === 1 && !String(err.stdout ?? "").trim()) return []; // lsof exits 1 when nothing holds the files
      throw err;
    }
  },
  daemonRunning: () => {
    try { return /\bpid = \d+/.test(execFileSync("launchctl", ["print", `gui/${getuid()}/com.houge.daemon`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch { return false; }
  }
};

const storeFiles = (db) => [db, `${db}-wal`, `${db}-shm`];

function refusal(profile, paths, probes) {
  const procs = ompProcessesFor(profile, probes.psLines());
  if (procs.length) return `${procs.length} omp process(es) run with --profile ${profile} (pids: ${procs.map((l) => l.trim().split(/\s+/)[0]).join(", ")}); stop them first`;
  const pids = probes.lsofPids(paths);
  if (pids.length) return `process(es) hold the store open (pids: ${pids.join(", ")}); stop them first`;
  if (probes.daemonRunning()) return "the houge daemon is running; stop it first";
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

/** First 16 chars of every string value >= 20 chars in each row's data (a non-JSON row: the data itself). Never printed. */
function collectMarkers(db) {
  const markers = new Set();
  const walk = (v) => {
    if (typeof v === "string") { if (v.length >= 20) markers.add(v.slice(0, 16)); } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const row of db.prepare("SELECT data FROM auth_credentials").all()) {
    const raw = typeof row.data === "string" ? row.data : Buffer.from(row.data ?? "").toString("latin1");
    try { walk(JSON.parse(raw)); } catch { walk(raw); }
  }
  return [...markers];
}

function purge(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const markers = collectMarkers(db);
    db.exec("DELETE FROM auth_credentials");
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return markers;
  } finally { db.close(); }
}

/** Testable entry: returns {code, out}; probes are injected. */
export function runPurge(argv, env = process.env, probes = defaultProbes) {
  const out = [];
  const say = (s) => out.push(s);
  let o;
  try { o = parseArgs(argv); } catch (e) { return { code: 2, out: `omp-store-purge: ${e.message}` }; }
  const path = plannerStorePath(ompRoot(env), o.profile);
  const files = storeFiles(path);
  say(`store: ${path}`);
  const why = refusal(o.profile, files, probes);
  if (why) return { code: 3, out: [...out, `REFUSED: ${why}`].join("\n") };
  const counts = providerCounts(path);
  for (const c of counts) say(`  ${c.provider}: ${c.n}`);
  say(`total rows: ${counts.reduce((a, c) => a + Number(c.n), 0)}`);
  if (!o.yes) return { code: 0, out: [...out, "dry run: nothing changed (pass --yes to hard-delete)"].join("\n") };
  const markers = existsSync(path) ? purge(path) : [];
  probes.afterPurge?.();
  const left = [];
  const rows = countStoreCredentials(path).rows;
  if (rows > 0) left.push(`${rows} row(s) remain`);
  const hits = scanForTokenBytes(files, markers);
  if (hits.length) left.push(`token pattern or marker bytes in: ${hits.join(", ")}`);
  if (left.length) return { code: 1, out: [...out, ...left.map((l) => `LEFTOVER: ${l}`)].join("\n") };
  return { code: 0, out: [...out, `purged ${counts.length} provider(s); ${markers.length} marker(s) checked; ${files.length} files scanned clean`].join("\n") };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let r;
  try { r = runPurge(process.argv.slice(2)); } catch (e) { r = { code: 1, out: `omp-store-purge: ${e.message}` }; }
  (r.code === 0 ? console.log : console.error)(r.out);
  process.exit(r.code);
}
