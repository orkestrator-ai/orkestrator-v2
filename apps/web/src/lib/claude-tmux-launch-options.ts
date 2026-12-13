import type { ClaudeEffortLevel, ClaudeModel } from "@/lib/claude-types";

const EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The model, effort and speed a backend-launched Claude tmux tab starts with.
 *
 * The tab's own picker resolves the same way (`ClaudeTmuxChatTab`): an explicit
 * launch option, else the configured Claude model, mapped onto the tmux
 * catalogue; the effort the tab's store holds (or `DEFAULT_EFFORT`), lowered to
 * one the model supports. Resolving here, before `start_tab_launch`, keeps the
 * running CLI and the picker that hydrates from the tab in agreement instead
 * of leaving Claude on its own defaults.
 */
export async function resolveClaudeTmuxLaunchOptions(input: {
  model?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  configuredModel?: string;
  sdkModels: ClaudeModel[];
}): Promise<{ model: string; reasoningEffort?: ClaudeEffortLevel; fastMode: boolean }> {
  // Loaded on demand: the helpers live with the tab, which the container
  // otherwise loads lazily.
  const {
    DEFAULT_EFFORT,
    fallbackEffort,
    getTmuxModel,
    resolveTmuxModelPreference,
    supportedEffortLevels,
    tmuxModelList,
  } = await import("@/components/claude/ClaudeTmuxChatTab.parts");
  const models = tmuxModelList(input.sdkModels);
  const model = resolveTmuxModelPreference(input.model ?? input.configuredModel, models);
  const selected = getTmuxModel(model, models);
  const options = supportedEffortLevels(selected);
  const requested =
    input.reasoningEffort && EFFORT_LEVELS.includes(input.reasoningEffort)
      ? (input.reasoningEffort as ClaudeEffortLevel)
      : DEFAULT_EFFORT;
  const reasoningEffort =
    options.length === 0
      ? undefined
      : options.includes(requested)
        ? requested
        : fallbackEffort(options);
  return {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    fastMode: input.fastMode === true && selected.supportsFastMode !== false,
  };
}
