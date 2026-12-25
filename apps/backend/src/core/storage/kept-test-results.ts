import { isDeepStrictEqual } from "node:util";
import {
  isKeptTestResults,
  KEPT_TEST_RESULTS_LIMITS,
  type KeptTestOutput,
  type KeptTestResults,
  type ListKeptTestResults,
} from "@orkestrator/protocol/kept-test-results";
import { WORK_HISTORY_RETENTION_DAYS, type WorkKind } from "@orkestrator/protocol/work-history";
import { bounded, commandRan, summarizeKeptTests, withKeptOutput } from "../work-history/index.js";
import type { StorageContext } from "./context.js";
import type { StorageRepositories } from "./repositories.js";

/** Rows kept in all; the oldest go first. */
export const MAX_KEPT_TEST_RESULTS_ROWS = 1_000;
const RETENTION_MS = WORK_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1_000;

/** One finished command whose output is still to be read. */
export interface PendingTestOutput {
  key: string;
  environmentId: string;
  runId: string;
  commandId: string;
}

const rowKey = (kind: WorkKind, id: string) => `${kind}:${id}`;
/** Newest first; the key settles work that ended in the same millisecond. */
const cursorOf = (head: { at: string; key: string }) => `${head.at}|${head.key}`;
const newestFirst = (a: { at: string; key: string }, b: { at: string; key: string }) =>
  cursorOf(a) < cursorOf(b) ? 1 : cursorOf(a) > cursorOf(b) ? -1 : 0;
const ageOf = (row: Record<string, unknown>) => String(row.endedAt ?? row.updatedAt ?? "");

/**
 * The `kept-test-results` store: what the tests of a build or Multi Review
 * gave, with the end of each command's output, one row per piece of work
 * (docs/architecture/work-history.md, "Kept test output").
 *
 * The work history repository calls it wherever it notes a save or an end, so
 * both know the same work, and it decides when rows expire. Output is read by
 * `KeptTestOutputReader`, which {@link onFinishedCommands} tells what to read.
 */
export class KeptTestResultsRepository {
  /** Runs whose output needs no more reading, so most saves cost a set lookup. */
  private readonly settledRuns = new Set<string>();
  onFinishedCommands: ((pending: PendingTestOutput[]) => void) | undefined;
  /** Test clock. */
  now: () => Date = () => new Date();
  /** Test limit. */
  maxRows = MAX_KEPT_TEST_RESULTS_ROWS;

  constructor(
    private readonly context: StorageContext,
    private readonly repos: StorageRepositories,
  ) {}

  private file(): string {
    return this.context.file("kept-test-results.json");
  }

  private read(key: string): KeptTestResults | undefined {
    const value = this.context.loadStoreRow(this.file(), key);
    return isKeptTestResults(value) ? value : undefined;
  }

  /** Whether a save changed nothing this store keeps: no run ended since. */
  isSettled(snapshot: unknown): boolean {
    const run = (snapshot as { validationRun?: { id?: unknown; status?: unknown } } | null)
      ?.validationRun;
    return (
      !run ||
      run.status === "planned" ||
      run.status === "running" ||
      (typeof run.id === "string" && this.settledRuns.has(run.id))
    );
  }

  /** Writes what the record says of its tests, and asks for output not read yet. */
  async note(
    kind: WorkKind,
    record: { id: string; environmentId: string; projectId?: string },
    snapshot: unknown,
    endedAt: string | null,
  ): Promise<void> {
    const environment = record.environmentId
      ? await this.repos.projects.getEnvironment(record.environmentId)
      : null;
    const work = snapshot as { projectId?: string; taskId?: string };
    const projectId = record.projectId ?? work.projectId ?? environment?.projectId;
    if (!projectId) return;
    const ticketId =
      kind === "build" ? work.taskId : this.ticketOfBuild(projectId, environment?.buildPipelineId);
    const next = summarizeKeptTests(kind, record, snapshot, {
      projectId,
      environmentName: environment?.name,
      ticketId: ticketId || undefined,
      endedAt,
      now: this.now(),
    });
    if (!next) return;
    const key = rowKey(kind, record.id);
    const stored = this.context.updateStoreRow<KeptTestResults | undefined>(
      this.file(),
      key,
      (current) => {
        // Rows leave with their project; none is written after.
        if (!this.context.loadStoreRow(this.context.file("projects.json"), projectId))
          return { result: undefined };
        const previous = isKeptTestResults(current) ? current : undefined;
        const value = withKeptOutput(previous, next);
        if (ageOf(value) < this.cutoff()) return { result: undefined };
        return previous &&
          isDeepStrictEqual({ ...value, updatedAt: "" }, { ...previous, updatedAt: "" })
          ? { result: previous }
          : { result: value, value };
      },
    );
    if (stored) this.request(key, stored);
  }

  /** `again` also asks for what an earlier read failed to get. */
  private pending(key: string, row: KeptTestResults, again = false): PendingTestOutput[] {
    return row.runs
      .filter((run) => run.status !== "planned" && run.status !== "running")
      .flatMap((run) =>
        run.commands
          .filter(
            (command) =>
              commandRan(command) &&
              (!command.output || (again && command.output.missing === "unreadable")),
          )
          .map((command) => ({
            key,
            environmentId: row.environmentId,
            runId: run.id,
            commandId: command.id,
          })),
      );
  }

  private request(key: string, row: KeptTestResults): void {
    const pending = this.pending(key, row);
    const open = new Set(pending.map((entry) => entry.runId));
    for (const run of row.runs) {
      if (run.status === "planned" || run.status === "running" || open.has(run.id)) continue;
      if (this.settledRuns.size >= 5_000) this.settledRuns.clear();
      this.settledRuns.add(run.id);
    }
    if (pending.length > 0) this.onFinishedCommands?.(pending);
  }

  private ticketOfBuild(projectId: string, pipelineId: string | undefined): string | undefined {
    const build = pipelineId ? this.read(rowKey("build", pipelineId)) : undefined;
    return build?.projectId === projectId ? (build.ticketId ?? undefined) : undefined;
  }

  /**
   * Finished commands of an environment about to be deleted that have no
   * output yet. Its work is noted first: a build that ended before this store
   * existed, or whose row the sweep removed, has no row until then. An output
   * that could not be read is asked for once more, as there is no later chance.
   */
  async pendingOfEnvironment(
    environmentId: string,
    projectId: string,
  ): Promise<PendingTestOutput[]> {
    await this.repos.workHistory.noteTestsOfEnvironment(environmentId);
    return this.heads(projectId)
      .filter((head) => head.environmentId === environmentId)
      .flatMap((head) => {
        const row = this.read(head.key);
        return row ? this.pending(head.key, row, true) : [];
      });
  }

  /**
   * Adds output that was read, already cleaned (`work-history/safe-output.ts`).
   * A failed read never replaces output an earlier one got.
   */
  addOutput(target: Omit<PendingTestOutput, "environmentId">, output: KeptTestOutput): void {
    this.context.updateStoreRow<void>(this.file(), target.key, (current) => {
      if (!isKeptTestResults(current)) return { result: undefined };
      const value = bounded({
        ...current,
        runs: current.runs.map((run) =>
          run.id !== target.runId
            ? run
            : {
                ...run,
                commands: run.commands.map((command) =>
                  command.id === target.commandId &&
                  !(output.missing && command.output && !command.output.missing)
                    ? { ...command, output }
                    : command,
                ),
              },
        ),
      });
      return { result: undefined, value };
    });
  }

  private cutoff(): string {
    return new Date(this.now().getTime() - RETENTION_MS).toISOString();
  }

  private heads(projectId: string) {
    const rows =
      this.context.loadStoreRowFieldsByOwner(this.file(), projectId, [
        "kind",
        "id",
        "ticketId",
        "environmentId",
        "endedAt",
        "updatedAt",
      ]) ?? [];
    return rows.flatMap((row) =>
      (row.kind === "build" || row.kind === "multi-review") && typeof row.id === "string"
        ? [
            {
              key: rowKey(row.kind, row.id),
              kind: row.kind as WorkKind,
              id: row.id,
              ticketId: row.ticketId,
              environmentId: row.environmentId,
              at: ageOf(row),
            },
          ]
        : [],
    );
  }

  /**
   * One page of a ticket's test results whose environment and own record are
   * gone, newest first. `before` is the `nextBefore` of the previous page.
   */
  async listKeptTestResults(
    projectId: string,
    ticketId: string,
    before?: string,
  ): Promise<ListKeptTestResults> {
    const cutoff = this.cutoff();
    const results: KeptTestResults[] = [];
    let last: string | undefined;
    let more = false;
    const heads = this.heads(projectId)
      .filter(
        (head) =>
          head.ticketId === ticketId &&
          head.at >= cutoff &&
          (before === undefined || cursorOf(head) < before),
      )
      .sort(newestFirst);
    for (const head of heads) {
      const live =
        head.kind === "build"
          ? await this.repos.buildPipelines.getBuildPipeline(head.id)
          : await this.repos.reviews.getMultiReviewWorkflow(head.id);
      const row = live ? undefined : this.read(head.key);
      if (!row) continue;
      if (results.length === KEPT_TEST_RESULTS_LIMITS.page) {
        more = true;
        break;
      }
      results.push(row);
      last = cursorOf(head);
    }
    return {
      results,
      ...(more && last ? { nextBefore: last } : {}),
      retentionDays: WORK_HISTORY_RETENTION_DAYS,
    };
  }

  /** Removes rows past ninety days and keeps the newest {@link maxRows}. */
  sweep(): void {
    const cutoff = this.cutoff();
    const owners = this.context.listStoreRowOwners(this.file())?.owners ?? [];
    const heads = owners.flatMap((owner) => this.heads(owner)).sort(newestFirst);
    heads.forEach((head, index) => {
      if (head.at < cutoff || index >= this.maxRows) this.deleteRow(head);
    });
  }

  private deleteRow(head: { key: string; at: string }): void {
    this.context.updateStoreRow<void>(this.file(), head.key, (current) =>
      ageOf((current ?? {}) as Record<string, unknown>) === head.at
        ? { result: undefined, delete: true }
        : { result: undefined },
    );
  }

  deleteKeptTestResultsForProject(projectId: string): void {
    for (const head of this.heads(projectId)) this.deleteRow(head);
  }
}

/** What callers reach as `storage.keptTestResults`. */
export type KeptTestResultsStorage = Pick<
  KeptTestResultsRepository,
  "addOutput" | "listKeptTestResults" | "onFinishedCommands" | "pendingOfEnvironment"
>;
