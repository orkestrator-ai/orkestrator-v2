import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isReviewValidationTestReport,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { createOutputReader, shownToolName } from "../test-selection/index.js";
import { createPresenceCheck, namedAsMissing } from "./validation-missing-tools.js";
import { attachStoppedBy, createStoppedByScanner } from "./validation-stopped-by.js";
import { REVIEW_VALIDATION_TESTS_READER } from "./validation-tests-read.js";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  fixture,
} from "./validation-worker-test-support.js";

// Real workers and Git; see validation-worker.lifecycle.test.ts.
setDefaultTimeout(30_000);
afterEach(cleanupReviewValidationFixtures);

/** Reads whole chunks, each from standard error unless it says otherwise. */
function stoppedBy(...chunks: Array<string | { stdout: string }>): string[] | null {
  const scanner = createStoppedByScanner(createOutputReader, namedAsMissing);
  for (const chunk of chunks) {
    const [stream, text] = typeof chunk === "string" ? [1, chunk] : [0, chunk.stdout];
    scanner.push(stream, new TextEncoder().encode(text));
  }
  return scanner.finish()?.map((one) => `${one.kind} ${one.name}`) ?? null;
}

const LOADER =
  "/srv/electron/dist/electron: error while loading shared libraries: libgtk-3.so.0: cannot open shared object file: No such file or directory";

/**
 * What the isolated suites printed on a machine whose loader found no GTK 3, and
 * without a `docker` program. Only paths and generated names are replaced.
 */
const NO_GTK: Array<string | { stdout: string }> = [
  "[playwright:install] $ bunx playwright install --no-remove --no-progress chromium\n",
  { stdout: "BEWARE: your OS is not officially supported by Playwright; downloading fallback.\n" },
  "[test:agent:design:isolated] $ bun apps/desktop/scripts/test-agent-browser-isolated.ts --design\n",
  { stdout: "Starting isolated browser profile qa-browser-1\n" },
  "[dev:test] $ bun apps/desktop/scripts/dev-test.ts --profile qa-browser-1 --fixture\n",
  `Electron exited before readiness (code 127, signal none)\nElectron output tail:\n${LOADER}\nVite output tail:\n$ bunx vite --bypass-lock --host 127.0.0.1\n(!) Your Vite config uses features that are unsupported by \`configLoader: 'native'\`:\n  - import "./vite-plugin" without a file extension (vite.config.ts:5:39). Add the file extension\n\n  VITE v8.4.5  ready in 345 ms\n\n  ➜  Local:   http://127.0.0.1:43843/\n[dev:test] ERROR task failed\n`,
  { stdout: "Cleaning isolated browser profile qa-browser-1\n" },
  "[dev:stop] $ bun apps/desktop/scripts/dev-stop.ts --profile qa-browser-1\n",
  { stdout: "Profile qa-browser-1 is not running.\n" },
  "Isolated profile startup failed: Electron exited before readiness (code 127, signal none)\nFinished in 13.11s\n[test:agent:design:isolated] ERROR task failed\n",
];
const NO_DOCKER =
  '[test:agent:docker:isolated] $ bun apps/desktop/scripts/test-agent-browser-isolated.ts --docker\nDocker qualification requires Docker: Executable not found in $PATH: "docker"\nFinished in 925.3ms\n[test:agent:docker:isolated] ERROR task failed\n';

describe("what a command names as missing where it ended", () => {
  test("the isolated suites of this repository", () => {
    expect(stoppedBy(...NO_GTK)).toEqual(["library libgtk-3.so.0"]);
    expect(stoppedBy(NO_DOCKER)).toEqual(["program docker"]);
  });

  test.each([
    ["a shell", "sh: 1: zork: not found\n", "program zork"],
    ["a task's own line", "[t] sh: 1: zork: not found\n[t] ERROR task failed\n", "program zork"],
    ["the loader", `${LOADER}\nmake: *** [t] Error 127\n`, "library libgtk-3.so.0"],
    [
      "macOS's loader",
      "dyld[7]: Library not loaded: /opt/lib/libzork.dylib\n",
      "library /opt/lib/libzork.dylib",
    ],
    [
      "Node, with its stack and fields",
      "node:events:486\n      throw er; // Unhandled 'error' event\n      ^\n\nError: spawn zork ENOENT\n    at ChildProcess._handle.onexit (node:internal/child_process:285:19)\nEmitted 'error' event on ChildProcess instance at:\n    at ChildProcess._handle.onexit (node:internal/child_process:291:12) {\n  errno: -2,\n  code: 'ENOENT',\n  syscall: 'spawn zork',\n  path: 'zork',\n  spawnargs: [ 'ps' ]\n}\n\nNode.js v22.1.0\n",
      "program zork",
    ],
    [
      "Node, about a command it ran",
      "Error: Command failed: zork ps\n/bin/sh: 1: zork: not found\n\n    at genericNodeError (node:internal/errors:983:15)\n  status: 127,\n  signal: null\n}\n",
      "program zork",
    ],
    [
      "Python",
      "Traceback (most recent call last):\n  File \"/app/run.py\", line 3, in <module>\n    subprocess.run(['zork'])\n  File \"/usr/lib/python3/subprocess.py\", line 1955, in _execute_child\n    raise child_exception_type(errno_num, err_msg, err_filename)\nFileNotFoundError: [Errno 2] No such file or directory: 'zork'\n",
      "program zork",
    ],
    [
      "Java",
      'Exception in thread "main" java.io.IOException: Cannot run program "zork": error=2, No such file or directory\n\tat java.base/java.lang.ProcessBuilder.start(ProcessBuilder.java:1143)\n',
      "program zork",
    ],
    ["Go", 'exec: "zork": executable file not found in $PATH\n', "program zork"],
  ])("%s", (_, output, expected) => {
    expect(stoppedBy(output)).toEqual([expected]);
  });

  test("a summary without failures before it is no failure", () => {
    expect(stoppedBy({ stdout: "12 examples, 0 failures\n" }, NO_DOCKER)).toEqual([
      "program docker",
    ]);
  });

  test.each([
    ["Bun", "(fail) images > lists them [1.20ms]\n\n 3 pass\n 1 fail\n"],
    ["pytest", "1 failed, 3 passed in 0.12s\n"],
    ["a runner nobody knows", "3 examples, 1 failure\n"],
    ["TAP", "not ok 1 - lists images\n"],
    ["another crash", "TypeError: totals is not a function\n    at check (/app/t.js:3:9)\n"],
    ["a compiler", "src/a.ts(3,5): error TS2322: Type 'string' is not assignable.\n"],
    ["a missing module", "error: Cannot find module './x' from '/app/test.ts'\n"],
  ])("a failure %s names, on either side and stream, is the command's own", (_, failure) => {
    expect(stoppedBy(failure, NO_DOCKER)).toBeNull();
    expect(stoppedBy(NO_DOCKER, failure)).toBeNull();
    expect(stoppedBy({ stdout: failure }, "working\n".repeat(2_000), NO_DOCKER)).toBeNull();
    expect(stoppedBy({ stdout: failure }, ...NO_GTK)).toBeNull();
  });

  test("a command that went on without it failed for something else", () => {
    expect(stoppedBy("sh: 1: zork: not found\nThe totals are wrong\n")).toBeNull();
    expect(stoppedBy("sh: 1: zork: not found\n", { stdout: "The totals are wrong" })).toBeNull();
    expect(stoppedBy(`${LOADER}\nServer stopped (code 1)\n`)).toBeNull();
    // Exit code 127 has to be the last word, not one of many.
    expect(stoppedBy(`${LOADER}\nit exited with code 127\nThe totals are wrong\n`)).toBeNull();
  });

  test("a script of the project that is gone is not blamed on a tool named before it", () => {
    const tried = "sh: 1: zork: not found\ngoing on without it\n";
    expect(stoppedBy(`${tried}make: *** [t] Error 127\n`)).toEqual(["program zork"]);
    for (const gone of ["./scripts/build.sh", "/home/someone/app/build.sh"]) {
      expect(stoppedBy(`${tried}sh: 1: ${gone}: not found\nmake: *** [t] Error 127\n`)).toBeNull();
    }
  });

  test("a check that names it, and a file in a person's folder, prove nothing", () => {
    expect(stoppedBy("FAIL images: sh: 1: zork: not found\n")).toBeNull();
    expect(stoppedBy("Expected: sh: 1: zork: not found\n")).toBeNull();
    expect(stoppedBy("sh: 1: /home/someone/bin/zork: not found\n")).toBeNull();
    expect(stoppedBy("sh: 1: ./scripts/zork.sh: not found\n")).toBeNull();
    expect(stoppedBy("The totals are wrong\n")).toBeNull();
    expect(stoppedBy("")).toBeNull();
  });
});

type Names = Array<{ kind: "program" | "library"; name: string }>;
const zork: Names = [{ kind: "program", name: "zork" }];
const gtk: Names = [{ kind: "library", name: "libzork-3.so.0" }];

describe("whether the machine or the change explains it", () => {
  /** What the reader finds for a change that writes `files` over `before`. */
  async function judged(
    names: unknown,
    files: Record<string, string | null> = { "src/app.txt": "new" },
    before: Record<string, string> = {},
    { base = true, installed = [] as string[], unknown = false } = {},
  ) {
    const { root, git } = await fixture();
    const write = async (contents: Record<string, string | null>, message: string) => {
      for (const [file, text] of Object.entries(contents)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        if (text === null) git("rm", "-q", file);
        else await writeFile(path.join(root, file), text);
      }
      git("add", ".");
      git("commit", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    };
    const mergeBase = await write(before, "base");
    const headRef = await write(files, "change");
    const report: ReviewValidationTestReport = {
      resultId: "tests",
      status: "failed",
      tests: [],
      omitted: 0,
    };
    attachStoppedBy(
      report,
      { root, headRef, mergeBase: base ? mergeBase : null, names },
      require,
      () => (_, name) => (unknown ? "unknown" : installed.includes(name) ? "installed" : "missing"),
      shownToolName,
    );
    expect(isReviewValidationTestReport(report)).toBe(true);
    return report.stoppedBy;
  }
  const CHANGE =
    "Its output says that `zork` is missing, and the change may be why it is not found.";

  test("a program that is missing, whatever else the change edits, explains it", async () => {
    expect(await judged(zork)).toEqual({ missing: zork });
    // Documentation breaks nothing, and a task is no tool.
    expect(
      await judged(
        zork,
        { "README.md": "zork on PATH", "mise.toml": '[tools]\nbun = "1"\n[tasks.b]\nrun = "c"\n' },
        { "mise.toml": '[tools]\nbun = "1"\n[tasks.a]\nrun = "b"\n' },
      ),
    ).toEqual({ missing: zork });
    expect(await judged(gtk)).toEqual({ missing: gtk });
  });

  test("one that is installed, or cannot be looked up, does not", async () => {
    expect((await judged(zork, {}, {}, { installed: ["zork"] }))?.refused).toBe(
      "Its output says that `zork` is missing, but it is installed here.",
    );
    // All of them have to be missing.
    expect(
      (await judged([...zork, ...gtk], {}, {}, { installed: ["libzork-3.so.0"] }))?.refused,
    ).toContain("`libzork-3.so.0` is missing, but it is installed here");
    expect((await judged(zork, {}, {}, { unknown: true }))?.refused).toContain("not be checked");
  });

  test.each<[string, Record<string, string | null>, Record<string, string>]>([
    ["calls it", { "run.sh": "zork --all\n" }, {}],
    ["no longer provides it under another name", { "bun.lock": "{}" }, { "bun.lock": '{"z":1}' }],
    ["edits a manifest without a lock file", { "package.json": "{}" }, {}],
    ["edits where programs are looked for", { "run.sh": "export PATH=/opt/x\n" }, {}],
    ["removes the project's own program", { "bin/zork": null }, { "bin/zork": "#!/bin/sh\n" }],
    ["edits the tools of the environment", { ".tool-versions": "node 22\n" }, {}],
    [
      "drops a tool in mise.toml",
      { "mise.toml": "[tasks.a]\nrun = 1\n" },
      { "mise.toml": '[tools]\n"ubi:a/z" = "1"\n[tasks.a]\nrun = 1\n' },
    ],
  ])("a change that %s may be why", async (_, files, before) => {
    expect(await judged(zork, files, before)).toEqual({ missing: zork, refused: CHANGE });
  });

  test.each<[string, Record<string, string>, Record<string, string>]>([
    ["names the package that holds it", { "setup.sh": "apt-get install zork3\n" }, {}],
    [
      "breaks the build of the project's own library",
      { "a.c": "x" },
      { "CMakeLists.txt": "add_library(zork-3 SHARED a.c)\n" },
    ],
    [
      "breaks a library a sub-folder builds",
      { "a.c": "x" },
      { "native/Cargo.toml": '[lib]\nname = "zork_3"\n' },
    ],
  ])("a change that %s may be why a library is not found", async (_, files, before) => {
    expect((await judged(gtk, files, before))?.refused).toContain("the change may be why");
  });

  test("a library a build file only links is still the machine's", async () => {
    const links = { "CMakeLists.txt": "target_link_libraries(app zork-3)\n" };
    expect(await judged(gtk, { "a.c": "x" }, links)).toEqual({ missing: gtk });
  });

  test("an unknown start of the change, and names nobody can trust, prove nothing", async () => {
    expect((await judged(zork, {}, {}, { base: false }))?.refused).toBe(CHANGE);
    expect(await judged(undefined)).toBeUndefined();
    expect(await judged([{ kind: "program", name: "a; rm" }])).toBeUndefined();
  });
});

test("a program only this process finds is missing for a command", () => {
  const spawnSync = () => ({ status: 0, stdout: "\n@@/usr/bin:/bin" });
  const req = (id: string) => (id === "node:child_process" ? { spawnSync } : require(id));
  const saved = process.env.PATH;
  try {
    // A file of this folder stands for a program that only the backend's PATH holds.
    process.env.PATH = import.meta.dir;
    const name = path.basename(import.meta.path);
    expect(createPresenceCheck("/work", req)("program", name)).toBe("installed");
    expect(createPresenceCheck("/work", req, true)("program", name)).toBe("missing");
    expect(createPresenceCheck("/work", req, true)("program", "sh")).toBe("installed");
  } finally {
    process.env.PATH = saved;
  }
});

/** What the real reader answers for the first command of a finished run. */
async function read(root: string, run: ReviewValidationRun, resultId: string, mergeBase: string) {
  const contents = JSON.stringify({
    id: run.id,
    validation: run.results.map((result) => ({
      command: result.id,
      stdoutPath: result.stdoutPath,
      stderrPath: result.stderrPath,
    })),
    failureTriage: { mergeBase, commands: [] },
  });
  const sha256 = createHash("sha256").update(contents).digest("hex");
  const file = `review-package-${sha256}.json`;
  const target = path.join(root, ".orkestrator/review-artifacts", run.id, file);
  await writeFile(target, contents, { mode: 0o600 });
  const input = {
    reference: { sha256, bytes: Buffer.byteLength(contents) },
    maxPackageBytes: 1 << 24,
    root,
    runId: run.id,
    resultId,
    maxBytes: 1 << 24,
    maxVerdicts: 100,
    lookFor: [],
  };
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    REVIEW_VALIDATION_TESTS_READER,
    Buffer.from(JSON.stringify(input)).toString("base64"),
  ]);
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const report: unknown = JSON.parse(child.stdout.toString());
  expect(isReviewValidationTestReport(report)).toBe(true);
  return (report as ReviewValidationTestReport).stoppedBy;
}

test("a real run and reader tell a machine without it from a failure", async () => {
  const lib = "libzork-is-not-here.so.0";
  const say = (text: string) => `echo '${text}' >&2; exit 1`;
  const { root, run, git } = await fixture([
    command("program", say('Suite needs it: Executable not found in $PATH: "zork-is-not-here"')),
    command("present", say('Suite needs it: Executable not found in $PATH: "sh"')),
    command("shell", "zork-is-not-here --version"),
    command(
      "beside",
      `echo '(fail) adds'; sleep 0.2; ${say("sh: 1: zork-is-not-here: not found")}`,
    ),
    command(
      "library",
      say(
        `./app: error while loading shared libraries: ${lib}: cannot open shared object file: No such file or directory`,
      ),
    ),
    command("caught", "zork-is-not-here; true"),
  ]);
  const done = await completed(root, run);
  const byId = Object.fromEntries(done.results.map((result) => [result.id, result]));
  expect(byId.program).toMatchObject({ status: "failed", exitCode: 1, limitation: null });
  expect(byId.beside!.stoppedBy).toBeUndefined();
  expect(byId.caught!.stoppedBy).toBeUndefined();
  const head = git("rev-parse", "HEAD");
  const found = (id: string) => read(root, done, id, head);
  const missing = [{ kind: "program" as const, name: "zork-is-not-here" }];
  expect(await found("program")).toEqual({ missing });
  expect(await found("shell")).toEqual({ missing });
  expect((await found("present"))?.refused).toContain("`sh` is missing, but it is installed here");
  expect(await found("beside")).toBeUndefined();
  // Only Linux lists its libraries.
  const library = await found("library");
  if (process.platform === "linux") {
    expect(library).toEqual({ missing: [{ kind: "library", name: lib }] });
  } else expect(library?.refused).toContain("could not be checked");
});
