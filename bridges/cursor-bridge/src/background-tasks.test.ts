/**
 * Background sub-agents as background-task summaries on `/status`, in the
 * shape the backend's generic snapshot reader parses.
 */
import { expect, test } from "bun:test";
import { newSessionState } from "./agent-session.js";
import { publicStatus } from "./public.js";
import type { SessionState } from "./state.js";
import {
  DETACHED_SUBAGENT_NOTE,
  applyInteractionUpdate,
  settleBackgroundChildren,
} from "./translate.js";

function running(): SessionState {
  const state = newSessionState();
  state.status = "running";
  return state;
}

function launch(
  state: SessionState,
  callId: string,
  value: Record<string, unknown>,
  args: Record<string, unknown> = {},
): void {
  const toolCall = {
    type: "task",
    args: { description: `Child ${callId}`, prompt: "p", ...args },
  };
  applyInteractionUpdate(state, {
    type: "tool-call-started",
    callId,
    modelCallId: "m1",
    toolCall,
  });
  applyInteractionUpdate(state, {
    type: "tool-call-completed",
    callId,
    modelCallId: "m1",
    toolCall: { ...toolCall, result: { status: "success", value } },
  });
}

test("a background child is a running agent task, then a settled one when the parent ends", () => {
  const state = running();
  const before = Date.now();
  launch(
    state,
    "bg-1",
    { isBackground: true, backgroundReason: "agentRequest", agentId: "a1", durationMs: 3 },
    { subagentType: { kind: "explore" } },
  );

  const live = (publicStatus(state).backgroundTasks as Record<string, Record<string, unknown>>)[
    "bg-1"
  ];
  expect(live).toMatchObject({
    status: "running",
    taskType: "local_agent",
    toolUseId: "bg-1",
    description: "Child bg-1",
    cancellable: false,
  });
  expect(live!.startedAt).toBeGreaterThanOrEqual(before);
  expect(live).not.toHaveProperty("endedAt");

  settleBackgroundChildren(state);
  const settled = (publicStatus(state).backgroundTasks as Record<string, Record<string, unknown>>)[
    "bg-1"
  ]!;
  expect(settled).toMatchObject({
    status: "completed",
    summary: DETACHED_SUBAGENT_NOTE,
    cancellable: false,
  });
  // Settled minus started, not the launch's own 3 ms.
  expect(settled.durationMs).toBe((settled.endedAt as number) - (settled.startedAt as number));
});

test("a foreground child is not a background task", () => {
  const state = running();
  launch(state, "fg-1", { isBackground: false, backgroundReason: "unspecified" });
  expect(publicStatus(state)).not.toHaveProperty("backgroundTasks");
  settleBackgroundChildren(state);
  expect(publicStatus(state)).not.toHaveProperty("backgroundTasks");
});

test("a child whose card a trim removed still settles", () => {
  const state = running();
  launch(state, "bg-2", { isBackground: true, backgroundReason: "agentRequest" });
  state.messages = [];
  settleBackgroundChildren(state);
  expect(
    (publicStatus(state).backgroundTasks as Record<string, Record<string, unknown>>)["bg-2"],
  ).toMatchObject({ status: "completed" });
});
