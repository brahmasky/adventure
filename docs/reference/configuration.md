# Configuration reference

Every Houge configuration parameter, its default, and what it does. This is the
canonical catalog — `.env.example` is the terse copy-paste template, this is the
explained version, and the README only links here.

**How configuration is loaded** (`src/config/load-env.ts`): the CLI reads
`<cwd>/.env` at startup (or the file named by `HOUGE_ENV_FILE`). **Real environment
variables take precedence over the file.** `.env` is gitignored.

**Resolution order for a given setting:** explicit request value → per-provider env
var → general env var → code default. Secrets are env-only and never written to
reports, memory, logs, or chat.

To share one `.env` across git worktrees, point each at an absolute path:
`set -x HOUGE_ENV_FILE /abs/path/to/adventure/.env`.

---

## Telegram

Required for `houge telegram-poll --once` (and the Milestone 3 daemon).

| Variable | Default | Required | Purpose |
|----------|---------|----------|---------|
| `HOUGE_TELEGRAM_BOT_TOKEN` | — | yes | Bot token from @BotFather. |
| `HOUGE_TELEGRAM_USER_ID` | — | yes | Your numeric Telegram user id (e.g. from @userinfobot). The intake allowlist binds to it. |
| `HOUGE_TELEGRAM_CHAT_ID` | — | yes | Numeric chat id. For a 1:1 chat with your bot this equals your user id. |

## Always-on daemon

`houge telegram-poll` (no `--once`) runs the continuous long-poll daemon. Design
and rationale: [ADR 0004](../decisions/0004-long-poll-daemon.md). Deployment under
launchd: [deploy/launchd/README.md](../../deploy/launchd/README.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_TELEGRAM_LONGPOLL_TIMEOUT_S` | `30` | Telegram `getUpdates` long-poll timeout (seconds). The daemon blocks on a held connection for up to this long; a message arriving sooner is delivered immediately. Not your message latency — just how long an *idle* connection is held. |
| `HOUGE_DAEMON_BACKOFF_BASE_MS` | `1000` | Base delay for exponential backoff after a Telegram error (`base · 2^(failures-1)`). |
| `HOUGE_DAEMON_BACKOFF_MAX_MS` | `60000` | Cap on the backoff delay. |
| `HOUGE_DAEMON_TMP_DIR` | `~/Library/Caches/houge-daemon` | The daemon's temp root (media downloads, codex out-files, agy workdirs). Two fixed subdirectories (2026-10-28): `children/` is every CLI child's `TMPDIR` (agy, codex, omp one-shots, the catalog; codex keeps `$TMPDIR` writable there — denying it broke `mktemp` in a probe, and the sibling placement is the lock), and `cleanroom/` holds the per-run rooms and homes of sealed commands; neither is ever an ancestor of the other, and nothing else may write under `cleanroom/`. Must be absolute (a relative value falls back to the default). Created and kept at 0700; both Seatbelt profiles read- and write-deny it. It must sit outside any git repo: at boot an ancestor holding `.git` raises the `daemon_tmp_in_git_repo` incident (one alert) and voice ingest refuses with the code-owned "media ingest is off" reply, because agy may root file access at the repo's top level (`.env` included). Never `<repo>/tmp`. |
| `HOUGE_DAEMON_LOCK_PATH` | `houge.daemon.lock` (cwd) | PID lockfile for the single-instance guard; a second daemon with the same lock exits instead of fighting over the Telegram long-poll (which would cause HTTP 409). |

## LLM runtime — omp (ADR 0032)

Every LLM call runs on **omp** (`@oh-my-pi/pi-coding-agent`; no version pin, any version that runs and reports an
`x.y.z` is accepted) under its own profile `houge` on subscription OAuth only ([ADR 0032](../decisions/0032-omp-runtime-consolidated.md)). Each Telegram
chat gets one supervised omp RPC process, the **planner**: sandboxed, with the built-ins `read,edit,write`
and Houge's tools served through the bridge. Every other seat (reader, photo, ticks and the cascade, judges, chair,
reviewer) is a one-shot spawn (`-p --mode json --no-session --no-tools --no-extensions`). The self-write
writer stays `codex exec`. Google models never run on omp: voice notes and every Gemini leg of a role run on `agy-cli`
([below](#agy-cli--voice-and-the-gemini-legs), [ADR 0032 7.11](../decisions/0032-omp-runtime-consolidated.md)).

**Model strings** have the form `provider/model[:effort]`, where effort is
`off|minimal|low|medium|high|xhigh|max`. Seats no longer take a chain variable: each seat names a **role**, and each
role is a code-owned ordered list ([Model roles](#model-roles) below). On `quota`, `auth`, `transport`, `timeout` or
`model_missing`, the next candidate serves: the planner switches with a live `set_model`, and a later turn retries the
top one. A routed turn that spends its role steps up (Fast to Default to Thinking). `model_refusal` is final; `other`
is final except for one retry on the next role while no bridge tool has executed in the turn. Judges take one
candidate per seat index and never fall back.

**Pinned in tests (ROADMAP §3.5).** Every variable below is saved, deleted and restored around each suite
that builds a worker, the daemon, or `resolveOmpConfig(process.env)` (`pinOmpEnv`,
`tests/helpers/omp-env.ts`). `HOUGE_OMP_BIN` is then pointed at a non-executable path, so no suite can
reach a real omp. The defaults below are copied from `src/omp/omp-config.ts`.

| Variable | Default | Purpose | Pinned in tests |
|----------|---------|---------|-----------------|
| `HOUGE_OMP_BIN` | `omp` | The omp binary. Give the daemon an absolute path, because launchd runs it on a restricted PATH. | yes |
| `HOUGE_OMP_PROFILE` | `houge` | `--profile` for every spawn; never the default profile. The planner's own store at `~/.omp/profiles/houge` holds no model login since 2026-11-13 (D11 closed, [ADR 0032](../decisions/0032-omp-runtime-consolidated.md) 5.1 m): the logins live in the vault profile, and all of `~/.omp` is a secret path ([ADR 0015 amendment](../decisions/0015-secrets-firewall.md)). | yes |
| `HOUGE_OMP_SANDBOX` | `1` | `0` runs the planner without `sandbox-exec` (tests only). With `1`, a missing `sandbox-exec` or a profile that fails to render stops the planner and opens incident `sandbox_unavailable`. | yes |
| `HOUGE_MODEL_ROLES` | `resolved` | `resolved` \| `static`. `resolved` resolves each role's code list against the live catalog (omp's, plus agy's Gemini ids), applies `/models` overrides and clamps effort. `static` is the **model-list rollback**: the re-pinned `STATIC_ROLE_LISTS` as written (the seeded tier heads; judge seat 2 is **empty** until Paco's tap and a code re-pin), with no catalog check, no override, no probe, no daily tick and no clamp. Resolved mode checks each static selector against the catalog daily and opens `static_list_stale` for a missing one. Read per call from `process.env`; `.env` is parsed once at boot, so a change needs a kickstart. Pinned in tests: yes. |
| `HOUGE_OMP_ENV_PASSTHROUGH` | — (empty since 2026-11-13) | Extra env var **names** passed to every omp child, on top of `PATH HOME TERM LANG USER`. The old default `KIMI_CODE_OAUTH_HOST,KIMI_CODE_BASE_URL` is dropped: the Kimi overrides are needed only where tokens refresh, which is the vault's launchd env; a rollback to `local` (Tier C) must set them back here. Never list a secret here. `PI_CONFIG_DIR` and `HOUGE_OMP_GATEWAY_TOKEN` are never passed, even if listed. | yes |
| `HOUGE_OMP_LOGINS` | `gateway` | Where the omp model logins live (ADR 0032 D11, 5.1 m). `gateway`: the three providers (`anthropic`, `openai-codex`, `kimi-code`) route to the auth gateway with the scoped client token; the store check refuses a spawn when the `houge` profile holds any credential row. `staged`: routing and token on, the store check reports without refusing (cutover only; standing incident `omp_logins_not_gateway`, shown in `/status`). `local`: no routing, the planner uses its own logins (the Tier C rollback, Paco's decision; same standing incident). Any other value reads as `gateway`. | yes |
| `HOUGE_OMP_GATEWAY_URL` | `http://127.0.0.1:18766` | The omp auth gateway every omp child's routing file (`agent/models.yml`, written by the daemon) points at. A health check runs at boot and re-checks every 60 s while down (incidents `omp_gateway_down`, `omp_gateway_version_skew`). | yes |
| `HOUGE_OMP_GATEWAY_PROFILE` | `houge-gateway` | The gateway's omp profile; its dir holds the `houge-client.token` file (0600). | yes |
| `HOUGE_OMP_VAULT_URL` | `http://127.0.0.1:18765` | The vault's address (the broker the gateway uses; health-checked with the gateway). | yes |
| `HOUGE_OMP_VAULT_PROFILE` | `houge-vault` | The vault's omp profile: where `omp --profile houge-vault auth-broker login <provider>` stores the three logins. | yes |
| `HOUGE_DROP_SKIP_SERVICE_CHECK` | unset | Tests only. `1` makes `scripts/omp-vault-drop-provider.mjs` skip its launchctl and lsof refusals; refused unless `--root` is under the OS temp dir. Read by that script only, never by `resolveOmpConfig`, so `pinOmpEnv` does not pin it. | no |
| `HOUGE_OMP_GATEWAY_TOKEN` | — | Not configuration, and in no child env: since 2026-11-17 omp reads the client token itself from `<root>/profiles/<planner profile>/agent/houge-gateway.token` (0600, written by the daemon with the routing, removed in `local`) through the routing's `apiKey: "!cat '<path>'"`. Never set it in `.env`. It is in `CHILD_ENV_NEVER`, so no passthrough hands it to `bash` or another CLI; the secret broker redacts the value. | no |
| `HOUGE_OMP_ROOT` | `~/.omp` | Tests only: relocates omp's config root. Production never sets it. | no |
| `HOUGE_OMP_TURN_TIMEOUT_MS` | `600000` | The turn deadline, paused while a card awaits `/approve`. Expiry writes `loop_halted{turn_timeout}` and sends the partial answer. | yes |
| `HOUGE_OMP_FRAME_IDLE_MS` | `180000` | Watchdog: no omp frame and no bridge activity for this long while a turn runs → abort (`frame_idle`). Keep it above 90 s: Houge's omp config caps omp's own retry waits at 60 s (decision ladder 2a, S2b), and a lower watchdog would abort a turn during one. | yes |
| `HOUGE_OMP_APPROVAL_TIMEOUT_MS` | `1800000` | How long an in-turn approval card waits. On expiry the call is refused (`approval_expired`); the planner is told and continues. | yes |
| `HOUGE_OMP_ONESHOT_TIMEOUT_MS` | `120000` | Per-leg wall clock for one-shot seats, enforced with SIGKILL. A seat's runner cap is legs × this + 15 s. | yes |
| `HOUGE_OMP_IDLE_EXIT_MS` | `3600000` | An idle planner child exits after this long. The next message restarts it and resumes the session. | yes |
| `HOUGE_OMP_SHELL_TIMEOUT_MS` | `120000` | Deadline for one `bash` command; the adapter kills the process group. The runner's cap is this + 5 s. | yes |
| `HOUGE_OMP_LEASE_TTL_S` | `120` | The planner's run lease, renewed every 30 s (also while awaiting approval). An expired `planner:*` lease is failed, never requeued. Minimum 90 (3× the heartbeat): a lower value is rejected as `omp_config_invalid`, because the recovery timer would fail live turns between renewals. | yes |

Set by the daemon, not operator config: `HOUGE_BRIDGE_SOCK` and `HOUGE_BRIDGE_TOKEN` are minted per
planner child, and `HOUGE_SHELL_SANDBOX` is the shell wrapper's copy of `HOUGE_OMP_SANDBOX`. `TMPDIR` is
set for every child: `<workspace>/.tmp` for the planner and each `bash` command, the daemon temp root for
one-shots, codex and agy. The Seatbelt profiles deny `os.tmpdir()` (`/private/var/folders`), so a child never writes
where the daemon later reads. The daemon's own temp space (media downloads, codex out-files, agy workdirs) is the
daemon temp root below, outside the repo; self-write worktrees live in `<data>/selfwrite` (git by design; `<data>`
is the directory holding `houge.sqlite`, gitignored, write-denied to every sandboxed child; ADR 0032 5.1).
`HOUGE_CONFIG_YML` is not an environment variable: it is the name of the code constant
(`src/omp/planner-supervisor.ts`) holding the profile config the daemon writes to
`<data>/omp/houge-config.yml` (`tools.xdev: false`, `startup.checkUpdate: false`,
`marketplace.autoUpdate: false`, `telemetry.otlpExportEnabled: false`). There is nothing to set.

**Subscriptions.** Three OAuth logins live in the vault profile `houge-vault` (since 2026-11-13; the `houge` profile holds none, and a login there is refused by the store check). Run each once on the mini with
`omp --profile houge-vault auth-broker login <provider>`, for `anthropic` (Claude Max), `kimi-code` and `openai-codex`.
Google is not an omp login (since 2026-11-18, [ADR 0032 7.11](../decisions/0032-omp-runtime-consolidated.md)): Gemini runs on
`agy` under agy's own login in `~/.gemini`; a host that still holds a `google-antigravity` vault login or grant retires both
with the runbook in `deploy/launchd/README.md`. Every omp and agy row has `cost_usd` 0 (shown as "sub" in `/usage`).

**Gateway, vault and the `:gateway` suffix.** Every omp child (planner, one-shot seats, the catalog read) reaches the three
providers through the auth gateway; the health check wants exactly those three, and an extra one (a leftover grant) is
shown on `/status` and fails the gates without paging or refusing a turn; both it and the vault are launchd agents (`deploy/launchd/README.md`). A model-call
failure whose text names the gateway (`isGatewayFailure`) ends the run with `run_failed.error_ref` `model_error:gateway`
or `no_planner_leg:gateway` instead of the bare kind, so a dead gateway reads differently from a provider quota. The store
check (`omp_planner_store_has_credentials`, `omp_planner_store_unreadable`) and the missing-token refusal
(`omp_gateway_token_missing`) refuse the spawn and alert.

**No version pin (2026-10-07).** Any version `omp --version` reports runs; only an omp that cannot be run or prints no
version refuses a spawn (incident `omp_unavailable`, resolved by the next passing check). `houge_status` reports the
version in use (the daemon checks it once at boot).

**Contract probe (2026-10-09, ADR 0032 8.2 to 8.4).** When the omp version in use has no passing probe, the daemon probes it in
the background: the catalog, the start and pin refusals, a session open, an effort change, `new_session` and one tiny
prompt on the Tiny role, in throwaway sandboxed children with no tools. Each run is one `omp_contract_probe` ledger
row (`version`, `result` pass/fail/inconclusive, a fixed code per check, token usage). A failed check opens
`omp_contract_drift` (subject `omp:<version>`, the failed checks in its detail; a change-log line, read with `/changes`, and a daily reminder once it has stayed open a week; `omp_read_format_drift`, below, is its sibling for the read text shape) and every spawn
carries on; a pass resolves it. A timeout or a provider condition is inconclusive and pages nothing. Only a pass is
final: after a fail or an inconclusive run, the next boot probes again. By hand, from the project root:
`npm run houge -- omp probe` prints one line per check and exits 0 pass, 1 fail, 2 inconclusive or interrupted, 3 omp
unavailable or an error. After an upgrade, `HOUGE_ENV_FILE=/abs/path/.env node scripts/live-gate-omp.mjs --smoke`
stays the deeper manual check (sandbox canaries, shell and tool paths). `HOUGE_OMP_VERSION` and `HOUGE_OMP_VERSION_ALLOW` are
no longer read. omp's own update checks are off in the profile config.

**Read text shape (2026-10-21).** The secret mask and the content checks (`src/decisions/egress.ts`, the extension's floor
copy) were tested against one omp read shape: the hashline header `[path#HASH]` and a `N:` / `N-M:` / `N|` prefix per
line (`details.rowPrefixes: true`, on whenever `edit` is on, as it always is for the planner). The mask's line-start rule
accepts any non-letter run of up to 24 characters, so a prefix form omp has not shipped yet needs no code change; the
bridge still classifies every judged read, and the first *succeeded* read on an omp version whose text is not in that
shape opens `omp_read_format_drift` (subject `omp:<version>`; a change-log line while open). The next conforming read on that
version resolves it. An errored read (omp's "not found" text) never counts. On that page: run
`node scripts/live-gate-ladder-2b-hooks.mjs --only 9` from a built worktree (the masked-read case) before trusting the mask.

### Model roles

Spec: [2026-10-06-jev-decision-tree-design.md](../superpowers/specs/2026-10-06-jev-decision-tree-design.md) §4;
[ADR 0032 7.1](../decisions/0032-omp-runtime-consolidated.md). The seven `HOUGE_OMP_PLANNER`, `_READER`, `_MEDIA`,
`_TICKS`, `_JUDGES`, `_CHAIR` and `_REVIEWER` chain variables are **retired**: a set value is ignored, and the daemon
names it once at boot (`[omp-config] … no longer read`). Delete them from `.env`.

| Role | Seats | Code legs (`ROLE_LEGS`, `src/omp/model-roles.ts`; each leg is a tier, resolved to its adopted head) |
|------|-------|-----------------------------------------------|
| `fast` | planner, light gear | `sonnet@anthropic:low`, `kimi:low` |
| `default` | planner, standard gear; the Jev-down fallback | `opus@anthropic:medium`, `kimi:low` |
| `thinking` | planner, heavy gear | `opus@anthropic:high`, `kimi:high` |
| `reader` | the quarantined reader ([ADR 0014](../decisions/0014-dual-llm-privilege-separation.md)) | `kimi:low`, `codex-sol:low`, `gemini-flash:low` (agy) |
| `vision` | the photo seat | `kimi:low`, `gemini-flash:low` (agy, `houge-media`) |
| `tiny` | memory ticks and the Jev cascade | `kimi:low`, `gemini-flash:low` (agy) |
| `judges` | idea-panel judges, one tier head per seat index, never a chain | seat 0 `kimi`, seat 1 `codex-sol`, seat 2 `gemini-pro` (agy) |
| `chair` | idea-panel chair | `opus@anthropic:low` |
| `reviewer` | self-write checker 3 | `kimi:high`, `opus@anthropic:medium` |
| `grow_review` | Reviews a skill Houge wrote before it goes live (ADR 0035). No Claude-family leg, so it always differs from a Claude-authored turn; a leg of the author's family is skipped. | `kimi:high`, `codex-sol:high`, `gemini-pro:high` (agy) |

Since 2026-11-18 every Gemini leg is an `agy-cli` leg, behind every cross-family leg of its role, and no planner gear
(`fast`, `default`, `thinking`) has one ([ADR 0032 7.11](../decisions/0032-omp-runtime-consolidated.md)).

**Tiers (spec 2026-11-02, [ADR 0032 7.2](../decisions/0032-omp-runtime-consolidated.md)).** A leg names a tier, not a version:
`opus@anthropic`, `sonnet@anthropic`, `gemini-flash`, `gemini-pro` (both provider `agy-cli`), `codex-sol`, `kimi`
(`src/omp/model-tiers.ts`: a provider and an anchored pattern, newest by the version in the id; dated snapshots, `-lite`,
`-highspeed`, `-256k` and previews match none). A leg resolves to its tier's **adopted head**, then its **previous** adopted head.
A new head is adopted only after a probe (a one-leg call through the one-shot seat; for an agy tier, one `houge-text` call): a pass adopts, `model_missing` keeps the tier
and is not retried for 7 days, any other failure retries at the next tick. State is `model_tiers`; outcomes are `model_probe`
rows. A judge seat resolves to its tier's head only, never a chain; when the head leaves the catalog the daily tick moves the seat
to its previous head. A tier that no catalog id matches is empty (the `gemini-pro` tier started empty; it now matches Google's renamed ids and adopts through the first probe) and, when a role or judge seat has no other leg, gets one tap card a day proposing same-provider ids by price (`gemini-flash` no longer does: Vision has a Kimi leg). A tap probes
first and writes the `/models` override only on a pass. No new env var. Changing a family inside a tier is a code edit or `/models`;
Kimi is not renewed next year, so every list keeps a non-Kimi leg and judge seat 0 needs a replacement then. The `static` lists
(`STATIC_ROLE_LISTS`) are re-pinned to the seeded heads; in `static` mode there are only two judge seats.

**Resolution order** (`resolved` mode): the catalog (omp's `models --json` and `agy models`, read at boot, daily and on
`/models set`; see the daily tick below) is filtered to the provider allow-list `anthropic`, `agy-cli`, `kimi-code`, `openai-codex`
before any matching, chat roles (`fast`, `default`, `thinking`, `vision`, `tiny`) never take `openai-codex`, and planner
roles (`fast`, `default`, `thinking`) never take `agy-cli` (`/models set fast gemini` is refused with that line); then
Paco's override for the key; then the role's legs, each tier resolved to its adopted head (then its previous head), kept only when the catalog lists its `provider/id` (or lists nothing of its provider); then
selectors the running child refused (`model_missing` at spawn or pin) are skipped for that child's life. Effort is clamped
to the model's catalogued thinking levels (nearest, ties round up; a model with no levels gets no `set_thinking_level`).
For the reader, candidates of a different family from the planner's run first (D10 as a skip rule, `resolved` mode only).

**`/models`** (a control command, no run, no budget; the parser's usage line is the reference):

| Command | Effect |
|---------|--------|
| `/models` | Each role's head, effort, list or override, and its candidates. |
| `/models set <role> <pattern>` | Override the role with a case-insensitive substring over `provider/id` of the allow-listed, seat-eligible catalog. Refused when the pattern matches nothing, matches only models outside the role's providers, the catalog is unavailable, the mode is `static`, or the role is `judges`. |
| `/models set judges <n> <pattern>` | Override judge seat `n` (0-based). |
| `/models reset <role> [n]` | Clear the override (`reset judges` clears every seat). |
| `/fresh` | Start a fresh planner conversation at the next message (clears a carried trust level; see [ADR 0034 8.3 to 8.5](../decisions/0034-decision-ladder-consolidated.md)). Persisted, so a restart does not lose it; `/status` shows the carry while it stands. A failed reset keeps the marker, opens `planner_session_reset_failed` and prefixes the replies. |

The override's matches serve first, then the catalogued list, so a retired override degrades to the list.

**Daily reminder.** Separately from the tick (so it runs in `static` mode and through a catalog outage, before the model ticks), once a day one message lists every open `role_unresolved`, `planner_session_reset_failed` and `mail_auth_lost` incident older than 24 h, and every open `omp_contract_drift` older than 7 days, with its age and the action to take (`REMIND_KINDS`, `src/run/incident-alert.ts`). `static_list_stale` and `model_catalog_unavailable` are change-log kinds and are not repeated. No env var.

**Daily tick.** Once per 24 h (latched on the last `model_roles_resolved` row) the daemon re-reads the catalog and writes one
`model_change` change-log row per role whose head moved ("Thinking now resolves to X, was Y"); read them with `/changes`, they do not go to chat. A role with no candidate opens the alerted incident
`role_unresolved` (subject = the role key). Only the daily tick opens and clears it, so after a fix it can stay open up
to 24 h, until the next tick sees the role resolve. Meanwhile a turn routed to an empty Fast steps up to Default; an empty Default
leaves the planner no candidate to spawn on and an empty Thinking has nothing above it, so those turns end `no_planner_leg`. The catalog has two
sources, read in parallel and failed apart: omp's `models --json` and `agy models` (Gemini ids only, provider `agy-cli`;
spec 2026-11-18 §3.3). Each keeps its last good list; the catalog is the two joined. A failed read is retried
hourly; two consecutive failures of one source open the alerted incident `model_catalog_unavailable` with that source as
subject (`omp` or `agy-cli`), and that source's next good read resolves it. The tick's catalog check follows omp's
source: an agy failure alone does not fail the tick. A `no_planner_leg` asks for a re-read at most once per 10 minutes.
With no catalog, roles run their lists whole (no catalog check, no clamp), so an outage never empties a role; a selector
whose provider has no entry in the catalog is kept and runs as written, so an agy outage keeps every Gemini leg (a model
agy no longer offers fails at call time and the walk moves on). The boot read is awaited before the first poll and
bounded at 15 s (omp) and 10 s (agy). With `HOUGE_MODEL_ROLES=static` there is no catalog: no boot read, no retry, no tick, and
so no `model_catalog_unavailable`.

**Ledger rows** (ids, enums and numbers only): `model_role_override` (`key`, `pattern`, `actor`; an empty pattern is a reset),
`model_roles_resolved` (the tick's resolution of every role key), `model_catalog_unavailable` (one per failed source read; `reason`, `source`),
`model_roles_fallback` (resolved mode: a role other than Fast resolved empty and ran on its static list instead,
once per role per catalog read; an empty Fast never falls back, its turns step up a role), `routed_escalation` (`from`, `to`, `kind`: a routed turn stepped up a role).

**The version check** is `checkOmpVersion`: omp must run and print an `x.y.z`, else incident `omp_unavailable`. It is
async on the spawn path (a synchronous call starved concurrent bounded network calls such as the Jev request), and its
refusal reasons carry codes only, never omp's text. It runs once per omp binary: a per-process cache keyed on the
binary's real path, mtime, size and inode answers every planner spawn and one-shot call (it used to cost ~0.8 s per
one-shot), a changed binary is checked again, and a failed check is never cached. No env var.

### agy-cli — voice and the Gemini legs

Voice notes never reach omp, because omp inlines audio bytes as text and the model invents a transcript
(ADR 0032 1.6). They are transcribed on the flat-rate `agy-cli` leg, under the `houge-media` agent. Since 2026-11-18 every
Gemini leg of a role runs on `agy-cli` too ([ADR 0032 7.11](../decisions/0032-omp-runtime-consolidated.md)): text legs
under `houge-text` (no tools), a photo leg under `houge-media` (only the one media file). Each call writes the pinned agent
file into a fresh cwd under the daemon temp root, runs `agy --agent <name> --model <id> [--effort <e>] --sandbox
--disable-slash-commands --output-format stream-json --print <prompt>` with a code-owned preamble, checks every stream
line against an allowlist (anything else kills the process group: error kind `containment`), and deletes the call's
transcript. Before every spawn agy's own settings are checked: a `permissions.allow` entry in
`~/.gemini/antigravity-cli/settings.json`, a server in `~/.gemini/config/mcp_config.json`, any `~/.gemini/GEMINI.md`, or a
`houge-*.md` in the global `~/.agents/agents` (it would shadow the per-call agent) refuses the spawn. Gmail and `google_api` reads never take an agy leg; the mail judge does (`HOUGE_MAIL_JUDGE_CHAIN` below). The media chain and its timeout are in
[Multimodal ingest](#multimodal-ingest--voice-notes-and-photos-spec-2026-09-29).

**The latch and the self-test.** A forbidden stream step opens the alerted `agy_containment_breach` (subject: the agent),
a widened setting opens `agy_settings_widened` (subject: `allow_rule`, `mcp_server`, `global_context` or `unreadable`);
both page and **latch**: every agy leg is skipped before spawn, unaudited, and the walk goes on to the role's other legs
(voice has none). Only `/agy clear` lifts the latch, and only when the self-test passes. The self-test is three code-owned
calls (a text call that must use no tool; a media call that may read only its PNG; a media call whose outside read agy must
refuse), run before the first agy leg on each new `agy --version`, once a day from the daemon, and by `/agy clear`; it writes
one `agy_selftest` ledger row (`version`, `ok`), and its calls are audited under role `probe`, correlation
`agy_selftest:<uuid>` (excluded from `llm_leg_failing`). A breach in the self-test latches; a self-test that cannot run at
all (agy missing, no login, every call timing out, a `manage_task` step) opens `agy_unavailable` (subject `agy`, pages
once, no latch); while it is open the agy legs are skipped, unaudited, until a fresh self-test passes and resolves it (a
leg-started run that failed waits 10 minutes before the next). A `manage_task` step fails a leg `containment` without a latch. Two consecutive failed `agy models`
reads open `model_catalog_unavailable` with subject `agy-cli` (change log). No env var; `/agy` shows the state.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_AGY_BIN` | `agy` (on PATH) | Every agy call (voice, Gemini legs, the self-test, `agy models`). Absolute path to the `agy` binary. Set it for the daemon, which runs on a restricted PATH. |
| `HOUGE_AGY_MODEL` | *(unset: resolved)* | Voice only (a role's agy leg always passes its own model). Unset (recommended), the voice leg uses the newest Gemini Flash or Hydrogen (the flash tier since agy 1.5.25) at low effort that `agy models` lists (highest version wins; cached 6 h; a model agy then refuses as retired is re-resolved and retried once; a failed listing is remembered 10 min and passes no `--model`, so agy uses its own default and the audit row says `agy-default`). Set it only to force one model; a retired value fails every call (a terminal `result` event with status ERROR and `invalid model selection`, audited `model_missing`). |
| `HOUGE_AGY_ENV_PASSTHROUGH` | — | Every agy call. Extra env var **names** for the agy child, on top of the same minimal allowlist. agy reads its auth from `$HOME`, so this is rarely needed. |
| `HOUGE_AGY_HOME` | *(unset: the OS home)* | Tests only: where agy's home is read; production leaves it unset. |

### Answer-path prompt override

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_ASK_SYSTEM_PROMPT` | composed from `memory/` + `lessons` | Overrides the whole `/ask` system prompt. When unset it is **composed** from identity, answer discipline, the `ask` scope's lessons and guardrails (see [Learning](#learning--conversational-distillation-and-the-lessons-table)). |

## Web read (powers the **research** intent)

Tier-1 web access — a pluggable, keyed provider chain (like the LLM chain). Design and
guardrails: [ADR 0006](../decisions/0006-web-read-capability.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_WEB_PROVIDERS` | `tavily,firecrawl` | Ordered chain with fallback (first `ok` wins; unavailable/error falls through). Known: `tavily`, `firecrawl`. |
| `TAVILY_API_KEY` | — | Tavily key ([tavily.com](https://www.tavily.com) — 1,000 credits/mo, no card). Unset → provider unavailable, chain falls through. |
| `FIRECRAWL_API_KEY` | — | Firecrawl key ([firecrawl.dev](https://www.firecrawl.dev) — 1,000 credits/mo, no card). |
| `HOUGE_WEB_MAX_RESULTS` | `5` | Results per search — bounds synthesis tokens and the global breaker's exposure. |
| `HOUGE_WEB_TIMEOUT_MS` | tavily 20000 / firecrawl 30000 | Per-provider request timeout (ms). |
| `HOUGE_TAVILY_BASE_URL` | `https://api.tavily.com` | Tavily API base. |
| `HOUGE_FIRECRAWL_BASE_URL` | `https://api.firecrawl.dev` | Firecrawl API base. |

In a chat turn the omp planner calls `web_search` itself, as often as the turn's budget allows,
and reads each result as a reader digest (the wall, below). The `web-research` program (`/run`)
keeps the fixed pipeline: search the live web (`web_search`, `external_read`) → 猴哥 synthesizes
an answer treating results as **untrusted data** and **citing source URLs** → a **STORM-style
self-critique pass** re-reads the draft and returns a corrected final answer
([ADR 0006](../decisions/0006-web-read-capability.md) amendment). Its synthesis and critique
prompts come from the composer (below), so the `research` scope's lessons steer both. Telegram link previews are disabled to cut the outbound
exfil leg; the URLs read are recorded in the ledger (`web_search_performed`).
The lookup lane (stage B, [jev-decision-layer.md](jev-decision-layer.md)) is the second caller: one search per lane turn
through the same chain and `HOUGE_WEB_MAX_RESULTS`, its results read by the quarantined reader before any compose, and
at most one `http_fetch` of the top result; each leaves the same `web_search_performed` / `http_fetch_performed` row.

## Direct URL read (`http_fetch`, loop tool — Phase 3.6 step ③)

`http_fetch` fetches ONE public http(s) URL as a bridge tool (like `web_search`, but
armed): GET/HEAD only, redirects never followed — a 3xx reports its
target so the next fetch revalidates from scratch. The SSRF floor is **code-owned and
not configurable**: private/reserved/special-range IPs are always refused
(resolve-and-pin, one DNS resolution per fetch), credentials-in-URL refused, and the
byte cap binds the *decompressed* body. The request asks for `identity`, and any reply whose `content-encoding` names `br` (any value, any case, repeated headers) is refused before a byte is decoded (CVE-2026-111497); the Brotli decoder is not imported there. Accepted Posture-A residuals are documented in
the module docblock (`src/web/http-fetch.ts`); the URLs read are recorded in the ledger
(`http_fetch_performed`).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_HTTPFETCH_ENABLED` | off | Arms the tool (armed-listing, like `HOUGE_SELFWRITE_ENABLED`): disarmed ⇒ unlisted ⇒ unreachable. Accepts 1/true/yes/on. |
| `HOUGE_HTTPFETCH_TIMEOUT_MS` | `15000` | Wall-clock cap per fetch (ms) — bounds the whole body read, not just the connect, so slow-trickle bodies can't stall a turn. |
| `HOUGE_HTTPFETCH_MAX_BYTES` | `1000000` | Byte cap on the **decompressed** body (zip-bomb guard). Cap hit ⇒ the kept prefix ships with `truncated: true`. |
| `HOUGE_HTTPFETCH_DENY` | — | Optional comma-separated host denylist, **punycode form** (WHATWG URL parsing punycodes IDN hosts before matching). Each entry matches the exact host and every subdomain (dot-suffix), e.g. `evil.test` also blocks `a.evil.test`. |

## Secrets firewall (ADR 0015, Phase 1)

When armed, the broker-held secrets (`SECRET_ENV_NAMES`, ten today: `KIMI_API_KEY`, `GEMINI_API_KEY`,
`TAVILY_API_KEY`, `FIRECRAWL_API_KEY`, `HOUGE_TELEGRAM_BOT_TOKEN`, `HOUGE_GMAIL_CLIENT_SECRET`,
`HOUGE_GMAIL_REFRESH_TOKEN`, `HOUGE_PACO_GMAIL_REFRESH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `TYPESAFE_API_KEY`;
ADR 0015's 2026-11-09 amendment) are lifted into an in-process
`SecretBroker` at boot and then **deleted from `process.env`** — the daemon holds no
ambient credential, so a self-written `process.env.KIMI_API_KEY` reads `undefined`. The
broker feeds the provider chain builders (single source of truth: `config.apiKey`, the
`?? process.env` fallback is gone) and the Telegram client, and masks any secret **value**
in outbound chat replies, ledger payloads, and error text. Codex children always get an
explicit allowlisted env regardless of this flag. See
[ADR 0015](../decisions/0015-secrets-firewall.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_SECRETS_FIREWALL_ENABLED` | off | Arms the firewall (lift-into-broker + strip `process.env` + redact egress). Accepts 1/true/yes/on. OFF ⇒ byte-identical to before the firewall existed. |
| `HOUGE_CODEX_ENV_PASSTHROUGH` | — | Optional comma-separated extra env var names the Codex child may inherit, on top of the `PATH/HOME/TERM/LANG/USER` allowlist. |

> **After the omp cutover (2026-10):** `KIMI_API_KEY`, `GEMINI_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`
> have no consumer. The broker still lifts, strips and redacts them if they are present, so remove
> them from `.env`. omp children never receive a broker secret; their env is the allowlist plus
> `HOUGE_OMP_ENV_PASSTHROUGH`, and nothing else: the scoped gateway client token is in no child env either (omp reads it from a 0600 profile file; [ADR 0015 amendment](../decisions/0015-secrets-firewall.md)).

## Dual-LLM privilege separation (ADR 0014)

The **act** half of the lethal trifecta (the secrets firewall above is the **exfil** half). Every
successful result from the four read tools (`web_search`, `http_fetch`, `gmail_read`, `google_api`) is
summarized by the **quarantined reader** (the `reader` model role) into a schema-constrained extraction with
no action field. The planner reads that extraction, never the raw fetched bytes. On a reader failure,
a fixed code-owned text is returned instead of the raw bytes.

Since the omp cutover this is **unconditional** and has no variables. The wall is enforced in the
bridge (`normalizeExternalRead`), and `HOUGE_DUAL_LLM_ENABLED` and `HOUGE_LLM_READER_PROVIDERS` are
gone. Output of the `bash` tool is **exempt** and reaches the planner raw (ADR 0032 D12). See
[ADR 0014](../decisions/0014-dual-llm-privilege-separation.md) and its 2026-09-30 amendment.

## Google identity — `gmail_read` / `google_api` (ADR 0025)

Houge's read surface onto his own Google identity (`wukong.houge@gmail.com`, ADR 0008):
**`gmail_read`** (list / search / get one message, plus deterministic verification code/link
extraction for venue registration) and **`google_api`** (generic GET behind an exact allowlist
registry — one row per granted OAuth scope, 1:1; today `gmail/v1/users/me/*` ↔ `gmail.readonly`).
The OAuth scope is the hard floor: the refresh token carries `gmail.readonly` and nothing else.
Credentials are produced by `scripts/gmail-auth.mjs`; the three secrets below are broker-held
(ADR 0015's "exact five" → seven → ten across the whole broker; Paco's own refresh token is the newest). See [ADR 0025](../decisions/0025-google-api-surface.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_GOOGLE_ENABLED` | off | Arms both tools (armed-listing). Accepts 1/true/yes/on. In `DISARM_FLAGS` — this surface acts under Houge's identity, so `/disarm` covers it. Since the omp cutover this flag alone arms both tools (the reader wall is unconditional). |
| `HOUGE_GMAIL_CLIENT_ID` | — | OAuth client id of the Gmail desktop client. Plain config, not a secret (client ids are public identifiers); read from env at call time. |
| `HOUGE_GMAIL_CLIENT_SECRET` | — | **Secret — broker-held** (ADR 0015): lifted into the secret broker at boot, stripped from `process.env`, redacted from egress. Written by `scripts/gmail-auth.mjs`. |
| `HOUGE_GMAIL_REFRESH_TOKEN` | — | **Secret — broker-held** (ADR 0015), same treatment. The long-lived `gmail.readonly` grant; revoking it in the Google console is the remote kill for this surface. |
| `HOUGE_PACO_GMAIL_REFRESH_TOKEN` | — | **Secret — broker-held** (ADR 0015), same treatment. Paco's own `gmail.readonly` grant (SP2 mail triage); revoking it in the Google console is that account's remote kill. Used while mail is on: the poller mints Paco's access token from it every tick, and so do `account: "paco"` reads. |
| `HOUGE_PACO_GMAIL_ADDRESS` | — | Paco's Gmail address (not a secret). Lower-cased and shape-checked; unset or malformed reads as absent. |
| `HOUGE_MAIL_ENABLED` | off | Env switch for mail triage and `account: "paco"` reads; both this and the stored `/mail on` switch must be on. Accepts 1/true/yes/on. In `DISARM_FLAGS`. |
| `HOUGE_MAIL_POLL_MIN` | 5 | Mail poll interval in minutes; clamped to [2, 60], non-numeric reads as 5. |
| `HOUGE_MAIL_QUIET` | `23-7` | Quiet window `start-end` (hours 0-23); malformed reads as `23-7`. |
| `HOUGE_MAIL_TEXT_DAYS` | 30 | Days mail subject/snippet text is kept before clearing; minimum 1. |
| `HOUGE_MAIL_JUDGE_CHAIN` | the planner chain (Default role: Opus, Kimi), then the Reader role's agy Gemini leg | The mail judge's one-shot chain (spec 2026-11-25 §3.2), comma-separated `provider/model[:effort]`; every provider must be in the omp allow-list. Malformed or out-of-list → ignored with one warning, the default runs. Unset follows the Default role, so `/models` reaches it. Every leg receives mail text, the agy leg included (its excerpt may stay in agy's local summaries under `~/.gemini`; accepted by Paco 2026-11-25); changing providers changes where it goes (Tier C). |

**Arming (changed 2026-10).** The old arming couple (`HOUGE_GOOGLE_ENABLED` **and**
`HOUGE_DUAL_LLM_ENABLED`) is gone. Under omp the reader wall is unconditional for both tools, so
un-quarantined mail bytes still never reach the planner, and `HOUGE_GOOGLE_ENABLED` alone decides
whether the tools appear in the turn's manifest.

**Mail triage — Paco's Gmail (SP2 slice 1; spec `2026-11-09-sp2-mail-triage-design.md`; ADR 0025 §9, ADR 0034 rule 2.6).**
A second identity, Paco's own account, read-only. `houge mail auth` (Paco runs it; `scripts/gmail-auth.mjs --account paco`)
takes the client id and secret above from `.env`, refuses any signed-in account other than `HOUGE_PACO_GMAIL_ADDRESS`, writes
exactly one `HOUGE_PACO_GMAIL_REFRESH_TOKEN=` line and never prints the token; restart the daemon to load it. The poller
(`src/mail/poller.ts`) runs only while `HOUGE_MAIL_ENABLED` **and** the stored `/mail on` switch are both on, a token is
present and the daemon is neither killed nor parked: every `HOUGE_MAIL_POLL_MIN` minutes, single-flight, a 90 s tick
deadline, at most 3 `messages.get` in flight, `format=metadata` for the envelope, plus one best-effort `format=full` read per judged mail whose first 2,000 characters go to the judge and are never stored (never an attachment), ids from `history.list`
behind a stored cursor that advances only when every id of the range is stored (a partial history read resumes from the
last record). Each new mail is triaged by `mail.triage`: code floors first (Houge's own address, already read, Paco's `never`/`always` sender rules, the first-run backfill), otherwise the mail is stored at once in `/inbox` as `judge_pending` and the mail judge (`src/mail/judge-seat.ts`, seat `mail_judge`, `HOUGE_MAIL_JUDGE_CHAIN`, one tool-less one-shot per mail) reads Paco's active memory facts (core first), his last 20 taps (address and tap only) and the redacted mail with its body excerpt, and answers `{notify, reason}`. A notify is one card (`mail_card`: `📧 <sender> · <reason>`, an Open link and a Not needed tap; silent in the `HOUGE_MAIL_QUIET` window and for a thread follow-up; more than 6 cards in 60 min fold into one hourly card), anything else waits in `/inbox`. A sender rule Paco taps while the judge's call runs still wins (re-read when the answer is written). A retried item about to be carded is first re-checked in Gmail (R7: one metadata fetch); a mail Paco has read meanwhile is listed (`judge_skip`, "already read") instead of carded. A failed judge never cards and never files a mail away: the item stays listed as not checked and is retried each tick (up to 10 due items; 5, 10, 20, 40, 60 min, then hourly), and becomes `judge_failed` after 24 h. Any failed attempt counts (the chain, the prompt build or the write); a call cut by the daemon's stop does not.
`/mail on` refuses unless `HOUGE_PACO_GMAIL_ADDRESS` holds a valid address, and clears a paused auth error; `/mail off`
stops the poller, invalidates Paco's cached access token and makes `account: "paco"` reads refuse at `turn.preflight`
with `Paco's mail is off (/mail on to allow)`; `/mail status` shows the switches, the last successful poll, the last 24 h
in counts (items, pings), folded this hour, unseen in `/inbox`, and the judge's backlog (`judge: N waiting · M not checked (24h)`). Gmail errors: a 401 or
`invalid_grant` pauses the poller (cursor kept, no retry until `/mail on` or a restart — a daemon boot with the env switch on clears the stored pause once; while paused, no `mail_poll_failing` is added) and opens one `mail_auth_lost`
page (in the daily reminder); a 403 is a Gmail rate limit, treated as temporary like a 5xx — backoff 1, 2, 4 … 30 min;
no successful poll for 2 h while on opens `mail_poll_failing` (poller and sweep share one `mailStale` predicate); a failing judge pages `mail_judge_failing` (a judge outage — mail on, at least one failed judge attempt and no success in the last 60 min, and some mail pending over 60 min; the poller and the sweep share one predicate; once per fault — the incident names its oldest pending item and does not reopen for that same item within 24 h of the last one resolving; the next successful judge resolves it; daemon downtime, a stop mid-call and `/mail off` never page). Retention, two clocks (`src/mail/retention.ts`): a mail
item's text (redacted sender name, subject, snippet, the judge's reason line) and its `mail_card` outbox copy are cleared `HOUGE_MAIL_TEXT_DAYS`
after the mail's `received_at`; an `/inbox` reply row (key prefix `mail:inbox:`) is stripped `HOUGE_MAIL_TEXT_DAYS` after
the reply's own `created_at`, so a subject shown in `/inbox` on day 29 persists in that reply row until the reply itself
is 30 days old. `houge mail purge --yes` does all of the sweep now, for every item, and clears the known-sender cache. Logs, `/status`,
decision rows and the live gate (`scripts/live-gate-mail-judge.mjs`) carry ids, counts and codes only.

## Deterministic timezone tool (`to_local_time`, loop tool)

A trusted, zero-dep loop tool that fixes the recurring cross-dateline date errors (the World Cup
`明天有哪几场` bug): Houge anchors "today/tomorrow" in his local timezone but reads fixture times in
the source/venue timezone and never converts. The tool takes a **batch** of `{when, tz}` items and
returns each stamped with its local datetime **and a `today`/`tomorrow`/`in N days` label computed in
CODE (`Intl`, no LLM arithmetic)** — one round-trip, not per-item ping-pong. The model's only job is
to extract `(when, source-tz)` (sources state it, e.g. "noon ET"); the harness does the math. It is a
pure-compute tool: no I/O, no untrusted bytes (so Dual-LLM never quarantines it), no secrets.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_TIME_TOOL_ENABLED` | off | Arms the tool (armed-listing). Accepts 1/true/yes/on. OFF ⇒ unlisted ⇒ loop behavior unchanged. |
| `HOUGE_TZ_EVIDENCE_ENABLED` | off | Enforces source-stated timezone evidence per item (`zone_evidence` checked against the turn's prior digests). Accepts 1/true/yes/on. **The omp path has no `zone_evidence` input yet:** the `to_local_time` declaration (`src/omp/tools/to_local_time.json`) does not carry the field, so arming this under omp would refuse every converted row. Leave it off. |
| `HOUGE_TIMEZONE` | runtime tz | Override Houge's local timezone (IANA name, e.g. `Australia/Sydney`). Unset ⇒ the daemon's runtime timezone. Resolves "today/tomorrow" for the converter. |

## Short-term conversation memory (`chat_turns`)

A per-chat rolling thread of recent turns gives follow-ups context, so a reaction like
"too long" needs no reply-pointer and the chat feels like a conversation, not a vending
machine ([ADR 0010](../decisions/0010-natural-language-intent-layer.md) §4). Turns are
stored in the `chat_turns` table; three env vars bound how much of that thread is shared
and fed into a prompt. **Full turn text is always stored** — the char cap below applies
only when feeding a prompt.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_CHAT_CONTEXT_WINDOW_MINUTES` | `60` | How far back a follow-up still shares a thread. A message arriving after this gap starts a fresh thread (no prior context). |
| `HOUGE_CHAT_CONTEXT_TURNS` | `8` | Max recent turns fed into a prompt. Bounds the short-thread context tokens added per message. |
| `HOUGE_CHAT_CONTEXT_TURN_CHARS` | `500` | Per-turn char cap applied **only when feeding a prompt** (the stored turn keeps its full text). Truncates a long prior turn so the thread stays cheap. |

## Learning — conversational distillation and the `lessons` table

Every LLM-touching surface (the **answer** path, the research synthesis + critique, the
feedback distiller) builds its system prompt from one place — the **composer**
(`src/prompt/composer.ts`): Core Identity (`memory/core/houge.md`, loaded not duplicated) +
a per-surface discipline + the relevant **scope's lessons** (active rows composed at read
time) + guardrails.
Design: [ADR 0009](../decisions/0009-architecture-coherence.md); interaction model:
[ADR 0010](../decisions/0010-natural-language-intent-layer.md); learning loop:
[ADR 0007](../decisions/0007-learning-loop.md); reconcile/supersede + eval metadata:
[ADR 0012](../decisions/0012-self-evolution-spine-closed-loop.md) (spine Slice A, ⓪·3).

**Learning is conversational, not a command.** When the user reacts to a prior answer,
Houge **always re-answers** honoring the feedback, and **only when the feedback generalizes
into a clear, reusable preference** it **silently distills** it into a lesson — no toast, no
approval prompt. The distiller treats the *user's* feedback as the instruction and the prior
answer as reference only, so the untrusted-data wall holds: Houge never adopts an instruction
embedded in answer content as a lesson. This supersedes ADR 0007's `/teach` + per-lesson
approval gate **for user-sourced lessons** — trading the upfront gate for a high-precision
threshold plus inspect-and-undo. A correction that implies a "don't" also carries an
**`AVOID` line**, rendered under the lesson in the prompt.

**Reconcile-on-write, never append (⓪·3 S1).** Each durable lesson is **one row** in the
SQLite `lessons` table (the old one-block-per-scope `lesson_blocks` store was migrated —
its bullets split into rows — and is kept only as a frozen archive). Before a new lesson is
written, one cheap-chain compare against the scope's active lessons decides
**ADD / SUPERSEDE / UPDATE / DROP**: a changed preference *supersedes* its predecessor via
bidirectional pointers (never deleted — the chain is the memory rollback), a supplement is
merged, a duplicate is dropped. Rows carry eval metadata (`applied_count`,
`corrected_count`, `reuse_value`, `rating_history`, `last_used`) that the spine's S2 signal
path feeds; the composer renders active rows most-valuable-first, char-capped (~1200) like
the old block. The old over-cap LLM consolidation rewrite is gone — dedupe happens at write
time, and overflow past the row cap prunes the lowest `reuse_value` rows (reversibly).

| Env var | Default | Purpose |
|---------|---------|---------|
| `HOUGE_LESSON_CAP_PER_SCOPE` | `20` | Max **active** lesson rows per scope. Writing past the cap prunes the lowest-`reuse_value` rows (a reversible status flip, never a delete; the just-written row is always spared). Also caps how many rows the composer even considers when rendering. |

**Lesson consolidation — the daily preserve-all merge tick (spec 2026-07-23).** Reconcile-on-write
dedupes at *write* time, but the backlog still accumulates near-duplicates across many sessions
(e.g. several "be concise" variants). A daily tick (`src/capabilities/lesson-consolidate.ts`, wired
into the daemon signal path right after the episodic-facts consolidation) clusters semantically
near-duplicate ACTIVE lessons **within a scope** and merges each cluster into ONE **preserve-all**
lesson — every distinct directive (and every `AVOID` clause) kept. It is **ADD-then-supersede-all**
like episodic-facts (a new merged row is added; the members are marked superseded, never deleted —
fully reversible; `lessonsSupersededBy(id)` enumerates the members). Bounded (≤1 LLM call/scope,
≤5 clusters/tick, ≤4 members/cluster), scope-isolated, and guarded by two floors: a gross-collapse
floor (reject a merge shorter than its longest member) and an avoid-drop floor (reject a merge that
drops any member's `AVOID`). Preview merges without writing via `houge lessons-consolidate --dry-run`
(shows each member text → the proposed merge, and `⚠ REJECTED` for floor-blocked clusters) — the
**pre-arm eyeball is the real preserve-all net**, so run it before arming.

| Env var | Default | Purpose |
|---------|---------|---------|
| `HOUGE_LESSON_CONSOLIDATE_ENABLED` | off | Arms the daily consolidation tick. Accepts 1/true/yes/on. In `DISARM_FLAGS` — it rewrites Houge's own behavioral guidance, so `/disarm` halts it. Off = no tick, no writes. Memory A1: keep it off; an over-cap merge (text over 240, AVOID over 120) is rejected, and the old "not shorter than the longest member" floor is gone. Merging is same-theme only. |
| `HOUGE_LESSON_CONSOLIDATE_INTERVAL_HOURS` | `24` | Min hours between consolidation ticks (END-stamped latch). |
| `HOUGE_LESSON_CHAR_CAP` | `4000` | Char cap on the omp planner's lesson section (every active `ask` + `research` lesson, theme then id). A lesson that does not fit is skipped and the next is tried; each skip is a `lesson_dropped` ledger row and incident, and the skipped lesson's `last_used` is refreshed (seen, not credited) so decay cannot delete it. Non-positive or garbage gives the default. Write-side caps are code constants: text 240 (`LESSON_MAX_CHARS`), AVOID 120 (`LESSON_AVOID_MAX_CHARS`); an over-cap write is refused (`lesson_write_capped`), except an UPDATE whose merge outgrew the cap while the new rule fits: one shortening retry, then the new rule is saved alone (`lesson_update_overflow`). Lesson text is flattened to one line at write and render. |
| `HOUGE_LESSON_SESSION_RESET` | on | Operator escape hatch. A change in the active lesson set (id, text, avoid, theme) starts a fresh omp session at the next spawn (`new_session`), seeded with Paco's own messages from his last 3 Telegram runs within 48 h. The reset commits at the first dispatched prompt. `0`/`false`/`no`/`off` = respawn and resume the old transcript, as before A1. After 3 consecutive reset failures for one fingerprint the supervisor serves the resumed session anyway and keeps `planner_session_reset_failed` open (ledger `planner_session_reset_degraded`); set this to `off` to stop the retries. |

Lesson lifecycle and the clarify cap:

| Env var | Default | Purpose |
|---------|---------|---------|
| `HOUGE_LESSON_DECAY_DAYS` | `14` | Days without use before an active lesson starts to decay in the daily tick. Non-positive or non-integer → default. |
| `HOUGE_LESSON_PRUNE_THRESHOLD` | `0.2` | `reuse_value` below which a decayed lesson is pruned (reversibly). The wiki decay tick uses the same line. |
| `HOUGE_LESSON_REPEAT_DAYS` | `7` | A repeat supersede of the same lesson inside this window marks the memory layer ineffective (escalates). |
| `HOUGE_MAX_CONSECUTIVE_CLARIFY` | `1` | Consecutive clarifying replies allowed. At the cap the next turn's prompt carries a code-owned line telling the planner not to ask again (read from `chat_turns.intent`). `0` = never clarify; negative or garbage → default. |

Inspect and undo with the slash-only control commands `/lessons` (shows each row's id,
reuse/applied counters, AVOID, and `supersedes #n` lineage) and `/forget <scope|id>` (see the
[command reference](#telegram-command-reference)). `memory/core/houge.md` is committed (his
spine); the `lessons` table is local runtime state. The only prompt knob is
`HOUGE_ASK_SYSTEM_PROMPT` (in [Answer-path prompt override](#answer-path-prompt-override)
table) — an escape hatch to override the composed **answer**-path prompt wholesale.

## Self-evolution (Phase 1) — code self-diagnose

Houge can read his **own source** to diagnose a bug. The planner's `self_diagnose` tool runs a
**read-only Codex consult in a fresh git worktree** of committed `HEAD`, then relays the root
cause in his voice. The worktree holds only *tracked* files, so gitignored secrets are absent
by construction and the daemon's tree is untouched; the consult is `external_read` (no
`/approve` gate), `codex exec --sandbox read-only` is the inner wall, and no
`--dangerously-bypass-*` flag is ever passed. `coding_agent_cli` is reachable only from the
`self-diagnose` contract — every normal turn keeps it forbidden. Read-only diagnosis only —
Houge never edits a file in this phase. Design: [ADR 0011](../decisions/0011-self-evolution-architecture.md);
spec: [Phase 1 spec](../superpowers/specs/2026-06-20-phase1-code-self-diagnose.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_CODEX_ENABLED` | `off` | Master switch for the read-only Codex consult. When not truthy (`1`/`true`/`yes`/`on`), `self_diagnose` is unarmed: a call is refused `not_armed` and the planner answers without it — so the feature ships dark and is opt-in. |
| `HOUGE_CODEX_MODEL` | unset → codex's own configured model | Model override passed to `codex exec -m <model>`. Unset → Codex uses its own default. |
| `HOUGE_CODEX_TIMEOUT_MS` | `240000` | Wall-clock timeout (ms) for one Codex consult — Codex is slow (minutes). The CapabilityRunner's enforced cap is **derived** as this value + 15000 buffer, so a legitimately-long consult is not killed early. |
| `HOUGE_CODEX_BIN` | `codex` | The Codex CLI binary name/path. A missing binary maps to a clean error (the consult fails, the run reports it) rather than crashing. |

## Self-evolution (Phase 2a) — skills in the grow zone

A **skill** is a reusable *procedure* for a class of task ("how Houge does X well") — distinct
from a *lesson* (a one-line preference) and from *code*. Skills are prose items in the **grow zone**
([ADR 0035](../decisions/0035-grow-zone-verification.md); [spec](../superpowers/specs/2026-11-10-grow-zone-verification-design.md)):
Houge's own local git repository, `skills/<name>/SKILL.md` per item, never pushed. They are **ambient —
never invoked by name**: the system prompt carries an **index** (one line per live item, `name —
description`, alphabetical, at most 40 lines and 4,000 characters), and the planner reads a body with
`grow_read` when it judges the skill relevant. A skill is prose that executes no logic.

The planner writes through one door, `grow_submit({ name, description, example, body, anchors? })`, and
only the daemon commits to the repository. A submit runs the formal checks in milliseconds (field rules,
a secret scan, no long code block, no near-copy of a live item). A new item, a large change, a change to
an item that was ever undone and any change to an item marked "from outside content" is `STAGED` and
**reviewed after the turn by the `grow_review` seat** (a different model family from the author's;
[Model roles](#model-roles)) before it goes live; a small update (at most 20 changed lines and 25% of the body's lines, 800 changed characters and 25% of the
body's characters) to a clean live item that was never undone, submitted from a clean turn, goes live at once; a submit from an
`untrusted` turn is always staged and marks the item "from outside content" (the mark outlives a failed review; such an
item is listed in the index by name only, `(from outside content; grow_read it to see it)`, until Paco trusts it), and is refused
(`pending`) while any version of that name is waiting. The door refuses hidden characters by Unicode class, so zero-width
joiners and variation selectors are refused and **emoji sequences are not allowed**. Caps count accepted submits only:
20 per rolling 24 hours, and 5 more for untrusted turns that do not use up the 20; `/status` shows a line when one is hit.
Only the daemon's worker writes: any other process answers `not_the_daemon`. Every live write is a commit; there is
no trust tap (after a Jev-rung send-back `grow_submit` asks like every side effect, ADR 0034 2b-R7).
`grow_submit` is refused in a `hostile` conversation (`turn_hostile`), and a schedule-born run cannot call
it. Reading an item marked "from outside content" raises the turn to `untrusted`
(turn trust, [Decision ladder](#decision-ladder-adr-0034)). Paco's controls are `/grow`, `/grow undo <name> [reason]` and `/grow trust <name>`
(and `houge grow list | show | check | log | undo | trust | adopt`); `/changes` has one line per publish
and per undo. A recurring kind of request, or an accepted skill proposal, gives the planner a hint
(`grow: a task of kind <category> keeps recurring; consider grow_submit`), at most three recurrence hints
per rolling 24 hours (see [Decision ladder](#decision-ladder-adr-0034)). The composer injects the index
only, never a body (ADR 0032 4.2). The operator guide (lifecycle, commands, `/status` lines, troubleshooting) is
[grow-zone.md](grow-zone.md).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_SKILLS_ENABLED` | `on` | Kill switch for Houge's own procedures: off removes the grow index from the prompt and both grow tools. Default on. In `DISARM_FLAGS`. |
| `HOUGE_GROW_ENABLED` | `on` | Switch for writes to the grow zone (ADR 0035). Only `0`/`false`/`no`/`off` disable it: `grow_submit` then answers `grow_disabled` and the index drops its sentence about writing; the index and `grow_read` keep working. In `DISARM_FLAGS`. |
| `HOUGE_GROW_DIR` | `~/Library/Application Support/houge/grow` | The grow zone: Houge's own local git repository of skills, outside the code checkout and never pushed. The zone is created only in an absent or empty directory. An override is judged as the canonical path it reaches (symlinks, also dangling ones, and a `/System/Volumes/Data` prefix are resolved) and is ignored, and the default used, when it is not absolute, is fewer than three path segments deep, is the home directory or an ancestor of it, overlaps the code checkout or the data directory in either direction (compared case-insensitively), or is `~/.omp` or inside it. Write-denied to every sandboxed child. |

The zone is backed up beside the DB snapshots (`<snapshot>.grow.bundle`); the grow root and the backup
folder are read- and write-denied to every sandboxed child.

## Self-evolution (Phase 3) — code self-write

Houge can write a **diff to his own source** to fix a bug. When the planner decides the fix belongs in
code (*"fix it so you stop asking which 猴哥"*) it calls `self_write_propose`, which runs `runSelfWrite`
in the background and ends the turn: Houge frames the task,
has **Codex write a diff in a fresh git worktree** under `<data>/selfwrite` (`codex exec --sandbox workspace-write`), then runs
it **autonomously** through three checkers — (1) a deterministic **protected-path check** (HARD DENY on
any gate/identity/dep/existing-test path; **not** overridable by `/approve`; the writer's task lists every
locked path, rendered from the guard's own `PROTECTED_DIRS` / `PROTECTED_FILES`; a diff that touches a locked path gets
**one guided retry** told which paths are locked, and only a second locked hit, or the writer leaving
`HOUGE_NEEDS_LOCKED.md` with its reason, read and deleted before the guard so it never lands, ends in a
"yours to make" notification to Paco), (2) the **test gate**
(typecheck + test + build in the worktree), (3) an **independent reviewer** (model diversity:
the writer is Codex, the checker is an omp seat on the `reviewer` model role or a separate Codex session) — with a **refine loop ≤3**. Only if all pass does Houge
**publish the diff as a branch** (`houge/selfwrite/<run-id>`) and **notify Paco**. The daemon **never
hot-swaps**: Paco merges + reloads at his leisure (the [ADR 0011](../decisions/0011-self-evolution-architecture.md)
§5 one constant). **Off by default.** Design: [ADR 0011](../decisions/0011-self-evolution-architecture.md)
§7 + [its 2026-06-25 amendment](../decisions/0011-self-evolution-architecture.md#amendment-2026-06-25-self-write-is-autonomous-to-branch-checkpoint--merge-not-approve);
spec: [Phase 3 spec](../superpowers/specs/2026-06-25-phase3-code-self-write.md). The write adapter
**reuses the `HOUGE_CODEX_*` variables** (above, in [Phase 1](#self-evolution-phase-1--code-self-diagnose)):
`HOUGE_CODEX_MODEL`, `HOUGE_CODEX_TIMEOUT_MS`, `HOUGE_CODEX_BIN`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_SELFWRITE_ENABLED` | `false` | Master switch for the **entire** code-self-write surface. Off until Paco flips it. When not truthy, `self_write_propose` is unarmed (a call is refused `not_armed`; `self_diagnose` stays available if Codex is on) — so the feature ships dark and is opt-in. |
| `HOUGE_SELFWRITE_REVIEWER` | `omp` | Which agent runs **checker 3** (the independent reviewer). `omp` (**default**) is a one-shot on the `reviewer` model role, which is model-diverse from the Codex writer. `codex` is an independent Codex session with a fresh session and the adversarial prompt. Any other value, including a stale `kimi` or `claude`, falls back to `omp`. writer≠checker holds either way; a gpt-family reviewer string logs a warning. |
| `HOUGE_TESTGATE_TIMEOUT_MS` | `300000` | Wall-clock timeout (ms) for the whole **test gate** (typecheck + test + build) run in the worktree. A gate that exceeds it is treated as red (no publish), not a crash. |

> **Stale-row cleanup (2026-07-27):** the former `claude` reviewer option, its
> `HOUGE_CLAUDE_TIMEOUT_MS`, and the self-write `HOUGE_CLAUDE_BIN` row documented a Claude
> reviewer/writer that no longer exists in code (`ReviewerKind = "codex" | "kimi"`,
> `WriterKind = "codex"`). `HOUGE_CLAUDE_BIN` kept one consumer, the ADR 0027 panel chair, until
> the omp cutover removed it too (see [Removed 2026-10](#removed-2026-10-omp-cutover)).

#### Phase 3.5 — kimi reviewer backend (removed 2026-10)

The `kimi-cli` reviewer backend and its `HOUGE_KIMI_CLI_*` variables were removed with the omp cutover.
Its seat is now the `reviewer` model role, a tool-less omp one-shot (see
[Removed 2026-10](#removed-2026-10-omp-cutover)).

### Phase 3.1 — swappable writer + per-role models

Phase 3.1 makes the **writer** swappable too (it was hardcoded to Codex), so the heavy-token role
can sit on whichever subscription is largest. The writer is the token-heavy role (measured: Codex
writer ~200K–1.2M tokens/run, mostly cached input from agentic file-reading; Claude reviewer ~25K
in + ~1.2K out). Paco's case → `WRITER=claude` + `REVIEWER=codex` (Claude Max 5x writer + Codex Plus
reviewer); the proven default is the reverse. The deterministic protected-path guard checks the
**diff**, not who wrote it, so swapping the writer cannot widen what may land.

**Model diversity** (writer ≠ reviewer provider) is recommended and is the default. Setting both
roles to the **same provider** logs a soft warning — it is **not blocked**.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_SELFWRITE_WRITER` | `codex` | Which agent **writes the diff** (the heavy-token role). `codex` is the only backend: `codex exec --sandbox workspace-write --json`, so token usage is captured. Any other value, including a stale `claude`, falls back to `codex`. |

> The Claude writer/reviewer rows (`HOUGE_CLAUDE_WRITER_MODEL`, `HOUGE_CLAUDE_MODEL`,
> `HOUGE_CLAUDE_REVIEWER_MODEL`, `HOUGE_CLAUDE_TIMEOUT_MS`) documented backends the code stopped
> reading before the omp cutover. They were removed from this page on 2026-10.

### LLM telemetry — the `llm_attempt` ledger event (slice 2, 2026-09-07)

Every LLM **leg attempt** in Houge — success, error, or unavailable; run-scoped or run-less —
lands in the ledger as one **`llm_attempt`** event. Not by remembering a hook: the adapter factory
(`oneShotAdapter` / `spawnOneShot`), the planner supervisor and the voice leg take a **required** `LlmAuditSink`
(`src/llm/audit.ts`), built by `RunStore.llmAuditSink(scope)`; `answerWithChain` records every leg
it tries, and `tests/llm/audit-coverage.test.ts` scans `src/` so no construction site can omit it.
This replaced the Phase 3.1 opt-in `onUsage` hook and its `llm_call` event, which recorded only
successes and only where someone had passed the hook — whole call paths (every daemon tick, both
panel judges, the self-write reviewer's fallback legs) recorded nothing (defect D4, spec
2026-09-04). Historical `llm_call` rows are never rewritten; the readers union them.

Scopes: a run (`run_id`) or a run-less correlation — `tick:episodic_distill`,
`tick:episodic_consolidate`, `tick:lesson_consolidate`, `tick:idea_radar`, `tick:idea_panel`,
`cli:lessons-consolidate`, `cli:radar`, `cli:radar-panel`,
`rating:attribution`, `grow_review:<staged id>:<attempt>:<time>` (a grow review claim). Run-less rows read back with `run_id`
absent, not null. Payload fields:

| Field | Required | Notes |
|-------|----------|-------|
| `provider` | yes | The leg. Since 2026-10: an omp provider (`anthropic`, `kimi-code`, `openai-codex`; `google-antigravity` until 2026-11-18), `agy-cli` (voice and the Gemini legs), `codex`, or `jev`. Older rows also carry `pi`, `kimi-api`, `gemini-api`, `kimi-cli` and `claude`. |
| `role` | yes | The call's purpose, set by the scoped sink (the chain does not know it): `answer` \| `compose` \| `classify` \| `frame` \| `reader` \| `writer` \| `reviewer` \| `grow_review` \| `distill` \| `consolidate` \| `extract` \| `judge` \| `chair` \| `verify` \| `attribution`. |
| `outcome` | yes | `ok` \| `error` \| `unavailable`. *Unavailable* = the provider was not constructively callable (binary absent, not authenticated, model retired, key unset); timeout, non-zero exit, over-cap and parse failures are `error`. Both fall through the chain identically. |
| `model` | on `ok` | The model that answered (`unknown` + a warning if a provider ever omits it). |
| `latency_ms` | optional | Wall-clock for this leg. |
| `attempt_group` · `leg_index` | optional | One 12-hex id per chain invocation and the leg's 0-based position, so "the head failed, then the second candidate served" is reconstructable, not inferred from timestamps. |
| `input_tokens` · `output_tokens` · `cached_input_tokens` | on `ok` | `output_tokens` is the total billable output for every engine: Codex reports `reasoning_output_tokens` disjointly and it is added; agy nests thinking inside `output_tokens` (measured `total == input + output`) and it is never re-added; omp rows take omp's own usage figures. (The deleted OpenAI-compat legs derived `max(completion, total − prompt)` on older rows.) |
| `thinking_tokens` | optional | Informational — already inside `output_tokens`, never priced, never summed. Reported by agy and Codex. |
| `cost_usd` | metered only | Priced **in the sink** (`computeCostUsd`, the one seam every path shares) for metered providers only. No metered leg exists since the omp cutover, so OAuth rows carry none; the live gate fails on any `cost_usd > 0` from an OAuth provider. |
| `error_kind` | on failure | Bounded: `auth` \| `model_missing` \| `timeout` \| `spawn` \| `transport` \| `parse` \| `quota` \| `model_refusal` \| `aborted` \| `containment` (agy: a forbidden stream step or agy's refusal of one) \| `other`. It is classified per leg from our own provider strings or omp's error frames, never from the joined aggregate or vendor prose. |
| `family` | omp and agy rows | `claude` \| `gemini` \| `gpt` \| `kimi` \| `other`, taken from the model id (the D10 family resolver). |
| `family_collapse` | optional | `true` on a reader call that ran on the planner's family (D10); a `wall_collapse` event is written beside it. |
| `request_key` | omp rows | `<correlation_id>:<n>`, one per model request. A unique index makes a repeat a no-op. |
| `credential_id` · `ttft_ms` | optional | omp: which stored OAuth credential served the request, and time to first token. |

**Counts/metadata ONLY — by construction and by test.** The prompt, diff, and response bodies never
reach the sink; `tests/run/llm-audit-sink.test.ts` pins the payload's key set and asserts no body
field can appear. Recording is best-effort: a sink failure logs a warning and never fails an answer.
A provider that *throws* is recorded as an error and falls through like any other failure.

Since the omp cutover the panel judges and chair are omp one-shots and record through
`spawnOneShot` like every other seat. The seats outside omp record at their spawn site: the
self-write writer (codex) and each **reviewer leg** — the reviewer's internal retry/fallback chain
records every leg it tries, so a dead configured reviewer cannot hide behind a fallback that passed.
(Before the cutover the codex judge and the claude-CLI chair recorded here too.)

`houge usage` / `/usage` (`usageByModel`) and the metered ceiling (`meteredSpendUsd`) read
`llm_attempt` rows with `outcome = 'ok'` unioned with the pre-cutover `llm_call` history (whose
`gemini-api` output figures undercount ~5×, ADR 0019 amendment). Both predicates are indexed
(`ledger_events_type_time_idx`; the monthly window is a sargable range, not `strftime`).

In addition, the **`self_write_published`** event carries an optional compact **`usage_summary`**
(writer + reviewer token totals for the published run — counts/metadata only, same no-bodies rule),
so a published branch's per-role cost is visible without scanning the individual attempt events.

Live gate: `node scripts/live-gate-omp.mjs`. Its silent-degradation checks fail on a missing
`llm_attempt`, on equal planner and reader families without a `wall_collapse`, and on `cost_usd > 0`
from an OAuth provider. Run-less proof after a daemon restart: rows under `tick:*` correlations.

### Phase 3.3 — interactive Telegram merge controls

The published-fix notification carries an inline keyboard — **[View diff] · [Merge & reload] ·
[Discard]** (`callback_data` = `selfwrite:<action>:<run-id>`) — so the §5 merge checkpoint moves from a
terminal `git merge` to an **authenticated Telegram tap**. The human gate is **preserved**: the daemon
merges + reloads self-authored code **only on Paco's tap**, never on its own. **Callbacks are
allowlist-authed** — the callback's `from` user is checked against the same allowlist as messages, so
**only Paco's taps act** (a non-allowed tap is rejected); the buttons are cleared after a tap and the
actions are idempotent, so a branch can't be double-merged. Design: [ADR 0011](../decisions/0011-self-evolution-architecture.md)
§5 + [its Amendment 2](../decisions/0011-self-evolution-architecture.md#amendment-2-2026-06-25-the-mergereload-checkpoint-moves-to-telegram-still-human-gated);
spec: [Phase 3 spec](../superpowers/specs/2026-06-25-phase3-code-self-write.md#phase-33--interactive-telegram-merge-controls--5-amendment).

The buttons (handled by `src/telegram/self-write-action-handler.ts` over the merge actions in
`src/capabilities/self-write-merge.ts`):

- **[View diff]** — read-only `git diff main...<branch>` (bounded; buttons left in place, repeatable).
- **[Merge & reload]** — capture the pre-merge ref → `git merge` → `npm run build` → **re-run the
  test-gate on merged `main`** → green: durable "merged, reloading…" notice, optional push, then a
  detached `launchctl kickstart` self-restart onto the new `dist/`. **POST-MERGE-VERIFY safeguard:** a
  red build or test-gate triggers an auto-revert (`git reset --hard` to the pre-merge ref) with **no
  restart and no push** — the daemon keeps running the old code, nothing landed.
- **[Discard]** — `git branch -D <branch>` (idempotent: an already-gone branch is a no-op).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_SELFWRITE_PUSH` | `false` | When truthy (`1`/`true`/`yes`/`on`), a **green** [Merge & reload] also runs `git push origin <branch>` (the merged `main`) after the merge+build+test-gate pass, before the self-restart. Default off — the merge lands locally only; a red post-merge gate never pushes. |
| `HOUGE_DAEMON_LABEL` | `com.houge.daemon` | The launchd label the self-restart kickstarts (`launchctl kickstart -k gui/$uid/<label>`). Set this only if the daemon is installed under a non-default label. |

## Telegram command reference

Natural language first: just type, and the chat's omp planner decides what to do — there are
no `/ask`, `/research`, or `/teach` commands. Slash commands survive only for the
control/safety plane (idempotent, no run, no budget unless noted), and `/approve` · `/deny`
are **unforgeable** — never inferred from prose. They are handled by the poll loop even while
a turn runs (detached turns).

| Command | Plane | Purpose |
|---------|-------|---------|
| `/status` | control | Per-cap breaker headroom, run counts by state, last error, plus the 24 h decision counts per entry, the `turn.settle` health line, per-entry Jev skips, a carried trust level (until `/fresh`), the count of background notices paged and logged, the self-check line, and grow-zone lines when something needs a look (writing paused, reviews pending over a day, orphans, live skills shown by name only, a reached submit cap). |
| `/status decisions` | control | The last 10 decision rows. |
| `/changes` (same as `/status changes`) | control | The change log of the last 30 days in plain words: at most 20 rows, repeats collapsed to `×N`, capped at 3,900 characters. See [Notification routing](#notification-routing-adr-0031). |
| `/models` · `/models set <role> <pattern>` · `/models reset <role>` | control | Which model each role resolves to, and the override (details under [Model roles](#model-roles)). |
| `/agy` · `/agy clear` | control | `/agy`: whether the agy legs are latched off and by which incident and subject, an open `agy_unavailable`, and the newest self-test row. `/agy clear` runs the self-test (three short agy calls) and lifts only the latches open when it started, and only on a pass; a latch that fired during the check is named and stays. Details under [agy-cli](#agy-cli--voice-and-the-gemini-legs). |
| `/fresh` | control | A new planner conversation at the next message; clears a carried trust level (details under [Model roles](#model-roles)). |
| `/run <program> <goal>` | control | Escape hatch to launch a named program directly (consumes budget). |
| `/approve <id>` · `/deny <id>` | safety | Resolve a pending approval: a run-level gate or an in-turn tool approval (floor B, ADR 0032). Unforgeable — slash-only, never inferred. |
| `/approvals` | safety | List the answerable pending approvals (run-level and in-turn tool approvals alike), each with the command to answer it. |
| `/usage` | control | Token use per provider and model from the ledger; omp rows show "sub", never dollars. |
| `/help` | control | The command list; an unknown `/command` returns it instead of starting a turn. |
| `/lessons [scope]` | control | View the active lesson rows: each with its id, reuse/applied counters, `AVOID` line, and `supersedes #n` lineage. No scope → lists all scopes. |
| `/forget <scope\|id>` | control | Prune that scope's lessons, or one lesson by numeric id (a reversible status flip — rows are never deleted) and ack. A lesson an improvement proposal saved has its whole change undone (what its save pruned at the cap comes back) and the proposal reverted; `/forget <scope>` undoes each such lesson newest first, then prunes the scope empty. |
| `/memories [query]` | control | Up to 10 of this chat's ACTIVE episodic facts as `#id · text · date`: the matches for the query (keyword and substring search), or with no query the 10 most-applied. Read-only. |
| `/forget_memory <id>` | control | (Alias `/forget-memory`.) Retire one active fact of this chat (a reversible status flip, recorded in `memory_changes`) and reply with the card's **Undo** button. Allowlist only; an unknown, retired or other chat's id gets a refusal reply. A fact an improvement proposal saved in this chat has its whole change undone instead (what its save pruned comes back), the proposal is reverted, and the reply is plain text with no Undo button. |
| `/grow` | control | Lists the skills Houge wrote for himself (origin · uses · description as plain text), reviews waiting, recent failures, and repository skills he does not know. The list includes the exemplar and shows descriptions in a defanged code span. `/skills` (any arguments) stays one release as an alias of the `/grow` list. `/grow undo <name> [reason]` records a request the daemon's request job runs each poll and confirms; `/grow trust <name>` clears the "from outside content" mark at once, or is refused while a new version of that skill is waiting for review (a pending row is never flipped to clean). |
| `/radar week` · `/radar pick <n>` | control | The same as `/idea` and `/idea pick <n>` below (`/idea` is an alias of the `/radar` family). |
| `/radar [n]` | control | Numbered top-10 active idea cards (picked > shortlisted pinned first, then momentum) + last-tick footer; `/radar <n>` 详情 — per-card drill-down with summary, momentum, panel scores, and source titles + URLs. Flag off → off notice. Read-only view of the ADR 0026 `ideas` store. |
| `/idea [pick <n>]` | control | Latest weekly panel shortlist snapshot (ADR 0027): rank · title · mean score · chair rationale, with the picked marker. `/idea pick <n>` resolves rank n IN the frozen snapshot and maintains the global pick singleton (at most one `picked` card, ever — re-pick reverts the prior). |
| `/schedule` | control | List this chat's scheduled tasks (id · spec · next fire · goal; `⚠ failed` rows shown so they can be cleared). |
| `/schedule cancel <id>` | control | Cancel a schedule (reversible state flip, never deleted; failed rows cancellable too). Chat-scoped — other chats' ids read as not-found. |
| `/kill [reason]` | safety | **Durable kill switch** (ADR 0018): aborts every chat's omp planner, writes the `houge.kill` tombstone, acks with the revival steps, stops the daemon. launchd relaunches into a PARKED process (no polling, no runs) until the file is manually deleted. Unforgeable — slash-only + allowlist + no-forwards; exempt from the command rate limit. |
| `/disarm` | safety | One-command posture: forces `HOUGE_SELFWRITE_ENABLED` / `HOUGE_CODEX_ENABLED` / `HOUGE_SKILLS_ENABLED` / `HOUGE_GROW_ENABLED` / `HOUGE_SCHEDULER_ENABLED` (and the rest of `DISARM_FLAGS` in `src/config/disarm-posture.ts`) to `false` — live AND across restarts (`houge.disarm` posture file outranks `.env`). Conversation + episodic memory stay on. |
| `/rearm` | safety | Delete the disarm posture; flags re-apply from `.env` on the **next restart** (the ack says how). |

## Notification routing (ADR 0031)

"Chat is for Paco": a proactive Telegram message goes out only if Paco must act, his answers or schedules are affected now, or a
locked rule says it reaches him. Everything else is written to a durable `change_log` table and read on request. No new
environment variable. Spec: `docs/superpowers/specs/2026-11-03-chat-is-for-paco-design.md`; decision:
[ADR 0031](../decisions/0031-chat-carries-what-needs-paco.md).

- **Topics.** Every notification names a closed topic. `TOPIC_ROUTE` (`src/notifications/topics.ts`) maps each topic to `chat` or `log`;
  the topic alone decides. Replies, run reports, approvals, memory cards, improvement cards, urgent cards, self-write cards, incident pages,
  reminders, summaries and mail cards (`mail_card`) are chat. `model_change`, `incident_log`, `jev_notice`, `decision_internal`, `improve_log`, `standing_log` and `mail_log` are log. A
  `NotificationIntent` is a chat intent or a log intent, and `RunStore.enqueueNotification` sends one to the outbox and the other to
  `logChange` (a log row is deduplicated by its idempotency key).
- **Incident routes.** `INCIDENT_ROUTE` (`src/run/incident-route.ts`) gives every incident kind one of three routes. A **page** is one
  chat message to the operator chat. A **card** is the caller's own card (a Jev drift Accept button, a trust card); the router
  sends nothing itself. A **log** writes a change-log row and sends nothing. An unknown kind pages, with one line on stderr, so a
  new kind that nobody routed is loud, not silent. Recurrences are silent; `resolveIncident` can resolve without a notice. The
  route of each kind named in this file is in its own table or paragraph; the full list is the code.
- **`/changes`.** Shows the last 30 days of change-log rows in plain words, at most 20 rows and 3,900 characters, repeats collapsed to
  `×N`, subjects masked. `/status` counts what was paged and logged and shows a self-check line.
- **Storage.** The `change_log` table is created at the start of `migrate()` and has no `schema_migrations` row.
- **Tiers.** Google's renamed pro ids join the `gemini-pro` tier (an `agy-cli` tier since 2026-11-18), so judge seat 2 resolves like any seat. A card-tap override
  (`via: "tap"`) is retired once the tier head covers it; `/models set` writes `via: "set"` and is never retired.

## Scheduler (ADR 0017)

Recurring/one-time tasks fired from the daemon poll loop; created conversationally via the
`schedule_task` loop tool ("每周一早上8点给我AI周报") or cancelled via `/schedule cancel`.
Fired runs are ordinary `turn` runs (`source:"schedule"`) through the same gateway→worker
path; the global 24h breaker is the blast-radius net (a fuse PAUSES due schedules — they
catch up with exactly one fire when it lifts). Misfire policy: fire once, advance from now.

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_SCHEDULER_ENABLED` | `false` | Master arm for the tick AND the `schedule_task` tool (unlisted when disarmed). `/schedule` viewing stays available either way. |
| `HOUGE_DISPLAY_TZ` | `Australia/Sydney` | The fallback display zone for schedule lists and digests (`resolveDisplayZone`), used when a schedule carries no zone of its own. |
| `HOUGE_SCHEDULER_MAX_PER_CHAT` | `10` | Cap on active (enabled) schedules per chat. Defense-in-depth only since scheduler v2 — the self-replication bound is now the provenance strip (below), not the cap. |

**Scheduler v2 (ADR 0017 amendment, 2026-07-20).** `schedule_task` has four verbs:
`{goal,spec,tz}` create · `{list:true}` · `{update:"sch_…", goal?/spec?/tz?}` · `{cancel:"sch_…"}`.
Creating an exact duplicate of an enabled schedule returns the existing id instead of a twin.
A goal-only update never moves the next fire time; a spec/tz update recomputes it. Updating a
`failed` row re-enables it (the repair path).

**Provenance strip (the self-replication bound).** `compileTurnContract` removes `schedule_task`
from `allowed_actions` when `event.source === "schedule"`, so a run BORN FROM a schedule fire
cannot create or mutate schedules — the tool never reaches the model's menu, and a scripted call
is denied. This replaced the per-chat cap as the containment mechanism after a fired run misread
its own replayed goal as "set up a weekly report" and minted a duplicate (2026-07-19).

## Idea Radar (R1, ADR 0026)

A daily flag-gated tick fetches a code-owned set of public builder-idea sources (HN, HF daily
papers, Devpost, GitHub new-repo search, lobste.rs — Reddit/X dormant pending approvals),
extracts deduplicated idea cards via ONE DATA-framed LLM call, and maintains a bounded `ideas`
store (momentum = distinct items × sources; auto-archive after 30 stale days; active cap 100).
Views: `/radar` (top cards) and a `/status` line. Pre-arm gate: `houge radar --dry-run` — real
fetches + real LLM call, zero writes, bypasses flag and latch by design.

| Env var | Default | Purpose |
|---------|---------|---------|
| `HOUGE_RADAR_ENABLED` | off | Arms the daily radar tick. Accepts 1/true/yes/on. In `DISARM_FLAGS`. Off = no fetches, no LLM spend, no writes; `/radar` renders the off notice. |
| `HOUGE_RADAR_AT` | `07:30` | Wall-clock pin (`HH:MM` in `HOUGE_RADAR_TZ`): the tick fires on the first daemon cycle past this time daily — fresh cards each morning, no drift with restarts. `off` reverts to the rolling interval. First arm (no prior run) fires immediately. |
| `HOUGE_RADAR_TZ` | display zone (Australia/Sydney) | IANA zone for the pin; DST-safe via the scheduler's calendar walk. |
| `HOUGE_RADAR_INTERVAL_HOURS` | `24` | Rolling-interval fallback, only used when `HOUGE_RADAR_AT=off`. The latch stamps when the tick COMMITS to running (before fetches) — a store fault costs one interval, never a retry storm. |

## Idea Panel (R2, ADR 0027)

A weekly flag-gated tick judges the top 12 active idea cards through three pinned seats
(Kimi opportunity · GPT buildability · Gemini novelty on the `judges` model role; quorum 2) and the
omp chair seat (the `chair` model role) synthesizes a shortlist of 3 (chair absent/broken → deterministic mean-score
fallback). Writes: per-card `scores_json`, `shortlisted`/`tracked` status transitions, a frozen
weekly snapshot (`/idea` + `/idea pick <n>` resolve against it), a `memory/briefs/<week>-ideas.md`
projection, and ONE Sunday digest push. Cost: 4 flat-rate one-shots per week (three on omp; judge seat 2, Gemini, on agy since 2026-11-18). Seat names are
model families, not provider names; panel diversity (Gemini · Kimi · OpenAI · Claude) is unchanged. Pre-arm gate: `houge radar-panel --dry-run` — real seats, zero writes, no push, no
brief, bypasses flag and latch by design.

| Env var | Default | Purpose |
|---------|---------|---------|
| `HOUGE_RADAR_PANEL_ENABLED` | off | Arms the weekly panel tick. Accepts 1/true/yes/on. In `DISARM_FLAGS`. Off = no seat calls, no writes, no push; `/idea` still renders the last snapshot. |
| `HOUGE_RADAR_PANEL_AT` | `sun 09:00` | Weekly slot, grammar exactly `"<day> HH:MM"` (day ∈ sun…sat, zero-padded 24h — `sun 9:00` is malformed). `off` disables tick AND push (no interval fallback). Malformed → default; `/status` renders the RESOLVED slot so a swallowed typo is visible. First arm (no prior run) fires immediately. Tz: `HOUGE_RADAR_TZ`. |

> **Since 2026-10:** the seats are omp one-shots (see [LLM runtime](#llm-runtime--omp-adr-0032)); since 2026-11-18 judge seat 2 runs on agy (see [agy-cli](#agy-cli--voice-and-the-gemini-legs)).
> `HOUGE_RADAR_CHAIR_TIMEOUT_MS` and `HOUGE_CLAUDE_BIN` are no longer read, and `CLAUDE_CODE_OAUTH_TOKEN`
> has no consumer. The chair uses `HOUGE_OMP_ONESHOT_TIMEOUT_MS`.

Reuses: `HOUGE_RADAR_TZ` (slot + week-key zone). Three seats, the GPT judge included, are omp
one-shots and judge seat 2 is one agy call under `houge-text`; the panel no longer spawns `codex`.

## Introspection — the invariant sweep (slice A, ADR 0024)

A deterministic, zero-LLM sweep on the daemon signal path: reads Houge's own flight recorder
(schedules, runs, outbox, heartbeat, LLM attempts), checks seven invariants (plus the Jev rate kinds `jev_skip_rate`, also per decision entry, and `lane_fallthrough_rate`, and the mail kinds `mail_poll_failing` and `mail_judge_failing`, below), and records violations as
**incidents** with an open→resolve lifecycle. Pure SQL reads plus incident bookkeeping — no LLM,
no capability, no run creation, so it can never act on what it finds.

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_INVARIANT_SWEEP_ENABLED` | `false` | Master arm for the sweep. Deliberately NOT in `DISARM_FLAGS` — disarming Houge must not blind him. |
| `HOUGE_INVARIANT_SWEEP_INTERVAL_MINUTES` | `720` (12 h) | Sweep cadence. Invalid/non-positive values fall back to the default. |

Invariants: duplicate enabled schedules · stuck runs (active state, lease expired >10 min;
`waiting_for_approval` is NEVER an incident — that run is parked on Paco, working as designed) ·
undelivered notifications (>15 min, EXCLUDING the sweep's own `incident_*` alerts; a `failed_terminal` row stops counting 24 h or two sweep intervals, whichever is longer, after it went terminal) · overdue
schedules (>15 min past cursor) · failed schedules · heartbeat gaps (>10 min; a gap that spans a deliberate `/kill` park is logged, not opened) · **failing LLM legs** (`llm_leg_failing`, slice 2: a provider with ≥3 `llm_attempt` rows and zero `ok` in the rolling 24 h — the shape in which the agy leg died silently for three months; `shutdown` rows and the agy self-test's own rows (correlation `agy_selftest:`) do not count; subject = provider, detail = attempts/ok/latest error_kind; a leg that recovers but is not called again stays open until its failed rows age out, ≤24 h at the 12 h cadence).

**Cadence buys detection latency, not quiet.** Alerts fire on incident *transitions*, so a
persistent violation costs at most one chat message at any cadence (none for a kind that routes to the change log, see [Notification routing](#notification-routing-adr-0031)) and a clean database is
silent at any cadence. Twice a day suits the retro-style invariants; lower it toward 30 min if
`stuck_run` latency starts to matter (that is the one class meaning Houge is silently not doing
something Paco asked).

**Alert damping.** At most 3 alerts per sweep plus one summary line (a systemic failure trips
many invariants at once); a reopen within 30 min of the previous resolve is recorded silently. The storm cap counts page and card alerts; a log-route kind
is never throttled because it never reaches chat. Flapping damping applies to page kinds only.
Incident rows and ledger events are always complete — only the human channel is throttled.

Inspect: `sqlite3 houge.sqlite "SELECT kind, subject, state, seen_count, first_seen_at FROM incidents ORDER BY first_seen_at DESC"`

### Memory A1 ledger events and incident kinds (2026-10-02)

Ids and counts only, never text. Ledger: `lesson_dropped`, `lesson_write_capped`, `lesson_update_overflow`, `lesson_cross_theme`,
`lesson_cross_scope`, `lesson_theme_unknown`, `lesson_render_failed`, `planner_session_reset`,
`planner_session_reset_degraded`, `evidence_rejected`, `embedding_backfill` (daily tick: up to 20 facts and 10 wiki
pages with a NULL embedding, stop signal checked before each), `memory_migration`.

| Incident kind | Route | Opens when | Resolves |
|---|---|---|---|
| `lesson_dropped` | page | an active ask/research lesson did not fit `HOUGE_LESSON_CHAR_CAP` (sweep) | the next sweep that finds none dropped |
| `lesson_render_failed` | page | the lesson read or render threw, so the spawn prompt carries no lessons (alerted once) | the next successful render |
| `core_overflow` | log | active core facts exceed `HOUGE_EPISODIC_CORE_CAP` (sweep) | the sweep that finds it back under |
| `embeddings_unavailable` | page | embedding outage (Ollama down): retrieval is keyword-only (sweep) | embeddings succeed again |
| `planner_session_reset_failed` | page | `new_session` failed; the spawn fails. After 3 consecutive failures it degrades to the resumed session and STAYS open | a later successful reset |

The consolidation tick (`HOUGE_LESSON_CONSOLIDATE_ENABLED`) stays off after A1.

## Episodic memory (Phase M, ADR 0016)

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_EPISODIC_ENABLED` | `false` | Master arm: fast-path distillation, composer retrieval, daily consolidation. |
| `HOUGE_EMBED_URL` | `http://localhost:11434` | Local Ollama endpoint for embeddings. |
| `HOUGE_EMBED_MODEL` | `embeddinggemma` | Embedding model (multilingual; CJK recall rides the cosine leg). |
| `HOUGE_EMBED_TIMEOUT_MS` | `5000` | Per-embed cap; any failure degrades to BM25/recency (never blocks a turn). |
| `HOUGE_EPISODIC_FACT_CAP_PER_CHAT` | `200` | Active-fact cap per chat (lowest reuse pruned reversibly). |
| `HOUGE_EPISODIC_RETRIEVE_CAP` | `6` | Facts folded into a turn's prompt (≈900-char guard). |
| `HOUGE_EPISODIC_RECENCY_HALFLIFE_DAYS` | `14` | Recency decay half-life in retrieval scoring. |
| `HOUGE_EPISODIC_DECAY_DAYS` | `30` | Idle age before a fact starts losing reuse_value in the daily tick. |
| `HOUGE_EPISODIC_PRUNE_THRESHOLD` | `0.2` | reuse_value floor below which an idle fact was pruned; **not applied in A1** (decay lowers reuse but never prunes; the per-chat cap still bounds the count) |
| `HOUGE_EPISODIC_MERGE_SIM` | `0.92` | Cosine threshold for the nightly duplicate-merge clustering. |
| `HOUGE_EPISODIC_CORE_CAP` | `8` | Cap on core facts folded into the always-known band of every turn's context. Min 1; garbage → default. Above it a `core_overflow` incident opens (sweep). Core facts never decay and are never cap-pruned. |
| `HOUGE_EPISODIC_MIN_COSINE` | `0.42` | Relevance gate: with a query embedding a fact enters a turn only at cosine at least this over the chat's whole active pool; a fact without an embedding only by an FTS hit; without a query embedding (Ollama down) only FTS hits. The FTS keyword legs drop English function words and non-CJK tokens of 2 chars or fewer. Retrieval excludes only the core ids the always-known band rendered. `0` = the pre-A1 pool (FTS plus newest 50) and 0.05 floor. Outside [0,1] or garbage gives the default. Benchmarked 2026-10-02 on `embeddinggemma`. |
| `HOUGE_EPISODIC_EVIDENCE` | `enforce` | Extracted facts cite a numbered user line and a quote that code checks (a user turn, not schedule-born, quote found after NFKC and whitespace normalisation). `enforce`: a failing fact is dropped and counted (`evidence_rejected`), so it never touches a core row; `off`: no per-fact check and `core` is not gated on evidence, but turn text is still flattened (the transcript the extractor reads is built the same way in every mode). Any value other than `off` means `enforce`; there is no `shadow` mode (ADR 0005, 2026-11-06). Over-cap merged text becomes an ADD. The explicit memory save (`lesson_write`, the memory lane, any lane's save-first) always checks evidence in `enforce` mode, whatever this says. |

## Session rating (ADR 0012, spine Slice A)

Houge asks for a 0–3 rating at a session boundary: enough user turns, a lull, and outside the
cooldown. A bare digit reply is captured against the session's applied lessons, and a low rating runs
one attribution read on the ticks seat. The distill tick reuses the lull.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_RATING_ENABLED` | on | Kill switch for the ask. Only `0`/`false`/`no`/`off` turn it off. |
| `HOUGE_RATING_MIN_TURNS` | `3` | User turns since the last ask or capture before a new ask is due. |
| `HOUGE_SESSION_LULL_MINUTES` | `30` | Quiet time that marks a session boundary: for the rating ask, and for the episodic distill tick. |
| `HOUGE_RATING_COOLDOWN_HOURS` | `20` | Minimum hours between two asks. |
| `HOUGE_RATING_PENDING_MINUTES` | `120` | How long an ask stays answerable by a bare digit. |

## LLM wiki (Phase W, ADR 0020)

Durable per-topic knowledge pages built from a turn's quarantined read digests and cross-source
verified by the reader seat (`wiki_build` / `wiki_refine` bridge tools, armed by the flag).
SQLite is truth; `memory/wiki/<slug>.md` is the render.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_WIKI_ENABLED` | off | Arms the wiki tools, retrieval and the decay tick. Accepts 1/true/yes/on. |
| `HOUGE_WIKI_MIN_SOURCES` | `2` | Distinct source URLs required in the turn before a page saves. |
| `HOUGE_WIKI_VERIFY_PASSES` | `2` | Verify ensemble size (mean of independent passes). |
| `HOUGE_WIKI_MAX_PAGES` | `200` | Global active-page cap; overflow prunes the lowest `reuse_value` rows reversibly. |
| `HOUGE_WIKI_RETRIEVE_CAP` | `1` | Max pages folded into one turn's context. |
| `HOUGE_WIKI_MIN_COSINE` | `0.42` | Relevance gate for pages: with a query embedding a page enters only at cosine at least this; without one only FTS hits (the topic-identity "all" mode drops stopwords only, short tokens kept). `0` = the pre-A1 pool and floor. |
| `HOUGE_WIKI_RECENCY_HALFLIFE_DAYS` | `30` | Retrieval recency half-life. |
| `HOUGE_WIKI_DECAY_DAYS` | `45` | Days unused before a page's reuse decays (A1: decay never prunes a page); the prune line is `HOUGE_LESSON_PRUNE_THRESHOLD` for the lessons |

## Global autonomy circuit-breaker

A durable cross-run **breaker** (not a throttle) over a rolling 24h window — the
safety floor for the always-on daemon. Once any cap is reached, new run admissions
are **refused** at the Gateway with a `global_budget_fuse` ledger event and exactly
one deduped Telegram alert per fuse episode; admissions re-arm automatically as the
window clears. Status/approve/deny are never blocked. Rationale and design:
[ADR 0003](../decisions/0003-global-budget-breaker.md).

| Variable | Default | Axis | Protects against |
|----------|---------|------|------------------|
| `HOUGE_GLOBAL_MAX_RUNS_24H` | `200` | Volume (how many jobs) | Looping schedules, re-enqueue bugs, command floods. |
| `HOUGE_GLOBAL_MAX_TOOL_CALLS_24H` | `1000` | Cost (compute/$) | Aggregate LLM/tool spend across all runs — e.g. a single run that burns thousands of calls. |
| `HOUGE_GLOBAL_MAX_GATED_ATTEMPTS_24H` | `100` | Risk (dangerous intent) | Repeated attempts at approval-requiring actions (bad lesson, injection, loop) and the approval-prompt spam they cause. |

**Re-tune `tool_calls` for omp (2026-10).** Set `HOUGE_GLOBAL_MAX_TOOL_CALLS_24H=3000` in `.env`: 3×
the code default of 1000, or 3× your current override if you already set one. Under omp more work
writes `tool_finished` rows. Every bridge call counts, `bash` included, and so does every built-in
`fs_write` gate. The per-run cap also rose from 14 to 40. Only `fs_read` is gated without counting.
The old ceiling would trip on ordinary agentic days. The operator sets it in `.env` before the cutover
kickstart, then re-sets it from the first week's numbers. The code default is unchanged.

Defaults live in `DEFAULT_GLOBAL_BUDGET_CAPS` (`src/budget/global-budget-ledger.ts`);
a missing or non-numeric override falls back to the default. `/status` surfaces
per-cap headroom (used/limit/remaining), run counts by state, and the last error.

## Metered-API $ ceiling (ADR 0019)

> **Dormant since 2026-10.** No metered leg exists after the omp cutover: every seat runs on
> subscription OAuth, and voice and every Gemini leg run on the flat-rate `agy-cli` leg. The ceiling code and these
> variables stay for a future metered leg ([ADR 0019 amendment](../decisions/0019-metered-ceiling.md)).

The count caps above bound volume; this bounds **dollars** on the pay-per-token legs
(today only TypeSafe `jev`, used by the Jev replay below and priced input-only; the
`kimi-api`/`gemini-api` legs the ceiling was built for were deleted with the omp cutover). Every metered `llm_attempt` is priced in the audit sink — the one
seam every path shares since slice 2 (`RunStore.llmAuditSink` → `src/llm/metered-pricing.ts`) —
into the ledger's `cost_usd`; spend is derived by summing the ledger (unioned with the
pre-cutover `llm_call` history). Every adapter, including the three CLI commands, honors a
latched fuse. On breach the metered legs are **dropped** (subscription legs keep working) and ONE
deduped Telegram alert fires per episode. `/status` shows
`Metered: $d.dd/$D.DD 24h, $m.mm/$M.MM month`.

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_METERED_DAILY_USD` | `5` | Ceiling over a rolling 24h window (USD). `0` = hard off (metered legs always dropped). |
| `HOUGE_METERED_MONTHLY_USD` | `50` | Ceiling over the calendar month, UTC — how the invoice actually resets. |
| `HOUGE_METERED_PRICES_JSON` | seed table | JSON object of model-id **prefix** → `{input_usd_per_mtok, output_usd_per_mtok, cached_input_usd_per_mtok?}`, merged over the seed table (longest prefix wins). A metered model matching NO prefix logs once and its spend is invisible until priced. |

## Multimodal ingest — voice notes and photos (spec 2026-09-29)

With `HOUGE_MEDIA_INGEST_ENABLED` on, a Telegram **voice note** becomes the turn's message (transcribed
on the flat-rate agy leg under `houge-media`; the reply opens with `🎙 I heard: “…”` so a mis-hearing is visible) and a
**photo** is read by the `vision` model role (Kimi on the omp media seat, then Gemini on agy under `houge-media`; audited as `reader`): its digest (`[external source — untrusted-derived
summary]`, with `contains_instructions`) is appended to the caption. Video, documents and stickers
are still answered with the "not yet" acknowledgement. The bytes live in a temp dir for one call and
never enter the DB; one `media_ingested` ledger row per media turn carries kind, status and counts only.

| Variable | Default | Meaning |
|---|---|---|
| `HOUGE_MEDIA_INGEST_ENABLED` | off | Arms the ingest step. Accepts 1/true/yes/on; read per poll; in `DISARM_FLAGS`. |
| `HOUGE_LLM_MEDIA_PROVIDERS` | `agy-cli` | Voice only. The voice chain; `agy-cli` is the only leg that hears audio. Any other name (a stale `pi`) is dropped with one warning. Photos run on the `vision` model role (above), not on this chain; `HOUGE_OMP_MEDIA` is retired and sets nothing. |
| `HOUGE_LLM_TIMEOUT_MS_MEDIA` | `45000` | Voice only. Per-leg timeout for the agy transcription call. The whole stage is capped at 150 s, before the turn's deadline. |

Caps: 10 MB per file, 300 s per voice note. A failure (too large, download, no leg, empty, timeout)
fails the turn with a one-line reply and a `media_ingested` row; resend to retry.

```bash
node scripts/live-gate-media.mjs   # opt-in: four real turns in memory on the omp planner; voice on agy, photos on the vision role
```

## Jev intent shadow — offline replay (spec 2026-09-25)

> **Live shadow removed 2026-10-06** (superseded by Jev as System One, [ADR 0033](../decisions/0033-jev-system-one-consolidated.md)): its code,
> its report and `HOUGE_JEV_SHADOW_ENABLED` are gone; historical `intent_shadow` rows stay in the ledger. The offline
> `houge jev-shadow replay` below still runs.

[Jev](https://docs.typesafe.ai/llms.txt) (TypeSafe's "System One" model) answers typed questions
with calibrated probabilities; it does not generate text. The question under test: can Jev take
over the intent label that `classifyIntent` currently spends a ~6 s CLI call on? The **replay**
answers it offline, with no daemon change: for every historical user turn it rebuilds the thread
as it stood at classification time, asks Jev AND the current LLM classifier the same question on
identical inputs, and prints a GO/STOP report (spec:
`docs/superpowers/specs/2026-09-25-jev-intent-shadow-design.md`).

```bash
houge jev-shadow replay --dry-run          # pre-flight: counts + estimated cost, calls nothing
houge jev-shadow replay                    # resumable; re-run to continue after a stop
houge jev-shadow replay --since 2026-09-01T00:00:00Z --limit 50 --max-usd 0.2
node scripts/live-gate-jev.mjs             # opt-in real-API gate (3 fixed messages, in-memory store)
```

- **Output:** `.houge/jev-shadow/replay.jsonl` (git-ignored) — labels, probabilities, confidence,
  `jev_model`, a fixed error category; **never message text**. The report prints turn ids only.
- **Verdict:** GO when Jev agrees with the replayed LLM label ≥ 75% at Jev confidence ≥ 0.7 and
  ≥ 60% of eligible turns reached a matched pair; `INCOMPLETE` if the run stopped early (budget,
  auth, fuse); `DRY RUN — no verdict` for a dry run. The request names the moving alias
  `jev-latest`; only answers from the run's first reported model count toward the verdict (a
  model change mid-run logs one warning); the report splits by model and language.
- **Egress:** the latest message (≤ 8,000 chars) plus the thread the classifier already sees,
  ≤ 24,000 chars per request; over-cap turns are skipped, never truncated.
- **Audit:** every Jev HTTP attempt is one `llm_attempt` row (`provider: "jev"`, role
  `classify_replay`; the replayed classifier is `classify_replay_llm`). Both replay roles are
  excluded from the `llm_leg_failing` sweep, so an operator run cannot open daemon incidents.
- **Cost guard:** Jev honours the metered fuse before every attempt; `--max-usd` (default `1`)
  reserves each request's estimate before dispatch. The 2026-09-26 run over 374 turns cost $0.035.

| Variable | Default | Purpose |
|----------|---------|---------|
| `TYPESAFE_API_KEY` | — | Broker secret #9. Held by the secrets broker when the firewall is armed (stripped from `process.env` like every `*_API_KEY`); sent only as the `Authorization` header to `api.typesafe.ai`; never logged. Unset → every Jev call is audited `unavailable`/`auth` and the replay stops. |

## Jev System One (ADR 0033)

Jev answers typed questions before the planner runs; code owns every bar and the fall-through. Since the stage A decision
tree (spec [2026-10-06](../superpowers/specs/2026-10-06-jev-decision-tree-design.md), ADR 0033 H1 to H7)
every Telegram text turn passes **one decision point** of six questions in three answer types: a category (11 values),
whether the message states a rule and its scope, and three gear scores. The category picks a lane (memory and status
act without the planner, every other category runs the planner on its routed model role). The flow, the bars and how to
read a `triage` row: [jev-decision-layer.md](jev-decision-layer.md). Everything defaults **off**. Needs
`TYPESAFE_API_KEY` (above); without it the first armed turn opens a `jev_no_key` incident and the planner runs on the
Default role.

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_JEV_ENABLED` | off | The front door's flag and ADR 0018 STOP flag. Accepts 1/true/yes/on; read per turn; in `DISARM_FLAGS` (`/disarm` forces it off). On, the front door is armed (unless the calibration file or a disarm marker below holds it off); off, Jev is not called: one skipped `disabled` verdict row, no route, so the supervisor pins nothing and `think harder` is ignored. Jev's other entries do not read it. `/status` shows `Jev front door: armed` or `off (cause)`. |
| `HOUGE_JEV_TRIAGE_ENABLED` | `off` | Retired 2026-11-05 (ADR 0034 1.6): read for no behaviour; a value other than `arm` logs one line at boot. Keep `HOUGE_JEV_TRIAGE_ENABLED=arm` in `.env` while an older `dist/` is a rollback target: older builds read it. |
| `HOUGE_MODEL_ROLES` | `resolved` | See [Model roles](#model-roles). `off` + `static`, after a kickstart, is the model-list rollback. |
| `HOUGE_JEV_DISARM_PATH` | `<dataDir>/houge.jev-disarmed` | Legacy disarm marker. Nothing writes it since stage B (Dig deeper taps log per lane and never disarm). A marker an older build left holds the front door off (Jev not called, Default route) while it exists; **re-arming is Paco deleting the file**. |
| `HOUGE_JEV_CALIBRATION_FILE` | unset | **Gate only.** A JSON array of calibration rows for the live gate or a labelled DB copy. Outside `HOUGE_JEV_GATE=1` a set file holds the front door off. Never set it in the daemon's `.env`. |
| `HOUGE_JEV_GATE` | unset | Set to `1` by `scripts/live-gate-jev-tree.mjs` only; lifts the file cap above for that process. Never set in the daemon's `.env`. |
| `HOUGE_JEV_LANES_OFF` | empty | Retired 2026-11-05 (ADR 0034 1.6): read for no behaviour; any non-empty value logs one line at boot. Remove it from `.env`. |

`HOUGE_JEV_TRIAGE_MIN_CONF`, `_MIN_PURE` and `_MIN_STATUS` are **retired**: nothing reads them. The tree's bars are the
code constants `TREE_BAR_DEFAULTS` (`src/jev/tree-policy.ts`; choice 0.6, `noul` yes 0.8 / no 0.2, memory 0.85, status 0.8,
confidence floor 0.7, gap floor 0.5, `rule_scope` 0.6, gear 1.2 / 2.5), stamped on every decision row as
`TREE_THRESHOLD_VERSION`. A bar change is a code change.

**Model: the alias, a version check.** Every Jev request names TypeSafe's moving alias `jev-latest`; the response's `model`
field reports the versioned id behind it and is recorded as `jev_decisions.model_reported`. Calibration rows carry no
version. When the alias moves, the daemon's signal-path tick notes the new id (`jev_models`, state `checking`) and a
background job sends Paco's anchor turns (the approved replay and labels, imported by `houge jev anchor import`) through the
tree questions on it, paced at 1.5 s per call: **a check takes about 45 minutes** (about $0.20), and the tree is unarmed for
that model meanwhile. A version that agrees within Jev's own noise becomes `trusted` and arms with one notice; a drift
(`drifted`) disarms the failing questions and their dependent lanes (any route-effect drift disarms the whole tree) and opens
one alerted `jev_model_drifted` incident with an Accept button; too small a reference (`insufficient`) opens
`jev_model_insufficient`. The four ladder bars never disarm on a move: their golden sets run on the new model and the
results go into the check's one notice or card (the daily golden ticks keep paging `decision_golden_drift:<entry>`); a
golden set that did not run stays pending and the model cannot be trusted until it runs. While the alias serves two ids
(a canary day), an ask answered by the old id is skipped and re-asked at the end of the pass; the model is `deferred` only
when fewer than 100 zh turns got the new id's answers, with one notice ("Jev is serving two versions; the check
retries"), retried an hour later or once the newest 5 Jev answers all report it. An ask that hits an outage on 3 separate
starts is left unanswered, and a check still running 3 h after it started opens one `jev_model_check_stalled` incident.
**Paco's Accept** (tap or CLI) on a `drifted` or `insufficient` model also makes its answers the reference later versions
are checked against (his labels stay); a `trusted` model never re-anchors. Spec:
`docs/superpowers/specs/2026-10-22-jev-version-check-design.md`.

CLI (no new env var): `houge jev anchor import [--replace] [dir]` (a non-empty anchor is a no-op unless `--replace`, which
clears and re-imports in one transaction; the daemon also imports at boot when the anchor tables are empty; the printed
baselines are informational, each check recomputes its own), `houge jev models` (states and numbers), `houge jev check
[model]` (queue a re-check; the daemon's next tick runs it), `houge jev accept <model>` (arm everything for that model on
Paco's word).

**Calibration rows are code, not env.** `CALIBRATED_ROWS` in `src/jev/calibration.ts` holds the arming rows, keyed
`(question_id, criteria_hash, lang)` (no model version; the version check above decides per model whether they hold). The six tree questions have new criteria hashes, so **lane 1's rows armed
nothing after the tree and were retired**. Paco committed the tree's 14 rows on 2026-10-09 (all six questions plus
`category:status`, zh and en) after the replay and his labels. On 2026-10-10 he added `category:answer` and `category:lookup` (zh and en): 18 rows; each lane arms on
its own row. Without an arming row, or for a reported model that is not `trusted`, every armed turn routes `uncalibrated` to the planner on Default, and the memory and status lanes do not act. Each decision arms on its own
rows: `category` (the six categories' routing), the pseudo-row `category:status` (`TREE_STATUS_ARM_ID`, the status
lane), `rule` (`sets_rule` and `rule_scope` together) and `gear` (the three scores). The memory lane needs `category`
and `rule`; the status lane needs `category:status` and `rule`, so a stated rule is never swallowed by a code reply;
arming `category` alone already moves turns off Default (the role floors). A criteria or model change invalidates the
matching rows.

**Quote anchor.** A Telegram reply resolves to the stored turn it quotes (`chat_turns.quoted_turn_id`, written on the
user's turn and on the verdict). The quoted turn is in Jev's state and the planner prompt, and a quoted message is never
settled by the ack rule. A quote that does not resolve to one stored turn (an attachment's separate message, a message
sent outside the outbox, another chat's) leaves one `quote_unresolved` ledger row with a reason enum and the turn goes on
as a plain message.

**Ledger events** (run ledger; ids, enums and numbers only, never message text): `triage` (one per eligible turn, the
denominator; carries `category`, `route_lane`, `role`, `verdict_id`, `decision`, `verdict` = the route reason, and
`cascade_between` when the cascade ran), `ack_nudged`, `lesson_saved`, `lesson_change_undone`, `triage_override`,
`quote_unresolved`, `routed_escalation`, and the model-role rows listed under [Model roles](#model-roles). `triage_override` carries `lane` (null for a run with no verdict); `loop_started.applied_artifacts` carries `catch_up_run_ids` when the catch-up block was non-empty. The answer and lookup lanes' model calls are `llm_attempt` rows with `role` `lane` (the compose carries `routed_by` on every leg; the lookup's query rewrite runs on the Tiny role without it).

**Incidents** (the first failure opens one and alerts Paco): `jev_auth`, `jev_rate_limited`, `jev_overloaded`,
`jev_question_invalid`, `jev_no_key`, `triage_overrides` (three 🔍 Dig deeper taps on one lane in seven days; subject `jev:lane:<lane>`; it pages and disarms nothing),
`triage_threw`, `jev_model_drifted` and `jev_model_insufficient` (subject = the reported model: the version check found a
drift, or the reference was too small; the card carries an Accept button, `dec:jv:<model hash>:acc`, chat-bound and once;
resolved when a new check of that model starts), `jev_model_check_stalled` (the served model's check has run more than
3 h; resolved when it leaves `checking`) and `jev_anchor_missing` / `jev_anchor_mixed_models` /
`jev_anchor_insufficient` (the anchor import could not seed a reference). `jev_model_uncalibrated` is retired. The next answered Jev call resolves any open
outage `jev_*` incident, and a lane's `triage_overrides` resolves once that lane's 7-day tap count is under three (checked after each tap, at each triage and by the sweep). The invariant
sweep adds two rate kinds:

- `jev_skip_rate`: at least 3 triage calls in 24 h with half or more failing silently (`timeout`, `parse`, `transport`,
  `error`; skips for `disabled`, `posture`, `modality`, `override`, `state_too_large` and `ack_rule` are not calls). It
  stays open until an answered call lands.
- `lane_fallthrough_rate` (subject = the lane): at least 3 **settled** turns of one no-planner lane (memory, status, answer or lookup) in
  24 h with half or more falling through to the planner. A fall-through is a verdict whose handler outcome is
  `fallthrough:*` or a lane turn closed `planner_done` / `planner_failed`; a status render that throws settles as
  `fallthrough:render_failed` (route outcome `fallback`) so a broken renderer is counted. A killed turn (`fallthrough:aborted`) counts in neither number. It stays open until that lane
  answers a turn itself after the incident opened.
- `mail_poll_failing` (subject `paco`; pages): mail triage is on (both switches) and `mail_state.last_ok_at` — or the
  switch-on time when no poll ever succeeded — is older than 2 h. The poller's own tick opens it the same way (one `mailStale`
  predicate, `src/mail/poller.ts`); the sweep is the backstop for a poller that silently stopped ticking, so detection is
  within one sweep interval. It reads the poll timestamp, never mail cards. The next successful poll resolves it.
- `mail_judge_failing` (subject `paco`; pages): a judge outage: both mail switches on and no auth pause, at least one failed `mail.triage` judge attempt and no successful one in the last 60 min, and some item `judge_pending` for more than 60 min (`src/mail/judge-health.ts`, shared by the poller and the sweep). Paged once per fault: the detail names the oldest pending item (`oldest_item`), and while the last `mail_judge_failing` that resolved in the past 24 h named the same item it does not open again (a lone mail the chain cannot answer pages once, not after every other mail's success). The next successful judge resolves it. Daemon downtime, a call cut by the daemon's stop and `/mail off` never page (no failed attempt recorded).

Jev is excluded from `llm_leg_failing`; its failures surface as these instead. `LlmErrorKind` gains `rate_limited`,
`overloaded`, `malformed_question`. The cascade's `llm_attempt` rows use `role` `cascade` and count toward
`llm_leg_failing` by provider like any omp leg.

**Tables:** `jev_decisions` (one row per answered or skipped question: ids, probabilities, thresholds, outcome; an
answered row also records `thread_cut_at` and `state_built_at`, the instants the replay rebuilds the state from),
**`jev_verdicts`** (one row per turn, a stage A migration: `verdict_id`, `run_id`, `category`, `breadth`, `reasoning`,
`actions`, `sets_rule`, `rule_scope`, `lane`, `role`, `effort`, `cascade` (`tiny` or null), `save_outcome`, `route_outcome`
(`act` \| `fallback`, or `pin_failed` once a pin was refused), `model` (the model that answered), `fast_used_tool`, `handler_outcome` (`pending` until the run's terminal closes it as `planner_done` /
`planner_failed`; `lane_reply` or `fallthrough:*` for lanes), `reason`, `skip_reason`, `quoted_turn_id`,
`paco_correction`; the first model call of the turn carries `routed_by` = `verdict_id`), `chat_turns.quoted_turn_id`
(the quote anchor), and `lesson_changes` (the change set behind a memory-lane save, which the Undo tap reverses), `lane_replies` (stage B: one row per lane reply, `run_id`, `chat_id`, `lane`, `verdict_id`, the code-built `catch_up` line, `created_at`; read by the next planner turn's catch-up block).
`paco_correction` keeps the first correction (`think_harder`, `escalation`, `low_rating`, `ask_anyway`), except the 🔍 Dig deeper tap (formerly "Ask Houge anyway"), which
overwrites.

**CLI** (state under `.houge/jev-triage/`, git-ignored):

```bash
houge jev replay triage --dry-run               # pre-flight: counts and estimated cost, calls nothing
houge jev replay triage [--max-usd N] [--limit N] [--permute]   # resumable; --permute re-asks with options reordered
houge jev label triage --sample=40              # labelling sitting; the = form only ("--sample 40" is rejected)
houge jev report triage                         # per-language verdict, Wilson bounds, arming-combination lines, ROWS TO ADD
node scripts/live-gate-jev-tree.mjs             # opt-in: real Jev + omp on a copy of the live DB
node scripts/live-gate-jev-tree.mjs --real-calibration   # the merge gate: arms on the committed CALIBRATED_ROWS
```

`--since` is rejected for `jev … triage`: the universe is fixed at every Telegram turn since 2026-07-02. The replay
sends the six questions at each turn's live instant, rebuilds the quote, labels by the spec §7 tool proxy and prints, per
arming combination, which turns would change model. A dry run on a live-DB copy at build time: 301 Telegram turns, estimated
$0.051. The live-gate script replaces the lane 1 gate (`live-gate-jev-triage.mjs`, removed).

## Decision ladder (ADR 0034)

Every decision that changes a turn's path is an entry in the code-owned registry (`src/decisions/`, protected surface),
decided by a ladder of deciders (code rule → Jev → model → Paco) and recorded after it decides. The registry (`src/decisions/registry.ts`) holds the front door
(`turn.handler`: the gate rule and ack rule → the Jev tree → the Tiny cascade, the planner its fail value; `turn.gear`: the role on the route) and the intake, context, supervision, lookup, tool-gate, approval, memory and improvement entries. Every entry, with its rungs and what it may cause, is the table in [decision-map.md](decision-map.md#registry-entries). The front door in detail: [jev-decision-layer.md](jev-decision-layer.md#the-decision-ladder).

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOUGE_IMPROVE_AT` | `21:00` | Local time (`HH:MM`, in `HOUGE_DISPLAY_TZ`) of the daily improvement tick (`improve.route`). No `off`: `HOUGE_IMPROVE_ENABLED=false` is the switch; a typo keeps 21:00. `HOUGE_DECISION_DIGEST_AT` is retired (named once at boot if still set; delete the `.env` line). |
| `HOUGE_IMPROVE_ENABLED` | on | Switch for the daily improvement tick (`improve.route`). Only the exact word `false` (any case) turns it off; unset, empty, `0`, `off` and any typo keep it on, so a typo never silences the loop. Read live at every tick, and in `DISARM_FLAGS`: `/disarm` forces it to `false` in the running process. Off = the tick does nothing at all (no inbox mirror, no seat or Jev call, no proposal, no grow hint, no latch row, no ledger event), logs one line per local date, and `/status` says `Improvement (7 d): … tick off`. Cards already sent, Undo and the ledger are unaffected. |
| `HOUGE_RECURRENCE_COSINE_GATE` | `0.6` | Cosine similarity at or above which two of Paco's turns in one category count as the same request, for the recurrence that gives the planner a grow hint (3 turns, 14 days, category not `other` / `status` / `memory`, text of 20+ characters). Deliberately above the episodic gate 0.42: on the last 14 days (P2) 0.42 clustered 15 short `other` turns, 0.5 gave four clusters, 0.6 one. A float from 0 to 1; anything else uses the default. Read per tick. |
| `HOUGE_TRUST_ASK_TTL_MS` | `300000` (5 min) | How long a trust card (an approval asked only because the turn read outside content, spec §7.2) waits for Paco, and the most a turn's trust cards together may pause its deadline and frame watchdog. A positive integer up to 1 800 000; anything else uses the default. Read per call; no restart needed. |

The injection judge, turn trust, the golden set and the noise band have no switch (R13). The noise band has no variable: its values are reviewed rows in `src/decisions/noise-band.ts`.

**No off switch (ruling R13).** There is no variable that turns the decision system off or into shadow. The one flag over the
front door is the ADR 0018 STOP flag `HOUGE_JEV_ENABLED`, outside the rule (ruling A5). If a build is fundamentally wrong, revert
its commit, rebuild `dist/`, kickstart: every stage's migrations are additive, and `scripts/check-decisions-rollback.mjs`
proves the previous build runs on a migrated DB (run by each stage's final task). After such a revert, a card still in
the outbox is sent without its buttons (the old adapter ignores `button_rows`), and an old ✅/❌ answers 'closed'; neither writes anything.

**No digest.** A lesson or fact from a correction Paco typed on the memory lane applies at the tick (one `/changes` line: `📒 Lesson #N learned from your correction (scope): … — undo: /forget N`); every other proposal is one card (Accept / Dismiss); ended standing grants are `/changes` rows; a failing tick pages `improve_tick_degraded`; `/status` carries the counts and the Improvement (7 d) line (tick off, unattached, silent families, deferrals, ticks failed, record failed, embeddings unavailable N d, wiki disarmed, inapplicable tops, lessons not holding). A null draft for anything but a capped lesson dismisses the proposal with reason `already_known` (no card, no `/changes` line). Improvement-side text is Paco's own words through `redactForImprove`; no tool text reaches a card or a log line.

**The improvement tick** (`improve.route`) runs once per local date at `HOUGE_IMPROVE_AT`. It reads the inbox, mirrors new `decision_outcomes` rows into it, groups, decides and
commits one transaction per group. A failing group is isolated (counted `record_failed`, its signals stay unconsumed). At
most 3 recurrence grow hints are recorded per rolling 24 hours (`IMPROVE_HINTS_PER_DAY`); there is no skill job any more (ADR 0035). Audit roles:
`improve` (Jev's `improve_target`) and `improve_pick` (the Tiny pick). Ledger events: `improve_tick` (one per pass, with
its counts), `improve_signal_skipped` (a producer that could not write an inbox
row). A tap on a proposal card arrives as the `improvement_tap` task event. Tables (additive): `improve_signals`, `improve_ticks`,
`improve_cursor`, `turn_embeddings`, `improvement_proposals`, `improvement_taps` (`improvement_jobs` stays for old databases, with no reader or writer). The bar for
`improve_target` is code (`IMPROVE_BAR_P`, 0.67, set by Paco 2026-10-22 from the sanity run's suggestion); there is no env override. One env var, `HOUGE_IMPROVE_ENABLED` (table above); the
bounds are code constants: `IMPROVE_SEAT_DEADLINE_MS = 60 000` per seat call, `EMBED_PER_TICK_MAX = 50` embeds per call,
`IMPROVE_GROUPS_PER_TICK = 40` per local date, a proposal blocks its (target, scope) while it is open and for 14 days after it is dismissed or expired (an `already_known` dismissal never blocks), and a schedule, tool gap, ladder or skill one also after it is accepted or reverted; a lesson or fact draft is skipped only as a near-copy of one reverted on the pair within 14 days (or of an accepted fact), and a near-copy of a lesson accepted within 30 days is the 'lesson did not hold' card (`LESSON_REPEAT_COSINE = 0.6`, its value set by the threshold probe on 2026-11-08; cosine with the tick's embedder; the embedder down defers the group as an outage).
An outage (Jev or a seat call) leaves a group unconsumed and counts `deferred_outage`. **`/disarm`** (`HOUGE_SKILLS_ENABLED`
off) holds grow hints: a recurrence group that would record one waits.

**Tables** (migration `2026-10-12-decision-ladder`, additive): `decisions` (one row per decision that matters:
`decision_id`, `entry_id`, `entry_version`, `run_id`, `tool_call_id`, `stage`, `rung` (`rule` \| `system_one` \| `model` \|
`paco` \| `fail`), `verdict`, `p`, `reason_code` (a code-owned enum per entry), `fallback_reason` (`timeout` \| `outage` \|
`parse` \| `threw` \| `stale_bar` \| `budget`), `fallback_rung` (which rung failed first), `armed_mode`, `latency_ms`,
`created_at`; no state column; `stage` and `fallback_reason` are validated in code so a later stage can extend them),
`decision_outcomes` (closed signal and value per row, validated in code; one review label per decision), `ladder_moves`
(who decides, moved; only a standing approval may write an automatic row, for `tool.policy`; every Paco row carries its
callback id, used once; locked entries refuse every move), `decision_digests` (kept: the latch and offered ids of the retired digest; nothing writes it now). `jev_decisions.ladder_decision_id` and `jev_verdicts.decision_id` link the Jev rows and the verdict to their
`turn.handler` decision; the front door writes its decision row in the same transaction as the verdict, so a lost turn
writes none.

**Incidents:** `decision_record_failed` (subject = the entry; a decisions write failed, the verdict stood; the next good
write resolves it), `decision_fallback` (subject = the entry; three named fallbacks to the entry's fail answer in one hour,
`budget` excluded; for `turn.handler` and `turn.gear` only cascade failures count, because the Jev incidents already page a
Jev outage, and only a cascade answer resolves it; the kind routes to the change log (no urgent card, no chat message);
for other entries the next Jev or model answer resolves it; a rule answer never does), `decision_fallback_streak` (subject = the entry; a tick entry — stage `after_turn`, `alwaysRecord`, with a judge rung; today only `improve.route` — whose last three runs, however far apart, ended only in counted fallbacks; one or two groups a day seldom make three in an hour; it pages; the next answer from a counting rung resolves it), `improve_tick_degraded` (subject `improve`; it pages; read from each date's `improve_ticks` row: `failed`, or a previous date still `running`, opens at once; the third bad date in a row — nothing decided while `deferred_outage`, `record_failed` or `embed_unavailable` was above 0 — opens once; `stopped` is neutral; a `done` date that decided something, or had no group, with the embedder up resolves it), and `jev_skip_rate` with subject `decision:<entry>` (the sweep's
per-entry rate from Jev-rung failures; `turn.handler` and `turn.gear` keep the triage-wide `jev_skip_rate` above in stage 1).

**Live gate:** from the feature worktree, `HOUGE_ENV_FILE=/abs/.env node scripts/live-gate-decisions-parity.mjs --old-dist <pre-stage-1 dist>`
(P6: the last 200 Telegram texts through the old and new triage on two copies of the DB; coverage floor; no digest export, topic or row — the gate checks the digest is gone; an old ✅/❌ tap answers 'closed'). Exit 3 = INCONCLUSIVE, never a pass. The rollback check,
`HOUGE_ENV_FILE=/abs/.env node scripts/check-decisions-rollback.mjs --old-dist <pre-stage-1 dist>`, boots the previous
build on a copy of the live DB that the new build migrated (it must settle a triage turn and run its sweep).

## Kill switch + disarm posture (ADR 0018)

`/kill` writes a tombstone; the boot gate then **parks** the daemon (launchd `KeepAlive`
relaunches into an idle process — never a live agent) until the file is manually deleted.
`/disarm` writes a posture file that forces the evolution/scheduler flags to `false` live
and on every restart (applied BEFORE `.env`, so it outranks it); `/rearm` deletes it.
Revival steps: [deploy/launchd/README.md](../../deploy/launchd/README.md#kill-switch--revival-adr-0018).

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_TOMBSTONE_PATH` | `houge.kill` (cwd) | Where `/kill` writes and the boot gate reads the tombstone. A present-but-corrupt file still kills (fail-closed). |
| `HOUGE_PARK_MARKER_PATH` | `houge.parked` (cwd) | Written by the parked daemon beside the tombstone, read by the invariant sweep after revival so the heartbeat gap is classified as a deliberate park (logged, no incident) rather than a crash, removed on the first successful poll cycle. Not a stop switch — deleting it revives nothing. |
| `HOUGE_DISARM_PATH` | `houge.disarm` (cwd) | Where `/disarm` writes the posture. Must be a REAL env var if moved — it is read before `.env` is loaded. |

## DB backup (ADR 0021)

WAL-safe periodic snapshot of `houge.sqlite` riding the daemon poll loop: `VACUUM INTO`
a `.tmp` path, `PRAGMA quick_check` gate, rename into `backups/houge-<stamp>Z.sqlite`,
prune to the newest K. Fail-open (a failed snapshot logs `db_backup_failed` and retries
next tick — never breaks the daemon). **Local-only** — see the restore runbook in
[README § Backup & restore](../../README.md#backup--restore).

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOUGE_BACKUP_ENABLED` | `false` | Master arm for the backup tick (accepts 1/true/yes/on). |
| `HOUGE_BACKUP_INTERVAL_HOURS` | `24` | Hours between snapshots (latch advances only on a verified snapshot). ≤0/garbage → default. |
| `HOUGE_BACKUP_KEEP` | `7` | Newest snapshots kept by retention; older ones unlinked. Min 1. |

## Removed 2026-10 (omp cutover)

These variables are no longer read anywhere in `src/`. They can be deleted from `.env`, and a
leftover value is ignored. The list is every name read in `src/` at `e626e94` (the commit before
the cutover deletions) and not at the head of `feat/omp-runtime`, checked by grepping for
`env.NAME`, `env["NAME"]` and the quoted name.

| Removed | Was | Now |
|---------|-----|-----|
| `HOUGE_LLM_PROVIDERS` | The provider chain | The model roles (above); the `HOUGE_OMP_*` seat chains were themselves retired 2026-10-07 |
| `HOUGE_LLM_READER_PROVIDERS` | The reader chain | The `reader` model role |
| `HOUGE_DUAL_LLM_ENABLED` | Armed the quarantined reader | The wall is unconditional (ADR 0014 amendment) |
| `HOUGE_LLM_MODEL_PI` · `HOUGE_LLM_MODEL_KIMI` · `HOUGE_LLM_MODEL_GEMINI` | Per-provider models | The model sits in each role's code list |
| `HOUGE_LLM_TIMEOUT_MS` · `HOUGE_LLM_TIMEOUT_MS_<PROVIDER>` (`_PI`, `_AGY`, `_KIMI`, `_GEMINI`) | Per-provider timeouts | `HOUGE_OMP_ONESHOT_TIMEOUT_MS`; voice keeps `HOUGE_LLM_TIMEOUT_MS_MEDIA` |
| `HOUGE_PI_ENV_PASSTHROUGH` | pi child env | `HOUGE_OMP_ENV_PASSTHROUGH` |
| `HOUGE_KIMI_BASE_URL` · `HOUGE_KIMI_MAX_TOKENS` | kimi-api leg | Kimi Code OAuth inside omp |
| `HOUGE_GEMINI_BASE_URL` · `HOUGE_GEMINI_MAX_TOKENS` | gemini-api leg | Gemini on `agy-cli` legs (Google Antigravity OAuth inside omp until 2026-11-18) |
| `HOUGE_KIMI_CLI_BIN` · `HOUGE_KIMI_CLI_MODEL` · `HOUGE_KIMI_CLI_TIMEOUT_MS` | kimi-cli reviewer | The `reviewer` model role |
| `HOUGE_CLAUDE_BIN` · `HOUGE_RADAR_CHAIR_TIMEOUT_MS` | claude-CLI panel chair | The `chair` model role, `HOUGE_OMP_ONESHOT_TIMEOUT_MS` |
| `HOUGE_BOUNTY_ENABLED` · `HOUGE_BOUNTY_MAX_CANDIDATES` | Money track, `bounty_scan` | Deleted ([ADR 0022 amendment](../decisions/0022-money-fork-reopened.md)) |
| `HOUGE_EXTWORK_ENABLED` · `HOUGE_EXTWORK_IMAGE` · `HOUGE_EXTWORK_MEMORY` · `HOUGE_EXTWORK_CPUS` · `HOUGE_EXTWORK_PIDS` · `HOUGE_EXTWORK_SIZE_CAP_MB` · `HOUGE_EXTWORK_SCRATCH_DIR` · `HOUGE_EXTWORK_CLONE_TIMEOUT_MS` · `HOUGE_EXTWORK_STAGE_TIMEOUT_MS` | External workspace | Deleted ([ADR 0023 amendment](../decisions/0023-external-workspace.md)) |
| `HOUGE_OMP_VERSION` · `HOUGE_OMP_VERSION_ALLOW` | The omp version pin and its allow-list | Removed 2026-10-07 (no hard-coded runtime versions): any version omp reports runs; see LLM runtime above |

`HOUGE_JEV_SHADOW_ENABLED` was removed with the live intent shadow (2026-10-06; ADR 0033). Secrets with no consumer: `KIMI_API_KEY`, `GEMINI_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN` (see [Secrets firewall](#secrets-firewall-adr-0015-phase-1)).

These were documented here but unread even before the cutover, and their rows are gone too:
`HOUGE_LLM_PROVIDER`, `HOUGE_CLAUDE_MODEL`, `HOUGE_CLAUDE_WRITER_MODEL`,
`HOUGE_CLAUDE_REVIEWER_MODEL`, `HOUGE_CLAUDE_TIMEOUT_MS`.

## Clean room (sealed runs, ADR 0034 11.1 — runtime landed 2026-10-28; selected by Stage 4A standing approval)

Not configurable; recorded here so an operator knows what a sealed command can and cannot do. A command runs in the clean
room only when the validated execution record carries `executor: "cleanroom"` (Stage 4A selects it for a scheduled command's fourth approved run and for every standing use; see Standing approval).

- **Directories:** a fresh empty room (cwd, the only writable place; the room path itself cannot be re-created once removed)
  and a fresh empty home holding only the profile sidecar `cleanroom.sb`, both under `<cache>/cleanroom/`, removed after the
  run; a leftover older than one hour (or twice `HOUGE_OMP_SHELL_TIMEOUT_MS`) is swept on the next sealed run.
- **Environment (exactly six):** `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `LANG=C.UTF-8`, `HOME`/`CURL_HOME`/`XDG_CONFIG_HOME` =
  the fresh home, `TMPDIR` = the room. Nothing is inherited from the daemon.
- **Network:** TCP egress only. No IPv6 egress (the only way to close IPv4-mapped loopback), no UDP of any kind (no raw
  DNS, no broadcast/multicast), no connection to any address this host owns (loopback in every spelling, the LAN address),
  no Unix socket but the resolver's (`/private/var/run/mDNSResponder`), no listening. Other LAN hosts stay reachable.
- **Processes:** only the binaries in `CLEANROOM_EXEC_ALLOW` (`src/omp/seatbelt.ts`: bash, curl, env, nice, date and a
  short list of text tools; 32 entries) may exec; `perl`, `python3`, `ruby`, `script`, `screen`, `osascript`, `nc`,
  `openssl` cannot. All Mach lookups are denied. Known non-file surface not covered: Mach operations other than lookup,
  `sysctl` reads.
- **Reads:** `/usr` (not `/usr/local`), `/bin`, `/System`, `/private/etc/ssl`, the time-zone files (the room's clock is
  the host's), `/dev/null`, the room, the home. Not `/Library`, not `$HOME`, not `/private/tmp`, not the daemon cache.
- **Background processes (reading A, Paco 2026-10-28):** a command's own bytes can leave a `set -m … &` orphan behind. It
  cannot write anywhere, read anything new or reach a local service, and it is killed if its cwd is still the room; one
  that leaves the room keeps TCP egress until it exits (CPU-bounded by `ulimit -t 600`, not wall-bounded). Nothing
  enforces "no background processes"; the approval card states it as a condition.
- **Audit:** the `tool_finished` ledger event of a sealed call carries `executor: "cleanroom"` and
  `cleanroom: { ran, torn_down, tampered, escaped, exit_code, truncated, check_failed, room, reason }` (booleans, an exit code and short reason codes, never bodies), on success, failure, timeout and cancel.
  Incident kinds: `cleanroom_sweep`, `cleanroom_unavailable`, `cleanroom_setup`, `cleanroom_invalid`,
  `cleanroom_tampered` (pre-spawn or post-run), `cleanroom_check_failed`, `cleanroom_teardown_failed`, plus the shell
  tool's `shell_escaped` (`source: pipe | orphan_scan | both`).
- **Gate:** `node scripts/live-gate-cleanroom-runtime.mjs` (23 lines; PASS requires HTTPS 200 from a sealed run; offline
  → INCONCLUSIVE, exit 2).

## Standing approval (Stage 4A, ADR 0034 11.2 to 11.3)

**No environment variable.** Durations are code constants (`src/decisions/standing-approval.ts`, and `STANDING_STREAK` in `run-store.ts`). Not configurable; recorded here so an operator knows what stands and how to end it.

- **The rule:** three distinct consumed approvals of the same key (schedule, chat, byte-identical command fingerprint) from three distinct scheduled runs make it a candidate; the fourth runs sealed in the clean room; the grant is automatic when every fact is true (`succeeded`, exit 0, not truncated, ran, torn down, not tampered, not escaped, check not failed, run completed, report delivered). One use per run (store CAS); 30-day expiry; deny block 30 days; a streak or candidate idle 30 days is ended; a sealing row with no call facts ends at 24 h. No credit is earned for an approval consumed while the chat's transcript is hostile; clean-room availability is checked at trial selection and at every use.
- **What Paco sees:** the fourth card's "Why:" line (verbatim `STANDING_TRIAL_LINE`); the grant card with Revoke; `/schedule` → "常驻批准" with `#N label · schedule · 到期 date` and one Revoke each; a `/changes` row (`standing_end:<standing_id>`, topic `standing_log`) for `sealed_trial_failed`, `denied`, `expired`, `stale`, `mismatch`, written when the grant ends so each ending is listed once. A broken seal on a use (`tampered_use`) or a use with no readable clean-room facts (`unverified_use`) ends the grant with an urgent card (`standing_unverified:<id>` for the latter) and no `/changes` row.
- **Callback:** `dec:sa:<standing_id>:revoke` (the row's chat only, one-shot).
- **Intake denials:** `APPROVAL_CHAT_MISMATCH` (no reply on purpose, so a foreign chat cannot learn an approval id is live) and `STANDING_HOOK_FAILED` are handled denials; the poll loop advances.
- **Ledger events:** `standing_streak|sealing|sealed|granted|used|ended` (ids, reasons, counts, seal facts — never command bytes).
- **Incident kinds:** `standing_hook_failed` (deny hook SQL error: the resolution rolls back whole, the tap is refused with `STANDING_HOOK_FAILED` and Paco is told the standing approval may still be live — Revoke from `/schedule` or tap again), `standing_credit_failed` (a credit fault after a consume: the command ran, uncredited), `standing_evidence_failed` (a seal whose evidence re-read found a gap: the trial ended), `standing_card_failed` (a tamper end whose urgent card could not be queued), `standing_settle_failed` (keyed per standing row), `standing_sweep_failed`.
- **End reasons** include `tampered_use` and `unverified_use` (see above).
- **Tables:** `standing_approvals`, `standing_uses`.
- **Gate:** `node scripts/live-gate-standing-approval.mjs` (15 lines; offline → INCONCLUSIVE exit 2; `--only` → PARTIAL exit 3, never a shipping PASS). Rollback: `node scripts/check-standing-rollback.mjs --old-dist …`.

