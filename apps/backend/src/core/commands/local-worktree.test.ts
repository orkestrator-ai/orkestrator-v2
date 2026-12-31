import { afterEach, describe, expect, test, mock, spyOn } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "./context.js";
import {
  createLocalWorktree,
  removeLocalWorktree,
  cleanupFailedLocalWorktree,
  showWorktreeFileNoticesWithoutSetup,
} from "./environment.js";
import { setupTerminalSessionId } from "./terminal.js";
import {
  rememberWorktreeFileNotices,
  takeWorktreeFileNotices,
} from "../containers/project-seed-files.js";
import { formatListedFileDecision } from "../listed-project-files.js";
import type { Environment } from "../models.js";
import { createEnvironment } from "../storage/shared-core.js";
import { unchangedSetupFiles } from "../setup-files.js";
import type { StorageService } from "../storage/service.js";
import { runCommand } from "../shell.js";
import * as shell from "../shell.js";
import * as remoteGit from "../git/noninteractive-env.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  mock.restore();
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("local worktree removal", () => {
  test("prunes a registered worktree whose directory disappeared", async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-project-"));
    const worktreeParent = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-parent-"));
    tempDirectories.push(projectPath, worktreeParent);
    const worktreePath = path.join(worktreeParent, "missing");

    await runCommand("git", ["init", projectPath]);
    await runCommand("git", ["-C", projectPath, "config", "user.name", "Orkestrator Test"]);
    await runCommand("git", ["-C", projectPath, "config", "user.email", "test@example.invalid"]);
    await fs.writeFile(path.join(projectPath, "README.md"), "test\n");
    await runCommand("git", ["-C", projectPath, "add", "README.md"]);
    await runCommand("git", ["-C", projectPath, "commit", "-m", "initial"]);
    await runCommand("git", ["-C", projectPath, "worktree", "add", "-b", "missing", worktreePath]);
    await fs.rm(worktreePath, { recursive: true, force: true });

    await removeLocalWorktree(projectPath, worktreePath);

    const { stdout } = await runCommand("git", [
      "-C",
      projectPath,
      "worktree",
      "list",
      "--porcelain",
    ]);
    expect(stdout).not.toContain(worktreePath);
  });
});

for (const cleanup of [false, true]) {
  for (const missing of [false, true]) {
    test(`${cleanup ? "failed creation cleanup" : "removal"} stops daemon before deleting (${missing ? "missing" : "present"})`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-stop-"));
      tempDirectories.push(root);
      const worktree = path.join(root, "worktree");
      if (!missing) await fs.mkdir(worktree);
      const calls: string[][] = [];
      spyOn(shell, "runCommand").mockImplementation(async (_command, args = []) => {
        calls.push(args);
        if (args.includes("fsmonitor--daemon")) {
          expect(await fs.stat(worktree)).toBeDefined();
          // Even a failed stop request must not block removal.
          throw new Error("daemon unavailable");
        }
        if (args.includes("remove")) await fs.rm(worktree, { recursive: true, force: true });
        return { stdout: "", stderr: "" };
      });
      if (cleanup) await cleanupFailedLocalWorktree(root, worktree, "feature");
      else await removeLocalWorktree(root, worktree);
      const stop = ["-C", worktree, "-c", "core.fsmonitor=false", "fsmonitor--daemon", "stop"];
      expect(calls[0]).toEqual(
        missing ? ["-C", root, "worktree", "remove", "--force", worktree] : stop,
      );
      expect(calls.filter((args) => args.includes("stop"))).toHaveLength(missing ? 0 : 1);
      expect(calls.some((args) => args.includes("remove"))).toBe(true);
      expect(calls.some((args) => args.includes("-D"))).toBe(cleanup);
    });
  }
}

test("cleans a worktree and branch when add succeeds but output capture rejects", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-output-"));
  tempDirectories.push(root);
  const project = path.join(root, "repo");
  await runCommand("git", ["init", "-b", "main", project]);
  await runCommand("git", [
    "-C",
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  const realRun = shell.runCommand;
  const failure = new shell.CommandFailedError("lost output", {
    timedOut: true,
    outputCloseTimedOut: true,
    exitCode: 0,
  });
  const run = spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
    const result = await realRun(command, args, options);
    if (args.includes("worktree") && args.includes("add")) throw failure;
    return result;
  });
  try {
    await expect(
      createLocalWorktree(
        project,
        "app",
        "feature",
        "main",
        [],
        path.join(root, "trees"),
        undefined,
        true,
      ),
    ).rejects.toBe(failure);
    expect(await fs.stat(path.join(root, "trees", "app-feature")).catch(() => null)).toBeNull();
    expect(
      (await realRun("git", ["-C", project, "worktree", "list", "--porcelain"])).stdout,
    ).not.toContain("app-feature");
    expect((await realRun("git", ["-C", project, "branch", "--list", "feature"])).stdout).toBe("");
  } finally {
    run.mockRestore();
  }
});

test("a new worktree gets the files the Environment Files setting matches, never a link", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-env-files-"));
  tempDirectories.push(root);
  const project = path.join(root, "repo");
  const outside = path.join(root, "outside");
  await runCommand("git", ["init", "-b", "main", project]);
  await runCommand("git", [
    "-C",
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  // Untracked files in the project checkout, as a user's own `.env` would be.
  await fs.mkdir(path.join(project, "config"));
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "host-secret"), "HOST_ONLY=1\n");
  await fs.writeFile(path.join(project, ".env"), "A=1\n");
  await fs.writeFile(path.join(project, ".env.local"), "not matched by these patterns\n");
  await fs.writeFile(path.join(project, "config", "app.env"), "C=1\n");
  await fs.symlink(path.join(outside, "host-secret"), path.join(project, "leak.env"));

  const worktree = await createLocalWorktree(
    project,
    "app",
    "feature",
    "main",
    [],
    path.join(root, "trees"),
    undefined,
    true,
    [".env", "*.env", "config/*.env", "../outside/host-secret"],
  );

  // A local-only project's own branch is its base: no remote, no fetch.
  expect(worktree.startPointSource).toBe("local-branch");
  expect(worktree.envFileRefusals).toEqual([
    { name: "../outside/host-secret", reason: "invalid-pattern" },
    { name: "leak.env", reason: "symlink" },
  ]);
  expect(await fs.readFile(path.join(worktree.path, ".env"), "utf8")).toBe("A=1\n");
  expect(await fs.readFile(path.join(worktree.path, "config", "app.env"), "utf8")).toBe("C=1\n");
  expect(await fs.lstat(path.join(worktree.path, ".env.local")).catch(() => null)).toBeNull();
  expect(await fs.lstat(path.join(worktree.path, "leak.env")).catch(() => null)).toBeNull();
});

async function initProject(root: string): Promise<string> {
  const project = path.join(root, "repo");
  await runCommand("git", ["init", "-b", "main", project]);
  await runCommand("git", [
    "-C",
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  return project;
}

test("a pinned start commit creates the worktree without contacting the remote", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-pinned-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  const pinned = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  // The base moves on after the dialog resolved it; the pin must still win.
  await runCommand("git", [
    "-C",
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "later",
  ]);
  // A remote nothing can reach: any fetch on the path would fail the create.
  await runCommand("git", ["-C", project, "remote", "add", "origin", path.join(root, "gone.git")]);
  const trees = path.join(root, "trees");

  const worktree = await createLocalWorktree(project, "app", "pinned", pinned, [], trees);

  expect(worktree.startPointSource).toBe("pinned-commit");
  expect(worktree.createdFromCommit).toBe(pinned);
  expect(worktree.startPointResolveMs).toBeGreaterThanOrEqual(0);
  expect((await runCommand("git", ["-C", worktree.path, "rev-parse", "HEAD"])).stdout.trim()).toBe(
    pinned,
  );
  // Unpinned, the same start has to fetch the base first, and that is what fails.
  await expect(
    createLocalWorktree(project, "app", "unpinned", "main", [], trees),
  ).rejects.toThrow();
});

test("a missing pin reports the commit without trying to fetch it as a branch", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-lost-pin-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  const missing = "f".repeat(40);
  const remote = spyOn(remoteGit, "runRemoteGit");
  await expect(
    createLocalWorktree(project, "app", "missing-pin", missing, [], path.join(root, "trees")),
  ).rejects.toThrow(`Starting commit ${missing} is unavailable`);
  expect(remote).not.toHaveBeenCalled();
});

test("an opencode.json named by files-to-copy reaches the worktree, untracked or only staged", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-opencode-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  // Untracked in the project checkout: the worktree's own checkout lacks it.
  await fs.writeFile(path.join(project, "opencode.json"), '{"model":"own"}');

  const own = await createLocalWorktree(
    project,
    "app",
    "own",
    "main",
    ["opencode.json"],
    path.join(root, "trees"),
    undefined,
    true,
  );
  expect(await fs.readFile(path.join(own.path, "opencode.json"), "utf8")).toBe('{"model":"own"}');
  expect(own.envFileRefusals).toEqual([]);

  // Only a command node's staged copy has it.
  await fs.rm(path.join(project, "opencode.json"));
  const seed = path.join(root, "seed");
  await fs.mkdir(seed);
  await fs.writeFile(path.join(seed, "opencode.json"), '{"model":"staged"}');
  await fs.writeFile(
    path.join(seed, ".orkestrator-seed-manifest.json"),
    JSON.stringify(["opencode.json"]),
  );
  const staged = await createLocalWorktree(
    project,
    "app",
    "staged",
    "main",
    [],
    path.join(root, "trees"),
    seed,
    true,
  );
  expect(await fs.readFile(path.join(staged.path, "opencode.json"), "utf8")).toBe(
    '{"model":"staged"}',
  );
});

test("a new worktree remembers which committed file its setup replaced", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-setup-files-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  await fs.writeFile(path.join(project, "README.md"), "committed\n");
  await runCommand("git", ["-C", project, "add", "README.md"]);
  await runCommand("git", [
    "-C",
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "readme",
  ]);
  await fs.writeFile(path.join(project, "README.md"), "the project folder's\n");
  const worktree = await createLocalWorktree(
    project,
    "app",
    "copied",
    "main",
    ["README.md"],
    path.join(root, "trees"),
    undefined,
    true,
  );
  await fs.writeFile(path.join(project, "README.md"), "changed since\n");
  const unchanged = () =>
    unchangedSetupFiles({ environmentType: "local", worktreePath: worktree.path } as Environment, {
      git: async () => "",
      project: async () => null,
    });
  expect([...(await unchanged())]).toEqual(["README.md"]);
  await fs.writeFile(path.join(worktree.path, "README.md"), "edited\n");
  expect([...(await unchanged())]).toEqual([]);
});

async function commitAll(project: string, files: Record<string, string>): Promise<void> {
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true });
    await fs.writeFile(path.join(project, name), contents);
  }
  await runCommand("git", ["-C", project, "add", "-f", "--", ...Object.keys(files)]);
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  await runCommand("git", ["-C", project, ...identity, "commit", "-m", "files"]);
}

test("a project folder that is behind never puts an old tracked file into a new worktree", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-tracked-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  await commitAll(project, {
    "skill.md": "old\n",
    "mine.json": "old\n",
    ".env": "OLD=1\n",
    ".env.local": "OLD=1\n",
  });
  const behind = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  await commitAll(project, {
    "skill.md": "new\n",
    "mine.json": "new\n",
    ".env": "NEW=1\n",
    ".env.local": "NEW=1\n",
  });
  const newer = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  await runCommand("git", ["-C", project, "reset", "--hard", behind]);
  await fs.writeFile(path.join(project, "mine.json"), "my version\n");
  await fs.writeFile(path.join(project, ".env.local"), "MINE=1\n");
  await fs.writeFile(path.join(project, "secret.json"), "untracked\n");
  const status = () => runCommand("git", ["-C", project, "status", "--porcelain"]);
  const before = (await status()).stdout;
  const listed = ["skill.md", "mine.json", ".env", ".env.local", "secret.json"];

  const worktree = await createLocalWorktree(
    project,
    "app",
    "tracked",
    newer,
    listed,
    path.join(root, "trees"),
  );

  const read = (file: string) => fs.readFile(path.join(worktree.path, file), "utf8");
  expect(await read("skill.md")).toBe("new\n");
  expect(await read(".env")).toBe("NEW=1\n");
  expect(await read("mine.json")).toBe("my version\n");
  expect(await read(".env.local")).toBe("MINE=1\n");
  expect(await read("secret.json")).toBe("untracked\n");
  const changed = (await runCommand("git", ["-C", worktree.path, "status", "--porcelain"])).stdout;
  expect(changed).not.toContain("skill.md");
  expect(changed).not.toMatch(/ \.env$/m);
  expect(changed).toContain(" M mine.json");
  expect(worktree.listedFiles).toEqual({
    leftToGit: ["skill.md", ".env"],
    userVersion: ["mine.json", ".env.local"],
    untracked: [],
    unknown: [],
  });
  // The project folder is only read.
  expect((await status()).stdout).toBe(before);
  expect(await fs.readFile(path.join(project, "skill.md"), "utf8")).toBe("old\n");

  // Putting the project's old copy back is somebody's change, not setup's.
  await fs.writeFile(path.join(worktree.path, "skill.md"), "old\n");
  const setupFiles = await unchangedSetupFiles(
    { environmentType: "local", worktreePath: worktree.path } as Environment,
    {
      git: async () => "",
      project: async () => ({ localPath: project, filesToCopy: listed }),
    },
  );
  expect([...setupFiles].sort()).toEqual([".env.local", "mine.json", "secret.json"]);
});

test("a listed file only the newer commit has is left to Git; one nobody has still fails", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-added-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  const behind = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  await commitAll(project, { "docs/added.md": "new\n" });
  const newer = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  await runCommand("git", ["-C", project, "reset", "--hard", behind]);
  const create = (name: string, files: string[]) =>
    createLocalWorktree(project, "app", name, newer, files, path.join(root, "trees"));

  const worktree = await create("added", ["docs/added.md"]);
  expect(await fs.readFile(path.join(worktree.path, "docs", "added.md"), "utf8")).toBe("new\n");
  expect(worktree.listedFiles).toEqual({
    leftToGit: ["docs/added.md"],
    userVersion: [],
    untracked: [],
    unknown: [],
  });
  await expect(create("nowhere", ["docs/added.md", "nowhere.md"])).rejects.toThrow(
    "Configured file to copy not found: nowhere.md",
  );
});

test("an older copy in a project folder from before the file was tracked is left to Git", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-predates-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  const listed = ["docs/guide.md", "docs/mine.md"];
  await commitAll(project, { ".gitignore": "docs/\n" });
  const before = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  const track = (contents: string) =>
    commitAll(project, Object.fromEntries(listed.map((file) => [file, contents])));
  await track("first\n");
  await track("second\n");
  const newer = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  // The project folder goes back to before either file was tracked, and keeps ignored copies.
  await runCommand("git", ["-C", project, "reset", "--hard", before]);
  await fs.mkdir(path.join(project, "docs"), { recursive: true });
  await fs.writeFile(path.join(project, "docs/guide.md"), "first\n");
  await fs.writeFile(path.join(project, "docs/mine.md"), "edited here\n");

  const worktree = await createLocalWorktree(
    project,
    "app",
    "predates",
    newer,
    listed,
    path.join(root, "trees"),
  );

  const read = (folder: string, file: string) => fs.readFile(path.join(folder, file), "utf8");
  expect(await read(worktree.path, "docs/guide.md")).toBe("second\n");
  expect(await read(worktree.path, "docs/mine.md")).toBe("edited here\n");
  const status = await runCommand("git", ["-C", worktree.path, "status", "--porcelain"]);
  expect(status.stdout.split("\n").filter(Boolean)).toEqual([" M docs/mine.md"]);
  expect(formatListedFileDecision(worktree.listedFiles)).toEqual([
    expect.stringContaining("Left docs/guide.md to Git"),
    expect.stringContaining("Copied docs/mine.md from the project folder: the folder's own commit"),
  ]);
  // The project folder is only read.
  expect(await read(project, "docs/guide.md")).toBe("first\n");
  expect(await read(project, "docs/mine.md")).toBe("edited here\n");
});

test("a tracked .env is really copied when the setup log says so", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-unknown-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  await commitAll(project, { ".env": "COMMITTED=1\n", ".env.local": "COMMITTED=1\n" });
  const commit = (await runCommand("git", ["-C", project, "rev-parse", "HEAD"])).stdout.trim();
  await fs.writeFile(path.join(project, ".env"), "MINE=1\n");
  await fs.rm(path.join(project, ".env.local"));
  await fs.symlink(".env", path.join(project, ".env.local"));
  // A branch without a commit: `git diff HEAD` cannot answer.
  await runCommand("git", ["-C", project, "symbolic-ref", "HEAD", "refs/heads/unborn"]);

  const worktree = await createLocalWorktree(
    project,
    "app",
    "unknown",
    commit,
    [".env", ".env.local"],
    path.join(root, "trees"),
  );

  expect(formatListedFileDecision(worktree.listedFiles)).toEqual([
    expect.stringContaining("Copied .env from the project folder: Git could not say"),
  ]);
  const env = path.join(worktree.path, ".env");
  expect(await fs.readFile(env, "utf8")).toBe("MINE=1\n");
  expect((await fs.stat(env)).mode & 0o777).toBe(0o600);
  // Refused as a link, so the committed one stays and only the refusal is shown.
  expect(worktree.envFileRefusals).toEqual([{ name: ".env.local", reason: "symlink" }]);
  expect(await fs.readFile(path.join(worktree.path, ".env.local"), "utf8")).toBe("COMMITTED=1\n");
});

test("a worktree whose only listed file is left to Git has no setup files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-tracked-only-"));
  tempDirectories.push(root);
  const project = await initProject(root);
  await commitAll(project, { "skill.md": "old\n" });
  const trees = path.join(root, "trees");
  const worktree = await createLocalWorktree(
    project,
    "app",
    "only",
    "main",
    ["skill.md"],
    trees,
    undefined,
    true,
  );
  await commitAll(worktree.path, { "skill.md": "newer\n" });
  await fs.writeFile(path.join(worktree.path, "skill.md"), "old\n");
  const setupFiles = await unchangedSetupFiles(
    { environmentType: "local", worktreePath: worktree.path } as Environment,
    {
      git: async () => "",
      project: async () => ({ localPath: project, filesToCopy: ["skill.md"] }),
    },
  );
  expect([...setupFiles]).toEqual([]);
});

describe("worktree refusals with no setup commands", () => {
  const runtimes: BackendRuntime[] = [];
  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.shutdown();
  });

  async function setupContext() {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worktree-notices-"));
    tempDirectories.push(dataDir);
    const runtime = new BackendRuntime({ emit: () => undefined });
    runtimes.push(runtime);
    const tabs: string[] = [];
    const events: string[] = [];
    const context = {
      runtime,
      storage: {
        getDataDir: () => dataDir,
        ensureSetupTab: async (environmentId: string) => {
          tabs.push(environmentId);
        },
      } as unknown as StorageService,
      emit: (event: string) => {
        events.push(event);
      },
    } as unknown as CommandContext;
    return { context, runtime, tabs, events };
  }

  function localEnvironment(id: string): Environment {
    return {
      ...createEnvironment("project-1"),
      id,
      environmentType: "local",
      worktreePath: "/worktrees/app-feature",
    };
  }

  test("opens a setup session to show them, and forgets them once shown", async () => {
    const { context, runtime, tabs } = await setupContext();
    const environment = localEnvironment("env-notices");
    rememberWorktreeFileNotices(environment.id, [{ name: "leak.env", reason: "symlink" }]);

    await showWorktreeFileNoticesWithoutSetup(environment, context, undefined);

    const sessionId = setupTerminalSessionId(environment.id);
    const output = runtime.terminals.readOutput(sessionId);
    expect(output).toContain("No setup commands to run");
    expect(output).toContain("Skipped leak.env from the project folder: it is a symbolic link");
    expect(runtime.environments.setupSession(environment.id)?.sessionId).toBe(sessionId);
    expect(tabs).toEqual([environment.id]);
    expect(takeWorktreeFileNotices(environment.id)).toEqual([]);
  });

  test("writes them to an open preparation session instead", async () => {
    const { context, runtime, tabs } = await setupContext();
    const environment = localEnvironment("env-preparing");
    const sessionId = setupTerminalSessionId(environment.id);
    runtime.terminals.emitOutput(sessionId, "preparing\r\n", context.emit);
    rememberWorktreeFileNotices(environment.id, [
      { name: "Environment Files", reason: "too-many-matches" },
    ]);

    await showWorktreeFileNoticesWithoutSetup(environment, context, sessionId);

    const output = runtime.terminals.readOutput(sessionId);
    expect(output).toContain("preparing");
    expect(output).toContain("Copied no Environment Files matches into the worktree");
    expect(tabs).toEqual([]);
  });

  test("opens nothing when there is nothing to show", async () => {
    const { context, runtime, tabs, events } = await setupContext();
    const environment = localEnvironment("env-quiet");

    await showWorktreeFileNoticesWithoutSetup(environment, context, undefined);

    expect(runtime.environments.setupSession(environment.id)).toBeUndefined();
    expect(runtime.terminals.readOutput(setupTerminalSessionId(environment.id))).toBe("");
    expect(tabs).toEqual([]);
    expect(events).toEqual([]);
  });
});
