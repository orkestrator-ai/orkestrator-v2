import { registrarFrom } from "./registry-contracts.js";
import { describe, expect, test } from "bun:test";
import { COORDINATOR_DELEGATION_PRESENTATION } from "@orkestrator/protocol/review-evidence-frames";

import type { CommandContext, CommandHandler } from "./context.js";
import { registerControllerWorkflowCommands } from "./registry-controller-workflows.js";

/** The ticket's own text, which the build quotes whatever the coordinator wrote. */
const TICKET_TEXT = {
  title: "Fix the thing",
  description: "Fix it.",
  acceptanceCriteria: "- It is fixed",
  comments: [],
  images: [],
};

function harness(options: { environment?: Record<string, unknown> } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const updates: Array<{ id: string; changes: Record<string, unknown> }> = [];
  const started: Array<Record<string, unknown>> = [];
  const modes: unknown[] = [];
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
    buildPipelines: {
      start: async (input: Record<string, unknown>, ...rest: unknown[]) => {
        started.push(input);
        modes.push(rest.at(3));
        return { id: "pipeline-1", ...input };
      },
    },
  } as unknown as CommandContext;
  const run = (name: string, args: Record<string, unknown>) => registered.get(name)!(args, context);
  return { run, created, updates, started, modes };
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
