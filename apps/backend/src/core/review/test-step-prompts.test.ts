import { describe, expect, test } from "bun:test";
import { newChangeTestState } from "@orkestrator/protocol/change-tests";
import { testList } from "../build-pipeline/test-step-test-support.js";
import { consolidatedReport } from "./service-test-support.js";
import {
  multiReviewFixPrompt,
  multiReviewGraphPreparationPrompt,
  multiReviewPreparationPrompt,
  readHandedOverTestList,
  TEST_LIST_BLOCK,
} from "./test-step-prompts.js";
import { listBlock } from "./test-step-test-support.js";

const list = testList(["src/app.test.ts"]);
const review = {
  targetBranch: "main",
  consolidatedReport: { ...consolidatedReport },
  testing: { order: "after-fixes" as const },
};

describe("the list an agent ends its message with", () => {
  test("reads the last named block", () => {
    const read = readHandedOverTestList(`${listBlock("{}")}\n${listBlock(list)}`);
    expect(read).toMatchObject({ list: { tests: list.tests } });
  });

  test("reads a json block that holds a list, and one wrapped in testList", () => {
    expect(
      readHandedOverTestList(`\`\`\`json\n${JSON.stringify({ testList: list })}\n\`\`\``),
    ).toMatchObject({ list: { tests: list.tests } });
  });

  test("says why there is none", () => {
    expect(readHandedOverTestList(undefined)).toEqual({
      problem: "Address Findings ended without a test list.",
    });
    expect(readHandedOverTestList("```json\n{}\n```", "Preparation")).toEqual({
      problem: "Preparation ended without a test list.",
    });
    const broken = readHandedOverTestList(listBlock("not json"));
    expect("problem" in broken && broken.problem).toContain("could not be read");
  });
});

describe("the prompts of a review that tests after its fixes", () => {
  test("preparation lists the tests and runs none, on both engines", () => {
    for (const prompt of [
      multiReviewPreparationPrompt("main"),
      multiReviewGraphPreparationPrompt("main"),
    ]) {
      expect(prompt).toContain("Run no test, type check, lint, build");
      expect(prompt).toContain("git diff origin/main...HEAD");
    }
  });

  test("Address Findings keeps the user's own instruction and still asks for the list", () => {
    const standard = multiReviewFixPrompt(review, "excuse");
    const custom = multiReviewFixPrompt(
      { ...review, customAddressFindingsInstruction: "Fix only the first." },
      "excuse",
    );
    expect(custom).toContain("Fix only the first.");
    for (const prompt of [standard, custom]) expect(prompt).toContain(TEST_LIST_BLOCK);
  });

  test("a repair names the failed tests instead of the review's findings", () => {
    const tests = newChangeTestState();
    tests.items = [
      {
        id: "t1",
        kind: "file",
        target: "src/app.test.ts",
        reason: "covers it",
        addedBy: "prepare",
        status: "failed",
        verdict: "related",
      },
    ];
    const prompt = multiReviewFixPrompt(
      { ...review, testing: { ...review.testing, tests, repairRequested: true } },
      "excuse",
    );
    expect(prompt).toContain("did not all pass");
    expect(prompt).toContain("src/app.test.ts");
    expect(prompt).not.toContain(consolidatedReport.issues[0]!.title);
  });
});
