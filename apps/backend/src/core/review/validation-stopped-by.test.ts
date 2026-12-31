import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { newChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  isReviewValidationTestReport,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  checkTestList,
  createOutputReader,
  missingToolLimitation,
  shownToolName,
} from "../test-selection/index.js";
import { createPresenceCheck, namedAsMissing } from "./validation-missing-tools.js";
import {
  entry,
  handed,
  list,
  runAll,
  scanOf,
} from "../test-selection/test-selection-test-support.js";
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
const stoppedBy = (...chunks: Array<string | { stdout: string }>) => endedWith(1, ...chunks);
function endedWith(exitCode: number, ...chunks: Array<string | { stdout: string }>) {
  const scanner = createStoppedByScanner(createOutputReader, namedAsMissing, missingToolLimitation);
  for (const chunk of chunks) {
    const [stream, text] = typeof chunk === "string" ? [1, chunk] : [0, chunk.stdout];
    scanner.push(stream, new TextEncoder().encode(text));
  }
  return scanner.finish(exitCode)?.map((one) => `${one.kind} ${one.name}`) ?? null;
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
      "dyld[7]: Library not loaded: /opt/lib/libzork.dylib\n  Referenced from: <3F2A> /srv/app/bin/app\n  Reason: tried: '/opt/lib/libzork.dylib' (no such file), '/System/Volumes/Preboot/Cryptexes/OS/opt/lib/libzork.dylib' (no such file)\n/bin/bash: line 1:     7 Abort trap: 6           ./bin/app\n",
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
      'Exception in thread "main" java.io.IOException: Cannot run program "zork": error=2, No such file or directory\n\tat java.base/java.lang.ProcessBuilder.start(ProcessBuilder.java:1143)\n\tat Run.main(Run.java:5)\nCaused by: java.io.IOException: error=2, No such file or directory\n\tat java.base/java.lang.ProcessImpl.forkAndExec(Native Method)\n\t... 3 more\n',
      "program zork",
    ],
    ["Go", 'exec: "zork": executable file not found in $PATH\n', "program zork"],
    [
      "Python, without its test tool",
      "/usr/bin/python3: No module named pytest\n",
      "program pytest",
    ],
    [
      "make itself",
      "make: zork: No such file or directory\nmake: *** [t] Error 127\n",
      "program zork",
    ],
    ["macOS's old bash", "review-validation: zork: command not found\n", "program zork"],
  ])("%s", (_, output, expected) => {
    expect(stoppedBy(output)).toEqual([expected]);
    // A task runner that names its task before each line changes nothing.
    const inTask = output.replace(/^(?=.)/gm, "[t] ");
    if (!/^(?:make|review-validation): |^\[t\] /m.test(output)) {
      expect(stoppedBy(`${inTask}[t] ERROR task failed\n`)).toEqual([expected]);
    }
  });

  const PLAYWRIGHT = [
    "Error: browserType.launch: ",
    "╔══════════════════════════════════════════════════════╗",
    "║ Host system is missing dependencies to run browsers. ║",
    "║ Missing libraries:                                   ║",
    "║     libgtk-4.so.1                                    ║",
    "║     libgraphene-1.0.so.0                             ║",
    "╚══════════════════════════════════════════════════════╝",
  ].join("\n");

  test("the libraries in Playwright's box", () => {
    const libraries = ["library libgtk-4.so.1", "library libgraphene-1.0.so.0"];
    for (const rest of [
      "\n",
      "\nCall log: libother.so.1",
      "\nCall log:\n  - <launching> /opt/browser\n\n    at run (/app/run.js:3:9)\n",
    ]) {
      expect(stoppedBy(PLAYWRIGHT + rest)).toEqual(libraries);
    }
  });

  test("a browser that did not start for another reason crashed", () => {
    const [error = "", ...box] = PLAYWRIGHT.split("\n");
    const other = [error, box[0], "║ The profile is in use. ║", box.at(-1)].join("\n");
    for (const output of [
      `${error}\nTarget page has been closed\n${NO_DOCKER}`,
      `${error}\n`,
      `${other}\n${NO_DOCKER}`,
      // A box that is cut off names nothing for sure.
      `${error}\n${box.slice(0, 4).join("\n")}\n`,
    ]) {
      expect(stoppedBy(output)).toBeNull();
    }
  });

  test("a Java error with a cause of its own is another failure", () => {
    const named =
      'java.io.IOException: Cannot run program "zork": error=2, No such file or directory\n';
    expect(stoppedBy(`${named}Caused by: java.lang.IllegalStateException: no config\n`)).toBeNull();
    expect(
      stoppedBy(`Caused by: java.io.IOException: error=2, No such file or directory\n`),
    ).toBeNull();
  });

  const TRACEBACK = "Traceback (most recent call last):\n";
  const STARTS =
    '  File "/usr/lib/python3/subprocess.py", line 1955, in _execute_child\n    raise child_exception_type(errno_num, err_msg, err_filename)\n';
  const OPENS = "  File \"/app/run.py\", line 9, in <module>\n    open('settings.json')\n";
  const noFile = (name: string) =>
    `FileNotFoundError: [Errno 2] No such file or directory: '${name}'\n`;

  test("a data file Python does not find is no program, whatever it started before", () => {
    const started = TRACEBACK + STARTS + noFile("zork");
    const opened = TRACEBACK + OPENS + noFile("settings.json");
    expect(stoppedBy(started)).toEqual(["program zork"]);
    for (const output of [
      started + opened,
      `${started}\nDuring handling of the above exception, another exception occurred:\n\n${opened}`,
      TRACEBACK + STARTS + "subprocess.TimeoutExpired: slow\n" + opened,
      // The frame has to be the last one of this traceback, on this stream and in this task.
      TRACEBACK + STARTS + OPENS + noFile("settings.json"),
      `${TRACEBACK}${STARTS}[other] ${noFile("settings.json")}`,
    ]) {
      expect(stoppedBy(output)).toBeNull();
    }
    expect(stoppedBy({ stdout: TRACEBACK + STARTS }, noFile("settings.json"))).toBeNull();
  });

  describe("beside another program that a task runner reports as failed", () => {
    const missing = "sh: 1: zork: not found\n";
    const images = `${missing}make: *** [images] Error 127\n`;
    test.each([
      ["before it", `make: *** [check] Error 1\n${missing}make: *** [images] Error 1\n`],
      ["after it", `${missing}make: *** [images] Error 1\nmake: *** [check] Error 1\n`],
      ["after it, with output", `${images}checking\nmake: *** [check] Error 1\n`],
      [
        "in a folder",
        `make[1]: *** [check] Error 1\n${missing}make[1]: *** [images] Error 127\nmake: *** [all] Error 2\n`,
      ],
      ["of mise", `[check] ERROR task failed\n[images] ${missing}[images] ERROR task failed\n`],
      [
        "of mise, later",
        `[images] ${missing}[images] ERROR task failed\n[check] ERROR task failed\n`,
      ],
      ["of Bun", `web test: Exited with code 1\n${missing}api test: Exited with code 127\n`],
    ])("the failure is the command's own: %s", (_, output) => {
      expect(stoppedBy(output)).toBeNull();
      expect(endedWith(127, output)).toBeNull();
    });

    test("runners around one another report the same failure", () => {
      for (const output of [
        "make[2]: *** [images] Error 127\nmake[1]: *** [all] Error 2\nmake: *** [all] Error 2\n",
        'error: script "images" exited with code 127\nerror: script "test" exited with code 127\n',
        "npm error Lifecycle script `images` failed with error:\nnpm error code 127\nnpm error path /srv/app\nmake: *** [t] Error 127\n",
      ]) {
        expect(stoppedBy(missing + output)).toEqual(["program zork"]);
      }
    });

    test("each of them can lack a tool, and all have to be looked up", () => {
      const other = "sh: 1: quux: not found\nmake: *** [other] Error 127\n";
      expect(stoppedBy(images + other)).toEqual(["program zork", "program quux"]);
    });
  });

  test("the command's own exit code of 127 is the last word too", () => {
    const tried = "sh: 1: zork: not found\ncleaning up\n";
    expect(endedWith(1, tried)).toBeNull();
    expect(endedWith(127, tried)).toEqual(["program zork"]);
    expect(endedWith(127, "")).toBeNull();
    expect(
      endedWith(127, "TypeError: totals is not a function\nsh: 1: zork: not found\n"),
    ).toBeNull();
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

type Req = (id: string) => any;
type Names = Array<{ kind: "program" | "library"; name: string }>;
const zork: Names = [{ kind: "program", name: "zork" }];
const gtk: Names = [{ kind: "library", name: "libzork-3.so.0" }];

describe("whether the machine or the change explains it", () => {
  /** What the reader finds for a change that writes `files` over `before`. */
  async function judged(
    names: unknown,
    files: Record<string, string | null> = { "src/app.txt": "new" },
    before: Record<string, string> = {},
    { base = true, installed = [] as string[], unknown = false, req = require as Req } = {},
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
      req,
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
    ["adds a manifest", { "package.json": "{}" }, {}],
    [
      "drops a package of a manifest that the lock file does not cover",
      { "tools/package.json": '{"devDependencies":{}}' },
      { "yarn.lock": "", "tools/package.json": '{"devDependencies":{"quux":"1"}}' },
    ],
    [
      "no longer enters the project's environment",
      { "scripts/test.sh": "quux\n" },
      { "scripts/test.sh": ". .venv/bin/activate\nquux\n" },
    ],
    [
      "no longer reads the script that sets it up",
      { "scripts/test.sh": "quux\n" },
      { "scripts/test.sh": "source ./setup.sh\nquux\n" },
    ],
    ["drops an install", { "ci.sh": "quux\n" }, { "ci.sh": "pip install -r tools.in\nquux\n" }],
    [
      "removes the folder a program is built from",
      { "cmd/zork/main.go": null },
      { "cmd/zork/main.go": "package main\n" },
    ],
    [
      "removes a folder of its name anywhere",
      { "tools/zork/main.c": null },
      { "tools/zork/main.c": "int main;\n" },
    ],
    [
      "removes the file a program is built from",
      { "src/bin/zork.rs": null },
      { "src/bin/zork.rs": "fn main() {}\n" },
    ],
    [
      "no longer builds a program of the project",
      { "build.sh": "true\n" },
      { "build.sh": "cmake --build build\n", "CMakeLists.txt": "add_executable(zork a.c)\n" },
    ],
    [
      "breaks a program Cargo builds",
      { "a.rs": "x" },
      { "native/Cargo.toml": '[[bin]]\nname = "zork"\npath = "a.rs"\n' },
    ],
    [
      "breaks an entry point of a Python project",
      { "a.py": "x" },
      { "pyproject.toml": '[project.scripts]\nzork = "app.cli:main"\n' },
    ],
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

  test("a manifest whose scripts change, a task and prose of its name leave it the machine's", async () => {
    expect(
      await judged(
        zork,
        {
          "package.json": '{"scripts":{"lint":"b"},"dependencies":{"quux":"1"}}',
          "docs/zork.md": "Run `source ./setup.sh` first.\n",
          "src/app.ts": "const from = { a: source ?? 1 };\n",
        },
        {
          "package.json": '{"scripts":{"lint":"a"},"dependencies":{"quux":"1"}}',
          Makefile: "zork: image\n\tzork build .\n",
        },
      ),
    ).toEqual({ missing: zork });
  });

  test("a search that takes too long ends with doubt, within its time", async () => {
    const names: Names = Array.from({ length: 8 }, (_, index) => ({
      kind: "library",
      name: `libzork${index}.so.1`,
    }));
    const real = require("node:child_process");
    const now = Date.now();
    let spent = 0;
    let searches = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now + spent);
    const spawnSync = (file: string, args: string[], options: { timeout: number }) => {
      if (!args.includes("grep")) return real.spawnSync(file, args, options);
      searches += 1;
      // Nothing matches, but each search takes four seconds.
      spent += Math.min(4_000, options.timeout);
      return { status: options.timeout < 4_000 ? null : 1, stdout: "" };
    };
    try {
      const req: Req = (id) => (id === "node:child_process" ? { spawnSync } : require(id));
      expect((await judged(names, undefined, undefined, { req }))?.refused).toContain(
        "the change may be why",
      );
    } finally {
      clock.mockRestore();
    }
    expect(searches).toBe(3);
    expect(spent).toBeLessThanOrEqual(10_000);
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

test.each([
  ["times out", { status: null, error: new Error("ETIMEDOUT"), stdout: "" }],
  ["fails", { status: 1, stdout: "\n@@/usr/bin:/bin" }],
  ["names no folder", { status: 0, stdout: "\n@@" }],
])("a login shell that %s leaves a program that is not found unknown", (_, login) => {
  const req = (id: string) =>
    id === "node:child_process" ? { spawnSync: () => login } : require(id);
  for (const asCommand of [true, false]) {
    const look = createPresenceCheck("/work", req, asCommand);
    expect(look("program", "zork-is-not-a-program")).toBe("unknown");
    expect(look("program", "sh")).toBe("installed");
  }
});

test("a program in a tool folder of the project is installed", async () => {
  const { root, git } = await fixture();
  const programs = {
    ".venv/bin/zork-a": "",
    "vendor/bin/zork-b": "",
    "web/node_modules/.bin/zork-c": "",
    "api/.venv/bin/zork-d": "",
    // Nothing says that this folder is a package.
    "other/.venv/bin/zork-e": "",
  };
  const manifests = { "web/package.json": "{}", "api/pyproject.toml": "" };
  for (const [file, text] of Object.entries({ ...programs, ...manifests })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  git("add", ...Object.keys(manifests));
  const look = createPresenceCheck(root, require, true);
  expect(["a", "b", "c", "d", "e"].map((one) => look("program", `zork-${one}`))).toEqual([
    "installed",
    "installed",
    "installed",
    "installed",
    "missing",
  ]);
});

/** What the real reader answers for one command of a finished run. */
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
  return report as ReviewValidationTestReport;
}

/** The entry of a command, settled from a real run and what the reader says of it. */
function settled(run: ReviewValidationRun, resultId: string, report: ReviewValidationTestReport) {
  const result = run.results.find((one) => one.id === resultId)!;
  const scan = scanOf();
  const { state } = checkTestList({
    state: handed(
      list([], {
        tests: [{ kind: "command", target: "make image-tests", reason: "Covers it." }],
        checks: [],
      }),
      "build",
      newChangeTestState("required"),
    ),
    scan,
  });
  const { status, exitCode, limitation } = result;
  runAll(
    state,
    scan,
    () => ({ status, exitCode, limitation }),
    () => report,
  );
  return entry(state, "make image-tests");
}

test("a real run and reader tell a machine without it from a failure", async () => {
  const lib = "libzork-is-not-here.so.0";
  const say = (text: string, code = 1) => `echo '${text}' >&2; exit ${code}`;
  const loader = `./app: error while loading shared libraries: ${lib}: cannot open shared object file: No such file or directory`;
  const { root, run, git } = await fixture([
    command("program", say('Suite needs it: Executable not found in $PATH: "zork-is-not-here"')),
    command("present", say('Suite needs it: Executable not found in $PATH: "sh"')),
    command("shell", "zork-is-not-here --version"),
    command(
      "beside",
      `echo '(fail) adds'; sleep 0.2; ${say("sh: 1: zork-is-not-here: not found")}`,
    ),
    command("library", say(loader)),
    // As the loader ends a program that was started directly.
    command("loader", say(loader, 127)),
    command("silent", "exit 127"),
    command("crashed", "echo 'TypeError: x is not a function' >&2; sleep 0.2; zork-is-not-here"),
    command("caught", "zork-is-not-here; true"),
  ]);
  const done = await completed(root, run);
  const byId = Object.fromEntries(done.results.map((result) => [result.id, result]));
  expect(byId.program).toMatchObject({ status: "failed", exitCode: 1, limitation: null });
  expect(byId.beside!.stoppedBy).toBeUndefined();
  expect(byId.caught!.stoppedBy).toBeUndefined();
  const head = git("rev-parse", "HEAD");
  const reportOf = (id: string) => read(root, done, id, head);
  const found = async (id: string) => (await reportOf(id)).stoppedBy;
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

  // Up to the entry: the verified name has to survive the worker's general words.
  expect(byId.loader).toMatchObject({
    exitCode: 127,
    limitation: "A tool this command needs is missing on this machine.",
  });
  const stopped = settled(done, "loader", await reportOf("loader"));
  if (process.platform === "linux") {
    expect(stopped.machineProblem).toBe(`The library \`${lib}\` is missing on this machine.`);
  } else expect(stopped.status).toBe("failed");
  for (const id of ["silent", "crashed"]) {
    expect(byId[id]).toMatchObject({ exitCode: 127 });
    expect(byId[id]!.stoppedBy).toBeUndefined();
    const item = settled(done, id, await reportOf(id));
    expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(item.machineProblem).toBeUndefined();
  }
});
