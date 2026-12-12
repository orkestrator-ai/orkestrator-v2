/**
 * Where the goal loop has passed the live suite (`docs/architecture/goals.md`,
 * Qualification). Kept apart from `./native-agent-goal.js`, which re-exports
 * it, so `./native-agent.js` can read it without putting the whole goal module
 * in the renderer's startup graph.
 */
export const GOAL_QUALIFIED_PLATFORMS = Object.freeze([
  "claude",
  "codex",
  "opencode",
  "cursor",
  "grok",
  "pi",
] as const);
