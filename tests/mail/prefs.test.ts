import { describe, expect, it } from "vitest";
import { MAIL_PREFERENCE_FACTS, seedMailPreferences } from "../../src/mail/prefs.js";
import { RunStore } from "../../src/run/run-store.js";

// Spec 2026-11-25 §3.4: Paco's mail preferences are his memory, not a rules file. Four core facts in his words, each announced on
// /changes with its /forget_memory undo; seeding twice, or after he forgot one, saves nothing.
const NOW = new Date("2026-11-26T03:00:00.000Z");
const EPOCH = "1970-01-01T00:00:00.000Z";

describe("seedMailPreferences", () => {
  it("saves the four facts verbatim as core facts of the chat, each with one /changes line naming its undo", () => {
    expect(MAIL_PREFERENCE_FACTS).toEqual([
      "Notify Paco about bills and payment deadlines (with amount and due date when the mail has them).",
      "Notify Paco about responses on his applications only when they say something specific (an interview, a decision, a request of him); not automatic receipt confirmations.",
      "Notify Paco about appointments: new ones, changes, reminders.",
      "Do not notify Paco about CI failures. Notify him when a service he has an account with announces it is shutting down or ending (a notice sent to his address is enough; he need not use it now). Otherwise notify only when a mail is time-bound and needs his action or decision."
    ]);
    const s = RunStore.openInMemory();
    const r = seedMailPreferences(s, "555", NOW);
    expect(r.saved).toHaveLength(4);
    expect(r.already).toBe(0);
    const core = s.getCoreEpisodicFacts("555", 50).map((f) => f.fact).sort();
    expect(core).toEqual([...MAIL_PREFERENCE_FACTS].sort());
    const log = s.listChangeLog(EPOCH, 50);
    expect(log.map((l) => l.topic)).toEqual(["mail_log", "mail_log", "mail_log", "mail_log"]);
    for (const id of r.saved) expect(log.some((l) => l.text.includes(`Fact #${id}`) && l.text.includes(`/forget_memory ${id}`))).toBe(true);
    s.close();
  });
  it("a second run saves nothing, and neither does a run after Paco forgot one", () => {
    const s = RunStore.openInMemory();
    const first = seedMailPreferences(s, "555", NOW);
    expect(seedMailPreferences(s, "555", NOW)).toEqual({ saved: [], already: 4 });
    expect(s.retireEpisodicFactById(first.saved[0]!)).toBe(true);
    expect(seedMailPreferences(s, "555", NOW)).toEqual({ saved: [], already: 4 });
    expect(s.getCoreEpisodicFacts("555", 50)).toHaveLength(3);
    s.close();
  });
});
