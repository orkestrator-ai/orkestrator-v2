import { describe, expect, mock, test } from "bun:test";
import type { AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
import type { AgentPendingInteractionSummary } from "@orkestrator/protocol/agent-registry";
import { nativeRegistryPending } from "./registry-pending.js";

const inline: AgentPendingInteractionSummary = {
  interactionId: "async-question:q-1",
  kind: "question",
  label: "Question for you",
  count: 2,
  since: 1_000,
};

function parked(): AgentInteractionRequest {
  return {
    version: 1,
    id: "approval-1",
    provider: "claude",
    kind: "command-approval",
    origin: "interactive-native",
    sessionId: "provider-1",
    state: "pending",
    revision: 1,
    presentation: { title: "Run the tests", questions: [] },
    createdAt: 500,
    updatedAt: 500,
  } as unknown as AgentInteractionRequest;
}

function source(input: {
  turn: "working" | "waiting" | "idle";
  inline?: AgentPendingInteractionSummary;
  requests?: AgentInteractionRequest[] | null;
}) {
  const sessionPendingInteractions = mock(async () => input.requests ?? null);
  return {
    native: {
      sessionInlineQuestion: () => input.inline,
      sessionTurnActivitySnapshot: () => input.turn,
      sessionPendingInteractions,
    },
    sessionPendingInteractions,
  };
}

describe("nativeRegistryPending", () => {
  test("an inline-only question answers without a provider read", async () => {
    for (const turn of ["working", "idle"] as const) {
      const { native, sessionPendingInteractions } = source({ turn, inline });
      expect(await nativeRegistryPending(native as never, "env-1", "codex", "tab")).toEqual(inline);
      expect(sessionPendingInteractions).not.toHaveBeenCalled();
    }
  });

  test("a waiting turn leads with its parked request and counts both kinds", async () => {
    const { native } = source({ turn: "waiting", inline, requests: [parked()] });
    expect(await nativeRegistryPending(native as never, "env-1", "claude", "tab")).toMatchObject({
      interactionId: "approval-1",
      count: 3,
    });
  });

  test("a waiting turn reports its parked request alone, or the inline question when none is parked", async () => {
    const blocking = source({ turn: "waiting", requests: [parked()] });
    expect(
      await nativeRegistryPending(blocking.native as never, "env-1", "claude", "tab"),
    ).toMatchObject({ interactionId: "approval-1", count: 1 });

    const unread = source({ turn: "waiting", inline, requests: null });
    expect(await nativeRegistryPending(unread.native as never, "env-1", "claude", "tab")).toEqual(
      inline,
    );
  });

  test("nothing pending reports nothing", async () => {
    const { native } = source({ turn: "working" });
    expect(await nativeRegistryPending(native as never, "env-1", "claude", "tab")).toBeUndefined();
  });
});
