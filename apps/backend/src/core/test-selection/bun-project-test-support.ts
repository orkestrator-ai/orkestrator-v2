/**
 * A made-up Bun project for tests that follow the Test step run by run: its runner prints
 * what Bun prints, lists what Bun lists, and stops after so many tests.
 */
import {
  handOverTests,
  isChangeTestState,
  newChangeTestState,
  type ChangeTestState,
  type SubmittedTest,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { testGeneratedReviewPackage } from "../build-pipeline/test-fixtures.js";
import type { TestListing, TestListRequest } from "./list-tests.js";
import { collected } from "./recorded-output-test-support.js";
import { advanceChangeTests, stopChangeTestRun, type ChangeTestSubject } from "./run.js";
import type { ChangeTestScan } from "./scanner.js";
import { A, list, scanOf } from "./test-selection-test-support.js";

export const BIG = "src/big.test.ts";
export const SMALL = "src/small.test.ts";
export const TIMED_OUT = "Validation command timed out";
export const names = (count: number, name = "keeps"): string[] =>
  Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);

/** A name as Bun's own filter sees it, with a space between the groups. */
const filtered = (name: string): string => name.replaceAll(" > ", " ");

type Outcome = "pass" | "fail" | "skip";
const ENDS = { pass: "", fail: "<failure />", skip: "<skipped />" } as const;

/**
 * One file in Bun's report. Groups stand in front of a name with ` > `, as it prints them.
 * A listing runs nothing, so every test in it is skipped.
 */
function bunSuite(
  file: string,
  tests: readonly string[],
  outcomeOf: (name: string) => Outcome = () => "skip",
): string {
  let xml = "";
  let open: string[] = [];
  const goTo = (groups: string[]): void => {
    let same = 0;
    while (same < groups.length && groups[same] === open[same]) same += 1;
    xml += "</testsuite>".repeat(open.length - same);
    xml += groups
      .slice(same)
      .map((group) => `<testsuite name="${group}">`)
      .join("");
    open = groups;
  };
  for (const test of tests) {
    const path = test.split(" > ");
    goTo(path.slice(0, -1));
    xml += `<testcase name="${path.at(-1)}">${ENDS[outcomeOf(test)]}</testcase>`;
  }
  goTo([]);
  return `<testsuite name="${file}">${xml}</testsuite>`;
}

const bunReport = (suites: readonly string[]): string =>
  `<testsuites>${suites.join("")}</testsuites>`;

/**
 * A change whose test files hold these tests, and a machine that runs them. A test in a
 * group is named as Bun prints it, `orders > keeps 1`.
 */
export function project(
  files: Record<string, string[]>,
  /** What a step says of its entries beside their files, by file. */
  asked: Record<string, Pick<SubmittedTest, "tests" | "section">> = {},
) {
  const host = {
    files,
    /** Tests a run finishes before it is stopped. */
    room: Infinity,
    /** Why it is stopped. */
    limitation: TIMED_OUT,
    head: A,
    environment: "packages 1" as string | undefined,
    /** What the project's rules file says. */
    rules: null as string | null,
    /** What the scan finds beside the files of this project. */
    scan: {} as Partial<ChangeTestScan>,
    /** What the scan says of a file of which only a part is to run. */
    shared: { via: null } as { via: string | null; traced?: false },
    /** How a test ends, given those that ran before it in the same run. */
    outcome: (_name: string, _before: string[]): Outcome => "pass",
    /** The listing, for a runner that answers something else or nothing. */
    listed: (tests: string[]): string[] | Error => tests,
    /** The same for a runner other than Bun, as it prints it. */
    listing: undefined as ((command: string) => TestListing) | undefined,
    /** What a command prints instead of these tests, and whether it is then stopped. */
    printed: undefined as
      ((command: string) => { lines: string[]; stopped?: true } | undefined) | undefined,
    /** Whether a command that ends also leaves Bun's JUnit report, as a project may set it up. */
    reports: false,
    /** Called once a command ended. */
    ended: () => {},
    /** Every command that ran, and the tests each of them was to run. */
    ran: [] as Array<{ command: string; tests: string[] }>,
    listings: [] as TestListRequest[][],
    /** The newest run ended without its worker, or by a person. */
    cancelled: false,
  };
  const outputs = new Map<string, { stderr: string; xml?: string }>();
  const written = new Map<string, string>();
  const history: ReviewValidationRun[] = [];
  const subject: ChangeTestSubject = {
    environmentId: "env",
    round: 1,
    tests: handOverTests(
      newChangeTestState("required"),
      "build",
      list([], {
        checks: [],
        tests: Object.keys(files).map((target) => ({
          kind: "file",
          target,
          reason: "covers the change",
          ...asked[target],
        })),
      }),
    ),
    run: undefined,
    resultPackage: undefined,
    archiveRun: (run) => {
      const old = run ?? subject.run;
      if (old) history.push(old);
      subject.run = undefined;
    },
    save: async () => {
      // What a restart would read.
      const stored: unknown = JSON.parse(JSON.stringify(subject.tests));
      if (!isChangeTestState(stored)) throw new Error("The record is not valid");
    },
    targetBranch: async () => "main",
    limitations: async () => [],
  };
  const filesOf = (command: string): string[] =>
    Object.keys(files).filter((file) => command.includes(`./${file}`));

  /** One command of Bun, as far as it got. */
  const runs = (result: ReviewValidationResult, runId: string): ReviewValidationResult => {
    const printed = host.printed?.(result.command);
    if (printed) {
      host.ran.push({ command: result.command, tests: [] });
      outputs.set(`${runId} ${result.id}`, { stderr: `${printed.lines.join("\n")}\n` });
      return {
        ...result,
        status: printed.stopped ? "incomplete" : "passed",
        exitCode: printed.stopped ? null : 0,
        startedAt: "2027-01-01T00:00:00.000Z",
        durationMs: 1_000,
        stdoutPath: "out.txt",
        ...(printed.stopped ? { limitation: host.limitation } : {}),
      };
    }
    const listFile = /\$\(cat (\S+)\)/.exec(result.command)?.[1];
    const filter = listFile ? new RegExp(written.get(listFile)!) : undefined;
    const lines: string[] = [];
    const suites: string[] = [];
    const before: string[] = [];
    const asked: string[] = [];
    const count = { pass: 0, fail: 0, skip: 0 };
    let stopped = false;
    for (const file of filesOf(result.command)) {
      const own = files[file]!.filter((name) => !filter || filter.test(filtered(name)));
      asked.push(...own);
      const outcomes = new Map<string, Outcome>();
      lines.push("", `${file}:`);
      for (const name of own) {
        if (before.length >= host.room) {
          stopped = true;
          break;
        }
        const outcome = host.outcome(name, before);
        outcomes.set(name, outcome);
        count[outcome] += 1;
        before.push(name);
        lines.push(`(${outcome}) ${name} [1.00ms]`);
      }
      if (stopped) break;
      // The report also has the tests a filter left out, as skipped.
      suites.push(bunSuite(file, files[file]!, (name) => outcomes.get(name) ?? "skip"));
    }
    if (!stopped)
      lines.push(
        "",
        ` ${count.pass} pass`,
        ...(count.skip > 0 ? [` ${count.skip} skip`] : []),
        ` ${count.fail} fail`,
        `Ran ${before.length} tests across ${filesOf(result.command).length} files. [1.00ms]`,
      );
    // Bun exits with 1 when nothing matches. The worker fails a command that ran no test
    // also after an exit code of 0, as when each of them skipped itself.
    const exitCode = count.fail > 0 || before.length === 0 ? 1 : 0;
    const ranNone = count.pass + count.fail === 0;
    host.ran.push({ command: result.command, tests: asked });
    outputs.set(`${runId} ${result.id}`, {
      stderr: `${lines.join("\n")}\n`,
      // Bun writes it at the end, so a stopped command has none.
      ...(host.reports && !stopped ? { xml: bunReport(suites) } : {}),
    });
    host.ended();
    return {
      ...result,
      status: stopped ? "incomplete" : exitCode !== 0 || ranNone ? "failed" : "passed",
      exitCode: stopped ? null : exitCode,
      startedAt: "2027-01-01T00:00:00.000Z",
      durationMs: 1_000,
      stdoutPath: "out.txt",
      ...(stopped ? { limitation: host.limitation } : {}),
    };
  };
  const invoke = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
    const run = args.run as ReviewValidationRun;
    switch (command) {
      case "scan_change_tests":
        return scanOf(
          {
            head: host.head,
            config: { rules: host.rules, scheduler: null },
            ...(host.environment ? { environment: host.environment } : {}),
            ...(args.parts
              ? { parts: (args.parts as string[]).map((file) => ({ file, ...host.shared })) }
              : {}),
            ...host.scan,
          },
          Object.keys(files),
        );
      case "list_change_tests": {
        const commands = args.commands as TestListRequest[];
        host.listings.push(commands);
        return {
          ...(host.environment ? { environment: host.environment } : {}),
          lists: commands.map((request) => {
            if (host.listing) return host.listing(request.command);
            const tests = host.listed(filesOf(request.command).flatMap((file) => files[file]!));
            if (tests instanceof Error) throw tests;
            return { exitCode: 1, stdout: "", file: bunReport([bunSuite("a", tests)]) };
          }),
        };
      }
      case "seal_change_test_run":
        return {
          ...testGeneratedReviewPackage({ ...args, packageId: run.id }),
          headRef: run.plan.headRef,
        };
      case "start_review_validation":
        return {
          ...run,
          status: host.cancelled ? "cancelled" : "completed",
          results: run.results.map((result) => runs(result, run.id)),
        };
      case "cancel_review_validation":
        return { ...run, status: "cancelled" };
      case "get_review_validation_tests": {
        const { id, ...result } = subject.run!.results.find(({ id }) => id === args.resultId)!;
        const report = collected(
          { stdout: "bun test v1.5.0 (9749a871a)\n", ...outputs.get(`${args.runId} ${id}`)! },
          result,
        );
        subject.run!.results.find((one) => one.id === id)!.testSummary = report.summary!;
        return report;
      }
    }
    throw new Error(`Unexpected command ${command}`);
  };
  const pass = () =>
    advanceChangeTests(subject, {
      invoke: invoke as never,
      writeArtifact: async (_environment, path, contents) =>
        void written.set(path, contents.toString("utf8")),
      log: { info: () => {}, warn: () => {} },
      logFields: {},
    });
  return {
    host,
    subject,
    /** The files the plans wrote, such as the names of the tests to run. */
    written,
    pass,
    state: (): ChangeTestState => subject.tests!,
    /** One run from its start to its record. */
    async step() {
      await pass();
      return pass();
    },
    async finish() {
      for (let passes = 0; passes < 60; passes++) {
        if ((await pass()).kind !== "waiting") return;
      }
      throw new Error("It did not end");
    },
    stop: () => stopChangeTestRun(subject, { invoke: invoke as never }),
    allRuns: () => [...history, ...(subject.run ? [subject.run] : [])],
  };
}
