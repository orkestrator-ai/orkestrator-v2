import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { SubmittedTestList } from "@orkestrator/protocol/change-tests";
import {
  REVIEW_VALIDATION_WORKER_LOST,
  type ReviewValidationResult,
  type ReviewValidationRun,
  type ReviewValidationStoppedBy,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import type { ValidationCheckCause } from "@orkestrator/protocol/validation-failure-triage";
import type { StorageService } from "../storage/service.js";
import { MAX_CAPACITY_WAIT_MS, type ChangeTestScan } from "../test-selection/index.js";
import { suiteReport, type SuiteTest } from "../test-selection/test-selection-test-support.js";
import type { BuildPipelineService } from "./service.js";
import {
  cleanReview,
  pipeline,
  startInput,
  withService,
  type FakeProvider,
} from "./service-test-support.js";
import { testGeneratedReviewPackage } from "./test-fixtures.js";

export const commit = (value: string): string => value.repeat(40);

export function testList(
  files: string[],
  overrides: Partial<SubmittedTestList> = {},
): SubmittedTestList {
  return {
    tests: files.map((target) => ({ kind: "file" as const, target, reason: "Covers the change." })),
    checks: ["bun run lint"],
    testFilesCommand: "bun test {files}",
    fullSuiteCommand: "bun run test",
    notCovered: [],
    noTestsReason: files.length === 0 ? "Nothing to test." : null,
    ...overrides,
  };
}

export const reviewWithFinding: StructuredReviewReport = {
  ...cleanReview,
  issues: [
    {
      severity: "P2",
      confidence: 80,
      category: "correctness",
      title: "Off by one",
      file: "src/app.ts",
      line: 1,
      symbol: "run",
      description: "The loop stops early.",
      evidence: "The bound excludes the last entry.",
      suggestion: "Fix the bound.",
      verification: "Run the test.",
    },
  ],
  verdict: { ready: "with-fixes", reasoning: "One bug." },
};

export const suiteCommand = (target: string) => ({
  kind: "command" as const,
  target,
  reason: "Covers it.",
});

type Outcome =
  | "passed"
  | "failed"
  | "failed-on-target"
  | "unclear"
  | "no-tests"
  | "missing-tool"
  /** Its command may not use Docker on this machine. */
  | "no-docker"
  | "hangs"
  /** The machine had no room for its command within the worker's limit. */
  | "no-room"
  | "skips-itself";
/** Outcomes whose command exits with a failure. */
const FAILS: readonly Outcome[] = [
  "failed",
  "failed-on-target",
  "unclear",
  "missing-tool",
  "no-docker",
];
/** What the worker says of a command Docker's own refusal ended. */
export const NO_DOCKER =
  "Docker cannot be used on this machine: this user has no permission to connect to it.";

/**
 * A repository, its test runner and its agents, without any of them: what the
 * Test step sees of a change through backend commands, and what a scripted
 * agent hands over at the end of each turn.
 */
export class FakeRepository {
  head = commit("1");
  changed = ["src/app.ts"];
  /** What the import scan finds using the change. */
  direct: ChangeTestScan["direct"] = [];
  globalChanges: string[] = [];
  missing: string[] = [];
  rules: string | null = null;
  /** The rules on the target branch, when the change edits them. */
  baseRules: string | null | undefined;
  suiteFiles = 500;
  /** Tests a commit after `from` affects. */
  affected: Array<{ from: string; file: string; via: string }> = [];
  outcomes = new Map<string, Outcome>();
  /** The tests of a command that runs a suite, which decide whether it passes. */
  suites = new Map<string, SuiteTest[]>();
  /** What a failed command stopped for, as the reader finds it. */
  stoppedBy = new Map<string, ReviewValidationStoppedBy>();
  /** Why a failed check fails, as the package says. */
  checkCauses = new Map<string, ValidationCheckCause>();
  /** The checks each package was asked to explain. */
  readonly explained: string[][] = [];
  /** Programs the machine has, whatever a Fix says of them. */
  installed: string[] = [];
  /** Every command the runner started, in order, with the commit. */
  readonly ran: Array<{ command: string; head: string }> = [];
  /** Commands the validation worker skips, with the reason it records. */
  workerSkips = new Map<string, string>();
  /** How long a command without room waited in one run. */
  waitedMs = MAX_CAPACITY_WAIT_MS;
  /** The worker of the current run is gone, as after a restart of the machine. */
  workerLost = false;
  /** What is said of a lost worker beside that: since when, and whether its process ended. */
  lostNote = "";
  /** It went down right after the start was claimed, before the app heard of it. */
  startLost = false;
  /** How many starts after that one are lost the same way. */
  startsLost = 0;
  /**
   * What a lost worker's cancelled run says of its commands. One that is alive
   * after all marks what it kept waiting; one that is gone leaves them as they were.
   */
  lostResults: Partial<ReviewValidationResult> = {};
  /** How many more cancels of a lost run settle nothing: they fail, or leave it running. */
  unsettledCancels: Array<"throws" | "stays-running"> = [];
  /** How many more runs end with the runner itself dying while its commands run. */
  runnerCrashes = 0;
  /** Every run ends before one of its commands could start, and says this of each. */
  neverStarts: { limitation: string; error?: string } | undefined;
  /** What a look at the pull request finds; the harness's open one when unset. */
  pullRequest:
    | {
        url: string;
        state: "open" | "merged";
        baseBranch: string;
        hasMergeConflicts: boolean;
        headSha?: string;
      }
    | undefined;
  /** Holds a started run open until cleared. */
  holdRuns = false;
  reviews: StructuredReviewReport[] = [];
  verdicts: Array<{ complete: boolean; rationale: string }> = [];
  /** One per Build or Fix turn, in order; the last one repeats. */
  handovers: Array<{ list: SubmittedTestList | null; commit?: string }> = [];
  private readonly answered = new Map<string, unknown>();

  scan(args: Record<string, unknown>): ChangeTestScan {
    const listed = args.listed as string[];
    const since = args.since as Array<{ headRef: string; tests: string[] }>;
    const files = [...new Set([...listed, ...this.direct.map((use) => use.file)])];
    return {
      head: this.head,
      mergeBase: commit("0"),
      changedFiles: this.changed.map((path) => ({ path, deleted: false })),
      globalChanges: this.globalChanges,
      testFileCount: this.suiteFiles,
      browserTestCount: 0,
      bunProject: true,
      direct: this.direct,
      untested: [],
      files: files.map((file) => ({ file, package: ".", runner: "bun" })),
      missing: this.missing.filter((file) => listed.includes(file)),
      directories: [],
      since: since.map(({ headRef }) => ({
        headRef,
        ancestor: true,
        changedFiles: headRef === this.head ? [] : ["src/app.ts"],
        globalChanges: [],
        affected: this.affected
          .filter((entry) => entry.from === headRef && headRef !== this.head)
          .map(({ file, via }) => ({ file, via, reason: "imports" })),
      })),
      config: { rules: this.rules, scheduler: null },
      ...(this.baseRules === undefined
        ? {}
        : { baseConfig: { rules: this.baseRules, scheduler: null } }),
      incomplete: false,
    };
  }

  private outcome(command: string): Array<{ file: string; outcome: Outcome }> {
    return command
      .split(/\s+/)
      .filter((word) => word.endsWith(".test.ts"))
      .map((file) => ({ file, outcome: this.outcomes.get(file) ?? "passed" }));
  }

  private finish(run: ReviewValidationRun, stopped = false): ReviewValidationRun {
    const results = run.results.map((result): ReviewValidationResult => {
      if (result.status === "passed" || result.status === "failed") return result;
      const reason = stopped ? undefined : this.workerSkips.get(result.command);
      if (reason) return { ...result, status: "skipped", exitCode: null, limitation: reason };
      const files = this.outcome(result.command);
      const own = this.suites.get(result.command)?.some((one) => one.is !== "passed")
        ? "failed"
        : (this.outcomes.get(result.command) ?? "passed");
      if (!stopped && (own === "no-room" || files.some((entry) => entry.outcome === "no-room"))) {
        return {
          ...result,
          status: "incomplete",
          exitCode: null,
          queuedMs: this.waitedMs,
          capacityWaitMs: this.waitedMs,
          limitation: "Host capacity wait expired; command did not run",
        };
      }
      const hangs = own === "hangs" || files.some((entry) => entry.outcome === "hangs");
      const all = [own, ...files.map((entry) => entry.outcome)];
      const failed = all.some((outcome) => FAILS.includes(outcome));
      const missingTool = all.includes("missing-tool");
      return {
        ...result,
        status: stopped ? "skipped" : hangs ? "incomplete" : failed ? "failed" : "passed",
        exitCode: stopped || hangs ? null : missingTool ? 127 : failed ? 1 : 0,
        ...(own === "no-tests" ? { testsRun: 0 } : {}),
        startedAt: run.startedAt,
        durationMs: 1_200,
        stdoutPath: `out/${result.id}.txt`,
        limitation: stopped
          ? null
          : hangs
            ? "Validation command timed out"
            : missingTool
              ? "The tool `pytest` is missing on this machine."
              : all.includes("no-docker")
                ? NO_DOCKER
                : null,
      };
    });
    return {
      ...run,
      status: stopped ? "cancelled" : "completed",
      completedAt: new Date().toISOString(),
      results,
    };
  }

  report(
    run: ReviewValidationRun,
    resultId: string,
    lookFor?: readonly string[],
  ): ReviewValidationTestReport {
    const result = run.results.find((entry) => entry.id === resultId)!;
    const suite = this.suites.get(result.command);
    if (suite) return { ...suiteReport(suite, lookFor, this.installed), resultId };
    const files = this.outcome(result.command).filter(
      (entry) => !["unclear", "missing-tool", "no-docker"].includes(entry.outcome),
    );
    // A missing tool counts only once the reader looked it up.
    const lacksTool = result.limitation?.startsWith("The tool `pytest` is missing") === true;
    const stoppedBy =
      lookFor &&
      (this.stoppedBy.get(result.command) ??
        (lacksTool ? { missing: [{ kind: "program" as const, name: "pytest" }] } : undefined));
    const check = result.status === "failed" ? this.checkCauses.get(result.command) : undefined;
    return {
      resultId,
      status: result.status,
      ...(check ? { check } : {}),
      ...(stoppedBy ? { stoppedBy } : {}),
      ...(files.length
        ? {
            summary: {
              passed: files.filter((entry) => entry.outcome === "passed").length,
              failed: files.filter((entry) => entry.outcome.startsWith("failed")).length,
              skipped: files.filter((entry) => entry.outcome === "skips-itself").length,
              source: "junit" as const,
              ...(result.status === "incomplete" ? { partial: true } : {}),
            },
          }
        : {}),
      tests:
        result.status === "skipped"
          ? []
          : files
              .filter((entry) => entry.outcome !== "hangs")
              .map(({ file, outcome }) => ({
                file,
                groups: [],
                name: `${file} works`,
                status:
                  outcome === "passed"
                    ? ("passed" as const)
                    : outcome === "skips-itself"
                      ? ("skipped" as const)
                      : ("failed" as const),
                durationMs: 10,
                runner: "junit",
                // After a stop only the runner's word for a file shows that it was done.
                ...(result.status === "incomplete" ? { fileComplete: true } : {}),
              })),
      omitted: 0,
      verdicts: files
        .filter((entry) => entry.outcome.startsWith("failed"))
        .map(({ file, outcome }) => ({
          file,
          name: `${file} works`,
          outcome: "failed" as const,
          verdict: outcome === "failed" ? ("related" as const) : ("unrelated" as const),
          reasons: [outcome === "failed" ? "imports-changed-code" : "failed-on-merge-base"],
        })),
    };
  }

  private currentRun: ReviewValidationRun | undefined;

  intercept = (command: string, args: Record<string, unknown>): unknown => {
    switch (command) {
      case "scan_change_tests":
        return this.scan(args);
      case "list_change_tests":
        return { lists: (args.commands as unknown[]).map(() => null) };
      case "generate_review_package":
        if (args.expectedHead && args.expectedHead !== this.head) {
          throw new Error("Repository HEAD changed after validation; prepare it again");
        }
        return { ...testGeneratedReviewPackage(args), headRef: this.head };
      case "seal_change_test_run": {
        const { id, plan, results } = args.run as ReviewValidationRun;
        if (plan.headRef !== this.head) {
          throw new Error("Repository HEAD changed after validation; prepare it again");
        }
        this.explained.push(
          (args.checkIds as string[]).map(
            (checkId) => results.find((result) => result.id === checkId)!.command,
          ),
        );
        return { ...testGeneratedReviewPackage({ ...args, packageId: id }), headRef: this.head };
      }
      case "start_review_validation": {
        const run = args.run as ReviewValidationRun;
        if (this.startLost) throw new Error(`${REVIEW_VALIDATION_WORKER_LOST}. It is gone.`);
        for (const planned of run.plan.commands) {
          this.ran.push({ command: planned.command, head: run.plan.headRef });
        }
        this.currentRun = { ...run, status: "running" };
        return this.currentRun;
      }
      case "status_review_validation": {
        const run = args.run as ReviewValidationRun;
        if (this.workerLost)
          throw new Error(`${REVIEW_VALIDATION_WORKER_LOST}${this.lostNote}. It is gone.`);
        if (this.runnerCrashes > 0) {
          this.runnerCrashes -= 1;
          this.currentRun = {
            ...run,
            status: "failed",
            error: "The test runner was killed",
            results: run.results.map((result) => ({
              ...result,
              status: "running",
              startedAt: run.startedAt,
            })),
          };
          return this.currentRun;
        }
        if (this.neverStarts) {
          const { limitation, error } = this.neverStarts;
          this.currentRun = {
            ...run,
            status: error ? "failed" : "completed",
            ...(error ? { error } : {}),
            completedAt: new Date().toISOString(),
            results: run.results.map((result) => ({
              ...result,
              status: "incomplete",
              exitCode: null,
              limitation,
            })),
          };
          return this.currentRun;
        }
        this.currentRun = this.holdRuns ? run : this.finish(run);
        return this.currentRun;
      }
      case "cancel_review_validation": {
        if (this.workerLost || this.startLost) {
          const unsettled = this.unsettledCancels.shift();
          if (unsettled === "throws") throw new Error("Validation cancellation has not settled");
          if (unsettled) return args.run;
          this.workerLost = false;
          this.startLost = this.startsLost > 0;
          this.startsLost = Math.max(0, this.startsLost - 1);
          const run = args.run as ReviewValidationRun;
          this.currentRun = {
            ...run,
            status: "cancelled",
            results: run.results.map((result) => ({ ...result, ...this.lostResults })),
          };
          return this.currentRun;
        }
        this.currentRun = this.finish(args.run as ReviewValidationRun, true);
        return this.currentRun;
      }
      case "get_review_validation_tests":
        return this.report(
          this.currentRun!,
          String(args.resultId),
          args.lookFor as string[] | undefined,
        );
      case "get_environment_uncommitted_paths":
        return { head: this.head, paths: [] };
      case "get_environment_commit_ancestry":
        return { isAncestor: true };
      case "detect_pr_local":
        return this.pullRequest;
      default:
        return undefined;
    }
  };

  /** Answers a finished turn. A Build or Fix turn commits as its answer is first read. */
  answer(phase: PipelineSession["phase"], requestId: string): unknown {
    if (this.answered.has(requestId)) return this.answered.get(requestId);
    const next = <T>(queue: T[], fallback: T): T => (queue.length > 0 ? queue.shift()! : fallback);
    let value: unknown;
    if (phase === "review") value = next(this.reviews, cleanReview);
    else if (phase === "verify") {
      value = {
        ...next(this.verdicts, { complete: true, rationale: "Every criterion is met." }),
        acceptanceCriteria: [],
      };
    } else {
      const turn = this.handovers.length > 1 ? this.handovers.shift()! : this.handovers[0]!;
      if (turn.commit) this.head = turn.commit;
      value = {
        complete: true,
        summary: `Finished ${phase}.`,
        filesChanged: this.changed,
        commandsRun: [],
        notes: [],
        limitations: [],
        testList: turn.list,
      };
    }
    this.answered.set(requestId, value);
    return value;
  }
}

export interface NewOrderBuild {
  service: BuildPipelineService;
  storage: StorageService;
  provider: FakeProvider;
  repo: FakeRepository;
  id: string;
  /** The phases the build went through since it started, without repeats. */
  phases: string[];
  read(): Promise<BuildPipeline>;
  /** One supervisor pass. */
  pass(): Promise<BuildPipeline>;
  /** Passes until the predicate holds; fails when it never does. */
  until(predicate: (pipeline: BuildPipeline) => boolean): Promise<BuildPipeline>;
}

/** Runs a complete build in the default order with scripted agents and no provider. */
export async function withNewOrderBuild(
  repo: FakeRepository,
  run: (build: NewOrderBuild) => Promise<void>,
  overrides: Parameters<typeof startInput>[0] = {},
  options: Pick<NonNullable<Parameters<typeof withService>[1]>, "stepSignIn"> = {},
): Promise<void> {
  await withService(
    async (service, storage, provider) => {
      provider.structured = async <T>(sessionId: string, requestId: string) =>
        ({
          ok: true,
          provider: "claude",
          requestId,
          value: repo.answer(provider.phases.get(sessionId)!, requestId),
        }) as StructuredOutputResult<T>;
      const started = await service.start(startInput(overrides));
      const phases: string[] = [];
      const read = () => pipeline(storage, started.id);
      const pass = async () => {
        await service.advanceNow(started.id);
        const current = await read();
        if (phases.at(-1) !== current.phase) phases.push(current.phase);
        return current;
      };
      await run({
        service,
        storage,
        provider,
        repo,
        id: started.id,
        phases,
        read,
        pass,
        async until(predicate) {
          let current = await read();
          for (let count = 0; count < 60 && !predicate(current); count += 1) current = await pass();
          if (!predicate(current)) {
            throw new Error(`Stuck in ${current.phase}: ${current.error ?? phases.join(" > ")}`);
          }
          return current;
        },
      });
    },
    { ...options, defaultTestOrder: true, intercept: repo.intercept },
  );
}
