import { describe, expect, test } from "bun:test";
import { createOutputReader } from "./command-output.js";
import {
  createDockerUnavailableScanner,
  DOCKER_UNAVAILABLE_LIMITATION,
} from "./docker-unavailable.js";
import { lackingOnMachine } from "./missing-tool.js";

/**
 * What Docker's own programs printed on a real machine, with `DOCKER_HOST` set
 * to a socket nobody may open, a socket nobody listens on, and no socket. Only
 * the paths and generated names are replaced.
 */
const SOCKET = "unix:///var/run/docker.sock";
const DENIED = `permission denied while trying to connect to the docker API at ${SOCKET}`;
const STOPPED = `Cannot connect to the Docker daemon at ${SOCKET}. Is the docker daemon running?`;
const NO_SOCKET = `failed to connect to the docker API at ${SOCKET}; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory`;
const DENIED_28 = `permission denied while trying to connect to the Docker daemon socket at ${SOCKET}: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.51/containers/json": dial unix /var/run/docker.sock: connect: permission denied`;
const DENIED_RUN = `permission denied while trying to connect to the Docker daemon socket at ${SOCKET}: Head "http://%2Fvar%2Frun%2Fdocker.sock/_ping": dial unix /var/run/docker.sock: connect: permission denied`;

const PERMISSION =
  "Docker cannot be used on this machine: this user has no permission to connect to it.";
const SERVICE =
  "Docker cannot be used on this machine: its service is not running or cannot be reached.";
const MISSING = "Docker cannot be used on this machine: its socket does not exist.";

/** Reads whole chunks, each from standard error unless it says otherwise. */
function read(...chunks: Array<string | { stdout: string }>): string | null {
  const scanner = createDockerUnavailableScanner(createOutputReader);
  for (const chunk of chunks) {
    const [stream, text] = typeof chunk === "string" ? [1, chunk] : [0, chunk.stdout];
    scanner.push(stream, new TextEncoder().encode(text));
  }
  return scanner.finish();
}

describe("Docker's own messages", () => {
  test.each([
    ["docker ps 29.9", DENIED, PERMISSION],
    ["docker build 29.9", `ERROR: ${DENIED}`, PERMISSION],
    ["docker ps 28.5", DENIED_28, PERMISSION],
    ["docker ps 20.10", `Got ${DENIED_28}`, PERMISSION],
    ["docker run 27.5", `docker: ${DENIED_RUN}.\nSee 'docker run --help'.`, PERMISSION],
    [
      "docker run 28.5",
      `docker: ${DENIED_RUN}\n\nRun 'docker run --help' for more information`,
      PERMISSION,
    ],
    ["docker compose 2.29", DENIED_RUN, PERMISSION],
    [
      "docker compose up 2.40",
      `unable to get image 'postgres:16': permission denied while trying to connect to the Docker daemon socket at ${SOCKET}: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.51/images/postgres:16/json": dial unix /var/run/docker.sock: connect: permission denied`,
      PERMISSION,
    ],
    ["docker compose up 2.40", `unable to get image 'postgres:16': ${STOPPED}`, SERVICE],
    ["docker ps 29.9", STOPPED, SERVICE],
    ["docker build 29.9", `ERROR: ${STOPPED}`, SERVICE],
    ["docker run 24.0", `docker: ${STOPPED}.\nSee 'docker run --help'.`, SERVICE],
    ["docker info 27.5", `Server:\nERROR: ${STOPPED}\nerrors pretty printing info`, SERVICE],
    ["docker pull 29.9", `Using default tag: latest\n${STOPPED}`, SERVICE],
    [
      "a remote host",
      "Cannot connect to the Docker daemon at tcp://127.0.0.1:9. Is the docker daemon running?",
      SERVICE,
    ],
    ["docker ps 29.9", NO_SOCKET, MISSING],
    ["docker build 29.9", `ERROR: ${NO_SOCKET}`, MISSING],
    ["docker image inspect 29.9", `[]\n${NO_SOCKET}`, MISSING],
  ])("%s: %s", (_, output, expected) => {
    expect(read(`${output}\n`)).toBe(expected);
    expect(expected).toMatch(DOCKER_UNAVAILABLE_LIMITATION);
    expect(lackingOnMachine(`${expected}. Another note`)).toBe(expected);
  });

  test("a message cut into chunks, coloured and without a last line break is read whole", () => {
    expect(
      read("\u001b[31mERR", `OR: ${DENIED.slice(0, 30)}`, `${DENIED.slice(30)}\u001b[0m`),
    ).toBe(PERMISSION);
  });

  test("text that waits for its line break does not follow what came after it", () => {
    expect(read({ stdout: "Checking Docker... " }, `${DENIED}\n`)).toBe(PERMISSION);
    expect(read({ stdout: "Checking Docker... " }, DENIED)).toBe(PERMISSION);
    // The line break alone comes last.
    expect(read({ stdout: "Checking Docker... " }, `${DENIED}\n`, { stdout: "\n" })).toBe(
      PERMISSION,
    );
    expect(read({ stdout: "building..." }, `${DENIED}\nmake: *** [images] Error 1\n`)).toBe(
      PERMISSION,
    );
  });

  test("a message that waits for its line break is not the last word either", () => {
    expect(read(DENIED, { stdout: "The totals are wrong" })).toBeNull();
    expect(read(DENIED, { stdout: "The totals are wrong\n" })).toBeNull();
    expect(read(DENIED, { stdout: "The totals are wrong\n" }, "\n")).toBeNull();
    // What waited still names its failure.
    expect(read({ stdout: "(fail) images > lists them" }, `${DENIED}\n`)).toBeNull();
  });
});

describe("task runners around it", () => {
  test.each([
    ["mise", `[t] $ docker ps\n${DENIED}\n[t] ERROR task failed\n`],
    [
      "mise with a task it depends on",
      `[a] $ true\n[t] $ docker ps\n${DENIED}\nFinished in 925.3ms\n[t] ERROR task failed\n`,
    ],
    ["make", `${DENIED}\nmake: *** [t] Error 1\n`],
    [
      "npm in a workspace",
      `\n> p@1.0.0 t\n> docker ps\n\n${DENIED}\nnpm error Lifecycle script \`test\` failed with error:\nnpm error code 1\nnpm error command failed\nnpm error command sh -c docker ps\n`,
    ],
    [
      "Yarn",
      `$ docker ps\n${DENIED}\nerror Command failed with exit code 1.\ninfo Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command.\n`,
    ],
    [
      "pnpm",
      `${DENIED}\n ELIFECYCLE  Command failed with exit code 1.\n WARN   Local package.json exists, but node_modules missing, did you mean to install?\n`,
    ],
    [
      "npm 6",
      `${DENIED}\nnpm ERR! code ELIFECYCLE\nnpm ERR! errno 1\nnpm ERR! p@1.0.0 test: \`docker ps\`\nnpm ERR! Exit status 1\nnpm ERR!\nnpm ERR! Failed at the p@1.0.0 test script.\n`,
    ],
    [
      "npm with a notice",
      `${DENIED}\nnpm notice\nnpm notice New major version of npm available!\n`,
    ],
    [
      "make in another folder",
      `make: Entering directory '/app'\n${DENIED}\nmake: *** [t] Error 1\nmake: Leaving directory '/app'\n`,
    ],
    ["bun run", `$ docker ps\n${DENIED}\nerror: script "test" exited with code 1\n`],
    ["bun run --filter", `p t: ${DENIED}\np t: Exited with code 1\n`],
  ])("%s", (_, output) => {
    expect(read(output)).toBe(PERMISSION);
  });

  test.each([
    "Tests run: 4, Failures: 0, Errors: 0\n",
    "[INFO] Tests run: 4, Failures: 0, Errors: 0, Skipped: 0\n",
    "100% tests passed, 0 tests failed out of 4\n",
    "Passed!  - Failed:     0, Passed:     4, Skipped:     0, Total:     4\n",
    "12 examples, 0 failures\n",
  ])("a summary without failures before it: %s", (summary) => {
    expect(read(`${summary}${DENIED}\n`)).toBe(PERMISSION);
  });

  test.each([
    [DENIED, PERMISSION],
    [STOPPED, SERVICE],
    [NO_SOCKET, MISSING],
  ])("a build whose clean-up says more after it: %s", (message, expected) => {
    // `mise run test:agent:docker:isolated`, stopped at its image build.
    const task = "apps/desktop/scripts";
    const said = read(
      `[test:agent:docker:isolated] $ bun ${task}/test-agent-browser-isolated.ts --docker\n`,
      `[docker:build:dev] $ bun ${task}/dev-build-image.ts --profile qa-browser-1\nERROR: ${message}\n[docker:build:dev] ERROR task failed\n`,
      { stdout: "Cleaning isolated browser profile qa-browser-1\n" },
      `[dev:stop] $ bun ${task}/dev-stop.ts --profile qa-browser-1\n`,
      { stdout: "Profile qa-browser-1 is not running.\n" },
      `[dev:reset] $ bun ${task}/dev-reset.ts --profile qa-browser-1\nENOENT: no such file or directory, open '/profiles/qa-browser-1/.orkestrator-dev-profile'\n[dev:reset] ERROR task failed\n`,
      "Isolated profile cleanup failed for qa-browser-1; inspect dev:status before retrying\n[test:agent:docker:isolated] ERROR task failed\n",
    );
    expect(said).toBe(expected);
  });
});

describe("what stays the command's own failure", () => {
  test.each([
    ["Bun", "(fail) images > lists them [1.20ms]\n\n 3 pass\n 1 fail\n"],
    ["pytest", "FAILED tests/test_images.py::test_list\n1 failed, 3 passed in 0.12s\n"],
    ["go test", "--- FAIL: TestList (0.00s)\nFAIL\n"],
    ["TAP", "not ok 1 - lists images\n"],
    ["Jest", "Tests:       1 failed, 3 passed, 4 total\n"],
    ["Maven", "Tests run: 4, Failures: 1, Errors: 0\n"],
    ["Maven, as an error,", "Tests run: 4, Failures: 0, Errors: 1\n"],
    ["CTest", "75% tests passed, 1 tests failed out of 4\n"],
    [
      "a crash",
      "TypeError: totals is not a function\n    at check (/app/test.js:3:9)\n    at Object.<anonymous> (/app/test.js:9:1)\n",
    ],
    ["a stack alone", "    at check (/app/test.js:3:9)\n"],
    ["a syntax error", "SyntaxError: Unexpected token '}'\n"],
    ["a missing module", "Error: Cannot find module './x'\nRequire stack:\n- /app/test.js\n"],
    ["Bun's missing module", "error: Cannot find module './x' from '/app/test.ts'\n"],
    ["an uncaught Java error", 'Exception in thread "main" java.lang.IllegalStateException: no\n'],
    ["a segmentation fault", "Segmentation fault: 11\n"],
    ["tsc", "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\n"],
    ["an assertion", "AssertionError [ERR_ASSERTION]: 3 == 4\n"],
    ["a plain comparison", "expected 3 images but got 4\n"],
  ])("a failure %s names, before or after Docker's message", (_, failure) => {
    const docker = `${DENIED}\nmake: *** [images] Error 1\n`;
    expect(read(`${failure}${docker}`)).toBeNull();
    expect(read(`${docker}${failure}`)).toBeNull();
    // Far more output than the end the worker keeps, and on the other stream.
    expect(read({ stdout: failure }, "still working\n".repeat(2_000), docker)).toBeNull();
  });

  test("a program that printed the message and went on failed for something else", () => {
    expect(read(`${DENIED}\nThe totals are wrong\n`)).toBeNull();
    expect(read(`${DENIED}\nThe totals are wrong\nmake: *** [totals] Error 1\n`)).toBeNull();
    expect(read(`${DENIED}\n`, { stdout: "The totals are wrong\n" })).toBeNull();
  });

  test("a program that went on after a task runner's line failed for something else", () => {
    const survived = `${DENIED}\nmake: *** [images] Error 1\n`;
    expect(read(`${survived}The totals are wrong\n`)).toBeNull();
    expect(read(survived, { stdout: "The totals are wrong\n" })).toBeNull();
    expect(read(survived)).toBe(PERMISSION);
  });

  test.each([
    [
      "a lock file out of step",
      "npm error code EUSAGE\nnpm error\nnpm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\n",
    ],
    [
      "a missing script",
      'npm error Missing script: "check"\nnpm error\nnpm error To see a list of scripts, run:\nnpm error   npm run\n',
    ],
    ["a missing script in npm 6", "npm ERR! missing script: check\n"],
    [
      "a package that does not install",
      "npm error code 1\nnpm error path /app/node_modules/canvas\nnpm error command failed\nnpm error command sh -c node-gyp rebuild\n",
    ],
  ])("npm's own error after Docker's message: %s", (_, failure) => {
    expect(read(`${DENIED}\n${failure}`)).toBeNull();
    expect(read(`${DENIED}\nmake: *** [images] Error 1\n${failure}`)).toBeNull();
  });

  test("a message that is the value of a failed check is not a task's output", () => {
    expect(read(`Assertion failed: ${DENIED}\n`)).toBeNull();
    expect(read(`FAIL images: ${STOPPED}\n`)).toBeNull();
    expect(read(`Images failed: ${NO_SOCKET}\n`)).toBeNull();
    expect(read(`p t: ${DENIED}\n`)).toBe(PERMISSION);
  });

  test("a message quoted inside another line is not Docker's own", () => {
    expect(read(`shows "${DENIED}" to the reader\n`)).toBeNull();
  });

  test.each([
    [
      "an image that does not build",
      `#4 [1/1] COPY nothing-here /\n#4 ERROR: failed to calculate checksum of ref a::b: "/nothing-here": not found\n------\n > [1/1] COPY nothing-here /:\n------\nERROR: failed to build: failed to solve: failed to compute cache key: failed to calculate checksum of ref a::b: "/nothing-here": not found\n`,
    ],
    ["a missing container", "Error response from daemon: No such container: app\n"],
    [
      "a missing image",
      "docker: Error response from daemon: No such image: app:latest\n\nRun 'docker run --help' for more information\n",
    ],
    [
      "a build whose own step has no Docker",
      `#5 [2/2] RUN docker ps\n#5 0.214 ${STOPPED}\n#5 ERROR: process "/bin/sh -c docker ps" did not complete successfully: exit code: 1\n`,
    ],
    [
      "a container without Docker inside",
      `Unable to find image 'app:latest' locally\n${STOPPED}\n`,
    ],
    // No line of it reads as an error, unlike the failed builds above.
    ["a build that went through", "#5 [2/2] RUN true\n#5 DONE 0.2s\n"],
    ["the older builder", "Step 1/2 : FROM scratch\n"],
  ])("Docker answered: %s", (_, output) => {
    expect(read(output)).toBeNull();
    // Only Docker's answer keeps the message that follows from being the cause.
    expect(read(`${output}${DENIED}\n`)).toBeNull();
    expect(read(`${DENIED}\n`)).toBe(PERMISSION);
  });

  test("a permission problem of another file or service is none of Docker's", () => {
    expect(read("sh: 1: ./scripts/test.sh: Permission denied\n")).toBeNull();
    expect(read("connect: no such file or directory\n")).toBeNull();
    expect(read("")).toBeNull();
  });
});
