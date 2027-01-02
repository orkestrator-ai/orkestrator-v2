import { describe, expect, test } from "bun:test";
import { handOverTests, newChangeTestState } from "@orkestrator/protocol/change-tests";
import { TEST_LIST_BLOCK } from "@orkestrator/protocol/test-list-block";
import { testList } from "../build-pipeline/test-step-test-support.js";
import {
  BUILD_HANDOVER_INSTRUCTION,
  currentListSection,
  TEST_LIST_RULES,
} from "../build-pipeline/test-step-prompts.js";
import { consolidatedReport } from "./service-test-support.js";
import {
  multiReviewFixPrompt,
  multiReviewGraphPreparationPrompt,
  multiReviewPreparationPrompt,
  readHandedOverTestList,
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

  test("a build and a review follow the same rule: the project's instructions come first", () => {
    for (const prompt of [
      BUILD_HANDOVER_INSTRUCTION,
      multiReviewPreparationPrompt("main"),
      multiReviewGraphPreparationPrompt("main"),
      multiReviewFixPrompt(review, "excuse"),
    ]) {
      expect(prompt).toContain(TEST_LIST_RULES);
      expect(prompt).not.toMatch(/never (?:list|name|run|put) the full (?:test )?suite/i);
    }
    // Where the answer is text, its example shows the field.
    for (const prompt of [BUILD_HANDOVER_INSTRUCTION, multiReviewFixPrompt(review, "excuse")]) {
      expect(prompt).toContain('"fullSuiteRequest":null');
      expect(prompt).toContain('"cannotRunHere":[]');
    }
    expect(TEST_LIST_RULES).toContain("they win over Orkestrator's wish for a small list");
    expect(TEST_LIST_RULES).toContain("does not ask for it");
  });

  test("a whole file is the normal choice, and a later step sees which part was named", () => {
    for (const prompt of [BUILD_HANDOVER_INSTRUCTION, multiReviewFixPrompt(review, "excuse")]) {
      expect(prompt).toContain('"tests":null,"section":null');
      expect(prompt).toContain("Normally a file runs whole");
    }
    const file = {
      id: "a",
      kind: "file",
      addedBy: "build",
      reason: "",
      status: "pending",
    } as const;
    const part = { tests: ["keeps"], sections: ["orders"] };
    const section = currentListSection({
      ...newChangeTestState("required"),
      items: [
        { ...file, target: "src/a.test.ts", part },
        { ...file, id: "b", target: "src/b.test.ts", part: { ...part, whole: "It failed." } },
      ],
    });
    const shown: unknown = JSON.parse(/<test-list-json>\n([\s\S]*)\n</.exec(section)![1]!);
    expect(shown).toEqual([
      { kind: "file", target: "src/a.test.ts", part: ["orders", "keeps"] },
      { kind: "file", target: "src/b.test.ts" },
    ]);
  });

  test("Fix sees the part of an entry that was handed over and not checked yet", () => {
    const names = Array.from({ length: 25 }, (_, index) => `keeps ${index + 1}`);
    const file = { kind: "file", reason: "" } as const;
    const section = currentListSection(
      handOverTests(newChangeTestState("required"), "build", {
        tests: [
          { ...file, target: "src/a.test.ts", section: "orders", tests: ["keeps"] },
          { ...file, target: "src/b.test.ts", tests: names },
          { ...file, target: "src/c.test.ts" },
        ],
        checks: [],
        testFilesCommand: null,
        fullSuiteCommand: null,
        notCovered: [],
        noTestsReason: null,
      }),
    );
    const shown: unknown = JSON.parse(/<test-list-json>\n([\s\S]*)\n</.exec(section)![1]!);
    expect(shown).toEqual([
      { kind: "file", target: "src/a.test.ts", part: ["orders", "keeps"] },
      {
        kind: "file",
        target: "src/b.test.ts",
        part: names.slice(0, 20),
        partNamesNotShown: 5,
      },
      { kind: "file", target: "src/c.test.ts" },
    ]);
    expect(section).toContain("An entry with `part` runs only those tests");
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
