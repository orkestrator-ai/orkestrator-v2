import { randomUUID } from "node:crypto";
import type { BuildPipeline, StartBuildPipelineInput } from "@orkestrator/protocol/build-pipeline";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { createProject } from "../storage/service.js";
import { linearBoardLinkKey } from "../storage/linear.js";
import type { MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";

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

/** The revision every fixture Linear issue reports. */
export const ISSUE_REVISION = "2026-12-01T00:00:00.000Z";

/**
 * Answers `get_linear_issue` on `h` with a fixture issue at
 * {@link ISSUE_REVISION}, so a revision-bound launch resolves there.
 */
export function serveLinearIssues(h: PublicApiHarness) {
  h.commands.set("get_linear_issue", async (args: Record<string, unknown>) => ({
    id: args.issueId,
    identifier: "X-1",
    title: "Test",
    description: "",
    updatedAt: ISSUE_REVISION,
    comments: [],
  }));
}

/** A Build button launch of Linear issue `ticketId` on `dest`'s project. */
export function launchRequest(dest: Machine, ticketId = "issue") {
  return {
    requestId: randomUUID(),
    nodeId: dest.nodeId as string | null,
    projectId: dest.project.id,
    taskId: ticketId,
    source: { type: "linear", issueId: ticketId, issueIdentifier: "X-1" },
    revision: ISSUE_REVISION,
    includeComments: false,
    environmentType: "local",
    agentType: "codex",
  } as {
    requestId: string;
    nodeId: string | null;
    projectId: string;
    taskId: string;
    source: { type: string; issueId: string; issueIdentifier: string };
    revision: string;
    includeComments: boolean;
    environmentType: string;
    agentType: string;
    existingEnvironmentId?: string;
  };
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
  /** Removed from the command node (forgotten): no longer registered or listed. */
  forgotten: boolean;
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
      forgotten: false,
      drop: false,
      controllers: [],
      started: 0,
      summaryProjects: [],
    });
  const calls: string[] = [];
  /** The time limit each routed command was given; none is the link's own. */
  const limits: Array<{ nodeId: string; name: string; timeoutMs?: number }> = [];
  const nodes = {
    mode: () => "command",
    registeredNodeIds: async () =>
      new Set(leaves.filter((leaf) => !leaf.forgotten).map((leaf) => leaf.nodeId)),
    link: (id: string) => {
      const leaf = leaves.find((d) => d.nodeId === id);
      if (!leaf || !leaf.online || leaf.forgotten) return null;
      return {
        invokeCommand: async (
          { name }: { name: string },
          args: Record<string, unknown>,
          options: { timeoutMs?: number } = {},
        ) => {
          calls.push(name);
          limits.push({ nodeId: id, name, ...options });
          if (name === "execute_ticket_build" && leaf.drop) throw new Error("lost request");
          return invoke(leaf.h, name, args);
        },
      };
    },
  };
  const nodePortal = {
    summaries: async () => ({
      selfId: home.nodeId,
      nodes: leaves
        .filter((leaf) => !leaf.forgotten)
        .map((leaf) => ({
          nodeId: leaf.nodeId,
          projects: leaf.summaryProjects,
          truncated: false,
        })),
    }),
  };
  const attach = (h: PublicApiHarness) => {
    Object.assign(h.context, { nodes, nodePortal });
    serveLinearIssues(h);
  };
  attach(home.h);
  for (const leaf of leaves) {
    leaf.controllers = [home.nodeId];
    serveLinearIssues(leaf.h);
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
          reservedId?: string,
          launchReviewTestCoverage?: BuildPipeline["launchReviewTestCoverage"],
        ) {
          if (leaf.refuse) throw leaf.refuse;
          leaf.started++;
          return seed(leaf, input, "creating-environment", {
            ...(reservedId ? { id: reservedId } : {}),
            ...(ticketOperationId ? { ticketOperationId } : {}),
            ...(coordinatorLaunchId ? { coordinatorLaunchId } : {}),
            ...(launchReviewTestCoverage ? { launchReviewTestCoverage } : {}),
          });
        },
      },
    });
  }
  return {
    home,
    leaves,
    calls,
    limits,
    /** Restarts the command node and reattaches it to the same fleet. */
    async restartHome() {
      home.h = await restartMachine(home.h);
      attach(home.h);
      return home.h;
    },
    request: launchRequest,
  };
}

export interface FakeCard {
  id: string;
  identifier: string;
  title: string;
  team: { id: string };
  state: { id: string; name: string };
  sortOrder?: number;
  updatedAt: string;
}
export const REVIEW = { id: "review", name: "Review" };
export const TODO = { id: "todo", name: "Todo" };
/**
 * A fake Linear GraphQL service over `globalThis.fetch`. `write` may answer a
 * write itself (a lost acknowledgement, a rate limit); by default it applies
 * the update and confirms it. Restore `fetch` after each test.
 */
export function fakeLinear(ids: string[]) {
  const cards: FakeCard[] = ids.map((id, n) => ({
    id,
    identifier: id,
    title: id,
    team: { id: "team" },
    state: id === "anchor" ? REVIEW : TODO,
    sortOrder: 100 + n,
    updatedAt: "original",
  }));
  const fake = {
    cards,
    writes: [] as string[],
    card: (id: string) => cards.find((card) => card.id === id)!,
    list: undefined as (() => Response | undefined) | undefined,
    write: undefined as
      | ((
          card: FakeCard,
          input: { stateId?: string; sortOrder?: number },
        ) => Promise<Response | undefined>)
      | undefined,
  };
  const reply = (data: unknown) => Response.json({ data });
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes("BoardOptions"))
      return reply({ team: { id: "team", states: { nodes: [REVIEW, TODO] } } });
    if (query.includes("LinearIssues")) return fake.list?.() ?? reply({ issues: { nodes: cards } });
    const card = fake.card(variables.id);
    if (query.includes("WithIds")) return reply({ issue: card });
    if (!query.includes("IssueUpdate")) throw new Error("Unexpected operation");
    fake.writes.push(card.id);
    const answered = await fake.write?.(card, variables.input);
    if (answered) return answered;
    Object.assign(card, {
      ...(variables.input.stateId ? { state: REVIEW } : {}),
      ...(variables.input.sortOrder !== undefined ? { sortOrder: variables.input.sortOrder } : {}),
      updatedAt: `applied-${fake.writes.length}`,
    });
    return reply({ issueUpdate: { success: true, issue: card } });
  }) as typeof fetch;
  return fake;
}

/** A machine whose project is linked to a Linear board with a saved key. */
export async function linearMachine(teamId = "team") {
  const linked = await machine();
  const key = linearBoardLinkKey(linked.project);
  linked.h.storage.linear.saveLinearBoardLink({ key, teamId }, new Set([key]));
  await linked.h.storage.kanban.saveLinearAuth("fixture", { id: "viewer", name: "Viewer" });
  return { ...linked, key };
}
export async function settledMove(h: PublicApiHarness, projectId: string, requestId?: string) {
  for (let n = 0; n < 200; n++) {
    const row = await invoke<MoveSnapshot>(h, "get_linear_move", {
      projectId,
      ...(requestId ? { requestId } : {}),
    });
    if (row && row.state !== "running") return row;
    await Bun.sleep(5);
  }
  throw new Error("Move did not settle");
}
