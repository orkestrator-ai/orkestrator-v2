import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import {
  environmentResourceHandlers,
  projectResourceHandlers,
} from "@/lib/project-environment-resource-handlers";
import { requestResourceResync } from "@/lib/resource-sync";
import { startStoreResourceSync, storeResourceHandlersFor } from "@/lib/store-resource-sync";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import type { Environment, Project } from "@/types";

const NODE_A = "bk_project-sync-a" as BackendId;
const NODE_B = "bk_project-sync-b" as BackendId;
const HANDLERS = [projectResourceHandlers, environmentResourceHandlers];

function project(id: string, name: string): Project {
  return { id, name, gitUrl: "", localPath: null, addedAt: "2026-11-07T00:00:00.000Z", order: 0 };
}

function environment(id: string, projectId: string, name: string): Environment {
  return {
    id,
    projectId,
    name,
    branch: name,
    containerId: null,
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-11-07T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    setupPhase: "ready",
  };
}

/** A node whose project `p-1` holds environment `env-1`: ids are node-local, so both nodes use them. */
function nodeClient(nodeId: BackendId, label: string): FakeNodeClient {
  return new FakeNodeClient({
    nodeId,
    invoke: {
      get_projects: [project("p-1", `project-${label}`)],
      get_environment_snapshots: ({ projectId }: Readonly<Record<string, unknown>>) =>
        projectId === "p-1" ? [environment("env-1", "p-1", `env-${label}`)] : [],
    },
  });
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

let windowScope: WindowScope;
let clientA: FakeNodeClient;
let clientB: FakeNodeClient;
let scopeA: NodeScope;
let scopeB: NodeScope;
const stops: Array<() => void> = [];

beforeEach(() => {
  clientA = nodeClient(NODE_A, "a");
  clientB = nodeClient(NODE_B, "b");
  windowScope = new WindowScope();
  scopeA = windowScope.open({ role: "command", client: clientA });
  scopeB = windowScope.open({ role: "leaf", client: clientB });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  windowScope.dispose();
});

test("both registrations run on every scope", () => {
  expect(storeResourceHandlersFor(scopeB, HANDLERS)).toEqual(HANDLERS);
});

test("each scope's resync reads its own node into its own stores, with the same ids", async () => {
  stops.push(startStoreResourceSync({}, { scope: scopeA, handlers: HANDLERS }));
  stops.push(startStoreResourceSync({}, { scope: scopeB, handlers: HANDLERS }));

  requestResourceResync(scopeB);
  await settle();

  expect(clientB.calls("get_projects")).toHaveLength(1);
  expect(clientB.calls("get_environment_snapshots")).toHaveLength(1);
  expect(clientA.calls("get_projects")).toHaveLength(0);
  expect(
    scopeB
      .store(projectStore)
      .getState()
      .projects.map(({ name }) => name),
  ).toEqual(["project-b"]);
  expect(scopeB.store(environmentStore).getState().getEnvironmentById("env-1")?.name).toBe("env-b");
  // The other node's stores are untouched by B's resync.
  expect(scopeA.store(projectStore).getState().projects).toEqual([]);
  expect(scopeA.store(environmentStore).getState().environments).toEqual([]);

  requestResourceResync(scopeA);
  await settle();

  expect(scopeA.store(environmentStore).getState().getEnvironmentById("env-1")?.name).toBe("env-a");
  expect(scopeB.store(environmentStore).getState().getEnvironmentById("env-1")?.name).toBe("env-b");
});

test("a project mutation on one node does not make the other node's read stale", async () => {
  stops.push(startStoreResourceSync({}, { scope: scopeB, handlers: HANDLERS }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  clientB.respond("get_projects", async () => {
    await gate;
    return [project("p-1", "project-b")];
  });

  requestResourceResync(scopeB);
  await settle();
  // While B's read is in flight, A's projects change locally.
  scopeA.store(projectStore).getState().addProject(project("p-9", "local-a"));
  release();
  await settle();

  expect(clientB.calls("get_projects")).toHaveLength(1);
  expect(
    scopeB
      .store(projectStore)
      .getState()
      .projects.map(({ name }) => name),
  ).toEqual(["project-b"]);
});

describe("conditional list reads (UI-performance item 2005)", () => {
  const GENERATION = "a".repeat(32);
  const R1 = "1".repeat(32);
  const R2 = "2".repeat(32);

  /** A node that answers `unchanged` when the read names its current revision. */
  function conditionalNode(state: {
    projects: Project[];
    environments: Environment[];
    projectRevision: string;
    environmentRevision: string;
  }): FakeNodeClient {
    const answer = (rows: unknown[], revision: string, args: Readonly<Record<string, unknown>>) =>
      args.knownManifestGeneration === GENERATION && args.knownResourceRevision === revision
        ? { status: "unchanged", generation: GENERATION, revision }
        : { status: "changed", generation: GENERATION, revision, snapshot: rows };
    return new FakeNodeClient({
      nodeId: "bk_conditional" as BackendId,
      invoke: {
        get_projects: (args: Readonly<Record<string, unknown>>) =>
          answer(state.projects, state.projectRevision, args),
        get_environment_snapshots: (args: Readonly<Record<string, unknown>>) =>
          answer(
            state.environments.filter(({ projectId }) => projectId === args.projectId),
            state.environmentRevision,
            args,
          ),
      },
    });
  }

  test("an unchanged node confirms the held rows without a body", async () => {
    const state = {
      projects: [project("p-1", "one")],
      environments: [environment("env-1", "p-1", "env-one")],
      projectRevision: R1,
      environmentRevision: R1,
    };
    const client = conditionalNode(state);
    const scope = windowScope.open({ role: "leaf", client });
    stops.push(startStoreResourceSync({}, { scope, handlers: HANDLERS }));

    requestResourceResync(scope);
    await settle();
    expect(client.calls("get_projects")[0]?.args.knownResourceRevision).toBe("0".repeat(32));
    const projectsHeld = scope.store(projectStore).getState().projects;
    const environmentsHeld = scope.store(environmentStore).getState().environments;
    expect(projectsHeld.map(({ name }) => name)).toEqual(["one"]);
    expect(environmentsHeld.map(({ name }) => name)).toEqual(["env-one"]);

    requestResourceResync(scope);
    await settle();
    expect(client.calls("get_projects")[1]?.args.knownResourceRevision).toBe(R1);
    expect(client.calls("get_environment_snapshots")[1]?.args.knownResourceRevision).toBe(R1);
    expect(scope.store(projectStore).getState().projects).toEqual(projectsHeld);
    // The confirmed rows are held at R1, so the next read names it again.
    requestResourceResync(scope);
    await settle();
    expect(client.calls("get_projects")[2]?.args.knownResourceRevision).toBe(R1);
    expect(client.calls("get_environment_snapshots")[2]?.args.knownResourceRevision).toBe(R1);
    expect(
      scope
        .store(environmentStore)
        .getState()
        .environments.map(({ name }) => name),
    ).toEqual(["env-one"]);

    // A changed node answers the list and the new revision.
    state.projects = [project("p-1", "renamed")];
    state.projectRevision = R2;
    requestResourceResync(scope);
    await settle();
    expect(
      scope
        .store(projectStore)
        .getState()
        .projects.map(({ name }) => name),
    ).toEqual(["renamed"]);
  });

  test("a store written since the read, or a project the held rows never covered, names no revision", async () => {
    const state = {
      projects: [project("p-1", "one")],
      environments: [environment("env-1", "p-1", "env-one")],
      projectRevision: R1,
      environmentRevision: R1,
    };
    const client = conditionalNode(state);
    const scope = windowScope.open({ role: "leaf", client });
    stops.push(startStoreResourceSync({}, { scope, handlers: HANDLERS }));
    requestResourceResync(scope);
    await settle();

    // A local write replaces the array the revision was recorded against.
    scope.store(projectStore).getState().addProject(project("p-2", "two"));
    state.projects = [project("p-1", "one"), project("p-2", "two")];
    state.environments = [...state.environments, environment("env-2", "p-2", "env-two")];
    requestResourceResync(scope);
    await settle();
    const projectReads = client.calls("get_projects");
    expect(projectReads.at(-1)?.args.knownResourceRevision).toBe("0".repeat(32));
    // p-2 was never read at R1, so its read names no copy and its rows arrive.
    const p2Read = client
      .calls("get_environment_snapshots")
      .filter(({ args }) => args.projectId === "p-2")
      .at(-1);
    expect(p2Read?.args.knownResourceRevision).toBe("0".repeat(32));
    expect(scope.store(environmentStore).getState().getEnvironmentById("env-2")?.name).toBe(
      "env-two",
    );
  });
});
