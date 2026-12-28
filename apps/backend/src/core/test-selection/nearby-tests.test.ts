/** Tests that reach a change through one other file in its folder, from the scan to the result. */
import { afterAll, describe, expect, test } from "bun:test";
import { newChangeTestState, type SubmittedTestList } from "@orkestrator/protocol/change-tests";
import { checkTestList } from "./checker.js";
import { commit, found, git, removeRepositories, repositoryOf, scan } from "./scan-test-support.js";
import { isChangeTestScan } from "./scan-service.js";
import type { ChangeTestScan, NearbyUse, TestUse } from "./scanner.js";
import { NEARBY_TESTS, NEAREST_TESTS, selectTests } from "./selection.js";
import { entry, handed, list, scanOf, targets } from "./test-selection-test-support.js";

afterAll(removeRepositories);

const importing = (...files: string[]): string =>
  files.map((file) => `import "${file}";\n`).join("");
/** What the scan found one file away, as `test: changed file < file between`. */
const nearby = (result: ChangeTestScan): string[] =>
  (result.nearby ?? []).map(({ file, via, through }) => `${file}: ${via} < ${through}`).sort();
const chosen = (result: ChangeTestScan): string[] =>
  selectTests(result)
    .tests.map(({ file }) => file)
    .sort();

describe("the scan for tests one file away", () => {
  /** A made-up shop: `tools` and `server` stand between two tests and what they register. */
  const shop = (extra: Record<string, string> = {}) =>
    repositoryOf({
      "package.json": JSON.stringify({ name: "shop" }),
      "bun.lock": "{}",
      "shop/basket-tools.ts": "export const basket = 1;\n",
      "shop/rate-guard.ts": "export const guard = 1;\n",
      "shop/tools.ts": importing("./basket-tools"),
      "shop/server.ts": importing("./rate-guard", "./tools"),
      "shop/basket-tools.test.ts": importing("./basket-tools"),
      "shop/rate-guard.test.ts": importing("./rate-guard"),
      "shop/schema-size.test.ts": importing("./tools"),
      "shop/reads.test.ts": importing("./server"),
      ...extra,
    });

  test("finds tests that both changed files' own tests would have hidden", () => {
    const { root } = shop();
    commit(root, {
      "shop/basket-tools.ts": "export const basket = 2;\n",
      "shop/rate-guard.ts": "export const guard = 2;\n",
    });
    const result = scan(root);
    // Nothing else warned: each changed file has a test of its own.
    expect(result.untested).toEqual([]);
    expect(found(result)).toEqual([
      "shop/basket-tools.test.ts: imports shop/basket-tools.ts",
      "shop/rate-guard.test.ts: imports shop/rate-guard.ts",
    ]);
    // `reads` reaches the basket tools only through two files.
    expect(nearby(result)).toEqual([
      "shop/reads.test.ts: shop/rate-guard.ts < shop/server.ts",
      "shop/schema-size.test.ts: shop/basket-tools.ts < shop/tools.ts",
    ]);
    expect(chosen(result)).toEqual([
      "shop/basket-tools.test.ts",
      "shop/rate-guard.test.ts",
      "shop/reads.test.ts",
      "shop/schema-size.test.ts",
    ]);
    expect(result.files.map(({ file }) => file)).toContain("shop/reads.test.ts");
    expect(isChangeTestScan(result)).toBe(true);
    expect(isChangeTestScan({ ...result, nearby: [{ file: "a" }] })).toBe(false);
  });

  test("goes no further than one file and does not leave the folder", () => {
    const { root } = shop({
      "shop/app.ts": importing("./server"),
      // Two files away, and a test helper is one of them.
      "shop/app.test.ts": importing("./app"),
      "shop/shop-test-support.ts": importing("./server"),
      "shop/helped.test.ts": importing("./shop-test-support"),
      // The test, or the file between, is in another folder.
      "other/tools.test.ts": importing("../shop/server"),
      "shop/inner/tools.test.ts": importing("../server"),
      "other/server.ts": importing("../shop/rate-guard"),
      "shop/around.test.ts": importing("../other/server"),
    });
    commit(root, { "shop/rate-guard.ts": "export const guard = 2;\n" });
    expect(nearby(scan(root))).toEqual(["shop/reads.test.ts: shop/rate-guard.ts < shop/server.ts"]);
  });

  test("adds no edited test, no browser test and none that uses the file itself", () => {
    const { root } = shop({
      "shop/both.test.ts": importing("./rate-guard", "./server"),
      "shop/page.spec.ts": `${importing("./server")}import { test } from "@playwright/test";\n`,
      "shop/names.test.ts": `${importing("./server")}const file = "shop/rate-guard.ts";\n`,
    });
    commit(root, {
      "shop/rate-guard.ts": "export const guard = 2;\n",
      "shop/reads.test.ts": `${importing("./server")}// changed\n`,
    });
    const result = scan(root);
    expect(nearby(result)).toEqual([]);
    expect(result.nearby).toBeUndefined();
  });

  test("an import of types alone is no use", () => {
    const { root } = shop({
      "shop/typed.ts": 'import type { guard } from "./rate-guard";\nexport type Typed = guard;\n',
      "shop/typed.test.ts": importing("./typed"),
    });
    commit(root, { "shop/rate-guard.ts": "export const guard = 2;\n" });
    expect(nearby(scan(root)).join()).not.toContain("typed");
  });

  test("follows Python imports the same way, also to a deleted module", () => {
    const { root } = repositoryOf({
      "depot/pyproject.toml": '[project]\nname = "depot"\nversion = "1"\n',
      "depot/__init__.py": "",
      "depot/stock.py": "count = 1\n",
      "depot/orders.py": "from .stock import count\n",
      "depot/report.py": "from .orders import count\n",
      "depot/test_stock.py": "from .stock import count\n\ndef test_it():\n    pass\n",
      "depot/test_orders.py": "from .orders import count\n\ndef test_it():\n    pass\n",
      "depot/test_report.py": "from .report import count\n\ndef test_it():\n    pass\n",
      "depot/tests/test_orders.py": "from ..orders import count\n\ndef test_it():\n    pass\n",
    });
    const expected = ["depot/test_orders.py: depot/stock.py < depot/orders.py"];
    commit(root, { "depot/stock.py": "count = 2\n" });
    expect(nearby(scan(root))).toEqual(expected);
    git(root, "rm", "-q", "depot/stock.py");
    commit(root, {});
    expect(nearby(scan(root))).toEqual(expected);
  });

  test("a Rust change needs no such search, because its whole package runs", () => {
    const { root } = repositoryOf({
      "Cargo.toml": '[package]\nname = "crane"\nversion = "0.1.0"\n',
      "src/lib.rs": "mod hook;\nmod lift;\n",
      "src/hook.rs": "pub fn hook() {}\n",
      "src/lift.rs":
        "use crate::hook::hook;\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn t() {}\n}\n",
    });
    commit(root, { "src/hook.rs": "pub fn hook() { }\n" });
    const result = scan(root);
    expect(result.nearby).toBeUndefined();
    expect(result.rust).toMatchObject([{ command: "cargo test -p crane", hasTests: true }]);
  });
});

describe("the places nearby tests get", () => {
  const direct = (file: string, via = "src/core.ts", reason: TestUse["reason"] = "imports") => ({
    file,
    via,
    reason,
    uses: [{ group: via, via, reason, distance: 9 }],
  });
  const near = (file: string, via = "src/core.ts", distance = 0): NearbyUse => ({
    file,
    via,
    through: "src/index.ts",
    distance,
  });
  const many = <T>(count: number, make: (index: number) => T): T[] =>
    Array.from({ length: count }, (_, index) => make(index));
  const padded = (index: number): string => String(index).padStart(3, "0");
  const added = (tests: ReturnType<typeof selectTests>["tests"]) =>
    tests.filter(({ why }) => why === "nearby");

  test("direct tests keep every place when there are enough of them", () => {
    const found = {
      direct: many(NEAREST_TESTS, (index) => direct(`src/d${index}.test.ts`)),
      nearby: many(3, (index) => near(`src/n${index}.test.ts`)),
    };
    const { tests, left } = selectTests(found);
    expect(tests).toHaveLength(NEAREST_TESTS);
    expect(added(tests)).toEqual([]);
    expect(left).toEqual([
      "3 more test files reach a changed file through one other file in its folder: src/n0.test.ts, src/n1.test.ts, src/n2.test.ts. They are left to a full run, because such tests only fill the 25 places of a changed file that its direct tests leave free, and at most 50 are added in all.",
    ]);
  });

  test("the nearest fill the free places, after every direct test", () => {
    const { tests, left } = selectTests({
      direct: [
        ...many(20, (index) => direct(`src/d${index}.test.ts`)),
        direct("src/reads.test.ts", "src/core.ts", "names-path"),
      ],
      nearby: many(10, (index) => near(`src/n${index}.test.ts`, "src/core.ts", 10 - index)),
    });
    expect(tests.slice(0, 21).every(({ why }) => why !== "nearby")).toBe(true);
    expect(tests.slice(21).map(({ file }) => file)).toEqual(
      [9, 8, 7, 6].map((index) => `src/n${index}.test.ts`),
    );
    expect(tests.at(-1)!.reason).toBe("Reaches src/core.ts through src/index.ts.");
    expect(left.join()).toContain("6 more test files reach");
  });

  test("one limit holds over all changed files, and each gets a share", () => {
    const { tests, left } = selectTests({
      direct: [],
      nearby: many(10, (file) =>
        many(20, (index) => near(`src/f${file}-${padded(index)}.test.ts`, `src/f${file}.ts`)),
      ).flat(),
    });
    expect(tests).toHaveLength(NEARBY_TESTS);
    for (let file = 0; file < 10; file += 1) {
      expect(tests.filter((one) => one.file.startsWith(`src/f${file}-`))).toHaveLength(5);
    }
    expect(left.join()).toContain("150 more test files reach");
  });

  test("a test that runs anyway is not counted as added or as left out", () => {
    const { tests, left } = selectTests({
      direct: [direct("src/a.test.ts", "src/other.ts")],
      nearby: [near("src/a.test.ts"), near("src/b.test.ts"), near("src/b.test.ts", "src/x.ts")],
    });
    expect(tests.map(({ file, why }) => [file, why])).toEqual([
      ["src/a.test.ts", "imports"],
      ["src/b.test.ts", "nearby"],
    ]);
    expect(left).toEqual([]);
  });

  const reported = (
    overrides: Partial<ChangeTestScan>,
    submitted: Partial<SubmittedTestList> = {},
  ) => {
    const base = scanOf(overrides);
    const files = [
      ...new Set(["src/app.test.ts", ...(base.nearby ?? []).map(({ file }) => file)]),
    ].map((file) => ({ file, package: ".", runner: "bun" as const }));
    return checkTestList({
      state: handed(list(["src/app.test.ts"], submitted), "build", newChangeTestState("required")),
      scan: { ...base, files },
    }).state;
  };

  test("the result says how many were added and names what was left out", () => {
    const state = reported({
      nearby: many(30, (index) => near(`src/n${padded(index)}.test.ts`)),
    });
    expect(state.notes[0]).toBe(
      "Where the tests came from: 1 named by Build, 25 reaching a changed file through one other file in its folder.",
    );
    expect(entry(state, "src/n000.test.ts")).toMatchObject({
      addedBy: "orkestrator",
      reason: "Reaches src/core.ts through src/index.ts.",
    });
    expect(state.notCovered.join()).toContain(
      "5 more test files reach a changed file through one other file in its folder: src/n025.test.ts, src/n026.test.ts, src/n027.test.ts and 2 more.",
    );
  });

  test("one that cannot run here takes no place, and the result says why it does not run", () => {
    const rules = JSON.stringify({
      runners: [{ files: ["src/live*"], command: null, reason: "it needs a login" }],
    });
    const state = reported({
      nearby: [
        ...many(NEAREST_TESTS, (index) => near(`src/live${padded(index)}.test.ts`)),
        near("src/plain.test.ts", "src/core.ts", 5),
      ],
      config: { rules, scheduler: null },
    });
    expect(targets(state)).toEqual(["src/app.test.ts", "src/plain.test.ts"]);
    expect(state.notCovered.join()).toContain("not run, because it needs a login");
  });

  test("a full suite the project asks for stands for them, and nothing is left out", () => {
    const request = "Run the full suite before every pull request.";
    const state = reported(
      {
        nearby: many(30, (index) => near(`src/n${padded(index)}.test.ts`)),
        quotes: [{ text: request, file: "AGENTS.md" }],
      },
      {
        tests: [{ kind: "command", target: "bun test", reason: "Asked for." }],
        fullSuiteCommand: "bun test",
        fullSuiteRequest: request,
      },
    );
    const suite = entry(state, "bun test");
    expect(suite.status).toBe("pending");
    expect(entry(state, "src/n000.test.ts").coveredBy).toBe(suite.id);
    expect(state.notCovered.join()).not.toContain("one other file");
  });
});
