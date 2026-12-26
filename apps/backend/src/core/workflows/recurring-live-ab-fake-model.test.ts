import { expect, test } from "bun:test";
import {
  WORKFLOW_RESULT_KINDS,
  workflowResultToolName,
  type WorkflowResultSlotInput,
} from "@orkestrator/protocol/workflow-results";
import {
  callFor,
  FAKE_WORKFLOW_RESULTS,
  scriptOf,
} from "../../../../../scripts/recurring-live-ab-fake-model.js";
import { validateWorkflowJsonSchema } from "./result-contracts.js";
import {
  completeWorkflowResult,
  validateRegisteredWorkflowResult,
  workflowResultProviderSchema,
} from "./result-registry.js";

// Titled by tool, so a result that no longer fits its schema is named.
test.each(Object.keys(FAKE_WORKFLOW_RESULTS))("%s submits a result that is accepted", (tool) => {
  const kind = WORKFLOW_RESULT_KINDS.find((entry) => workflowResultToolName(entry) === tool)!;
  expect(kind).toBeDefined();
  // As the service opens it: a consolidation's scope lists come from its reviewers.
  const context: WorkflowResultSlotInput["context"] =
    kind === "consolidated-review"
      ? {
          type: "consolidated-review",
          sources: {},
          scope: {
            filesReviewed: [],
            filesSkipped: [],
            filesLeftUncommitted: [],
            commandsRun: [],
            commandsNotRun: [],
          },
        }
      : undefined;
  const key = "bd4b4da6-1298-4227-b522-b897c6796961";
  const prompt = {
    role: "user",
    content: `Call \`${tool}\` with resultKey "${key}".`,
  };
  const head = { role: "tool", content: "a".repeat(40) };
  const script = scriptOf(
    [prompt, ...(kind === "validation-plan" ? [head] : [])],
    [{ function: { name: tool } }],
  );
  const call = callFor(script, "c1")!;
  expect(call.function.name).toBe(tool);
  const { result } = JSON.parse(call.function.arguments) as { result: unknown };
  expect(
    validateWorkflowJsonSchema(workflowResultProviderSchema(kind, { context }), result),
  ).toEqual([]);
  expect(
    validateRegisteredWorkflowResult(kind, completeWorkflowResult(kind, result, { context }), {
      context,
    }),
  ).toEqual([]);
});
