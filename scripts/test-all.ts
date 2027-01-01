/**
 * Runs the whole test suite.
 *
 * Two levels of parallelism, because the suite is dominated by I/O waits (tests
 * that boot real backend processes, bind ports, and drive happy-dom) rather than
 * CPU:
 *
 *  1. **Within a group** — `bun test --parallel=N` runs test *files* across an
 *     explicitly bounded worker pool. This is where almost all of the win is.
 *     The Turbo group receives its bound through `ORKESTRATOR_TEST_WORKERS`
 *     rather than Turbo's `--` passthrough, which would be hashed into the
 *     dependency `build` tasks and split the build cache in two.
 *  2. **Across groups** — the workspace, root, bridge, and protocol checks are
 *     independent, so they run concurrently instead of one after another.
 *
 * Group output streams directly to a private per-group file while only a
 * bounded head and tail are retained in memory, with a marker where the middle
 * was left out. The detailed section at the end starts with the guard stage,
 * whose short output always prints, then gives every test group a banner and
 * the test counts from Bun's summary lines (summed across Turbo packages).
 * Passing groups print nothing more; failing groups print their head and tail,
 * then every Bun failure report seen anywhere in their output, and retain a
 * compressed artifact.
 *
 * Unlike the previous sequential runner this does **not** stop at the first
 * failing group: with concurrency the others have already run anyway, so
 * reporting every failure saves a second full run.
 *
 * Tests that wait on real processes, servers, or wall-clock time form the slow
 * tier (`test-tiers.ts`). The default run leaves them out; `mise run test:slow`
 * runs only them, and CI runs both through `mise run test:full`.
 *
 * Every run is split by contention class (`test-tiers.ts`). Contention-tolerant
 * groups, whose tests have no wall-clock budget a busy host could break, start
 * at once even while another worktree's suite runs. Contention-sensitive groups
 * (every slow-tier file, and the default-tier files listed as sensitive) wait
 * for free host capacity, and only one worktree's sensitive groups hold the
 * host at a time (see `test-admission.ts`); overlapping sensitive suites
 * slowed each other into timeouts.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createGzip } from "node:zlib";
import { createTestAdmission } from "./test-admission";
import {
  changedTestFiles,
  CLI_TEST_OWNER,
  loadTestSuiteOwners,
  isContentionSensitiveTestFile,
  ownerOf,
  rerunFlags,
  rootSuiteOwner,
  type ChangedTestSelection,
  type GitRunner,
} from "./test-files";
import {
  TEST_CONTENTION_ENV,
  TEST_CONTENTIONS,
  testTier,
  tierArguments,
  type TestContention,
  type TestTier,
} from "./test-tiers";
import {
  GUARD_STAGE_TEST_FILES,
  NODE_ONLY_TEST_ENV,
  ROOT_NODE_TEST_ENV,
  isRootNodeTestFile,
} from "./root-test-sets";
import { buildRootGroups, CONTENTION_SENSITIVE_SUFFIX } from "./root-test-groups";
import { junitReportFlags } from "./test-report-dir";
import { TEST_TEMP_SWEPT_ENV } from "../tests/temp-sweep";
import { sweepTestTempDirs } from "../tests/test-temp-sweeps";
import { checkGroupLimit, readTestWaitMs, TEST_WAIT_STATE_ENV } from "./test-wait-state";

const root = path.resolve(import.meta.dir, "..");

export interface CommandResult {
  status: number | null;
  infrastructureError?: boolean;
  /**
   * Bounded head and tail of combined stdout/stderr for the console summary
   * (see {@link headAndTailOutput}).
   */
  output?: string;
  /** Totals from Bun's summary lines; absent when the output had none. */
  testCounts?: TestCounts;
  /** Bun's report for each failing test, wherever it appeared in the output. */
  failureReports?: string[];
  /** Failures beyond {@link MAX_FAILURE_REPORTS}, counted but not kept. */
  omittedFailureReports?: number;
  /** Each test file Bun reported a failure in, with the Turbo task that ran it. */
  failingFiles?: FailingFile[];
  /** Complete output up to the explicit safety limit. */
  logPath?: string;
  outputBytes?: number;
  outputLimitExceeded?: boolean;
  /**
   * Which watchdog stopped the group: silence, its running limit
   * (`absolute`), or its limit on waiting for the machine.
   */
  timeoutReason?: "no-progress" | "absolute" | "waiting";
  /**
   * CPU the group's process tree used and the wall time that figure covers,
   * sampled while it ran (see {@link startGroupCpuSampler}). Present only when
   * the group asked for it with {@link TestGroup.measureCpu} and the platform
   * can measure; absent means unmeasured, never zero.
   */
  cpu?: { ms: number; spanMs: number };
  /** Average cores the group used, set by host admission for undisturbed groups. */
  observedCores?: number;
  /** Slots the group held while it ran, set together with {@link observedCores}. */
  reservedSlots?: number;
  /**
   * How long the group waited for the host scheduler to grant its ticket, or,
   * for a wrapped run that queues by itself, how long that run waited.
   * A group's `elapsedMs` includes this wait, so `elapsedMs - queuedMs` is the
   * time spent after admission, including repository verification.
   */
  queuedMs?: number;
}

export interface TestGroup {
  name: string;
  /** Repository-relative working directory; the repository root when absent. */
  cwd?: string;
  workers?: number;
  exclusive?: boolean;
  onSpawn?: (pid: number) => void;
  /** Sample the process tree's CPU use (Linux only); host admission sets this. */
  measureCpu?: boolean;
  command: string;
  args: string[];
  /** Extra variables layered over the inherited environment for this group. */
  env?: Record<string, string>;
  /** Absolute watchdog budget when this group is slower than a Bun suite. */
  timeoutMs?: number;
  /**
   * `false` when the group's failing files cannot be rerun alone from its
   * output: the changed-files group runs Bun in several package directories,
   * so its file headers are relative to whichever one reported them.
   */
  rerunFailingFiles?: false;
  /**
   * Wall-clock time (`Date.now()` milliseconds) at which admission gives up
   * queuing, without starting the child. It bounds the wait only: once
   * admitted, the group has its whole `timeoutMs`.
   */
  queueDeadline?: number;
  /**
   * Name of a group in the same run that must finish before this one starts.
   * The two then share one lane of the worker plan: the root group's DOM and
   * node invocations do when the plan gives root a single worker.
   */
  after?: string;
  /**
   * Name of a group in the same run that must finish before this one queues
   * for admission. Unlike {@link after}, the group then queues for its own
   * reservation: the contention-sensitive workspace group waits for the
   * tolerant one so their two Turbo builds never write the same outputs.
   */
  startsAfter?: string;
  /** Builds or reads the shared Turbo build outputs in this checkout. */
  workspaceBuild?: true;
  /**
   * The group's contention class (`test-tiers.ts`). `tolerant` groups start
   * without waiting for free CPU slots or the complete-run lock; anything
   * else, including an unmarked group, is contention-sensitive and queues for
   * both as before.
   */
  contention?: TestContention;
}

export interface TestAllDependencies {
  /** Runs one group to completion, capturing its output. */
  runGroup: (group: TestGroup, env: NodeJS.ProcessEnv) => Promise<CommandResult>;
  createAdmission?: typeof createTestAdmission;
  exists: (target: string) => boolean;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  root: string;
  /** Logical cores, used to size the per-group worker pools. */
  cores: number;
  log: (message: string) => void;
  /**
   * Runs the guard stage. Defaults to the real runner only with the real
   * group runner, so a substituted `runGroup` sees exactly the test groups.
   */
  runGuards?: (group: TestGroup, env: NodeJS.ProcessEnv) => Promise<CommandResult>;
  /**
   * Whether a failed run reruns each failing test file alone. Defaults to on
   * with the real group runner; `ORKESTRATOR_TEST_RERUN_FAILED=0` turns it off.
   */
  rerunFailedFiles?: boolean;
  /** Where and how a failing file of the task with this prefix reruns alone. */
  resolveRerun?: (taskPrefix: string) => RerunTarget | undefined;
  /**
   * The branch's own test files for an affected run. Defaults to reading Git
   * only with the real group runner; a substituted runner gets none, compared
   * against `main`.
   */
  changedTests?: (tier: TestTier) => ChangedTestSelection | { error: string };
  /**
   * Removes stale test temporary directories once for the whole run, so the
   * test-process preloads can skip their per-file sweeps
   * ({@link TEST_TEMP_SWEPT_ENV}). Defaults to the real sweep only with the
   * real group runner.
   */
  sweepTempDirs?: () => void;
}

export const TEST_LOG_DIRECTORY_ENV = "ORKESTRATOR_TEST_LOG_DIR";
export const TEST_MAX_OUTPUT_BYTES_ENV = "ORKESTRATOR_TEST_MAX_OUTPUT_BYTES";
export const TEST_NO_PROGRESS_TIMEOUT_MS_ENV = "ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS";
export const TEST_GROUP_TIMEOUT_MS_ENV = "ORKESTRATOR_TEST_GROUP_TIMEOUT_MS";
export const TEST_GROUP_WAIT_LIMIT_MS_ENV = "ORKESTRATOR_TEST_GROUP_WAIT_LIMIT_MS";
export const TEST_ALLOW_CONCURRENT_ENV = "ORKESTRATOR_TEST_ALLOW_CONCURRENT";
export const TEST_AFFECTED_ENV = "ORKESTRATOR_TEST_AFFECTED";
export const TEST_TIMINGS_DIRECTORY_ENV = "ORKESTRATOR_TEST_TIMINGS_DIR";
/**
 * `0` runs each tier as one set of groups, every group contention-sensitive,
 * as before contention classes existed. Anything else splits the run into
 * contention-tolerant and contention-sensitive groups ({@link buildRunGroups}).
 */
export const TEST_CONTENTION_SPLIT_ENV = "ORKESTRATOR_TEST_CONTENTION_SPLIT";
/**
 * Runs only one class of the split: `tolerant` or `sensitive`. CI gives each
 * half of the backend its own runner this way; unset runs both.
 */
export const TEST_GROUP_CONTENTION_ENV = "ORKESTRATOR_TEST_GROUP_CONTENTION";
/** Durations subdirectory of the contention-sensitive package groups. */
export const CONTENTION_SENSITIVE_TIMINGS_SUBDIRECTORY = "contention-sensitive";
export const INCLUDE_IOS_TESTS_ENV = "ORKESTRATOR_INCLUDE_IOS";
/** `1` skips the guard stage (`scripts/guards.ts`), for a rerun after it already passed. */
export const TEST_SKIP_GUARDS_ENV = "ORKESTRATOR_TEST_SKIP_GUARDS";
export const MAX_GROUP_OUTPUT_BYTES = 64 * 1024 * 1024;
export const MAX_GROUP_OUTPUT_TAIL_BYTES = 256 * 1024;
/**
 * Start of each group's output kept alongside the tail, so the console shows
 * how a group began (build steps, the first package tasks) as well as how it
 * ended.
 */
export const MAX_GROUP_OUTPUT_HEAD_BYTES = 32 * 1024;
export const MAX_FAILURE_REPORTS = 25;
/** Lines of the failing task's own output kept before each `(fail)` line. */
export const FAILURE_REPORT_CONTEXT_LINES = 40;
const MAX_FAILURE_REPORT_LINE_CHARS = 2_000;
/**
 * Longest line the console tail prints. One 179 KB line (a reporter's JSON in
 * an assertion message) cut the GitHub Actions log off there, hiding the
 * failure reports and summary after it. The full line stays in the group log.
 */
export const MAX_CONSOLE_TAIL_LINE_CHARS = 2_000;
/** Turbo's per-task prefix, such as `@orkestrator/web:test:workspace: `. */
const TASK_PREFIX = /^(@?[\w./-]+:[\w:-]+: )/;
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const MAX_TASK_PREFIXES = 64;

/**
 * Keeps Bun's report for each failing test, because a noisy group can push it
 * out of the output tail long before the group exits. Bun prints the error,
 * expectation and stack before the `(fail)` line, so each report is the
 * failing task's preceding lines plus that line. Turbo interleaves streamed
 * tasks, so context comes only from lines with the failing line's task prefix.
 */
/** A test file Bun reported a failure in: its path as Bun printed it, and the Turbo task prefix. */
export interface FailingFile {
  /** The Turbo task prefix (`@orkestrator/web:test:workspace: `), or `""` for a plain Bun group. */
  taskPrefix: string;
  /** Relative to the directory Bun ran in. */
  file: string;
}

/**
 * Bun's per-file header, printed before that file's failures: `src/a.test.ts:`.
 * Under GitHub Actions Bun wraps each file in a log group and prints the header
 * as `::group::src/a.test.ts:`; the marker is not part of the path.
 *
 * Text a test prints can look the same: an error that quotes a nested
 * `bun test`, say. So a match is only a candidate, which
 * {@link FailureReportCollector} checks. A name with a colon and a space
 * (`CommandFailedError: a.test.ts:`) is always such text.
 */
const BUN_FILE_HEADER = /^(?:::group::)?(?!.*:\s)(\S(?:.*\S)?\.(?:test|spec)\.[cm]?[jt]sx?):$/;
/** The test file a stack frame points into: `at <anonymous> (/repo/src/a.test.ts:12:3)`. */
const TEST_FILE_FRAME = /^\s+at (?:.*\()?([^()]*\.(?:test|spec)\.[cm]?[jt]sx?):\d+(?::\d+)?\)?$/;
/** Header lines remembered per task. */
const MAX_HEADER_CANDIDATES = 64;

/** A task's header lines, oldest first; the file of its last failure counts as the newest. */
interface HeaderCandidates {
  files: string[];
  /** The one a stack frame after the newest header or failure points into. */
  framed?: string;
}

/** Totals from Bun's end-of-run summary, summed over every Bun run in a group. */
export interface TestCounts {
  tests: number;
  files: number;
  pass: number;
  fail: number;
  skip: number;
  todo: number;
}

/** Bun's per-outcome summary line, such as ` 3190 pass`. */
const BUN_COUNT_LINE = /^\s*(\d+) (pass|fail|skip|todo)\s*$/;
/** Bun's closing line, such as `Ran 3201 tests across 412 files. [41.20s]`. */
const BUN_RAN_LINE = /^Ran (\d+) tests? across (\d+) files?/;

export class FailureReportCollector {
  readonly reports: string[] = [];
  omitted = 0;
  /** Bun's summary totals, summed across Turbo tasks; undefined until one is seen. */
  testCounts: TestCounts | undefined;
  /** Every file a `(fail)` line was reported under, in first-failure order, each once. */
  readonly failingFiles: FailingFile[] = [];
  private readonly headers = new Map<string, HeaderCandidates>();
  private readonly decoder = new StringDecoder("utf8");
  private readonly recent = new Map<string, string[]>();
  private lastReport: { prefix: string; index: number } | undefined;
  private partial = "";

  /**
   * `isTestFile` says whether a header line names a file of that task's suite.
   * Without it every header line counts.
   */
  constructor(
    private readonly isTestFile: (taskPrefix: string, file: string) => boolean = () => true,
  ) {}

  push(chunk: Buffer): void {
    const lines = (this.partial + this.decoder.write(chunk)).split("\n");
    this.partial = (lines.pop() ?? "").slice(-MAX_FAILURE_REPORT_LINE_CHARS);
    for (const line of lines) this.line(line);
  }

  finish(): void {
    const rest = this.partial + this.decoder.end();
    this.partial = "";
    if (rest) this.line(rest);
  }

  private line(raw: string): void {
    const line = raw
      .replace(ANSI_ESCAPE, "")
      .replace(/\r$/, "")
      .slice(0, MAX_FAILURE_REPORT_LINE_CHARS);
    const prefix = TASK_PREFIX.exec(line)?.[1] ?? "";
    const body = line.slice(prefix.length);
    this.countSummary(body);
    // Bun explains a timeout on the line after `(fail)`.
    if (this.lastReport?.prefix === prefix && /^\s*\^ this test timed out/.test(body)) {
      this.reports[this.lastReport.index] += `\n${line}`;
      return;
    }
    this.lastReport = undefined;
    // A line that only looks like a task prefix must not grow the map forever.
    const bucket = this.recent.has(prefix) || this.recent.size < MAX_TASK_PREFIXES ? prefix : "";
    const context = this.recent.get(bucket) ?? [];
    this.trackFile(bucket, prefix, body);
    if (body.startsWith("(fail) ")) {
      const file = this.failedFile(bucket);
      if (
        file &&
        !this.failingFiles.some((entry) => entry.taskPrefix === prefix && entry.file === file)
      )
        this.failingFiles.push({ taskPrefix: prefix, file });
      if (this.reports.length < MAX_FAILURE_REPORTS) {
        this.lastReport = { prefix, index: this.reports.length };
        this.reports.push([...context, line].join("\n"));
      } else {
        this.omitted += 1;
      }
      context.length = 0;
    } else {
      context.push(line);
      if (context.length > FAILURE_REPORT_CONTEXT_LINES) context.shift();
    }
    this.recent.set(bucket, context);
  }

  private trackFile(bucket: string, prefix: string, body: string): void {
    const header = BUN_FILE_HEADER.exec(body.trim())?.[1]?.replace(/^\.\//, "");
    const candidates = this.headers.get(bucket);
    if (header) {
      if (!this.isTestFile(prefix, header)) return;
      const files = [...(candidates?.files ?? []).filter((file) => file !== header), header];
      this.headers.set(bucket, { files: files.slice(-MAX_HEADER_CANDIDATES) });
      return;
    }
    const frame = candidates && TEST_FILE_FRAME.exec(body)?.[1];
    if (!frame) return;
    const framed = candidates.files
      .filter((file) => frame === file || frame.endsWith(`/${file}`))
      .sort((left, right) => right.length - left.length)[0];
    if (framed) candidates.framed = framed;
  }

  /**
   * The file a `(fail)` line belongs to. An error that quotes a header line is
   * followed by its own stack, so the last frame in a candidate decides; a
   * failure without one, such as a timeout, belongs to the newest header. The
   * other candidates stay: an error can quote a nested run's own `(fail)` line,
   * and the outer file's stack only comes after it.
   */
  private failedFile(bucket: string): string | undefined {
    const candidates = this.headers.get(bucket);
    if (!candidates) return undefined;
    const file = candidates.framed ?? candidates.files.at(-1)!;
    this.headers.set(bucket, {
      files: [...candidates.files.filter((entry) => entry !== file), file],
    });
    return file;
  }

  private countSummary(body: string): void {
    const count = BUN_COUNT_LINE.exec(body);
    const ran = count ? undefined : BUN_RAN_LINE.exec(body);
    if (!count && !ran) return;
    const totals = (this.testCounts ??= {
      tests: 0,
      files: 0,
      pass: 0,
      fail: 0,
      skip: 0,
      todo: 0,
    });
    if (count) {
      totals[count[2] as "pass" | "fail" | "skip" | "todo"] += Number(count[1]);
    } else if (ran) {
      totals.tests += Number(ran[1]);
      totals.files += Number(ran[2]);
    }
  }
}

/**
 * The console copy of a group's output: all of it when the kept head and tail
 * cover every byte, otherwise the head, a marker naming how much was left
 * out, and the tail. `head` holds the first bytes and `tail` the last bytes of
 * `totalBytes` bytes of output.
 */
export function headAndTailOutput(head: Buffer, tail: Buffer, totalBytes: number): string {
  if (totalBytes <= tail.byteLength) return tail.toString("utf8");
  if (totalBytes <= head.byteLength + tail.byteLength) {
    return Buffer.concat([head.subarray(0, totalBytes - tail.byteLength), tail]).toString("utf8");
  }
  const omitted = totalBytes - head.byteLength - tail.byteLength;
  return (
    `${head.toString("utf8")}\n[orkestrator-test-runner] … ${omitted} bytes of output omitted here; ` +
    "the group's complete log is kept with the failure artifacts listed at the end of a failing run.\n" +
    tail.toString("utf8")
  );
}

export function boundConsoleLines(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line.length > MAX_CONSOLE_TAIL_LINE_CHARS
        ? `${line.slice(0, MAX_CONSOLE_TAIL_LINE_CHARS)}… [${line.length - MAX_CONSOLE_TAIL_LINE_CHARS} more characters in the group log]`
        : line,
    )
    .join("\n");
}

/**
 * Watchdog budgets. Groups stream their child output live (see
 * `TURBO_GROUP_OUTPUT_FLAGS`), so a five-minute gap really does mean the group
 * stopped working.
 * The absolute deadline only catches a wedged run, never a slow one. On a
 * 4-core CI runner the workspace group runs its package tasks one at a time and
 * now takes close to 30 minutes, so CI raises it through
 * `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS`.
 */
export const DEFAULT_TEST_NO_PROGRESS_TIMEOUT_MS = 5 * 60 * 1_000;
export const DEFAULT_TEST_GROUP_TIMEOUT_MS = 30 * 60 * 1_000;
/**
 * How long a group may wait for the machine in all. The running limit above
 * leaves that wait out (`test-wait-state.ts`), so it needs a bound of its own.
 * A longer queue wait (`ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS`), as review
 * validation passes to the runs it starts, raises it: a nested run gives up first.
 */
export const DEFAULT_TEST_GROUP_WAIT_LIMIT_MS = 2 * 60 * 60 * 1_000;
/**
 * The aggregate prints only one line per finished group, so the gap after the
 * fast groups finish is as long as the slowest group runs. Wrapped in
 * `test:logged`, the aggregate is itself one watched group, and that silence
 * tripped the wrapper's no-progress watchdog on a healthy workspace group.
 * Each group keeps its own watchdogs; this line only proves the aggregate is
 * alive. It is capped at half the no-progress budget so a shortened budget is
 * still honoured.
 */
export const TEST_PROGRESS_HEARTBEAT_MS = 60 * 1_000;
/** iOS builds and boots a simulator, which is far slower than any Bun group. */
export const IOS_GROUP_TIMEOUT_MS = 60 * 60 * 1_000;
/**
 * The full browser suite in `test:logged`. On a busy host it is still passing
 * tests after 30 minutes: the default deadline cut off 12 runs in December
 * 2026, one at test 2,344 of 2,414. A stuck run still ends after
 * {@link DEFAULT_TEST_NO_PROGRESS_TIMEOUT_MS} without output.
 */
export const BROWSER_SUITE_TIMEOUT_MS = 90 * 60 * 1_000;
/**
 * Each group of a slow-tier run. On a busy 18-core Mac the default deadline cut
 * off the workspace and root groups in three of three runs on 2026-12-31, with
 * tests still passing: the backend had finished 249, 134 and 41 of its 280 slow
 * files. A stuck group still ends after {@link DEFAULT_TEST_NO_PROGRESS_TIMEOUT_MS}
 * without output.
 */
export const SLOW_TIER_GROUP_TIMEOUT_MS = 90 * 60 * 1_000;

/** The group `test:logged` runs its command as, with a longer deadline where that command needs one. */
export function loggedCommandGroup(name: string, command: string, args: string[]): TestGroup {
  const fullBrowserSuite =
    path.basename(command) === "mise" && args[0] === "run" && args[1] === "test:browser";
  return {
    name,
    command,
    args,
    ...(fullBrowserSuite ? { timeoutMs: BROWSER_SUITE_TIMEOUT_MS } : {}),
  };
}
export const TEST_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const TEST_LOG_DIRECTORY_PREFIX = "orkestrator-test-run.";
const TEST_LOG_SENTINEL = ".orkestrator-test-log";
const TEST_TIMINGS_DIRECTORY_PREFIX = "orkestrator-test-timings.";

function configuredPositiveInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const configured = Number(environment[name]);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : fallback;
}

function gitCommonDirectory(repositoryRoot: string): string {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : repositoryRoot;
}

function repositoryStateKey(repositoryRoot: string): string {
  return createHash("sha256").update(gitCommonDirectory(repositoryRoot)).digest("hex").slice(0, 20);
}

export function createTestTimingsDirectory(repositoryRoot: string): string {
  // Bun updates profiles in place. Linked worktrees can now execute the same
  // group concurrently, so their mutable timing files must not share a writer.
  const worktreeKey = createHash("sha256")
    .update(path.resolve(repositoryRoot))
    .digest("hex")
    .slice(0, 20);
  const directory = path.join(
    tmpdir(),
    `${TEST_TIMINGS_DIRECTORY_PREFIX}${repositoryStateKey(repositoryRoot)}.${worktreeKey}`,
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function safeLogName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "group"
  );
}

export function createTestLogDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), TEST_LOG_DIRECTORY_PREFIX));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(directory, TEST_LOG_SENTINEL),
    `${JSON.stringify({ version: 1, pid: process.pid, createdAt: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );
  return directory;
}

export async function pruneExpiredTestLogDirectories(now = Date.now()): Promise<void> {
  const entries = await readdir(tmpdir(), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TEST_LOG_DIRECTORY_PREFIX)) continue;
    const target = path.join(tmpdir(), entry.name);
    const sentinel = path.join(target, TEST_LOG_SENTINEL);
    const summary = path.join(target, "summary.json");
    const [sentinelText, summaryInfo] = await Promise.all([
      readFile(sentinel, "utf8").catch(() => ""),
      stat(summary).catch(() => null),
    ]);
    let createdAt: number;
    try {
      const parsed = JSON.parse(sentinelText) as { version?: unknown; createdAt?: unknown };
      if (parsed.version !== 1) continue;
      createdAt = typeof parsed.createdAt === "string" ? Date.parse(parsed.createdAt) : Number.NaN;
      if (!Number.isFinite(createdAt)) continue;
    } catch {
      continue;
    }
    const retentionTimestamp = summaryInfo?.mtimeMs ?? createdAt;
    if (now - retentionTimestamp < TEST_LOG_RETENTION_MS) continue;
    await rm(target, { recursive: true, force: true });
  }
}

/**
 * Process-group leaders for every group still running. Groups are spawned
 * detached, so they no longer share the runner's process group and no longer
 * receive the terminal's Ctrl+C. The runner has to relay it, and it can only do
 * that if it knows which trees are live.
 */
const liveGroupLeaders = new Set<number>();

function signalGroupLeader(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    // The tree may have exited between the caller's check and this signal.
  }
}

/**
 * Signals every live group's whole process tree. Exported so the interrupt
 * path and its test can reach the same trees the watchdogs do.
 */
export function terminateActiveGroups(signal: NodeJS.Signals = "SIGTERM"): number {
  const leaders = [...liveGroupLeaders];
  for (const pid of leaders) signalGroupLeader(pid, signal);
  return leaders.length;
}

/** Linux `USER_HZ`: `/proc/<pid>/stat` times are in 1/100 s on every mainstream architecture. */
const PROC_TICK_MS = 10;
export const GROUP_CPU_SAMPLE_INTERVAL_MS = 500;

/**
 * CPU milliseconds used so far by every live process whose process group is
 * `pgid`, including the CPU of descendants those processes already reaped
 * (`utime + stime + cutime + cstime` in `/proc/<pid>/stat`). Linux only: macOS
 * has no per-process reaped-children counter, so it returns undefined there, as
 * it does for anything unreadable. A process that exits and is reaped between
 * two reads may be counted twice for one sample (an overestimate, the safe
 * direction); CPU of processes that leave the group (`setsid`) is not counted.
 */
export function sampleGroupCpuMs(
  pgid: number,
  procRoot = "/proc",
  platform: NodeJS.Platform = process.platform,
): number | undefined {
  if (platform !== "linux") return undefined;
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return undefined;
  }
  let ticks = 0;
  let found = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let text: string;
    try {
      text = readFileSync(path.join(procRoot, entry, "stat"), "utf8");
    } catch {
      continue; // exited since the directory listing
    }
    // The command name may contain spaces and parentheses; fields follow the last ")".
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) !== pgid) continue;
    const used = [11, 12, 13, 14].map((index) => Number(fields[index]));
    if (used.some((value) => !Number.isSafeInteger(value) || value < 0)) continue;
    found = true;
    ticks += used[0]! + used[1]! + used[2]! + used[3]!;
  }
  return found ? ticks * PROC_TICK_MS : undefined;
}

/**
 * Samples a process group's cumulative CPU while it runs. The reading taken
 * after the group's leader exits is gone with the leader, so the result is the
 * highest cumulative reading and the time it was taken: CPU over that span is an
 * unbiased average, where dividing by the full wall time would undercount the
 * unsampled tail.
 */
export function startGroupCpuSampler(
  pgid: number,
  options: {
    read?: (pgid: number) => number | undefined;
    now?: () => number;
    intervalMs?: number;
  } = {},
): { stop: () => { ms: number; spanMs: number } | undefined } {
  const read = options.read ?? ((id: number) => sampleGroupCpuMs(id));
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  let best: { ms: number; at: number } | undefined;
  const sample = () => {
    try {
      const ms = read(pgid);
      if (ms !== undefined && (!best || ms >= best.ms)) best = { ms, at: now() };
    } catch {
      // Measurement is best effort and must never disturb the group.
    }
  };
  const timer = setInterval(sample, options.intervalMs ?? GROUP_CPU_SAMPLE_INTERVAL_MS);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      return best && best.at > startedAt ? { ms: best.ms, spanMs: best.at - startedAt } : undefined;
    },
  };
}

export function defaultRunGroup(group: TestGroup, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise((resolve) => {
    const logDirectory = env[TEST_LOG_DIRECTORY_ENV] || createTestLogDirectory();
    mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    const logPath = path.join(logDirectory, `${safeLogName(group.name)}.log`);
    const log = createWriteStream(logPath, { flags: "w", mode: 0o600 });
    const configuredLimit = Number(env[TEST_MAX_OUTPUT_BYTES_ENV]);
    const maxOutputBytes =
      Number.isSafeInteger(configuredLimit) && configuredLimit > 0
        ? configuredLimit
        : MAX_GROUP_OUTPUT_BYTES;
    const noProgressTimeoutMs = configuredPositiveInteger(
      env,
      TEST_NO_PROGRESS_TIMEOUT_MS_ENV,
      DEFAULT_TEST_NO_PROGRESS_TIMEOUT_MS,
    );
    const groupTimeoutMs = configuredPositiveInteger(
      env,
      TEST_GROUP_TIMEOUT_MS_ENV,
      group.timeoutMs ?? DEFAULT_TEST_GROUP_TIMEOUT_MS,
    );
    const groupWaitLimitMs = configuredPositiveInteger(
      env,
      TEST_GROUP_WAIT_LIMIT_MS_ENV,
      Math.max(
        DEFAULT_TEST_GROUP_WAIT_LIMIT_MS,
        configuredPositiveInteger(env, "ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS", 0),
      ),
    );
    const waitStatePath = `${logPath}.wait`;
    rmSync(waitStatePath, { force: true });
    const spawnedAt = performance.now();
    const elapsed = () => performance.now() - spawnedAt;
    const child = spawn(group.command, group.args, {
      cwd: group.cwd ? path.join(root, group.cwd) : root,
      // Always this group's own file, never one inherited from a wrapper: its
      // children must not report their waits to someone else's limit.
      env: { ...env, [TEST_WAIT_STATE_ENV]: waitStatePath },
      // Captured rather than inherited so concurrent groups do not interleave.
      stdio: ["ignore", "pipe", "pipe"],
      // A dedicated process group lets a watchdog terminate Bun/Turbo and all
      // workers or fixtures it spawned, rather than leaving descendants alive.
      detached: process.platform !== "win32",
    });
    // Only a detached child leads its own process group (not on Windows).
    const cpuSampler =
      group.measureCpu && child.pid && process.platform !== "win32"
        ? startGroupCpuSampler(child.pid)
        : undefined;
    if (child.pid) {
      liveGroupLeaders.add(child.pid);
      try {
        group.onSpawn?.(child.pid);
      } catch {
        signalGroupLeader(child.pid, "SIGKILL");
      }
    }

    let outputBytes = 0;
    let persistedBytes = 0;
    let outputLimitExceeded = false;
    let outputHead: Buffer = Buffer.alloc(0);
    let outputTail: Buffer = Buffer.alloc(0);
    /** Every byte the head and tail have seen, runner markers included. */
    let recordedBytes = 0;
    const failures = new FailureReportCollector(
      suiteTestFiles(packageRerunTargets(root), root, group.cwd),
    );
    let spawnError: Error | undefined;
    let logError: Error | undefined;
    let childStatus: number | null = 1;
    let childFinished = false;
    let logFinished = false;
    let resolved = false;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    let noProgressTimer: ReturnType<typeof setTimeout> | undefined;
    let absoluteTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutReason: CommandResult["timeoutReason"];

    /** Keeps the chunk in the head while it has room, and always in the tail. */
    const record = (chunk: Buffer) => {
      recordedBytes += chunk.byteLength;
      const headRoom = MAX_GROUP_OUTPUT_HEAD_BYTES - outputHead.byteLength;
      if (headRoom > 0) outputHead = Buffer.concat([outputHead, chunk.subarray(0, headRoom)]);
      outputTail =
        chunk.byteLength >= MAX_GROUP_OUTPUT_TAIL_BYTES
          ? chunk.subarray(chunk.byteLength - MAX_GROUP_OUTPUT_TAIL_BYTES)
          : Buffer.concat([outputTail, chunk]).subarray(-MAX_GROUP_OUTPUT_TAIL_BYTES);
    };
    const signalProcessTree = (signal: NodeJS.Signals) => {
      if (child.pid) signalGroupLeader(child.pid, signal);
      else child.kill(signal);
    };
    const terminate = (marker: string, reason?: CommandResult["timeoutReason"]) => {
      if (forceKill) return;
      timeoutReason = reason;
      const chunk = Buffer.from(`\n[orkestrator-test-runner] ${marker}\n`);
      if (!logError) log.write(chunk);
      record(chunk);
      signalProcessTree("SIGTERM");
      forceKill = setTimeout(() => signalProcessTree("SIGKILL"), 1_000);
      forceKill.unref();
    };
    const armNoProgressTimer = () => {
      if (noProgressTimer) clearTimeout(noProgressTimer);
      noProgressTimer = setTimeout(
        () =>
          terminate(
            `No output for ${noProgressTimeoutMs}ms; terminating the group process tree.`,
            "no-progress",
          ),
        noProgressTimeoutMs,
      );
      noProgressTimer.unref();
    };
    const consume = (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      outputBytes += chunk.byteLength;
      record(chunk);
      failures.push(chunk);
      armNoProgressTimer();
      if (outputLimitExceeded || logError) return;
      const remaining = maxOutputBytes - persistedBytes;
      if (remaining > 0) {
        const persisted = chunk.subarray(0, remaining);
        persistedBytes += persisted.byteLength;
        log.write(persisted);
      }
      if (chunk.byteLength > remaining || outputBytes > maxOutputBytes) {
        outputLimitExceeded = true;
        terminate(`Output exceeded ${maxOutputBytes} bytes; terminating the group process tree.`);
      }
    };
    child.stdout?.on("data", consume);
    child.stderr?.on("data", consume);
    armNoProgressTimer();
    // Counts running time only. A wrapped run reports how long it has waited
    // for the machine; when the limit seems reached, that wait is taken off
    // and the timer is set again for what is really left.
    const armAbsoluteTimer = (delayMs: number) => {
      absoluteTimer = setTimeout(() => {
        const elapsedMs = elapsed();
        const waitedMs = readTestWaitMs(waitStatePath, elapsedMs);
        const limit = checkGroupLimit({
          elapsedMs,
          waitedMs,
          runningLimitMs: groupTimeoutMs,
          waitingLimitMs: groupWaitLimitMs,
        });
        if (limit.state === "within") {
          armAbsoluteTimer(limit.checkAgainMs);
          return;
        }
        const waited = waitedMs > 0 ? ` (not counting ${Math.round(waitedMs)}ms of waiting)` : "";
        if (limit.state === "running-exceeded") {
          terminate(
            `Exceeded the ${groupTimeoutMs}ms group deadline${waited}; terminating the process tree.`,
            "absolute",
          );
        } else {
          terminate(
            `Waited more than ${groupWaitLimitMs}ms for the machine; terminating the process tree.`,
            "waiting",
          );
        }
      }, delayMs);
      absoluteTimer.unref();
    };
    armAbsoluteTimer(Math.min(groupTimeoutMs, groupWaitLimitMs));

    const maybeResolve = () => {
      if (resolved || !childFinished || !logFinished) return;
      resolved = true;
      if (forceKill) clearTimeout(forceKill);
      if (noProgressTimer) clearTimeout(noProgressTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
      const errors = [spawnError, logError]
        .filter((error): error is Error => Boolean(error))
        .map((error) => error.message);
      failures.finish();
      const cpu = cpuSampler?.stop();
      const waitedMs = Math.round(readTestWaitMs(waitStatePath, elapsed()));
      rmSync(waitStatePath, { force: true });
      resolve({
        status: outputLimitExceeded || timeoutReason || errors.length > 0 ? 1 : childStatus,
        output: boundConsoleLines(
          `${headAndTailOutput(outputHead, outputTail, recordedBytes)}${errors.length ? `\n${errors.join("\n")}` : ""}`.trim(),
        ),
        ...(failures.testCounts ? { testCounts: failures.testCounts } : {}),
        failureReports: failures.reports,
        failingFiles: failures.failingFiles,
        omittedFailureReports: failures.omitted,
        logPath,
        outputBytes,
        outputLimitExceeded,
        timeoutReason,
        infrastructureError: errors.length > 0 || childStatus === null,
        ...(cpu ? { cpu } : {}),
        ...(waitedMs > 0 ? { queuedMs: waitedMs } : {}),
      });
    };
    const finishChild = (status: number | null) => {
      if (childFinished) return;
      childFinished = true;
      childStatus = status;
      signalProcessTree("SIGKILL");
      if (child.pid) liveGroupLeaders.delete(child.pid);
      if (forceKill) clearTimeout(forceKill);
      if (noProgressTimer) clearTimeout(noProgressTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
      if (!logError) log.end();
      maybeResolve();
    };

    log.once("finish", () => {
      logFinished = true;
      maybeResolve();
    });
    log.once("error", (error) => {
      logError = error;
      logFinished = true;
      terminate("The group log failed; terminating the group process tree.");
      maybeResolve();
    });

    child.once("error", (error) => {
      spawnError = error;
      finishChild(1);
    });
    child.once("close", (code) => {
      finishChild(code);
    });
  });
}

export type CompletedGroup = {
  group: TestGroup;
  result: CommandResult;
  elapsedMs: number;
};

/** One line with the group's Bun test totals, or a note that it printed none. */
export function formatTestCounts(counts: TestCounts | undefined): string {
  if (!counts) return "Tests: no Bun test summary in this group's output";
  return (
    `Tests: ${counts.tests} across ${counts.files} files — ${counts.pass} pass, ` +
    `${counts.fail} fail, ${counts.skip} skip, ${counts.todo} todo`
  );
}

/** Lists every failing test a group reported, including any the tail lost. */
function logFailureReports(
  dependencies: Pick<TestAllDependencies, "log">,
  groupName: string,
  result: CommandResult,
): void {
  const reports = result.failureReports ?? [];
  const omitted = result.omittedFailureReports ?? 0;
  if (reports.length === 0 && omitted === 0) return;
  const count = reports.length + omitted;
  dependencies.log(
    `\n--- Failing tests in ${groupName}: ${count}${omitted ? ` (first ${reports.length} shown)` : ""} ---`,
  );
  for (const report of reports) dependencies.log(`${report}\n`);
}

export async function finalizeTestLogs(
  logDirectory: string | undefined,
  completed: readonly CompletedGroup[],
  succeeded: boolean,
): Promise<string | undefined> {
  if (!logDirectory) return undefined;
  await mkdir(logDirectory, { recursive: true, mode: 0o700 });

  const groups = [];
  for (const entry of completed) {
    let artifact: string | undefined;
    let artifactError: string | undefined;
    if (entry.result.logPath) {
      if (!existsSync(entry.result.logPath)) {
        artifactError = `Log file unavailable during finalization: ${entry.result.logPath}`;
      } else {
        try {
          if (succeeded) {
            await unlink(entry.result.logPath);
          } else {
            artifact = `${entry.result.logPath}.gz`;
            await pipeline(
              createReadStream(entry.result.logPath),
              createGzip({ level: 1 }),
              createWriteStream(artifact, { mode: 0o600 }),
            );
            await unlink(entry.result.logPath);
          }
        } catch (error) {
          artifactError = error instanceof Error ? error.message : String(error);
          if (artifact) await rm(artifact, { force: true }).catch(() => undefined);
          artifact = undefined;
        }
      }
    }
    groups.push({
      name: entry.group.name,
      status: entry.result.status ?? 1,
      elapsedMs: entry.elapsedMs,
      // Host-admission wait inside elapsedMs, so a slow run shows whether it
      // waited or ran slowly; slots and cores only for a measured, undisturbed
      // run (Linux).
      queuedMs: entry.result.queuedMs,
      reservedSlots: entry.result.reservedSlots,
      observedCores:
        entry.result.observedCores === undefined
          ? undefined
          : Math.round(entry.result.observedCores * 100) / 100,
      outputBytes: entry.result.outputBytes ?? 0,
      outputLimitExceeded: entry.result.outputLimitExceeded ?? false,
      timeoutReason: entry.result.timeoutReason,
      infrastructureError: entry.result.infrastructureError ?? false,
      artifact: artifact ? path.basename(artifact) : undefined,
      artifactError,
    });
  }
  await writeFile(
    path.join(logDirectory, "summary.json"),
    `${JSON.stringify(
      {
        version: 1,
        succeeded: succeeded && groups.every((group) => !group.artifactError),
        groups,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return logDirectory;
}

const defaultDependencies: TestAllDependencies = {
  runGroup: defaultRunGroup,
  exists: existsSync,
  platform: process.platform,
  env: process.env,
  root,
  cores: availableParallelism(),
  log: (message) => process.stdout.write(`${message}\n`),
};

/**
 * Splits the available cores across the concurrent groups and the package tasks
 * inside the workspace Turbo group.
 *
 * Left to itself each Bun test group would spawn one worker per core, so the
 * three worker-consuming groups would oversubscribe the machine threefold —
 * tolerable on an 18-core workstation, liable to thrash a 2-core CI runner.
 * The protocol check does not allocate a Bun test worker pool. Backend and
 * desktop integration suites run in their own packages, so the backend package
 * is the slowest single task; package tasks get a second worker as soon as the
 * budget allows, and the root group (renderer and repository-contract tests)
 * takes what remains.
 */
export interface WorkerPlan {
  /** Bun workers used by each active workspace package task. */
  workspace: number;
  /**
   * Bun workers for the backend package task, which replaces one of the
   * concurrent workspace slots. It runs Node-preloaded integration suites,
   * not happy-dom UI workers, so it sits outside the UI worker budget.
   */
  backend: number;
  /** Maximum workspace package tasks Turbo may execute at once. */
  workspaceConcurrency: number;
  root: number;
  bridges: number;
}

/**
 * UI suites retain a substantial happy-dom/React graph per worker. On larger
 * developer machines, matching every logical core can exhaust memory while the
 * root and bridge groups are alive alongside Turbo's package tasks. Keep a
 * measured amount of parallelism without allowing core count alone to multiply
 * the suite's peak heap indefinitely.
 */
export const MAX_AGGREGATE_TEST_WORKERS = 8;

/**
 * The bridge suites are ~50 files. A single worker made that group the long pole
 * of the whole run, so it gets a hard floor rather than a proportional share:
 * within `MAX_AGGREGATE_TEST_WORKERS` every proportional share of 20% rounds
 * down to one, which is how the floor was silently lost.
 */
export const MIN_BRIDGE_WORKERS = 2;

/** root(1) + bridges(2) + workspace(1) + protocol(1). */
export const MIN_AGGREGATE_TEST_WORKERS = 1 + MIN_BRIDGE_WORKERS + 1 + 1;

/**
 * The env var carrying the planned per-package worker count into the Turbo
 * group. It is deliberately *not* passed after Turbo's `--` separator: turbo
 * folds passthrough arguments into the hash of the requested task **and its
 * dependencies**, so the workspace `build` and `test` tasks would compute different
 * `build` hashes and re-run `bun check && vite build` on every alternation.
 *
 * turbo.json declares it under `test:workspace.passThroughEnv`, which forwards
 * it in strict env mode while keeping it out of the hash.
 */
export const WORKSPACE_WORKERS_ENV = "ORKESTRATOR_TEST_WORKERS";
/** Overrides {@link WORKSPACE_WORKERS_ENV} for the backend package only. */
export const BACKEND_WORKERS_ENV = "ORKESTRATOR_BACKEND_TEST_WORKERS";

/**
 * The backend package is the long pole of the default tier. Its subprocess and
 * wall-clock suites now run in the slow tier, so the rest gets a larger pool.
 */
export const MAX_BACKEND_TEST_WORKERS = 4;
/** Real-process suites retain their qualified two-worker ceiling. */
export const MAX_SLOW_BACKEND_TEST_WORKERS = 2;
/**
 * Bun workers per package when a run selects only the non-backend workspace
 * packages (the CI `workspace` shard, alone on its runner). They then run one
 * package at a time, so this is also the group's whole reservation and
 * matches the backend package's default maximum.
 */
export const MAX_WORKSPACE_ALONE_TEST_WORKERS = 4;
export const ALLOW_MISSING_PROTOCOL_BINARY_ENV = "CODEX_PROTOCOL_CHECK_ALLOW_MISSING_BINARY";

/**
 * Selects which groups a run starts: a comma-separated list of
 * {@link TEST_GROUP_KEYS}. Unset runs every group. CI spreads the suite over
 * several runners with one selection per job, because on one four-core runner
 * the groups slowed each other past their per-test timeouts.
 *
 * `backend` and `workspace` split the workspace group: `workspace` is every
 * workspace package except the backend. Selecting both runs the combined group.
 */
export const TEST_GROUPS_ENV = "ORKESTRATOR_TEST_GROUPS";
export const TEST_GROUP_KEYS = [
  "backend",
  "workspace",
  "root",
  "bridges",
  "codex-protocol",
] as const;
export type TestGroupKey = (typeof TEST_GROUP_KEYS)[number];

export function selectedTestGroups(env: NodeJS.ProcessEnv): ReadonlySet<TestGroupKey> {
  const value = env[TEST_GROUPS_ENV];
  if (value === undefined || value.trim() === "") return new Set(TEST_GROUP_KEYS);
  const keys = value
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  const unknown = keys.filter((key) => !(TEST_GROUP_KEYS as readonly string[]).includes(key));
  // A typo must not quietly run less than was asked for.
  if (unknown.length > 0 || keys.length === 0) {
    throw new Error(
      `${TEST_GROUPS_ENV} must list groups from ${TEST_GROUP_KEYS.join(", ")}; got "${value}"`,
    );
  }
  return new Set(keys as TestGroupKey[]);
}

/** The contention class this run is limited to, or `undefined` for both. */
export function selectedGroupContention(env: NodeJS.ProcessEnv): TestContention | undefined {
  const value = env[TEST_GROUP_CONTENTION_ENV]?.trim();
  if (!value) return undefined;
  const contention = TEST_CONTENTIONS.find((entry) => entry === value);
  if (!contention) {
    throw new Error(
      `${TEST_GROUP_CONTENTION_ENV} must be one of ${TEST_CONTENTIONS.join(", ")}; got "${value}"`,
    );
  }
  // Unsplit groups carry both classes, so there is no half to select.
  if (env[TEST_CONTENTION_SPLIT_ENV] === "0") {
    throw new Error(`${TEST_GROUP_CONTENTION_ENV} needs ${TEST_CONTENTION_SPLIT_ENV} left on`);
  }
  return contention;
}

/** Workspace packages other than the backend, in the combined group's filter order. */
const WORKSPACE_PACKAGES_BEFORE_BACKEND = ["@orkestrator/web"];
/** Each workspace package's directory, for selecting its contention-sensitive files. */
const WORKSPACE_PACKAGE_DIRECTORIES: Readonly<Record<string, string>> = {
  "@orkestrator/web": "apps/web",
  "@orkestrator/backend": "apps/backend",
  "@orkestrator/desktop": "apps/desktop",
  "@orkestrator/web-public": "apps/web-public",
  orkestrator: "packages/cli",
  "@orkestrator/protocol": "packages/protocol",
  "@orkestrator/toolchain": "packages/toolchain",
};
const WORKSPACE_PACKAGES_AFTER_BACKEND = [
  "@orkestrator/desktop",
  "@orkestrator/web-public",
  "orkestrator",
  "@orkestrator/protocol",
  "@orkestrator/toolchain",
];

/**
 * Output and failure handling shared by the Turbo groups.
 *
 * Both output flags keep task output streaming, which the no-progress watchdog
 * depends on. An `errors-only` output mode would buffer a whole run, and Turbo's
 * default `--log-order=auto` becomes `grouped` whenever it detects CI, holding
 * each task's output until the task exits. On a four-core CI runner the backend
 * package runs on one worker for far longer than the watchdog budget, so
 * grouped output got a healthy run killed on every push.
 *
 * `--continue=dependencies-successful` stops one failing package from
 * cancelling its siblings, so a single run reports every failure. A task whose
 * own dependency failed still does not start.
 */
export const TURBO_GROUP_OUTPUT_FLAGS = [
  "--output-logs=new-only",
  "--log-order=stream",
  "--continue=dependencies-successful",
];

export function planWorkers(cores: number, tier: TestTier = "default"): WorkerPlan {
  // Size the base plan from logical cores, with a minimum of one per group.
  // This budget excludes the backend override computed below.
  const budget = Math.min(
    MAX_AGGREGATE_TEST_WORKERS,
    Math.max(
      MIN_AGGREGATE_TEST_WORKERS,
      Number.isFinite(cores) ? Math.floor(cores) : MIN_AGGREGATE_TEST_WORKERS,
    ),
  );
  const bridges = MIN_BRIDGE_WORKERS;
  // Two package tasks at a time keep the React-heavy workspace tests from
  // multiplying peak heap.
  const workspaceConcurrency = budget >= 8 ? 2 : 1;
  const workspace = budget >= 6 ? 2 : 1;
  // Root gets what the budget leaves after the protocol check, the bridges and
  // the workspace slots: two workers on a seven-core host, one elsewhere,
  // including every host of eight cores or more. That is deliberate. The
  // workspace group is the long pole there, and moving a workspace slot to
  // root made the run slower, not faster: on a 16-core host root fell from
  // 137 s to 44 s but web and backend then ran one after the other and the
  // workspace group grew from 274 s to 460 s (2026-12-06, efficiency item 1005:
  // `git show 57152c1e1:plans/efficiency/1005-validation-plan-and-tooling.md`).
  // Higher base budgets repeatedly starved subprocess fixtures and produced
  // SIGTERM/SIGSEGV UI-worker crashes.
  const root = Math.max(1, budget - 1 - bridges - workspace * workspaceConcurrency);
  const backend = Math.max(
    workspace,
    Math.min(
      tier === "default" ? MAX_BACKEND_TEST_WORKERS : MAX_SLOW_BACKEND_TEST_WORKERS,
      Number.isFinite(cores) ? Math.floor(cores / 3) : 0,
    ),
  );
  return { workspace, backend, workspaceConcurrency, root, bridges };
}

/**
 * The guard stage: the repository-wide guards (`mise run guards`). It runs
 * before any test group is admitted, so a broken guard fails a run in seconds
 * instead of after the long groups. It needs no host admission: one process,
 * a few seconds, like `mise run lint`, and queueing it behind another
 * worktree's suite would defeat the point of running it first.
 */
export const GUARD_STAGE: TestGroup = {
  name: "guards",
  workers: 1,
  command: "bun",
  args: ["scripts/guards.ts"],
  // A healthy run takes seconds; this only catches a wedged one.
  timeoutMs: 5 * 60 * 1_000,
};

export { GUARD_STAGE_TEST_FILES } from "./root-test-sets";

/** Whether this run starts with the guard stage: it stands in for root-group checks. */
export function runsGuardStage(
  env: NodeJS.ProcessEnv,
  tier: TestTier,
  selection: ReadonlySet<TestGroupKey>,
): boolean {
  return env[TEST_SKIP_GUARDS_ENV] !== "1" && tier !== "slow" && selection.has("root");
}

/**
 * Root test discovery. A bare `tests` is a Bun substring filter and also
 * matches packages/*\/tests. Explicit relative paths confine discovery to the
 * repository's root tests and prevent package build/test races.
 */
export const ROOT_TEST_PATHS = [
  "./tests",
  "./e2e/agent-testing/agent-tab-requests-support.test.ts",
  "./e2e/agent-testing/artifact-sanitizer.test.ts",
  "./e2e/agent-testing/invoke-request.test.ts",
  "./e2e/agent-testing/renderer-error-entry.test.ts",
  "./e2e/agent-testing/turn-diagnosis.test.ts",
  "./e2e/agent-testing/client-outage-support.test.ts",
  "./e2e/agent-testing/transcript-read-bytes-support.test.ts",
  "./e2e/agent-testing/bearer-terminal-stream-support.test.ts",
  "./e2e/agent-testing/background-tab-reconnect-support.test.ts",
  "./e2e/agent-testing/design-live-usage.test.ts",
  "./e2e/agent-testing/design-live-heartbeat.test.ts",
  "./e2e/agent-testing/paused-interactions-live-support.test.ts",
  "./e2e/agent-testing/mcp-apply-live-support.test.ts",
  "./e2e/agent-testing/mcp-apply-live-safety.test.ts",
  "./e2e/agent-testing/idle-observation-live-support.test.ts",
  "./e2e/agent-testing/idle-observation-fake-claude.test.ts",
  "./e2e/agent-testing/idle-observation-fake-codex.test.ts",
  "./e2e/agent-testing/idle-observation-fake-pi.test.ts",
  "./e2e/agent-testing/idle-observation-fake-models.test.ts",
  "./e2e/agent-testing/idle-observation-container-rebuild.test.ts",
  "./e2e/agent-testing/steer-inactive-fake-claude.test.ts",
  "./e2e/agent-testing/steer-inactive-live-support.test.ts",
  "./e2e/agent-testing/steer-missed-live-support.test.ts",
  "./e2e/agent-testing/mcp-fake-model.test.ts",
  "./e2e/agent-testing/coordinator-mail-tiles.test.ts",
  "./e2e/agent-testing/bridge-builds-setup.test.ts",
  "./e2e/agent-testing/packaged-electron-app.test.ts",
  "./e2e/agent-testing/published-backend-support.test.ts",
  "./e2e/agent-testing/process-tree.test.ts",
  "./e2e/agent-testing/session-history-environment.test.ts",
  "./e2e/agent-testing/network-churn-report.test.ts",
  "./e2e/agent-testing/electron-startup-recovery.test.ts",
  "./e2e/agent-testing/electron-startup-recovery-live-support.test.ts",
  "./e2e/agent-testing/terminal-visible-text.test.ts",
  "./e2e/agent-testing/browser-test.test.ts",
  "./e2e/agent-testing/gateway-front.test.ts",
  "./e2e/agent-testing/slow-link-support.test.ts",
  "./e2e/agent-testing/stream-window-check.test.ts",
  "./e2e/agent-testing/invoke-observer.test.ts",
  "./e2e/agent-testing/artifact-sanitizing-reporter.test.ts",
  "./e2e/agent-testing/step-times-report.test.ts",
  "./e2e/agent-testing/electron-display-setup.test.ts",
  "./e2e/agent-testing/web-annotations-native-captures.test.ts",
  "./e2e/agent-testing/web-annotations-support.test.ts",
  "./e2e/agent-testing/electron-startup-dialogs.test.ts",
  "./e2e/agent-testing/window-focus-loss.test.ts",
  "./e2e/agent-testing/native-window-resize.test.ts",
  "./e2e/agent-testing/fake-anthropic-model.test.ts",
  "./e2e/agent-testing/interaction-timing-reducer.test.ts",
  "./e2e/agent-testing/request-waterfall.test.ts",
  "./e2e/agent-testing/refused-login-model.test.ts",
  "./e2e/agent-testing/failed-turn-bell-support.test.ts",
  "./e2e/agent-testing/schedules-two-backends-support.test.ts",
  "./e2e/agent-testing/seeded-entry-port-lease.test.ts",
  "./e2e/agent-testing/remote-bandwidth-meter.test.ts",
  "./e2e/agent-testing/remote-bandwidth-qualification.test.ts",
  "./e2e/agent-testing/auto-pipeline-fake-model.test.ts",
  "./e2e/agent-testing/auto-pipeline-prompt-reads.test.ts",
  "./e2e/agent-testing/profile-restart-args.test.ts",
  "./e2e/agent-testing/multi-review-scale-support.test.ts",
  "./e2e/agent-testing/coordinator-routing-fake-model.test.ts",
  "./e2e/agent-testing/coordinator-surfaces-fake-model.test.ts",
  "./e2e/agent-testing/coordinator-node-mail-fake-model.test.ts",
  "./e2e/agent-testing/federation-two-profile-support.test.ts",
  "./e2e/agent-testing/coordinator-restart-fake-model.test.ts",
  "./e2e/agent-testing/suborks-fake-model-script.test.ts",
  "./e2e/agent-testing/suborks-fake-model.test.ts",
  "./e2e/agent-testing/suborks-live-checks.test.ts",
  "./e2e/agent-testing/coordinator-notice-fake-model-script.test.ts",
  "./e2e/agent-testing/coordinator-gap-tools-fake-model.test.ts",
  "./e2e/agent-testing/pi-profile-settings.test.ts",
  "./e2e/agent-testing/coordinator-slow-remote-support.test.ts",
  "./e2e/agent-testing/container-fake-claude-api.test.ts",
  "./e2e/agent-testing/container-fake-claude-install.test.ts",
  "./e2e/agent-testing/container-fake-claude-review-api.test.ts",
  "./e2e/agent-testing/container-fake-codex-review-api.test.ts",
  "./e2e/agent-testing/container-real-engines-live-support.test.ts",
  "./e2e/agent-testing/claude-warm-runtime-support.test.ts",
  "./e2e/agent-testing/opencode-fake-provider.test.ts",
  "./e2e/agent-testing/mcp-probe-server.integration.test.ts",
  "./e2e/agent-testing/recovery-copy-reads.test.ts",
  // Slow tier (`*.integration.test.ts`): spawns the real backend-store.ts helper.
  "./e2e/agent-testing/coordinator-live-account-fixtures.integration.test.ts",
  "./test-fixtures/agent-project/server.test.ts",
];

/**
 * What an affected run (`mise run test:changed`) compares against: Bun's
 * import-graph selection and Turbo's affected packages both measure changes
 * from `base`, and `changedTestFiles` run by explicit path.
 */
export interface AffectedRun {
  base: string;
  /** Repository-relative test files the branch changed or added. */
  changedTestFiles: readonly string[];
}

/** Name of the group that runs the branch's own test files by explicit path. */
export const CHANGED_TEST_FILES_GROUP = "changed test files";

/** The per-file count block `scripts/test-files.ts` prints last, or undefined. */
export function focusedFileSummary(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const start = output.lastIndexOf("Focused test files (");
  if (start === -1) return undefined;
  const end = output.indexOf("\n", output.indexOf("Focused tests: ", start));
  return output.slice(start, end === -1 ? undefined : end).trimEnd();
}
/** Group key that runs a changed test file's owning suite. */
function changedFileGroupKey(directory: string): TestGroupKey {
  if (directory === ".") return "root";
  if (directory === "apps/backend") return "backend";
  if (directory.startsWith("bridges/")) return "bridges";
  return "workspace";
}

export function buildConcurrentGroups(
  cores: number,
  /** `true` compares against `main`, as before a base was resolved. */
  affectedRun: boolean | AffectedRun = false,
  timingsDirectory?: string,
  /** Which test files run; package scripts read the same tier from the environment. */
  tier: TestTier = "default",
  selection: ReadonlySet<TestGroupKey> = new Set(TEST_GROUP_KEYS),
  /** The guard stage runs first, so the root group leaves out the files it ran. */
  afterGuardStage = false,
  env: NodeJS.ProcessEnv = {}, // Its ORKESTRATOR_TEST_REPORT_DIR makes root runs write JUnit.
  /**
   * One contention class of the tier (`test-tiers.ts`), or the whole tier as
   * unmarked groups. The tolerant class also carries the protocol check;
   * the sensitive class of a tier that has tolerant
   * files names its groups with {@link CONTENTION_SENSITIVE_SUFFIX}.
   */
  contention?: TestContention,
): TestGroup[] {
  // Sensitive files keep the qualified real-process worker ceilings of the
  // slow tier; tolerant ones the default tier's.
  const planTier: TestTier =
    contention === "sensitive" ? "slow" : contention === "tolerant" ? "default" : tier;
  const workers = planWorkers(cores, planTier);
  // Groups may queue on tiny hosts, but no individual child may exceed the
  // capacity it reserves. The plan's minimum worker floor is not a grant.
  const capacity = Math.max(1, Math.floor(cores) || 1);
  workers.root = Math.min(capacity, workers.root);
  workers.bridges = Math.min(capacity, workers.bridges);
  const withBackend = selection.has("backend");
  const withWorkspace = selection.has("workspace");
  // Alone on a host (a CI shard), the backend need not leave room for the
  // other groups; one core stays free for Turbo and the build.
  if (withBackend && selection.size === 1) {
    workers.backend = Math.min(
      planTier === "default" ? MAX_BACKEND_TEST_WORKERS : MAX_SLOW_BACKEND_TEST_WORKERS,
      Math.max(1, capacity - 1),
    );
  }
  // The same holds for the other workspace packages: on a four-core shard the
  // shared plan gave web and its siblings one worker each, run one after
  // another, while three cores idled.
  if (withWorkspace && selection.size === 1) {
    workers.workspace = Math.min(MAX_WORKSPACE_ALONE_TEST_WORKERS, Math.max(1, capacity - 1));
  }
  const workspaceConcurrency = withBackend && withWorkspace ? workers.workspaceConcurrency : 1;
  // The backend task occupies one of the concurrent workspace slots.
  const workspaceReservation = Math.min(
    capacity,
    withBackend
      ? workers.backend + workers.workspace * (workspaceConcurrency - 1)
      : workers.workspace,
  );
  // A tier with tolerant files gives its sensitive groups distinct names, and
  // protocol check runs once, with the tolerant groups.
  const sensitiveOfSplitTier = contention === "sensitive" && tier !== "slow";
  // Such a sensitive group runs only the packages that have sensitive files,
  // so a tier with few of them pays for no extra Turbo task or Bun start.
  const hasSensitiveFiles = (directory: string) =>
    tierArguments(tier, root, directory, ["."], "sensitive") !== undefined;
  const workspacePackages = [
    ...(withWorkspace ? WORKSPACE_PACKAGES_BEFORE_BACKEND : []),
    ...(withBackend ? ["@orkestrator/backend"] : []),
    ...(withWorkspace ? WORKSPACE_PACKAGES_AFTER_BACKEND : []),
  ].filter(
    (name) => !sensitiveOfSplitTier || hasSensitiveFiles(WORKSPACE_PACKAGE_DIRECTORIES[name]!),
  );
  const bridgeDirectories = sensitiveOfSplitTier
    ? readdirSync(path.join(root, "bridges"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `bridges/${entry.name}`)
        .filter(hasSensitiveFiles)
    : undefined;
  const affected = affectedRun !== false;
  const base = affectedRun === false ? undefined : affectedRun === true ? "main" : affectedRun.base;
  const owners = affectedRun === false || affectedRun === true ? [] : loadTestSuiteOwners(root);
  const suffix = sensitiveOfSplitTier ? CONTENTION_SENSITIVE_SUFFIX : "";
  const marked = contention ? { contention } : {};
  const contentionEnv: Record<string, string> = contention
    ? { [TEST_CONTENTION_ENV]: contention }
    : {};
  // Bun rewrites a package's durations file in place; the sensitive groups of
  // the same packages keep theirs apart instead of overwriting each other's.
  const timingsEnv: Record<string, string> =
    sensitiveOfSplitTier && timingsDirectory
      ? {
          [TEST_TIMINGS_DIRECTORY_ENV]: path.join(
            timingsDirectory,
            CONTENTION_SENSITIVE_TIMINGS_SUBDIRECTORY,
          ),
        }
      : {};
  const changedFiles = (
    affectedRun === false || affectedRun === true ? [] : affectedRun.changedTestFiles
  )
    .map((file) => ({ file, owner: ownerOf(file, owners, rootSuiteOwner()) }))
    .filter(({ owner }) => selection.has(changedFileGroupKey(owner.directory)));
  // Both root sweeps exclude every root file already assigned a focused run.
  const rootChangedFiles = changedFiles
    .filter(({ owner }) => owner.directory === ".")
    .map(({ file }) => file);
  const changedArguments = base
    ? [
        `--changed=${base}`,
        // Bun's import-graph selection may rightly find nothing to run; the
        // branch's own test files are checked by the changed-files group.
        "--pass-with-no-tests",
        ...rootChangedFiles.map((file) => `--path-ignore-patterns=${file}`),
      ]
    : [];
  // Turbo's `--affected` compares against `main` unless told otherwise.
  const turboAffectedEnv: Record<string, string> =
    base && base !== "main" ? { TURBO_SCM_BASE: base } : {};
  const guardStageIgnores = afterGuardStage
    ? GUARD_STAGE_TEST_FILES.map((file) => `--path-ignore-patterns=${file}`)
    : [];
  // The DOM and node sets of the root group (V-7, scripts/root-test-groups.ts).
  const rootGroups = selection.has("root")
    ? buildRootGroups(
        tier,
        tierArguments(tier, root, ".", ROOT_TEST_PATHS, contention),
        workers.root,
        (name, parallel) => [
          ...guardStageIgnores,
          "--only-failures",
          // One dot per finished test keeps the no-progress watchdog following
          // real progress while passing output stays hidden (test-progress-dots.ts).
          "--dots",
          ...changedArguments,
          ...(timingsDirectory
            ? ["--timings", path.join(timingsDirectory, `${name}.json`), "--update-timings"]
            : []),
          `--parallel=${parallel}`,
          ...junitReportFlags(env, `root-${name}`, root),
        ],
        contention,
      )
    : [];
  const focusedFiles = changedFiles.filter(
    ({ file, owner }) =>
      contention === undefined ||
      isContentionSensitiveTestFile(file, owner) === (contention === "sensitive"),
  );
  const cliFiles = focusedFiles.filter(({ owner }) => owner.directory === CLI_TEST_OWNER);
  const otherFiles = focusedFiles.filter(({ owner }) => owner.directory !== CLI_TEST_OWNER);
  const focusedGroup = (files: typeof focusedFiles, workspaceBuild: boolean): TestGroup | false =>
    files.length > 0 && {
      // Every file runs explicitly from its own suite and must report tests.
      // Only the CLI lane waits for workspace builds, even in a mixed class.
      name:
        CHANGED_TEST_FILES_GROUP + (workspaceBuild && otherFiles.length ? " (CLI)" : "") + suffix,
      ...marked,
      ...(workspaceBuild ? { workspaceBuild: true } : {}),
      workers: Math.min(capacity, 4, files.length),
      command: "bun",
      args: ["scripts/test-files.ts", ...files.map(({ file }) => file)],
      rerunFailingFiles: false,
    };
  const workspaceName =
    (withBackend && withWorkspace
      ? "workspace (web, backend, desktop, web-public, cli, protocol, toolchain)"
      : withBackend
        ? "backend"
        : "workspace (web, desktop, web-public, cli, protocol, toolchain)") + suffix;
  const groups: (TestGroup | false | undefined)[] = [
    focusedGroup(otherFiles, false),
    focusedGroup(cliFiles, true),
    workspacePackages.length > 0 && {
      name: workspaceName,
      ...marked,
      workspaceBuild: true,
      workers: workspaceReservation,
      command: "bunx",
      args: [
        "turbo",
        "run",
        "build",
        "test:workspace",
        "--cwd",
        ".",
        ...workspacePackages.map((name) => `--filter=${name}`),
        `--concurrency=${workspaceConcurrency}`,
        ...TURBO_GROUP_OUTPUT_FLAGS,
        "--summarize",
        ...(affected ? ["--affected"] : []),
      ],
      env: {
        [WORKSPACE_WORKERS_ENV]: String(workers.workspace),
        [BACKEND_WORKERS_ENV]: String(workers.backend),
        ...turboAffectedEnv,
        ...contentionEnv,
        ...timingsEnv,
      },
    },
    ...rootGroups,
    selection.has("bridges") &&
      (bridgeDirectories === undefined || bridgeDirectories.length > 0) && {
        // Bridges use a separate Turbo task without a build dependency, which
        // preserves the previous cold-run shape. The task is declared
        // `"cache": false`: replaying a stored pass would let this group report
        // success having executed nothing, and a suite with a live flake register
        // cannot afford a green that proves only that the inputs are unchanged.
        // Turbo runs each script from its own package, so the scripts carry the
        // root `bunfig.toml` preloads explicitly.
        name: `bridges${suffix}`,
        ...marked,
        workers: workers.bridges,
        command: "bunx",
        args: [
          "turbo",
          "run",
          "test:bridge",
          "--cwd",
          ".",
          ...(bridgeDirectories === undefined
            ? ["--filter=./bridges/*"]
            : bridgeDirectories.map((directory) => `--filter=./${directory}`)),
          `--concurrency=${workers.bridges}`,
          ...TURBO_GROUP_OUTPUT_FLAGS,
          "--summarize",
          ...(affected ? ["--affected"] : []),
        ],
        env: { [WORKSPACE_WORKERS_ENV]: "1", ...turboAffectedEnv, ...contentionEnv, ...timingsEnv },
      },
    selection.has("codex-protocol") &&
      tier !== "slow" &&
      !sensitiveOfSplitTier && {
        // Always validates the committed TypeScript lockfile. On developer
        // machines with the pinned binary it additionally regenerates and checks
        // the full TypeScript + JSON Schema contract. Minimal CI environments may
        // lack that managed binary, so the generator has an explicit offline
        // fallback for this pipeline only.
        name: "codex protocol lockfile",
        // A generator and a comparison, with no wall-clock budget of its own.
        ...(contention ? { contention: "tolerant" as const } : {}),
        workers: 1,
        command: "mise",
        args: ["run", "codex:protocol:check"],
        env: { [ALLOW_MISSING_PROTOCOL_BINARY_ENV]: "1" },
      },
  ];
  return groups
    .filter((group): group is TestGroup => Boolean(group))
    .map((group) =>
      tier === "slow" ? { ...group, timeoutMs: SLOW_TIER_GROUP_TIMEOUT_MS } : group,
    );
}

/**
 * Every group of one aggregate run. Split (the default), a tier with tolerant
 * files runs them in contention-tolerant groups that start at once, and its
 * contention-sensitive files in separate groups that wait for a quiet host;
 * the slow tier has only sensitive groups. Unsplit, the tier runs as one set
 * of unmarked groups, all of which wait, as before contention classes.
 */
export function buildRunGroups(
  split: boolean,
  cores: number,
  affectedRun: boolean | AffectedRun = false,
  timingsDirectory?: string,
  tier: TestTier = "default",
  selection: ReadonlySet<TestGroupKey> = new Set(TEST_GROUP_KEYS),
  afterGuardStage = false,
  env: NodeJS.ProcessEnv = {},
  /** Only this class of a split run, or both. */
  only?: TestContention,
): TestGroup[] {
  const build = (contention?: TestContention) =>
    buildConcurrentGroups(
      cores,
      affectedRun,
      timingsDirectory,
      tier,
      selection,
      afterGuardStage,
      env,
      contention,
    );
  const groups = !split
    ? build()
    : [
        ...(tier === "slow" || only === "sensitive" ? [] : build("tolerant")),
        ...(only === "tolerant" ? [] : build("sensitive")),
      ];
  // Admission shares resources within a cohort. Order all the output consumers
  // in this run explicitly, with workspace builds before focused CLI builds.
  const outputConsumers = groups.filter((group) => group.workspaceBuild);
  const ordered = [
    ...outputConsumers.filter((group) => group.rerunFailingFiles !== false),
    ...outputConsumers.filter((group) => group.rerunFailingFiles === false),
  ];
  for (let i = 1; i < ordered.length; i++) ordered[i]!.startsAfter = ordered[i - 1]!.name;
  return groups;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

/** `0` turns off rerunning failing test files alone after a failed run. */
export const TEST_RERUN_FAILED_ENV = "ORKESTRATOR_TEST_RERUN_FAILED";
/** At most this many failing files are rerun; a broken change fails many more. */
export const MAX_RERUN_FILES = 10;
/** All reruns together stop starting new files after running this long. */
export const RERUN_TIME_BUDGET_MS = 10 * 60 * 1_000;
/** All reruns together wait at most this long for host capacity. */
export const RERUN_WAIT_BUDGET_MS = 10 * 60 * 1_000;
/** One rerun file's own deadline. */
export const RERUN_FILE_TIMEOUT_MS = 5 * 60 * 1_000;

/** The directory a failing file reruns from and the Bun flags its suite passes. */
export interface RerunTarget {
  /** Repository-relative package directory, `.` for the root group. */
  directory: string;
  flags: string[];
}

export { rerunFlags };

/** Resolves Turbo task prefixes to workspace and bridge packages of `repositoryRoot`. */
export function packageRerunTargets(
  repositoryRoot: string,
): (taskPrefix: string) => RerunTarget | undefined {
  let packages: Map<string, { directory: string; scripts: Record<string, string> }> | undefined;
  const load = () => {
    packages = new Map();
    for (const parent of ["apps", "packages", "bridges"]) {
      let entries: string[] = [];
      try {
        entries = readdirSync(path.join(repositoryRoot, parent));
      } catch {
        continue;
      }
      for (const entry of entries) {
        try {
          const manifest = JSON.parse(
            readFileSync(path.join(repositoryRoot, parent, entry, "package.json"), "utf8"),
          ) as { name?: string; scripts?: Record<string, string> };
          if (manifest.name)
            packages.set(manifest.name, {
              directory: `${parent}/${entry}`,
              scripts: manifest.scripts ?? {},
            });
        } catch {
          // Not a package.
        }
      }
    }
    return packages;
  };
  return (taskPrefix) => {
    if (taskPrefix === "") return { directory: ".", flags: ["--parallel=1"] };
    const task = /^(.+):(test:workspace|test:bridge): $/.exec(taskPrefix);
    if (!task) return undefined;
    const found = (packages ?? load()).get(task[1]!);
    const script = found?.scripts[task[2]!];
    return found && script ? { directory: found.directory, flags: rerunFlags(script) } : undefined;
  };
}

/**
 * Whether a header line names a file of the suite that printed it. A task the
 * runner has no suite for is not judged: the rerun reports it by name.
 */
export function suiteTestFiles(
  resolve: (taskPrefix: string) => RerunTarget | undefined,
  repositoryRoot: string,
  groupDirectory = ".",
): (taskPrefix: string, file: string) => boolean {
  return (taskPrefix, file) => {
    const directory = taskPrefix === "" ? groupDirectory : resolve(taskPrefix)?.directory;
    return directory === undefined || existsSync(path.resolve(repositoryRoot, directory, file));
  };
}

/**
 * After a failed run, reruns each failing test file alone, once, and says
 * which passed alone (a load flake to record) and which failed alone (a real
 * failure). Bounded by {@link MAX_RERUN_FILES}, {@link RERUN_TIME_BUDGET_MS} of
 * running and, separately, {@link RERUN_WAIT_BUDGET_MS} of waiting for host
 * capacity (see {@link TestGroup.queueDeadline}).
 * It only classifies: the run's exit status stays the failure.
 */
async function rerunFailingFiles(
  failedGroups: readonly CompletedGroup[],
  resolve: (taskPrefix: string) => RerunTarget | undefined,
  run: (group: TestGroup) => Promise<CommandResult>,
  log: (message: string) => void,
): Promise<CompletedGroup[]> {
  const targets: { file: string; group: TestGroup }[] = [];
  for (const { group, result } of failedGroups) {
    if (group.rerunFailingFiles === false) {
      log(`Not rerunning ${group.name} alone: its files also run in their own suites.`);
      continue;
    }
    const files = result.failingFiles ?? [];
    if (files.length === 0) {
      log(`No failing test file identified in ${group.name}; nothing to rerun there.`);
      continue;
    }
    for (const { taskPrefix, file } of files) {
      const target = resolve(taskPrefix);
      const repositoryFile = path.posix.normalize(
        target ? path.posix.join(target.directory, file) : file,
      );
      if (!target) {
        log(`Cannot rerun ${repositoryFile} alone: no suite for "${taskPrefix.trim()}".`);
        continue;
      }
      targets.push({
        file: repositoryFile,
        group: {
          name: `rerun ${repositoryFile}`,
          workers: 1,
          cwd: target.directory === "." ? undefined : target.directory,
          command: "bun",
          args: ["test", `./${file.replace(/^\.\//, "")}`, ...target.flags],
          // A node-set root file reruns the way it ran: without the DOM preload.
          ...(target.directory === "." && isRootNodeTestFile(repositoryFile)
            ? { env: { ...ROOT_NODE_TEST_ENV } }
            : {}),
        },
      });
    }
  }
  if (targets.length === 0) return [];
  const chosen = targets.slice(0, MAX_RERUN_FILES);
  log(
    `\n--- Rerunning each failing test file alone, once (${chosen.length} of ${targets.length}${targets.length > chosen.length ? `; at most ${MAX_RERUN_FILES}` : ""}) ---`,
  );
  // Two budgets, so a busy host cannot use up the time the files have to run.
  let runningLeft = RERUN_TIME_BUDGET_MS;
  let waitingLeft = RERUN_WAIT_BUDGET_MS;
  const completed: CompletedGroup[] = [];
  for (const { file, group } of chosen) {
    if (runningLeft <= 0 || waitingLeft <= 0) {
      log(
        runningLeft <= 0
          ? `NOT RERUN     ${file}: the ${formatDuration(RERUN_TIME_BUDGET_MS)} rerun budget is spent`
          : `NOT RERUN     ${file}: earlier reruns waited ${formatDuration(RERUN_WAIT_BUDGET_MS)} for host capacity`,
      );
      continue;
    }
    const fileStartedAt = Date.now();
    const result = await run({
      ...group,
      timeoutMs: Math.min(RERUN_FILE_TIMEOUT_MS, runningLeft),
      queueDeadline: fileStartedAt + waitingLeft,
    });
    const elapsedMs = Date.now() - fileStartedAt;
    const waitedMs = Math.min(elapsedMs, result.queuedMs ?? 0);
    waitingLeft -= waitedMs;
    runningLeft -= elapsedMs - waitedMs;
    completed.push({ group, result, elapsedMs });
    const incomplete =
      result.infrastructureError || result.timeoutReason || result.outputLimitExceeded;
    log(
      incomplete
        ? `INCOMPLETE    ${file} (${formatDuration(elapsedMs)}): the rerun did not finish; no verdict`
        : result.status === 0
          ? `PASSED ALONE  ${file} (${formatDuration(elapsedMs)}): likely a load flake. Record it in docs/tests/flaky-tests (search the group indexes for it first); never skip or loosen it`
          : `FAILED ALONE  ${file} (${formatDuration(elapsedMs)}): a real failure; fix it`,
    );
  }
  log("The run still fails: passing alone classifies a failure, it does not excuse it.");
  return completed;
}

function gitRunner(repositoryRoot: string): GitRunner {
  return (args) => {
    const result = spawnSync("git", args, {
      cwd: repositoryRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? "" };
  };
}

export async function runAllTests(overrides: Partial<TestAllDependencies> = {}): Promise<number> {
  const dependencies = { ...defaultDependencies, ...overrides };
  const usesDefaultRunner = dependencies.runGroup === defaultRunGroup;
  const affected = dependencies.env[TEST_AFFECTED_ENV] === "1";
  let tier: TestTier;
  let selection: ReadonlySet<TestGroupKey>;
  let onlyContention: TestContention | undefined;
  let admission: ReturnType<typeof createTestAdmission> | undefined;
  try {
    tier = testTier(dependencies.env);
    selection = selectedTestGroups(dependencies.env);
    onlyContention = selectedGroupContention(dependencies.env);
    if (usesDefaultRunner || dependencies.createAdmission)
      admission = (dependencies.createAdmission ?? createTestAdmission)(
        dependencies.root,
        dependencies.env,
        dependencies.log,
        {
          // Affected runs are small; complete runs queue behind each other.
          exclusiveSuite: !affected && dependencies.env[TEST_ALLOW_CONCURRENT_ENV] !== "1",
        },
      );
  } catch (error) {
    dependencies.log(`INCOMPLETE: ${error instanceof Error ? error.message : String(error)}`);
    return 75;
  }
  const runGroup = (group: TestGroup, env: NodeJS.ProcessEnv) =>
    admission
      ? admission.run(group, (admitted) => dependencies.runGroup(admitted, env))
      : dependencies.runGroup(group, env);

  // Groups run detached, in their own process groups, so the terminal's Ctrl+C
  // reaches this runner and nothing else. Without a relay the suite's children
  // would outlive it, keep holding ports, and race the next run that the now
  // ownerless lease no longer blocks.
  const interruptSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  let interrupted = false;
  const handleInterrupt = (signal: NodeJS.Signals) => {
    interrupted = true;
    // Before the signal: afterwards nothing is left to measure.
    admission?.measureBeforeStop();
    const trees = terminateActiveGroups("SIGTERM");
    dependencies.log(`\nReceived ${signal}; terminating ${trees} group process tree(s)…`);
    // Anything still alive after the grace period is not going to exit on its
    // own. A second Ctrl+C bypasses all of this: the handlers are one-shot.
    setTimeout(() => terminateActiveGroups("SIGKILL"), 2_000).unref();
    admission?.cancel();
    process.exitCode = 130;
  };
  const interruptListeners = new Map<NodeJS.Signals, () => void>();
  if (usesDefaultRunner) {
    for (const signal of interruptSignals) {
      const listener = () => handleInterrupt(signal);
      interruptListeners.set(signal, listener);
      process.once(signal, listener);
    }
  }

  const running = new Map<string, number>();
  const heartbeatMs = Math.min(
    TEST_PROGRESS_HEARTBEAT_MS,
    Math.max(
      1,
      Math.floor(
        configuredPositiveInteger(
          dependencies.env,
          TEST_NO_PROGRESS_TIMEOUT_MS_ENV,
          DEFAULT_TEST_NO_PROGRESS_TIMEOUT_MS,
        ) / 2,
      ),
    ),
  );
  const heartbeat = setInterval(() => {
    if (running.size === 0) return;
    const now = Date.now();
    const names = Array.from(
      running,
      ([name, since]) => `${name} (${formatDuration(now - since)})`,
    );
    dependencies.log(`STILL RUNNING ${names.join(", ")}`);
  }, heartbeatMs);
  heartbeat.unref();

  try {
    // A substituted runner owns no real logs. Keep simulated runner tests out
    // of unrelated host filesystem cleanup (which can outlive their deadline).
    if (usesDefaultRunner) await pruneExpiredTestLogDirectories().catch(() => undefined);
    const timingsDirectory =
      dependencies.env[TEST_TIMINGS_DIRECTORY_ENV] ||
      (usesDefaultRunner ? createTestTimingsDirectory(dependencies.root) : undefined);
    const runGuards = dependencies.runGuards ?? (usesDefaultRunner ? defaultRunGroup : undefined);
    const guardStage = runGuards !== undefined && runsGuardStage(dependencies.env, tier, selection);
    let affectedRun: boolean | AffectedRun = false;
    if (affected) {
      const changedTests =
        dependencies.changedTests ??
        (usesDefaultRunner
          ? (selectedTier: TestTier) =>
              changedTestFiles(
                dependencies.root,
                selectedTier,
                ROOT_TEST_PATHS,
                gitRunner(dependencies.root),
              )
          : undefined);
      const changed = changedTests?.(tier);
      if (!changed) {
        affectedRun = true;
      } else if ("error" in changed) {
        dependencies.log(`INCOMPLETE: cannot select changed test files: ${changed.error}`);
        return 75;
      } else {
        affectedRun = { base: changed.base, changedTestFiles: changed.files };
        dependencies.log(
          `Changes measured from ${changed.baseRef} (merge base ${changed.base.slice(0, 12)}).`,
        );
        dependencies.log(
          changed.files.length > 0
            ? `Changed test files, run by path (each must run at least one test):\n${changed.files.map((file) => `  ${file}`).join("\n")}`
            : "No changed test files on this branch; only the affected suites run.",
        );
        if (changed.slowSkipped.length > 0)
          dependencies.log(
            `Changed slow-tier test files left out (run them with \`mise run test:files -- <path>\`):\n${changed.slowSkipped.map((file) => `  ${file}`).join("\n")}`,
          );
      }
    }
    const split = dependencies.env[TEST_CONTENTION_SPLIT_ENV] !== "0";
    const groups = buildRunGroups(
      split,
      admission?.capacity.workers ?? dependencies.cores,
      affectedRun,
      timingsDirectory,
      tier,
      selection,
      guardStage,
      dependencies.env,
      onlyContention,
    );
    if (split && timingsDirectory && usesDefaultRunner)
      mkdirSync(path.join(timingsDirectory, CONTENTION_SENSITIVE_TIMINGS_SUBDIRECTORY), {
        recursive: true,
        mode: 0o700,
      });
    if (groups.length === 0) {
      dependencies.log(
        `INCOMPLETE: ${TEST_GROUPS_ENV}="${dependencies.env[TEST_GROUPS_ENV]}" selects no ${tier}-tier${onlyContention ? ` contention-${onlyContention}` : ""} test groups`,
      );
      return 75;
    }
    const configuredLogDirectory = dependencies.env[TEST_LOG_DIRECTORY_ENV];
    const logDirectory = usesDefaultRunner
      ? configuredLogDirectory || createTestLogDirectory()
      : undefined;
    const sanitizedEnvironment = { ...dependencies.env };
    // Runtime diagnostic flags change assertion inputs and must not leak from a
    // development profile into an authoritative aggregate test run.
    delete sanitizedEnvironment.ORKESTRATOR_BRIDGE_DEBUG;
    // Bun only defaults NODE_ENV to "test" when it is unset. An inherited
    // "production" (for example from an agent session launched by the packaged
    // app) loads React's production build, which has no `act`, and fails every
    // component test in groups that Turbo does not already filter.
    delete sanitizedEnvironment.NODE_ENV;
    delete sanitizedEnvironment[NODE_ONLY_TEST_ENV];
    // Only the aggregate's package groups select a contention class.
    delete sanitizedEnvironment[TEST_CONTENTION_ENV];
    // This run's own selection; a test that starts another aggregate has none.
    delete sanitizedEnvironment[TEST_GROUP_CONTENTION_ENV];
    // Test builds must stay unstamped and share their cache across commits,
    // even when the caller is running inside a stamped build environment.
    delete sanitizedEnvironment.ORKESTRATOR_BUILD_COMMIT;
    const runEnvironment: NodeJS.ProcessEnv = { ...sanitizedEnvironment };
    delete runEnvironment.ORKESTRATOR_VALIDATION_SCHEDULER_STATE;
    delete runEnvironment.ORKESTRATOR_VALIDATION_HEAD_REF;
    delete runEnvironment.ORKESTRATOR_VALIDATION_RESOURCES;
    if (logDirectory) runEnvironment[TEST_LOG_DIRECTORY_ENV] = logDirectory;
    // Every workspace and bridge package script reads this to name its own
    // durations file, so it has to reach the group environments, not just the
    // root group's argument list.
    if (timingsDirectory) runEnvironment[TEST_TIMINGS_DIRECTORY_ENV] = timingsDirectory;
    // The three stale-directory sweeps the test preloads run (git config,
    // worktree and private TMPDIR leftovers) need to run once per run, not
    // once per test file (V-10). They never throw; the marker is set only
    // after they ran, so a run that skipped them leaves the preloads sweeping.
    const sweepTempDirs =
      dependencies.sweepTempDirs ??
      (usesDefaultRunner ? () => void sweepTestTempDirs() : undefined);
    delete runEnvironment[TEST_TEMP_SWEPT_ENV];
    if (sweepTempDirs) {
      sweepTempDirs();
      runEnvironment[TEST_TEMP_SWEPT_ENV] = "1";
    }

    const guardResults: CompletedGroup[] = [];
    if (guardStage && runGuards) {
      dependencies.log(
        `Running the guard stage first (\`mise run guards\`; ${TEST_SKIP_GUARDS_ENV}=1 skips it)…`,
      );
      const guardStartedAt = Date.now();
      running.set(GUARD_STAGE.name, guardStartedAt);
      const result = await runGuards(GUARD_STAGE, runEnvironment).finally(() =>
        running.delete(GUARD_STAGE.name),
      );
      const completed = { group: GUARD_STAGE, result, elapsedMs: Date.now() - guardStartedAt };
      guardResults.push(completed);
      const status = result.status ?? 1;
      const incomplete =
        result.infrastructureError || result.timeoutReason || result.outputLimitExceeded;
      dependencies.log(
        `${incomplete ? "INCOMPLETE" : status === 0 ? "PASS" : "FAIL"} ${GUARD_STAGE.name} (${formatDuration(completed.elapsedMs)})`,
      );
      if (status !== 0) {
        if (result.output) dependencies.log(result.output.trimEnd());
        if (result.timeoutReason)
          dependencies.log(`Guard stage watchdog fired (${result.timeoutReason}).`);
        dependencies.log(
          `\nThe guard stage failed, so no test group was started. Fix the failures above ` +
            `(\`mise run guards\` reruns only them in seconds), or set ${TEST_SKIP_GUARDS_ENV}=1 ` +
            "to run the test groups anyway.",
        );
        const artifacts = await finalizeTestLogs(logDirectory, guardResults, false);
        if (artifacts) dependencies.log(`Failure artifacts: ${artifacts}`);
        return status;
      }
    }

    dependencies.log(
      `Running ${groups.length} ${affected ? "affected " : ""}${tier}-tier test groups concurrently…`,
    );
    if (split) {
      const tolerant = groups.filter((group) => group.contention === "tolerant").length;
      dependencies.log(
        `${tolerant} contention-tolerant group(s) start at once; ${groups.length - tolerant} contention-sensitive group(s) wait for free host capacity (scripts/test-tiers.ts).`,
      );
    }
    if (tier === "default") {
      dependencies.log(
        "Slow-tier tests (real processes, servers, or wall-clock waits) are not included; run them with `mise run test:slow`.",
      );
    }
    const startedAt = Date.now();
    let completedCount = 0;

    const execute = (group: TestGroup) =>
      dependencies.runGroup(group, { ...runEnvironment, ...group.env });
    const finishGroup = (completed: CompletedGroup) => {
      const { group, result, elapsedMs } = completed;
      completedCount += 1;
      const incomplete =
        result.infrastructureError || result.timeoutReason || result.outputLimitExceeded;
      const observed =
        result.observedCores !== undefined && result.reservedSlots !== undefined
          ? `, observed ${result.observedCores.toFixed(1)} cores of ${result.reservedSlots} slots`
          : "";
      dependencies.log(
        `${incomplete ? "INCOMPLETE" : result.status === 0 ? "PASS" : "FAIL"} ${group.name} finished (${completedCount}/${groups.length}, ${formatDuration(elapsedMs)}${observed})`,
      );
      return completed;
    };
    const runTestGroup = async (group: TestGroup, next?: TestGroup): Promise<CompletedGroup[]> => {
      const groupStartedAt = Date.now();
      running.set(group.name, groupStartedAt);
      let firstResult: CompletedGroup | undefined;
      let nextResult: CompletedGroup | undefined;
      const executeLane = async (admitted: TestGroup): Promise<CommandResult> => {
        const first = await execute(admitted);
        if (!next || interrupted) return first;
        running.delete(group.name);
        firstResult = finishGroup({ group, result: first, elapsedMs: Date.now() - groupStartedAt });
        const nextStartedAt = Date.now();
        running.set(next.name, nextStartedAt);
        const result = await execute({ ...next, onSpawn: admitted.onSpawn }).finally(() =>
          running.delete(next.name),
        );
        nextResult = finishGroup({ group: next, result, elapsedMs: Date.now() - nextStartedAt });
        // Keep lane-level admission metadata, with no single-invocation CPU sample.
        return { ...first, cpu: undefined };
      };
      const result = await (
        admission
          ? admission.run(group, executeLane, { shared: next !== undefined })
          : executeLane(group)
      ).finally(() => running.delete(group.name));
      if (firstResult) firstResult.result = result;
      else firstResult = finishGroup({ group, result, elapsedMs: Date.now() - groupStartedAt });
      return nextResult ? [firstResult, nextResult] : [firstResult];
    };
    const runs = new Map<string, Promise<CompletedGroup[]>>();
    const startGroup = (group: TestGroup): Promise<CompletedGroup[]> => {
      let run = runs.get(group.name);
      if (!run) {
        run = (async () => {
          // A group that queues after another waits for it, whatever its result.
          const predecessor = group.startsAfter && groups.find((g) => g.name === group.startsAfter);
          if (predecessor) await startGroup(predecessor).catch(() => undefined);
          return runTestGroup(
            group,
            groups.find((candidate) => candidate.after === group.name),
          );
        })();
        runs.set(group.name, run);
      }
      return run;
    };
    // A sequential root lane holds a single ticket until both invocations settle.
    const groupResults = (
      await Promise.all(groups.filter((group) => !group.after).map(startGroup))
    ).flat();
    // The guard stage's log is retained or deleted with the groups'.
    const results = [...guardResults, ...groupResults];

    // Detailed output stays in declaration order even though completion is
    // reported live above. The guard stage comes first, and its output always
    // prints: one line per guard and a summary, so a reader can check each
    // guard's verdict without the artifacts a passing run deletes.
    let firstFailure = 0;
    const banner = "=".repeat(72);
    const logBanner = ({ group, result, elapsedMs }: CompletedGroup) => {
      const status = result.status ?? 1;
      dependencies.log(
        `\n${banner}\n${result.infrastructureError || result.timeoutReason || result.outputLimitExceeded ? "INCOMPLETE" : status === 0 ? "PASS" : "FAIL"}  ${group.name}  (${formatDuration(elapsedMs)})\n${banner}`,
      );
    };
    for (const completed of guardResults) {
      logBanner(completed);
      if (completed.result.output) dependencies.log(completed.result.output.trimEnd());
    }
    for (const completed of groupResults) {
      const { group, result } = completed;
      const status = result.status ?? 1;
      logBanner(completed);
      dependencies.log(formatTestCounts(result.testCounts));
      // The changed-files group's per-file counts print even when it passes, so
      // a reader sees that each of the branch's test files actually ran.
      const perFile =
        status === 0 && group.rerunFailingFiles === false
          ? focusedFileSummary(result.output)
          : undefined;
      if (perFile) dependencies.log(perFile);
      if (status !== 0 && result.output) dependencies.log(result.output.trimEnd());
      if (status !== 0) logFailureReports(dependencies, group.name, result);
      if (result.outputLimitExceeded) {
        dependencies.log(`Diagnostic output limit exceeded in ${group.name}.`);
      }
      if (result.timeoutReason) {
        dependencies.log(`Group watchdog fired (${result.timeoutReason}) in ${group.name}.`);
      }
      if (status !== 0 && firstFailure === 0) firstFailure = status;
    }

    dependencies.log(`\nTest groups finished in ${formatDuration(Date.now() - startedAt)}`);

    if (affected) {
      // Publish once, before diagnostic reruns. The focused group's JUnit
      // total replaces its raw Bun summaries, which may include other files.
      let testsRun = 0;
      let complete = true;
      for (const { group, result } of groupResults) {
        if (group.name === "codex protocol lockfile") continue;
        const focused = group.rerunFailingFiles === false;
        const count = focused
          ? Number(
              /^Focused tests: (\d+) ran across /m.exec(
                focusedFileSummary(result.output) ?? "",
              )?.[1],
            )
          : result.testCounts
            ? result.testCounts.pass + result.testCounts.fail
            : result.status === 0
              ? 0
              : NaN;
        testsRun += count;
        if (result.infrastructureError || result.timeoutReason || result.outputLimitExceeded)
          complete = false;
      }
      dependencies.log(
        `Orkestrator test:changed executed: ${complete && Number.isSafeInteger(testsRun) ? testsRun : "unavailable"}`,
      );
    }

    if (firstFailure !== 0) {
      const failed = groupResults
        .filter(({ result }) => (result.status ?? 1) !== 0)
        .map(({ group }) => group.name);
      dependencies.log(`Failing groups: ${failed.join(", ")}`);
      if (
        (dependencies.rerunFailedFiles ?? usesDefaultRunner) &&
        dependencies.env[TEST_RERUN_FAILED_ENV] !== "0"
      ) {
        const reruns = await rerunFailingFiles(
          groupResults.filter(({ result }) => (result.status ?? 1) !== 0),
          dependencies.resolveRerun ?? packageRerunTargets(dependencies.root),
          (group) => {
            running.set(group.name, Date.now());
            return runGroup(
              group,
              group.env ? { ...runEnvironment, ...group.env } : runEnvironment,
            ).finally(() => running.delete(group.name));
          },
          dependencies.log,
        );
        results.push(...reruns);
      }
      const artifacts = await finalizeTestLogs(logDirectory, results, false);
      if (artifacts) dependencies.log(`Failure artifacts: ${artifacts}`);
      return firstFailure;
    }

    // iOS runs last and alone: it drives a simulator, a single shared machine
    // resource that cannot be used alongside anything else.
    const xcodeDeveloperDirectory =
      dependencies.env.DEVELOPER_DIR ?? "/Applications/Xcode.app/Contents/Developer";
    if (
      dependencies.env[INCLUDE_IOS_TESTS_ENV] === "1" &&
      dependencies.platform === "darwin" &&
      dependencies.exists(xcodeDeveloperDirectory)
    ) {
      const iosGroup: TestGroup = {
        name: "ios",
        exclusive: true,
        command: "bun",
        args: ["scripts/test-ios.ts"],
        timeoutMs: IOS_GROUP_TIMEOUT_MS,
      };
      dependencies.log(`\nRunning ${iosGroup.name}…`);
      const startedAt = Date.now();
      running.set(iosGroup.name, startedAt);
      const result = await runGroup(iosGroup, runEnvironment).finally(() =>
        running.delete(iosGroup.name),
      );
      const ios = { group: iosGroup, result, elapsedMs: Date.now() - startedAt };
      results.push(ios);
      const status = result.status ?? 1;
      if (status !== 0 && result.output) dependencies.log(result.output.trimEnd());
      const artifacts = await finalizeTestLogs(logDirectory, results, status === 0);
      if (artifacts && status !== 0) dependencies.log(`Failure artifacts: ${artifacts}`);
      return status;
    }

    await finalizeTestLogs(logDirectory, results, true);
    return 0;
  } finally {
    clearInterval(heartbeat);
    for (const [signal, listener] of interruptListeners) process.off(signal, listener);
    admission?.close();
  }
}

export async function main(
  overrides: Partial<TestAllDependencies> = {},
  // Not `process.exit`: setting the code lets the runtime drain the bounded
  // failure summary and finish pending artifact writes before exiting.
  exit: (status: number) => void = (status) => {
    process.exitCode = status;
  },
): Promise<void> {
  const status = await runAllTests(overrides);
  if (status !== 0) {
    exit(status);
  }
}

if (import.meta.main) await main();
