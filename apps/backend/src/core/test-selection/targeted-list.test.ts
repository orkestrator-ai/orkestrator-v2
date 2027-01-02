/** Which tests a list holds: the full suite only when asked for, the nearest first, none twice. */
import { describe, expect, test } from "bun:test";
import {
  newChangeTestState,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import { checkTestList, listedTestFiles } from "./checker.js";
import { commandCovers, filesCommandFits } from "./command-coverage.js";
import { parseChangeTestConfig } from "./config.js";
import { MISSED_GROUPS_LIMITATION } from "./missing-tool.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan, TestUse } from "./scanner.js";
import { selectTests } from "./selection.js";
import { quotedRequests } from "./suite-request.js";
import {
  A,
  entry,
  handed,
  list,
  NO_RULES,
  scanOf,
  targets,
} from "./test-selection-test-support.js";
import { buildTicketChecks, ticketNamedChecks } from "./ticket-checks.js";
import { handOverTests } from "@orkestrator/protocol/change-tests";

type Described = ChangeTestScan["files"][number];
const python = (file: string, cwd = "."): Described => ({
  file,
  package: cwd,
  runner: "python",
  run: {
    command: "uv run pytest {files}",
    cwd,
    args: [cwd === "." ? file : file.slice(cwd.length + 1)],
    byDefault: true,
  },
});
const cargo = (file: string, name: string, target: string, cwd = "."): Described => ({
  file,
  package: cwd,
  runner: "cargo",
  run: { command: `cargo test -p ${name} {files}`, cwd, args: ["--test", target], byDefault: true },
});
const bun = (file: string): Described => ({ file, package: ".", runner: "bun" });
const required = (submitted: SubmittedTestList, by: "build" | "fix" = "build") =>
  handOverTests(newChangeTestState("required"), by, submitted);
const command = (target: string) => ({ kind: "command" as const, target, reason: "Covers it." });
const FULL = "Run the full suite before every pull request.";

describe("a file a step named although it is no test", () => {
  const DATA = "e2e/fixture/sample-orders.ts";
  const scanned = (config = NO_RULES, tests = ["src/app.test.ts"]) => {
    const scan = scanOf({ config }, [...tests, DATA]);
    scan.files.find((file) => file.file === DATA)!.notATest = true;
    return scan;
  };

  test("is left out with a note, and the others run without it", () => {
    const { state, problem } = checkTestList({
      state: required(list(["src/app.test.ts", DATA])),
      scan: scanned(),
    });
    expect(problem).toBeUndefined();
    expect(targets(state)).toEqual(["src/app.test.ts"]);
    expect(state.notCovered[0]).toStartWith(`Left out: ${DATA}.`);
    const planned = planTestRun({
      state,
      scan: scanned(),
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!;
    expect(planned.plan.commands.some(({ command }) => command.includes(DATA))).toBe(false);
  });

  test("runs all the same when the project's rules say how", () => {
    const rules = JSON.stringify({
      version: 1,
      runners: [{ files: ["e2e/**"], command: "run-e2e {files}" }],
    });
    const { state } = checkTestList({
      state: required(list([DATA])),
      scan: scanned({ ...NO_RULES, rules } as never),
    });
    expect(targets(state)).toEqual([DATA]);
  });

  test("leaves an empty list, whose correction is told why", () => {
    const { state, problem } = checkTestList({
      state: required(list([DATA], { checks: [] })),
      scan: scanned(NO_RULES, []),
    });
    expect(targets(state)).toEqual([]);
    expect(problem).toContain(DATA);
  });

  test("goes off a list it was already on", () => {
    const first = checkTestList({
      state: required(list(["src/app.test.ts", DATA])),
      scan: scanOf({}, ["src/app.test.ts", DATA]),
    }).state;
    expect(targets(first)).toContain(DATA);
    const next = checkTestList({ state: first, scan: scanned() }).state;
    expect(targets(next)).toEqual(["src/app.test.ts"]);
  });

  test("stays named when Fix hands over a list without it, until that is settled", () => {
    const first = checkTestList({
      state: required(list(["src/app.test.ts", DATA])),
      scan: scanned(),
    }).state;
    expect(first.leftOut).toEqual([{ target: DATA, addedBy: "build", reason: "Covers it." }]);
    const handedBack = () => handed(list(["src/app.test.ts"]), "fix", structuredClone(first));
    expect(listedTestFiles(handedBack())).toContain(DATA);
    const again = checkTestList({ state: handedBack(), scan: scanned() }).state;
    expect(targets(again)).toEqual(["src/app.test.ts"]);
    expect(again.notCovered.filter((note) => note.includes(DATA))).toHaveLength(1);
    expect(again.leftOut).toEqual(first.leftOut);

    // The project now says how to run it, or it became a test: then it runs.
    const rules = JSON.stringify({
      version: 1,
      runners: [{ files: ["e2e/**"], command: "run-e2e {files}" }],
    });
    const isTest = scanOf({}, ["src/app.test.ts", DATA]);
    for (const scan of [scanned({ ...NO_RULES, rules } as never), isTest]) {
      const { state } = checkTestList({ state: handedBack(), scan });
      expect(entry(state, DATA)).toMatchObject({ status: "pending", addedBy: "build" });
      expect(state.leftOut).toBeUndefined();
      expect(state.notCovered.join()).not.toContain(DATA);
    }
    // Once the file is gone there is nothing left to say.
    const gone = scanOf({ missing: [DATA] }, ["src/app.test.ts"]);
    const { state } = checkTestList({ state: handedBack(), scan: gone });
    expect(targets(state)).toEqual(["src/app.test.ts"]);
    expect(state.leftOut).toBeUndefined();
  });

  test("a test that ran and was emptied keeps its entry, so its failure stands", () => {
    const file = "src/app.test.ts";
    const first = checkTestList({ state: required(list([file])), scan: scanOf({}, [file]) }).state;
    Object.assign(entry(first, file), { status: "failed", headRef: A, verdict: "related" });
    const scan = scanOf({}, [file]);
    scan.files[0]!.notATest = true;
    const { state } = checkTestList({ state: handed(list([file]), "fix", first), scan });
    expect(targets(state)).toEqual([file]);
    expect(state.leftOut).toBeUndefined();
  });

  test("one the scan is not sure of runs, but in a command of its own", () => {
    const files = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts"];
    const scan = scanOf({}, files);
    for (const file of scan.files.slice(1, 3)) file.unsure = true;
    const { state } = checkTestList({
      state: required(list(files, { checks: [], testFilesCommand: "bun test {files}" })),
      scan,
    });
    const { plan } = planTestRun({
      state,
      scan,
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!;
    expect(plan.commands.map((one) => one.command).sort()).toEqual([
      "bun test src/a.test.ts src/d.test.ts",
      "bun test src/b.test.ts",
      "bun test src/c.test.ts",
    ]);
  });
});

describe("a suite that may end for its own failure", () => {
  const files = ["src/app.test.ts"];
  const checked = () =>
    checkTestList({
      state: required(list(files, { tests: [...list(files).tests, command("suite")], checks: [] })),
      scan: scanOf({}, files),
    }).state;
  const plan = (state: ChangeTestState, extra: Partial<Parameters<typeof planTestRun>[0]> = {}) =>
    planTestRun({
      state,
      scan: scanOf({}, files),
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
      ...extra,
    })!.plan.commands;
  const giveWay = (commands: ReturnType<typeof plan>) =>
    commands.map((one) => one.endsForFailure === true);

  test("is one whose failure a Fix is about to look at", () => {
    expect(giveWay(plan(checked()))).toEqual([true, true]);
    // A merge check has no Fix.
    expect(giveWay(plan(checked(), { fixFollows: false }))).toEqual([false, false]);
    for (const known of ["fixAsked", "knownBroken"] as const) {
      const state = checked();
      entry(state, "suite")[known] = true;
      expect(
        plan(state)
          .filter((one) => one.endsForFailure)
          .map((one) => one.command),
      ).toEqual([expect.stringContaining(files[0]!)]);
    }
  });

  test("runs once more in full when Fix leaves the failure that ended it", () => {
    const state = checked();
    Object.assign(entry(state, "suite"), {
      status: "failed",
      headRef: A,
      verdict: "undetermined",
      fixAsked: true,
      detail: `${MISSED_GROUPS_LIMITATION}, because another one failed.`,
    });
    const next = checkTestList({
      state: handed(list([]), "fix", state),
      scan: scanOf({}, files),
    }).state;
    expect(entry(next, "suite")).toMatchObject({ status: "pending", fixAsked: true });
    const suite = plan(next).find((one) => one.command === "suite")!;
    expect(suite.endsForFailure).toBeUndefined();
  });

  test("a run of one entry holds nothing else that waits", () => {
    const state = checked();
    const { id } = entry(state, files[0]!);
    expect(plan(state, { only: id })).toHaveLength(1);
    expect(plan(state, { only: id })[0]!.command).toContain(files[0]!);
  });
});

describe("the full suite", () => {
  const direct = [{ file: "src/a.test.ts", via: "src/app.ts", reason: "imports" as const }];

  test("does not run when nothing asks for it, however shared or wide the change is", () => {
    const { state } = checkTestList({
      state: required(list(["src/app.test.ts"])),
      scan: scanOf({ direct, globalChanges: ["bun.lock", "package.json"] }, ["src/app.test.ts"]),
    });
    expect(targets(state, "command")).toEqual([]);
    expect(targets(state).sort()).toEqual(["src/a.test.ts", "src/app.test.ts"]);
  });

  test("runs when a step quotes the project's instructions, and the result shows the sentence", () => {
    // Quoting the sentence is enough, also where the command was not listed.
    for (const tests of [list(["src/app.test.ts"]).tests, [command("all")]]) {
      const state = required(list([], { tests, fullSuiteRequest: FULL }));
      expect(quotedRequests(state)).toEqual([FULL]);
      const checked = checkTestList({
        state,
        scan: scanOf({ quotes: [{ text: FULL, file: "AGENTS.md" }] }, ["src/app.test.ts"]),
      }).state;
      const shown = `AGENTS.md asks for the full suite: “${FULL}”`;
      expect(entry(checked, "all")).toMatchObject({ addedBy: "build", reason: shown });
      expect(checked.notes).toContain(shown);
      // The sentence stays with the list for the scans that follow.
      expect(quotedRequests(checked)).toEqual([FULL]);
    }
  });

  test("still runs when the sentence cannot be found, and says so", () => {
    const { state } = checkTestList({
      state: required(list([], { tests: [command("all")], fullSuiteRequest: FULL })),
      scan: scanOf({ quotes: [{ text: FULL, file: null }] }),
    });
    expect(targets(state, "command")).toEqual(["all"]);
    expect(state.notes.join()).toContain("did not find the sentence in the project's instructions");
  });

  test("says that the sentence cannot be found also for a long one, and when it does not count", () => {
    const missing = "did not find the sentence in the project's instructions";
    for (const [request, runs] of [
      [`Run the full suite on every pull request, because ${"it is slow ".repeat(50)}`, ["all"]],
      ["Run the full suite when the scheduler changes.", []],
    ] as const) {
      const { state } = checkTestList({
        state: required(list(["src/app.test.ts"], { fullSuiteRequest: request })),
        scan: scanOf({ quotes: [{ text: request, file: null }] }, ["src/app.test.ts"]),
      });
      expect(targets(state, "command")).toEqual([...runs]);
      expect(state.notes.join()).toContain(missing);
    }
  });

  describe("asked for certain changes only", () => {
    const CONDITIONAL = "Run the full suite when the scheduler changes.";
    const check = (
      file: string,
      quoted: NonNullable<ChangeTestScan["quotes"]>[number],
      overrides: Partial<ChangeTestScan> = {},
      submitted: Partial<SubmittedTestList> = {},
    ) =>
      checkTestList({
        state: required(
          list([], {
            tests: [...list(["src/app.test.ts"]).tests, command("all")],
            fullSuiteRequest: quoted.text,
            ...submitted,
          }),
        ),
        scan: scanOf(
          { changedFiles: [{ path: file, deleted: false }], quotes: [quoted], ...overrides },
          ["src/app.test.ts"],
        ),
      }).state;

    test("does not run for another change, and the result shows the sentence", () => {
      const state = check("src/button.ts", { text: CONDITIONAL, file: "AGENTS.md" });
      expect(targets(state, "command")).toEqual([]);
      expect(targets(state)).toEqual(["src/app.test.ts"]);
      expect(state.notes.join()).toContain(`AGENTS.md says “${CONDITIONAL}”`);
      // Nor does a later check bring it back.
      const again = checkTestList({
        state: handOverTests(state, "fix", list(["src/app.test.ts"], { fullSuiteRequest: null })),
        scan: scanOf({ quotes: [{ text: CONDITIONAL, file: "AGENTS.md" }] }, ["src/app.test.ts"]),
      });
      expect(targets(again.state, "command")).toEqual([]);
    });

    test("runs for a change it names", () => {
      const state = check("src/scheduler/queue.ts", { text: CONDITIONAL, file: "AGENTS.md" });
      expect(entry(state, "all").reason).toBe(
        `AGENTS.md asks for the full suite: “${CONDITIONAL}”`,
      );
    });

    test("a condition the step left out of its quote still counts", () => {
      const quoted = {
        text: "Run the full suite.",
        file: "AGENTS.md",
        passages: [
          { file: "AGENTS.md", text: "- Run the full suite.", intro: "For scheduler changes:" },
        ],
      };
      expect(targets(check("src/button.ts", quoted), "command")).toEqual([]);
      expect(targets(check("src/scheduler.ts", quoted), "command")).toEqual(["all"]);
    });

    test("the ticket's own sentence counts beside a file that sets a condition", () => {
      const text = "Run the full suite.";
      const scan = scanOf(
        {
          quotes: [
            {
              text,
              file: "docs/testing.md",
              passages: [
                {
                  file: "docs/testing.md",
                  text: "When the scheduler changes, run the full suite.",
                },
              ],
            },
          ],
        },
        ["src/app.test.ts"],
      );
      const checked = (description: string, comments: Array<{ text: string }> = []) => {
        const changeTests = required(list(["src/app.test.ts"], { fullSuiteRequest: text }));
        const ticket = buildTicketChecks({
          taskSnapshot: { title: "", description, acceptanceCriteria: "", comments, images: [] },
          changeTests,
        });
        const { state } = checkTestList({ state: changeTests, scan, ticket });
        return { suite: targets(state, "command"), notes: state.notes.join() };
      };
      for (const asked of [checked(`Fix it. ${text}`), checked("Fix it.", [{ text }])]) {
        expect(asked.suite).toEqual(["all"]);
        expect(asked.notes).toContain(`The ticket asks for the full suite: “${text}”`);
      }
      // Neither a ticket without it nor one with a condition of its own asks.
      for (const description of ["Fix it.", "If the store changes, run the full suite."]) {
        const other = checked(description);
        expect(other.suite).toEqual([]);
        expect(other.notes).toContain("docs/testing.md says");
      }
    });

    test("the project's rules and the ticket still add it", () => {
      const quoted = { text: CONDITIONAL, file: "AGENTS.md" };
      const rules = JSON.stringify({ suites: [{ when: ["src/**"], command: "all" }] });
      const ruled = check("src/button.ts", quoted, { config: { rules, scheduler: null } });
      expect(entry(ruled, "all").addedBy).toBe("project-rule");
      const { state } = checkTestList({
        state: required(list(["src/app.test.ts"], { fullSuiteRequest: CONDITIONAL })),
        scan: scanOf({ quotes: [quoted] }, ["src/app.test.ts"]),
        ticket: ticketNamedChecks({ description: "## Checks\n- Run the full test suite" }),
      });
      expect(entry(state, "all").ticket).toBe(true);
    });

    test("a project that can only run everything keeps it", () => {
      const state = check(
        "src/button.go",
        { text: CONDITIONAL, file: "AGENTS.md" },
        { bunProject: false, files: [] },
        { tests: [command("all")] },
      );
      expect(targets(state, "command")).toEqual(["all"]);
      expect(state.notes.join()).toContain("no way to run fewer tests");
    });

    test("a sentence about every change wins over a newer one about some, also later", () => {
      const quotes = [FULL, CONDITIONAL].map((text) => ({ text, file: "AGENTS.md" }));
      const scan = scanOf({ quotes }, ["src/app.test.ts"]);
      const first = required(list(["src/app.test.ts"], { fullSuiteRequest: FULL }));
      const both = handOverTests(
        first,
        "fix",
        list(["src/app.test.ts"], { fullSuiteRequest: CONDITIONAL }),
      );
      const { state } = checkTestList({ state: both, scan });
      expect(entry(state, "all").reason).toContain(FULL);
      expect(targets(checkTestList({ state, scan }).state, "command")).toEqual(["all"]);
    });
  });

  test("listed without a sentence stays, and the result says nobody quoted one", () => {
    const { state } = checkTestList({
      state: required(list([], { tests: [command("all")] })),
      scan: scanOf(),
    });
    expect(targets(state, "command")).toEqual(["all"]);
    expect(state.notes.join()).toContain("because Build named it. It quoted no instruction");
  });

  test("runs when the ticket asks for it in words", () => {
    const ticket = ticketNamedChecks({ description: "## Checks\n- Run the full test suite" });
    expect(ticket.fullSuite).toBe("Run the full test suite");
    const { state } = checkTestList({
      state: required(list(["src/app.test.ts"])),
      scan: scanOf({}, ["src/app.test.ts"]),
      ticket,
    });
    expect(entry(state, "all")).toMatchObject({ ticket: true });
    expect(state.notes.join()).toContain("The ticket asks for the full suite: “Run the full test");
    const unknown = checkTestList({
      state: required(list(["src/app.test.ts"], { fullSuiteCommand: null })),
      scan: scanOf({}, ["src/app.test.ts"]),
      ticket,
    });
    expect(unknown.state.notCovered.join()).toContain("no command for it is known");
  });

  test.each([
    "Do not run the full suite",
    "Run the full suite only if a dependency changed",
    "The full suite runs nightly",
    "Document how to run the full suite",
    "All the tests in tests/unit/foo.test.ts pass",
    "All tests for the sidebar pass",
    "Run every test that imports the changed file",
  ])("a ticket line that sets a condition or says no does not ask: %s", (line) => {
    const ticket = ticketNamedChecks({ description: `## Checks\n- ${line}` });
    expect(ticket.fullSuite).toBeUndefined();
    expect(ticket.notRunnable.map(({ text }) => text)).toEqual([line]);
  });

  test.each(["All tests pass", "The whole suite must pass.", "Run all tests before the merge"])(
    "a ticket line that asks in other words counts: %s",
    (line) => {
      expect(ticketNamedChecks({ description: `## Checks\n- ${line}` }).fullSuite).toBe(line);
    },
  );

  test("a suite of one language stands for no test of another", () => {
    const files = [bun("src/a.test.ts"), python("svc/test_a.py"), cargo("r/t.rs", "r", "t")];
    const { state } = checkTestList({
      state: required(
        list([], {
          tests: [command("npm test")],
          fullSuiteCommand: "npm test",
          fullSuiteRequest: FULL,
        }),
      ),
      scan: scanOf({
        files,
        direct: files.map(({ file }) => ({ file, via: "src/app.ts", reason: "imports" as const })),
        rust: [
          {
            name: "core",
            directory: "core",
            workspace: ".",
            command: "cargo test -p core",
            via: "core/src/lib.rs",
            hasTests: true,
            dependents: [],
          },
        ],
      }),
    });
    expect(entry(state, "src/a.test.ts").coveredBy).toBe(entry(state, "npm test").id);
    expect(entry(state, "svc/test_a.py").coveredBy).toBeUndefined();
    expect(entry(state, "r/t.rs").coveredBy).toBeUndefined();
    expect(targets(state, "command")).toEqual(["npm test", "cargo test -p core"]);
  });

  test("a command of another spelling is not taken for the suite", () => {
    const { state } = checkTestList({
      state: required(
        list([], {
          tests: [command("gradlew test")],
          fullSuiteCommand: "./gradlew test",
          fullSuiteRequest: FULL,
        }),
      ),
      scan: scanOf(),
    });
    expect(targets(state, "command")).toEqual(["gradlew test", "./gradlew test"]);
    expect(entry(state, "gradlew test").reason).toBe("Covers it.");
  });

  test("a test Build named still runs when Fix leaves it out", () => {
    const state = handOverTests(required(list(["src/a.test.ts"])), "fix", list(["src/b.test.ts"]));
    const checked = checkTestList({ state, scan: scanOf({}, ["src/a.test.ts", "src/b.test.ts"]) });
    expect(targets(checked.state)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });
});

describe("choosing among the tests found", () => {
  const use = (file: string, uses: Array<Partial<TestUse>>) => ({
    file,
    via: uses[0]!.via ?? "src/core.ts",
    reason: uses[0]!.reason ?? ("imports" as const),
    uses: uses.map((one) => ({
      group: one.via ?? "src/core.ts",
      via: "src/core.ts",
      reason: "imports" as const,
      distance: 0,
      ...one,
    })),
  });

  test("the nearest tests of a widely used file win, in order of distance", () => {
    const direct = Array.from({ length: 60 }, (_, index) =>
      use(`src/t${String(index).padStart(2, "0")}.test.ts`, [{ distance: 60 - index }]),
    );
    const chosen = selectTests({ direct });
    expect(chosen.tests).toHaveLength(25);
    expect(chosen.tests[0]!.file).toBe("src/t59.test.ts");
    expect(chosen.left).toEqual([
      "src/core.ts is used by 60 test files. The nearest 25 run, and 35 are left to a full run.",
    ]);
  });

  test("tests that search the changed folder or name the file have no limit", () => {
    const direct = Array.from({ length: 40 }, (_, index) =>
      use(`src/s${index}.test.ts`, [
        { group: "search:src", reason: index % 2 ? "searches" : "names-path", name: "src" },
      ]),
    );
    expect(selectTests({ direct }).tests).toHaveLength(40);
  });

  test.each([0, 100])(
    "a test that names the file runs beside the nearest that import it, at distance %d",
    (distance) => {
      const direct = [
        ...Array.from({ length: 60 }, (_, index) =>
          use(`src/t${index}.test.ts`, [{ distance: index + 1 }]),
        ),
        use("src/reads.test.ts", [{ reason: "names-path", distance }]),
      ];
      const { tests, left } = selectTests({ direct });
      expect(tests).toHaveLength(26);
      expect(tests.map(({ file }) => file)).toContain("src/reads.test.ts");
      expect(left.join()).toContain("35 are left to a full run");
    },
  );

  test("a test that cannot run here stands for no package, and the result says so", () => {
    const direct = [
      use("e2e/a.spec.ts", [
        { group: "setup:e2e", via: "playwright.config.ts", reason: "setup", name: "e2e" },
      ]),
    ];
    expect(selectTests({ direct }).tests).toHaveLength(1);
    const { tests, left } = selectTests({ direct }, new Set(), () => false);
    expect(tests).toEqual([]);
    expect(left).toEqual([
      "No test of e2e can run on its own here, so none stands for the change to playwright.config.ts.",
    ]);
  });

  test("a rule of the project replaces the search for that test", () => {
    const direct = [use("src/style.test.ts", [{ group: "search:src", reason: "searches" }])];
    expect(selectTests({ direct }, new Set(["src/style.test.ts"])).tests).toEqual([]);
  });

  test("a changed setup takes a small sample per package and names what is left", () => {
    const direct = ["app", "web"].flatMap((name) =>
      Array.from({ length: 12 }, (_, index) =>
        use(`${name}/t${index}.test.ts`, [
          { group: `setup:${name}`, via: "setup.ts", reason: "setup", name, distance: index },
        ]),
      ),
    );
    const chosen = selectTests({ direct, setup: [{ file: "setup.ts", packages: 2, tests: 900 }] });
    expect(chosen.tests).toHaveLength(6);
    expect(chosen.left).toEqual([
      "setup.ts is setup for 900 test files in 2 packages. The tests that check it and a small sample of the others run; a full run covers the rest.",
    ]);
  });

  test("a dependency many packages use stays within one limit over all of them", () => {
    const direct = Array.from({ length: 30 }, (_, group) =>
      Array.from({ length: 20 }, (_, index) =>
        use(`p${group}/t${index}.test.ts`, [
          { group: `dependency:p${group}`, via: "bun.lock", reason: "dependency", name: "zod" },
        ]),
      ),
    ).flat();
    const chosen = selectTests({ direct });
    expect(chosen.tests.length).toBeLessThanOrEqual(100);
    expect(new Set(chosen.tests.map(({ file }) => file.split("/")[0])).size).toBe(30);
    expect(chosen.left.join()).toContain("Dependencies changed in bun.lock");
  });

  test("the notes count where the tests came from", () => {
    const { state } = checkTestList({
      state: required(list(["src/named.test.ts"])),
      scan: scanOf(
        {
          direct: [
            use("src/core.test.ts", [{}]),
            use("src/style.test.ts", [{ group: "search:src", reason: "searches", name: "src" }]),
          ],
        },
        ["src/named.test.ts"],
      ),
    });
    expect(state.notes[0]).toBe(
      "Where the tests came from: 1 named by Build, 1 using or reading a changed file, 1 searching a folder with changed files.",
    );
    expect(entry(state, "src/style.test.ts").reason).toBe(
      "Searches the files in src, where src/core.ts changed.",
    );
  });
});

describe("rules that tie tests to files", () => {
  const rules = JSON.stringify({
    tests: [{ when: ["src/**/*.css"], files: ["tests/theme.test.ts"], reason: "It reads styles" }],
  });
  const scan = (path: string, overrides: Partial<ChangeTestScan> = {}) =>
    scanOf(
      {
        changedFiles: [{ path, deleted: false }],
        config: { rules, scheduler: null },
        files: [bun("src/app.test.ts"), bun("tests/theme.test.ts")],
        ...overrides,
      },
      [],
    );

  test("add the test when a file they name changes, and only then", () => {
    const state = required(list(["src/app.test.ts"]));
    const { state: styled } = checkTestList({ state, scan: scan("src/app.css") });
    expect(entry(styled, "tests/theme.test.ts")).toMatchObject({
      addedBy: "project-rule",
      reason: "It reads styles (src/app.css)",
    });
    expect(targets(checkTestList({ state, scan: scan("src/app.ts") }).state)).toEqual([
      "src/app.test.ts",
    ]);
  });

  test("say when they name a file that is not there", () => {
    const { state } = checkTestList({
      state: required(list(["src/app.test.ts"])),
      scan: scan("src/app.css", { files: [bun("src/app.test.ts")] }),
    });
    expect(state.notCovered.join()).toContain("not in the repository: tests/theme.test.ts");
  });

  test("are refused without a test file", () => {
    const config = parseChangeTestConfig({
      rules: JSON.stringify({ tests: [{ when: ["src/**"], files: [] }] }),
      scheduler: null,
    });
    expect(config.problem).toContain("tests[0].files must name a test file");
    for (const when of [undefined, []]) {
      const rules = JSON.stringify({ tests: [{ when, files: ["a.test.ts"] }] });
      expect(parseChangeTestConfig({ rules, scheduler: null }).problem).toContain(
        "tests[0].when must name the files it watches",
      );
    }
  });
});

describe("Rust packages", () => {
  const rust = [
    {
      name: "core",
      directory: "rust/core",
      workspace: "rust",
      command: "cd rust && cargo test -p core",
      via: "rust/core/src/lib.rs",
      hasTests: true,
      dependents: [{ name: "api", directory: "rust/api" }],
    },
  ];
  const changedFiles = [{ path: "rust/core/src/lib.rs", deleted: false }];
  const check = (submitted: SubmittedTestList, overrides: Partial<ChangeTestScan> = {}) =>
    checkTestList({
      state: required(submitted),
      scan: scanOf({ changedFiles, rust, traced: ["rust"], bunProject: false, ...overrides }),
    }).state;

  test("a changed package is tested, and its dependents are named as not covered", () => {
    const state = check(list([]));
    expect(entry(state, "cd rust && cargo test -p core")).toMatchObject({
      kind: "command",
      addedBy: "orkestrator",
      reason: "The change edits the Rust package core (rust/core/src/lib.rs).",
    });
    expect(state.notCovered.join()).toContain("not tested: api.");
    expect(state.notCovered.join()).not.toContain("cannot trace tests for");
  });

  test.each(["cd rust && cargo test --workspace", "cd rust && cargo test -p core"])(
    "nothing is added beside a command that runs the package: %s",
    (target) => {
      expect(targets(check(list([], { tests: [command(target)] })), "command")).toEqual([target]);
    },
  );

  test("an edited integration test runs with its package's command, not twice", () => {
    const file = cargo("rust/core/tests/api.rs", "core", "api", "rust");
    const direct = [{ file: file.file, via: file.file, reason: "changed" as const }];
    const state = check(list([]), { direct, files: [file] });
    expect(entry(state, file.file).coveredBy).toBe(
      entry(state, "cd rust && cargo test -p core").id,
    );
    // Alone it runs on its own.
    const alone = check(list([]), { direct, files: [file], rust: [] });
    const planned = planTestRun({
      state: alone,
      scan: { head: "a".repeat(40), files: [file] },
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!.plan.commands;
    expect(planned.map(({ command, cwd }) => ({ command, cwd }))).toEqual([
      { command: "lint", cwd: "." },
      { command: "cargo test -p core --test api", cwd: "rust" },
    ]);
  });
});

describe("many Rust packages, and what covers them", () => {
  const entryOf = (index: number, fields: object = {}) => ({
    name: `p${index}`,
    directory: `p${index}`,
    workspace: ".",
    command: `cargo test -p p${index}`,
    via: `p${index}/src/lib.rs`,
    hasTests: true,
    dependents: [],
    ...fields,
  });
  const check = (rust: ChangeTestScan["rust"], tests: SubmittedTestList["tests"] = []) =>
    checkTestList({
      state: required(list([], { tests })),
      scan: scanOf({ rust, traced: ["rust"], bunProject: false }),
    }).state;

  test("every edited package runs, and the limit names the others it leaves out", () => {
    const edited = Array.from({ length: 21 }, (_, index) => entryOf(index));
    expect(targets(check(edited), "command")).toHaveLength(21);
    expect(check(edited).notCovered.join()).not.toContain("more Rust");
    const shared = Array.from({ length: 22 }, (_, index) =>
      entryOf(index + 21, index % 2 ? { dependency: true } : { sample: true }),
    );
    const state = check([...edited, ...shared]);
    expect(targets(state, "command")).toHaveLength(41);
    expect(state.notCovered.join()).toContain(
      "2 more Rust packages use a dependency or a setting the change moves: p39, p41.",
    );
  });

  test("a dependent of the same name in another project is still named", () => {
    const rust = [
      entryOf(1, { name: "api", directory: "a/api", workspace: "a" }),
      entryOf(2, { dependents: [{ name: "api", directory: "b/api" }] }),
    ];
    expect(check(rust).notCovered.join()).toContain("not tested: api.");
  });

  test("nextest leaves the documentation examples, which then run on their own", () => {
    const nextest = [command("cargo nextest run --workspace")];
    expect(targets(check([entryOf(1)], nextest), "command")).toEqual([nextest[0]!.target]);
    expect(targets(check([entryOf(1, { doctests: true })], nextest), "command")).toEqual([
      nextest[0]!.target,
      "cargo test -p p1 --doc",
    ]);
    const cargoTest = [command("cargo test --workspace")];
    expect(targets(check([entryOf(1, { doctests: true })], cargoTest), "command")).toEqual([
      cargoTest[0]!.target,
    ]);
  });

  test("a workspace run of a project further down does not stand for the outer one", () => {
    const tools = [command("cd tools && cargo test --workspace")];
    expect(targets(check([entryOf(1)], tools), "command")).toEqual([
      tools[0]!.target,
      "cargo test -p p1",
    ]);
  });
});

describe("running Rust files", () => {
  const unit = (file: string): Described => ({
    file,
    package: "rust",
    runner: "cargo",
    run: { command: "cargo test -p core {files}", cwd: "rust", args: [], byDefault: true },
  });
  const plan = (files: Described[], overrides: Partial<SubmittedTestList> = {}) => {
    const { state } = checkTestList({
      state: handed(
        list(
          files.map(({ file }) => file),
          overrides,
        ),
      ),
      scan: scanOf({ files, bunProject: false, traced: ["rust"] }),
    });
    const planned = planTestRun({
      state,
      scan: { head: "a".repeat(40), files },
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!;
    return planned.plan.commands.slice(1).map(({ id, command, cwd }) => ({
      command,
      cwd,
      settles: planned.itemsByCommand
        .get(id)!
        .map((item) => state.items.find((entry) => entry.id === item)!.target),
    }));
  };

  test("a unit test runs its whole package, and the integration tests with it", () => {
    const files = [
      cargo("rust/core/tests/api.rs", "core", "api", "rust"),
      ...Array.from({ length: 14 }, (_, index) => unit(`rust/core/src/m${index}.rs`)),
    ];
    expect(plan(files)).toEqual([
      { command: "cargo test -p core", cwd: "rust", settles: files.map(({ file }) => file) },
    ]);
  });

  test("a target that needs a feature keeps its own command", () => {
    const gated = cargo("rust/core/tests/gated.rs", "core", "gated", "rust");
    gated.run = { ...gated.run!, byDefault: false };
    expect(plan([unit("rust/core/src/lib.rs"), gated]).map(({ command }) => command)).toEqual([
      "cargo test -p core",
      "cargo test -p core --test gated",
    ]);
  });

  test("files of one integration test name its target once", () => {
    const files = ["main", "users"].map((name) =>
      cargo(`rust/core/tests/api/${name}.rs`, "core", "api", "rust"),
    );
    expect(plan(files).map(({ command }) => command)).toEqual(["cargo test -p core --test api"]);
  });

  test("a handed-over cargo command does not get a file's path", () => {
    const file = cargo("rust/core/tests/api.rs", "core", "api", "rust");
    expect(plan([file], { testFilesCommand: "cargo test {files}" })).toEqual([
      { command: "cargo test -p core --test api", cwd: "rust", settles: [file.file] },
    ]);
  });

  test.each([
    ["tests/test_gone.py", "pytest {files}"],
    ["core/tests/gone.rs", "cargo test {files}"],
    ["core/tests/gone.rs", null],
  ])("a missing %s is reported as missing, not as a file nobody can run", (file, given) => {
    const { state, problem } = checkTestList({
      state: handed(list([file], { testFilesCommand: given })),
      scan: scanOf({ missing: [file], files: [], bunProject: false, traced: ["python", "rust"] }),
    });
    expect(problem).toBeUndefined();
    expect(entry(state, file).detail).toBe("There is no such file in the repository.");
  });
});

describe("running Python files", () => {
  test("uses the project's own framework from the project's folder", () => {
    const files = [python("svc/tests/test_a.py", "svc"), python("svc/tests/test_b.py", "svc")];
    const direct = files.map(({ file }) => ({
      file,
      via: "svc/app.py",
      reason: "imports" as const,
    }));
    const { state, problem } = checkTestList({
      state: handed(list(["svc/tests/test_a.py"], { testFilesCommand: null })),
      scan: scanOf({ direct, files, bunProject: false, traced: ["python"] }),
    });
    expect(problem).toBeUndefined();
    const planned = planTestRun({
      state,
      scan: { head: "a".repeat(40), files },
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!.plan.commands;
    expect(planned.map(({ command, cwd }) => ({ command, cwd }))).toEqual([
      { command: "lint", cwd: "." },
      { command: "uv run pytest -v tests/test_a.py tests/test_b.py", cwd: "svc" },
    ]);
  });

  test("a command for JavaScript files is not used for Python ones", () => {
    const files = [python("tests/test_a.py"), bun("src/a.test.ts")];
    const { state } = checkTestList({
      state: handed(
        list(["tests/test_a.py", "src/a.test.ts"], { testFilesCommand: "npm test -- {files}" }),
      ),
      scan: scanOf({ files }),
    });
    const planned = planTestRun({
      state,
      scan: { head: "a".repeat(40), files },
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!.plan.commands;
    expect(planned.map(({ command }) => command)).toEqual([
      "lint",
      "uv run pytest -v tests/test_a.py",
      "npm test -- src/a.test.ts",
    ]);
    expect(filesCommandFits("make test FILES='{files}'", files[0])).toBe(true);
  });

  test("a named command that runs the found file is enough", () => {
    const files = [python("tests/test_a.py")];
    const direct = [{ file: "tests/test_a.py", via: "app.py", reason: "imports" as const }];
    const { state } = checkTestList({
      state: handed(list([], { tests: [command("uv run pytest tests")], fullSuiteCommand: null })),
      scan: scanOf({ files, direct }),
    });
    expect(entry(state, "tests/test_a.py").coveredBy).toBe(entry(state, "uv run pytest tests").id);
  });
});

describe("whether a command runs a file", () => {
  const unit = python("svc/tests/test_a.py", "svc");
  const crate = cargo("rust/core/tests/api.rs", "core", "api", "rust");
  const passedOver = python("svc/tests/test_old.py", "svc");
  passedOver.run = { ...passedOver.run!, byDefault: false, uncollected: true };
  test.each([
    ["pytest svc/tests", unit, true],
    ["cd svc && uv run pytest", unit, true],
    ["cd svc && python -m pytest tests/test_a.py -q", unit, true],
    ["pytest svc/tests/test_b.py", unit, false],
    ["pytest svc/tests -k slow", unit, undefined],
    ["pytest svc/tests/test_a.py::test_one", unit, false],
    ["pytest svc/tests | tee out", unit, undefined],
    ["pytest -ksmoke svc/tests", unit, undefined],
    ["pytest -mslow svc/tests", unit, undefined],
    ["pytest --some-plugin-option svc/tests", unit, undefined],
    ["pytest -n4 -q --maxfail 1 svc/tests", unit, true],
    ["cd svc && pytest", passedOver, undefined],
    ["pytest svc/tests", passedOver, undefined],
    ["pytest svc/tests/test_old.py", passedOver, true],
    ["python3 -m unittest svc/tests/test_a.py", unit, true],
    ["cd rust && cargo test --workspace", crate, true],
    ["cd rust && cargo test -p core --test api", crate, true],
    ["cd rust && cargo test -p core --test other", crate, false],
    ["cd rust && cargo test -p other", crate, false],
    ["cd rust && cargo test -p core parses", crate, undefined],
    ["cd rust && cargo test -p core --lib", crate, undefined],
    ["cd rust && cargo nextest run --workspace", crate, true],
    ["cargo test --workspace", crate, false],
    ["cd rust/tools && cargo test --workspace", crate, false],
    ["bun test ./src/a.test.ts", bun("src/a.test.ts"), true],
    ["mise run test:files -- src/a.test.ts src/b.test.ts", bun("src/a.test.ts"), true],
    ["bun test src/a", bun("src/a.test.ts"), undefined],
    ["npx vitest run src/a.test.ts -t name", bun("src/a.test.ts"), undefined],
    ["npm test", bun("src/a.test.ts"), undefined],
  ] as Array<[string, Described, boolean | undefined]>)("%s", (text, file, expected) => {
    expect(commandCovers(text, file)).toBe(expected);
  });
});
