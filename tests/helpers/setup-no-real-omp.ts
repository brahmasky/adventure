import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll } from "vitest";
import { setDaemonDataDir } from "../../src/run/daemon-tmp.js";
import { NO_OMP_BIN, STUB_MARKER } from "./omp-env.js";

// Every test file starts unable to reach a real omp or agy (both may be on the developer's PATH).
// 1. HOUGE_OMP_BIN points at a path that is never an executable (suites that want the fake set it).
// 2. Code that resolves its config from an INJECTED env object (reviewDiff({env}), buildOmpPanelSeats,
//    tickSeat, buildMediaCall) falls back to the bare names `omp` / `agy`, looked up on PATH — so PATH
//    starts with a dir of stubs that print a marker to stderr and exit 1. A spawned CLI inherits both.

process.env.HOUGE_OMP_BIN = NO_OMP_BIN;
// Jev (ADR 0029): no suite may reach api.typesafe.ai; an un-stubbed client must see no_key.
delete process.env.TYPESAFE_API_KEY;
// The daemon's live HOUGE_JEV_ENABLED (the one flag that arms the front door) must not arm triage in suites that never
// asked for it: a suite that wants it sets it itself. Inherited, it turned an unrelated daemon test red (2026-10-08).
delete process.env.HOUGE_JEV_ENABLED;
// Daemon temp space (<data>/tmp, <data>/selfwrite: B13) defaults to the cwd, i.e. the repo: tests get a tmp data dir.
const dataDir = mkdtempSync(join(tmpdir(), "houge-test-data-"));
setDaemonDataDir(dataDir);
const savedDaemonTmp = process.env.HOUGE_DAEMON_TMP_DIR;
process.env.HOUGE_DAEMON_TMP_DIR = join(dataDir, "daemon-tmp"); // never the developer's ~/Library/Caches (round 2 N1)
// The grow zone (a git repo of skills) must never resolve to the developer's real ~/Library/Application Support/houge/grow.
const savedGrowDir = process.env.HOUGE_GROW_DIR;
process.env.HOUGE_GROW_DIR = join(dataDir, "grow");
// Guard: an override the resolver refuses (inside the data dir, say) silently falls back to the real path. A test must never create it.
const realGrowZone = join(homedir(), "Library", "Application Support", "houge", "grow");
const realGrowZoneExisted = existsSync(realGrowZone);
// omp's config root (ompRoot(env) = HOUGE_OMP_ROOT || ~/.omp): tests get a temp root, never the developer's real one.
process.env.HOUGE_OMP_ROOT = join(dataDir, "omp-root");
// The default login mode is `gateway`, so every omp spawn needs the client token file: a fixture token (never a real one)
// keeps the existing suites spawning. A test of the missing-token path points HOUGE_OMP_ROOT at its own empty dir.
const fixtureTokenDir = join(process.env.HOUGE_OMP_ROOT, "profiles", "houge-gateway");
mkdirSync(fixtureTokenDir, { recursive: true, mode: 0o700 });
writeFileSync(join(fixtureTokenDir, "houge-client.token"), "test-gateway-token-0123456789", { mode: 0o600 });
// Guard: any omp path that bypasses ompRoot() lands in the real ~/.omp. Only files Houge itself writes are compared
// (profile dir names, per profile agent/models.yml, houge-client.token, clients.json): omp's own DBs, logs and sessions are
// rewritten by the live daemon during a run and must not be.
function hougeWrittenSnapshot(root: string): string[] {
  const out: string[] = [];
  const profilesDir = join(root, "profiles");
  let profiles: string[] = [];
  try { profiles = readdirSync(profilesDir).sort(); } catch { /* no profiles dir: empty snapshot */ }
  for (const profile of profiles) {
    out.push(`profile:${profile}`);
    for (const rel of [join("agent", "models.yml"), "houge-client.token", "clients.json"]) {
      const file = join(profilesDir, profile, rel);
      let digest = "absent";
      try { digest = createHash("sha256").update(readFileSync(file)).digest("hex"); } catch { /* absent or unreadable */ }
      out.push(`${profile}/${rel}:${digest === "absent" ? "false" : "true"}:${digest}`);
    }
  }
  return out;
}
const realOmp = join(homedir(), ".omp");
const realSnap = hougeWrittenSnapshot(realOmp);
const stubDir = mkdtempSync(join(tmpdir(), "houge-stub-bin-"));
for (const name of ["omp", "agy"]) {
  const file = join(stubDir, name);
  writeFileSync(file, `#!/bin/sh\necho "${STUB_MARKER}:${name} $*" >&2\nexit 1\n`);
  chmodSync(file, 0o755);
}
const pathBefore = process.env.PATH;
process.env.PATH = `${stubDir}${delimiter}${pathBefore ?? ""}`;
afterAll(() => {
  if (!realGrowZoneExisted && existsSync(realGrowZone)) throw new Error(`a test wrote the real grow zone (${realGrowZone}): its HOUGE_GROW_DIR override was refused and fell back to the home default`);
  if (hougeWrittenSnapshot(realOmp).join("\n") !== realSnap.join("\n")) throw new Error("a test changed Houge-written files under the real ~/.omp: every omp path must go through ompRoot()");
  // Threads reuse process.env across files: restore PATH so stub dirs never pile up.
  if (pathBefore === undefined) delete process.env.PATH; else process.env.PATH = pathBefore;
  rmSync(stubDir, { recursive: true, force: true });
  if (savedDaemonTmp === undefined) delete process.env.HOUGE_DAEMON_TMP_DIR; else process.env.HOUGE_DAEMON_TMP_DIR = savedDaemonTmp;
  if (savedGrowDir === undefined) delete process.env.HOUGE_GROW_DIR; else process.env.HOUGE_GROW_DIR = savedGrowDir;
  rmSync(dataDir, { recursive: true, force: true });
});

// The real auth gateway and vault live on fixed local ports (18766, 18765): no suite may reach them. A request to either gets a
// healthy fixture, so the daemon's health monitor lets turns spawn; a suite that tests the monitor passes its own fetchImpl.
const realFetch = globalThis.fetch;
if (!(realFetch as { hougeGatewayGuard?: boolean }).hougeGatewayGuard) {
  const providers = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"];
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let u: URL | null = null;
    try { u = new URL(raw); } catch { /* relative or malformed: not ours */ }
    if (u !== null && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && (u.port === "18766" || u.port === "18765")) {
      const body = u.pathname === "/v1/models" ? { object: "list", data: providers.map((p) => ({ id: `${p}/m`, owned_by: p })) } : { ok: true, version: "0.0.0-test" };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  }) as typeof fetch & { hougeGatewayGuard?: boolean };
  guarded.hougeGatewayGuard = true;
  globalThis.fetch = guarded;
}
