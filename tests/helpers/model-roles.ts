import { readFileSync } from "node:fs";
import { parseOmpCatalog } from "../../src/omp/model-catalog.js";
import type { CatalogModel } from "../../src/omp/model-roles.js";
import { RoleResolver, type OverrideKey } from "../../src/omp/role-resolver.js";
import type { RunStore } from "../../src/run/run-store.js";

/** A neutral `omp --profile houge models --json` catalog (tests/fixtures/omp-models.json): every list id, the Antigravity entries (now ineligible) and the twins; agy's Gemini entries are added by fixtureCatalog(). */
export const CATALOG_FIXTURE = new URL("../fixtures/omp-models.json", import.meta.url).pathname;

/** What `agy models` lists (Gemini only, provider `agy-cli`; spec 2026-11-18 §3.3): the fixture is omp's listing, so these join it here. */
export const AGY_FIXTURE_MODELS: readonly CatalogModel[] = [
  { provider: "agy-cli", id: "gemini-4-hydrogen", thinking: ["low", "medium", "high"] },
  { provider: "agy-cli", id: "gemini-3.1-pro", thinking: ["low", "high"] }
];

/** A recorded omp listing with its Gemini ids moved to provider agy-cli, as `agy models` lists them (spec 2026-11-18 §3.3). */
export function withAgyGemini(c: readonly CatalogModel[]): CatalogModel[] {
  return c.map((m) => (m.provider === "google-antigravity" && m.id.startsWith("gemini-") ? { ...m, provider: "agy-cli" } : m));
}

/**
 * Spec 2026-11-18 §3.3: a provider with no entry in the catalog keeps its legs. A test that means "this provider's list
 * models left" adds these, so each allowed provider stays listed with an id no list names and the catalog filter applies.
 */
export const STILL_LISTED: readonly CatalogModel[] = ["anthropic", "agy-cli", "kimi-code", "openai-codex"].map((provider) => ({ provider, id: "no-list-names-this", thinking: null }));

/** The fixture through the real parser plus the agy listing, so a test sees exactly what the resolver would. */
export function fixtureCatalog(): CatalogModel[] {
  const c = parseOmpCatalog(readFileSync(CATALOG_FIXTURE, "utf8"));
  if (!c) throw new Error("the catalog fixture did not parse");
  return [...c, ...AGY_FIXTURE_MODELS];
}

/** A resolver over `catalog` with Paco's overrides already recorded (as `/models set` would), the catalog read once. */
export async function pinnedRoles(
  store: RunStore, catalog: CatalogModel[], overrides: Partial<Record<OverrideKey, string>> = {}, env: () => NodeJS.ProcessEnv = () => ({})
): Promise<RoleResolver> {
  for (const [key, pattern] of Object.entries(overrides)) store.recordModelRoleOverride({ key: key as OverrideKey, pattern: pattern ?? "", actor: "test" });
  const roles = new RoleResolver({ store, env, readCatalog: async () => catalog });
  await roles.refreshCatalog();
  return roles;
}

/** Spec §4.2 bootstrap: every key's resolution on the seeded heads over a catalog that lists them — the spec 2026-11-18 §3.4 lists. */
export const SEED_LISTS: Readonly<Record<string, readonly string[]>> = {
  fast: ["anthropic/claude-sonnet-5-5:low", "kimi-code/k3:low"],
  default: ["anthropic/claude-opus-5-5:medium", "kimi-code/k3:low"],
  thinking: ["anthropic/claude-opus-5-5:high", "kimi-code/k3:high"],
  reader: ["kimi-code/k3:low", "openai-codex/gpt-6.1-sol:low", "agy-cli/gemini-4-hydrogen:low"],
  vision: ["kimi-code/k3:low", "agy-cli/gemini-4-hydrogen:low"],
  tiny: ["kimi-code/k3:low", "agy-cli/gemini-4-hydrogen:low"],
  "judges:0": ["kimi-code/k3"], "judges:1": ["openai-codex/gpt-6.1-sol"], "judges:2": [],
  chair: ["anthropic/claude-opus-5-5:low"],
  reviewer: ["kimi-code/k3:high", "anthropic/claude-opus-5-5:medium"],
  grow_review: ["kimi-code/k3:high", "openai-codex/gpt-6.1-sol:high"]
};
