import { describe, expect, test } from "bun:test";
import { continuedTurnFields, withPlanModeGuard } from "./plan-mode-guard.js";
import type { DispatchNativeAgentPromptInput } from "./service-shared.js";

type Context = Parameters<typeof withPlanModeGuard>[1];

function guarded(
  input: Partial<DispatchNativeAgentPromptInput> = {},
  context: Partial<Context> = {},
): boolean {
  return (
    withPlanModeGuard(
      {
        environmentId: "env-1",
        agent: "claude",
        logicalSessionKey: "env-env-1:tab",
        prompt: "Work",
        requestId: "request-1",
        ...input,
      },
      {
        environment: {},
        lastTurn: undefined,
        failureRetry: false,
        commandName: undefined,
        ...context,
      },
    ).preventPlanMode === true
  );
}

describe("withPlanModeGuard", () => {
  test("guards a turn nobody typed, and leaves a person's alone", () => {
    expect(guarded()).toBe(true);
    expect(guarded({ mode: "build" })).toBe(true);
    expect(guarded({ userInteraction: true })).toBe(false);
    expect(guarded({ queuedByPerson: true })).toBe(false);
  });

  test("a Task guards a person's turn too; an Interactive environment guards nobody's", () => {
    const task = { environment: { interactionMode: "task" as const } };
    const interactive = { environment: { interactionMode: "interactive" as const } };
    expect(guarded({ userInteraction: true }, task)).toBe(true);
    expect(guarded({}, interactive)).toBe(false);
    // A caller that asks for the guard itself, as Resolve does, gets it anywhere.
    expect(guarded({ preventPlanMode: true }, interactive)).toBe(true);
  });

  test("a turn asked to plan, by mode or by command, is not guarded", () => {
    expect(guarded({ mode: "plan" })).toBe(false);
    expect(guarded({}, { commandName: "/plan" })).toBe(false);
    expect(guarded({}, { commandName: "plan" })).toBe(false);
    expect(guarded({}, { commandName: "/planning" })).toBe(true);
    expect(guarded({}, { commandName: "/plan", environment: { interactionMode: "task" } })).toBe(
      true,
    );
  });

  test("a conversation with no environment keeps the policy it was given", () => {
    expect(guarded({}, { environment: null })).toBe(false);
  });

  test("Retry repeats the failed turn, so it keeps that turn's guard", () => {
    const retry = (preventPlanMode: boolean, environment: Context["environment"] = {}) =>
      guarded(
        { userInteraction: true },
        {
          environment,
          failureRetry: true,
          lastTurn: { requestId: "failed", ...(preventPlanMode ? { preventPlanMode } : {}) },
        },
      );
    expect(retry(true)).toBe(true);
    expect(retry(false)).toBe(false);
    expect(retry(true, { interactionMode: "interactive" })).toBe(true);
    expect(retry(false, { interactionMode: "task" })).toBe(true);
  });
});

test("a continuation takes its guard and its owner from the turn it continues", () => {
  expect(continuedTurnFields(undefined)).toEqual({});
  expect(continuedTurnFields({ preventPlanMode: true })).toEqual({ preventPlanMode: true });
  expect(continuedTurnFields({ userInteraction: true })).toEqual({ queuedByPerson: true });
  // A Resolve tab's guarded turn that a person steered is both.
  expect(continuedTurnFields({ preventPlanMode: true, userInteraction: true })).toEqual({
    preventPlanMode: true,
    queuedByPerson: true,
  });
});
