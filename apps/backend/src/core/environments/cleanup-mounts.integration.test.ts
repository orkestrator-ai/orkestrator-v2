/**
 * Deleting an environment with a real volume mounted inside its worktree. Git
 * itself empties such a volume, so only a real one shows that it was not asked to.
 *
 * macOS mounts a small disk image that the test creates. Linux needs no
 * administrator inside a user and mount namespace of its own, so there this file
 * runs itself once more in one, and mounts a small tmpfs. A machine that allows
 * neither skips, and says so in the test's name.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandContext } from "../commands/context.js";
import { GraphBranchWorktrees } from "../graph/branch-worktrees.js";
import { graphEnvironmentFixture } from "../graph/run-test-support.js";
import type { Environment } from "../models.js";
import { crossesMount, holdsMount, removeConfinedDirectory } from "../path-safety.js";
import { runCommand } from "../shell.js";
import { StorageService } from "../storage/service.js";
import {
  closeEnvironmentCleanupStorage,
  environmentCleanupLedger,
  type EnvironmentCleanupEntry,
} from "./cleanup-ledger.js";
import { runEnvironmentCleanupStep } from "./cleanup.js";

const ENV_ID = "e1a2b3c4-d5e6-4f70-8899-aabbccddeeff";
const IN_NAMESPACE = "ORKESTRATOR_TEST_MOUNT_NAMESPACE";
const NAMESPACE = ["--user", "--map-root-user", "--mount"];
const TIMEOUT_MS = 60_000;

const run = (command: string, args: string[]) =>
  runCommand(command, args, { timeoutMs: 30_000 }).then(({ stdout }) => stdout.trim());
const git = (folder: string, ...args: string[]) => run("git", ["-C", folder, ...args]);

const directories: string[] = [];
/** Only where a test here mounts, noted before it does. */
const mounted = new Set<string>();

/** Asks the system, so what a mount command printed or answered does not matter. */
async function isMounted(point: string): Promise<boolean> {
  try {
    return (await fs.lstat(point)).dev !== (await fs.lstat(path.dirname(point))).dev;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function detach(point: string): Promise<void> {
  for (let attempt = 0; await isMounted(point); attempt += 1) {
    if (attempt > 0) await Bun.sleep(500);
    try {
      if (process.platform === "linux") await run("umount", [point]);
      else await run("hdiutil", ["detach", point]);
    } catch (error) {
      // The system may still be looking at a volume it has just mounted.
      if (attempt === 10) throw error;
    }
    if (attempt > 10) throw new Error("The test's volume is still mounted");
  }
  mounted.delete(point);
}

async function cleanUp(): Promise<void> {
  closeEnvironmentCleanupStorage();
  // A volume that stays mounted fails here, before the folder it is in is removed.
  for (const point of [...mounted]) await detach(point);
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
}

afterEach(cleanUp);

async function tempDir(prefix: string): Promise<string> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

/** Mounts a new, empty volume of a few megabytes at `point`. */
async function mountVolume(point: string): Promise<void> {
  await fs.mkdir(point, { recursive: true });
  mounted.add(point);
  if (process.platform === "linux") {
    await run("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", point]);
    return;
  }
  const image = path.join(await tempDir("ork-cleanup-image-"), "volume.dmg");
  await run("hdiutil", ["create", "-quiet", "-size", "8m", "-fs", "APFS", image]);
  await run("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", point, image]);
  if (!(await isMounted(point))) throw new Error("The test's disk image was not mounted");
}

async function registeredWorktree(): Promise<{
  context: CommandContext;
  cleanup: EnvironmentCleanupEntry;
  dataDir: string;
  projectPath: string;
  worktreePath: string;
}> {
  const dataDir = await tempDir("ork-cleanup-data-");
  const worktreeDir = await tempDir("ork-cleanup-workspaces-");
  const projectPath = await tempDir("ork-cleanup-project-");
  const storage = new StorageService(dataDir);
  await storage.init();
  await run("git", ["init", "-q", "-b", "main", projectPath]);
  await git(projectPath, "config", "user.name", "Orkestrator Test");
  await git(projectPath, "config", "user.email", "test@example.invalid");
  await fs.writeFile(path.join(projectPath, "README.md"), "base\n");
  await git(projectPath, "add", "README.md");
  await git(projectPath, "commit", "-q", "-m", "base");
  const worktreePath = path.join(worktreeDir, "project-feature");
  await git(projectPath, "worktree", "add", "-q", "-b", "feature", worktreePath);
  const cleanup: EnvironmentCleanupEntry = {
    version: 1,
    environmentId: ENV_ID,
    recordedAt: new Date(0).toISOString(),
    projectPath,
    worktreePath,
    branch: null,
    prMerged: false,
    createdFromCommit: null,
    baseBranches: [],
    containerId: null,
    retainedContainers: [],
    volumes: [],
    stateDirectories: [],
    pending: ["worktree"],
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
  };
  await environmentCleanupLedger(dataDir).record(cleanup);
  const context = { storage, worktreeDir, strictDockerOwner: false } as CommandContext;
  return { context, cleanup, dataDir, projectPath, worktreePath };
}

async function fillVolume(point: string): Promise<void> {
  await fs.mkdir(path.join(point, "folder"));
  await fs.writeFile(path.join(point, "kept"), "kept");
  await fs.writeFile(path.join(point, "folder/kept"), "kept too");
}

async function expectVolumeIntact(point: string): Promise<void> {
  expect(await fs.readFile(path.join(point, "kept"), "utf8")).toBe("kept");
  expect(await fs.readFile(path.join(point, "folder/kept"), "utf8")).toBe("kept too");
}

async function namespaceRefusal(): Promise<string | null> {
  try {
    // The namespace, and the mount with it, is gone when the command ends.
    const probe = spawnSync(
      "unshare",
      [
        ...NAMESPACE,
        "sh",
        "-c",
        'mount -t tmpfs -o size=1m tmpfs "$1"',
        "sh",
        await tempDir("ork-cleanup-probe-"),
      ],
      { stdio: "ignore", timeout: 10_000 },
    );
    return probe.status === 0 ? null : "this machine lets no ordinary user mount in a namespace";
  } finally {
    await cleanUp();
  }
}

/** Mounts an image once, as the tests do. One it cannot detach again is an error, not a refusal. */
async function diskImageRefusal(): Promise<string | null> {
  try {
    await mountVolume(path.join(await tempDir("ork-cleanup-probe-"), "point"));
    return null;
  } catch {
    return "this Mac lets no ordinary user attach a disk image";
  } finally {
    await cleanUp();
  }
}

if (process.platform === "linux" && process.env[IN_NAMESPACE] !== "1") {
  const refusal = await namespaceRefusal();
  const name = "keeps a volume mounted in a worktree, in a mount namespace of its own";
  test.skipIf(refusal !== null)(
    refusal ? `${name} (skipped: ${refusal})` : name,
    () => {
      const inner = spawnSync(
        "unshare",
        [...NAMESPACE, process.execPath, "test", import.meta.path],
        {
          cwd: path.resolve(import.meta.dir, "../../.."),
          env: { ...process.env, [IN_NAMESPACE]: "1" },
          encoding: "utf8",
          timeout: TIMEOUT_MS,
        },
      );
      expect(`${inner.stdout}${inner.stderr}`).toContain(" 0 fail");
      expect(inner.stderr).toContain(" 7 pass");
      expect(inner.status).toBe(0);
    },
    TIMEOUT_MS,
  );
} else {
  const refusal =
    process.platform === "darwin"
      ? await diskImageRefusal()
      : process.platform === "linux"
        ? null
        : "only macOS and Linux can mount here";
  const mountTest = (name: string, body: () => Promise<void>) =>
    test.skipIf(refusal !== null)(
      refusal ? `${name} (skipped: ${refusal})` : name,
      body,
      TIMEOUT_MS,
    );

  describe("a volume mounted in a worktree", () => {
    for (const [where, below] of [
      ["directly in it", "mounted here"],
      ["deep inside it", "a/b/c/mounted"],
    ] as const) {
      mountTest(`${where} keeps its files, and the worktree goes once it is detached`, async () => {
        const { context, cleanup, dataDir, projectPath, worktreePath } = await registeredWorktree();
        const point = path.join(worktreePath, below);
        await mountVolume(point);
        await fillVolume(point);
        expect(await holdsMount(worktreePath)).toBe(true);

        expect(await runEnvironmentCleanupStep(cleanup, "worktree", context)).toBe(false);

        await expectVolumeIntact(point);
        // Nothing around it was touched either, so git still knows the worktree.
        expect(await git(worktreePath, "status", "--porcelain", "README.md")).toBe("");
        expect((await environmentCleanupLedger(dataDir).get(ENV_ID))?.failures).toEqual({
          worktree: { summary: "EBUSY", reason: "path-in-use" },
        });

        await detach(point);
        expect(await holdsMount(worktreePath)).toBe(false);
        expect(await runEnvironmentCleanupStep(cleanup, "worktree", context)).toBe(true);
        await expect(fs.lstat(worktreePath)).rejects.toThrow("ENOENT");
        expect(await git(projectPath, "worktree", "list", "--porcelain")).not.toContain(
          worktreePath,
        );
        expect(await environmentCleanupLedger(dataDir).get(ENV_ID)).toBeNull();
      });
    }

    mountTest("beside it does not keep the worktree", async () => {
      const { context, cleanup, worktreePath } = await registeredWorktree();
      const point = `${worktreePath}-beside`;
      await mountVolume(point);
      await fillVolume(point);
      expect(await runEnvironmentCleanupStep(cleanup, "worktree", context)).toBe(true);
      await expect(fs.lstat(worktreePath)).rejects.toThrow("ENOENT");
      await expectVolumeIntact(point);
    });

    // Environment deletion removes these before the worktree itself, also with git.
    mountTest("in a graph run's branch worktree keeps its files", async () => {
      const { worktreePath } = await registeredWorktree();
      const environment = graphEnvironmentFixture({ worktreePath }) as Environment;
      const worktrees = new GraphBranchWorktrees({
        storage: { getEnvironment: async () => environment },
        fence: { beginMutation: () => () => undefined },
      });
      const branch = await worktrees.create(
        environment,
        { id: "run-mounted" },
        { nodeId: "implement", iteration: 1, branchKey: "sample.1" },
        await git(worktreePath, "rev-parse", "HEAD"),
      );
      const point = path.join(worktreePath, branch.path, "mounted");
      await mountVolume(point);
      await fillVolume(point);

      expect(await worktrees.removeRun(environment, "run-mounted")).toBeGreaterThan(0);
      await expectVolumeIntact(point);

      await detach(point);
      expect(await worktrees.removeRun(environment, "run-mounted")).toBe(0);
      await expect(fs.lstat(path.join(worktreePath, branch.path))).rejects.toThrow("ENOENT");
    });

    mountTest("that a graph run's branch worktrees are on keeps them", async () => {
      const { context, cleanup, dataDir, worktreePath } = await registeredWorktree();
      const environment = graphEnvironmentFixture({ worktreePath }) as Environment;
      const worktrees = new GraphBranchWorktrees({
        storage: { getEnvironment: async () => environment },
        fence: { beginMutation: () => () => undefined },
      });
      const point = path.join(worktreePath, ".orkestrator/graph-branches");
      await mountVolume(point);
      const branch = await worktrees.create(
        environment,
        { id: "run-on-volume" },
        { nodeId: "implement", iteration: 1, branchKey: "sample.1" },
        await git(worktreePath, "rev-parse", "HEAD"),
      );
      const checkout = path.join(worktreePath, branch.path);
      await fillVolume(checkout);
      expect(await crossesMount(worktreePath, branch.path)).toBe(true);
      expect(await holdsMount(checkout)).toBe(false);

      expect(await worktrees.removeRun(environment, "run-on-volume")).toBeGreaterThan(0);
      expect(await worktrees.removeWorktrees(environment, [branch.path])).toBe(1);
      expect(await runEnvironmentCleanupStep(cleanup, "worktree", context)).toBe(false);
      await expectVolumeIntact(checkout);
      expect(await fs.readFile(path.join(checkout, "README.md"), "utf8")).toBe("base\n");
      expect((await environmentCleanupLedger(dataDir).get(ENV_ID))?.failures).toEqual({
        worktree: { summary: "EBUSY", reason: "path-in-use" },
      });
    });

    for (const parent of [".orkestrator/graph-artifacts", ".orkestrator/graph-branches"]) {
      mountTest(`at ${parent} keeps what a run has there`, async () => {
        const { worktreePath } = await registeredWorktree();
        await mountVolume(path.join(worktreePath, parent));
        const kept = path.join(worktreePath, parent, "run-on-volume");
        await fs.mkdir(kept);
        await fillVolume(kept);
        await expect(
          removeConfinedDirectory(worktreePath, `${parent}/run-on-volume`),
        ).rejects.toMatchObject({ code: "EBUSY" });
        await expectVolumeIntact(kept);
        // A run that has nothing there has nothing to refuse.
        await removeConfinedDirectory(worktreePath, `${parent}/run-elsewhere`);
      });
    }
  });
}
