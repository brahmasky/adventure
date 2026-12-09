# Upgrade lane: Task 0 probe results (spec §9)

Run 2026-12-09 on Paco's Mac mini (darwin 24.6, x64), read-only against production. Spec:
`docs/superpowers/specs/2026-12-09-upgrade-lane-design.md` Rev 0.3 §9. Production binaries before and after: omp 19.4.8
(sha256 `589c8da4…`), codex-cli 0.169.1, Claude Code 2.1.327, agy 1.5.27; all unchanged afterwards. Scratch dir:
`/private/tmp/claude-501/-Users-xiaochuan-Projects-adventure/3c45c989-e0d5-44ad-87b7-c74e8c8bb9a9/scratchpad/task0/` (large
downloads removed at the end; notes kept). Nothing was committed.

## 1. Candidate fetch

### 1a. omp: works, checksum verified
- `curl -s https://api.github.com/repos/can1357/oh-my-pi/releases/latest` (no auth) -> `tag_name v19.4.9`. Assets:
  `omp-darwin-x64` (308 231 840 B), `omp-darwin-arm64`, linux/windows variants, `SHA256SUMS.txt`, `SHA256SUMS.txt.p7s`
  (a signature of the sums file), `LICENSE`, the browser-relay zip. The host is x64, so the asset is `omp-darwin-x64`.
- Download of the 308 MB asset: 30 s. `shasum -a 256 omp-darwin-x64` = `52d2b2e6…5f82`, equal to the line in
  `SHA256SUMS.txt`. The sums file is fetched from the same release origin, so it proves integrity, not provenance; the
  `.p7s` is the provenance leg (not verified here: needs the vendor's signer; the spec should say which of the two it relies on).
- `chmod +x`, then `<scratch>/omp --version` -> `omp/19.4.9` in 2.8 s. `ls -la ~/.omp ~/.omp/natives` before and after:
  **identical** (only `natives/19.4.8` exists). `--version` does not extract natives; the extraction happens on the first
  real start (the 19.4.8 incident). The candidate check must therefore run a real turn (smoke) to find out whether the
  candidate can load its natives under the planner sandbox, and must expect a new `~/.omp/natives/19.4.9/embedded-<hash>/` (about
  150 MB `pi_natives.darwin-x64.node`; hash is embedded in the binary, 19.4.8 = `68232b46da62a733`).
- The production file is a plain Mach-O (307 075 744 B, mtime 7 Dec 17:46) replaced by omp's own self-update, so the
  lane's `rename`-over install is the same shape as omp's own.
- Vault store across 19.4.8 -> 19.4.9: `~/.omp/profiles/houge-vault/agent/agent.db` `auth_schema_version` = 8 (read-only
  query); the candidate's bundled `SCHEMA_VERSION` constant (`var Pit = 8`) equals production's (`var kot = 8`).
  **No vault migration for this pair.** A bump is detectable by the same `strings | grep` before promote.
- Conclusion: omp `latest()` + `fetchCandidate()` + checksum verify work with plain curl; the real-start natives extraction is
  the part only a smoke can check.

### 1b. codex and Claude Code: work, integrity from the registry
- `npm i --prefix <scratch>/codex @openai/codex@latest --no-audit --no-fund` (cwd `/`): 5 s, 2 packages. Version 0.175.0
  (global: 0.169.1). `npm view @openai/codex dist.integrity` =
  `sha512-sKjmKQxqx9+m5pQGuh1jfEQpr9J2e5mDd12tIeppLpQmNMVOeNBaX/fjUxzMEw5IXtIBod/HMCQxezB2nNn7pw==`.
  Tree: `node_modules/@openai/codex/bin/codex.js` (the launcher) and
  `node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex` (the native binary; sha256 `02028…06b7`),
  beside `codex-code-mode-host`, `codex-path/rg`, `codex-resources/`. The platform package is an optionalDependency aliased
  `npm:@openai/codex@0.175.0-darwin-x64`; its integrity is in the lockfile (`package-lock.json`), not in `npm view` of
  the main package, so the spec's "verify registry integrity" must read the lockfile for the native leg. Whole install 380 MB.
  `<scratch>/codex/node_modules/.bin/codex --version` -> `codex-cli 0.175.0`.
  Global layout is the same: `/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-x64/vendor/...`;
  `/usr/local/bin/codex -> ../lib/node_modules/@openai/codex/bin/codex.js`.
- `npm i --prefix <scratch>/claude @anthropic-ai/claude-code@latest`: 4 s, 2 packages, version 2.1.337 (global 2.1.327),
  `dist.integrity` = `sha512-JuH7xI6IzMtpOGblBFQMN9kAWw9WHT5HV8qkg2ITNAjV/57NdLyGASQAfm01lNDl5tnRcP1DHnB+m+sVmQ4GCw==`.
  **Layout differs from the global one the spec table describes** (global: `bin/claude.exe` 369 MB native inside the wrapper
  package). New layout: wrapper `@anthropic-ai/claude-code` (with `cli-wrapper.cjs`, `install.cjs`) plus platform package
  `@anthropic-ai/claude-code-darwin-x64/claude` (426 MB), and `bin/claude.exe` is a **hard link** (link count 2) to it, made by
  `install.cjs`. npm printed "install-scripts … 1 package has install scripts not yet covered by allowScripts
  (postinstall: node install.cjs)": a newer npm gates postinstall. The hard link nevertheless existed, so the platform
  package does the work; the lane must not depend on postinstall and must run `claude --version` on the scratch tree to
  confirm. `…/.bin/claude --version` -> `2.1.337 (Claude Code)`.
  Consequence for `install()`: the installed global tree (2.1.327) has only `bin/claude.exe` (369 MB) inside the wrapper
  package, while 2.1.337 puts the native in a sibling platform package; swapping one directory by `rename` must carry both,
  and the layout of the *next* release can differ again, so the registry must verify `--version` on the scratch tree.
- Global install unchanged after: `codex --version` 0.169.1, `claude --version` 2.1.327; symlinks
  `/usr/local/bin/{codex,claude}` unchanged (18 Nov).
- Conclusion: scratch `npm i --prefix` is a clean fetch path for both; the good-artifact unit is the whole prefix tree
  (codex 380 MB, claude 414 MB); both have a native platform package that must be inside the swapped unit.

### 1c. agy: `agy update` is the only documented fetch path; there is no versioned download
- `agy help` lists `update   Update CLI` and `install   Configure environment paths and shell settings` (not a version
  installer); `agy update --help` prints only "Usage of update:" (no flags, no version argument).
- The binary's strings carry an updater service (`antigravity-cli-auto-updater-974169037036.us-central1.run.app`), a
  `--release_base_url=` flag, `update_status_*.tmp`, "Last check was less than 15 minutes ago, skipping update (under lock)",
  and `AGY_CLI_DISABLE_AUTO_UPDATE`. Not exercised (would change the binary). The service URL is a candidate for a
  read-only `latest()`, but its protocol is unknown and unsupported by the vendor docs; do not rely on it without a probe
  the lane may not run (it could trigger an install).
- State: `~/.gemini/antigravity-cli/updater/update_status.json` = `{"success":true,"message":"Already on the latest version."}`;
  `last_check.timestamp` (0 B, mtime 9 Dec 13:15) is the 15-minute throttle; `update.lock`. Production is one file,
  `~/.local/bin/agy` (277 795 552 B, mtime 9 Dec 11:46). No versioned dir beside it under `~/.local/share` or
  `~/.gemini/antigravity-cli/bin` (that holds only `agentapi`, `webm_encoder`).
- **Finding: omp keeps its own agy copy**: `~/.omp/antigravity-cli/bin/1.5.25/agy` (273 MB) with
  `install.json {"version":"1.5.25","checkedAt":…}`, written 7 Dec 17:48 (omp's google-antigravity provider). It is a versioned
  install dir; it does not follow `~/.local/bin/agy` (1.5.27). The spec's tool table says agy has one path; there are two, and
  omp's copy is installed by omp 19.4.8, not by `agy update`.
- Conclusion: agy `inPlaceOnly` confirmed: no candidate can be fetched to a scratch path without running `agy update`
  against the production binary; the lane can only (a) let `agy update` run in place under the fence and check after, and
  (b) restore from a prior copy of the file taken beforehand (277 MB; `rename` of a saved copy works).

## 2. Self-update switches

| Tool | Key | Where | Evidence |
|---|---|---|---|
| omp | `update.auto` (boolean) | global `~/.omp/agent/config.yml` (151 B, `omp config path` -> `~/.omp/agent`) | `omp config list`: `update.auto = true`, and `omp config list --scope global` shows it is **set true in the global layer**, although the built-in default (bundled strings, `id: "update.auto" … default: false`) is false. This explains 19.4.8. Description: "Install omp updates in the background on startup; the next launch runs the new version". |
| omp | `startup.checkUpdate` (boolean, default true) | same | "Check for omp updates on startup"; only shows a notification (`showNewVersionNotification`). |
| omp | `update.channel` stable/canary; `marketplace.autoUpdate` off/notify/auto (plugins only) | same | `omp config list`. |
| codex | `check_for_update_on_startup` (top-level key of `~/.codex/config.toml`, boolean) | `~/.codex/config.toml` | present in the config schema strings of 0.169.1; the live config does not set it. A TUI notice, not a silent install; `codex update` is a manual subcommand. Also `CODEX_UPDATE_FROM_RELEASE` env string in the binary (not understood). |
| agy | env `AGY_CLI_DISABLE_AUTO_UPDATE` | process env only | in the binary's strings. `settings.json` holds only `colorScheme, model, trustedWorkspaces`; no update key found. `--settings` flag takes settings.json keys for one session. agy has a background auto-updater (`agy changelog` mentions "background auto-updater double-spawn race"). |
| Claude Code | `autoUpdates: false` | already set (spec) | not re-probed |

- Does `update.auto=false` cover the startup path? From omp's bundled code: in the interactive-startup function, `if (update.auto) runAutoUpdate(...) else
  { check -> notify only if startup.checkUpdate }`. So **false stops the background install on the interactive startup
  path**; I found no other caller of `runAutoUpdate` besides a hidden `auto-update` worker subcommand reached from it.
  Houge's omp children are rpc/print runs, not the interactive-startup function, yet the 19.4.8 update happened (omp has
  an interactive use too: `~/.omp/agent/terminal-sessions/ttys002`, the update log at `~/.omp/update/auto-update.json`
  mtime 18 Nov). The spec should therefore set `update.auto=false` in the global config **and** not rely on it: verify by
  identity before/after every omp start in the lane (drift detection, already §3). Also `omp update` is a manual command.
- `~/.omp/update/` holds `auto-update.json` (74 B), `auto-update.log` (543 B), `install.lock`: omp's updater state.
- Conclusion: omp switch = `update.auto=false` (one key; currently true: the lane's first act must set it, a vendor
  config edit that is Paco's/Tier A by the spec); codex = `check_for_update_on_startup=false` (notice only, optional); agy =
  env var, which Houge sets in the children it spawns but cannot set for an interactive Paco-run agy.

## 3. omp per-version and root state

`ls -la ~/.omp` (names, mtimes): `agent/`, `antigravity-cli/` (7 Dec 17:48), `cache/`, `credential-key.lock` (7 Dec 17:47, 0 B),
`debug/`, `gpu_cache.json`, `install-id`, `logs/`, `natives/` (7 Dec 17:47), `profiles/`, `run/` (7 Dec 17:47), `update/`.
Written on 2026-12-07 or later (find -newermt, excluding sessions):
- `natives/19.4.8/embedded-68232b46da62a733` (per-version, the 19.4.8 denial)
- `run/daemon/{daemon.db(+wal,shm), daemon.lock, daemon.sock.bind.lock, launch.claim(.lock), touch.sock.bind.lock, token, modules/}`
  (omp's shared daemon; 7 Dec 17:47 started by 19.4.8; `run/daemons/<hash>/` older)
- `run/session-owners/*.lock` and `*.draft.json` (787 entries, 9 Dec 12:55)
- `credential-key.lock`, `antigravity-cli/bin/1.5.25/` + `install.json` + `install.lock`, `antigravity-cli/gemini/`
- `agent/{agent.db, models.db, history.db}` (+wal/shm), `agent/codex-client-version.json` (7 Dec 17:47: omp records a codex client
  version), `agent/last-changelog-version` (6 B), `agent/cache/composer.db`, `agent/terminal-sessions/ttys002`
- `cache/github-cache.db`, `logs/omp.<date>.<pid>.log`
- profiles: `profiles/houge/{agent,logs,debug}` (the planner profile), `profiles/houge-vault/vault.out.log` (7.8 MB, live),
  `profiles/houge-gateway/logs`. `profiles/houge` has `agent.db` (0 B, 30 Sep) and `run/`.
- From omp's bundled strings (`strings ~/.bun/bin/omp | grep -E "\.omp/|session-owners|natives"`), root-level paths omp 19
  writes: `~/.omp/natives/<version>/embedded-<hash>/` (nativesDir; "Loaded …, which reports @oh-my-pi/pi-natives@X, but this
  loader is @Y. omp was upgraded to Y while this session was running"), `~/.omp/agent/{sessions,agents,managed-skills,config.yml}`,
  `~/.omp/cache/github-cache.db`, `~/.omp/wt`, `~/.omp/ghidra`, `~/.omp/browser-relay/extension`, `~/.omp/reports`,
  `~/.omp/models.db` (legacy), `~/.omp/run/{daemon,session-owners}`, `~/.omp/update/`, `~/.omp/antigravity-cli/bin/<agyver>/`.
- **New for the spec's fence and rollback:** (1) `natives/<v>` accumulates per version (150 MB each): the lane must prune old
  ones only after the next good version. (2) `run/daemon` is a long-lived shared omp daemon with its own db and socket:
  a new binary talking to a daemon started by the old version is a skew surface (untested; the 19.4.8 failure included
  session-owner locks). (3) The vault store has `auth_schema_version=8` in both versions: no migration for 19.4.8 -> 19.4.9, so
  §5.3's mandatory restore is not needed for this pair, but the lane must compare the constant for every candidate
  (strings grep of the downloaded file, no need to run it).

## 4. Vault and gateway (documented, nothing measured live)

- Plists (`deploy/launchd/*.plist.template`; live copies in `~/Library/LaunchAgents/`):
  vault `__OMP_BIN__ --profile houge-vault auth-broker serve --bind=127.0.0.1:18765`; gateway
  `__OMP_BIN__ --profile houge-gateway auth-gateway serve --bind=127.0.0.1:18766 --clients=<profile>/clients.json`;
  both `RunAtLoad`, `KeepAlive=true`, `ThrottleInterval=10`, logs `vault.out.log`/`gateway.out.log`. `__OMP_BIN__` =
  `/Users/xiaochuan/.bun/bin/omp` (the production file: replacing it affects only the next start). Daemon plist: `KeepAlive`,
  `ThrottleInterval=10`, `ExitTimeOut=40`.
- `launchctl list`: vault pid 25563 and gateway pid 24970 last exit 143 (SIGTERM from the 7-8 Dec restarts), daemon pid 39754.
  The vault and gateway have been running since before the binary on disk changed? They run whatever binary was loaded at
  their last start; `pgrep` of those pids is not probed here. The README says "An omp upgrade restarts both agents (the
  gateway's `/healthz` version must equal `omp --version`, else `omp_gateway_version_skew`)".
- Restart order from the README: vault first (stop vault before any store copy; start vault; then gateway). A vault
  token rotation needs a gateway restart (gateway resolves the token once at serve start). README step "Stop" =
  `launchctl bootout gui/$(id -u)/com.houge.omp-vault`, start = `launchctl bootstrap gui/$(id -u)
  ~/Library/LaunchAgents/com.houge.omp-vault.plist`. Both bootout and bootstrap with `KeepAlive` are the documented
  forms; `kickstart -k` is used for the daemon (SIGTERM, `ExitTimeOut=40`, in-flight chat turns fail `planner_exit`).
- Backup before a vault restart (README google-drop procedure): stop vault, then
  `mkdir -p -m 700 ~/.omp/backup-google-drop && cp -p ~/.omp/profiles/houge-vault/agent/agent.db* ~/.omp/backup-google-drop/`;
  restore = bootout, remove current `agent.db-wal`/`-shm`, copy back, bootstrap. While the vault is down every omp leg fails
  and `omp_gateway_down` pages at the next check ("expected").
- Health checks (`src/omp/omp-gateway-health.ts`): `GET {gatewayUrl}/v1/models` (bearer), `GET {vaultUrl}/v1/healthz`,
  `GET {gatewayUrl}/healthz` (returns the version), 5 s each; the version must equal the planner's `omp --version`.
- Not measured live (rule): vault/gateway restart time, the fence's safe-point wait. Evidence from history only:
  the gateway's `/healthz` poll in the README gate ("polls the gateway (up to 30 s)"); `ThrottleInterval=10` is the floor on a
  crash-restart. Conclusion for the spec: budget >= 10 s for vault restart + >= 10 s for gateway (throttle) + poll up to 30 s;
  the spec's own measurement of the fence acquisition on a busy daemon remains open and needs a quiet-window run.

## 5. Gate durations (history only; no gate was run)

History is thin: no gate script prints its own duration, and no `progress.md` or `sessions.md` line records one for these four.
What exists:
- `live-gate-omp.mjs --smoke`: runs cases `[1, 3, 6, 13, 22]` (`SMOKE_CASES`), one real planner turn each (cases 1, 3, 6, 13) plus
  a distill (22), with `--timeout-s` default **900 s per case** (`timeoutS: 900`; turns poll once per second). One recorded turn
  in sessions.md: "turn 15.3 s" (older gate on the same planner path), "6 s / 280 s clips" are media, not this gate. From
  the 9 Dec scratch logs: `smoke.log` (a failing run) ended 12:02:49 and the next run's log ended 12:17:49, exactly 900 s later,
  consistent with one case sitting on its full per-case timeout; the passing run `smoke-agy.log` (12:48:38) has no timing.
  **Estimate (not measured): 2-5 min on a good run, hard ceiling 5 x 900 s = 75 min.** The lane needs its own
  per-tool budget; it should pass `--timeout-s 180` (an assumption to confirm in a quiet-window run).
- `live-gate-credential-isolation.mjs`: no per-case timeout constants beyond `AbortSignal.timeout(15_000)` on HTTP, a
  15 s SIGKILL on children, a 12 s flush sleep (usage flush every 10 s), and a 40 x 1 s poll for the grant re-read.
  The five back-to-back runs of 9 Dec (`credgate.log` .. `credgate5.log`) ended 12:51:44, 12:52:41, 12:53:51, 12:54:51,
  12:55:59: spacing 57-70 s, which includes my edit time, so **ceiling about 60-70 s with turns** (3 provider turns:
  anthropic, openai-codex, kimi-code, each "answered=true"); `--no-turns` skips the turns.
- `live-gate-google-via-agy.mjs` (agy legs): `spawnOneShot` with `HOUGE_OMP_ONESHOT_TIMEOUT_MS` default **120 000 ms** per
  one-shot, `fetch` timeouts 15 s and 20 s. Back-to-back logs: `gate-agy4` 11:47:10, `gate-agy5` 11:53:30, `gate-agy6` 12:50:41
  (not consecutive). Estimate: tens of seconds to ~2 min; ceiling = lines x 120 s.
- agy self-test: `AGY_SELFTEST_CALL_MS = 45_000` per call; `VERSION_MS = 10_000`; checks = `settings, version, a, b, c`
  (`AGY_SELFTEST_CHECKS`); `affordable()` needs `deadline - now >= 45 s + 5 s`; unavailable cooldown 10 min.
  Measured on the ledger (see 7): wall ~10 s because a, b, c run in parallel.

## 6. codex writer argv and one scratch run

- Writer argv (`src/capabilities/coding-agent.ts`, `buildCodexWriteArgs`, called by `createSelfWriteCodexAdapter`):
  `codex exec --json --sandbox workspace-write -C <worktree> [-m <model>] -` with the task on stdin (`input: task`),
  `cwd: worktree`, `maxBuffer` 32 MB, timeout `HOUGE_CODEX_TIMEOUT_MS` default 240 000 ms, env =
  `buildChildEnv(HOUGE_CODEX_ENV_PASSTHROUGH)` (allowlist PATH, HOME, TERM, LANG, USER) + `TMPDIR=<cache>/children`.
  No bypass flags. The read-only consult is `exec --sandbox read-only -C <wt> -o <out> [-m] -`; the diff reviewer is
  `exec --json --sandbox read-only -` (`diff-reviewer.ts:281`). `HOUGE_CODEX_BIN` (default `codex`) picks the binary: the lane
  can run the writer check against a scratch candidate by setting it.
- Run (scratch codex 0.175.0, tiny git repo with `fruit.txt` = "apple"): isolated `CODEX_HOME=<scratch>/codex-home` holding a
  symlink to the real `auth.json` (no token copied) and a config holding only the first four non-secret lines of the real
  config (personality, model, reasoning effort, approvals_reviewer), so the real `~/.codex/config.toml` is not touched
  (its sha256 verified equal before and after).
  `time env -i PATH HOME TERM LANG USER TMPDIR=<scratch>/tmp6 CODEX_HOME=… <scratch>/codex/node_modules/.bin/codex exec --json
  --sandbox workspace-write -C <scratch>/repo6 - < task.txt` where task = "change the word apple to pear in fruit.txt".
  Exit 0, **wall 12.5 s**, JSONL events: thread/turn started, 2 command_execution, 2 file_change, 2 agent_message,
  `turn.completed` with a `"usage"` line (what the writer keeps for telemetry).
  Diff: `-apple` / `+pear` in `fruit.txt`. Stderr: a warning that the thread "is configured to ask a human for approval"
  (from the copied `approvals_reviewer` line, harmless in exec).
- Conclusion: the writer check on a candidate codex works with its own login only (no live-repo or token beyond
  `auth.json`); the 0.169.1 -> 0.175.0 jump runs the production argv shape. Budget 15-30 s plus a bigger margin
  for a real repo; the lane's fixture check is not the full self-write pipeline (worktree, gates, telemetry parse).
  Note the check ran with the vendor's real auth file via symlink: the lane's own run will use the production HOME.

## 7. agy in-place check duration (ledger history)

`sqlite3 -readonly houge.sqlite` over `ledger_events` (`event_type='llm_attempt'`, `role='probe'`, `provider='agy-cli'`):

| occurred_at (UTC) | latency_ms | outcome | model | correlation |
|---|---|---|---|---|
| 2026-12-09 02:15:44 | 9373 | ok | gemini-4-neon | probe:136d… |
| 2026-12-09 02:15:34 | 5613 | ok | gemini-4-hydrogen | probe:baa4… |
| 2026-12-09 01:57:26 | 10055 | ok | gemini-4-hydrogen | agy_selftest:a5db… |
| 2026-12-09 01:57:23 | 6497 | ok | gemini-4-hydrogen | agy_selftest:a5db… |
| 2026-12-09 01:57:21 | 5153 | ok | gemini-4-hydrogen | agy_selftest:a5db… |

Only five rows exist (not twelve); min 5.2 s, max 10.1 s, mean 7.3 s. The three self-test rows end at 21.95 / 23.30 / 26.86 and have
latencies 5.15 / 6.50 / 10.06 s, so all three started at 01:57:16.80: parallel, **wall about 10 s** (plus `agy --version`
up to `VERSION_MS` 10 s and the settings check). The `agy_selftest` ledger event: `{"version":"1.5.27","ok":true,"exercised":true,"model":"gemini-4-hydrogen"}`.
- Budget for the in-place check under the fence: about 10-25 s typical; hard bound 10 s (version) + 45 s (a/b/c in parallel)
  = 55 s, so the fence's agy leg should allow 60 s, not more. The fence acquisition time on a busy daemon is not
  measurable from history and stays open.

## Summary: what each probe means for the spec

| Probe | Result | Meaning for the spec |
|---|---|---|
| 1a omp fetch | v19.4.9 via GitHub API; 308 MB in 30 s; sha256 matches `SHA256SUMS.txt`; `--version` ok; no new `~/.omp` dirs | fetch + verify works; `--version` does not prove natives load, only a real smoke does; `.p7s` signature exists for provenance |
| 1b codex / claude | 0.175.0 / 2.1.337 into scratch in 5 s each; integrity from `npm view` (main pkg) and the lockfile (native pkg); global unchanged | good-artifact unit = whole prefix; Claude Code's new layout (platform pkg + hard-linked `bin/claude.exe`) differs from the installed one; install must carry the platform pkg; npm gates postinstall |
| 1c agy | `agy update` only; no version arg; updater URL + `--release_base_url` exist but unprobed; **omp keeps a second agy at `~/.omp/antigravity-cli/bin/1.5.25/agy`** | agy `inPlaceOnly` confirmed; rollback = a saved copy of the 277 MB file; spec table must list the second agy copy |
| 2 switches | omp `update.auto` (currently **true** in the global config, default false) and `startup.checkUpdate`; codex `check_for_update_on_startup`; agy env `AGY_CLI_DISABLE_AUTO_UPDATE` (no settings key) | set `update.auto=false` first; still verify by identity drift; agy can only be controlled for Houge's own children |
| 3 omp state | per-version `natives/<v>` (150 MB), shared `run/daemon`, `run/session-owners`, `antigravity-cli/bin/<v>`; vault `auth_schema_version` 8 = 8 | prune natives after a good version; test daemon skew; no vault restore needed for 19.4.8 -> 19.4.9 but compare the constant per candidate |
| 4 vault/gateway | restart order vault then gateway; `ThrottleInterval` 10; health = `/v1/models`, `/v1/healthz`, `/healthz` (version must equal planner's); backup = stop vault, `cp -p agent.db*` | budget >= 40 s for the pair; fence acquisition time still unmeasured (needs a quiet window) |
| 5 gate durations | not recorded anywhere; smoke per-case timeout 900 s (cases 1,3,6,13,22), credential gate about 60-70 s, google-via-agy one-shot 120 s | per-tool budgets are estimates; do one quiet-window measured run before fixing numbers |
| 6 codex writer | argv `exec --json --sandbox workspace-write -C <wt> [-m] -`; scratch 0.175.0 run: exit 0, 12.5 s, diff apple -> pear | writer check on a candidate is cheap and works with the vendor login; set `HOUGE_CODEX_BIN` to the scratch binary |
| 7 agy check | 5 rows, 5-10 s per call, 3 calls in parallel: about 10 s wall; hard bound 55 s | give the in-place check 60 s under the fence |
