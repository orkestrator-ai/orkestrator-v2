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
  withMachineWaits,
} from "@orkestrator/protocol/work-history";
import {
  lastActivityAt,
  reviewHasEnded,
  reviewLastStartedAt,
  summarizeBuild,
  summarizeReview,
} from "../work-history/index.js";
import { safeUrl } from "../work-history/safe-text.js";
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

/** {@link RowHead.at} of a row. */
const endOf = ({ endedAt, recordedAt }: { endedAt?: unknown; recordedAt?: unknown }) =>
  String(endedAt && endedAt !== UNKNOWN ? endedAt : recordedAt);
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
  /** Test limit. */
  maxRows = MAX_WORK_HISTORY_ROWS;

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
    const ended = buildHasEnded(phaseOf(record.snapshot));
    if (ended || !this.repos.keptTestResults.isSettled(record.snapshot))
      await this.noteBuild(record, ended);
  }

  /** Records builds about to be deleted, unfinished ones as `stopped`. */
  async noteBuildsDeleted(records: readonly PersistedBuildPipeline[]): Promise<void> {
    for (const record of records) await this.noteBuild(record, true);
  }

  async noteReviewSaved(record: PersistedMultiReviewWorkflow): Promise<void> {
    const ended = reviewHasEnded(record.snapshot);
    if (ended || !this.repos.keptTestResults.isSettled(record.snapshot))
      await this.noteReview(record, ended, record.updatedAt);
  }

  /** Records Multi Reviews that are being deleted, given as stored. */
  async noteReviewsDeleted(records: readonly unknown[]): Promise<void> {
    for (const value of records) {
      if (!isRecord(value) || typeof value.id !== "string") continue;
      await this.noteReview(value as unknown as PersistedMultiReviewWorkflow, true);
    }
  }

  /**
   * Notes the tests of an environment's stored work while its files are still
   * there. Work that ended before its tests were kept has no row yet.
   */
  async noteTestsOfEnvironment(environmentId: string): Promise<void> {
    // Builds first: a Multi Review takes its ticket from its environment's build.
    for (const state of await this.repos.buildPipelines.listBuildPipelineStates()) {
      if (state.environmentId !== environmentId) continue;
      const record = await this.repos.buildPipelines.getBuildPipeline(state.id);
      if (record) await this.noteBuild(record, buildHasEnded(state.phase));
    }
    for (const record of await this.repos.reviews.listMultiReviewWorkflows(environmentId))
      await this.noteReview(record, reviewHasEnded(record.snapshot));
  }

  /**
   * `over` when the work has ended, or ends with this call. Its tests are kept
   * from the end its record gives, so deleting work that was finished moves
   * neither the end nor the day both expire.
   */
  private async noteBuild(record: PersistedBuildPipeline, over: boolean): Promise<void> {
    const endedAt = over
      ? ((await this.attempt("build", record.id, () => this.recordBuild(record))) ??
        record.activityEndedAt ??
        record.updatedAt)
      : null;
    await this.keepTests("build", record, endedAt);
  }

  /** As {@link noteBuild}; `savedAt` is the time of the save that may have ended it. */
  private async noteReview(
    record: PersistedMultiReviewWorkflow,
    over: boolean,
    savedAt?: string,
  ): Promise<void> {
    const endedAt = over
      ? ((await this.attempt("multi-review", record.id, () =>
          this.recordReview(record, savedAt),
        )) ?? record.updatedAt)
      : null;
    await this.keepTests("multi-review", record, endedAt);
  }

  /** What its tests gave, kept apart from the record. */
  private async keepTests(
    kind: WorkKind,
    record: { id: string; environmentId: string; projectId?: string; snapshot: unknown },
    endedAt: string | null,
  ): Promise<void> {
    await this.attempt(kind, record.id, () =>
      this.repos.keptTestResults.note(kind, record, record.snapshot, endedAt),
    );
  }

  /** What `write` gave, or undefined when it failed. */
  private async attempt<T>(
    kind: WorkKind,
    id: string,
    write: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await write();
    } catch (error) {
      log.warn("work-history.record-failed", {
        kind,
        workId: id,
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    }
  }

  /** Answers when the build ended, if its record says. */
  private async recordBuild(record: PersistedBuildPipeline): Promise<string | undefined> {
    const summary = await this.summaryOfBuild(record);
    return summary && this.write(summary);
  }

  private async summaryOfBuild(record: PersistedBuildPipeline): Promise<WorkRecord | undefined> {
    const phase = phaseOf(record.snapshot);
    if (typeof phase !== "string") return undefined;
    const pipeline = record.snapshot as unknown as BuildPipeline;
    const task = pipeline.taskId
      ? await this.repos.kanban.getKanbanTask(pipeline.taskId, record.projectId).catch(() => null)
      : null;
    const environment = record.environmentId
      ? await this.repos.projects.getEnvironment(record.environmentId)
      : null;
    // A finished or paused build ended when it got there; a running one, now.
    const ended = buildHasEnded(phase) || phase === "paused";
    return summarizeBuild(record, pipeline, {
      now: this.now(),
      endedAt: ended ? record.activityEndedAt : this.now().toISOString(),
      environment,
      ticketNumber: task?.ticketNumber,
      change: this.changeSize(record.environmentId),
    });
  }

  /** `endedAt` is the time of the save that may have ended it; see {@link merged}. */
  private async recordReview(
    record: PersistedMultiReviewWorkflow,
    endedAt?: string,
  ): Promise<string | undefined> {
    const summary = await this.summaryOfReview(record, endedAt);
    if (!summary) return undefined;
    const workflow = record.snapshot as unknown as MultiReviewWorkflow;
    return this.write(summary, { lastStartedAt: reviewLastStartedAt(workflow) });
  }

  private async summaryOfReview(
    record: PersistedMultiReviewWorkflow,
    endedAt?: string,
  ): Promise<WorkRecord | undefined> {
    const phase = phaseOf(record.snapshot);
    if (typeof phase !== "string") return undefined;
    const workflow = record.snapshot as unknown as MultiReviewWorkflow;
    const environment = await this.repos.projects.getEnvironment(record.environmentId);
    const ended =
      endedAt ??
      (reviewHasEnded(workflow)
        ? undefined
        : phase === "paused"
          ? record.updatedAt
          : this.now().toISOString());
    return summarizeReview(record, workflow, {
      now: this.now(),
      endedAt: ended,
      environment,
      ticket: this.ticketOfBuild(workflow.projectId, environment?.buildPipelineId),
      change: this.changeSize(record.environmentId),
    });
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

  /** Answers the recorded end, also of work too old to be written. */
  private async write(next: WorkRecord, review?: ReviewAttempt): Promise<string | undefined> {
    const cutoff = this.cutoff();
    return this.context.updateStoreRow<string | undefined>(
      this.file(),
      rowKey(next.kind, next.id),
      (current) => {
        // Its rows leave in the transaction that removes the project, so this
        // check, in the transaction that writes one, leaves none behind.
        if (!this.context.loadStoreRow(this.context.file("projects.json"), next.projectId))
          return { result: undefined };
        const previous = isWorkRecord(current) ? current : undefined;
        const value = previous ? merged(previous, next, review) : next;
        const result = value.endedAt === UNKNOWN ? undefined : value.endedAt;
        // The sweep removed it, or is about to. Its record being saved or deleted
        // so much later does not make the work recent.
        return isDeepStrictEqual(value, current) || isPast(value, cutoff)
          ? { result }
          : { result, value };
      },
    );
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
              at: endOf({ endedAt, recordedAt }),
            },
          ]
        : [],
    );
  }

  /**
   * The record with its ticket's number as the board shows it now: a leaf may
   * have recorded a temporary one, or its own from before numbers were shared.
   */
  private withLiveTicketNumber(record: WorkRecord): WorkRecord {
    const { ticket } = record;
    if (ticket === UNKNOWN || ticket.id === UNKNOWN) return record;
    const row = this.context.loadStoreRow(this.context.file("kanban.json"), ticket.id);
    if (!isRecord(row) || row.projectId !== record.projectId) return record;
    return typeof row.ticketNumber === "string"
      ? { ...record, ticket: { ...ticket, number: row.ticketNumber } }
      : record;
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
        if (live && !reviewHasEnded(live.snapshot)) continue;
      }
      const record = withMachineWaits(
        withLivePullRequest(this.withLiveTicketNumber(stored), environment),
      );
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
   * At most hourly: removes records past ninety days, records finished work
   * that has none, and keeps the newest {@link MAX_WORK_HISTORY_ROWS} of both.
   * Work without a record finished before this store existed, or its summary
   * could not be written at the time. What this leaves out, for its age or for
   * the limit, the next sweep leaves out again without writing it.
   */
  async sweepWorkHistory(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.sweptAt < WORK_HISTORY_SWEEP_INTERVAL_MS) return;
    this.sweptAt = now;
    this.repos.keptTestResults.sweep();
    const cutoff = this.cutoff();
    const owners = this.context.listStoreRowOwners(this.file())?.owners ?? [];
    const stored = owners.flatMap((owner) => this.heads(owner));
    const recent = stored.filter((head) => head.at >= cutoff);
    const known = new Set(recent.map((head) => head.key));
    const missing = await this.unrecordedWork(known, cutoff);
    const kept = new Set(
      [...recent, ...missing]
        .sort(newestFirst)
        .slice(0, this.maxRows)
        .map((head) => head.key),
    );
    for (const head of stored) if (!kept.has(head.key)) this.deleteRow(head);
    for (const head of missing) {
      if (!kept.has(head.key)) continue;
      if (head.kind === "build") {
        const record = await this.repos.buildPipelines.getBuildPipeline(head.id);
        if (record) await this.noteBuildSaved(record);
        continue;
      }
      const record = await this.repos.reviews.getMultiReviewWorkflow(head.id);
      if (!record || !reviewHasEnded(record.snapshot)) continue;
      // Its last save may be much later than its end, so that time is not used.
      await this.attempt("multi-review", record.id, () => this.recordReview(record));
    }
  }

  /** Finished work since `cutoff` that is still stored and has no record. */
  private async unrecordedWork(known: ReadonlySet<string>, cutoff: string): Promise<RowHead[]> {
    const found: RowHead[] = [];
    const consider = async (
      kind: WorkKind,
      record: { id: string; updatedAt: string },
      summarize: () => Promise<WorkRecord | undefined>,
    ) => {
      if (record.updatedAt < cutoff) return;
      await this.attempt(kind, record.id, async () => {
        const summary = await summarize();
        if (!summary || isPast(summary, cutoff)) return;
        found.push({ key: rowKey(kind, record.id), kind, id: record.id, at: endOf(summary) });
      });
    };
    for (const state of await this.repos.buildPipelines.listBuildPipelineStates()) {
      if (!buildHasEnded(state.phase) || known.has(rowKey("build", state.id))) continue;
      const record = await this.repos.buildPipelines.getBuildPipeline(state.id);
      if (record) await consider("build", record, () => this.summaryOfBuild(record));
    }
    for (const record of await this.repos.reviews.listAllMultiReviewWorkflows()) {
      if (!reviewHasEnded(record.snapshot)) continue;
      if (known.has(rowKey("multi-review", record.id))) continue;
      await consider("multi-review", record, () => this.summaryOfReview(record));
    }
    return found;
  }

  /** Deletes the row as it was read; one whose work has ended again since stays. */
  private deleteRow(head: RowHead): void {
    this.context.updateStoreRow<void>(this.file(), head.key, (current) =>
      isRecord(current) && endOf(current) === head.at
        ? { result: undefined, delete: true }
        : { result: undefined },
    );
  }

  deleteWorkHistoryForProject(projectId: string): void {
    for (const head of this.heads(projectId)) this.deleteRow(head);
  }
}

/** What a write for a Multi Review knows beyond its summary. */
interface ReviewAttempt {
  /** When anything in it last started. */
  lastStartedAt: string | undefined;
}

/** Whether the work is older than history goes back, whenever its record was last saved. */
function isPast(record: WorkRecord, cutoff: string): boolean {
  if (record.endedAt !== UNKNOWN && record.endedAt < cutoff) return true;
  // Unfinished work ends when it is deleted, however long it lay still, and a
  // build records its own end. A Multi Review's may only be its last save.
  if (record.outcome === "stopped") return false;
  if (record.kind === "build" && record.endedAt !== UNKNOWN) return false;
  const active = lastActivityAt(record);
  return active !== undefined && active < cutoff;
}

/**
 * `next`, with what an earlier write knew and this one no longer can, once the
 * environment is going.
 *
 * Only a Multi Review's Test step records an end of its own; any other `next`
 * ends at the save that wrote it. When nothing has started since the end already recorded, that save
 * only edited or abandoned a review that was over, and the recorded end stands.
 */
function merged(previous: WorkRecord, next: WorkRecord, review?: ReviewAttempt): WorkRecord {
  const over =
    review !== undefined &&
    previous.endedAt !== UNKNOWN &&
    previous.reachedStep === next.reachedStep &&
    (review.lastStartedAt === undefined || review.lastStartedAt <= previous.endedAt);
  const sameEnd = over && previous.outcome === next.outcome;
  const abandoned =
    over &&
    next.outcome === "cancelled" &&
    (previous.outcome === "completed" || previous.outcome === "failed");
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
    ...(abandoned ? previous : next),
    ...(sameEnd ? { endedAt: previous.endedAt, elapsedMs: previous.elapsedMs } : {}),
    environmentName:
      next.environmentName === UNKNOWN ? previous.environmentName : next.environmentName,
    ticket,
    change: next.change.additions === UNKNOWN ? previous.change : next.change,
    pullRequest,
    recordedAt: previous.recordedAt,
  };
}

/**
 * The record with its pull request as it is now, while the environment is
 * still here: one opened after the work ended is its own, as it would be if
 * the record were written now.
 */
function withLivePullRequest(
  record: WorkRecord,
  environment: { prUrl?: string | null; prState?: string | null } | undefined,
): WorkRecord {
  const url = safeUrl(environment?.prUrl);
  if (!url) return record;
  const recorded = typeof record.pullRequest === "object" ? record.pullRequest : undefined;
  if (recorded && recorded.url !== url) return record;
  const live = environment?.prState;
  const state =
    live === "open" || live === "merged" || live === "closed" ? live : (recorded?.state ?? UNKNOWN);
  return { ...record, pullRequest: { url, state } };
}

/**
 * The work history: what callers reach as `storage.workHistory`. Every name
 * here is an entry point `writer-guards.test.ts` follows store writes back to.
 */
export type WorkHistoryStorage = Pick<
  WorkHistoryRepository,
  "attachChangeSizeSource" | "listRecentWork" | "sweepWorkHistory"
>;
