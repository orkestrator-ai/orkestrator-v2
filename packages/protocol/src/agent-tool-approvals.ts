import { AGENT_MAIL_TOOL_NAMES } from "./agent-mail.js";
import { AGENT_AUTO_PIPELINE_TOOL_NAMES } from "./auto-pipeline-tool.js";
import { AGENT_MACHINE_TOOL_NAMES } from "./machine-load.js";
import { AGENT_GOAL_TOOL_NAMES } from "./native-agent-goal.js";
import { RICH_INTERACTION_TOOL_NAMES } from "./rich-interaction-tools.js";
import { AGENT_SUBORK_TOOL_NAMES } from "./suborks.js";
import { ARTIFACT_TOOL_NAMES } from "./transcript-artifacts.js";

/**
 * Internal operations that must stay callable while a worker waits on a person.
 * Callers must first verify the server is Orkestrator's own connection and
 * enforce any explicit denial. A matching tool name alone is never sufficient.
 */
export const ORKESTRATOR_WORKER_TOOLS: readonly string[] = Object.freeze([
  ...AGENT_MAIL_TOOL_NAMES,
  ...AGENT_GOAL_TOOL_NAMES,
  ...AGENT_SUBORK_TOOL_NAMES,
  ...AGENT_AUTO_PIPELINE_TOOL_NAMES,
  ...AGENT_MACHINE_TOOL_NAMES,
  ...ARTIFACT_TOOL_NAMES,
  ...RICH_INTERACTION_TOOL_NAMES,
]);
