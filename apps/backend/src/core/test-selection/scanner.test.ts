import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import { handOverTests, newChangeTestState } from "@orkestrator/protocol/change-tests";
import { checkTestList } from "./checker.js";
import { planTestRun } from "./planner.js";
import { CHANGE_TEST_SCAN_SCRIPT } from "./scanner.js";
import { commit, git, removeRepositories, repositoryOf, scan } from "./scan-test-support.js";
import { isChangeTestScan, scanPayload } from "./scan-service.js";
import { list } from "./test-selection-test-support.js";

afterAll(removeRepositories);

/** A small workspace on `main`, checked out on a branch without commits. */
function repository(): { root: string; base: string } {
  return repositoryOf({
    "package.json": JSON.stringify({ name: "root", workspaces: ["app"] }),
    "bun.lock": "{}",
    "app/package.json": JSON.stringify({ name: "app" }),
    "app/src/core.ts": "export const core = 1;\n",
    "app/src/feature.ts": 'import { core } from "./core";\nexport const feature = core;\n',
    "app/src/data.json": "{}\n",
    "app/src/core.test.ts": 'import { core } from "./core";\ntest("core", () => core);\n',
    "app/src/feature.test.ts":
      'import { feature } from "./feature";\ntest("feature", () => feature);\n',
    "app/src/other.test.ts": 'test("other", () => {});\n',
    "app/src/data.test.ts": 'const file = "app/src/data.json";\ntest("data", () => file);\n',
    "e2e/app.spec.ts": 'import { test } from "@playwright/test";\ntest("app", () => {});\n',
    "docs/guide.md": "# Guide\n",
  });
}

const notTests = (root: string, listed: string[]) =>
  scan(root, { listed })
    .files.filter((file) => file.notATest)
    .map((file) => file.file)
    .sort();

/** What runs of the files a step names, by the scan, the check of its list and the plan. */
function plannedFor(root: string, files: string[], testFilesCommand: string) {
  const found = scan(root, { listed: files });
  const { state, config } = checkTestList({
    state: handOverTests(
      newChangeTestState("required"),
      "build",
      list(files, { checks: [], testFilesCommand }),
    ),
    scan: found,
  });
  const planned = planTestRun({ state, scan: found, config, listDirectory: "lists" })!;
  return {
    commands: planned.plan.commands.map(({ command }) => command),
    leftOut: (state.leftOut ?? []).map(({ target }) => target),
  };
}

describe("a listed file that is not a test", () => {
  test("is told apart by what the project's runners take", () => {
    const { root } = repository();
    const tests = {
      // Playwright's own name for a test, and a test that comes from a fixture.
      "e2e/pay.e2e.ts": 'import { test } from "@playwright/test";\ntest("pays", () => {});\n',
      "e2e/node-check.ts": 'import test from "node:test";\ntest("runs", () => {});\n',
    };
    const others = {
      "e2e/fixture/sample-orders.ts": "export const orders = [{ id: 1, test: true }];\n",
      "e2e/fixture/build.ts":
        'import type { Page } from "@playwright/test";\nexport type P = Page;\n',
      "app/src/named-wrong.ts":
        'import { test } from "bun:test";\ntest("never found", () => {});\n',
      "app/src/core-helpers.ts": "export const helper = 1;\n",
    };
    commit(root, { ...tests, ...others });
    const usual = ["app/src/core.test.ts", "e2e/app.spec.ts"];
    expect(notTests(root, [...usual, ...Object.keys(tests), ...Object.keys(others)])).toEqual(
      Object.keys(others).sort(),
    );
    expect(notTests(root, ["app/src/data.json", "docs/guide.md"])).toEqual([
      "app/src/data.json",
      "docs/guide.md",
    ]);
  });

  test("counts as a test where the project's runner may take any name", () => {
    const { root } = repositoryOf({
      "package.json": JSON.stringify({ name: "root", devDependencies: { mocha: "1" } }),
      "test/checkout.js": 'describe("checkout", () => { it("pays", () => {}); });\n',
      "test/run-suite.js": 'require("./suite")("checkout");\n',
      "test/fixtures/orders.js": "module.exports = [];\n",
      "src/orders.js": "module.exports = {};\n",
      "checks/test_pay.py": "def test_pays():\n    pass\n",
      "checks/pay_checks.py": "class PayTest(TestCase):\n    pass\n",
      "checks/orders.py": "ORDERS = []\n",
    });
    expect(
      notTests(root, [
        "test/checkout.js",
        "test/run-suite.js",
        "test/fixtures/orders.js",
        "src/orders.js",
        "checks/test_pay.py",
        "checks/pay_checks.py",
        "checks/orders.py",
      ]),
    ).toEqual(["checks/orders.py", "src/orders.js", "test/fixtures/orders.js"]);
  });
});

describe("a test the project runs under a name of its own", () => {
  const PLAYWRIGHT = `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./browser",
  testMatch: [/.*\\.flow\\.ts$/, "**/*.journey.ts"],
  testIgnore: "**/drafts/**",
});
`;
  /** Each listed file, and how the scan describes it, without the other tests it found. */
  const describedAs = (root: string, listed: string[]) =>
    Object.fromEntries(
      scan(root, { listed })
        .files.filter(({ file }) => listed.includes(file))
        .map(({ file, runner, notATest, unsure }) => [
          file,
          `${runner}${notATest ? " none" : unsure ? " unsure" : ""}`,
        ]),
    );

  test("is known by its fixture or by the runner's settings, and reaches the plan", () => {
    const { root } = repository();
    commit(root, {
      "playwright.config.ts": PLAYWRIGHT,
      // Its `test` comes through two files of the project.
      "e2e/base.ts": 'export { test } from "./app-under-test";\n',
      "e2e/app-under-test.ts":
        'import { test as base } from "@playwright/test";\nexport const test = base.extend({});\n',
      "e2e/pay.e2e.ts": 'import { test } from "./base";\ntest("pays", () => {});\n',
      "browser/buy.flow.ts": 'import { flow } from "../e2e/base";\nflow("buys");\n',
      "browser/sell.journey.ts": 'test("sells", () => {});\n',
      "browser/drafts/later.journey.ts": 'test("later", () => {});\n',
      "app/src/notes.flow.ts": 'test("no browser here", () => {});\n',
    });
    expect(
      describedAs(root, [
        "e2e/pay.e2e.ts",
        "e2e/base.ts",
        "browser/buy.flow.ts",
        "browser/sell.journey.ts",
        "browser/drafts/later.journey.ts",
        "app/src/notes.flow.ts",
      ]),
    ).toEqual({
      "e2e/pay.e2e.ts": "browser",
      "e2e/base.ts": "other none",
      // It is one by its name, but its text does not show a test.
      "browser/buy.flow.ts": "browser unsure",
      "browser/sell.journey.ts": "browser",
      "browser/drafts/later.journey.ts": "other none",
      "app/src/notes.flow.ts": "other none",
    });
    const file = "e2e/pay.e2e.ts";
    const planned = plannedFor(root, [file, "app/src/core.test.ts"], "bun run tests {files}");
    expect(planned.leftOut).toEqual([]);
    expect(planned.commands.join()).toContain(file);
  });

  test("sample data with the name of a test never runs beside a real one", () => {
    const { root } = repository();
    commit(root, {
      "app/bunfig.toml": '[test]\npathIgnorePatterns = ["src/samples-*/**"]\n',
      "app/src/orders.spec.ts": "export const orders = [{ id: 1 }];\n",
      "app/src/samples-a/fixture.spec.ts":
        'import { core } from "../core";\nexport const fixture = { core };\n',
      // The settings leave this one out as well, but it does hold a test.
      "app/src/samples-a/kept.spec.ts": 'test("kept", () => {});\n',
      "app/src/contract.test.ts": 'import { contract } from "./core";\ncontract("bun");\n',
      "app/src/core.test.ts": 'import { core } from "./core";\ntest("core", () => [core]);\n',
    });
    const data = ["app/src/orders.spec.ts", "app/src/samples-a/fixture.spec.ts"];
    expect(
      describedAs(root, [
        ...data,
        "app/src/samples-a/kept.spec.ts",
        "app/src/contract.test.ts",
        "app/src/core.test.ts",
      ]),
    ).toEqual({
      "app/src/orders.spec.ts": "bun none",
      "app/src/samples-a/fixture.spec.ts": "bun none",
      "app/src/samples-a/kept.spec.ts": "bun unsure",
      "app/src/contract.test.ts": "bun unsure",
      "app/src/core.test.ts": "bun",
    });
    // The change adds them, which does not make tests of them either.
    expect(scan(root).direct.map(({ file }) => file)).not.toContain(data[0]);
    const { commands, leftOut } = plannedFor(
      root,
      [...data, "app/src/core.test.ts"],
      "bun run tests {files}",
    );
    expect(leftOut.sort()).toEqual(data);
    for (const file of data) expect(commands.join()).not.toContain(file);
    const real = commands.find((one) => one.includes("app/src/core.test.ts"))!;
    for (const file of ["app/src/samples-a/kept.spec.ts", "app/src/contract.test.ts"]) {
      expect(real).not.toContain(file);
    }
  });

  test("holds for Python as well", () => {
    const { root } = repositoryOf({
      "pyproject.toml": '[project]\nname = "pay"\n',
      "tests/test_pay.py": "def test_pays():\n    pass\n",
      "tests/test_orders.py": "ORDERS = []\n",
      "tests/fixtures/test_rows.py": "import datetime\n\nROWS = [datetime.date.today()]\n",
      "tests/test_shared.py": "from contract import *\n",
      "tests/test_checks.py": "class Checks(Base):\n    pass\n",
    });
    expect(
      describedAs(root, [
        "tests/test_pay.py",
        "tests/test_orders.py",
        "tests/fixtures/test_rows.py",
        "tests/test_shared.py",
        "tests/test_checks.py",
      ]),
    ).toEqual({
      "tests/test_pay.py": "python",
      "tests/test_orders.py": "python none",
      "tests/fixtures/test_rows.py": "python none",
      "tests/test_shared.py": "python unsure",
      "tests/test_checks.py": "python unsure",
    });
  });
});

describe("the scan for a change's tests", () => {
  test("finds the tests that use a changed file directly, apart from those one file away", () => {
    const { root } = repository();
    commit(root, { "app/src/core.ts": "export const core = 2;\n" });
    const found = scan(root);
    expect(found.direct).toMatchObject([
      { file: "app/src/core.test.ts", via: "app/src/core.ts", reason: "imports" },
    ]);
    expect(found.changedFiles).toEqual([{ path: "app/src/core.ts", deleted: false }]);
    expect(found).toMatchObject({
      testFileCount: 5,
      browserTestCount: 1,
      bunProject: true,
      globalChanges: [],
      untested: [],
      incomplete: false,
    });
    expect(found.nearby).toMatchObject([
      { file: "app/src/feature.test.ts", via: "app/src/core.ts", through: "app/src/feature.ts" },
    ]);
    expect(found.files).toEqual([
      { file: "app/src/core.test.ts", package: "app", runner: "bun" },
      { file: "app/src/feature.test.ts", package: "app", runner: "bun" },
    ]);
  });

  test("finds edited tests, tests that name a changed data file, and code no test uses", () => {
    const { root } = repository();
    commit(root, {
      "app/src/other.test.ts": 'test("other again", () => {});\n',
      "app/src/data.json": '{"a":1}\n',
      "app/src/lonely.ts": "export const lonely = 1;\n",
    });
    const found = scan(root);
    expect(found.direct.map(({ file, via, reason }) => ({ file, via, reason }))).toEqual([
      { file: "app/src/data.test.ts", via: "app/src/data.json", reason: "names-path" },
      { file: "app/src/other.test.ts", via: "app/src/other.test.ts", reason: "changed" },
    ]);
    expect(found.untested).toEqual(["app/src/lonely.ts"]);
  });

  test("names shared settings, missing files and the tests under a listed directory", () => {
    const { root } = repository();
    commit(root, { "package.json": JSON.stringify({ name: "root", type: "module" }) });
    const found = scan(root, { listed: ["app/src/gone.test.ts", "e2e/", "app/src/core.test.ts"] });
    expect(found.globalChanges).toEqual(["package.json"]);
    expect(found.missing).toEqual(["app/src/gone.test.ts"]);
    expect(found.directories).toEqual([{ path: "e2e/", files: ["e2e/app.spec.ts"] }]);
    expect(found.files).toContainEqual({
      file: "e2e/app.spec.ts",
      package: ".",
      runner: "browser",
    });
  });

  test("says which earlier results a later commit may have changed", () => {
    const { root, base } = repository();
    const first = commit(root, { "app/src/feature.ts": "export const feature = 2;\n" });
    commit(root, {
      "app/src/feature.ts": 'import { core } from "./core";\nexport const feature = core;\n',
      "app/src/core.ts": "export const core = 3;\n",
    });
    const tests = ["app/src/core.test.ts", "app/src/feature.test.ts", "app/src/other.test.ts"];
    const [since] = scan(root, { since: [{ headRef: first, tests }] }).since;
    expect(since).toMatchObject({ headRef: first, ancestor: true });
    expect(since!.affected.map((entry) => entry.file)).toEqual([
      "app/src/core.test.ts",
      "app/src/feature.test.ts",
    ]);

    git(root, "reset", "-q", "--hard", base);
    commit(root, { "app/src/core.ts": "export const core = 4;\n" });
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]).toMatchObject({
      ancestor: false,
    });
  });

  test("an indirect use affects a result; a later documentation commit does not", () => {
    const { root } = repository();
    const first = commit(root, { "app/src/lonely.ts": "export const lonely = 1;\n" });
    commit(root, { "docs/guide.md": "# Guide 2\n" });
    const tests = ["app/src/feature.test.ts"];
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]!.affected).toEqual([]);
    commit(root, { "app/src/core.ts": "export const core = 5;\n" });
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]!.affected).toEqual([
      { file: "app/src/feature.test.ts", via: "app/src/core.ts", reason: "reaches" },
    ]);
  });

  test("reads the rules of the merge base when the change edits them", () => {
    const { root } = repository();
    const rules = ".orkestrator-change-tests.json";
    commit(root, { [rules]: '{"checks":["new"]}' });
    expect(scan(root)).toMatchObject({
      config: { rules: '{"checks":["new"]}', scheduler: null },
      baseConfig: { rules: null, scheduler: null },
    });
    git(root, "checkout", "-q", "main");
    commit(root, { [rules]: '{"checks":["old"]}' });
    git(root, "checkout", "-qb", "next");
    commit(root, { "docs/guide.md": "# Guide 2\n" });
    expect(scan(root).baseConfig).toBeUndefined();
    commit(root, { [rules]: '{"checks":["newer"]}' });
    expect(scan(root)).toMatchObject({
      config: { rules: '{"checks":["newer"]}' },
      baseConfig: { rules: '{"checks":["old"]}', scheduler: null },
    });
    rmSync(path.join(root, rules));
    git(root, "commit", "-qam", "no rules");
    expect(scan(root)).toMatchObject({
      config: { rules: null },
      baseConfig: { rules: '{"checks":["old"]}' },
    });
  });

  test("runs as the script the environment executes", () => {
    const { root } = repository();
    commit(root, { "app/src/core.ts": "export const core = 2;\n" });
    const payload = scanPayload({ root, baseRef: "main", listed: [], since: [] });
    const result = Bun.spawnSync([process.execPath, "-e", CHANGE_TEST_SCAN_SCRIPT, payload], {
      cwd: root,
    });
    expect(result.stderr.toString()).toBe("");
    const found: unknown = JSON.parse(result.stdout.toString());
    expect(isChangeTestScan(found)).toBe(true);
    expect(found).toEqual(scan(root));
    // Script and input share one shell argument of 128 KiB in a container.
    expect(CHANGE_TEST_SCAN_SCRIPT.length).toBeLessThan(40_000);
    expect(isChangeTestScan({ ...(found as object), direct: [{ file: 1 }] })).toBe(false);
  });
});
