import { readFileSync } from "node:fs";
import path from "node:path";
import type { OneShotDeps } from "../../src/llm/providers/omp.js";
import type { StreamSpawnImpl, StreamSpawnOpts, StreamSpawnResult } from "../../src/omp/child-env.js";
import type { SelfTestGate } from "../../src/llm/providers/agy-guard.js";

/**
 * The agy deps every `spawnOneShot` call needs (a required field, like `audit`). Tests only, never real agy:
 * the guard passes, and a spawn throws, so an omp-only test that reached an agy leg by mistake fails `transport`.
 */
export const INERT_AGY: OneShotDeps["agy"] = {
  latched: () => false,
  latch: () => {},
  ensureSelfTest: async () => "pass",
  spawn: async () => { throw new Error("test: this call must not spawn agy"); }
};

const FX = path.join(import.meta.dirname, "..", "fixtures", "agy");

export interface AgySpawnCall { file: string; args: string[]; opts: StreamSpawnOpts }

/** Replays a recorded agy stream (tests/fixtures/agy/README.md) through onLine, as the real spawner does. */
export function replayAgy(name: string, calls: AgySpawnCall[] = [], over: Partial<StreamSpawnResult> = {}): StreamSpawnImpl {
  return async (file, args, opts) => {
    calls.push({ file, args, opts });
    const code = name.startsWith("synthetic/") ? 0 : Number(readFileSync(path.join(FX, `${name}.exit`), "utf8").trim());
    for (const line of readFileSync(path.join(FX, `${name}.stdout.jsonl`), "utf8").split("\n")) {
      if (opts.onLine(line) === "kill") return { code: null, ended: "line", stderrExcerpt: "" };
    }
    return { code, ended: "exit", stderrExcerpt: "", ...over };
  };
}

/** A spawn that emits nothing and ends as `result` says (a spawn error, a timeout, an abort, an empty exit). */
export function endedAgy(result: StreamSpawnResult, calls: AgySpawnCall[] = []): StreamSpawnImpl {
  return async (file, args, opts) => { calls.push({ file, args, opts }); return result; };
}

/** Agy deps over a given spawn; `latched` / `gate` drive the guard, and every latch call is kept. */
export function fakeAgy(spawn: StreamSpawnImpl, o: { latched?: boolean; gate?: SelfTestGate } = {}): OneShotDeps["agy"] & { latches: unknown[][] } {
  const latches: unknown[][] = [];
  return { latches, latched: () => o.latched ?? false, latch: (...a) => { latches.push(a); }, ensureSelfTest: async () => o.gate ?? "pass", spawn };
}
