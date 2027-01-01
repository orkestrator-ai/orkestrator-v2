/**
 * A test file that was stopped partway goes on with the tests that have no result
 * (`partial-runs.ts`), followed run by run against a made-up Bun project: its runner
 * prints what Bun prints, lists what Bun lists, and stops after so many tests.
 * What the runners themselves do is in `test-runners.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CHANGE_TEST_LIMITS,
  handOverTests,
  isChangeTestState,
  newChangeTestState,
  type ChangeTestItem,
  type ChangeTestState,
  type PartialTestRun,
} from "@orkestrator/protocol/change-tests";
import {
  newReviewValidationRun,
  type ReviewValidationResult,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { testResults, testResultsText } from "@orkestrator/protocol/test-results";
import { testGeneratedReviewPackage } from "../build-pipeline/test-fixtures.js";
import { checkTestList } from "./checker.js";
import { parseChangeTestConfig } from "./config.js";
import type { TestListing, TestListRequest } from "./list-tests.js";
import {
  continueUnits,
  listRequests,
  markContinued,
  MAX_CONTINUED_RUNS,
  type ContinuedUnit,
} from "./partial-runs.js";
import { partialUnits, planTestRun } from "./planner.js";
import {
  collected,
  read,
  recorded,
  removeCollected,
  type Output,
} from "./recorded-output-test-support.js";
import {
  advanceChangeTests,
  requeueEveryTest,
  stopChangeTestRun,
  type ChangeTestSubject,
} from "./run.js";
import { markRunStarted, requeueForRetry, requeueUnfinished, settleTestRun } from "./settle.js";
import { summarizeTestResults } from "./summary.js";
import { A, B, entry, list, scanOf } from "./test-selection-test-support.js";

afterEach(removeCollected);

const BIG = "src/big.test.ts";
const SMALL = "src/small.test.ts";
const TIMED_OUT = "Validation command timed out";
const names = (count: number, name = "keeps"): string[] =>
  Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);

/** A change whose test files hold these tests, and a machine that runs them. */
function project(files: Record<string, string[]>) {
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
    /** How a test ends, given those that ran before it in the same run. */
    outcome: (_name: string, _before: string[]): "pass" | "fail" | "skip" => "pass",
    /** The listing, for a runner that answers something else or nothing. */
    listed: (tests: string[]): string[] | Error => tests,
    /** The same for a runner other than Bun, as it prints it. */
    listing: undefined as ((command: string) => TestListing) | undefined,
    /** What a command prints instead of these tests, and whether it is then stopped. */
    printed: undefined as
      ((command: string) => { lines: string[]; stopped?: true } | undefined) | undefined,
    /** Called once a command ended. */
    ended: () => {},
    /** Every command that ran, and the tests each of them was to run. */
    ran: [] as Array<{ command: string; tests: string[] }>,
    listings: [] as TestListRequest[][],
    /** The newest run ended without its worker, or by a person. */
    cancelled: false,
  };
  const outputs = new Map<string, string>();
  const written = new Map<string, string>();
  const history: ReviewValidationRun[] = [];
  const subject: ChangeTestSubject = {
    environmentId: "env",
    round: 1,
    tests: handOverTests(
      newChangeTestState("required"),
      "build",
      list(Object.keys(files), { checks: [] }),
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
      outputs.set(`${runId} ${result.id}`, `${printed.lines.join("\n")}\n`);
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
    const before: string[] = [];
    const asked: string[] = [];
    const count = { pass: 0, fail: 0, skip: 0 };
    let stopped = false;
    for (const file of filesOf(result.command)) {
      const own = files[file]!.filter((name) => !filter || filter.test(name));
      asked.push(...own);
      lines.push("", `${file}:`);
      for (const name of own) {
        if (before.length >= host.room) {
          stopped = true;
          break;
        }
        const outcome = host.outcome(name, before);
        count[outcome] += 1;
        before.push(name);
        lines.push(`(${outcome}) ${name} [1.00ms]`);
      }
      if (stopped) break;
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
    outputs.set(`${runId} ${result.id}`, `${lines.join("\n")}\n`);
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
            const cases = tests.map((name) => `<testcase name="${name}"><skipped /></testcase>`);
            return {
              exitCode: 1,
              stdout: "",
              file: `<testsuites><testsuite name="a">${cases.join("")}</testsuite></testsuites>`,
            };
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
          { stdout: "bun test v1.5.0 (9749a871a)\n", stderr: outputs.get(`${args.runId} ${id}`)! },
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

describe("a file that reached its time limit", () => {
  test("only the tests without a result run, and the file passes with all of them", async () => {
    const one = project({ [BIG]: names(752) });
    one.host.room = 427;
    await one.step();
    expect(entry(one.state(), BIG).status).toBe("pending");
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([752, 325]);
    expect(one.host.ran[1]!.tests).toEqual(names(752).slice(427));
    const item = entry(one.state(), BIG);
    expect(item).toMatchObject({
      status: "passed",
      detail: "Continued: 325 of 752 tests ran in a second run.",
      attempts: 2,
      durationMs: 2_000,
    });
    expect(item.rerunReason).toBe(
      "It was stopped partway, so only 325 of its 752 tests run, those without a result.",
    );
    expect(one.state().partial).toBeUndefined();
    // The result counts every test once, and says how it came about.
    expect(testResultsText(testResults(one.state(), one.allRuns()))).toStartWith(
      "752 tests passed, 0 failed, 0 skipped.",
    );
    expect(summarizeTestResults(one.state()).passed[0]).toContain("325 of 752 tests");
  });

  test("a file finished before it does not run again, and one after it runs as a whole", async () => {
    const files = {
      "src/a.test.ts": names(3, "a"),
      [BIG]: names(6),
      "src/z.test.ts": names(3, "z"),
    };
    const one = project(files);
    one.host.room = 5;
    await one.step();
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.slice(1).map(({ tests }) => tests)).toEqual([
      names(6).slice(2),
      names(3, "z"),
    ]);
    expect(one.state().items.map((item) => item.status)).toEqual(["passed", "passed", "passed"]);
    expect(entry(one.state(), "src/z.test.ts").continued).toBeUndefined();
  });

  test("it goes on as long as each run finishes more, past the usual number of tries", async () => {
    const one = project({ [BIG]: names(50) });
    one.host.room = 10;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([50, 40, 30, 20, 10]);
    expect(entry(one.state(), BIG)).toMatchObject({
      status: "passed",
      detail: "Continued: 40 of 50 tests ran in 4 later runs.",
    });
  });

  test("one that never ends stops after several runs and is reported as too long", async () => {
    const one = project({ [BIG]: names(1_000) });
    one.host.room = 3;
    await one.finish();
    expect(one.host.ran).toHaveLength(1 + MAX_CONTINUED_RUNS);
    const item = entry(one.state(), BIG);
    expect(item.status).toBe("unfinished");
    expect(item.detail).toStartWith("Too long for its time limit of 16 minutes, 6 times");
    // Nor does another look at the same commit start it again.
    await one.finish();
    expect(one.host.ran).toHaveLength(1 + MAX_CONTINUED_RUNS);
  });

  test("one test that hangs ends it after the second run without progress", async () => {
    const one = project({ [BIG]: names(20) });
    one.host.room = 8;
    await one.step();
    one.host.room = 0;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([20, 12]);
    expect(entry(one.state(), BIG).detail).toContain("2 times at this commit");
  });

  test("a person who retries the step goes on from there", async () => {
    const one = project({ [BIG]: names(100) });
    one.host.room = 2;
    await one.finish();
    one.host.room = Infinity;
    requeueForRetry(one.state());
    await one.finish();
    expect(one.host.ran.at(-1)!.tests).toHaveLength(100 - 2 * (1 + MAX_CONTINUED_RUNS));
    expect(entry(one.state(), BIG).status).toBe("passed");
  });

  test("a person who starts it again starts with nothing", async () => {
    const one = project({ [BIG]: names(20) });
    one.host.room = 8;
    await one.step();
    requeueEveryTest(one.state());
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([20, 20]);
  });
});

describe("a stop that was not the time limit", () => {
  test("a problem of the machine: the file goes on, and the repeats count as no try", async () => {
    const one = project({ [BIG]: names(50) });
    one.host.limitation = "Validation was cancelled because its worker ended";
    one.host.room = 10;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([50, 40, 30, 20, 10]);
    expect(entry(one.state(), BIG).status).toBe("passed");
  });

  test("a person stops the run: what finished is kept and no run is counted", async () => {
    const one = project({ [BIG]: names(20) });
    one.host.room = 5;
    await one.step();
    one.host.cancelled = true;
    await one.step();
    expect(one.state().partial![0]).toMatchObject({ runs: 0, total: 20, rest: 15 });
    expect(one.state().partial![0]!.done).toHaveLength(10);
    // One that is given up while it runs leaves everything as it was.
    await one.pass();
    expect(one.state().partial![0]!.run!.asked).toHaveLength(10);
    await one.stop();
    expect(one.state().partial![0]).toMatchObject({ runs: 0 });
    expect(one.state().partial![0]!.run).toBeUndefined();
    one.host.cancelled = false;
    one.host.room = Infinity;
    await one.finish();
    expect(entry(one.state(), BIG).status).toBe("passed");
    expect(one.host.ran.at(-1)!.tests).toHaveLength(10);
  });
});

describe("the whole file runs again", () => {
  /** Stops a file of ten tests after four, changes something, and answers what ran then. */
  async function afterStop(change: (one: ReturnType<typeof project>) => void): Promise<number[]> {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    change(one);
    await one.finish();
    expect(entry(one.state(), BIG).status).toBe("passed");
    expect(one.state().partial).toBeUndefined();
    return one.host.ran.slice(1).map(({ tests }) => tests.length);
  }

  test("nothing changed: only the rest runs", async () => {
    expect(await afterStop(() => {})).toEqual([6]);
  });

  test.each<[string, (one: ReturnType<typeof project>) => void]>([
    ["at a new commit", ({ host }) => (host.head = B)],
    ["with newly installed packages", ({ host }) => (host.environment = "packages 2")],
    ["when what is installed cannot be read", ({ host }) => (host.environment = undefined)],
    [
      "with another command",
      ({ host }) =>
        (host.rules = JSON.stringify({
          runners: [
            { files: ["src/**"], command: "bun test --timeout 9 ./src/big.test.ts {files}" },
          ],
        })),
    ],
    ["when its tests cannot be listed", ({ host }) => (host.listed = () => new Error("No answer"))],
    ["when two tests have one name", ({ host }) => (host.listed = (all) => [...all, all[0]!])],
    [
      "when a finished test is not in the list, as with generated names",
      ({ host }) => (host.listed = (all) => all.map((name) => `${name} today`)),
    ],
  ])("%s", async (_, change) => {
    const ran = await afterStop(change);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toBe(10);
  });

  test("when the packages changed during the continued run", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    one.host.ended = () => (one.host.environment = "packages 2");
    await one.step();
    expect(entry(one.state(), BIG).rerunReason).toContain("packages or settings changed");
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 6, 10]);
  });

  test("when its runner has no adapter", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.rules = JSON.stringify({
      runners: [{ files: ["src/**"], command: "mise run tests -- {files} ./src/big.test.ts" }],
    });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 10]);
    expect(one.host.listings).toEqual([]);
  });

  test("when it holds more tests than are kept", async () => {
    const one = project({ [BIG]: names(CHANGE_TEST_LIMITS.partialTests + 10) });
    one.host.room = CHANGE_TEST_LIMITS.partialTests + 1;
    await one.step();
    expect(one.state().partial).toBeUndefined();
    const long = project({ [BIG]: names(300, "x".repeat(400)) });
    long.host.room = 290;
    await long.step();
    expect(long.state().partial).toBeUndefined();
  });

  test("when a test of it failed before the stop, which counts at once", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    one.host.outcome = (name) => (name === "keeps 2" ? "fail" : "pass");
    await one.step();
    expect(entry(one.state(), BIG).status).toBe("failed");
    expect(one.state().partial).toBeUndefined();
  });
});

describe("a continued run that does not pass", () => {
  test("tests that need an earlier one: all of it runs once before the failure counts", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.outcome = (_name, before) =>
      before.length > 0 && !before.includes("keeps 1") ? "fail" : "pass";
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    await one.step();
    const waiting = entry(one.state(), BIG);
    expect(waiting.status).toBe("pending");
    expect(waiting.rerunReason).toContain("Failing: keeps 6, keeps 7, keeps 8, keeps 9, keeps 10.");
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 6, 10]);
    expect(entry(one.state(), BIG)).toMatchObject({ status: "passed" });
    expect(entry(one.state(), BIG).continued).toBeUndefined();
  });

  test("a real failure counts once the whole file showed it", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.outcome = (name) => (name === "keeps 9" ? "fail" : "pass");
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 6, 10]);
    expect(entry(one.state(), BIG).status).toBe("failed");
  });

  test("names the runner does not know: the file does not pass, and the entry names them", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    // Two tests are only in the list; Bun says nothing of them and exits with 0.
    one.host.listed = (all) => [...all, "gone 1", "gone 2"];
    await one.step();
    const item = entry(one.state(), BIG);
    expect(item.status).toBe("pending");
    expect(item.rerunReason).toContain(
      "2 of the 8 tests asked for by name gave no result: gone 1, gone 2.",
    );
    // Once they alone give nothing either, the whole file answers.
    await one.step();
    expect(entry(one.state(), BIG).rerunReason).toContain(
      "2 of the 2 tests asked for by name gave no result: gone 1, gone 2.",
    );
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 6, 0, 10]);
    expect(entry(one.state(), BIG).status).toBe("passed");
  });

  test("a test that gave no result and is then gone from the list: all of it runs", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    one.host.listed = (all) => [...all, "gone"];
    await one.step();
    // As many tests as before, and every one that finished is among them.
    one.host.listed = (all) => [...all, "new"];
    await one.pass();
    expect(entry(one.state(), BIG).rerunReason).toContain("another one than before");
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([10, 6, 10]);
    expect(entry(one.state(), BIG).continued).toBeUndefined();
  });

  test.each<[string, string[]]>([
    [
      "another file",
      ["", "src/other.test.ts:", ...names(10).map((name) => `(pass) ${name} [1.00ms]`)],
    ],
    [
      "a file whose name fits as well",
      [
        "",
        `${BIG}:`,
        ...names(7).map((name) => `(pass) ${name} [1.00ms]`),
        "",
        "big.test.ts:",
        ...names(10).map((name) => `(pass) ${name} [1.00ms]`),
      ],
    ],
  ])("the same names from %s give it no result", async (_, lines) => {
    const one = project({ [BIG]: names(10) });
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    one.host.printed = () => ({ lines });
    await one.step();
    const item = entry(one.state(), BIG);
    expect(item.status).toBe("pending");
    expect(item.rerunReason).toContain("6 of the 6 tests asked for by name gave no result");
    one.host.printed = undefined;
    await one.finish();
    expect(one.host.ran.at(-1)!.tests).toHaveLength(10);
  });

  test("a test that skips itself has a result, and a file of them is skipped", async () => {
    const one = project({ [BIG]: names(6), [SMALL]: names(6, "small") });
    one.host.outcome = () => "skip";
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    await one.finish();
    expect(entry(one.state(), BIG)).toMatchObject({
      status: "skipped",
      continued: {
        runs: 1,
        rest: 2,
        total: 6,
        kept: { passed: 0, skipped: 4 },
        ran: { passed: 0, skipped: 2 },
      },
    });
    const big = one.host.ran.filter(({ command }) => command.includes(BIG));
    expect(big.map(({ tests }) => tests.length)).toEqual([6, 2]);
  });

  test("when only tests that skip themselves are left, the file passes with the others", async () => {
    const one = project({ [BIG]: names(6) });
    one.host.outcome = (name) => (/[56]$/.test(name) ? "skip" : "pass");
    one.host.room = 4;
    await one.step();
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests.length)).toEqual([6, 2]);
    expect(entry(one.state(), BIG).status).toBe("passed");
    expect(testResultsText(testResults(one.state(), one.allRuns()))).toStartWith(
      "4 tests passed, 0 failed, 2 skipped.",
    );
  });
});

describe("runners that print something else", () => {
  const ruled = (file: string, command: string) => {
    const rules = { runners: [{ files: [`${file.split("/")[0]}/**`], command }] };
    return JSON.stringify(rules);
  };

  test("pytest: a test whose clean-up was not seen to end runs again", async () => {
    const FILE = "tests/test_a.py";
    const one = project({ [FILE]: [] });
    one.host.rules = ruled(FILE, "pytest {files}");
    const session = (...lines: string[]) => [
      "============================= test session starts ==============================",
      ...lines,
    ];
    // It hangs in what a fixture of the second test does after its `yield`.
    one.host.printed = () => ({
      lines: session(
        "collected 3 items",
        "",
        `${FILE}::test_1 PASSED                     [ 33%]`,
        `${FILE}::test_2 PASSED                     [ 66%]`,
      ),
      stopped: true,
    });
    one.host.listing = () => ({
      exitCode: 0,
      stdout: `${[1, 2, 3].map((index) => `${FILE}::test_${index}\n`).join("")}\n3 tests collected in 0.01s\n`,
      file: null,
    });
    await one.step();
    expect(one.state().partial![0]!.done).toEqual(["test_1"]);
    // The next one alone does not complete the file.
    one.host.printed = () => ({
      lines: session(
        "collected 1 item",
        "",
        `${FILE}::test_3 PASSED                     [100%]`,
        "",
        "============================== 1 passed in 0.01s ===============================",
      ),
    });
    await one.step();
    expect([...one.written.values()].at(-1)).toBe(`${FILE}::test_2\n${FILE}::test_3\n`);
    expect(entry(one.state(), FILE).status).toBe("pending");
    expect(entry(one.state(), FILE).rerunReason).toContain("gave no result: test_2.");
  });

  test("Vitest: what a filter leaves out is not counted a second time as skipped", async () => {
    const one = project({ [BIG]: names(10) });
    one.host.rules = ruled(BIG, "vitest run --reporter=verbose {files}");
    one.host.listing = () => ({
      exitCode: 0,
      stdout: JSON.stringify(names(10).map((name) => ({ name, file: `/work/${BIG}` }))),
      file: null,
    });
    const line = (sign: string) => (name: string) => ` ${sign} ${BIG} > ${name}`;
    one.host.printed = () => ({ lines: names(4).map(line("✓")), stopped: true });
    await one.step();
    one.host.printed = () => ({
      lines: [
        ...names(4).map(line("↓")),
        ...names(10).slice(4).map(line("✓")),
        "",
        " Test Files  1 passed (1)",
        "      Tests  6 passed | 4 skipped (10)",
      ],
    });
    await one.finish();
    expect(one.host.ran).toHaveLength(2);
    expect(entry(one.state(), BIG).status).toBe("passed");
    expect(testResultsText(testResults(one.state(), one.allRuns()))).toStartWith(
      "10 tests passed, 0 failed, 0 skipped.",
    );
  });

  test.each<[string, string[], string[]]>([
    ["has all its results: it passes", ["A.test_1"], ["passed", "pending"]],
    // It imports `B` and has another class behind it.
    [
      "holds more: both run again",
      ["A.test_1", "B.test_1", "B.test_2", "Z.test_1"],
      ["pending", "pending"],
    ],
  ])("unittest: a file whose own list %s", async (_, tests, statuses) => {
    const files = ["tests/test_a.py", "tests/test_b.py"];
    const one = project({ [files[0]!]: [], [files[1]!]: [] });
    one.host.rules = ruled(files[0]!, "python3 -m unittest {files}");
    const module = (name: string) => `tests.test_${name.startsWith("B") ? "b" : "a"}.${name}`;
    one.host.printed = () => ({
      lines: ["A.test_1", "B.test_1", "B.test_2"].map(
        (name, index) => `${name.slice(2)} (${module(name)}) ...${index < 2 ? " ok" : " "}`,
      ),
      stopped: true,
    });
    one.host.listing = () => ({
      exitCode: 0,
      stdout: `${tests.map((name) => `orkestrator-test ${module(name)}\n`).join("")}orkestrator-tests ${tests.length} 0\n`,
      file: null,
    });
    await one.step();
    expect(one.host.listings).toHaveLength(1);
    expect(one.host.listings[0]!.map(({ command }) => command.endsWith(` ${files[0]}`))).toEqual([
      true,
    ]);
    expect(files.map((file) => entry(one.state(), file).status)).toEqual(
      statuses as ChangeTestItem["status"][],
    );
  });
});

test("results behind a file without any may be of a run it started, so none are kept", async () => {
  const OUTER = "src/a.test.ts";
  const one = project({ [OUTER]: names(3, "a"), [BIG]: names(6) });
  one.host.printed = () => ({
    lines: ["", `${OUTER}:`, "", `${BIG}:`, "(pass) keeps 1 [1.00ms]", "(pass) keeps 2 [1.00ms]"],
    stopped: true,
  });
  await one.step();
  expect(one.state().partial).toBeUndefined();
  one.host.printed = undefined;
  await one.finish();
  expect(one.host.ran.at(-1)!.tests).toEqual([...names(3, "a"), ...names(6)]);
});

test("a list with a character that does not exist: that file runs whole, another goes on", () => {
  const units = ["t1", "t2"].map((id) => unitOf(id, ["keeps 1"]));
  const { state } = units[0]!;
  state.partial = units.map(({ unit }) => unit.partial);
  const listing = (name: string): TestListing => ({
    exitCode: 1,
    stdout: "",
    file: `<testsuites><testsuite name="a"><testcase name="keeps 1" /><testcase name="${name}" /></testsuite></testsuites>`,
  });
  const continued = continueUnits(
    state,
    units.map(({ unit }) => unit),
    { environment: "packages", lists: [listing("a&#1114112;"), listing("a&#228;")] },
  );
  expect(continued.map((unit) => unit.tests.map((one) => one.name))).toEqual([["aä"]]);
  expect(state.partial[0]!.whole).toContain("could not be listed for certain");
});

test("what is kept of all files together stays within its bound while they go on", () => {
  const long = names(225, "x".repeat(400));
  const units = Array.from({ length: 6 }, (_, index) => unitOf(`t${index}`, long.slice(0, 25)));
  const { state } = units[0]!;
  state.partial = units.map(({ unit }) => unit.partial);
  const file = `<testsuites><testsuite name="a">${long.map((name) => `<testcase name="${name}" />`).join("")}</testsuite></testsuites>`;
  const continued = continueUnits(
    state,
    units.map(({ unit }) => unit),
    { environment: "packages", lists: units.map(() => ({ exitCode: 1, stdout: "", file })) },
  );
  continued.forEach((unit, index) => markContinued(unit, "run-1", `test-${index}`));
  // Each holds about 90 KB, which alone would fit.
  expect(continued).toHaveLength(4);
  const held = state.partial.flatMap(({ done, run }) => [...done, ...(run?.asked ?? [])]);
  expect(held.reduce((sum, name) => sum + name.length + 1, 0)).toBeLessThanOrEqual(
    CHANGE_TEST_LIMITS.partialTotalBytes,
  );
  expect(state.partial.filter((partial) => partial.whole)).toHaveLength(2);
});

/** A file of which these tests finished. */
function unitOf(id: string, done: string[]) {
  const item = { id, kind: "file", target: `src/${id}.test.ts`, status: "pending" };
  const partial: PartialTestRun = {
    items: [id],
    headRef: A,
    command: "bun test {files}",
    cwd: ".",
    environment: "packages",
    done,
    skipped: [],
    durationMs: 1,
    runs: 0,
  };
  const entries = [item as ChangeTestItem];
  return {
    state: newChangeTestState("required"),
    unit: { partial, entries, template: partial.command, files: [`./${item.target}`] },
  };
}

test("pytest gets a path with a space as it is, in a file no shell reads", () => {
  const file = "tests/my dir/test_a.py";
  const scan = scanOf({}, [file]);
  scan.files[0]!.run = { command: "pytest {files}", cwd: ".", args: [file], byDefault: true };
  const { state } = checkTestList({
    state: handOverTests(newChangeTestState("required"), "build", list([file], { checks: [] })),
    scan,
  });
  const config = parseChangeTestConfig(scan.config);
  const { partial } = unitOf(state.items[0]!.id, ["test_1"]).unit;
  state.partial = [{ ...partial, command: "pytest -v {files}" }];
  const units = partialUnits(state, scan, config);
  // A shell reads the list command, so there it is quoted.
  expect(listRequests(units)[0]!.command).toBe(`pytest '${file}' --collect-only -q`);
  const tests = [{ id: "test_2", name: "test_2" }];
  const planned = planTestRun({
    state,
    scan,
    config,
    listDirectory: "lists",
    continued: [{ ...units[0]!, tests }],
  })!;
  expect(planned.listFiles).toEqual([
    { path: "lists/continued-01.txt", contents: `${file}::test_2\n` },
  ]);
});

test("a Rust package goes on as one, and its examples run together", () => {
  const command = "cargo test -p shelf {files}";
  const files = ["src/lib.rs", "tests/b.rs"];
  const scan = scanOf({}, files);
  for (const file of scan.files) {
    file.runner = "cargo";
    const args = file.file === "src/lib.rs" ? [] : ["--test", "b"];
    file.run = { command, cwd: ".", args, byDefault: true };
  }
  const { state } = checkTestList({
    state: handOverTests(newChangeTestState("required"), "build", list(files, { checks: [] })),
    scan,
  });
  const config = parseChangeTestConfig(scan.config);
  let listFiles: Array<{ path: string; contents: string }> = [];
  const start = (id: string, continued: ContinuedUnit[] = []): ReviewValidationRun => {
    const planned = planTestRun({ state, scan, config, listDirectory: "lists", continued })!;
    const run = newReviewValidationRun(id, planned.plan);
    const extra = { ...planned, environment: "packages" };
    markRunStarted(state, run, planned.itemsByCommand, undefined, extra);
    listFiles = planned.listFiles;
    return run;
  };
  const settle = (
    run: ReviewValidationRun,
    output: Output,
    over: Partial<ReviewValidationResult>,
  ) => {
    run.status = "completed";
    Object.assign(run.results[0]!, { startedAt: run.startedAt, durationMs: 1_000, ...over });
    const report = collected(output, over);
    settleTestRun(state, run, new Map([[run.results[0]!.id, report]]), {
      environment: "packages",
    });
    requeueUnfinished(state);
  };
  const whole = recorded("cargo-package");
  const first = start("run-1");
  expect(first.plan.commands.map((one) => one.command)).toEqual(["cargo test -p shelf"]);
  // Stopped after the unit tests and three of the six others.
  const cut = {
    stdout: whole.stdout!.split("test t_6")[0]!,
    stderr: whole.stderr!.split("   Doc-tests")[0]!,
  };
  settle(first, cut, { status: "incomplete", exitCode: null, limitation: TIMED_OUT });
  expect(state.partial).toMatchObject([{ items: ["t1", "t2"], package: true }]);

  const units = partialUnits(state, scan, config);
  expect(listRequests(units)).toEqual([
    { command: "cargo test -p shelf -- --list 2>&1", cwd: "." },
  ]);
  const stdout = read("cargo-list-package.stdout.txt");
  const continued = continueUnits(state, units, {
    environment: "packages",
    lists: [{ exitCode: 0, stdout, file: null }],
  });
  expect(continued[0]!.tests.map((one) => one.name)).toEqual([
    "t_2",
    "t_4",
    "t_6",
    "src/lib.rs - one (line 1)",
  ]);
  const second = start("run-2", continued);
  expect(second.plan.commands.map((one) => one.command)).toEqual([
    "cargo test -p shelf -- --exact $(cat lists/continued-01.txt) && cargo test -p shelf --doc",
  ]);
  // The example has no name to give, and runs in the second command.
  expect(listFiles).toEqual([{ path: "lists/continued-01.txt", contents: "t_2\nt_4\nt_6\n" }]);
  // What these two commands really print, with programs in which nothing matches.
  settle(second, recorded("cargo-package-continued"), { status: "passed", exitCode: 0 });
  expect(state.items.map((item) => [item.status, item.detail])).toEqual([
    ["passed", "Continued: 4 of 9 tests ran in a second run."],
    ["passed", "Continued: 4 of 9 tests ran in a second run."],
  ]);
});

test("an older version reads a half-finished entry as one without a result", async () => {
  const one = project({ [BIG]: names(10) });
  one.host.room = 4;
  await one.step();
  await one.pass();
  const older = (state: ChangeTestState) => {
    const { partial: _partial, ...rest } = structuredClone(state);
    return rest as ChangeTestState;
  };
  // In the middle of the continued run, whose exit code would settle a named command.
  const during = entry(older(one.state()), BIG);
  expect(during.status).toBe("pending");
  expect(during.commandId).toBeUndefined();
  // And when that run was stopped as well.
  one.host.room = 2;
  await one.pass();
  expect(entry(older(one.state()), BIG).status).toBe("pending");
});
