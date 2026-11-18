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

// Spec 2026-11-18 §3.2 step 7, fix round 1: the wiki verifier's reader receives every recorded read digest. When one of them
// came from gmail_read / google_api (digest + verbatim trusted extract), the verifier must never take an agy-cli leg.
// Removing the `mailDerived` exclusion in executeWikiUpsert turns the gmail_read case RED (an agy spawn happens).
const dirs: string[] = []; const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PAGE = '{"title":"T","summary":"S","key_facts":["f"],"body_md":"## B\\nbody"}';

async function wikiVerify(actions: string[]): Promise<{ calls: AgySpawnCall[]; agyRows: number; ok: boolean }> {
  const root = mkdtempSync(join(tmpdir(), "hagyw-")); dirs.push(root);
  process.env.HOUGE_WIKI_ENABLED = "1"; process.env.HOUGE_TOMBSTONE_PATH = join(root, "houge.kill");
  process.env.HOUGE_EMBED_URL = "http://127.0.0.1:9/none";
  useFakeOmp({ "*": { text: PAGE } }, root);
  const store = RunStore.openInMemory();
  const calls: AgySpawnCall[] = [];
  const roles = { chains: () => ({ ...staticRoleChains(), reader: parseModelChain("agy-cli/gemini-3.8-flash:low") }) } as unknown as RoleResolver;
  const worker = new CoreWorker(store, join(root, "project"), undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => null, undefined, undefined, { dataDir: root, distDir: tmpOmpDist(root), roles, agyDeps: fakeAgy(replayAgy("text-ok", calls)) });
  const run_id = createQueuedTurnRun(store); const claim = store.claimRun(run_id, "w", 120)!;
  const turnCtx = {
    recentTurns: [], turnChars: 0, ranOnce: new Set<string>(), evolutionNotices: [], memory: {},
    externalReads: actions.map((action, i) => ({ action, digest: `digest ${i}\nverification code 123456` })),
    sourceUrls: actions.map((_, i) => `https://s${i}.example/p`)
  };
  const r = await (worker as unknown as { executeWikiUpsert(...a: unknown[]): Promise<{ ok: boolean }> })
    .executeWikiUpsert(turnCtx, "wiki_build", { topic: "Topic" }, claim);
  const agyRows = store.getLedgerEvents(run_id).filter((e) => e.event_type === "llm_attempt" && (e.payload as { provider?: string }).provider === "agy-cli").length;
  store.close();
  return { calls, agyRows, ok: r.ok };
}

describe("the wiki verifier never sends mail-derived reads to agy", () => {
  it.each(["gmail_read", "google_api"])("a turn with a %s read spawns no agy leg in the verifier", async (tool) => {
    const { calls, agyRows } = await wikiVerify([tool, "http_fetch"]);
    expect(calls).toHaveLength(0);
    expect(agyRows).toBe(0);
  });
  it("a turn with only web reads may use the agy reader leg", async () => {
    const { calls, agyRows } = await wikiVerify(["http_fetch", "web_search"]);
    expect(calls.length).toBeGreaterThan(0);
    expect(agyRows).toBeGreaterThan(0);
  });
});
