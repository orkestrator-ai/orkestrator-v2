/**
 * What the agents of a Multi Review that tests after its fixes are told:
 * Review, Address Findings, Test, PR (`docs/architecture/test-step.md`).
 *
 * The rules for the list, the results and a repair are the build pipeline's;
 * only how the list is handed over differs. Preparation submits it as a
 * result. Address Findings is an ordinary conversation, so it ends its last
 * message with the list in a code block the backend reads.
 */
import type { AddressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import {
  parseSubmittedTestList,
  requiresChangeTests,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import {
  MULTI_REVIEW_TESTS_LATER_IMPLEMENTATION_INSTRUCTION,
  MULTI_REVIEW_TESTS_LATER_RESPONSE_INSTRUCTION,
  multiReviewCustomAddressFindingsPrompt,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import {
  REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION,
  wrapSystemInstructions,
} from "@orkestrator/protocol/review-evidence-frames";
import { structuredReviewFindings } from "@orkestrator/protocol/structured-review";
import {
  addressFindingsPrompt,
  currentListSection,
  failedTestRules,
  FINDING_LINES,
  NO_TESTS_BETWEEN_FIXES,
  REFERENCE_UPDATE_RULE,
  SHORTER_LIST_RULE,
  TEST_LIST_RULES,
  testResultsSection,
} from "../build-pipeline/index.js";
import { consolidatedReportIsClean } from "./auto-pr.js";

/** Info string of the code block an Address Findings turn ends with. */
export const TEST_LIST_BLOCK = "orkestrator-test-list";

/** Named in the review package, where reviewers look for validation results. */
export const MULTI_REVIEW_TESTS_NOT_RUN_LIMITATION =
  "Tests have not run yet. This Multi Review runs the tests the change needs once, after the review's findings are fixed.";

/** What the user sees of a turn that only answers the Test step. */
export const MULTI_REVIEW_REPAIR_USER_INSTRUCTION =
  "Please repair the tests this change needs that did not pass.";
export const MULTI_REVIEW_LIST_USER_INSTRUCTION =
  "Please finish the list of tests this change needs.";

function preparationTask(targetBranch: string): string {
  return `Prepare the existing change for review against ${JSON.stringify(targetBranch)}, then list the tests it needs. This is a short task. Tests do not run now: Orkestrator runs the list once, after the review's findings are fixed, and the reviewers are waiting for you.

1. Inspect the current Git status and changes. Commit only relevant safe changes using the repository's commit conventions and hooks. Never skip hooks, force a clean tree, delete unrelated files, push, merge, rebase, reset, switch branches, or create a worktree. Do not implement features. Leave unrelated or sensitive files uncommitted, and name each in \`limitations\` with the reason.
2. Read the change with \`git diff origin/${targetBranch}...HEAD\` and find the tests that cover it. Read the repository's agent instructions and the testing guide they point to for which suites a changed path needs. Do not review the change.
3. Run no test, type check, lint, build or other validation, and start none in the background.`;
}

/** Preparation: commit the change and start its test list. Nothing runs. */
export function multiReviewPreparationPrompt(targetBranch: string): string {
  return `${REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION}\n\n${wrapSystemInstructions(
    preparationTask(targetBranch),
    TEST_LIST_RULES,
    "Hand over the result: `summary` says what you committed, or that nothing needed committing; `filesChanged` lists the files you committed; `commandsRun` is empty; `notes` holds anything the reviewers need; `limitations` names what you left uncommitted and why. Set `complete` to true. Narrate concise progress in ordinary prose; only the final response is the result.",
  )}`;
}

/** One fenced code block with the info string and the list in it, and nothing else. */
const LIST_BLOCK = `one fenced code block with the info string \`${TEST_LIST_BLOCK}\` and only this JSON object in it:

\`\`\`${TEST_LIST_BLOCK}
{"tests":[{"kind":"file","target":"src/app.test.ts","reason":"..."}],"checks":["..."],"testFilesCommand":null,"fullSuiteCommand":"...","notCovered":[],"noTestsReason":null}
\`\`\``;

/**
 * The same preparation as a graph node's prompt. The node submits the list
 * through its `tests` port and the commit through its `code` port.
 */
export function multiReviewGraphPreparationPrompt(targetBranch: string): string {
  return [
    preparationTask(targetBranch),
    TEST_LIST_RULES,
    `Submit the list as the \`tests\` output: Markdown that says in a sentence what you committed and what you left uncommitted and why, then ${LIST_BLOCK}`,
  ].join("\n\n");
}

function blockInstruction(): string {
  return `Hand the list over at the very end of your final message, after your summary, as ${LIST_BLOCK}

In the summary, name each finding or failure you left, with its evidence. Where these rules speak of \`limitations\`, that summary is the place. Do not create, edit or merge a pull request in this turn.`;
}

function handover(shorter: boolean): string {
  return `${TEST_LIST_RULES}${shorter ? `\n${SHORTER_LIST_RULE}` : ""}\n\n${blockInstruction()}`;
}

/** Whether the recorded results hold something an Address Findings turn has to see. */
function hasResults(state: ChangeTestState | undefined): boolean {
  return state?.items.some((item) => item.status !== "pending") === true;
}

/**
 * The Address Findings turn of a review that tests after its fixes: the
 * report's findings, the user's own instruction, or only what the Test step
 * sent back.
 */
export function multiReviewFixPrompt(
  workflow: Pick<
    MultiReviewWorkflow,
    "targetBranch" | "consolidatedReport" | "customAddressFindingsInstruction" | "testing"
  >,
  preExisting: AddressFindingsPreExistingFailurePolicy,
): string {
  const { targetBranch, testing } = workflow;
  const state = testing?.tests;
  const work = `${REFERENCE_UPDATE_RULE} ${FINDING_LINES} ${NO_TESTS_BETWEEN_FIXES}`;
  const results = hasResults(state)
    ? [
        testResultsSection(state, testing?.resultPackage?.filePath),
        failedTestRules(targetBranch, preExisting, requiresChangeTests(state)),
      ]
    : [];
  const listProblem = state?.listProblem;
  const sections = [...results, currentListSection(state), handover(results.length > 0)];
  // The findings come with a list that could not run: both need this turn.
  const withListProblem = listProblem
    ? [`**The test list could not run**: ${listProblem} Correct it in the list you hand over.`]
    : [];
  const instruction = workflow.customAddressFindingsInstruction;
  if (instruction !== undefined) {
    return multiReviewCustomAddressFindingsPrompt(
      workflow.consolidatedReport!,
      instruction,
      [work, ...withListProblem, ...sections].filter(Boolean).join("\n\n"),
      MULTI_REVIEW_TESTS_LATER_RESPONSE_INSTRUCTION,
    );
  }
  if (testing?.repairRequested || consolidatedReportIsClean(workflow)) {
    return `${listProblem ? MULTI_REVIEW_LIST_USER_INSTRUCTION : MULTI_REVIEW_REPAIR_USER_INSTRUCTION}\n\n${wrapSystemInstructions(
      MULTI_REVIEW_TESTS_LATER_RESPONSE_INSTRUCTION,
      listProblem
        ? `Finish the test list for the change on this branch. ${listProblem} Read the change with \`git diff origin/${targetBranch}...HEAD\` and find the tests that cover it. Change no code unless a needed test is missing; then write it and commit it. A reason alone does not pass a change to code: when the project has no tests, list a \`command\` that exercises the change, such as its build.${requiresChangeTests(state) ? "" : " A suite the project's rules leave out for this change does not count."}`
        : `The tests the change on this branch needs did not all pass. Repair what the change broke. Read the change with \`git diff origin/${targetBranch}...HEAD\`.`,
      ...sections,
      `${REFERENCE_UPDATE_RULE} ${NO_TESTS_BETWEEN_FIXES}`,
    )}`;
  }
  return addressFindingsPrompt(
    structuredReviewFindings(workflow.consolidatedReport!),
    [...withListProblem, ...sections].filter(Boolean).join("\n\n"),
    work,
    MULTI_REVIEW_TESTS_LATER_IMPLEMENTATION_INSTRUCTION,
  );
}

const FENCE = /^(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;

/**
 * The list an Address Findings turn, or a graph run's preparation, ended with, or why there is none. A block
 * an agent labelled `json` counts too when it holds a list.
 */
export function readHandedOverTestList(
  text: string | undefined,
  author: "Address Findings" | "Preparation" = "Address Findings",
): { list: SubmittedTestList } | { problem: string } {
  const blocks = [...(text ?? "").matchAll(FENCE)].reverse();
  const named = blocks.find((block) => block[2] === TEST_LIST_BLOCK);
  const candidates = named
    ? [named]
    : blocks.filter((block) => /^json$/i.test(block[2]!) && block[3]!.includes('"tests"'));
  for (const block of candidates) {
    try {
      const value: unknown = JSON.parse(block[3]!);
      return {
        list: parseSubmittedTestList(
          typeof value === "object" && value !== null && "testList" in value
            ? value.testList
            : value,
        ),
      };
    } catch (error) {
      if (named) {
        return {
          problem: `${author} ended with a test list that could not be read (${
            error instanceof Error ? error.message : String(error)
          }).`.slice(0, 500),
        };
      }
    }
  }
  return { problem: `${author} ended without a test list.` };
}
