import { describe, expect, test } from "bun:test";
import type { ProviderSessionObservation } from "../agent-provider-contract.js";
import { resolveUnattendedReviewerInteractions } from "../agent-branch-runner.js";
import type { BuildPipelineProvider } from "./provider.js";
import {
  observePipelinePass,
  observeUnattendedSession,
  startSessionObservation,
} from "./pass-observation.js";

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

describe("observeUnattendedSession", () => {
  test("starts the status read before answering and uses it when nothing was answered", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (
        _sessionId: string,
        options?: { fresh?: boolean },
      ): Promise<ProviderSessionObservation> => {
        order.push(options?.fresh ? "fresh status" : "status");
        return { status: "running" };
      },
    };
    const status = await observeUnattendedSession({
      provider,
      sessionId: "s1",
      answerInteractions: async () => {
        order.push("answers");
        return 0;
      },
    });
    expect(order).toEqual(["status", "answers"]);
    expect(status).toEqual({ status: "running" });
  });

  test("a poll that answered something reads the status again, fresh, after the answers", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (
        _sessionId: string,
        options?: { fresh?: boolean },
      ): Promise<ProviderSessionObservation> => {
        order.push(options?.fresh ? "fresh status" : "status");
        return { status: options?.fresh ? "idle" : "running" };
      },
    };
    const status = await observeUnattendedSession({
      provider,
      sessionId: "s1",
      answerInteractions: async () => {
        order.push("answers");
        return 2;
      },
    });
    expect(order).toEqual(["status", "answers", "fresh status"]);
    expect(status).toEqual({ status: "idle" });
  });

  test("a provider that cannot join keeps its status read after the answers", async () => {
    const order: string[] = [];
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => false,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        order.push("status");
        return { status: "running" };
      },
    };
    await observeUnattendedSession({
      provider,
      sessionId: "s1",
      answerInteractions: async () => {
        order.push("answers");
        return 1;
      },
    });
    expect(order).toEqual(["answers", "status"]);
  });

  test("a failed answer drops the started read without an unhandled rejection", async () => {
    const provider = {
      status: async () => "idle" as const,
      canJoinInteractionObservation: () => true,
      observeSession: async (): Promise<ProviderSessionObservation> => {
        throw new Error("bridge reset");
      },
    };
    await expect(
      observeUnattendedSession({
        provider,
        sessionId: "s1",
        answerInteractions: async () => {
          throw new Error("fence lost");
        },
      }),
    ).rejects.toThrow("fence lost");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("resolveUnattendedReviewerInteractions", () => {
  test("reports how many requests it answered, so a caller knows a status read beside it is stale", async () => {
    const resolved: string[] = [];
    const provider = {
      interactions: {
        listPendingInteractions: async () => ({
          requests: [{ id: "a", kind: "command-approval", createdAt: 1 }],
        }),
        resolveInteraction: async (_session: string, id: string) => {
          resolved.push(id);
          return { result: "applied" };
        },
      },
    } as unknown as BuildPipelineProvider;
    expect(await resolveUnattendedReviewerInteractions(provider, "s1", async () => {})).toBe(1);
    expect(resolved).toEqual(["a"]);
    expect(
      await resolveUnattendedReviewerInteractions(
        {} as BuildPipelineProvider,
        "s1",
        async () => {},
      ),
    ).toBe(0);
  });

  test("never dates an answer before a request the bridge's clock stamped ahead of ours", async () => {
    const createdAt = Date.now() + 60_000;
    const sent: number[] = [];
    const provider = {
      interactions: {
        listPendingInteractions: async () => ({
          requests: [{ id: "a", kind: "command-approval", createdAt }],
        }),
        resolveInteraction: async (
          _session: string,
          _id: string,
          resolution: { resolvedAt: number },
        ) => {
          sent.push(resolution.resolvedAt);
          return { result: "applied" };
        },
      },
    } as unknown as BuildPipelineProvider;
    await resolveUnattendedReviewerInteractions(provider, "s1", async () => {});
    expect(sent).toEqual([createdAt]);
  });
});
