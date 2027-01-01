import { describe, expect, test } from "bun:test";
import { sessionPromptMode } from "./actions-sessions.js";
import type { ResolvedSession } from "./sessions.js";

/** A tab whose agent switched itself to plan mode: only the live projection says so. */
function resolve(options: {
  interactionMode?: "task" | "interactive";
  chosen?: "plan" | "build";
  requested?: "plan" | "build";
}) {
  return sessionPromptMode(
    {
      command: {
        nativeAgents: {
          cachedProjectionSnapshot: () => ({ composer: { selectedModeId: "plan" } }),
        },
      } as never,
    },
    {
      environment: { id: "env-1", interactionMode: options.interactionMode },
      agent: "claude",
      logicalSessionKey: "env-env-1:tab",
      record: options.chosen ? { controls: { mode: options.chosen } } : null,
    } as unknown as ResolvedSession,
    options.requested,
  );
}

describe("the mode of a prompt that names none", () => {
  test("an agent's own switch to plan mode is continued only in an Interactive environment", () => {
    expect(resolve({})).toBe("build");
    expect(resolve({ interactionMode: "task" })).toBe("build");
    expect(resolve({ interactionMode: "interactive" })).toBe("plan");
  });

  test("a mode the caller named or a person set in the tab is kept", () => {
    expect(resolve({ requested: "plan" })).toBe("plan");
    expect(resolve({ chosen: "plan" })).toBe("plan");
    expect(resolve({ interactionMode: "interactive", chosen: "build" })).toBe("build");
  });
});
