/**
 * The platforms whose CLI keeps its whole login in one configuration
 * directory, so Orkestrator can hold more than one account for them. Kept
 * apart from `./agent-accounts.js`, which re-exports it, so the coordinator
 * account-switch grant can read it without putting the whole accounts module
 * in the renderer's startup graph.
 */
export const AGENT_ACCOUNT_PLATFORMS = ["claude", "codex"] as const;
export type AgentAccountPlatform = (typeof AGENT_ACCOUNT_PLATFORMS)[number];

export function isAgentAccountPlatform(value: unknown): value is AgentAccountPlatform {
  return (
    typeof value === "string" && (AGENT_ACCOUNT_PLATFORMS as readonly string[]).includes(value)
  );
}
