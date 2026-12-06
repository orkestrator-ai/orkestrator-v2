/**
 * OpenCode 2.x background jobs (`Job.Info`, 2.4.4): shells, sub-agents,
 * generated images and videos, and Code Mode scripts that moved to the
 * background.
 *
 * Since 2.4.0 the server publishes `experimental.job.updated` (`{ info:
 * Job.Info }`) when a job starts, moves to the background or ends, so the
 * provider follows jobs from its event stream ({@link OpenCode2JobTracker})
 * instead of reading `GET /api/experimental/job` for every activity batch and
 * workflow observation. The event is ephemeral (no durable sequence), so a
 * missed one cannot be detected by itself: the tracker reconciles with one
 * read of the whole list whenever the stream (re)connects or reports a
 * desync (and stops serving reads until that read lands), and re-reads in
 * the background after a durable sequence gap (`provider.ts`); it serves
 * reads from events only while the stream is connected and nothing has
 * invalidated it since. Without a stream every read
 * goes to the server, as it did before 2.4.0.
 *
 * The list also has no event for the moment a settled job's report is
 * admitted and the job leaves it; a settled job counts as pending for
 * {@link OPENCODE2_JOB_REPORT_GRACE_MS} (`background-subagents.ts`) either
 * way, and the tracker forgets it once that and a margin have passed.
 *
 * The route and the event are experimental upstream (no compatibility
 * promise) and are held to the exact pin.
 */
import type {
  NativeAgentBackgroundTaskKind,
  NativeAgentBackgroundTaskSummary,
} from "@orkestrator/protocol/native-agent";
import { asRecord } from "../agent-provider-runtime.js";
import type { OpenCode2Client } from "./client.js";
import type { OpenCode2Event } from "./events.js";
import {
  OPENCODE2_BACKGROUND_JOB_KINDS,
  type OpenCode2BackgroundJob,
  type OpenCode2BackgroundJobKind,
  type OpenCode2BackgroundJobStatus,
  type OpenCode2Message,
} from "./types.js";

/** The ephemeral event 2.4.0 publishes when a job starts, moves to the background or ends. */
export const OPENCODE2_JOB_UPDATED_EVENT = "experimental.job.updated";
/**
 * A job that settled this recently may have its report on its way: the job
 * is listed until its report is admitted, right after it settles (2.3.1
 * `tool/plugin/shell.ts` `notify`, 2.4.4 `subagent-completion.ts`). A settled
 * job still listed after this is not waited on.
 */
export const OPENCODE2_JOB_REPORT_GRACE_MS = 3_000;
/**
 * A settled job the tracker has not seen again for this long is forgotten, so
 * its task card stays in the snapshot for a user who comes back a while later.
 */
const SETTLED_JOB_RETENTION_MS = 10 * 60_000;
/** Jobs the tracker holds; the oldest settled ones go first. */
const MAX_TRACKED_JOBS = 512;
const JOB_REPORT_READ_CONCURRENCY = 8;
const JOB_REPORT_PAGE_SIZE = 100;
const JOB_REPORT_SOURCES: Record<OpenCode2BackgroundJobKind, string> = {
  shell: "shell",
  subagent: "subagent",
  image: "generate_image",
  video: "generate_video",
  codemode: "codemode",
};
const SHELL_ID = /^[a-zA-Z0-9_-]+$/;

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * One `Job.Info`, or `null` for an entry of a kind this pin does not know
 * (skipped, never guessed at), or `undefined` for a malformed one.
 */
export function parseOpenCode2BackgroundJob(
  raw: unknown,
): OpenCode2BackgroundJob | null | undefined {
  const job = asRecord(raw);
  const time = asRecord(job?.time);
  const status = job?.status;
  if (
    !job ||
    !text(job.id) ||
    !text(job.kind) ||
    !text(job.sessionID) ||
    (status !== "running" &&
      status !== "completed" &&
      status !== "error" &&
      status !== "cancelled") ||
    !finite(time?.started) ||
    (time.completed !== undefined && !finite(time.completed)) ||
    (status !== "running" && time.completed === undefined) ||
    (job.title !== undefined && typeof job.title !== "string")
  ) {
    return undefined;
  }
  if (!(OPENCODE2_BACKGROUND_JOB_KINDS as readonly string[]).includes(job.kind)) return null;
  const base = {
    id: job.id,
    sessionID: job.sessionID,
    status: status as OpenCode2BackgroundJobStatus,
    ...(typeof job.title === "string" ? { title: job.title } : {}),
    time: {
      started: time.started,
      ...(finite(time.completed) ? { completed: time.completed } : {}),
    },
  };
  switch (job.kind as OpenCode2BackgroundJobKind) {
    case "shell":
      if (!text(job.shellID) || !SHELL_ID.test(job.shellID) || typeof job.command !== "string")
        return undefined;
      return { ...base, kind: "shell", shellID: job.shellID, command: job.command };
    case "subagent":
      if (
        !text(job.childSessionID) ||
        typeof job.agent !== "string" ||
        typeof job.description !== "string"
      )
        return undefined;
      return {
        ...base,
        kind: "subagent",
        childSessionID: job.childSessionID,
        agent: job.agent,
        description: job.description,
      };
    case "image":
      if (typeof job.path !== "string" || typeof job.model !== "string") return undefined;
      return { ...base, kind: "image", path: job.path, model: job.model };
    case "video":
      if (typeof job.path !== "string") return undefined;
      return { ...base, kind: "video", path: job.path };
    case "codemode":
      return { ...base, kind: "codemode" };
  }
}

/** The job an `experimental.job.updated` event carries; undefined for any other event or a malformed one. */
export function openCode2JobFromEvent(event: OpenCode2Event): OpenCode2BackgroundJob | undefined {
  if (event.type !== OPENCODE2_JOB_UPDATED_EVENT) return undefined;
  return parseOpenCode2BackgroundJob(asRecord(event.data)?.info) ?? undefined;
}

/** Running, or settled so recently its report may still be on its way to its session. */
export function openCode2JobPending(job: OpenCode2BackgroundJob, now: number): boolean {
  if (job.status === "running") return true;
  const completed = job.time.completed;
  return completed !== undefined && now - completed < OPENCODE2_JOB_REPORT_GRACE_MS;
}

/**
 * Whether Orkestrator stops the job through `POST /api/experimental/job/{id}/cancel`.
 * A shell is stopped through `DELETE /api/shell/{id}` instead
 * (`background-subagents.ts` explains why).
 */
export function openCode2JobCancelledByRoute(job: OpenCode2BackgroundJob): boolean {
  return job.kind !== "shell";
}

// ── summaries ────────────────────────────────────────────────────────────────

/**
 * One background job as the session's background task snapshot carries it
 * (`NativeAgentBackgroundTaskSummary`; docs/architecture/agent-engines.md,
 * "Provider-neutral turn shapes"): images and videos are `media`, a settled
 * task's wall time is `durationMs` (`time.completed - time.started`), and
 * `cancellable` is true while it runs, since Orkestrator stops every running
 * kind (`OpenCode2BackgroundWork.stopTask`). No `toolUseId`: OpenCode's
 * transcript already folds a sub-agent's or a job's report into its own rows.
 */
export type OpenCode2BackgroundTask = NativeAgentBackgroundTaskSummary;

const TASK_KINDS: Record<OpenCode2BackgroundJobKind, NativeAgentBackgroundTaskKind> = {
  shell: "shell",
  subagent: "agent",
  image: "media",
  video: "media",
  codemode: "other",
};

const TASK_STATUS: Record<
  OpenCode2BackgroundJob["status"],
  NativeAgentBackgroundTaskSummary["status"]
> = {
  running: "running",
  completed: "completed",
  error: "failed",
  cancelled: "killed",
};

function iso(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function jobDescription(job: OpenCode2BackgroundJob): string | undefined {
  if (job.title) return job.title;
  switch (job.kind) {
    case "shell":
      return job.command || undefined;
    case "subagent":
      return job.description || undefined;
    case "image":
    case "video":
      return job.path || undefined;
    case "codemode":
      return "Code Mode script";
  }
}

export function openCode2BackgroundTask(job: OpenCode2BackgroundJob): OpenCode2BackgroundTask {
  const completed = job.time.completed;
  const settledAt =
    job.status !== "running" && completed !== undefined ? iso(completed) : undefined;
  const startedAt = iso(job.time.started);
  const description = jobDescription(job);
  return {
    id: job.id,
    kind: TASK_KINDS[job.kind],
    status: TASK_STATUS[job.status],
    ...(description ? { description } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(settledAt ? { settledAt } : {}),
    ...(settledAt && completed !== undefined && completed >= job.time.started
      ? { durationMs: Math.round(completed - job.time.started) }
      : {}),
    cancellable: job.status === "running",
  };
}

// ── the tracker ─────────────────────────────────────────────────────────────

interface Tracked {
  job: OpenCode2BackgroundJob;
  /**
   * A settled job a later read no longer listed: its report was admitted.
   * Kept for its summary until it is forgotten, never pending.
   */
  consumed?: boolean;
  /** The event epoch of the last update an event made; 0 for one a read made. */
  epoch: number;
  /** When the tracker last saw it, by the provider's clock. */
  seen: number;
}

export interface OpenCode2JobTrackerDependencies {
  /** Whether the event stream is connected now, so events keep the tracker current. */
  live(): boolean;
  now(): number;
}

/**
 * The server's background jobs, kept from `experimental.job.updated` events
 * and reconciled with `GET /api/experimental/job`. See the module comment.
 */
export class OpenCode2JobTracker {
  private readonly jobs = new Map<string, Tracked>();
  /** Ends of jobs the tracker did not hold, seen while a reconciling read was in flight. */
  private readonly unmatchedEnds = new Map<string, Tracked>();
  /** Bumped by every event, so a reconcile keeps what arrived while it read. */
  private epoch = 0;
  private reconciliationVersion = 0;
  /** Bumped by every invalidation, so a reconcile that straddles one does not count. */
  private generation = 0;
  private synced = false;
  private reconciling: Promise<void> | undefined;
  /** Reads of the whole list, and job events applied (diagnostics and tests). */
  reconciles = 0;
  events = 0;

  constructor(
    private readonly client: Pick<OpenCode2Client, "listBackgroundJobs"> &
      Partial<Pick<OpenCode2Client, "listMessages">>,
    private readonly deps: OpenCode2JobTrackerDependencies,
  ) {}

  /**
   * Apply an event; returns the job it carried, if any. 2.4.4 publishes a
   * job's start only once it is in the background (at start, or when it
   * moves there), but its end for every job, a foreground shell's included
   * (`job.ts` `start`, `background`, `settle`). An end for a job the tracker
   * never saw running is therefore foreground work and is not kept; a
   * background job whose start was missed came back with the reconciling
   * read that a reconnect or desync triggers.
   */
  observe(event: OpenCode2Event): OpenCode2BackgroundJob | undefined {
    const job = openCode2JobFromEvent(event);
    if (!job) return undefined;
    this.events += 1;
    if (job.status !== "running" && !this.jobs.has(job.id)) {
      // A reconciling read in flight may still bring its start back.
      if (this.reconciling) {
        this.epoch += 1;
        this.unmatchedEnds.set(job.id, { job, epoch: this.epoch, seen: this.deps.now() });
        if (this.unmatchedEnds.size > MAX_TRACKED_JOBS) {
          this.unmatchedEnds.delete(this.unmatchedEnds.keys().next().value!);
        }
      }
      return job;
    }
    this.epoch += 1;
    this.jobs.delete(job.id);
    this.jobs.set(job.id, { job, epoch: this.epoch, seen: this.deps.now() });
    this.prune();
    return job;
  }

  /**
   * Events may have been missed (the stream dropped or reconnected, a frame
   * was lost, a durable sequence skipped): the next read reconciles first.
   */
  invalidate(): void {
    this.generation += 1;
    this.synced = false;
  }

  /**
   * Moves with job events, invalidations and REST reconciliation, so a view keyed on it
   * (the provider's state views) is not reused across a job change.
   */
  get version(): string {
    return `${this.generation}:${this.epoch}:${this.reconciliationVersion}`;
  }

  /** Whether reads are served from events alone. */
  get current(): boolean {
    return this.synced && this.deps.live();
  }

  /**
   * One read of the whole list, merged so a job an event updated while the
   * read was in flight keeps the event's version. Single-flight.
   */
  reconcile(signal?: AbortSignal): Promise<void> {
    if (this.reconciling) return this.reconciling;
    const promise = this.readCurrentGeneration(signal).finally(() => {
      if (this.reconciling === promise) this.reconciling = undefined;
    });
    this.reconciling = promise;
    return promise;
  }

  /**
   * Every job the server lists: from the tracker while it is current,
   * otherwise after a reconciling read. Rejects when that read fails.
   */
  async list(signal?: AbortSignal): Promise<OpenCode2BackgroundJob[]> {
    if (!this.current) await this.reconcile(signal);
    return [...this.jobs.values()].filter((entry) => !entry.consumed).map((entry) => entry.job);
  }

  /**
   * {@link list} plus the settled jobs whose reports were admitted since,
   * until they are forgotten: what a task card shows.
   */
  async all(signal?: AbortSignal): Promise<OpenCode2BackgroundJob[]> {
    if (!this.current) await this.reconcile(signal);
    return [...this.jobs.values()].map((entry) => entry.job);
  }

  clear(): void {
    this.jobs.clear();
    this.invalidate();
  }

  private async readCurrentGeneration(signal?: AbortSignal): Promise<void> {
    let generation: number;
    do {
      signal?.throwIfAborted();
      generation = this.generation;
      try {
        await this.read(generation, signal);
      } catch (error) {
        if (generation === this.generation) throw error;
      }
    } while (generation !== this.generation);
  }

  private async read(generation: number, signal?: AbortSignal): Promise<void> {
    const startEpoch = this.epoch;
    this.reconciles += 1;
    const listed = await this.client.listBackgroundJobs({}, signal);
    if (generation !== this.generation) return;
    const listedIds = new Set(listed.map((job) => job.id));
    const reports = await this.readMissingJobReports(listedIds, startEpoch, signal);
    if (generation !== this.generation) return;
    const now = this.deps.now();
    const next = new Map<string, Tracked>();
    for (const job of listed) next.set(job.id, { job, epoch: 0, seen: now });
    for (const [id, entry] of this.jobs) {
      // An event newer than the read wins; a settled job the list no longer
      // has had its report admitted (kept for its summary, no longer pending).
      if (entry.epoch > startEpoch) next.set(id, entry);
      else if (!next.has(id)) {
        const settled =
          entry.job.status === "running"
            ? jobSettledByReport(entry.job, reports.get(entry.job.sessionID))
            : entry.job;
        if (settled) {
          next.set(id, {
            ...entry,
            job: settled,
            consumed: true,
            seen: settled === entry.job ? entry.seen : now,
          });
        }
      }
    }
    // The end of a job the read lists as running happened after the read.
    for (const [id, entry] of this.unmatchedEnds) {
      if (entry.epoch > startEpoch && next.get(id)?.job.status === "running") next.set(id, entry);
    }
    this.unmatchedEnds.clear();
    this.jobs.clear();
    for (const [id, entry] of next) this.jobs.set(id, entry);
    this.prune();
    this.reconciliationVersion += 1;
    // Live events since the connection opened keep it current from here.
    if (generation === this.generation && this.deps.live()) this.synced = true;
  }

  private async readMissingJobReports(
    listedIds: ReadonlySet<string>,
    startEpoch: number,
    signal?: AbortSignal,
  ): Promise<Map<string, OpenCode2Message[]>> {
    const reports = new Map<string, OpenCode2Message[]>();
    if (!this.client.listMessages) return reports;
    const sessions = new Set<string>();
    for (const [id, entry] of this.jobs) {
      if (entry.job.status === "running" && entry.epoch <= startEpoch && !listedIds.has(id)) {
        sessions.add(entry.job.sessionID);
      }
    }
    if (sessions.size === 0) return reports;
    const timeout = AbortSignal.timeout(2_000);
    const reportSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const sessionIds = Array.from(sessions);
    for (
      let offset = 0;
      offset < sessionIds.length && !reportSignal.aborted;
      offset += JOB_REPORT_READ_CONCURRENCY
    ) {
      await Promise.all(
        sessionIds.slice(offset, offset + JOB_REPORT_READ_CONCURRENCY).map(async (sessionId) => {
          const page = await this.client.listMessages!(sessionId, {
            type: "synthetic",
            order: "desc",
            limit: JOB_REPORT_PAGE_SIZE,
            signal: reportSignal,
          }).catch(() => undefined);
          if (page) reports.set(sessionId, page.messages);
        }),
      );
    }
    signal?.throwIfAborted();
    return reports;
  }

  private prune(): void {
    const now = this.deps.now();
    for (const [id, entry] of this.jobs) {
      if (entry.job.status !== "running" && now - entry.seen > SETTLED_JOB_RETENTION_MS) {
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size <= MAX_TRACKED_JOBS) return;
    for (const [id, entry] of this.jobs) {
      if (this.jobs.size <= MAX_TRACKED_JOBS) break;
      if (entry.job.status !== "running") this.jobs.delete(id);
    }
    while (this.jobs.size > MAX_TRACKED_JOBS) this.jobs.delete(this.jobs.keys().next().value!);
  }
}

/** A missing job is settled only when its own durable report says so. */
function jobSettledByReport(
  job: OpenCode2BackgroundJob,
  rows: OpenCode2Message[] | undefined,
): OpenCode2BackgroundJob | undefined {
  for (const row of rows ?? []) {
    if (row.type !== "synthetic" || row.metadata?.source !== JOB_REPORT_SOURCES[job.kind]) continue;
    const id = row.metadata.jobID ?? (job.kind === "subagent" ? row.metadata.childID : undefined);
    const state = row.metadata.state;
    const completed = row.time.created;
    if (id !== job.id || !finite(completed) || completed < job.time.started) continue;
    if (state === "completed" || state === "error" || state === "cancelled") {
      return { ...job, status: state, time: { ...job.time, completed } };
    }
  }
  return undefined;
}
