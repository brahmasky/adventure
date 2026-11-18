import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { checkMeteredCeiling } from "../budget/metered-ceiling.js";
import { runEpisodicConsolidateTick } from "../capabilities/episodic-consolidate.js";
import { maybeRunEpisodicDistill } from "../capabilities/episodic-extract.js";
import { runIdeaPanelTick } from "../capabilities/idea-panel.js";
import { buildOmpPanelSeats, type PanelSeatBindings } from "../capabilities/idea-panel-seats.js";
import { runIdeaRadarTick } from "../capabilities/idea-radar.js";
import { runLessonConsolidateTick } from "../capabilities/lesson-consolidate.js";
import { resolveWikiEnabled } from "../capabilities/wiki.js";
import { settleDeliveredReport } from "../decisions/standing-approval.js";
import { reportOmpCheck, tickCorrelationId, tickSeat } from "../llm/registry.js";
import { newestMtimeMs } from "../capabilities/self-write-merge.js";
import { maybeAskSessionRating } from "../capabilities/session-rating.js";
import { CoreWorker, type OmpWorkerOptions } from "../core/core-worker.js";
import { resolveOmpConfig, warnRetiredOmpChainVars } from "../omp/omp-config.js";
import { ompProbe, type ProbeFn } from "../omp/model-probe.js";
import { enqueueTierCard } from "../gateway/model-tier-commands.js";
import { agySelfTestOn, runAgySelfTestTick, singleFlightAgy, type AgySelfTestRun } from "../gateway/agy-commands.js";
import { runModelRolesTick, type EmptyTierCard, type ModelRolesTickInput } from "../omp/model-roles-tick.js";
import { createOmpProbeRunner, type OmpProbeRunner } from "../omp/omp-probe-runner.js";
import { sharedOmpVersionCache } from "../omp/omp-version-cache.js";
import { stableHash } from "../domain/canonical.js";
import type { RoleResolver } from "../omp/role-resolver.js";
import { runGoldenSetTick, runMemoryKindGoldenTick, runSettleGoldenTick } from "../decisions/golden.js";
import { jevJobSettled, jevVersionTick, resolveLegacyGoldenModelIncidents } from "../decisions/jev-version-job.js";
import { errorCode } from "../domain/error-code.js";
import { IMPROVE_JEV_MS } from "../decisions/entries/improve-route.js";
import { runImproveTick } from "../improve/tick.js";
import { defaultGoogleApiDeps, type GoogleApiDeps } from "../capabilities/google-api.js";
import { createGoogleAuthClient, type GoogleAuthClient } from "../capabilities/google-auth.js";
import { createJevClient, type JevRequest, type JevResult } from "../jev/jev-client.js";
import { pacoAddress, resolveMailEnabled } from "../mail/flag.js";
import type { MailJudge } from "../mail/judge.js";
import { createMailJudgeSeat } from "../mail/judge-seat.js";
import { clearAuthPauseAtBoot, runMailTick } from "../mail/poller.js";
import { runMailRetention } from "../mail/retention.js";
import { evolutionLaneSettled, evolutionLaneSnapshot } from "../core/evolution-lane.js";
import type { TelegramAllowlist } from "../domain/types.js";
import { Gateway } from "../gateway/gateway.js";
import { ANCHOR_DIR, bootJevAnchor } from "../decisions/jev-anchor-import.js";
import { warnRetiredJevFlags } from "../jev/jev-flags.js";
import { warnRetiredDigestAt } from "../improve/flag.js";
import { embedText, resolveEmbedConfig } from "../llm/embeddings.js";
import { storeRecorder } from "../decisions/record.js";
import { resolveMediaIngestEnabled } from "../media/media-config.js";
import { LocalNotificationAdapter } from "../notifications/local-notification-adapter.js";
import { NotificationDispatcher, type NotificationAdapters } from "../notifications/notification-dispatcher.js";
import { NotificationOutbox } from "../notifications/notification-outbox.js";
import { ensureGrowBundle } from "../grow/bundle.js";
import { resolveGrowEnabled } from "../grow/flags.js";
import { EXEMPLAR_NAME, legacySkillsDir, migrateLegacySkills, seedExemplars } from "../grow/seed.js";
import { GROW_CLAIM_STALE_MS, runGrowTick } from "../grow/tick.js";
import { spawnOneShot } from "../llm/providers/omp.js";
import { agyLegDeps } from "../llm/providers/agy-selftest.js";
import { turnTrustFinal } from "../decisions/trust.js";
import { BACKUP_DIR_NAME, resolveBackupEnabled, runDbBackupTick } from "../run/db-backup.js";
import type { LlmCallRole, ReloadMarker, RunStore } from "../run/run-store.js";
import { openAlertedIncident, runIncidentReminder } from "../run/incident-alert.js";
import { maybeFireScheduledTasks } from "../run/schedule-tick.js";
import { runInvariantSweep, type InvariantSweepInput, type InvariantSweepResult } from "../run/invariant-sweep.js";
import { clearParkMarker, readParkMarker } from "../run/tombstone.js";
import { classifyBoot, hostBootedAt, readBootCode, type BootCode } from "../status/houge-status.js";
import type { SecretBroker } from "../config/secret-broker.js";
import { hardenedGitSync } from "../run/git-hardened.js";
import type { ToolAdapterResult } from "../tools/tool-registry.js";
import {
  createTelegramLongPollingAdapter,
  isSelfWriteActionEvent
} from "../triggers/telegram-trigger-adapter.js";
import { handleSelfWriteAction } from "./self-write-action-handler.js";
import { answerApprovalTap, isHandledIntakeDenial, ompOptionsWithOperator, workspaceTelegramAdapter, type TelegramPollClient } from "./telegram-poll-runner.js";

export const DEFAULT_LONGPOLL_TIMEOUT_SECONDS = 30;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;

export interface DaemonBackoff {
  baseMs: number;
  maxMs: number;
}

export interface RunTelegramDaemonOptions {
  store: RunStore;
  projectRoot: string;
  allowlist: TelegramAllowlist;
  telegramClient: TelegramPollClient;
  /** Abort to stop the loop AND cancel an idle long-poll for a prompt shutdown. */
  stopSignal: AbortSignal;
  /**
   * ADR 0018: threaded into the Gateway so `/kill` can stop the loop AFTER its ack is
   * enqueued (the in-loop outbox flush delivers it before exit). The CLI wires this to
   * the boot AbortController; absent in tests/one-shot contexts.
   */
  requestShutdown?: () => void;
  llmAdapter?: (input: Record<string, unknown>) => Promise<ToolAdapterResult>;
  /** Secrets firewall broker (ADR 0015) — passed at boot when armed; else undefined (firewall OFF). */
  broker?: SecretBroker;
  longPollTimeoutSeconds?: number;
  backoff?: DaemonBackoff;
  /** Injectable for tests; default sleeps but resolves early if stopSignal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Injectable clock for deterministic heartbeats in tests. */
  now?: () => string;
  /** Injectable for tests: current HEAD sha (reload-marker match, ⓪·2c U2). Default shells git. */
  resolveHead?: () => string;
  /**
   * Injectable for tests: whether the running dist/ looks STALE relative to src/ (newest
   * src .ts mtime > newest dist .js mtime). Real default probes the filesystem. Used by the
   * boot reload confirmation to warn instead of silently confirming a possibly-stale reload.
   */
  resolveDistStale?: () => boolean;
  /** Injectable for tests: HEAD sha/subject/commit time and the dist build time read at boot (default: git + stat). */
  resolveBootCode?: () => BootCode;
  /** Injectable for tests: when the host last booted (default: os uptime), to tell a kickstart from a host restart. */
  hostBootedAt?: () => string;
  /**
   * Injectable for tests ONLY: the radar tick's source fetch (Idea Radar R1). Prod never
   * sets it — the tick defaults to the real `fetchUrl` (SSRF floor + pinned request).
   */
  radarFetch?: Parameters<typeof runIdeaRadarTick>[0]["fetch"];
  /**
   * Injectable for tests ONLY: the panel's seat bindings (Idea Radar R2, ADR 0027). Prod
   * never sets it — the daemon builds PINNED single-provider judge adapters (kimi/gemini)
   * plus the contained codex/claude spawn seats via {@link buildPanelSeatBindings}.
   */
  panelSeats?: PanelSeatBindings;
  /** Injectable for tests ONLY: the empty-tier tap's and the daily roles tick's probe. Prod omits it and gets ompProbe. */
  modelProbe?: ProbeFn;
  /** Injectable for tests ONLY: the daily agy self-test's and `/agy clear`'s run (no suite may run agy). Prod omits it and gets runAgySelfTest. */
  agySelfTest?: AgySelfTestRun;
  /** omp planner turns: the data dir (houge.sqlite's directory, default projectRoot) and dist dir. Tests use tmp dirs. */
  omp?: OmpWorkerOptions;
  /** How often detached turns' notifications (approval cards, replies) are flushed between polls (default 1 s). */
  outboxPumpMs?: number;
  /** How often expired planner leases are recovered (default half of HOUGE_OMP_LEASE_TTL_S; B1). Tests shorten it. */
  leaseRecoveryMs?: number;
  /** Injectable for tests ONLY: the Jev version check's client (final fix G1). Prod omits it and gets the audited TypeSafe client. */
  jevCheckClient?: () => (req: JevRequest) => Promise<JevResult>;
  /** Injectable for tests ONLY: the mail tick's Gmail transport, Paco's auth client and Jev client. Prod omits it and gets the real fetch, the broker-backed auth client and the audited TypeSafe client. */
  mailDeps?: { gmail?: GoogleApiDeps; auth?: GoogleAuthClient; judge?: MailJudge };
  /** Injectable for tests ONLY: the contract probe runner (spec §5). Prod omits it and gets the real runner. */
  ompProbeRunner?: (d: Parameters<typeof createOmpProbeRunner>[0]) => Pick<OmpProbeRunner, "maybeProbe">;
}

export type { PanelSeatBindings } from "../capabilities/idea-panel-seats.js";

export interface RunTelegramDaemonResult {
  cycles: number;
  consecutive_failures: number;
}

/** Spec §3 Boot: one bounded version check, its incident as any check's, and the probe runner as the new-version listener. */
async function startOmpProbe(options: RunTelegramDaemonOptions, worker: CoreWorker): Promise<void> {
  try {
    const { cfg, ctx } = worker.ompProbeContext();
    const cache = sharedOmpVersionCache(cfg);
    try { // its own try: a runner that fails to start must not skip the boot check (an outage still pages)
      const runner = (options.ompProbeRunner ?? createOmpProbeRunner)({ store: options.store, cfg, ctx, roles: worker.modelRoles(),
        currentVersion: () => cache.lastVersion(), signal: options.stopSignal });
      cache.setNewVersionListener((v) => runner.maybeProbe(v));
    } catch (error) {
      console.error(`[telegram-daemon] omp probe runner start failed: ${errorCode(error)}`);
    }
    reportOmpCheck(options.store, cfg, await cache.current());
  } catch (error) {
    console.error(`[telegram-daemon] omp boot check failed: ${errorCode(error)}`);
  }
}

/** Sleep that resolves early when the signal aborts (so shutdown isn't delayed). */
function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** The daemon's one sender: a delivered terminal notice settles that run's sealed trial and standing uses at once (Stage 4A §7); the schedule tick's sweep is the net. */
export function createOutboxDispatcher(store: RunStore, adapters: NotificationAdapters): NotificationDispatcher {
  return new NotificationDispatcher(new NotificationOutbox(store), adapters, { onDelivered: (record) => settleDeliveredReport(store, record), recorder: storeRecorder(store) }); // attach.path at send (R7 §4.4)
}

/**
 * The always-on daemon: a continuous long-poll loop that holds a Telegram
 * connection and answers commands in near-real-time. Resilient by construction —
 * the durable offset means a restart resumes (no message lost or double-consumed),
 * Telegram errors back off exponentially, and a heartbeat records liveness. Stops
 * cleanly when `stopSignal` aborts: an idle long-poll is cancelled immediately,
 * while a run already executing finishes (and its notification is flushed) before
 * the loop exits.
 */
export async function runTelegramDaemon(
  options: RunTelegramDaemonOptions
): Promise<RunTelegramDaemonResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = now(); // the boot time, recorded once (houge_status)
  const sleep = options.sleep ?? interruptibleSleep;
  const timeout_seconds = options.longPollTimeoutSeconds ?? DEFAULT_LONGPOLL_TIMEOUT_SECONDS;
  const baseMs = options.backoff?.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const maxMs = options.backoff?.maxMs ?? DEFAULT_BACKOFF_MAX_MS;

  const worker = new CoreWorker(
    options.store,
    options.projectRoot,
    // Pass the RAW optional (undefined in prod): CoreWorker builds its OWN run-scoped, audited
    // adapter per role (`llmAdapterFor`) only when none is injected. Handing it a pre-built
    // adapter would set llmAdapterIsDefault=false and silently disable all conversational
    // telemetry. Tests still inject options.llmAdapter and get it verbatim. The signal-path
    // ticks build their own per-tick adapters (`tickLlm`).
    options.llmAdapter,
    undefined,
    undefined,
    undefined,
    undefined,
    options.broker,
    undefined,
    undefined,
    undefined,
    // Multimodal ingest: the Telegram client is the only thing that can fetch a file. A client
    // without downloadFile (tests) yields no downloader, so every media turn fails loudly.
    options.telegramClient.downloadFile
      ? { downloadFile: options.telegramClient.downloadFile.bind(options.telegramClient) }
      : undefined,
    { ...ompOptionsWithOperator(options.omp, options.allowlist), growWriter: true } // the daemon is the zone's one writer
  );
  // One self-test in flight for the daily tick and /agy clear (a clear joins the tick's run: three calls, one row).
  const agyRun = singleFlightAgy(options.agySelfTest ?? agySelfTestOn(options.store));
  // After the worker: the gateway's /models reads the worker's RoleResolver (one catalog cache per process).
  const gateway = new Gateway(
    options.store,
    undefined,
    options.projectRoot,
    { ...(options.requestShutdown ? { requestShutdown: options.requestShutdown } : {}),
      // `/mail off`: both Paco auth clients (the worker's, for on-demand reads, and the poller's) drop their cached access token.
      onMailOff: () => { worker.invalidatePacoGmail(); pacoAuthClient(options).invalidate(); } },
    { dataDir: options.omp?.dataDir ?? options.projectRoot, roles: worker.modelRoles(),
      modelProbe: options.modelProbe ?? lazyTapProbe(options.store), stopSignal: options.stopSignal, agySelfTest: agyRun }
  );
  // Model roles (spec 2026-10-06 §4): one catalog read before the first turn, bounded by CATALOG_TIMEOUT_MS. A failed
  // read leaves one ledger note and the roles on their lists (Decision 4); the poll loop retries it hourly (F14).
  // D11 first (ADR 0032): the planner store check, the gateway routing and the mode incident, so that read (an omp child
  // under the planner profile) and every later spawn see the routing. It needs only fields that cannot be invalid.
  worker.bootOmpLogins();
  await worker.modelRoles().refreshCatalog();
  await startOmpProbe(options, worker);
  await worker.checkGatewayAtBoot(); // after the version check: skew is judged, and a dead gateway pages before the first turn
  const recovery = bootPlanners(worker, options, now);
  const adapter = createTelegramLongPollingAdapter({
    allowlist: options.allowlist,
    client: options.telegramClient,
    timeout_seconds,
    offsetStore: {
      getOffset: (source) => options.store.getOffset(source),
      setOffset: (source, offset) => options.store.setOffset(source, offset)
    },
    skippedUpdateStore: {
      recordSkippedTelegramUpdate: (input) => options.store.recordSkippedTelegramUpdate(input)
    },
    decisionRecorder: storeRecorder(options.store), // intake.sender (spec 2026-11-01 R2 §4.1); no env: a record failure pages HOUGE_TELEGRAM_CHAT_ID
    mediaIngestEnabled: () => resolveMediaIngestEnabled(process.env),
    // No-ghost reply for a text-less message: enqueue on the existing outbox; the
    // in-loop dispatch flush delivers it. Deterministic key → idempotent across restarts.
    acknowledgeSink: (ack) => {
      new NotificationOutbox(options.store).enqueue({
        topic: "reply",
        target: { kind: "telegram", chat_id: ack.chat_id },
        intent_type: "progress",
        idempotency_key: ack.idempotency_key,
        correlation_id: ack.idempotency_key,
        payload: { text: ack.text }
      });
    }
  });
  const dispatcher = createOutboxDispatcher(options.store, {
    local: new LocalNotificationAdapter(),
    telegram: workspaceTelegramAdapter(options.telegramClient, options.omp?.dataDir ?? options.projectRoot)
  });
  // Turns run detached: their approval cards and replies land in the outbox between polls, so a
  // serialized flush runs on a short pump as well as after each poll cycle (a reply never waits
  // out a 30 s long-poll).
  // One sender: the boot flush, the pump, the poll loop and the exit flushes all go through it.
  // Once per poll cycle (not on the 1 s pump, so a failing send is retried per cycle, not per second) the sender
  // first abandons day-old retries and requeues the rest (live gate 2026-10-01: retry_wait rows were never resent).
  const flushOutbox = serialFlusher(dispatcher, () => { options.store.retryUndeliveredNotifications(now()); });
  const reportFlushFailure = throttledIncident(options.store, OUTBOX_INCIDENT_WINDOW_MS);
  const flushLogged = (opts?: { retry?: boolean }) =>
    flushOutbox(opts).catch((error: unknown) => reportFlushFailure("outbox_flush_failed", error));
  const pump = setInterval(() => void flushLogged(), options.outboxPumpMs ?? 1_000);
  pump.unref();

  // ⓪·2c U2: consume the reload marker (exactly once — consumption deletes it) and enqueue
  // the boot confirmation, then flush the outbox so it AND the pre-restart "merged, reloading…"
  // beacon arrive at boot instead of after the first long-poll times out.
  const marker = consumeReloadMarkerAtBoot(options.store);
  notifyReloadOnBoot(options, marker);
  const bootId = recordBoot(options, marker, startedAt);
  await bootGrowZone(options, worker, startedAt); // the zone is consistent before anything is seeded; a failure here leaves the zone usable
  // the retry step first: a reply that went stale while the daemon was down is abandoned before this flush can send it
  await flushLogged({ retry: true }); // best-effort: the poll loop re-dispatches queued notifications anyway

  let cycles = 0;
  let failures = 0;
  let parkMarkerCleared = false;
  const rolesTick = detachedJob();
  const mailTick = detachedJob();
  const agyTick = detachedJob();
  const growTick = detachedJob(); const growRequestsTick = detachedJob();
  // SP2 mail: the documented recovery from a lost grant is "re-auth, then restart" — the restart clears the stored auth pause (once, env switch on)
  if (clearAuthPauseAtBoot(options.store, process.env)) console.error("[telegram-daemon] mail: auth pause cleared at boot, polling resumes");

  while (!options.stopSignal.aborted) {
    try {
      await adapter.pollOnce(async (event) => {
        if (isSelfWriteActionEvent(event)) {
          // M4: execute the authorized self-write action via the SHARED handler (identical to
          // the poll runner). Auth was enforced upstream (M2); this never re-derives it.
          options.store.recordSelfWriteTap(event, new Date().toISOString());
          await handleSelfWriteAction({
            event,
            telegramClient: options.telegramClient,
            projectRoot: options.projectRoot,
            store: options.store
          });
          return;
        }
        const intake = gateway.intake(event);
        await answerApprovalTap(event, options.telegramClient);
        if (!intake.ok) {
          if (isHandledIntakeDenial(intake.error.code)) return;
          throw new Error(`Gateway intake failed: ${intake.error.code} ${intake.error.message}`);
        }
        // A turn is handed to its chat's planner supervisor and runs detached (a waiting turn
        // never blocks intake); anything else still executes inline so a shutdown cannot cut it.
        if (intake.status === "created" && !worker.submitTurn(intake.run_id)) {
          await worker.executeRun(intake.run_id, "telegram-daemon-worker");
        }
        onPlannerControl(intake.status, worker, options.store);
        // ⓪·3 S2a: the async follow-up on a captured rating (the low-rating attribution
        // pass). A bare digit arrives as `rating_captured`; a digit+comment ran as the
        // turn above with the signal riding `rating_signal`. The capture itself (store,
        // ack) already happened in the gateway; a follow-up error never crashes the loop.
        const signal =
          intake.status === "rating_captured"
            ? { chat_id: intake.chat_id, rating: intake.rating, applied_lesson_ids: intake.applied_lesson_ids }
            : intake.status === "created" || intake.status === "duplicate"
              ? intake.rating_signal
              : undefined;
        if (signal) {
          try {
            await worker.processRatingSignal(signal);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[telegram-daemon] rating follow-up failed: ${message}`);
          }
        }
      }, { signal: options.stopSignal });

      const t = now();
      options.store.expirePendingApprovals(t);
      options.store.expireUndeliveredApprovalPrompts(t);
      // F14: a failed omp catalog read is retried hourly; the resolver owns the window and the incident. Never awaited.
      void worker.modelRoles().retryFailedRead();
      // ⓪·3 S2: the signal path rides the poll loop (before the outbox flush, so a
      // rating ask enqueued this cycle is delivered this cycle). B10b threads the
      // gateway + worker in so the scheduler tick fires due tasks down the SAME path.
      await runSignalPathTick(options, gateway, worker, t, { roles: rolesTick, mail: mailTick, agy: { job: agyTick, run: agyRun }, grow: growTick, growRequests: growRequestsTick });
      await flushLogged({ retry: true }); // a failed drain is logged + incident'd, never a poll failure: the next flush retries

      options.store.recordPollHeartbeat({ now: now(), ok: true });
      // The daemon is demonstrably back: retire the park marker so the NEXT gap is reported as a
      // real one. Once per boot — the sweep has already had its chance to read it this cycle.
      if (!parkMarkerCleared) {
        parkMarkerCleared = true;
        try {
          clearParkMarker();
        } catch {
          /* best-effort; a stale marker only softens the next gap report */
        }
      }
      failures = 0;
      cycles += 1;
    } catch (err) {
      // A shutdown that cancels the in-flight long-poll surfaces as an abort —
      // that's a clean stop, not an error.
      if (options.stopSignal.aborted || isAbortError(err)) break;

      const message = err instanceof Error ? err.message : String(err);
      options.store.recordPollHeartbeat({ now: now(), ok: false, error: message });
      failures += 1;
      const delay = Math.min(maxMs, baseMs * 2 ** (failures - 1));
      await sleep(delay, options.stopSignal);
    }
  }

  // Detached planner turns: stop every child (queued turns fail planner_exit, never left queued), then
  // flush whatever the stop produced.
  clearInterval(pump);
  clearInterval(recovery);
  worker.stopGatewayMonitor();
  await worker.shutdownPlanners();
  await settledWithin(gateway.whenTierTapsSettled(), TIER_TAP_SHUTDOWN_CAP_MS);
  await settledWithin(mailTick.settled(), MAIL_TICK_SHUTDOWN_CAP_MS); // the stop aborts the tick between mails; the cursor has not moved, the next boot re-reads the range
  await settledWithin(Promise.all([growRequestsTick.settled(), growTick.settled()]).then(() => undefined), GROW_TICK_SHUTDOWN_CAP_MS); // an interrupted undo stays queued and is continued next poll; // the stop aborts the review; the row is unclaimed and the next boot's tick takes it
  await settledWithin(rolesTick.settled(), ROLES_TICK_SHUTDOWN_CAP_MS); // the stop aborts its probe; the 24 h latch re-runs the whole unit next boot
  // the stop aborts the self-test's calls (an aborted run writes no row, so the next boot's tick runs it) and a clear's verdict is never sent
  await settledWithin(Promise.all([agyTick.settled(), gateway.whenAgyClearsSettled()]).then(() => undefined), AGY_SELFTEST_SHUTDOWN_CAP_MS);
  await settledWithin(jevJobSettled(), JEV_JOB_SHUTDOWN_CAP_MS); // capped: the check resumes from its rows, the flush and the evolution lane must not wait on Jev
  await flushLogged();

  // ⓪·3g: an evolution pipeline may still be running on the background lane — finish it
  // before exiting (mirroring the in-flight-run guarantee above; bounded by the lane's
  // own wall-clock cap), then flush its completion notification through the outbox.
  const lane = evolutionLaneSnapshot();
  if (lane.busy) {
    console.error(`[telegram-daemon] waiting for in-flight self-write (${lane.current?.tool ?? "unknown"})…`);
    await evolutionLaneSettled();
    await flushLogged(); // best-effort: the durable notification delivers on the next boot anyway
  }
  markCleanStop(options.store, bootId, now());

  return { cycles, consecutive_failures: failures };
}

export const OUTBOX_INCIDENT_WINDOW_MS = 10 * 60_000;
/** Shutdown waits at most this long for the Jev version check (launchd's ExitTimeOut is 40 s; the check is resumable). */
export const JEV_JOB_SHUTDOWN_CAP_MS = 5_000;

/** The tap's probe, built per call: a malformed omp config must still reach the boot check's incident, not throw at Gateway construction. */
const lazyTapProbe = (store: RunStore): ProbeFn => (selector, signal) => ompProbe(store, resolveOmpConfig(process.env))(selector, signal);

/** Shutdown waits at most this long for in-flight empty-tier taps: a probe aborted by the stop settles at once; the cap only bounds a probe that ignores its signal. */
export const TIER_TAP_SHUTDOWN_CAP_MS = 5_000;

/** Shutdown waits at most this long for the detached mail tick (Gmail calls carry their own 8 s timeout). */
export const MAIL_TICK_SHUTDOWN_CAP_MS = 5_000;

/** Shutdown waits at most this long for the detached roles tick: its probe takes the stop signal, so the cap only bounds a probe that ignores it. */
export const ROLES_TICK_SHUTDOWN_CAP_MS = 5_000;

/** Shutdown waits at most this long for the daily agy self-test and an in-flight `/agy clear` (both take the stop signal). */
export const AGY_SELFTEST_SHUTDOWN_CAP_MS = 5_000;

/** Shutdown waits at most this long for the detached grow tick (its review spawn takes the stop signal). */
export const GROW_TICK_SHUTDOWN_CAP_MS = 5_000;

/**
 * Boot step for the grow zone (spec §5.11): the zone exists and is consistent (reconcile, then sync with HEAD) before
 * anything is seeded; a seed or migration that does not pass opens `grow_seed_failed` and leaves the zone usable.
 * Exported for its test; never throws, logs a code only.
 */
export async function bootGrowZone(options: RunTelegramDaemonOptions, worker: CoreWorker, at: string): Promise<void> {
  try {
    const svc = worker.growService();
    if (!(await svc.ensureZone())) return;
    await svc.reconcile(resolveGrowEnabled(process.env));
    await svc.syncWithHead();
    const seed = await seedExemplars({ store: options.store, svc, seedDir: join(options.projectRoot, "grow-seed"), now: at });
    const moved = await migrateLegacySkills({ store: options.store, svc, legacyDir: legacySkillsDir(options.projectRoot), now: at });
    if (seed.failed.length + moved.invalid.length > 0) {
      openAlertedIncident(options.store, { kind: "grow_seed_failed", subject: "boot", detail: { exemplars: seed.failed.length, legacy: moved.invalid.length }, now: at });
    } else {   // a clean boot closes the incident an earlier bad one opened
      const open = options.store.findOpenIncident(options.store.incidentFingerprint("grow_seed_failed", "boot"));
      if (open) options.store.resolveIncident(open.incident_id, at);
    }
  } catch (error) { console.error(`[telegram-daemon] grow boot failed: ${errorCode(error)}`); }
}

/** The bundle beside the newest snapshot (spec §5.1): a failure pages once (deduped on the open incident), a success closes it. Own catch. */
async function growBundleStep(options: RunTelegramDaemonOptions, worker: CoreWorker, now: string): Promise<void> {
  if (!resolveBackupEnabled(process.env)) return;
  try {
    const answer = await ensureGrowBundle({ zone: worker.growService().zone, backupDir: join(options.projectRoot, BACKUP_DIR_NAME) });
    const fingerprint = options.store.incidentFingerprint("grow_backup_failed", "bundle");
    if (answer === "failed") openAlertedIncident(options.store, { kind: "grow_backup_failed", subject: "bundle", detail: {}, now });
    else if (answer === "written" || answer === "exists") { const open = options.store.findOpenIncident(fingerprint); if (open) options.store.resolveIncident(open.incident_id, now); }
  } catch (error) { console.error(`[telegram-daemon] grow bundle failed: ${errorCode(error)}`); }
}

/** A review stops this long before the claim goes stale (GROW_CLAIM_STALE_MS, counted from the claim at `now`), so the stale release can never free a row whose review is still running. */
export const GROW_REVIEW_MARGIN_MS = 60_000;

/** One grow poll's review (spec §5.4): at most one review, publishing on a pass, then the bundle. Reconcile and Paco's requests are `runGrowRequestsSafe`'s. Its own catch: a failed tick logs a code and the next poll retries. Exported for its test. */
export async function runGrowTickSafe(options: RunTelegramDaemonOptions, worker: CoreWorker, now: string): Promise<void> {
  if (options.stopSignal.aborted) return;
  try {
    const svc = worker.growService();
    // resolved when a review is claimed, not here: an invalid omp config must not stop the tick's other work, and it is an outage for that review
    const cfg = (): ReturnType<typeof resolveOmpConfig> => resolveOmpConfig(process.env, worker.modelRoles().chains());
    await runGrowTick({ store: options.store, svc, env: process.env, now, signal: options.stopSignal,
      chain: () => worker.modelRoles().candidates("grow_review"),
      spawn: async (input) => spawnOneShot({ ...input, deadlineAt: Date.parse(now) + GROW_CLAIM_STALE_MS - GROW_REVIEW_MARGIN_MS }, { cfg: cfg(), audit: options.store.llmAuditSink({ correlation_id: input.correlationId, role: "grow_review" }), agy: agyLegDeps(options.store) }),
      exemplar: async () => (await svc.zone.readHead(EXEMPLAR_NAME)) ?? "", settled: (id) => turnTrustFinal(options.store, id) !== null });
  } catch (error) { console.error(`[telegram-daemon] grow tick failed: ${errorCode(error)}`); }
  await growBundleStep(options, worker, now);
}

/** Paco's queued requests (spec §5.8) as their own short step: `/grow undo` must not wait behind a review that is minutes into a model call. Own catch; the service's lock serialises it with every zone write. */
export async function runGrowRequestsSafe(options: RunTelegramDaemonOptions, worker: CoreWorker): Promise<void> {
  if (options.stopSignal.aborted) return;
  try {
    const svc = worker.growService();
    if (!(await svc.ensureZone())) return;
    await svc.reconcile(resolveGrowEnabled(process.env));
    await svc.runRequests();
  } catch (error) { console.error(`[telegram-daemon] grow requests failed: ${errorCode(error)}`); }
}

/** One poll's grow work as two independent detached jobs: the review tick, and Paco's requests. Exported for its test. */
export function startGrowJobs(options: RunTelegramDaemonOptions, worker: CoreWorker, now: string, jobs: { grow: DetachedJob; growRequests: DetachedJob }): void {
  jobs.growRequests.start(() => runGrowRequestsSafe(options, worker));
  jobs.grow.start(() => runGrowTickSafe(options, worker, now));   // one review tick in flight; never awaited by the poll loop
}

/** One detached job at a time: a start while the last run is in flight is a no-op; `settled()` is for shutdown. Exported for its test. */
export interface DetachedJob { start(run: () => Promise<void>): void; settled(): Promise<void> }
export function detachedJob(): DetachedJob {
  let running: Promise<void> | undefined;
  return {
    start(run) {
      if (running) return;
      const p: Promise<void> = run().catch(() => undefined).finally(() => { if (running === p) running = undefined; });
      running = p;
    },
    settled: () => running ?? Promise.resolve()
  };
}

/** Resolves when `p` settles or after `ms`, whichever is first; a rejection is swallowed; the timer never holds the process. Exported for its test. */
export function settledWithin(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); timer.unref(); });
  return Promise.race([p.catch(() => undefined), cap]).finally(() => clearTimeout(timer));
}

/** Half the planner lease TTL (a lease is recovered within 1.5 TTL of its last renewal); 60 s if the config cannot resolve. */
function leaseRecoveryIntervalMs(): number {
  try { return resolveOmpConfig(process.env).leaseTtlS * 500; } catch { return 60_000; }
}

/**
 * Boot-time planner checks, before the first poll: a malformed omp config pages Paco (B4) and a still-set retired
 * chain variable is named once; what a crash
 * stranded is failed now, its replies riding the boot flush (B1). Expired planner leases are then recovered on a timer
 * of at most half the lease TTL, independent of the poll loop (an inline run can block it). The caller clears it.
 */
function bootPlanners(worker: CoreWorker, options: RunTelegramDaemonOptions, now: () => string): ReturnType<typeof setInterval> {
  warnRetiredOmpChainVars(process.env);
  warnRetiredJevFlags(process.env);
  warnRetiredDigestAt(process.env);
  bootJevAnchor(options.store, join(options.projectRoot, ANCHOR_DIR)); // Jev version check §2.2: import the reference when the anchor is empty; a failure is logged, boot continues
  try { resolveLegacyGoldenModelIncidents(options.store, now()); } catch (e) { console.error(`[telegram-daemon] golden incident cleanup failed: ${errorCode(e)}`); } // final fix D2
  worker.validateOmpConfig();
  worker.checkDaemonTmp(); // N1: a temp root inside a git repo pages and disables voice ingest
  recoverPlannerRuns(worker, now(), true);
  const timer = setInterval(() => recoverPlannerRuns(worker, now(), false), options.leaseRecoveryMs ?? leaseRecoveryIntervalMs());
  timer.unref();
  return timer;
}

/** B1: boot fails the turns still queued from a dead process, and every tick fails expired planner leases. Never throws. */
function recoverPlannerRuns(worker: CoreWorker, now: string, boot: boolean): void {
  try {
    const stranded = boot ? worker.failStrandedTurns(now) : 0;
    const expired = worker.recoverPlannerLeases(now);
    if (stranded + expired > 0) console.error(`[telegram-daemon] planner recovery: ${stranded} stranded, ${expired} expired`);
  } catch (error) {
    console.error(`[telegram-daemon] planner recovery failed: ${errorCode(error)}`);
  }
}

/**
 * One dispatcher drain at a time: the pump and the poll loop share it, never overlap. A drain that
 * throws rejects only its own caller; the chain itself stays alive, so the next flush still sends.
 */
export function serialFlusher(
  dispatcher: Pick<NotificationDispatcher, "dispatchOnce">,
  retry?: () => void
): (opts?: { retry?: boolean }) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  const drain = async (withRetry: boolean) => {
    // The retry step runs INSIDE the chain: no send of this sender is in flight, so a `sending` row it recovers is
    // truly orphaned (a crash mid-send), never one being sent right now.
    if (withRetry) retry?.();
    for (;;) {
      const result = await dispatcher.dispatchOnce("telegram-daemon-dispatcher");
      if (result.status === "idle") break;
    }
  };
  return (opts = {}) => {
    const run = chain.then(() => drain(opts.retry === true));
    chain = run.catch(() => undefined);
    return run;
  };
}

/**
 * A persistent failure (the pump retries every second) is reported, log line and incident together,
 * only when its code changes or once per window per code — never a line a second.
 */
export function throttledIncident(store: Pick<RunStore, "openIncident">, windowMs: number, now: () => number = Date.now):
  (kind: string, error: unknown) => void {
  const last = new Map<string, { code: string; at: number }>();
  return (kind, error) => {
    const code = errorCode(error);
    const t = now();
    const prev = last.get(kind);
    if (prev && prev.code === code && t - prev.at < windowMs) return;
    last.set(kind, { code, at: t });
    console.error(`[telegram-daemon] ${kind}: ${code}`);
    try { store.openIncident({ kind, subject: "daemon", detail: { code } }); } catch { /* the store itself may be the failure */ }
  };
}

/**
 * `/kill` stops every live planner turn without blocking the poll loop (the tombstone is already
 * written, the ack queued); `/rearm` clears the planners' crash-loop latch (spec §7); `/fresh` stops an idle
 * planner child (spec 2026-11-02 §6.2). Exported for tests.
 */
export function onPlannerControl(status: string, worker: CoreWorker, store: RunStore): void {
  if (status === "fresh_requested") {
    // The marker is persisted; an idle child stops now so the next turn spawns and resets. A turn in flight is never cancelled.
    for (const s of worker.plannerSupervisors()) void s.onFreshRequested().catch((e) => console.error(`[telegram-daemon] /fresh stop failed: ${errorCode(e)}`));
    return;
  }
  if (status === "rearmed") {
    for (const s of worker.plannerSupervisors()) s.resetCrashGuard();
    return;
  }
  if (status !== "killed") return;
  void Promise.allSettled(worker.plannerSupervisors().map((s) => s.abortAll("killed"))).then((results) => {
    for (const r of results) {
      if (r.status === "fulfilled") continue;
      const code = errorCode(r.reason);
      console.error(`[telegram-daemon] /kill could not abort a planner: ${code}`);
      store.openIncident({ kind: "planner_kill_failed", subject: "daemon", detail: { code } });
    }
  });
}

/**
 * ⓪·3 S2 — the signal path's per-cycle tick: the daily lesson decay+prune pass (the
 * store makes it idempotent per 24h), the daily wiki decay pass (W2 — flag-gated OFF,
 * same 24h idempotency), the session-rating ask trigger (substance +
 * lull + cooldown — cheap sqlite checks), the model-backed ticks ({@link runModelTicks}),
 * the metered-$ ceiling check and the invariant sweep. NEVER throws (like
 * notifyReloadOnBoot): a signal-path error must not stop the daemon.
 */
export function runReminderStep(store: RunStore, chatId: string | null, now: string): void {
  try { runIncidentReminder({ store, chatId, env: process.env, now }); } catch (error) { console.error(`[telegram-daemon] incident reminder failed: ${errorCode(error)}`); }
}

async function runSignalPathTick(
  options: RunTelegramDaemonOptions,
  gateway: Gateway,
  worker: CoreWorker,
  now: string,
  jobs: { roles: DetachedJob; mail: DetachedJob; agy: { job: DetachedJob; run: AgySelfTestRun }; grow: DetachedJob; growRequests: DetachedJob }
): Promise<void> {
  try {
    options.store.runLessonDecayTick(now);
    // Phase W W2: the daily wiki decay+prune pass (the lesson tick's twin) — gated on
    // the wiki master flag (disarmed ⇒ zero behavior), idempotent per 24h via its
    // single-row wiki_decay_state latch.
    if (resolveWikiEnabled(process.env)) {
      options.store.runWikiDecayTick(now);
    }
    // Backlog #3 (ADR 0021): the periodic WAL-safe DB snapshot (VACUUM INTO) — flag-gated
    // OFF, interval-latched in the store, and internally fail-open (a failed snapshot
    // logs + records db_backup_failed without advancing the latch; never throws).
    if (resolveBackupEnabled(process.env)) {
      runDbBackupTick({ store: options.store, projectRoot: options.projectRoot, now });
    }
    const chat = options.allowlist.chats[0];
    const chatId = chat ? String(chat.telegram_chat_id) : null;
    if (chatId) maybeAskSessionRating({ store: options.store, chatId, now });
    // Spec 2026-11-02 §5 (B3, N5): the daily reminder, before the model ticks and independent of HOUGE_MODEL_ROLES, so a
    // slow or stopped model tick (or a catalog outage) cannot delay that day's reminder. Its own catch.
    runReminderStep(options.store, chatId, now);
    await runModelTicks(options, gateway, worker, now, chatId, jobs.roles);
    runDetachedSteps(options, chatId, now, jobs, worker);
    // ADR 0019: the metered-$ ceiling check — drives the alert-dedupe latch (the chain
    // builder's cheap enforcement read) once per cycle; the 0→1 transition enqueues ONE
    // alert, delivered by the outbox flush right after this tick.
    checkMeteredCeiling({ store: options.store, ...(chatId ? { chatId } : {}), now });
    runJevVersionTickSafe(options, chatId); // never awaited: the check runs minutes on its own promise, outside the poll loop
    await runGoldenTick(options, now);
    await runMemoryKindGolden(options, now);
    await runSettleGolden(options, now);
    await runImproveTickSafe(options, worker, now, chatId);
    // ADR 0024: the deterministic self-sensing sweep. Runs LAST among the state-changing
    // ticks so it observes this cycle's work, self-throttles to 5 min, and alerts at most
    // once per incident transition. Flag-gated OFF; pure reads + incident bookkeeping —
    // it can never act on what it finds.
    startGrowJobs(options, worker, now, jobs);
    sweepAndRearm(invariantSweepInput(options, now), worker);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[telegram-daemon] signal-path tick failed: ${message}`);
  }
}

const pacoAuthClients = new WeakMap<object, GoogleAuthClient>();

/** Paco's own Gmail auth client, built as the core worker builds its per-account one (broker first, env when the firewall is off) and kept for the daemon's life so the access token is cached. */
function pacoAuthClient(options: RunTelegramDaemonOptions): GoogleAuthClient {
  const cached = options.mailDeps?.auth ?? pacoAuthClients.get(options);
  if (cached) return cached;
  const client = createGoogleAuthClient({ clientId: process.env.HOUGE_GMAIL_CLIENT_ID,
    clientSecret: () => (options.broker ? options.broker.gmailClientSecret() : process.env.HOUGE_GMAIL_CLIENT_SECRET),
    refreshToken: () => (options.broker ? options.broker.pacoGmailRefreshToken() : process.env.HOUGE_PACO_GMAIL_REFRESH_TOKEN) });
  pacoAuthClients.set(options, client);
  return client;
}

/**
 * SP2 mail (spec 2026-11-09 §3.2, §7; spec 2026-11-25): one poll and its judge pass, off unless the env switch, an operator chat and
 * Paco's address are set. The judge is the `mail_judge` seat over the worker's live role chains (read per call). Its own catch,
 * logging a code only (an error message may quote mail).
 */
async function runMailTickSafe(options: RunTelegramDaemonOptions, chatId: string | null, worker: CoreWorker): Promise<void> {
  if (options.stopSignal.aborted || !resolveMailEnabled(process.env)) return;
  const pacoAddr = pacoAddress(process.env);
  if (chatId === null || pacoAddr === undefined) { logMailSkipOnce(chatId === null ? "no_operator_chat" : "no_paco_address"); return; }
  try {
    const refresh = options.broker ? options.broker.pacoGmailRefreshToken() : process.env.HOUGE_PACO_GMAIL_REFRESH_TOKEN;
    await runMailTick({ store: options.store, chatId, pacoAddress: pacoAddr, env: process.env, now: () => new Date(),
      brokerRedact: (s) => options.store.redactSecretValues(s),
      judge: options.mailDeps?.judge ?? createMailJudgeSeat({ store: options.store, env: process.env, chains: () => worker.modelRoles().chains() }),
      gmail: { deps: options.mailDeps?.gmail ?? defaultGoogleApiDeps(), auth: pacoAuthClient(options) }, hasRefreshToken: Boolean(refresh), signal: options.stopSignal });
  } catch (error) {
    console.error(`[telegram-daemon] mail tick failed: ${errorCode(error)}`);
  }
}

const mailSkipLogged = new Set<string>();

/** Mail is on but cannot poll: one code-only line per process, so the later mail_poll_failing page has a named cause. */
function logMailSkipOnce(code: string): void {
  if (mailSkipLogged.has(code)) return;
  mailSkipLogged.add(code);
  console.error(`[telegram-daemon] mail tick skipped: ${code}`);
}

/** The mail steps, then the daily agy self-test (spec 2026-11-18 §3.2 step 5), detached: three calls up to 45 s each; it never clears a latch. */
function runDetachedSteps(options: RunTelegramDaemonOptions, chatId: string | null, now: string, jobs: { mail: DetachedJob; agy: { job: DetachedJob; run: AgySelfTestRun } }, worker: CoreWorker): void {
  runMailSteps(options, chatId, jobs.mail, worker);
  jobs.agy.job.start(() => runAgySelfTestTickSafe(options, now, jobs.agy.run));
}

/** SP2 mail triage: the poll rides its own detached job (one Gmail round trip per mail is minutes of work, not a poll-loop step); retention is self-latched to one run a local date and takes no network. */
function runMailSteps(options: RunTelegramDaemonOptions, chatId: string | null, mailTick: DetachedJob, worker: CoreWorker): void {
  mailTick.start(() => runMailTickSafe(options, chatId, worker));
  runMailRetentionSafe(options);
}

async function runAgySelfTestTickSafe(options: RunTelegramDaemonOptions, now: string, run: AgySelfTestRun): Promise<void> {
  try { await runAgySelfTestTick(options.store, now, options.stopSignal, run); }
  catch (error) { console.error(`[telegram-daemon] agy self-test tick failed: ${errorCode(error)}`); }
}

function runMailRetentionSafe(options: RunTelegramDaemonOptions): void {
  try { runMailRetention(options.store, new Date(), process.env); } catch (error) { console.error(`[telegram-daemon] mail retention failed: ${errorCode(error)}`); }
}

/** 2b-ii §3.1: the daily improvement tick (spec 2026-11-07: it applies, cards and pages on its own; no digest follows). Its own catch: never skips the sweep. */
async function runImproveTickSafe(options: RunTelegramDaemonOptions, worker: CoreWorker, now: string, chatId: string | null): Promise<void> {
  try {
    const roles = worker.modelRoles();
    const client = createJevClient({ apiKey: options.broker ? options.broker.typesafeKey() : process.env.TYPESAFE_API_KEY,
      audit: options.store.llmAuditSink({ correlation_id: "improve-tick", role: "improve" }), meteredBreached: () => options.store.meteredFuseLatched(), retries: 0, timeoutMs: IMPROVE_JEV_MS });
    const cfg = resolveEmbedConfig(process.env);
    await runImproveTick({ store: options.store, env: process.env, now, signal: options.stopSignal, chatId, client,
      llm: { pick: tickLlm(options, "improve_pick", "improve_pick", roles), distill: tickLlm(options, "improve_distill", "distill", roles) },
      embed: (text) => embedText(text, cfg), embedModel: cfg.model });
  } catch (error) {
    console.error(`[telegram-daemon] improve tick failed: ${errorCode(error)}`);
  }
}

/**
 * Jev version check §2.4: discovery, then the next model's check started on its own promise (synchronous; the tick never
 * awaits it). The client is built only when a check starts, as the daemon builds every Jev client. Its own catch.
 */
function runJevVersionTickSafe(options: RunTelegramDaemonOptions, chatId: string | null): void {
  try {
    jevVersionTick({ store: options.store, signal: options.stopSignal, chatId, now: () => new Date().toISOString(),
      makeClient: options.jevCheckClient ?? (() => createJevClient({ apiKey: options.broker ? options.broker.typesafeKey() : process.env.TYPESAFE_API_KEY,
        audit: options.store.llmAuditSink({ correlation_id: "jev-version-check", role: "triage" }), meteredBreached: () => options.store.meteredFuseLatched(),
        retries: 3, timeoutMs: 15_000 })) });
  } catch (error) {
    console.error(`[telegram-daemon] jev version tick failed: ${errorCode(error)}`);
  }
}

/** Spec 4.2 (plan S4): tool.injection's golden set, once a local date. Its own catch: a failure never skips the sweep. */
async function runGoldenTick(options: RunTelegramDaemonOptions, now: string): Promise<void> {
  try {
    const client = createJevClient({ apiKey: options.broker ? options.broker.typesafeKey() : process.env.TYPESAFE_API_KEY,
      audit: options.store.llmAuditSink({ correlation_id: "decision-golden", role: "injection" }), meteredBreached: () => options.store.meteredFuseLatched(),
      retries: 0, timeoutMs: 5_000 });
    await runGoldenSetTick({ store: options.store, client, now });
  } catch (error) {
    console.error(`[telegram-daemon] golden-set tick failed: ${errorCode(error)}`);
  }
}

/** Spec 2026-10-15 §3: memory.kind's golden set, once a local date, on its own audit role (`memory_kind`; precedent: injection's set on `injection`). Its own catch: never skips the sweep. */
async function runMemoryKindGolden(options: RunTelegramDaemonOptions, now: string): Promise<void> {
  try {
    const client = createJevClient({ apiKey: options.broker ? options.broker.typesafeKey() : process.env.TYPESAFE_API_KEY,
      audit: options.store.llmAuditSink({ correlation_id: "decision-golden", role: "memory_kind" }), meteredBreached: () => options.store.meteredFuseLatched(),
      retries: 0, timeoutMs: 5_000 });
    await runMemoryKindGoldenTick({ store: options.store, client, now });
  } catch (error) {
    console.error(`[telegram-daemon] memory.kind golden tick failed: ${errorCode(error)}`);
  }
}

/** 2b-i §7: turn.settle's golden set, once a local date, on its own audit role (`settle`). Its own catch: never skips the sweep. */
async function runSettleGolden(options: RunTelegramDaemonOptions, now: string): Promise<void> {
  try {
    const client = createJevClient({ apiKey: options.broker ? options.broker.typesafeKey() : process.env.TYPESAFE_API_KEY,
      audit: options.store.llmAuditSink({ correlation_id: "decision-golden", role: "settle" }), meteredBreached: () => options.store.meteredFuseLatched(),
      retries: 0, timeoutMs: 5_000 });
    await runSettleGoldenTick({ store: options.store, client, now });
  } catch (error) {
    console.error(`[telegram-daemon] turn.settle golden tick failed: ${errorCode(error)}`);
  }
}

/** A tick's model seat: `{question, system}` in, `{ok, answer}` out. */
type TickLlm = (input: { question: string; system: string; signal?: AbortSignal }) => Promise<{ ok: true; answer: string } | { ok: false }>;

/**
 * Slice 2 (review B2): ONE seat per tick, each with its own run-less audit scope, so every
 * omp leg a tick tries lands in the ledger under `tick:<name>:<uuid>` (spec §8: one-shot seats). The
 * role picks the chain (`seatChain`: memory ticks on the Tiny role) from the worker's RoleResolver, read per call.
 * A test-injected `options.llmAdapter` is used verbatim (it brings its own fakes, no omp). The daemon's stop
 * aborts the in-flight omp call, and every later call fails at once without spawning.
 */
function tickLlm(options: RunTelegramDaemonOptions, name: string, role: LlmCallRole, roles: Pick<RoleResolver, "chains">): TickLlm {
  const injected = options.llmAdapter;
  const stop = options.stopSignal;
  return async (input) => {
    if (stop.aborted || input.signal?.aborted) return { ok: false };
    if (injected) {
      const read = await injected({ question: input.question, system: input.system });
      return read.ok && typeof read.output.answer === "string" ? { ok: true, answer: read.output.answer } : { ok: false };
    }
    // a caller's deadline (the improve tick's, final fix E3) aborts the omp call as the daemon's stop does
    return tickSeat(options.store, name, role, process.env, () => roles.chains())({ question: input.question, system: input.system, signal: input.signal ? AbortSignal.any([stop, input.signal]) : stop });
  };
}

/**
 * The ticks that call a model, in order. Each takes the daemon's stop signal and returns early
 * once it aborts, checking between model calls and never committing half a unit of work (live
 * 2026-10-02: the loop awaited a 7–13 s/call distill through a kickstart and launchd's 40 s
 * ExitTimeOut SIGKILLed the daemon). Each is flag-gated and never throws into the daemon.
 */
async function runModelTicks(
  options: RunTelegramDaemonOptions, gateway: Gateway, worker: CoreWorker, now: string, chatId: string | null, rolesTick: DetachedJob
): Promise<void> {
  const signal = options.stopSignal;
  // Final review I1: the roles tick probes one model at a time (60 s each on a slow provider), so it runs detached from the
  // poll loop, one at a time (its 24 h latch is written only when it settles). The ticks below resolve their seats on the
  // tiers in force; a tick that moves a head serves them from the next cycle.
  rolesTick.start(() => runRolesTick(options, worker, now, chatId, signal));
  if (signal.aborted) return;
  await runMemoryTicks(options, now, signal, worker.modelRoles());
  if (signal.aborted) return;
  await runIdeaTicks(options, now, chatId, signal, worker.modelRoles());
  if (signal.aborted) return;
  // B10b: fire due schedules through the normal gateway→worker path (breaker,
  // contracts, and policy all apply). Flag-gated OFF; ≤3 fires per tick; the fired
  // run's final report is enqueued during executeRun, so the outbox flush right
  // after this tick delivers it the same cycle.
  await maybeFireScheduledTasks({ store: options.store, gateway, worker, now, signal });
}

/** The roles tick's input (plan P26: the daemon always passes the probe and the resolver's catalog). Exported for the wiring test. */
export function modelRolesTickInput(store: RunStore, roles: RoleResolver, now: string, notify: (text: string) => void, signal: AbortSignal, card?: ModelRolesTickInput["card"], probe?: ProbeFn): ModelRolesTickInput {
  return { store, roles, probe: probe ?? ompProbe(store, resolveOmpConfig(process.env)), now, signal, notify, ...(card ? { card } : {}) };
}

/**
 * The daily model-roles tick (spec §4.1): change notices go to the change log (chat is for Paco, spec 2026-11-03 §4), needing no chat; `role_unresolved` pages through openAlertedIncident. Its own catch: a failed tick never skips the
 * memory, idea and schedule ticks after it. Exported for the wiring test.
 */
export async function runRolesTick(
  options: RunTelegramDaemonOptions, worker: CoreWorker, now: string, chatId: string | null, signal: AbortSignal
): Promise<void> {
  const notify = (text: string): void => {
    options.store.enqueueNotification({
      topic: "model_change",
      idempotency_key: `model_roles:notice:${now}:${stableHash(text)}`, correlation_id: "model-roles", text, now
    });
  };
  const card = (c: EmptyTierCard): void => { if (chatId) enqueueTierCard(options.store, chatId, now, c); };
  try {
    await runModelRolesTick(modelRolesTickInput(options.store, worker.modelRoles(), now, notify, signal, card, options.modelProbe));
  } catch (error) {
    console.error(`[telegram-daemon] model roles tick failed: ${errorCode(error)}`);
  }
}

/**
 * Episodic distill (Phase M B2: per-chat lull, at most one chat per tick), the daily episodic
 * consolidate (B4: decay → merge → promote), and the preserve-all lesson-merge tick (2026-07-23).
 * Embeddings stay best-effort local Ollama (null on any failure — the store degrades).
 */
async function runMemoryTicks(options: RunTelegramDaemonOptions, now: string, signal: AbortSignal, roles: Pick<RoleResolver, "chains">): Promise<void> {
  const embed = (text: string) => embedText(text, resolveEmbedConfig(process.env));
  await maybeRunEpisodicDistill({
    store: options.store, llm: tickLlm(options, "episodic_distill", "distill", roles), embed,
    userName: options.allowlist.users[0]?.identity_id ?? "the user", now, signal
  });
  if (signal.aborted) return;
  await runEpisodicConsolidateTick({ store: options.store, llm: tickLlm(options, "episodic_consolidate", "consolidate", roles), embed, now, signal });
  if (signal.aborted) return;
  await runLessonConsolidateTick({
    store: options.store, llmAnswer: tickLlm(options, "lesson_consolidate", "consolidate", roles), env: process.env, now, signal
  });
}

/**
 * Idea Radar R1 (daily sensing: fetch + ONE extract call), the R2 weekly panel (ADR 0027: seats
 * pinned per provider, NEVER a chain — a healthy-leg fallback would void the quorum). Each
 * stamps its latch before its first model call.
 */
async function runIdeaTicks(options: RunTelegramDaemonOptions, now: string, chatId: string | null, signal: AbortSignal, roles: Pick<RoleResolver, "chains">): Promise<void> {
  await runIdeaRadarTick({
    store: options.store, llmAnswer: tickLlm(options, "idea_radar", "extract", roles),
    ...(options.radarFetch ? { fetch: options.radarFetch } : {}), env: process.env, now, signal
  });
  if (signal.aborted) return;
  await runIdeaPanelTick({
    store: options.store, ...(options.panelSeats ?? buildPanelSeatBindings(options, roles)),
    env: process.env, now, chatId, projectRoot: options.projectRoot, signal
  });
}

/**
 * The sweep's input: the operator chat, and the DATA volume for disk_free_low — houge.sqlite's
 * directory (the omp data dir), falling back to the project root when none is configured.
 */
export function invariantSweepInput(
  options: Pick<RunTelegramDaemonOptions, "store" | "omp" | "projectRoot" | "allowlist">, now: string
): InvariantSweepInput {
  const chat = options.allowlist.chats[0];
  return { store: options.store, dataDir: options.omp?.dataDir ?? options.projectRoot, ...(chat ? { chat_id: String(chat.telegram_chat_id) } : {}), now };
}

/**
 * One sweep; when it actually ran (not throttled, not disarmed) every planner's crash latch is cleared, so a
 * latched chat stays down only "until the next sweep or /rearm" (spec §7, B3). A still-broken child re-latches.
 */
export function sweepAndRearm(input: InvariantSweepInput, worker: { plannerSupervisors(): Array<{ resetCrashGuard(): void }> }): InvariantSweepResult {
  const result = runInvariantSweep(input);
  if (result.swept) for (const s of worker.plannerSupervisors()) s.resetCrashGuard();
  return result;
}

/** The panel's real seats: the omp judge/chair seats (idea-panel-seats) on the roles' chains, audited under one `tick:idea_panel:<uuid>` per panel run. */
function buildPanelSeatBindings(options: RunTelegramDaemonOptions, roles: Pick<RoleResolver, "chains">): PanelSeatBindings {
  return buildOmpPanelSeats({ store: options.store, correlation_id: tickCorrelationId("idea_panel"), env: process.env, chains: roles.chains(), signal: options.stopSignal });
}

/**
 * Given the self-write reload marker consumed at boot (⓪·2c U2, stage 1 of ADR 0012 D4), enqueue the
 * boot confirmation `✅ 重启成功 — 现在运行 <shortSha>「<subject>」` through the durable outbox.
 * Exactly-once by construction: consumption deletes the marker, so the next restart stays
 * silent. A HEAD that no longer matches the marker (e.g. a reset after the merge) still
 * notifies, with a mismatch note. NEVER throws — a marker error must not stop the daemon.
 */
function notifyReloadOnBoot(options: RunTelegramDaemonOptions, marker: ReloadMarker | null): void {
  try {
    if (!marker) return;
    const chat = options.allowlist.chats[0];
    if (!chat) return;

    let head = "";
    try {
      head = options.resolveHead
        ? options.resolveHead()
        : hardenedGitSync(["-C", options.projectRoot, "rev-parse", "HEAD"]).trim();
    } catch {
      // Unknown HEAD → skip the mismatch check, still confirm the reload.
    }

    const mismatch = head && head !== marker.sha ? "（当前 HEAD 与合并记录不一致）" : "";
    // Verified-artifact check (07-07): a confirmation that the reload happened is only honest
    // if the code we booted on is at least as new as the source — src newer than dist means
    // this process is running a stale build (e.g. a backend commit without a rebuild, or a
    // gate that never wrote the artifact). Warn loudly instead of silently confirming.
    let staleNote = "";
    try {
      const stale = options.resolveDistStale ? options.resolveDistStale() : distLooksStale(options.projectRoot);
      if (stale) staleNote = "\n⚠️ 运行中的代码可能是旧的（src 比 dist 新）— 请重新 build 并重启 daemon";
    } catch {
      // The staleness probe is best-effort; never block the confirmation on it.
    }
    new NotificationOutbox(options.store).enqueue({
      topic: "self_write",
      target: { kind: "telegram", chat_id: String(chat.telegram_chat_id) },
      intent_type: "final_report",
      idempotency_key: `selfwrite:reloaded:${marker.sha}:${marker.merged_at}`,
      correlation_id: `selfwrite:reload:${marker.sha}`,
      payload: { text: `✅ 重启成功 — 现在运行 ${marker.sha.slice(0, 7)}「${marker.subject}」${mismatch}${staleNote}` }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[telegram-daemon] reload-marker boot check failed: ${message}`);
  }
}

/** Consume the reload marker once at boot: the confirmation and the boot record both read it. NEVER throws. */
function consumeReloadMarkerAtBoot(store: RunStore): ReloadMarker | null {
  try {
    return store.consumeReloadMarker();
  } catch (error) {
    console.error(`[telegram-daemon] reload-marker boot check failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Record this boot (houge_status, 2026-10-02): when, why and which code. The reason comes only from
 * what the daemon knows here: the consumed reload marker, the park marker (cleared after the first
 * good cycle, so read before it), and whether the previous boot recorded a clean stop. NEVER throws.
 */
function recordBoot(options: RunTelegramDaemonOptions, marker: ReloadMarker | null, startedAt: string): string | null {
  try {
    const reason = classifyBoot({
      marker: marker !== null, parked: readParkMarker() !== null, previous: options.store.getLatestDaemonBoot(),
      hostBootedAt: options.hostBootedAt ? options.hostBootedAt() : hostBootedAt()
    });
    const code = options.resolveBootCode
      ? options.resolveBootCode()
      : readBootCode(options.projectRoot, options.omp?.distDir ?? join(options.projectRoot, "dist"));
    const boot_id = `boot_${randomUUID()}`;
    options.store.recordDaemonBoot({
      boot_id, started_at: startedAt, pid: process.pid, reason, reload_sha: marker?.sha ?? null, reload_subject: marker?.subject ?? null,
      reload_branch: marker?.branch ?? null, reload_merged_at: marker?.merged_at ?? null, ...code
    });
    return boot_id;
  } catch (error) {
    console.error(`[telegram-daemon] boot record failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The loop exited cleanly: the next boot reads this to tell a restart from a crash. NEVER throws. */
function markCleanStop(store: RunStore, bootId: string | null, at: string): void {
  if (!bootId) return;
  try {
    store.markDaemonBootStopped(bootId, at);
  } catch (error) {
    console.error(`[telegram-daemon] clean-stop record failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Whether the running build looks stale: newest src/**.ts mtime strictly newer than newest
 * dist/**.js mtime (or dist absent while src exists). Conservative — equal/unknown → not stale.
 */
function distLooksStale(projectRoot: string): boolean {
  const srcNewest = newestMtimeMs(join(projectRoot, "src"), ".ts");
  if (srcNewest === undefined) return false; // no src to compare against — nothing to claim
  const distNewest = newestMtimeMs(join(projectRoot, "dist"), ".js");
  if (distNewest === undefined) return true; // src exists, no artifact at all
  return srcNewest > distNewest;
}
