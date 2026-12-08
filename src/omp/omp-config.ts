import { parseModelChain, type ModelString } from "./model-string.js";
import { AGY_PROVIDER, ALLOWED_PROVIDERS, staticRoleChains, type RoleChains } from "./model-roles.js";

export interface OmpConfig {
  bin: string; profile: string; sandbox: boolean;
  planner: ModelString[]; reader: ModelString[]; media: ModelString[]; ticks: ModelString[];
  judges: ModelString[]; chair: ModelString[]; reviewer: ModelString[]; growReview: ModelString[]; mailJudge: ModelString[];
  envPassthrough: string[];
  turnTimeoutMs: number; frameIdleMs: number; approvalTimeoutMs: number; oneshotTimeoutMs: number;
  idleExitMs: number; shellTimeoutMs: number; leaseTtlS: number;
  logins: OmpLoginsMode; gatewayUrl: string; gatewayProfile: string; vaultUrl: string; vaultProfile: string;
}

/** Where the model logins live (ADR 0032 D11): the auth gateway, a staged copy, or the planner's own profile (the Tier C rollback). */
export type OmpLoginsMode = "gateway" | "staged" | "local";

const DEFAULTS = {
  HOUGE_OMP_BIN: "omp",
  HOUGE_OMP_PROFILE: "houge",
  HOUGE_OMP_SANDBOX: "1",
  HOUGE_OMP_ENV_PASSTHROUGH: "",
  HOUGE_OMP_LOGINS: "gateway",
  HOUGE_OMP_GATEWAY_URL: "http://127.0.0.1:18766",
  HOUGE_OMP_GATEWAY_PROFILE: "houge-gateway",
  HOUGE_OMP_VAULT_URL: "http://127.0.0.1:18765",
  HOUGE_OMP_VAULT_PROFILE: "houge-vault",
  HOUGE_OMP_TURN_TIMEOUT_MS: "600000",
  HOUGE_OMP_FRAME_IDLE_MS: "180000",
  HOUGE_OMP_APPROVAL_TIMEOUT_MS: "1800000",
  HOUGE_OMP_ONESHOT_TIMEOUT_MS: "120000",
  HOUGE_OMP_IDLE_EXIT_MS: "3600000",
  HOUGE_OMP_SHELL_TIMEOUT_MS: "120000",
  HOUGE_OMP_LEASE_TTL_S: "120"
} as const;

export const OMP_ENV_VARS: readonly string[] = Object.keys(DEFAULTS);

type Key = keyof typeof DEFAULTS;
const read = (env: NodeJS.ProcessEnv, k: Key): string => {
  const v = env[k]?.trim();
  return v && v.length > 0 ? v : DEFAULTS[k];
};
const num = (env: NodeJS.ProcessEnv, k: Key): number => {
  const n = Number(read(env, k));
  return Number.isFinite(n) && n > 0 ? n : Number(DEFAULTS[k]);
};
const loginsMode = (env: NodeJS.ProcessEnv): OmpLoginsMode => {
  const v = read(env, "HOUGE_OMP_LOGINS");
  return v === "staged" || v === "local" ? v : "gateway";
};
/** An http(s) URL with a host, no whitespace or quote, as its normalized origin; anything else falls back to the default (fail secure). */
const urlOrigin = (env: NodeJS.ProcessEnv, k: Key): string => {
  const v = read(env, k);
  try {
    const u = new URL(v);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.host.length > 0 && !/[\s"'`\\]/.test(v)) return u.origin;
  } catch { /* invalid: default below */ }
  return DEFAULTS[k];
};
const gatewayFields = (env: NodeJS.ProcessEnv) => ({
  logins: loginsMode(env), gatewayUrl: urlOrigin(env, "HOUGE_OMP_GATEWAY_URL"), gatewayProfile: read(env, "HOUGE_OMP_GATEWAY_PROFILE"),
  vaultUrl: urlOrigin(env, "HOUGE_OMP_VAULT_URL"), vaultProfile: read(env, "HOUGE_OMP_VAULT_PROFILE")
});
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter(Boolean);

/** The seven seat-chain variables the model roles replaced (spec 2026-10-06 §4.2): a set one is ignored and named once at boot. */
export const RETIRED_OMP_CHAIN_VARS: readonly string[] = [
  "HOUGE_OMP_PLANNER", "HOUGE_OMP_READER", "HOUGE_OMP_MEDIA", "HOUGE_OMP_TICKS", "HOUGE_OMP_JUDGES", "HOUGE_OMP_CHAIR", "HOUGE_OMP_REVIEWER"
];
const warnedRetired = new Set<string>();

/** Names every retired chain variable still set, once per process per name (a stale .env is visible, never fatal). Returns the names warned. */
export function warnRetiredOmpChainVars(env: NodeJS.ProcessEnv, warn: (line: string) => void = console.warn): string[] {
  const set = RETIRED_OMP_CHAIN_VARS.filter((k) => (env[k]?.trim() ?? "").length > 0 && !warnedRetired.has(k));
  for (const k of set) warnedRetired.add(k);
  if (set.length > 0) warn(`[omp-config] ${set.join(", ")} no longer read: model roles replace the seat chains (src/omp/model-roles.ts, /models to override)`);
  return set;
}

/** HOUGE_OMP_APPROVAL_TIMEOUT_MS alone (never throws on an unrelated malformed chain): the sweep needs only this. */
export function resolveApprovalTimeoutMs(env: NodeJS.ProcessEnv): number { return num(env, "HOUGE_OMP_APPROVAL_TIMEOUT_MS"); }

/**
 * The fields the catalog read needs, alone (F5): none of them throws, so a malformed lease TTL never makes the
 * RoleResolver's read fail and fake a model_catalog_unavailable page.
 */
export function resolveOmpCatalogConfig(env: NodeJS.ProcessEnv): Pick<OmpConfig, "bin" | "profile" | "envPassthrough" | "logins" | "gatewayUrl" | "gatewayProfile" | "vaultUrl" | "vaultProfile"> {
  return { bin: read(env, "HOUGE_OMP_BIN"), profile: read(env, "HOUGE_OMP_PROFILE"), envPassthrough: list(read(env, "HOUGE_OMP_ENV_PASSTHROUGH")), ...gatewayFields(env) };
}

/** The supervisor renews a planner lease this often (spec §7.1). */
export const PLANNER_HEARTBEAT_MS = 30_000;
/** A lease shorter than three renewals lets the recovery timer fail a live turn between two heartbeats (N2). */
export const MIN_LEASE_TTL_S = (3 * PLANNER_HEARTBEAT_MS) / 1000;

/** The variables resolveOmpConfig would throw on (names only: safe for an incident). Empty = valid. */
export function ompConfigProblems(env: NodeJS.ProcessEnv): string[] {
  return num(env, "HOUGE_OMP_LEASE_TTL_S") < MIN_LEASE_TTL_S ? ["HOUGE_OMP_LEASE_TTL_S"] : [];
}

function leaseTtl(env: NodeJS.ProcessEnv): number {
  const ttl = num(env, "HOUGE_OMP_LEASE_TTL_S");
  if (ttl < MIN_LEASE_TTL_S) throw new Error(`HOUGE_OMP_LEASE_TTL_S must be at least ${MIN_LEASE_TTL_S} (3x the ${PLANNER_HEARTBEAT_MS / 1000} s heartbeat)`);
  return ttl;
}

/** The omp config. Its seven seat chains come from the caller: a RoleResolver's `chains()`, else the static role lists (today's chains). */
export function resolveOmpConfig(env: NodeJS.ProcessEnv, chains: RoleChains = staticRoleChains()): OmpConfig {
  return {
    bin: read(env, "HOUGE_OMP_BIN"),
    profile: read(env, "HOUGE_OMP_PROFILE"),
    sandbox: read(env, "HOUGE_OMP_SANDBOX") !== "0",
    planner: chains.planner,
    reader: chains.reader,
    media: chains.media,
    ticks: chains.ticks,
    judges: chains.judges,
    chair: chains.chair,
    reviewer: chains.reviewer,
    growReview: chains.growReview,
    mailJudge: resolveMailJudgeChain(env, mailJudgeDefault(chains)),
    envPassthrough: list(read(env, "HOUGE_OMP_ENV_PASSTHROUGH")),
    turnTimeoutMs: num(env, "HOUGE_OMP_TURN_TIMEOUT_MS"),
    frameIdleMs: num(env, "HOUGE_OMP_FRAME_IDLE_MS"),
    approvalTimeoutMs: num(env, "HOUGE_OMP_APPROVAL_TIMEOUT_MS"),
    oneshotTimeoutMs: num(env, "HOUGE_OMP_ONESHOT_TIMEOUT_MS"),
    idleExitMs: num(env, "HOUGE_OMP_IDLE_EXIT_MS"),
    shellTimeoutMs: num(env, "HOUGE_OMP_SHELL_TIMEOUT_MS"),
    leaseTtlS: leaseTtl(env),
    ...gatewayFields(env)
  };
}

const ALLOWED: ReadonlySet<string> = new Set(ALLOWED_PROVIDERS);
const warnedMailJudge = new Set<string>();

/** Test-only: forgets which bad HOUGE_MAIL_JUDGE_CHAIN values were already warned about. */
export function resetMailJudgeWarningsForTests(): void { warnedMailJudge.clear(); }

/**
 * The mail judge's default chain: the live planner chain, then the reader role's agy Gemini legs, last behind every cross-family leg
 * (spec 2026-11-25 §3.2: Gemini joins this seat when google-via-agy merges, the Gmail exclusion lifted for it, Paco 2026-11-25; spec
 * 2026-11-18 §3.4: Gemini last). The planner never holds an agy leg, so none is doubled.
 */
export function mailJudgeDefault(chains: RoleChains): ModelString[] {
  return [...chains.planner, ...chains.reader.filter((m) => m.provider === AGY_PROVIDER)];
}

/**
 * The mail judge's chain (spec 2026-11-25 §3.2; ruling R1; plan C2). `HOUGE_MAIL_JUDGE_CHAIN` (comma-separated `provider/model[:effort]`,
 * every provider in the allow-list) overrides; unset, malformed or out-of-list, the seat runs its default (`mailJudgeDefault`).
 * Never throws: resolveOmpConfig runs everywhere.
 */
export function resolveMailJudgeChain(env: NodeJS.ProcessEnv, byDefault: readonly ModelString[], warn: (line: string) => void = console.warn): ModelString[] {
  const fallback = [...byDefault];
  const raw = env.HOUGE_MAIL_JUDGE_CHAIN?.trim();
  if (!raw) return fallback;
  try {
    const chain = parseModelChain(raw);
    if (chain.every((m) => ALLOWED.has(m.provider))) return chain;
  } catch { /* malformed: the default below */ }
  if (!warnedMailJudge.has(raw)) { warnedMailJudge.add(raw); warn("[omp-config] HOUGE_MAIL_JUDGE_CHAIN ignored (malformed or a provider outside the allow-list); the mail judge runs its default chain"); } // once per value per process
  return fallback;
}
