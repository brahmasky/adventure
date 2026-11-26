# ADR 0031: Chat carries what needs Paco; the change log carries the rest

- **Status:** accepted 2026-11-04, signed off by Paco (scope and decisions 1-A, 2-A, 3-A, 4-A approved by Paco 2026-11-03; spec approved 2026-11-03); amended 2026-11-07 (the digest leaves chat; improvement cards and two log topics join — signed by Paco 2026-11-08); amended 2026-11-09 (spec 2026-11-09-sp2-mail-triage: `mail_card` chat and `mail_log` log join the topic set; silent sends and URL buttons; three mail incident kinds; retention strips the outbox) — awaiting Paco's signature; amended 2026-11-10 by [ADR 0035](0035-grow-zone-verification.md) (grow zone: the `/skills retire` line is gone; incident routes `grow_zone_unavailable`, `grow_publish_failed`, `grow_seed_failed`, `grow_backup_failed`; log topic `grow_log`) — signed by Paco 2026-11-10 (spec approval); amended 2026-11-26 (mail_judge_failing replaces mail_jev_failing — for Paco's signature at merge)
- **Date:** 2026-11-03
- **Deciders:** Paco
- **Amends:** [0024](0024-introspection-invariant-sweep.md) (sweep alerts), [0028](0028-omp-runtime.md) (model tiers, omp
  drift kinds), [0029](0029-jev-system-one.md) (`triage_overrides`), [0030](0030-decision-ladder.md) (decision-health kinds)
- **Spec:** [2026-11-03-chat-is-for-paco-design.md](../superpowers/specs/2026-11-03-chat-is-for-paco-design.md) (Rev 1.3)

## Context

Paco, 2026-11-03, on three `🔁 X now resolves to kimi-code/k3.1-pro` lines and an empty-tier card in his chat: *"treat the
telegram channel as end-user focus. What's happening in the background can be folded into /status or other system
command. But the audit trail / change log should always be there."* Every background notice (model re-resolution, internal
self-check incidents, routine Jev notices) was pushed to chat beside his replies, in operator words. The audit trail existed
in ledger rows but nothing read it back in plain words.

## Decision

1. **The rule.** A proactive message goes to chat only if Paco must act, or his answers, schedules or messages are
   affected now, or a locked rule says it reaches him. Everything else is recorded, not pushed.
2. **One router.** Every notification names a `topic` from a closed set; `TOPIC_ROUTE` (`src/notifications/topics.ts`)
   maps each topic to `chat` or `log`. A `log` notification becomes a `change_log` row instead of an outbox row. Leaving
   chat is what writes the log: nothing is dropped. A log write never depends on a chat being configured; flap damping
   applies to chat only.
3. **Incidents by kind.** `INCIDENT_ROUTE` (`src/run/incident-route.ts`) says, per kind, `page`, `card` (the caller's own
   card is the page) or `log`, with a plain-words line and, for pages, what to do. Both openers (`openAlertedIncident`, the
   sweep) and `RunStore.resolveIncident` read it. Subjects are masked (`a chat`, `a run`, `an approval`).
4. **An unknown kind pages.** A kind missing from the table pages with generic text and one stderr line: noisy, never
   silent. Kinds reaching an opener are typed against the table, so a new kind without a route is a compile error.
5. **The audit trail.** `change_log` is the record of what left chat. `/changes` lists the last 30 days in plain words
   (at most 20 rows, within Telegram's limit); `/status` counts paged and internal open incidents and changes this week.
6. **Locked rules unchanged.** Every Jev outage class still pages (AGENTS.md; ADR 0019; ADR 0029). Security controls
   failing open (`wall_collapsed`) and a failing lane (`lane_fallthrough_rate`) still page.

## Consequences

- Chat carries replies, run reports, approvals, memory cards, rating asks, idea panel, standing cards,
  **improvement proposal cards** (`improve_card`), self-write notices, budget fuses, and real
  outages. (Amended 2026-11-10 by ADR 0035: the failing skill re-check and its `/skills retire` ask are gone with the re-verify tick.) Model switches, internal self-checks and routine Jev notices are read with `/changes`.
- Two messages for one event become one where an incident and its card both fired (`hostile_schedule_turn`).
- What else changed in code: a duplicate log write returns `duplicate_log` (no outbox record exists), not `duplicate`;
  an urgent card with no chat now throws instead of queueing an undeliverable row (`standing_grant` keeps "no grant
  without its card"; `trust_hostile` falls to `trust_card_failed`, which pages); `/models set` marks its override
  `via: "set"` so it is never read as a card tap; `/changes` collapses consecutive identical entries (`×N`).
  2026-11-07 (spec improve-auto-apply, signed by Paco 2026-11-08): the digest leaves the chat list; applied improvements
  (`improve_log`) and standing-grant ends (`standing_log`) are change-log rows; `improve_tick_degraded` pages.
  2026-11-09 (spec sp2-mail-triage, awaiting Paco's signature): **`mail_card`** (chat: the one card a mail judged urgent
  gets, and the hourly fold card; `/inbox` pages and the `/mail` replies are answers to his commands, topic `reply`) and **`mail_log`** (log: a cursor resync's "Mail caught
  up" line, sender-rule changes with their masked address and `/mail_undo <rule id>`) join the closed topic set; the rule
  holds — a mail the judge did not card is listed in `/inbox`, never pushed. The send path gains two additive fields: a
  **silent send** (`disable_notification`; mail cards in quiet hours 23:00–07:00 Sydney, `HOUGE_MAIL_QUIET`, and thread
  follow-ups send silently, never held) and a **URL button** (the card's Open link into Gmail; every other button still
  carries callback data). Three incident kinds in `INCIDENT_ROUTE`, all **page**: `mail_auth_lost` (the grant is dead;
  also in `REMIND_KINDS`, daily until `houge mail auth` and a restart), `mail_poll_failing` (no successful poll for 2 h
  while on; the poller and the sweep share one `mailStale` predicate) and `mail_judge_failing` (amended 2026-11-26: a mail
  judge outage — mail on, at least one failed judge attempt and no success in the last 60 min, and some mail pending over 60 min; the poller and the sweep share one predicate; once per fault — it names its oldest pending item and does not reopen for that item within 24 h; the next successful judge resolves it). **Retention touches the outbox**, on two clocks (`src/mail/retention.ts`): a mail item's text
  and its `mail_card` outbox copy are cleared `HOUGE_MAIL_TEXT_DAYS` (30) after the mail's `received_at`; an `/inbox` reply row
  (key prefix `mail:inbox:`) is stripped `HOUGE_MAIL_TEXT_DAYS` after the reply's own `created_at`, so a subject shown in
  `/inbox` on day 29 persists in that reply row until the reply itself is 30 days old; `payload_hash` is recomputed.
- Residuals Paco accepts: background is visible only when he looks; a catalog outage and a stale static list left the daily
  reminder; an omp contract drift that degrades answers without failing spawns shows in `/status` and, after 7 days, in the
  reminder; rating asks stay in chat.
- Rollback: revert + rebuild. The previous build ignores `change_log` and sends background notices to chat again; after a
  tick that retired the card-tap override, its narrower gemini-pro pattern reopens `role_unresolved` for judges:2 and the
  card returns (a re-tap restores it).

Amended 2026-11-10 by ADR 0035 (grow zone, signed by Paco 2026-11-10): four incident kinds join `INCIDENT_ROUTE` and one
topic joins the closed set. `grow_zone_unavailable` (**page**: the zone cannot be written; reading continues; with subject `apply`, the page says a commit's database half is being retried and writing continues) and
`grow_publish_failed` (**page**: a finished skill was dropped after repeated write failures) tell Paco what to do or what
was lost; `grow_seed_failed` (**log**: an exemplar or migrated skill could not be brought in at start-up) and
`grow_backup_failed` (**log**: the zone's bundle failed this round; retried) are self-checks. The topic `grow_log` is
**log**: one `/changes` line per publish and per undo, from the grow operation log. No Telegram push for a grow write.

## Alternatives considered

- **Silence at each call site and render the log from existing ledger rows** (1-B): less code, but a filter scattered over
  ~20 sites and some notices leave no row to rebuild from. Rejected.
- **Leave incidents alone this slice** (2-B): kept the noisiest operator texts in chat. Rejected.
- **Keep the empty-tier card, Gemini-only** (3-B): still asks Paco a question with one sensible answer. Rejected.
- **`/status changes` only** (4-B): `/changes` is the named command; `/status changes` is the same view (plan P1).
