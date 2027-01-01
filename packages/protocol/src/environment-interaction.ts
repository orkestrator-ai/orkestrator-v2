/**
 * Whether the agent of a prompt environment may talk with the user.
 *
 * The create dialog offers three ways to start work, and each one fixes what
 * the agent is told about the user:
 *
 * - **Pipeline** creates a pipeline environment. It is never interactive:
 *   every stage prompt carries the unattended policy
 *   (`UNATTENDED_POLICY_INSTRUCTION` in `agent-interactions.ts`), and the
 *   pipeline runs through to a pull request without the user. Pipeline
 *   environments do not carry an interaction mode.
 * - **Task** (`"task"`) creates a prompt environment that is not interactive
 *   until its opening task is finished. The agent completes the prompt without
 *   asking questions, then stops and waits; the user's later messages are an
 *   ordinary interactive conversation. Its agent never switches itself into
 *   plan mode, on the opening turn or any later one, whoever sent it; a person
 *   still can, with the tab's own mode control. A coordinator's launch is a
 *   Task unless it asks for Interactive.
 * - **Interactive** (`"interactive"`) creates a prompt environment that is
 *   interactive from the start: the agent is told it may ask the user
 *   questions and check decisions with them while it works. It may use plan
 *   mode, and a plan it raises can be accepted by the user or by the
 *   coordinator that started the work.
 *
 * Outside Interactive, a turn no person sent is kept out of plan mode too, in
 * an environment of any kind or none: `turnPreventsPlanMode` is the rule.
 *
 * The mode reaches the agent as a system-instructions frame on the
 * environment's first native prompt or a prompt supplied at terminal launch.
 * Native transcripts strip the frame (`stripSystemInstructions`).
 */
import { wrapSystemInstructions } from "./review-evidence-frames.js";

export const ENVIRONMENT_INTERACTION_MODES = ["task", "interactive"] as const;
export type EnvironmentInteractionMode = (typeof ENVIRONMENT_INTERACTION_MODES)[number];

export function isEnvironmentInteractionMode(value: unknown): value is EnvironmentInteractionMode {
  return value === "task" || value === "interactive";
}

/**
 * The create dialog's three Build choices: `feature` is Pipeline, the others
 * are a prompt environment's interaction mode. A project remembers the last
 * one used (`RepositoryConfig.lastBuildIntent`).
 */
export const BUILD_INTENTS = ["feature", ...ENVIRONMENT_INTERACTION_MODES] as const;
export type BuildIntent = (typeof BUILD_INTENTS)[number];

export function isBuildIntent(value: unknown): value is BuildIntent {
  return value === "feature" || isEnvironmentInteractionMode(value);
}

/** Told to an agent whose turn carries the `preventPlanMode` guard. */
export const NO_PLAN_MODE_INSTRUCTION =
  "Do not switch to plan mode or wait for a plan to be approved: plan as you go and carry on with the work.";

export const TASK_INTERACTION_INSTRUCTION =
  "This environment was opened as a task. Complete the request above on your own: do not ask the user questions, ask for confirmation or wait for their input while you work. " +
  "Where something is ambiguous, choose the most reasonable interpretation, state the assumption in your final message and carry on. " +
  `${NO_PLAN_MODE_INSTRUCTION} ` +
  "This is about the user, not about a coordinator: if an Orkestrator coordinator gave you this work and you are blocked, or the brief has a planned hand-over, message the coordinator, end your turn and carry on when it answers. " +
  "When the task is finished, end with a short summary of what you did and anything left open, then stop and wait. " +
  "After that the user may continue the conversation, and from then on you may ask them questions and work with them interactively.";

export const INTERACTIVE_INTERACTION_INSTRUCTION =
  "This environment was opened for interactive work. The user is following along and can answer you while you work. " +
  "Ask clarifying questions when a requirement is ambiguous or a decision is genuinely theirs to make, and check in before large or hard-to-reverse changes, rather than guessing. " +
  "Treat the work as a collaboration with the user, not a task to finish unattended.";

export function environmentInteractionInstruction(mode: EnvironmentInteractionMode): string {
  return mode === "task" ? TASK_INTERACTION_INSTRUCTION : INTERACTIVE_INTERACTION_INSTRUCTION;
}

/**
 * Whether this environment's agent must stay out of plan mode on every turn,
 * a person's included. Only a Task is bound this way; `turnPreventsPlanMode`
 * is the rule for one turn, and covers every other kind.
 */
export function interactionModePreventsPlanMode(mode: unknown): boolean {
  return mode === "task";
}

/**
 * Whether one Build turn carries the `preventPlanMode` guard, which refuses an
 * agent that tries to switch itself into plan mode. The one place that decides
 * it, from who sent the turn and the environment's interaction mode:
 *
 * | Environment                          | A person's turn | Any other turn |
 * | ------------------------------------ | --------------- | -------------- |
 * | Task                                 | guarded         | guarded        |
 * | Interactive                          | may plan        | may plan       |
 * | No mode (a pipeline's, older, CLI)   | may plan        | guarded        |
 *
 * `byPerson` is true only for a turn a person wrote or chose in the app. A
 * coordinator, a schedule, a workflow, mail from another agent and a turn
 * Orkestrator resends on its own are not: nobody is waiting to approve a plan.
 * A turn asked to plan (`mode: "plan"`) is not a Build turn and never carries
 * the guard.
 */
export function turnPreventsPlanMode(turn: {
  interactionMode: unknown;
  byPerson: boolean;
}): boolean {
  return (
    interactionModePreventsPlanMode(turn.interactionMode) ||
    (!turn.byPerson && turn.interactionMode !== "interactive")
  );
}

/** Why a launch or prompt may not ask a Task environment to plan. */
export const TASK_PLAN_MODE_REFUSAL =
  "Plan mode needs an Interactive environment: the agent in a Task environment works without plan mode. Use interactionMode interactive to plan, or leave out conversationMode plan. Nothing was started.";

/** The refusal above when `mode` and `conversationMode` ask for both, else null. */
export function taskPlanModeProblem(mode: unknown, conversationMode: unknown): string | null {
  return interactionModePreventsPlanMode(mode) && conversationMode === "plan"
    ? TASK_PLAN_MODE_REFUSAL
    : null;
}

/** Test for the exact instruction frame appended by the dispatcher. */
export function hasEnvironmentInteractionFrame(
  prompt: string,
  mode: EnvironmentInteractionMode,
): boolean {
  const frame = wrapSystemInstructions(environmentInteractionInstruction(mode));
  return prompt === frame || prompt.endsWith(`\n\n${frame}`);
}

/**
 * The opening prompt with the interaction mode's instructions appended as one
 * system-instructions frame. An attachment can be the entire opening request.
 * A launch with neither text nor attachments waits for the first user turn.
 */
export function withEnvironmentInteraction(
  prompt: string,
  mode: EnvironmentInteractionMode | undefined,
  hasAttachments = false,
): string {
  if (!mode) return prompt;
  if (!prompt.trim() && !hasAttachments) return prompt;
  if (hasEnvironmentInteractionFrame(prompt, mode)) return prompt;
  const frame = wrapSystemInstructions(environmentInteractionInstruction(mode));
  return prompt.trim() ? `${prompt}\n\n${frame}` : frame;
}
