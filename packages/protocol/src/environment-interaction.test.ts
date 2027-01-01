import { describe, expect, test } from "bun:test";
import {
  INTERACTIVE_INTERACTION_INSTRUCTION,
  TASK_INTERACTION_INSTRUCTION,
  interactionModePreventsPlanMode,
  isEnvironmentInteractionMode,
  NO_PLAN_MODE_INSTRUCTION,
  taskPlanModeProblem,
  turnPreventsPlanMode,
  withEnvironmentInteraction,
} from "./environment-interaction";
import { stripSystemInstructions, wrapSystemInstructions } from "./review-evidence-frames";

describe("withEnvironmentInteraction", () => {
  test("tells a task not to ask questions and to wait when finished", () => {
    const framed = withEnvironmentInteraction("Fix the login bug.", "task");
    expect(framed).toBe(
      `Fix the login bug.\n\n${wrapSystemInstructions(TASK_INTERACTION_INSTRUCTION)}`,
    );
    expect(TASK_INTERACTION_INSTRUCTION).toContain("do not ask the user questions");
    expect(TASK_INTERACTION_INSTRUCTION).toContain("then stop and wait");
  });

  test("tells an interactive environment it may ask the user questions", () => {
    const framed = withEnvironmentInteraction("Design the settings page.", "interactive");
    expect(framed).toBe(
      `Design the settings page.\n\n${wrapSystemInstructions(INTERACTIVE_INTERACTION_INSTRUCTION)}`,
    );
    expect(INTERACTIVE_INTERACTION_INSTRUCTION).toContain("Ask clarifying questions");
  });

  test("leaves the prompt unchanged without a mode or without text", () => {
    expect(withEnvironmentInteraction("Fix it.", undefined)).toBe("Fix it.");
    expect(withEnvironmentInteraction("", "task")).toBe("");
    expect(withEnvironmentInteraction("  ", "interactive")).toBe("  ");
  });

  test("does not add a second opening frame to a resent prompt", () => {
    for (const mode of ["task", "interactive"] as const) {
      const framed = withEnvironmentInteraction("Fix the build", mode);
      expect(withEnvironmentInteraction(framed, mode)).toBe(framed);
    }
  });

  test("shows the user only their own words in a transcript", () => {
    for (const mode of ["task", "interactive"] as const) {
      expect(stripSystemInstructions(withEnvironmentInteraction("Fix it.", mode))).toBe("Fix it.");
    }
  });
});

describe("isEnvironmentInteractionMode", () => {
  test("accepts only task and interactive", () => {
    expect(isEnvironmentInteractionMode("task")).toBe(true);
    expect(isEnvironmentInteractionMode("interactive")).toBe(true);
    expect(isEnvironmentInteractionMode("pipeline")).toBe(false);
    expect(isEnvironmentInteractionMode(undefined)).toBe(false);
    expect(isEnvironmentInteractionMode(true)).toBe(false);
  });
});

describe("Task environments and plan mode", () => {
  test("a task carries on without plan mode and can still hand over to its coordinator", () => {
    // Stored prompts are compared with this text, so its wording is exact.
    expect(NO_PLAN_MODE_INSTRUCTION).toBe(
      "Do not switch to plan mode or wait for a plan to be approved: plan as you go and carry on with the work.",
    );
    expect(TASK_INTERACTION_INSTRUCTION).toContain(
      `state the assumption in your final message and carry on. ${NO_PLAN_MODE_INSTRUCTION} This is about`,
    );
    expect(TASK_INTERACTION_INSTRUCTION).toContain("message the coordinator, end your turn");
    expect(INTERACTIVE_INTERACTION_INSTRUCTION).not.toContain("Do not switch to plan mode");
  });

  test("the sender decides outside Task and Interactive environments", () => {
    const guarded = (byPerson: boolean) =>
      ["task", "interactive", undefined, null].map((interactionMode) =>
        turnPreventsPlanMode({ interactionMode, byPerson }),
      );
    expect(guarded(true)).toEqual([true, false, false, false]);
    expect(guarded(false)).toEqual([true, false, true, true]);
  });

  test("only a Task environment binds every turn, a person's included", () => {
    expect(["task", "interactive", undefined].map(interactionModePreventsPlanMode)).toEqual([
      true,
      false,
      false,
    ]);
    expect(taskPlanModeProblem("task", "plan")).toContain("needs an Interactive environment");
    for (const [mode, conversation] of [
      ["task", "build"],
      ["task", undefined],
      ["interactive", "plan"],
      [undefined, "plan"],
    ])
      expect(taskPlanModeProblem(mode, conversation)).toBeNull();
  });
});
