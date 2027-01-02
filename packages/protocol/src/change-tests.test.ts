import { describe, expect, test } from "bun:test";
import {
  askFixFor,
  blockingChangeTestFailures,
  CHANGE_TEST_LIMITS,
  CHANGE_TEST_STOP_CAUSES,
  changeTestFailuresForFix,
  changeTestHoldWords,
  changeTestPartText,
  changeTestSizeText,
  changeTestStopWords,
  countChangeTests,
  forgetFixAsked,
  handOverTests,
  isChangeTestState,
  isPassedPart,
  isRefusedTicketCheck,
  needsChangeTestPass,
  newChangeTestState,
  openChangeTests,
  parseSubmittedTestList,
  partNamesText,
  requiresChangeTests,
  silentTestRunner,
  splitSuiteDetail,
  suitePassedWhole,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
  type SubmittedTestList,
  SUBMITTED_TEST_LIST_JSON_SCHEMA,
  holdingChangeTests,
  unrepairedChecks,
} from "./change-tests.js";
import { parseImplementationHandover } from "./implementation-handover.js";
import { resolvePipelineTestOrder } from "./pipeline-test-order.js";

const list = (overrides: Partial<SubmittedTestList> = {}): SubmittedTestList => ({
  tests: [{ kind: "file", target: "src/a.test.ts", reason: "Covers it." }],
  checks: ["lint"],
  testFilesCommand: null,
  fullSuiteCommand: null,
  notCovered: [],
  noTestsReason: null,
  ...overrides,
});

describe("a handed-over test list", () => {
  test("is trimmed and bounded", () => {
    const parsed = parseSubmittedTestList({
      ...list(),
      tests: [{ kind: "file", target: " ./src/a.test.ts ", reason: "x".repeat(900) }],
      checks: ["  lint ", ""],
    });
    expect(parsed.tests[0]!.target).toBe("src/a.test.ts");
    expect(parsed.tests[0]!.reason.length).toBe(300);
    expect(parsed.checks).toEqual(["lint"]);
  });

  test("keeps a command as it was written, its ./ included", () => {
    const { tests } = parseSubmittedTestList(
      list({
        tests: [
          { kind: "command", target: "./gradlew test", reason: "" },
          { kind: "file", target: "./src/a.test.ts", reason: "" },
        ],
      }),
    );
    expect(tests.map(({ target }) => target)).toEqual(["./gradlew test", "src/a.test.ts"]);
  });

  test("keeps the sentence that asks for the full suite", () => {
    const asked = (fullSuiteRequest: unknown) =>
      parseSubmittedTestList({ ...list(), fullSuiteRequest }).fullSuiteRequest;
    expect(asked("  Run everything on every PR. ")).toBe("Run everything on every PR.");
    expect(asked(null)).toBeNull();
    expect(asked("  ")).toBeNull();
    // A list an older version recorded says nothing about it.
    expect("fullSuiteRequest" in parseSubmittedTestList(list())).toBe(false);
    expect(SUBMITTED_TEST_LIST_JSON_SCHEMA.required).toContain("fullSuiteRequest");
  });

  test("names the full suite only with the sentence that asks for it", () => {
    const handOver = (overrides: Partial<SubmittedTestList>) =>
      parseImplementationHandover({
        complete: true,
        summary: "Done.",
        filesChanged: [],
        commandsRun: [],
        notes: [],
        limitations: [],
        testList: list({
          tests: [{ kind: "command", target: "npm test", reason: "All of it." }],
          testFilesCommand: "npm test -- {files}",
          fullSuiteCommand: "npm test",
          ...overrides,
        }),
      }).testList.fullSuiteRequest;
    expect(() => handOver({ fullSuiteRequest: null })).toThrow("fullSuiteRequest");
    expect(handOver({ fullSuiteRequest: "Run npm test on every PR." })).toBe(
      "Run npm test on every PR.",
    );
    // An agent on an older schema was never asked.
    expect(handOver({})).toBeUndefined();
    // A project that can only run everything has nothing smaller to name.
    expect(handOver({ fullSuiteRequest: null, testFilesCommand: null })).toBeNull();
  });

  test("keeps what an agent says cannot run here, and drops what does not read as that", () => {
    const claim = { test: "opens a page", missing: "libgtk-4.so.1" };
    const parsed = parseSubmittedTestList({
      ...list(),
      cannotRunHere: [
        { test: ` ${claim.test} `, missing: ` \`${claim.missing}\` ` },
        { test: "", missing: "ffmpeg" },
        { test: "adds", missing: "``" },
        "ffmpeg",
      ],
    });
    expect(parsed.cannotRunHere).toEqual([claim]);
    // The schema asks for it. A list from before that has none, and is still read.
    expect(SUBMITTED_TEST_LIST_JSON_SCHEMA.required).toContain("cannotRunHere");
    expect(parseSubmittedTestList(list()).cannotRunHere).toBeUndefined();
    expect(parseSubmittedTestList({ ...list(), cannotRunHere: "none" }).cannotRunHere).toEqual([]);
    const many = Array.from({ length: 90 }, () => claim);
    expect(parseSubmittedTestList({ ...list(), cannotRunHere: many }).cannotRunHere).toHaveLength(
      CHANGE_TEST_LIMITS.cannotRunHere,
    );
  });

  test("refuses paths outside the repository and a command without {files}", () => {
    for (const target of ["/etc/passwd", "../x.test.ts", "-rf", "a//b.test.ts"]) {
      expect(() =>
        parseSubmittedTestList(list({ tests: [{ kind: "file", target, reason: "" }] })),
      ).toThrow("repository root");
    }
    expect(() => parseSubmittedTestList(list({ testFilesCommand: "bun test" }))).toThrow("{files}");
  });

  describe("a part of a test file", () => {
    const entry = (extra: Record<string, unknown>) =>
      parseSubmittedTestList({
        ...list(),
        tests: [{ kind: "file", target: "src/a.test.ts", reason: "", ...extra }],
      }).tests[0]!;

    test("is named by full test names, a section or both", () => {
      expect(entry({ tests: [" a > b ", "c", "c"], section: null }).tests).toEqual(["a > b", "c"]);
      expect(entry({ tests: null, section: " orders " }).section).toBe("orders");
      const { properties, required } = SUBMITTED_TEST_LIST_JSON_SCHEMA.properties.tests.items;
      expect([...required].sort()).toEqual(Object.keys(properties).sort());
    });

    test("a list without one stays word for word what it was", () => {
      const plain = { kind: "file", target: "src/a.test.ts", reason: "" } as const;
      for (const extra of [{}, { tests: null, section: null }, { tests: [], section: " " }]) {
        expect(entry(extra)).toEqual(plain);
      }
    });

    test("is refused with what to correct", () => {
      expect(() => entry({ tests: "a" })).toThrow("testList.tests[0].tests must be null or");
      expect(() => entry({ tests: [""] })).toThrow("full names of tests");
      expect(() => entry({ tests: ["x".repeat(501)] })).toThrow("at most 500 characters");
      expect(() => entry({ section: 4 })).toThrow("testList.tests[0].section must be null or");
      expect(() => entry({ tests: Array.from({ length: 201 }, (_, i) => `t ${i}`) })).toThrow(
        "at most 200 tests",
      );
      // A command says itself what it runs.
      for (const part of [{ tests: ["a"] }, { section: "a" }]) {
        expect(() => entry({ kind: "command", target: "npm test", ...part })).toThrow(
          "is a command, which runs as written",
        );
      }
      const many = Array.from({ length: 11 }, (_, file) => ({
        kind: "file" as const,
        target: `src/${file}.test.ts`,
        reason: "",
        tests: Array.from({ length: 200 }, (_, index) => `t ${index}`),
      }));
      expect(() => parseSubmittedTestList(list({ tests: many }))).toThrow("2000 are the most");
    });
  });

  test("an empty list needs a reason to be handed over at all", () => {
    const handover = (testList: SubmittedTestList) => ({
      complete: true,
      summary: "Done.",
      filesChanged: [],
      commandsRun: [],
      notes: [],
      limitations: [],
      testList,
    });
    expect(() => parseImplementationHandover(handover(list({ tests: [] })))).toThrow();
    const reasoned = handover(list({ tests: [], noTestsReason: "Only a comment changed." }));
    expect(parseImplementationHandover(reasoned).testList.noTestsReason).toBe(
      "Only a comment changed.",
    );
    expect(() => parseImplementationHandover({ ...handover(list()), testList: undefined })).toThrow(
      "testList",
    );
  });
});

describe("a change's test state", () => {
  test("keeps one unchecked list per step", () => {
    let state = handOverTests(undefined, "build", list());
    state = handOverTests(state, "fix", list());
    state = handOverTests(state, "fix", list({ checks: ["newer"] }));
    expect(state.handovers!.map(({ by }) => by)).toEqual(["build", "fix"]);
    expect(state.handovers![1]!.list.checks).toEqual(["newer"]);
    expect(isChangeTestState(state)).toBe(true);
  });

  test("keeps the claims of every step until they are checked", () => {
    const one = { test: "a", missing: "ffmpeg" };
    const first = handOverTests(undefined, "build", list({ cannotRunHere: [one] }));
    const refused = { ...first, cannotRunHere: [{ ...one, problem: "It is installed." }] };
    expect(isChangeTestState(refused)).toBe(true);
    expect(handOverTests(refused, "fix", list({ cannotRunHere: [] })).cannotRunHere).toEqual(
      refused.cannotRunHere,
    );
    const two = { test: "b", missing: "ffmpeg" };
    expect(
      handOverTests(refused, "fix", list({ cannotRunHere: [two, one] })).cannotRunHere,
    ).toEqual([two, one]);
    for (const cannotRunHere of [[{ test: "a" }], [{ ...one, holds: "yes" }], {}]) {
      expect(isChangeTestState({ ...first, cannotRunHere })).toBe(false);
    }
  });

  test("a file that was stopped partway is kept within its bounds", () => {
    const partial = {
      items: ["t1"],
      headRef: "a".repeat(40),
      command: "bun test {files}",
      cwd: ".",
      environment: "abc",
      done: ["one"],
      skipped: [],
      durationMs: 5,
      runs: 1,
      run: { runId: "run", commandId: "test-01", asked: ["two"] },
    };
    const valid = (overrides: object) =>
      isChangeTestState({ ...newChangeTestState(), partial: [{ ...partial, ...overrides }] });
    expect(valid({})).toBe(true);
    expect(valid({ rest: 1, total: 2, owed: true, whole: "Its list is not certain." })).toBe(true);
    expect(valid({ listed: "abc" })).toBe(true);
    for (const wrong of [
      { done: undefined },
      { done: Array.from({ length: CHANGE_TEST_LIMITS.partialTests + 1 }, () => "one") },
      { headRef: "main" },
      { environment: "" },
      { runs: -1 },
      { run: { runId: "run" } },
      { owed: false },
      { listed: "" },
    ])
      expect(valid(wrong)).toBe(false);
    const many = Array.from({ length: CHANGE_TEST_LIMITS.partialRuns + 1 }, () => partial);
    expect(isChangeTestState({ ...newChangeTestState(), partial: many })).toBe(false);
  });

  test("remembers which failing tests a Fix was shown", () => {
    const item: ChangeTestItem = {
      id: "t1",
      kind: "command",
      target: "npm test",
      addedBy: "build",
      reason: "",
      status: "failed",
      caused: true,
      failures: [
        { test: "adds", open: true, caused: true },
        { test: "slow", open: true },
      ],
    };
    const broken: ChangeTestItem = { ...item, id: "t2", failures: [], alreadyBroken: true };
    askFixFor([item, broken]);
    expect(item).toMatchObject({ fixAsked: true, failures: [{ asked: true }, { asked: true }] });
    expect(broken.fixAsked).toBeUndefined();
    expect(isChangeTestState({ ...newChangeTestState("required"), items: [item] })).toBe(true);
    forgetFixAsked(item);
    expect(item.fixAsked).toBeUndefined();
    expect(item.failures).toEqual([
      { test: "adds", open: true, caused: true },
      { test: "slow", open: true },
    ]);
    for (const failures of [[{ open: true }], [{ test: "a", caused: false }], "adds"]) {
      const state = { ...newChangeTestState("required"), items: [{ ...item, failures }] };
      expect(isChangeTestState(state)).toBe(false);
    }
  });

  test("rejects a malformed record", () => {
    const state = newChangeTestState();
    expect(isChangeTestState(state)).toBe(true);
    expect(isChangeTestState({ ...state, version: 2 })).toBe(false);
    expect(isChangeTestState({ ...state, headRef: "main" })).toBe(false);
    expect(isChangeTestState({ ...state, items: [{ id: "t1" }] })).toBe(false);
    const item = {
      id: "t1",
      kind: "file",
      target: "a.test.ts",
      addedBy: "build",
      reason: "",
      status: "pending",
    };
    expect(isChangeTestState({ ...state, items: [item] })).toBe(true);
    expect(isChangeTestState({ ...state, items: [item, item] })).toBe(false);
  });

  const state = (items: Partial<ChangeTestItem>[]): ChangeTestState => ({
    ...newChangeTestState("required"),
    status: "running",
    items: items.map((item, index) => ({
      id: `t${index + 1}`,
      kind: "file",
      target: `src/${index + 1}.test.ts`,
      addedBy: "build",
      reason: "",
      status: "pending",
      ...item,
    })),
  });
  const at = "2026-12-26T10:00:00.000Z";
  const running = { runId: "run-1", headRef: "a".repeat(40), startedAt: at, items: 1 };

  test("knows since when its runner does not answer, until that run is over", () => {
    const silent = state([{}]);
    expect(silentTestRunner(silent)).toBeUndefined();
    expect(changeTestHoldWords(silent)).toBeUndefined();
    // A runner whose process is gone is only asked about again.
    silent.runs = [{ ...running, lost: { tries: 1, retryAt: at } }];
    expect(changeTestHoldWords(silent)).toBeUndefined();
    silent.runs = [{ ...running, lost: { tries: 0, retryAt: at, since: at } }];
    expect(isChangeTestState(silent)).toBe(true);
    expect(silentTestRunner(silent)).toBe(at);
    expect(changeTestHoldWords(silent)).toEqual({
      short: "runner hangs",
      step: "Runner does not answer",
      because: "their test runner does not answer",
    });
    // A stop that names its own reason comes first.
    silent.capacityStop = { reason: "Lost.", at, retryAt: at, cause: "runner-lost" };
    expect(changeTestHoldWords(silent)!.because).toBe(
      "their runner was lost before they could start",
    );
    delete silent.capacityStop;
    silent.runs[0]!.completedAt = at;
    expect(changeTestHoldWords(silent)).toBeUndefined();
    silent.runs = [{ ...running, lost: { tries: 0, retryAt: at, since: "now" } }];
    expect(isChangeTestState(silent)).toBe(false);
  });

  test("offers Fix the failures it can start on, each unclear one once", () => {
    const failures = (items: Partial<ChangeTestItem>[]) =>
      changeTestFailuresForFix(state(items)).map((item) => item.id);
    expect(
      failures([
        { status: "failed", verdict: "related" },
        { status: "failed", verdict: "undetermined" },
        { status: "failed", verdict: "undetermined", fixAsked: true },
        { status: "failed", verdict: "unrelated" },
        { status: "pending" },
        { status: "passed" },
      ]),
    ).toEqual(["t1", "t2"]);
  });

  test("a file that skipped every test needs a result; a suite left out does not", () => {
    const item = (id: string, kind: "file" | "command") => ({
      id,
      kind,
      target: id,
      addedBy: "build" as const,
      reason: "",
      status: "skipped" as const,
    });
    const state = { ...newChangeTestState(), items: [item("a", "file"), item("b", "command")] };
    expect(unsettledChangeTests(state).map(({ id }) => id)).toEqual(["a"]);
    expect(countChangeTests(state)).toMatchObject({ skipped: 1, unsettled: 1 });
  });

  describe("with required checks", () => {
    const COMMIT = "a".repeat(40);
    const failed: ChangeTestItem = {
      id: "t1",
      kind: "command",
      target: "npm run e2e",
      addedBy: "orkestrator",
      reason: "The ticket asks for it.",
      status: "failed",
      verdict: "undetermined",
      headRef: COMMIT,
      ticket: true,
    };
    const state = (item: Partial<ChangeTestItem> = {}): ChangeTestState => ({
      ...newChangeTestState("required"),
      status: "finished",
      headRef: COMMIT,
      items: [{ ...failed, ...item }],
    });
    test("a record holds the ticket's mark, what was tried, and a gap", () => {
      expect(
        isChangeTestState(
          state({
            machineProblem: "No tool.",
            machineRetried: true,
            caused: true,
            fixAsked: true,
            waived: true,
          }),
        ),
      ).toBe(true);
      expect(isChangeTestState(state({ failedFiles: ["a.test.ts"] }))).toBe(true);
      const timedOut = { headRef: COMMIT, limitMs: 60_000, runs: 2 };
      expect(isChangeTestState(state({ capacityWaitMs: 5, timedOut }))).toBe(true);
      expect(isChangeTestState(state({ capacityWaitMs: -5 }))).toBe(false);
      expect(isChangeTestState(state({ timedOut: { ...timedOut, headRef: "main" } }))).toBe(false);
      const skipCheck = { runId: "run-1", commandId: "test-01", exitCode: 1 };
      expect(isChangeTestState(state({ skipCheck }))).toBe(true);
      expect(isChangeTestState(state({ skipCheck: { ...skipCheck, exitCode: 0.5 } }))).toBe(false);
      expect(isChangeTestState(state({ skipCheck: { ...skipCheck, runId: "" } }))).toBe(false);
      expect(isChangeTestState(state({ skipCheck: { ...skipCheck, refused: true } }))).toBe(true);
      expect(
        isChangeTestState(state({ skipCheck: { ...skipCheck, refused: false as never } })),
      ).toBe(false);
      const besideSkip = { skipped: ["t3"], control: "t1" };
      expect(isChangeTestState(state({ besideSkip }))).toBe(true);
      expect(isChangeTestState(state({ besideSkip: { ...besideSkip, skipped: [] } }))).toBe(false);
      expect(isChangeTestState(state({ besideSkip: { ...besideSkip, control: "" } }))).toBe(false);
      const at = "2026-12-26T10:00:00.000Z";
      const capacityStop: NonNullable<ChangeTestState["capacityStop"]> = {
        reason: "No room.",
        at,
        retryAt: at,
      };
      expect(isChangeTestState({ ...state(), capacityStop })).toBe(true);
      expect(isChangeTestState({ ...state(), capacityStop: { ...capacityStop, at: "" } })).toBe(
        false,
      );
      for (const cause of CHANGE_TEST_STOP_CAUSES) {
        const unstarted = { runs: 1, reason: "It did not start.", cause };
        expect(isChangeTestState({ ...state(), capacityStop: { ...capacityStop, cause } })).toBe(
          true,
        );
        expect(isChangeTestState(state({ unstarted }))).toBe(true);
      }
      expect(
        isChangeTestState({ ...state(), capacityStop: { ...capacityStop, cause: "tired" } }),
      ).toBe(false);
      expect(isChangeTestState({ ...state(), startAfter: at })).toBe(true);
      expect(isChangeTestState({ ...state(), startAfter: "soon" })).toBe(false);
      const run = { runId: "run-1", headRef: COMMIT, startedAt: at, items: 1 };
      const lost = { tries: 1, retryAt: at };
      expect(isChangeTestState({ ...state(), runs: [{ ...run, lost }] })).toBe(true);
      expect(isChangeTestState({ ...state(), runs: [{ ...run, lost: { tries: 1 } }] })).toBe(false);
      const withRun = (extra: object) => ({ ...state(), runs: [{ ...run, ...extra }] });
      const leftOut = [{ target: "e2e/orders.ts", addedBy: "build", reason: "Covers it." }];
      for (const good of [
        withRun({ lost: { ...lost, ended: true, hung: true } }),
        withRun({ endedEarly: true, stillQueued: [{ commandId: "test-01", waitedMs: 0 }] }),
        withRun({ endAgain: { tries: 1, at } }),
        state({ knownBroken: true }),
        { ...state(), leftOut },
      ]) {
        expect(isChangeTestState(good)).toBe(true);
      }
      for (const bad of [
        withRun({ lost: { ...lost, ended: "yes" } }),
        withRun({ lost: { ...lost, hung: 1 } }),
        withRun({ stillQueued: [{ commandId: "", waitedMs: 0 }] }),
        withRun({ stillQueued: [{ commandId: "test-01", waitedMs: -1 }] }),
        withRun({ endAgain: { tries: 1, at: "soon" } }),
        { ...state(), items: [{ ...state().items[0], knownBroken: "yes" }] },
        { ...state(), leftOut: [{ target: "e2e/orders.ts", reason: "Covers it." }] },
        { ...state(), leftOut: leftOut[0] },
      ]) {
        expect(isChangeTestState(bad)).toBe(false);
      }
      // A stop from before there were causes was always for lack of room.
      expect(changeTestStopWords(capacityStop)).toEqual(changeTestStopWords({ cause: "no-room" }));
      expect(isChangeTestState(state({ failedFiles: [""] }))).toBe(false);
      expect(isChangeTestState({ ...state(), gapIterations: [-1] })).toBe(false);
      expect(isChangeTestState(state({ gap: "The cause is unclear." }))).toBe(true);
      expect(isChangeTestState(state({ gap: "" }))).toBe(false);
      expect(isChangeTestState({ ...state(), rules: "lenient" })).toBe(false);
      expect(
        isChangeTestState({
          ...state(),
          noTestsReason: "Only a rename.",
          listAsked: true,
          listGap: "No step named a test.",
          gapRounds: 1,
          gapIterations: [1],
        }),
      ).toBe(true);
      expect(requiresChangeTests(state())).toBe(true);
      expect(requiresChangeTests(newChangeTestState())).toBe(false);
    });

    test("a check no Fix is left for holds the merge, and not the build", () => {
      const check = { kind: "check", verdict: "related", caused: true } as const;
      const before = state(check);
      expect(holdingChangeTests(before)).toHaveLength(1);
      expect(unrepairedChecks(before)).toEqual([]);
      const after = state({ ...check, unrepaired: true });
      expect(isChangeTestState(after)).toBe(true);
      expect(holdingChangeTests(after)).toEqual([]);
      expect(changeTestFailuresForFix(after)).toEqual([]);
      expect(unrepairedChecks(after)).toHaveLength(1);
      expect(blockingChangeTestFailures(after)).toHaveLength(1);
      expect(countChangeTests(after)).toMatchObject({ passed: 0, failed: 1, gaps: 0 });
      // It is only ever a check that failed: a pass takes it back, and no test gets by.
      expect(unrepairedChecks(state({ ...check, unrepaired: true, status: "passed" }))).toEqual([]);
      expect(unrepairedChecks(state({ unrepaired: true }))).toEqual([]);
      expect(isChangeTestState(state({ causeTried: "It was repeated." }))).toBe(true);
      expect(isChangeTestState(state({ causeTried: "" }))).toBe(false);
      expect(isChangeTestState(state({ unrepaired: false as never }))).toBe(false);
    });

    test("a gap is no longer open, and still did not pass", () => {
      expect(blockingChangeTestFailures(state())).toHaveLength(1);
      for (const status of ["failed", "unfinished", "skipped"] as const) {
        const after = state({ status, kind: "file", gap: "The cause is unclear." });
        expect(openChangeTests(after)).toEqual([]);
        expect(countChangeTests(after)).toMatchObject({ passed: 0, failed: 0, gaps: 1 });
      }
    });

    test.each([
      ["a failure the change caused", { verdict: "related" }, true],
      ["an unclear failure", {}, false],
      ["a failure on the target branch", { verdict: "unrelated" }, false],
      ["no result", { status: "unfinished" }, false],
      ["a caused failure that no longer runs", { status: "unfinished", caused: true }, true],
      [
        "a caused failure whose file now skips itself",
        { status: "skipped", kind: "file", caused: true },
        true,
      ],
      [
        "a caused failure the machine keeps from running",
        { status: "unfinished", caused: true, machineProblem: "No tool." },
        false,
      ],
      [
        "a failure that only the machine explains",
        { verdict: "undetermined", caused: true, machineProblem: "No tool." },
        false,
      ],
      ["a caused failure whose next cause is unclear", { caused: true }, true],
      [
        "a caused failure that now fails for another reason",
        { caused: true, verdict: "unrelated" },
        false,
      ],
      ["a gap", { verdict: "related", gap: "Known." }, false],
    ] as Array<[string, Partial<ChangeTestItem>, boolean]>)("%s", (_name, item, expected) => {
      expect(needsChangeTestPass({ ...failed, ...item })).toBe(expected);
    });
  });

  test("a split suite waits for its own files and for no other", () => {
    const entry = (
      kind: "file" | "command",
      target: string,
      extra: Partial<ChangeTestItem> = {},
    ): ChangeTestItem => ({
      id: target,
      kind,
      target,
      addedBy: "build",
      reason: "",
      status: "passed",
      ...extra,
    });
    const split = (target: string, ...failedFiles: string[]) =>
      entry("command", target, { detail: splitSuiteDetail(failedFiles.length), failedFiles });
    const first = split("suite a", "a.test.ts");
    const second = split("suite b", "b.test.ts");
    const skips = entry("file", "c.test.ts", { status: "skipped", gap: "It skipped itself." });
    const state = (a: ChangeTestItem["status"]): ChangeTestState => ({
      ...newChangeTestState("required"),
      items: [
        first,
        second,
        entry("file", "a.test.ts", { status: a }),
        entry("file", "b.test.ts", { status: "failed", verdict: "undetermined" }),
        skips,
      ],
    });
    expect(suitePassedWhole(state("failed"), first)).toBe(false);
    expect(suitePassedWhole(state("passed"), first)).toBe(true);
    expect(suitePassedWhole(state("passed"), second)).toBe(false);
    expect(countChangeTests(state("passed"))).toMatchObject({ passed: 2, failed: 1, gaps: 1 });
    // A record that does not name its files waits for all of them.
    const { failedFiles: _files, ...older } = first;
    expect(suitePassedWhole(state("passed"), older)).toBe(false);
  });

  test("a ticket's command without any run is refused, one that ran is not", () => {
    const item: ChangeTestItem = {
      id: "t1",
      kind: "command",
      target: "npm test -- <path>",
      addedBy: "orkestrator",
      reason: "The ticket asks for it.",
      status: "unfinished",
      ticket: true,
    };
    expect(isRefusedTicketCheck(item)).toBe(true);
    expect(isRefusedTicketCheck({ ...item, runId: "run-1" })).toBe(false);
    expect(isRefusedTicketCheck({ ...item, ticket: undefined })).toBe(false);
  });

  describe("a file of which a part passed", () => {
    const passedPart = (overrides: Partial<ChangeTestItem> = {}): ChangeTestItem => ({
      id: "item-1",
      kind: "file",
      target: "src/shop/objects.test.ts",
      addedBy: "build",
      reason: "",
      status: "unfinished",
      runId: "run-1",
      commandId: "test-01",
      part: {
        tests: ["a"],
        sections: [],
        size: { tests: 12, total: 1_750 },
        passed: { runId: "run-1", commandId: "test-01", passed: 12, skipped: 0 },
      },
      ...overrides,
    });
    const stateOf = (item: ChangeTestItem): ChangeTestState => ({
      ...newChangeTestState("required"),
      status: "finished",
      items: [item],
    });

    test("is neither open nor a pass", () => {
      const state = stateOf(passedPart());
      expect(isChangeTestState(state)).toBe(true);
      expect(isPassedPart(state.items[0]!)).toBe(true);
      expect(openChangeTests(state)).toEqual([]);
      expect(suitePassedWhole(state, state.items[0]!)).toBe(false);
      expect(countChangeTests(state)).toMatchObject({ files: 1, passed: 0, parts: 1 });
    });

    test("a version that does not know parts sees a file without a result", () => {
      const { part: _unknown, ...item } = passedPart();
      expect(unsettledChangeTests(stateOf(item))).toHaveLength(1);
      expect(countChangeTests(stateOf(item))).toMatchObject({ passed: 0, unsettled: 1 });
    });

    test("does not hold for another run, a gap, or once the whole file is asked for", () => {
      const { part } = passedPart();
      expect(isPassedPart(passedPart({ runId: "run-2" }))).toBe(false);
      expect(isPassedPart(passedPart({ status: "pending" }))).toBe(false);
      expect(isPassedPart(passedPart({ gap: { kind: "unfinished", note: "x" } as never }))).toBe(
        false,
      );
      expect(isPassedPart(passedPart({ part: { ...part!, whole: "Asked for." } }))).toBe(false);
    });

    test("says how much ran, in the words of the file or of its package", () => {
      const named = (target: string, size = { tests: 12, total: 1_750 }) =>
        changeTestPartText(passedPart({ target, part: { tests: [], sections: ["s"], size } }));
      expect(named("src/shop/objects.test.ts")).toBe("12 of 1,750 tests in objects");
      expect(named("tests/test_objects.py")).toBe("12 of 1,750 tests in objects");
      expect(named("crates/shop/src/objects.rs")).toBe("12 of 1,750 tests in objects");
      expect(
        named("crates/shop/src/objects.rs", { tests: 12, total: 1_750, package: true } as never),
      ).toBe("12 of 1,750 tests in its package");
      expect(changeTestPartText(passedPart({ part: undefined }))).toBeUndefined();
    });
  });

  test("the names of a part are cut after twenty, with how many more it has", () => {
    const tests = Array.from({ length: 1_020 }, (_, index) => `adds ${index + 1}`);
    expect(partNamesText({ sections: ["orders"], tests: ["adds"] })).toBe("orders, adds");
    expect(partNamesText({ sections: [], tests: tests.slice(0, 20) })).toEndWith(", adds 20");
    const cut = partNamesText({ sections: ["orders"], tests });
    expect(cut).toStartWith("orders, adds 1, ");
    expect(cut).toEndWith(", adds 19 and 1,001 more");
  });

  test("states its size against the whole suite", () => {
    const item = (id: string, kind: "file" | "command" | "check") => ({
      id,
      kind,
      target: id,
      addedBy: "build" as const,
      reason: "",
      status: "passed" as const,
    });
    const state = {
      ...newChangeTestState(),
      suiteFiles: 5_208,
      items: [item("a", "file"), item("b", "file"), item("c", "command"), item("d", "check")],
    };
    expect(changeTestSizeText(state)).toBe("2 of 5,208 test files, 1 suite or command and 1 check");
  });

  test("says so when the size of the whole suite is unknown", () => {
    const unknown = { ...newChangeTestState(), headRef: "a".repeat(40) };
    expect(changeTestSizeText(unknown)).toContain(
      "how many tests the whole project has is unknown",
    );
    expect(changeTestSizeText({ ...unknown, suiteFiles: 4 })).not.toContain("unknown");
    // Not checked yet: nobody has counted.
    expect(changeTestSizeText(newChangeTestState())).not.toContain("unknown");
  });
});

test("a project that never chose, or whose choice is unreadable, tests after the fixes", () => {
  expect(resolvePipelineTestOrder(undefined)).toBe("after-fixes");
  expect(resolvePipelineTestOrder({})).toBe("after-fixes");
  expect(resolvePipelineTestOrder({ pipelineTestOrder: "sometimes" })).toBe("after-fixes");
  expect(resolvePipelineTestOrder({ pipelineTestOrder: "before-review" })).toBe("before-review");
});
