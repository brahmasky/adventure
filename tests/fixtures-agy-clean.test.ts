import { readdirSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "fixtures", "agy");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

describe("agy fixtures carry no machine-specific or personal data", () => {
  const files = walk(ROOT);
  it("finds the fixtures", () => expect(files.length).toBeGreaterThan(20));
  const user = userInfo().username;
  const banned: Array<[string, (s: string) => boolean]> = [
    ["/Users/", (s) => s.includes("/Users/")],
    ["claude-501", (s) => s.includes("claude-501")],
    ["/private/", (s) => s.includes("/private/")],
    ["account user name", (s) => user.length >= 3 && s.includes(user)],
    ["email-shaped string", (s) => /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s)]
  ];
  for (const f of files) {
    it(`${f.slice(ROOT.length + 1)} is clean`, () => {
      const text = readFileSync(f, "utf8");
      for (const [label, hit] of banned) expect(hit(text), label).toBe(false);
    });
  }
});
