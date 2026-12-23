import { isDeepStrictEqual } from "node:util";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { EnvironmentDiffStats } from "@orkestrator/protocol/diff-stats";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  isWorkRecord,
  UNKNOWN,
  WORK_HISTORY_LIMITS,
  WORK_HISTORY_RETENTION_DAYS,
  type ListRecentWorkResult,
  type WorkKind,
  type WorkRecord,
} from "@orkestrator/protocol/work-history";
import { reviewHasEnded, summarizeBuild, summarizeReview } from "../work-history/index.js";
import type { StorageContext } from "./context.js";
import type { StorageRepositories } from "./repositories.js";
import { isRecord, type PersistedBuildPipeline } from "./shared.js";
import type { PersistedMultiReviewWorkflow } from "./shared.js";

const log = createLogger("storage");

/** Rows kept in all; the oldest go first. Far above ninety days of normal use. */
export const MAX_WORK_HISTORY_ROWS = 5_000;
/** How often the sweep looks for expired and missing records. */
export const WORK_HISTORY_SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
/** Serialized records one read returns, unless a single one is larger. */
export const MAX_WORK_HISTORY_PAGE_BYTES = 256 * 1024;
const RETENTION_MS = WORK_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1_000;

export interface RecentWorkQuery {
  kind?: WorkKind;
  limit?: number;
  /** The `nextBefore` of the previous page. */
  before?: string;
}

/** Reads the counts of an environment's change as last measured, without measuring. */
export type ChangeSizeSource = (environmentId: string) => EnvironmentDiffStats | undefined;

/** What the lists need of a row, read without parsing it. */
interface RowHead {
  key: string;
  kind: string;
  id: string;
  /** When its work ended, or was recorded when nobody knows. */
  at: string;
}

const rowKey = (kind: string, id: string) => `${kind}:${id}`;
/** Newest first; the key settles records that ended in the same millisecond. */
const cursorOf = (head: RowHead) => `${head.at}|${head.key}`;
const newestFirst = (left: RowHead, right: RowHead) =>
  cursorOf(left) < cursorOf(right) ? 1 : cursorOf(left) > cursorOf(right) ? -1 : 0;

const buildHasEnded = (phase: unknown) => phase === "complete" || phase === "failed";
const phaseOf = (snapshot: unknown) => (isRecord(snapshot) ? snapshot.phase : undefined);

/**
 * The `work-history` store: one row per finished build or Multi Review
 * (docs/architecture/work-history.md), owned by its project.
 *
 * The build and Multi Review repositories call the `note…` methods when they
 * store an end or delete a record. Those never throw and never hold work up:
 * a summary that cannot be written is logged and tried again by the sweep,
 * while its record still exists.
 */
export class WorkHistoryRepository {
  private changeSize: ChangeSizeSource = () => undefined;
  private sweptAt = Number.NEGATIVE_INFINITY;
  /** Test clock. */
  now: () => Date = () => new Date();

  constructor(
    private readonly context: StorageContext,
    private readonly repos: StorageRepositories,
  ) {}

  private file(): string {
    return this.context.file("work-history.json");
  }

  /** Attached by the backend, which owns the diff counts. */
  attachChangeSizeSource(source: ChangeSizeSource): void {
    this.changeSize = source;
  }

  /** Records a build that a save just left finished; any other save does nothing. */
  async noteBuildSaved(record: PersistedBuildPipeline): Promise<void> {
    if (buildHasEnded(phaseOf(record.snapshot))) {
      await this.attempt("build", record.id, () => this.recordBuild(record));
    }
  }

  /** Records builds about to be deleted, unfinished ones as `stopped`. */
  async noteBuildsDeleted(records: readonly PersistedBuildPipeline[]): Promise<void> {
    for (const record of records) {
      await this.attempt("build", record.id, () => this.recordBuild(record));
    }
  }

  async noteReviewSaved(record: PersistedMultiReviewWorkflow): Promise<void> {
    if (reviewHasEnded(phaseOf(record.snapshot))) {
      await this.attempt("multi-review", record.id, () =>
        this.recordReview(record, record.updatedAt),
      );
    }
  }

  /** Records Multi Reviews about to be deleted, given as stored. */
  async noteReviewsDeleted(records: readonly unknown[]): Promise<void> {
    for (const value of records) {
      if (!isRecord(value) || typeof value.id !== "string") continue;
      const record = value as unknown as PersistedMultiReviewWorkflow;
      await this.attempt("multi-review", record.id, () => this.recordReview(record));
    }
  }

  private async attempt(kind: WorkKind, id: string, write: () => Promise<void>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (error) {
      log.warn("work-history.record-failed", {
        kind,
        workId: id,
        error: formatLogError(error, { message: false }),
      });
      return false;
    }
  }

  private async recordBuild(record: PersistedBuildPipeline): Promise<void> {
    const phase = phaseOf(record.snapshot);
    if (typeof phase !== "string") return;
    const pipeline = record.snapshot as unknown as BuildPipeline;
    const task = pipeline.taskId
      ? await this.repos.kanban.getKanbanTask(pipeline.taskId, record.projectId).catch(() => null)
      : null;
    const environment = record.environmentId
      ? await this.repos.projects.getEnvironment(record.environmentId)
      : null;
    // A finished or paused build ended when it got there; a running one, now.
    const ended = buildHasEnded(phase) || phase === "paused";
    await this.write(
      summarizeBuild(record, pipeline, {
        now: this.now(),
        endedAt: ended ? record.activityEndedAt : this.now().toISOString(),
        environment,
        ticketNumber: task?.ticketNumber,
        change: this.changeSize(record.environmentId),
      }),
    );
  }

  /** `endedAt` is the time of the save that ended it; a later save keeps the first one. */
  private async recordReview(
    record: PersistedMultiReviewWorkflow,
    endedAt?: string,
  ): Promise<void> {
    const phase = phaseOf(record.snapshot);
    if (typeof phase !== "string") return;
    const workflow = record.snapshot as unknown as MultiReviewWorkflow;
    const environment = await this.repos.projects.getEnvironment(record.environmentId);
    const ended =
      endedAt ??
      (reviewHasEnded(phase)
        ? undefined
        : phase === "paused"
          ? record.updatedAt
          : this.now().toISOString());
    await this.write(
      summarizeReview(record, workflow, {
        now: this.now(),
        endedAt: ended,
        environment,
        ticket: this.ticketOfBuild(workflow.projectId, environment?.buildPipelineId),
        change: this.changeSize(record.environmentId),
      }),
      { keepFirstEnd: true },
    );
  }

  /** A Multi Review names no ticket; the build that made its environment may have. */
  private ticketOfBuild(
    projectId: string,
    pipelineId: string | undefined,
  ): WorkRecord["ticket"] | undefined {
    const build = pipelineId ? this.read(rowKey("build", pipelineId)) : undefined;
    return build && build.projectId === projectId ? build.ticket : undefined;
  }

  private read(key: string): WorkRecord | undefined {
    const value = this.context.loadStoreRow(this.file(), key);
    return isWorkRecord(value) ? value : undefined;
  }

  private async write(next: WorkRecord, options: { keepFirstEnd?: boolean } = {}): Promise<void> {
    // Its rows leave with the project, so nothing may arrive after it is gone.
    if (!(await this.repos.projects.getProject(next.projectId))) return;
    this.context.updateStoreRow<void>(this.file(), rowKey(next.kind, next.id), (current) => {
      const previous = isWorkRecord(current) ? current : undefined;
      const value = previous ? merged(previous, next, options.keepFirstEnd === true) : next;
      return isDeepStrictEqual(value, current)
        ? { result: undefined }
        : { result: undefined, value };
    });
  }

  private heads(projectId: string): RowHead[] {
    const rows =
      this.context.loadStoreRowFieldsByOwner(this.file(), projectId, [
        "kind",
        "id",
        "endedAt",
        "recordedAt",
      ]) ?? [];
    return rows.flatMap(({ kind, id, endedAt, recordedAt }) =>
      typeof kind === "string" && typeof id === "string"
        ? [
            {
              key: rowKey(kind, id),
              kind,
              id,
              at: String(endedAt && endedAt !== UNKNOWN ? endedAt : recordedAt),
            },
          ]
        : [],
    );
  }

  private cutoff(): string {
    return new Date(this.now().getTime() - RETENTION_MS).toISOString();
  }

  /** The project's finished work, newest first. Work that is running again is left out. */
  async listRecentWork(
    projectId: string,
    query: RecentWorkQuery = {},
  ): Promise<ListRecentWorkResult> {
    const limit = Math.min(
      Math.max(1, Math.trunc(query.limit ?? WORK_HISTORY_LIMITS.defaultPage)),
      WORK_HISTORY_LIMITS.maxPage,
    );
    const cutoff = this.cutoff();
    const heads = this.heads(projectId)
      .filter(
        (head) =>
          head.at >= cutoff &&
          (query.kind === undefined || head.kind === query.kind) &&
          (query.before === undefined || cursorOf(head) < query.before),
      )
      .sort(newestFirst);
    const environments = new Map(
      (await this.repos.projects.loadEnvironments())
        .filter((environment) => environment.projectId === projectId)
        .map((environment) => [environment.id, environment]),
    );
    const phases = new Map(
      (await this.repos.buildPipelines.listBuildPipelineStates()).map((state) => [
        state.id,
        state.phase,
      ]),
    );
    const work: WorkRecord[] = [];
    let bytes = 0;
    let last: RowHead | undefined;
    let more = false;
    for (const head of heads) {
      const stored = this.read(head.key);
      if (!stored) continue;
      const environment = environments.get(stored.environmentId);
      if (stored.kind === "build") {
        const phase = phases.get(stored.id);
        if (phase !== undefined && !buildHasEnded(phase)) continue;
      } else if (environment) {
        const live = await this.repos.reviews.getMultiReviewWorkflow(stored.id);
        if (live && !reviewHasEnded(phaseOf(live.snapshot))) continue;
      }
      const record = withLivePullRequest(stored, environment);
      const size = Buffer.byteLength(JSON.stringify(record));
      if (work.length === limit || (work.length && bytes + size > MAX_WORK_HISTORY_PAGE_BYTES)) {
        more = true;
        break;
      }
      work.push(record);
      bytes += size;
      last = head;
    }
    return {
      work,
      ...(more && last ? { nextBefore: cursorOf(last) } : {}),
      retentionDays: WORK_HISTORY_RETENTION_DAYS,
    };
  }

  /**
   * At most hourly: removes records past ninety days, then records finished
   * work that has none. That is work that finished before this store existed,
   * or whose summary could not be written at the time.
   */
  async sweepWorkHistory(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.sweptAt < WORK_HISTORY_SWEEP_INTERVAL_MS) return;
    this.sweptAt = now;
    const cutoff = this.cutoff();
    const owners = this.context.listStoreRowOwners(this.file())?.owners ?? [];
    const heads = owners.flatMap((owner) => this.heads(owner)).sort(newestFirst);
    const kept = new Set<string>();
    for (const head of heads) {
      if (head.at >= cutoff && kept.size < MAX_WORK_HISTORY_ROWS) kept.add(head.key);
      else this.deleteRow(head.key);
    }
    for (const state of await this.repos.buildPipelines.listBuildPipelineStates()) {
      if (!buildHasEnded(state.phase) || kept.has(rowKey("build", state.id))) continue;
      const record = await this.repos.buildPipelines.getBuildPipeline(state.id);
      if (record && record.updatedAt >= cutoff) await this.noteBuildSaved(record);
    }
    for (const record of await this.repos.reviews.listAllMultiReviewWorkflows()) {
      if (!reviewHasEnded(phaseOf(record.snapshot)) || record.updatedAt < cutoff) continue;
      if (kept.has(rowKey("multi-review", record.id))) continue;
      // Its last save may be much later than its end, so that time is not used.
      await this.attempt("multi-review", record.id, () => this.recordReview(record));
    }
  }

  private deleteRow(key: string): void {
    this.context.updateStoreRow<void>(this.file(), key, (current) =>
      current === undefined ? { result: undefined } : { result: undefined, delete: true },
    );
  }

  deleteWorkHistoryForProject(projectId: string): void {
    for (const head of this.heads(projectId)) this.deleteRow(head.key);
  }
}

/** What an earlier write knew and this one no longer can, once the environment is going. */
function merged(previous: WorkRecord, next: WorkRecord, keepFirstEnd: boolean): WorkRecord {
  const sameEnd =
    keepFirstEnd &&
    previous.endedAt !== UNKNOWN &&
    previous.outcome === next.outcome &&
    previous.reachedStep === next.reachedStep;
  const ticket =
    next.ticket === UNKNOWN
      ? previous.ticket
      : previous.ticket !== UNKNOWN && next.ticket.number === UNKNOWN
        ? { ...next.ticket, number: previous.ticket.number }
        : next.ticket;
  const pullRequest =
    next.pullRequest === UNKNOWN ||
    (typeof next.pullRequest === "object" &&
      typeof previous.pullRequest === "object" &&
      next.pullRequest.url === previous.pullRequest.url &&
      next.pullRequest.state === UNKNOWN)
      ? previous.pullRequest
      : next.pullRequest;
  return {
    ...next,
    ...(sameEnd ? { endedAt: previous.endedAt, elapsedMs: previous.elapsedMs } : {}),
    environmentName:
      next.environmentName === UNKNOWN ? previous.environmentName : next.environmentName,
    ticket,
    change: next.change.additions === UNKNOWN ? previous.change : next.change,
    pullRequest,
    recordedAt: previous.recordedAt,
  };
}

/** A pull request opened or merged after the work ended, while the environment is still here. */
function withLivePullRequest(
  record: WorkRecord,
  environment: { prUrl?: string | null; prState?: string | null } | undefined,
): WorkRecord {
  const state = environment?.prState;
  if (state !== "open" && state !== "merged" && state !== "closed") return record;
  if (typeof record.pullRequest !== "object" || record.pullRequest.url !== environment?.prUrl) {
    return record;
  }
  return { ...record, pullRequest: { ...record.pullRequest, state } };
}

/**
 * The work history: what callers reach as `storage.workHistory`. Every name
 * here is an entry point `writer-guards.test.ts` follows store writes back to.
 */
export type WorkHistoryStorage = Pick<
  WorkHistoryRepository,
  "attachChangeSizeSource" | "listRecentWork" | "sweepWorkHistory"
>;
