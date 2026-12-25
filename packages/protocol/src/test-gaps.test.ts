import { describe, expect, test } from "bun:test";
import { newChangeTestState, type ChangeTestItem, type ChangeTestState } from "./change-tests.js";
import {
  testGapCount,
  testGapGroups,
  testGapLine,
  testGapSection,
  TESTS_NEED_A_LOOK,
} from "./test-gaps.js";

const item = (target: string, gap?: string): ChangeTestItem => ({
  id: target.slice(0, 60),
  kind: "command",
  target,
  addedBy: "build",
  reason: "",
  status: gap ? "unfinished" : "passed",
  ...(gap ? { gap } : {}),
});
const state = (items: ChangeTestItem[], extra: Partial<ChangeTestState> = {}): ChangeTestState => ({
  ...newChangeTestState("required"),
  items,
  ...extra,
});
const TOOL = "The tool `cargo` is missing on this machine. A second try gave the same.";

describe("test gaps", () => {
  test("a change without any says nothing", () => {
    for (const none of [undefined, state([]), state([item("npm test")])]) {
      expect(testGapCount(none)).toBe(0);
      expect(testGapGroups(none)).toEqual([]);
      expect(testGapLine(none)).toBeUndefined();
      expect(testGapSection(none)).toBe("");
    }
  });

  test("every gap is named with its reason, and one of the list itself comes first", () => {
    const gaps = state(
      [item("npm test"), item("cargo test", TOOL), item("e2e/a.spec.ts", "Skipped.")],
      {
        listGap: "No step named a test.",
      },
    );
    expect(testGapCount(gaps)).toBe(3);
    expect(testGapSection(gaps)).toBe(
      [
        `### ${TESTS_NEED_A_LOOK}`,
        "",
        "- No step named a test.",
        `- \`cargo test\`: ${TOOL}`,
        "- `e2e/a.spec.ts`: Skipped.",
      ].join("\n"),
    );
    expect(testGapLine(gaps)).toBe(
      "Tests need a look: No step named a test; `cargo test` (The tool `cargo` is missing on this machine. A second try gave the same); `e2e/a.spec.ts` (Skipped).",
    );
  });

  test("the same reason is said once for all it holds for", () => {
    const gaps = state([item("cargo test", TOOL), item("cargo test --doc", TOOL)]);
    expect(testGapSection(gaps)).toContain(`- 2 with the same reason: ${TOOL}\n  - \`cargo test\``);
  });

  test("many gaps stay within one line and one section, and say how many are left out", () => {
    const long = "y".repeat(590);
    const gaps = state(
      Array.from({ length: 1_200 }, (_, index) => item(`npm run e2e-${index}`, `${index} ${long}`)),
    );
    for (const max of [320, 400]) {
      const line = testGapLine(gaps, max)!;
      expect(line.length).toBeLessThanOrEqual(max);
      expect(line).toMatch(/; and 1,?\d+ more\.$/);
    }
    const section = testGapSection(gaps);
    expect(section.length).toBeLessThan(21_000);
    const listed = section.match(/`npm run e2e-/g)!.length;
    expect(section).toEndWith(`- ${1_200 - listed} more, listed in the Test step.`);
  });

  test("a target cannot break out of its code span or its line", () => {
    const section = testGapSection(state([item("echo `x`\n# Heading", "Not run.")]));
    expect(section).toContain("- `` echo `x` # Heading ``: Not run.");
    expect(section.split("\n")).toHaveLength(3);
  });
});
