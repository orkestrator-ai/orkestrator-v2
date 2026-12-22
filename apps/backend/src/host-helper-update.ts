import { isHostVersion, type HostUpdateJob } from "@orkestrator/protocol/host-maintenance";
import { createLogger } from "@orkestrator/protocol/logger";
import { abortableSleep } from "./core/abortable-timing.js";
import type { HelperUpdateOutcome, HostMaintenanceService } from "./core/host-maintenance.js";
import type { HelperStatus, UpdateHelperLink } from "./portable-worker/helper.js";

const log = createLogger("updater");

const POLL_MS = 2_000;
const LOST_CONTACT_MS = 3 * 60 * 1000;
/** The helper gives up on one image download after 30 minutes. */
const PREPARE_MS = 60 * 60 * 1000;
/** Longer than the five minutes in which the helper waits for the host's lock. */
const BEGIN_MS = 7 * 60 * 1000;
const PRESENCE_POLL_MS = 10_000;

type HelperRequest = NonNullable<HelperStatus["request"]>;

export interface HelperUpdaterOptions {
  service: HostMaintenanceService;
  link: UpdateHelperLink;
  now: () => number;
  /** Waits for idle when asked and counts down. False when the job was canceled. */
  awaitRestart(job: HostUpdateJob, target: string, signal: AbortSignal): Promise<boolean>;
  pollMs?: number;
  lostContactMs?: number;
  /** How long the helper may take to prepare an update. */
  prepareMs?: number;
  /** How long it may take to begin once the worker may restart. */
  beginMs?: number;
}

/**
 * Updates a portable worker through its optional update helper, which replaces
 * the container, the backend in it and the `ork-worker` command.
 *
 * The helper first prepares: it chooses the release, downloads it and tries
 * its sandbox while this worker keeps running. Then the job waits for idle and
 * counts down here as for any update, and only then may the helper restart the
 * worker. That ends this backend. The next one finds the job still
 * `restarting` and follows the helper's report until it can settle it.
 */
export function createHelperUpdater(options: HelperUpdaterOptions) {
  const { service, link, now } = options;
  const pollMs = options.pollMs ?? POLL_MS;
  const lostContactMs = options.lostContactMs ?? LOST_CONTACT_MS;
  const prepareMs = options.prepareMs ?? PREPARE_MS;
  const beginMs = options.beginMs ?? BEGIN_MS;
  let watch: ReturnType<typeof setInterval> | null = null;

  /**
   * Withdraws a request. The worker's own user can write to the request's
   * directory, so whatever is in the way there must not stop this backend.
   */
  function withdraw(id?: string): void {
    try {
      link.clear(id);
    } catch {
      log.warn("helper-update.withdraw-failed");
    }
  }

  function ask(id: string, restart: boolean): void {
    try {
      link.ask(id, restart);
    } catch {
      throw new Error(
        "The request for the update helper could not be written. Restart the worker and try again.",
      );
    }
  }

  /** What the helper says about this job, or null. */
  function reported(id: string): HelperRequest | null {
    const request = link.status()?.request;
    return request?.id === id ? request : null;
  }

  /** Waits until the helper has prepared the update, or could not. */
  async function prepared(id: string, signal: AbortSignal): Promise<HelperRequest | null> {
    const startedAt = now();
    let contactAt = startedAt;
    while (!signal.aborted) {
      const request = reported(id);
      if (request && ["ready", "current", "failed"].includes(request.state)) return request;
      if (link.status()) contactAt = now();
      if (now() - contactAt > lostContactMs) {
        throw new Error("The update helper on the Docker host stopped answering");
      }
      // It also reports while a download hangs, so its presence is no progress.
      if (now() - startedAt > prepareMs) {
        throw new Error(
          `The update helper did not finish preparing the update within ${Math.round(prepareMs / 60_000)} minutes`,
        );
      }
      await abortableSleep(pollMs, signal);
    }
    return null;
  }

  /**
   * Follows a job whose restart was allowed until its outcome is known. Null
   * when the helper went silent. While it still says `ready` it has not begun,
   * and it never will if the go-ahead was lost with the runtime directory, so
   * that state is bounded on its own.
   */
  async function outcomeOf(
    id: string,
    beginWithinMs: number,
    signal: AbortSignal,
  ): Promise<HelperUpdateOutcome | null> {
    const startedAt = now();
    let contactAt = startedAt;
    let begun = false;
    while (!signal.aborted) {
      const request = reported(id);
      if (request?.state === "failed") {
        return { state: "failed", error: request.message ?? "The update helper gave no reason" };
      }
      if (request?.state === "succeeded") {
        // The backend that reads this is the one that runs now. It can be
        // newer than the image, which never downgrades it.
        const { containerVersion } = link.reading();
        return {
          state: "succeeded",
          version: service.version,
          ...(containerVersion ? { containerVersion } : {}),
          ...(request.message ? { note: request.message } : {}),
        };
      }
      if (request) {
        contactAt = now();
        begun ||= request.state !== "ready";
        if (!begun && now() - startedAt > beginWithinMs) {
          return {
            state: "failed",
            error:
              "The update helper did not begin the update, so nothing was replaced. Try again.",
          };
        }
      }
      if (now() - contactAt > lostContactMs) return null;
      await abortableSleep(pollMs, signal);
    }
    return null;
  }

  async function follow(jobId: string, beginWithinMs: number, signal: AbortSignal): Promise<void> {
    const outcome = await outcomeOf(jobId, beginWithinMs, signal);
    if (signal.aborted) return;
    withdraw(jobId);
    service.settleHelperUpdate(jobId, outcome);
    log.info("helper-update.settled", { outcome: outcome?.state ?? "no-answer" });
  }

  return {
    available: () => link.status() !== null,

    /**
     * Runs the job through the helper. False when the job names a release that
     * the helper would not install, which only the backend's own updater can.
     */
    async run(job: HostUpdateJob, signal: AbortSignal): Promise<boolean> {
      const report = (patch: {
        state: "downloading" | "restarting" | "failed";
        progressPercent?: number;
        targetVersion?: string;
        error?: string;
      }) => service.report({ type: "job", jobId: job.id, helper: true, ...patch });
      let delegated = false;
      try {
        report({ state: "downloading", progressPercent: 0 });
        ask(job.id, false);
        const answer = await prepared(job.id, signal);
        if (signal.aborted || !answer) return true;
        if (answer.state === "failed") {
          throw new Error(answer.message ?? "The update helper gave no reason");
        }
        const target = answer.version;
        if (job.requestedVersion !== null && job.requestedVersion !== target) return false;
        if (answer.state === "current" || !isHostVersion(target)) {
          throw new Error(
            `No worker update is available; ${target ?? service.version} is the newest release for this channel`,
          );
        }
        report({ state: "downloading", progressPercent: 60, targetVersion: target });
        if (!(await options.awaitRestart(job, target, signal))) return true;
        const recorded = report({ state: "restarting" });
        if (recorded.job?.id !== job.id || recorded.job.state !== "restarting") return true;
        // From here on only the helper's report, or its silence, ends the job.
        delegated = true;
        ask(job.id, true);
        await follow(job.id, beginMs, signal);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (delegated) {
          withdraw(job.id);
          service.settleHelperUpdate(job.id, { state: "failed", error: reason });
        } else if (!signal.aborted) report({ state: "failed", error: reason });
      } finally {
        // Only its own: after a cancel the next job can have asked already.
        if (!delegated) withdraw(job.id);
      }
      return true;
    },

    /** Picks up a job whose restart brought up this backend. */
    resume(job: HostUpdateJob | null, signal: AbortSignal): void {
      // An update that has begun no longer reads the request. One that has not
      // must not restart a worker that has just come back.
      withdraw();
      if (job?.helper && job.state === "restarting") {
        void follow(job.id, lostContactMs, signal).catch((error) => {
          service.settleHelperUpdate(job.id, {
            state: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    },

    /** Tells clients when the helper is turned on or off. */
    start(): void {
      if (watch) return;
      let seen = service.snapshot().worker?.helper;
      watch = setInterval(() => {
        const present = link.status() !== null;
        if (present === seen) return;
        seen = present;
        service.announce();
      }, PRESENCE_POLL_MS);
      watch.unref?.();
    },

    stop(): void {
      if (watch) clearInterval(watch);
      watch = null;
    },
  };
}
