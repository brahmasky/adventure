/**
 * Rule: ADR 0032 5.1 (n) (docs/decisions/0032-omp-runtime-consolidated.md), the agy analogue of (k): agy discovers agent
 * files and context files from its cwd and its home, and loads them into the call. Its cwd is a fresh dir under the daemon
 * temp root (or the media file's own dir there), and its home state is `~/.gemini` plus `~/.agents`. If a sandboxed
 * child (the planner or `bash`) could write any of them, it could plant an agent or a context file that agy then runs
 * with Paco's Google login. Both Seatbelt profiles therefore read- and write-deny all three, and no later rule re-opens
 * them. Changing this rule changes this test in the same commit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderSeatbelt } from "../../src/omp/seatbelt.js";

const ctx = { home: "/Users/p", repo: "/Users/p/Projects/adventure", data: "/Users/p/Library/Application Support/houge/data", ompProfile: "houge", ompRoot: "/Users/p/.omp", ompOtherProfiles: ["houge-vault", "houge-gateway"] };
const DENIED = ["/Users/p/.gemini", "/Users/p/.agents", "/Users/p/Library/Caches/houge-daemon"];

function withDefaultTmpRoot<T>(f: () => T): T {
  const saved = process.env.HOUGE_DAEMON_TMP_DIR; delete process.env.HOUGE_DAEMON_TMP_DIR;
  try { return f(); } finally { if (saved !== undefined) process.env.HOUGE_DAEMON_TMP_DIR = saved; }
}

describe("ADR 0032 5.1 (n): agy's discovery paths are denied to every sandboxed child", () => {
  it("both profiles read- and write-deny ~/.gemini, ~/.agents and the daemon temp root, after the $HOME write allow", () => {
    const profiles = withDefaultTmpRoot(() => renderSeatbelt(ctx));
    for (const [name, prof] of Object.entries(profiles)) {
      const lines = prof.split("\n");
      const allowHome = lines.indexOf('(allow file-write* (subpath "/Users/p"))');
      expect(allowHome, name).toBeGreaterThan(0);
      for (const p of DENIED) {
        const deny = lines.indexOf(`(deny file-read* file-write* (subpath "${p}"))`);
        expect(deny, `${name} ${p}`).toBeGreaterThan(allowHome);
        // SBPL takes the last matching rule: nothing after the deny may allow anything inside it
        expect(lines.slice(deny + 1).filter((l) => l.startsWith("(allow") && l.includes(p)), `${name} ${p}`).toEqual([]);
      }
    }
  });

  it("the ADR states the rule", () => {
    const adr = readFileSync(join(import.meta.dirname, "..", "..", "docs/decisions/0032-omp-runtime-consolidated.md"), "utf8");
    expect(adr).toContain("(n) *Added 2026-11-18* (the agy analogue of (k))");
  });

  it("an agy leg's own cwd is a fresh dir under the daemon temp root, and a cwd inside a git repo is refused", () => {
    const leg = readFileSync(join(import.meta.dirname, "..", "..", "src/llm/providers/agy-leg.ts"), "utf8");
    expect(leg).toMatch(/cwd = await daemonMkdtemp\("houge-agy-"\)/);
    expect(leg).toMatch(/if \(gitAncestor\(cwd\) !== null\)/);
  });
});
