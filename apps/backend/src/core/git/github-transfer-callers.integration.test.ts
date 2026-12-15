import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAgentsMdPrDependencies } from "../agents-md-pr.js";
import {
  createGitBranchCollisionChecker,
  environmentBranchBase,
  environmentRenamePatch,
} from "../commands/agent-support.js";
import type { CommandContext } from "../commands/context.js";
import { createLocalWorktree } from "../commands/environment.js";
import { assertForkCommitUsable } from "../commands/environment-fork.js";
import { createGitFetchScheduler } from "../diff-stats-tracking.js";
import type { Environment } from "../models.js";
import { ProjectGitService } from "../project-git-service.js";
import { runCommand } from "../shell.js";
import { createProject, StorageService } from "../storage/service.js";
import { GitHubCliSelection } from "./github-cli-binary.js";
import type { GitHubTransferContext } from "./github-git-credentials.js";
import { runRemoteGit } from "./noninteractive-env.js";

// Every backend caller of an existing checkout's remote must hand runRemoteGit
// the GitHub context, or a private HTTPS remote is fetched without the selected
// host login. The fake HTTPS transport admits only that login, so each caller
// below succeeds only when the context reached Git.

jest.setTimeout(30_000);
const URL = "https://github.com/owner/private.git";
const keys = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_EXEC_PATH",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "FAKE_GIT_REMOTE",
  "FAKE_TRANSPORT_LOG",
];

let root: string;
let remote: string;
let checkout: string;
let storage: StorageService;
let saved: NodeJS.ProcessEnv;
let github: GitHubTransferContext;

const git = (args: string[], cwd = checkout) => runCommand("git", args, { cwd });
const commit = (cwd: string, message: string) =>
  git(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-qm",
      message,
    ],
    cwd,
  );
const remoteRev = async (ref: string) =>
  (await runCommand("git", ["--git-dir", remote, "rev-parse", ref])).stdout.trim();
const transportCalls = async () =>
  (await fs.readFile(process.env.FAKE_TRANSPORT_LOG!, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);

/** Moves the remote's main ahead of the checkout, from a separate clone. */
async function advanceRemote(): Promise<string> {
  const other = path.join(root, `other-${crypto.randomUUID()}`);
  await runCommand("git", ["clone", "-q", remote, other]);
  await commit(other, "remote change");
  await git(["push", "-q", "origin", "HEAD:main"], other);
  return remoteRev("main");
}

beforeEach(async () => {
  saved = { ...process.env };
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-github-callers-")));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  // Inherited tokens must not stand in for the selected host login.
  process.env.GH_TOKEN = "inherited_host_token";
  process.env.GITHUB_TOKEN = "another_host_token";
  remote = path.join(root, "remote.git");
  checkout = path.join(root, "checkout");
  await runCommand("git", ["init", "-q", "--bare", "--initial-branch=main", remote]);
  await runCommand("git", ["init", "-q", "-b", "main", checkout]);
  await commit(checkout, "initial");
  await git(["push", "-q", remote, "main"]);
  await git(["remote", "add", "origin", URL]);
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  await git(["branch", "--set-upstream-to=origin/main", "main"]);

  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "git-remote-https"),
    `#!/bin/sh
set -eu
test "$2" = ${URL} || exit 21
credential=$(printf 'url=%s\\n\\n' "$2" | git credential fill)
printf '%s\\n' "$credential" | grep -qx password=host_token || exit 22
while IFS= read -r request; do
  case "$request" in
    capabilities) printf 'connect\\n\\n' ;;
    'connect git-upload-pack') echo upload-pack >> "$FAKE_TRANSPORT_LOG"; printf '\\n'; exec git-upload-pack "$FAKE_GIT_REMOTE" ;;
    'connect git-receive-pack') echo receive-pack >> "$FAKE_TRANSPORT_LOG"; printf '\\n'; exec git-receive-pack "$FAKE_GIT_REMOTE" ;;
    *) exit 23 ;;
  esac
done
`,
    { mode: 0o755 },
  );
  const gh = path.join(bin, "gh");
  await fs.writeFile(
    gh,
    `#!/bin/sh
test "$*" = 'auth token --hostname github.com' || exit 24
test -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" || exit 25
echo host_token
`,
    { mode: 0o755 },
  );
  process.env.GIT_EXEC_PATH = bin;
  process.env.FAKE_GIT_REMOTE = remote;
  process.env.FAKE_TRANSPORT_LOG = path.join(root, "transport.log");
  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  const gitHubCli = new GitHubCliSelection();
  gitHubCli.pin(gh);
  // A fresh store selects host mode, the default.
  github = { storage, gitHubCli };
});

afterEach(async () => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  storage.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe("existing-checkout callers use the selected host GitHub login", () => {
  test("a transfer without the context cannot authenticate (control)", async () => {
    await expect(runRemoteGit("fetch", ["origin"], { cwd: checkout })).rejects.toThrow();
    expect(await transportCalls()).toEqual([]);
  });

  test("project fetch and sync", async () => {
    const tip = await advanceRemote();
    const project = await storage.addProject(createProject(URL, checkout));
    const service = new ProjectGitService(storage, undefined, github);
    const fetched = await service.fetch(project.id, true);
    expect(fetched.lastError).toBeNull();
    expect((await git(["rev-parse", "refs/remotes/origin/main"])).stdout.trim()).toBe(tip);
    await service.sync(project.id);
    expect((await git(["rev-parse", "main"])).stdout.trim()).toBe(tip);
    expect(await transportCalls()).toEqual(["upload-pack", "upload-pack"]);
  });

  test("the diff-stats fetch scheduler", async () => {
    const tip = await advanceRemote();
    const scheduler = createGitFetchScheduler(github);
    try {
      await scheduler.ensureFetched(checkout, "main");
    } finally {
      scheduler.forget(checkout);
    }
    expect((await git(["rev-parse", "refs/remotes/origin/main"])).stdout.trim()).toBe(tip);
  });

  test("worktree start-point fetch and branch-collision ls-remote", async () => {
    const tip = await advanceRemote();
    await git(["push", "-q", remote, "main:refs/heads/new-branch"]);
    const worktree = await createLocalWorktree(
      checkout,
      "project",
      "new-branch",
      "main",
      [],
      path.join(root, "worktrees"),
      undefined,
      false,
      undefined,
      github,
    );
    // The remote already has new-branch, so the collision check moved past it.
    expect(worktree.branch).not.toBe("new-branch");
    expect((await git(["rev-parse", "HEAD"], worktree.path)).stdout.trim()).toBe(tip);
    expect(await transportCalls()).toEqual(["upload-pack", "upload-pack"]);
  });

  test("branch-collision lookup by remote URL", async () => {
    await git(["push", "-q", remote, "main:refs/heads/taken"]);
    const taken = await createGitBranchCollisionChecker({ baseBranch: "taken", remoteUrl: URL });
    expect(await taken("taken")).toBe(false);
    const checked = await createGitBranchCollisionChecker({
      baseBranch: "taken",
      remoteUrl: URL,
      github,
    });
    expect(await checked("taken")).toBe(true);
  });

  test("fork commit verification by ls-remote and by checkout fetch", async () => {
    const tip = await advanceRemote();
    await assertForkCommitUsable({ localPath: null, gitUrl: URL }, tip, "containerized", github);
    await assertForkCommitUsable({ localPath: checkout, gitUrl: URL }, tip, "local", github);
    expect(await transportCalls()).toEqual(["upload-pack", "upload-pack"]);
  });

  test("environment rename branch allocation", async () => {
    const environmentId = crypto.randomUUID();
    const worktreePath = path.join(root, "renamed");
    await git(["worktree", "add", "-q", "-b", "old-branch", worktreePath]);
    const taken = environmentBranchBase("Renamed", environmentId, 1);
    await git(["push", "-q", remote, `main:refs/heads/${taken}`]);
    const environment = {
      id: environmentId,
      projectId: "project",
      name: "Old",
      branch: "old-branch",
      environmentType: "local",
      worktreePath,
    } as Environment;
    const context = { storage, runtime: { gitHubCli: github.gitHubCli } } as CommandContext;
    const { updates } = await environmentRenamePatch(
      environment,
      "Renamed",
      context,
      checkout,
      URL,
    );
    expect(updates.branch).toStartWith(taken);
    expect(updates.branch).not.toBe(taken);
  });

  test("AGENTS.md pull request push", async () => {
    await commit(checkout, "agents");
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    const dependencies = defaultAgentsMdPrDependencies(storage, github.gitHubCli);
    await dependencies.remoteGit("push", ["origin", "HEAD:refs/heads/agents-md"], {
      cwd: checkout,
    });
    expect(await remoteRev("agents-md")).toBe(head);
    expect(await transportCalls()).toEqual(["receive-pack"]);
  });
});
