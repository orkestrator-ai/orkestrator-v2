import { randomUUID } from "node:crypto";
import type { BuildPipeline, StartBuildPipelineInput } from "@orkestrator/protocol/build-pipeline";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { createProject } from "../storage/service.js";

/** Isolated machines for ticket admission and Linear move tests. */
export const REPOSITORY = "https://example.org/org/repository.git";
export const HINT = repositoryHint(REPOSITORY);

const harnesses: PublicApiHarness[] = [];
export async function cleanupMachines() {
  for (const h of harnesses.splice(0)) await h.cleanup();
}
export async function machine() {
  const h = await createPublicApiHarness();
  harnesses.push(h);
  const project = await h.storage.addProject(createProject(REPOSITORY));
  const { instanceId } = await h.storage.previewServices.getPreviewBackendIdentity();
  return { h, project, nodeId: instanceId };
}
export type Machine = Awaited<ReturnType<typeof machine>>;
export async function restartMachine(h: PublicApiHarness) {
  const next = await h.restart();
  harnesses[harnesses.indexOf(h)] = next;
  return next;
}
export async function invoke<T = unknown>(
  h: PublicApiHarness,
  name: string,
  args: Record<string, unknown>,
) {
  return (await h.commands.get(name)!(args, h.context)) as T;
}

export function ticketInput(
  projectId: string,
  ticketId = "issue",
  kind: "linear" | "kanban" = "linear",
): StartBuildPipelineInput {
  return {
    projectId,
    taskId: ticketId,
    taskTitle: "Test",
    environmentType: "local",
    agentType: "codex",
    source:
      kind === "linear"
        ? { type: "linear", issueId: ticketId, issueIdentifier: "X-1" }
        : { type: "kanban", taskId: ticketId },
    taskSnapshot: {
      title: "Test",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
  } as StartBuildPipelineInput;
}

/** Saves a pipeline as its owner would, with or without an admission. */
export async function seed(
  owner: Machine,
  input: StartBuildPipelineInput,
  phase: BuildPipeline["phase"],
  extra: Partial<BuildPipeline> = {},
) {
  const pipeline: BuildPipeline = {
    ...input,
    id: randomUUID(),
    environmentId: "",
    phase,
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 2,
    controller: "backend",
    backendRevision: 1,
    createdAt: new Date().toISOString(),
    ...extra,
  };
  await owner.h.storage.saveBuildPipeline(pipeline.id, input.projectId, "", 1, pipeline, 0);
  return pipeline;
}
export async function setPhase(owner: Machine, pipeline: BuildPipeline, phase: string) {
  const stored = await owner.h.storage.getBuildPipeline(pipeline.id);
  await owner.h.storage.saveBuildPipeline(
    pipeline.id,
    pipeline.projectId,
    "",
    1,
    { ...(stored!.snapshot as BuildPipeline), phase },
    stored!.revision,
  );
}

export interface Leaf extends Machine {
  online: boolean;
  /** Drops `execute_ticket_build` before it reaches the machine. */
  drop: boolean;
  controllers: string[];
  /** Thrown by the next starts, before anything is saved. */
  refuse?: Error;
  started: number;
  summaryProjects: unknown[];
}

/**
 * A command node `home` attached to `count` leaves. Summaries list no projects
 * (as while initialising), so admission must read each machine itself.
 */
export async function fleet(count: number) {
  const home = await machine();
  const leaves: Leaf[] = [];
  for (let n = 0; n < count; n++)
    leaves.push({
      ...(await machine()),
      online: true,
      drop: false,
      controllers: [],
      started: 0,
      summaryProjects: [],
    });
  const calls: string[] = [];
  const nodes = {
    mode: () => "command",
    link: (id: string) => {
      const leaf = leaves.find((d) => d.nodeId === id);
      if (!leaf || !leaf.online) return null;
      return {
        invokeCommand: async ({ name }: { name: string }, args: Record<string, unknown>) => {
          calls.push(name);
          if (name === "execute_ticket_build" && leaf.drop) throw new Error("lost request");
          return invoke(leaf.h, name, args);
        },
      };
    },
  };
  const nodePortal = {
    summaries: async () => ({
      selfId: home.nodeId,
      nodes: leaves.map((leaf) => ({
        nodeId: leaf.nodeId,
        projects: leaf.summaryProjects,
        truncated: false,
      })),
    }),
  };
  const attach = (h: PublicApiHarness) => Object.assign(h.context, { nodes, nodePortal });
  attach(home.h);
  for (const leaf of leaves) {
    leaf.controllers = [home.nodeId];
    Object.assign(leaf.h.context, {
      nodes: {
        mode: () => "leaf",
        listControllers: () => leaf.controllers.map((controllerId) => ({ controllerId })),
      },
      buildPipelines: {
        async start(
          input: StartBuildPipelineInput,
          coordinatorLaunchId?: string,
          ticketOperationId?: string,
        ) {
          if (leaf.refuse) throw leaf.refuse;
          leaf.started++;
          return seed(leaf, input, "creating-environment", {
            ...(ticketOperationId ? { ticketOperationId } : {}),
            ...(coordinatorLaunchId ? { coordinatorLaunchId } : {}),
          });
        },
      },
    });
  }
  return {
    home,
    leaves,
    calls,
    /** Restarts the command node and reattaches it to the same fleet. */
    async restartHome() {
      home.h = await restartMachine(home.h);
      attach(home.h);
      return home.h;
    },
    request(dest: Machine, ticketId = "issue", kind: "linear" | "kanban" = "linear") {
      return {
        requestId: randomUUID(),
        nodeId: dest.nodeId,
        input: ticketInput(dest.project.id, ticketId, kind),
      };
    },
  };
}
