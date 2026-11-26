import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { RunStore } from "../../src/run/run-store.js";

// Spec 2026-11-25 §3.7: SQLite cannot alter a CHECK, so mail_items is rebuilt to admit the judge reason codes and gains three
// nullable judge columns. The live DB holds ~600 mail rows (jev_* reasons) that must survive with their index; a reopen is a no-op.
const OLD_DDL = `
  CREATE TABLE mail_items (
    item_id TEXT PRIMARY KEY, gmail_message_id TEXT NOT NULL UNIQUE, gmail_thread_id TEXT NOT NULL,
    from_address TEXT NOT NULL, from_name TEXT, known_sender INTEGER NOT NULL, labels_json TEXT NOT NULL,
    important INTEGER NOT NULL, received_at TEXT NOT NULL, subject TEXT, snippet TEXT,
    lane TEXT NOT NULL CHECK (lane IN ('ping','inbox')),
    kind TEXT CHECK (kind IS NULL OR kind IN ('fyi','action','risk','noise')),
    reason_code TEXT NOT NULL CHECK (reason_code IN ('jev_now','jev_later','jev_unsure','jev_unavailable','rule_always',
      'rule_never','own_output','backfill','folded','routing_refused')),
    thread_followup INTEGER NOT NULL DEFAULT 0,
    decision_id TEXT, notification_id TEXT, seen_at TEXT, text_cleared_at TEXT, created_at TEXT NOT NULL);
  CREATE INDEX mail_items_lane_seen ON mail_items(lane, seen_at, received_at);`;
const insertOld = (reason: string, id: string): string =>
  `INSERT INTO mail_items (item_id, gmail_message_id, gmail_thread_id, from_address, known_sender, labels_json, important, received_at, lane, kind, reason_code, thread_followup, seen_at, created_at)
   VALUES ('${id}', 'g-${id}', 't-${id}', 'a@example.com', 0, '["INBOX"]', 1, '2026-11-20T00:00:00.000Z', 'inbox', 'fyi', '${reason}', 1, '2026-11-21T00:00:00.000Z', '2026-11-20T00:00:01.000Z');`;
const insertNew = (reason: string, id: string): string =>
  `INSERT INTO mail_items (item_id, gmail_message_id, gmail_thread_id, from_address, known_sender, labels_json, important, received_at, lane, reason_code, created_at)
   VALUES ('${id}', 'g-${id}', 't-${id}', 'a@example.com', 0, '[]', 0, '2026-11-26T00:00:00.000Z', 'inbox', '${reason}', '2026-11-26T00:00:01.000Z');`;

type Db = { prepare(s: string): { get<T>(...v: unknown[]): T | undefined; all<T>(...v: unknown[]): T[] } };
const dbOf = (s: RunStore): Db => (s as unknown as { db: Db }).db;
const VERSION = "2026-11-26-mail-judge";

describe("2026-11-26-mail-judge migration", () => {
  it("rebuilds an old-DDL mail_items: rows, values and index kept, new columns at their defaults, judge reasons admitted, reopen is a no-op", () => {
    const path = join(mkdtempSync(join(tmpdir(), "hmj-")), "h.sqlite");
    RunStore.open(path).close();
    const raw = new DatabaseSync(path);
    raw.exec(`DROP TABLE mail_items; DELETE FROM schema_migrations WHERE version = '${VERSION}'; ${OLD_DDL} ${insertOld("jev_later", "a")} ${insertOld("jev_unsure", "b")}`);
    expect(() => raw.exec(insertNew("judge_pending", "x"))).toThrow(); // the old CHECK refuses it
    raw.close();

    const store = RunStore.open(path);
    const db = dbOf(store);
    expect(db.prepare("SELECT item_id, reason_code, kind, labels_json, important, thread_followup, seen_at, created_at, judge_reason, judge_attempts, judge_next_at FROM mail_items ORDER BY item_id").all()).toEqual([
      { item_id: "a", reason_code: "jev_later", kind: "fyi", labels_json: '["INBOX"]', important: 1, thread_followup: 1, seen_at: "2026-11-21T00:00:00.000Z", created_at: "2026-11-20T00:00:01.000Z", judge_reason: null, judge_attempts: 0, judge_next_at: null },
      { item_id: "b", reason_code: "jev_unsure", kind: "fyi", labels_json: '["INBOX"]', important: 1, thread_followup: 1, seen_at: "2026-11-21T00:00:00.000Z", created_at: "2026-11-20T00:00:01.000Z", judge_reason: null, judge_attempts: 0, judge_next_at: null }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'mail_items_lane_seen' AND tbl_name = 'mail_items'").get<{ n: number }>()?.n).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'mail_items_old'").get<{ n: number }>()?.n).toBe(0);
    expect(store.getMailItem("a")).toMatchObject({ judge_reason: null, judge_attempts: 0, judge_next_at: null });
    store.close();

    const raw2 = new DatabaseSync(path);
    for (const [i, r] of ["already_read", "judge_pending", "judge_notify", "judge_skip", "judge_failed"].entries()) expect(() => raw2.exec(insertNew(r, `n${i}`))).not.toThrow();
    raw2.close();
    const again = RunStore.open(path);
    expect(dbOf(again).prepare(`SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '${VERSION}'`).get<{ n: number }>()?.n).toBe(1);
    expect(dbOf(again).prepare("SELECT COUNT(*) AS n FROM mail_items").get<{ n: number }>()?.n).toBe(7);
    again.close();
  });
  it("a fresh store admits the judge reasons, round-trips the judge columns and records the version without rebuilding", () => {
    const store = RunStore.openInMemory();
    store.insertMailItem({ item_id: "mi_1", gmail_message_id: "g1", gmail_thread_id: "t1", from_address: "a@example.com", from_name: null, known_sender: false,
      labels: ["INBOX", "UNREAD"], important: false, received_at: "2026-11-26T00:00:00.000Z", subject: "s", snippet: "n", lane: "inbox", kind: null,
      reason_code: "judge_pending", thread_followup: false, decision_id: null, notification_id: null, created_at: "2026-11-26T00:00:01.000Z",
      judge_attempts: 0, judge_next_at: "2026-11-26T00:00:01.000Z" });
    expect(store.getMailItem("mi_1")).toMatchObject({ reason_code: "judge_pending", judge_reason: null, judge_attempts: 0, judge_next_at: "2026-11-26T00:00:01.000Z" });
    expect(dbOf(store).prepare(`SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '${VERSION}'`).get<{ n: number }>()?.n).toBe(1);
    store.close();
  });
});
