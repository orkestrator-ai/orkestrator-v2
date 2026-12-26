/** Which tests a list holds: the full suite only when asked for, the nearest first, none twice. */
import { describe, expect, test } from "bun:test";
import { newChangeTestState, type SubmittedTestList } from "@orkestrator/protocol/change-tests";
import { checkTestList, quotedRequests } from "./checker.js";
import { commandCovers, filesCommandFits } from "./command-coverage.js";
import { parseChangeTestConfig } from "./config.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan, TestUse } from "./scanner.js";
import { selectTests } from "./selection.js";
import { entry, handed, list, NO_RULES, scanOf, targets } from "./test-selection-test-support.js";
import { ticketNamedChecks } from "./ticket-checks.js";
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
  ])("a ticket line that sets a condition or says no does not ask: %s", (line) => {
    const ticket = ticketNamedChecks({ description: `## Checks\n- ${line}` });
    expect(ticket.fullSuite).toBeUndefined();
    expect(ticket.notRunnable.map(({ text }) => text)).toEqual([line]);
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
  });
});

describe("Rust packages", () => {
  const rust = [
    {
      name: "core",
      command: "cd rust && cargo test -p core",
      via: "rust/core/src/lib.rs",
      hasTests: true,
      dependents: ["api"],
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
      { command: "uv run pytest tests/test_a.py tests/test_b.py", cwd: "svc" },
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
      "uv run pytest tests/test_a.py",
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
  test.each([
    ["pytest svc/tests", unit, true],
    ["cd svc && uv run pytest", unit, true],
    ["cd svc && python -m pytest tests/test_a.py -q", unit, true],
    ["pytest svc/tests/test_b.py", unit, false],
    ["pytest svc/tests -k slow", unit, undefined],
    ["pytest svc/tests/test_a.py::test_one", unit, false],
    ["pytest svc/tests | tee out", unit, undefined],
    ["python3 -m unittest svc/tests/test_a.py", unit, true],
    ["cd rust && cargo test --workspace", crate, true],
    ["cd rust && cargo test -p core --test api", crate, true],
    ["cd rust && cargo test -p core --test other", crate, false],
    ["cd rust && cargo test -p other", crate, false],
    ["cd rust && cargo test -p core parses", crate, undefined],
    ["cd rust && cargo test -p core --lib", crate, undefined],
    ["cd rust && cargo nextest run --workspace", crate, true],
    ["cargo test --workspace", crate, false],
    ["bun test ./src/a.test.ts", bun("src/a.test.ts"), true],
    ["mise run test:files -- src/a.test.ts src/b.test.ts", bun("src/a.test.ts"), true],
    ["bun test src/a", bun("src/a.test.ts"), undefined],
    ["npx vitest run src/a.test.ts -t name", bun("src/a.test.ts"), undefined],
    ["npm test", bun("src/a.test.ts"), undefined],
  ] as Array<[string, Described, boolean | undefined]>)("%s", (text, file, expected) => {
    expect(commandCovers(text, file)).toBe(expected);
  });
});
