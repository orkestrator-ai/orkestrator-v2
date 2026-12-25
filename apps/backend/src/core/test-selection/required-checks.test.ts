import { describe, expect, test } from "bun:test";
import {
  blockingChangeTestFailures,
  canAcceptChangeTest,
  isChangeTestState,
  newChangeTestState,
  openChangeTests,
  unsettledChangeTests,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import { checkTestList, EMPTY_TEST_LIST_PROBLEM } from "./checker.js";
import { parseChangeTestConfig } from "./config.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import { requeueForRetry, requeueUnfinished } from "./settle.js";
import { summarizeTestResults, unsettledReason } from "./summary.js";
import {
  A,
  B,
  entry,
  handed,
  list,
  report,
  runAll,
  scanOf,
  targets,
} from "./test-selection-test-support.js";
import { ticketNamedChecks } from "./ticket-checks.js";

const DOCS = { changedFiles: [{ path: "docs/guide.md", deleted: false }] };

/** A list under the rules for required checks. */
const required = (
  submitted: SubmittedTestList,
  by: "build" | "fix" = "build",
  state: ChangeTestState = newChangeTestState("required"),
) => handed(submitted, by, state);

const ticketOf = (...lines: string[]) =>
  ticketNamedChecks({
    description: `Text\n\n## Checks\n\n${lines.map((line) => `- ${line}`).join("\n")}`,
  });

const commandsOf = (...commands: string[]) =>
  list([], {
    tests: commands.map((target) => ({
      kind: "command" as const,
      target,
      reason: "Covers it.",
    })),
  });

/** What a run started now would execute. */
const planned = (state: ChangeTestState, scan: ChangeTestScan) =>
  planTestRun({
    state,
    scan,
    config: parseChangeTestConfig(scan.config),
    listDirectory: "lists",
  })?.plan.commands.map(({ command }) => command) ?? [];

const later = (changedFiles: string[], affected: string[] = [], files: string[] = []) =>
  scanOf(
    {
      head: B,
      since: [
        {
          headRef: A,
          ancestor: true,
          changedFiles,
          globalChanges: [],
          affected: affected.map((file) => ({ file, via: "src/app.ts", reason: "imports" })),
        },
      ],
    },
    files,
  );

describe("which checks are required", () => {
  test("a documentation-only change runs the tests the ticket and the agent name", () => {
    const scan = scanOf(
      {
        ...DOCS,
        direct: [{ file: "src/readme.test.ts", via: "docs/guide.md", reason: "names-path" }],
      },
      ["src/docs.test.ts"],
    );
    const { state, problem } = checkTestList({
      state: required(list(["src/docs.test.ts"])),
      scan,
      ticket: ticketOf("python3 -m pytest tests/test_docs.py", "git diff --check"),
    });
    expect(problem).toBeUndefined();
    expect(targets(state)).toEqual(["src/docs.test.ts"]);
    expect(targets(state, "command")).toEqual(["python3 -m pytest tests/test_docs.py"]);
    expect(targets(state, "check")).toEqual(["git diff --check", "lint"]);
    expect(planned(state, scan)).toEqual([
      "git diff --check",
      "lint",
      "python3 -m pytest tests/test_docs.py",
      "bun test ./src/docs.test.ts",
    ]);
    expect(state.notes.join()).toContain("Orkestrator added no code tests of its own");
  });

  test("a documentation-only change nobody asked a test for still runs none", () => {
    const { state, problem } = checkTestList({ state: required(list([])), scan: scanOf(DOCS) });
    expect(problem).toBeUndefined();
    expect(targets(state)).toEqual([]);
    expect(targets(state, "command")).toEqual([]);
    expect(state.notes).toContain("Only documentation changed, so no code test runs.");
  });

  test("a check the ticket names and no agent handed over is added, and says who asked", () => {
    const { state } = checkTestList({
      state: required(list(["src/app.test.ts"])),
      scan: scanOf({}, ["src/app.test.ts"]),
      ticket: ticketOf("npm run e2e", "mise run typecheck", "Open the page and look"),
    });
    expect(entry(state, "npm run e2e")).toMatchObject({
      kind: "command",
      addedBy: "orkestrator",
      ticket: true,
      reason: "The ticket asks for it.",
    });
    expect(entry(state, "mise run typecheck")).toMatchObject({ kind: "check", ticket: true });
    expect(state.notCovered[0]).toBe(
      "The ticket asks for “Open the page and look”: not run, because it is not a command Orkestrator can run.",
    );
    expect(isChangeTestState(state)).toBe(true);
  });

  test("an entry the agent handed over too is marked, not listed twice", () => {
    const { state } = checkTestList({
      state: required(commandsOf("npm test")),
      scan: scanOf(),
      ticket: ticketOf("npm test"),
    });
    expect(targets(state, "command")).toEqual(["npm test"]);
    expect(entry(state, "npm test")).toMatchObject({
      addedBy: "build",
      ticket: true,
      reason: "The ticket asks for it. Covers it.",
    });
  });

  test("the ticket's check runs even where the project runs it only for other files", () => {
    const scheduler = JSON.stringify({
      commandProfiles: { "bun run e2e": { onDemand: { when: ["docker/**"] } } },
    });
    const scan = scanOf({ config: { rules: null, scheduler } });
    const { state, config } = checkTestList({
      state: required(commandsOf("bun run e2e")),
      scan,
      ticket: ticketOf("bun run e2e"),
    });
    const plan = planTestRun({ state, scan, config, listDirectory: "lists" })!.plan;
    expect(plan.commands.find((one) => one.command === "bun run e2e")).toMatchObject({
      always: true,
    });
  });

  test("a later list cannot take a requested command or check off, even one that failed", () => {
    const scan = scanOf();
    const { state } = checkTestList({
      state: required({ ...commandsOf("no-such-tool", "npm test"), checks: ["lint", "types"] }),
      scan,
    });
    runAll(state, scan, (command) =>
      command === "no-such-tool"
        ? {
            status: "failed",
            exitCode: 127,
            limitation: "The tool `no-such-tool` is missing on this machine.",
          }
        : {},
    );
    const next = checkTestList({
      state: required({ ...commandsOf("npm test"), checks: ["lint"] }, "fix", state),
      scan,
    });
    expect(targets(next.state, "command")).toEqual(["no-such-tool", "npm test"]);
    expect(targets(next.state, "check")).toEqual(["lint", "types"]);
  });

  test("a type check listed as a test does not count as one", () => {
    const { state, problem } = checkTestList({
      state: required(commandsOf("npx tsc --noEmit", "npm run lint")),
      scan: scanOf(),
    });
    expect(problem).toBe(EMPTY_TEST_LIST_PROBLEM);
    expect(entry(state, "npx tsc --noEmit").kind).toBe("check");
    expect(state.notes.join()).toContain("does not count as a test");
  });

  test("the rules in a change cannot switch off a test that skipped itself", () => {
    const files = ["src/app.test.ts", "src/skips.test.ts"];
    const scan = scanOf({}, files);
    const { state } = checkTestList({ state: required(list(files)), scan });
    runAll(state, scan, undefined, (command) =>
      command.startsWith("bun test")
        ? report({ "src/app.test.ts": "passed", "src/skips.test.ts": "skipped" })
        : undefined,
    );
    const rules = JSON.stringify({
      runners: [{ files: ["src/skips.test.ts"], command: null, reason: "it needs a Mac" }],
    });
    const next = checkTestList({
      state,
      scan: scanOf(
        {
          changedFiles: [
            { path: "src/app.ts", deleted: false },
            { path: ".orkestrator-change-tests.json", deleted: false },
          ],
          config: { rules, scheduler: null },
        },
        files,
      ),
    });
    expect(targets(next.state)).toContain("src/skips.test.ts");
  });

  test("a change that is not documentation goes on without a test only with a recorded reason", () => {
    const styles = scanOf({
      changedFiles: [{ path: "src/app.css", deleted: false }],
    });
    expect(checkTestList({ state: required(list([])), scan: styles }).problem).toBe(
      EMPTY_TEST_LIST_PROBLEM,
    );
    const { state, problem } = checkTestList({
      state: required(list([], { noTestsReason: "Only a colour changed." })),
      scan: styles,
    });
    expect(problem).toBeUndefined();
    expect(state.notCovered[0]).toBe(
      "No test runs for this change. The reason given: Only a colour changed.",
    );
    expect(summarizeTestResults(state).noTestsReason).toBe("Only a colour changed.");
  });

  test("a project without any test can finish once a step has said why none runs", () => {
    const bare = scanOf({ testFileCount: 0 });
    const empty = list([], { fullSuiteCommand: null, noTestsReason: "The project has no tests." });
    expect(checkTestList({ state: required(empty), scan: bare }).problem).toBe(
      EMPTY_TEST_LIST_PROBLEM,
    );
    const asked = { ...required(empty), listProblem: EMPTY_TEST_LIST_PROBLEM };
    const { state, problem } = checkTestList({ state: asked, scan: bare });
    expect(problem).toBeUndefined();
    expect(state.notCovered[0]).toContain("The project has no tests.");
    // Not where it has some.
    expect(checkTestList({ state: asked, scan: scanOf() }).problem).toBe(EMPTY_TEST_LIST_PROBLEM);
  });

  test("a list started before these rules is still judged by the old ones", () => {
    const { state } = checkTestList({
      state: handed(list(["src/docs.test.ts"])),
      scan: scanOf(DOCS, ["src/docs.test.ts"]),
    });
    expect(targets(state)).toEqual([]);
  });
});

describe("results for the final commit", () => {
  test("a fix makes every required test it could affect run again", () => {
    const files = ["src/app.test.ts", "src/other.test.ts"];
    const scan = scanOf({}, files);
    const { state } = checkTestList({
      state: required({ ...list(files), checks: ["lint"] }),
      scan,
      ticket: ticketOf("npm run e2e"),
    });
    runAll(state, scan);
    const next = checkTestList({ state, scan: later(["src/app.ts"], ["src/app.test.ts"], files) });
    const rerun = next.state.items.filter((item) => item.status === "pending");
    expect(rerun.map((item) => item.target).sort()).toEqual([
      "lint",
      "npm run e2e",
      "src/app.test.ts",
    ]);
  });

  test("a command runs again after a later documentation change, which it may read", () => {
    const scan = scanOf();
    const { state } = checkTestList({ state: required(commandsOf("npm test")), scan });
    runAll(state, scan);
    const next = checkTestList({ state, scan: later(["docs/guide.md"]) });
    expect(entry(next.state, "npm test").status).toBe("pending");
  });

  test("an accepted failure is accepted for the commit it was seen at", () => {
    const scan = scanOf({}, ["src/app.test.ts"]);
    const { state } = checkTestList({ state: required(list(["src/app.test.ts"])), scan });
    runAll(state, scan, (command) => (command === "lint" ? { status: "failed", exitCode: 1 } : {}));
    entry(state, "lint").accepted = {
      reason: "Known.",
      acceptedAt: "2026-12-25T00:00:00.000Z",
      headRef: A,
    };
    expect(blockingChangeTestFailures(state)).toEqual([]);
    expect(entry(checkTestList({ state, scan }).state, "lint").accepted).toBeDefined();
    const next = entry(checkTestList({ state, scan: later(["src/app.ts"]) }).state, "lint");
    expect(next.accepted).toBeUndefined();
    expect(next.status).toBe("pending");
  });
});

describe("what counts as a pass", () => {
  const run = (
    outcome: Parameters<typeof runAll>[2],
    submitted = commandsOf("npm test"),
    reports?: Parameters<typeof runAll>[3],
  ) => {
    const scan = scanOf({}, ["src/app.test.ts"]);
    const { state } = checkTestList({ state: required(submitted), scan });
    runAll(state, scan, outcome, reports);
    return state;
  };

  test.each([
    ["counted none", { testsRun: 0 }],
    ["said it ran none", { limitation: "Its output says that no tests ran" }],
  ])("a test command that exits 0 but %s does not pass", (_, outcome) => {
    const state = run((command) => (command === "npm test" ? outcome : {}));
    expect(entry(state, "npm test")).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(entry(state, "npm test").detail).toStartWith("Ran no tests.");
    expect(blockingChangeTestFailures(state).map((item) => item.target)).toEqual(["npm test"]);
  });

  test("nor does a listed file in a run without tests", () => {
    const state = run(
      (command) => (command.startsWith("bun test") ? { testsRun: 0 } : {}),
      list(["src/app.test.ts"]),
    );
    expect(entry(state, "src/app.test.ts").detail).toStartWith("Ran no tests.");
  });

  test("an unknown count may pass and says so; a check has none to give", () => {
    const state = run(() => ({}));
    expect(entry(state, "npm test")).toMatchObject({
      status: "passed",
      detail: "How many tests ran is unknown.",
    });
    expect(entry(state, "lint").detail).toBeUndefined();
    const counted = run(() => ({ testsRun: 12 }));
    expect(entry(counted, "npm test").detail).toBeUndefined();
  });
});

describe("problems of the machine", () => {
  const MISSING = {
    status: "failed",
    exitCode: 127,
    limitation: "The tool `pytest` is missing on this machine.",
  } as const;
  const start = (outcome: Parameters<typeof runAll>[2]) => {
    const scan = scanOf();
    const { state } = checkTestList({ state: required(commandsOf("pytest")), scan });
    runAll(state, scan, outcome);
    return { scan, state };
  };

  test.each([
    ["a missing tool", MISSING],
    ["a lost worker", { status: "running", exitCode: null, limitation: null }],
    [
      "no exit code",
      {
        status: "incomplete",
        exitCode: null,
        limitation: "Validation command ended without an exit code",
      },
    ],
  ] as Array<[string, object]>)(
    "%s is no failure of the change and runs once more",
    (_, outcome) => {
      const failing = (command: string) => (command === "pytest" ? outcome : {});
      const { scan, state } = start(failing);
      expect(entry(state, "pytest")).toMatchObject({ status: "unfinished" });
      expect(entry(state, "pytest").machineProblem).toBeString();
      expect(requeueUnfinished(state)).toBe(1);
      runAll(state, scan, failing);
      expect(requeueUnfinished(state)).toBe(0);
      expect(entry(state, "pytest")).toMatchObject({ status: "unfinished", machineRetried: true });
      expect(unsettledReason(state)).toContain("pytest");
      // A person who asks for a new run gets both tries again.
      expect(requeueForRetry(state)).toBe(1);
      expect(entry(state, "pytest").machineRetried).toBeUndefined();
    },
  );

  test("a second try that works leaves no trace of the problem", () => {
    const { scan, state } = start((command) => (command === "pytest" ? MISSING : {}));
    requeueUnfinished(state);
    runAll(state, scan, () => ({ testsRun: 3 }));
    expect(openChangeTests(state)).toEqual([]);
    expect(entry(state, "pytest").machineProblem).toBeUndefined();
  });

  test("a time limit is the test's own problem", () => {
    const { state } = start((command) =>
      command === "pytest"
        ? { status: "incomplete", exitCode: null, limitation: "Validation command timed out" }
        : {},
    );
    expect(entry(state, "pytest").machineProblem).toBeUndefined();
    expect(unsettledChangeTests(state)).toHaveLength(1);
  });
});

describe("accepting a check by name", () => {
  test("only a blocking entry of a finished list can be accepted, and the summary names it", () => {
    const scan = scanOf();
    const { state } = checkTestList({
      state: required(commandsOf("npm test", "npm run e2e")),
      scan,
    });
    runAll(state, scan, (command) =>
      command === "npm run e2e" ? { status: "failed", exitCode: 1 } : { testsRun: 1 },
    );
    const failed = entry(state, "npm run e2e");
    expect(canAcceptChangeTest(state, failed)).toBe(false);
    state.status = "finished";
    expect(canAcceptChangeTest(state, failed)).toBe(true);
    expect(canAcceptChangeTest(state, entry(state, "npm test"))).toBe(false);
    failed.accepted = {
      reason: "The site is down.",
      acceptedAt: "2026-12-25T10:00:00.000Z",
      headRef: A,
    };
    expect(isChangeTestState(state)).toBe(true);
    const summary = summarizeTestResults(state);
    expect(summary.outcome).toBe("passed-with-exceptions");
    expect(summary.failed).toEqual([]);
    expect(summary.acceptedByUser).toEqual([
      "npm run e2e did not pass (Exit code 1.). Accepted by the user on 2026-12-25T10:00:00.000Z at aaaaaaaaa: The site is down.",
    ]);
  });
});
