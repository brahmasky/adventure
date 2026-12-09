// tests/omp/seatbelt.test.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// live sandbox-exec cases spawn many short processes (~4.5 s idle); the default 10 s timeout flakes under CPU load
vi.setConfig({ testTimeout: 30_000 });
import { plannerOmpRules, renderSeatbelt, writeSeatbeltProfiles } from "../../src/omp/seatbelt.js";
import { ENV_TEMPLATE_PATTERNS, HOME_CODE_CONFIG, HOME_INSTALL_TREES, HOME_SECRETS, OMP_PROFILE_STATE_DIRS, OMP_PROFILE_STATE_FILES, realpathOrSelf, writableExceptions, type PathContext } from "../../src/omp/protected-paths.js";

describe("Seatbelt profiles — floor A at the OS level (spec §3 L1a/L1b)", () => {
  const ctx = { home: "/Users/p", repo: "/Users/p/Projects/adventure", data: "/Users/p/Projects/adventure", ompProfile: "houge", ompRoot: "/Users/p/.omp", ompOtherProfiles: ["houge-vault", "houge-gateway"] };

  it("denies read and write of the grow dir and the backup folder in both profiles, grow outside repo and data (ADR 0035 G2, G4)", () => {
    const grow = "/Users/p/Library/Application Support/houge/grow";
    for (const p of Object.values(renderSeatbelt({ ...ctx, grow }))) {
      expect(p).toContain(`(deny file-read* file-write* (subpath "${grow}"))`);
      expect(p).toContain('(deny file-read* file-write* (subpath "/Users/p/Projects/adventure/backups"))');
    }
  });

  it("renders subpath denies for secret dirs and files alike (a file guess must never decide a secret rule), in both profiles", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    for (const p of [planner, shell]) {
      expect(p).toContain('(deny file-read* file-write* (subpath "/Users/p/.ssh"))');
      expect(p).toContain('(deny file-read* file-write* (subpath "/Users/p/Projects/adventure/.env"))');
      expect(p).toContain("(deny signal (target others))");
      expect(p).toContain('(deny process-exec (literal "/bin/launchctl"))');
    }
  });

  it("denies ~/.omp to both profiles; the planner is then given back only its own profile, in the order the policy needs (ADR 0032 5.1 m)", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    const root = "/Users/p/.omp"; const prof = `${root}/profiles/houge`;
    expect(shell).toContain(`(deny file-read* file-write* (subpath "${root}"))`);
    expect(shell).not.toContain(`(allow file-read* (subpath "${prof}"))`);
    const at = (needle: string) => { const i = planner.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const secret = at(`(deny file-read* file-write* (subpath "${root}"))`);
    const readProfile = at(`(allow file-read* (subpath "${prof}"))`);
    at(`(allow file-read-metadata (literal "${root}") (literal "${root}/profiles"))`);
    expect(readProfile).toBeGreaterThan(secret);
    const stateAllows = [
      ...OMP_PROFILE_STATE_FILES.map((f) => `(allow file-write* (regex #"^/Users/p/\\.omp/profiles/houge/${f}$"))`),
      ...OMP_PROFILE_STATE_DIRS.map((d) => `(allow file-write* (subpath "${prof}/${d}"))`)
    ];
    for (const a of stateAllows) expect(at(a)).toBeGreaterThan(readProfile);
    const lastStateAllow = Math.max(...stateAllows.map((a) => planner.indexOf(a)));
    // pins after the allows: the profile dir, agent/, and every state dir root cannot be renamed or replaced
    const pins = [prof, `${prof}/agent`, ...OMP_PROFILE_STATE_DIRS.map((d) => `${prof}/${d}`)].map((d) => `(deny file-write* (literal "${d}"))`);
    for (const pin of pins) expect(at(pin)).toBeGreaterThan(lastStateAllow);
    const lastPin = Math.max(...pins.map((x) => planner.indexOf(x)));
    // the read allow would reopen <profile>/.env and <profile>/agent/.env (omp loads them): credential and dotenv denies come back, scoped to the profile
    const reDeny = [`(deny file-read* file-write* (regex #"^${prof.replace(/[^A-Za-z0-9/_-]/g, ".")}/\\.([^/]+\\.)?[Ee][Nn][Vv]$"))`,
      `(deny file-read* file-write* (regex #"^${prof.replace(/[^A-Za-z0-9/_-]/g, ".")}(/.*)?/\\.[Ee][Nn][Vv]$"))`];
    for (const d of reDeny) expect(at(d), d).toBeGreaterThan(lastPin);
    const lastDeny = Math.max(...reDeny.map((d) => planner.indexOf(d)));
    expect(at(`(allow file-read* (literal "${root}/install-id"))`)).toBeGreaterThan(lastDeny);
  });

  it("allows nothing in ~/.omp beyond that: not the vault or gateway profiles, the shared agent dir, models.yml, config.yml, mcp.json or plugins", () => {
    const { planner } = renderSeatbelt(ctx);
    const allows = planner.split("\n").filter((l) => l.startsWith("(allow") && (l.includes("/.omp") || l.includes("\\.omp")));
    expect(allows.length).toBeGreaterThan(OMP_PROFILE_STATE_FILES.length);
    for (const l of allows) {
      for (const bad of ["houge-vault", "houge-gateway", "/.omp/agent", "models.yml", "config.yml", "mcp.json", "plugins"]) expect(l, bad).not.toContain(bad);
    }
    expect(planner).not.toContain('(allow file-write* (subpath "/Users/p/.omp"))');
    expect(planner).not.toContain('(allow file-read* (subpath "/Users/p/.omp"))');
  });

  it("refuses a planner profile that is empty, a path, or the vault or gateway profile (fail closed: it would grant read of the logins)", () => {
    for (const bad of ["", "../agent", "houge-vault", "houge-gateway", "a/b", "x y"]) expect(() => plannerOmpRules({ ...ctx, ompProfile: bad }), JSON.stringify(bad)).toThrow(/not allowed/);
    expect(() => renderSeatbelt({ ...ctx, ompProfile: "houge-vault" })).toThrow(/not allowed/);
    expect(() => plannerOmpRules({ ...ctx, ompProfile: "work", ompOtherProfiles: ["work"] })).toThrow(/not allowed/);
    for (const bad of ["Houge-Vault", "HOUGE-GATEWAY"]) expect(() => plannerOmpRules({ ...ctx, ompProfile: bad }), bad).toThrow(/not allowed/); // the volume is case-insensitive
    expect(plannerOmpRules({ ...ctx, ompProfile: "houge_2-b" }).join("\n")).toContain('(subpath "/Users/p/.omp/profiles/houge_2-b")');
  });

  /**
   * Allow lines of a rendered planner profile that this slice's contract does not grant: (1) any allow after the first `.omp`
   * secret deny that is not exactly one of the profile's own rules, (2) any allow anywhere the shell profile lacks, other
   * than the planner sessions root (a literal path, not derived from the code under test).
   */
  function strayAllows(planner: string, shell: string): string[] {
    const prof = "/Users/p/.omp/profiles/houge";
    const exact = new Set([
      '(allow file-read-metadata (literal "/Users/p/.omp") (literal "/Users/p/.omp/profiles"))', '(allow file-read* (literal "/Users/p/.omp/install-id"))',
      '(allow file-read* (subpath "/Users/p/.omp/natives"))', '(allow file-read-metadata (literal "/Users/p/.omp/run"))',
      '(allow file-read* file-write* (subpath "/Users/p/.omp/run/session-owners"))',
      `(allow file-read* (subpath "${prof}"))`,
      ...OMP_PROFILE_STATE_FILES.map((f) => `(allow file-write* (regex #"^/Users/p/\\.omp/profiles/houge/${f}$"))`),
      ...OMP_PROFILE_STATE_DIRS.map((d) => `(allow file-write* (subpath "${prof}/${d}"))`)
    ]);
    const lines = planner.split("\n"); const shellLines = new Set(shell.split("\n"));
    const secret = lines.indexOf('(deny file-read* file-write* (subpath "/Users/p/.omp"))');
    expect(secret).toBeGreaterThan(-1);
    const sessions = '(allow file-write* (subpath "/Users/p/Projects/adventure/omp/sessions"))';
    const isAllow = (l: string) => l.startsWith("(allow");
    return [...lines.slice(secret + 1).filter((l) => isAllow(l) && !exact.has(l)),
      ...lines.slice(0, secret + 1).filter((l) => isAllow(l) && !shellLines.has(l) && l !== sessions)];
  }

  it("the planner profile grants beyond the shell profile only its sessions root and, after the secrets, exactly its own omp profile rules", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    expect(strayAllows(planner, shell)).toEqual([]);
    expect(planner.split("\n").filter((l) => l.startsWith("(allow")).length).toBeGreaterThan(OMP_PROFILE_STATE_FILES.length + OMP_PROFILE_STATE_DIRS.length);
  });

  it("the stray-allow check fails on a re-emitted allow-default or $HOME write allow after the secrets, a profile-wide or agent/ write allow, and an allow before the secrets that the shell lacks", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    const lines = planner.split("\n");
    const secret = lines.indexOf('(deny file-read* file-write* (subpath "/Users/p/.omp"))');
    const inject = (at: number, bad: string) => [...lines.slice(0, at), bad, ...lines.slice(at)].join("\n");
    for (const bad of ["(allow default)", '(allow file-write* (subpath "/Users/p"))', '(allow file-write* (subpath "/Users/p/.omp/profiles/houge/agent"))',
      '(allow file-write* (subpath "/Users/p/.omp/profiles/houge"))', '(allow file-write* (regex #"^/Users/p/\\.omp/profiles/houge/.*$"))',
      '(allow file-read* (subpath "/Users/p/.omp/profiles/houge-vault"))']) {
      expect(strayAllows(inject(lines.length - 1, bad), shell), bad).toEqual([bad]);
    }
    const early = '(allow file-write* (subpath "/Users/p/Documents/x"))';
    expect(strayAllows(inject(secret, early), shell)).toEqual([early]);
  });

  it("renders every spelling of a root that is a symlink, so the canonical path a process opens is covered too", () => {
    const real = mkdtempSync(join(tmpdir(), "houge-sbroot-"));
    try {
      const link = join(real, "link"); symlinkSync(real, link);
      const rules = plannerOmpRules({ ...ctx, ompRoot: join(link, "omp") }).join("\n");
      expect(rules).toContain(`(allow file-read* (subpath "${join(link, "omp", "profiles", "houge")}"))`);
      expect(rules).toContain(`(allow file-read* (subpath "${join(realpathSync(real), "omp", "profiles", "houge")}"))`);
    } finally { rmSync(real, { recursive: true, force: true }); }
  });

  it("denies writes to the whole repo and re-allows only the workspace (and sessions for the planner), after the denies", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    for (const p of [planner, shell]) expect(p).toContain('(deny file-write* (subpath "/Users/p/Projects/adventure"))');
    const allowWs = '(allow file-write* (subpath "/Users/p/Projects/adventure/omp/workspace"))';
    expect(shell.lastIndexOf(allowWs)).toBeGreaterThan(shell.indexOf('(deny file-write* (subpath "/Users/p/Projects/adventure"))'));
    expect(planner).toContain('(allow file-write* (subpath "/Users/p/Projects/adventure/omp/sessions"))');
    expect(shell).not.toContain("omp/sessions");
  });

  it("keeps network allowed in both profiles — D12 chose Claude Code posture for shell", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    expect(planner).not.toContain("(deny network");
    expect(shell).not.toContain("(deny network");
  });

  it("escapes quotes and backslashes so a crafted path cannot break out of the profile string", () => {
    const { shell } = renderSeatbelt({ ...ctx, home: '/Users/p"x\\y' });
    expect(shell).toContain('/Users/p\\"x\\\\y/.ssh');
  });

  it("renders a not-yet-existing dotted secret dir as subpath so it cannot fail open while absent", () => {
    const { shell } = renderSeatbelt(ctx);
    expect(shell).not.toContain("(literal \"/Users/p/.ssh\")");
    expect(shell).toContain('(deny file-read* file-write* (subpath "/Users/p/.config/gcloud"))');
  });

  it("denies renaming every ancestor of a denied root, but never / itself (rename-bypass fix)", () => {
    const { shell } = renderSeatbelt(ctx);
    for (const d of ["/Users/p/Projects", "/Users/p/.config", "/Users/p", "/Users/p/Library"]) {
      expect(shell).toContain(`(deny file-write* (literal "${d}"))`);
    }
    expect(shell).not.toContain('(literal "/"))');
  });

  it("write-denies the whole LaunchAgents directory, not just Houge's plist — any new plist is persistence", () => {
    expect(renderSeatbelt(ctx).shell).toContain('(deny file-write* (subpath "/Users/p/Library/LaunchAgents"))');
  });

  it.runIf(process.platform === "darwin")("denies a real read of a secret file and allows a normal one, live", () => {
    const root = mkdtempSync(join(tmpdir(), "houge-sb-"));
    const live = { home: root, repo: join(root, "repo"), data: join(root, "repo"), ompProfile: "houge", ompRoot: `${root}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] };
    mkdirSync(join(root, ".ssh"), { recursive: true }); mkdirSync(join(live.data, "omp"), { recursive: true });
    writeFileSync(join(root, ".ssh", "id"), "secret"); writeFileSync(join(root, "note.txt"), "fine");
    const { shell } = writeSeatbeltProfiles(live);
    const denied = spawnSync("sandbox-exec", ["-f", shell, "cat", join(root, ".ssh", "id")], { encoding: "utf8" });
    const allowed = spawnSync("sandbox-exec", ["-f", shell, "cat", join(root, "note.txt")], { encoding: "utf8" });
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toMatch(/Operation not permitted/);
    expect(allowed.stdout).toBe("fine");
    mkdirSync(join(live.data, "omp", "workspace"), { recursive: true });
    const inWs = spawnSync("sandbox-exec", ["-f", shell, "sh", "-c", `echo x > ${join(live.data, "omp", "workspace", "ok.txt")}`]);
    const inRepo = spawnSync("sandbox-exec", ["-f", shell, "sh", "-c", `echo x > ${join(live.repo, "evil.ts")}`]);
    expect(inWs.status).toBe(0);
    expect(inRepo.status).not.toBe(0);
  });

  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  function liveRoot() {
    const root = mkdtempSync(join(tmpdir(), "houge-sb-"));
    roots.push(root);
    const live = { home: root, repo: join(root, "Projects", "adventure"), data: join(root, "Projects", "adventure"), ompProfile: "houge", ompRoot: `${root}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] };
    mkdirSync(join(live.data, "omp", "workspace"), { recursive: true });
    mkdirSync(join(root, ".config", "gcloud"), { recursive: true });
    writeFileSync(join(live.repo, ".env"), "SECRET");
    writeFileSync(join(root, ".config", "gcloud", "creds.json"), "creds");
    const { shell } = writeSeatbeltProfiles(live);
    const run = (...cmd: string[]) => spawnSync("sandbox-exec", ["-f", shell, ...cmd], { encoding: "utf8" });
    return { root, live, run, elsewhere: join(root, "elsewhere") };
  }

  it.runIf(process.platform === "darwin")("blocks mv of the repo's parent, so the repo cannot be carried to an unprotected path", () => {
    const { root, live, run, elsewhere } = liveRoot();
    const mv = run("mv", join(root, "Projects"), elsewhere);
    expect(mv.status).not.toBe(0);
    expect(mv.stderr).toMatch(/Operation not permitted/);
    expect(existsSync(elsewhere)).toBe(false);
    expect(run("cat", join(live.repo, ".env")).status).not.toBe(0);
    expect(readFileSync(join(live.repo, ".env"), "utf8")).toBe("SECRET");
  });

  it.runIf(process.platform === "darwin")("blocks mv of ~/.config, the ancestor of a secret dir", () => {
    const { root, run, elsewhere } = liveRoot();
    const mv = run("mv", join(root, ".config"), elsewhere);
    expect(mv.status).not.toBe(0);
    expect(mv.stderr).toMatch(/Operation not permitted/);
    expect(existsSync(join(root, ".config", "gcloud", "creds.json"))).toBe(true);
  });

  it.runIf(process.platform === "darwin")("still lets a process create files inside an ancestor dir, and write in the workspace", () => {
    const { root, live, run } = liveRoot();
    expect(run("sh", "-c", `echo y > ${join(root, "Projects", "newfile")}`).status).toBe(0);
    expect(run("sh", "-c", `echo y > ${join(live.data, "omp", "workspace", "ok.txt")}`).status).toBe(0);
    expect(run("sh", "-c", `echo y > ${join(live.repo, "evil.ts")}`).status).not.toBe(0);
  });

  it("pins the workspace root (and sessions root for the planner) with a literal deny after the allows", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    const ws = "/Users/p/Projects/adventure/omp/workspace";
    const ss = "/Users/p/Projects/adventure/omp/sessions";
    const denyWs = `(deny file-write* (literal "${ws}"))`;
    expect(shell.indexOf(denyWs)).toBeGreaterThan(shell.lastIndexOf(`(allow file-write* (subpath "${ws}"))`));
    expect(planner.indexOf(`(deny file-write* (literal "${ss}"))`)).toBeGreaterThan(planner.lastIndexOf(`(allow file-write* (subpath "${ss}"))`));
    expect(shell).not.toContain(`(literal "${ss}")`);
    const pinChats = '(deny file-write* (regex #"^/Users/p/Projects/adventure/omp/workspace/chat-[^/]+$"))';
    expect(shell.indexOf(pinChats)).toBeGreaterThan(shell.lastIndexOf(`(allow file-write* (subpath "${ws}"))`)); // C2: chat dirs pinned too
  });

  it.runIf(process.platform === "darwin")("the workspace root cannot be moved, removed or swapped for a symlink, but its contents stay fully usable", () => {
    const { root, live, run, elsewhere } = liveRoot();
    const ws = join(live.data, "omp", "workspace");
    const mv = run("mv", ws, elsewhere);
    expect(mv.status).not.toBe(0);
    expect(mv.stderr).toMatch(/Operation not permitted/);
    expect(run("rm", "-rf", ws).status).not.toBe(0);
    expect(existsSync(ws)).toBe(true);
    expect(run("sh", "-c", `echo y > ${ws}/a.txt && mkdir ${ws}/d && mv ${ws}/a.txt ${ws}/d/b.txt`).status).toBe(0);
    expect(existsSync(join(ws, "d", "b.txt"))).toBe(true);
    expect(root).toBeTruthy();
  });

  it.runIf(process.platform === "darwin")("planner profile pins the sessions root the same way", () => {
    const { live } = liveRoot();
    const ss = join(live.data, "omp", "sessions");
    mkdirSync(ss, { recursive: true });
    const { planner } = writeSeatbeltProfiles(live);
    const run = (...cmd: string[]) => spawnSync("sandbox-exec", ["-f", planner, ...cmd], { encoding: "utf8" });
    const mv = run("mv", ss, join(live.data, "omp", "workspace", "s2"));
    expect(mv.status).not.toBe(0);
    expect(mv.stderr).toMatch(/Operation not permitted/);
    expect(run("sh", "-c", `echo y > ${ss}/a.jsonl && mkdir ${ss}/d && mv ${ss}/a.jsonl ${ss}/d/b.jsonl`).status).toBe(0);
  });
  it("denies every write by default and re-opens only $HOME, the temp roots and the /dev sinks, in that order (A1: yolo under $HOME, literally)", () => {
    for (const p of [renderSeatbelt(ctx).planner, renderSeatbelt(ctx).shell]) {
      const denyAll = p.indexOf("(deny file-write*)\n");
      expect(denyAll).toBeGreaterThan(p.indexOf("(allow default)"));
      for (const root of ["/Users/p", "/private/tmp"]) {
        expect(p.indexOf(`(allow file-write* (subpath "${root}"))`), root).toBeGreaterThan(denyAll);
      }
      expect(p).not.toContain('(allow file-write* (subpath "/private/var/folders"))'); // os.tmpdir(): daemon-read (B13)
      expect(p).toContain('(allow file-write* (literal "/dev/null"))');
      expect(p).not.toContain('(allow file-write* (subpath "/usr');
    }
  });

  it("denies <data>/selfwrite writes after the $HOME allow, even when the data dir is not the repo (B13)", () => {
    const apart = { ...ctx, data: "/Users/p/houge-data" };
    for (const p of [renderSeatbelt(apart).planner, renderSeatbelt(apart).shell]) {
      const allowHome = p.indexOf('(allow file-write* (subpath "/Users/p"))');
      expect(p.indexOf('(deny file-write* (subpath "/Users/p/houge-data/selfwrite"))')).toBeGreaterThan(allowHome);
    }
  });

  it("read- AND write-denies the daemon temp root (~/Library/Caches/houge-daemon by default) in both profiles (round 2 N1)", () => {
    const saved = process.env.HOUGE_DAEMON_TMP_DIR; delete process.env.HOUGE_DAEMON_TMP_DIR;
    try {
      for (const p of [renderSeatbelt(ctx).planner, renderSeatbelt(ctx).shell]) {
        expect(p).toContain('(deny file-read* file-write* (subpath "/Users/p/Library/Caches/houge-daemon"))');
      }
    } finally {
      if (saved !== undefined) process.env.HOUGE_DAEMON_TMP_DIR = saved;
    }
  });

  it("denies the $HOME install trees, the code-running dotfiles and the binary dirs AFTER the $HOME allow (last match wins)", () => {
    const withBins = { ...ctx, binDirs: ["/usr/local/Cellar/node/25.5.0/bin", "/Users/p/.local/bin"] };
    for (const p of [renderSeatbelt(withBins).planner, renderSeatbelt(withBins).shell]) {
      const allowHome = p.indexOf('(allow file-write* (subpath "/Users/p"))');
      for (const rel of [...HOME_INSTALL_TREES, ...HOME_CODE_CONFIG]) {
        expect(p.indexOf(`(deny file-write* (subpath "/Users/p/${rel}"))`), rel).toBeGreaterThan(allowHome);
      }
      expect(p).toContain('(deny file-write* (subpath "/usr/local/Cellar/node/25.5.0/bin"))');
    }
  });

  function fakeHome() {
    const root = mkdtempSync(join(tmpdir(), "houge-sbh-"));
    roots.push(root);
    const home = join(root, "home"); const repo = join(home, "Projects", "adventure");
    const live = { home, repo, data: repo, ompProfile: "houge", ompRoot: `${home}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] };
    for (const d of [".bun/bin", ".local/bin", ".config/fish", ".config/nvim", ".omp/profiles/houge", "Documents", "bin"]) mkdirSync(join(home, d), { recursive: true });
    mkdirSync(join(repo, "omp", "workspace", "chat-1"), { recursive: true });
    writeFileSync(join(home, ".omp/profiles/houge/auth.json"), "OMPCANARY");
    // a stub "omp": the planner process must still read its own profile (5.1 m)
    writeFileSync(join(home, "bin", "omp"), `#!/bin/sh\n/bin/cat "$HOME/.omp/profiles/houge/auth.json"\n`, { mode: 0o755 });
    const profiles = writeSeatbeltProfiles(live);
    const run = (prof: string, ...cmd: string[]) =>
      spawnSync("/usr/bin/sandbox-exec", ["-f", prof, ...cmd], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
    const canWrite = (prof: string, path: string) => run(prof, "/bin/sh", "-c", `echo x > '${path}'`).status === 0;
    return { home, live, profiles, run, canWrite };
  }

  it.runIf(process.platform === "darwin")("live: install trees, dotfiles and outside-$HOME paths are write-denied; $HOME, the workspace, /tmp and /dev/null stay writable", () => {
    const { home, live, profiles, canWrite } = fakeHome();
    const outside = [`/private/var/tmp/houge-canary-${process.pid}`, `/Users/Shared/houge-canary-${process.pid}`];
    try {
      for (const prof of [profiles.planner, profiles.shell]) {
        for (const rel of [".bun/bin/omp", ".local/bin/agy", ".zshrc", ".gitconfig", ".config/fish/config.fish", ".p10k.zsh",
          ".bash_login", ".zlogout", ".vimrc", ".tmux.conf", ".envrc", ".config/nvim/init.lua"]) {
          expect(canWrite(prof, join(home, rel)), rel).toBe(false);
        }
        for (const p of outside) expect(canWrite(prof, p), p).toBe(false);
        expect(canWrite(prof, join(home, "Documents", "ok.txt"))).toBe(true);
        expect(canWrite(prof, join(live.data, "omp", "workspace", "chat-1", "ok.txt"))).toBe(true);
        expect(canWrite(prof, `/tmp/houge-sb-ok-${process.pid}`)).toBe(true);
        expect(canWrite(prof, "/dev/null")).toBe(true);
      }
    } finally {
      for (const p of [...outside, `/tmp/houge-sb-ok-${process.pid}`]) rmSync(p, { force: true });
    }
  });

  it.runIf(process.platform === "darwin")("live: neither profile can write the daemon's temp space, a self-write worktree or os.tmpdir(); /tmp and <workspace>/.tmp stay writable (B13)", () => {
    const { home, live, run } = fakeHome();
    const apart = { ...live, data: join(home, "houge-data") }; // data apart from the repo: its own rules must hold
    const wt = join(apart.data, "selfwrite", "houge-worktree-x");
    const daemonTmp = join(home, "Library", "Caches", "houge-daemon"); // the default root under the fake $HOME (N1)
    const savedTmp = process.env.HOUGE_DAEMON_TMP_DIR; delete process.env.HOUGE_DAEMON_TMP_DIR;
    mkdirSync(join(daemonTmp, "houge-media-x"), { recursive: true }); writeFileSync(join(daemonTmp, "houge-media-x", "media.jpg"), "PHOTO");
    mkdirSync(join(apart.data, "omp", "workspace", "chat-1", ".tmp"), { recursive: true });
    mkdirSync(wt, { recursive: true }); writeFileSync(join(wt, ".git"), "gitdir: /repo/.git/worktrees/x\n");
    const profiles = writeSeatbeltProfiles(apart);
    if (savedTmp !== undefined) process.env.HOUGE_DAEMON_TMP_DIR = savedTmp;
    const varFolders = join(realpathSync(tmpdir()), `houge-vf-canary-${process.pid}`); // outside the fake $HOME
    const writes = (prof: string, path: string) => run(prof, "/bin/sh", "-c", `echo x > '${path}'`).status === 0;
    try {
      for (const prof of [profiles.planner, profiles.shell]) {
        for (const p of [join(daemonTmp, "houge-media-x", "media.jpg"), join(daemonTmp, "new"), join(wt, ".git"), join(wt, "src.ts"), varFolders]) {
          expect(writes(prof, p), p).toBe(false);
        }
        expect(run(prof, "/bin/cat", join(daemonTmp, "houge-media-x", "media.jpg")).stdout).not.toContain("PHOTO"); // read-denied too (N1)
        expect(run(prof, "/bin/ln", "-s", "/etc/passwd", join(daemonTmp, "houge-media-x", "media.opus")).status).not.toBe(0);
        expect(run(prof, "/bin/mv", join(apart.data, "selfwrite"), join(home, "moved")).status).not.toBe(0);
        expect(writes(prof, join(apart.data, "omp", "workspace", "chat-1", ".tmp", "ok"))).toBe(true);
        expect(writes(prof, `/tmp/houge-sb-tmp-${process.pid}`)).toBe(true);
      }
      expect(readFileSync(join(wt, ".git"), "utf8")).toBe("gitdir: /repo/.git/worktrees/x\n");
    } finally {
      rmSync(varFolders, { force: true }); rmSync(`/tmp/houge-sb-tmp-${process.pid}`, { force: true });
    }
  });

  it.runIf(process.platform === "darwin")("live: a stub omp under planner.sb still reads its own profile under <home>/.omp, and node still starts (the planner keeps working)", () => {
    const { home, profiles, run } = fakeHome();
    const stub = run(profiles.planner, join(home, "bin", "omp"));
    expect(stub.stdout).toBe("OMPCANARY");
    const node = run(profiles.planner, process.execPath, "-e", "process.stdout.write('up')");
    expect(node.stdout).toBe("up");
  });
  it.runIf(process.platform === "darwin")("live: the planner reads its own profile and writes state there, but not the vault, config, code paths or a renamed agent dir (5.1 m)", () => {
    const { home, profiles, run, canWrite } = fakeHome();
    const prof = join(home, ".omp", "profiles", "houge");
    for (const d of OMP_PROFILE_STATE_DIRS) mkdirSync(join(prof, d), { recursive: true });
    mkdirSync(join(home, ".omp", "profiles", "houge-vault"), { recursive: true });
    writeFileSync(join(home, ".omp", "profiles", "houge-vault", "auth-broker.token"), "VAULTCANARY");
    writeFileSync(join(prof, "agent", ".env"), "DOTENVCANARY");
    writeFileSync(join(home, ".omp", "install-id"), "ID");
    const p = profiles.planner;
    expect(run(p, "/bin/cat", join(prof, "auth.json")).stdout).toBe("OMPCANARY");
    expect(run(p, "/bin/cat", join(home, ".omp", "install-id")).stdout).toBe("ID");
    expect(run(p, "/bin/cat", join(home, ".omp", "profiles", "houge-vault", "auth-broker.token")).stdout).not.toContain("VAULTCANARY");
    expect(run(p, "/bin/cat", join(prof, "agent", ".env")).stdout).not.toContain("DOTENVCANARY");
    for (const ok of ["agent/agent.db", "agent/agent.db-wal", "agent/sessions/s1", "cache/x.db", "logs/omp.log", "run/lock"]) expect(canWrite(p, join(prof, ok)), ok).toBe(true);
    for (const bad of ["agent/models.yml", "agent/mcp.json", "agent/Config.yml", "plugins/x", "agent/.env", "newfile"]) expect(canWrite(p, join(prof, bad)), bad).toBe(false);
    expect(run(p, "/bin/mv", join(prof, "agent"), join(prof, "agent2")).status).not.toBe(0);
    expect(canWrite(profiles.shell, join(prof, "agent", "agent.db"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("live: the planner reads omp's natives (omp 19 loads its native module there) but cannot write one; the shell reads neither (Paco 2026-12-09)", () => {
    const { home, profiles, run, canWrite } = fakeHome();
    const natives = join(home, ".omp", "natives", "19.4.8", "embedded-x");
    mkdirSync(natives, { recursive: true });
    writeFileSync(join(natives, "pi_natives.darwin-x64.node"), "NATIVECANARY");
    expect(run(profiles.planner, "/bin/cat", join(natives, "pi_natives.darwin-x64.node")).stdout).toBe("NATIVECANARY");
    expect(canWrite(profiles.planner, join(natives, "pi_natives.darwin-x64.node"))).toBe(false);
    expect(canWrite(profiles.planner, join(home, ".omp", "natives", "19.9.9", "planted.node"))).toBe(false);
    expect(run(profiles.shell, "/bin/cat", join(natives, "pi_natives.darwin-x64.node")).stdout).not.toContain("NATIVECANARY");
  });

  it.runIf(process.platform === "darwin")("live: the planner claims omp 19 session locks in <root>/run/session-owners, but not the omp daemon's token or modules, nor the dir itself (Paco 2026-12-09)", () => {
    const { home, profiles, run, canWrite } = fakeHome();
    const owners = join(home, ".omp", "run", "session-owners");
    mkdirSync(owners, { recursive: true }); mkdirSync(join(home, ".omp", "run", "daemon", "modules"), { recursive: true });
    writeFileSync(join(home, ".omp", "run", "daemon", "token"), "DAEMONTOKENCANARY");
    expect(canWrite(profiles.planner, join(owners, "01a1-session.lock"))).toBe(true);
    expect(run(profiles.planner, "/bin/mkdir", "-p", owners).status).toBe(0); // omp's recursive mkdir sees the dir
    expect(run(profiles.planner, "/bin/cat", join(home, ".omp", "run", "daemon", "token")).stdout).not.toContain("DAEMONTOKENCANARY");
    expect(canWrite(profiles.planner, join(home, ".omp", "run", "daemon", "modules", "planted.js"))).toBe(false);
    mkdirSync(join(home, "Documents"), { recursive: true }); // a planner-writable place: only the pin stops the move (review FIX)
    expect(run(profiles.planner, "/bin/mv", owners, join(home, "Documents", "own2")).status).not.toBe(0);
    expect(run(profiles.planner, "/bin/rmdir", owners).status).not.toBe(0);
    expect(canWrite(profiles.shell, join(owners, "x.lock"))).toBe(false);
  });

  it("read-denies every credential store in both profiles, ~/.omp included (the planner gets its own profile back by a later rule), and denies exec of /usr/bin/security (A4)", () => {
    const { planner, shell } = renderSeatbelt(ctx);
    for (const rel of HOME_SECRETS) {
      expect(shell, rel).toContain(`(deny file-read* file-write* (subpath "/Users/p/${rel}"))`);
      expect(planner, rel).toContain(`(deny file-read* file-write* (subpath "/Users/p/${rel}"))`);
    }
    for (const p of [planner, shell]) expect(p).toContain('(deny process-exec (literal "/usr/bin/security"))');
  });

  it("denies writing a .omp under the workspace and directly in each ancestor, in both profiles, after the workspace allow (ADR 0032 5.1 l)", () => {
    for (const p of [renderSeatbelt(ctx).planner, renderSeatbelt(ctx).shell]) {
      const rules = p.split("\n").filter((l) => l.includes("[Oo][Mm][Pp]"));
      const wsAllow = p.lastIndexOf('(allow file-write* (subpath "' + ctx.data + "/omp/workspace");
      expect(wsAllow).toBeGreaterThan(-1);
      for (const r of rules) expect(p.indexOf(r)).toBeGreaterThan(wsAllow);
      expect(rules.some((r) => r.includes("omp/workspace(/.*)?/\\.[Oo][Mm][Pp](/.*)?$"))).toBe(true);
      const parent = ctx.data.split("/").slice(0, -1).join("/").replace(/[^A-Za-z0-9/_-]/g, ".");
      expect(rules).toContain(`(deny file-write* (regex #"^${parent}/\\.[Oo][Mm][Pp](/.*)?$"))`);
      // never at or above $HOME: ~/.omp holds the planner's own profile, whose state omp writes (5.1 m)
      expect(rules.filter((r) => r.includes(`"^${ctx.home}/\\.`) || r.includes(`"^/Users/\\.`))).toEqual([]);
    }
  });

  it("no allow after the first credential deny re-opens a read, and later write allows are workspace roots only (task 2 review)", () => {
    const r = renderSeatbelt(ctx);
    expect(allowsAfterCredentialDeny(r.planner, ctx, "planner")).toEqual([]);
    expect(allowsAfterCredentialDeny(r.shell, ctx, "shell")).toEqual([]);
  });

  it("the credential-order check fails on an injected read allow, a stray template-like allow, or a non-workspace write allow", () => {
    // proves the pin above is not vacuous: each line, placed after the first credential deny, would re-open a credential read
    const shell = renderSeatbelt(ctx).shell.split("\n");
    const at = shell.findIndex((l) => l.startsWith("(deny file-read* file-write* (regex")) + 1;
    for (const bad of ['(allow file-read* file-write* (subpath "/Users/p/Projects"))', '(allow file-read* (subpath "/Users/p"))',
      '(allow file-read* file-write* (regex #"^/Users/p(/.*)?/\\.[Ee][Nn][Vv]$"))', '(allow file-write* (subpath "/Users/p/Projects"))']) {
      const injected = [...shell.slice(0, at), bad, ...shell.slice(at)].join("\n");
      expect(allowsAfterCredentialDeny(injected, ctx, "shell")).toEqual([bad]);
    }
  });

  it("renders the secret denies after every write allow: SBPL's last match wins, so no allow ($HOME included) can re-open one (testing M-4)", () => {
    const ompOwn = new Set(plannerOmpRules(ctx)); // the planner's own omp profile is the one deliberate allow after the secrets (its order has its own test)
    for (const p of [renderSeatbelt(ctx).planner, renderSeatbelt(ctx).shell].map((r) => r.split("\n").filter((l) => !ompOwn.has(l)).join("\n"))) {
      // the secret PATHS (subpath rules): credential-name regex denies sit earlier on purpose (plan Task 2, W-R2-2), so the
      // workspace may re-allow a write there but nothing re-allows a read; the .env-template allow must not reach a secret path
      const lastAllow = Math.max(p.lastIndexOf("(allow file-write*"), p.lastIndexOf("(allow file-read* file-write*"));
      const firstSecret = p.indexOf("(deny file-read* file-write* (subpath");
      expect(lastAllow).toBeGreaterThan(-1);
      expect(firstSecret).toBeGreaterThan(lastAllow);
    }
  });

  it.runIf(process.platform === "darwin")("live: a credential store cannot be written either, though $HOME around it is writable (no planted authorized_keys, testing M-4)", () => {
    const { home, profiles, canWrite } = fakeHome();
    for (const d of [".ssh", ".aws"]) mkdirSync(join(home, d), { recursive: true });
    for (const prof of [profiles.planner, profiles.shell]) {
      for (const rel of [".ssh/authorized_keys", ".aws/credentials", ".npmrc", ".foo.env"]) expect(canWrite(prof, join(home, rel)), rel).toBe(false);
      expect(canWrite(prof, join(home, "Documents", "ok.txt"))).toBe(true);
    }
    expect(existsSync(join(home, ".ssh", "authorized_keys"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("live: credential stores and top-level ~/.<name>.env files are unreadable, and /usr/bin/security cannot run, in both profiles", () => {
    const { home, profiles, run } = fakeHome();
    const canaries: Record<string, string> = { ".aws/credentials": "AWS", ".foo.env": "DOTENV", ".env": "ENV", ".npmrc": "NPM",
      ".config/gh/hosts.yml": "GH", ".docker/config.json": "DOCKER", ".netrc": "NETRC", ".agents/token": "AGENTS" };
    for (const [rel, body] of Object.entries(canaries)) { mkdirSync(join(home, rel, ".."), { recursive: true }); writeFileSync(join(home, rel), body); }
    writeFileSync(join(home, "notes.env"), "PLAIN");
    for (const prof of [profiles.planner, profiles.shell]) {
      for (const rel of Object.keys(canaries)) expect(run(prof, "/bin/cat", join(home, rel)).status, rel).not.toBe(0);
      expect(run(prof, "/bin/cat", join(home, "notes.env")).stdout).toBe("PLAIN");
      const sec = run(prof, "/usr/bin/security", "help");
      expect(sec.status).not.toBe(0);
      expect(sec.stderr).toMatch(/Operation not permitted/);
    }
  });
});

/**
 * The lines after the first credential regex deny that could re-open a credential: any read allow other than the exact
 * .env template allows, and any write allow that is not a workspace (or planner sessions) root. Empty means the order holds.
 */
function allowsAfterCredentialDeny(profile: string, ctx: PathContext, kind: "planner" | "shell"): string[] {
  const lines = profile.split("\n");
  const first = lines.findIndex((l) => l.startsWith("(deny file-read* file-write* (regex"));
  if (first < 0) return ["no credential deny rendered"];
  const roots = writableExceptions(ctx, kind).flatMap((r) => [...new Set([r, realpathOrSelf(r)])]);
  const writeOk = new Set(roots.map((v) => `(allow file-write* (subpath "${v}"))`));
  // the planner's own omp profile (plannerOmpRules) is the one deliberate allow set after the credential denies; its order is pinned in its own test
  const ompOk = new Set(kind === "planner" ? plannerOmpRules(ctx) : []);
  const isTemplate = (l: string) => l.startsWith("(allow file-read* file-write* (regex") && ENV_TEMPLATE_PATTERNS.some((b) => l.endsWith(`${b}$"))`));
  return lines.slice(first + 1).filter((l) => !ompOk.has(l) && ((l.startsWith("(allow file-read*") && !isTemplate(l)) || (l.startsWith("(allow file-write*") && !writeOk.has(l))));
}
