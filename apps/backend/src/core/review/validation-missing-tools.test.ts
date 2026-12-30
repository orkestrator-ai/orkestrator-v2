import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isReviewValidationTestReport,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  attachMissingTools,
  createPresenceCheck,
  namedAsMissing,
  printedByFailures,
} from "./validation-missing-tools.js";
import { REVIEW_VALIDATION_TESTS_READER } from "./validation-tests-read.js";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  fixture,
} from "./validation-worker-test-support.js";

// Real Bun runs inside the worker; see validation-worker.lifecycle.test.ts.
setDefaultTimeout(30_000);
afterEach(cleanupReviewValidationFixtures);

const names = (output: string, claimed?: string[]) =>
  namedAsMissing(output, claimed).map((one) => `${one.kind} ${one.name}`);

const PLAYWRIGHT_LIBRARIES = [
  "Error: browserType.launch: ",
  "╔══════════════════════════════════════════════════════╗",
  "║ Host system is missing dependencies to run browsers. ║",
  "║ Missing libraries:                                   ║",
  "║     libgtk-4.so.1                                    ║",
  "║     libgraphene-1.0.so.0                             ║",
  "╚══════════════════════════════════════════════════════╝",
  "Call log: libother.so.1",
].join("\n");
const PLAYWRIGHT_PACKAGES = [
  "Error: browserType.launch: ",
  "╔══════════════════════════════════════════════════════╗",
  "║ Host system is missing dependencies to run browsers. ║",
  "║ Please install them with the following command:      ║",
  "║                                                      ║",
  "║     sudo npx playwright install-deps                 ║",
  "║                                                      ║",
  "║ Alternatively, use apt:                              ║",
  "║     sudo apt-get install libgtk-4-1\\                 ║",
  "║         libgraphene-1.0-0                            ║",
  "║                                                      ║",
  "║ <3 Playwright Team                                   ║",
  "╚══════════════════════════════════════════════════════╝",
].join("\n");

describe("what a test's output says is missing", () => {
  test.each([
    ["sh: 1: zork: not found", "program zork"],
    ["bash: line 1: zork: command not found", "program zork"],
    ["/work/run.sh: line 12: zork: command not found", "program zork"],
    ["zsh: command not found: zork", "program zork"],
    ["bun: command not found: zork", "program zork"],
    ["/usr/bin/env: ‘zork’: No such file or directory", "program zork"],
    ["env: zork: No such file or directory", "program zork"],
    ["'zork' is not recognized as an internal or external command,", "program zork"],
    ['error: Executable not found in $PATH: "zork"', "program zork"],
    ["Error: spawn zork ENOENT", "program zork"],
    ["Error: spawnSync zork ENOENT", "program zork"],
    ['exec: "zork": executable file not found in $PATH', "program zork"],
    [
      'java.io.IOException: Cannot run program "zork": error=2, No such file or directory',
      "program zork",
    ],
    [
      "  File \"/usr/lib/python3/subprocess.py\", line 1955, in _execute_child\nFileNotFoundError: [Errno 2] No such file or directory: 'zork'",
      "program zork",
    ],
    [
      "browserType.launch: Executable doesn't exist at /srv/browsers/webkit-1/pw_run.sh",
      "program /srv/browsers/webkit-1/pw_run.sh",
    ],
    [
      "./app: error while loading shared libraries: libzork.so.1: cannot open shared object file: No such file or directory",
      "library libzork.so.1",
    ],
    [
      "ImportError: libzork.so.1: cannot open shared object file: No such file or directory",
      "library libzork.so.1",
    ],
    ["dyld[1]: Library not loaded: /opt/lib/libzork.dylib", "library /opt/lib/libzork.dylib"],
  ])("reads %p", (output, expected) => {
    expect(names(output)).toEqual([expected]);
  });

  test("Playwright's box names the libraries, or the packages that hold them", () => {
    expect(names(PLAYWRIGHT_LIBRARIES)).toEqual([
      "library libgtk-4.so.1",
      "library libgraphene-1.0.so.0",
    ]);
    expect(names(PLAYWRIGHT_PACKAGES)).toEqual(["package libgtk-4-1", "package libgraphene-1.0-0"]);
  });

  test("prose counts beside the command that installs the same name", () => {
    const refused =
      "error: Sandbox required but unavailable: dependencies are missing: bubblewrap (bwrap) not installed, socat not installed · install missing tools (e.g. apt install bubblewrap socat)";
    expect(names(`Received: 12 |  start();\n\n${refused}`)).toEqual([
      "program bwrap",
      "program socat",
    ]);
    expect(names("The plugin zork is not installed")).toEqual([]);
    // Said by a Fix session too, it may be looked up.
    expect(names("zork is not installed", ["zork"])).toEqual(["program zork"]);
    expect(names("The binary `zork` was not found", ["zork"])).toEqual(["program zork"]);
    expect(names("zork is required", ["zork"])).toEqual([]);
    expect(names("The binary `zork` was not found", ["other"])).toEqual([]);
  });

  test("leaves out what is no tool of the machine, or not what the test got", () => {
    for (const output of [
      "sh: 1: ./scripts/zork.sh: not found",
      "Error: spawn ../bin/zork ENOENT",
      "error: Cannot find module 'zork'",
      "ModuleNotFoundError: No module named 'zork'",
      "FileNotFoundError: [Errno 2] No such file or directory: 'zork'",
      "ENOENT: no such file or directory, open 'zork'",
      "404: page not found",
      // The test's source, and what it expected.
      '12 |   expect(run()).toContain("sh: 1: zork: not found");',
      'error: expect(received).toBe(expected)\n\nExpected: "sh: 1: zork: not found"\nReceived: ""',
      "error: expect(received).toEqual(expected)\n\n- sh: 1: zork: not found\n+ done",
    ]) {
      expect([output, names(output)]).toEqual([output, []]);
    }
  });
});

test("a lookup finds what is installed, and says when it cannot know", () => {
  const look = createPresenceCheck("/work/project", require);
  expect(look("program", "sh")).toBe("installed");
  expect(look("program", "zork-is-not-a-program")).toBe("missing");
  expect(look("program", "/bin/sh")).toBe("installed");
  expect(look("program", "/opt/zork-is-not-here/run")).toBe("missing");
  // The project's own file, a folder a test made, and nothing that has a name.
  expect(look("program", "/work/project/bin/zork")).toBe("unknown");
  expect(look("program", "/tmp/zork-1/bin/zork")).toBe("unknown");
  expect(look("program", "zork; rm")).toBe("unknown");
  if (process.platform === "linux") {
    expect(look("library", "libc.so.6")).toBe("installed");
    expect(look("library", "libzork-is-not-here.so.1")).toBe("missing");
  } else expect(look("library", "@rpath/libzork.dylib")).toBe("unknown");
});

test("what a failing test's programs printed is found before its own line", () => {
  const output = [
    "a.test.ts:",
    "noise of the first",
    "(pass) first [1.00ms]",
    "bun: command not found: zork",
    "error: Failed with exit code 127",
    "(fail) group > second [2.00ms]",
    "@acme/web:test: b.test.ts:",
    "@acme/web:test: sh: 1: other: not found",
    "@acme/web:test: (fail) third",
  ].join("\n");
  expect(printedByFailures(output)).toEqual([
    {
      file: "a.test.ts",
      title: "group > second",
      text: "bun: command not found: zork\nerror: Failed with exit code 127",
    },
    { file: "b.test.ts", title: "third", text: "sh: 1: other: not found" },
  ]);
});

/** What the reader answers for a command, as the Test step asks for it. */
function read(
  root: string,
  run: ReviewValidationRun,
  lookFor?: string[],
  reference?: { sha256: string; bytes: number },
) {
  const maxPackageBytes = 1 << 24;
  const input = {
    reference,
    maxPackageBytes,
    root,
    runId: run.id,
    resultId: "tests",
    maxBytes: 1 << 24,
    maxVerdicts: 100,
  };
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    REVIEW_VALIDATION_TESTS_READER,
    Buffer.from(JSON.stringify({ ...input, ...(lookFor ? { lookFor } : {}) })).toString("base64"),
  ]);
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const report: unknown = JSON.parse(child.stdout.toString());
  expect(isReviewValidationTestReport(report)).toBe(true);
  return report as ReviewValidationTestReport;
}

test("the reader looks on the machine only when asked, and says what it found", async () => {
  const { root, run } = await fixture([
    command(
      "tests",
      'bun test ./tools.test.ts --reporter=junit --reporter-outfile="$ORKESTRATOR_TEST_REPORT_DIR/bun.xml"',
    ),
  ]);
  await mkdir(path.join(root, "bin"));
  await writeFile(
    path.join(root, "tools.test.ts"),
    [
      'import { $ } from "bun";',
      'import { expect, test } from "bun:test";',
      'test("shell", async () => { await $`zork-from-shell`; });',
      'test("hidden", () => { throw new Error("sh: 1: git: not found"); });',
      'test("broken", () => { expect(1).toBe(2); });',
    ].join("\n"),
  );
  const done = await completed(root, run);
  const plain = read(root, done);
  expect(plain.lookedFor).toBeUndefined();
  expect(plain.tests.some((entry) => entry.missing || entry.namesMissing)).toBe(false);

  const asked = read(root, done, ["zork-from-shell", "git", "zork-never-named"]);
  expect(Object.fromEntries(asked.tests.map((entry) => [entry.name, entry.namesMissing]))).toEqual({
    shell: ["zork-from-shell"],
    hidden: ["git"],
    broken: undefined,
  });
  expect(asked.lookedFor).toEqual([
    { name: "zork-from-shell", state: "missing" },
    { name: "git", state: "installed" },
    { name: "zork-never-named", state: "missing" },
  ]);
});

test("what the change itself names is left for a Fix session to say", async () => {
  const { root, run, git } = await fixture([
    command(
      "tests",
      'bun test ./tools.test.ts --reporter=junit --reporter-outfile="$ORKESTRATOR_TEST_REPORT_DIR/bun.xml"',
    ),
  ]);
  const mergeBase = git("rev-parse", "HEAD");
  const fails = (name: string) =>
    `test("${name}", () => { throw new Error("sh: 1: ${name}: not found"); });`;
  await writeFile(
    path.join(root, "tools.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      'const tool = ["zork", "untouched"].join("-");',
      'test("untouched", () => { throw new Error(`sh: 1: ${tool}: not found`); });',
      'const pretend = ["zork", "pretend"].join("-");',
      'test("pretend", () => { expect(`sh: 1: ${pretend}: not found`).toBe("done"); });',
      fails("zork-new"),
      fails("zork-package"),
    ].join("\n"),
  );
  await writeFile(path.join(root, "package.json"), '{"devDependencies":{"zork-package":"1.0.0"}}');
  git("add", ".");
  git("commit", "-m", "change");
  run.plan.headRef = git("rev-parse", "HEAD");
  const done = await completed(root, run);
  const [result] = done.results;

  /** The package the reader finds beside the results. */
  const seal = async (base: string | null) => {
    const contents = JSON.stringify({
      id: run.id,
      validation: [
        { command: "tests", stdoutPath: result!.stdoutPath, stderrPath: result!.stderrPath },
      ],
      failureTriage: { mergeBase: base, commands: [{ command: "tests", failures: [] }] },
    });
    const sha256 = createHash("sha256").update(contents).digest("hex");
    await writeFile(
      path.join(root, ".orkestrator/review-artifacts", run.id, `review-package-${sha256}.json`),
      contents,
      { mode: 0o600 },
    );
    return { sha256, bytes: Buffer.byteLength(contents) };
  };
  const lacks = (report: ReviewValidationTestReport) =>
    Object.fromEntries(
      report.tests.flatMap((entry) =>
        entry.missing ? [[entry.name, entry.missing.map((one) => one.name)]] : [],
      ),
    );
  const sealed = read(root, done, ["zork-new", "zork-package"], await seal(mergeBase));
  expect(lacks(sealed)).toEqual({ untouched: ["zork-untouched"], pretend: ["zork-pretend"] });
  expect(sealed.lookedFor).toEqual([
    { name: "zork-new", state: "missing" },
    { name: "zork-package", state: "missing", projectDependency: true },
  ]);
  // Without the commit the change started from nothing says what it touched.
  expect(lacks(read(root, done, [], await seal(null)))).toEqual({});
});

test("an edited test that names a missing program in its own assertion needs a Fix's word", () => {
  const root = mkdtempSync(path.join(tmpdir(), "missing-tools-"));
  try {
    writeFileSync(path.join(root, "tools.test.ts"), 'expect(run("zork-pretend")).toBe(0);');
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", root, "-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args],
        {
          encoding: "utf8",
        },
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "base");
    const head = git("rev-parse", "HEAD");
    const attach = (reasons: string[], message: string) => {
      const report: ReviewValidationTestReport = {
        resultId: "tests",
        status: "failed",
        tests: [
          {
            file: "tools.test.ts",
            groups: [],
            name: "a",
            status: "failed",
            message,
            runner: "bun",
          },
        ],
        omitted: 0,
        verdicts: [
          { file: "tools.test.ts", name: "a", outcome: "failed", verdict: "related", reasons },
        ],
      };
      attachMissingTools(
        report,
        { root, headRef: head, mergeBase: head, lookFor: [], output: () => "" },
        require,
        namedAsMissing,
        createPresenceCheck,
        printedByFailures,
      );
      return report.tests[0]!.missing?.map((one) => one.name);
    };
    const received =
      'error: expect(received).toBe(expected)\n\nReceived: "sh: 1: zork-pretend: not found"';
    expect(attach(["test-file-changed"], received)).toBeUndefined();
    expect(attach(["imports-changed-file"], received)).toEqual(["zork-pretend"]);
    expect(attach(["test-file-changed"], "sh: 1: zork-pretend: not found")).toEqual([
      "zork-pretend",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
