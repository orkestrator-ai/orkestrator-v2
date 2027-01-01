import { Data } from "effect";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { missingAgentToolMessage } from "@orkestrator/protocol/agent-tools";
import { lookUpCommand } from "./shell.js";

/**
 * An agent, terminal or model list needs a tool this machine does not have.
 * Code `agent-tool-missing` (`contract/ipc-error.ts`) with the platform whose
 * Settings section installs it; callers read it with `errorCode()`.
 */
export class AgentToolMissingError extends Data.TaggedError("AgentToolMissingError")<{
  readonly message: string;
  readonly platform: AgentPlatform;
}> {
  readonly code = "agent-tool-missing" as const;

  constructor(platform: AgentPlatform) {
    super({ platform, message: missingAgentToolMessage(platform) });
  }
}

/**
 * Refuses to start a bridge on a tool that is neither managed nor on PATH.
 * `executable` is what the platform's resolver gave: a path when managed, else
 * the bare name. A bridge started on a dead bare name would also keep it after
 * the tool is installed. Only a definite absence refuses: a PATH lookup that
 * stalled lets the launch go on.
 */
export async function assertAgentToolPresent(
  platform: "claude" | "codex",
  executable: string,
  lookUp: typeof lookUpCommand = lookUpCommand,
): Promise<void> {
  if (executable !== platform) return;
  if ((await lookUp(executable)) === "missing") throw new AgentToolMissingError(platform);
}
