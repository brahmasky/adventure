/**
 * Rule: ADR 0033 D2 as amended 2026-11-26 (spec 2026-11-25-mail-judged-by-model §4): Jev no longer receives mail. No mail module asks Jev;
 * the only mail egress is the mail judge's prompt, which carries the redacted fields and masks a planted code and link token. Changing
 * this rule changes this test in the same commit.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GmailMetadata } from "../../src/mail/envelope.js";
import { triageOne, type TriageDeps } from "../../src/mail/triage.js";
import { RunStore } from "../../src/run/run-store.js";

const ROOT = join(import.meta.dirname, "..", "..");
const NOW = new Date("2026-11-26T02:00:00.000Z");
const CODE = "482913";
const LINK_TOKEN = "abcdef123456";
const planted: GmailMetadata = { id: "m1", threadId: "t1", labelIds: ["INBOX", "UNREAD", "IMPORTANT"], internalDate: String(NOW.getTime() - 60_000),
  snippet: `verify at https://example.com/v?t=${LINK_TOKEN} with ${CODE}`,
  payload: { headers: [{ name: "From", value: `Zed ${CODE} <zed@example.com>` }, { name: "Subject", value: `Your code is ${CODE}` }] } };

describe("ADR 0033 D2 (2026-11-26): Jev no longer receives mail", () => {
  it("no file under src/mail, nor the mail.triage entry, imports from src/jev", () => {
    const files = readdirSync(join(ROOT, "src", "mail")).filter((f) => f.endsWith(".ts")).map((f) => join(ROOT, "src", "mail", f));
    files.push(join(ROOT, "src", "decisions", "entries", "mail-triage.ts"));
    for (const f of files) expect(readFileSync(f, "utf8")).not.toMatch(/from "\.\.\/(\.\.\/)?jev\//);
  });
  it("the Jev mail request and its questions are gone", () => {
    expect(existsSync(join(ROOT, "src", "jev", "questions", "mail.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "src", "jev", "mail-ask.ts"))).toBe(false);
  });
  it("the judge's prompt is the egress: the address is sent, the planted code and link token are masked in body and headers", async () => {
    const store = RunStore.openInMemory();
    const prompts: string[] = [];
    const d: TriageDeps = { store, chatId: "555", pacoAddress: "paco@example.com", env: {}, now: () => NOW, brokerRedact: (s) => s,
      judge: async (p) => { prompts.push(p); return { ok: true, answer: JSON.stringify({ notify: true, reason: "Code mail" }) }; },
      fetchBody: async () => `Your one-time code is ${CODE}. Open https://example.com/v?t=${LINK_TOKEN}` };
    await triageOne(d, planted, { known_sender: false, backfill: false });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("zed@example.com");
    expect(prompts[0]).not.toContain(CODE);
    expect(prompts[0]).not.toContain(LINK_TOKEN);
    expect((store as any).db.prepare("SELECT COUNT(*) AS n FROM jev_decisions").get().n).toBe(0);
    store.close();
  });
});

const adr = readFileSync(join(ROOT, "docs", "decisions", "0033-jev-system-one-consolidated.md"), "utf8");
describe("ADR 0033 names the rule the code pins", () => {
  it("D2 withdraws the mail class; E5 names mail_judge_failing; K says lane 4 asks Jev nothing", () => {
    const d2 = adr.slice(adr.indexOf("- **D2.**"), adr.indexOf("\n### E."));
    expect(d2).toMatch(/Jev no longer receives mail/);
    const e = adr.slice(adr.indexOf("\n### E."), adr.indexOf("\n### F."));
    expect(e).toMatch(/mail_judge_failing/);
    const k = adr.slice(adr.indexOf("### K."), adr.indexOf("\n### L."));
    expect(k).toMatch(/asks Jev nothing/);
  });
});
