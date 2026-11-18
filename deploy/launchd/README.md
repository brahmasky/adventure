# Running the Houge daemon under launchd (macOS)

The always-on daemon (`houge telegram-poll`, no `--once`) is a long-running
process that holds a long-poll connection to Telegram. **launchd** (macOS's
service manager) starts it at login and restarts it on crash — the "always-on"
guarantee. This is the production setup for the always-on Mac mini; the same
steps work on any macOS machine (e.g. this laptop, for verification).

> Linux host instead? Use a systemd user service running the same
> `npm run houge -- telegram-poll` command with `Restart=always`. The daemon
> code is identical; only the supervisor differs.

## Prerequisites

- `.env` filled in at the project root (Telegram token + user/chat ids — see
  [docs/reference/configuration.md](../../docs/reference/configuration.md)).
- Node + npm installed. Find the bin dir: `dirname "$(which node)"`
  (e.g. `/opt/homebrew/bin` on Apple Silicon, `/usr/local/bin` on Intel).
- **omp** (`@oh-my-pi/pi-coding-agent`, any current version; there is no pin) installed, and logged in three times on the
  vault profile (not `houge`, not the default one; see [omp vault and gateway](#omp-vault-and-gateway-adr-0032-51-m)):
  `omp --profile houge-vault auth-broker login anthropic`, `… kimi-code`,
  `… openai-codex`. launchd runs the daemon on the restricted PATH below, which usually
  does not include omp's bin dir (`~/.bun/bin`, for a bun install), so give the daemon
  omp's absolute path in `.env` ([LLM runtime — omp](../../docs/reference/configuration.md#llm-runtime--omp-adr-0032)).
  An absolute path is not enough on its own: omp's launcher is a `#!/usr/bin/env bun` script, so the
  plist's `PATH` must also contain the directory holding `bun` (`~/.bun/bin`). Without it every spawn
  fails `omp not runnable` (seen on the 2026-10-01 cutover). `setup-new-host.sh` puts the dirs of node,
  bun, omp, codex and agy on the plist's `PATH` (add more with `EXTRA_PATH=/a:/b`), and checks that omp runs
  and reports an `x.y.z` version (there is no pin); `bash deploy/launchd/setup-new-host.sh --check-only` runs only the checks and renders the plist
  to a temp file.
  Every spawn checks that omp runs and prints a version; one that does not is refused with an incident (`omp_unavailable`).
- `agy` (voice notes and every Gemini leg, [ADR 0032](../../docs/decisions/0032-omp-runtime-consolidated.md) 7.11) and `codex` (self-diagnose,
  self-write), also by absolute path in `.env` (`HOUGE_AGY_BIN`). agy signs in with its own Google login under `~/.gemini`
  (run `agy` once by hand). `~/.gemini/GEMINI.md` must not exist and agy's settings must hold no `permissions.allow` entry
  and no MCP server: the daemon checks before every agy call and otherwise switches every agy leg off (`agy_settings_widened`,
  `/agy` names the reason, `/agy clear` after the fix).

## omp vault and gateway (ADR 0032 5.1 m)

The model logins live in a vault (`omp --profile houge-vault auth-broker serve`, 127.0.0.1:18765) and every omp child
calls models through a gateway (`omp --profile houge-gateway auth-gateway serve`, 127.0.0.1:18766) with one scoped
client token. Both are launchd agents; the `houge` profile holds no login, and the daemon refuses planner turns if one
appears (incident `omp_planner_store_has_credentials`). Neither agent's env holds a secret (the gateway reads the vault
bearer from a file link; any same-user process can read another's env).

```bash
node scripts/omp-gateway-setup.mjs --check-only   # what it would do; changes nothing
node scripts/omp-gateway-setup.mjs                # token + clients.json + the two agents; idempotent; prints two launchctl lines
omp --profile houge-vault auth-broker login anthropic   # then kimi-code, openai-codex (Google goes through agy, not the vault)
```

The gateway grant is three providers (`anthropic`, `openai-codex`, `kimi-code`). A host set up before Google moved to agy
(spec 2026-11-18-google-only-through-agy §3.7) still holds `google-antigravity/*` in `clients.json` and a Google login in
the vault. Retire the grant first, after the merge and kickstart; the login last, by Paco's hand:

```bash
node scripts/omp-gateway-setup.mjs --grant   # narrows houge.models in clients.json; polls the gateway (up to 30 s) until Google is gone; no .env, no plist
```

`/status` shows `extra grant <provider>` while the gateway still lists a provider beyond the three (it fails the gates but
does not page or refuse turns). Then the vault login, in this order (the vault is stopped first, so the backup is a
consistent copy of a store nothing writes).

Run it in `bash` or `zsh` (not fish: open `bash` first), **one line at a time, and stop at the first error**. Pick a
moment with no run in flight: while the vault is stopped every omp leg fails, and the health monitor pages
`omp_gateway_down` ("vault down") at its next check; that page is expected and resolves after step 5. The backup path is
written out in full on every line (no shell variable), so a new shell or a rerun finds it.

```bash
# 1. Stop the vault agent (the drop script also refuses while it is loaded or a process holds the store).
launchctl bootout gui/$(id -u)/com.houge.omp-vault
# 2. Back up the stopped store (0700 dir, 0600 files; ~/.omp is denied to both sandboxes). On a rerun after step 3 has
#    run, skip this step: the backup already there is the pre-logout copy, and copying again would overwrite it.
mkdir -p -m 700 ~/.omp/backup-google-drop
cp -p ~/.omp/profiles/houge-vault/agent/agent.db* ~/.omp/backup-google-drop/
chmod 600 ~/.omp/backup-google-drop/*
#    Record the per-provider row counts, read-only.
sqlite3 -readonly ~/.omp/profiles/houge-vault/agent/agent.db "SELECT provider, COUNT(*) FROM auth_credentials GROUP BY provider"
# 3. Check the backup exists, then log out: a soft delete omp writes into the SQLite file directly (it sets
#    disabled_cause; the token stays until step 4). The logout runs only if the backup's agent.db is there.
test -f ~/.omp/backup-google-drop/agent.db && omp --profile houge-vault auth-broker logout google-antigravity
# 4. Hard-delete the logged-out rows: VACUUM, wal_checkpoint(TRUNCATE), 0 rows left for the provider, the other
#    providers' counts unchanged, the deleted values absent from agent.db, -wal and -shm. Prints counts only. Refuses
#    unless --backup names a dir holding agent.db; says "nothing to drop" (exit 0) when no row is left.
node scripts/omp-vault-drop-provider.mjs --provider google-antigravity --backup ~/.omp/backup-google-drop --yes
# 5. Start the vault agent again (its broker reloads the store; no copy of the old login stays in memory).
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.houge.omp-vault.plist
```

If step 3's logout refuses while the vault is stopped (omp's logout writing the store without the broker is read from
omp's code, not yet run that way): `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.houge.omp-vault.plist`,
then the logout line of step 3, then `launchctl bootout gui/$(id -u)/com.houge.omp-vault`, then continue at step 4. The
step 2 backup stays valid: it is the pre-logout copy the restore needs.

6. **Verify:** the other three providers' counts equal step 2's; `omp --profile houge-vault usage` lists no Google
   account; `checkGateway` ok (`/status`: `gateway ok · 3 providers · vault ok`, no `extra grant`); one real call per
   remaining provider (`HOUGE_ENV_FILE=<main>/.env node scripts/live-gate-credential-isolation.mjs`). Then delete the
   backup (`rm -r ~/.omp/backup-google-drop`).
7. **Restore**, if any step fails: `launchctl bootout gui/$(id -u)/com.houge.omp-vault`; remove the current
   `~/.omp/profiles/houge-vault/agent/agent.db-wal` and `agent.db-shm`; copy the backup back
   (`cp -p ~/.omp/backup-google-drop/agent.db* ~/.omp/profiles/houge-vault/agent/`); `launchctl bootstrap gui/$(id -u)
   ~/Library/LaunchAgents/com.houge.omp-vault.plist`.

**Rollback** (reverting the google-via-agy merge): `--grant` has no inverse. Put `google-antigravity/*` back into
`houge.models` in `clients.json` by hand: write the edited file to a temp file next to it (0600), then rename it over
`clients.json`, never edit in place; then restart the gateway. Before the revert, resolve every open `agy_*` incident
(`agy_containment_breach`, `agy_settings_widened`, `agy_unavailable`) with a passing `/agy clear` on the current code: the
reverted code has no `/agy clear` and pages those kinds as unknown incidents. After the vault step (Google's login gone), the reverted
code pages `missing google-antigravity` until the login is restored from the step 2 backup or logged in again.

Do not revoke the app at Google: omp's Antigravity login presents itself as the Antigravity IDE, so it very likely shares
Google's app entry with `agy`, and revoking it would sign agy (and voice) out. The grant is left to expire.

The script runs nothing under launchd. Paco runs the two lines it prints, vault first:
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.houge.omp-vault.plist` and the same for
`com.houge.omp-gateway.plist`. Cutover is staged (`HOUGE_OMP_LOGINS=staged`, then the irreversible store purge
`scripts/omp-store-purge.mjs`, then the default `gateway`); the plan names each step.

Before the agents are bootstrapped (step 3) and the staged gate runs:

- Stop every scratch vault or gateway left from a trial (anything bound to 18765 or 18766, e.g. a scratch `houge-vault`
  or `p4gw` process). Both plists bind those ports; a leftover makes the launchd agents crash-loop on the bind, or leaves
  the daemon talking to a process launchd does not own.
- Run the step-3 gate with `HOUGE_OMP_LOGINS=staged` in the shell (`HOUGE_OMP_LOGINS=staged node scripts/live-gate-credential-isolation.mjs --staged`): the mode leg compares against the env
  file, which names no mode until step 4.
- Look for `~/.omp/profiles/houge/agent/models.yml` and a profile `.env` (`profiles/houge/.env`, `agent/.env`). The routing
  write keeps a `models.yml` it did not write once as `agent/models.yml.pre-houge` (0600) before overwriting it, and the
  `local` rollback puts it back. A profile `.env` is not backed up: remove it before the purge (the staged gate warns on it,
  the purge's dry run reports it, and in `gateway` mode it refuses every planner turn).

- A vault token rotation needs a gateway restart (the gateway resolves the token once at serve start).
- An omp upgrade restarts both agents (the gateway's `/healthz` version must equal `omp --version`, else `omp_gateway_version_skew`).
- Regenerating the client token means deleting `clients.json` too: the script refuses a stale hash. The daemon copies the client token to `profiles/<planner profile>/agent/houge-gateway.token` (0600) wherever it writes the routing (boot, every planner preflight, one-shot, catalog); a new token takes effect at the next planner spawn, and a warm planner child keeps the old value cached until then. The copy is not a login: the store check and the purge ignore it, and `local` removes it.
- Rollback to `local` (`HOUGE_OMP_LOGINS=local`) is Tier C, Paco's decision: it reopens D11, and `HOUGE_OMP_ENV_PASSTHROUGH` must be
  set back to include `KIMI_CODE_OAUTH_HOST,KIMI_CODE_BASE_URL` (the default no longer carries them).

## Install

```bash
cd /path/to/adventure                      # the project root
npm install && npm run build               # the daemon runs built JS (dist/cli.js + dist/omp/, below)
PROJECT_DIR="$PWD"
NODE_BIN_DIR="$(dirname "$(which node)")"
mkdir -p logs                              # launchd writes daemon logs here

# Render the template into a real plist.
sed -e "s#__PROJECT_DIR__#${PROJECT_DIR}#g" \
    -e "s#__NODE_BIN_DIR__#${NODE_BIN_DIR}#g" \
    deploy/launchd/com.houge.daemon.plist.template \
    > ~/Library/LaunchAgents/com.houge.daemon.plist

# Load it (starts immediately because RunAtLoad is true).
launchctl load ~/Library/LaunchAgents/com.houge.daemon.plist
```

Verify it's running and watch the log:

```bash
launchctl list | grep com.houge.daemon     # shows PID + last exit code
tail -f logs/houge-daemon.err.log          # daemon logs to stderr
```

Send the bot a message — the first turn starts the chat's omp planner and is answered
with no manual poll. `npm run houge -- status` shows the daemon heartbeat (last poll,
last error). If the first turn replies that the planner is unavailable, check
`incidents` for `omp_unavailable`, `planner_start_failed`, `sandbox_unavailable`, `planner_crash_loop`,
`wrapper_mismatch` or `daemon_tmp_in_git_repo` (the start-time refusals). After a restart, `/status` in Telegram
shows the new pid and the boot migrations; `/changes` lists the background notices since.

Before kickstarting onto a new build that touches the runtime, run the real-omp smoke from
the project root; it never touches the running daemon:

```bash
HOUGE_ENV_FILE="$PWD/.env" node scripts/live-gate-omp.mjs --smoke
```

### What the build and the daemon put on disk

```
dist/cli.js                     CLI and daemon entry
dist/omp/extension/houge.js     the one extension the planner loads (policy hook + tool stubs; tsc output)
dist/omp/shell-wrapper.sh       the bash wrapper, copied by scripts/copy-omp-assets.mjs (hash-checked before use)
dist/omp/tools/*.json           the tool declarations, copied by scripts/copy-omp-assets.mjs (validated at boot)

<project>/omp/                  per-chat sessions/ and workspace/, bridge/ sockets, rendered planner.sb and
                                shell.sb, the omp profile config, per-chat system prompts
<project>/selfwrite/            self-write worktrees
<project>/backups/              database snapshots (ADR 0021)
~/Library/Caches/houge-daemon/  the daemon's temp root (media, codex out-files, agy workdirs), 0700
  children/                     every CLI child's TMPDIR
  cleanroom/                    sealed-run rooms (standing-approval trials); nothing else writes here
```

`<project>` here is the directory holding `houge.sqlite` (the working directory under
launchd). All of it is gitignored runtime state. The temp root must sit outside any git
repo: if an ancestor holds `.git`, boot raises `daemon_tmp_in_git_repo` and voice ingest
stays off. Override it only with an absolute path (see the configuration reference).

## Kill switch + revival (ADR 0018)

`/kill` (Telegram, allowlisted operator only) aborts every chat's omp planner, writes a
tombstone file — `houge.kill` at the project root — and stops the daemon. **KeepAlive will relaunch the process, but it PARKS
idle** (no polling, no runs) while the tombstone exists: launchd sees a healthy process,
the agent stays stopped across crashes, restarts, and reboots. `houge status` and other
read-only commands keep working while parked.

Revival is **manual by design** (nothing automatic can undo a kill):

```bash
cd /path/to/adventure                                # the project root
cat houge.kill                                       # who killed it, when, why
rm houge.kill
launchctl kickstart -k gui/$(id -u)/com.houge.daemon # restart the parked process (bash, zsh, fish)
```

`$(id -u)` rather than `$UID`: fish does not define `$UID`, and a bare `gui//com.houge.daemon`
just prints launchctl's usage. The parked process also leaves `houge.parked` beside the
tombstone; the invariant sweep reads it once after revival so the heartbeat gap is logged as a
deliberate park rather than opened as an incident, then the daemon removes it on its first good
cycle. Leave it alone — it is not a stop switch.

Related: `/disarm` writes `houge.disarm` (evolution + scheduler flags forced off, survives
restarts); `/rearm` deletes it — flags re-apply on the next restart (same `kickstart` as
above). See [ADR 0018](../../docs/decisions/0018-kill-switch.md).

## Uninstall

```bash
launchctl unload ~/Library/LaunchAgents/com.houge.daemon.plist   # SIGTERM → graceful stop
rm ~/Library/LaunchAgents/com.houge.daemon.plist
```

## Notes

- **Run built JS, not `tsx`:** the wrapper `exec`s `node dist/cli.js` so the daemon
  *is* the supervised process and launchd's SIGTERM reaches it. Running via
  `npm run`/`tsx` inserts wrapper processes that swallow the signal, so the daemon is
  hard-killed (exit 143) instead of shutting down gracefully. Rebuild (`npm run build`)
  after pulling changes.
- **After a build, restart.** Rebuilding `dist/` changes what the daemon loads next. A changed
  `omp/shell-wrapper.sh` fails every turn closed with `wrapper_mismatch` until a restart. Before a
  `kickstart`, check `houge.parked` and `houge.kill` (a silent daemon may be parked on purpose) and that no
  turn is in flight; afterwards verify the new pid and the boot migrations.
- **Auto-restart on crash:** `KeepAlive=true`. **Start at login:** `RunAtLoad=true`.
- **Graceful shutdown:** `unload` (or `kickstart -k`) sends SIGTERM. Chat turns run
  detached on the omp planners, so they do **not** finish: an in-flight turn and any
  queued turns fail `planner_exit` and the chat gets a reply saying so; each planner's
  process group is stopped. A non-turn run and a running self-write pipeline are finished,
  the notification outbox is flushed, and the daemon exits 0 (`ExitTimeOut=40s` headroom).
  The chat's transcript resumes on the next message. Check for an in-flight turn before
  restarting.
- **Single instance:** the daemon also takes a lockfile (`houge.daemon.lock`), so a
  stray second copy exits immediately instead of fighting launchd's instance over
  the Telegram long-poll (which would cause HTTP 409).
- **Restarts are safe for intake:** the durable Telegram offset means a restart resumes
  exactly where it left off — no message lost or double-processed. A turn the restart
  ended is not retried; resend it.
