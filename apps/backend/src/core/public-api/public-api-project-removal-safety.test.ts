import type { ProjectRemovalSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import type { PublicActionName } from "@orkestrator/protocol/public-api";
import type { PublicProjectSummary } from "@orkestrator/protocol/public-api-resources";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { processStartIdentity } from "../process-identity.js";
import { ProjectRemovalInProgressError } from "../storage/index.js";
import { cascadeSummary } from "./actions-projects.js";
import { controlMcpAuthority, requestKey } from "./operation-ledger.js";
import { createPublicApiHarness, type PublicApiHarness } from "./test-support.js";

// Real repositories, worktrees and restarts, like the cascade suite beside it.
setDefaultTimeout(30_000);

/**
 * What keeps a reviewed project removal from deleting what the user did not
 * review, and from being blocked or reported complete by work that stopped:
 * edits from any writer, the conflict reservation, cleanup ordering, restart
 * ownership and the content-free progress projection.
 */

const harnesses: PublicApiHarness[] = [];

async function harness(): Promise<PublicApiHarness> {
  const created = await createPublicApiHarness();
  harnesses.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((entry) => entry.cleanup()));
});

async function addProject(h: PublicApiHarness, name: string): Promise<PublicProjectSummary> {
  const repository = await h.createRepository(name);
  const response = await h.call<{ project: PublicProjectSummary }>(
    "project.add",
    { path: repository.projectPath },
    { requestId: `add-${name}` },
  );
  if (!response.ok) throw new Error(`project.add failed: ${response.error.message}`);
  return response.result.project;
}

async function createEnvironment(h: PublicApiHarness, projectId: string, requestId: string) {
  const created = await h.call<{ environment: { id: string } }>(
    "environment.create",
    { projectId, type: "local" },
    { requestId },
  );
  if (!created.ok) throw new Error(`environment.create failed: ${created.error.message}`);
  return created.result.environment.id;
}

function removal(h: PublicApiHarness, projectId: string) {
  const read = async (requestId?: string) =>
    (await h.commands.get("get_project_removal")!(
      { projectId, ...(requestId ? { requestId } : {}) },
      h.context,
    )) as ProjectRemovalSnapshot;
  return {
    read,
    async start(requestId: string) {
      const { review } = await read();
      return h.commands.get("start_project_removal")!(
        { projectId, requestId, namespace: review!.namespace, token: review!.token },
        h.context,
      );
    },
    async settle(requestId: string) {
      let snapshot = await read(requestId);
      for (let i = 0; i < 300 && snapshot.operation?.actions.includes("refresh"); i++) {
        await Bun.sleep(20);
        snapshot = await read(requestId);
      }
      return snapshot;
    },
  };
}

/** Seed one ledger row directly, as an earlier process or another client left it. */
async function seed(
  h: PublicApiHarness,
  action: PublicActionName,
  options: {
    projectId: string;
    requestId: string;
    generation?: string;
    authority?: "operator";
    resources?: Record<string, string>;
    resolved?: Record<string, string | number | boolean | null>;
    state?: "admitted" | "running" | "failed";
    result?: Record<string, unknown>;
  },
) {
  const scope = action.startsWith("project.")
    ? `project:${options.projectId}`
    : `environment:${options.resources?.environmentId ?? "none"}`;
  const { record } = await h.storage.publicOperations.admitPublicOperation({
    authority: options.authority ?? "operator",
    action,
    scope,
    requestId: options.requestId,
    requestKey: requestKey("operator", action, scope, options.requestId),
    fingerprint: "e".repeat(64),
    generation: options.generation ?? h.storage.getResourceGeneration(),
    resources: { projectId: options.projectId, ...options.resources },
    ...(options.resolved ? { resolved: options.resolved } : {}),
  });
  if (options.state && options.state !== "admitted") {
    await h.storage.publicOperations.updatePublicOperation(record.operationId, (row) => ({
      ...row,
      state: options.state!,
      stage: options.state === "running" ? "deleting-environments" : "completed",
      ...(options.result ? { result: options.result } : {}),
      ...(options.state === "failed"
        ? {
            completedAt: new Date().toISOString(),
            error: { code: "partial-failure", message: "legacy prose" },
          }
        : {}),
    }));
  }
  return record;
}

describe("edits racing a reviewed removal", () => {
  test("a workspace edit during the cascade is refused and the removal completes", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "edit-during");
    await createEnvironment(h, projectId, "edit-during-env");
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const realDelete = h.commands.get("delete_environment")!;
    h.commands.set("delete_environment", async (args, context) => {
      entered.resolve();
      await blocked.promise;
      return realDelete(args, context);
    });
    const flow = removal(h, projectId);
    try {
      await flow.start("edit-during");
      await entered.promise;
      await expect(
        Promise.resolve(
          h.commands.get("update_project")!(
            { projectId, updates: { gitUrl: "https://github.com/acme/elsewhere.git" } },
            h.context,
          ),
        ),
      ).rejects.toThrow("being removed");
      const update = await h.call(
        "project.update",
        { projectId, set: { name: "renamed" } },
        { requestId: "public-edit" },
      );
      expect(!update.ok && update.error.code).toBe("busy");
    } finally {
      blocked.resolve();
    }
    const settled = await flow.settle("edit-during");
    expect(settled.operation?.state).toBe("succeeded");
    expect(await h.storage.getProject(projectId)).toBeNull();
  });

  test("an edit between preparation and admission stops the removal before any deletion", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "edit-before");
    const environmentId = await createEnvironment(h, projectId, "edit-before-env");
    const ledger = h.storage.publicOperations;
    const realAdmit = ledger.admitPublicOperation.bind(ledger);
    ledger.admitPublicOperation = async (input) => {
      // A completed edit leaves no active row, so admission alone cannot see it.
      if (input.action === "project.remove") {
        await h.storage.updateProject(projectId, { name: "renamed after review" });
      }
      return realAdmit(input);
    };
    let deletes = 0;
    const realDelete = h.commands.get("delete_environment")!;
    h.commands.set("delete_environment", async (args, context) => {
      deletes++;
      return realDelete(args, context);
    });
    const flow = removal(h, projectId);
    await flow.start("edit-before");
    ledger.admitPublicOperation = realAdmit;
    const settled = await flow.settle("edit-before");
    expect(settled.operation).toMatchObject({ state: "failed", actions: ["review"] });
    expect(deletes).toBe(0);
    expect(await h.storage.getEnvironment(environmentId)).not.toBeNull();
    expect((await h.storage.getProject(projectId))?.name).toBe("renamed after review");
    // A fresh review covers the edited registration.
    expect(settled.review?.count).toBe(1);
  });

  test("an edit landing between environment deletions stops the cascade and keeps the rest", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "edit-between");
    const first = await createEnvironment(h, projectId, "edit-between-a");
    const second = await createEnvironment(h, projectId, "edit-between-b");
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const realDelete = h.commands.get("delete_environment")!;
    h.commands.set("delete_environment", async (args, context) => {
      entered.resolve();
      await blocked.promise;
      return realDelete(args, context);
    });
    const flow = removal(h, projectId);
    await flow.start("edit-between");
    await entered.promise;
    // A writer that does not consult the ledger (an older client, a script).
    await h.storage.updateProject(projectId, { name: "edited mid-removal" });
    blocked.resolve();
    const settled = await flow.settle("edit-between");
    expect(settled.operation).toMatchObject({ state: "partial", deleted: 1, actions: ["review"] });
    const remaining = (await h.storage.getEnvironmentsByProject(projectId)).map((env) => env.id);
    expect(remaining).toHaveLength(1);
    expect([first, second]).toContain(remaining[0]!);
    expect(await h.storage.getProject(projectId)).not.toBeNull();
  });

  test("an empty project edited after review is kept and unfenced by the check after fencing", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "edit-empty");
    const ledger = h.storage.publicOperations;
    const realAdmit = ledger.admitPublicOperation.bind(ledger);
    ledger.admitPublicOperation = async (input) => {
      if (input.action === "project.remove") {
        await h.storage.updateProject(projectId, { name: "renamed empty" });
      }
      return realAdmit(input);
    };
    const flow = removal(h, projectId);
    await flow.start("edit-empty");
    ledger.admitPublicOperation = realAdmit;
    const settled = await flow.settle("edit-empty");
    // Nothing was deleted, so the outcome is a failure, not a partial removal.
    expect(settled.operation).toMatchObject({ state: "failed", deleted: 0, actions: ["review"] });
    expect((await h.storage.getProject(projectId))?.name).toBe("renamed empty");
    // The fence was lifted: the kept project can still be edited.
    expect((await h.storage.updateProject(projectId, { name: "usable" })).name).toBe("usable");
  });

  test("the removal fence refuses every edit once it is written", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "fenced");
    await h.storage.fenceEmptyProjectForRemoval(projectId, "op-fence");
    await expect(h.storage.updateProject(projectId, { name: "late" })).rejects.toBeInstanceOf(
      ProjectRemovalInProgressError,
    );
    const update = await h.call(
      "project.update",
      { projectId, set: { name: "late" } },
      { requestId: "late-edit" },
    );
    expect(!update.ok && update.error.code).toBe("busy");
    await h.storage.releaseProjectRemovalFence(projectId, "op-fence");
    expect((await h.storage.updateProject(projectId, { name: "after" })).name).toBe("after");
  });
});

describe("cleanup ordering", () => {
  test("a cleanup failure keeps the registration and a retry finishes the removal", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "cleanup-fails");
    const drafts = (
      h.storage as unknown as {
        repos: { drafts: { deleteComposeDraftsByProject(id: string): Promise<void> } };
      }
    ).repos.drafts;
    const realDrafts = drafts.deleteComposeDraftsByProject.bind(drafts);
    drafts.deleteComposeDraftsByProject = async () => {
      throw new Error("drafts store unavailable");
    };
    const failed = await h.call("project.remove", { projectId }, { requestId: "rm-1" });
    expect(failed.receipt?.state).toBe("failed");
    // The row survives, so a later review can find the unfinished work.
    expect(await h.storage.getProject(projectId)).not.toBeNull();
    // The fence was lifted: the project is still usable.
    expect((await h.storage.updateProject(projectId, { name: "still here" })).name).toBe(
      "still here",
    );
    drafts.deleteComposeDraftsByProject = realDrafts;
    const retried = await h.call("project.remove", { projectId }, { requestId: "rm-2" });
    expect(retried.receipt?.state).toBe("succeeded");
    expect(await h.storage.getProject(projectId)).toBeNull();
  });
});

describe("restart ownership", () => {
  test("a previous-generation removal whose owner is alive keeps running and keeps its fence", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "owner-alive");
    const record = await seed(h, "project.remove", {
      projectId,
      requestId: "alive",
      generation: "previous",
      state: "running",
      resolved: { ownerPid: process.pid, ownerStart: processStartIdentity(process.pid) },
      result: cascadeSummary([], 0),
    });
    await h.storage.fenceEmptyProjectForRemoval(projectId, record.operationId);
    const restarted = await h.restart();
    harnesses.push(restarted);
    const observed = await restarted.call("run.get", { operationId: record.operationId });
    expect(observed.receipt?.state).toBe("running");
    const snapshot = await removal(restarted, projectId).read();
    expect(snapshot.operation).toMatchObject({ state: "running", actions: ["refresh"] });
    expect(snapshot.review).toBeNull();
    // The live owner's fence is not lifted by the observer.
    await expect(
      restarted.storage.updateProject(projectId, { name: "late" }),
    ).rejects.toBeInstanceOf(ProjectRemovalInProgressError);
  });

  test("a previous-generation removal whose owner is gone is interrupted and unfenced", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "owner-gone");
    const record = await seed(h, "project.remove", {
      projectId,
      requestId: "gone",
      generation: "previous",
      state: "running",
      resolved: { ownerPid: fakePid(1), ownerStart: "boot:1" },
      result: cascadeSummary([], 0),
    });
    await h.storage.fenceEmptyProjectForRemoval(projectId, record.operationId);
    const restarted = await h.restart();
    harnesses.push(restarted);
    const observed = await restarted.call("run.get", { operationId: record.operationId });
    expect(observed.receipt?.state).toBe("interrupted");
    expect((await restarted.storage.updateProject(projectId, { name: "usable" })).name).toBe(
      "usable",
    );
  });

  test("a previous-generation admission that never started is interrupted at once", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "never-started");
    const record = await seed(h, "project.remove", {
      projectId,
      requestId: "never",
      generation: "previous",
    });
    const restarted = await h.restart();
    harnesses.push(restarted);
    const snapshot = await removal(restarted, projectId).read();
    expect(snapshot.operation).toMatchObject({
      operationId: record.operationId,
      state: "interrupted",
      actions: ["review"],
    });
  });

  test("an environment deletion whose recovery stopped with an error no longer blocks removal", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "stuck-delete");
    const environmentId = await createEnvironment(h, projectId, "stuck-env");
    await h.storage.updateEnvironment(environmentId, {
      deletionRequestedAt: new Date().toISOString(),
      deletionError: "cleanup refused",
      lifecycleOperation: "deleting",
    });
    const record = await seed(h, "environment.delete", {
      projectId,
      requestId: "stuck",
      generation: "previous",
      state: "running",
      resources: { environmentId },
    });
    const restarted = await h.restart();
    harnesses.push(restarted);
    const observed = await restarted.call("run.get", { operationId: record.operationId });
    expect(observed.receipt?.state).toBe("interrupted");
    const admitted = await restarted.call(
      "project.remove",
      { projectId, cascade: true },
      { requestId: "after-stuck" },
    );
    expect(!admitted.ok && admitted.error.code).not.toBe("busy");
    expect(admitted.receipt).toBeDefined();
  });
});

describe("the removal reservation", () => {
  const blockedByRemoval: PublicActionName[] = [
    "project.update",
    "environment.start",
    "environment.stop",
    "environment.recreate",
    "environment.delete",
  ];

  test("an active removal refuses every conflicting project operation", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "reserved");
    const environmentId = await createEnvironment(h, projectId, "reserved-env");
    await seed(h, "project.remove", { projectId, requestId: "holder", state: "running" });
    // A local environment cannot be recreated at all; the reverse case covers recreate.
    for (const action of blockedByRemoval.filter((name) => name !== "environment.recreate")) {
      const input =
        action === "project.update" ? { projectId, set: { name: "blocked" } } : { environmentId };
      const response = await h.call(action, input, { requestId: `blocked-${action}` });
      expect([action, !response.ok && response.error.code]).toEqual([action, "busy"]);
    }
  });

  test("any active conflicting operation on the project refuses a removal", async () => {
    for (const action of blockedByRemoval) {
      const h = await harness();
      const { id: projectId } = await addProject(h, `holder-${action.replace(".", "-")}`);
      await seed(h, action, {
        projectId,
        requestId: "holder",
        state: "running",
        resources: { environmentId: "env-holder" },
      });
      const response = await h.call(
        "project.remove",
        { projectId },
        { requestId: `remove-after-${action}` },
      );
      expect([action, !response.ok && response.error.code]).toEqual([action, "busy"]);
      const settled = await h.call(
        "project.remove",
        { projectId: "other-project" },
        { requestId: `other-${action}` },
      );
      // Another project's removal is not held by this reservation.
      expect(!settled.ok && settled.error.code).toBe("not-found");
    }
  });

  test("discovery reads the caller's own operation for the project only", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "discovery");
    const ledger = h.storage.publicOperations;
    await seed(h, "project.remove", { projectId: "other", requestId: "other-scope" });
    expect(
      await ledger.latestPublicOperation("operator", "project.remove", `project:${projectId}`),
    ).toBeNull();
    const own = await seed(h, "project.remove", { projectId, requestId: "own", state: "failed" });
    const latest = await ledger.latestPublicOperation(
      "operator",
      "project.remove",
      `project:${projectId}`,
    );
    expect(latest?.operationId).toBe(own.operationId);
    expect(
      await ledger.latestPublicOperation(
        controlMcpAuthority("worker"),
        "project.remove",
        `project:${projectId}`,
      ),
    ).toBeNull();
  });
});

describe("progress projection", () => {
  test("rows written before the content-free summary expose only ids and states", async () => {
    const h = await harness();
    const { id: projectId } = await addProject(h, "legacy-row");
    await seed(h, "project.remove", {
      projectId,
      requestId: "legacy",
      state: "failed",
      result: {
        environments: {
          total: 2,
          deleted: 1,
          failed: 1,
          omitted: 0,
          results: [
            { environmentId: "env-a", name: "secret-branch", state: "deleted" },
            {
              environmentId: "env-b",
              name: "other-branch",
              state: "failed",
              error: "/home/user/private/path: permission denied",
            },
          ],
        },
      },
    });
    const snapshot = await removal(h, projectId).read();
    expect(snapshot.operation?.results).toEqual([
      { environmentId: "env-a", state: "deleted" },
      { environmentId: "env-b", state: "failed" },
    ]);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("secret-branch");
    expect(serialized).not.toContain("permission denied");
    expect(serialized).not.toContain("legacy prose");
  });
});
