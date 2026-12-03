/**
 * OpenCode 2.x background work (sub-agents and shells), as the rest of the
 * backend sees background work (OpenCode 2.3.0, anomalyco/opencode#63382;
 * 2.3.1, anomalyco/opencode#63699).
 *
 * Since 2.3.0 every `subagent` call returns at once with the child's session
 * id, the parent's run settles while the child works, and each time the child
 * goes idle a `<subagent>` report (`<background-result kind="subagent">`
 * since 2.4.0; a `synthetic` row, `metadata.source:
 * "subagent"`) is admitted to the parent's inbox and the parent is woken into
 * a run of its own, with no prompt from Orkestrator (probed on 2.3.0). Since
 * 2.3.1 a shell command still running when its timeout expires (120 s unless
 * the call names another) moves to the background instead of being killed,
 * in every build: the call returns `metadata.status: "running"`, the run
 * settles, and when the command ends a `<shell>` report (`<background-result
 * kind="shell">` since 2.4.0; `metadata.source:
 * "shell"`, with its `jobID`) wakes the session the same way. A command run
 * with `background: true` (2.3.0 too) behaves the same. That is the shape of a
 * Claude turn that released to background work, so it is reported the same
 * way:
 *
 * - **Activity** (`activityBatch`): a session whose own run settled but whose
 *   descendant still runs, or that (or whose descendant) owns a background
 *   shell, reads `working`, as a Claude session with a live background task
 *   does; its composer stays free, because its `status` is its own run's.
 * - **Workflows** (`observeSession`, `settleTurn`, `structured`): an idle
 *   session with {@link OpenCode2BackgroundWork.live} work reports
 *   `backgroundWorkLive`, keeps its turn's grant and has no result yet, so a
 *   pipeline or review waits for the run the report wakes (whose rows belong
 *   to the same request, `openCode2RequestRun`).
 * - **Stop** ({@link OpenCode2BackgroundWork.stop}): 2.3.0 no longer cancels a
 *   parent's children when the parent is interrupted, and a child's cancelled
 *   report wakes its parent; 2.3.1 leaves a session's background shells
 *   running across an interrupt, and their reports wake it too. A stop
 *   interrupts the running descendants, terminates the session's (and its
 *   descendants') background shells, and then interrupts any run their
 *   reports wake, so Stop ends the work as it did on 2.2.6 (where a timed-out
 *   command was killed, and stopping a run killed its command) and as stopping
 *   a Claude session ends its background agents.
 * - **Cards**: the transcript folds each sub-agent report onto the call that
 *   launched it, and shows a shell report as a status row with the command's
 *   output (`transcript.ts`). Both are history rows, so a tab that was not
 *   mounted when the work finished reads them on return or reload.
 *
 * - **Every job kind** (2.4.x): sub-agent, image, video and Code Mode jobs
 *   count as background work beside shells. Activity and workflow reads take
 *   the jobs from `experimental.job.updated` events (`jobs.ts`) while the
 *   stream keeps them current; a stop reads them fresh and cancels each
 *   running one (shells by `DELETE /api/shell/{id}`, the rest by
 *   `POST /api/experimental/job/{id}/cancel`).
 *
 * Only stable routes are read, plus experimental ones held to the exact
 * pin: the running sessions, each session's parent (immutable, so
 * remembered), a parent's children, its inbox, the background job list
 * (`GET /api/experimental/job`) and its events, and the job cancel route.
 */
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { runtimeTimeoutTimers, type TimeoutTimers } from "@orkestrator/protocol/timers";
import { asRecord } from "../agent-provider-runtime.js";
import { OpenCode2RequestError, type OpenCode2Client } from "./client.js";
import {
  OPENCODE2_JOB_REPORT_GRACE_MS,
  OpenCode2JobTracker,
  type OpenCode2BackgroundTask,
  openCode2BackgroundTask,
  openCode2JobCancelledByRoute,
  openCode2JobPending,
} from "./jobs.js";
import { openCode2BackgroundReport, openCode2ShellReportMetadata } from "./transcript.js";
import type { OpenCode2BackgroundJob, OpenCode2Session } from "./types.js";

const log = createLogger("native-agent.opencode2");

/** Sessions whose parent is remembered (a parent never changes). */
const MAX_REMEMBERED_PARENTS = 2_048;
/** Running sessions looked up per read when their parent is not yet known. */
const MAX_PARENT_LOOKUPS = 32;
/** Deepest chain of sub-agents followed (2.x's default `subagent_depth` is 1). */
const MAX_DEPTH = 8;
/** Descendants a stop interrupts. */
const MAX_STOPPED_DESCENDANTS = 64;
/** Background jobs (shells included) a stop terminates or cancels. */
const MAX_STOPPED_JOBS = 64;
/**
 * A child created this recently that has not started yet is about to: it is
 * admitted before it drains (2.3.0 `subagent.ts`).
 */
export const OPENCODE2_CHILD_START_GRACE_MS = 15_000;
/**
 * A child that settled this recently may have a report on its way to the
 * parent's inbox: it is admitted right after the child releases.
 */
export const OPENCODE2_CHILD_REPORT_GRACE_MS = 3_000;
/** A settled background job's report grace (`OPENCODE2_JOB_REPORT_GRACE_MS`, `jobs.ts`). */
export const OPENCODE2_SHELL_REPORT_GRACE_MS = OPENCODE2_JOB_REPORT_GRACE_MS;
/** How long a stop keeps interrupting runs that its children's reports wake. */
export const OPENCODE2_STOP_SETTLE_MS = 3_000;
const STOP_POLL_MS = 100;
const STOP_DELETE_CONCURRENCY = 4;
/** Allows the final reconciliation read after the report polling window. */
export const OPENCODE2_STOP_CLEANUP_MS = OPENCODE2_STOP_SETTLE_MS + 1_000;

export interface OpenCode2BackgroundWorkDependencies {
  /** The server's running sessions; `fresh` skips any cache. */
  running(fresh: boolean): Promise<ReadonlySet<string>>;
  now(): number;
  monotonicNow?(): number;
  sleep?(ms: number): Promise<void>;
  timers?: TimeoutTimers;
  /**
   * The stop's settle window ({@link OPENCODE2_STOP_SETTLE_MS} by default).
   * Tests whose assertions do not depend on the window's length shorten it so
   * each stop does not wait out three real seconds.
   */
  stopSettleMs?: number;
  /**
   * The server's background jobs as the event stream keeps them
   * (`jobs.ts`). Without one every read lists the jobs from the server.
   */
  jobs?: OpenCode2JobTracker;
}

export class OpenCode2BackgroundWork {
  /** Session id → its parent's id, `null` for a root session. */
  private readonly parents = new Map<string, string | null>();
  private readonly stops = new Set<AbortController>();

  dispose(): void {
    for (const stop of this.stops) stop.abort();
    this.stops.clear();
    this.parents.clear();
  }

  private readonly jobs: OpenCode2JobTracker;

  constructor(
    private readonly client: OpenCode2Client,
    private readonly deps: OpenCode2BackgroundWorkDependencies,
  ) {
    this.jobs =
      deps.jobs ?? new OpenCode2JobTracker(client, { live: () => false, now: () => deps.now() });
  }

  /**
   * Which of `sessionIds` own a running session other than themselves (a
   * running descendant), from one read of the running sessions. A parent
   * that cannot be read leaves that running session unowned.
   */
  async owners(sessionIds: readonly string[], running: ReadonlySet<string>): Promise<Set<string>> {
    const wanted = new Set(sessionIds);
    const owners = new Set<string>();
    if (running.size === 0 || wanted.size === 0) return owners;
    let lookups = 0;
    for (const id of running) {
      let current: string | null | undefined = id;
      for (let depth = 0; current && depth < MAX_DEPTH; depth += 1) {
        let parent = this.parents.get(current);
        if (parent === undefined) {
          if (lookups >= MAX_PARENT_LOOKUPS) break;
          lookups += 1;
          parent = await this.parentOf(current);
          if (parent === undefined) break;
        }
        if (parent && parent !== id && wanted.has(parent)) owners.add(parent);
        current = parent;
      }
    }
    return owners;
  }

  /**
   * The sessions that own a background job (a shell, a sub-agent, an image
   * or video, a Code Mode script) whose report is still owed: from the job
   * events while the stream keeps them current, otherwise one read of the
   * server's jobs. A session listed here is still working even though its own
   * run settled; with {@link owners}, so is every ancestor of one. Rejects
   * when the jobs cannot be read.
   */
  async jobOwners(): Promise<Set<string>> {
    const jobs = await this.jobs.list();
    const now = this.deps.now();
    return new Set(jobs.filter((job) => openCode2JobPending(job, now)).map((job) => job.sessionID));
  }

  /**
   * The background jobs of `sessionId` and its descendants as task
   * summaries (`OpenCode2BackgroundTask`), from the job events while they are
   * current. Rejects when the jobs cannot be read.
   */
  async tasks(sessionId: string): Promise<OpenCode2BackgroundTask[]> {
    const jobs = await this.jobs.all();
    const tasks: OpenCode2BackgroundTask[] = [];
    for (const job of jobs) {
      if (await this.ownedBy(job.sessionID, sessionId)) tasks.push(openCode2BackgroundTask(job));
    }
    return tasks;
  }

  /**
   * Stop one background task of `sessionId` or a descendant (the
   * `stop_native_agent_background_task` command): a shell through
   * `DELETE /api/shell/{id}`, any other job through the job cancel route. The
   * job is looked up fresh, so a task the server no longer lists is refused,
   * and a settled one is left alone. Its settling, and the report that wakes
   * the session, reach activity through the job events.
   */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const jobs = await this.client.listBackgroundJobs({ sessionId, descendants: true });
    const job = jobs.find((entry) => entry.id === taskId);
    if (!job) throw new Error("OpenCode has no such background task in this session");
    if (job.status !== "running") return;
    if (job.kind === "shell") await this.client.removeShell(job.shellID);
    else await this.client.cancelJob(job.id);
  }

  /**
   * Whether `sessionId` has background work that will report to it: a
   * running descendant, a background shell of its own or of a descendant, a
   * report waiting in its inbox, a child admitted but not yet started, or a
   * child or shell that settled so recently its report may still be on its
   * way. An unreadable state stays pending until a read proves completion.
   */
  async live(
    sessionId: string,
    scope?: { shellIds: ReadonlySet<string>; superseded: boolean },
  ): Promise<boolean> {
    try {
      const shellIds = scope?.shellIds;
      // A job leaves the list only after admission to the inbox. Read in
      // delivery order so a report cannot pass between parallel snapshots.
      const jobs = await this.subtreeJobs(sessionId);
      const now = this.deps.now();
      if (
        jobs.some(
          (job) =>
            openCode2JobPending(job, now) &&
            // A shell of this session counts for the run that launched it only.
            (job.kind !== "shell" ||
              !shellIds ||
              job.sessionID !== sessionId ||
              shellIds.has(job.shellID)),
        )
      )
        return true;
      const children = await this.client.listChildSessions(sessionId);
      const inbox = await this.client.listInbox(sessionId);
      if (
        inbox.some((item) => {
          const row = { ...item.payload, type: item.type };
          const shell = openCode2ShellReportMetadata(row);
          if (shell && shellIds)
            return typeof shell.shellID === "string" && shellIds.has(shell.shellID);
          return openCode2BackgroundReport(row);
        })
      )
        return true;
      const running = await this.deps.running(true);
      return (
        (!scope?.superseded && running.has(sessionId)) ||
        (await this.owners([sessionId], running)).has(sessionId) ||
        children.some((child) => pendingChild(child, now))
      );
    } catch (error) {
      if (!(error instanceof OpenCode2RequestError && error.status === 404)) {
        log.debug("background.unreadable", { error: formatLogError(error, { message: false }) });
      }
      return true;
    }
  }

  /**
   * Interrupt the parent, repeatedly discover and end descendant work, and
   * drain runs woken by reports. True only with a quiet final snapshot.
   * Dispatch and grant settlement hold the same session lock as this phase.
   */
  async stop(
    sessionId: string,
    interruptParent?: (signal: AbortSignal) => Promise<void>,
  ): Promise<boolean> {
    const controller = new AbortController();
    this.stops.add(controller);
    const signal = controller.signal;
    const monotonicNow = this.deps.monotonicNow ?? (() => performance.now());
    const settleMs = this.deps.stopSettleMs ?? OPENCODE2_STOP_SETTLE_MS;
    const timers = this.deps.timers ?? runtimeTimeoutTimers;
    const cleanupMs = settleMs + (OPENCODE2_STOP_CLEANUP_MS - OPENCODE2_STOP_SETTLE_MS);
    let timeout = timers.setTimeout(() => controller.abort(), cleanupMs);
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const inputHead = async () => {
      const page = await this.client.listMessages(sessionId, { limit: 199, order: "desc", signal });
      return page.messages.find(
        (row) =>
          row.type === "user" || (row.type === "synthetic" && !openCode2BackgroundReport(row)),
      )?.id;
    };
    try {
      const initialInput = await inputHead();
      const ownsStop = async () =>
        !signal.aborted && (await inputHead()) === initialInput && !signal.aborted;
      await interruptParent?.(signal);
      if (signal.aborted) return false;
      // Bound parent preparation and cleanup separately. A slow parent can
      // consume neither the report polling window nor the final read allowance.
      timers.clearTimeout(timeout);
      timeout = timers.setTimeout(() => controller.abort(), cleanupMs);
      const settleUntil = monotonicNow() + settleMs;
      const attempted = new Set<string>();
      const lastPoll = Math.ceil(settleMs / STOP_POLL_MS);
      let pollCost = 0;
      for (let poll = 0; poll <= lastPoll; poll += 1) {
        const pollStarted = monotonicNow();
        if (pollStarted >= settleUntil || pollStarted + pollCost > settleUntil) break;
        const descendants = await this.descendants(sessionId, signal);
        const jobs = await this.stopJobs(sessionId, signal);
        const running = await this.client.activeSessions(signal);
        const sessions = [...descendants, sessionId];
        const active = sessions.filter((id) => running.has(id));

        for (const id of active) {
          if (!(await ownsStop())) return false;
          await this.client.interrupt(id, { resume: false, signal });
        }
        if (jobs) {
          const owned = new Set(sessions);
          await this.stopBackgroundJobs(
            jobs.filter((job) => owned.has(job.sessionID)),
            attempted,
            ownsStop,
            signal,
          );
        }

        // Keep polling even after an empty scan, but budget for another poll
        // before sleeping so slow reads leave time for reconciliation.
        const now = monotonicNow();
        pollCost = now - pollStarted;
        const sleepBudget = settleUntil - now - pollCost;
        if (poll === lastPoll || sleepBudget <= 0) break;
        await sleep(Math.min(STOP_POLL_MS, sleepBudget));
      }
      // An interrupt or shell removal in the last poll can change its snapshot.
      if (!(await ownsStop())) return false;
      const descendants = await this.descendants(sessionId, signal);
      const sessions = [sessionId, ...descendants];
      const jobs = await this.stopJobs(sessionId, signal);
      if (!jobs || jobs.some((job) => openCode2JobPending(job, this.deps.now()))) return false;
      for (const id of sessions) {
        const inbox = await this.client.listInbox(id, signal);
        if (inbox.some((item) => openCode2BackgroundReport({ ...item.payload, type: item.type })))
          return false;
      }
      const running = await this.client.activeSessions(signal);
      return sessions.every((id) => !running.has(id)) && (await ownsStop());
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally {
      timers.clearTimeout(timeout);
      this.stops.delete(controller);
    }
  }

  /**
   * A stop confirms quiescence, so it reads the session's jobs from the
   * server every poll rather than trusting the ephemeral job events.
   */
  private async stopJobs(sessionId: string, signal: AbortSignal) {
    try {
      return await this.client.listBackgroundJobs({ sessionId, descendants: true }, signal);
    } catch (error) {
      if (!signal.aborted) {
        log.warn("background.unreadable", {
          error: formatLogError(error, { message: false }),
        });
      }
      return undefined;
    }
  }

  /**
   * Stop each running job once: a shell through `DELETE /api/shell/{id}`,
   * anything else (a sub-agent, an image, a video, a Code Mode script)
   * through `POST /api/experimental/job/{id}/cancel`.
   *
   * Shells keep `DELETE`: it is what 2.3.1 qualified, it stops the command
   * whether or not its job is listed yet, and the job cancel route ends in
   * the same `shell.stop(id, "killed")`. The difference is only the report
   * (`error` with `Shell.NotFoundError` against `cancelled`) and that `DELETE`
   * also drops the retained output, which a stopped command no longer needs.
   */
  private async stopBackgroundJobs(
    jobs: OpenCode2BackgroundJob[],
    attempted: Set<string>,
    ownsStop: () => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<void> {
    const key = (job: OpenCode2BackgroundJob) =>
      job.kind === "shell" ? `shell:${job.shellID}` : `job:${job.id}`;
    const running = jobs
      .filter((job) => job.status === "running" && !attempted.has(key(job)))
      .slice(0, Math.max(0, MAX_STOPPED_JOBS - attempted.size));
    for (let index = 0; index < running.length; index += STOP_DELETE_CONCURRENCY) {
      if (!(await ownsStop())) return;
      await Promise.all(
        running.slice(index, index + STOP_DELETE_CONCURRENCY).map(async (job) => {
          signal.throwIfAborted();
          const id = key(job);
          if (attempted.has(id)) return;
          attempted.add(id);
          try {
            if (job.kind === "shell") await this.client.removeShell(job.shellID, signal);
            else if (openCode2JobCancelledByRoute(job)) await this.client.cancelJob(job.id, signal);
          } catch (error) {
            if (!signal.aborted) {
              log.warn("background.stop-failed", {
                error: formatLogError(error, { message: false }),
              });
            }
          }
        }),
      );
    }
  }

  /**
   * The jobs of `sessionId` and its descendants: filtered from the tracker
   * while the job events keep it current, otherwise the server's own
   * `descendants` read.
   */
  private async subtreeJobs(sessionId: string): Promise<OpenCode2BackgroundJob[]> {
    if (!this.jobs.current) {
      return this.client.listBackgroundJobs({ sessionId, descendants: true });
    }
    const owned: OpenCode2BackgroundJob[] = [];
    for (const job of await this.jobs.list()) {
      if (await this.ownedBy(job.sessionID, sessionId)) owned.push(job);
    }
    return owned;
  }

  /** Whether `sessionId` is `ancestorId` or one of its descendants (parents are remembered). */
  private async ownedBy(sessionId: string, ancestorId: string): Promise<boolean> {
    let current: string | null | undefined = sessionId;
    for (let depth = 0; current && depth <= MAX_DEPTH; depth += 1) {
      if (current === ancestorId) return true;
      let parent = this.parents.get(current);
      if (parent === undefined) parent = await this.parentOf(current);
      current = parent;
    }
    return false;
  }

  /** The session's descendants, breadth first and bounded. */
  private async descendants(sessionId: string, signal: AbortSignal): Promise<string[]> {
    const found: string[] = [];
    let level = [sessionId];
    for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth += 1) {
      const next: string[] = [];
      for (const parent of level) {
        const children = await this.client.listChildSessions(parent, signal);
        for (const child of children) {
          this.remember(child.id, parent);
          if (found.length >= MAX_STOPPED_DESCENDANTS) return found;
          found.push(child.id);
          next.push(child.id);
        }
      }
      level = next;
    }
    return found;
  }

  private async parentOf(sessionId: string): Promise<string | null | undefined> {
    try {
      const session = await this.client.getSession(sessionId);
      const parent = typeof session.parentID === "string" ? session.parentID : null;
      this.remember(sessionId, parent);
      return parent;
    } catch (error) {
      if (error instanceof OpenCode2RequestError && error.status === 404) {
        this.remember(sessionId, null);
        return null;
      }
      throw error;
    }
  }

  private remember(sessionId: string, parent: string | null): void {
    this.parents.delete(sessionId);
    this.parents.set(sessionId, parent);
    while (this.parents.size > MAX_REMEMBERED_PARENTS) {
      this.parents.delete(this.parents.keys().next().value!);
    }
  }
}

/** A child about to start, or one whose report may not have reached its parent yet. */
function pendingChild(child: OpenCode2Session, now: number): boolean {
  const time = asRecord(child.time);
  const created = typeof time?.created === "number" ? time.created : undefined;
  const busy = typeof time?.busy === "number" ? time.busy : undefined;
  const idle = typeof time?.idle === "number" ? time.idle : undefined;
  if (busy === undefined) {
    return created !== undefined && now - created < OPENCODE2_CHILD_START_GRACE_MS;
  }
  return idle !== undefined && idle >= busy && now - idle < OPENCODE2_CHILD_REPORT_GRACE_MS;
}
