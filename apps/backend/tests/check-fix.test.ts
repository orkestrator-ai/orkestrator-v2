import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasEnvironmentBranchOwnership } from "@orkestrator/protocol/environment-branch";
import type { GitHubCheckFixResult } from "@orkestrator/protocol/github-pull-request-checks";
import { BackendRuntime } from "../src/core/backend-runtime";
import type { CommandContext } from "../src/core/commands/context";
import { createCommandRegistry } from "../src/core/commands/registry";
import { resetGitHubPullRequestCache } from "../src/core/git/github-pull-requests";
import { runCommand } from "../src/core/shell";
import { createProject, StorageService } from "../src/core/storage/service";
import {
  HEAD_SHA,
  REF,
  TOKEN,
  apiPull,
  createFakeGitHub,
  json,
  routePullRequestDetail,
} from "./github-pull-request-fixtures";

const NEW_SHA = "b".repeat(40);
const LOG_TEXT = "expected 1, got 2 LOGTEXT";
const originalFetch = globalThis.fetch;

let dataDir: string;
let storage: StorageService;
let projectId: string;
let context: CommandContext;
let fake: ReturnType<typeof createFakeGitHub>;
let commands: ReturnType<typeof createCommandRegistry>;
let started: string[];

const head = (sha = HEAD_SHA, fullName = "acme/repo") => ({
  ref: "feature/widgets",
  sha,
  repo: { full_name: fullName },
});

function routeChecks(sha = HEAD_SHA, conclusion = "failure") {
  fake.on("GET", `/repos/acme/repo/commits/${sha}/check-runs`, {
    check_runs: [
      {
        id: 11,
        name: "unit",
        status: "completed",
        conclusion,
        details_url: "https://github.com/acme/repo/actions/runs/50/job/11",
        app: { name: "GitHub Actions" },
      },
    ],
  });
  fake.on("GET", `/repos/acme/repo/commits/${sha}/status`, {
    statuses: [
      {
        context: "vercel",
        state: conclusion,
        target_url: "https://vercel.example/d/1",
        description: "Deployment failed",
      },
    ],
  });
}

beforeEach(async () => {
  resetGitHubPullRequestCache();
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-check-fix-"));
  storage = new StorageService(dataDir);
  await storage.init();
  projectId = (await storage.addProject(createProject("https://github.com/acme/repo.git"))).id;
  const config = await storage.loadConfig();
  const configured = {
    ...config,
    global: { ...config.global, useHostGitHubCredentials: false, githubToken: TOKEN },
  };
  spyOn(storage, "loadConfig").mockImplementation(async () => configured);
  context = {
    storage,
    emit: () => undefined,
    environmentLifecycleTasks: {},
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;

  fake = createFakeGitHub();
  globalThis.fetch = fake.fetchImpl;
  routePullRequestDetail(fake);
  routeChecks();
  fake.on("GET", "/repos/acme/repo/actions/jobs/11", {
    id: 11,
    name: "unit (linux)",
    workflow_name: "CI",
    status: "completed",
    html_url: "https://github.com/acme/repo/actions/runs/50/job/11",
    steps: [{ name: "Run tests", conclusion: "failure" }],
  });
  fake.on("GET", "/repos/acme/repo/check-runs/11/annotations", []);
  fake.on(
    "GET",
    "/repos/acme/repo/actions/jobs/11/logs",
    () => new Response(`##[group]Run bun test\n${LOG_TEXT}\n##[error]exit 1\nPost job cleanup.`),
  );

  started = [];
  commands = createCommandRegistry();
  commands.set("start_environment_background", async (args) => {
    started.push(String(args.environmentId));
  });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetGitHubPullRequestCache();
  await rm(dataDir, { recursive: true, force: true });
});

async function fix(args: Record<string, unknown> = {}): Promise<GitHubCheckFixResult> {
  return (await commands.get("fix_github_pull_request_checks")!(
    { ...REF, ...args },
    context,
  )) as GitHubCheckFixResult;
}

const environments = () => storage.getEnvironmentsByProject(projectId);

async function addEnvironment(name: string, updates: Record<string, unknown>) {
  const created = (await commands.get("create_environment")!(
    { projectId, name, environmentType: "containerized" },
    context,
  )) as { id: string };
  await storage.updateEnvironment(created.id, updates);
  return created.id;
}

describe("fix_github_pull_request_checks", () => {
  test("starts one environment at the latest commit, linked to the pull request", async () => {
    const result = await fix();
    expect(result).toMatchObject({
      outcome: "started",
      headSha: HEAD_SHA,
      projectId,
      otherEnvironments: [],
    });
    const [environment, ...rest] = await environments();
    expect(rest).toEqual([]);
    expect(result.environment).toEqual({ id: environment!.id, name: environment!.name });
    expect(started).toEqual([environment!.id]);
    expect(environment).toMatchObject({
      name: "fix-checks-pr-7",
      delegationBaseBranch: "feature/widgets",
      delegationBaseCommit: HEAD_SHA,
      prUrl: "https://github.com/acme/repo/pull/7",
      prState: "open",
      prBaseBranch: "main",
      pendingAgentLaunch: true,
      initialConversationMode: "build",
    });
    expect(environment!.initialAgentModel).toBeUndefined();
  });

  test("the first message has the failures and how to push", async () => {
    await fix();
    const prompt = (await environments())[0]!.initialPrompt!;
    for (const expected of [
      "pull request #7 in acme/repo: https://github.com/acme/repo/pull/7",
      HEAD_SHA,
      "unit (linux)",
      "Failed steps: Run tests",
      LOG_TEXT,
      "Deployment failed",
      "https://vercel.example/d/1",
      "git fetch origin 'feature/widgets'",
      "git push origin 'HEAD:refs/heads/feature/widgets'",
      "Never force-push",
      "Do not weaken, skip, disable or delete",
      "intermittent",
    ]) {
      expect(prompt).toContain(expected);
    }
    expect(prompt).not.toContain("Post job cleanup");
    // Everything from CI or the author sits inside the untrusted block.
    const block = prompt.indexOf("<<<UNTRUSTED CHECK OUTPUT");
    for (const text of ["Add widgets", LOG_TEXT, "Deployment failed", "unit (linux)"]) {
      expect(prompt.indexOf(text)).toBeGreaterThan(block);
    }
  });

  test("linking never makes the pull request's branch one Orkestrator may delete", async () => {
    await fix();
    const [environment] = await environments();
    expect(environment!.branch).not.toBe("feature/widgets");
    expect(hasEnvironmentBranchOwnership(REF, "feature/widgets", [environment!])).toBe(false);
  });

  test("a repeated or simultaneous click never starts a second environment", async () => {
    const [first, second] = await Promise.all([fix(), fix()]);
    expect(second.environment).toEqual(first.environment);
    const again = await fix();
    expect(again).toMatchObject({ outcome: "existing", environment: first.environment });
    expect(await environments()).toHaveLength(1);
  });

  test("finishes a launch the backend stopped before starting", async () => {
    commands.set("start_environment_background", async () => {
      throw new Error("backend stopped");
    });
    await expect(fix()).rejects.toThrow("backend stopped");
    commands.set("start_environment_background", async (args) => {
      started.push(String(args.environmentId));
    });
    const result = await fix();
    expect(result.outcome).toBe("existing");
    expect(started).toEqual([result.environment!.id]);
  });

  test("an environment being deleted does not hold the commit", async () => {
    const first = await fix();
    await storage.updateEnvironment(first.environment!.id, { lifecycleOperation: "deleting" });
    const second = await fix();
    expect(second.outcome).toBe("started");
    expect(second.environment!.id).not.toBe(first.environment!.id);
    expect(await fix()).toMatchObject({ outcome: "existing", environment: second.environment });
  });

  test("a new commit gets its own environment, and names the earlier one", async () => {
    const first = await fix();
    fake.on("GET", "/repos/acme/repo/pulls/7", apiPull({ head: head(NEW_SHA) }));
    routeChecks(NEW_SHA);
    const second = await fix();
    expect(second).toMatchObject({ outcome: "started", headSha: NEW_SHA });
    expect(second.otherEnvironments).toEqual([first.environment!]);
  });

  test("reads the failures again when the branch moves before the launch", async () => {
    let reads = 0;
    fake.on("GET", "/repos/acme/repo/pulls/7", () =>
      json(apiPull({ head: head(reads++ === 0 ? HEAD_SHA : NEW_SHA) })),
    );
    routeChecks(NEW_SHA);
    expect(await fix()).toMatchObject({ outcome: "started", headSha: NEW_SHA });
    const [environment, ...rest] = await environments();
    expect(rest).toEqual([]);
    expect(environment!.delegationBaseCommit).toBe(NEW_SHA);
    expect(environment!.initialPrompt).toContain(NEW_SHA);
    expect(environment!.initialPrompt).not.toContain(HEAD_SHA);
  });

  test("starts nothing when the new commit no longer fails", async () => {
    let reads = 0;
    fake.on("GET", "/repos/acme/repo/pulls/7", () =>
      json(apiPull({ head: head(reads++ === 0 ? HEAD_SHA : NEW_SHA) })),
    );
    routeChecks(NEW_SHA, "success");
    expect((await fix()).outcome).toBe("not-failing");
    expect(await environments()).toEqual([]);
  });

  test("tells the user and the agent about other environments on the branch", async () => {
    const byBranch = await addEnvironment("author-work", { branch: "feature/widgets" });
    const byLink = await addEnvironment("review-work", {
      prUrl: "https://github.com/Acme/Repo/pull/7",
    });
    await addEnvironment("unrelated", {});
    const result = await fix();
    expect(result.otherEnvironments.map(({ id }) => id).sort()).toEqual([byBranch, byLink].sort());
    const created = await storage.getEnvironment(result.environment!.id);
    expect(created!.initialPrompt).toContain('"author-work"');
    expect(created!.initialPrompt).toContain("need to pull your fix");
  });

  test("an unreadable log still starts, and the message says which one", async () => {
    fake.on("GET", "/repos/acme/repo/actions/jobs/11/logs", () =>
      json({ message: "Gone" }, { status: 410 }),
    );
    expect((await fix()).outcome).toBe("started");
    const prompt = (await environments())[0]!.initialPrompt!;
    expect(prompt).toContain("1 of the failed logs could not be read");
    expect(prompt).toContain("Log unavailable: The log has expired");
    expect(prompt).toContain("Link: https://github.com/acme/repo/actions/runs/50/job/11");
  });

  test.each([
    ["a fork", { head: head(HEAD_SHA, "someone/repo") }, "fork"],
    ["a closed pull request", { state: "closed" }, "not open"],
  ])("refuses %s before creating anything", async (_label, overrides, message) => {
    fake.on("GET", "/repos/acme/repo/pulls/7", apiPull(overrides));
    await expect(fix()).rejects.toThrow(message);
    expect(await environments()).toEqual([]);
  });

  test("refuses a repository no project tracks", async () => {
    await storage.removeProject(projectId);
    await expect(fix()).rejects.toThrow("isn't a project in Orkestrator");
  });

  test("a local environment starts from the commit fetched into the checkout", async () => {
    const git = (cwd: string, ...args: string[]) =>
      runCommand("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
        cwd,
      });
    const origin = path.join(dataDir, "origin");
    const checkout = path.join(dataDir, "checkout");
    await git(dataDir, "init", "-q", "-b", "main", origin);
    await git(origin, "commit", "-q", "--allow-empty", "-m", "base");
    await git(dataDir, "clone", "-q", origin, checkout);
    // Pushed after the checkout was last fetched.
    await git(origin, "checkout", "-q", "-b", "feature/widgets");
    await git(origin, "commit", "-q", "--allow-empty", "-m", "feature");
    const sha = (await git(origin, "rev-parse", "HEAD")).stdout.trim();
    await storage.updateProject(projectId, { localPath: checkout });
    fake.on("GET", "/repos/acme/repo/pulls/7", apiPull({ head: head(sha) }));
    routeChecks(sha);

    expect((await fix()).outcome).toBe("started");
    expect((await environments())[0]).toMatchObject({
      environmentType: "local",
      worktreeBaseBranch: "feature/widgets",
      worktreeBaseCommit: sha,
    });
    expect((await git(checkout, "cat-file", "-t", sha)).stdout.trim()).toBe("commit");
  });
});
