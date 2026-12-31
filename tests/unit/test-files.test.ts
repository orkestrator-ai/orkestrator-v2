import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildConcurrentGroups,
  buildRunGroups,
  CHANGED_TEST_FILES_GROUP,
  focusedFileSummary,
  runAllTests,
  type CommandResult,
  type TestAllDependencies,
  type TestGroup,
} from "../../scripts/test-all";
import {
  ALLOW_SKIPPED_FLAG,
  changedTestFiles,
  fileVerdict,
  loadTestSuiteOwners,
  parseArguments,
  parseJunitFileCounts,
  planFocusedRuns,
  restoreReportedNames,
  rootSuiteOwner,
  runFocusedTests,
  selectFocusedFiles,
  type FocusedRunnerDependencies,
  type GitRunner,
} from "../../scripts/test-files";

import { createTestAdmission } from "../../scripts/test-admission";
import { CONTENTION_SENSITIVE_SUFFIX } from "../../scripts/root-test-groups";
import { isRootNodeTestFile, NODE_ONLY_TEST_ENV } from "../../scripts/root-test-sets";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const BACKEND_TEST = "apps/backend/src/core/build-pipeline/skip.test.ts";
const ROOT_TEST = "tests/unit/inheritance-chains.test.ts";
const ROOT_GROUP = "root and agent-support tests";
const ROOT_NODE_GROUP = "root node-only tests";
const WORKSPACE_GROUP = "workspace (web, backend, desktop, web-public, cli, protocol, toolchain)";

/** Bun lists a file it loaded without tests as an empty suite: `emptyFiles`. */
function junit(cases: { file: string; body?: string }[], emptyFiles: string[] = []): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites name="bun test">',
    ...cases.map(({ file, body }) =>
      body === undefined
        ? `<testcase name="t" file="${file}" line="1" />`
        : `<testcase name="t" file="${file}" line="1">${body}</testcase>`,
    ),
    ...emptyFiles.map((file) => `<testsuite name="${file}" file="${file}" tests="0"></testsuite>`),
    "</testsuites>",
  ].join("\n");
}

describe("selecting focused test files", () => {
  test("accepts root-relative, ./-prefixed and absolute paths, each once", () => {
    const selection = selectFocusedFiles(repositoryRoot, [
      BACKEND_TEST,
      `./${ROOT_TEST}`,
      path.join(repositoryRoot, BACKEND_TEST),
    ]);
    expect(selection).toEqual({ files: [BACKEND_TEST, ROOT_TEST], refused: [] });
  });

  test("tries each base in turn, so a path from a package directory resolves", () => {
    const selection = selectFocusedFiles(
      repositoryRoot,
      ["src/core/build-pipeline/skip.test.ts"],
      [path.join(repositoryRoot, "apps/backend"), repositoryRoot],
    );
    expect(selection.files).toEqual([BACKEND_TEST]);
  });

  test("refuses what Bun would silently treat as a filter or must not load", () => {
    const { files, refused } = selectFocusedFiles(repositoryRoot, [
      "tests/unit/no-such-file.test.ts",
      "e2e/agent-testing/design-canvas.spec.ts",
      "README.md",
      "../outside.test.ts",
    ]);
    expect(files).toEqual([]);
    expect(refused.map(({ input, reason }) => [input, reason.split(";")[0]])).toEqual([
      ["tests/unit/no-such-file.test.ts", "no such file in this checkout"],
      ["e2e/agent-testing/design-canvas.spec.ts", "a Playwright spec"],
      ["README.md", 'not a Bun test file (the name needs ".test." or "_test.")'],
      ["../outside.test.ts", "no such file in this checkout"],
    ]);
  });

  test("expands a directory to the Bun test files under it", () => {
    const { files, refused } = selectFocusedFiles(repositoryRoot, [
      "apps/backend/src/core/build-pipeline",
    ]);
    expect(refused).toEqual([]);
    expect(files).toContain(BACKEND_TEST);
    expect(files.every((file) => file.endsWith(".test.ts"))).toBe(true);
  });
});

describe("planning focused runs", () => {
  test("runs each file from its owning suite by explicit ./ path with the suite's preloads", () => {
    const owners = loadTestSuiteOwners(repositoryRoot);
    const runs = planFocusedRuns([BACKEND_TEST, ROOT_TEST], owners, rootSuiteOwner());
    expect(runs.map(({ owner, args }) => [owner.directory, args])).toEqual([
      [
        "apps/backend",
        [
          "./src/core/build-pipeline/skip.test.ts",
          "--preload",
          "../../tests/setup-node.ts",
          "--only-failures",
          "--parallel=1",
          "--dots",
        ],
      ],
      [
        ".",
        ["./tests/unit/inheritance-chains.test.ts", "--only-failures", "--parallel=1", "--dots"],
      ],
    ]);
    // inheritance-chains is in the root node set (V-7): it runs without the DOM.
    expect(runs[1]!.env).toEqual({ [NODE_ONLY_TEST_ENV]: "1" });
    expect(runs[0]!.env).toBeUndefined();
  });

  test("root files of the DOM set and the node set run in separate invocations", () => {
    const domFile = "tests/unit/components/AddProjectDialog.test.tsx";
    expect(isRootNodeTestFile(ROOT_TEST)).toBe(true);
    expect(isRootNodeTestFile(domFile)).toBe(false);
    const runs = planFocusedRuns([domFile, ROOT_TEST], [], rootSuiteOwner());
    expect(runs.map(({ files, env }) => ({ files, env }))).toEqual([
      { files: [domFile], env: undefined },
      { files: [ROOT_TEST], env: { [NODE_ONLY_TEST_ENV]: "1" } },
    ]);
  });

  test("owners carry the package script's discovery roots", () => {
    const backend = loadTestSuiteOwners(repositoryRoot).find(
      (owner) => owner.directory === "apps/backend",
    );
    expect(backend?.discoveryPaths).toEqual(["src", "tests"]);
  });

  test("own flags come before -- and Bun flags after it", () => {
    expect(parseArguments(["a.test.ts", ALLOW_SKIPPED_FLAG, "--", "--timeout=1"])).toEqual({
      inputs: ["a.test.ts"],
      allowSkipped: true,
      bunFlags: ["--timeout=1"],
    });
  });

  test("a leading parallel flag sets the worker count for focused validation", () => {
    expect(parseArguments(["--parallel=4", "a.test.ts", "--", "--timeout=1"])).toEqual({
      inputs: ["a.test.ts"],
      allowSkipped: false,
      bunFlags: ["--parallel=4", "--timeout=1"],
    });
    expect(parseArguments(["--parallel=invalid", "a.test.ts"]).inputs).toEqual([
      "--parallel=invalid",
      "a.test.ts",
    ]);
  });
});

describe("counting tests per file", () => {
  test("reads executed, failed and skipped cases from Bun's JUnit report", () => {
    const counts = parseJunitFileCounts(
      junit([
        { file: "src/a.test.ts" },
        { file: "src/a.test.ts", body: '<failure type="AssertionError" />' },
        { file: "src/b&amp;c.test.ts", body: "<skipped />" },
      ]),
    );
    expect(Object.fromEntries(counts)).toEqual({
      "src/a.test.ts": { tests: 2, failures: 1, skipped: 0 },
      "src/b&c.test.ts": { tests: 1, failures: 0, skipped: 1 },
    });
  });

  test("a file with no tests, or only skipped ones, ran nothing", () => {
    expect(fileVerdict("a.test.ts", undefined, false).ranNothing).toBe(true);
    expect(fileVerdict("a.test.ts", { tests: 2, failures: 0, skipped: 2 }, false)).toMatchObject({
      ranNothing: true,
      line: expect.stringContaining(ALLOW_SKIPPED_FLAG),
    });
    expect(fileVerdict("a.test.ts", { tests: 2, failures: 0, skipped: 2 }, true).ranNothing).toBe(
      false,
    );
    expect(fileVerdict("a.test.ts", { tests: 3, failures: 1, skipped: 1 }, false)).toEqual({
      file: "a.test.ts",
      counts: { tests: 3, failures: 1, skipped: 1 },
      ranNothing: false,
      line: "  a.test.ts: 2 tests ran (1 pass, 1 fail, 1 skip)",
    });
  });
});

describe("restoring the names of files Bun reported from another working directory", () => {
  const cwd = path.join(repositoryRoot, "bridges/cursor-bridge");
  const reportedAs = (name: string, files = ["src/http.test.ts", "src/config.test.ts"]) =>
    [...parseJunitFileCounts(restoreReportedNames(junit([{ file: name }]), cwd, files)).keys()][0];

  test.each([
    ["a parent directory", "bridges/cursor-bridge/src/http.test.ts"],
    ["a child directory", "http.test.ts"],
    ["an unrelated directory", path.join(cwd, "src/http.test.ts")],
    ["the directory Bun started in", "src/http.test.ts"],
  ])("recognises a file named from %s", (_, name) => {
    expect(reportedAs(name)).toBe("src/http.test.ts");
  });

  test("never takes another file, or a name that fits two files, for a named one", () => {
    // An existing file of the package that this run did not name.
    expect(reportedAs("src/index.ts", ["other/src/index.ts"])).toBe("src/index.ts");
    expect(reportedAs("tp.test.ts")).toBe("tp.test.ts");
    expect(reportedAs("/elsewhere/src/http.test.ts")).toBe("/elsewhere/src/http.test.ts");
    expect(reportedAs("same.test.ts", ["a/same.test.ts", "b/same.test.ts"])).toBe("same.test.ts");
  });

  test("rewrites suites too, and keeps names XML has to escape", () => {
    const xml = '<testsuite name="s" file="up/a&amp;b.test.ts" tests="0"></testsuite>';
    expect(restoreReportedNames(xml, "/up", ["a&b.test.ts"])).toBe(
      '<testsuite name="s" file="a&amp;b.test.ts" tests="0"></testsuite>',
    );
  });
});

function focusedDependencies(
  reports: Record<string, string | undefined>,
  statusByDirectory: Record<string, number> = {},
): { dependencies: FocusedRunnerDependencies; logs: string[]; calls: [string, string[]][] } {
  const logs: string[] = [];
  const calls: [string, string[]][] = [];
  let current = "";
  return {
    logs,
    calls,
    dependencies: {
      root: repositoryRoot,
      bases: [repositoryRoot],
      env: { NODE_ENV: "production" },
      log: (message) => logs.push(message),
      buildCli: async () => 0,
      runBun: async (cwd, args, env) => {
        expect(env.NODE_ENV).toBeUndefined();
        current = path.relative(repositoryRoot, cwd) || ".";
        calls.push([current, args]);
        return statusByDirectory[current] ?? 0;
      },
      readReport: () => reports[current],
      makeReportDirectory: () => "/reports",
      removeReportDirectory: () => {},
    },
  };
}

describe("running focused tests", () => {
  test("reports each file's count and passes when every file ran tests", async () => {
    const { dependencies, logs, calls } = focusedDependencies({
      "apps/backend": junit([{ file: "src/core/build-pipeline/skip.test.ts" }]),
      ".": junit([{ file: ROOT_TEST }, { file: ROOT_TEST }]),
    });
    expect(await runFocusedTests([BACKEND_TEST, ROOT_TEST], dependencies)).toBe(0);
    expect(calls.map(([cwd, args]) => [cwd, args.at(-1)])).toEqual([
      ["apps/backend", "--reporter-outfile=/reports/suite-0.xml"],
      [".", "--reporter-outfile=/reports/suite-1.xml"],
    ]);
    expect(logs).toContain(`  ${BACKEND_TEST}: 1 test ran (1 pass, 0 fail, 0 skip)`);
    expect(logs).toContain(`  ${ROOT_TEST}: 2 tests ran (2 pass, 0 fail, 0 skip)`);
    expect(logs).toContain("Focused tests: 3 ran across 2 of 2 files — 3 pass, 0 fail, 0 skip");
  });

  test("fails loudly when Bun exits 0 but a named file ran no tests", async () => {
    const { dependencies, logs } = focusedDependencies({
      "apps/backend": junit([], ["src/core/build-pipeline/skip.test.ts"]),
      ".": junit([{ file: ROOT_TEST }]),
    });
    expect(await runFocusedTests([BACKEND_TEST, ROOT_TEST], dependencies)).toBe(1);
    expect(logs).toContain(
      `  ${BACKEND_TEST}: 0 tests ran (Bun collected no tests from this file)`,
    );
    expect(logs.at(-1)).toStartWith("FAIL: 1 file(s) ran no tests.");
  });

  test("counts a file whose tests Bun reported from another working directory", async () => {
    const { dependencies, logs } = focusedDependencies({
      "apps/backend": junit([{ file: BACKEND_TEST }, { file: BACKEND_TEST }]),
    });
    expect(await runFocusedTests([BACKEND_TEST], dependencies)).toBe(0);
    expect(logs).toContain(`  ${BACKEND_TEST}: 2 tests ran (2 pass, 0 fail, 0 skip)`);
  });

  test.each([
    ["no report", undefined, 0, "Bun left no readable report, exit 0"],
    ["no report and a failure status", undefined, 3, "Bun left no readable report, exit 3"],
    [
      "a report that was cut short",
      junit([{ file: ROOT_TEST }]).replace("</testsuites>", ""),
      0,
      "Bun's report is incomplete, exit 0",
    ],
    [
      "tests it cannot attribute",
      junit([{ file: "/elsewhere/x.test.ts" }]),
      0,
      "Bun's report has tests under other names: /elsewhere/x.test.ts",
    ],
    [
      "a report that names no file",
      junit([]),
      0,
      "Bun's report does not mention this file, exit 0",
    ],
    [
      "a suite whose results are missing",
      junit([], [ROOT_TEST]).replace('tests="0"', 'tests="2"'),
      0,
      "Bun's report lists this file without the results of its tests, exit 0",
    ],
    [
      "tests reported without a file",
      junit([{ file: ROOT_TEST }]).replace(` file="${ROOT_TEST}"`, ""),
      0,
      "Bun's report has tests under other names: (no file name)",
    ],
  ])("fails on %s and names that as the reason", async (_, report, status, reason) => {
    const { dependencies, logs } = focusedDependencies({ ".": report }, { ".": status });
    // Allowing skipped tests must not allow unknown results.
    expect(await runFocusedTests([ROOT_TEST, ALLOW_SKIPPED_FLAG], dependencies)).toBe(status || 1);
    expect(logs).toContain(`  ${ROOT_TEST}: results could not be read (${reason})`);
    expect(logs.at(-1)).toStartWith("FAIL: the results of 1 file(s) could not be read");
    expect(logs.join("\n")).not.toMatch(/no tests|0 tests ran/);
    // Review validation reads "Focused tests: 0 ran" as a run without tests.
    expect(logs.join("\n")).not.toMatch(/^Focused tests: \d+ ran/m);
  });

  test("a file Bun loaded without tests is empty even beside tests under other names", async () => {
    const { dependencies, logs } = focusedDependencies({
      ".": junit([{ file: "/elsewhere/x.test.ts" }], [ROOT_TEST]),
    });
    expect(await runFocusedTests([ROOT_TEST], dependencies)).toBe(1);
    expect(logs).toContain(`  ${ROOT_TEST}: 0 tests ran (Bun collected no tests from this file)`);
  });

  test("a file the report leaves out is unread, not empty, beside one that ran", async () => {
    const other = "tests/unit/root-test-sets.test.ts";
    expect(isRootNodeTestFile(other)).toBe(isRootNodeTestFile(ROOT_TEST));
    const { dependencies, logs, calls } = focusedDependencies({
      ".": junit([{ file: ROOT_TEST }]),
    });
    expect(await runFocusedTests([ROOT_TEST, other], dependencies)).toBe(1);
    expect(calls).toHaveLength(1);
    expect(logs).toContain(`  ${ROOT_TEST}: 1 test ran (1 pass, 0 fail, 0 skip)`);
    expect(logs).toContain(
      `  ${other}: results could not be read (Bun's report does not mention this file, exit 0)`,
    );
  });

  test.each([
    ["failing", "<failure />", "0 pass, 1 fail, 0 skip", "1 pass, 1 fail, 0 skip"],
    ["passing", undefined, "1 pass, 0 fail, 0 skip", "2 pass, 0 fail, 0 skip"],
  ])(
    "a %s test under an unknown name fails the run beside counted tests",
    async (_, body, detail, total) => {
      const { dependencies, logs } = focusedDependencies({
        ".": junit([{ file: ROOT_TEST }, { file: "/elsewhere/x.test.ts", body }]),
      });
      expect(await runFocusedTests([ROOT_TEST], dependencies)).toBe(1);
      expect(logs).toContain(`  ${ROOT_TEST}: 1 test ran (1 pass, 0 fail, 0 skip)`);
      expect(logs).toContain(
        `  reported as /elsewhere/x.test.ts in suite ., which fits no single named file: ${detail}`,
      );
      // Not an exact total, which review validation would accept as evidence.
      expect(logs).toContain(`Focused tests: at least 2 ran across 1 of 1 files — ${total}`);
      expect(logs.at(-1)).toStartWith("FAIL: some tests were reported under a name");
    },
  );

  test("files after an interruption are reported as not started", async () => {
    const { dependencies, logs } = focusedDependencies({}, { "apps/backend": 143 });
    expect(await runFocusedTests([BACKEND_TEST, ROOT_TEST], dependencies)).toBe(143);
    expect(logs).toContain(`  ${ROOT_TEST}: not started (the run was interrupted)`);
    expect(logs.at(-1)).toContain("1 file(s) were not started");
  });

  test("a failing test fails the run even when Bun exited 0", async () => {
    const { dependencies } = focusedDependencies({
      ".": junit([{ file: ROOT_TEST }, { file: ROOT_TEST, body: "<failure />" }]),
    });
    expect(await runFocusedTests([ROOT_TEST], dependencies)).toBe(1);
  });

  test("refuses every input that cannot run, without starting Bun", async () => {
    const { dependencies, logs, calls } = focusedDependencies({});
    expect(await runFocusedTests(["README.md"], dependencies)).toBe(1);
    expect(calls).toEqual([]);
    expect(logs.at(-1)).toBe("FAIL: no test file to run, so no tests ran.");
  });

  test("a refused input fails the run even when the others ran", async () => {
    const { dependencies } = focusedDependencies({ ".": junit([{ file: ROOT_TEST }]) });
    expect(await runFocusedTests([ROOT_TEST, "missing.test.ts"], dependencies)).toBe(1);
  });

  test("without a file argument it prints usage", async () => {
    const { dependencies, logs } = focusedDependencies({});
    expect(await runFocusedTests([], dependencies)).toBe(2);
    expect(logs[0]).toStartWith("Usage: mise run test:files");
  });
});

function fakeGit(
  options: { refs?: string[]; mergeBase?: string; diff?: string[]; untracked?: string[] } = {},
): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const refs = options.refs ?? ["origin/main", "main"];
  const git: GitRunner = (args) => {
    calls.push(args);
    if (args[0] === "rev-parse") {
      const ref = args.at(-1)!.replace("^{commit}", "");
      return refs.includes(ref) ? { status: 0, stdout: `${ref}-sha\n` } : { status: 1, stdout: "" };
    }
    if (args[0] === "merge-base")
      return options.mergeBase
        ? { status: 0, stdout: `${options.mergeBase}\n` }
        : { status: 1, stdout: "" };
    if (args[0] === "diff") return { status: 0, stdout: (options.diff ?? []).join("\0") };
    if (args[0] === "ls-files") return { status: 0, stdout: (options.untracked ?? []).join("\0") };
    return { status: 1, stdout: "" };
  };
  return { git, calls };
}

describe("selecting a branch's changed test files", () => {
  const exists = () => true;

  test("measures from the merge base with origin/main and keeps only discovered Bun tests", () => {
    const { git, calls } = fakeGit({
      mergeBase: "abc123",
      diff: [
        BACKEND_TEST,
        "apps/backend/src/core/build-pipeline/skip.ts",
        "apps/web/src/components/graph-designer/graph-designer.test-fixtures.ts",
        "e2e/agent-testing/design-canvas.spec.ts",
        // An intentionally failing fixture the root suite never discovers.
        "test-fixtures/test-diagnostics/console-object-failure.test.ts",
        "apps/backend/src/core/git/pr-monitor-agent-completion.integration.test.ts",
      ],
      untracked: [ROOT_TEST, BACKEND_TEST],
    });
    expect(changedTestFiles(repositoryRoot, "default", ["./tests"], git, exists)).toEqual({
      baseRef: "origin/main",
      base: "abc123",
      files: [BACKEND_TEST, ROOT_TEST],
      slowSkipped: ["apps/backend/src/core/git/pr-monitor-agent-completion.integration.test.ts"],
    });
    expect(calls).toContainEqual(["merge-base", "HEAD", "origin/main"]);
    expect(calls).toContainEqual(["diff", "--name-only", "--diff-filter=d", "-z", "abc123"]);
  });

  test("the slow tier keeps only slow files, and all keeps both", () => {
    const slow = "apps/backend/src/core/git/pr-monitor-agent-completion.integration.test.ts";
    const { git } = fakeGit({ mergeBase: "abc123", diff: [BACKEND_TEST, slow] });
    expect(changedTestFiles(repositoryRoot, "slow", ["./tests"], git, exists)).toMatchObject({
      files: [slow],
      slowSkipped: [],
    });
    expect(changedTestFiles(repositoryRoot, "all", ["./tests"], git, exists)).toMatchObject({
      files: [BACKEND_TEST, slow],
    });
  });

  test("falls back to a local main and reports when no base resolves", () => {
    expect(
      changedTestFiles(repositoryRoot, "default", [], fakeGit({ refs: ["main"] }).git, exists),
    ).toMatchObject({ baseRef: "main", base: "main-sha" });
    expect(
      changedTestFiles(repositoryRoot, "default", [], fakeGit({ refs: [] }).git, exists),
    ).toEqual({ error: "none of origin/main, main resolves to a commit" });
  });

  test.each(["diff", "ls-files"])("reports a failed git %s", (operation) => {
    const { git } = fakeGit({ mergeBase: "abc123", diff: [BACKEND_TEST] });
    const brokenGit: GitRunner = (args) =>
      args[0] === operation ? { status: 128, stdout: "" } : git(args);
    expect(changedTestFiles(repositoryRoot, "default", ["tests"], brokenGit, exists)).toEqual({
      error: `git ${operation} failed (exit 128)`,
    });
  });

  test("deleted files are not selected", () => {
    const { git } = fakeGit({ mergeBase: "abc123", diff: [BACKEND_TEST] });
    expect(changedTestFiles(repositoryRoot, "default", [], git, () => false)).toMatchObject({
      files: [],
    });
  });
});

describe("test:changed runs the branch's own test files by path", () => {
  const affected = { base: "abc123", changedTestFiles: [BACKEND_TEST, ROOT_TEST] };

  test("adds a changed-files group and measures every other group from the same base", () => {
    const groups = buildConcurrentGroups(8, affected);
    expect(groups[0]).toMatchObject({
      name: CHANGED_TEST_FILES_GROUP,
      command: "bun",
      args: ["scripts/test-files.ts", BACKEND_TEST, ROOT_TEST],
      rerunFailingFiles: false,
    });
    const rootArgs = groups.find((group) => group.name === ROOT_GROUP)!.args;
    expect(rootArgs).toContain("--changed=abc123");
    expect(rootArgs).toContain("--pass-with-no-tests");
    // A root file the changed-files group runs is not run twice.
    expect(rootArgs).toContain(`--path-ignore-patterns=${ROOT_TEST}`);
    expect(rootArgs).not.toContain(`--path-ignore-patterns=${BACKEND_TEST}`);
    expect(groups.find((group) => group.name === WORKSPACE_GROUP)!.env).toMatchObject({
      TURBO_SCM_BASE: "abc123",
    });
  });

  test("keeps only the changed files whose suite is selected", () => {
    const rootOnly = buildConcurrentGroups(8, affected, undefined, "default", new Set(["root"]));
    expect(rootOnly[0]!.args).toEqual(["scripts/test-files.ts", ROOT_TEST]);
  });

  test("adds no changed-files group when the branch changed no tests", () => {
    const groups = buildConcurrentGroups(8, { base: "abc123", changedTestFiles: [] });
    expect(groups.map((group) => group.name)).not.toContain(CHANGED_TEST_FILES_GROUP);
  });

  function affectedDependencies(
    changedTests: TestAllDependencies["changedTests"],
    status = 0,
  ): { dependencies: TestAllDependencies; logs: string[]; started: TestGroup[] } {
    const logs: string[] = [];
    const started: TestGroup[] = [];
    return {
      logs,
      started,
      dependencies: {
        env: { ORKESTRATOR_TEST_AFFECTED: "1", ORKESTRATOR_TEST_GROUPS: "root" },
        cores: 8,
        exists: () => false,
        platform: "linux",
        root: "/test/repository",
        log: (message) => logs.push(message),
        runGroup: async (group): Promise<CommandResult> => {
          started.push(group);
          return {
            status: group.name === CHANGED_TEST_FILES_GROUP ? status : 0,
            failingFiles:
              group.name === CHANGED_TEST_FILES_GROUP && status !== 0
                ? [{ taskPrefix: "", file: "src/core/build-pipeline/skip.test.ts" }]
                : undefined,
          };
        },
        rerunFailedFiles: true,
        changedTests,
      },
    };
  }

  test("names the base and the changed files, and fails when that group fails", async () => {
    const { dependencies, logs, started } = affectedDependencies(
      () => ({
        baseRef: "origin/main",
        base: "abc123def4567",
        files: [ROOT_TEST],
        slowSkipped: [],
      }),
      1,
    );
    expect(await runAllTests(dependencies)).toBe(1);
    expect(logs).toContain("Changes measured from origin/main (merge base abc123def456).");
    expect(logs).toContain(
      `Changed test files, run by path (each must run at least one test):\n  ${ROOT_TEST}`,
    );
    expect(started.map((group) => group.name)).toEqual([
      CHANGED_TEST_FILES_GROUP,
      ROOT_GROUP,
      `${ROOT_GROUP} (contention-sensitive)`,
      ROOT_NODE_GROUP,
      `${ROOT_NODE_GROUP} (contention-sensitive)`,
    ]);
    // Its headers are relative to several package directories, so no lone rerun.
    expect(logs).toContain(
      `Not rerunning ${CHANGED_TEST_FILES_GROUP} alone: its files also run in their own suites.`,
    );
  });

  test("a passing changed-files group still prints its per-file counts", async () => {
    const summary = [
      "Focused test files (1):",
      `  ${ROOT_TEST}: 15 tests ran (15 pass, 0 fail, 0 skip)`,
      "Focused tests: 15 ran across 1 of 1 files — 15 pass, 0 fail, 0 skip",
    ].join("\n");
    expect(focusedFileSummary(`bun test v1\n...\n\n${summary}\n`)).toBe(summary);
    expect(focusedFileSummary("no summary")).toBeUndefined();
    const { dependencies, logs } = affectedDependencies(() => ({
      baseRef: "origin/main",
      base: "abc123",
      files: [ROOT_TEST],
      slowSkipped: [],
    }));
    const runGroup = dependencies.runGroup;
    dependencies.runGroup = async (group, env) => ({
      ...(await runGroup(group, env)),
      output: group.name === CHANGED_TEST_FILES_GROUP ? summary : undefined,
    });
    expect(await runAllTests(dependencies)).toBe(0);
    expect(logs).toContain(summary);
    expect(logs).toContain("Orkestrator test:changed executed: 15");
  });

  test("a selection error stops the run as incomplete", async () => {
    const { dependencies, logs, started } = affectedDependencies(() => ({
      error: "git ls-files failed (exit 128)",
    }));
    expect(await runAllTests(dependencies)).toBe(75);
    expect(logs[0]).toContain("cannot select changed test files: git ls-files failed");
    expect(started).toEqual([]);
  });

  test("mixed changed root files run once, with tolerant files starting during sensitive admission", async () => {
    const sensitive = "tests/unit/host-test-scheduler.test.ts";
    const { dependencies } = affectedDependencies(() => ({
      baseRef: "origin/main",
      base: "abc123",
      files: [sensitive, ROOT_TEST],
      slowSkipped: [],
    }));
    const { promise: gate, resolve: releaseSensitive } = Promise.withResolvers<void>();
    const queued: TestGroup[] = [];
    const started: TestGroup[] = [];
    const directory = await mkdtemp(path.join(tmpdir(), "affected-classes-"));
    dependencies.root = directory;
    dependencies.env.ORKESTRATOR_TEST_SCHEDULER_DIR = directory;
    // Pause sensitive tickets at admission without holding any tolerant ones.
    dependencies.createAdmission = (root, env, log, options) => {
      const admission = createTestAdmission(root, env, log, options);
      return {
        ...admission,
        run: async (group, execute) => {
          if (group.contention === "sensitive") {
            queued.push(group);
            await gate;
          }
          return execute(group);
        },
      };
    };
    dependencies.runGroup = async (group) => {
      started.push(group);
      return { status: 0 };
    };
    const run = runAllTests(dependencies);
    try {
      expect(queued.some((group) => group.args.includes(sensitive))).toBe(true);
      expect(started.some((group) => group.name === CHANGED_TEST_FILES_GROUP)).toBe(true);
      expect(started.filter((group) => group.contention === "sensitive")).toEqual([]);
    } finally {
      releaseSensitive();
      try {
        expect(await run).toBe(0);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    const focused = started.filter((group) => group.args[0] === "scripts/test-files.ts");
    expect(focused.map(({ contention, args }) => [contention, ...args.slice(1)])).toEqual([
      ["tolerant", ROOT_TEST],
      ["sensitive", sensitive],
    ]);
    const rootSweeps = started.filter((group) => group.args[0] === "test");
    expect(new Set(rootSweeps.map((group) => group.contention))).toEqual(
      new Set(["tolerant", "sensitive"]),
    );
    for (const group of rootSweeps) {
      expect(group.args).toContain("--changed=abc123");
      expect(group.args).toContain(`--path-ignore-patterns=${ROOT_TEST}`);
      expect(group.args).toContain(`--path-ignore-patterns=${sensitive}`);
    }
  });

  test("a changed CLI test waits for both workspace tasks to finish", async () => {
    const cli = "packages/cli/tests/cli.test.ts";
    const cliSensitive = "packages/cli/tests/fix-command.test.ts";
    const files = [cli, cliSensitive, ROOT_TEST];
    const { dependencies } = affectedDependencies(() => ({
      baseRef: "origin/main",
      base: "abc123",
      files,
      slowSkipped: [],
    }));
    dependencies.env.ORKESTRATOR_TEST_GROUPS = "workspace,root";
    const workspaceGate = () => ({
      started: Promise.withResolvers<void>(),
      finished: Promise.withResolvers<void>(),
    });
    const tolerantWorkspace = workspaceGate();
    const sensitiveWorkspace = workspaceGate();
    const plan = buildRunGroups(
      true,
      8,
      { base: "abc123", changedTestFiles: files },
      undefined,
      "default",
      new Set(["workspace", "root"]),
    );
    const outputGroups = plan.filter((group) => group.workspaceBuild);
    const workspace = outputGroups.filter((group) => group.args.includes("test:workspace"));
    const cliLanes = outputGroups.filter((group) => group.args[0] === "scripts/test-files.ts");
    expect(workspace).toHaveLength(2);
    expect(cliLanes.map((group) => group.startsAfter)).toEqual([
      workspace[1]!.name,
      cliLanes[0]!.name,
    ]);
    const started: string[] = [];
    const rootStarted = Promise.withResolvers<void>();
    dependencies.runGroup = async (group) => {
      started.push(group.name);
      if (group.args.includes("test:workspace")) {
        const gate = group.contention === "sensitive" ? sensitiveWorkspace : tolerantWorkspace;
        gate.started.resolve();
        await gate.finished.promise;
      }
      if (group.args[0] === "scripts/test-files.ts" && group.args.includes(ROOT_TEST))
        rootStarted.resolve();
      return { status: 0 };
    };
    const result = runAllTests(dependencies);
    try {
      await Promise.all([tolerantWorkspace.started.promise, rootStarted.promise]);
      expect(started.filter((name) => outputGroups.some((group) => group.name === name))).toEqual([
        workspace[0]!.name,
      ]);
      tolerantWorkspace.finished.resolve();
      await sensitiveWorkspace.started.promise;
      expect(started.filter((name) => outputGroups.some((group) => group.name === name))).toEqual(
        workspace.map((group) => group.name),
      );
    } finally {
      tolerantWorkspace.finished.resolve();
      sensitiveWorkspace.finished.resolve();
      expect(await result).toBe(0);
    }
    expect(started.filter((name) => outputGroups.some((group) => group.name === name))).toEqual([
      ...workspace.map((group) => group.name),
      `${CHANGED_TEST_FILES_GROUP} (CLI)`,
      `${CHANGED_TEST_FILES_GROUP}${CONTENTION_SENSITIVE_SUFFIX}`,
    ]);
  });
});

async function withFocusedFixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "focused-runner-fixture-"));
  try {
    await mkdir(path.join(root, "scripts"));
    await mkdir(path.join(root, "tests/source-guards"), { recursive: true });
    await writeFile(path.join(root, "package.json"), "{}");
    await Promise.all(
      [
        "scripts/test-files.ts",
        "scripts/test-tiers.ts",
        "scripts/test-progress-dots.ts",
        "scripts/test-report-dir.ts",
        // The root node set (V-7) the focused runner splits root files by.
        "scripts/root-test-sets.ts",
        "scripts/root-node-test-files.ts",
        "tests/node-only.ts",
        "tests/source-guards/patched-dependencies.ts",
      ].map((name) => cp(path.join(repositoryRoot, name), path.join(root, name))),
    );
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the focused runner rejects a stale workspace install before Bun starts the file", () =>
  withFocusedFixture(async (root) => {
    const web = path.join(root, "apps/web");
    const installed = path.join(web, "node_modules/react-virtuoso");
    await mkdir(installed, { recursive: true });
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        workspaces: ["apps/*"],
        patchedDependencies: { "react-virtuoso@1.0.0": "virtuoso.patch" },
      }),
    );
    await writeFile(
      path.join(web, "package.json"),
      JSON.stringify({
        dependencies: { "react-virtuoso": "1.0.0" },
        scripts: { "test:workspace": "bun ../../scripts/bun-test-tier.ts apps/web . --" },
      }),
    );
    await writeFile(path.join(installed, "package.json"), JSON.stringify({ version: "1.0.0" }));
    await writeFile(
      path.join(root, "virtuoso.patch"),
      "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-old\n+current\n",
    );
    await writeFile(
      path.join(web, "virtuoso.test.ts"),
      'import { test } from "bun:test"; test("stage", () => console.log("fixture test ran"));',
    );
    const run = async () => {
      const runner = Bun.spawn(
        [process.execPath, "scripts/test-files.ts", "apps/web/virtuoso.test.ts"],
        {
          cwd: root,
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      return { output: await new Response(runner.stdout).text(), status: await runner.exited };
    };
    await writeFile(path.join(installed, "index.js"), "old\n");
    const stale = await run();
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("FAIL: patched-dependencies");
    expect(stale.output).toContain("mise exec -- bun install");
    expect(stale.output).not.toContain("&& bun test");

    await writeFile(path.join(installed, "index.js"), "current\n");
    const current = await run();
    expect(current.status).toBe(0);
    expect(current.output).toContain("1 pass, 0 fail");
  }));

test("real Bun runs are counted wherever a test moves the process", () =>
  withFocusedFixture(async (root) => {
    const bridge = path.join(root, "bridges/moving");
    await mkdir(path.join(bridge, "src"), { recursive: true });
    // Neither above nor below the package, so Bun reports absolute names from it.
    const reports = path.join(root, "reports");
    await mkdir(reports);
    await writeFile(
      path.join(bridge, "package.json"),
      JSON.stringify({
        scripts: { "test:bridge": "bun ../../scripts/bun-test-tier.ts bridges/moving src --" },
      }),
    );
    const write = (name: string, directory: string, tests: string) =>
      writeFile(
        path.join(bridge, "src", name),
        `import { expect, test } from "bun:test"; process.chdir(${JSON.stringify(directory)}); ${tests}`,
      );
    const passing = 'test("one", () => {}); test("two", () => {});';
    await write("parent.test.ts", root, passing);
    await write("child.test.ts", path.join(bridge, "src"), passing);
    await write("outside.test.ts", reports, passing);
    await write("failing.test.ts", root, 'test("one", () => expect(1).toBe(2));');
    await write("empty.test.ts", root, "");
    const run = async (...names: string[]) => {
      const runner = Bun.spawn(
        [
          process.execPath,
          "scripts/test-files.ts",
          "--parallel=1",
          ...names.map((name) => `bridges/moving/src/${name}.test.ts`),
        ],
        {
          cwd: root,
          env: { ...process.env, ORKESTRATOR_TEST_REPORT_DIR: reports },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [output] = await Promise.all([
        new Response(runner.stdout).text(),
        new Response(runner.stderr).text(),
      ]);
      return { output, status: await runner.exited };
    };

    const [moved, failing, empty] = await Promise.all([
      run("parent", "child", "outside"),
      run("failing"),
      run("empty"),
    ]);
    for (const name of ["parent", "child", "outside"]) {
      expect(moved.output).toContain(`src/${name}.test.ts: 2 tests ran (2 pass, 0 fail, 0 skip)`);
    }
    expect(moved.status).toBe(0);
    expect(failing.output).toContain("src/failing.test.ts: 1 test ran (0 pass, 1 fail, 0 skip)");
    expect(failing.status).toBe(1);
    expect(empty.output).toContain("src/empty.test.ts: 0 tests ran (Bun collected no tests");
    expect(empty.status).toBe(1);

    // The copy for review validation names files from the package as well.
    const copies = await Promise.all(
      Array.from(new Bun.Glob("*.xml").scanSync(reports), (name) =>
        readFile(path.join(reports, name), "utf8"),
      ),
    );
    const names = copies.flatMap((xml) => [...parseJunitFileCounts(xml).keys()]).sort();
    expect(names).toEqual([
      "src/child.test.ts",
      "src/failing.test.ts",
      "src/outside.test.ts",
      "src/parent.test.ts",
    ]);
  }));

test("the focused CLI suite restores and invalidates its preview-worker artifacts", () =>
  withFocusedFixture(async (root) => {
    // The build goes through Turbo (CLI_BUILD_ARGS), so the fixture is a
    // workspace with the repository's own Turbo installed.
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "focused-runner-fixture",
        private: true,
        packageManager: "bun@1.4.4",
        workspaces: ["packages/*"],
      }),
    );
    await writeFile(path.join(root, "turbo.json"), JSON.stringify({ tasks: { build: {} } }));
    await symlink(path.join(repositoryRoot, "node_modules"), path.join(root, "node_modules"));
    const cli = path.join(root, "packages/cli");
    await mkdir(path.join(cli, "tests"), { recursive: true });
    await cp(path.join(repositoryRoot, "packages/cli/turbo.json"), path.join(cli, "turbo.json"));
    const worker = "docker/artifact-preview-worker/seccomp_profile.json";
    const staging = "apps/backend/scripts/artifact-runtime.ts";
    for (const file of [worker, staging]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "initial");
    }
    await writeFile(
      path.join(cli, "package.json"),
      JSON.stringify({
        name: "orkestrator",
        scripts: {
          build: "bun build.ts",
          "test:workspace": "bun ../../scripts/bun-test-tier.ts packages/cli tests --",
        },
      }),
    );
    await writeFile(
      path.join(cli, "build.ts"),
      `
      await Bun.write("dist/main.js", [
        await Bun.file("../../${worker}").text(),
        await Bun.file("../../${staging}").text(),
      ].join("/"));
      `,
    );
    await writeFile(
      path.join(cli, "tests/build.test.ts"),
      `
      import { expect, test } from "bun:test";
      test("the build is ready", async () => expect(await Bun.file("dist/main.js").exists()).toBe(true));
    `,
    );
    const runFocused = async () => {
      const runner = Bun.spawn(
        [process.execPath, "scripts/test-files.ts", "packages/cli/tests/build.test.ts"],
        {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [status, stdout, stderr] = await Promise.all([
        runner.exited,
        new Response(runner.stdout).text(),
        new Response(runner.stderr).text(),
      ]);
      const report = stdout + stderr;
      expect({ status, report }).toMatchObject({
        status: 0,
        report: expect.stringContaining("1 test ran"),
      });
      return report;
    };
    await writeFile(path.join(root, ".gitignore"), "node_modules/\n.turbo/\ndist/\n");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
    const artifact = path.join(cli, "dist/main.js");
    await runFocused();
    expect(await readFile(artifact, "utf8")).toBe("initial/initial");

    await rm(artifact);
    expect(await runFocused()).toContain("cache hit");
    expect(await readFile(artifact, "utf8")).toBe("initial/initial");

    for (const [input, expected] of [
      [worker, "changed/initial"],
      [staging, "changed/changed"],
    ] as const) {
      await writeFile(path.join(root, input), "changed");
      expect(await runFocused()).toContain("cache miss");
      expect(await readFile(artifact, "utf8")).toBe(expected);
    }
  }));

test.skipIf(process.platform === "win32")(
  "forwards SIGTERM to Bun and starts no later suite",
  () =>
    withFocusedFixture(async (root) => {
      await mkdir(path.join(root, "apps/first"), { recursive: true });
      await writeFile(
        path.join(root, "apps/first/package.json"),
        JSON.stringify({
          scripts: { "test:workspace": "bun ../../scripts/bun-test-tier.ts apps/first . --" },
        }),
      );
      await writeFile(
        path.join(root, "apps/first/first.test.ts"),
        `
      import { test } from "bun:test";
      test("wait", async () => {
        console.log("signal-fixture-ready");
        await Bun.sleep(10_000);
      });
    `,
      );
      await writeFile(
        path.join(root, "second.test.ts"),
        `
      import { test } from "bun:test";
      test("record start", async () => Bun.write("second-started", "yes"));
    `,
      );
      const runner = spawn(
        process.execPath,
        [
          "scripts/test-files.ts",
          "apps/first/first.test.ts",
          "second.test.ts",
          "--",
          "--timeout=12000",
        ],
        { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
      );
      const closed = once(runner, "close");
      let output = "";
      let sent = false;
      for (const stream of [runner.stdout, runner.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (!sent && output.includes("signal-fixture-ready")) {
            sent = true;
            runner.kill("SIGTERM");
          }
        });
      }
      const [code] = await closed;
      expect({ code, sent, output }).toMatchObject({
        code: 143,
        sent: true,
        output: expect.stringContaining("second.test.ts"),
      });
      await expect(readFile(path.join(root, "second-started"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
  15_000,
);
