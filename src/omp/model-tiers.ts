import type { CatalogModel } from "./model-roles.js";

/**
 * Model tiers (spec 2026-11-02 §4.1, ADR 0028 amendment): a tier is a provider plus an anchored pattern over the catalog id,
 * one capture group per version segment. "Newest" comes from the version in the id (the catalog has no release date).
 * `\d{1,2}` keeps dated snapshots out; the anchors keep out -lite, -highspeed, -256k and previews. A different family is
 * Paco's call (D1, or /models), never this file's.
 *
 * Spec 2026-11-18 §3.3: the Gemini tiers live on provider `agy-cli` (Google is reached only through agy); no Claude tier
 * is on Antigravity. `model_tiers` rows of the removed tiers stay in the DB and are ignored (tierHeadsOf).
 * Spec 2026-11-03 §6.1: the gemini-pro tier reads renames (`gemini-4-argon`), so the next Gemini adopts through the probe like any
 * tier; this replaces 2026-11-02 §4.4's "never a codename without a tap" for Gemini. §6.3: a card proposal stays in the tier's family.
 */
export type TierId = "opus@anthropic" | "sonnet@anthropic" | "gemini-flash" | "gemini-pro" | "codex-sol" | "kimi";
export interface TierDef { id: TierId; provider: string; pattern: RegExp; label: string }

/**
 * A modality or size word after `gemini-N-`: not the pro tier. A new modality is a one-line change here. agy 1.5.25 (2026-12)
 * lists codenames only (`gemini-4-neon|carbon|hydrogen-<effort>`): Paco 2026-12-08 put Hydrogen in the flash tier and Neon
 * (agy's own default) in the pro tier, so Hydrogen and Carbon are not pro.
 */
export const GEMINI_NOT_PRO = "flash|flashlite|lite|preview|image|audio|tts|live|embedding|nano|vision|hydrogen|carbon";
const OPUS = /^claude-opus-(\d{1,2})(?:-(\d{1,2}))?$/;
const SONNET = /^claude-sonnet-(\d{1,2})(?:-(\d{1,2}))?$/;
export const TIERS: readonly TierDef[] = [
  { id: "opus@anthropic", provider: "anthropic", pattern: OPUS, label: "Opus" },
  { id: "sonnet@anthropic", provider: "anthropic", pattern: SONNET, label: "Sonnet" },
  { id: "gemini-flash", provider: "agy-cli", pattern: /^gemini-(\d{1,2})(?:\.(\d{1,2}))?-(?:flash|hydrogen)$/, label: "flash" },
  { id: "gemini-pro", provider: "agy-cli", pattern: new RegExp(`^gemini-(\\d{1,2})(?:\\.(\\d{1,2}))?-(?!(?:${GEMINI_NOT_PRO})$)[a-z]+$`), label: "pro" },
  { id: "codex-sol", provider: "openai-codex", pattern: /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-sol$/, label: "sol" },
  // D1-A (Paco 2026-11-02): -pro counts (k3.1-pro > k3); -highspeed and -256k stay out by the anchor
  { id: "kimi", provider: "kimi-code", pattern: /^k(\d{1,2})(?:\.(\d{1,2}))?(?:-pro)?$/, label: "K" }
];
export const PROVIDER_LABEL: Readonly<Record<string, string>> = { anthropic: "Anthropic", "agy-cli": "Google (agy)", "openai-codex": "OpenAI", "kimi-code": "Kimi" };
export const TIER_IDS: readonly TierId[] = TIERS.map((t) => t.id);
export const isTierId = (s: string): s is TierId => (TIER_IDS as readonly string[]).includes(s);
export function tierDef(id: TierId): TierDef { return TIERS.find((t) => t.id === id)!; }

/** The id's version segments (a missing segment = 0), or null when the id is not in the tier. */
export function tierVersion(def: TierDef, id: string): number[] | null {
  const m = def.pattern.exec(id);
  return m ? m.slice(1).map((s) => (s === undefined ? 0 : Number(s))) : null;
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The tier's catalog ids, newest first; equal versions: the shorter id first, then by id. */
export function tierMembers(def: TierDef, catalog: readonly CatalogModel[]): string[] {
  const ids = [...new Set(catalog.filter((c) => c.provider === def.provider && tierVersion(def, c.id) !== null).map((c) => c.id))];
  return ids.sort((x, y) => compareVersions(tierVersion(def, y)!, tierVersion(def, x)!) || x.length - y.length || (x < y ? -1 : x > y ? 1 : 0));
}

export function catalogHead(def: TierDef, catalog: readonly CatalogModel[]): string | null { return tierMembers(def, catalog)[0] ?? null; }

/** Spec §4.2 bootstrap (W4): the list entries that matched each tier and ran on 2026-11-01. gemini-pro had none (§4.4); the first tick probes it (2026-11-03 §6.1). gemini-flash: gemini-4-hydrogen since 2026-12-08 (agy dropped 3.8 Flash). */
export const SEED_HEADS: Readonly<Record<TierId, string | null>> = {
  "opus@anthropic": "claude-opus-5-5", "sonnet@anthropic": "claude-sonnet-5-5", "gemini-flash": "gemini-4-hydrogen", "gemini-pro": null, "codex-sol": "gpt-6.1-sol", kimi: "k3"
};

export type TierHeads = ReadonlyMap<TierId, { adopted: string | null; previous: string | null }>;
export function seedTierHeads(): TierHeads { return new Map(TIER_IDS.map((t) => [t, { adopted: SEED_HEADS[t], previous: null }])); }

/** `model_tiers` rows → heads; a tier with no row keeps its seed; a row for an unknown tier is ignored. */
export function tierHeadsOf(rows: ReadonlyArray<{ tier: string; adopted: string | null; previous: string | null }>): TierHeads {
  const m = new Map(seedTierHeads());
  for (const r of rows) if (isTierId(r.tier)) m.set(r.tier, { adopted: r.adopted, previous: r.previous });
  return m;
}

/** The output price in force at `nowMs`: the latest effective rate that has started, else the flat rate; null when unpriced. */
export function outputPriceAt(m: CatalogModel, nowMs: number): number | null {
  if (!m.price) return null;
  const started = m.price.rates.filter((r) => r.from <= nowMs).sort((a, b) => b.from - a.from)[0];
  return started ? started.output : m.price.output;
}

/** Spec 2026-11-03 §6.3: the id prefix that makes a model a candidate for the tier's seat; `familyWord` names it in the card. */
const TIER_FAMILY: Readonly<Record<TierId, RegExp>> = {
  "opus@anthropic": /^claude-/, "sonnet@anthropic": /^claude-/,
  "gemini-flash": /^gemini-/, "gemini-pro": /^gemini-/, "codex-sol": /^gpt-/, kimi: /^k\d/
};
const FAMILY_WORD: Readonly<Record<TierId, string>> = {
  "opus@anthropic": "claude", "sonnet@anthropic": "claude",
  "gemini-flash": "gemini", "gemini-pro": "gemini", "codex-sol": "gpt", kimi: "kimi"
};
export const familyWord = (id: TierId): string => FAMILY_WORD[id];

/** P9: same provider and family, matched by no tier of that provider, not a preview, not -lite. */
function isProposal(def: TierDef, m: CatalogModel): boolean {
  if (m.provider !== def.provider || m.id.includes("preview") || m.id.endsWith("-lite") || !TIER_FAMILY[def.id].test(m.id)) return false;
  return !TIERS.some((t) => t.provider === def.provider && tierVersion(t, m.id) !== null);
}

/** Spec §4.4: up to three ids for an empty tier, by current output price, highest first (unpriced last, then by id). */
export function proposalsFor(def: TierDef, catalog: readonly CatalogModel[], nowMs: number): string[] {
  const price = (m: CatalogModel) => outputPriceAt(m, nowMs) ?? -1;
  return catalog.filter((m) => isProposal(def, m)).sort((a, b) => price(b) - price(a) || (a.id < b.id ? -1 : 1)).slice(0, 3).map((m) => m.id);
}
