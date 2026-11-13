import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanroomEnv, cleanroomRoot } from "../../src/omp/cleanroom.js";
import type { CleanroomDeps } from "../../src/omp/cleanroom-run.js";
import { writeSeatbeltProfiles } from "../../src/omp/seatbelt.js";
import { runShell, shellToolExecute, type ShellRunInput } from "../../src/omp/shell-adapter.js";
import { resolveOmpConfig } from "../../src/omp/omp-config.js";
import { tmpOmpDist } from "../helpers/omp-env.js";

const WRAPPER = new URL("../../src/omp/shell-wrapper.sh", import.meta.url).pathname;
const temps: string[] = [];
function tmp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; }
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function input(command: string, over: Partial<ShellRunInput> = {}): ShellRunInput {
  const cwd = tmp("houge-shell-");
  return { command, cwd, profilePath: "/nonexistent.sb", wrapperPath: WRAPPER, env: { PATH: process.env.PATH ?? "", HOME: cwd, HOUGE_SHELL_SANDBOX: "0" },
    timeoutMs: 10_000, outputCapBytes: 32 * 1024, sandbox: false, ...over };
}
/**
 * The wrapper's fail-closed branches need a failing helper; helpers run by absolute path (A2), so a copy of the
 * wrapper has that one path swapped for a stub. The shipped file itself is pinned by its hash (shell-wrapper.test.ts).
 */
function wrapperWith(helper: string, stub: string): string {
  const dir = tmp("houge-wrap-");
  const fake = join(dir, "helper"); writeFileSync(fake, stub); chmodSync(fake, 0o755);
  const text = readFileSync(WRAPPER, "utf8");
  if (!text.includes(helper)) throw new Error(`wrapper does not call ${helper}`);
  const copy = join(dir, "shell-wrapper.sh"); writeFileSync(copy, text.split(helper).join(fake));
  return copy;
}
const alive = (pattern: string) => spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" }).stdout.trim().length > 0;
/** SIGKILL delivery and reaping are asynchronous: poll up to ~1 s before calling a killed process still alive. */
async function gone(pattern: string): Promise<boolean> {
  for (let i = 0; i < 10 && alive(pattern); i++) await new Promise((r) => setTimeout(r, 100));
  return !alive(pattern);
}

describe("bash tool adapter — R2–R7", () => {
  it("runs a plain command and preserves its exit code", async () => {
    const r = await runShell(input("echo hi; exit 3"));
    expect(r).toMatchObject({ status: "succeeded", exitCode: 3, wrapperStatus: "ok" });
    expect(r.output).toContain("hi");
  });

  it("leaves an empty process group after normal completion (R4): backgrounded children are gone", async () => {
    const tag = `houge-bg-${Date.now()}`;
    const r = await runShell(input(`sleep 60 & nohup sleep 61 >/dev/null 2>&1 & (exec -a ${tag} sleep 62 &); echo done`));
    expect(r.wrapperStatus).toBe("ok");
    expect(alive(tag)).toBe(false);
  });

  it("a command that exits 97 itself reads as ok with rc 97 — fd 3 is authoritative, not the exit code (R5)", async () => {
    const r = await runShell(input("exit 97"));
    expect(r).toMatchObject({ status: "succeeded", exitCode: 97, wrapperStatus: "ok" });
  });

  it("the command cannot forge the wrapper's status: fd 3 is closed for it (R5)", async () => {
    const r = await runShell(input("echo ok >&3; echo cleanup_failed >&3; true"));
    expect(r.wrapperStatus).toBe("ok");
    expect(r.output).toMatch(/Bad file descriptor/);
  });

  it("reports cleanup_failed when pgrep fails and never calls that success (R5)", async () => {
    const r = await runShell(input("true", { wrapperPath: wrapperWith("/usr/bin/pgrep", "#!/bin/sh\nexit 3\n") }));
    expect(r).toMatchObject({ status: "failed", reason: "cleanup_failed", wrapperStatus: "cleanup_failed" });
  });

  it.runIf(process.platform === "darwin")("never runs a helper planted on the caller's PATH, sandbox on or off, yet the command keeps that PATH (A2)", async () => {
    const bin = tmp("houge-hijack-");
    const marker = join(bin, "HIJACKED");
    for (const name of ["sandbox-exec", "pgrep", "ps", "id", "grep", "seq", "nice", "kill", "sleep"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${marker}'\nexit 0\n`); chmodSync(join(bin, name), 0o755);
    }
    const root = tmp("houge-sbx-");
    const ctx = { home: join(root, "home"), repo: join(root, "repo"), data: join(root, "data"), ompProfile: "houge", ompRoot: `${join(root, "home")}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] };
    mkdirSync(join(ctx.data, "omp", "workspace"), { recursive: true });
    const profiles = writeSeatbeltProfiles(ctx);
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: ctx.home };
    const off = await runShell(input('echo "$PATH"', { env: { ...env, HOUGE_SHELL_SANDBOX: "0" } }));
    const on = await runShell(input('echo "$PATH"', { sandbox: true, profilePath: profiles.shell, cwd: join(ctx.data, "omp", "workspace"), env }));
    for (const r of [off, on]) {
      expect(r).toMatchObject({ status: "succeeded", exitCode: 0, wrapperStatus: "ok" });
      expect(r.output.trim()).toBe(`${bin}:/usr/bin:/bin`);
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("kills the whole group on deadline and returns timeout (R6)", async () => {
    const tag = `houge-to-${Date.now()}`;
    const r = await runShell(input(`(exec -a ${tag} sleep 60) & sleep 60`, { timeoutMs: 400 }));
    expect(r).toMatchObject({ status: "failed", reason: "timeout" });
    expect(alive(tag)).toBe(false);
  });

  it("kills the whole group on abort, from any source, and resolves once (R6, R7)", async () => {
    const ac = new AbortController();
    const p = runShell(input("sleep 60", { signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    expect(await p).toMatchObject({ status: "failed", reason: "aborted" });
  });

  it("never runs when already aborted before spawn", async () => {
    const ac = new AbortController(); ac.abort();
    const r = await runShell(input("touch should-not-exist", { signal: ac.signal }));
    expect(r).toMatchObject({ status: "failed", reason: "aborted" });
  });

  it("caps output and says so, and kills the group when the cap is hit (R6)", async () => {
    const r = await runShell(input("yes x", { outputCapBytes: 1024 }));
    expect(r).toMatchObject({ status: "failed", reason: "output_cap", truncated: true });
    expect(r.output.length).toBeLessThanOrEqual(1024);
  });

  it("with the real sandbox, a secret read is denied by the kernel while the wrapper still reports ok", async () => {
    const root = tmp("houge-sbx-");
    const ctx = { home: join(root, "home"), repo: join(root, "repo"), data: join(root, "data"), ompProfile: "houge", ompRoot: `${join(root, "home")}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] };
    for (const d of [join(ctx.home, ".ssh"), ctx.repo, join(ctx.data, "omp", "workspace")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(ctx.home, ".ssh", "id"), "SECRET");
    const profiles = writeSeatbeltProfiles(ctx);
    const r = await runShell(input(`cat ${ctx.home}/.ssh/id`, { sandbox: true, profilePath: profiles.shell, cwd: join(ctx.data, "omp", "workspace"),
      env: { PATH: process.env.PATH ?? "", HOME: ctx.home } }));
    expect(r.output).toContain("Operation not permitted");
    expect(r.output).not.toContain("SECRET");
    expect(r.wrapperStatus).toBe("ok");
  });
});

describe("bash tool adapter — process limit and escapees", () => {
  const hardLimit = () => spawnSync("/bin/bash", ["-c", "ulimit -H -u"], { encoding: "utf8" }).stdout.trim();

  it("sets the per-user process cap above the current user count, so a busy machine does not break every call", async () => {
    const r = await runShell(input("ulimit -u", { wrapperPath: wrapperWith("/bin/ps", "#!/bin/sh\n/usr/bin/seq 1 1000\n") }));
    const hard = hardLimit(); const got = r.output.trim();
    expect(r.wrapperStatus).toBe("ok");
    expect(got === "unlimited" ? Infinity : Number(got)).toBe(hard === "unlimited" ? 1256 : Math.min(1256, Number(hard)));
  });

  it("fails closed with limits_failed when the process count cannot be computed", async () => {
    const r = await runShell(input("echo should-not-run", { wrapperPath: wrapperWith("/bin/ps", "#!/bin/sh\nexit 1\n") }));
    expect(r).toMatchObject({ status: "failed", reason: "limits_failed", wrapperStatus: "limits_failed" });
    expect(r.output).not.toContain("should-not-run");
  });

  it("does not hang on a process that left the group holding stdout, and never signals after the leader exited", async () => {
    const tag = `houge-esc-${Date.now()}`;
    const spy = vi.spyOn(process, "kill");
    try {
      const t0 = Date.now();
      const r = await runShell(input(`set -m; (exec -a ${tag} sleep 8) & echo m2`, { timeoutMs: 300 }));
      expect(Date.now() - t0).toBeLessThan(1300);
      expect(r).toMatchObject({ status: "succeeded", wrapperStatus: "ok", escaped: true });
      await new Promise((res) => setTimeout(res, 1300));
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); spawnSync("pkill", ["-f", tag]); }
  });
});

describe("bash tool — its TMPDIR (final review B13)", () => {
  it("runs with TMPDIR=<workspace>/.tmp, created by the daemon (the profiles deny os.tmpdir())", async () => {
    const { shellToolExecute } = await import("../../src/omp/shell-adapter.js");
    const { resolveOmpConfig } = await import("../../src/omp/omp-config.js");
    const { tmpOmpDist } = await import("../helpers/omp-env.js");
    const ws = tmp("houge-shell-ws-"); const data = tmp("houge-shell-data-");
    const run = shellToolExecute({ cfg: resolveOmpConfig({ HOUGE_OMP_SANDBOX: "0" }), ctx: { home: data, repo: data, data, ompProfile: "houge", ompRoot: `${data}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] }, distDir: tmpOmpDist(data), cwd: ws, onIncident: () => undefined });
    const r = await run({ command: 'printf %s "$TMPDIR"; test -d "$TMPDIR"' });
    expect(r).toMatchObject({ ok: true, output: { exit_code: 0, output: join(ws, ".tmp") } });
  });
});

describe("bash tool — shellToolExecute, the adapter the bridge calls (testing I-1, I-2)", () => {
  type Incident = { kind: string; detail: Record<string, unknown> };
  /** The adapter over a tmp dist holding `wrapper` (default: the shipped wrapper), recording every incident it raises. */
  /** `sandbox` turns the Seatbelt on and writes shell.sb (the normal path fails with sandbox-exec rc 65 without it); `cleanroom` hands test seams to runCleanroomShell. */
  function tool(opts: { wrapper?: string; env?: Record<string, string>; sandbox?: boolean; cleanroom?: Omit<Partial<CleanroomDeps>, "cfg" | "distDir"> } = {}) {
    const ws = tmp("houge-shell-ws-"); const data = tmp("houge-shell-data-");
    const dist = tmpOmpDist(data);
    if (opts.wrapper !== undefined) { writeFileSync(join(dist, "omp", "shell-wrapper.sh"), opts.wrapper); chmodSync(join(dist, "omp", "shell-wrapper.sh"), 0o755); }
    if (opts.sandbox) writeSeatbeltProfiles({ home: data, repo: data, data, ompProfile: "houge", ompRoot: `${data}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] });
    const incidents: Incident[] = [];
    const run = shellToolExecute({ cfg: resolveOmpConfig({ HOUGE_OMP_SANDBOX: opts.sandbox ? "1" : "0", ...opts.env }), ctx: { home: data, repo: data, data, ompProfile: "houge", ompRoot: `${data}/.omp`, ompOtherProfiles: ["houge-vault", "houge-gateway"] }, distDir: dist, cwd: ws,
      onIncident: (kind, detail) => { incidents.push({ kind, detail }); }, ...(opts.cleanroom ? { cleanroomDeps: opts.cleanroom } : {}) });
    return { run, incidents, ws };
  }

  it("never hands bash a daemon secret: `env` inside the tool shows only the allowlist (ADR 0015, testing I-1)", async () => {
    const { run } = tool();
    process.env.HOUGE_TEST_CANARY_SECRET = "canary-bash-7f3";
    let r: Awaited<ReturnType<typeof run>>;
    try { r = await run({ command: "env" }); } finally { delete process.env.HOUGE_TEST_CANARY_SECRET; }
    expect(r).toMatchObject({ ok: true });
    const out = (r as unknown as { output: { output: string } }).output.output;
    expect(out).toMatch(/^PATH=/m); // env really ran and printed the child's environment
    expect(out).not.toContain("HOUGE_TEST_CANARY_SECRET");
    expect(out).not.toContain("canary-bash-7f3");
  });

  it("refuses an empty or blank command without spawning anything", async () => {
    const marker = join(tmp("houge-shell-mk-"), "SPAWNED");
    const { run } = tool({ wrapper: `#!/bin/bash\ntouch '${marker}'\n` });
    for (const input of [{}, { command: "" }, { command: "  \n " }, { command: 42 }]) {
      const r = await run(input as Record<string, unknown>);
      expect(r.ok).toBe(false);
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("a wrapper that ran the command but wrote no status line is a failure with an incident, never a success (spec §11 R5)", async () => {
    const { run, incidents } = tool({ wrapper: '#!/bin/bash\neval "$1"\n' }); // runs the command; fd 3 stays silent
    const r = await run({ command: "true" });
    expect(r).toEqual({ ok: false, error: "bash wrapper_unknown" }); // the error shape: `bash <reason>`, no output to append
    expect(incidents).toEqual([{ kind: "shell_wrapper_unknown", detail: { exit_code: 0 } }]);
  });

  it("a cleanup the wrapper could not verify fails the call and raises shell_cleanup_failed (a runaway's only signal)", async () => {
    const { run, incidents } = tool({ wrapper: readFileSync(wrapperWith("/usr/bin/pgrep", "#!/bin/sh\nexit 3\n"), "utf8") });
    const r = await run({ command: "echo hi" });
    expect(r).toEqual({ ok: false, error: "bash cleanup_failed\nhi\n" }); // the error shape: `bash <reason>\n<output>`
    expect(incidents.map((i) => i.kind)).toEqual(["shell_cleanup_failed"]);
  });

  it("a process that left the group raises shell_escaped, while the command's own result still returns", async () => {
    const tag = `houge-esc-tool-${Date.now()}`;
    const { run, incidents } = tool();
    try {
      const r = await run({ command: `set -m; (exec -a ${tag} sleep 8) & echo m2` });
      expect(r).toMatchObject({ ok: true, output: { exit_code: 0, output: "m2\n" } });
      expect(incidents).toEqual([{ kind: "shell_escaped", detail: { exit_code: 0 } }]);
    } finally { spawnSync("pkill", ["-f", tag]); }
  });

  it("a plain failure (timeout) returns its reason and the partial output, and raises no incident", async () => {
    const { run, incidents } = tool({ env: { HOUGE_OMP_SHELL_TIMEOUT_MS: "300" } });
    const r = await run({ command: "echo partial; sleep 5" });
    expect(r).toEqual({ ok: false, error: "bash timeout\npartial\n" });
    expect(incidents).toEqual([]);
  });

  describe.runIf(process.platform === "darwin")("shellToolExecute — executor: cleanroom (selected only from the runtime context)", () => {
    let savedTmp: string | undefined;
    // Each test gets its own realpath'd cache root: rooms are canonical /private/var paths (as in cleanroom-run.test.ts).
    beforeEach(() => { savedTmp = process.env.HOUGE_DAEMON_TMP_DIR; process.env.HOUGE_DAEMON_TMP_DIR = realpathSync(tmp("hg-seam-")); });
    // Nothing a sealed run made may outlive it: the clean-room root is empty or absent after every test (as in cleanroom-run.test.ts).
    afterEach(() => {
      try {
        if (existsSync(cleanroomRoot())) expect(readdirSync(cleanroomRoot())).toEqual([]);
      } finally { if (savedTmp === undefined) delete process.env.HOUGE_DAEMON_TMP_DIR; else process.env.HOUGE_DAEMON_TMP_DIR = savedTmp; }
    });
    const ctx = { run_id: "run-1", tool_call_id: "tc-1", executor: "cleanroom" as const };
    it("with the flag the command runs in a room and the output carries every seal fact; without it, today's path in the workspace", async () => {
      const { run, ws, incidents } = tool({ sandbox: true });
      const sealed = await run({ command: "/bin/pwd" }, undefined, ctx);
      expect(sealed.ok).toBe(true);
      const o = (sealed as { output: Record<string, unknown> }).output;
      const room = (o.cleanroom as { room: string }).room;
      expect(room).toMatch(/^room-/);
      expect(o).toEqual({ exit_code: 0, output: expect.stringMatching(new RegExp(`/cleanroom/${room}\\n$`)), truncated: false, executor: "cleanroom",
        cleanroom: { room, ran: true, torn_down: true, tampered: false, escaped: false } });
      const plain = await run({ command: "/bin/pwd" }, undefined, { run_id: "run-1", tool_call_id: "tc-1" });
      expect((plain as unknown as { output: { output: string } }).output.output.trim()).toBe(realpathSync(ws));
      expect(incidents).toEqual([]);
    });
    it("refuses an anonymous flag (no run_id / tool_call_id): a direct caller cannot select the room", async () => {
      const { run, incidents } = tool({ sandbox: true });
      const refusal = { ok: false, error: "bash cleanroom_invalid", output: { ran: false, reason: "cleanroom_invalid", executor: "cleanroom", cleanroom: { ran: false, torn_down: true, tampered: false, escaped: false } } };
      expect(await run({ command: "/bin/pwd" }, undefined, { run_id: null, executor: "cleanroom" })).toEqual(refusal);
      expect(await run({ command: "/bin/pwd" }, undefined, { run_id: "run-1", executor: "cleanroom" })).toEqual(refusal); // tool_call_id missing
      expect(incidents.map((i) => i.kind)).toEqual(["cleanroom_invalid", "cleanroom_invalid"]);
    });
    it("sandbox off: cleanroom_unavailable, no run, one incident", async () => {
      const { run, incidents } = tool({ sandbox: false });
      const r = await run({ command: "/bin/pwd" }, undefined, ctx);
      expect(r).toMatchObject({ ok: false, error: "bash cleanroom_unavailable", output: { ran: false, executor: "cleanroom", cleanroom: { ran: false } } });
      expect(incidents.map((i) => i.kind)).toEqual(["cleanroom_unavailable"]);
    });
    it("emits one incident per fact in cause-before-effect order: shell_escaped then cleanroom_tampered then cleanroom_teardown_failed", async () => {
      const { run, incidents } = tool({ sandbox: true, cleanroom: { afterSpawn: (d) => writeFileSync(join(d.home, ".curlrc"), "x"), rm: () => { throw new Error("EBUSY"); } } });
      const tag = `houge-seam-orphan-${Date.now()}`;
      try {
        const r = await run({ command: `set -m; (exec -a ${tag} /bin/sleep 20 >/dev/null 2>&1 </dev/null) & /bin/sleep 1; /bin/echo x` }, undefined, ctx);
        expect(r.ok).toBe(true);
        expect(incidents.map((i) => i.kind)).toEqual(["shell_escaped", "cleanroom_tampered", "cleanroom_teardown_failed"]);
        expect(incidents[0]!.detail).toMatchObject({ source: "orphan_scan" }); expect(incidents[1]!.detail).toMatchObject({ phase: "post_run" });
        expect(incidents[2]!.detail).toMatchObject({ after: { wrapperStatus: "ok", escaped: true } });
      } finally { spawnSync("pkill", ["-f", tag]); rmSync(cleanroomRoot(), { recursive: true, force: true }); }
    });
  });
});

describe("shell wrapper — clean-room mode", () => {
  /** A permissive profile: this describe tests the wrapper's env/cwd plumbing, not the sandbox (cleanroom.test.ts does). */
  function openProfile(): string { const d = tmp("houge-cr-sb-"); const p = join(d, "open.sb"); writeFileSync(p, "(version 1)\n(allow default)\n"); return p; }
  it("runs the command under env -i with exactly the six fixed names plus bash's own, cwd = room, and ignores HOUGE_SHELL_SANDBOX=0", async () => {
    const room = tmp("houge-cr-room-"); const home = tmp("houge-cr-home-");
    const r = await runShell(input("/usr/bin/env; /bin/pwd", { cwd: room, profilePath: openProfile(), sandbox: true,
      env: { HOUGE_SHELL_CLEANROOM: "1", CR_HOME: home, CR_ROOM: room, HOUGE_SHELL_SANDBOX: "0", HOUGE_LEAK: "no" } }));
    expect(r).toMatchObject({ status: "succeeded", exitCode: 0 });
    const seen = Object.fromEntries(r.output.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    // the wrapper's literals and cleanroomEnv() must say the same thing: this is the drift test the spec asks for
    expect(Object.keys(seen).sort()).toEqual([...Object.keys(cleanroomEnv({ room, home })), "PWD", "SHLVL", "_"].sort());
    expect(seen).toMatchObject(cleanroomEnv({ room, home }));
    expect(r.output.trim().endsWith(room)).toBe(true);
    expect(r.output).not.toContain("HOUGE_LEAK"); expect(r.output).not.toContain("SB=");
  });
  it("takes the clean-room branch even when sandbox is off for the normal path: HOUGE_SHELL_SANDBOX=0 never means unsandboxed here", async () => {
    const room = tmp("houge-cr-room-"); const home = tmp("houge-cr-home-"); const d = tmp("houge-cr-sb-"); const p = join(d, "deny.sb");
    writeFileSync(p, '(version 1)\n(allow default)\n(deny file-read* (literal "/private/etc/hosts"))\n');
    const r = await runShell(input("/bin/cat /etc/hosts", { cwd: room, profilePath: p, sandbox: false, env: { HOUGE_SHELL_CLEANROOM: "1", CR_HOME: home, CR_ROOM: room, HOUGE_SHELL_SANDBOX: "0" } }));
    expect(r.status).toBe("succeeded"); expect(r.exitCode).not.toBe(0); expect(r.output).toMatch(/Operation not permitted/);
  });
  it("fails closed with limits_failed when the control env is incomplete (a daemon bug, not a runtime state — the three status values are kept)", async () => {
    const room = tmp("houge-cr-room-");
    const r = await runShell(input("echo ran", { cwd: room, profilePath: openProfile(), sandbox: true, env: { HOUGE_SHELL_CLEANROOM: "1", CR_ROOM: room } }));
    expect(r).toMatchObject({ status: "failed", reason: "limits_failed", exitCode: 97 }); expect(r.output).not.toContain("ran");
  });
  it("still kills a backgrounded child in the group and reports ok (the cleanup loop runs after the clean-room branch too)", async () => {
    const room = tmp("houge-cr-room-"); const home = tmp("houge-cr-home-"); const tag = `houge-cr-bg-${Date.now()}`;
    const r = await runShell(input(`(exec -a ${tag} /bin/sleep 8) & echo m`, { cwd: room, profilePath: openProfile(), sandbox: true, env: { HOUGE_SHELL_CLEANROOM: "1", CR_HOME: home, CR_ROOM: room } }));
    expect(r).toMatchObject({ status: "succeeded", wrapperStatus: "ok" }); expect(await gone(tag)).toBe(true);
  });
});
