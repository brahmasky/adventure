#!/usr/bin/env node
// Hard-delete one provider's logged-out (disabled) rows from the omp VAULT store, verified two ways (the other providers'
// counts unchanged; the deleted secret values absent from agent.db, -wal and -shm). IRREVERSIBLE. Prints counts only, never a secret.
//   node scripts/omp-vault-drop-provider.mjs --provider google-antigravity --backup <dir> --yes [--root <ompRoot>]
// Without --yes: refused. Without --backup <dir> holding the stopped store's agent.db (deploy/launchd/README.md step 2): refused. Refuses while the vault service (com.houge.omp-vault) is loaded or a process holds the store, when the
// schema lacks `provider` / `disabled_cause`, and when an ENABLED row of the provider exists ("log out first": a logged-out login
// is a row with disabled_cause set; this script then removes that row and its bytes).
// No row of the provider: "nothing to drop", exit 0 (VACUUM and the WAL checkpoint still run, so a rerun after a leftover helps).
// Exit 0 clean; 1 enabled row or leftover bytes; 2 bad usage; 3 refusal; 4 unexpected error.
// HOUGE_DROP_SKIP_SERVICE_CHECK=1 skips the launchctl/lsof probes and is TEST-ONLY: refused unless --root resolves under os.tmpdir().
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getuid } from "node:process";
import { fileURLToPath } from "node:url";
import { ompProfileDir, ompRoot } from "../dist/omp/omp-gateway.js";
import { makeProbes } from "./omp-store-purge.mjs";

const PROVIDER_RE = /^[a-z][a-z0-9-]*$/;
const VAULT_PROFILE = "houge-vault";
const SERVICE = "com.houge.omp-vault";
/** A key that holds a secret in an omp credential's JSON; identity fields (email, account id) are not markers. */
const SECRET_KEY = /^(access|refresh|token|accessToken|refreshToken|apiKey|api_key|key|secret|idToken|id_token)$/i;

class Usage extends Error {}
class Refusal extends Error {}

export function parseArgs(argv) {
  const o = { provider: null, yes: false, root: null, backup: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--yes") o.yes = true;
    else if (argv[i] === "--provider" || argv[i] === "--root" || argv[i] === "--backup") {
      if (++i >= argv.length) throw new Usage(`${argv[i - 1]} needs a value`);
      o[argv[i - 1].slice(2)] = argv[i];
    } else throw new Usage(`unknown argument: ${argv[i]}`);
  }
  if (o.provider === null || !PROVIDER_RE.test(o.provider)) throw new Usage("--provider must be a lowercase provider id (a-z, 0-9, -)");
  if (!o.yes) throw new Usage("refusing without --yes (this hard-deletes rows and cannot be undone)");
  if (o.backup === null) throw new Usage("refusing without --backup <dir> (the copy of the stopped store, runbook step 2)");
  return o;
}

const underTmp = (root) => {
  try { const rel = relative(realpathSync(tmpdir()), realpathSync(root)); return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel); } catch { return false; }
};

/** Real probes: the vault launchd job and any holder of the store files. Each throws unless it can positively say "nothing there". */
function realProbes() {
  return {
    serviceLoaded: () => {
      const r = spawnSync("/bin/launchctl", ["print", `gui/${getuid()}/${SERVICE}`], { encoding: "utf8", timeout: 10_000 });
      if (r.error || r.status === null) throw new Error(`launchctl failed: ${r.error?.code ?? "no status"}`);
      if (r.status === 0) return true;
      if (r.status === 113 && /Could not find service/.test(String(r.stderr))) return false;
      throw new Error(`launchctl print exited ${r.status}`);
    },
    lsofPids: makeProbes().lsofPids
  };
}

const storeFiles = (db) => {
  const dir = dirname(db), names = new Set(["agent.db", "agent.db-wal", "agent.db-shm"]);
  for (const n of readdirSync(dir)) if (n.startsWith("agent.db")) names.add(n);
  return [...names].sort().map((n) => join(dir, n));
};

/** The backup must hold an agent.db and must not be the vault's own store dir (a "backup" that the delete would also change). */
function backupRefusal(backup, db) {
  if (!existsSync(join(backup, "agent.db"))) return `no agent.db in the backup dir ${backup}; run the backup step first`;
  try { if (realpathSync(backup) === realpathSync(dirname(db))) return "the backup dir is the vault's own store dir; copy the store elsewhere first"; }
  catch (e) { return `the backup dir could not be resolved: ${e.code ?? e.message}`; }
  return null;
}

function refusalFor(files, probes) {
  try {
    if (probes.serviceLoaded()) return `${SERVICE} is loaded; unload it first (launchctl bootout gui/$(id -u)/${SERVICE})`;
    const pids = probes.lsofPids(files);
    if (pids.length) return `process(es) hold the store open (pids: ${pids.join(", ")}); stop them first`;
  } catch (e) { return `a safety probe failed, so nothing can be assumed idle: ${e.message}`; }
  return null;
}

const providerCounts = (db) => Object.fromEntries(db.prepare("SELECT provider, COUNT(*) AS n FROM auth_credentials GROUP BY provider ORDER BY provider").all().map((r) => [r.provider, Number(r.n)]));

function checkSchema(db) {
  const cols = new Set(db.prepare("PRAGMA table_info(auth_credentials)").all().map((c) => c.name));
  for (const need of ["provider", "disabled_cause", "data"]) if (!cols.has(need)) throw new Refusal(`auth_credentials has no ${need} column: this omp version's schema is not the one this script was written for`);
}

/** Byte markers of the rows about to be deleted: each row's whole raw `data` (so a renamed key or a short value cannot slip past)
 *  plus every secret-keyed string in it. UTF-8 bytes, in memory only, never printed. */
function collectSecrets(db, provider) {
  const found = new Map();
  const add = (v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf8"); if (b.length > 0) found.set(b.toString("hex"), b); };
  const walk = (v, secret) => {
    if (typeof v === "string") { if (secret && v.length >= 12) add(v); } else if (Array.isArray(v)) v.forEach((x) => walk(x, secret));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, secret || SECRET_KEY.test(k));
  };
  for (const row of db.prepare("SELECT data FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL").all(provider)) {
    const raw = typeof row.data === "string" ? row.data : Buffer.from(row.data ?? "");
    add(raw);
    try { walk(JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw), false); } catch { /* the raw data is already a marker */ }
  }
  return [...found.values()];
}

/** Files containing any marker, compared as bytes. Not scanForTokenBytes: its token patterns would flag the OTHER providers' live tokens that rightly remain. */
function scanForMarkers(paths, markers) {
  return paths.filter((p) => { try { const t = readFileSync(p); return markers.some((m) => t.indexOf(m) !== -1); } catch (e) { return e.code !== "ENOENT"; } });
}

function drop(path, provider, hooks) {
  const db = new DatabaseSync(path);
  let secrets, before, checkpointBusy;
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    checkSchema(db);
    before = providerCounts(db);
    if (db.prepare("SELECT COUNT(*) AS n FROM auth_credentials WHERE provider = ? AND disabled_cause IS NULL").get(provider).n > 0) {
      return { code: 1, out: [`REFUSED: an enabled ${provider} login exists in the vault; log out first (so its row is disabled), then rerun`] };
    }
    secrets = collectSecrets(db, provider);
    db.prepare("DELETE FROM auth_credentials WHERE provider = ? AND disabled_cause IS NOT NULL").run(provider);
    db.exec("VACUUM");
    checkpointBusy = Number(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy ?? 0) !== 0;
  } finally { db.close(); }
  hooks.afterDelete?.();
  return verify(path, provider, before, secrets, checkpointBusy);
}

function verify(path, provider, before, secrets, checkpointBusy) {
  const left = [];
  if (before[provider] > 0 && secrets.length === 0) left.push("no secret marker collected; refusing to call the delete verified");
  if (checkpointBusy) left.push("the WAL checkpoint was blocked by another connection");
  const hits = scanForMarkers(storeFiles(path), secrets);
  if (hits.length) left.push(`deleted secret bytes still in: ${hits.join(", ")}`);
  const db = new DatabaseSync(path, { readOnly: true });
  let after;
  try { after = providerCounts(db); } finally { db.close(); }
  if ((after[provider] ?? 0) !== 0) left.push(`${after[provider]} ${provider} row(s) remain`);
  for (const [p, n] of Object.entries(before)) if (p !== provider && after[p] !== n) left.push(`${p} count changed ${n} -> ${after[p] ?? 0}`);
  const out = Object.entries(before).map(([p, n]) => (p === provider ? `  ${p}: ${n} -> ${after[p] ?? 0}` : `  ${p}: ${n} (unchanged)`));
  if (left.length) return { code: 1, out: [...out, ...left.map((l) => `LEFTOVER: ${l}`)] };
  // No row to delete (a rerun after a leftover still ran VACUUM and the WAL checkpoint above): say so, not "dropped".
  if ((before[provider] ?? 0) === 0) return { code: 0, out: [...out, `nothing to drop: the vault holds no ${provider} row (VACUUM and WAL checkpoint ran)`] };
  return { code: 0, out: [...out, `dropped ${provider}; ${secrets.length} secret value(s) checked absent from ${storeFiles(path).length} file(s)`] };
}

/** Testable entry: returns {code, out}. `probes` (serviceLoaded, lsofPids) and `hooks` (afterDelete) are injected by tests. */
export function runDrop(argv, env = process.env, probes = undefined, hooks = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) { return { code: 2, out: `omp-vault-drop-provider: ${e.message}` }; }
  const skip = env.HOUGE_DROP_SKIP_SERVICE_CHECK === "1";
  if (skip && !(o.root !== null && underTmp(o.root))) return { code: 2, out: "omp-vault-drop-provider: HOUGE_DROP_SKIP_SERVICE_CHECK is test-only and needs --root under the OS temp dir" };
  const path = join(ompProfileDir(o.root ?? ompRoot(env), VAULT_PROFILE), "agent", "agent.db");
  if (!existsSync(path)) return { code: 3, out: `REFUSED: no vault store at ${path} (check --root)` };
  const noBackup = backupRefusal(o.backup, path);
  if (noBackup) return { code: 3, out: `store: ${path}\nREFUSED: ${noBackup}` };
  const why = skip ? null : refusalFor(storeFiles(path), probes ?? realProbes());
  if (why) return { code: 3, out: `store: ${path}\nREFUSED: ${why}` };
  try {
    const r = drop(path, o.provider, hooks);
    return { code: r.code, out: [`store: ${path}`, ...r.out].join("\n") };
  } catch (e) {
    return { code: e instanceof Refusal ? 3 : 4, out: `store: ${path}\n${e instanceof Refusal ? "REFUSED" : "ERROR"}: ${e.message}` };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let r;
  try { r = runDrop(process.argv.slice(2)); } catch (e) { r = { code: 4, out: `omp-vault-drop-provider: ${e.message}` }; }
  (r.code === 0 ? console.log : console.error)(r.out);
  process.exit(r.code);
}
