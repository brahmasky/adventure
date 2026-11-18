import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreWorker } from "../../src/core/core-worker.js";
import { parseModelChain } from "../../src/omp/model-string.js";
import { staticRoleChains } from "../../src/omp/model-roles.js";
import type { RoleResolver } from "../../src/omp/role-resolver.js";
import { RunStore } from "../../src/run/run-store.js";
import { fakeAgy, replayAgy, type AgySpawnCall } from "../helpers/agy-deps.js";
import { tmpOmpDist, useFakeOmp } from "../helpers/omp-env.js";
import { createQueuedTurnRun } from "../helpers/runs.js";

// Spec 2026-11-18 §3.2 step 7: Gmail and google_api output is the most sensitive input Houge reads; the quarantine's reader
// must never be an agy-cli leg for it, while any other read (http_fetch) may use the same chain. Removing the
// `excludeProviders` line from ompQuarantine turns the gmail_read case RED: the agy spawn happens.
const dirs: string[] = []; const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function quarantine(tool: string): Promise<{ calls: AgySpawnCall[]; agyRows: number }> {
  const root = mkdtempSync(join(tmpdir(), "hagyq-")); dirs.push(root);
  useFakeOmp({ "*": { text: "unused" } }, root);
  const store = RunStore.openInMemory();
  const calls: AgySpawnCall[] = [];
  const roles = { chains: () => ({ ...staticRoleChains(), reader: parseModelChain("agy-cli/gemini-3.8-flash:low") }) } as unknown as RoleResolver;
  // llm adapter undefined: the DEFAULT seat adapter (the one-shot walk) is what is under test
  const worker = new CoreWorker(store, join(root, "project"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => null, undefined, undefined, { dataDir: root, distDir: tmpOmpDist(root), roles, agyDeps: fakeAgy(replayAgy("text-ok", calls)) });
  const run_id = createQueuedTurnRun(store); const claim = store.claimRun(run_id, "w", 120)!;
  const out = await worker.buildOmpTools(claim, "555").quarantine(tool, { url: "https://x.example/p", content: "hello" });
  expect(out.digest).toBeTruthy();
  const agyRows = store.getLedgerEvents(run_id).filter((e) => e.event_type === "llm_attempt" && (e.payload as { provider?: string }).provider === "agy-cli").length;
  store.close();
  return { calls, agyRows };
}

describe("the quarantine reader never takes an agy leg for Google identity reads", () => {
  it.each(["gmail_read", "google_api"])("%s with an agy-only reader chain spawns nothing and fails closed", async (tool) => {
    const { calls, agyRows } = await quarantine(tool);
    expect(calls).toHaveLength(0);
    expect(agyRows).toBe(0);
  });
  it("http_fetch with the same chain reaches the agy leg", async () => {
    const { calls, agyRows } = await quarantine("http_fetch");
    expect(calls.length).toBeGreaterThan(0);
    expect(agyRows).toBeGreaterThan(0);
  });
});
