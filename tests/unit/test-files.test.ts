import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  buildConcurrentGroups,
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
  rootSuiteOwner,
  runFocusedTests,
  selectFocusedFiles,
  type FocusedRunnerDependencies,
  type GitRunner,
} from "../../scripts/test-files";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const BACKEND_TEST = "apps/backend/src/core/build-pipeline/skip.test.ts";
const ROOT_TEST = "tests/unit/inheritance-chains.test.ts";
const ROOT_GROUP = "root and agent-support tests";
const WORKSPACE_GROUP = "workspace (web, backend, desktop, web-public, cli, protocol, toolchain)";

function junit(cases: { file: string; body?: string }[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites name="bun test">',
    ...cases.map(({ file, body }) =>
      body === undefined
        ? `<testcase name="t" file="${file}" line="1" />`
        : `<testcase name="t" file="${file}" line="1">${body}</testcase>`,
    ),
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
      ["README.md", 'not a Bun test file (the name needs ".test." or "_test_")'],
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
        ],
      ],
      [".", ["./tests/unit/inheritance-chains.test.ts", "--only-failures", "--parallel=1"]],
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
      "apps/backend": junit([]),
      ".": junit([{ file: ROOT_TEST }]),
    });
    expect(await runFocusedTests([BACKEND_TEST, ROOT_TEST], dependencies)).toBe(1);
    expect(logs).toContain(
      `  ${BACKEND_TEST}: 0 tests ran (Bun collected no tests from this file)`,
    );
    expect(logs.at(-1)).toStartWith("FAIL: 1 file(s) ran no tests.");
  });

  test("fails when Bun wrote no report at all, and keeps Bun's own failure status", async () => {
    const { dependencies, logs } = focusedDependencies({}, { ".": 3 });
    expect(await runFocusedTests([ROOT_TEST], dependencies)).toBe(3);
    expect(logs).toContain("Bun wrote no per-file report for . (exit 3).");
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
    expect(started.map((group) => group.name)).toEqual([CHANGED_TEST_FILES_GROUP, ROOT_GROUP]);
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
  });

  test("falls back to main, saying why, when the base cannot be resolved", async () => {
    const { dependencies, logs, started } = affectedDependencies(() => ({ error: "no refs" }));
    expect(await runAllTests(dependencies)).toBe(0);
    expect(logs[0]).toContain("the branch's base could not be found (no refs)");
    expect(started.find((group) => group.name === ROOT_GROUP)!.args).toContain("--changed=main");
  });
});
