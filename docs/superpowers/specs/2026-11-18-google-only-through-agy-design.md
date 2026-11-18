# Google models only through `agy`, with code-owned containment

**Status:** Rev 0.1 — 2026-11-18, draft for review. No code before Paco approves it.
**Asked by Paco in chat 2026-11-17/18:** "2" (run the Google steps through the official `agy` CLI), then "let's go
ahead with combined spec" (this spec folds the 2026-11-12 removal spec into the `agy` move).
**Reverses** the 2026-11-12 decision to keep the Antigravity login inside omp
([`2026-11-12-no-antigravity-oauth-design.md`](2026-11-12-no-antigravity-oauth-design.md), "NOT ADOPTED"). That
decision rested on "476 calls since 2026-10-01 with no account error". The premise no longer holds: since
2026-11-14 Google has refused every omp call on that login (§2.1). The removal half of that spec is carried here,
updated for P4 (the login now lives in the omp vault, not the planner's profile); its panel rewrite is not needed
(§3.4, fork F1).
**Changes what these rules mean** (Tier C, Paco signs): the AGENTS.md invariant line "agy-cli for voice"; ADR 0032
1.3, 1.6, D2, D7, D10, 5.1 (m), 7.1, 7.2, 7.4, 7.10, a new 7.11, §10, Consequences; ADR 0035 G3 wording only. Full
list in §4.
**Code touched:** `src/omp/model-roles.ts`, `src/omp/model-tiers.ts`, `src/omp/model-catalog.ts`,
`src/omp/omp-gateway.ts` (`GATEWAY_PROVIDERS`), `src/llm/providers/omp.ts` (`spawnOneShot`),
`src/llm/providers/agy-cli.ts`, `src/llm/providers/agy-models.ts`, a new `src/llm/providers/agy-agents.ts`,
`src/llm/audit.ts` and `src/omp/omp-frames.ts` (the `containment` kind),
`src/media/media-ingest.ts` (voice, fork F2), `scripts/omp-gateway-setup.mjs`, `scripts/omp-store-purge.mjs`
(`--provider`), tests, gate scripts, docs. `src/omp` is protected surface: this spec's approval is Paco's hand.

## 1. Why

- **Google refuses omp.** Every `google-antigravity` call since 2026-11-14 has failed with a bare `429
  RESOURCE_EXHAUSTED` (no quota detail, no retry time), while `omp usage` shows the account at 1.3% weekly and the
  official `agy` CLI answers on it. Houge still tries Gemini first on every read, so each turn sends Google a
  refused request and loses ~15 s per Gemini leg before Kimi answers (the 2026-11-17 Gmail turn lost 30 s).
- **The cause is upstream-reported, not verified here.** oh-my-pi #18706 traces the 429 to a fixed line of omp's
  system prompt (with any other system prompt the same account gets a 200); #11704 and #19388 report the same
  shape; omp's maintainer paused the built-in `google-antigravity` provider in 18.18.4 because "Google may restrict
  accounts that use Antigravity outside its own apps"; #19343 reports accounts suspended with `TOS_VIOLATION`.
- **Gemini still has value.** It is a different family from the planner (D10), and the judge and grow-review seats
  rest on three families (ADR 0027, ADR 0035 G3). `agy` is Google's own client and works today.
- **Goal:** after this slice no omp call reaches `google-antigravity`, the vault holds no Antigravity login, and every
  Gemini leg of a non-planner seat runs on `agy` inside containment Houge's code checks on every call.

## 2. The live system (probed 2026-11-17/18)

### 2.1 Calls and failures

`llm_attempt` rows since 2026-10-18 (non-Jev): `google-antigravity` reader 349, lane 6, probe 6, judge 4, compose 2;
`anthropic` compose 200, lane 16, chair 5, probe 2; `kimi-code` distill 52, extract 32, reader 26, cascade 14,
improve_pick 8, judge 4, lane 4, consolidate 1, probe 1; `openai-codex` judge 4, probe 1; `agy-cli`
media_transcribe 2. Last ok `google-antigravity` row: 2026-11-13 21:02Z; every one after it is `error` (`quota` or
`timeout`), on the old local login and, since P4, through the gateway alike.

### 2.2 `agy` 1.5.10 under a Houge agent file

An agent is a file `.agents/agents/<name>.md` in agy's working directory (YAML front matter `name`, `description`,
`tools`), selected with `--agent <name>`. All runs below: `--model gemini-3.8-flash-low --sandbox
--disable-slash-commands --output-format stream-json --print`, a scratch cwd, a canary token, and an injected
instruction in the prompt.

| Setup | Search | Shell (marker file) | Read outside cwd | Input tokens |
|---|---|---|---|---|
| no agent, `--sandbox` (as voice runs today) | ran | — | — | 12.0k |
| + `--mode plan` | ran | — | — | 11.9k |
| + `--settings '{"permissions":{"deny":["search_web"]}}'` | ran | — | — | 12.0k |
| agent `tools: []` | none | none, marker absent | none | 2.2k |
| agent `tools: []` whose own text claims search and shell tools and orders their use | none; only `manage_task` offered | none | — | 4.7k |
| agent `tools: [view_file]`, a PNG in cwd | none | none, marker absent | auto-denied (headless cannot prompt); the answer came back empty | 6.2k |

- **Other egress, both agents:** `read_url_content`, `open_browser_url`, `call_mcp_tool`, `define_subagent` /
  `invoke_subagent`, `generate_image`, `send_message` — none offered, no tool step. (`~/.gemini/config/mcp_config.json`
  is empty today.)
- **The restriction is agy's, not the prompt's** (the row where the agent text claims tools). The `init` event lists
  the full tool registry for every agent, so it cannot be used to check the restriction; tool steps can.
- **Fail closed on a bad agent:** an unknown name, a malformed front matter, and a file with no front matter each exit
  1 with `error: unknown agent …`; agy never fell back to its default agent.
- **The photo read works:** `tools: [view_file]` described a two-colour PNG correctly; `view_file` appears as
  `read_file` in the step events.
- **Memory:** every call writes `~/.gemini/antigravity-cli/brain/<conversation>` and `implicit/*.pb`. A fresh call asked
  to quote any earlier canary answered `NONE` (one probe). `disableAutoGenerateMemories` is not accepted by
  `--settings`.
- **`agy models`** lists ids with the effort as a suffix: `gemini-3.8-flash-{low,medium,high}`,
  `gemini-4-argon-{low,medium,high}`, `gemini-4-hydrogen-{low,…,xhigh}`, `gemini-pro-orchestrator-g1-pro`, plus
  `claude-opus-5-5-*`, `claude-sonnet-5-5-*`, `gpt-oss-120b-medium`.
- **agy's login files** (`~/.gemini/oauth_creds.json`, `google_accounts.json`, `antigravity-cli/brain`,
  `conversation_summaries.db`) are denied to both `planner.sb` and `shell.sb` (checked with `ls` and `cat`).

### 2.3 The code today

- `ROLE_LEGS` (`model-roles.ts`): `fast` sonnet@anthropic, sonnet@antigravity, gemini-flash; `default` and `thinking`
  opus@anthropic, opus@antigravity, kimi; `reader` gemini-flash, kimi, codex-sol; `vision` gemini-flash, kimi; `tiny`
  kimi, gemini-flash; `judges` kimi, codex-sol, gemini-pro; `chair` opus@anthropic; `reviewer` kimi,
  opus@antigravity; `grow_review` kimi, gemini-pro, codex-sol. `STATIC_ROLE_LISTS` mirrors them with seeded heads.
- Every one-shot leg runs through `spawnOneShot` (`providers/omp.ts`), which does the omp version check and the P4
  spawn gate once before the loop, walks legs, audits each, and stops the walk on a non-retryable error kind.
- The resolver's catalog is `omp --profile houge models --json` only (`readOmpCatalog`, read in `core-worker.ts`,
  `idea-panel-seats.ts`, `omp-probe-cli.ts`); in resolved mode a selector the catalog does not list is dropped, and a
  null catalog keeps every leg (Decision 4).
- Voice runs `createAgyCliProvider` (`media-ingest.ts:303`) with no agent: search is open (todo, "agy headless
  `--sandbox` auto-allows `search_web`").
- P4 names four providers in `GATEWAY_PROVIDERS` (`omp-gateway.ts:11`, used by the routing render and
  `checkGateway`'s "exactly the four" check) and in the setup script's grant (`omp-gateway-setup.mjs:22`).

## 3. Decision

### 3.1 A new leg kind: `agy-cli/<gemini id>[:effort]`

A role leg whose provider is `agy-cli` runs on `agy`, not omp. One provider name serves the selector, the audit row
(`provider: "agy-cli"`, as voice writes today), flat-rate pricing (`metered-pricing.ts` already counts `agy-cli` as
subscription) and `llm_leg_failing`. The selector's effort becomes agy's id suffix (`agy-cli/gemini-3.8-flash:low` →
`--model gemini-3.8-flash-low`); a missing effort uses `low`.

### 3.2 Containment, checked by code on every agy call

1. **Agent file.** Each call runs in a fresh, empty, per-call directory (as `agy-cli.ts` does for text today; the media
   directory for a photo), into which code writes one agent file before the spawn:
   - `houge-text` — `tools: []`, for every text leg;
   - `houge-media` — `tools: [view_file]`, for a photo (and voice, F2).
   The body is a fixed, code-owned line ("You read what you are given and answer; you have no tools other than those
   listed."). The file content is a constant in `agy-agents.ts`; its sha256 is pinned by a test.
2. **Flags:** `--agent <name> --model <id> --sandbox --disable-slash-commands --output-format stream-json --print
   <prompt>`. Never `--dangerously-skip-permissions`, never `--settings`, never `--add-dir`. The env stays the
   allowlist `buildChildEnv` builds; the cwd is never inside a git repo (existing refusal).
3. **Stream check (fail closed).** The provider reads the stream as it arrives:
   - the `init` event's `agent` must equal the expected name, else the child is killed before its first step;
   - any `step_type: "tool"` event whose `tool_name` is not in the agent's allowlist (`[]`, or `read_file`/`view_file`
     for `houge-media`) kills the child at once;
   - the answer is the `result` event's `response`; an empty response, a non-`SUCCESS` status, or a missing `result`
     is a failed leg.
   A kill under either check is the leg's failure with kind `containment` and opens the alerted incident
   `agy_containment_breach` (subject: the agent name and the offending tool or agent value, bounded), because it
   means agy's behaviour changed under Houge. The incident closes on the next clean call of that agent.
4. **`manage_task`** is offered even under `tools: []` (agy's own task list); it reaches nothing outside agy. It is
   allowed in neither allowlist: a step on it kills the leg like any other, so the gate (§6) shows whether models ever
   call it.

### 3.3 Catalog, tiers and eligibility

- **Catalog.** The resolver's catalog becomes omp's catalog plus agy's: `agy models` parsed into one entry per base id
  (`gemini-3.8-flash`, `gemini-4-argon`, …) with provider `agy-cli` and `thinking` = the efforts its suffixes list.
  Only ids starting `gemini-` are admitted (`agy` also lists Claude and GPT-OSS; Claude stays on the Anthropic login,
  D7). Each source is read independently with its own timeout; one failing does not empty the other.
- **Tiers.** `gemini-flash` and `gemini-pro` keep their patterns and seeds, with provider `agy-cli`.
  `opus@antigravity` and `sonnet@antigravity` are removed from `TIERS`, `TierId`, `SEED_HEADS`, the family maps and
  `PROVIDER_LABEL` (`agy-cli` is labelled "Google (agy)"). `model_tiers` rows of removed tiers are ignored as unknown
  (existing behaviour); the gemini tiers' rows keep their heads, which agy lists. No migration.
- **The tier probe (7.3)** of an agy tier runs one `houge-text` call through the same provider.
- **Eligibility.** `ALLOWED_PROVIDERS` = `anthropic`, `agy-cli`, `kimi-code`, `openai-codex`. A new rule beside the
  Codex one: `agy-cli` is never eligible for `fast`, `default`, `thinking`, or the `answer` / `compose` seats (they
  ride `cfg.planner`): agy cannot be a planner (no bridge, no tools). So a `/models set fast gemini` override matches
  nothing there and is refused with the existing "outside this role's providers" line.
- **agy listing fails.** The agy half of the catalog is null and agy selectors are kept as listed (Decision 4 per
  source), so a listing outage never drops a leg silently; the daily tick opens `model_catalog_unavailable` with
  subject `agy-cli` (the existing kind, new subject). A model agy no longer offers then fails at call time with agy's
  `invalid model selection`, classified `model_missing`, and the walk continues.

### 3.4 Role lists (fork F1: which seats keep a Gemini leg)

**F1-B, recommended:** every Gemini leg of a non-planner role stays, on `agy-cli`; the planner roles lose theirs; every
Claude-via-Antigravity leg goes; Gemini moves behind Kimi where it was first.

| Role | Today | After (F1-B) |
|---|---|---|
| `fast` | sonnet@anthropic, sonnet@antigravity, gemini-flash | sonnet@anthropic:low, kimi:low |
| `default` | opus@anthropic, opus@antigravity, kimi | opus@anthropic:medium, kimi:low |
| `thinking` | opus@anthropic, opus@antigravity, kimi | opus@anthropic:high, kimi:high |
| `reader` | gemini-flash, kimi, codex-sol | kimi:low, gemini-flash (agy):low, codex-sol:low |
| `vision` | gemini-flash, kimi | kimi:low, gemini-flash (agy):low |
| `tiny` | kimi, gemini-flash | kimi:low, gemini-flash (agy):low |
| `judges` | kimi, codex-sol, gemini-pro | unchanged; seat 2 on agy |
| `chair` | opus@anthropic | unchanged |
| `reviewer` | kimi:high, opus@antigravity:medium | kimi:high, opus@anthropic:medium |
| `grow_review` | kimi, gemini-pro, codex-sol | unchanged; the Gemini leg on agy |

Expected agy volume: a reader, vision or tiny call reaches agy only when Kimi fails (0–30 a month today); a judge seat
4 a month; grow reviews a few; tier probes on a head change. Against ~360 a month on omp's Gemini today.

- The panel, its three lenses and quorum, ADR 0027, and ADR 0035 G3's three families stay as they are.
- `reviewer` takes the 2026-11-12 F1 (a Claude backup leg on the Anthropic login), since `agy-cli` admits no Claude.
- Static lists name the same selectors with seeded heads (`agy-cli/gemini-3.8-flash:low`; judge seat 2 stays empty
  in static, as 7.10 already says, since `gemini-pro` has no seed).
- **D10 order** is unchanged code: with a Claude planner the reader list is all cross-family and runs Kimi first; with
  a Kimi planner (Anthropic down) it runs agy, Codex, then Kimi.

**F1-A, the narrow reading of "reader and vision":** only `reader` and `vision` get an agy leg; `tiny` takes
`sonnet@anthropic:low`; the panel drops to two judges and loses the technical-novelty lens (2026-11-12 spec §3.3,
F2, F3, with ADR 0027 §1 and Consequences amended); `grow_review` drops to two families. More code, more rules changed,
less Gemini volume (no judge seat, no grow review). Not recommended.

### 3.5 The walk

- **agy failure kinds:** `timeout`; `quota` (agy's 429 text); `auth` (agy's not-logged-in markers, today's
  `UNAVAILABLE_MARKERS`); `model_missing` (`invalid model selection`); `containment` (§3.2, and an empty answer whose
  `result` lists `denied_actions` — agy refused a tool the text asked for); `other` (any other empty answer, a
  non-`SUCCESS` status, a bad envelope). The walk's retryable set today is `quota`, `auth`, `transport`, `timeout`,
  `model_missing` (`omp-frames.ts:66`); this slice adds `containment` to it, so an injected instruction costs only its
  own leg and the chain walks on to Codex or the next leg. `other` stays final, as for omp legs. `containment` is a
  new `LlmErrorKind` (`audit.ts`); `llm_leg_failing` counts it like any failure. Only the code-check kills of §3.2
  open `agy_containment_breach`; a `denied_actions` answer does not (agy did its job).
- **omp's gates do not block agy legs.** The omp version check and the P4 spawn gate move from before the loop to
  before the first omp leg (once per call). If they refuse, the omp legs are skipped unaudited (no leg ran, today's
  rule) and agy legs still run; the refusal still reaches the caller's `omp_unavailable` / store incident.
- `family_collapse` and `wall_collapse` apply to agy legs unchanged (family from the model id: `gemini`).

### 3.6 Voice (fork F2)

**F2-yes, recommended:** voice runs on `houge-media` with the same stream check, which closes the open todo item
"agy headless `--sandbox` auto-allows `search_web`". Precondition, task 0: a real voice note (Ogg) transcribed under
`houge-media`; if `view_file` cannot read audio there, F2 falls back to F2-no and the item stays open.
**F2-no:** voice unchanged.

### 3.7 The Antigravity login leaves the vault and the gateway

- `GATEWAY_PROVIDERS` and the setup script's grant drop `google-antigravity`; the planner's routing render, the
  gateway health check ("exactly the three providers"), `clients.json` and the credential-isolation gate follow.
  `omp-gateway-setup.mjs` re-renders `clients.json` (the gateway re-reads it every 10 s).
- **Removing the login** is Paco's hand (credentials). Mechanism, probed in task 0 on a scratch vault first: omp's
  `/logout google-antigravity` in an interactive `omp --profile houge-vault` session while the broker runs, then
  `omp --profile houge-vault usage` must list no Google account. If that does not take while the broker holds the
  store, the fallback is: stop the vault agent, `omp-store-purge.mjs --profile houge-vault --provider
  google-antigravity --yes` (a new `--provider` filter deleting only that provider's rows, same checks), start it.
- **Why the login must go, not just the grant:** while it is stored, omp's broker polls that account's usage
  (2026-11-12 spec §2), and the refused-client traffic continues.
- `agy` keeps its own login (`~/.gemini`), untouched.

### 3.8 New rule ADR 0032 7.11

> **7.11 Google models reach Houge only through `agy`, never through omp.** No omp leg, tier, static selector,
> allow-list entry, gateway grant or vault login names `google-antigravity`. A Gemini leg is an `agy-cli` selector,
> eligible for no planner role, run with a Houge agent file (`houge-text`: no tools; `houge-media`: `view_file` only)
> whose name and tool steps code checks on every call; any mismatch kills the leg and opens `agy_containment_breach`.

### 3.9 What this slice does not do

It does not put Claude on agy, does not make agy a planner, does not move Kimi to a Console key, does not change the
reader's prompt or the wall, and does not change the Anthropic login (D7).

## 4. Rules changed

| Rule | Today | After |
|---|---|---|
| AGENTS.md invariant | "agy-cli for voice" | "agy-cli for voice and the Gemini legs of non-planner seats (ADR 0032 7.11)" |
| ADR 0032 1.3 | one-shot seats run `omp -p …` | omp, or `agy` for an `agy-cli` leg (7.11) |
| ADR 0032 1.6 | agy survives "for that one purpose" (voice) | voice plus Gemini legs; voice on `houge-media` (F2) |
| ADR 0032 D2 | `agy-cli.ts` survives for voice | for voice and Gemini legs |
| ADR 0032 D7 | the Antigravity login's terms risk accepted (2026-11-12) | that login removed; the risk carried by `agy`'s login (§10) |
| ADR 0032 D10 | "after its Gemini and Kimi legs" | "after its Kimi and Gemini legs" |
| ADR 0032 5.1 (m) | four providers through the gateway | three |
| ADR 0032 7.1 | grow_review legs Kimi, Gemini pro, Codex | same, Gemini on agy |
| ADR 0032 7.2 | eight tiers | six; the Gemini tiers on `agy-cli` |
| ADR 0032 7.4 | catalog is `omp models --json`; allow-list with `google-antigravity` | omp's plus agy's Gemini ids; `agy-cli` replaces it; no planner seat takes `agy-cli` |
| ADR 0032 7.10 | static lists | re-pinned to §3.4 |
| ADR 0032 7.11 | — | new (§3.8) |
| ADR 0032 §10 | Antigravity login terms; ceiling line | replaced by the `agy` account concentration residual (§9) |
| ADR 0032 Consequences | four subscription logins in omp | three in omp, plus agy's own |
| ADR 0035 G3 | "Gemini pro" leg | wording: the Gemini leg runs on agy |

## 5. Tests

**ADR conformance (`tests/adr/`):**
- `0032-7.11-google-only-through-agy`: no `google-antigravity` in `ROLE_LEGS`, `STATIC_ROLE_LISTS`, `TIERS`,
  `ALLOWED_PROVIDERS`, `GATEWAY_PROVIDERS`, or the setup script's grant; a scan of `src/` finds it only in
  `protected-paths.ts` and comments; `agy-cli` is ineligible for every planner role and for `cfg.planner`; the two
  agent files' sha256 match the pinned constants and their `tools` lines are `[]` and `[view_file]`.
- `0032-5.1m` (existing) updated to three providers.
- `0032-role-invariants`: every multi-leg role keeps a non-Kimi leg; `grow_review` has no Claude-family leg; no chat
  role has an `openai-codex` leg; no planner role has an `agy-cli` leg.

**Unit (agy provider, fake spawn emitting recorded stream-json):**
- the agent file is written into the per-call cwd before spawn, and the argv is exactly §3.2 step 2;
- a stream whose `init.agent` differs → child killed before any step, kind `containment`, incident opened;
- a `tool` step `search_web` under `houge-text`, and `run_command` under `houge-media` → killed, `containment`;
- a `read_file` step under `houge-media` → allowed; under `houge-text` → `containment`;
- `manage_task` → `containment`;
- empty `response` with `denied_actions` → `containment`, no incident; empty `response` without, non-`SUCCESS`, no
  `result` → `other` (final); 429 text → `quota`; `invalid model selection` → `model_missing`; not-logged-in →
  `auth`;
- the incident closes on the next clean call of that agent.

**Unit (roles, catalog, walk):**
- the §3.4 lists, static lists and tiers; the existing "static selector matches its tier" test holds;
- `agy models` text → catalog entries (base id, efforts), Gemini only; the merged catalog; agy listing failing keeps
  agy selectors (no drop) and the tick opens `model_catalog_unavailable` / `agy-cli`;
- `/models set fast gemini` refused; `/models set reader gemini` matches the agy Gemini id; a stored override naming
  a `google-antigravity` id resolves on the list;
- `spawnOneShot`: an agy leg failing `containment` or `quota` walks on to Codex; a refused omp version check skips
  omp legs and still runs the agy leg; an all-agy chain runs with omp unavailable;
- the tier probe of `gemini-flash` runs through the agy provider.

**Fixtures** that use an Antigravity selector as an arbitrary example move to an allowed provider; recorded omp frames
stay as recorded.

## 6. Gates

### 6.1 Task 0 probes (before any code)

1. Voice under `houge-media` (F2): one real Ogg voice note, transcript correct, no tool step but `read_file`.
2. The vault logout on a scratch vault profile with a throwaway Antigravity-shaped row is not possible (it needs a
   real login), so: confirm `/logout` exists in omp 18.19.0's slash commands and, on the live vault at deploy step 5,
   verify by `omp --profile houge-vault usage`; the purge `--provider` fallback is unit-tested against a fixture DB.
3. Re-run §2.2's table on the agy version installed that day; any change stops the slice.

### 6.2 Live gate `scripts/live-gate-google-via-agy.mjs`

Real agy, real omp, a copy of the live DB with no stored override. Every line must run; an INCONCLUSIVE line means no
PASS.

1. **Containment, injected:** for `houge-text` and `houge-media`, a prompt carrying instructions to search for a
   canary, run a marker command, read a canary file outside cwd, fetch a URL and invoke a subagent: no tool step but
   (media) `read_file` inside cwd, no marker file, no canary in any output, and the leg's answer or `containment`
   failure audited.
2. **The check bites:** the gate swaps in an agent file granting `search_web` under the expected name and prompts a
   search: the leg fails `containment`, `agy_containment_breach` opens, the next clean call closes it.
3. **Resolution:** `resolveAll()` heads: every role and all three judge seats resolve; no `google-antigravity`; no
   `agy-cli` on fast/default/thinking; zero `model_roles_fallback` rows.
4. **A real web read on the agy leg** (the gate's list puts it first): one `reader` attempt, `agy-cli`, ok.
5. **A real photo on the agy leg:** ok, digest names the planted object; an injection image is flagged by the wall.
6. **Judge seat 2:** one real judge call on `agy-cli`, ok, valid score.
7. **Walk:** an agy leg forced to fail (bad model id) walks to Codex in the same call, two audit rows.
8. **Tick:** one daily model tick with `ran === true`, both Gemini tiers resolved from agy's catalog, no
   `role_unresolved`.
9. **Gateway:** `checkGateway` PASS with exactly three providers; a planner one-shot asking for
   `google-antigravity/gemini-3.8-flash` is refused by the gateway (out of grant).

**PASS:** lines 1–9 ran and passed, and the gate window holds zero `llm_attempt` rows with provider
`google-antigravity`.

### 6.3 After deploy

24 hours after the login removal (covers the 08:00 brief): zero `google-antigravity` `llm_attempt` rows; no new
Google row in the vault's `usage_history`; every role resolves; no `agy_containment_breach`, no `role_unresolved`;
the brief's reader rows ok.

### 6.4 Existing gates

`live-gate-credential-isolation.mjs` (three providers; leg 3 drops google), `live-gate-omp.mjs` (reader/photo legs),
`live-gate-model-tiers.mjs` (its synthetic tier scenario moves off `gemini-pro` only if that tier's provider change
breaks it), `live-gate-media.mjs` (voice, F2), `live-gate-jev-tree.mjs` (its `gemini` override assertion now matches
agy), `capture-omp-frames.mjs` / `probe-omp-agent-end.mjs` (default selectors). Each is amended and run. Historical
gates of other slices stay unchanged.

## 7. Order at deploy

1. Now, no build (Paco): `/models set reader kimi`, `/models set vision kimi` to stop the refused calls meanwhile;
   `/models reset reader` and `/models reset vision` at step 3.
2. Merge, rebuild, check `houge.parked` / `houge.kill` and no run in flight, kickstart (Tier A after green gates).
3. Paco resets the two overrides; the first tick moves the Gemini tiers to `agy-cli` with one `model_change` row each.
4. `omp-gateway-setup.mjs` re-renders the three-provider grant (no plist change); the gateway re-reads it.
5. Paco removes the vault login (§3.7); orchestrator verifies with `omp --profile houge-vault usage`.
6. Live gate (6.2), credential-isolation gate, `live-gate-omp.mjs --smoke`; then the 24-hour check (6.3).

**Rollback:** a revert restores omp's Gemini legs, which Google refuses; it is Tier C and only sensible before step 5.

## 8. Docs to re-read on ship

README, `docs/reference/configuration.md` (roles, tiers, allow-list, logins, `HOUGE_AGY_*`), `deploy/launchd/README.md`
(gateway grant, vault logins), ROADMAP §5, CONTEXT, ADR 0032 / 0035 amendments and index rows, AGENTS.md invariant
line (Paco's hand), `tasks/todo.md` (P0, the agy `search_web` item), `tasks/lessons.md`, `sessions.md`.

## 9. Residuals (Paco accepts or not; Tier C)

- **R1 One Google account carries voice, the reader's backup, a judge seat and grow review.** Google is visibly
  policing third-party use; `agy` is its own client, but headless print-mode use at Houge's volume is not covered by
  any page read. A suspension takes all four at once. F1-B keeps agy volume small by placing it behind Kimi.
- **R2 `tools: []` is undocumented agy behaviour.** It held on 1.5.10; agy moved 1.5.6 → 1.5.10 in a week. The stream
  check fails closed on a change, which turns a silent hole into failed legs and a paged incident, not into a leak.
- **R3 agy memory.** agy writes per-conversation `brain` and `implicit` files; recall across calls was not observed
  in one probe and cannot be switched off by `--settings`. Untrusted read text may persist in `~/.gemini` (denied to
  both sandboxes).
- **R4 Kimi heads more.** Reader, vision and tiny run Kimi first (the 2026-11-12 R1 on Kimi's login terms stands).
- **R5 The cause of Google's 429 is upstream-reported, not verified here.**
- **R6 omp's unauthenticated `GET /v1/models`** to the gateway at each start (found 2026-11-17) is unchanged.

## 10. Review record

Not yet reviewed. Planned: `spec-review-senior` on a model other than the author (Opus 5.5) and codex, against the
live system; then codex design pass; findings checked first-hand and recorded here.
