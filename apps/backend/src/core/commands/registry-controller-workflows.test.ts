import { registrarFrom } from "./registry-contracts.js";
import { describe, expect, test } from "bun:test";
import { COORDINATOR_DELEGATION_PRESENTATION } from "@orkestrator/protocol/review-evidence-frames";

import type { CommandContext, CommandHandler } from "./context.js";
import { registerControllerWorkflowCommands } from "./registry-controller-workflows.js";
import { MergeLanes, type MergeDecision } from "../merge-decisions/index.js";

/** The ticket's own text, which the build quotes whatever the coordinator wrote. */
const TICKET_TEXT = {
  title: "Fix the thing",
  description: "Fix it.",
  acceptanceCriteria: "- It is fixed",
  comments: [],
  images: [],
};

function harness(
  options: { environment?: Record<string, unknown>; mergeDecisions?: Record<string, unknown> } = {},
) {
  const created: Array<Record<string, unknown>> = [];
  const updates: Array<{ id: string; changes: Record<string, unknown> }> = [];
  const started: Array<Record<string, unknown>> = [];
  const modes: unknown[] = [];
  /** Whether each start waits for its environment before it answers. */
  const waits: boolean[] = [];
  const commands = new Map<string, CommandHandler>();
  commands.set("create_environment", async (args) => {
    created.push(args);
    return { id: "env-new", projectId: "p-leaf", status: "stopped" };
  });
  const registered = new Map<string, CommandHandler>();
  registerControllerWorkflowCommands(
    registrarFrom((name, handler) => registered.set(name, handler)),
    {
      commands,
    },
  );
  const context = {
    storage: {
      getProject: async (id: string) => (id === "p-leaf" ? { id, localPath: "/x" } : null),
      getEnvironment: async () => options.environment ?? null,
      loadConfig: async () => ({ global: {}, repositories: {} }),
      updateEnvironment: async (id: string, changes: Record<string, unknown>) => {
        updates.push({ id, changes });
        return { id, ...changes };
      },
      getMultiReviewWorkflow: async () => null,
      kanban: {
        getKanbanTask: async (id: string) => {
          const projectId = ({ t1: "p-leaf", other: "p-x" } as Record<string, string>)[id];
          return projectId ? { ...TICKET_TEXT, id, projectId } : null;
        },
      },
    },
    ...(options.mergeDecisions ? { mergeDecisions: options.mergeDecisions } : {}),
    buildPipelines: {
      start: async (input: Record<string, unknown>, ...rest: unknown[]) => {
        started.push(input);
        modes.push(rest.at(3));
        waits.push(rest.at(5) !== true);
        return { id: "pipeline-1", ...input };
      },
    },
  } as unknown as CommandContext;
  const run = (name: string, args: Record<string, unknown>) => registered.get(name)!(args, context);
  return { run, created, updates, started, modes, waits };
}

const build = {
  taskId: "t1",
  projectId: "p-leaf",
  environmentType: "local",
  agentType: "codex",
  taskTitle: "Fix",
  taskSnapshot: { title: "Fix", description: "", acceptanceCriteria: "", comments: [], images: [] },
  delegationBaseBranch: "main",
  delegationBaseCommit: "c".repeat(40),
};

describe("controller workflow commands", () => {
  test("a controller environment is created idempotently and shown as a delegation", async () => {
    const { run, created, updates } = harness();
    await run("create_controller_environment", {
      input: { projectId: "p-leaf", initialPrompt: "framed" },
      controlRequestId: "node:c1:launch-1",
      presentation: { kind: COORDINATOR_DELEGATION_PRESENTATION, frame: "frame" },
    });
    expect(created).toEqual([
      { projectId: "p-leaf", initialPrompt: "framed", controlRequestId: "node:c1:launch-1" },
    ]);
    expect(updates).toEqual([
      {
        id: "env-new",
        changes: {
          initialPromptPresentation: { kind: COORDINATOR_DELEGATION_PRESENTATION, frame: "frame" },
        },
      },
    ]);
    await run("create_controller_environment", {
      input: { projectId: "p-leaf" },
      controlRequestId: "node:c1:launch-2",
      presentation: { kind: "something-else", frame: "x" },
    });
    expect(updates).toHaveLength(1);
  });

  test("a controller build runs this node's defaults and checks its own delegation base", async () => {
    const { run, started } = harness();
    await run("start_controller_build_pipeline", { input: build });
    expect(started[0]).toMatchObject({
      projectId: "p-leaf",
      taskId: "t1",
      source: { type: "kanban", taskId: "t1" },
      // The ticket's text, not the coordinator's empty copy: Verify judges its criteria.
      taskTitle: "Fix the thing",
      taskSnapshot: {
        title: "Fix the thing",
        description: "Fix it.",
        acceptanceCriteria: "- It is fixed",
        comments: [],
      },
    });

    await expect(
      run("start_controller_build_pipeline", {
        input: { ...build, delegationBaseCommit: undefined },
      }),
    ).rejects.toThrow();
    await expect(
      run("start_controller_build_pipeline", { input: { ...build, projectId: "missing" } }),
    ).rejects.toThrow("does not exist on this node");
  });

  test("a controller build answers the command node once it is recorded", async () => {
    const { run, waits } = harness();
    await run("start_controller_build_pipeline", { input: build });
    expect(waits).toEqual([false]);
  });

  test("a controller build takes the command node project's test coverage mode", async () => {
    const { run, modes } = harness();
    await run("start_controller_build_pipeline", { input: build, reviewTestCoverage: "lenient" });
    // A mode this node does not know leaves the choice to its own settings.
    await run("start_controller_build_pipeline", { input: build, reviewTestCoverage: "future" });
    expect(modes).toEqual(["lenient", undefined]);
  });

  test("a controller build must name a ticket in this node's copy of the project", async () => {
    const { run, started } = harness();
    for (const taskId of ["missing", "other"]) {
      await expect(
        run("start_controller_build_pipeline", { input: { ...build, taskId } }),
      ).rejects.toMatchObject({
        code: "coordinator-build-ticket-required",
        message: expect.stringContaining("Create the ticket with create_ticket first"),
      });
    }
    expect(started).toEqual([]);
  });

  test("an existing environment must come from the delegation commit", async () => {
    const { run } = harness({
      environment: { id: "env-1", projectId: "p-leaf", createdFromCommit: "d".repeat(40) },
    });
    await expect(
      run("start_controller_build_pipeline", {
        input: { ...build, existingEnvironmentId: "env-1" },
      }),
    ).rejects.toThrow("was not created from the requested delegation commit");
  });

  test("a review surface needs a saved review on this node", async () => {
    const { run } = harness();
    await expect(
      run("controller_multi_review_surface", { workflowId: "w1", surface: "root" }),
    ).rejects.toThrow("not found on this node");
    await expect(
      run("controller_multi_review_surface", { workflowId: "w1", surface: "elsewhere" }),
    ).rejects.toThrow("Expected surface");
  });
});

describe("a command node's merge of a worker's pull request", () => {
  const environment = { id: "env-1", projectId: "p-leaf" };
  const request = {
    projectId: "p-leaf",
    environmentId: "env-1",
    prUrl: "https://github.com/acme/repo/pull/42",
    headSha: "a".repeat(40),
    baseRef: "main",
  };
  function merges(decision: MergeDecision, requiresChecks = false) {
    const lanes = new MergeLanes();
    const { run } = harness({
      environment,
      mergeDecisions: {
        lanes,
        requiresChecks: async () => requiresChecks,
        decide: async () => decision,
      },
    });
    /** A merge of this node's own, and whether it could run yet. */
    const own = () => {
      const state = { ran: false };
      const done = lanes.run("acme/repo", async () => void (state.ran = true));
      return { state, done };
    };
    return { run, lanes, own };
  }

  test("a ready answer keeps this node's own merges waiting until it is finished", async () => {
    const { run, lanes, own } = merges({ kind: "ready", report: [] });
    try {
      const answer = (await run("prepare_controller_merge", request)) as { turn: string };
      expect(answer).toEqual({ kind: "ready", report: [], turn: expect.any(String) } as never);
      const next = own();
      await Bun.sleep(0);
      expect(next.state.ran).toBe(false);
      const finish = { projectId: "p-leaf", environmentId: "env-1" };
      expect(await run("finish_controller_merge", { ...finish, turn: "another" })).toEqual({
        ended: false,
      });
      expect(next.state.ran).toBe(false);
      expect(await run("finish_controller_merge", { ...finish, turn: answer.turn })).toEqual({
        ended: true,
      });
      await next.done;
      expect(next.state.ran).toBe(true);
      expect(await run("finish_controller_merge", { ...finish, turn: answer.turn })).toEqual({
        ended: false,
      });
    } finally {
      lanes.stop();
    }
  });

  test("the request's name reaches the decision, and an older machine sends none", async () => {
    for (const [name, origin] of [
      ["coordinator-1:autonomous", { request: "coordinator-1:autonomous" }],
      ["x".repeat(300), { request: "x".repeat(200) }],
      [undefined, {}],
      ["  ", {}],
      [7, {}],
    ] as const) {
      const asked: { origin: unknown }[] = [];
      const lanes = new MergeLanes();
      const { run } = harness({
        environment,
        mergeDecisions: {
          lanes,
          requiresChecks: async () => false,
          decide: async (input: { origin: unknown }) => {
            asked.push(input);
            return { kind: "testing", reason: "The tests are running." };
          },
        },
      });
      await run("prepare_controller_merge", {
        ...request,
        ...(name === undefined ? {} : { request: name }),
      });
      expect(asked.map((input) => input.origin)).toEqual([
        { kind: "remote-coordinator", at: expect.any(String), ...origin },
      ]);
      lanes.stop();
    }
  });

  test("the pull request's own branch reaches the decision, and an older machine sends none", async () => {
    for (const [headBranch, expected] of [
      [" feature ", "feature"],
      ["  ", undefined],
      [undefined, undefined],
    ] as const) {
      const asked: { headBranch?: string }[] = [];
      const lanes = new MergeLanes();
      const { run } = harness({
        environment,
        mergeDecisions: {
          lanes,
          requiresChecks: async () => false,
          decide: async (input: { headBranch?: string }) => {
            asked.push(input);
            return { kind: "testing", reason: "The tests are running." };
          },
        },
      });
      await run("prepare_controller_merge", {
        ...request,
        ...(headBranch === undefined ? {} : { headBranch }),
      });
      expect(asked.map((input) => input.headBranch)).toEqual([expected]);
      lanes.stop();
    }
  });

  test("an answer that merges nothing keeps no turn", async () => {
    for (const [decision, requiresChecks] of [
      [{ kind: "testing", reason: "The tests are running." }, false],
      [{ kind: "refused", reason: "A test fails each time." }, false],
      [{ kind: "checks-required" }, true],
    ] as [MergeDecision, boolean][]) {
      const { run, own } = merges(decision, requiresChecks);
      expect(await run("prepare_controller_merge", request)).toEqual(decision);
      await own().done;
    }
  });
});
