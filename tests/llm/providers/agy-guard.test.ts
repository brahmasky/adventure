import { chmodSync, rmSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGY_BREACH, AGY_SETTINGS, agyLatched, agyLatchEvents, agyMemoryLatched, openAgyLatchIds, checkAgySettings, clearAgyLatch, dropAgyConversation, latchAgy, resetAgyLatchEventsForTests
} from "../../../src/llm/providers/agy-guard.js";
import { classifyLlmError, type LlmAttempt, type LlmErrorKind } from "../../../src/llm/audit.js";
import { createLedgerEvent, validateLedgerEvent } from "../../../src/run/run-ledger.js";
import { RunStore } from "../../../src/run/run-store.js";

const home = (): string => mkdtempSync(path.join(tmpdir(), "agy-guard-"));
const put = (h: string, rel: string, body: string): void => {
  mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
  writeFileSync(path.join(h, rel), body);
};
const SETTINGS = ".gemini/antigravity-cli/settings.json";
const MCP = ".gemini/config/mcp_config.json";

describe("checkAgySettings", () => {
  it("all absent is ok", () => expect(checkAgySettings(home())).toEqual({ ok: true }));
  it("clean files are ok", () => {
    const h = home();
    put(h, SETTINGS, JSON.stringify({ permissions: { allow: [] }, theme: "x" }));
    put(h, MCP, JSON.stringify({ mcpServers: {} }));
    expect(checkAgySettings(h)).toEqual({ ok: true });
  });
  it("an allow rule", () => {
    const h = home();
    put(h, SETTINGS, JSON.stringify({ permissions: { allow: ["run_command(*)"] } }));
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "allow_rule" });
  });
  it("an MCP server", () => {
    const h = home();
    put(h, MCP, JSON.stringify({ mcpServers: { x: {} } }));
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "mcp_server" });
  });
  it("a global GEMINI.md of any kind", () => {
    const h = home();
    mkdirSync(path.join(h, ".gemini/GEMINI.md"), { recursive: true });
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "global_context" });
  });
  it("a houge-*.md under the global agents dir", () => {
    const h = home();
    put(h, ".agents/agents/houge-text.md", "x");
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "global_context" });
  });
  it("a houge-*.md matches case-insensitively", () => {
    const h = home();
    put(h, ".agents/agents/Houge-Text.md", "x");
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "global_context" });
  });
  it("an unrelated global agent is fine", () => {
    const h = home();
    put(h, ".agents/agents/other.md", "x");
    expect(checkAgySettings(h)).toEqual({ ok: true });
  });
  it("an empty or whitespace-only file is absent, not unreadable (agy ships an empty mcp_config.json)", () => {
    for (const [rel, body] of [[MCP, ""], [MCP, " \n"], [SETTINGS, ""]] as Array<[string, string]>) {
      const h = home();
      put(h, rel, body);
      expect(checkAgySettings(h), `${rel} ${JSON.stringify(body)}`).toEqual({ ok: true });
    }
  });
  it("unparseable, wrong-typed and directory-in-place are unreadable", () => {
    const bad: Array<[string, string]> = [
      [SETTINGS, "{nope"], [SETTINGS, "[]"], [SETTINGS, JSON.stringify({ permissions: 3 })],
      [SETTINGS, JSON.stringify({ permissions: { allow: "x" } })], [MCP, JSON.stringify({ mcpServers: [] })], [MCP, "null"]
    ];
    for (const [rel, body] of bad) {
      const h = home();
      put(h, rel, body);
      expect(checkAgySettings(h), `${rel} ${body}`).toEqual({ ok: false, reason: "unreadable" });
    }
    const h = home();
    mkdirSync(path.join(h, SETTINGS), { recursive: true });
    expect(checkAgySettings(h)).toEqual({ ok: false, reason: "unreadable" });
  });
  it("EACCES is unreadable, not absent", () => {
    const h = home();
    put(h, SETTINGS, "{}");
    chmodSync(path.join(h, SETTINGS), 0o000);
    try { expect(checkAgySettings(h)).toEqual({ ok: false, reason: "unreadable" }); }
    finally { chmodSync(path.join(h, SETTINGS), 0o600); }
  });
});

describe("latch", () => {
  let store: RunStore;
  beforeEach(() => { store = RunStore.openInMemory(); });
  afterEach(() => { store.close(); });
  const open = (kind: string) => store.listOpenIncidents().filter((i) => i.kind === kind);

  it("opens one incident per subject; a repeat on the same agent opens none", () => {
    expect(agyLatched(store)).toBe(false);
    latchAgy(store, AGY_BREACH, "houge-text", { why: "a" });
    latchAgy(store, AGY_BREACH, "houge-text", { why: "b" });
    expect(open(AGY_BREACH)).toHaveLength(1);
    latchAgy(store, AGY_BREACH, "houge-media", {});
    expect(open(AGY_BREACH).map((i) => i.subject).sort()).toEqual(["houge-media", "houge-text"]);
    expect(agyLatched(store)).toBe(true);
  });
  it("the only breach subjects ever opened are the two agent names", () => {
    latchAgy(store, AGY_BREACH, "evil" as never, {});
    latchAgy(store, AGY_BREACH, "houge-text", {});
    latchAgy(store, AGY_SETTINGS, "bogus" as never, {});
    expect(open(AGY_BREACH).map((i) => i.subject)).toEqual(["houge-text"]);
    expect(open(AGY_SETTINGS)).toHaveLength(0);
  });
  it("either kind latches; clear resolves both", () => {
    latchAgy(store, AGY_SETTINGS, "allow_rule", {});
    expect(agyLatched(store)).toBe(true);
    latchAgy(store, AGY_BREACH, "houge-text", {});
    clearAgyLatch(store);
    expect(agyLatched(store)).toBe(false);
    expect(store.listOpenIncidents()).toHaveLength(0);
  });
  it("every latch call moves the latch-event counter, an already-open one too (what /agy clear compares)", () => {
    resetAgyLatchEventsForTests();
    latchAgy(store, AGY_BREACH, "houge-text", {});
    latchAgy(store, AGY_BREACH, "houge-text", {}); // already open: no new row
    latchAgy(store, AGY_SETTINGS, "allow_rule", {});
    expect(agyLatchEvents()).toBe(3);
    expect(open(AGY_BREACH)).toHaveLength(1);
    resetAgyLatchEventsForTests();
    expect(agyLatchEvents()).toBe(0);
  });
  it("a failed incident write still latches in-process; only a persisted clear lifts it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const spy = vi.spyOn(store, "openIncident").mockImplementation(() => { throw new Error("disk full"); });
    latchAgy(store, AGY_BREACH, "houge-text", { why: "x" });
    spy.mockRestore();
    expect(open(AGY_BREACH)).toHaveLength(0); // nothing persisted
    expect(agyLatched(store)).toBe(true);
    expect(agyLatched(store)).toBe(true); // stays across calls
    clearAgyLatch(store);
    expect(agyLatched(store)).toBe(false);
    warn.mockRestore();
  });
  const failWrite = (): void => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const spy = vi.spyOn(store, "openIncident").mockImplementation(() => { throw new Error("disk full"); });
    latchAgy(store, AGY_SETTINGS, "allow_rule", {});
    spy.mockRestore();
  };
  it("the in-process latch is listed by kind/subject and lifted by the `only` path /agy clear uses", () => {
    failWrite();
    expect(agyMemoryLatched(store)).toEqual([`${AGY_SETTINGS}/allow_rule`]);
    clearAgyLatch(store, openAgyLatchIds(store));
    expect(agyLatched(store)).toBe(false);
    expect(agyMemoryLatched(store)).toEqual([]);
  });
  it("a throwing resolve leaves the in-process latch set", () => {
    failWrite();
    latchAgy(store, AGY_BREACH, "houge-text", {}); // persisted this time
    vi.spyOn(store, "resolveIncident").mockImplementation(() => { throw new Error("db"); });
    expect(() => clearAgyLatch(store, openAgyLatchIds(store))).toThrow("db");
    expect(agyMemoryLatched(store)).toEqual([`${AGY_SETTINGS}/allow_rule`]);
    expect(agyLatched(store)).toBe(true);
  });
  it("an unknown subject does not set the in-process latch", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    latchAgy(store, AGY_BREACH, "evil" as never, {});
    expect(agyLatched(store)).toBe(false);
    vi.restoreAllMocks();
  });
  it("never throws when the store is closed", () => {
    const s = RunStore.openInMemory();
    s.close();
    expect(() => latchAgy(s, AGY_BREACH, "houge-text", {})).not.toThrow();
  });
});

describe("dropAgyConversation", () => {
  const ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
  const SIB = "ffffffff-4e5f-6789-abcd-ef0123456789";
  it("removes exactly brain/<id> and conversations/<id>*, leaving a sibling", () => {
    const h = home();
    const base = ".gemini/antigravity-cli";
    for (const rel of [`brain/${ID}/a.txt`, `brain/${SIB}/a.txt`, `conversations/${ID}.pb`, `conversations/${ID}.json`, `conversations/${SIB}.pb`]) put(h, path.join(base, rel), "x");
    dropAgyConversation(h, ID);
    expect(existsSync(path.join(h, base, "brain", ID))).toBe(false);
    expect(existsSync(path.join(h, base, "conversations", `${ID}.pb`))).toBe(false);
    expect(existsSync(path.join(h, base, "conversations", `${ID}.json`))).toBe(false);
    expect(existsSync(path.join(h, base, "brain", SIB))).toBe(true);
    expect(existsSync(path.join(h, base, "conversations", `${SIB}.pb`))).toBe(true);
  });
  it("keeps a sibling whose id has the target id as a prefix", () => {
    const h = home();
    const base = ".gemini/antigravity-cli";
    const LONGER = `${ID}-extra`;
    for (const rel of [`brain/${LONGER}/a.txt`, `conversations/${LONGER}.db`, `conversations/${ID}.db`]) put(h, path.join(base, rel), "x");
    expect(dropAgyConversation(h, ID)).toBe(true);
    expect(existsSync(path.join(h, base, "conversations", `${ID}.db`))).toBe(false);
    expect(existsSync(path.join(h, base, "conversations", `${LONGER}.db`))).toBe(true);
    expect(existsSync(path.join(h, base, "brain", LONGER))).toBe(true);
  });
  it("still removes brain/<id> when conversations/ cannot be listed, and returns false", () => {
    const h = home();
    const base = ".gemini/antigravity-cli";
    put(h, path.join(base, `brain/${ID}/a.txt`), "x");
    put(h, path.join(base, "conversations/z"), "x");
    chmodSync(path.join(h, base, "conversations"), 0o000);
    try {
      expect(dropAgyConversation(h, ID)).toBe(false);
      expect(existsSync(path.join(h, base, "brain", ID))).toBe(false);
    } finally { chmodSync(path.join(h, base, "conversations"), 0o700); }
  });
  it("returns false for a non-removable target and does not throw", () => {
    const h = home();
    const base = ".gemini/antigravity-cli";
    put(h, path.join(base, `conversations/${ID}.db`), "x");
    chmodSync(path.join(h, base, "conversations"), 0o500);
    try { expect(dropAgyConversation(h, ID)).toBe(false); }
    finally { chmodSync(path.join(h, base, "conversations"), 0o700); }
  });
  it("skips a symlink and leaves what it points at", () => {
    const h = home();
    const base = ".gemini/antigravity-cli";
    put(h, "outside/keep.txt", "x");
    mkdirSync(path.join(h, base, "brain"), { recursive: true });
    symlinkSync(path.join(h, "outside"), path.join(h, base, "brain", ID));
    expect(dropAgyConversation(h, ID)).toBe(false);
    expect(existsSync(path.join(h, "outside/keep.txt"))).toBe(true);
  });
  for (const link of ["brain", "conversations", "antigravity-cli", ".gemini"]) {
    it(`a symlinked ${link} deletes nothing outside and returns false`, () => {
      const h = home();
      put(h, `outside/${ID}/keep.txt`, "x");
      put(h, `outside/${ID}.db`, "x");
      put(h, `outside/brain/${ID}/keep.txt`, "x");
      put(h, `outside/conversations/${ID}.db`, "x");
      const base = path.join(h, ".gemini/antigravity-cli");
      mkdirSync(base, { recursive: true });
      if (link === ".gemini") { rmSync(path.join(h, ".gemini"), { recursive: true }); symlinkSync(path.join(h, "outside"), path.join(h, ".gemini")); }
      else if (link === "antigravity-cli") { rmSync(base, { recursive: true }); symlinkSync(path.join(h, "outside"), base); }
      else symlinkSync(path.join(h, "outside"), path.join(base, link));
      expect(dropAgyConversation(h, ID)).toBe(false);
      for (const f of [`${ID}/keep.txt`, `${ID}.db`, `brain/${ID}/keep.txt`, `conversations/${ID}.db`]) expect(existsSync(path.join(h, "outside", f)), f).toBe(true);
    });
  }
  it("refuses a traversal or malformed id", () => {
    const h = home();
    put(h, "victim/keep.txt", "x");
    for (const bad of ["../../victim", "../x", "short", "a/b/c/d/e/f/g/h", "", `${ID}/..`]) expect(dropAgyConversation(h, bad)).toBe(false);
    expect(existsSync(path.join(h, "victim/keep.txt"))).toBe(true);
  });
  it("is a no-op when nothing exists", () => expect(() => dropAgyConversation(home(), ID)).not.toThrow());
});

describe("containment kind and agy_selftest event", () => {
  it("containment is a valid LlmErrorKind and attempts may carry manage_task", () => {
    const k: LlmErrorKind = "containment";
    const a: LlmAttempt = { provider: "agy-cli", role: "", outcome: "error", error_kind: k, manage_task: 2 };
    expect(a.manage_task).toBe(2);
    expect(classifyLlmError("whatever")).not.toBe("containment");
  });
  it("model_probe accepts containment", () => {
    const e = createLedgerEvent({ correlation_id: "c", event_type: "model_probe", actor: "t",
      payload: { tier: "x", selector: "s", purpose: "head", result: "inconclusive", kind: "containment" } } as never);
    expect(validateLedgerEvent(e)).toEqual({ ok: true });
  });
  it("agy_selftest requires version and ok", () => {
    const mk = (payload: Record<string, unknown>) => createLedgerEvent({ correlation_id: "c", event_type: "agy_selftest", actor: "t", payload } as never);
    expect(validateLedgerEvent(mk({ version: "1.0", ok: true })).ok).toBe(true);
    expect(validateLedgerEvent(mk({ version: "1.0", ok: false, failed: ["x"], exercised: ["y"] })).ok).toBe(true);
    expect(validateLedgerEvent(mk({ ok: true })).ok).toBe(false);
  });
  it("the store sink writes manage_task only when > 0", () => {
    const store = RunStore.openInMemory();
    const sink = store.llmAuditSink({ correlation_id: "agy_selftest:u", role: "probe" } as never);
    sink.record({ provider: "agy-cli", role: "", outcome: "error", manage_task: 3 });
    sink.record({ provider: "agy-cli", role: "", outcome: "error", manage_task: 0 });
    const rows = (store as unknown as { db: { prepare(s: string): { all(): Array<{ payload_json: string }> } } }).db
      .prepare("SELECT payload_json FROM ledger_events WHERE event_type='llm_attempt' ORDER BY rowid").all()
      .map((r) => JSON.parse(r.payload_json) as Record<string, unknown>);
    expect(rows[0]!.manage_task).toBe(3);
    expect("manage_task" in rows[1]!).toBe(false);
    store.close();
  });
});
