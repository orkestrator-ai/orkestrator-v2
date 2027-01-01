import {
  interactionModePreventsPlanMode,
  turnPreventsPlanMode,
} from "@orkestrator/protocol/environment-interaction";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { paneLayoutLeaves, type StorageService } from "../storage/index.js";

const log = createLogger("tmux");

/**
 * The plan mode guard of one prompt, for a tab whose Claude started without
 * the rule because a person opened it. Files in the session's hook directory,
 * so a backend restart loses nothing:
 *
 * - `armed`: written just before an automated prompt is typed.
 * - `active`: the hook script renames `armed` to it when Claude takes that
 *   prompt (`UserPromptSubmit`). While it is there, the `EnterPlanMode` hook
 *   refuses. The next prompt that was not armed, a person's, removes it.
 */
export const PLAN_MODE_GUARD_FILES = {
  armed: "plan-mode-guard.armed",
  active: "plan-mode-guard",
} as const;

/** The hook script's own event: Claude asks to enter plan mode. */
export const ENTER_PLAN_MODE_HOOK_KIND = "EnterPlanMode";

/** What the agent is told. Plain ASCII without quotes: the hook script prints it as JSON. */
export const ENTER_PLAN_MODE_REFUSAL =
  "Plan mode is not available for this request: nobody is waiting to approve a plan. Carry on with the work without it.";

/**
 * Thrown by an automated submission to a tab a person set to Plan, before
 * anything was typed: Claude would plan and wait for an approval, and leaving
 * Plan for it would lose the person's choice.
 */
export class TmuxSubmitHeldByPlanModeError extends Error {
  override readonly name = "TmuxSubmitHeldByPlanModeError";
  constructor() {
    super("This tab is in Plan mode; nothing was typed");
  }
}

/** True for {@link TmuxSubmitHeldByPlanModeError}, including across a rethrow that kept its name. */
export function isTmuxSubmitHeldByPlanMode(error: unknown): boolean {
  return error instanceof Error && error.name === "TmuxSubmitHeldByPlanModeError";
}

/**
 * Whether this tab's Claude starts without the tool that enters plan mode: in
 * a Task environment, and in any tab a coordinator or an unattended launch
 * opened (`ensureTerminalJobTab` records that on the tab). The CLI takes the
 * rule when it starts, so the tab's record is what a later restart reads.
 */
export async function tmuxTabPreventsPlanMode(
  storage: Pick<StorageService, "getEnvironment" | "getPaneLayout">,
  environmentId: string,
  tabId: string,
): Promise<boolean> {
  const environment = await storage.getEnvironment(environmentId);
  if (interactionModePreventsPlanMode(environment?.interactionMode)) return true;
  try {
    const layout = await storage.getPaneLayout(environmentId);
    return paneLayoutLeaves(layout?.root)
      .flatMap((leaf) => leaf.tabs)
      .some((tab) => tab.id === tabId && tab.preventPlanMode === true);
  } catch (error) {
    // Who opened the tab is unknown. It starts all the same, under the rule of
    // a tab nobody is watching: work that stops on a plan is worse than a
    // person's agent that cannot switch itself to plan mode until a restart.
    log.warn("plan-mode.tab-read-failed", { error: formatLogError(error, { message: false }) });
    return turnPreventsPlanMode({
      interactionMode: environment?.interactionMode,
      byPerson: false,
    });
  }
}
