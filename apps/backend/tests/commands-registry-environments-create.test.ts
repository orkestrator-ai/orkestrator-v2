import { describe, expect, spyOn, test } from "bun:test";

import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  baselineTargetBranch,
  findIntegratedBaseline,
  localBaselineGit,
} from "../src/core/diff-baseline";
import * as remoteGit from "../src/core/git/noninteractive-env";
import { ProjectGitService } from "../src/core/project-git-service";
import { createCommandFixtures } from "./command-fixtures";

function renameEntries(logs: LogCapture) {
  return logs
    .records()
    .filter((record) => record.event.startsWith("rename."))
    .map((record) => [record.event, record.fields]);
}

const {
  ASYNC_TEST_BUDGET_MS,
  getLocalProjectForCreate,
  codexSlugScript,
  commandTesting,
  configuredGitPushBehaviour,
  configuredGitUpstream,
  createCommandRegistry,
  environmentBranchBase,
  createContext,
  createEnvironment,
  createGitRepoOnBranch,
  createGitWorktreeWithOrigin,
  createTempDir,
  currentGitBranch,
  fs,
  gitOutput,
  isolateCodexBinaryLookup,
  path,
  runGit,
  toClientEnvironment,
  waitForCondition,
  withFailingGitSubcommand,
  withFakeCodex,
  withFakeDocker,
  withFixedDate,
  withGitArgumentStub,
} = await createCommandFixtures();

import type { CommandContext, Environment } from "./command-fixtures";

function shimTest(name: string, run: () => Promise<void>): void {
  test(name, run, ASYNC_TEST_BUDGET_MS);
}

function workerAccount(createdAt: Environment["createdAt"]) {
  const account = { id: "work", platform: "codex", label: "Work", createdAt } as const;
  return { version: 1 as const, accounts: [account], active: { codex: account.id } };
}

describe("Electron backend command registry", () => {
  shimTest(
    "a ready Create pin survives persistence and an advance of the default branch",
    async () => {
      const checkout = await createGitRepoOnBranch("main");
      const commit = await gitOutput(checkout, ["rev-parse", "HEAD"]);
      const { context } = createContext([], {
        project: { ...(await getLocalProjectForCreate()), gitUrl: checkout, localPath: checkout },
      });
      const commands = createCommandRegistry();
      const created = (await commands.get("create_environment")!(
        {
          projectId: "project-1",
          name: "Pinned before Create",
          environmentType: "local",
          promptLaunch: { interactionMode: "interactive", pendingAgentLaunch: false },
          worktreeBaseBranch: "main",
          worktreeBaseCommit: commit,
        },
        context,
      )) as Environment;
      expect(await context.storage.getEnvironment(created.id)).toMatchObject({
        worktreeBaseCommit: commit,
        interactionMode: "interactive",
        pendingAgentLaunch: false,
      });
      await runGit(checkout, ["commit", "--allow-empty", "-m", "Advance main"]);
      await commands.get("start_environment")!({ environmentId: created.id }, context);

      const running = (await context.storage.getEnvironment(created.id))!;
      expect(running).toMatchObject({
        status: "running",
        createdFromCommit: commit,
        worktreeBaseBranch: "main",
      });
      expect(running.delegationBaseCommit).toBeUndefined();
      expect(await gitOutput(running.worktreePath!, ["rev-parse", "HEAD"])).toBe(commit);
    },
  );

  shimTest(
    "fast Create shares the dialog fetch, persists its SHA and keeps the PR comparison branch",
    async () => {
      const checkout = await createGitRepoOnBranch("main");
      const remote = await createTempDir("ork-worktree-launch-origin-");
      await runGit(remote, ["init", "--bare", "-b", "main"]);
      await runGit(checkout, ["remote", "add", "origin", remote]);
      await runGit(checkout, ["push", "origin", "main"]);
      const commit = await gitOutput(checkout, ["rev-parse", "HEAD"]);
      const repositoryConfig = { defaultBranch: "main", prBaseBranch: "release" };
      const { context } = createContext([], {
        project: { ...(await getLocalProjectForCreate()), gitUrl: remote, localPath: checkout },
        repositoryConfig,
      });
      const projectGit = new ProjectGitService(context.storage);
      context.projectGit = projectGit;
      const commands = createCommandRegistry();
      const logs = captureLogs();
      const persistenceDelayMs = 80;
      const add = context.storage.addEnvironment.bind(context.storage);
      context.storage.addEnvironment = async (env) => {
        await Bun.sleep(persistenceDelayMs);
        return add(env);
      };
      const realRun = remoteGit.runRemoteGit;
      const fetchStarted = Promise.withResolvers<void>();
      const releaseFetch = Promise.withResolvers<void>();
      const startRead = Promise.withResolvers<void>();
      const run = spyOn(remoteGit, "runRemoteGit").mockImplementation(
        async (subcommand, args, options) => {
          if (subcommand === "fetch") {
            fetchStarted.resolve();
            await releaseFetch.promise;
          }
          return realRun(subcommand, args, options);
        },
      );
      const readTip = projectGit.baseBranchTip.bind(projectGit);
      const read = spyOn(projectGit, "baseBranchTip")
        .mockImplementationOnce(readTip)
        .mockImplementationOnce((...args) => {
          startRead.resolve();
          return readTip(...args);
        });
      let start: Promise<unknown> | undefined;
      const refresh = projectGit.baseBranchTip("project-1", "main");
      try {
        await fetchStarted.promise;
        const created = (await commands.get("create_environment")?.(
          {
            projectId: "project-1",
            name: "Pinned",
            environmentType: "local",
            worktreeBaseBranch: null,
          },
          context,
        )) as Environment;
        expect(created.worktreeBaseBranch).toBe("main");
        expect(created.worktreeBaseCommit).toBeUndefined();
        const persisted = logs
          .records()
          .find((record) => record.event === "create.persisted")?.fields;
        expect(persisted).toEqual({
          environmentId: created.id,
          environmentType: "local",
          prepareMs: expect.any(Number),
          branchMs: expect.any(Number),
          configMs: expect.any(Number),
          persistMs: expect.any(Number),
          durationMs: expect.any(Number),
        });
        expect(Number(persisted?.persistMs)).toBeGreaterThanOrEqual(persistenceDelayMs - 5);
        expect(run.mock.calls.filter(([command]) => command === "ls-remote")).toHaveLength(0);
        // A live remote collision still matters, even after the create reply.
        await runGit(checkout, ["push", remote, `HEAD:refs/heads/${created.branch}`]);
        start = Promise.resolve(
          commands.get("start_environment")!({ environmentId: created.id }, context),
        );
        await startRead.promise;
        expect((await context.storage.getEnvironment(created.id))?.status).toBe("creating");
        releaseFetch.resolve();
        await refresh;
        await start;

        const running = (await context.storage.getEnvironment(created.id))!;
        expect(running).toMatchObject({
          status: "running",
          branch: `${created.branch}-1`,
          createdFromCommit: commit,
          worktreeBaseCommit: commit,
        });
        expect(running.delegationBaseBranch).toBeUndefined();
        expect(await gitOutput(running.worktreePath!, ["rev-parse", "HEAD"])).toBe(commit);
        expect(run.mock.calls.filter(([subcommand]) => subcommand === "fetch")).toHaveLength(1);
        expect(run.mock.calls.filter(([command]) => command === "ls-remote")).toHaveLength(1);
        const timing = logs.records().find((record) => record.event === "worktree.created")?.fields;
        expect(timing?.startPoint).toBe("pinned-commit");
        expect(
          Number(timing?.creationToWorktreeReadyMs) - Number(timing?.durationMs),
        ).toBeGreaterThanOrEqual(persistenceDelayMs - 5);

        await runGit(checkout, ["switch", "-c", "release"]);
        await runGit(checkout, ["commit", "--allow-empty", "-m", "Release update"]);
        const release = await gitOutput(checkout, ["rev-parse", "HEAD"]);
        await runGit(running.worktreePath!, ["merge", "--ff-only", "release"]);
        const target = baselineTargetBranch(running, repositoryConfig);
        expect(target).toBe("release");
        expect(
          await findIntegratedBaseline(localBaselineGit(running.worktreePath!), commit, target!),
        ).toEqual({ createdFromCommit: commit, commit: release });
      } finally {
        releaseFetch.resolve();
        await Promise.allSettled([refresh, start]);
        read.mockRestore();
        run.mockRestore();
        logs.restore();
      }
    },
  );

  // The `security` stub only takes effect on darwin, where `getHostClaudeCredentials`
  // consults the Keychain; elsewhere resolution starts at the on-disk credential.
  // Seeding both with the same payload keeps these tests asserting the same thing
  // on every platform instead of silently depending on the developer's OS.

  test("rejects local environment creation before persistence when the project has no checkout", async () => {
    const { context } = createContext([]);
    const commands = createCommandRegistry();

    await expect(
      commands.get("create_environment")?.(
        {
          projectId: "project-1",
          name: "Cannot start locally",
          environmentType: "local",
        },
        context,
      ),
    ).rejects.toThrow("Project has no local path - cannot create a local worktree");
    await expect(context.storage.getEnvironmentsByProject("project-1")).resolves.toEqual([]);
  });

  test("creates unnamed environments with a default timestamp while storing the initial prompt", async () => {
    const { context } = createContext([], { project: await getLocalProjectForCreate() });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CODEX_LOG"
exit 42
`,
      async (logPath) => {
        const result = await withFixedDate(
          "2026-04-15T12:34:56.789Z",
          async () =>
            commands.get("create_environment")?.(
              {
                projectId: "project-1",
                initialPrompt: "Please review the OAuth callback flow",
                environmentType: "local",
              },
              context,
            ) as Promise<Environment>,
        );

        expect(result.name).toBe("20260415-123456");
        expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
        expect(result.initialPrompt).toBe("Please review the OAuth callback flow");
        expect(result.createdAt).toBe("2026-04-15T12:34:56.789Z");
        expect(result.lastActivityAt).toBe(result.createdAt);
        await expect(fs.readFile(logPath, "utf8")).rejects.toThrow();
      },
    );
  });

  test("creates unnamed environments from a naming prompt without running codex during create", async () => {
    const { context } = createContext([]);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CODEX_LOG"
exit 42
`,
      async (logPath) => {
        const result = await withFixedDate(
          "2026-04-15T12:34:56.789Z",
          async () =>
            commands.get("create_environment")?.(
              {
                projectId: "project-1",
                namingPrompt: "Build task\n\nShip the feature\n\nAll checks green",
                environmentType: "containerized",
              },
              context,
            ) as Promise<Environment>,
        );

        expect(result.name).toBe("20260415-123456");
        expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
        expect(result.initialPrompt).toBeUndefined();
        expect(result.pendingRenamePrompt).toBeUndefined();
        expect((await context.storage.getEnvironment(result.id))?.pendingRenamePrompt).toBe(
          "Build task\n\nShip the feature\n\nAll checks green",
        );
        await expect(fs.readFile(logPath, "utf8")).rejects.toThrow();
      },
    );
  });

  test("does not persist a naming prompt when an explicit environment name is provided", async () => {
    const { context } = createContext([], { project: await getLocalProjectForCreate() });
    const commands = createCommandRegistry();

    const result = (await commands.get("create_environment")?.(
      {
        projectId: "project-1",
        name: "Manual Name",
        namingPrompt: "This should not replace the manual name",
        environmentType: "local",
      },
      context,
    )) as Environment;

    expect(result.name).toBe("manual-name");
    expect(result.pendingRenamePrompt).toBeUndefined();
  });

  test("persists the originating build pipeline on a created environment", async () => {
    const { context } = createContext([], { project: await getLocalProjectForCreate() });
    const commands = createCommandRegistry();

    const result = (await commands.get("create_environment")?.(
      {
        projectId: "project-1",
        name: "GitHub issue build",
        environmentType: "local",
        buildPipelineId: "pipeline-github-42",
      },
      context,
    )) as Environment;

    expect(result.buildPipelineId).toBe("pipeline-github-42");
    expect((await context.storage.getEnvironment(result.id))?.buildPipelineId).toBe(
      "pipeline-github-42",
    );
  });

  test("clears a pending prompt when the user manually renames the environment", async () => {
    const environment = createEnvironment({
      environmentType: "containerized",
      worktreePath: undefined,
      status: "stopped",
      pendingRenamePrompt: "Generate a name after startup",
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();

    await commands.get("rename_environment")?.(
      { environmentId: environment.id, name: "Manual Choice" },
      context,
    );

    expect(environment.name).toBe("manual-choice");
    expect(environment.branch).toBe("manual-choice-envlocal-r1");
    expect(environment.pendingRenamePrompt).toBeUndefined();
  });

  test("manual rename keeps the live local branch aligned for PR detection", async () => {
    const worktreePath = await createGitRepoOnBranch("old-branch");
    const environment = createEnvironment({
      environmentType: "local",
      worktreePath,
      name: "old-name",
      branch: "old-branch",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const { context, emitted } = createContext(environment);
    const commands = createCommandRegistry();

    await expect(
      commands.get("rename_environment")?.(
        { environmentId: environment.id, name: "Manual Choice" },
        context,
      ),
    ).resolves.toMatchObject({ name: "manual-choice", branch: "manual-choice-envlocal-r1" });

    expect(await currentGitBranch(worktreePath)).toBe("manual-choice-envlocal-r1");
    expect(environment.prUrl).toBeNull();
    expect(environment.prState).toBeNull();
    expect(environment.hasMergeConflicts).toBeNull();
    expect(emitted).toContainEqual({
      event: "environment-renamed",
      payload: {
        environment_id: environment.id,
        new_name: "manual-choice",
        new_branch: "manual-choice-envlocal-r1",
      },
    });
  });

  test(
    "completes a persisted prompt rename in the backend after startup",
    async () => {
      const worktreePath = await createGitRepoOnBranch("timestamp-name");
      const environment = createEnvironment({
        id: "env-pending-rename",
        name: "timestamp-name",
        branch: "timestamp-name",
        environmentType: "local",
        worktreePath,
        status: "stopped",
        setupScriptsComplete: true,
        pendingRenamePrompt: "Please review the OAuth callback flow",
      });
      const { context, emitted } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await expect(
          commands.get("start_environment")?.({ environmentId: environment.id }, context),
        ).resolves.toEqual(
          expect.objectContaining({
            setupStarted: false,
            environment: expect.objectContaining({
              id: environment.id,
              status: "running",
            }),
          }),
        );

        // The caller does not issue a separate rename command. The backend-owned
        // task survives a renderer reload and emits the normal rehydration event.
        await waitForCondition(
          () => emitted.some(({ event }) => event === "environment-renamed"),
          "pending environment rename",
        );

        expect(environment.name).toBe("review-oauth-flow");
        expect(environment.branch).toBe("review-oauth-flow-envpendingre-r1");
        expect(environment.pendingRenamePrompt).toBeUndefined();
        expect(await currentGitBranch(worktreePath)).toBe("review-oauth-flow-envpendingre-r1");
      });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "reconciles a persisted rename without an environment-list hydration",
    async () => {
      const worktreePath = await createGitRepoOnBranch("timestamp-name");
      const environment = createEnvironment({
        id: "env-pending-rename-rehydrate",
        name: "timestamp-name",
        branch: "timestamp-name",
        environmentType: "local",
        worktreePath,
        status: "running",
        setupScriptsComplete: true,
        pendingRenamePrompt: "Reconcile the background session state",
      });
      const { context, emitted } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Reconcile Session State"), async () => {
        // The pass reports renames pending when it started; the backend's
        // rename job uses it to choose its 2 s or 30 s safety cadence.
        await expect(
          commands.get("reconcile_pending_environment_renames")?.({}, context),
        ).resolves.toEqual({ pending: 1 });

        await waitForCondition(
          () => emitted.some(({ event }) => event === "environment-renamed"),
          "backend-reconciled pending environment rename",
        );
      });

      expect(environment.name).toBe("reconcile-session-state");
      expect(environment.pendingRenamePrompt).toBeUndefined();
      expect(await currentGitBranch(worktreePath)).toBe("reconcile-session-state-envpendingre-r1");
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "does not re-enter the lifecycle queue when setup dispatch prepares naming",
    async () => {
      const worktreePath = await createGitRepoOnBranch("20260415-123456");
      const environment = createEnvironment({
        id: "env-reentrant-first-prompt",
        name: "20260415-123456",
        branch: "20260415-123456",
        environmentType: "local",
        worktreePath,
        status: "stopped",
        setupScriptsComplete: false,
        createdFromCommit: "base-commit",
        pendingAgentLaunch: true,
      });
      const { context, emitted } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();
      context.nativeAgents = {
        reconcileInitialLaunch: async () => {
          await commands.get("prepare_environment_first_prompt")?.(
            {
              environmentId: environment.id,
              prompt: "Review the lifecycle queue",
            },
            context,
          );
        },
      } as unknown as CommandContext["nativeAgents"];

      await withFakeCodex(codexSlugScript("Review Lifecycle Queue"), async () => {
        await expect(
          commands.get("start_environment")?.({ environmentId: environment.id }, context),
        ).resolves.toEqual(
          expect.objectContaining({
            environment: expect.objectContaining({ status: "running" }),
          }),
        );
        await waitForCondition(
          () => emitted.some(({ event }) => event === "environment-renamed"),
          "lifecycle-queued first-prompt rename",
        );
      });

      expect(environment.name).toBe("review-lifecycle-queue");
      expect(environment.pendingRenamePrompt).toBeUndefined();
    },
    ASYNC_TEST_BUDGET_MS,
  );

  shimTest("a container's first prompt uses the worker's active Codex account", async () => {
    const dataDir = await createTempDir("ork-worker-naming-");
    const environment = createEnvironment({
      environmentType: "containerized",
      containerId: "worker-container",
      worktreePath: undefined,
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
    });
    const { context, emitted } = createContext(environment, { dataDir });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();
    const account = workerAccount(environment.createdAt);
    const accounts = spyOn(context.storage.agentAccounts, "loadAgentAccounts").mockResolvedValue(
      account,
    );
    const accountHome = path.join(dataDir, "agent-accounts", "codex", account.active.codex);
    const previous = new Map(
      ["CODEX_HOME", "OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"].map(
        (key) => [key, process.env[key]] as const,
      ),
    );
    process.env.CODEX_HOME = path.join(dataDir, "signed-out-host");
    process.env.OPENAI_API_KEY = "fixture-host-key";
    process.env.GH_TOKEN = "fixture-gh";
    process.env.GITHUB_TOKEN = "fixture-github";
    try {
      await withFakeDocker("#!/bin/sh\nexit 0\n", async () => {
        await withFakeCodex(
          `#!/bin/sh
printf '%s' "$CODEX_HOME" > "$FAKE_CODEX_LOG.home"
[ -z "\${OPENAI_API_KEY+x}\${GH_TOKEN+x}\${GITHUB_TOKEN+x}" ] || exit 1
${codexSlugScript("Worker Naming")}`,
          async (logPath) => {
            await commands.get("prepare_environment_first_prompt")!(
              { environmentId: environment.id, prompt: "Fix worker naming" },
              context,
            );
            await commands.get("reconcile_pending_environment_renames")!({}, context);
            expect(await fs.readFile(`${logPath}.home`, "utf8")).toBe(accountHome);
          },
        );
      });
      expect(environment.name).toBe("worker-naming");
      expect(environment.branch).toBe("worker-naming-envlocal-r1");
      expect(environment.pendingRenamePrompt).toBeUndefined();
      expect(emitted).toContainEqual({
        event: "environment-renamed",
        payload: {
          environment_id: environment.id,
          new_name: environment.name,
          new_branch: environment.branch,
        },
      });
    } finally {
      accounts.mockRestore();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("coalesces concurrent first-prompt preparation into one rename", async () => {
    const environment = createEnvironment({
      id: "env-concurrent-first-prompt",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
      worktreePath: undefined,
    });
    const { context, emitted } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf 'invoke\n' >> "$FAKE_CODEX_LOG"
out=""
previous=""
for argument in "$@"; do
  if [ "$previous" = "--output-last-message" ]; then out="$argument"; fi
  previous="$argument"
done
printf '%s\n' '{"slug":"Concurrent Prompt"}' > "$out"
`,
      async (logPath) => {
        await Promise.all([
          commands.get("prepare_environment_first_prompt")?.(
            { environmentId: environment.id, prompt: "The first prompt" },
            context,
          ),
          commands.get("prepare_environment_first_prompt")?.(
            { environmentId: environment.id, prompt: "The first prompt" },
            context,
          ),
        ]);
        await waitForCondition(
          () => emitted.some(({ event }) => event === "environment-renamed"),
          "coalesced environment rename",
        );
        const invocations = (await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean);
        expect(invocations).toHaveLength(1);
      },
    );
  });

  test("preserves a manual rename interleaved with first-prompt preparation", async () => {
    const environment = createEnvironment({
      id: "env-manual-rename-race",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    const updateEnvironment = context.storage.updateEnvironment.bind(context.storage);
    let interleaveManualRename = true;
    context.storage.updateEnvironment = (async (environmentId, update) => {
      const updated = await updateEnvironment(environmentId, update);
      if (interleaveManualRename && update.pendingRenamePrompt !== undefined) {
        interleaveManualRename = false;
        Object.assign(environment, {
          name: "manual-choice",
          branch: "manual-choice",
          pendingRenamePrompt: undefined,
        });
      }
      return updated;
    }) as typeof context.storage.updateEnvironment;

    await expect(
      commands.get("prepare_environment_first_prompt")?.(
        { environmentId: environment.id, prompt: "Do not overwrite the manual choice" },
        context,
      ),
    ).resolves.toBeUndefined();

    expect(environment.name).toBe("manual-choice");
    expect(environment.branch).toBe("manual-choice");
    expect(environment.pendingRenamePrompt).toBeUndefined();
    expect(context.environmentLifecycleTasks.pendingCount()).toBe(0);
  });

  for (const failure of ["account lookup", "account home preparation"]) {
    shimTest(`keeps the pending rename private and retryable after failed ${failure}`, async () => {
      const dataDir = await createTempDir("ork-naming-failure-");
      const prompt = "Private naming intent";
      const environment = createEnvironment({
        name: "20260415-123456",
        branch: "20260415-123456",
        status: "running",
        worktreePath: undefined,
        pendingRenamePrompt: prompt,
      });
      const { context, updates } = createContext(environment, { dataDir });
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();
      const account = workerAccount(environment.createdAt);
      const home = path.join(dataDir, "agent-accounts", "codex", account.active.codex);
      if (failure === "account home preparation") {
        // A regular file in place of the directory makes mkdir fail even as root.
        await fs.mkdir(path.dirname(home), { recursive: true });
        await fs.writeFile(home, "");
      }
      const accounts = spyOn(context.storage.agentAccounts, "loadAgentAccounts");
      const logs = captureLogs();
      try {
        if (failure === "account lookup") accounts.mockRejectedValue(new Error(prompt));
        else accounts.mockResolvedValue(account);
        await withFakeCodex(codexSlugScript("Unexpected Fallback"), async (logPath) => {
          await commands.get("reconcile_pending_environment_renames")!({}, context);
          expect(environment.pendingRenamePrompt).toBe(prompt);
          const entries = renameEntries(logs);
          expect(entries).toEqual([
            [
              "rename.failed",
              expect.objectContaining({
                environmentId: environment.id,
                error: "CodexNamingError",
                reason: "codex-naming-failed",
              }),
            ],
          ]);
          expect(JSON.stringify(entries)).not.toContain(prompt);
          expect(JSON.stringify(entries)).not.toContain(home);
          await expect(
            commands.get("rename_environment_from_prompt")!(
              { environmentId: environment.id, prompt },
              context,
            ),
          ).rejects.toThrow(failure === "account lookup" ? prompt : /EEXIST/);
          expect(updates).toHaveLength(0);
          await expect(fs.stat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
        });
      } finally {
        logs.restore();
        accounts.mockRestore();
      }
    });
  }

  test("a retry uses the newly active account and resets backoff on success", async () => {
    const dataDir = await createTempDir("ork-naming-retry-");
    const environment = createEnvironment({
      id: "env-rename-backoff",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
      worktreePath: undefined,
      pendingRenamePrompt: "Retry this prompt",
    });
    const { context } = createContext(environment, { dataDir });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();
    const account = workerAccount(environment.createdAt);
    const accounts = spyOn(context.storage.agentAccounts, "loadAgentAccounts");
    const previousHome = process.env.CODEX_HOME;
    const hostHome = path.join(dataDir, "signed-out-host");
    const accountHome = path.join(dataDir, "agent-accounts", "codex", account.active.codex);
    process.env.CODEX_HOME = hostHome;
    const logs = captureLogs();
    const now = spyOn(Date, "now").mockReturnValue(100_000);

    try {
      await withFakeCodex(
        `#!/bin/sh
printf '%s\\n' "$CODEX_HOME" >> "$FAKE_CODEX_LOG.homes"
if [ ! -f "$FAKE_CODEX_LOG" ]; then
  : > "$FAKE_CODEX_LOG"
  printf 'codex auth required\n' >&2
  exit 1
fi
${codexSlugScript("Retry Recovered")}`,
        async (logPath) => {
          const homes = () => fs.readFile(`${logPath}.homes`, "utf8");
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect(renameEntries(logs)).toHaveLength(1);
          expect(await homes()).toBe(`${hostHome}\n`);
          expect(environment.pendingRenamePrompt).toBe("Retry this prompt");
          accounts.mockResolvedValue(account);

          now.mockReturnValue(129_999);
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect(await homes()).toBe(`${hostHome}\n`);

          now.mockReturnValue(130_000);
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect(environment.name).toBe("retry-recovered");
          expect(await homes()).toBe(`${hostHome}\n${accountHome}\n`);
          expect(environment.pendingRenamePrompt).toBeUndefined();
          // One content-free failure line, then one count when the retry succeeds.
          expect(renameEntries(logs)).toEqual([
            ["rename.failed", expect.objectContaining({ environmentId: environment.id })],
            ["rename.recovered", { environmentId: environment.id, failures: 1 }],
          ]);

          Object.assign(environment, {
            name: "20260415-123456",
            branch: "20260415-123456",
            pendingRenamePrompt: "A later durable intent",
          });
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect(await homes()).toBe(`${hostHome}\n${accountHome}\n${accountHome}\n`);
          expect(environment.pendingRenamePrompt).toBeUndefined();
        },
      );
    } finally {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      accounts.mockRestore();
      now.mockRestore();
      logs.restore();
    }
  });

  test("backs off a signed-out Codex from 30 seconds to a 30-minute cap and keeps the intent", async () => {
    const environment = createEnvironment({
      id: "env-rename-signed-out",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
      worktreePath: undefined,
      pendingRenamePrompt: "Name this while signed out",
    });
    const { context } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();
    const logs = captureLogs();
    let clock = 1_000_000;
    const now = spyOn(Date, "now").mockImplementation(() => clock);

    try {
      // Fails the way a signed-out Codex does, on every call.
      await withFakeCodex(
        `#!/bin/sh
printf 'invoke\n' >> "$FAKE_CODEX_LOG"
printf '401 Unauthorized: Missing bearer or basic authentication in header\n' >&2
exit 1
`,
        async (logPath) => {
          const invocations = async () =>
            (await fs.readFile(logPath, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
          const reconcile = () =>
            commands.get("reconcile_pending_environment_renames")?.({}, context);

          await reconcile();
          expect(await invocations()).toBe(1);

          const waits = [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000];
          for (const [index, wait] of waits.entries()) {
            clock += wait - 1;
            await reconcile();
            expect(await invocations()).toBe(index + 1);
            clock += 1;
            await reconcile();
            expect(await invocations()).toBe(index + 2);
          }

          // Naming never gives up: the generated name and the intent stay, so
          // a later sign-in still produces a generated name.
          expect(environment.name).toBe("20260415-123456");
          expect(environment.pendingRenamePrompt).toBe("Name this while signed out");
          // One full line, then counts at the 2nd, 4th and 8th failure.
          expect(renameEntries(logs).map(([event]) => event)).toEqual([
            "rename.failed",
            "rename.still-failing",
            "rename.still-failing",
            "rename.still-failing",
          ]);
          expect(logs.lines.join("\n")).not.toContain("signed out");
        },
      );
    } finally {
      now.mockRestore();
      logs.restore();
    }
  });

  test("does not repeat name generation when an unreachable origin is ignored", async () => {
    const worktreePath = await createGitRepoOnBranch("timestamp-name");
    await runGit(worktreePath, ["remote", "add", "origin", "/definitely/missing/origin.git"]);
    const environment = createEnvironment({
      id: "env-offline-pending-rename",
      name: "20260415-123456",
      branch: "timestamp-name",
      status: "running",
      environmentType: "local",
      worktreePath,
      pendingRenamePrompt: "Name this while offline",
    });
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://example.invalid/acme/repo.git",
        localPath: worktreePath,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf 'invoke\n' >> "$FAKE_CODEX_LOG"
out=""
previous=""
for argument in "$@"; do
  if [ "$previous" = "--output-last-message" ]; then out="$argument"; fi
  previous="$argument"
done
printf '%s\n' '{"slug":"Offline Rename"}' > "$out"
`,
      async (logPath) => {
        await commands.get("reconcile_pending_environment_renames")?.({}, context);
        await commands.get("reconcile_pending_environment_renames")?.({}, context);

        expect(environment.name).toBe("offline-rename");
        expect(environment.pendingRenamePrompt).toBeUndefined();
        expect((await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
      },
    );
  });

  test("lets an explicit first prompt bypass backoff while preserving the retry failure count", async () => {
    const environment = createEnvironment({
      id: "env-explicit-rename-retry",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
      worktreePath: undefined,
      pendingRenamePrompt: "Retry this prompt",
    });
    const { context } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const now = spyOn(Date, "now").mockReturnValue(100_000);

    try {
      await withFakeCodex(
        `#!/bin/sh
printf 'invoke\n' >> "$FAKE_CODEX_LOG"
printf 'codex auth required\n' >&2
exit 1
`,
        async (logPath) => {
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect((await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
          now.mockReturnValue(110_000);
          await commands.get("prepare_environment_first_prompt")?.(
            { environmentId: environment.id, prompt: "Retry this prompt" },
            context,
          );
          await waitForCondition(
            () => warn.mock.calls.length === 2,
            "explicit first-prompt retry during backoff",
          );
          expect((await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(2);

          // The explicit retry failed for the same intent, so automatic retries
          // now wait 60 seconds from that failure instead of restarting at 30.
          for (const timestamp of [140_000, 169_999]) {
            now.mockReturnValue(timestamp);
            await commands.get("reconcile_pending_environment_renames")?.({}, context);
            expect((await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(
              2,
            );
          }

          now.mockReturnValue(170_000);
          await commands.get("reconcile_pending_environment_renames")?.({}, context);
          expect((await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(3);
        },
      );
    } finally {
      now.mockRestore();
      warn.mockRestore();
    }
  });

  test("keeps rename intent while stopped and reconciles it after the environment runs", async () => {
    const environment = createEnvironment({
      id: "env-stopped-rename-intent",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "stopped",
      worktreePath: undefined,
    });
    const { context, emitted } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Started Later"), async () => {
      await commands.get("prepare_environment_first_prompt")?.(
        { environmentId: environment.id, prompt: "Name this after startup" },
        context,
      );
      await waitForCondition(
        () => context.environmentLifecycleTasks.pendingCount() === 0,
        "stopped rename task to leave the lifecycle queue",
      );
      expect(environment.name).toBe("20260415-123456");
      expect(environment.pendingRenamePrompt).toBe("Name this after startup");

      environment.status = "running";
      await commands.get("reconcile_pending_environment_renames")?.({}, context);
      expect(emitted.some(({ event }) => event === "environment-renamed")).toBe(true);
    });

    expect(environment.name).toBe("started-later");
    expect(environment.pendingRenamePrompt).toBeUndefined();
  });

  test("does not throw when rename scheduling is refused during shutdown", async () => {
    const environment = createEnvironment({
      id: "env-rename-during-shutdown",
      name: "20260415-123456",
      branch: "20260415-123456",
      status: "running",
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    await context.environmentLifecycleTasks.beginShutdown();

    try {
      await expect(
        commands.get("prepare_environment_first_prompt")?.(
          { environmentId: environment.id, prompt: "Keep this intent durable" },
          context,
        ),
      ).resolves.toBeUndefined();
      await waitForCondition(
        () => warn.mock.calls.length === 1,
        "shutdown rename admission failure to be contained",
      );
      expect(environment.pendingRenamePrompt).toBe("Keep this intent durable");
    } finally {
      warn.mockRestore();
    }
  });

  test("does not run codex exec for initial-prompt-only environment naming", async () => {
    const { context } = createContext([], { project: await getLocalProjectForCreate() });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CODEX_LOG"
printf 'codex auth required\\n' >&2
exit 1
`,
      async (logPath) => {
        const result = await withFixedDate(
          "2026-04-15T12:34:56.789Z",
          async () =>
            commands.get("create_environment")?.(
              {
                projectId: "project-1",
                initialPrompt: "Please review the OAuth callback flow",
                environmentType: "local",
              },
              context,
            ) as Promise<Environment>,
        );

        expect(result.name).toBe("20260415-123456");
        expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
        expect(result.initialPrompt).toBe("Please review the OAuth callback flow");
        await expect(fs.readFile(logPath, "utf8")).rejects.toThrow();
      },
    );
  });

  test("falls back to the default timestamp name when an initial prompt cannot form a slug", async () => {
    const { context } = createContext([], { project: await getLocalProjectForCreate() });
    const commands = createCommandRegistry();

    const result = await withFixedDate(
      "2026-04-15T12:34:56.789Z",
      async () =>
        commands.get("create_environment")?.(
          {
            projectId: "project-1",
            initialPrompt: "🔥🔥🔥",
            environmentType: "local",
          },
          context,
        ) as Promise<Environment>,
    );

    expect(result.name).toBe("20260415-123456");
    expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
    expect(result.initialPrompt).toBe("🔥🔥🔥");
  });

  test("suffixes default timestamp names when another environment already uses the same timestamp", async () => {
    const existing = createEnvironment({
      id: "env-existing",
      name: "20260415-123456",
      branch: "20260415-123456",
    });
    const { context } = createContext(existing, { project: await getLocalProjectForCreate() });
    const commands = createCommandRegistry();

    const result = await withFixedDate(
      "2026-04-15T12:34:56.789Z",
      async () =>
        commands.get("create_environment")?.(
          {
            projectId: "project-1",
            environmentType: "local",
          },
          context,
        ) as Promise<Environment>,
    );

    expect(result.name).toBe("20260415-123456-1");
    expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
  });

  test("suffixes explicit environment names when the current project already uses the slug", async () => {
    const existing = createEnvironment({
      id: "env-existing",
      name: "custom-name",
      branch: "custom-name",
    });
    const { context } = createContext(existing, { project: await getLocalProjectForCreate() });
    const commands = createCommandRegistry();

    const result = (await commands.get("create_environment")?.(
      {
        projectId: "project-1",
        name: "Custom Name",
        environmentType: "local",
      },
      context,
    )) as Environment;

    expect(result.name).toBe("custom-name-1");
    expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
  });

  test("keeps an explicit display name friendly when only a Git branch uses its slug", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    await runGit(worktree, ["branch", "custom-name"]);
    const { context } = createContext([], {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();

    const result = (await commands.get("create_environment")?.(
      {
        projectId: "project-1",
        name: "Custom Name",
        environmentType: "local",
      },
      context,
    )) as Environment;

    expect(result.name).toBe("custom-name");
    expect(result.branch).toBe(environmentBranchBase(result.name, result.id));
  });

  test("suffixes a container branch when the live remote reserves its generated base", async () => {
    const { context } = createContext([], {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://example.invalid/acme/repo.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();
    let result: Environment | undefined;

    await withGitArgumentStub(
      `  *"ls-remote --heads "*)
    pattern=""
    for argument in "$@"; do pattern="$argument"; done
    ref="\${pattern%\\*}"
    printf '%040d\\t%s\\n' 0 "$ref"
    exit 0 ;;`,
      async () => {
        result = (await commands.get("create_environment")?.(
          {
            projectId: "project-1",
            name: "Container Remote Collision",
            environmentType: "containerized",
            promptLaunch: { interactionMode: "task", pendingAgentLaunch: true },
            initialAgentModel: "chosen-model",
            initialFastMode: false,
          },
          context,
        )) as Environment;
      },
    );

    expect(result).toBeDefined();
    expect(result!.branch).toBe(`${environmentBranchBase(result!.name, result!.id)}-1`);
    expect(await context.storage.getEnvironment(result!.id)).toMatchObject({
      interactionMode: "task",
      pendingAgentLaunch: true,
      initialAgentModel: "chosen-model",
      initialFastMode: false,
    });
  });

  test("builds distinct namespaces beyond a shared eight-character id prefix", () => {
    expect(environmentBranchBase("feature", "env-abcde-1111")).not.toBe(
      environmentBranchBase("feature", "env-abcde-2222"),
    );
    expect(environmentBranchBase("Feature", "A-B")).toBe("feature-ab");
    expect(() => environmentBranchBase("feature", "---")).toThrow("cannot form a branch namespace");
    expect(() => environmentBranchBase("feature", "valid", -1)).toThrow(
      "must be a non-negative integer",
    );
  });

  test("renames environments from prompts using codex exec output", async () => {
    const environment = createEnvironment({
      environmentType: "containerized",
      worktreePath: undefined,
      branch: "old-branch",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const { context, emitted } = createContext(environment);
    const appRoot = await createTempDir("ork-electron-codex-app-");
    context.appRoot = appRoot;
    context.resourceRoot = appRoot;
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CODEX_LOG"
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then
    out="$arg"
  fi
  prev="$arg"
done
[ -n "$out" ] || exit 2
printf '%s\\n' '{"slug":"Review OAuth Flow"}' > "$out"
`,
      async (logPath) => {
        await expect(
          commands.get("rename_environment_from_prompt")?.(
            { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
            context,
          ),
        ).resolves.toBeUndefined();

        expect(environment.name).toBe("review-oauth-flow");
        expect(environment.branch).toBe("review-oauth-flow-envlocal-r1");
        expect(environment.prUrl).toBeNull();
        expect(environment.prState).toBeNull();
        expect(environment.hasMergeConflicts).toBeNull();
        expect(emitted).toContainEqual({
          event: "environment-renamed",
          payload: {
            environment_id: environment.id,
            new_name: "review-oauth-flow",
            new_branch: "review-oauth-flow-envlocal-r1",
          },
        });

        const codexLog = await fs.readFile(logPath, "utf8");
        // The lean one-shot run (plans/network-bytes 1008): no web search,
        // no tools, the prompt on stdin.
        expect(codexLog).toContain('--model gpt-5.6-luna --config model_reasoning_effort="medium"');
        expect(codexLog).toContain('--config web_search="disabled"');
        expect(codexLog).toContain("--sandbox read-only");
        expect(codexLog).toContain("--disable shell_tool");
        expect(codexLog).toContain(
          "exec --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules",
        );
        expect(codexLog).toMatch(/--output-last-message \S+ -\n$/);
        expect(codexLog).not.toContain("claude");
      },
    );
  });

  test("suffixes prompt-renamed environments when another environment already uses the generated slug", async () => {
    const environment = createEnvironment({
      id: "env-new",
      name: "20260415-123456",
      branch: "20260415-123456",
      environmentType: "containerized",
      worktreePath: undefined,
      containerId: null,
      status: "stopped",
    });
    const existing = createEnvironment({
      id: "env-existing",
      name: "review-oauth-flow",
      branch: "review-oauth-flow",
      environmentType: "containerized",
      worktreePath: undefined,
      containerId: null,
      status: "stopped",
    });
    const { context, emitted } = createContext([environment, existing]);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await expect(
        commands.get("rename_environment_from_prompt")?.(
          { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
          context,
        ),
      ).resolves.toBeUndefined();

      expect(environment.name).toBe("review-oauth-flow-1");
      expect(environment.branch).toBe("review-oauth-flow-1-envnew-r1");
      expect(existing.name).toBe("review-oauth-flow");
      expect(existing.branch).toBe("review-oauth-flow");
      expect(emitted).toContainEqual({
        event: "environment-renamed",
        payload: {
          environment_id: environment.id,
          new_name: "review-oauth-flow-1",
          new_branch: "review-oauth-flow-1-envnew-r1",
        },
      });
    });
  });

  test("suffixes prompt-renamed local environments when the project already has the generated branch", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    await runGit(worktree, ["branch", "review-oauth-flow-envnew-r1"]);
    const environment = createEnvironment({
      id: "env-new",
      name: "20260415-123456",
      branch: "20260415-123456",
      environmentType: "local",
      worktreePath: undefined,
      containerId: null,
      status: "stopped",
    });
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await expect(
        commands.get("rename_environment_from_prompt")?.(
          { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
          context,
        ),
      ).resolves.toBeUndefined();

      expect(environment.name).toBe("review-oauth-flow");
      expect(environment.branch).toBe("review-oauth-flow-envnew-r1-1");
    });
  });

  test("suffixes a generated rename when only the live remote has the namespaced branch", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-remote-only",
      name: "20260415-123456",
      branch: "20260415-123456",
      environmentType: "local",
      worktreePath: undefined,
      status: "stopped",
    });
    const proposedBranch = environmentBranchBase("review-oauth-flow", environment.id, 1);
    await runGit(worktree, ["push", "origin", `main:refs/heads/${proposedBranch}`]);
    // Prove the collision is not visible through local or remote-tracking refs.
    await runGit(worktree, ["update-ref", "-d", `refs/remotes/origin/${proposedBranch}`]);
    expect(await gitOutput(worktree, ["branch", "-a", "--list", `*${proposedBranch}*`])).toBe("");

    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await commands.get("rename_environment_from_prompt")?.(
        { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
        context,
      );
    });

    expect(environment.name).toBe("review-oauth-flow");
    expect(environment.branch).toBe(`${proposedBranch}-1`);
  });

  test("treats a stale remote-tracking ref as reserved during generated rename", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-stale-ref",
      name: "20260415-123456",
      branch: "20260415-123456",
      environmentType: "local",
      worktreePath: undefined,
      status: "stopped",
    });
    const proposedBranch = environmentBranchBase("review-oauth-flow", environment.id, 1);
    await runGit(worktree, ["update-ref", `refs/remotes/origin/${proposedBranch}`, "HEAD"]);

    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await commands.get("rename_environment_from_prompt")?.(
        { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
        context,
      );
    });

    expect(environment.name).toBe("review-oauth-flow");
    expect(environment.branch).toBe(`${proposedBranch}-1`);
  });

  test("does not reuse a deleted historical PR head slug for a generated rename", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-after-merged-pr",
      name: "20260906-120040",
      branch: "20260906-120040",
      environmentType: "local",
      worktreePath: undefined,
      status: "stopped",
    });
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    // `fix-flaky-tests` is intentionally absent from every ref, matching a merged
    // PR whose remote head was deleted but whose name remains in GitHub history.
    await withFakeCodex(codexSlugScript("Fix Flaky Tests"), async () => {
      await commands.get("rename_environment_from_prompt")?.(
        { environmentId: environment.id, prompt: "Fix the flaky tests" },
        context,
      );
    });

    expect(environment.name).toBe("fix-flaky-tests");
    expect(environment.branch).toBe("fix-flaky-tests-envaftermerg-r1");
    expect(environment.branch).not.toBe(environment.name);
  });

  test("does not reuse a namespaced historical PR head after an A to B to A rename", async () => {
    const environment = createEnvironment({
      id: "env-repeat-name",
      name: "alpha",
      branch: environmentBranchBase("alpha", "env-repeat-name"),
      environmentType: "containerized",
      worktreePath: undefined,
      status: "stopped",
    });
    const firstAlphaBranch = environment.branch;
    const { context } = createContext(environment);
    const commands = createCommandRegistry();

    await commands.get("rename_environment")?.(
      { environmentId: environment.id, name: "Beta" },
      context,
    );
    expect(environment.branch).toBe(environmentBranchBase("beta", environment.id, 1));
    expect(environment.branchRevision).toBe(1);

    await commands.get("rename_environment")?.(
      { environmentId: environment.id, name: "Alpha" },
      context,
    );
    expect(environment.branch).toBe(environmentBranchBase("alpha", environment.id, 2));
    expect(environment.branch).not.toBe(firstAlphaBranch);
    expect(environment.branchRevision).toBe(2);
  });

  test("checks a container-only project's live remote during manual rename", async () => {
    const { remote, worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-container-remote",
      name: "old-name",
      branch: "old-branch",
      environmentType: "containerized",
      worktreePath: undefined,
      status: "stopped",
    });
    const proposedBranch = environmentBranchBase("manual-choice", environment.id, 1);
    await runGit(worktree, ["push", "origin", `main:refs/heads/${proposedBranch}`]);
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: remote,
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();

    await commands.get("rename_environment")?.(
      { environmentId: environment.id, name: "Manual Choice" },
      context,
    );

    expect(environment.branch).toBe(`${proposedBranch}-1`);
    expect(environment.branchRevision).toBe(1);
  });

  test("checks a container-only project's live remote during generated rename", async () => {
    const { remote, worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-container-generated-remote",
      name: "20260415-123456",
      branch: "20260415-123456",
      environmentType: "containerized",
      worktreePath: undefined,
      status: "stopped",
    });
    const proposedBranch = environmentBranchBase("review-oauth-flow", environment.id, 1);
    await runGit(worktree, ["push", "origin", `main:refs/heads/${proposedBranch}`]);
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: remote,
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await commands.get("rename_environment_from_prompt")?.(
        { environmentId: environment.id, prompt: "Review the OAuth callback" },
        context,
      );
    });

    expect(environment.branch).toBe(`${proposedBranch}-1`);
    expect(environment.branchRevision).toBe(1);
  });

  test("uses one remote lookup while suffixing several occupied candidates", async () => {
    const environment = createEnvironment({
      id: "env-single-remote-probe",
      name: "old-name",
      branch: "old-branch",
      environmentType: "containerized",
      worktreePath: undefined,
      status: "stopped",
    });
    const proposedBranch = environmentBranchBase("manual-choice", environment.id, 1);
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://example.invalid/acme/repo.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();
    const logPath = path.join(await createTempDir("ork-branch-lookup-"), "lookups.log");
    const previousLogPath = process.env.FAKE_BRANCH_LOOKUP_LOG;
    process.env.FAKE_BRANCH_LOOKUP_LOG = logPath;

    try {
      await withGitArgumentStub(
        `  *"ls-remote --heads "*)
    printf 'lookup\\n' >> "$FAKE_BRANCH_LOOKUP_LOG"
    pattern=""
    for argument in "$@"; do pattern="$argument"; done
    ref="\${pattern%\\*}"
    printf '%040d\\t%s\\n' 0 "$ref"
    printf '%040d\\t%s-1\\n' 0 "$ref"
    exit 0 ;;`,
        async () => {
          await commands.get("rename_environment")?.(
            { environmentId: environment.id, name: "Manual Choice" },
            context,
          );
        },
      );
    } finally {
      if (previousLogPath === undefined) delete process.env.FAKE_BRANCH_LOOKUP_LOG;
      else process.env.FAKE_BRANCH_LOOKUP_LOG = previousLogPath;
    }

    expect(environment.branch).toBe(`${proposedBranch}-2`);
    expect((await fs.readFile(logPath, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  test("manual rename uses the same live-remote collision allocator", async () => {
    const { worktree } = await createGitWorktreeWithOrigin();
    const environment = createEnvironment({
      id: "env-manual-remote",
      name: "main",
      branch: "main",
      environmentType: "local",
      worktreePath: worktree,
      status: "running",
    });
    const proposedBranch = environmentBranchBase("manual-choice", environment.id, 1);
    await runGit(worktree, ["push", "origin", `main:refs/heads/${proposedBranch}`]);
    await runGit(worktree, ["update-ref", "-d", `refs/remotes/origin/${proposedBranch}`]);
    const { context } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktree,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();

    await commands.get("rename_environment")?.(
      { environmentId: environment.id, name: "Manual Choice" },
      context,
    );

    expect(environment.name).toBe("manual-choice");
    expect(environment.branch).toBe(`${proposedBranch}-1`);
    expect(await currentGitBranch(worktree)).toBe(`${proposedBranch}-1`);
  });

  test("renames promptly when the configured origin is unreachable", async () => {
    const worktreePath = await createGitRepoOnBranch("old-branch");
    await runGit(worktreePath, ["remote", "add", "origin", "/definitely/missing/origin.git"]);
    const environment = createEnvironment({
      id: "env-remote-failure",
      name: "old-name",
      branch: "old-branch",
      environmentType: "local",
      worktreePath,
      status: "running",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
    });
    const { context, updates } = createContext(environment, {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: worktreePath,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    const commands = createCommandRegistry();

    await expect(
      commands.get("rename_environment")?.(
        { environmentId: environment.id, name: "Manual Choice" },
        context,
      ),
    ).resolves.toMatchObject({
      name: "manual-choice",
      branch: environmentBranchBase("manual-choice", environment.id, 1),
    });

    expect(environment.prUrl).toBeNull();
    expect(await currentGitBranch(worktreePath)).toBe(
      environmentBranchBase("manual-choice", environment.id, 1),
    );
    expect(updates).toHaveLength(1);
  });

  test(
    "renames the live local git branch and advances stored branch on success",
    async () => {
      const worktreePath = await createGitRepoOnBranch("old-branch");
      await runGit(worktreePath, ["config", "branch.old-branch.remote", "origin"]);
      await runGit(worktreePath, ["config", "branch.old-branch.merge", "refs/heads/old-branch"]);
      const environment = createEnvironment({
        environmentType: "local",
        worktreePath,
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context, emitted } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await expect(
          commands.get("rename_environment_from_prompt")?.(
            { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
            context,
          ),
        ).resolves.toBeUndefined();

        expect(environment.name).toBe("review-oauth-flow");
        expect(environment.branch).toBe("review-oauth-flow-envlocal-r1");
        expect(environment.prUrl).toBeNull();
        expect(environment.prState).toBeNull();
        expect(environment.hasMergeConflicts).toBeNull();
        expect(await currentGitBranch(worktreePath)).toBe("review-oauth-flow-envlocal-r1");
        await expect(configuredGitPushBehaviour(worktreePath)).resolves.toEqual({
          pushDefault: "current",
          autoSetupRemote: "true",
        });
        // The upstream `git branch -m` carried over from the old name would make the
        // renamed branch compare and pull against origin/old-branch, so it is dropped
        // and the next push records the right one.
        await expect(
          configuredGitUpstream(worktreePath, "review-oauth-flow-envlocal-r1"),
        ).resolves.toEqual({ remote: "", merge: "" });
        expect(emitted).toContainEqual({
          event: "environment-renamed",
          payload: {
            environment_id: environment.id,
            new_name: "review-oauth-flow",
            new_branch: "review-oauth-flow-envlocal-r1",
          },
        });
      });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "rolls back a local rename when push configuration fails",
    async () => {
      const worktreePath = await createGitRepoOnBranch("old-branch");
      await runGit(worktreePath, ["config", "branch.old-branch.remote", "origin"]);
      await runGit(worktreePath, ["config", "branch.old-branch.merge", "refs/heads/old-branch"]);
      const environment = createEnvironment({
        environmentType: "local",
        worktreePath,
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await withFailingGitSubcommand("config", async () => {
          await expect(
            commands.get("rename_environment_from_prompt")?.(
              { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
              context,
            ),
          ).resolves.toBeUndefined();
        });
      });

      expect(await currentGitBranch(worktreePath)).toBe("old-branch");
      expect(environment.branch).toBe("old-branch");
      expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
      expect(environment.prState).toBe("open");
      expect(environment.hasMergeConflicts).toBe(true);
      // The rename moved this config to the new name and the rollback has to bring it
      // back, or the restored branch would be left comparing against nothing.
      await expect(configuredGitUpstream(worktreePath, "old-branch")).resolves.toEqual({
        remote: "origin",
        merge: "refs/heads/old-branch",
      });
      await expect(
        configuredGitUpstream(worktreePath, "review-oauth-flow-envlocal-r1"),
      ).resolves.toEqual({ remote: "", merge: "" });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "advances the stored branch when a local rollback fails and the new branch is the only one left",
    async () => {
      const worktreePath = await createGitRepoOnBranch("old-branch");
      const environment = createEnvironment({
        environmentType: "local",
        worktreePath,
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await withGitArgumentStub(
          `  *" config --worktree push.default "*) echo "forced config failure" >&2; exit 42 ;;
  *" branch -m -- review-oauth-flow-envlocal-r1 old-branch"*) echo "forced rollback failure" >&2; exit 42 ;;`,
          async () => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();
          },
        );
      });

      // The rollback never ran, so git really is on the new branch and storage has to
      // follow it.
      expect(await currentGitBranch(worktreePath)).toBe("review-oauth-flow-envlocal-r1");
      expect(environment.branch).toBe("review-oauth-flow-envlocal-r1");
      expect(environment.prUrl).toBeNull();
      expect(environment.prState).toBeNull();
      expect(environment.hasMergeConflicts).toBeNull();
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "keeps the stored branch when a local rollback took effect but reported failure",
    async () => {
      const worktreePath = await createGitRepoOnBranch("old-branch");
      await runGit(worktreePath, ["config", "branch.old-branch.remote", "origin"]);
      await runGit(worktreePath, ["config", "branch.old-branch.merge", "refs/heads/old-branch"]);
      // A detached HEAD is what makes `git branch --show-current` useless here: it
      // reports an empty string whichever of the two branch names actually exists.
      await runGit(worktreePath, ["checkout", "--detach"]);
      const environment = createEnvironment({
        environmentType: "local",
        worktreePath,
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await withGitArgumentStub(
          `  *" config --worktree push.default "*) echo "forced config failure" >&2; exit 42 ;;
  *" branch -m -- review-oauth-flow-envlocal-r1 old-branch"*) real_git "$@"; echo "forced timeout" >&2; exit 42 ;;`,
          async () => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();
          },
        );
      });

      // The rollback did land, so the stored branch and its PR metadata must survive.
      expect(
        await gitOutput(worktreePath, [
          "branch",
          "--list",
          "old-branch",
          "--format=%(refname:short)",
        ]),
      ).toBe("old-branch");
      expect(
        await gitOutput(worktreePath, ["branch", "--list", "review-oauth-flow-envlocal-r1"]),
      ).toBe("");
      expect(environment.branch).toBe("old-branch");
      expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
      expect(environment.prState).toBe("open");
      expect(environment.hasMergeConflicts).toBe(true);
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "renames the running container git branch and advances stored branch",
    async () => {
      const environment = createEnvironment({
        id: "env-container-rename",
        environmentType: "containerized",
        worktreePath: undefined,
        containerId: "container-1",
        status: "running",
        pendingAgentLaunch: true,
        initialAgentModel: "gpt-5.6-sol",
        initialReasoningEffort: "high",
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await withFakeDocker(
          `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
fi
exit 0
`,
          async (logs) => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();

            expect(environment.name).toBe("review-oauth-flow");
            expect(environment.branch).toBe("review-oauth-flow-envcontainer-r1");
            expect(environment.prUrl).toBeNull();

            const execLog = await fs.readFile(logs.exec, "utf8");
            expect(execLog).toContain(
              "git -C /workspace branch -m -- 'old-branch' 'review-oauth-flow-envcontainer-r1'",
            );
            expect(execLog).toContain("git -C /workspace config --local push.default current");
            expect(execLog).toContain("git -C /workspace config --local push.autoSetupRemote true");
            // The upstream the rename carried over from the old name has to go, or the
            // renamed branch keeps comparing itself against origin/old-branch.
            expect(execLog).toContain(
              "git -C /workspace config --local --unset-all 'branch.review-oauth-flow-envcontainer-r1.merge'",
            );
            expect(execLog).toContain(
              "git -C /workspace config --local --unset-all 'branch.review-oauth-flow-envcontainer-r1.remote'",
            );
            // Nothing may pre-create an upstream for a branch that has never been pushed.
            expect(execLog).not.toContain(
              "config --local 'branch.review-oauth-flow-envcontainer-r1.merge' 'refs/heads/review-oauth-flow-envcontainer-r1'",
            );
          },
        );
      });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  shimTest("rolls back a container rename when push configuration fails", async () => {
    const environment = createEnvironment({
      id: "env-container-rename-config-failure",
      environmentType: "containerized",
      worktreePath: undefined,
      containerId: "container-1",
      status: "running",
      branch: "old-branch",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const { context } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await withFakeDocker(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
  case "$*" in
    *" config --local "*) exit 42 ;;
  esac
fi
exit 0
`,
        async (logs) => {
          await expect(
            commands.get("rename_environment_from_prompt")?.(
              { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
              context,
            ),
          ).resolves.toBeUndefined();

          expect(environment.branch).toBe("old-branch");
          expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
          expect(environment.prState).toBe("open");
          expect(environment.hasMergeConflicts).toBe(true);

          const execCalls = (await fs.readFile(logs.exec, "utf8")).trim().split("\n");
          expect(execCalls).toHaveLength(3);
          expect(execCalls[0]).toContain(
            "git -C /workspace branch -m -- 'old-branch' 'review-oauth-flow-envcontainer-r1'",
          );
          expect(execCalls[1]).toContain("git -C /workspace config --local push.default current");
          expect(execCalls[2]).toContain(
            "git -C /workspace branch -m -- 'review-oauth-flow-envcontainer-r1' 'old-branch'",
          );
        },
      );
    });
  });

  test(
    "advances storage after push configuration and container rollback both fail",
    async () => {
      const environment = createEnvironment({
        id: "env-container-rename-rollback-failure",
        environmentType: "containerized",
        worktreePath: undefined,
        containerId: "container-1",
        status: "running",
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        // Only the new branch resolves, so the rename is the state that survived.
        await withFakeDocker(
          `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
  case "$*" in
    *"rev-parse --verify --quiet 'refs/heads/review-oauth-flow-envcontainer-r1'"*)
      printf '%s' '${commandTesting.BRANCH_REF_EXISTS_SENTINEL}'; exit 0 ;;
    *"rev-parse --verify --quiet 'refs/heads/old-branch'"*) exit 0 ;;
    *" config --local "*) exit 42 ;;
    *"branch -m -- 'review-oauth-flow-envcontainer-r1' 'old-branch'"*) exit 43 ;;
  esac
fi
exit 0
`,
          async (logs) => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();

            expect(environment.branch).toBe("review-oauth-flow-envcontainer-r1");
            expect(environment.prUrl).toBeNull();
            expect(environment.prState).toBeNull();
            expect(environment.hasMergeConflicts).toBeNull();

            const execCalls = (await fs.readFile(logs.exec, "utf8")).trim().split("\n");
            expect(execCalls).toHaveLength(5);
            expect(execCalls[2]).toContain(
              "git -C /workspace branch -m -- 'review-oauth-flow-envcontainer-r1' 'old-branch'",
            );
            expect(execCalls[3]).toContain(
              "rev-parse --verify --quiet 'refs/heads/review-oauth-flow-envcontainer-r1'",
            );
            expect(execCalls[4]).toContain("rev-parse --verify --quiet 'refs/heads/old-branch'");
          },
        );
      });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  test(
    "keeps the stored branch when a container rollback outcome cannot be established",
    async () => {
      const environment = createEnvironment({
        id: "env-container-rename-rollback-unverifiable",
        environmentType: "containerized",
        worktreePath: undefined,
        containerId: "container-1",
        status: "running",
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        // Both names resolve, so the rollback may well have landed; clearing the PR
        // metadata on that guess is not recoverable, and keeping the branch is.
        await withFakeDocker(
          `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
  case "$*" in
    *"rev-parse --verify --quiet "*)
      printf '%s' '${commandTesting.BRANCH_REF_EXISTS_SENTINEL}'; exit 0 ;;
    *" config --local "*) exit 42 ;;
    *"branch -m -- 'review-oauth-flow-envcontainer-r1' 'old-branch'"*) exit 43 ;;
  esac
fi
exit 0
`,
          async () => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();

            expect(environment.name).toBe("review-oauth-flow");
            expect(environment.branch).toBe("old-branch");
            expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
            expect(environment.prState).toBe("open");
            expect(environment.hasMergeConflicts).toBe(true);
          },
        );
      });
    },
    ASYNC_TEST_BUDGET_MS,
  );

  shimTest(
    "keeps the stored branch when a container rollback fails and the container is unreachable",
    async () => {
      const environment = createEnvironment({
        id: "env-container-rename-rollback-unreachable",
        environmentType: "containerized",
        worktreePath: undefined,
        containerId: "container-1",
        status: "running",
        branch: "old-branch",
        prUrl: "https://github.com/acme/repo/pull/1",
        prState: "open",
        hasMergeConflicts: true,
      });
      const { context } = createContext(environment);
      await isolateCodexBinaryLookup(context);
      const commands = createCommandRegistry();

      await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
        await withFakeDocker(
          `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
  case "$*" in
    *"rev-parse --verify --quiet "*) echo "container is gone" >&2; exit 44 ;;
    *" config --local "*) exit 42 ;;
    *"branch -m -- 'review-oauth-flow-envcontainer-r1' 'old-branch'"*) exit 43 ;;
  esac
fi
exit 0
`,
          async () => {
            await expect(
              commands.get("rename_environment_from_prompt")?.(
                { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
                context,
              ),
            ).resolves.toBeUndefined();

            expect(environment.branch).toBe("old-branch");
            expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
          },
        );
      });
    },
  );

  test("keeps stored branch and PR metadata when the live git branch rename fails", async () => {
    // worktreePath is a plain directory (not a git repo) so `git branch -m` fails.
    const worktreePath = await createTempDir("ork-electron-rename-nonrepo-");
    const environment = createEnvironment({
      environmentType: "local",
      worktreePath,
      branch: "old-branch",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const { context, emitted, updates } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("Review OAuth Flow"), async () => {
      await expect(
        commands.get("rename_environment_from_prompt")?.(
          { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
          context,
        ),
      ).resolves.toBeUndefined();

      // Display name advances, but the branch and PR metadata stay put (no divergence).
      expect(environment.name).toBe("review-oauth-flow");
      expect(environment.branch).toBe("old-branch");
      expect(environment.prUrl).toBe("https://github.com/acme/repo/pull/1");
      expect(environment.prState).toBe("open");
      expect(environment.hasMergeConflicts).toBe(true);
      expect(updates).toEqual([{ name: "review-oauth-flow" }]);
      expect(emitted).toContainEqual({
        event: "environment-renamed",
        payload: {
          environment_id: environment.id,
          new_name: "review-oauth-flow",
          new_branch: "old-branch",
        },
      });
    });
  });

  test("rejects renaming from an empty prompt without touching storage", async () => {
    const environment = createEnvironment({ environmentType: "local", worktreePath: undefined });
    const { context, updates } = createContext(environment);
    const commands = createCommandRegistry();

    await expect(
      commands.get("rename_environment_from_prompt")?.(
        { environmentId: environment.id, prompt: "   " },
        context,
      ),
    ).rejects.toThrow("Prompt cannot be empty");
    expect(updates).toHaveLength(0);
  });

  test("surfaces codex failures during rename", async () => {
    const environment = createEnvironment({ environmentType: "local", worktreePath: undefined });
    const { context, updates } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
printf 'codex auth required\\n' >&2
exit 1
`,
      async () => {
        await expect(
          commands.get("rename_environment_from_prompt")?.(
            { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
            context,
          ),
        ).rejects.toThrow("codex auth required");
        expect(updates).toHaveLength(0);
      },
    );
  });

  test("rejects when codex output has no extractable slug", async () => {
    const environment = createEnvironment({ environmentType: "local", worktreePath: undefined });
    const { context, updates } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(
      `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then out="$arg"; fi
  prev="$arg"
done
[ -n "$out" ] || exit 2
printf '%s\\n' '{}' > "$out"
`,
      async () => {
        await expect(
          commands.get("rename_environment_from_prompt")?.(
            { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
            context,
          ),
        ).rejects.toThrow("Could not extract slug");
        expect(updates).toHaveLength(0);
      },
    );
  });

  test("rejects when codex slug sanitizes to an empty name", async () => {
    const environment = createEnvironment({ environmentType: "local", worktreePath: undefined });
    const { context, updates } = createContext(environment);
    await isolateCodexBinaryLookup(context);
    const commands = createCommandRegistry();

    await withFakeCodex(codexSlugScript("###"), async () => {
      await expect(
        commands.get("rename_environment_from_prompt")?.(
          { environmentId: environment.id, prompt: "Please review the OAuth callback flow" },
          context,
        ),
      ).rejects.toThrow("Generated name is empty");
      expect(updates).toHaveLength(0);
    });
  });

  test("keeps running local environments running during status sync", async () => {
    const environment = createEnvironment({
      status: "running",
      containerId: null,
      environmentType: "local",
    });
    const { context, updates } = createContext(environment);
    const commands = createCommandRegistry();

    await expect(
      commands.get("get_environment_status")?.({ environmentId: environment.id }, context),
    ).resolves.toBe("running");
    await expect(
      commands.get("get_environments")?.({ projectId: environment.projectId }, context),
    ).resolves.toEqual([toClientEnvironment(environment)]);
    expect(updates).toHaveLength(0);
  });

  test("returns read-only environment snapshots without invoking Docker reconciliation", async () => {
    const environment = createEnvironment({
      status: "running",
      containerId: "container-existing",
      environmentType: "containerized",
      opencodePid: 40,
      claudeBridgePid: 41,
      codexBridgePid: 42,
      cursorBridgePid: 43,
      grokBridgePid: 44,
      piBridgePid: 45,
      tabTeardownIntents: {
        "tab-1": {
          tabId: "tab-1",
          kind: "pi-native",
          sessionId: "session-1",
          createdAt: new Date().toISOString(),
        },
      },
      claudeModelCatalog: {
        environmentId: "env-1",
        models: [],
        source: "sdk",
        fetchedAt: new Date().toISOString(),
        stale: false,
      },
      agentActivitySources: {
        frontend: {
          state: "working",
          updatedAt: new Date().toISOString(),
        },
      },
      frontendAgentActivityObservers: {
        observer: {
          state: "working",
          updatedAt: new Date().toISOString(),
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
      pendingRenamePrompt: "private launch instruction",
      prRecheckAfterAgentCompletionArmedAt: new Date().toISOString(),
      pendingAgentLaunch: false,
      initialAgentModel: "launch-only-model",
      initialReasoningEffort: "high",
      initialPromptAttachments: [
        {
          id: "image-1",
          name: "private.png",
          base64Data: "cHJpdmF0ZQ==",
        },
      ],
      branchRevision: 7,
    });
    const { context, updates } = createContext(environment);
    const commands = createCommandRegistry();

    const snapshots = (await commands.get("get_environment_snapshots")?.(
      { projectId: environment.projectId },
      context,
    )) as Array<Record<string, unknown>>;
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      id: environment.id,
      projectId: environment.projectId,
      status: "running",
    });
    // Every key `ClientEnvironment` omits. TypeScript cannot enforce this —
    // excess-property checking does not apply to the spread `toClientEnvironment`
    // returns — so a backend-only field left in the projection reaches clients
    // silently, and this list is the only thing that catches it.
    for (const field of [
      "opencodePid",
      "claudeBridgePid",
      "codexBridgePid",
      "cursorBridgePid",
      "grokBridgePid",
      "piBridgePid",
      "tabTeardownIntents",
      "claudeModelCatalog",
      "agentActivitySources",
      "frontendAgentActivityObservers",
      "prRecheckAfterAgentCompletionArmedAt",
      "pendingRenamePrompt",
      "initialAgentModel",
      "initialReasoningEffort",
      "initialPromptAttachments",
      "branchRevision",
    ]) {
      expect(snapshots[0]).not.toHaveProperty(field);
    }
    expect(updates).toHaveLength(0);
  });

  test("a node summary read leaves a settled opening prompt out (network-bytes 1002)", async () => {
    const { NODE_SUMMARY_ENVIRONMENT_READ_ARGS } =
      await import("@orkestrator/protocol/node-summaries");
    const environment = createEnvironment({
      status: "running",
      environmentType: "local",
      initialPrompt: "Settled opening prompt text",
      setupScriptsComplete: true,
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    const rows = (await commands.get("get_environment_snapshots")?.(
      { projectId: environment.projectId, ...NODE_SUMMARY_ENVIRONMENT_READ_ARGS },
      context,
    )) as Array<Record<string, unknown>>;
    expect(rows[0]).not.toHaveProperty("initialPrompt");
    expect(rows[0]).toMatchObject({ id: environment.id, hasInitialPrompt: true });
    expect(JSON.stringify(rows)).not.toContain("Settled opening prompt text");
  });

  test("a node summary read with knownDigest answers unchanged until the PR state alone moves (network-bytes 2003)", async () => {
    const prUrl = "https://github.com/o/r/pull/1";
    const environment = createEnvironment({
      status: "running",
      environmentType: "local",
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    let pending = 1;
    const announced = spyOn(context.runtime.prMonitor, "announcedStates").mockImplementation(
      () =>
        new Map([
          [
            environment.id,
            {
              environmentId: environment.id,
              mode: "normal",
              checkInProgress: false,
              consecutiveErrors: 0,
              lastCheckAt: "2026-10-30T00:00:00.000Z",
              lastSuccessfulCheckAt: "2026-10-30T00:00:00.000Z",
              prUrl,
              prState: "open",
              hasMergeConflicts: false,
              checkSummary: { passed: 1 - pending, total: 1, pending },
              viewerCanMerge: true,
            },
          ],
        ]) as never,
    );
    const read = async (knownDigest: unknown) =>
      (await commands.get("get_environment_snapshots")?.(
        { projectId: environment.projectId, includePrMonitorHealth: true, knownDigest },
        context,
      )) as { unchanged: boolean; digest: string; value?: Array<Record<string, unknown>> };
    try {
      const first = await read("");
      expect(first.unchanged).toBe(false);
      expect(first.value?.[0]).toMatchObject({ id: environment.id });
      const again = await read(first.digest);
      expect(again).toEqual({ unchanged: true, digest: first.digest });
      // Only the monitor's runtime reading moved; the stored record did not.
      pending = 0;
      const moved = await read(first.digest);
      expect(moved.unchanged).toBe(false);
      expect(moved.digest).not.toBe(first.digest);
      expect(moved.value?.[0]?.prCheckSummary).toMatchObject({ passed: 1, pending: 0 });
    } finally {
      announced.mockRestore();
    }
  });

  shimTest("a node summary read names the branch a checkout is on only when asked to", async () => {
    const worktreePath = await createGitRepoOnBranch("feature/live");
    const environment = createEnvironment({ branch: "feature/recorded", worktreePath });
    const { context } = createContext(environment);
    const read = async (args: Record<string, unknown>) =>
      (await createCommandRegistry().get("get_environment_snapshots")!(
        { projectId: environment.projectId, ...args },
        context,
      )) as Array<Record<string, unknown>>;
    const [asked] = await read({ includePrMonitorHealth: true, includeCheckoutBranch: true });
    expect(asked).toMatchObject({ branch: "feature/recorded", checkoutBranch: "feature/live" });
    // Read from Git on each call, so the regular summaries leave it out.
    const [summary] = await read({ includePrMonitorHealth: true });
    expect(summary).not.toHaveProperty("checkoutBranch");
  });

  test("a node summary read joins the PR monitor's health; an ordinary read does not", async () => {
    const prUrl = "https://github.com/o/r/pull/1";
    const environment = createEnvironment({
      status: "running",
      containerId: "container-existing",
      environmentType: "containerized",
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    const announced = spyOn(context.runtime.prMonitor, "announcedStates").mockReturnValue(
      new Map([
        [
          environment.id,
          {
            environmentId: environment.id,
            mode: "normal",
            checkInProgress: false,
            consecutiveErrors: 0,
            lastCheckAt: "2026-10-30T00:00:00.000Z",
            lastSuccessfulCheckAt: "2026-10-30T00:00:00.000Z",
            prUrl,
            prState: "open",
            hasMergeConflicts: false,
            checkSummary: { passed: 0, total: 1, pending: 1 },
            viewerCanMerge: false,
          },
        ],
      ]),
    );
    try {
      const plain = (await commands.get("get_environment_snapshots")?.(
        { projectId: environment.projectId },
        context,
      )) as Array<Record<string, unknown>>;
      expect(plain[0]).not.toHaveProperty("prMonitorConfirmed");
      expect(plain[0]).not.toHaveProperty("prViewerCanMerge");
      expect(plain[0]).not.toHaveProperty("prRequireChecks");
      expect(plain[0]).not.toHaveProperty("prRef");
      expect(plain[0]).not.toHaveProperty("prCheckSummary");
      expect(plain[0]).not.toHaveProperty("dockerAvailable");
      // The machine's last `check_docker` answer rides on each summary row.
      context.runtime.dockerAvailability.record({ available: false, reason: "daemon-unavailable" });

      // Runtime health is outside the manifest revision, so known revisions
      // never turn the summary form into an `unchanged` answer.
      const summary = (await commands.get("get_environment_snapshots")?.(
        {
          projectId: environment.projectId,
          includePrMonitorHealth: true,
          knownManifestGeneration: "stale",
          knownResourceRevision: "stale",
        },
        context,
      )) as Array<Record<string, unknown>>;
      expect(summary[0]).toMatchObject({
        id: environment.id,
        prMonitorConfirmed: true,
        prViewerCanMerge: false,
        prRequireChecks: true,
        prRef: { owner: "o", repo: "r", number: 1 },
        // Still the full row: the reading node's projection drops the URL.
        prUrl,
        prCheckSummary: { passed: 0, total: 1, pending: 1 },
        dockerAvailable: false,
      });
    } finally {
      announced.mockRestore();
    }
  });
});
