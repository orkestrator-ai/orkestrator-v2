import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "./agent-platforms.js";
import type { HostMaintenanceSnapshot, HostTask } from "./host-maintenance.js";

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

/**
 * The tools a finished repair installed that this backend still does not use.
 * A backend switches to the new set by itself; it asks for a restart only when
 * it cannot, as one from before that did whenever a tool was added. The task is
 * kept across restarts, and such an older backend leaves the request in it, so
 * only a tool stated not to be in use is listed: one the backend has by now is
 * not, and neither is one whose status the snapshot does not give.
 */
export function toolsWaitingForRestart(
  snapshot: Pick<HostMaintenanceSnapshot, "tasks" | "tools">,
): string[] {
  const repair = snapshot.tasks["toolchain-repair"];
  if (repair?.state !== "succeeded" || repair.result?.restartRequired !== true) return [];
  const { versions } = repair.result;
  const installed = versions && typeof versions === "object" ? Object.keys(versions) : [];
  const unused = new Set(
    snapshot.tools?.filter((tool) => tool.source !== "managed").map((tool) => tool.name),
  );
  return installed.filter((name) => unused.has(name));
}

/**
 * When the machine tries a failed automatic install again, in milliseconds
 * since the epoch; null when it will not. The task outlives a restart, which
 * starts afresh, so a time that has passed says nothing.
 */
export function nextToolInstallAttempt(task: HostTask | null, now: number): number | null {
  const at = task?.state === "failed" ? task.result?.nextAttemptAt : undefined;
  const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
  return time > now ? time : null;
}
