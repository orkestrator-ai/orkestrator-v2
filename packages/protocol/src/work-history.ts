/**
 * The small record a finished build or Multi Review leaves behind: how long
 * each step took, how long its tests waited and ran, how it ended.
 *
 * It outlives the environment, so it names things and counts them. It never
 * holds prompts, code, file contents, test output, error text or secrets, and
 * a value nobody recorded is `"unknown"`, never a guess. See
 * `docs/architecture/work-history.md`.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";

export const WORK_HISTORY_VERSION = 1;
/** Days a record is kept, counted from the end of its work. */
export const WORK_HISTORY_RETENTION_DAYS = 90;

export const WORK_HISTORY_LIMITS = Object.freeze({
  text: 240,
  url: 500,
  command: 300,
  steps: 200,
  runs: 40,
  commands: 40,
  /** Records one read returns, unless it asks for fewer. */
  defaultPage: 5,
  maxPage: 50,
});

/** What a field says when nobody recorded its value. */
export const UNKNOWN = "unknown";
export type Unknown = typeof UNKNOWN;

const known = <S extends Schema.Top>(schema: S) => Schema.Union([Schema.Literal(UNKNOWN), schema]);
const count = known(Schema.Int);
const text = Schema.String;

export const WORK_KINDS = ["build", "multi-review"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** `stopped`: its environment or record was deleted before it finished. */
export const WORK_OUTCOMES = ["completed", "failed", "cancelled", "stopped"] as const;
export type WorkOutcome = (typeof WORK_OUTCOMES)[number];

/** `superseded`: a restart of an earlier step made it history. */
export const WORK_STEP_RESULTS = [
  "completed",
  "passed",
  "failed",
  "incomplete",
  "cancelled",
  "skipped",
  "superseded",
  "unfinished",
  "unknown",
] as const;
export type WorkStepResult = (typeof WORK_STEP_RESULTS)[number];

const StepSchema = Schema.Struct({
  /** `setup`, `build`, `tests`, `review`, `consolidation`, `address-findings`, `verify`, `pr`, ... */
  step: text,
  /**
   * One-based round of the build. In a Multi Review only its Address Findings
   * turns and Test steps have a later one: a turn after a test run opens the next.
   */
  round: count,
  startedAt: text,
  endedAt: text,
  elapsedMs: count,
  /** Time its tests waited, for the machine and for their own run. Only test steps measure it. */
  waitedMs: count,
  result: Schema.Literals(WORK_STEP_RESULTS),
  /** Reviewers that worked side by side in this step. */
  reviewers: Schema.optionalKey(Schema.Int),
  /** The entry in `tests.runs` a test step ran. */
  runId: Schema.optionalKey(text),
});
export type WorkStep = typeof StepSchema.Type;

const TestCountsSchema = Schema.Struct({
  ran: count,
  passed: count,
  failed: count,
  skipped: count,
  /** The counts were cut short, so there were more tests than this. */
  partial: Schema.optionalKey(Schema.Boolean),
});

const TestCommandSchema = Schema.Struct({
  /** Its first line, reduced to a known tool with its flags and files, or a program's name. */
  command: text,
  result: Schema.Literals(WORK_STEP_RESULTS),
  exitCode: count,
  /** Everything it waited: for the machine, and for its own run's budget, resources and commands. */
  waitedMs: count,
  /**
   * The part of `waitedMs` spent in the machine's test queue. Optional only
   * because records written before it was measured lack it: every read gives
   * those `unknown` ({@link withMachineWaits}).
   */
  machineWaitMs: Schema.optionalKey(count),
  ranMs: count,
  tests: known(TestCountsSchema),
});
export type WorkTestCommand = typeof TestCommandSchema.Type;

const TestRunSchema = Schema.Struct({
  id: text,
  round: count,
  /** `long-check`: a slow check a step handed to the pipeline. */
  source: Schema.Literals(["tests", "long-check"]),
  startedAt: text,
  endedAt: text,
  elapsedMs: count,
  /** Added up over its commands, so commands that wait side by side count twice. */
  waitedMs: count,
  /** The machine's part of `waitedMs`; unknown when a command that waited has no known part. */
  machineWaitMs: Schema.optionalKey(count),
  /** Added up over its commands, like `waitedMs`. */
  ranMs: count,
  result: Schema.Literals(WORK_STEP_RESULTS),
  commands: Schema.Array(TestCommandSchema),
  /** Commands left out at the size limit. */
  omittedCommands: Schema.optionalKey(Schema.Int),
});
export type WorkTestRun = typeof TestRunSchema.Type;

/** The tests chosen for the change, where the work ran only those. */
const SelectedTestsSchema = Schema.Struct({
  files: Schema.Int,
  commands: Schema.Int,
  checks: Schema.Int,
  passed: Schema.Int,
  failed: Schema.Int,
  alreadyBroken: Schema.Int,
  skipped: Schema.Int,
  noResult: Schema.Int,
  /** Without a pass and reported as a gap, which does not hold the work. */
  gaps: Schema.optionalKey(Schema.Int),
  /** Test files the whole suite has. */
  suiteFiles: count,
});

const TicketSchema = Schema.Struct({
  id: text,
  /** The board's number, a Linear identifier or a GitHub issue number. */
  number: text,
  title: text,
});

const PullRequestSchema = Schema.Struct({
  url: text,
  state: Schema.Literals(["open", "merged", "closed", UNKNOWN]),
});

export const WorkRecordSchema = Schema.Struct({
  version: Schema.Literal(WORK_HISTORY_VERSION),
  kind: Schema.Literals(WORK_KINDS),
  id: text,
  projectId: text,
  environmentId: text,
  environmentName: text,
  ticket: known(TicketSchema),
  startedAt: text,
  endedAt: text,
  elapsedMs: count,
  outcome: Schema.Literals(WORK_OUTCOMES),
  /** The step it was on when it ended. */
  reachedStep: text,
  /** The kind of failure, never its text. */
  failureKind: Schema.optionalKey(text),
  rounds: count,
  /** When its tests ran: once after the fixes, or before every review. */
  testOrder: known(Schema.Literals(["after-fixes", "before-review"])),
  change: Schema.Struct({ files: count, additions: count, deletions: count }),
  /** Waiting of every test run, added up like a run's own; unknown when no run measured any. */
  waitedMs: count,
  /** The machine's part of `waitedMs`; unknown when a run that waited has no known part. */
  machineWaitMs: Schema.optionalKey(count),
  steps: Schema.Array(StepSchema),
  tests: Schema.Struct({
    runs: Schema.Array(TestRunSchema),
    selected: Schema.optionalKey(SelectedTestsSchema),
  }),
  /** Older steps and runs left out at the size limit. */
  omitted: Schema.optionalKey(Schema.Struct({ steps: Schema.Int, runs: Schema.Int })),
  /** `none`: it ended without one. */
  pullRequest: Schema.Union([Schema.Literals(["none", UNKNOWN]), PullRequestSchema]),
  /** When this record was first written. */
  recordedAt: text,
});
export type WorkRecord = typeof WorkRecordSchema.Type;

export const ListRecentWorkResultSchema = Schema.Struct({
  /** Newest first. */
  work: Schema.Array(WorkRecordSchema),
  /** Pass as `before` for the next page; absent on the last one. */
  nextBefore: Schema.optionalKey(text),
  retentionDays: Schema.Int,
});
export type ListRecentWorkResult = typeof ListRecentWorkResultSchema.Type;

export const isWorkRecord = Schema.is(WorkRecordSchema);

/**
 * A record as readers get it: one written before the machine's wait was
 * measured, here or on a connected machine with an older version, says
 * `unknown` for it, so that nobody takes the missing value for no wait.
 */
export function withMachineWaits(record: WorkRecord): WorkRecord {
  return {
    ...record,
    machineWaitMs: record.machineWaitMs ?? UNKNOWN,
    tests: {
      ...record.tests,
      runs: record.tests.runs.map((run) => ({
        ...run,
        machineWaitMs: run.machineWaitMs ?? UNKNOWN,
        commands: run.commands.map((command) => ({
          ...command,
          machineWaitMs: command.machineWaitMs ?? UNKNOWN,
        })),
      })),
    },
  };
}
