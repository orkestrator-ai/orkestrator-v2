import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
} from "@orkestrator/protocol/coordinator";
import { createHash } from "node:crypto";
import { startEnvironmentOnce } from "../commands/environment.js";
import { moveProjectFiles } from "../commands/project-move-files.js";
import { startReader } from "../commands/project-move-held-prune-test-support.js";
import {
  projectMoveJournal,
  recoverInterruptedProjectMoves,
} from "../commands/project-move-journal.js";
import { moveProject } from "../commands/registry-project-move.js";
import { readProjectSeedFiles } from "../containers/project-seed-files.js";
import { NodeFiles } from "../nodes/node-files.js";
import { createProject } from "../storage/service.js";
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
import { readerWait } from "./project-move-readers.js";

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

/** The lock of a worktree's record, which a move gives a new name. */
async function movedLock(root: string, worktree: string) {
  const records = path.join(root, ".git", "worktrees");
  const name = (await fs.readdir(records)).find((entry) => entry.startsWith(`${worktree}-moved-`));
  return path.join(records, name!, "locked");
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
  const commit = spyOn(storage, "commitProjectMove").mockRejectedValueOnce(new Error("refused"));
  await expect(moveProject(input, context)).rejects.toThrow("refused");
  await expectSubmodulesLinked(env.worktreePath!);
  commit.mockRestore();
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
    if (String(from).startsWith(projectPath + path.sep) && String(to).includes(".ork-move-"))
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    return rename(from, to);
  });
  const commit = storage.commitProjectMove.bind(storage);
  spyOn(storage, "commitProjectMove").mockImplementation(async (...args) => ({
    ...(await commit(...args)),
    notifyError: new Error("notification failed"),
  }));
  try {
    const result = await moveProject(input, context);
    expect(attempt).toHaveBeenCalledWith(
      path.join(projectPath, ".git", "HEAD"),
      expect.stringContaining(".ork-move-"),
    );
    expect(result.message).toContain("Refresh");
    expect((await storage.getProject(input.projectId))?.localPath).toBe(dest);
    expect(await commonDir(dest)).toBe(path.join(dest, ".git"));
    expect(await exists(projectPath)).toBe(false);
  } finally {
    attempt.mockRestore();
  }
}, 30_000);

test("refuses a destination inside another project's worktree or around a worktree folder", async () => {
  const { root, storage, input, context, projectPath, dest, startLocal } = await fixture();
  const env = await startLocal();
  await storage.updateEnvironment(env.id, { status: "stopped" });
  const other = await storage.addProject(
    createProject("https://github.com/acme/other.git", path.join(root, "other")),
  );
  const otherTree = path.join(root, "other-trees", "feature");
  await fs.mkdir(otherTree, { recursive: true });
  await storage.addEnvironment({
    ...env,
    id: "other-env",
    name: "other-feature",
    projectId: other.id,
    worktreePath: otherTree,
    worktreeBaseDir: path.dirname(otherTree),
  });
  // Deleting the other environment would remove whatever is inside its worktree.
  await expect(moveProject({ ...input, parent: otherTree }, context)).rejects.toThrow(
    "overlaps the worktree of other-feature",
  );
  // A worktree folder recorded for an environment cannot end up inside the checkout.
  await fs.mkdir(dest);
  await storage.updateEnvironment("other-env", { worktreeBaseDir: dest });
  await expect(moveProject(input, context)).rejects.toThrow("would contain the worktree folder");
  await storage.updateEnvironment("other-env", { worktreeBaseDir: path.dirname(otherTree) });
  // Nor the default worktree folder new environments use.
  context.worktreeDir = dest;
  await expect(moveProject(input, context)).rejects.toThrow("default worktree folder");
  expect(await exists(projectPath)).toBe(true);
  expect((await storage.getProject(input.projectId))?.localPath).toBe(projectPath);
}, 30_000);

test("a path edit cannot race a move's publication", async () => {
  const { storage, context, input, projectPath, dest, commands } = await fixture();
  await moveProject(input, context, {
    forceCopy: true,
    copy: async (from, to) => {
      await expect(
        commands.get("update_project")!(
          { projectId: input.projectId, updates: { localPath: dest } },
          context,
        ),
      ).rejects.toThrow("being moved");
      await fs.cp(from, to, { recursive: true });
    },
  });
  expect((await storage.getProject(input.projectId))?.localPath).toBe(dest);
  // An edit that slipped in before admission makes the transaction refuse,
  // and the move rolls back instead of treating it as committed.
  const second = {
    ...input,
    expectedPath: dest,
    parent: path.dirname(projectPath),
    folderName: "again",
  };
  await expect(
    moveProject(second, context, {
      forceCopy: true,
      copy: async (from, to) => {
        await storage.updateProject(input.projectId, {
          localPath: path.join(path.dirname(projectPath), "again"),
        });
        await fs.cp(from, to, { recursive: true });
      },
    }),
  ).rejects.toThrow("changed during the move");
  expect(await exists(dest)).toBe(true);
  expect(await fs.readFile(path.join(dest, "README.md"), "utf8")).toBe("fixture");
}, 30_000);

test("file transfers and a move refuse each other in both orders", async () => {
  const { storage, context, input, projectPath } = await fixture();
  const files = new NodeFiles(storage);
  context.nodeCoordination = { files } as never;
  const content = Buffer.from("upload");
  const sha256 = createHash("sha256").update(content).digest("hex");
  const { uploadId } = await files.beginWrite({
    scope: { projectId: input.projectId },
    path: "notes/upload.txt",
    size: content.length,
    sha256,
    overwrite: false,
  });
  await expect(moveProject(input, context)).rejects.toThrow("file transfer");
  await files.abortWrite(uploadId);
  await moveProject(input, context, {
    forceCopy: true,
    copy: async (from, to) => {
      await expect(
        files.beginWrite({
          scope: { projectId: input.projectId },
          path: "late.txt",
          size: content.length,
          sha256,
          overwrite: false,
        }),
      ).rejects.toThrow("being moved");
      await fs.cp(from, to, { recursive: true });
    },
  });
  expect(await exists(path.join(projectPath, "notes"))).toBe(false);
}, 30_000);

test("a launch-base fetch and a move refuse each other", async () => {
  const { context, input } = await fixture();
  const git = context.projectGit!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const root = spyOn(git as never as { root: (id: string) => Promise<string> }, "root");
  root.mockImplementationOnce(async () => {
    await gate;
    return input.expectedPath;
  });
  const tip = git.baseBranchTip(input.projectId, "main");
  await expect(moveProject(input, context)).rejects.toThrow("Git operation");
  release();
  await tip.catch(() => undefined);
  root.mockRestore();
  await moveProject(input, context, {
    forceCopy: true,
    copy: async (from, to) => {
      await expect(git.baseBranchTip(input.projectId, "main")).rejects.toThrow("being moved");
      await fs.cp(from, to, { recursive: true });
    },
  });
}, 30_000);

test("the status read reports a stale-path refusal under its request key", async () => {
  const { context, input, commands, projectPath } = await fixture();
  const stale = { ...input, expectedPath: path.join(path.dirname(projectPath), "elsewhere") };
  expect(await commands.get("start_project_move")!(stale, context)).toMatchObject({
    state: "running",
  });
  await context.environmentLifecycleTasks.whenDrained();
  expect(
    await commands.get("get_project_move")!({ projectId: input.projectId }, context),
  ).toMatchObject({
    state: "failed",
    requestKey: input.requestKey,
    localPath: projectPath,
    message: expect.stringContaining("location has changed"),
  });
});

test("startup recovery restores a move the backend stopped during publication", async () => {
  const { storage, context, input, projectPath, dest, startLocal } = await fixture();
  const env = await startLocal();
  await storage.updateEnvironment(env.id, { status: "stopped" });
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => (reached = resolve));
  void moveProjectFiles(
    projectPath,
    dest,
    () => {
      reached();
      return new Promise<void>(() => undefined);
    },
    {
      forceCopy: true,
      projectId: input.projectId,
      journal: projectMoveJournal(storage.getDataDir(), input.projectId),
    },
  );
  await stopped;
  expect(await exists(path.join(projectPath, "README.md"))).toBe(false);
  const locked = path.join(".git", "worktrees", path.basename(env.worktreePath!), "locked");
  expect(await exists(path.join(projectPath, locked))).toBe(true);
  expect(await exists(await movedLock(dest, path.basename(env.worktreePath!)))).toBe(true);
  await recoverInterruptedProjectMoves(context);
  expect(await exists(path.join(projectPath, locked))).toBe(false);
  expect(await fs.readFile(path.join(projectPath, "README.md"), "utf8")).toBe("fixture");
  expect(await commonDir(env.worktreePath!)).toBe(path.join(projectPath, ".git"));
  expect(await exists(dest)).toBe(false);
  expect(await fs.readdir(path.join(storage.getDataDir(), "project-moves"))).toEqual([]);
  await startEnvironmentOnce(env.id, context, () => {});
  expect((await storage.getEnvironment(env.id))?.status).toBe("running");
}, 30_000);

test("startup recovery keeps its record until every worktree is unlocked", async () => {
  const { storage, context, input, root, projectPath, dest } = await fixture();
  const names = ["one", "two"];
  for (const name of names)
    await runCommand("git", [
      "-C",
      projectPath,
      "worktree",
      "add",
      "-q",
      "-b",
      name,
      path.join(root, "extra", name),
    ]);
  const journals = path.join(storage.getDataDir(), "project-moves");
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => (reached = resolve));
  void moveProjectFiles(
    projectPath,
    dest,
    async () => {
      await storage.updateProject(input.projectId, { localPath: dest });
      reached();
      return new Promise<void>(() => undefined);
    },
    {
      projectId: input.projectId,
      journal: projectMoveJournal(storage.getDataDir(), input.projectId),
    },
  );
  await stopped;
  const locks = await Promise.all(names.map((name) => movedLock(dest, name)));

  // The disk with the new checkout is offline, which is not a checkout without locks.
  const offline = path.join(root, "offline");
  await fs.rename(dest, offline);
  await recoverInterruptedProjectMoves(context);
  expect(await fs.readdir(journals)).toEqual([`${input.projectId}.json`]);
  await fs.rename(offline, dest);
  expect(await Promise.all(locks.map(exists))).toEqual([true, true]);

  const rm = fs.rm.bind(fs);
  const failing = spyOn(fs, "rm").mockImplementation(async (file, options) => {
    if (file === locks[0]) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rm(file, options);
  });
  await recoverInterruptedProjectMoves(context);
  expect(await Promise.all(locks.map(exists))).toEqual([true, false]);
  expect(await fs.readdir(journals)).toEqual([`${input.projectId}.json`]);

  // Another move would overwrite the record, so it finishes the earlier one first.
  const again = { ...input, expectedPath: dest, folderName: "again" };
  await expect(moveProject(again, context)).rejects.toThrow("earlier move");
  failing.mockRestore();
  await moveProject(again, context);
  const { stdout } = await runCommand("git", [
    "-C",
    path.join(input.parent, "again"),
    "worktree",
    "list",
    "--porcelain",
  ]);
  expect(stdout.match(/^worktree /gm)).toHaveLength(3);
  expect(stdout).not.toMatch(/^(locked|prunable)/m);
  expect(await fs.readdir(journals)).toEqual([]);
}, 30_000);

test("a project returns to a folder that Git was still reading once Git is done", async () => {
  const { storage, context, input, root, projectPath, dest } = await fixture();
  const tree = path.join(root, "extra", "one");
  await runCommand("git", ["-C", projectPath, "worktree", "add", "-q", "-b", "one", tree]);
  const records = path.join(projectPath, ".git", "worktrees");
  const reader = await startReader(tree, records);
  const { limitMs } = readerWait;
  readerWait.limitMs = 100;
  const back = {
    ...input,
    expectedPath: dest,
    parent: path.dirname(projectPath),
    folderName: path.basename(projectPath),
  };
  try {
    await moveProject(input, context);
    expect(await fs.readdir(path.join(records, "one"))).toContain("locked");
    await expect(moveProject(back, context)).rejects.toThrow("still reading");
    expect((await storage.getProject(input.projectId))?.localPath).toBe(dest);
  } finally {
    readerWait.limitMs = limitMs;
    await reader.finish();
  }
  await moveProject(back, context);
  expect(await commonDir(tree)).toBe(path.join(projectPath, ".git"));
  expect(await exists(dest)).toBe(false);
  expect(await fs.readdir(path.join(storage.getDataDir(), "project-moves"))).toEqual([]);
}, 30_000);

test("a stopped container environment keeps its record and seeds from the moved checkout", async () => {
  const { storage, context, input, dest, projectPath, startLocal } = await fixture();
  const local = await startLocal();
  await storage.updateEnvironment(local.id, { status: "stopped" });
  await fs.writeFile(path.join(projectPath, ".env"), "TOKEN=fixture");
  const container = await storage.addEnvironment({
    ...local,
    id: "container-env",
    name: "container",
    environmentType: "containerized",
    worktreePath: null,
    worktreeBaseDir: undefined,
    status: "stopped",
  } as never);
  await moveProject(input, context);
  expect(await storage.getEnvironment(container.id)).toMatchObject({
    environmentType: "containerized",
    status: "stopped",
    worktreePath: null,
  });
  // A container start seeds from the project's current checkout.
  const project = await storage.getProject(input.projectId);
  expect(project?.localPath).toBe(dest);
  const seeds = await readProjectSeedFiles(project!.localPath!, { envFilePatterns: [".env"] });
  expect(seeds.accepted.map((file) => file.name)).toEqual([".env"]);
}, 30_000);
