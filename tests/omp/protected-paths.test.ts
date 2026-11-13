import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderSeatbelt } from "../../src/omp/seatbelt.js";
import { installedBinaryDirs, isDeniedRead, isDeniedWrite, isOmpProjectDir, realpathOrSelf, secretPaths } from "../../src/omp/protected-paths.js";

const ctx = { home: "/Users/p", repo: "/Users/p/Projects/adventure", data: "/Users/p/Projects/adventure", ompProfile: "houge", ompRoot: "/Users/p/.omp", ompOtherProfiles: ["houge-vault", "houge-gateway"] };

describe("floor A path sets — the planner may touch anything under home except these (D5, D6)", () => {
  it("denies reads of every secret store, including the planner's own OAuth store (D11 hook mitigation)", () => {
    for (const p of ["/Users/p/.ssh/id_rsa", "/Users/p/Projects/adventure/.env", "/Users/p/Projects/adventure/houge.sqlite-wal",
      "/Users/p/.omp/profiles/houge/agent/agent.db", "/Users/p/.claude/x", "/Users/p/.codex/auth.json",
      "/Users/p/.kimi/credentials/kimi-code.json", "/Users/p/Library/Keychains/login.keychain-db"]) {
      expect(isDeniedRead(p, ctx), p).toBe(true);
    }
  });

  it("denies the widened credential set and top-level ~/.<name>.env files to the gate too (A4)", () => {
    for (const p of ["/Users/p/.aws/credentials", "/Users/p/.config/gh/hosts.yml", "/Users/p/.npmrc", "/Users/p/.docker/config.json",
      "/Users/p/.cargo/credentials.toml", "/Users/p/.git-credentials", "/Users/p/.houge/x", "/Users/p/.foo.env", "/Users/p/.ENV"]) {
      expect(isDeniedRead(p, ctx), p).toBe(true);
    }
    expect(isDeniedRead("/Users/p/notes.env", ctx)).toBe(false);
    expect(isDeniedRead("/Users/p/Projects/x/.foo.env", ctx)).toBe(false);
  });

  it("denies writing any .omp under the workspace or directly in an ancestor of it: omp loads a plugin root from the nearest .omp at or above its cwd, above a git root too, and no setting turns that off (ADR 0032 5.1 l)", () => {
    const ws = "/Users/p/Projects/adventure/omp/workspace";
    for (const p of [`${ws}/chat-1/.omp`, `${ws}/chat-1/.omp/plugins/package.json`, `${ws}/chat-1/.OMP/plugins/x`, `${ws}/chat-1/.Omp`,
      `${ws}/.omp`, `${ws}/.omp/plugins/node_modules/x/t.ts`, `${ws}/chat-1/sub/deeper/.omp/tools/t.ts`,
      "/Users/p/Projects/.omp", "/Users/p/Projects/.OMP/plugins/package.json", "/Users/p/Projects/adventure/omp/.omp/x"]) {
      expect(isDeniedWrite(p, ctx), p).toBe(true);
    }
    for (const p of [`${ws}/chat-1/notes.txt`, `${ws}/chat-1/omp/x`, `${ws}/chat-1/.ompx`, `${ws}/chat-1/x.omp`, `${ws}/chat-1/.tmp/a`,
      "/Users/p/Projects/other/.omp/x", "/Users/p/Documents/.omp", "/Users/p/Projects/.ompx"]) {
      expect(isOmpProjectDir(p, ctx), p).toBe(false);
      expect(isDeniedWrite(p, ctx), p).toBe(false);
    }
    // the planner's own store is not a project root: omp stops its walk at $HOME (its gate denial comes from the secret set)
    expect(isOmpProjectDir("/Users/p/.omp/profiles/houge/agent/agent.db", ctx)).toBe(false);
  });

  it("denies read and write of the grow zone though it sits under $HOME, where writes are otherwise allowed (ADR 0035 G2, G4)", () => {
    const c = { ...ctx, grow: "/Users/p/Library/Application Support/houge/grow" };
    for (const p of [`${c.grow}/skills/x/SKILL.md`, `${c.grow}/.git/config`]) {
      expect(isDeniedRead(p, c), p).toBe(true);
      expect(isDeniedWrite(p, c), p).toBe(true);
    }
    expect(isDeniedRead("/Users/p/Library/Application Support/houge/other/f", c)).toBe(false);
    expect(isDeniedWrite("/Users/p/Library/Application Support/houge/other/f", c)).toBe(false);
  });

  it("denies the backup folder: nightly snapshots are copies of the read-denied database, and the grow bundle sits beside them", () => {
    for (const p of ["/Users/p/Projects/adventure/backups/houge-20261103T233023Z.sqlite", "/Users/p/Projects/adventure/backups/x.grow.bundle"]) {
      expect(isDeniedRead(p, ctx), p).toBe(true);
      expect(isDeniedWrite(p, ctx), p).toBe(true);
    }
    const split = { ...ctx, data: "/Users/p/data" };
    expect(isDeniedRead("/Users/p/data/backups/houge-20261103T233023Z.sqlite", split)).toBe(true);
    expect(secretPaths(ctx).filter((x) => x.endsWith("/backups"))).toHaveLength(1);
  });

  it("allows Paco's own files — yolo under home is the decision", () => {
    expect(isDeniedRead("/Users/p/Documents/taxes.pdf", ctx)).toBe(false);
    expect(isDeniedWrite("/Users/p/Downloads/out.csv", ctx)).toBe(false);
  });

  it("denies writes to Houge's own operation: protected repo files, dist, DB, profiles, and any launch agent (a new plist is persistence)", () => {
    for (const p of ["/Users/p/Projects/adventure/src/policy/capability-policy.ts", "/Users/p/Projects/adventure/AGENTS.md",
      "/Users/p/Projects/adventure/dist/cli.js", "/Users/p/Projects/adventure/omp/shell.sb",
      "/Users/p/Library/LaunchAgents/com.houge.daemon.plist", "/Users/p/Library/LaunchAgents/com.evil.persist.plist"]) {
      expect(isDeniedWrite(p, ctx), p).toBe(true);
    }
  });

  it("denies writes anywhere in the Houge repo except the planner workspace — repo changes go through self_write_propose (review blocker 2)", () => {
    expect(isDeniedWrite("/Users/p/Projects/adventure/src/core/core-worker.ts", ctx)).toBe(true);
    expect(isDeniedWrite("/Users/p/Projects/adventure/omp/workspace/chat-42/out.csv", ctx)).toBe(false);
  });

  it("matches on segment boundaries so a look-alike name is not caught by accident", () => {
    expect(isDeniedRead("/Users/p/.sshkeys-notes/readme", ctx)).toBe(false);
  });

  it("matches case-insensitively because APFS is case-insensitive by default", () => {
    expect(isDeniedRead("/Users/p/.SSH/id_rsa", ctx)).toBe(true);
  });

  it("lists absolute paths only — a relative entry would silently match nothing in Seatbelt", () => {
    for (const p of secretPaths(ctx)) expect(p.startsWith("/")).toBe(true);
  });
});

describe("floor A write policy — the gate mirrors the profiles' default-deny (A1)", () => {
  it("denies writes outside $HOME and the temp roots, and into the install trees and code-running dotfiles inside $HOME", () => {
    for (const p of ["/usr/local/bin/omp", "/opt/homebrew/bin/x", "/Users/p/.bun/bin/omp", "/Users/p/.local/bin/agy",
      "/Users/p/.zshrc", "/Users/p/.gitconfig", "/Users/p/.config/fish/config.fish", "/Users/p/.config/git/config"]) {
      expect(isDeniedWrite(p, ctx), p).toBe(true);
    }
    expect(isDeniedWrite("/private/tmp/x", ctx)).toBe(false);
    expect(isDeniedWrite("/Users/p/.config/other/x", ctx)).toBe(false);
  });

  it("denies the rest of the code-running dotfiles Paco's own tools load: login/logout shells, ZDOTDIR, vim/nvim, tmux, direnv (security N3)", () => {
    for (const rel of [".bash_login", ".zlogout", ".zsh/.zshrc", ".config/zsh/.zshrc", ".vimrc", ".vim/plugin/x.vim", ".config/nvim/init.lua",
      ".tmux.conf", ".config/tmux/tmux.conf", ".envrc"]) {
      expect(isDeniedWrite(`/Users/p/${rel}`, ctx), rel).toBe(true);
    }
    expect(isDeniedWrite("/Users/p/Projects/other/.envrc", ctx)).toBe(false); // only the one directly in $HOME
    expect(isDeniedWrite("/Users/p/.vimrc-notes.txt", ctx)).toBe(false); // segment boundary
  });

  it("denies the binary dirs the daemon later runs unsandboxed, when the context names them", () => {
    expect(isDeniedWrite("/Users/p/tools/omp", { ...ctx, binDirs: ["/Users/p/tools"] })).toBe(true);
    expect(isDeniedWrite("/Users/p/tools/omp", ctx)).toBe(false);
  });

  it("installedBinaryDirs finds a PATH symlink's own dir AND its real target's dir (replacing either runs code)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "houge-bin-")));
    mkdirSync(join(root, "pkg", "dist"), { recursive: true }); mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "pkg", "dist", "cli.js"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(root, "pkg", "dist", "cli.js"), join(root, "bin", "omp"));
    const dirs = installedBinaryDirs({ PATH: `${join(root, "bin")}:/nonexistent` }, "/usr/local/bin/node");
    expect(dirs).toEqual(expect.arrayContaining([join(root, "bin"), join(root, "pkg", "dist"), "/usr/local/bin"]));
  });
});

describe("realpathOrSelf — Seatbelt matches canonical paths only", () => {
  it("canonicalises the deepest existing ancestor for a not-yet-created path, so its rule still matches", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "houge-rp-")));
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(realpathOrSelf(join(root, "link", "new", "deep", "f.txt"))).toBe(join(root, "real", "new", "deep", "f.txt"));
  });

  it("returns an existing path's realpath and leaves a wholly missing absolute path as-is", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "houge-rp-")));
    expect(realpathOrSelf(root)).toBe(root);
    expect(realpathOrSelf("/nonexistent-houge-x/y")).toBe("/nonexistent-houge-x/y");
  });
});

describe("a relocated omp root (HOUGE_OMP_ROOT outside $HOME)", () => {
  const moved = { ...ctx, ompRoot: "/tmp/x/.omp" };
  it("is a secret path for the built-in read/write gate and for both rendered profiles", () => {
    for (const f of ["/tmp/x/.omp/profiles/houge-vault/auth-broker.token", "/tmp/x/.omp/install-id"]) {
      expect(isDeniedRead(f, moved), f).toBe(true);
      expect(isDeniedWrite(f, moved), f).toBe(true);
      expect(isDeniedRead(f, ctx), `${f} is not secret when the root is ~/.omp`).toBe(false);
    }
    const { planner, shell } = renderSeatbelt(moved);
    for (const p of [planner, shell]) expect(p).toContain('(deny file-read* file-write* (subpath "/tmp/x/.omp"))');
    expect(planner).toContain('(allow file-read* (subpath "/tmp/x/.omp/profiles/houge"))');
    expect(shell).not.toContain('(allow file-read* (subpath "/tmp/x/.omp');
  });
});
