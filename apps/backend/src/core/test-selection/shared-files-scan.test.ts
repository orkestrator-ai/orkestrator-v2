/** What a changed manifest, lock file, script or test setup of a JavaScript project reaches. */
import { afterAll, describe, expect, test } from "bun:test";
import { commit, found, git, removeRepositories, repositoryOf, scan } from "./scan-test-support.js";

afterAll(removeRepositories);

const manifest = (fields: object = {}): string => JSON.stringify({ name: "app", ...fields });
const PLAIN = 'test("plain", () => {});\n';
const USES_PACKAGE = 'import { shape } from "shape-kit";\ntest("shape", () => shape);\n';

describe("a changed package.json", () => {
  test("puts earlier results aside for the tests of its changed scripts and entry points", () => {
    const before = { scripts: { "build:app": "one" }, exports: { "./core": "./src/core.ts" } };
    const { root } = repositoryOf({
      "package.json": manifest(before),
      "src/core.ts": "export const core = 1;\n",
      "src/core.test.ts": 'import { core } from "./core";\ntest("core", () => core);\n',
      "src/tasks.test.ts": 'test("tasks", () => run("build:app"));\n',
      "src/plain.test.ts": PLAIN,
    });
    const first = commit(root, { "notes.txt": "one\n" });
    const tests = ["src/core.test.ts", "src/tasks.test.ts", "src/plain.test.ts"];
    const affected = () => scan(root, { since: [{ headRef: first, tests }] }).since[0]!.affected;
    commit(root, { "package.json": manifest({ ...before, version: "2.0.0" }) });
    expect(affected()).toEqual([]);
    commit(root, {
      "package.json": manifest({
        scripts: { "build:app": "two" },
        exports: { "./main": "./src/core.ts" },
      }),
    });
    expect(affected()).toEqual([
      { file: "src/core.test.ts", via: "package.json", reason: "imports" },
      { file: "src/tasks.test.ts", via: "package.json", reason: "script" },
    ]);
  });

  test("a script with a plain name reaches the tests that run it, not those that say the word", () => {
    const { root } = repositoryOf({
      "package.json": manifest({ scripts: { build: "one" } }),
      "list.test.ts": 'test("a", () => start(["npm", "run", "build"]));\n',
      "text.test.ts": 'test("b", () => start("npm run build"));\n',
      "word.test.ts": 'test("c", () => run("build the tree"));\n',
      "other.test.ts": 'test("d", () => start("npm run build:web"));\n',
    });
    commit(root, { "package.json": manifest({ scripts: { build: "two" } }) });
    expect(found(scan(root))).toEqual([
      "list.test.ts: script package.json",
      "text.test.ts: script package.json",
    ]);
  });

  test("that is new or gone concerns the tests in its folder", () => {
    const own = { "tools/package.json": manifest({ dependencies: { "shape-kit": "^3" } }) };
    const files = { "package.json": manifest(), "a.test.ts": PLAIN, "tools/a.test.ts": PLAIN };
    const added = repositoryOf(files).root;
    commit(added, own);
    const removed = repositoryOf({ ...files, ...own }).root;
    git(removed, "rm", "-q", "tools/package.json");
    commit(removed, {});
    for (const root of [added, removed]) {
      expect(found(scan(root))).toEqual(["tools/a.test.ts: dependency tools/package.json"]);
    }
  });

  test("concerns no Python test in the same folder", () => {
    const { root } = repositoryOf({
      "app/package.json": manifest({ dependencies: { "shape-kit": "^3" } }),
      "app/pyproject.toml": '[project]\nname = "app"\nversion = "1"\n',
      "app/a.test.ts": USES_PACKAGE,
      "app/tests/test_a.py": "def test_a():\n    pass\n",
    });
    commit(root, { "app/package.json": manifest({ dependencies: { "shape-kit": "^4" } }) });
    expect(found(scan(root))).toEqual(["app/a.test.ts: dependency app/package.json"]);
  });
});

describe("a changed lock file", () => {
  test.each([
    ["yarn.lock", (at: string) => `shape-kit@^3.0.0:\n  version "${at}"\n  integrity sha512-a\n`],
    [
      "yarn.lock",
      (at: string) =>
        `__metadata:\n  version: 8\n\n"shape-kit@npm:^3.0.0":\n  version: ${at}\n  linkType: hard\n`,
    ],
    [
      "package-lock.json",
      (at: string) => JSON.stringify({ packages: { "node_modules/shape-kit": { version: at } } }),
    ],
    [
      "pnpm-lock.yaml",
      (at: string) => `packages:\n\n  /shape-kit/${at}:\n    resolution: {integrity: sha512-a}\n`,
    ],
  ])("%s names the package that moved", (file, lock) => {
    const { root } = repositoryOf({
      "package.json": manifest({ dependencies: { "shape-kit": "^3.0.0" } }),
      [file]: lock("3.1.0"),
      "a.test.ts": USES_PACKAGE,
    });
    commit(root, { [file]: lock("3.2.0") });
    const result = scan(root);
    expect(found(result)).toEqual([`a.test.ts: dependency ${file}`]);
    expect(result.unread).toBeUndefined();
  });

  test("that cannot be read is named as not covered", () => {
    const { root } = repositoryOf({
      "package.json": manifest({ dependencies: { "shape-kit": "^3" } }),
      "pnpm-lock.yaml": "shape-kit ~> 3.1\n",
      "a.test.ts": USES_PACKAGE,
    });
    commit(root, { "pnpm-lock.yaml": "shape-kit ~> 3.2\n" });
    expect(scan(root).unread!.join()).toContain(
      "pnpm-lock.yaml changed in a way Orkestrator could not read",
    );
  });
});

describe("changed test setup", () => {
  test("a module the preload imports is setup as well", () => {
    const { root } = repositoryOf({
      "bunfig.toml": '[test]\npreload = ["./tests/made-up-preload.ts"]\n',
      "tests/made-up-preload.ts": 'import "./made-up-clock";\n',
      "tests/made-up-clock.ts": "export const clock = 1;\n",
      "a/package.json": manifest({ name: "a" }),
      "a/a.test.ts": PLAIN,
      "b/package.json": manifest({ name: "b" }),
      "b/b.test.ts": PLAIN,
    });
    commit(root, { "tests/made-up-clock.ts": "export const clock = 2;\n" });
    const result = scan(root);
    expect(result.setup).toEqual([{ file: "tests/made-up-clock.ts", packages: 2, tests: 2 }]);
    expect(found(result)).toEqual([
      "a/a.test.ts: setup tests/made-up-clock.ts",
      "b/b.test.ts: setup tests/made-up-clock.ts",
    ]);
  });

  const browserProject = (rules: object) =>
    repositoryOf({
      ".orkestrator-change-tests.json": JSON.stringify(rules),
      "app/package.json": manifest(),
      "app/a.test.ts": PLAIN,
      "made-up-browser/package.json": manifest({ name: "made-up-browser" }),
      "made-up-browser/playwright.config.ts": "export default {};\n",
      "made-up-browser/a.spec.ts":
        'import { test } from "@playwright/test";\ntest("a", () => {});\n',
    });

  test("a browser runner's settings are checked by a browser spec", () => {
    const { root } = browserProject({});
    commit(root, { "made-up-browser/playwright.config.ts": "export default { retries: 1 };\n" });
    const result = scan(root);
    expect(found(result)).toEqual([
      "made-up-browser/a.spec.ts: setup made-up-browser/playwright.config.ts",
    ]);
    expect(result.unread).toBeUndefined();
  });

  test("a package whose specs cannot run here is named as not covered", () => {
    const { root } = browserProject({
      runners: [{ files: ["made-up-browser/**"], command: null }],
    });
    commit(root, { "made-up-browser/playwright.config.ts": "export default { retries: 1 };\n" });
    expect(scan(root)).toMatchObject({
      direct: [],
      unread: [
        "No test of made-up-browser can run here to stand for it, so nothing there checks the change to made-up-browser/playwright.config.ts.",
      ],
    });
  });
});

describe("how a test uses a changed file", () => {
  test("both ways are kept when it imports the file and names its path", () => {
    const { root } = repositoryOf({
      "lib/a.ts": "export const a = 1;\n",
      "lib/a.test.ts": 'import { a } from "./a";\nconst file = "lib/a.ts";\nuse(a, file);\n',
    });
    commit(root, { "lib/a.ts": "export const a = 2;\n" });
    const reasons = scan(root).direct[0]!.uses!.map(({ reason }) => reason);
    expect(reasons.sort()).toEqual(["imports", "names-path"]);
  });

  test("a listing call given a folder's name searches it; one in another folder does not", () => {
    const { root } = repositoryOf({
      "lib/a.ts": "export const a = 1;\n",
      "tests/named.test.ts":
        'import { readdirSync } from "node:fs";\ntest("a", () => readdirSync("lib"));\n',
      "tests/pattern.test.ts":
        'import { Glob } from "bun";\ntest("b", () => [...new Glob("lib/**/*.ts").scanSync()]);\n',
      "tests/made.test.ts":
        'import { Glob } from "bun";\ntest("c", () => [...new Glob("lib/**/*.ts").scanSync(made())]);\n',
    });
    commit(root, { "lib/a.ts": "export const a = 2;\n" });
    expect(found(scan(root))).toEqual([
      "tests/named.test.ts: searches lib/a.ts",
      "tests/pattern.test.ts: searches lib/a.ts",
    ]);
  });
});
