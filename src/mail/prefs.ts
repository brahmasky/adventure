import type { RunStore } from "../run/run-store.js";

/**
 * Spec 2026-11-25 §3.4: Paco's mail preferences, in his words (2026-11-24/25), saved once at deploy as core facts (core facts do not
 * decay) and announced on /changes with their /forget_memory undo. He changes them by talking to Houge, through the memory path.
 * A changed text needs a new key version, never an edit of a line already written.
 */
export const MAIL_PREFERENCE_FACTS: readonly string[] = [
  "Notify Paco about bills and payment deadlines (with amount and due date when the mail has them).",
  "Notify Paco about responses on his applications only when they say something specific (an interview, a decision, a request of him); not automatic receipt confirmations.",
  "Notify Paco about appointments: new ones, changes, reminders.",
  "Do not notify Paco about CI failures. Notify him when a service he has an account with announces it is shutting down or ending (a notice sent to his address is enough; he need not use it now). Otherwise notify only when a mail is time-bound and needs his action or decision."
];
export const MAIL_PREFS_KEY = "mail:prefs:v1";
export type SeedResult = { saved: number[]; already: number };

export function seedMailPreferences(store: RunStore, chat_id: string, now: Date): SeedResult {
  const out: SeedResult = { saved: [], already: 0 };
  MAIL_PREFERENCE_FACTS.forEach((fact, i) => {
    const id = seedOne(store, chat_id, fact, `${MAIL_PREFS_KEY}:${i + 1}`, now.toISOString());
    if (id === null) out.already += 1;
    else out.saved.push(id);
  });
  return out;
}

/** The key decides, not the fact: a re-run after /forget_memory must not bring the fact back. Fact and line commit together. */
function seedOne(store: RunStore, chat_id: string, fact: string, key: string, nowIso: string): number | null {
  if (store.hasChangeLogKey(key)) return null;
  return store.inTransaction(() => {
    const f = store.saveReconciledFact({ chat_id, fact, participants: ["paco"], is_core: true, salience: 1.0 }, { verdict: "ADD" }, nowIso);
    if (f.id === undefined) throw Object.assign(new Error("mail preference not saved"), { code: "MAIL_PREFS_NOT_SAVED" });
    const text = `🧠 Fact #${f.id} (core, mail preference): ${fact} — undo: /forget_memory ${f.id}`;
    const r = store.enqueueNotification({ topic: "mail_log", idempotency_key: key, correlation_id: MAIL_PREFS_KEY, text, now: nowIso });
    if (r.status !== "logged") throw Object.assign(new Error("mail preference line not recorded"), { code: `MAIL_PREFS_LOG_${r.status.toUpperCase()}` });
    return f.id;
  });
}
