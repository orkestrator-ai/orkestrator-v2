import path from "node:path";
import { provisionBun, type BunHost } from "./host-standalone-bun.js";
import { portableWorker } from "./core/portable-worker.js";
import {
  HOST_UPDATE_CHANNEL_TAGS,
  HOST_UPDATE_RESTART_DELAY_MS,
  hostUpdateChannelsReceived,
  hostUpdateChannelOfVersion,
  type HostUpdateChannel,
  isHostIdle,
  isHostVersion,
  type HostMaintenanceSnapshot,
  type HostUpdateJob,
  type HostUpdaterReport,
} from "@orkestrator/protocol/host-maintenance";
import {
  activateRelease,
  installLauncher,
  installRelease,
  isNewerVersion,
  linkedVersion,
  nextRollbackTarget,
  type ServiceBun,
  readServiceConfig,
  releaseEntry,
  requestRestart,
  runFile,
  satisfiesBunRange,
  STANDALONE_PACKAGE,
  withActivationLock,
  withdrawRestart,
  type CommandRunner,
  type StandaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import { abortableSleep } from "./core/abortable-timing.js";
import type { HostMaintenanceService } from "./core/host-maintenance.js";
import { createHelperUpdater } from "./host-helper-update.js";
import type { UpdateHelperLink } from "./portable-worker/helper.js";
import { runHostRestart, type HostRestartJob } from "@orkestrator/protocol/host-restart";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("updater");

/**
 * The executor of a standalone backend installed with `orkestrator service
 * install`: it updates itself.
 *
 * A check asks the npm registry for the package's dist-tags (its
 * `/-/package/<name>/dist-tags` route, a few dozen bytes rather than the
 * whole packument; network-bytes 1009), reads those of the host's update
 * channel and every more stable one (`latest`, `beta`, `alpha`), and takes the
 * newest of them. An update installs that release beside the running one, with the
 * dependency versions its published lockfile names (Bun verifies the integrity
 * of each tarball), smoke-runs it, installs its pinned toolchain before any
 * downtime, waits for the host to be idle when asked, counts down, then
 * (under the activation lock `service install` also takes, and only if no
 * reinstall happened meanwhile) marks the restart, switches `current` and
 * shuts this backend down. The launcher starts the new release; if it never becomes ready
 * the launcher rolls back, and the restored backend reports the job failed
 * from the launcher's evidence.
 *
 * A restart that is not an update (`runRestart`) marks the restart and shuts
 * down the same way, without switching `current`.
 *
 * On a portable worker whose optional update helper is on, the helper does
 * this instead and replaces the container too (`host-helper-update.ts`).
 */

type JobReport = Extract<HostUpdaterReport, { type: "job" }>;

const REGISTRY = "https://registry.npmjs.org";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_CHECK_DELAY_MS = 30_000;
const IDLE_POLL_MS = 15_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface StandaloneUpdaterOptions {
  service: HostMaintenanceService;
  layout: StandaloneLayout;
  dataDir: string;
  currentVersion: string;
  /** Graceful shutdown of this backend; the launcher restarts it. */
  shutdown(): void;
  fetchImpl?: typeof fetch;
  run?: CommandRunner;
  registry?: string;
  now?: () => number;
  restartDelayMs?: number;
  /** The short wait before a restart that is not an update. */
  plainRestartDelayMs?: number;
  /** How long a restarted process may still be there. */
  restartStuckMs?: number;
  idlePollMs?: number;
  portable?: boolean;
  /** On a portable worker: the way to its optional update helper. */
  helper?: UpdateHelperLink;
  /** Test hooks for how the helper's report is polled. */
  helperTiming?: {
    pollMs?: number;
    lostContactMs?: number;
    prepareMs?: number;
    beginMs?: number;
  };
  bunHost?: BunHost;
}

export function createStandaloneUpdater(options: StandaloneUpdaterOptions) {
  const { service, layout } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const run = options.run ?? runFile;
  const registry = options.registry ?? REGISTRY;
  const now = options.now ?? Date.now;
  const restartDelayMs = options.restartDelayMs ?? HOST_UPDATE_RESTART_DELAY_MS;
  const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
  let handledCheckId: string | null = null;
  const handledJobs = new Set<string>();
  const running = new Map<string, AbortController>();
  let timers: Array<ReturnType<typeof setTimeout>> = [];
  let unsubscribe: (() => void) | null = null;

  const helper = options.helper
    ? createHelperUpdater({
        service,
        link: options.helper,
        now,
        awaitRestart,
        ...options.helperTiming,
      })
    : null;
  /** Follows a job that an earlier backend process handed to the helper. */
  let following: AbortController | null = null;

  let channel = service.updateChannel();
  let channelGeneration = 0;

  async function latestVersion(channel: HostUpdateChannel): Promise<string> {
    const response = await fetchImpl(
      `${registry}/-/package/${encodeURIComponent(STANDALONE_PACKAGE)}/dist-tags`,
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) throw new Error(`The npm registry answered HTTP ${response.status}`);
    const answer = (await response.json()) as unknown;
    const tags =
      typeof answer === "object" && answer !== null && !Array.isArray(answer)
        ? (answer as Record<string, unknown>)
        : {};
    // A tag is only moved by its own channel's releases, so a stable release
    // newer than the last beta is found under `latest`, not `beta`.
    const newest = hostUpdateChannelsReceived(channel)
      .map((received) => tags[HOST_UPDATE_CHANNEL_TAGS[received]])
      .filter(isHostVersion)
      .reduce<string | null>(
        (best, version) => (best === null || isNewerVersion(version, best) ? version : best),
        null,
      );
    if (!newest) throw new Error(`The npm registry reported no ${channel} release`);
    return newest;
  }

  async function check(checkRequestId?: string): Promise<void> {
    const generation = channelGeneration;
    const checkedChannel = service.updateChannel();
    const checkedAt = new Date(now()).toISOString();
    try {
      const latest = await latestVersion(checkedChannel);
      if (generation !== channelGeneration || checkedChannel !== service.updateChannel()) return;
      service.report({
        type: "check",
        channel: checkedChannel,
        latestVersion: latest,
        updateAvailable: isNewerVersion(latest, options.currentVersion),
        checkedAt,
        error: null,
        ...(checkRequestId ? { checkRequestId } : {}),
      });
    } catch (error) {
      if (generation !== channelGeneration || checkedChannel !== service.updateChannel()) return;
      service.report({
        type: "check",
        channel: checkedChannel,
        latestVersion: null,
        updateAvailable: null,
        checkedAt,
        error: message(error),
        ...(checkRequestId ? { checkRequestId } : {}),
      });
    }
  }

  async function waitForIdle(job: HostUpdateJob, signal: AbortSignal): Promise<void> {
    const deadline = job.idleDeadline ? Date.parse(job.idleDeadline) : now();
    while (!signal.aborted && now() < deadline) {
      const impact = await service.impact();
      if (impact && isHostIdle(impact)) return;
      await abortableSleep(Math.min(idlePollMs, Math.max(0, deadline - now())), signal);
    }
  }

  /** Waits for idle when asked, then counts down. False once the job is canceled. */
  async function awaitRestart(
    job: HostUpdateJob,
    target: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const report = (patch: Omit<JobReport, "type" | "jobId">) =>
      service.report({ type: "job", jobId: job.id, ...patch });
    if (job.drain === "when-idle") {
      report({ state: "waiting-for-idle", targetVersion: target });
      await waitForIdle(job, signal);
      if (signal.aborted) return false;
    }
    const restartAt = now() + restartDelayMs;
    report({
      state: "awaiting-restart",
      targetVersion: target,
      restartAt: new Date(restartAt).toISOString(),
    });
    // Nobody sits at a standalone backend: the countdown is the window in
    // which a remote client may still cancel.
    await abortableSleep(Math.max(0, restartAt - now()), signal);
    return !signal.aborted;
  }

  async function runJob(job: HostUpdateJob, signal: AbortSignal): Promise<void> {
    const report = (patch: Omit<JobReport, "type" | "jobId">) =>
      service.report({ type: "job", jobId: job.id, ...patch });
    try {
      if (helper?.available() && (await helper.run(job, signal))) return;
      const config = readServiceConfig(layout);
      if (!config) throw new Error(`${layout.serviceFile} is missing; reinstall the service`);
      const currentAtStart = linkedVersion(layout.current);
      // Also takes a job back that the helper would have given another release.
      report({ state: "downloading", progressPercent: 0, ...(helper ? { helper: false } : {}) });
      const selectedChannel = service.updateChannel();
      const target = job.requestedVersion ?? (await latestVersion(selectedChannel));
      const targetChannel = hostUpdateChannelOfVersion(target);
      if (!targetChannel || !hostUpdateChannelsReceived(selectedChannel).includes(targetChannel)) {
        throw new Error(`${target} is not available on the ${selectedChannel} channel`);
      }
      if (!isNewerVersion(target, options.currentVersion)) {
        report({
          state: "failed",
          error: `No update is available; ${options.currentVersion} is the newest release`,
        });
        return;
      }
      const portable = options.portable ?? portableWorker();
      let runtime: ServiceBun = { bun: config.bun, bunVersion: config.bunVersion };
      const releaseDir = await installRelease(layout, target, {
        bun: config.bun,
        run,
        signal,
        selectBun: async (dir, range) => {
          if (range && !satisfiesBunRange(range, config.bunVersion)) {
            if (portable)
              throw new Error(
                `${target} needs Bun ${range}; the worker image runs ${config.bunVersion}.`,
              );
            runtime = await provisionBun({
              layout,
              releaseDir: dir,
              range,
              run,
              fetchImpl,
              signal,
              host: options.bunHost,
            });
          }
          return runtime.bun;
        },
      });
      if (signal.aborted) return;
      report({ state: "downloading", progressPercent: 60, targetVersion: target });
      const entry = releaseEntry(releaseDir);
      if (
        portable &&
        !(await Bun.file(path.resolve(path.dirname(entry), "../dist/portable-worker-v1")).exists())
      )
        throw new Error("This release lacks portable worker support. Keep the current release.");
      const smoke = await run(runtime.bun, [entry, "--version"], { timeoutMs: 60_000, signal });
      if (!smoke.stdout.includes(target)) throw new Error(`${target} did not run`);
      // Download the new pins now, so the restart only swaps processes.
      await run(runtime.bun, [entry, "toolchain", "install", "--data-dir", options.dataDir], {
        timeoutMs: 20 * 60 * 1000,
        signal,
      });
      if (signal.aborted) return;
      if (!(await awaitRestart(job, target, signal))) return;
      const recorded = report({ state: "restarting" });
      if (recorded.job?.id !== job.id || recorded.job.state !== "restarting") return;
      await withActivationLock(layout, async () => {
        // An operator may have reinstalled the service while this job was
        // preparing or waiting. Its configuration and links win.
        const fresh = readServiceConfig(layout);
        if (
          JSON.stringify(fresh) !== JSON.stringify(config) ||
          linkedVersion(layout.current) !== currentAtStart
        ) {
          throw new Error(
            "The service was reinstalled while this update was preparing; the update was not applied.",
          );
        }
        const switchBun = runtime.bun !== config.bun || runtime.bunVersion !== config.bunVersion;
        // Every version change records what the outgoing release ran with,
        // also when the Bun is reused: a record left by an older install would
        // otherwise hand a later rollback a runtime and arguments that are
        // not this release's. A portable worker's image owns its runtime.
        const rollbackTarget = nextRollbackTarget(layout, config, options.currentVersion, target);
        const next = portable && !switchBun ? undefined : { ...config, ...runtime, rollbackTarget };
        // The marker goes first: once current moves, nothing may fail
        // before this backend exits into the new release.
        await requestRestart(layout);
        try {
          await installLauncher(layout, releaseDir);
          await activateRelease(layout, target, next);
        } catch (error) {
          await withdrawRestart(layout).catch(() => undefined);
          throw error;
        }
      });
      log.info("standalone.restarting", { target });
      options.shutdown();
    } catch (error) {
      if (!signal.aborted) report({ state: "failed", error: message(error) });
    } finally {
      running.delete(job.id);
    }
  }

  /** Stops this backend with the restart marked, so the launcher starts the same release again. */
  function runRestart(job: HostRestartJob, signal: AbortSignal): Promise<void> {
    return runHostRestart({
      job,
      signal,
      isIdle: async () => {
        const impact = await service.impact();
        return impact !== null && isHostIdle(impact);
      },
      report: async (report) => {
        const recorded = service.report(report).restart?.job;
        return recorded?.id === job.id ? recorded.state : null;
      },
      restart: async () => {
        // A reinstall restarts the service itself; wait for it rather than race it.
        await withActivationLock(layout, () => requestRestart(layout));
        log.info("standalone.restarting", { target: options.currentVersion });
        options.shutdown();
      },
      sleep: abortableSleep,
      now,
      delayMs: options.plainRestartDelayMs,
      idlePollMs,
      stuckMs: options.restartStuckMs,
    }).finally(() => running.delete(job.id));
  }

  /** Starts a requested job once, and stops one that was cancelled. */
  function dispatch<J extends { id: string; state: string }>(
    job: J | null | undefined,
    start: (job: J, signal: AbortSignal) => Promise<void>,
  ): void {
    if (!job) return;
    if (job.state === "cancelled") {
      running.get(job.id)?.abort();
      return;
    }
    if (job.state !== "requested" || handledJobs.has(job.id)) return;
    handledJobs.add(job.id);
    const controller = new AbortController();
    running.set(job.id, controller);
    void start(job, controller.signal);
  }

  function reconcile(snapshot: HostMaintenanceSnapshot): void {
    if (channel !== snapshot.updateChannel) {
      channel = snapshot.updateChannel;
      channelGeneration += 1;
    }
    const request = snapshot.checkRequest;
    if (request && request.id !== handledCheckId) {
      handledCheckId = request.id;
      void check(request.id);
    }
    dispatch(snapshot.job, runJob);
    dispatch(snapshot.restart?.job, runRestart);
  }

  return {
    start(): void {
      if (unsubscribe) return;
      if (helper) {
        following = new AbortController();
        helper.resume(service.snapshot().job, following.signal);
        helper.start();
      }
      unsubscribe = service.subscribe(reconcile);
      reconcile(service.snapshot());
      const initial = setTimeout(() => void check(), INITIAL_CHECK_DELAY_MS);
      const interval = setInterval(() => void check(), CHECK_INTERVAL_MS);
      initial.unref?.();
      interval.unref?.();
      timers = [initial, interval];
    },
    stop(): void {
      unsubscribe?.();
      unsubscribe = null;
      for (const timer of timers) clearTimeout(timer);
      timers = [];
      helper?.stop();
      following?.abort();
      for (const controller of running.values()) controller.abort();
    },
    check,
  };
}
