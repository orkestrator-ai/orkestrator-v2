/**
 * The names of the agent tools a build pipeline stage's prompt asks for.
 *
 * Kept apart from the pipeline contracts so that a provider can allow them by
 * name, as it does for agent mail, without depending on those contracts. The
 * tool server registers them only for a stage that can use them.
 */

/** The agent tools that read and update a pipeline's key information. */
export const KEY_INFORMATION_TOOL_NAMES = Object.freeze([
  "get_key_information",
  "update_key_information",
] as const);

/** The agent tools that start and read long checks. */
export const PIPELINE_LONG_CHECK_TOOL_NAMES = Object.freeze([
  "start_long_check",
  "get_long_checks",
] as const);
