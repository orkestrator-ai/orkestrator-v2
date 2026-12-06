import { describe, expect, test } from "bun:test";
import type { ProviderSessionObservation } from "../agent-provider-contract.js";
import { answerUnattendedReviewerInteractions } from "../agent-branch-runner.js";
import type { BuildPipelineProvider } from "./provider.js";
import { observePipelinePass, startSessionObservation } from "./pass-observation.js";

describe("observePipelinePass", () => {
  test("starts the status read before the interaction snapshot and uses it", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        order.push("status");
        return { status: "running" };
      },
    };
    const result = await observePipelinePass({
      provider,
      sessionId: "s1",
      enforcePendingInteraction: async () => {
        order.push("interactions");
        return false;
      },
    });
    expect(order).toEqual(["status", "interactions"]);
    expect(result).toEqual({ handled: false, status: { status: "running" } });
  });

  test("a pass that ends on its interaction drops a failed status read without an unhandled rejection", async () => {
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        throw new Error("bridge reset");
      },
    };
    const result = await observePipelinePass({
      provider,
      sessionId: "s1",
      enforcePendingInteraction: async () => true,
    });
    expect(result).toEqual({ handled: true });
    // Let any rejection surface before the test ends.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test("a failed status read reaches the pass when it continues", async () => {
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        throw new Error("bridge reset");
      },
    };
    await expect(
      observePipelinePass({
        provider,
        sessionId: "s1",
        enforcePendingInteraction: async () => false,
      }),
    ).rejects.toThrow("bridge reset");
  });

  test("an OpenCode-style provider keeps its separate status read after enforcement", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => "idle" as const,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        order.push("status");
        return { status: "running" };
      },
    };
    const enforcePendingInteraction = async () => {
      order.push("interactions");
      return true;
    };
    expect(
      await observePipelinePass({ provider, sessionId: "s1", enforcePendingInteraction }),
    ).toEqual({ handled: true });
    expect(order).toEqual(["interactions"]);
    await observePipelinePass({
      provider,
      sessionId: "s1",
      enforcePendingInteraction: async () => {
        order.push("quiet interactions");
        return false;
      },
    });
    expect(order).toEqual(["interactions", "quiet interactions", "status"]);
  });

  test("a provider without observeSession keeps its status read after the snapshot", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => {
        order.push("status");
        return "idle" as const;
      },
    };
    expect(startSessionObservation({}, "s1")).toBeUndefined();
    const result = await observePipelinePass({
      provider,
      sessionId: "s1",
      enforcePendingInteraction: async () => {
        order.push("interactions");
        return false;
      },
    });
    expect(order).toEqual(["interactions", "status"]);
    expect(result).toEqual({ handled: false, status: { status: "idle" } });
  });
});

describe("answerUnattendedReviewerInteractions", () => {
  test("reports how many requests it answered, so a caller knows a status read beside it is stale", async () => {
    const resolved: string[] = [];
    const provider = {
      interactions: {
        listPendingInteractions: async () => ({
          requests: [{ id: "a", kind: "command-approval" }],
        }),
        resolveInteraction: async (_session: string, id: string) => {
          resolved.push(id);
          return { result: "applied" };
        },
      },
    } as unknown as BuildPipelineProvider;
    expect(await answerUnattendedReviewerInteractions(provider, "s1", async () => {})).toBe(1);
    expect(resolved).toEqual(["a"]);
    expect(
      await answerUnattendedReviewerInteractions({} as BuildPipelineProvider, "s1", async () => {}),
    ).toBe(0);
  });
});
