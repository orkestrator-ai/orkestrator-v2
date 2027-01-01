import { describe, expect, test } from "bun:test";
import { continuedTurnFields, turnExecutionMode, withPlanModeGuard } from "./plan-mode-guard.js";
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

  test("Retry of a guarded Build turn builds, whatever mode the composer shows", () => {
    const retry = (lastTurn: Context["lastTurn"]) =>
      withPlanModeGuard(
        {
          environmentId: "env-1",
          agent: "claude",
          logicalSessionKey: "env-env-1:tab",
          prompt: "Continue",
          requestId: "retry",
          userInteraction: true,
          mode: "plan",
        },
        { environment: {}, lastTurn, failureRetry: true, commandName: undefined },
      );
    const failed = { requestId: "failed" };
    expect(retry({ ...failed, mode: "build", preventPlanMode: true })).toMatchObject({
      mode: "build",
      preventPlanMode: true,
    });
    // A turn that planned, or one a person could plan in, is retried as shown.
    expect(retry({ ...failed, mode: "plan", preventPlanMode: true }).mode).toBe("plan");
    const own = retry({ ...failed, mode: "build" });
    expect(own.mode).toBe("plan");
    expect(own.preventPlanMode).toBeUndefined();
  });
});

describe("turnExecutionMode", () => {
  const guard = { preventPlanMode: true } as const;

  test("a guarded turn nobody sent builds in a tab saved in Plan", () => {
    expect(turnExecutionMode(guard, "plan", false)).toBe("build");
    expect(turnExecutionMode(guard, "build", false)).toBe("build");
    expect(turnExecutionMode(guard, undefined, false)).toBeUndefined();
  });

  test("a person's turn, a goal's and an unguarded one keep the saved Plan", () => {
    expect(turnExecutionMode({ ...guard, userInteraction: true }, "plan", false)).toBe("plan");
    expect(turnExecutionMode({ ...guard, queuedByPerson: true }, "plan", false)).toBe("plan");
    expect(turnExecutionMode(guard, "plan", true)).toBe("plan");
    expect(turnExecutionMode({}, "plan", false)).toBe("plan");
  });

  test("a mode the turn names wins", () => {
    expect(turnExecutionMode({ ...guard, mode: "plan" }, "build", false)).toBe("plan");
    expect(turnExecutionMode({ mode: "build" }, "plan", false)).toBe("build");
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
