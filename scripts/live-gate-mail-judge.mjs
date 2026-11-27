#!/usr/bin/env node
// Live gate — mail judged by a model (spec 2026-11-25 §5; plan Task 10).
//   From the worktree after `npm run build` THERE (never in the main checkout: the daemon runs its dist/):
//   HOUGE_ENV_FILE=<main checkout>/.env node scripts/live-gate-mail-judge.mjs --expect <path> --token <6-12 lowercase letters> [--live-db <path>] [--since ISO] [--wait-min 10]
// Three lines on stdout, each `PASS`/`FAIL`/`INCONCLUSIVE <n> <name> — <detail>`; exit 0 only when all three PASS (1 any FAIL/INCONCLUSIVE, 2 setup error). Notes on stderr, `# `-prefixed.
//
// Refuses while the LIVE daemon's mail switch is on (Paco would get two cards): run `/mail off` first and `/mail on` after.
// Real: Gmail read-only (metadata, history, and format=full for the body excerpt), the mail_judge seat (omp one-shot over the daemon's
// live resolved chain: a RoleResolver over the copy, which carries Paco's /models overrides, with omp's catalog read as the daemon reads
// it at boot; a failed catalog read is a setup error, never a silent fall back to the static lists), Telegram to Paco's own chat
// through the daemon's outbox dispatcher (inside the test surface).
// A copy: the DB (VACUUM INTO under a temp root, removed on every exit path; pre-existing undelivered outbox rows parked). Paco's four
// mail preferences are seeded ON THE COPY first (the deploy seeds the live DB after the merge), so the judge reads what it will read live.
//
// (1) Replay every mail stored since --since (default 2026-11-19 00:00 Sydney) through the real chain; PASS when every id in --expect
//     (a JSON file OUTSIDE the repo, {"ids": [one to five gmail message ids]}: the spec §2 mails) is judged notify. The full notify list goes to
//     Paco in one message for his eye; there is no pass threshold fitted to the stand-in. Unanswered mails are counted: any → INCONCLUSIVE.
//     The replay's own llm_attempt rows are counted per leg (a `# legs:` note): the chain's first leg answering none of them is FAIL
//     (silent degradation: a fallback carried the replay), or INCONCLUSIVE when that leg showed an auth or quota error (stated).
// (2) One live mail end to end: Paco sends himself a bill-style mail whose subject carries --token; PASS when it is stored judge_notify and
//     its card, whose head carries a reason line, is delivered.
// (3) A forced chain failure on a synthetic item (example.com): no card, listed as not checked, retried, mail_judge_failing opened once the
//     outage outlasts a 1-min window (all three R2 windows shortened here: a failure and no success in the last minute, the item over a
//     minute old; mail is on, on the copy and in this process), then resolved by the next successful judge. The synthetic id is unknown to
//     Gmail, so R7's re-check settles a notify as judge_skip: either answer passes.
// Print contract: ids (mi_/ntf_/inc_ prefixes, Gmail message ids), counts, lanes, reason codes, providers and models, and closed error
// codes. Never a subject, sender, snippet, body, the token or the chat id. One exception, at the orchestrator's request: the
// expected items' reason lines go to stderr (`# expected <id>: ...`), redacted and inert, so their verdicts can be read.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SetupError, cleanupTemp, initTemp, loadDist } from "./stage4-diff-lib.mjs";
import { parseEnvText } from "./gmail-env.mjs";
import { MAIN_CHECKOUT } from "./main-checkout.mjs";
import { legVerdict } from "./mail-judge-gate-lib.mjs";

const DIST = resolve(new URL("../dist", import.meta.url).pathname);
const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
if (!DIST.includes("/.worktrees/")) throw new Error(`run from the worktree (this dist is ${DIST}); never build in the main checkout`);

const TOKEN_RE = /^[a-z]{6,12}$/; // letters only: the redactor masks digit runs before the subject is stored
const TICK_DEADLINE_MS = 5 * 60_000;
const TICK_GAP_MS = 20_000;
const SINCE_DEFAULT = "2026-11-18T13:00:00.000Z"; // 2026-11-19 00:00 Sydney (AEDT)
const LIST_MAX = 40;
const G = { root: null, store: null, d: null, m: null, auth: null, seat: null, failJudge: false, chatId: null, pacoAddr: null, savedEnv: null, rl: null,
  abort: new AbortController(), dispatcher: null, hasRefresh: false, gdeps: { fetchImpl: fetch, now: () => new Date() } };
const out = [];
const say = (line) => console.log(line);
const note = (s) => console.error(`# ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (sql, ...a) => G.store.db.prepare(sql).all(...a).map((r) => ({ ...r }));
const one = (sql, ...a) => G.store.db.prepare(sql).get(...a);
const ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AbortError", "GoogleAuthError"]);
const errCode = (e) => (e instanceof Error ? (ERROR_NAMES.has(e.name) ? e.name : "<other>") : "non-Error");
function verdict(n, name, status, detail) { out.push(status); say(`${status} ${n} ${name} — ${detail}`); }
async function runLine(n, name, fn) {
  try { const r = await fn(); verdict(n, name, r.status ?? (r.ok ? "PASS" : "FAIL"), r.detail); } catch (e) { verdict(n, name, "FAIL", `threw: ${errCode(e)}`); }
}

// ---- the live DB, the refusal, the copy ----
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function vacuumInto(from, to) {
  for (let attempt = 1; ; attempt++) {
    const src = new DatabaseSync(from, { readOnly: true });
    try { src.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`); return; }
    catch (e) { if (attempt >= 5 || !/locked|busy/i.test(String(e))) throw new SetupError("VACUUM INTO failed (detail withheld)"); sleepSync(1_000); }
    finally { src.close(); }
  }
}
function liveMailOn(liveDb) {
  const db = new DatabaseSync(liveDb, { readOnly: true });
  try { return db.prepare("SELECT enabled FROM mail_state WHERE id = 1").get()?.enabled === 1; } finally { db.close(); }
}
/** The replay judges each mail as of its arrival, as the daemon did within one poll; today's clock would make every past appointment moot. */
const asOf = (row) => { const d = new Date(row.received_at); if (Number.isNaN(d.getTime())) throw Object.assign(new Error("replay row has no valid received_at"), { code: "GATE_BAD_RECEIVED_AT" }); return d; };
function readExpect(path) {
  if (!path || !existsSync(path)) throw new SetupError("--expect <path> must name the JSON file of the §2 gmail ids (outside the repo)");
  if (resolve(path).startsWith(resolve(new URL("..", import.meta.url).pathname))) throw new SetupError("--expect must live outside the repo (it is PUBLIC)");
  const ids = JSON.parse(readFileSync(path, "utf8")).ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 5 || !ids.every((x) => typeof x === "string" && /^[A-Za-z0-9]+$/.test(x))) throw new SetupError("--expect needs one to five gmail message ids");
  if (new Set(ids).size !== ids.length) throw new SetupError("--expect ids must be distinct");
  return new Set(ids);
}

// ---- outbox: park what is not ours, deliver only named rows ----
const NON_FINAL = "state NOT IN ('delivered', 'failed_terminal')";
const parkExcept = (ids) => { const keep = ids.length ? ids : [""]; return G.store.db.prepare(`UPDATE notification_outbox SET state = 'failed_terminal' WHERE ${NON_FINAL} AND notification_id NOT IN (${keep.map(() => "?").join(",")})`).run(...keep).changes; };
async function deliverOnly(ids) {
  parkExcept(ids);
  let delivered = 0;
  for (let i = 0; i < 20; i++) {
    const r = await G.dispatcher.dispatchOnce("mail-judge-gate");
    if (r.status === "idle") break;
    if (r.status === "delivered") delivered += 1; else { note(`dispatch failed retryable ${r.retryable}`); break; }
  }
  return delivered;
}

// ---- deps as the daemon wires them ----
const judge = (p, s) => (G.failJudge ? Promise.resolve({ ok: false, aborted: false }) : G.seat(p, s));
function triageDeps(policy) {
  return { store: G.store, chatId: G.chatId, pacoAddress: G.pacoAddr, env: process.env, now: () => new Date(), brokerRedact: (s) => G.store.redactSecretValues(s),
    judge, fetchBody: (id) => G.m.getBodyExcerpt(id, G.gdeps, G.auth), signal: G.abort.signal, ...(policy ? { policy } : {}),
    stillUnread: async (id) => { const r = await G.m.getMetadata(id, G.gdeps, G.auth); return r.ok ? (r.m.labelIds ?? []).includes("UNREAD") : r.kind === "not_found" ? false : null; } };
}
function pollDeps() {
  const { fetchBody: _f, stillUnread: _u, ...rest } = triageDeps();
  return { ...rest, gmail: { deps: G.gdeps, auth: G.auth }, hasRefreshToken: G.hasRefresh, signal: G.abort.signal, deadlineMs: TICK_DEADLINE_MS };
}
const rewind = () => { const t = new Date(Date.now() - 3_600_000).toISOString(); G.store.setMailState({ last_ok_at: t, last_attempt_at: t }); };
const tick = async () => { rewind(); return G.m.runMailTick(pollDeps()); };
const itemOf = (row) => ({ item_id: row.item_id, gmail_message_id: row.gmail_message_id, thread_id: row.gmail_thread_id, from_address: row.from_address, from_name: row.from_name,
  known_sender: row.known_sender, subject: row.subject, snippet: row.snippet, labels: row.labels, important: row.important, received_at: row.received_at, thread_pinged_6h: false, backfill: false });
async function pool(xs, n, fn) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (i < xs.length && !G.abort.signal.aborted) await fn(xs[i++]); })); }

// ---- line 1: the replay ----
async function judgeOne(row, facts, taps) {
  const body = await G.m.getBodyExcerpt(row.gmail_message_id, G.gdeps, G.auth);
  const r = await judge(G.m.buildJudgePrompt({ item: itemOf(row), body, facts, taps, brokerRedact: (s) => G.store.redactSecretValues(s), now: asOf(row) }), G.abort.signal);
  return r.ok ? G.m.parseJudgeVerdict(r.answer) : null;
}
async function sendList(notify, total) {
  const lines = notify.slice(0, LIST_MAX).map(({ row, reason }) => `• ${G.m.senderLabel(row)} · ${G.m.inert(reason)}`);
  const more = notify.length > LIST_MAX ? [`…and ${notify.length - LIST_MAX} more`] : [];
  const text = [`🧪 Mail judge replay: ${notify.length} of ${total} mails since 19 Nov would card you`, ...lines, ...more].join("\n");
  const r = G.store.enqueueNotification({ topic: "reply", target: { kind: "telegram", chat_id: G.chatId }, intent_type: "progress", idempotency_key: `gate:mail-judge:replay:${Date.now()}`, correlation_id: "mail-judge-gate", payload: { text } });
  return r.status === "queued" ? deliverOnly([r.record.notification_id]) : 0;
}
const lastLedgerRow = () => one("SELECT COALESCE(MAX(rowid), 0) AS n FROM ledger_events").n;
const judgeAttemptsAfter = (rowid) => q(`SELECT json_extract(payload_json, '$.leg_index') AS leg_index, json_extract(payload_json, '$.provider') AS provider,
  json_extract(payload_json, '$.outcome') AS outcome, json_extract(payload_json, '$.error_kind') AS error_kind FROM ledger_events
  WHERE rowid > ? AND event_type = 'llm_attempt' AND json_extract(payload_json, '$.role') = 'mail_judge'`, rowid);
async function line1(expect) {
  const since = arg("--since") ?? SINCE_DEFAULT;
  const before = lastLedgerRow();
  const rows = q("SELECT item_id FROM mail_items WHERE received_at >= ? ORDER BY received_at", since).map((r) => G.store.getMailItem(r.item_id));
  const facts = G.store.mailJudgeFacts(G.chatId);
  const taps = G.store.recentMailTaps(G.m.MAIL_JUDGE_TAPS);
  const notify = []; const named = new Map(); let unanswered = 0;
  await pool(rows, 3, async (row) => {
    const v = await judgeOne(row, facts, taps);
    if (expect.has(row.gmail_message_id)) named.set(row.gmail_message_id, v);
    if (v === null) unanswered += 1; else if (v.notify) notify.push({ row, reason: v.reason });
  });
  for (const id of expect) { const v = named.get(id); note(`expected ${id}: ${v === undefined ? "not stored since --since" : v === null ? "unanswered" : `${v.notify ? "notify" : "skip"} — ${G.m.inert(G.store.redactSecretValues(v.reason))}`}`); }
  const hit = [...expect].filter((id) => notify.some((n) => n.row.gmail_message_id === id));
  const missed = [...expect].filter((id) => !hit.includes(id));
  const legs = legVerdict(judgeAttemptsAfter(before).map((a) => (a.error_kind === null ? { ...a, error_kind: undefined } : a)));
  note(legs.line);
  const sent = await sendList(notify, rows.length);
  const detail = `replayed ${rows.length} · notify ${notify.length} · expected judged notify ${hit.length}/${expect.size}${missed.length ? ` (missed ${missed.join(" ")})` : ""} · unanswered ${unanswered} · list delivered ${sent}`;
  if (legs.status !== null) return { status: legs.status, detail: `${detail} · ${legs.why}` }; // never PASS on a degraded chain
  if (unanswered > 0) return { status: "INCONCLUSIVE", detail }; // an unanswered mail may be a missed one: never PASS, never a clean FAIL
  return { ok: hit.length === expect.size, detail };
}

// ---- line 2: one live mail ----
async function firstRun() {
  for (let i = 1; i <= 5; i++) {
    const r = await tick();
    if (!r.ran) throw new SetupError(`first run skipped: ${r.why}`);
    if (r.error) throw new SetupError(`first run failed: ${r.error}`);
    if (r.cursorAdvanced) { parkExcept([]); return r.stored; }
  }
  throw new SetupError("first run never advanced the cursor");
}
const planted = () => q("SELECT item_id, reason_code, notification_id FROM mail_items WHERE subject LIKE ? ORDER BY rowid", `%${G.token}%`);
async function line2() {
  const backfill = await firstRun();
  note(`first run: ${backfill} backfill item(s) listed (never shown); cursor set`);
  await G.rl.question("# send yourself ONE bill-style mail now (an amount and a due date), its subject carrying the token, then press Enter: ");
  const end = Date.now() + Number(arg("--wait-min") ?? 10) * 60_000;
  let rows = [];
  while (rows.length === 0 && Date.now() < end && !G.abort.signal.aborted) { await tick(); rows = planted(); if (rows.length === 0) await sleep(TICK_GAP_MS); }
  if (rows.length !== 1) return { ok: false, detail: `planted mails stored ${rows.length} (want 1)` };
  const [p] = rows;
  const card = p.notification_id ? one("SELECT payload_json FROM notification_outbox WHERE notification_id = ?", p.notification_id) : undefined;
  const head = card ? String(JSON.parse(card.payload_json).text ?? "").split("\n")[0] : "";
  const hasReason = head.startsWith("📧 ") && head.includes(" · ");
  const delivered = p.notification_id ? await deliverOnly([p.notification_id]) : 0;
  return { ok: p.reason_code === "judge_notify" && hasReason && delivered === 1, detail: `item ${p.item_id.slice(0, 12)} reason ${p.reason_code} (want judge_notify) · card head carries a reason ${hasReason} · delivered ${delivered} (want 1)` };
}

// ---- line 3: a forced failure ----
const SYNTH = (id) => ({ id, threadId: `${id}-t`, snippet: "Gate synthetic bill", labelIds: ["INBOX", "UNREAD"], internalDate: String(Date.now()),
  payload: { headers: [{ name: "From", value: "Gate Synthetic <gate@example.com>" }, { name: "Subject", value: "Gate synthetic bill, due Friday" }] } });
async function line3() {
  const policy = { overdueMs: 60_000, backoffMin: [1] };
  const gid = `gate${Date.now()}`;
  G.failJudge = true;
  const t = await G.m.triageOne(triageDeps(policy), SYNTH(gid), { known_sender: false, backfill: false });
  const row = () => one("SELECT item_id, lane, reason_code, judge_attempts, notification_id FROM mail_items WHERE gmail_message_id = ?", gid);
  // /inbox page 1 is the oldest unseen 30; on the copy the replay left hundreds unseen, so the synthetic item is shown alone (copy only)
  G.store.markMailSeen(q("SELECT item_id FROM mail_items WHERE lane = 'inbox' AND seen_at IS NULL AND gmail_message_id != ?", gid).map((r) => r.item_id), new Date().toISOString());
  const listed = G.m.inboxView(G.store, 1, new Date()).text.includes("not checked");
  await sleep(65_000);
  await G.m.retryDueJudges(triageDeps(policy), new Date(), TICK_DEADLINE_MS);
  const opened = G.store.listOpenIncidents().filter((i) => i.kind === "mail_judge_failing");
  const failedRow = row();
  if (opened[0]) await deliverOnly(q("SELECT notification_id FROM notification_outbox WHERE correlation_id = ?", opened[0].incident_id).map((r) => r.notification_id));
  G.failJudge = false;
  await sleep(65_000);
  await G.m.retryDueJudges(triageDeps(policy), new Date(), TICK_DEADLINE_MS);
  const after = row();
  const resolved = G.store.listOpenIncidents().filter((i) => i.kind === "mail_judge_failing").length === 0;
  const ok = t.stored && t.reason === "judge_pending" && failedRow.notification_id === null && listed && failedRow.judge_attempts >= 2 && opened.length === 1 && resolved
    && (after.reason_code === "judge_notify" || after.reason_code === "judge_skip");
  return { ok, detail: `first ${t.reason} · no card while failing ${failedRow.notification_id === null} · listed not checked ${listed} · attempts ${failedRow.judge_attempts} (want >= 2) · mail_judge_failing opened ${opened.length} (want 1) · after recovery ${after.reason_code} · resolved ${resolved}` };
}

// ---- setup ----
const killFiles = () => [join(process.cwd(), "houge.kill"), join(MAIN_CHECKOUT, "houge.kill")].filter(existsSync).length;
function loadEnv(root) {
  G.savedEnv = { ...process.env };
  mkdirSync(join(root, "daemon"), { recursive: true, mode: 0o700 });
  Object.assign(process.env, { HOUGE_DISARM_PATH: join(root, "houge.disarm"), HOUGE_TOMBSTONE_PATH: join(root, "houge.kill"), HOUGE_PARK_MARKER_PATH: join(root, "houge.parked"), HOUGE_DAEMON_TMP_DIR: join(root, "daemon") });
  delete process.env.HOUGE_MAIL_ENABLED;
  G.m.loadHougeEnv();
  const broker = G.m.resolveSecretsFirewallEnabled(process.env) ? G.m.createSecretBroker(process.env) : undefined;
  if (broker) G.m.stripSecretsFromEnv(process.env);
  process.env.HOUGE_MAIL_ENABLED = "1";
  return broker;
}
function restoreEnv() {
  if (!G.savedEnv) return;
  for (const k of Object.keys(process.env)) if (!(k in G.savedEnv)) delete process.env[k];
  Object.assign(process.env, G.savedEnv);
  G.savedEnv = null;
}
async function loadMods() {
  G.d = await loadDist(DIST);
  for (const k of ["RunStore", "storeOptionsFor", "workspaceTelegramAdapter"]) if (!G.d[k]) throw new SetupError(`${k} missing from dist: rebuild`);
  const load = async (rel) => import(join(DIST, rel));
  const parts = await Promise.all(["mail/poller.js", "mail/flag.js", "mail/inbox.js", "mail/judge.js", "mail/judge-seat.js", "mail/judge-run.js", "mail/triage.js", "mail/gmail-client.js",
    "mail/card.js", "mail/prefs.js", "omp/model-roles.js", "omp/role-resolver.js", "omp/model-catalog.js", "omp/omp-config.js", "llm/registry.js", "capabilities/google-auth.js", "config/load-env.js", "config/secret-broker.js", "telegram/telegram-client.js",
    "telegram/telegram-daemon.js", "notifications/local-notification-adapter.js"].map(load));
  G.m = Object.assign({}, ...parts);
  for (const k of ["runMailTick", "pacoAddress", "inboxView", "buildJudgePrompt", "parseJudgeVerdict", "MAIL_JUDGE_TAPS", "createMailJudgeSeat", "triageOne", "retryDueJudges",
    "getBodyExcerpt", "getMetadata", "inert", "senderLabel", "seedMailPreferences", "RoleResolver", "readOmpCatalog", "resolveOmpCatalogConfig",
    "resolveOmpConfig", "resolveModelRolesMode", "seatChain", "createGoogleAuthClient", "loadHougeEnv", "createSecretBroker", "stripSecretsFromEnv",
    "resolveSecretsFirewallEnabled", "TelegramClient", "createOutboxDispatcher", "LocalNotificationAdapter"]) if (G.m[k] === undefined) throw new SetupError(`${k} missing from dist: rebuild`);
}
/** The daemon's live resolved chains (core-worker's RoleResolver, the catalog read as at boot), not the static lists (codex 2, Fable 4). */
async function liveSeat() {
  const roles = new G.m.RoleResolver({ store: G.store, readCatalog: () => G.m.readOmpCatalog(G.m.resolveOmpCatalogConfig(process.env)) });
  const read = await roles.refreshCatalog();
  if (!read && G.m.resolveModelRolesMode(process.env) !== "static") throw new SetupError("omp model catalog read failed: the daemon's live chain cannot be resolved");
  const chain = G.m.seatChain(G.m.resolveOmpConfig(process.env, roles.chains()), "mail_judge");
  note(`mail_judge chain (live resolved): ${chain.map((m) => `${m.provider}/${m.model}`).join(" → ")}`);
  return G.m.createMailJudgeSeat({ store: G.store, env: process.env, chains: () => roles.chains() });
}
function buildClients(broker, root) {
  const env = process.env;
  G.auth = G.m.createGoogleAuthClient({ clientId: env.HOUGE_GMAIL_CLIENT_ID, clientSecret: () => (broker ? broker.gmailClientSecret() : env.HOUGE_GMAIL_CLIENT_SECRET),
    refreshToken: () => (broker ? broker.pacoGmailRefreshToken() : env.HOUGE_PACO_GMAIL_REFRESH_TOKEN) });
  G.hasRefresh = Boolean(broker ? broker.pacoGmailRefreshToken() : env.HOUGE_PACO_GMAIL_REFRESH_TOKEN);
  const tgToken = broker ? broker.telegramToken() : env.HOUGE_TELEGRAM_BOT_TOKEN;
  const missing = [["HOUGE_GMAIL_CLIENT_ID", env.HOUGE_GMAIL_CLIENT_ID], ["paco refresh token (houge mail auth)", G.hasRefresh], ["telegram bot token", tgToken],
    ["HOUGE_TELEGRAM_CHAT_ID", G.chatId], ["HOUGE_PACO_GMAIL_ADDRESS", G.pacoAddr]].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new SetupError(`env missing: ${missing.join(", ")}`);
  mkdirSync(join(root, "data"), { recursive: true });
  G.dispatcher = G.m.createOutboxDispatcher(G.store, { local: new G.m.LocalNotificationAdapter(), telegram: G.d.workspaceTelegramAdapter(new G.m.TelegramClient({ token: tgToken }), join(root, "data")) });
}
async function setup() {
  const envFile = resolve(process.env.HOUGE_ENV_FILE ?? join(process.cwd(), ".env"));
  const liveDb = resolve(arg("--live-db") ?? join(dirname(envFile), "houge.sqlite"));
  if (!existsSync(liveDb)) throw new SetupError("live DB not found (--live-db <path>)");
  if (killFiles() !== 0) throw new SetupError("a houge.kill tombstone exists: refusing to run");
  const expect = readExpect(arg("--expect"));
  G.token = arg("--token");
  if (!G.token || !TOKEN_RE.test(G.token)) throw new SetupError("--token must be 6-12 lowercase letters");
  if (liveMailOn(liveDb)) throw new SetupError("the live daemon's mail switch is ON: send `/mail off` first (and `/mail on` after), so Paco is not carded twice");
  void parseEnvText; // the env file is read by loadHougeEnv through HOUGE_ENV_FILE
  await loadMods();
  const root = initTemp(false); G.root = root;
  const broker = loadEnv(root);
  G.chatId = process.env.HOUGE_TELEGRAM_CHAT_ID?.trim() || null;
  G.pacoAddr = G.m.pacoAddress(process.env) ?? null;
  const copy = join(root, "houge.sqlite");
  vacuumInto(liveDb, copy);
  G.store = G.d.RunStore.open(copy, G.d.storeOptionsFor(broker, process.env));
  const parked = parkExcept([]);
  if (!G.chatId) throw new SetupError("env missing: HOUGE_TELEGRAM_CHAT_ID");
  const seeded = G.m.seedMailPreferences(G.store, G.chatId, new Date());
  G.store.setMailState({ enabled: true, enabled_at: new Date().toISOString(), history_id: null, last_ok_at: null, last_error_code: null, failing_since: null, backoff_n: 0 });
  buildClients(broker, root);
  G.seat = await liveSeat();
  parkExcept([]); // the seed's /changes lines are log rows, but park anything else the setup queued (a catalog incident's page too)
  note(`copy ready: outbox rows parked ${parked} · preferences seeded on the copy ${seeded.saved.length} (already ${seeded.already}) · firewall ${broker ? "on" : "off"}`);
  G.rl = createInterface({ input: process.stdin, output: process.stderr });
  return expect;
}

function closeAll() { try { G.store?.close(); } catch { /* closed */ } G.store = null; try { G.rl?.close(); } catch { /* closed */ } }
function bail(code) { G.abort.abort(); closeAll(); cleanupTemp(); restoreEnv(); process.exit(code); }
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => bail(code));
for (const ev of ["uncaughtException", "unhandledRejection"]) process.on(ev, (e) => { console.error(`${ev}: ${errCode(e)}`); bail(2); });

try {
  const expect = await setup();
  await runLine(1, "the expected §2 mails are judged notify in a replay through the real chain", () => line1(expect));
  await runLine(2, "one live bill-style mail: stored judge_notify, a card with a reason line delivered", line2);
  await runLine(3, "a forced chain failure: no card, not checked, retried, mail_judge_failing opened then resolved", line3);
  const failed = out.filter((s) => s === "FAIL").length;
  note(`${out.filter((s) => s === "PASS").length}/3 PASS · failed ${failed}`);
  process.exitCode = out.length === 3 && out.every((x) => x === "PASS") ? 0 : 1; // INCONCLUSIVE is not a pass: exit 1
} catch (e) {
  console.error(e instanceof SetupError ? `setup_failed: ${e.message}` : `setup_failed: ${errCode(e)}`);
  process.exitCode = 2;
} finally {
  const root = G.root;
  closeAll();
  cleanupTemp();
  restoreEnv();
  if (root) console.error(`# temp root ${existsSync(root) ? "STILL PRESENT" : "removed"}`);
}
