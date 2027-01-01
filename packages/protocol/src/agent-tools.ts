import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "./agent-platforms.js";

/**
 * The managed tool each agent platform runs, by its name in
 * `HostToolStatus.name`, or null for a platform with no tool to install
 * (Cursor runs from its SDK). Kept here because the renderer does not load the
 * toolchain manifest; `tests/unit/version-drift.test.ts` compares the two.
 */
export const AGENT_PLATFORM_TOOLS: Readonly<Record<AgentPlatform, string | null>> = Object.freeze({
  claude: "claude",
  codex: "codex",
  cursor: null,
  grok: "grok",
  opencode: "opencode2",
  pi: "pi",
  antigravity: "antigravity",
});

/** What each platform's own section is called in the Settings menu. */
export const AGENT_PLATFORM_SETTINGS_LABELS: Readonly<Record<AgentPlatform, string>> =
  Object.freeze({
    claude: "Claude",
    codex: "Codex",
    cursor: "Cursor",
    grok: "Grok",
    opencode: "OpenCode",
    pi: "Pi",
    antigravity: "Antigravity",
  });

/**
 * What a user reads when an agent cannot start because its tool is missing.
 * The client may be another computer or a phone, so it never says "this
 * machine". Callers decide on the code (`agent-tool-missing`), not this text.
 */
export function missingAgentToolMessage(platform: AgentPlatform): string {
  return (
    `${AGENT_PLATFORM_LABELS[platform]} is not installed on the machine this runs on. ` +
    `To install it, open Settings → ${AGENT_PLATFORM_SETTINGS_LABELS[platform]}, ` +
    "choose that machine and select Install."
  );
}
