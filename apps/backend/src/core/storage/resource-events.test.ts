import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "./service.js";
import { foldRepeatedChanges } from "./changes.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { databaseStoreForPath } from "./stores.js";
import { seedStore } from "./test-support.js";
import { nativeSessionInvalidationMetrics } from "../native-session-invalidation-metrics.js";
import {
  RESOURCE_MANIFEST_KINDS,
  type ResourceChange,
  type ResourceManifestKind,
} from "@orkestrator/protocol/resource-events";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import type { Environment, Project } from "../models.js";

async function withStorage<T>(
  run: (storage: StorageService, changes: ResourceChange[]) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-resource-events-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const changes: ResourceChange[] = [];
  storage.setResourceChangeListener((change) => changes.push(change));
  try {
    return await run(storage, changes);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function project(id: string): Project {
  return {
    id,
    name: id,
    gitUrl: `https://example.invalid/${id}.git`,
    localPath: null,
    addedAt: new Date(0).toISOString(),
    order: 0,
  };
}

function environment(id: string, projectId: string): Environment {
  return {
    id,
    projectId,
    name: id,
    branch: "main",
    containerId: null,
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
  } as Environment;
}

function kinds(changes: ResourceChange[]): string[] {
  return changes.map((change) => change.resource);
}

const RESOURCE_MANIFEST_FILES: Record<ResourceManifestKind, string> = {
  project: "projects.json",
  environment: "environments.json",
  session: "sessions.json",
  config: "config.json",
  kanban: "kanban.json",
  "project-notes": "project-notes.json",
  "feature-plan": "feature-plans.json",
  "pane-layout": "pane-layouts.json",
  "multi-review": "multi-reviews.json",
  "build-pipeline": "build-pipelines.json",
  "prompt-queue": "prompt-queues.json",
  "agent-mail-summary": "agent-mail.json",
};

/**
 * Replaces a manifest resource's persisted value the way another process
 * would: a database store through its own connection, the configuration (which
 * stays a file the desktop process also writes) by renaming a new file in.
 */
async function replaceManifestStore(
  storage: StorageService,
  resource: ResourceManifestKind,
  value: unknown,
): Promise<void> {
  const file = RESOURCE_MANIFEST_FILES[resource];
  if (databaseStoreForPath(file) !== null) {
    seedStore(storage.getDataDir(), file, value);
    return;
  }
  const target = path.join(storage.getDataDir(), file);
  const temporary = `${target}.test-replacement`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, target);
}

describe("StorageService resource change announcements", () => {
  test("returns stable manifest revisions and changes only the written store", async () => {
    await withStorage(async (storage) => {
      const first = await storage.getResourceRevisionManifest();
      const stable = await storage.getResourceRevisionManifest(first.generation, first.revisions);
      expect(first.reset).toBe(true);
      expect(stable).toEqual({
        generation: first.generation,
        reset: false,
        revisions: {},
      });

      await storage.addProject(project("p1"));
      const changed = await storage.getResourceRevisionManifest(first.generation, first.revisions);
      expect(changed.reset).toBe(false);
      expect(Object.keys(changed.revisions)).toEqual(["project"]);
    });
  });

  test("detects a write from another backend sharing the data directory", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-resource-manifest-"));
    const reader = new StorageService(dataDir);
    const writer = new StorageService(dataDir);
    await reader.init();
    await writer.init();
    try {
      const known = await reader.getResourceRevisionManifest();
      await writer.addProject(project("external"));
      const observed = await reader.getResourceRevisionManifest(known.generation, known.revisions);
      expect(Object.keys(observed.revisions)).toEqual(["project"]);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("changes generation on restart and omits an unchanged snapshot body", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-resource-generation-"));
    const first = new StorageService(dataDir);
    await first.init();
    try {
      const manifest = await first.getResourceRevisionManifest();
      const projectRevision = manifest.revisions.project!;
      let loads = 0;
      const unchanged = await first.readConditionalResourceSnapshot(
        "project",
        manifest.generation,
        projectRevision,
        () => {
          loads += 1;
          return first.loadProjects();
        },
      );
      expect(unchanged).toEqual({
        status: "unchanged",
        generation: manifest.generation,
        revision: projectRevision,
      });
      expect(loads).toBe(0);

      const restarted = new StorageService(dataDir);
      await restarted.init();
      const afterRestart = await restarted.getResourceRevisionManifest(
        manifest.generation,
        manifest.revisions,
      );
      expect(afterRestart.generation).not.toBe(manifest.generation);
      expect(afterRestart.reset).toBe(true);
      expect(Object.keys(afterRestart.revisions).length).toBeGreaterThan(0);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("exposes the same generation through direct and manifest reads", async () => {
    await withStorage(async (storage) => {
      const generation = storage.getResourceGeneration();
      const manifest = await storage.getResourceRevisionManifest();

      expect(generation).toMatch(/^[a-f0-9]{32}$/);
      expect(manifest.generation).toBe(generation);
    });
  });

  test("returns changed snapshots for generation and revision mismatches", async () => {
    await withStorage(async (storage) => {
      const manifest = await storage.getResourceRevisionManifest();
      const expectedRevision = manifest.revisions.project!;
      let loads = 0;
      const load = async () => {
        loads += 1;
        return [{ id: `snapshot-${loads}` }];
      };

      await expect(
        storage.readConditionalResourceSnapshot("project", "0".repeat(32), expectedRevision, load),
      ).resolves.toEqual({
        status: "changed",
        generation: manifest.generation,
        revision: expectedRevision,
        snapshot: [{ id: "snapshot-1" }],
      });

      await expect(
        storage.readConditionalResourceSnapshot(
          "project",
          manifest.generation,
          "0".repeat(32),
          load,
        ),
      ).resolves.toEqual({
        status: "changed",
        generation: manifest.generation,
        revision: expectedRevision,
        snapshot: [{ id: "snapshot-2" }],
      });
      expect(loads).toBe(2);
    });
  });

  test("propagates snapshot loader failures", async () => {
    await withStorage(async (storage) => {
      const manifest = await storage.getResourceRevisionManifest();
      const failure = new Error("snapshot load failed");

      await expect(
        storage.readConditionalResourceSnapshot(
          "project",
          manifest.generation,
          "0".repeat(32),
          async () => {
            throw failure;
          },
        ),
      ).rejects.toBe(failure);
    });
  });

  test("does not bless a snapshot when its resource changes during the load", async () => {
    await withStorage(async (storage) => {
      const manifest = await storage.getResourceRevisionManifest();
      const before = manifest.revisions.project!;

      const result = await storage.readConditionalResourceSnapshot(
        "project",
        manifest.generation,
        "0".repeat(32),
        async () => {
          await replaceManifestStore(storage, "project", [{ id: "new" }]);
          return [{ id: "old" }];
        },
      );
      const after = await storage.getResourceSnapshotRevision("project");

      expect(result).toEqual({
        status: "changed",
        generation: manifest.generation,
        revision: before,
        snapshot: [{ id: "old" }],
      });
      expect(after).not.toBe(result.revision);
    });
  });

  test("maps every manifest resource to its own persistent store", async () => {
    await withStorage(async (storage) => {
      expect(Object.keys(RESOURCE_MANIFEST_FILES)).toEqual([...RESOURCE_MANIFEST_KINDS]);
      // Only the configuration stays a file; every other resource is a store.
      expect(
        RESOURCE_MANIFEST_KINDS.filter(
          (resource) => databaseStoreForPath(RESOURCE_MANIFEST_FILES[resource]) === null,
        ),
      ).toEqual(["config"]);

      for (const [index, resource] of RESOURCE_MANIFEST_KINDS.entries()) {
        const before = await storage.getResourceRevisionManifest();
        await replaceManifestStore(storage, resource, { resource, marker: "x".repeat(index + 1) });
        const after = await storage.getResourceRevisionManifest(
          before.generation,
          before.revisions,
        );

        expect(after.reset).toBe(false);
        expect(Object.keys(after.revisions)).toEqual([resource]);
      }
    });
  });

  test("announces project create, update, reorder and delete", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      expect(changes.at(-1)).toMatchObject({ resource: "project", id: "p1" });

      await storage.updateProject("p1", { name: "renamed" });
      expect(changes.at(-1)).toMatchObject({ resource: "project", id: "p1" });

      await storage.addProject(project("p2"));
      changes.length = 0;
      await storage.reorderProjects(["p2", "p1"]);
      // A reorder touches every record, so each one is announced.
      expect(new Set(changes.map((change) => change.id))).toEqual(new Set(["p1", "p2"]));

      changes.length = 0;
      await storage.removeProject("p1");
      expect(changes.at(-1)).toMatchObject({ resource: "project", id: "p1" });
    });
  });

  test("attributes every environment lifecycle announcement to its project", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      await storage.addEnvironment(environment("e2", "p1"));
      expect(changes.at(-1)).toMatchObject({
        resource: "environment",
        id: "e2",
        projectId: "p1",
      });

      changes.length = 0;
      await storage.updateEnvironment("e1", { status: "running" });
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      changes.length = 0;
      await storage.recordEnvironmentActivity("e1", new Date(1000).toISOString());
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      changes.length = 0;
      const completionAt = new Date(2000).toISOString();
      await storage.recordEnvironmentCompletion("e1", completionAt);
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      changes.length = 0;
      await storage.setEnvironmentUnread("e1", false, completionAt);
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      changes.length = 0;
      await storage.setEnvironmentAgentActivity(
        "e1",
        "working",
        new Date(3000).toISOString(),
        "frontend",
        "renderer-1",
      );
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      const withLease = await storage.getEnvironment("e1");
      const lease = Object.values(withLease!.frontendAgentActivityObservers ?? {})[0]!;
      changes.length = 0;
      await storage.expireFrontendAgentActivityLeases(Date.parse(lease.leaseExpiresAt) + 1);
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);

      changes.length = 0;
      await storage.reorderEnvironments("p1", ["e2", "e1"]);
      expect(changes).toHaveLength(2);
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: "environment",
            id: "e1",
            projectId: "p1",
          }),
          expect.objectContaining({
            resource: "environment",
            id: "e2",
            projectId: "p1",
          }),
        ]),
      );

      changes.length = 0;
      await storage.removeEnvironment("e1");
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "environment",
          id: "e1",
          projectId: "p1",
        }),
      ]);
    });
  });

  test("does not announce when a no-op activity record changes nothing", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      await storage.recordEnvironmentActivity("e1", new Date(5000).toISOString());
      await storage.setEnvironmentAgentActivity("e1", "working", new Date(5000).toISOString());

      changes.length = 0;
      // An older timestamp is discarded without a write, so nothing is announced.
      await storage.recordEnvironmentActivity("e1", new Date(1000).toISOString());
      await storage.setEnvironmentAgentActivity("e1", "idle", new Date(1000).toISOString());
      expect(changes).toEqual([]);
    });
  });

  test("does not announce pure agent-activity lease renewals", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      const base = Date.now();
      const at = (offset: number) => new Date(base + offset).toISOString();

      // First observation is a genuine transition and must announce.
      await storage.setEnvironmentAgentActivity(
        "e1",
        "working",
        at(1_000),
        "frontend",
        "renderer-token",
      );
      expect(changes.at(-1)).toMatchObject({ resource: "environment", id: "e1" });

      changes.length = 0;
      // Same observer, same state: a pure renewal refreshes only timestamps
      // and must not fan out a refetch to every connected client.
      await storage.setEnvironmentAgentActivity(
        "e1",
        "working",
        at(2_000),
        "frontend",
        "renderer-token",
      );
      expect(changes).toEqual([]);
      // ...but the lease itself still persisted.
      const renewed = await storage.getEnvironment("e1");
      const observer = Object.values(renewed!.frontendAgentActivityObservers ?? {})[0]!;
      expect(observer.updatedAt).toBe(at(2_000));

      // A new source appearing is structural and announces.
      await storage.setEnvironmentAgentActivity("e1", "working", at(3_000), "claude-terminal");
      expect(changes.at(-1)).toMatchObject({ resource: "environment", id: "e1" });

      changes.length = 0;
      // A same-state terminal refresh is also a pure timestamp refresh.
      await storage.setEnvironmentAgentActivity("e1", "working", at(4_000), "claude-terminal");
      expect(changes).toEqual([]);

      // A real per-observer state change announces even though the aggregate
      // stays "working" via the terminal source.
      await storage.setEnvironmentAgentActivity(
        "e1",
        "idle",
        at(5_000),
        "frontend",
        "renderer-token",
      );
      expect(changes.at(-1)).toMatchObject({ resource: "environment", id: "e1" });
    });
  });

  test("does not rewrite or announce a field-equal environment update", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      // First stop clears activity state and legitimately announces.
      await storage.updateEnvironment("e1", { name: "renamed", status: "stopped" });

      changes.length = 0;
      const before = await storage.getEnvironment("e1");
      // Re-applying the identical update merges to a field-equal record.
      await storage.updateEnvironment("e1", { name: "renamed", status: "stopped" });
      expect(changes).toEqual([]);
      expect(await storage.getEnvironment("e1")).toEqual(before!);
    });
  });

  test("announces kanban changes against the owning project", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      const task = await storage.kanban.addKanbanTask("p1", "title", "body");
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });

      await storage.kanban.updateKanbanTask(task.id, { title: "next" });
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });

      await storage.kanban.addKanbanComment(task.id, "comment");
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });

      await storage.kanban.deleteKanbanTask(task.id);
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });
    });
  });

  test("announces sessions against their environment, not the session id", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));

      changes.length = 0;
      const session = await storage.createSession("e1", "container-1", "tab-1", "plain");
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });

      await storage.updateSession(session.id, { status: "disconnected" });
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });

      await storage.removeSession(session.id);
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });
    });
  });

  test("announces session reorder, disconnect, and bulk removal", async () => {
    await withStorage(async (storage, changes) => {
      const first = await storage.createSession("e1", "container-1", "tab-1", "plain");
      const second = await storage.createSession("e1", "container-1", "tab-2", "plain");

      changes.length = 0;
      await storage.reorderSessions("e1", [second.id, first.id]);
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });

      changes.length = 0;
      await storage.disconnectEnvironmentSessions("e1");
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });

      changes.length = 0;
      await storage.removeSessionsByEnvironment("e1");
      expect(changes.at(-1)).toMatchObject({ resource: "session", id: "e1" });
    });
  });

  test("announces Kanban comment and image additions and deletions", async () => {
    await withStorage(async (storage, changes) => {
      const task = await storage.kanban.addKanbanTask("p1", "title", "body");
      const commented = await storage.kanban.addKanbanComment(task.id, "comment");

      changes.length = 0;
      await storage.kanban.deleteKanbanComment(task.id, commented.comments[0]!.id);
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });

      const onePixelPng = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
          '<rect width="1" height="1"/></svg>',
      ).toString("base64");
      changes.length = 0;
      const imaged = await storage.kanban.addKanbanImage(task.id, "pixel.png", onePixelPng);
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });

      changes.length = 0;
      await storage.kanban.deleteKanbanImage(task.id, imaged.images[0]!.id);
      expect(changes.at(-1)).toMatchObject({ resource: "kanban", id: "p1" });
    });
  });

  test("announces feature plans and project notes against the project", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));

      const plan = await storage.kanban.createFeaturePlan("p1");
      expect(changes.at(-1)).toMatchObject({ resource: "feature-plan", id: "p1" });

      await storage.kanban.appendFeaturePlanMessage(plan.id, "user", "hello");
      expect(changes.at(-1)).toMatchObject({ resource: "feature-plan", id: "p1" });

      await storage.kanban.saveProjectNotes("p1", "notes");
      expect(changes.at(-1)).toMatchObject({ resource: "project-notes", id: "p1" });
    });
  });

  test("announces feature-plan updates and story messages against the project", async () => {
    await withStorage(async (storage, changes) => {
      const plan = await storage.kanban.createFeaturePlan("p1");
      const story = {
        id: "story-1",
        title: "Story",
        description: "Description",
        acceptanceCriteria: ["works"],
        messages: [],
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      };

      changes.length = 0;
      await storage.kanban.updateFeaturePlan(plan.id, { title: "renamed", stories: [story] });
      expect(changes.at(-1)).toMatchObject({ resource: "feature-plan", id: "p1" });

      changes.length = 0;
      await storage.kanban.appendFeatureStoryMessage(plan.id, story.id, "user", "refine it");
      expect(changes.at(-1)).toMatchObject({ resource: "feature-plan", id: "p1" });
    });
  });

  test("announces config writes", async () => {
    await withStorage(async (storage, changes) => {
      await storage.updateGlobalConfig((await storage.loadConfig()).global);
      expect(changes.at(-1)).toMatchObject({ resource: "config", id: "app" });

      await storage.setGitHubToken("token");
      expect(changes.at(-1)).toMatchObject({ resource: "config", id: "app" });

      await storage.updateRepositoryConfig("p1", {
        defaultBranch: "develop",
        prBaseBranch: "main",
      });
      expect(changes.at(-1)).toMatchObject({ resource: "config", id: "app" });

      await storage.saveConfig(await storage.loadConfig());
      expect(changes.at(-1)).toMatchObject({ resource: "config", id: "app" });
    });
  });

  test("announces pane layout and multi review writes and deletes", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));

      changes.length = 0;
      await storage.savePaneLayout(
        "e1",
        {
          version: 1,
          containerId: null,
          activePaneId: "pane-1",
          root: { kind: "leaf", id: "pane-1", tabs: [] },
        },
        0,
      );
      expect(changes.at(-1)).toMatchObject({ resource: "pane-layout", id: "e1" });
      changes.length = 0;
      await storage.removeMultiReviewTabs("e1", "missing-workflow");
      expect(changes).toEqual([]);

      await storage.saveMultiReviewWorkflow("m1", "e1", 1, { id: "m1" });
      expect(changes.at(-1)).toMatchObject({ resource: "multi-review", id: "m1" });
      await storage.deleteMultiReviewWorkflow("m1");
      expect(changes.at(-1)).toMatchObject({ resource: "multi-review", id: "m1" });

      await storage.saveMultiReviewWorkflow("m2", "e1", 1, { id: "m2" });
      await storage.saveMultiReviewWorkflow("m3", "e1", 1, { id: "m3" });
      changes.length = 0;
      await storage.deleteMultiReviewWorkflowsByEnvironment("e1");
      expect(new Set(changes.map((change) => change.id))).toEqual(new Set(["m2", "m3"]));
      expect(changes.every((change) => change.resource === "multi-review")).toBe(true);

      await storage.deletePaneLayout("e1");
      expect(changes.at(-1)).toMatchObject({ resource: "pane-layout", id: "e1" });
    });
  });

  test("announces prompt queue and build pipeline writes and deletes", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addEnvironment(environment("e1", "p1"));
      changes.length = 0;

      await storage.savePromptQueue("claude env-e1:tab-1", "e1", [{ id: "m1" }]);
      expect(changes.at(-1)).toMatchObject({
        resource: "prompt-queue",
        id: "e1",
      });

      await storage.removePromptQueueMessage("claude env-e1:tab-1", "e1", "m1");
      expect(changes.at(-1)).toMatchObject({
        resource: "prompt-queue",
        id: "e1",
      });

      await storage.saveBuildPipeline("pipeline-1", "p1", "e1", 1, { id: "pipeline-1" });
      expect(changes.at(-1)).toMatchObject({
        resource: "build-pipeline",
        id: "pipeline-1",
        projectId: "p1",
      });

      await storage.deleteBuildPipeline("pipeline-1");
      expect(changes.at(-1)).toMatchObject({
        resource: "build-pipeline",
        id: "pipeline-1",
        projectId: "p1",
        deleted: true,
      });

      await storage.deletePromptQueuesByEnvironment("e1");
      expect(changes.at(-1)).toMatchObject({
        resource: "prompt-queue",
        id: "e1",
      });
    });
  });

  test("assigns strictly increasing revisions across every resource kind", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      await storage.kanban.saveProjectNotes("p1", "notes");
      await storage.kanban.addKanbanTask("p1", "title", "body");

      expect(kinds(changes)).toEqual(["project", "environment", "project-notes", "kanban"]);
      const revisions = changes.map((change) => change.revision);
      expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
      expect(new Set(revisions).size).toBe(revisions.length);
    });
  });

  test("a throwing listener does not fail the mutation that succeeded", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-resource-events-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    storage.setResourceChangeListener(() => {
      throw new Error("client transport is broken");
    });
    try {
      await expect(storage.addProject(project("p1"))).resolves.toMatchObject({ id: "p1" });
      expect(await storage.getProject("p1")).toMatchObject({ id: "p1" });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("replays scoped mutations and resets categories changed outside its journal", async () => {
    await withStorage(async (storage) => {
      await storage.addProject(project("p1"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);
      expect(initial.reset).toBe(true);

      await storage.kanban.saveProjectNotes("p1", "one");
      const scoped = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor,
        initial.revisions,
      );
      expect(scoped.reset).toBe(false);
      expect(scoped.resetResources).not.toContain("project-notes");
      expect(scoped.changes).toContainEqual(
        expect.objectContaining({ resource: "project-notes", id: "p1" }),
      );

      await replaceManifestStore(storage, "project-notes", { p1: "written elsewhere" });
      const external = await storage.getScopedResourceRevisionManifest(
        scoped.generation,
        scoped.cursor,
        { ...initial.revisions, ...scoped.revisions },
      );
      expect(external.resetResources).toContain("project-notes");
    });
  });

  test("folds repeated entries for the same thing into the newest (network-bytes 2012)", async () => {
    await withStorage(async (storage) => {
      await storage.addProject(project("p1"));
      await storage.addProject(project("p2"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);
      for (const content of ["one", "two", "three"]) {
        await storage.kanban.saveProjectNotes("p1", content);
      }
      await storage.kanban.saveProjectNotes("p2", "other");
      await storage.kanban.saveProjectNotes("p1", "four");
      const scoped = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor,
        initial.revisions,
      );
      const notes = scoped.changes.filter(({ resource }) => resource === "project-notes");
      expect(notes.map(({ id }) => id)).toEqual(["p2", "p1"]);
      // The newest p1 entry is the one kept, and the cursor covers every entry.
      expect(notes[1]!.revision).toBe(scoped.cursor);
      expect(scoped.resetResources).not.toContain("project-notes");
    });
  });

  test("folding keeps distinct records and every native session change", () => {
    const changes = [
      { resource: "kanban", id: "p1", recordId: "t1", revision: 1 },
      { resource: "kanban", id: "p1", recordId: "t2", revision: 2 },
      { resource: "kanban", id: "p1", recordId: "t1", revision: 3 },
      { resource: "native-agent-session", id: "e1", revision: 4 },
      { resource: "native-agent-session", id: "e1", revision: 5 },
    ] as ResourceChange[];
    expect(foldRepeatedChanges(changes).map(({ revision }) => revision)).toEqual([2, 3, 4, 5]);
  });

  test("folding drops a layout revision that a folded unrevisioned entry could restart", () => {
    const changes = [
      { resource: "pane-layout", id: "e1", recordRevision: 7, revision: 1 },
      { resource: "pane-layout", id: "e1", recordRevision: 8, revision: 2 },
      { resource: "pane-layout", id: "e2", revision: 3 },
      { resource: "pane-layout", id: "e2", recordRevision: 1, revision: 4 },
      { resource: "pane-layout", id: "e2", recordRevision: 2, revision: 5 },
    ] as ResourceChange[];
    expect(foldRepeatedChanges(changes)).toEqual([
      { resource: "pane-layout", id: "e1", recordRevision: 8, revision: 2 },
      { resource: "pane-layout", id: "e2", revision: 5 },
    ]);
  });

  test("a pane layout save announces the row's revision", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      await storage.addEnvironment(environment("e1", "p1"));
      const layout = {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "default",
        root: { kind: "leaf", id: "default", tabs: [], activeTabId: null },
      };
      changes.length = 0;
      const saved = await storage.savePaneLayout("e1", layout as never, 0);
      expect(saved.revision).toBe(1);
      expect(changes.filter(({ resource }) => resource === "pane-layout")).toEqual([
        expect.objectContaining({ id: "e1", recordRevision: 1 }),
      ]);
    });
  });

  test("stops announcing once the listener is detached", async () => {
    await withStorage(async (storage, changes) => {
      storage.setResourceChangeListener(null);
      await storage.addProject(project("p1"));
      expect(changes).toEqual([]);
    });
  });

  test("journals a mutation that no listener was attached for", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addProject(project("p1"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);

      // A client that is not connected still has to be able to catch up: the
      // journal is what a reconnecting cursor replays from, so it must record
      // the change whether or not anything was listening when it landed.
      storage.setResourceChangeListener(null);
      await storage.kanban.saveProjectNotes("p1", "written while disconnected");
      expect(changes.some(({ resource }) => resource === "project-notes")).toBe(false);

      const scoped = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor,
        initial.revisions,
      );
      expect(scoped.reset).toBe(false);
      expect(scoped.changes).toContainEqual(
        expect.objectContaining({ resource: "project-notes", id: "p1" }),
      );
    });
  });

  test("resets a cursor that fell out of the retained journal", async () => {
    await withStorage(async (storage) => {
      await storage.addProject(project("p1"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);

      /*
       * Past the journal's 4,096-entry bound the oldest entries are gone, so a
       * cursor pointing before them names a gap this manifest cannot replay.
       * Native-agent projection announcements are the cheap way to fill it:
       * they are ordinary journal entries but write no file, so this stays an
       * in-memory bound check rather than four thousand round trips to disk.
       */
      for (let index = 0; index < 4_200; index += 1) {
        storage.announceNativeAgentSessionProjection("env-1", "projection-read", {
          agent: "codex",
          logicalSessionKey: `env-env-1:tab-${index}`,
        });
      }

      const scoped = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor,
        initial.revisions,
      );
      expect(scoped.reset).toBe(true);
      expect(scoped.changes).toEqual([]);
      expect(scoped.resetResources).toEqual([...RESOURCE_MANIFEST_KINDS]);
      expect(scoped.cursor).toBe(scoped.highWater);
    });
  });

  test("resets a cursor ahead of the current high-water mark", async () => {
    await withStorage(async (storage) => {
      await storage.addProject(project("p1"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);

      const ahead = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor + 1_000,
        initial.revisions,
      );
      expect(ahead.reset).toBe(true);
      expect(ahead.resetResources).toEqual([...RESOURCE_MANIFEST_KINDS]);
    });
  });

  test("a coordinator policy write announces record-policy", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addEnvironment(environment("e1", "p1"));
      const session = await storage.getOrCreateNativeAgentSession(
        {
          key: "codex env-e1:coordinator",
          environmentId: "e1",
          agent: "codex",
          logicalSessionKey: "env-e1:coordinator",
          origin: "coordinator",
        },
        async () => "provider-coordinator",
      );
      changes.length = 0;
      await storage.transitionCoordinatorResearchPolicy(
        session,
        resolveNativeAgentExecutionPolicy(
          { environmentType: "local", networkAccessMode: "restricted" },
          "coordinator",
          undefined,
          "off",
        ),
        { kind: "coordinator", projectId: "p1", coordinatorId: "coordinator" },
      );
      expect(changes).toEqual([
        expect.objectContaining({
          resource: "native-agent-session",
          cause: "record-policy",
          agent: "codex",
          logicalSessionKey: session.logicalSessionKey,
        }),
      ]);
    });
  });

  test("persisted native-session write families announce their specific causes", async () => {
    await withStorage(async (storage, changes) => {
      await storage.addEnvironment(environment("e1", "p1"));
      const input = {
        key: "codex env-e1:tab",
        environmentId: "e1",
        agent: "codex" as const,
        logicalSessionKey: "env-e1:tab",
      };
      const expectCauses = (cause: string) => {
        const native = changes.filter((change) => change.resource === "native-agent-session");
        expect(native.length).toBeGreaterThan(0);
        expect(native.every((change) => change.cause === cause)).toBe(true);
        changes.length = 0;
      };
      changes.length = 0;
      const session = await storage.getOrCreateNativeAgentSession(input, async () => "provider-1");
      expectCauses("record-created");
      await storage.updateNativeAgentSessionControls(session.key, session.providerSessionId, {
        mode: "plan",
      });
      expectCauses("record-controls");
      await storage.recordNativeAgentSessionBackendTitle(session.key, {
        providerSessionId: session.providerSessionId,
        title: "Title",
        source: "generated",
      });
      expectCauses("record-title");
      await storage.updateNativeAgentGoal(session.key, () => null);
      expectCauses("record-goal");
      await storage.setIncompleteTurnNotice(session.key, session.providerSessionId, {
        assistantMessageId: "reply",
        kind: "failed",
        updatedAt: new Date(0).toISOString(),
      });
      expectCauses("record-notice");
      await storage.dispatchNativeAgentPromptOnce(session.key, "request-1", async () => undefined);
      expectCauses("record-dispatch");
      await storage.invalidateNativeAgentSession(session.key, session.providerSessionId);
      expectCauses("record-invalidated");
      await storage.getOrCreateNativeAgentSession(input, async () => "provider-2");
      expectCauses("record-created");
      await storage.deleteNativeAgentSessionsByEnvironment("e1");
      expectCauses("record-removed");
    });
  });

  test("scopes a native-agent announcement to its agent and logical session", async () => {
    await withStorage(async (storage, changes) => {
      const counted = () => nativeSessionInvalidationMetrics.snapshot().byScope;
      const before = counted();
      storage.announceNativeAgentSessionProjection("env-1", "discovery-renewal", {
        agent: "codex",
        logicalSessionKey: "env-env-1:tab-a",
      });
      storage.announceNativeAgentSessionProjection("env-1", "hydration", {
        agent: "claude",
        logicalSessionKey: "env-env-1:tab-b",
      });
      storage.announceNativeAgentSessionProjection("env-1", "model-catalog-refresh");

      expect(changes).toEqual([
        expect.objectContaining({
          resource: "native-agent-session",
          id: "env-1",
          agent: "codex",
          logicalSessionKey: "env-env-1:tab-a",
          cause: "discovery-renewal",
        }),
        expect.objectContaining({
          resource: "native-agent-session",
          id: "env-1",
          agent: "claude",
          logicalSessionKey: "env-env-1:tab-b",
          cause: "hydration",
        }),
        expect.objectContaining({
          resource: "native-agent-session",
          id: "env-1",
          cause: "model-catalog-refresh",
        }),
      ]);
      expect(changes[2]).not.toHaveProperty("agent");
      // Each emitted change is counted by its cause and the platform it named.
      const after = counted();
      expect(
        (after.codex?.["discovery-renewal"] ?? 0) - (before.codex?.["discovery-renewal"] ?? 0),
      ).toBe(1);
      expect((after.claude?.hydration ?? 0) - (before.claude?.hydration ?? 0)).toBe(1);
      expect(
        (after.environment?.["model-catalog-refresh"] ?? 0) -
          (before.environment?.["model-catalog-refresh"] ?? 0),
      ).toBe(1);
    });
  });

  test("pages a frozen scoped range without losing category accountability", async () => {
    await withStorage(async (storage) => {
      await storage.addProject(project("p1"));
      const initial = await storage.getScopedResourceRevisionManifest(undefined, 0);
      for (let index = 0; index < 300; index += 1) {
        await storage.kanban.saveProjectNotes("p1", `notes-${index}`);
      }

      const first = await storage.getScopedResourceRevisionManifest(
        initial.generation,
        initial.cursor,
        initial.revisions,
      );
      expect(first.hasMore).toBe(true);
      expect(first.changes.length).toBeLessThanOrEqual(256);
      expect(Buffer.byteLength(JSON.stringify(first.changes))).toBeLessThan(65 * 1024);

      const second = await storage.getScopedResourceRevisionManifest(
        first.generation,
        first.cursor,
        { ...initial.revisions, ...first.revisions },
        first.highWater,
      );
      expect(second.hasMore).toBe(false);
      // Every entry names the same notes, so each page sends only its newest
      // (network-bytes 2012); the cursors still cover all 300.
      expect(first.changes.length + second.changes.length).toBe(2);
      expect(second.cursor).toBe(first.highWater);
      expect(second.changes[0]!.revision).toBe(second.cursor);
      expect(second.resetResources).not.toContain("project-notes");
    });
  });
});
