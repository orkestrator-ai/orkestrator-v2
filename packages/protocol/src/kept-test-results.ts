/**
 * What the tests of a build or Multi Review gave, kept after its environment is
 * deleted: each command's counts, duration and exit code, and the end of its
 * output. It lives as long as the work's record (`work-history.ts`).
 *
 * Unlike that record it holds output, so everything in it went through
 * `apps/backend/src/core/work-history/safe-output.ts` first: secrets are taken
 * out, only lines known to be results or errors stay, and little is kept.
 * Prompts and code never belong here. See
 * `docs/architecture/work-history.md`, "Kept test output".
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { WORK_KINDS } from "./work-history.js";

export const KEPT_TEST_RESULTS_VERSION = 1;

export const KEPT_TEST_RESULTS_LIMITS = Object.freeze({
  /** UTF-8 bytes kept of the end of one stream. */
  streamBytes: 4 * 1024,
  /** UTF-8 bytes of output one piece of work keeps; the oldest runs lose theirs first. */
  outputBytes: 128 * 1024,
  runs: 20,
  commands: 40,
  text: 600,
  /** Pieces of work one read returns. */
  page: 10,
});

const count = Schema.Int;

const KeptOutputSchema = Schema.Struct({
  /** The end of the stream; empty when the command printed nothing there. */
  stdout: Schema.String,
  stderr: Schema.String,
  /** Earlier output is not in it. */
  cut: Schema.optionalKey(Schema.Boolean),
  /** Why there is none: it could not be read, or room ran out. */
  missing: Schema.optionalKey(Schema.Literals(["unreadable", "limit"])),
});
export type KeptTestOutput = typeof KeptOutputSchema.Type;

const KeptCommandSchema = Schema.Struct({
  id: Schema.String,
  /** What is known to be harmless of the command line. */
  command: Schema.String,
  status: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: count,
  /** A format, lint or type check, not tests. */
  check: Schema.optionalKey(Schema.Boolean),
  /** `testCommandCountText`: "27 tests passed, ...", "No tests ran" or that it is unknown. */
  tests: Schema.String,
  /** It exited 0 without running a test, which is not a pass. */
  ranNone: Schema.optionalKey(Schema.Boolean),
  /** Absent while it was not read yet. */
  output: Schema.optionalKey(KeptOutputSchema),
});
export type KeptTestCommand = typeof KeptCommandSchema.Type;

const KeptRunSchema = Schema.Struct({
  id: Schema.String,
  startedAt: Schema.String,
  status: Schema.String,
  commands: Schema.Array(KeptCommandSchema),
});
export type KeptTestRun = typeof KeptRunSchema.Type;

export const KeptTestResultsSchema = Schema.Struct({
  version: Schema.Literal(KEPT_TEST_RESULTS_VERSION),
  kind: Schema.Literals(WORK_KINDS),
  id: Schema.String,
  projectId: Schema.String,
  environmentId: Schema.String,
  environmentName: Schema.String,
  ticketId: Schema.NullOr(Schema.String),
  /** When the work ended; null while it has not. */
  endedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  /** The tests that ran, and what else did (`test-results.ts`); null when there is no Test step. */
  headline: Schema.NullOr(Schema.String),
  facts: Schema.Array(Schema.String),
  /** No test ran, which is not a pass. */
  ranNone: Schema.optionalKey(Schema.Boolean),
  /** Why no test ran. */
  reason: Schema.optionalKey(Schema.String),
  /** Oldest first. */
  runs: Schema.Array(KeptRunSchema),
});
export type KeptTestResults = typeof KeptTestResultsSchema.Type;

export const isKeptTestResults = Schema.is(KeptTestResultsSchema);

export const ListKeptTestResultsSchema = Schema.Struct({
  /** Newest first; only work whose own record and environment are gone. */
  results: Schema.Array(KeptTestResultsSchema),
  /** Present when there are earlier results: the `before` that reads them. */
  nextBefore: Schema.optionalKey(Schema.String),
  retentionDays: Schema.Int,
});
export type ListKeptTestResults = typeof ListKeptTestResultsSchema.Type;
