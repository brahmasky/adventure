// The mail-judge live gate's pure piece (final review: codex 2, Fable 4): line 1's verdict on the chain's legs, from the llm_attempt
// rows of the gate's own judge calls. Leg 0 is the chain's first leg (the daemon's live resolved chain). Prints provider names,
// counts and closed error kinds only.

/** The provider is visibly down, not silently degraded: the gate cannot judge the head leg, so it says so. */
const VISIBLY_DOWN = new Set(["auth", "quota"]);

/**
 * `attempts`: [{ leg_index, provider, outcome, error_kind? }]. Returns the per-leg count line and the verdict it forces on line 1:
 * null (the first leg answered at least once), "FAIL" (it answered none: a fallback carried the replay), or "INCONCLUSIVE" (it
 * answered none and its provider showed an auth or quota error).
 */
export function legVerdict(attempts) {
  const legs = new Map();
  for (const a of attempts) {
    const leg = legs.get(a.leg_index) ?? { provider: a.provider, counts: new Map() };
    const k = a.outcome === "ok" ? "ok" : (a.error_kind ?? a.outcome);
    leg.counts.set(k, (leg.counts.get(k) ?? 0) + 1);
    legs.set(a.leg_index, leg);
  }
  const order = [...legs.keys()].sort((x, y) => x - y);
  const line = `legs: ${order.map((i) => { const l = legs.get(i); return `${i} ${l.provider} ${[...l.counts].map(([k, n]) => `${k} ${n}`).join(" ")}`; }).join(" · ") || "none recorded"}`;
  const head = legs.get(0);
  const answered = head?.counts.get("ok") ?? 0;
  if (answered > 0) return { status: null, line, why: "" };
  const down = head ? [...head.counts.keys()].filter((k) => VISIBLY_DOWN.has(k)) : [];
  if (down.length > 0) return { status: "INCONCLUSIVE", line, why: `first leg (${head.provider}) answered 0: provider visibly down (${down.join(", ")})` };
  return { status: "FAIL", line, why: head ? `first leg (${head.provider}) answered 0 of its calls: silent degradation` : "no llm_attempt rows for the replay" };
}
