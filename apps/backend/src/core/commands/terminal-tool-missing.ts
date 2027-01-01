import { missingAgentToolMessage } from "@orkestrator/protocol/agent-tools";
import { lookUpCommand } from "../shell.js";
import { quoteShell, resolveManagedBinary } from "./agent-support.js";
import type { CommandContext } from "./context.js";

/**
 * The agents whose terminal tab runs a bare command name
 * (`buildTerminalAgentLaunchCommand`). OpenCode's tab is not here: it runs the
 * managed binary by path and has its own notice (`opencode2/terminal-launch.ts`).
 */
const AGENT_COMMAND = /^(claude|codex|pi|grok)(?=\s|$)/;

/**
 * `line`, led by where to install the agent when this backend finds its
 * command neither in the managed set nor on PATH. The shell checks again
 * before printing: a login shell can add directories this process does not
 * have, and a user may have an alias or a function of that name. The line
 * itself always runs, unchanged. POSIX shells and fish read the same form.
 * Synchronous when there is nothing to look up, so an ordinary launch is
 * written at once.
 */
export function withMissingToolNotice(
  context: Pick<CommandContext, "appRoot" | "resourceRoot" | "toolchainBinDir">,
  line: string,
  lookUp: typeof lookUpCommand = lookUpCommand,
): string | Promise<string> {
  const command = AGENT_COMMAND.exec(line)?.[1] as "claude" | "codex" | "pi" | "grok" | undefined;
  if (!command || resolveManagedBinary(context, command)) return line;
  return lookUp(command).then((found) => {
    if (found !== "missing") return line;
    const notice = quoteShell(missingAgentToolMessage(command));
    return `command -v ${command} >/dev/null 2>&1 || printf '%s\\n' ${notice}; ${line}`;
  });
}
