/**
 * A command that failed although its report shows no failure, while one of its
 * files skipped itself. A runner that refuses such a file looks the same as a
 * crash, so that file and one that passed run alone before the other passes count.
 */
import { describe, expect, test } from "bun:test";
import {
  isChangeTestState,
  newChangeTestState,
  openChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { ReviewValidationResult } from "@orkestrator/protocol/review-workflow";
import { testGapSection } from "@orkestrator/protocol/test-gaps";
import { testResults } from "@orkestrator/protocol/test-results";
import { checkTestList } from "./checker.js";
import { recordTestGaps } from "./gaps.js";
import { runnableItems } from "./planner.js";
import { MAX_TEST_RUN_ATTEMPTS, requeueUnfinished } from "./settle.js";
import { summarizeTestResults } from "./summary.js";
import {
  A,
  B,
  entry,
  handed,
  list,
  report,
  runAll,
  scanOf,
} from "./test-selection-test-support.js";

const PASSES = ["src/a.test.ts", "src/b.test.ts"];
const SKIPS = "src/live.test.ts";
const FILES = [...PASSES, SKIPS];
type Status = "passed" | "failed" | "skipped";
type Overrides = Parameters<typeof report>[1];

/**
 * A list of the files, and a runner that says how each command ends. One without an
 * exit code was cut off and left no report.
 */
function change(files = FILES) {
  const scan = scanOf({}, files);
  const { state } = checkTestList({
    state: handed(list(files, { checks: [] }), "build", newChangeTestState("required")),
    scan,
  });
  /** The files each command of each run held. */
  const ran: string[][][] = [];
  const run = (
    exitCode: (held: string[]) => number | null,
    statuses: Record<string, Status> = {},
    overrides: Overrides | ((held: string[]) => Overrides) = {},
  ) => {
    const commands: string[][] = [];
    ran.push(commands);
    const held = (command: string) => files.filter((file) => command.includes(file));
    const done = runAll(
      state,
      scan,
      (command) => {
        const names = held(command);
        commands.push(names);
        const code = exitCode(names);
        const counts = names.map((file) => statusOf(file, statuses));
        const count = (status: Status) => counts.filter((one) => one === status).length;
        return {
          exitCode: code,
          status: code === null ? "incomplete" : code === 0 ? "passed" : "failed",
          testSummary: {
            passed: count("passed"),
            failed: count("failed"),
            skipped: count("skipped"),
            source: "junit",
            files: names.map((file, index) => [
              file,
              Number(counts[index] === "passed"),
              Number(counts[index] === "failed"),
              Number(counts[index] === "skipped"),
            ]),
          },
        } satisfies Partial<ReviewValidationResult>;
      },
      (command) => {
        const names = held(command);
        if (exitCode(names) === null) return undefined;
        return report(
          Object.fromEntries(names.map((file) => [file, statusOf(file, statuses)])),
          typeof overrides === "function" ? overrides(names) : overrides,
        );
      },
    );
    requeueUnfinished(state);
    expect(isChangeTestState(state)).toBe(true);
    return done;
  };
  return { state, run, ran, scan };
}

const statusOf = (file: string, statuses: Record<string, Status>): Status =>
  statuses[file] ?? (file === SKIPS ? "skipped" : "passed");
const statuses = (state: ChangeTestState) => state.items.map((item) => item.status);
/** Exits 1 for a command with a file that skipped itself, as a strict runner does. */
const refusesSkips = (held: string[]) => (held.includes(SKIPS) ? 1 : 0);

describe("a file that skipped itself beside files that passed", () => {
  test("runs alone once, and one pass alone, which keeps the others without another run", () => {
    const { state, run, ran } = change();
    const first = run(refusesSkips);
    // Nothing counts as passed on a guess.
    expect(statuses(state)).toEqual(["pending", "unfinished", "pending"]);
    expect(runnableItems(state).map((item) => item.target)).toEqual([PASSES[0]!, SKIPS]);

    const second = run(refusesSkips);
    expect(ran).toEqual([[FILES], [[PASSES[0]!], [SKIPS]]]);
    expect(statuses(state)).toEqual(["passed", "passed", "skipped"]);
    expect(runnableItems(state)).toEqual([]);
    expect(entry(state, PASSES[0]!)).toMatchObject({ runId: second.id, attempts: 2 });
    const kept = entry(state, PASSES[1]!);
    expect(kept).toMatchObject({ runId: first.id, attempts: 1, headRef: A, durationMs: 5 });
    expect(kept.rerunReason).toBeUndefined();
    expect(kept.besideSkip).toBeUndefined();

    // The skipped file is still named as not tested, once, and nothing else is.
    recordTestGaps(state);
    expect(openChangeTests(state)).toEqual([]);
    const summary = summarizeTestResults(state);
    expect(summary).toMatchObject({ outcome: "passed-with-gaps", didNotFinish: [], failed: [] });
    expect(summary.gaps).toEqual([
      `${SKIPS}: Every test in this file skipped itself. Nothing in it was tested.`,
    ]);
    const section = testGapSection(state);
    expect(section.split(SKIPS)).toHaveLength(2);
    for (const file of PASSES) expect(section).not.toContain(file);
    expect(testResults(state, [first, second]).tests).toMatchObject({
      kind: "counted",
      passed: 2,
      failed: 0,
      skipped: 1,
    });
  });

  test("a runner that accepts the skip explains nothing, so the others run again", () => {
    const { state, run, ran } = change();
    // Something beside the skip makes the command fail, and no test names it.
    const crashes = (held: string[]) => (held.includes(PASSES[1]!) ? 1 : 0);
    run(crashes);
    run(crashes);
    expect(statuses(state)).toEqual(["passed", "pending", "skipped"]);
    run(crashes);
    expect(ran).toEqual([[FILES], [[PASSES[0]!], [SKIPS]], [[PASSES[1]!]]]);
    expect(statuses(state)).toEqual(["passed", "failed", "skipped"]);
    expect(entry(state, PASSES[1]!).detail).toContain("without naming a failing test");
  });

  test("another exit code than the skip alone gives is a failure of its own", () => {
    const { state, run } = change();
    run(() => 5);
    run(refusesSkips);
    expect(statuses(state)).toEqual(["passed", "pending", "skipped"]);
  });

  test("a runner that fails whatever it runs is no refusal of the skip", () => {
    const { state, run } = change();
    // Such as a teardown that fails after a complete report.
    run(() => 1);
    run(() => 1);
    expect(statuses(state)).toEqual(["failed", "pending", "skipped"]);
    run(() => 1);
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
  });

  test("a command that a signal ended is a crash, so nothing is compared with it", () => {
    const { state, run } = change();
    run(() => 134);
    expect(entry(state, SKIPS).skipCheck).toBeUndefined();
    expect(statuses(state)).toEqual(["pending", "pending", "skipped"]);
  });

  test("a single pass runs again by itself, which needs no comparison", () => {
    const { state, run, ran } = change([PASSES[0]!, SKIPS]);
    run(refusesSkips);
    expect(statuses(state)).toEqual(["pending", "skipped"]);
    run(refusesSkips);
    expect(ran).toEqual([[[PASSES[0]!, SKIPS]], [[PASSES[0]!]]]);
    expect(statuses(state)).toEqual(["passed", "skipped"]);
  });

  test("a command that runs the other files as well proves nothing about the skip", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(refusesSkips, {}, { tests: report({ [PASSES[0]!]: "passed", [SKIPS]: "skipped" }).tests });
    expect(statuses(state)).toEqual(["passed", "pending", "skipped"]);
  });

  test("a file that did not load answers for the failure", () => {
    const { state, run } = change();
    const reported = report({ [PASSES[0]!]: "passed", [SKIPS]: "skipped" });
    run(() => 1, {}, { tests: reported.tests });
    expect(statuses(state)).toEqual(["passed", "failed", "skipped"]);
    expect(runnableItems(state)).toEqual([]);
  });

  test("an error outside every test is no skip, and the skipped file stays one", () => {
    const { state, run } = change();
    const outside = report({ "unhandled errors": "failed" });
    const reported = report({
      [PASSES[0]!]: "passed",
      [PASSES[1]!]: "passed",
      [SKIPS]: "skipped",
    });
    run(
      () => 1,
      {},
      {
        tests: [...reported.tests, ...outside.tests],
        verdicts: outside.verdicts!,
        summary: { passed: 2, failed: 1, skipped: 1, source: "junit" },
      },
    );
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
  });

  test("an error outside every test that only the output names keeps no pass", () => {
    const { state, run } = change();
    run(() => 1, {}, { outsideTests: true });
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
    expect(entry(state, SKIPS).skipCheck).toBeUndefined();
  });

  test.each([
    ["the report shows", "report"],
    ["only the output names", "output"],
  ])("an error outside every test that %s stays open when the skip runs alone", (_, where) => {
    const { state, run } = change();
    run(refusesSkips);
    const outside = report({ "unhandled errors": "failed" });
    run(refusesSkips, {}, (held) =>
      !held.includes(SKIPS)
        ? {}
        : where === "output"
          ? { outsideTests: true }
          : {
              tests: [...report({ [SKIPS]: "skipped" }).tests, ...outside.tests],
              verdicts: outside.verdicts!,
              summary: { passed: 0, failed: 1, skipped: 1, source: "junit" },
            },
    );
    expect(statuses(state)).toEqual(["passed", "pending", "failed"]);
    run(refusesSkips);
    expect(statuses(state)).toEqual(["passed", "passed", "failed"]);
    recordTestGaps(state);
    // It is no gap before a Fix looked at it, and it still says that it skipped itself.
    expect(openChangeTests(state).map((item) => item.target)).toEqual([SKIPS]);
    expect(entry(state, SKIPS)).toMatchObject({ verdict: "undetermined" });
    expect(entry(state, SKIPS).gap).toBeUndefined();
    expect(entry(state, SKIPS).detail).toContain("Every test in this file skipped itself.");
  });

  test("a report that is not the whole account keeps no pass", () => {
    const cut = { passed: 2, failed: 0, skipped: 1, source: "junit" as const };
    for (const overrides of [
      { summary: { ...cut, partial: true } },
      { summary: { ...cut, lowerBound: true } },
      { omitted: 1 },
      { summary: { ...cut, source: "output" as const } },
    ]) {
      const { state, run } = change();
      run(() => 1, {}, overrides);
      for (const file of PASSES) expect(entry(state, file).status).not.toBe("passed");
      expect(entry(state, SKIPS).skipCheck).toBeUndefined();
    }
  });

  test("a file that no longer skips itself decides nothing for the others", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(refusesSkips, { [SKIPS]: "failed" });
    expect(statuses(state)).toEqual(["passed", "pending", "failed"]);
    expect(entry(state, SKIPS).skipCheck).toBeUndefined();
  });

  test.each([1, 2])("with %i tries left the check leaves no pass behind", (left) => {
    for (const alone of [1, 0]) {
      const { state, run } = change();
      state.attempts = MAX_TEST_RUN_ATTEMPTS - left;
      run(refusesSkips);
      run((held) => (held.includes(SKIPS) ? alone : 0));
      if (alone === 0) {
        // The check used up the tries, not these files.
        expect(statuses(state)).toEqual(["passed", "pending", "skipped"]);
        run(() => 0);
      }
      expect(statuses(state)).toEqual(["passed", "passed", "skipped"]);
      expect(runnableItems(state)).toEqual([]);
    }
  });

  test("the passes wait while the skip gave no result, and no longer than that", () => {
    for (const answers of [true, false]) {
      const { state, run, ran } = change();
      const first = run(refusesSkips);
      const cutOff = (held: string[]) => (held.includes(SKIPS) ? null : 0);
      run(cutOff);
      expect(statuses(state)).toEqual(["passed", "unfinished", "pending"]);
      run(answers ? refusesSkips : cutOff);
      expect(ran[2]).toEqual([[SKIPS]]);
      if (answers) {
        expect(statuses(state)).toEqual(["passed", "passed", "skipped"]);
        expect(entry(state, PASSES[1]!).runId).toBe(first.id);
      } else {
        expect(statuses(state)).toEqual(["passed", "pending", "unfinished"]);
      }
    }
  });

  test("two commands of one run are settled each by its own skip", () => {
    const WEB = ["web/c.test.ts", "web/d.test.ts", "web/live.test.ts"];
    const { state, run, ran, scan } = change([...FILES, ...WEB]);
    for (const file of scan.files.filter((one) => WEB.includes(one.file))) {
      file.run = { command: "web-test {files}", cwd: ".", args: [file.file], byDefault: true };
    }
    const skips = { [WEB[2]!]: "skipped" as const };
    // The first runner refuses the skip; the second fails for something in `d`.
    const ends = (held: string[]) => (held.includes(SKIPS) || held.includes(WEB[1]!) ? 1 : 0);
    const first = run(ends, skips);
    expect(ran[0]).toEqual([FILES, WEB]);
    expect(first.results.map((result) => result.id)).toEqual(["test-01", "test-02"]);
    run(ends, skips);
    expect(ran[1]).toEqual([[PASSES[0]!], [SKIPS], [WEB[0]!], [WEB[2]!]]);
    expect(statuses(state)).toEqual([
      "passed",
      "passed",
      "skipped",
      "passed",
      "pending",
      "skipped",
    ]);
    expect(entry(state, PASSES[1]!)).toMatchObject({ runId: first.id, commandId: "test-01" });
    run(ends, skips);
    expect(ran[2]).toEqual([[WEB[1]!]]);
    expect(entry(state, WEB[1]!).status).toBe("failed");
  });

  test("a package that only runs as a whole runs once at a time, and proves nothing", () => {
    const UNITS = ["rust/src/lib.rs", "rust/src/parse.rs"];
    const API = "rust/tests/api.rs";
    const files = [...UNITS, API];
    const { state, scan } = change(files);
    for (const file of scan.files) {
      file.runner = "cargo";
      file.run = {
        command: "cargo test -p core {files}",
        cwd: "rust",
        args: file.file === API ? ["--test", "api"] : [],
        byDefault: true,
      };
    }
    const commands: string[][] = [];
    const run = () => {
      const ran: string[] = [];
      commands.push(ran);
      runAll(
        state,
        scan,
        (command) => {
          ran.push(command);
          return { status: "failed", exitCode: 1 };
        },
        () => report({ [UNITS[0]!]: "passed", [UNITS[1]!]: "passed", [API]: "skipped" }),
      );
      requeueUnfinished(state);
    };
    run();
    // The file that skipped itself waits beside a unit test for the same command.
    expect(entry(state, API)).toMatchObject({ status: "pending", skipCheck: { exitCode: 1 } });
    expect(statuses(state)).toEqual(["pending", "unfinished", "pending"]);
    run();
    expect(statuses(state)).toEqual(["pending", "pending", "skipped"]);
    run();
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
    expect(commands).toEqual(Array.from({ length: 3 }, () => ["cargo test -p core"]));
  });

  test("after a repair it runs apart from the start, so one run settles all", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(refusesSkips);
    const scan = scanOf(
      {
        head: B,
        since: [
          {
            headRef: A,
            ancestor: true,
            changedFiles: ["src/app.ts"],
            globalChanges: [],
            affected: PASSES.map((file) => ({ file, via: "src/app.ts", reason: "imports" })),
          },
        ],
      },
      FILES,
    );
    const next = checkTestList({ state, scan }).state;
    const commands: string[] = [];
    runAll(
      next,
      scan,
      (command) => {
        commands.push(command);
        return command.includes(SKIPS) ? { status: "failed", exitCode: 1 } : {};
      },
      (command) =>
        command.includes(SKIPS)
          ? report({ [SKIPS]: "skipped" })
          : report({ [PASSES[0]!]: "passed", [PASSES[1]!]: "passed" }),
    );
    expect(commands).toHaveLength(2);
    expect(requeueUnfinished(next)).toBe(0);
    expect(statuses(next)).toEqual(["passed", "passed", "skipped"]);
  });

  test("a new commit before the check ends it: the passes were for the old one", () => {
    const { state, run } = change();
    run(refusesSkips);
    const next = checkTestList({ state, scan: scanOf({ head: B }, FILES) }).state;
    expect(statuses(next)).toEqual(["pending", "pending", "pending"]);
    expect(runnableItems(next)).toHaveLength(3);
  });
});
