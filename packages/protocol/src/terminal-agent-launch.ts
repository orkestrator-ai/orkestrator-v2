import { isAgentPlatform, type AgentPlatform } from "./agent-platforms.js";
import { claudeCliReasoningSelection } from "./claude-model-catalog.js";

export type TerminalAgentTabType = AgentPlatform | "plain";

/**
 * PTY-backed tab types `launch_terminal_job` can start a shell for. Cursor and
 * Antigravity have no terminal mode, and `claude-tmux` tabs are started by tmux rather than a
 * PTY, so neither is listed. The backend validates against this predicate and
 * the renderer uses it to decide which launched tabs it may restart, so a new
 * agent platform becomes restartable everywhere at once.
 */
export type LaunchableTerminalJobTabType =
  Exclude<AgentPlatform, "cursor" | "antigravity"> | "plain";

export function isLaunchableTerminalJobTabType(
  value: unknown,
): value is LaunchableTerminalJobTabType {
  return (
    value === "plain" || (isAgentPlatform(value) && value !== "cursor" && value !== "antigravity")
  );
}

/**
 * Environment every OpenCode process Orkestrator starts must carry.
 *
 * OpenCode 1.19 checks for updates from the TUI and offers `/update`, which can
 * install OpenCode 2 over the pinned 1.x binary (in a container that binary
 * sits in `~/.opencode/bin`, which OpenCode treats as a curl install). OpenCode
 * 2's server API is incompatible with the v2 SDK client the backend uses, so a
 * one-click upgrade would break every native OpenCode session. With this set
 * the TUI never checks or announces an update; `/update` stays reachable from
 * the command palette as a deliberate user action.
 */
export const OPENCODE_PINNED_RUNTIME_ENV = Object.freeze({
  OPENCODE_DISABLE_AUTOUPDATE: "1",
});

/**
 * Environment for the managed, pinned `claude` Orkestrator starts on the host.
 *
 * Claude Code checks for and installs updates in the background. The managed
 * binary is the version the Agent SDK pin was qualified with, and a newer one
 * belongs to the next Orkestrator release, so its background updater is off.
 * `DISABLE_AUTOUPDATER` also stops plugin auto-updates; `FORCE_AUTOUPDATE_PLUGINS`
 * keeps those, which belong to the user. A `claude` found on PATH is the
 * user's own install and is left to update itself.
 */
export const CLAUDE_PINNED_RUNTIME_ENV = Object.freeze({
  DISABLE_AUTOUPDATER: "1",
  FORCE_AUTOUPDATE_PLUGINS: "1",
});

function shellArg(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
  return `"${escaped}"`;
}

/** The inverse of {@link shellArg}: the four characters it escapes, unescaped. */
function unquoteShellArg(quoted: string): string {
  return quoted.replace(/\\([\\"$`])/g, "$1");
}

// A double-quoted shellArg: any character but `"` and `\`, or one escaped by it.
const QUOTED_ARG = String.raw`"((?:[^"\\]|\\[\\"$\x60])*)"`;
const OPENCODE_LAUNCH_PATTERN = new RegExp(
  "^" +
    Object.entries(OPENCODE_PINNED_RUNTIME_ENV)
      .map(([name, value]) => `${name}=${value} `)
      .join("") +
    `opencode(?: --model ${QUOTED_ARG})?(?: --prompt ${QUOTED_ARG})?(\\r?\\n)?$`,
);

/**
 * The model and prompt of a launch line {@link buildTerminalAgentLaunchCommand}
 * produced for an OpenCode tab, or null for anything else (including a line a
 * user typed with other flags). The backend reads it to start the same tab on
 * OpenCode 2, whose TUI takes no `--model` (`opencode2/terminal-launch.ts`).
 */
export function parseTerminalOpenCodeLaunchCommand(
  data: string,
): { model?: string; initialPrompt?: string; lineEnding: string } | null {
  const match = OPENCODE_LAUNCH_PATTERN.exec(data);
  if (!match) return null;
  const [, model, initialPrompt, lineEnding] = match;
  const launch = {
    ...(model !== undefined ? { model: unquoteShellArg(model) } : {}),
    ...(initialPrompt !== undefined ? { initialPrompt: unquoteShellArg(initialPrompt) } : {}),
    lineEnding: lineEnding ?? "",
  };
  // Shape alone also accepts shell expansions the builder would have escaped.
  // Rewriting those would turn an expression into literal prompt/model text.
  return data ===
    `${buildTerminalAgentLaunchCommand({ tabType: "opencode", ...launch })}${launch.lineEnding}`
    ? launch
    : null;
}

/**
 * Takes the tool Claude uses to enter plan mode away. One argument with `=`:
 * the flag is variadic, and a separate value would swallow the prompt after it.
 */
export const CLAUDE_NO_PLAN_MODE_ARG = "--disallowedTools=EnterPlanMode";

const CLAUDE_LAUNCH_PREFIX = "claude --dangerously-skip-permissions";

/** Whether this is a Claude line from {@link buildTerminalAgentLaunchCommand} that names no model. */
export function isDefaultModelClaudeLaunch(data: string): boolean {
  if (!data.startsWith(CLAUDE_LAUNCH_PREFIX)) return false;
  const rest = data.slice(CLAUDE_LAUNCH_PREFIX.length);
  // The builder puts the model first, so a prompt that mentions the flag is not one.
  return /^(?:\s|$)/.test(rest) && !rest.startsWith(" --model ");
}

/** Name a model on a Claude line that {@link isDefaultModelClaudeLaunch} accepts. */
export function withClaudeLaunchModel(data: string, model: string): string {
  return (
    CLAUDE_LAUNCH_PREFIX + " --model " + shellArg(model) + data.slice(CLAUDE_LAUNCH_PREFIX.length)
  );
}

/** Build the exact one-shot command used to start an agent inside a PTY. */
export function buildTerminalAgentLaunchCommand(options: {
  tabType: TerminalAgentTabType;
  initialPrompt?: string;
  model?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  /** `turnPreventsPlanMode`: Claude's own switch to plan mode is off; Shift+Tab still works. */
  preventPlanMode?: boolean;
}): string | null {
  const { tabType, initialPrompt, model, reasoningEffort, fastMode } = options;
  const hasExplicitModel = !!model && model !== "default";

  if (tabType === "claude") {
    const args = [CLAUDE_LAUNCH_PREFIX];
    const claudeReasoning = claudeCliReasoningSelection(reasoningEffort);
    if (hasExplicitModel) args.push("--model", shellArg(model));
    if (claudeReasoning.effort) {
      args.push("--effort", shellArg(claudeReasoning.effort));
    }
    if (typeof fastMode === "boolean" || claudeReasoning.ultracode) {
      args.push(
        "--settings",
        shellArg(
          JSON.stringify({
            ...(typeof fastMode === "boolean" ? { fastMode } : {}),
            ...(claudeReasoning.ultracode ? { ultracode: true } : {}),
          }),
        ),
      );
    }
    if (options.preventPlanMode) args.push(CLAUDE_NO_PLAN_MODE_ARG);
    if (initialPrompt) args.push(shellArg(initialPrompt));
    return args.join(" ");
  }

  if (tabType === "opencode") {
    // The PTY is a shared interactive shell, so the variable rides on the
    // command itself rather than on the terminal's environment.
    const args = [
      ...Object.entries(OPENCODE_PINNED_RUNTIME_ENV).map(([name, value]) => `${name}=${value}`),
      "opencode",
    ];
    if (hasExplicitModel) args.push("--model", shellArg(model));
    if (initialPrompt) args.push("--prompt", shellArg(initialPrompt));
    return args.join(" ");
  }

  if (tabType === "codex") {
    const args = ["codex"];
    if (hasExplicitModel) args.push("--model", shellArg(model));
    if (reasoningEffort) {
      args.push("--config", shellArg(`model_reasoning_effort="${reasoningEffort}"`));
    }
    if (typeof fastMode === "boolean") {
      args.push("--config", shellArg(`service_tier="${fastMode ? "priority" : "default"}"`));
    }
    if (initialPrompt) args.push(shellArg(initialPrompt));
    return args.join(" ");
  }

  if (tabType === "pi") {
    const args = ["pi"];
    if (hasExplicitModel) {
      const separator = model.indexOf("/");
      if (separator > 0) {
        args.push("--provider", shellArg(model.slice(0, separator)));
        args.push("--model", shellArg(model.slice(separator + 1)));
      } else {
        args.push("--model", shellArg(model));
      }
    }
    if (reasoningEffort && reasoningEffort !== "default") {
      args.push("--thinking", shellArg(reasoningEffort));
    }
    if (initialPrompt) args.push(shellArg(initialPrompt));
    return args.join(" ");
  }

  if (tabType === "cursor" || tabType === "antigravity") return null;
  if (tabType === "grok") return "grok";
  return null;
}
