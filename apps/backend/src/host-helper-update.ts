import { isHostVersion, type HostUpdateJob } from "@orkestrator/protocol/host-maintenance";
import { createLogger } from "@orkestrator/protocol/logger";
import { abortableSleep } from "./core/abortable-timing.js";
import type { HelperUpdateOutcome, HostMaintenanceService } from "./core/host-maintenance.js";
import type { HelperStatus, UpdateHelperLink } from "./portable-worker/helper.js";

const log = createLogger("updater");

const POLL_MS = 2_000;
const LOST_CONTACT_MS = 3 * 60 * 1000;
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
  let watch: ReturnType<typeof setInterval> | null = null;

  /** The helper's answer once it is one of `states`. Null when it stopped answering. */
  async function answer(
    id: string,
    states: readonly HelperRequest["state"][],
    signal: AbortSignal,
    isContact: (status: HelperStatus) => boolean,
  ): Promise<HelperRequest | null> {
    let contactAt = now();
    while (!signal.aborted) {
      const status = link.status();
      const request = status?.request?.id === id ? status.request : null;
      if (request && states.includes(request.state)) return request;
      if (status && isContact(status)) contactAt = now();
      if (now() - contactAt > lostContactMs) return null;
      await abortableSleep(pollMs, signal);
    }
    return null;
  }

  async function follow(jobId: string, signal: AbortSignal): Promise<void> {
    const request = await answer(
      jobId,
      ["succeeded", "failed"],
      signal,
      (status) => status.request?.id === jobId,
    );
    if (signal.aborted) return;
    let outcome: HelperUpdateOutcome | null = null;
    if (request?.state === "failed") {
      outcome = { state: "failed", error: request.message ?? "The update helper gave no reason" };
    } else if (request) {
      outcome = {
        state: "succeeded",
        version: request.version ?? service.version,
        ...(request.message ? { note: request.message } : {}),
      };
    }
    link.clear();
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
        link.ask(job.id, false);
        const prepared = await answer(job.id, ["ready", "current", "failed"], signal, () => true);
        if (signal.aborted) return true;
        if (!prepared) throw new Error("The update helper on the Docker host stopped answering");
        if (prepared.state === "failed") {
          throw new Error(prepared.message ?? "The update helper gave no reason");
        }
        const target = prepared.version;
        if (job.requestedVersion !== null && job.requestedVersion !== target) return false;
        if (prepared.state === "current" || !isHostVersion(target)) {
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
        link.ask(job.id, true);
        await follow(job.id, signal);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (delegated) service.settleHelperUpdate(job.id, { state: "failed", error: reason });
        else if (!signal.aborted) report({ state: "failed", error: reason });
      } finally {
        if (!delegated) link.clear();
      }
      return true;
    },

    /** Picks up a job whose restart brought up this backend. */
    resume(job: HostUpdateJob | null, signal: AbortSignal): void {
      if (job?.helper && job.state === "restarting") {
        void follow(job.id, signal).catch((error) => {
          service.settleHelperUpdate(job.id, {
            state: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } else {
        link.clear();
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
