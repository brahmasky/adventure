import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { buildChildEnv } from "./child-env.js";
import type { OmpConfig } from "./omp-config.js";
import { HOUGE_CONFIG_YML } from "./omp-config-overlay.js";

/** The env name no child ever carries (CHILD_ENV_NEVER): the token reaches omp from a profile file (`!cat`), never an env (ADR 0032 5.1 m, task 14). Kept to recognise a pre-task-14 routing file. */
export const OMP_GATEWAY_TOKEN_ENV = "HOUGE_OMP_GATEWAY_TOKEN";
export const GATEWAY_PROVIDERS = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"] as const;

/** omp's config root. Production never sets HOUGE_OMP_ROOT (PI_CONFIG_DIR never reaches omp, 5.1 l), so it is `~/.omp`; tests point it at a temp dir. */
export const ompRoot = (env: NodeJS.ProcessEnv = process.env): string => env.HOUGE_OMP_ROOT || join(homedir(), ".omp");
export const ompProfileDir = (root: string, profile: string): string => join(root, "profiles", profile);
export const gatewayTokenPath = (root: string, cfg: Pick<OmpConfig, "gatewayProfile">): string =>
  join(ompProfileDir(root, cfg.gatewayProfile), "houge-client.token");

/** Where omp reads the client token: a 0600 copy in the planner profile (read-allowed to the planner, denied to the model's gated read and shell.sb). Houge writes it with the routing. */
export const plannerTokenPath = (root: string, cfg: Pick<OmpConfig, "profile">): string =>
  join(ompProfileDir(root, cfg.profile), "agent", "houge-gateway.token");

export class OmpGatewayTokenMissing extends Error {
  readonly code = "omp_gateway_token_missing";
  constructor(message: string) { super(message); this.name = "OmpGatewayTokenMissing"; }
}

let tokenObserver: ((token: string) => void) | null = null;
let lastObserved: string | null = null;
/** The daemon's one listener for a token value (the broker's addRedactable): told once per distinct value, from every read path. Null clears it. */
export function setGatewayTokenObserver(fn: ((token: string) => void) | null): void { tokenObserver = fn; lastObserved = null; }

/** Wherever a process creates its secret broker (the daemon, every CLI command): the gateway token joins its redaction on every read. No broker clears the observer. */
export function registerGatewayTokenWithBroker(broker: { addRedactable(value: string): void } | undefined): void {
  setGatewayTokenObserver(broker ? (token) => broker.addRedactable(token) : null);
}

function observeToken(token: string): void {
  if (tokenObserver === null || token === lastObserved) return;
  try { tokenObserver(token); lastObserved = token; } catch { console.error("[omp-gateway] token observer failed"); } // a failing observer must never fail the read
}

/** The client token, read per spawn. Absent, empty or not owner-only fails closed: omp would otherwise send the variable's name as the key. */
export function readGatewayToken(root: string, cfg: Pick<OmpConfig, "gatewayProfile">): string {
  const p = gatewayTokenPath(root, cfg);
  let text: string;
  try {
    if ((statSync(p).mode & 0o077) !== 0) throw new OmpGatewayTokenMissing(`gateway token file is not 0600: ${p}`);
    text = readFileSync(p, "utf8").trim();
  } catch (e) {
    if (e instanceof OmpGatewayTokenMissing) throw e;
    throw new OmpGatewayTokenMissing(`gateway token file unreadable: ${p}`);
  }
  if (text.length === 0) throw new OmpGatewayTokenMissing(`gateway token file empty: ${p}`);
  observeToken(text);
  return text;
}

/**
 * The env for every omp child: the allowlist only. The gateway client token is never in it (any same-user process reads
 * another's env); omp reads it from the planner profile file. Outside `local` the token is still read here, so a
 * missing or loose token file refuses the spawn and a rotation reaches the broker's redaction. No default root.
 */
export function ompChildEnv(cfg: Pick<OmpConfig, "envPassthrough" | "logins" | "gatewayProfile">, root: string): Record<string, string> {
  if (cfg.logins !== "local") readGatewayToken(root, cfg);
  return buildChildEnv(cfg.envPassthrough);
}

/** The token path is spliced into a shell command omp runs (`!cat '<path>'`): only plain path characters, no quote or shell syntax. */
const SAFE_TOKEN_PATH = /^[A-Za-z0-9._/ -]+$/;

/** models.yml routing the four providers to the gateway; omp reads the key itself with `!cat` of the profile token file (config value, cached per process). */
export function renderRoutingYml(cfg: Pick<OmpConfig, "gatewayUrl" | "profile">, root: string): string {
  const tokenFile = plannerTokenPath(root, cfg);
  if (!SAFE_TOKEN_PATH.test(tokenFile)) throw new Error("gateway token path has a character a shell would read differently");
  const entries = GATEWAY_PROVIDERS.map((p) => `  ${p}:\n    transport: pi-native\n    baseUrl: ${cfg.gatewayUrl}\n    apiKey: "!cat '${tokenFile}'"\n`);
  return `providers:\n${entries.join("")}`;
}

/** Token file: temp beside the target (same directory, 0600, flag wx), rename, and the temp is unlinked on any failure. Never staged in the shared temp dir. */
function writeBeside(target: string, text: string): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try { writeFileSync(tmp, text, { mode: 0o600, flag: "wx" }); renameSync(tmp, target); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** Writes `text` to a fresh 0600 file in `tmpDir` (flag wx), then renames it onto `target`. EXDEV is left to throw. */
function atomicWrite(tmpDir: string, target: string, text: string): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmp = join(tmpDir, `${target.split("/").pop()}.${process.pid}.${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, target);
}

function readOrNull(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}

/** True for a routing file Houge wrote (every provider keyed by the env name); anything else is the operator's. */
const isHougeRouting = (text: string): boolean => text.includes(`apiKey: ${OMP_GATEWAY_TOKEN_ENV}`) || text.includes("houge-gateway.token'");

/** Keeps the planner profile's token file equal to the gateway client token: created if absent, replaced atomically (0600) only when bytes or mode differ. Never logs the value. */
function syncPlannerToken(root: string, cfg: Pick<OmpConfig, "gatewayProfile" | "profile">): void {
  const token = readGatewayToken(root, cfg);
  const target = plannerTokenPath(root, cfg);
  let modeOk = false;
  try { modeOk = (statSync(target).mode & 0o777) === 0o600; } catch { /* absent: written below */ }
  if (modeOk && readOrNull(target) === token) return;
  writeBeside(target, token);
}

/**
 * Renders the planner profile's routing file and its token file from the daemon temp root (both profiles deny it), or in `local` puts the
 * operator's original back. Unchanged bytes write nothing. A models.yml Houge did not write is kept once, 0600, as
 * `models.yml.pre-houge` before the first overwrite; `local` restores it instead of deleting (final review I4 b).
 */
export function writePlannerRouting(root: string, tmpDir: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl" | "profile" | "gatewayProfile">): string | null {
  const target = join(ompProfileDir(root, cfg.profile), "agent", "models.yml");
  const backup = `${target}.pre-houge`;
  if (cfg.logins === "local") {
    rmSync(plannerTokenPath(root, cfg), { force: true });
    const original = readOrNull(backup);
    if (original === null) rmSync(target, { force: true });
    else { atomicWrite(tmpDir, target, original); rmSync(backup, { force: true }); }
    return null;
  }
  const text = renderRoutingYml(cfg, root);
  syncPlannerToken(root, cfg); // the key file first: a routing file never exists without it
  const current = readOrNull(target);
  if (current === text) return target;
  if (current !== null && !isHougeRouting(current) && readOrNull(backup) === null) atomicWrite(tmpDir, backup, current);
  atomicWrite(tmpDir, target, text);
  return target;
}

/** The one-shot omp config overlay (`HOUGE_CONFIG_YML`) at `<tmpDir>/omp-oneshot-config.yml`, 0600, atomic. */
export function writeOneShotConfigFile(tmpDir: string): string {
  const target = join(tmpDir, "omp-oneshot-config.yml");
  atomicWrite(tmpDir, target, HOUGE_CONFIG_YML);
  chmodSync(target, 0o600);
  return target;
}

/**
 * True for the gateway's own failures, never a provider quota. False in `local`. Matches the host, the gateway's
 * `auth-gateway` replies (omp 18.19.0 bundle: `<status>[:]`, `returned empty body`, `stream failed`), `No credential available for provider`, its `Unknown model:` reply, and ECONNREFUSED: outside `local` every provider routes
 * to the gateway, so a refused connection on a model leg is the gateway (omp's real text names no host).
 */
export function isGatewayFailure(text: string, cfg: Pick<OmpConfig, "logins" | "gatewayUrl">): boolean {
  if (cfg.logins === "local") return false;
  let host = "";
  try { host = new URL(cfg.gatewayUrl).host; } catch { /* unvalidated config: match the model reply only */ }
  return (host.length > 0 && text.includes(host)) || /Unknown model:|auth-gateway\b|No credential available for provider|ECONNREFUSED/.test(text);
}
