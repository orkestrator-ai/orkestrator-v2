import { describe, expect, test } from "bun:test";
import { parserErrorIssues } from "./fix-report-entries.js";
import {
  isReviewValidationPlan,
  parseReviewValidationPlan,
  ReviewValidationPlanError,
  reviewValidationPlanIssues,
} from "./review-validation.js";

const command = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  command: "true",
  cwd: ".",
  dependsOn: [],
  resources: [],
  weight: 1,
  timeoutMs: 60_000,
  scope: "general",
  ...overrides,
});
const plan = (commands: unknown[], overrides: Record<string, unknown> = {}) => ({
  headRef: "a".repeat(40),
  commands,
  limitations: [],
  ...overrides,
});

describe("what a refused validation plan says", () => {
  test("a valid plan has no issues, and the command example is valid", () => {
    const valid = plan([command("lint"), command("unit", { dependsOn: ["lint"] })]);
    expect(reviewValidationPlanIssues(valid)).toEqual([]);
    expect(parseReviewValidationPlan(valid)).toBe(valid as never);
    const [refused] = reviewValidationPlanIssues(plan(["bun test"]));
    const example = JSON.parse(refused!.message.slice(refused!.message.indexOf("{")));
    expect(reviewValidationPlanIssues(plan([example]))).toEqual([]);
  });

  test.each([
    [
      "a command that depends on a later one",
      [command("unit", { dependsOn: ["lint"] }), command("lint")],
      "$.commands[0].dependsOn[0]",
      'The command "lint" comes later in the list. List a command after every command it depends on.',
    ],
    [
      "a dependency no command has",
      [command("lint"), command("unit", { dependsOn: ["lnt"] })],
      "$.commands[1].dependsOn[0]",
      'No command has the id "lnt". Ids listed before this command: "lint".',
    ],
    [
      "a command that depends on itself",
      [command("unit", { dependsOn: ["unit"] })],
      "$.commands[0].dependsOn[0]",
      "A command cannot depend on itself.",
    ],
    [
      "a used id",
      [command("unit"), command("unit")],
      "$.commands[1].id",
      'The id "unit" is already used by an earlier command; every command needs its own.',
    ],
    [
      "an id with a space",
      [command("unit tests")],
      "$.commands[0].id",
      'Expected 1 to 64 letters, digits, "_" or "-", received "unit tests". Example: "unit-tests"',
    ],
    [
      "a folder outside the repository",
      [command("lint"), command("unit", { cwd: "/tmp" })],
      "$.commands[1].cwd",
      'Expected a folder relative to the repository root, without ".." or "\\", received "/tmp". Example: "." or "packages/core"',
    ],
    [
      "a time limit in seconds",
      [command("unit", { timeoutMs: 600 })],
      "$.commands[0].timeoutMs",
      "Expected whole milliseconds from 1000 to 43200000, received 600. Example: 600000",
    ],
    [
      "an unknown scope",
      [command("unit", { scope: "all" })],
      "$.commands[0].scope",
      'Expected one of changed, general, received "all".',
    ],
  ])("%s is named with the reason", (_name, commands, path, message) => {
    expect(reviewValidationPlanIssues(plan(commands))).toEqual([
      { path, code: "invalid_value", message },
    ]);
    expect(isReviewValidationPlan(plan(commands))).toBe(false);
  });

  test("the plan's own fields are named too", () => {
    expect(reviewValidationPlanIssues(plan([command("unit")], { headRef: "abc123" }))[0]).toEqual({
      path: "$.headRef",
      code: "invalid_value",
      message:
        'Expected the full 40-character lowercase SHA of the current HEAD (`git rev-parse HEAD`), received "abc123".',
    });
    expect(reviewValidationPlanIssues(plan([]))[0]!.path).toBe("$.commands");
    expect(reviewValidationPlanIssues(plan([], { limitations: ["No tests here."] }))).toEqual([]);
    expect(
      reviewValidationPlanIssues(plan([command("unit")], { limitations: [""] }))[0]!.path,
    ).toBe("$.limitations[0]");
    expect(
      reviewValidationPlanIssues(
        plan([
          command("unit", { command: "x".repeat(8_000) }),
          command("b", { command: "x".repeat(8_000) }),
          command("c", { command: "x".repeat(8_000) }),
        ]),
      ),
    ).toMatchObject([{ path: "$", message: expect.stringContaining("at most 24000 are allowed") }]);
  });

  test("every wrong entry is listed, and the error names the first ones", () => {
    const broken = plan(
      Array.from({ length: 33 }, (_, index) => command(`c${index}`, { cwd: "../x" })),
    );
    const issues = reviewValidationPlanIssues(broken);
    expect(issues).toHaveLength(32);
    let thrown: unknown;
    try {
      parseReviewValidationPlan(broken);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ReviewValidationPlanError);
    expect((thrown as Error).message).toStartWith("Invalid validation plan. $.commands: Has 33");
    expect((thrown as Error).message).toEndWith("(and 29 more wrong entries)");
    expect(parserErrorIssues(thrown)).toEqual(issues);
  });
});
