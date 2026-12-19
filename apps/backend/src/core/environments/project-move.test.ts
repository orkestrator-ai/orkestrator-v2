import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
} from "@orkestrator/protocol/coordinator";
import { startEnvironmentOnce } from "../commands/environment.js";
import { moveProject } from "../commands/registry-project-move.js";
import { runCommand } from "../shell.js";
import { ProjectGitService } from "../project-git-service.js";
import {
  setup,
  exists,
  addNestedSubmodules,
  expectSubmodulesLinked,
  isolatedHomes,
  registerEnvironmentMoveFixtureHooks,
} from "./move-test-support.js";

registerEnvironmentMoveFixtureHooks();

async function fixture() {
  const state = await setup();
  const { root, projectPath, storage, context } = state;
  context.projectGit = new ProjectGitService(storage);
  const projectId = (await storage.loadProjects())[0]!.id;
  const parent = path.join(root, "new parent");
  await fs.mkdir(parent);
  const input = {
    projectId,
    expectedPath: projectPath,
    parent,
    folderName: "new name",
    requestKey: "move-1",
  };
  const dest = path.join(parent, input.folderName);
  return { ...state, input, dest };
}

async function commonDir(tree: string) {
  const { stdout } = await runCommand("git", ["-C", tree, "rev-parse", "--git-common-dir"]);
  return fs.realpath(path.resolve(tree, stdout.trim()));
}

for (const forceCopy of [false, true]) {
  test(`project ${forceCopy ? "verified copy" : "rename"} preserves dirty files and repairs a stopped worktree`, async () => {
    const { projectPath, startLocal, storage, input, dest, context, commands } = await fixture();
    const env = await startLocal();
    await storage.updateEnvironment(env.id, { status: "stopped" });
    const tree = env.worktreePath!;
    const before = (await runCommand("git", ["-C", projectPath, "rev-parse", "HEAD"])).stdout;
    await fs.writeFile(path.join(projectPath, "README.md"), "dirty");
    await fs.writeFile(path.join(projectPath, ".hidden"), "untracked");
    await fs.symlink(".hidden", path.join(projectPath, "link"));
    await fs.mkdir(dest);
    if (forceCopy) await moveProject(input, context, { forceCopy });
    else {
      const start = commands.get("start_project_move")!;
      expect(await start(input, context)).toMatchObject({ state: "running" });
      await context.environmentLifecycleTasks.whenDrained();
      const result = await commands.get("get_project_move")!(
        { projectId: input.projectId },
        context,
      );
      expect(result).toEqual({ state: "completed", requestKey: input.requestKey, localPath: dest });
      expect(await start(input, context)).toEqual(result);
    }
    expect(await exists(projectPath)).toBe(false);
    expect(await fs.readFile(path.join(dest, "README.md"), "utf8")).toBe("dirty");
    expect(await fs.readlink(path.join(dest, "link"))).toBe(".hidden");
    expect(await fs.readFile(path.join(dest, "link"), "utf8")).toBe("untracked");
    expect((await runCommand("git", ["-C", dest, "rev-parse", "HEAD"])).stdout).toBe(before);
    expect(await commonDir(tree)).toBe(path.join(dest, ".git"));
    expect((await storage.getEnvironment(env.id))?.worktreePath).toBe(tree);
    expect(await storage.getProject(input.projectId)).toMatchObject({
      name: "app",
      localPath: dest,
    });
    await startEnvironmentOnce(env.id, context, () => {});
    expect((await storage.getEnvironment(env.id))?.status).toBe("running");
    const fresh = (await commands.get("create_environment")!(
      {
        projectId: input.projectId,
        environmentType: "local",
        branch: "after-move",
        worktreeBaseDir: path.dirname(tree),
      },
      context,
    )) as { id: string };
    await storage.updateEnvironment(fresh.id, { setupOverride: true });
    await startEnvironmentOnce(fresh.id, context, () => {});
    const started = await storage.getEnvironment(fresh.id);
    expect(await commonDir(started!.worktreePath!)).toBe(path.join(dest, ".git"));
    expect(await exists(projectPath)).toBe(false);
  }, 30_000);

  test(`failed publication restores project and worktree (copy=${forceCopy})`, async () => {
    const { projectPath, startLocal, storage, input, dest, context } = await fixture();
    const env = await startLocal();
    await storage.updateEnvironment(env.id, { status: "stopped" });
    spyOn(storage, "commitProjectMove").mockRejectedValue(new Error("publication refused"));
    await expect(moveProject(input, context, { forceCopy })).rejects.toThrow("publication refused");
    expect(await commonDir(env.worktreePath!)).toBe(path.join(projectPath, ".git"));
    expect((await storage.getProject(input.projectId))?.localPath).toBe(projectPath);
    expect(await exists(dest)).toBe(false);
  }, 30_000);
}

test("linked submodules keep their own backlinks to the moved checkout", async () => {
  const { root, projectPath, startLocal, storage, context, input } = await fixture();
  const env = await startLocal();
  await storage.updateEnvironment(env.id, { status: "stopped" });
  await addNestedSubmodules(root, projectPath, env.worktreePath!);
  await moveProject(input, context);
  await expectSubmodulesLinked(env.worktreePath!);
}, 30_000);

test("a stopped project home and a local-only Git URL follow the checkout", async () => {
  const { input, root, storage, projectPath, dest, context, commands } = await fixture();
  await storage.updateProject(input.projectId, { gitUrl: projectPath });
  const home = (await commands.get("ensure_project_home_environment")!(
    { projectId: input.projectId },
    context,
  )) as { id: string };
  await storage.updateEnvironment(home.id, { status: "stopped" });
  await moveProject(input, context, { sessionHomes: isolatedHomes(root) });
  expect(await storage.getEnvironment(home.id)).toMatchObject({
    status: "stopped",
    worktreePath: dest,
  });
  expect(await storage.getProject(input.projectId)).toMatchObject({
    gitUrl: dest,
    localPath: dest,
  });
  expect(
    await commands.get("ensure_project_home_environment")!({ projectId: input.projectId }, context),
  ).toMatchObject({ id: home.id, worktreePath: dest, status: "running" });
}, 30_000);

test("verification catches a same-size corruption before the source is removed", async () => {
  const { input, context, dest, projectPath } = await fixture();
  await expect(
    moveProject(input, context, {
      forceCopy: true,
      copy: async (from, to) => {
        await fs.cp(from, to, { recursive: true });
        await fs.writeFile(path.join(to, "README.md"), "corrupt");
      },
    }),
  ).rejects.toThrow("verification failed");
  expect(await fs.readFile(path.join(projectPath, "README.md"), "utf8")).toBe("fixture");
  expect(await exists(dest)).toBe(false);
  expect(await fs.readdir(input.parent)).toEqual([]);
});

test("refuses stale, nested, symlinked, occupied and unwritable locations", async () => {
  const { input, context, dest, projectPath } = await fixture();
  await expect(moveProject({ ...input, expectedPath: dest }, context)).rejects.toThrow("changed");
  await expect(moveProject({ ...input, folderName: "../bad" }, context)).rejects.toThrow(
    "single folder",
  );
  await expect(moveProject({ ...input, parent: projectPath }, context)).rejects.toThrow("inside");
  await fs.symlink(projectPath, dest);
  await expect(moveProject({ ...input, parent: dest }, context)).rejects.toThrow("inside");
  await fs.unlink(dest);
  await fs.mkdir(dest);
  await fs.writeFile(path.join(dest, ".keep"), "keep");
  await expect(moveProject(input, context)).rejects.toThrow("not an empty folder");
  await fs.chmod(input.parent, 0o555);
  try {
    await expect(moveProject(input, context)).rejects.toThrow("not writable");
  } finally {
    await fs.chmod(input.parent, 0o755);
  }
  expect(await fs.readFile(path.join(dest, ".keep"), "utf8")).toBe("keep");
  expect(await exists(projectPath)).toBe(true);
});

test("lists active environment, pipeline, review and agent blockers together", async () => {
  const { startLocal, storage, input, context, projectPath } = await fixture();
  const env = await startLocal();
  spyOn(storage, "listBuildPipelineSummaries").mockResolvedValue([
    { record: { id: "build", snapshot: { phase: "building" } } },
  ] as never);
  spyOn(storage, "listAllMultiReviewWorkflows").mockResolvedValue([
    { id: "review", environmentId: env.id, snapshot: { phase: "reviewing" } },
  ] as never);
  context.nativeAgents = {
    assertEnvironmentIdleForMove: async () => {
      throw new Error("turn active");
    },
  } as never;
  await expect(moveProject(input, context)).rejects.toThrow(
    /environment .*build pipeline build.*Multi Review review.*turn active/,
  );
  expect(await exists(projectPath)).toBe(true);
  expect(context.runtime.environments.fence.isBeingMoved(env.id)).toBe(false);
}, 30_000);

test("reserves the checkout against new work and updates the coordinator's stored root", async () => {
  const { storage, context, input, dest, root, commands } = await fixture();
  const now = new Date().toISOString();
  const { projectId } = input;
  const git = context.projectGit!;
  const release = git.beginCoordinatorTurn(projectId);
  await expect(moveProject(input, context)).rejects.toThrow("agent turn");
  release();
  await storage.coordinators.mutateCoordinatorWorkspace(projectId, () => ({
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "coordinator-1",
    projectId,
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [
      {
        id: "main",
        tabId: "coordinator-main",
        logicalSessionKey: "coordinator-coordinator-1:main",
        agent: "codex",
        title: "Coordinator",
        createdAt: now,
        mailboxIncarnationId: "incarnation-main",
        role: "main",
      },
    ],
    selectedConversationId: "main",
    repositoryContextRevision: 0,
    createdAt: now,
    updatedAt: now,
  }));
  const before = await git.status(projectId);
  expect(before.repositoryRoot).toBe(input.expectedPath);
  await moveProject(input, context, {
    sessionHomes: isolatedHomes(root),
    forceCopy: true,
    copy: async (from, to) => {
      expect(() => git.beginCoordinatorTurn(projectId)).toThrow("checkout is changing");
      await expect(
        commands.get("create_environment")!(
          { projectId, environmentType: "local", branch: "blocked" },
          context,
        ),
      ).rejects.toThrow("being moved");
      await fs.cp(from, to, { recursive: true });
    },
  });
  const saved = await storage.coordinators.getCoordinatorWorkspace(projectId);
  expect(saved?.repositoryStatus).toMatchObject({
    repositoryRoot: dest,
    revision: before.revision + 1,
  });
  expect((await git.status(projectId)).repositoryRoot).toBe(dest);
}, 30_000);

test("an EXDEV rename falls back to verified copy and a late notification failure keeps the committed path", async () => {
  const { input, storage, context, projectPath, dest } = await fixture();
  const rename = fs.rename.bind(fs);
  const attempt = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (from === projectPath && to === dest)
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    return rename(from, to);
  });
  const commit = storage.commitProjectMove.bind(storage);
  spyOn(storage, "commitProjectMove").mockImplementation(async (...args) => {
    await commit(...args);
    throw new Error("notification failed");
  });
  try {
    const result = await moveProject(input, context);
    expect(attempt).toHaveBeenCalledWith(projectPath, dest);
    expect(result.message).toContain("Refresh");
    expect((await storage.getProject(input.projectId))?.localPath).toBe(dest);
    expect(await commonDir(dest)).toBe(path.join(dest, ".git"));
    expect(await exists(projectPath)).toBe(false);
  } finally {
    attempt.mockRestore();
  }
}, 30_000);
