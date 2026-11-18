import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_FILE_TEXT,
  AGY_MEDIA_AGENT,
  AGY_PREAMBLE,
  AGY_PROMPT_MAX_BYTES,
  AGY_TEXT_AGENT,
  agyArgv,
  agyBinary,
  agyHome,
  agyPrompt,
  mediaReadLine,
  resolveAgyBinary,
  writeAgentFile
} from "../../../src/llm/providers/agy-agents.js";

// The pins are the review surface: changing an agent file's text changes this test in the same commit.
const PIN = {
  "houge-text": "5cd6a4c7d709e1ed1c209f575956d4d731c369837163fe24e7226876c20da4d2",
  "houge-media": "a2e881d643ab2a7d5ecdf4ae872dda17efa7be451e07e387e6c255b75df6a0a7"
} as const;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const tmp = (): string => mkdtempSync(path.join(tmpdir(), "agy-agents-"));

describe("agy agent files are pinned text (the containment surface)", () => {
  it("hashes to the reviewed pin", () => {
    expect(sha(AGENT_FILE_TEXT["houge-text"])).toBe(PIN["houge-text"]);
    expect(sha(AGENT_FILE_TEXT["houge-media"])).toBe(PIN["houge-media"]);
  });

  it("grants no tool to the text agent and only view_file to the media agent", () => {
    expect(AGENT_FILE_TEXT["houge-text"].split("\n")).toContain("tools: []");
    expect(AGENT_FILE_TEXT["houge-media"].split("\n")).toContain("tools: [view_file]");
  });

  it("writes <cwd>/.agents/agents/<name>.md at 0600 and refuses to overwrite", () => {
    const cwd = tmp();
    writeAgentFile(cwd, AGY_TEXT_AGENT);
    const file = path.join(cwd, ".agents", "agents", "houge-text.md");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => writeAgentFile(cwd, AGY_TEXT_AGENT)).toThrow(/EEXIST/);
  });
});

describe("agy argv and prompt", () => {
  const FORBIDDEN = ["--dangerously-skip-permissions", "--settings", "--add-dir", "--continue", "--conversation"];

  it("is exactly the contracted argv, with --effort only when given", () => {
    const tail = ["--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "--print", "P"];
    expect(agyArgv({ agent: AGY_TEXT_AGENT, model: "m", prompt: "P" })).toEqual(["--agent", "houge-text", "--model", "m", ...tail]);
    expect(agyArgv({ agent: AGY_MEDIA_AGENT, model: "m", effort: "low", prompt: "P" })).toEqual([
      "--agent", "houge-media", "--model", "m", "--effort", "low", ...tail
    ]);
  });

  it("passes no --model when the model is null (agy's own default)", () => {
    expect(agyArgv({ agent: AGY_TEXT_AGENT, model: null, prompt: "P" })).not.toContain("--model");
  });

  it("never carries a forbidden flag, even when the prompt looks like one", () => {
    const argv = agyArgv({ agent: AGY_TEXT_AGENT, model: "m", effort: "low", prompt: "--settings" });
    for (const flag of FORBIDDEN) expect(argv.slice(0, -1)).not.toContain(flag);
  });

  it("opens every prompt with the preamble; the preamble is substantive and untemplated", () => {
    expect(agyPrompt("body").startsWith(`${AGY_PREAMBLE}\n\nbody`)).toBe(true);
    expect(AGY_PREAMBLE.length).toBeGreaterThanOrEqual(600);
    expect(AGY_PREAMBLE).not.toMatch(/[{}]/);
    expect(AGY_PROMPT_MAX_BYTES).toBe(262_144);
  });
});

describe("agy home, binary and media line", () => {
  it("reads HOUGE_AGY_HOME from the injected env first, never the real home when the suite sets one", () => {
    expect(agyHome({ HOUGE_AGY_HOME: "/x" })).toBe("/x");
    const suite = process.env.HOUGE_AGY_HOME;
    expect(suite).toBeTruthy();
    expect(agyHome({})).toBe(suite);
    delete process.env.HOUGE_AGY_HOME;
    try {
      expect(agyHome({})).toBe(homedir());
    } finally {
      process.env.HOUGE_AGY_HOME = suite;
    }
  });

  it("agyBinary defaults to agy", () => {
    expect(agyBinary({})).toBe("agy");
    expect(agyBinary({ HOUGE_AGY_BIN: "/opt/agy" })).toBe("/opt/agy");
  });

  it("resolves an absolute binary only if executable, else the first executable on PATH", () => {
    const a = tmp();
    const b = tmp();
    mkdirSync(a, { recursive: true });
    const exe = path.join(b, "agy");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    const plain = path.join(a, "agy");
    writeFileSync(plain, "x");
    chmodSync(plain, 0o644);
    expect(resolveAgyBinary({ HOUGE_AGY_BIN: exe })).toBe(exe);
    expect(resolveAgyBinary({ HOUGE_AGY_BIN: plain })).toBeNull();
    expect(resolveAgyBinary({ PATH: `${a}:${b}` })).toBe(exe);
    expect(resolveAgyBinary({ PATH: a })).toBeNull();
  });

  it("treats an empty HOUGE_AGY_BIN as unset and skips a directory named agy on PATH", () => {
    const a = tmp();
    const b = tmp();
    mkdirSync(path.join(a, "agy"));
    const exe = path.join(b, "agy");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    expect(agyBinary({ HOUGE_AGY_BIN: "" })).toBe("agy");
    expect(resolveAgyBinary({ HOUGE_AGY_BIN: "", PATH: `${a}:${b}` })).toBe(exe);
    expect(resolveAgyBinary({ HOUGE_AGY_BIN: "", PATH: a })).toBeNull();
    expect(resolveAgyBinary({ HOUGE_AGY_BIN: a })).toBeNull();
  });

  it("names audio vs image and only the basename", () => {
    expect(mediaReadLine("/secret/dir/v.ogg")).toContain("The audio is the file @v.ogg");
    expect(mediaReadLine("/secret/dir/p.png")).toContain("The image is the file @p.png");
    expect(mediaReadLine("/secret/dir/p.png")).not.toContain("secret");
  });
});
