import type { StructuredOutputProvider } from "@orkestrator/protocol/structured-output";
import { WORKFLOW_RESULT_VALIDATION_TOOL_NAME } from "@orkestrator/protocol/workflow-results";
import { usesSessionBoundResults } from "./result-session.js";

/**
 * The steer that asks a live turn to commit a result it validated and then
 * left (`AgentBranchHost.commitNudgeText`), the same for every owner. An agent
 * whose connection already names its attempt was given no key, so it is told
 * none here either.
 */
export function commitValidatedResultText(input: {
  /** What passed, as the sentence's subject: `Your verdict`. */
  subject: string;
  provider: StructuredOutputProvider;
  submitTool: string;
  /** Default: the workflow kinds' shared validation tool. */
  validateTool?: string;
  resultKey: string;
  digest: string;
  /** Names a large payload, to say that a malformed call is no reason to shorten it. */
  payload?: string;
}): string {
  const key = usesSessionBoundResults(input.provider)
    ? ""
    : `resultKey ${JSON.stringify(input.resultKey)} and `;
  const malformed = input.payload
    ? ` If a call is rejected as unparseable, the brace count is off by one: recount and call again without shortening the ${input.payload}.`
    : "";
  return `${input.subject} already passed \`${input.validateTool ?? WORKFLOW_RESULT_VALIDATION_TOOL_NAME}\`. If it is final, commit it now by calling \`${input.submitTool}\` with ${key}\`validatedDigest\` ${JSON.stringify(input.digest)}; leave \`result\` out so the large object is not sent again.${malformed}`;
}
