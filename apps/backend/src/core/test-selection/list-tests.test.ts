/** The script that lists tests inside an environment, and what it says is installed there. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readEnvironmentState } from "./environment-state.js";
import { isEnvironmentTestLists, LIST_TESTS_SCRIPT } from "./list-tests.js";
import { commit, git, removeRepositories, repositoryOf } from "./scan-test-support.js";

afterEach(removeRepositories);

const MARKER = "installed-marker";
const stateOf = (root: string) => readEnvironmentState(root, require, MARKER);
const write = (root: string, file: string, contents: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), contents);
};

describe("listing", () => {
  const run = (root: string, commands: Array<{ command: string; cwd: string }>, limits = {}) => {
    const input = {
      root,
      commands,
      installedFile: MARKER,
      timeoutMs: 20_000,
      totalTimeoutMs: 20_000,
      maxBytes: 1_000,
      ...limits,
    };
    const ran = Bun.spawnSync([
      process.execPath,
      "-e",
      LIST_TESTS_SCRIPT,
      Buffer.from(JSON.stringify(input)).toString("base64"),
    ]);
    expect(ran.stderr.toString()).toBe("");
    const lists: unknown = JSON.parse(ran.stdout.toString());
    if (!isEnvironmentTestLists(lists)) throw new Error("It is not valid");
    return lists;
  };

  test("answers what each command printed or wrote, from its own folder", () => {
    const { root } = repositoryOf({ "pkg/a.txt": "here\n" });
    const found = run(root, [
      { command: "cat a.txt; echo aside >&2; exit 3", cwd: "pkg" },
      { command: 'echo listed > "$ORKESTRATOR_TEST_LIST_FILE"', cwd: "." },
      { command: "echo outside", cwd: "../.." },
    ]);
    expect(found.lists).toEqual([
      { exitCode: 3, stdout: "here\n", file: null },
      { exitCode: 0, stdout: "", file: "listed\n" },
      null,
    ]);
    expect(found.environment).toBe(stateOf(root)!);
    expect(run(root, []).environment).toBe(stateOf(root)!);
  });

  test("gives up on one that hangs or prints too much, and ends what it started", () => {
    const { root } = repositoryOf({ "a.txt": "" });
    const found = run(
      root,
      [
        { command: "sleep 60 & echo $! > child; wait", cwd: "." },
        { command: "head -c 5000 /dev/zero", cwd: "." },
        { command: "echo next", cwd: "." },
      ],
      { timeoutMs: 1_000 },
    );
    expect(found.lists).toEqual([null, null, { exitCode: 0, stdout: "next\n", file: null }]);
    const child = Number(readFileSync(path.join(root, "child"), "utf8"));
    const alive = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child)]).stdout.toString();
    expect(alive.trim().replace(/^Z.*/, "")).toBe("");
  });
});

describe("what is installed and set up", () => {
  const project = () =>
    repositoryOf({
      ".gitignore": "node_modules\n.env\n.venv\nbunfig.toml\n",
      "package.json": "{}",
      "app/package.json": "{}",
      "src/a.ts": "one\n",
    }).root;

  test.each<[string, (root: string) => void]>([
    ["an edit that is not committed", (root) => write(root, "src/a.ts", "two\n")],
    ["a new file that is not committed", (root) => write(root, "tests/conftest.py", "")],
    ["new settings of a runner", (root) => write(root, "app/pytest.ini", "[pytest]\n")],
    ["settings of a runner that Git ignores", (root) => write(root, "bunfig.toml", "[test]\n")],
    ["a setting Git ignores", (root) => write(root, ".env", "A=1\n")],
    ["a new package", (root) => write(root, "node_modules/left/package.json", "{}")],
    ["a package of a part", (root) => write(root, "app/node_modules/@a/b/package.json", "{}")],
    [
      "a Python package",
      (root) => write(root, ".venv/lib/python3.13/site-packages/left-1.dist-info/METADATA", ""),
    ],
    ["an install of the branch's packages", (root) => write(root, `.git/${MARKER}`, "abc\n")],
  ])("changes with %s", (_, change) => {
    const root = project();
    const before = stateOf(root);
    expect(before).toBeString();
    change(root);
    expect(stateOf(root)).not.toBe(before!);
  });

  test("changes with another version of a package", () => {
    const root = project();
    write(root, "node_modules/left/package.json", '{"version":"1"}');
    const before = stateOf(root)!;
    write(root, "node_modules/left/package.json", '{"version":"1.1"}');
    expect(stateOf(root)).not.toBe(before);
  });

  test("stays the same through a run: artifacts, caches and a commit are no part of it", () => {
    const root = project();
    write(root, "node_modules/left/package.json", "{}");
    const before = stateOf(root)!;
    write(root, ".orkestrator/review-artifacts/run/out.txt", "x");
    write(root, "node_modules/.cache/x", "x");
    write(root, "src/__pycache__/a.cpython-313.pyc", "x");
    write(root, ".pytest_cache/v/cache/lastfailed", "{}");
    expect(stateOf(root)).toBe(before);
    commit(root, { "src/a.ts": "two\n" });
    expect(stateOf(root)).toBe(before);
  });

  test("changes with what a new file holds", () => {
    const root = project();
    write(root, "conftest.py", "one");
    const before = stateOf(root)!;
    write(root, "conftest.py", "two");
    expect(stateOf(root)).not.toBe(before);
  });

  test("says nothing for a new repository inside, whose files Git does not name", () => {
    const root = project();
    mkdirSync(path.join(root, "other"));
    git(path.join(root, "other"), "init", "-q");
    commit(path.join(root, "other"), { "a.txt": "x" });
    expect(stateOf(root)).toBeUndefined();
  });

  test("says nothing where Git does not answer", () => {
    const root = project();
    git(root, "update-ref", "-d", "HEAD");
    expect(stateOf(root)).toBeUndefined();
  });
});
