import { describe, expect, test } from "bun:test";
import type {
  ReviewValidationTestCase,
  ReviewValidationTestVerdict,
} from "@orkestrator/protocol/review-workflow";
import {
  buildTestTree,
  defaultExpandedGroups,
  filterTestTree,
  formatTestDuration,
  matchTestVerdict,
  reportTests,
  type TestTreeNode,
} from "./validation-test-tree";

const testCase = (
  file: string | null,
  path: string[],
  status: ReviewValidationTestCase["status"],
  extra: Partial<ReviewValidationTestCase> = {},
): ReviewValidationTestCase => ({
  file,
  groups: path.slice(0, -1),
  name: path[path.length - 1]!,
  status,
  runner: "bun",
  ...extra,
});

const outline = (nodes: TestTreeNode[], depth = 0): string[] =>
  nodes.flatMap((node) => [
    `${"  ".repeat(depth)}${node.label} ${node.counts.failed}/${node.counts.passed}/${node.counts.skipped}`,
    ...outline(node.children, depth + 1),
  ]);

describe("buildTestTree", () => {
  test("nests file, groups and tests, rolling up counts and durations", () => {
    const tree = buildTestTree([
      testCase("a.test.ts", ["Outer", "Inner", "one"], "passed", { durationMs: 5 }),
      testCase("a.test.ts", ["Outer", "Inner", "two"], "failed", { durationMs: 7 }),
      testCase("a.test.ts", ["Outer", "three"], "skipped"),
      testCase("b.test.ts", ["top"], "passed"),
      testCase(null, ["Pkg", "loose"], "passed"),
      testCase("c.test.ts", ["12 tests"], "passed", { count: 12 }),
    ]);
    expect(outline(tree)).toEqual([
      "a.test.ts 1/1/1",
      "  Outer 1/1/1",
      "    Inner 1/1/0",
      "      one 0/1/0",
      "      two 1/0/0",
      "    three 0/0/1",
      "b.test.ts 0/1/0",
      "  top 0/1/0",
      "Pkg 0/1/0",
      "  loose 0/1/0",
      "c.test.ts 0/12/0",
      "  12 tests 0/12/0",
    ]);
    expect(tree[0]!.isFile).toBe(true);
    expect(tree[2]!.isFile).toBe(false);
    expect(tree[0]!.durationMs).toBe(12);
  });

  test("filters keep only matching tests and the groups that hold them", () => {
    const tree = buildTestTree([
      testCase("a.test.ts", ["G", "ok"], "passed"),
      testCase("a.test.ts", ["G", "bad"], "failed"),
      testCase("b.test.ts", ["fine"], "passed"),
    ]);
    expect(outline(filterTestTree(tree, "failed"))).toEqual([
      "a.test.ts 1/1/0",
      "  G 1/1/0",
      "    bad 1/0/0",
    ]);
    expect(filterTestTree(tree, "all")).toBe(tree);
    expect([...defaultExpandedGroups(tree)].map((id) => id.split("\u0000").pop())).toEqual([
      "f:a.test.ts",
      "g:G",
    ]);
  });
});

describe("matchTestVerdict", () => {
  const verdict = (
    file: string | null,
    name: string,
    extra: Partial<ReviewValidationTestVerdict> = {},
  ): ReviewValidationTestVerdict => ({
    file,
    name,
    outcome: "failed",
    verdict: "related",
    reasons: ["test-file-changed"],
    ...extra,
  });

  test("matches on the file and the title, whatever separator the runner used", () => {
    const failing = testCase("apps/web/e2e/a.spec.ts", ["Dashboard", "saves"], "failed");
    const verdicts = [
      verdict("e2e/other.spec.ts", "Dashboard › saves"),
      verdict("e2e/a.spec.ts", "[chromium] › Dashboard › saves"),
    ];
    expect(matchTestVerdict(failing, verdicts)).toBe(verdicts[1]);
    expect(matchTestVerdict({ ...failing, status: "passed" }, verdicts)).toBeUndefined();
    expect(
      matchTestVerdict(testCase(null, ["Dashboard", "saves"], "failed"), verdicts),
    ).toBeUndefined();
  });

  test("distinguishes matching leaf titles and badges a successful retry", () => {
    const tests = [
      testCase("a.test.ts", ["Outer", "works"], "failed"),
      testCase("a.test.ts", ["Other", "works"], "failed"),
      testCase("a.test.ts", ["Outer", "recovers"], "passed"),
    ];
    const verdicts = [
      verdict("a.test.ts", "Other > works", { verdict: "unrelated" }),
      verdict("a.test.ts", "Outer > works"),
      verdict("a.test.ts", "Outer > recovers", { outcome: "flaky", verdict: "unrelated" }),
    ];
    for (const order of [verdicts, [...verdicts].reverse()]) {
      const [file] = buildTestTree(tests, order);
      expect(file!.children[0]!.children.map((row) => row.verdict)).toEqual([
        verdicts[1],
        verdicts[2],
      ]);
      expect(file!.children[1]!.children[0]!.verdict).toBe(verdicts[0]);
    }
    const [file] = buildTestTree(tests, [verdict("a.test.ts", "works")]);
    expect(file!.children[0]!.children[0]!.verdict).toBeUndefined();
    expect(file!.children[1]!.children[0]!.verdict).toBeUndefined();
  });

  test("a longer describe path never supplies a suffix-only verdict to another row", () => {
    const verdicts = [verdict("a.test.ts", "Outer > Inner > works")];
    const [file] = buildTestTree(
      [
        testCase("a.test.ts", ["Inner", "works"], "failed"),
        testCase("a.test.ts", ["Outer", "Inner", "works"], "failed"),
      ],
      verdicts,
    );
    expect(file!.children[0]!.children[0]!.verdict).toBeUndefined();
    expect(file!.children[1]!.children[0]!.children[0]!.verdict).toBe(verdicts[0]);
  });

  test("a report without a list falls back to the triage's failures", () => {
    const report = {
      resultId: "r",
      status: "failed" as const,
      tests: [],
      omitted: 0,
      verdicts: [verdict("a.test.ts", "Outer > Inner > breaks")],
    };
    expect(reportTests(report)).toEqual([
      {
        file: "a.test.ts",
        groups: ["Outer", "Inner"],
        name: "breaks",
        status: "failed",
        runner: "triage",
      },
    ]);
  });
});

test.each([
  [12.4, "12ms"],
  [1_800, "1.8s"],
  [59_900, "59.9s"],
  [59_970, "1m 0s"],
  [119_700, "2m 0s"],
  [781_500, "13m 2s"],
  [3_969_300, "1h 6m"],
])("formats a test that took %p ms as %p", (ms, expected) => {
  expect(formatTestDuration(ms)).toBe(expected);
});
