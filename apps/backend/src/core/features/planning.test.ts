import { describe, expect, test } from "bun:test";
import { ACCEPTANCE_CRITERIA_RULE } from "@orkestrator/protocol/ticket-sections";
import { linkFeatureTickets } from "./tickets.js";
import { WorkflowResultService } from "../workflows/result-service.js";
import { WorkflowResultRollout } from "../workflows/result-rollout.js";
import { ProviderSessionFailedError } from "../build-pipeline/provider.js";
import { FeaturePlanningService } from "./planning.js";
import {
  FakeProvider,
  HEAD,
  PLANNER_REPLY,
  STORY_REPLY,
  addProject,
  fakeGit,
  harness,
} from "./planning-test-support.js";

describe("FeaturePlanningService", () => {
  test("applies the Codex model, reasoning, and Fast defaults to planning turns", async () => {
    const context = await harness({
      invoke:
        () =>
        async <T>(command: string) => {
          if (command === "get_native_agent_model_catalog") {
            return [
              {
                id: "gpt-5.6-sol",
                name: "GPT-5.6 Sol",
                platform: "codex",
                supportsSpeed: true,
              },
            ] as T;
          }
          return undefined as T;
        },
    });
    try {
      const config = await context.storage.loadConfig();
      config.global.agentSettings = {
        platforms: {
          codex: { model: "gpt-5.6-sol", reasoningEffort: "high", fastMode: true },
        },
      };
      await context.storage.saveConfig(config);
      context.provider.statusState = "missing";

      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      expect(context.provider.createOptions[0]).toMatchObject({
        model: "gpt-5.6-sol",
        effort: "high",
        fastMode: true,
      });
      expect(context.provider.sends[0]).toMatchObject({
        model: "gpt-5.6-sol",
        effort: "high",
        fastMode: true,
      });
    } finally {
      await context.dispose();
    }
  });

  test("uses the durable tool result while preserving the assistant prose", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      expect(record.resultTransport).toBe("tool-v1");
      expect(context.provider.sends[0]?.prompt).toContain("submit_feature_plan_state");
      expect(context.provider.sends[0]?.agentMcp).toEqual({
        url: "http://127.0.0.1:1234/mcp",
        token: "test-token",
      });
      await context.workflowResults!.submit(
        { environmentId: "env-1", projectId: "project-1" },
        record.requestId!,
        {
          phase: "confirming",
          title: "Bulk export",
          summary: "Export every report as CSV",
        },
      );
      context.provider.reply("The export plan is ready for confirmation.");

      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const settled = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(context.provider.settleCalls).toEqual([
        { sessionId: "session-existing", requestId: record.requestId! },
      ]);
      expect(settled?.planning).toBeUndefined();
      expect(settled?.status).toBe("confirming");
      expect(settled?.title).toBe("Bulk export");
      expect(settled?.messages.at(-1)?.content).toBe("The export plan is ready for confirmation.");
    } finally {
      await context.dispose();
    }
  });

  test("a planning turn's artifact grant belongs to its own chat and ends with the turn", async () => {
    const begun: Array<Record<string, unknown>> = [];
    const settled: string[][] = [];
    const artifactDispatch = {
      beginTurn: (input: { turnId: string } & Record<string, unknown>) => {
        begun.push(input);
        return { grant: `oag1.grant-${input.turnId}` };
      },
      settleTurn: (environmentId: string, conversationKey: string, turnId: string) => {
        settled.push([environmentId, conversationKey, turnId]);
      },
    };
    const context = await harness({ toolMode: true, serviceOptions: { artifactDispatch } });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      const conversationKey = `feature-planning:${context.featureId}`;
      expect(begun).toEqual([
        {
          environmentId: "env-1",
          projectId: "project-1",
          conversationKey,
          turnId: record.requestId,
          providerSessionId: "session-existing",
          needsGrant: true,
        },
      ]);
      // The bridge gets an artifact-only server beside the attempt's result
      // server; the result credential itself is unchanged.
      expect(context.provider.sends[0]?.agentMcp).toEqual({
        url: "http://127.0.0.1:1234/mcp",
        token: "test-token",
        artifacts: { token: `oag1.grant-${record.requestId}` },
      });
      await context.workflowResults!.submit(
        { environmentId: "env-1", projectId: "project-1" },
        record.requestId!,
        { phase: "confirming", title: "Bulk export", summary: "Export every report as CSV" },
      );
      context.provider.reply("The export plan is ready for confirmation.");
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(settled).toContainEqual(["env-1", conversationKey, record.requestId!]);
    } finally {
      await context.dispose();
    }
  });

  test("a story refinement publishes into that story's own chat", async () => {
    const begun: Array<{ conversationKey?: unknown }> = [];
    const context = await harness({
      toolMode: true,
      withStory: true,
      serviceOptions: {
        artifactDispatch: {
          beginTurn: (input) => {
            begun.push(input);
            return { grant: "oag1.story-grant" };
          },
          settleTurn: () => undefined,
        },
      },
    });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten it" });
      expect(begun.map((input) => input.conversationKey)).toEqual([
        `feature-planning:${context.featureId}:story:story-1`,
      ]);
    } finally {
      await context.dispose();
    }
  });

  test("a rejected submission is corrected and settled with no view mounted", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      const scope = { environmentId: "env-1", projectId: "project-1" };

      // Nothing below mounts or activates a renderer. The controller is the
      // only thing advancing the turn.
      const rejected = await context.workflowResults!.submit(scope, record.requestId!, {
        phase: "confirming",
        title: 42,
        summary: "",
      });
      expect(rejected).toMatchObject({ ok: false, error: { code: "invalid_result" } });

      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.resultSubmission).toBe("correcting");

      await context.workflowResults!.submit(scope, record.requestId!, {
        phase: "confirming",
        title: "Bulk export",
        summary: "Export every report as CSV",
      });
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.resultSubmission).toBe("received");

      context.provider.reply("The export plan is ready for confirmation.");
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const settled = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(settled?.planning).toBeUndefined();
      expect(settled?.title).toBe("Bulk export");
      // Acceptance and workflow completion stay distinct: the slot is consumed
      // exactly once and its payload no longer exists to be applied again.
      expect(await context.workflowResults!.structured(record.requestId!)).toBeNull();
      expect(await context.workflowResults!.status(scope, record.requestId!)).toMatchObject({
        lifecycle: "consumed",
        completion: "completed",
      });
    } finally {
      await context.dispose();
    }
  });

  test("an accepted result submitted while the turn is in flight survives a restart", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      await context.workflowResults!.submit(
        { environmentId: "env-1", projectId: "project-1" },
        record.requestId!,
        { phase: "confirming", title: "Bulk export", summary: "Export every report as CSV" },
      );

      // A fresh service instance over the same durable state stands in for the
      // backend restarting between acceptance and consumption.
      const restarted = new WorkflowResultService(context.dataDir);
      expect(await restarted.structured(record.requestId!)).toMatchObject({ ok: true });
      restarted.closeStorage();

      context.provider.reply("The export plan is ready for confirmation.");
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.title).toBe(
        "Bulk export",
      );
    } finally {
      await context.dispose();
    }
  });

  test("a turn accepted without any prose still settles rather than waiting forever", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      await context.workflowResults!.submit(
        { environmentId: "env-1", projectId: "project-1" },
        record.requestId!,
        { phase: "confirming", title: "Bulk export", summary: "Export every report as CSV" },
      );

      // The model called its tool and ended the turn without a final message.
      context.provider.activityState = "idle";
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(context.provider.settleCalls).toEqual([
        { sessionId: "session-existing", requestId: record.requestId! },
      ]);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.title).toBe(
        "Bulk export",
      );
    } finally {
      await context.dispose();
    }
  });

  test("does not consume a tool result until request-scoped provider settlement succeeds", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      await context.workflowResults!.submit(
        { environmentId: "env-1", projectId: "project-1" },
        record.requestId!,
        { phase: "confirming", title: "Bulk export", summary: "Export every report as CSV" },
      );
      context.provider.settleResult = false;
      context.provider.reply("The export plan is ready for confirmation.");

      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");
      expect(await context.workflowResults!.structured(record.requestId!)).toMatchObject({
        ok: true,
      });

      context.provider.settleResult = true;
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(
        (await context.storage.kanban.getFeaturePlan(context.featureId))?.planning,
      ).toBeUndefined();
      expect(context.provider.settleCalls).toEqual([
        { sessionId: "session-existing", requestId: record.requestId! },
        { sessionId: "session-existing", requestId: record.requestId! },
      ]);
    } finally {
      await context.dispose();
    }
  });

  test("a disabled rollout admits the legacy tagged transport instead", async () => {
    const context = await harness({
      toolMode: true,
      serviceOptions: {
        workflowResultRollout: new WorkflowResultRollout(async () => ({ enabled: false })),
      },
    });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      expect(record.resultTransport).toBe("planner-block-v1");
      expect(record.resultSubmission).toBeUndefined();
      expect(context.provider.sends[0]?.prompt).not.toContain("submit_feature_plan_state");
      expect(context.provider.sends[0]?.agentMcp).toBeUndefined();
      expect(await context.workflowResults!.registered(record.requestId!)).toBe(false);
    } finally {
      await context.dispose();
    }
  });

  test("fails a container turn before dispatch when its agent tools are unreachable", async () => {
    const unreachable =
      "Orkestrator did not start the stage: the container can't reach the agent tools server.";
    for (const [kind, stage] of [
      ["feature", "feature planning step"],
      ["story", "story refinement step"],
    ] as const) {
      const preflights: Array<{ environmentId: string; stage: string }> = [];
      const context = await harness({
        withStory: true,
        toolMode: true,
        serviceOptions: {
          assertAgentToolsReachable: async (environmentId, stage) => {
            preflights.push({ environmentId, stage });
            throw new Error(unreachable);
          },
        },
      });
      try {
        await context.storage.updateEnvironment("env-1", {
          environmentType: "containerized",
          containerId: "container-1",
          worktreePath: null,
        });
        await context.start({
          kind,
          ...(kind === "story" ? { storyId: "story-1" } : {}),
          userMessage: "Let me export reports",
        });

        const record = (await context.record())!;
        expect(record.phase).toBe("failed");
        expect(record.failure?.message).toContain(unreachable);
        // Nothing was sent to an agent that could never report its result.
        expect(context.provider.sends).toHaveLength(0);
        expect(preflights).toEqual([{ environmentId: "env-1", stage }]);
      } finally {
        await context.dispose();
      }
    }
  });

  test("skips the agent tools preflight for local planning environments", async () => {
    let preflights = 0;
    const context = await harness({
      toolMode: true,
      serviceOptions: {
        assertAgentToolsReachable: async () => {
          preflights += 1;
        },
      },
    });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      expect((await context.record())?.resultTransport).toBe("tool-v1");
      expect(context.provider.sends[0]?.agentMcp).toEqual({
        url: "http://127.0.0.1:1234/mcp",
        token: "test-token",
      });
      expect(preflights).toBe(0);
    } finally {
      await context.dispose();
    }
  });

  test("carries a feature turn from dispatch to an applied state block", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      // The user's message is durable before anything reaches the bridge.
      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.messages.at(-1)).toMatchObject({
        role: "user",
        content: "Let me export reports",
      });
      expect((await context.record())?.phase).toBe("running");
      expect(context.provider.sends).toHaveLength(1);

      // Still working: nothing is read out of the transcript yet.
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");

      context.provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("persisting");
      expect((await context.record())?.rawResponse).toBe(PLANNER_REPLY);

      await context.service.advanceNow(context.featureId);
      const settled = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(settled?.planning).toBeUndefined();
      expect(settled?.status).toBe("confirming");
      expect(settled?.title).toBe("Bulk export");
      expect(settled?.summary).toBe("Export every report as CSV");
      expect(settled?.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: PLANNER_REPLY,
        stateApplication: "applied",
        modelId: "gpt-5-codex",
      });
    } finally {
      await context.dispose();
    }
  });

  test("a stories reply creates one real backlog ticket per story", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Create stories" });
      context.provider.reply(
        [
          "Ready",
          "<feature_planner_state>",
          JSON.stringify({
            phase: "stories",
            title: "Export",
            summary: "Reports",
            stories: ["CSV", "PDF"].map((title) => ({
              title,
              description: "Export reports",
              acceptanceCriteria: ["Downloads"],
            })),
          }),
          "</feature_planner_state>",
        ].join("\n"),
      );
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.planning).toBeUndefined();
      expect(plan?.stories).toHaveLength(2);
      for (const story of plan!.stories) {
        expect(story.ticketId).toBeTruthy();
        expect(await context.storage.kanban.getKanbanTask(story.ticketId!)).toMatchObject({
          title: story.title,
          status: "backlog",
          projectId: plan!.projectId,
        });
      }
    } finally {
      await context.dispose();
    }
  });
  test("applies a story refinement to the card it names", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({
        kind: "story",
        storyId: "story-1",
        userMessage: "Tighten the criteria",
      });
      context.provider.reply(STORY_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      const story = plan?.stories[0];
      expect(story?.title).toBe("Export as CSV");
      expect(story?.acceptanceCriteria).toEqual(["The file downloads"]);
      expect(story?.messages.map((entry) => entry.role)).toEqual(["user", "assistant"]);
      expect(story?.messages.at(-1)?.stateApplication).toBe("applied");
      expect(plan?.planning).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("never re-dispatches a turn whose prompt may already have run", async () => {
    const context = await harness();
    try {
      context.provider.sendBehaviour = "ambiguous";
      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      // The dispatch is recorded even though the bridge never confirmed it.
      expect(context.provider.sends).toHaveLength(1);
      const record = await context.record();
      expect(record?.phase).toBe("running");
      expect(record?.dispatchId).toBeString();

      // Every subsequent pass reconciles from the transcript instead of sending.
      context.provider.sendBehaviour = "ok";
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(context.provider.sends).toHaveLength(1);

      context.provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(context.provider.sends).toHaveLength(1);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.status).toBe(
        "confirming",
      );
    } finally {
      await context.dispose();
    }
  });

  test("a crash between recording the dispatch and sending does not send twice", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      expect(context.provider.sends).toHaveLength(1);

      // Rewind the record to the state a crash immediately after stamping the
      // dispatch id would have left behind.
      const record = (await context.record())!;
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        record.operationId,
        (_plan, current) => {
          current.phase = "dispatching";
          current.dispatchState = "prepared";
        },
      );

      await context.service.advanceNow(context.featureId);

      expect(context.provider.sends).toHaveLength(1);
      expect((await context.record())?.phase).toBe("running");
    } finally {
      await context.dispose();
    }
  });

  test("a parse failure keeps the reply and retry dispatches a fresh turn", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      context.provider.reply("I have no idea what a state block is.");
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const record = await context.record();
      expect(record?.phase).toBe("failed");
      expect(record?.failure?.code).toBe("parse");
      expect(record?.failure?.retryPhase).toBe("dispatching");
      // The answer itself is on the record and on the plan.
      expect(record?.rawResponse).toBe("I have no idea what a state block is.");
      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: "I have no idea what a state block is.",
        stateApplication: "pending",
      });
      // Retrying starts a new provider turn while retaining the malformed
      // answer as auditable history.
      context.provider.activityState = "working";
      await context.service.retry(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(context.provider.sends).toHaveLength(2);
      context.provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      const retried = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(
        retried?.messages.filter(
          (entry) =>
            entry.role === "assistant" && entry.content === "I have no idea what a state block is.",
        ).length,
      ).toBe(1);
      expect(retried?.messages.at(-1)?.content).toBe(PLANNER_REPLY);
      expect(retried?.messages.at(-2)?.stateApplication).toBe("superseded");
      expect(retried?.planning).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("gives up on an idle session that never received the prompt", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      context.provider.activityState = "idle";

      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");

      // The grace period is what separates "the turn has not started yet" from
      // "the prompt was lost"; the second pass is past it.
      await Bun.sleep(5);
      const service = new FeaturePlanningService(context.storage, async <T>() => undefined as T, {
        autoAdvance: false,
        provider: async () => context.provider,
        idleWithoutReplyMs: 0,
      });
      await service.advanceNow(context.featureId);
      await service.shutdown();

      const record = await context.record();
      expect(record?.phase).toBe("failed");
      expect(record?.failure?.code).toBe("dispatch");
      expect(record?.failure?.retryPhase).toBe("dispatching");
    } finally {
      await context.dispose();
    }
  });

  test("refuses a second concurrent exchange for the same feature", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "First" });
      await expect(
        context.service.start({
          featureId: context.featureId,
          kind: "feature",
          userMessage: "Second",
        }),
      ).rejects.toThrow("already running");
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("validates story targets and retry requests before starting work", async () => {
    const context = await harness();
    try {
      await expect(
        context.service.start({
          featureId: context.featureId,
          kind: "story",
          storyId: "missing-story",
          userMessage: "Refine it",
        }),
      ).rejects.toThrow("Feature story not found");
      await expect(context.service.retry(context.featureId)).rejects.toThrow(
        "There is no planning request to retry",
      );
      await context.service.cancel(context.featureId);
      expect(context.provider.sends).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("creates a replacement provider session when the stored session is missing", async () => {
    const context = await harness();
    try {
      context.provider.statusState = "missing";
      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      expect(context.provider.created).toEqual([`feature-planning:${context.featureId}`]);
      expect(context.provider.createOptions[0]?.policy).toMatchObject({
        id: "pipeline",
        sandbox: "none",
        networkAccess: "full",
      });
      expect(context.provider.sends[0]?.sessionId).toBe("session-1");
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.codexSessionId).toBe(
        "session-1",
      );
    } finally {
      await context.dispose();
    }
  });

  for (const toolMode of [false, true]) {
    test(`story refinement keeps criterion guidance after session recreation (${toolMode ? "tool" : "state-block"})`, async () => {
      const context = await harness({ withStory: true, toolMode });
      try {
        context.provider.statusState = "missing";
        await context.start({
          kind: "story",
          storyId: "story-1",
          userMessage: "Tighten the acceptance criteria",
        });

        expect(context.provider.created).toEqual([`feature-planning:${context.featureId}`]);
        expect(context.provider.sends).toHaveLength(1);
        expect(context.provider.sends[0]?.sessionId).toBe("session-1");
        expect(context.provider.sends[0]?.prompt).toContain(ACCEPTANCE_CRITERIA_RULE);
        expect(context.provider.sends[0]?.prompt).toContain("Title: Export");
      } finally {
        await context.dispose();
      }
    });
  }

  test("fails definitely when the planning environment disappears during session creation", async () => {
    const context = await harness();
    try {
      context.provider.statusState = "missing";
      context.provider.onStatus = () => context.storage.removeEnvironment("env-1");

      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      expect((await context.record())?.phase).toBe("failed");
      expect((await context.record())?.failure?.message).toContain(
        "planning environment no longer exists",
      );
      expect(context.provider.created).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("reuses a planning session whose previous turn failed", async () => {
    const context = await harness();
    try {
      context.provider.statusError = new ProviderSessionFailedError(
        "codex",
        "Selected model is at capacity",
      );

      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      expect(context.provider.created).toEqual([]);
      expect(context.provider.sends).toHaveLength(1);
      expect(context.provider.sends[0]?.sessionId).toBe("session-existing");
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.codexSessionId).toBe(
        "session-existing",
      );
      expect((await context.record())?.phase).toBe("running");
    } finally {
      await context.dispose();
    }
  });

  test("a failed remote refresh stops planning before dispatch", async () => {
    const context = await harness({
      serviceOptions: {
        projectGit: fakeGit({
          fetch: async () => {
            throw new Error("offline");
          },
        }),
      },
    });
    try {
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect((await context.record())?.phase).toBe("failed");
      expect(context.provider.sends).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("refreshes the checkout and launches read-only planning without creating an environment", async () => {
    const calls: string[] = [];
    const context = await harness({
      serviceOptions: {
        projectGit: fakeGit({
          fetch: async () => {
            calls.push("fetch");
            return {
              branch: "main",
              headCommit: HEAD,
              behind: 0,
              upstream: "origin/main",
              remoteState: "fresh",
            } as never;
          },
        }),
      },
      invoke:
        () =>
        async <T>(command: string) => {
          calls.push(command);
          return [] as T;
        },
    });
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect(calls[0]).toBe("fetch");
      expect(calls).not.toContain("create_environment");
      expect(context.provider.createOptions[0]?.policy?.id).toBe("coordinator-read-only");
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("conversion is idempotent and a refinement updates the linked ticket", async () => {
    const context = await harness({ withStory: true });
    try {
      const first = await linkFeatureTickets(context.storage, context.featureId);
      const second = await linkFeatureTickets(context.storage, context.featureId);
      const id = first.stories[0]!.ticketId!;
      expect(id).toBeTruthy();
      expect(second.stories[0]?.ticketId).toBe(id);
      await context.storage.kanban.updateKanbanTask(id, { title: "Edited on board" });
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      expect(context.provider.sends[0]?.prompt).toContain("Edited on board");
      context.provider.reply(STORY_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.storage.kanban.getKanbanTask(id))?.title).toBe("Export as CSV");
    } finally {
      await context.dispose();
    }
  });

  test("a refinement cannot overwrite a board edit made during the turn", async () => {
    const context = await harness({ withStory: true });
    try {
      const linked = await linkFeatureTickets(context.storage, context.featureId);
      const id = linked.stories[0]!.ticketId!;
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      await context.storage.kanban.updateKanbanTask(id, { title: "Board edit" });
      context.provider.reply(STORY_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.storage.kanban.getKanbanTask(id))?.title).toBe("Board edit");
      expect(
        (await context.storage.kanban.getFeaturePlan(context.featureId))?.planning?.phase,
      ).toBe("failed");
    } finally {
      await context.dispose();
    }
  });

  test("cancelling aborts the turn and detaches the record without retracting the plan", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      await context.service.cancel(context.featureId);

      expect(context.provider.aborted).toEqual(["session-existing"]);
      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.planning).toBeUndefined();
      // The user's message is theirs; cancelling the workflow does not erase it.
      expect(plan?.messages.at(-1)?.content).toBe("Let me export reports");
    } finally {
      await context.dispose();
    }
  });

  test("tool-mode cancellation closes the abandoned result capability", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const requestId = (await context.record())!.requestId!;
      await context.service.cancel(context.featureId);

      expect(
        await context.workflowResults!.status(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
        ),
      ).toMatchObject({ lifecycle: "cancelled", completion: "blocked" });
      expect(
        await context.workflowResults!.submit(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
          { phase: "collecting", title: "Late", summary: "" },
        ),
      ).toMatchObject({ ok: false, error: { code: "attempt_closed" } });
    } finally {
      await context.dispose();
    }
  });

  test("a failed result-slot close leaves cancellation durable for a later pass", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const requestId = (await context.record())!.requestId!;
      const close = context.workflowResults!.close.bind(context.workflowResults);
      context.workflowResults!.close = async () => {
        throw new Error("injected close failure");
      };

      await expect(context.service.cancel(context.featureId)).rejects.toThrow(
        "injected close failure",
      );
      expect((await context.record())?.phase).toBe("cancelling");

      context.workflowResults!.close = close;
      await context.service.advanceNow(context.featureId);
      expect(await context.record()).toBeUndefined();
      expect(
        await context.workflowResults!.status(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
        ),
      ).toMatchObject({ lifecycle: "cancelled", completion: "blocked" });
    } finally {
      await context.dispose();
    }
  });

  test("tool-mode retry supersedes the prior result capability before replacing its key", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const record = (await context.record())!;
      const requestId = record.requestId!;
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        record.operationId,
        (_plan, current) => {
          current.phase = "failed";
          current.failure = {
            code: "parse",
            message: "invalid result",
            occurredAt: new Date().toISOString(),
            retryPhase: "dispatching",
          };
        },
      );

      await context.service.retry(context.featureId);
      expect(
        await context.workflowResults!.status(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
        ),
      ).toMatchObject({ lifecycle: "superseded", completion: "blocked" });
      expect((await context.record())?.requestId).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("restart drains a result whose domain transition was saved before consumption", async () => {
    const context = await harness({ toolMode: true });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const requestId = (await context.record())!.requestId!;
      const scope = { environmentId: "env-1", projectId: "project-1" };
      await context.workflowResults!.submit(scope, requestId, {
        phase: "confirming",
        title: "Applied once",
        summary: "Crash-safe settlement",
      });
      context.provider.reply("The plan is ready.");
      await context.service.advanceNow(context.featureId);

      const consume = context.workflowResults!.consume.bind(context.workflowResults);
      context.workflowResults!.consume = async () => {
        throw new Error("injected consumption failure");
      };
      await context.service.advanceNow(context.featureId);
      const applied = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(applied?.title).toBe("Applied once");
      expect(applied?.planning?.resultAppliedAt).toBeDefined();

      context.workflowResults!.consume = consume;
      const restartedResults = new WorkflowResultService(context.dataDir);
      const restarted = new FeaturePlanningService(context.storage, async <T>() => undefined as T, {
        autoAdvance: false,
        provider: async () => context.provider,
        workflowResults: restartedResults,
        resolveAgentToolConnection: () => ({
          url: "http://127.0.0.1:1234/mcp",
          token: "test-token",
        }),
      });
      await restarted.advanceNow(context.featureId);

      const settled = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(settled?.planning).toBeUndefined();
      expect(settled?.title).toBe("Applied once");
      expect(await restartedResults.status(scope, requestId)).toMatchObject({
        lifecycle: "consumed",
        completion: "completed",
      });
      restartedResults.closeStorage();
    } finally {
      await context.dispose();
    }
  });

  test("cancelling while send is in flight aborts and never leaves a hidden turn", async () => {
    const context = await harness();
    try {
      let releaseSend!: () => void;
      let markStarted!: () => void;
      const sendStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      context.provider.sendGate = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      context.provider.onSendStart = markStarted;
      // Model a provider whose hung send is released only by abort. If cancel
      // waited for the feature lock before aborting, this test would deadlock.
      context.provider.onAbort = releaseSend;

      await context.service.start({
        featureId: context.featureId,
        kind: "feature",
        userMessage: "Let me export reports",
      });
      await sendStarted;
      await context.service.cancel(context.featureId);

      expect(context.provider.sends).toHaveLength(1);
      expect(context.provider.aborted).toEqual(["session-existing"]);
      expect(
        (await context.storage.kanban.getFeaturePlan(context.featureId))?.planning,
      ).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("does not accept a refinement block naming another story", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten it" });
      context.provider.reply(STORY_REPLY.replace('"story-1"', '"story-other"'));
      await context.service.advanceNow(context.featureId);

      const record = await context.record();
      const story = (await context.storage.kanban.getFeaturePlan(context.featureId))?.stories[0];
      expect(record?.phase).toBe("running");
      expect(record?.rawResponse).toBeUndefined();
      expect(story?.title).toBe("Export");
      expect(story?.messages.map((entry) => entry.role)).toEqual(["user"]);
    } finally {
      await context.dispose();
    }
  });

  test("rejects a mismatched story id again at the persistence boundary", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten it" });
      const record = (await context.record())!;
      const wrongReply = STORY_REPLY.replace('"story-1"', '"story-other"');
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        record.operationId,
        (_plan, current) => {
          current.phase = "persisting";
          current.rawResponse = wrongReply;
        },
      );

      await context.service.advanceNow(context.featureId);
      const failed = await context.record();
      const story = (await context.storage.kanban.getFeaturePlan(context.featureId))?.stories[0];
      expect(failed?.phase).toBe("failed");
      expect(failed?.failure?.code).toBe("parse");
      expect(failed?.failure?.retryPhase).toBe("dispatching");
      expect(story?.title).toBe("Export");
    } finally {
      await context.dispose();
    }
  });

  test("uses dispatch time for reply timeout and resets attempt time on retry", async () => {
    // Long enough that real time between dispatch and the first advance never
    // reaches it on a loaded runner; the expiry case backdates dispatchedAt.
    const context = await harness({ serviceOptions: { replyDeadlineMs: 60_000 } });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const running = (await context.record())!;
      expect(running.dispatchedAt).toBeString();
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        running.operationId,
        (_plan, current) => {
          // The overall exchange may be old; only the actual dispatch clock
          // governs a running provider turn.
          current.startedAt = new Date(0).toISOString();
        },
      );
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");

      const stillRunning = (await context.record())!;
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        stillRunning.operationId,
        (_plan, current) => {
          current.dispatchedAt = new Date(0).toISOString();
        },
      );
      // Past the deadline the turn is asked to stop, and the record fails
      // once the provider confirms it has.
      context.provider.onAbort = () => {
        context.provider.activityState = "idle";
      };
      await context.service.advanceNow(context.featureId);
      expect(context.provider.aborted).toHaveLength(1);
      expect((await context.record())?.phase).toBe("failed");

      const beforeRetry = Date.now();
      await context.service.retry(context.featureId);
      const retried = await context.record();
      expect(retried?.phase).not.toBe("failed");
      expect(Date.parse(retried?.attemptStartedAt ?? "")).toBeGreaterThanOrEqual(beforeRetry);
    } finally {
      await context.dispose();
    }
  });

  test("bounds a large transcript baseline without selecting omitted history", async () => {
    const context = await harness();
    try {
      context.provider.transcript = Array.from({ length: 700 }, (_, index) => ({
        id: `old-assistant-${index}`,
        role: "assistant",
        content: `Old response ${index}`,
        createdAt: new Date(index + 1).toISOString(),
      }));
      await context.start({ kind: "feature", userMessage: "A new request" });
      expect((await context.record())?.baselineAssistantIds).toHaveLength(512);

      context.provider.activityState = "idle";
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");
      expect((await context.record())?.rawResponse).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("a restarted backend finishes a turn the previous process dispatched", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      await context.service.shutdown();

      // A new process reads the same durable record.
      const restarted = new FeaturePlanningService(context.storage, async <T>() => undefined as T, {
        autoAdvance: false,
        provider: async () => context.provider,
      });
      await restarted.init();
      context.provider.reply(PLANNER_REPLY);
      await restarted.advanceNow(context.featureId);
      await restarted.advanceNow(context.featureId);
      await restarted.shutdown();

      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.status).toBe("confirming");
      expect(plan?.planning).toBeUndefined();
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("evicts a failed cached provider and resumes from a rediscovered bridge", async () => {
    const first = new FakeProvider();
    const second = new FakeProvider();
    const context = await harness({ providers: [first, second] });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      first.activityError = new Error("bridge connection closed");

      // This pass is transient, but it invalidates the cached connection.
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");
      expect(first.disposeCount).toBe(1);

      second.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.status).toBe(
        "confirming",
      );
      expect(first.sends).toHaveLength(1);
      expect(second.sends).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("rediscovers the bridge when session lookup fails before dispatch", async () => {
    const first = new FakeProvider();
    const second = new FakeProvider();
    first.statusError = new Error("stale bridge port");
    const context = await harness({ providers: [first, second] });
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });

      expect(first.disposeCount).toBe(1);
      expect(first.sends).toHaveLength(0);
      expect(second.sends).toHaveLength(1);
      expect((await context.record())?.phase).toBe("running");
    } finally {
      await context.dispose();
    }
  });

  test("adopts a conversation the renderer-driven controller left in flight", async () => {
    const context = await harness();
    try {
      // What an older version left behind: a persisted user message with no
      // answer after it, and no record of any kind.
      await context.storage.kanban.appendFeaturePlanMessage(
        context.featureId,
        "user",
        "Left in flight",
      );

      await context.service.init();

      const record = await context.record();
      expect(record?.phase).toBe("running");
      expect(record?.userMessage).toBe("Left in flight");
      // Adopted as already-dispatched, so it is reconciled and never re-sent.
      expect(record?.dispatchState).toBe("sent");
      expect(context.provider.sends).toHaveLength(0);

      context.provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect(context.provider.sends).toHaveLength(0);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.status).toBe(
        "confirming",
      );
    } finally {
      await context.dispose();
    }
  });

  test("legacy adoption ignores assistant history from before the pending user message", async () => {
    const context = await harness();
    try {
      await context.storage.kanban.appendFeaturePlanMessage(
        context.featureId,
        "assistant",
        PLANNER_REPLY,
        "applied",
      );
      await Bun.sleep(2);
      await context.storage.kanban.appendFeaturePlanMessage(
        context.featureId,
        "user",
        "Left in flight",
      );
      const pending = (await context.storage.kanban.getFeaturePlan(context.featureId))?.messages.at(
        -1,
      );
      context.provider.transcript = [
        {
          id: "historical-assistant",
          role: "assistant",
          content: PLANNER_REPLY,
          createdAt: new Date(Date.parse(pending!.createdAt) - 1_000).toISOString(),
        },
        {
          id: "assistant-without-a-clock",
          role: "assistant",
          content: PLANNER_REPLY.replace("Bulk export", "Undated export"),
          createdAt: "",
        },
        {
          id: "assistant-with-an-invalid-clock",
          role: "assistant",
          content: PLANNER_REPLY.replace("Bulk export", "Invalid date export"),
          createdAt: "not-an-iso-date",
        },
      ];
      context.provider.activityState = "idle";

      await context.service.init();
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("running");
      expect((await context.record())?.rawResponse).toBeUndefined();

      // Millisecond timestamps can collide; equality is not evidence that the
      // assistant message predates the pending user message.
      context.provider.transcript.push({
        id: "current-assistant",
        role: "assistant",
        content: PLANNER_REPLY.replace("Bulk export", "Current export"),
        createdAt: pending!.createdAt,
      });
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.title).toBe(
        "Current export",
      );
    } finally {
      await context.dispose();
    }
  });

  test("fails safely when the target story is deleted before persistence", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten it" });
      await context.storage.kanban.updateFeaturePlan(context.featureId, { stories: [] });
      context.provider.reply(STORY_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const failed = await context.record();
      expect(failed?.phase).toBe("failed");
      expect(failed?.failure?.code).toBe("persistence");
      expect((await context.storage.kanban.getFeaturePlan(context.featureId))?.stories).toEqual([]);
    } finally {
      await context.dispose();
    }
  });

  test("a plan already building is not dragged back by an in-flight reply", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      await context.storage.kanban.updateFeaturePlan(context.featureId, { status: "building" });

      context.provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);

      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      expect(plan?.status).toBe("building");
      expect(plan?.messages.at(-1)?.stateApplication).toBe("superseded");
    } finally {
      await context.dispose();
    }
  });

  test("snapshot exposes the project's records", async () => {
    const context = await harness();
    try {
      expect(await context.service.snapshot("project-1")).toEqual([]);
      await context.start({ kind: "feature", userMessage: "Let me export reports" });
      const snapshot = await context.service.snapshot("project-1");
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0]?.featureId).toBe(context.featureId);
    } finally {
      await context.dispose();
    }
  });
});
