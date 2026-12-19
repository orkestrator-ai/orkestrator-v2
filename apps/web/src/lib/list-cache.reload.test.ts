/**
 * UI-performance item 2005, PL-1 end to end: a reload of an unchanged node
 * confirms its projects, environments and pipelines without a body, from the
 * node snapshot and the sealed list cache, and an older snapshot, a stale
 * revision or a restarted backend still reads the lists in full.
 *
 * Two page loads share one fake backend (`FakeBackend`): its generation,
 * revisions and list cache key are the backend process's, so a reload against
 * the same process can open the cache, and a "restart" cannot.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { BackendId } from "@orkestrator/protocol/federation";
import * as backendModule from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createProjectsEnvironmentsApi } from "@/lib/backend/projects-environments";
import { listPartRevisionFor } from "@/lib/list-revisions";
import {
  hydrateBuildPipelinesForProject,
  isBuildPipelineDetailOmitted,
} from "./build-pipeline-persistence";
import {
  configureListCache,
  createListCacheStore,
  importListCacheKey,
  openSealedListCache,
  startListCacheWriter,
  type ListCachePayload,
} from "./list-cache";
import {
  configureNodeSnapshots,
  captureNodeSnapshot,
  hydrateScopeFromSnapshot,
} from "./node-snapshots";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  createNodeSnapshotStore,
  memorySnapshotBackend,
  type MemorySnapshotBackend,
  type NodeSnapshotStore,
} from "@/lib/node-scope/snapshot-store";
import { scopeSnapshotSync } from "@/lib/node-scope/snapshot-sync";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { requestResourceResync, resetResourceSync } from "@/lib/resource-sync";
import { startStoreResourceSync, STORE_RESOURCE_HANDLERS } from "@/lib/store-resource-sync";
import {
  BUILD_PIPELINE_VERSION,
  buildPipelineStore,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";

const LEAF = "bk_leaf" as BackendId;
const hex = () => randomBytes(16).toString("hex");

const project: Project = {
  id: "project-1",
  name: "Checkout",
  gitUrl: "https://github.com/acme/checkout.git",
  localPath: "/srv/checkout",
  addedAt: "2026-11-01T10:00:00.000Z",
  order: 0,
};

/** A list row with the fields the snapshot may not keep (paths, prompt flags, setup). */
const environment = {
  id: "env-1",
  projectId: project.id,
  name: "feature",
  branch: "feature/x",
  containerId: null,
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-11-02T10:00:00.000Z",
  networkAccessMode: "full",
  order: 0,
  environmentType: "local",
  worktreePath: "/srv/worktrees/feature",
  setupScriptsComplete: true,
  hasInitialPrompt: true,
} as unknown as Environment;

function pipeline(): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: project.id,
    environmentId: environment.id,
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-07-29T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
      description: "the ticket text",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 0,
    controller: "backend",
  };
}

type Args = Readonly<Record<string, unknown>>;
type Answer = "unchanged" | "changed" | "plain";

/** One backend process: its lists, their revisions and its list cache key. */
class FakeBackend {
  generation = hex();
  key = randomBytes(32).toString("base64url");
  revisions = { project: hex(), environment: hex(), pipeline: hex() };
  environments: Environment[] = [environment];
  pipelineRevision = 4;
  readonly answers: Array<{ command: string; answer: Answer }> = [];

  restart(): void {
    this.generation = hex();
    this.key = randomBytes(32).toString("base64url");
  }

  private conditional(command: string, args: Args, revision: string, load: () => unknown): unknown {
    if (args.knownManifestGeneration === undefined) {
      this.answers.push({ command, answer: "plain" });
      return load();
    }
    if (
      args.knownManifestGeneration === this.generation &&
      args.knownResourceRevision === revision
    ) {
      this.answers.push({ command, answer: "unchanged" });
      return { status: "unchanged", generation: this.generation, revision };
    }
    this.answers.push({ command, answer: "changed" });
    return { status: "changed", generation: this.generation, revision, snapshot: load() };
  }

  client(): FakeNodeClient {
    const environments = (args: Args) =>
      this.environments.filter((row) => row.projectId === args.projectId);
    return new FakeNodeClient({
      nodeId: LEAF,
      invoke: {
        get_list_cache_key: () => ({ key: this.key }),
        get_projects: (args: Args) =>
          this.conditional("get_projects", args, this.revisions.project, () => [project]),
        get_environment_snapshots: (args: Args) =>
          this.conditional("get_environment_snapshots", args, this.revisions.environment, () =>
            environments(args),
          ),
        get_environments: (args: Args) =>
          this.conditional("get_environments", args, this.revisions.environment, () =>
            environments(args),
          ),
        list_build_pipelines: (args: Args) =>
          this.conditional("list_build_pipelines", args, this.revisions.pipeline, () => {
            const known = (args.knownRevisions ?? {}) as Record<string, number>;
            const record = {
              version: BUILD_PIPELINE_VERSION,
              id: "pipeline-1",
              projectId: project.id,
              environmentId: environment.id,
              snapshot: pipeline(),
              revision: this.pipelineRevision,
              updatedAt: "2026-07-29T00:00:00.000Z",
            };
            return {
              ids: [record.id],
              records: known[record.id] === record.revision ? [] : [record],
            };
          }),
      },
    });
  }

  answered(command: string): Answer[] {
    return this.answers.filter((entry) => entry.command === command).map(({ answer }) => answer);
  }
}

let windows: WindowScope[];
let snapshotStore: NodeSnapshotStore;
let listBackend: MemorySnapshotBackend;
const restores: Array<() => void> = [];
const stops: Array<() => void> = [];

beforeEach(() => {
  windows = [];
  snapshotStore = createNodeSnapshotStore(memorySnapshotBackend());
  listBackend = memorySnapshotBackend();
  restores.push(configureNodeSnapshots(snapshotStore));
  restores.push(configureListCache(createListCacheStore(listBackend)));
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const restore of restores.splice(0)) restore();
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait, in real time, until `condition` holds or `timeoutMs` passes; the
 * caller asserts afterwards. The writer runs on a 5 ms interval, and a fixed
 * count of zero-delay turns is no clock: on Bun 1.5 thirty of them finish
 * before its next tick is due.
 */
async function eventually(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition()) && performance.now() < deadline) await sleep(1);
}

async function settle(rounds = 8): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await flush();
}

/** One page load: a leaf scope on `backend`, optionally hydrated from the node's snapshot. */
async function pageLoad(backend: FakeBackend, options: { hydrate: boolean }) {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const client = backend.client();
  const scope = windowScope.open({ role: "leaf", client });
  if (options.hydrate) {
    const snapshot = await snapshotStore.read(LEAF);
    if (snapshot) hydrateScopeFromSnapshot(scope, snapshot);
  }
  // The boot reads: the store resync (projects, then environments) and the
  // pipeline list, as the workspace reads it at mount.
  const stop = startStoreResourceSync(
    {},
    {
      scope,
      handlers: STORE_RESOURCE_HANDLERS.filter((entry) =>
        ["projects", "environments"].includes(entry.name),
      ),
    },
  );
  stops.push(() => {
    stop();
    resetResourceSync(scope);
  });
  requestResourceResync(scope);
  await settle();
  await hydrateBuildPipelinesForProject(project.id, undefined, scope);
  await settle();
  return { scope, client };
}

/**
 * The snapshot kinds still waiting for an authoritative read. Only the
 * configuration, which these page loads do not read, may remain.
 */
function pendingReads(scope: NodeScope): readonly string[] {
  const sync = scopeSnapshotSync(scope).get();
  return sync.state === "resyncing" ? sync.pending : [];
}

/** Writes the scope's snapshot and sealed list cache, as the warm service does. */
async function writeCaches(scope: NodeScope): Promise<void> {
  await snapshotStore.write(captureNodeSnapshot(scope));
  const stop = startListCacheWriter(scope, { firstWriteMs: 0 });
  await eventually(() => listBackend.bodies.has(LEAF));
  stop();
  expect(listBackend.bodies.has(LEAF)).toBe(true);
}

test("an unchanged node reloads its projects, environments and pipelines without a body", async () => {
  const backend = new FakeBackend();
  const first = await pageLoad(backend, { hydrate: false });
  expect(backend.answered("get_projects")).toEqual(["changed"]);
  expect(backend.answered("get_environment_snapshots")).toEqual(["changed"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["changed"]);
  await writeCaches(first.scope);
  // Nothing readable on disk carries the paths or the ticket text.
  const sealed = listBackend.bodies.get(LEAF)!;
  expect(sealed).not.toContain("/srv/worktrees/feature");
  expect(sealed).not.toContain("the ticket text");
  backend.answers.length = 0;

  const { scope } = await pageLoad(backend, { hydrate: true });

  expect(backend.answered("get_projects")).toEqual(["unchanged"]);
  expect(backend.answered("get_environment_snapshots")).toEqual(["unchanged"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["unchanged"]);
  // The rows kept are whole (the snapshot alone keeps no worktree path), and
  // marked authoritative: only the configuration read is still to come.
  const environments = scope.store(environmentStore).getState();
  expect(environments.environments).toEqual([environment]);
  expect(environments.authoritativeProjectIds.has(project.id)).toBe(true);
  expect(scope.store(projectStore).getState()).toMatchObject({
    hasLoaded: true,
    projects: [project],
  });
  expect(pendingReads(scope)).toEqual(["config"]);
  const kept = scope.store(buildPipelineStore).getState().pipelines.get("pipeline-1");
  expect(kept?.backendRevision).toBe(4);
  expect(kept?.taskSnapshot.description).toBe("the ticket text");
  // Shown as a list row: a view that shows its detail reads the pipeline.
  expect(isBuildPipelineDetailOmitted(kept)).toBe(true);
});

test("the sidebar's reconciling environment read is answered unchanged too", async () => {
  const backend = new FakeBackend();
  const first = await pageLoad(backend, { hydrate: false });
  await writeCaches(first.scope);
  backend.answers.length = 0;
  const { scope, client } = await pageLoad(backend, { hydrate: true });
  // `get_environments` reconciles the container status first, then answers
  // conditionally on the revision the cache seeded (see useEnvironments).
  const held = scope.store(environmentStore).getState().environments;
  const known = listPartRevisionFor(scope, "environment", project.id, held);
  expect(known).not.toBeNull();
  const api = backendApiForScope(scope, createProjectsEnvironmentsApi, backendModule);
  const answer = await api.getEnvironmentsConditional(project.id, known!);
  expect(answer.status).toBe("unchanged");
  expect(client.invocations.some((call) => call.command === "get_list_cache_key")).toBe(true);
});

test("a stale revision reads the changed list in full and keeps the rest unchanged", async () => {
  const backend = new FakeBackend();
  const first = await pageLoad(backend, { hydrate: false });
  await writeCaches(first.scope);
  backend.answers.length = 0;
  // Another client renamed the environment while this window was closed.
  backend.revisions.environment = hex();
  backend.environments = [{ ...environment, name: "feature (renamed)" }];

  const { scope } = await pageLoad(backend, { hydrate: true });

  expect(backend.answered("get_projects")).toEqual(["unchanged"]);
  expect(backend.answered("get_environment_snapshots")).toEqual(["changed"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["unchanged"]);
  expect(scope.store(environmentStore).getState().environments[0]?.name).toBe("feature (renamed)");
});

test("a snapshot from an older build, without revisions or a cache, reads every list in full", async () => {
  const backend = new FakeBackend();
  const first = await pageLoad(backend, { hydrate: false });
  const { listRevisions: _none, ...older } = captureNodeSnapshot(first.scope);
  await snapshotStore.write(older);
  backend.answers.length = 0;

  const { scope } = await pageLoad(backend, { hydrate: true });

  expect(backend.answered("get_projects")).toEqual(["changed"]);
  expect(backend.answered("get_environment_snapshots")).toEqual(["changed"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["changed"]);
  expect(scope.store(environmentStore).getState().environments).toEqual([environment]);
  expect(pendingReads(scope)).toEqual(["config"]);
});

test("after a backend restart the cache cannot open: it is dropped and the lists read in full", async () => {
  const backend = new FakeBackend();
  const first = await pageLoad(backend, { hydrate: false });
  await writeCaches(first.scope);
  backend.answers.length = 0;
  backend.restart();

  const { scope } = await pageLoad(backend, { hydrate: true });

  expect(backend.answered("get_environment_snapshots")).toEqual(["changed"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["changed"]);
  expect(listBackend.bodies.has(LEAF)).toBe(false);
  expect(scope.store(environmentStore).getState().environments).toEqual([environment]);
});

test("a running writer reseals authoritative lists after its backend restarts", async () => {
  const backend = new FakeBackend();
  const { scope } = await pageLoad(backend, { hydrate: false });
  const stop = startListCacheWriter(scope, { firstWriteMs: 0, intervalMs: 5 });
  stops.push(stop);
  await eventually(() => listBackend.bodies.has(LEAF));
  const sealedBefore = listBackend.bodies.get(LEAF);
  expect(sealedBefore).toBeDefined();

  backend.restart();
  requestResourceResync(scope);
  await settle();
  await hydrateBuildPipelinesForProject(project.id, undefined, scope);
  const key = await importListCacheKey(backend.key);
  // Assigned inside the poll below, so keep its declared type unnarrowed.
  let rewritten = null as ListCachePayload | null;
  await eventually(async () => {
    const body = listBackend.bodies.get(LEAF);
    if (!body || body === sealedBefore) return false;
    rewritten = await openSealedListCache(JSON.parse(body), key);
    return rewritten?.pipelines[0]?.generation === backend.generation;
  });
  expect(rewritten?.environments[0]?.generation).toBe(backend.generation);
  expect(rewritten?.pipelines[0]?.generation).toBe(backend.generation);
  await snapshotStore.write(captureNodeSnapshot(scope));
  stop();
  backend.answers.length = 0;

  await pageLoad(backend, { hydrate: true });
  expect(backend.answered("get_environment_snapshots")).toEqual(["unchanged"]);
  expect(backend.answered("list_build_pipelines")).toEqual(["unchanged"]);
});
