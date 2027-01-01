import { FAKE_BRIDGE_STARTUP } from "./fake-bridge-startup.js";
import { eventSink } from "../src/core/backend-emit.js";
import { LOCAL_SERVER_POLL_OVERRIDE_ENV } from "../src/core/commands/server-health.js";
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import {
  ChildProcess,
  execFile,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";

import { createHash, randomUUID } from "node:crypto";

import { existsSync, promises as fs, readFileSync } from "node:fs";

import http from "node:http";

import os from "node:os";

import path from "node:path";

import { pathToFileURL } from "node:url";

import { promisify } from "node:util";

import {
  isPaneLayoutRevisionConflict,
  paneLayoutRevisionConflictMessage,
} from "@orkestrator/protocol/pane-layout";

import { UNATTENDED_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";

import { canonicalWorktreePath } from "@orkestrator/protocol/node/worktree-paths";

import { FAKE_PID_BASE, fakePid } from "@orkestrator/protocol/testing/fake-pids";

import {
  isPersistedReviewPackage,
  isReviewPackageReference,
} from "@orkestrator/protocol/review-workflow";

import { spawnCommand } from "../src/core/shell";

import type { Environment, RepositoryConfig } from "../src/core/models";

import type { CommandContext } from "../src/core/commands/context";

import { APP_SLUG, APP_VERSION } from "../src/core/constants";

import { dockerOwnerNamespace } from "../src/core/containers/ownership";
import { resetImageManifestCache } from "../src/core/containers/image";
import {
  FIXTURE_IMAGE_ID,
  imageManifestArchive,
  READY_BOOT_RECORD,
} from "./container-lifecycle-fixtures";

import { EnvironmentLifecycleTaskTracker } from "../src/core/environments/lifecycle-tasks";
import { BackendRuntime, type BackendRuntimeOptions } from "../src/core/backend-runtime";
import { terminateProcessTree } from "../src/core/process-tree";

import { createOwnedTempDir, sweepStaleTempDirs } from "../../../tests/temp-sweep";

type MockPtyProcess = {
  write: ReturnType<typeof mock>;
  resize: ReturnType<typeof mock>;
  kill: ReturnType<typeof mock>;
  emitData: (data: string) => void;
  emitExit: (event?: { exitCode: number; signal?: number }) => void;
};

type PtyExitEvent = { exitCode: number; signal?: number };

export async function createCommandFixtures() {
  const execFileAsync = promisify(execFile);

  const liveDocker = process.env.RUN_LIVE_DOCKER_TESTS === "1";
  const liveDockerTest = liveDocker ? test : test.skip;

  // Fake-Docker tests put their stub first on PATH for one test. A test that
  // times out keeps running and restores PATH late, which hands the real CLI
  // to whichever test is running then. Unless live Docker was requested, the
  // real CLI gets a daemon socket that does not exist while this file runs.
  const originalDockerHost = process.env.DOCKER_HOST;
  if (!liveDocker) {
    process.env.DOCKER_HOST = `unix://${path.join(os.tmpdir(), `orkestrator-no-docker-${process.pid}.sock`)}`;
  }

  // A real bridge start or stop polls its port on production intervals
  // (200 ms readiness, 100 ms exit, 500 ms reuse retry), so most of a fixture
  // test's wall time was spent between probes. The override shortens only the
  // interval; the time a start or stop may take before it gives up is unchanged.
  const originalLocalServerPoll = process.env[LOCAL_SERVER_POLL_OVERRIDE_ENV];
  process.env[LOCAL_SERVER_POLL_OVERRIDE_ENV] = "20";

  const ptyProcesses: MockPtyProcess[] = [];

  // Every context gets its own runtime; teardown releases each one's watchers
  // and timers so nothing outlives the test that created it.
  const runtimes: BackendRuntime[] = [];
  const trackRuntime = (runtime: BackendRuntime): BackendRuntime => {
    runtimes.push(runtime);
    return runtime;
  };
  const shutdownRuntimes = () => {
    for (const runtime of runtimes.splice(0)) runtime.shutdown();
  };
  /**
   * Real children this fixture's runtimes launched. Production Orkestrator runs
   * on this host as the same user, and `terminateProcessTree` signals `-pid`
   * and every descendant of `pid`: handed a fake child whose pid happens to be
   * live, it would kill a real process group. The default termination below
   * acts only on children recorded here.
   */
  const spawnedChildren = new WeakSet<object>();
  /**
   * The real `terminateProcessTree`, for children this fixture spawned only.
   * Anything else (a fake child adopted by a test) is refused, so a test that
   * adopts one must substitute its own `localServerHooks.terminateProcessTree`.
   */
  const terminateSpawnedProcessTree: typeof terminateProcessTree = async (child, options) => {
    if (!spawnedChildren.has(child)) {
      throw new Error(
        `command-fixtures refused to terminate pid ${String(child.pid)}: no runtime of this ` +
          "fixture spawned it. A test that adopts a fake child must set " +
          "localServerHooks.terminateProcessTree.",
      );
    }
    return terminateProcessTree(child, options);
  };
  /**
   * Process launch and teardown for every runtime this fixture builds. A test
   * swaps one in for its own duration; teardown restores the defaults.
   */
  const localServerHooks: {
    spawn: typeof spawnCommand;
    terminateProcessTree: typeof terminateProcessTree;
  } = { spawn: spawnCommand, terminateProcessTree: terminateSpawnedProcessTree };
  const resetLocalServerHooks = () => {
    localServerHooks.spawn = spawnCommand;
    localServerHooks.terminateProcessTree = terminateSpawnedProcessTree;
  };
  const retireLocalServerHooks: Array<() => void> = [];
  const runtimeOptions = (
    emit: CommandContext["emit"],
    options: Omit<BackendRuntimeOptions, "emit"> = {},
  ): BackendRuntimeOptions => {
    let hooks = localServerHooks;
    // A startup may finish its failure cleanup after the bounded drain. Keep
    // that retired runtime on its test's hooks, especially for fake child PIDs.
    retireLocalServerHooks.push(() => {
      hooks = { ...localServerHooks };
    });
    const { spawn: spawnOverride, ...localServerOverrides } = options.localServers ?? {};
    return {
      ...options,
      emit,
      localServers: {
        spawn: (...args) => {
          const child = (spawnOverride ?? hooks.spawn)(...args);
          // Only a genuine child of this process is ever eligible for real termination.
          if (child instanceof ChildProcess) spawnedChildren.add(child);
          return child;
        },
        terminateProcessTree: (...args) => hooks.terminateProcessTree(...args),
        ...localServerOverrides,
      },
      // As in the backend (`index.ts`), so a merged PR's cleanup runs as in production.
      prMonitor: {
        scheduleMergeCleanup: (environmentId, context) =>
          scheduleMergeCleanupRecovery(environmentId, context),
        ...options.prMonitor,
      },
      // As in the backend, so a local tmux launch exports the active account.
      tmux: {
        localClaudeConfigDirectory: (context) => tmuxLocalClaudeConfigDirectory(context),
        ...options.tmux,
      },
    };
  };
  /** A runtime for a hand-built context, released with the fixture's own. */
  const createRuntime = (
    emit: CommandContext["emit"] = () => undefined,
    options: Omit<BackendRuntimeOptions, "emit"> = {},
  ): BackendRuntime => trackRuntime(new BackendRuntime(runtimeOptions(emit, options)));
  /** Drains every fixture runtime's owned local servers, as backend shutdown does. */
  const shutdownLocalServers = async (options: { operationDrainTimeoutMs?: number } = {}) => {
    for (const runtime of runtimes) await runtime.localServers.shutdown(options);
  };

  const ptySpawn = mock((command: string, _args: string[], options: Record<string, unknown>) => {
    const dataCallbacks: Array<(data: string) => void> = [];
    const exitCallbacks: Array<(event: PtyExitEvent) => void> = [];
    const process: MockPtyProcess = {
      write: mock(() => undefined),
      resize: mock(() => undefined),
      kill: mock(() => undefined),
      emitData: (data: string) => dataCallbacks.forEach((callback) => callback(data)),
      emitExit: (event = { exitCode: 0 }) => exitCallbacks.forEach((callback) => callback(event)),
    };
    const ptyProcess = {
      pid: fakePid(ptyProcesses.length + 1),
      cols: Number(options.cols ?? 80),
      rows: Number(options.rows ?? 24),
      process: command,
      handleFlowControl: false,
      onData: mock((callback: (data: string) => void) => {
        dataCallbacks.push(callback);
        return { dispose: mock(() => undefined) };
      }),
      onExit: mock((callback: () => void) => {
        exitCallbacks.push(callback);
        return { dispose: mock(() => undefined) };
      }),
      resize: process.resize,
      clear: mock(() => undefined),
      write: process.write,
      kill: process.kill,
      // The real tree wait resolves once every descendant has exited.
      terminate: mock(async () => true),
      pause: mock(() => undefined),
      resume: mock(() => undefined),
    };
    ptyProcesses.push(process);
    return ptyProcess;
  });

  mock.module("../src/core/pty", () => ({ spawnPty: ptySpawn }));

  const { __testing: commandTesting } = await import("../src/core/commands/testing");
  const { CONTAINER_UNTRACKED_STATS_SCANNER } = await import("../src/core/containers/scripts");
  const { createCommandRegistry } = await import("../src/core/commands/registry");
  const { environmentBranchBase, resolveBrowserOpenCommand, resolveFileManagerRevealCommands } =
    await import("../src/core/commands/agent-support");
  const { ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES } = await import("../src/core/commands/error-text");
  const { isImmutableCommitRef } = await import("../src/core/commands/files");
  const { scheduleMergeCleanupRecovery, tmuxLocalClaudeConfigDirectory } =
    await import("../src/core/commands/servers");
  const { toClientEnvironment } = await import("../src/core/commands/terminal");

  const { CommandFailedError, GitRemoteTimeoutError } = await import("../src/core/shell");

  const { setAgentSkillsHomeForTesting } = await import("../src/core/agent-skills");

  const { cancelScheduledEnvironmentCleanup } =
    await import("../src/core/environments/cleanup-reconciler");

  const { closeEnvironmentCleanupStorage } =
    await import("../src/core/environments/cleanup-ledger");

  const tempDirs: string[] = [];

  // The default data directory belongs to this process. A fixed `$TMPDIR` path
  // was shared by every command-fixture file in every concurrent test process
  // on the host: its SQLite cleanup ledger (a busy handler that blocks the
  // event loop while another process writes) stalled deletions past their
  // deadlines, background cleanup passes retried other processes' entries, and
  // processes removed each other's terminal histories (flakes 0194, 0162, 0235).
  const FIXTURE_ROOT_PREFIX = "orkestrator-command-fixtures-";
  sweepStaleTempDirs({ prefix: FIXTURE_ROOT_PREFIX, maxAgeMs: 60 * 60 * 1_000 });
  const fixtureRoot = createOwnedTempDir(FIXTURE_ROOT_PREFIX);
  const DEFAULT_DATA_DIR = path.join(fixtureRoot, "data");
  await fs.mkdir(DEFAULT_DATA_DIR);

  // A launch refuses an agent whose command is neither managed nor on PATH
  // (`agent-tool-missing.ts`). These suites start bridges with fake entrypoints
  // that never run it, so whether this host has the CLIs must not decide them.
  // Last on PATH: a real one still comes first.
  const originalPath = process.env.PATH;
  const agentCliStubs = path.join(fixtureRoot, "agent-cli-stubs");
  await fs.mkdir(agentCliStubs);
  for (const name of ["claude", "codex", "pi"]) {
    await fs.writeFile(path.join(agentCliStubs, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  process.env.PATH = [originalPath, agentCliStubs].filter(Boolean).join(path.delimiter);

  const SETUP_DONE_OSC = "\u001b]9999;setup_done\u0007";

  const SETUP_FAILED_OSC = "\u001b]9999;setup_failed\u0007";

  const TERMINAL_ACTIVITY_SETTLE_TEST_WAIT_MS = 850;

  function terminalSessionResult(value: unknown): {
    sessionId: string;
    created: boolean;
    bootstrapped?: boolean;
  } {
    return value as { sessionId: string; created: boolean; bootstrapped?: boolean };
  }

  /** The raw records `git diff --raw -z` writes for these name-status records. */
  function rawFromNameStatus(nameStatus: string): string {
    const fields = nameStatus.split("\0").slice(0, -1);
    let raw = "";
    for (let index = 0; index < fields.length;) {
      const status = fields[index++]!;
      const paths = fields.slice(index, (index += /^[RC]/.test(status) ? 2 : 1));
      raw += `:100644 100644 1111111 2222222 ${status}\0${paths.join("\0")}\0`;
    }
    return raw;
  }

  function framedContainerGitStatus(nameStatus = "", numstat = "", untracked = ""): string {
    return [
      "\u001eORKESTRATOR_DIFF\u001f",
      Buffer.from(rawFromNameStatus(nameStatus) + numstat).toString("base64"),
      "\u001eORKESTRATOR_UNTRACKED\u001f",
      Buffer.from(untracked).toString("base64"),
      "\u001eORKESTRATOR_END\u001f",
    ].join("");
  }

  async function createTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  // Each context gets its own worktree root, so a command that creates a
  // worktree never reaches the user's real workspaces. It sits under the test
  // preload's temporary root and is created on first use.
  function createWorktreeDir(): string {
    const dir = path.join(
      process.env.ORKESTRATOR_WORKTREE_DIR ?? os.tmpdir(),
      `command-worktrees-${randomUUID()}`,
    );
    tempDirs.push(dir);
    return dir;
  }

  async function reserveFreePort(): Promise<number> {
    const net = await import("node:net");
    return new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        server.close(() => (port ? resolve(port) : reject(new Error("Failed to reserve a port"))));
      });
    });
  }

  function createEnvironment(overrides: Partial<Environment> = {}): Environment {
    return {
      id: "env-local",
      projectId: "project-1",
      name: "Local",
      branch: "feature/local",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      // These pre-created fixture worktrees are explicitly owned outside the
      // context's allocation root, just like environments with a saved root.
      worktreeBaseDir:
        overrides.worktreePath &&
        tempDirs.some(
          (directory) =>
            overrides.worktreePath === directory ||
            overrides.worktreePath?.startsWith(`${directory}${path.sep}`),
        )
          ? path.dirname(overrides.worktreePath)
          : undefined,
      ...overrides,
    };
  }

  /**
   * Assert that an update issued to `StorageService.updateEnvironment` clears the
   * durable agent-launch intent along with both one-shot launch options.
   *
   * Asserting `toEqual({..., initialAgentModel: undefined})` would be vacuous:
   * Bun's `toEqual`/`toContainEqual` ignore properties whose value is `undefined`,
   * so such an assertion passes even when the keys are absent entirely. Key
   * *presence* is the clearing mechanism — `updateEnvironment` only writes a field
   * when `field in updates` (storage/service.ts) — so check the keys explicitly.
   */
  function expectClearsPendingAgentLaunch(update: unknown): void {
    const keys = Object.keys(update as Record<string, unknown>);
    expect(keys).toContain("pendingAgentLaunch");
    expect(keys).toContain("initialAgentModel");
    expect(keys).toContain("initialReasoningEffort");
    expect(keys).toContain("initialPromptAttachments");
    const record = update as Record<string, unknown>;
    expect(record.pendingAgentLaunch).toBe(false);
    expect(record.initialAgentModel).toBeUndefined();
    expect(record.initialReasoningEffort).toBeUndefined();
    expect(record.initialPromptAttachments).toBeUndefined();
  }

  /** The `updateEnvironment` updates recorded for a given status, in order. */
  function updatesWithStatus(
    updates: Record<string, unknown>[],
    status: string,
  ): Record<string, unknown>[] {
    return updates.filter((update) => update.status === status);
  }

  /**
   * A local worktree sitting one commit ahead of `origin/main`, with the round's
   * Git-excluded artifact directory created but empty. Each caller writes only the
   * validation evidence its own scenario needs.
   */
  async function createReviewPackageWorktree(options: {
    packageId: string;
    extraCommittedFiles?: Record<string, Buffer>;
  }): Promise<{
    worktreePath: string;
    artifactDirectory: string;
    baseRef: string;
    headRef: string;
    content: string;
  }> {
    const worktreePath = await createTempDir("ork-electron-generate-package-");
    await execFileAsync("git", ["init", worktreePath]);
    await execFileAsync("git", [
      "-C",
      worktreePath,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    await execFileAsync("git", ["-C", worktreePath, "config", "user.name", "Test"]);
    await fs.writeFile(path.join(worktreePath, "review.txt"), "before\n");
    await execFileAsync("git", ["-C", worktreePath, "add", "review.txt"]);
    await execFileAsync("git", ["-C", worktreePath, "commit", "-m", "base"]);
    await execFileAsync("git", ["-C", worktreePath, "branch", "-M", "main"]);
    const { stdout: baseOutput } = await execFileAsync("git", [
      "-C",
      worktreePath,
      "rev-parse",
      "HEAD",
    ]);
    const baseRef = baseOutput.trim();
    await execFileAsync("git", [
      "-C",
      worktreePath,
      "update-ref",
      "refs/remotes/origin/main",
      baseRef,
    ]);
    await execFileAsync("git", ["-C", worktreePath, "checkout", "-b", "feature/local"]);
    const content = "after\n";
    await fs.writeFile(path.join(worktreePath, "review.txt"), content);
    const extraFiles = Object.entries(options.extraCommittedFiles ?? {});
    const extraNames = extraFiles.map(([name]) => name);
    for (const [name, data] of extraFiles) {
      await fs.writeFile(path.join(worktreePath, name), data);
    }
    await execFileAsync("git", ["-C", worktreePath, "add", "review.txt", ...extraNames]);
    await execFileAsync("git", ["-C", worktreePath, "commit", "-m", "change"]);
    const { stdout: headOutput } = await execFileAsync("git", [
      "-C",
      worktreePath,
      "rev-parse",
      "HEAD",
    ]);
    const artifactDirectory = path.join(
      worktreePath,
      ".orkestrator",
      "review-artifacts",
      options.packageId,
    );
    await fs.mkdir(artifactDirectory, { recursive: true });
    return {
      worktreePath,
      artifactDirectory,
      baseRef,
      headRef: headOutput.trim(),
      content,
    };
  }

  async function withFixedDate<T>(iso: string, fn: () => Promise<T> | T): Promise<T> {
    const RealDate = Date;
    const fixedTime = new RealDate(iso).getTime();

    globalThis.Date = class FixedDate extends RealDate {
      constructor(...args: any[]) {
        if (args.length === 0) {
          super(fixedTime);
        } else if (args.length === 1) {
          super(args[0]);
        } else {
          super(
            args[0],
            args[1],
            args[2] ?? 1,
            args[3] ?? 0,
            args[4] ?? 0,
            args[5] ?? 0,
            args[6] ?? 0,
          );
        }
      }

      static now() {
        return fixedTime;
      }
    } as DateConstructor;

    try {
      return await fn();
    } finally {
      globalThis.Date = RealDate;
    }
  }

  function createContext(
    environmentOrEnvironments: Environment | Environment[],
    options: {
      project?: {
        id: string;
        name: string;
        gitUrl: string;
        localPath: string | null;
        addedAt: string;
        order: number;
      };
      repositoryConfig?: RepositoryConfig;
      /** Whether a local setup command list is approved; every list is by default. */
      setupApproved?: (projectId: string, hash: string) => boolean;
      globalConfig?: Record<string, unknown>;
      cacheAgentModelCatalog?: (
        agent: "claude" | "codex" | "cursor" | "grok",
        models: unknown[],
      ) => Promise<unknown>;
      dataDir?: string;
      worktreeDir?: string;
      /** Shares state with another context, as two callers of one backend do. */
      runtime?: BackendRuntime;
      runtimeOptions?: Omit<BackendRuntimeOptions, "emit">;
    } = {},
  ): {
    context: CommandContext;
    updates: Array<Record<string, unknown>>;
    emitted: Array<{ event: string; payload: unknown }>;
  } {
    const environments = Array.isArray(environmentOrEnvironments)
      ? environmentOrEnvironments
      : [environmentOrEnvironments];
    const repositoryConfig = options.repositoryConfig ?? {
      defaultBranch: "main",
      prBaseBranch: "main",
    };
    const config = {
      version: "1.0.0",
      global: options.globalConfig ?? {},
      repositories: {
        "project-1": repositoryConfig,
      },
    };
    const updates: Array<Record<string, unknown>> = [];
    const emitted: Array<{ event: string; payload: unknown }> = [];
    let kanbanRevision = 0;
    let pipelineRevision = 0;
    let desktopConnections = {
      activeConnectionId: "local",
      connections: [] as Array<Record<string, unknown>>,
    };
    const context = {
      appRoot: "",
      resourceRoot: "",
      worktreeDir: options.worktreeDir ?? createWorktreeDir(),
      environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
      runtime:
        options.runtime ??
        createRuntime((event, payload) => context.emit(event, payload), options.runtimeOptions),
      emit: eventSink((event, payload) => {
        emitted.push({ event, payload });
      }),
      storage: {
        getDataDir: () => options.dataDir ?? DEFAULT_DATA_DIR,
        getBuildPipeline: mock(async () => null),
        kanban: {
          withGitHubCompletionCommentLock: mock(
            async (_pipelineId: string, operation: () => Promise<unknown>) => operation(),
          ),
          getKanbanTasks: mock(async () => []),
          // The PR monitor's ticket lookup (`commands/pr-monitor.ts`) reads the
          // ticket linked to an environment, as `StorageService` answers it,
          // from whatever board `getKanbanTasks` holds, so a test that
          // replaces that mock is still read through.
          findKanbanTaskForEnvironment: mock(async (projectId: string, environmentId: string) => {
            const tasks = await context.storage.kanban.getKanbanTasks(projectId);
            return tasks.find((task) => task.environmentId === environmentId) ?? null;
          }),
          getKanbanTask: mock(async (taskId: string, projectId?: string) => {
            const tasks = await context.storage.kanban.getKanbanTasks(projectId ?? "project-1");
            return tasks.find((task) => task.id === taskId) ?? null;
          }),
          // This double does not track writes, so it never reports a revision
          // as unchanged: every read is a new revision and the PR monitor
          // never reuses a cached ticket lookup.
          kanbanStoreRevision: mock(() => ++kanbanRevision),
          updateKanbanTask: mock(async () => undefined),
          addKanbanComment: mock(async () => undefined),
        },
        // No Linear board links, queued writes or disconnects recorded.
        linear: {
          listLinearPendingComments: mock(async () => []),
          isProjectWriteFenced: mock(() => false),
          listLinearBoardLinks: mock(async () => []),
          getLinearBoardLink: mock(async () => null),
          listLinearRevocations: mock(async () => []),
          mergeLinearRevocations: mock(() => 0),
          mergeLinearBoardLinks: mock(() => 0),
          listLinearMergedLabels: mock(async () => []),
        },
        githubIntent: async () => undefined,
        ensureGitHubIntent: async () => {},
        wakeGitHubDelivery: () => {},
        githubDelivery: {
          read: async () => null,
          serialize: async (work: () => Promise<void>) => work(),
        },
        loadConfig: mock(async () => config),
        // No added agent accounts: every launch uses the host login.
        agentAccounts: {
          loadAgentAccounts: mock(async () => ({ version: 1, accounts: [], active: {} })),
          agentAccountsDirectory: () =>
            path.join(options.dataDir ?? DEFAULT_DATA_DIR, "agent-accounts"),
        },
        saveConfig: mock(async (nextConfig: typeof config) => {
          Object.assign(config, nextConfig);
        }),
        updateRepositoryConfig: mock(async (projectId: string, nextConfig: RepositoryConfig) => {
          config.repositories[projectId as "project-1"] = nextConfig;
          return config;
        }),
        updateRepositorySettings: mock(async (projectId: string, nextConfig: RepositoryConfig) => {
          const current = config.repositories[projectId as "project-1"];
          config.repositories[projectId as "project-1"] = {
            ...nextConfig,
            ...(current?.lastEnvironmentType !== undefined
              ? { lastEnvironmentType: current.lastEnvironmentType }
              : {}),
            ...(current?.lastBuildNetworkAccessMode !== undefined
              ? { lastBuildNetworkAccessMode: current.lastBuildNetworkAccessMode }
              : {}),
            ...(current?.lastBuildIntent !== undefined
              ? { lastBuildIntent: current.lastBuildIntent }
              : {}),
            ...(current?.lastEnvironmentAgentSelection !== undefined
              ? {
                  lastEnvironmentAgentSelection: current.lastEnvironmentAgentSelection,
                }
              : {}),
          };
          return config;
        }),
        patchRepositoryConfig: mock(
          async (projectId: string, updates: Partial<RepositoryConfig>) => {
            config.repositories[projectId as "project-1"] = {
              ...repositoryConfig,
              ...config.repositories[projectId as "project-1"],
              ...updates,
            };
            return config;
          },
        ),
        getDesktopConnections: mock(async () => desktopConnections),
        saveDesktopConnections: mock(async (nextConnections: typeof desktopConnections) => {
          desktopConnections = nextConnections;
        }),
        cacheAgentModelCatalog: mock(
          options.cacheAgentModelCatalog ?? (async () => ({ schemaVersion: 1 as const })),
        ),
        getAgentModelCatalogCache: mock(async () => ({ schemaVersion: 1 as const })),
        getOpenCodeModelCatalog: mock(async () => null),
        environmentIsolation: {
          assignEnvironmentPortBase: mock(async () => 21_000),
        },
        getEnvironment: mock(
          async (environmentId: string) =>
            environments.find((environment) => environment.id === environmentId) ?? null,
        ),
        getEnvironmentsByProject: mock(async (projectId: string) =>
          environments.filter((environment) => environment.projectId === projectId),
        ),
        loadEnvironments: mock(async () => environments),
        readEnvironmentsSnapshot: mock(async () =>
          structuredClone(environments).map((environment) => Object.freeze(environment)),
        ),
        addEnvironment: mock(async (environment: Environment) => {
          environment.order =
            Math.max(
              -1,
              ...environments
                .filter((item) => item.projectId === environment.projectId)
                .map((item) => item.order),
            ) + 1;
          environments.push(environment);
          return environment;
        }),
        updateEnvironment: mock(async (environmentId: string, update: Record<string, unknown>) => {
          const environment = environments.find((candidate) => candidate.id === environmentId);
          if (!environment) throw new Error(`Environment not found: ${environmentId}`);
          updates.push(update);
          Object.assign(environment, update);
          return environment;
        }),
        recordEnvironmentActivity: mock(async (environmentId: string, occurredAt: string) => {
          const activityTime = Date.parse(occurredAt);
          if (!Number.isFinite(activityTime)) {
            throw new Error("occurredAt must be a valid ISO timestamp");
          }
          const environment = environments.find((candidate) => candidate.id === environmentId);
          if (!environment) throw new Error(`Environment not found: ${environmentId}`);
          const previousTime = environment.lastActivityAt
            ? Date.parse(environment.lastActivityAt)
            : Number.NEGATIVE_INFINITY;
          if (Number.isFinite(previousTime) && previousTime >= activityTime) return environment;
          const update = { lastActivityAt: new Date(activityTime).toISOString() };
          updates.push(update);
          Object.assign(environment, update);
          return environment;
        }),
        recordEnvironmentCompletion: mock(async (environmentId: string, occurredAt: string) => {
          const activityTime = Date.parse(occurredAt);
          if (!Number.isFinite(activityTime)) {
            throw new Error("occurredAt must be a valid ISO timestamp");
          }
          const environment = environments.find((candidate) => candidate.id === environmentId);
          if (!environment) throw new Error(`Environment not found: ${environmentId}`);
          const previousTime = environment.lastActivityAt
            ? Date.parse(environment.lastActivityAt)
            : Number.NEGATIVE_INFINITY;
          if (Number.isFinite(previousTime) && previousTime >= activityTime) return environment;
          const update = {
            lastActivityAt: new Date(activityTime).toISOString(),
            hasUnreadWork: true,
          };
          updates.push(update);
          Object.assign(environment, update);
          return environment;
        }),
        removeEnvironment: mock(async (environmentId: string) => {
          const index = environments.findIndex((candidate) => candidate.id === environmentId);
          if (index >= 0) environments.splice(index, 1);
        }),
        removeSessionsByEnvironment: mock(async () => undefined),
        deleteNativeAgentSessionsByEnvironment: mock(async () => undefined),
        deleteMultiReviewWorkflowsByEnvironment: mock(async () => undefined),
        deleteBuildPipelinesByEnvironment: mock(async () => [] as string[]),
        deletePromptQueuesByEnvironment: mock(async () => [] as string[]),
        // Synchronous in `StorageService`; environment deletion calls it unguarded.
        deleteAutoPipelineDraftsByEnvironment: mock(() => undefined),
        deleteComposeDraftsByEnvironment: mock(async () => undefined),
        deleteFileDraftsByEnvironment: mock(async () => undefined),
        deleteAgentHandoffsByEnvironment: mock(async () => [] as string[]),
        deletePaneLayout: mock(async () => undefined),
        listBuildPipelines: mock(async () => []),
        listAllBuildPipelines: mock(async () => []),
        // An environment's pipelines, as `StorageService` answers them, from
        // whatever `listAllBuildPipelines` holds (the PR monitor's ticket
        // fallback and the Linear merged label both read them).
        listBuildPipelinesForEnvironment: mock(async (projectId: string, environmentId: string) =>
          (await context.storage.listAllBuildPipelines()).filter(
            (pipeline) =>
              pipeline.projectId === projectId && pipeline.environmentId === environmentId,
          ),
        ),
        // As `kanbanStoreRevision`: never unchanged, so no lookup is reused.
        buildPipelineStoreRevision: mock(() => ++pipelineRevision),
        getAgentMailSummary: mock(async () => ({ revision: 0, mailboxes: [] })),
        listMultiReviewWorkflows: mock(async () => []),
        getProject: mock(async (projectId: string) => {
          if (options.project) return options.project.id === projectId ? options.project : null;
          return {
            id: "project-1",
            name: "Project",
            gitUrl: "https://github.com/acme/project.git",
            localPath: null,
            addedAt: new Date(0).toISOString(),
            order: 0,
          };
        }),
        getRepositoryConfig: mock(async () => repositoryConfig),
        // Local setup commands count as approved unless a test says otherwise:
        // the trust gate (`setup-approval.ts`) has its own tests.
        setupApprovals: {
          isSetupCommandsApproved: mock(
            (projectId: string, hash: string) => options.setupApproved?.(projectId, hash) ?? true,
          ),
          approveSetupCommands: mock(() => undefined),
        },
        recordEnvironmentAgentAttention: mock(async (environmentId: string) => ({
          environment: environments.find((entry) => entry.id === environmentId),
          recorded: true,
        })),
      },
    } as unknown as CommandContext;

    return { context, updates, emitted };
  }

  // Building the repo costs five git spawns and only one test file reads it, so
  // it is created on first use instead of on every import of this module.
  let localProjectForCreate: Promise<{
    id: string;
    name: string;
    gitUrl: string;
    localPath: string;
    addedAt: string;
    order: number;
  }> | null = null;
  function getLocalProjectForCreate() {
    localProjectForCreate ??= createGitRepoOnBranch("main").then((repoPath) => ({
      id: "project-1",
      name: "Project",
      gitUrl: repoPath,
      localPath: repoPath,
      addedAt: new Date(0).toISOString(),
      order: 0,
    }));
    return localProjectForCreate;
  }

  /**
   * A `fetchedAt` the catalog cache will accept as fresh.
   *
   * `isFreshClaudeModelCatalog` applies a **5-minute** TTL, so a hardcoded absolute
   * date is a time bomb: it reads as fresh only within five minutes of that instant
   * and then fails forever. Keep this relative to now.
   */
  function freshFetchedAt(): string {
    return new Date().toISOString();
  }

  async function writeBridgeEntrypoint(
    appRoot: string,
    bridgeName: "claude-bridge" | "codex-bridge" | "cursor-bridge",
    source: string,
  ): Promise<void> {
    const bridgeDist = path.join(appRoot, "bridges", bridgeName, "dist");
    await fs.mkdir(bridgeDist, { recursive: true });
    await fs.writeFile(path.join(bridgeDist, "index.js"), source);
  }

  async function writeBridgeServer(
    appRoot: string,
    bridgeName: "claude-bridge" | "codex-bridge",
    environmentMarkerPath?: string,
    modelCatalog?: Record<string, unknown>,
    versionMarkerPath?: string,
    /** Records Codex's thread limit, or Claude's background command ceiling. */
    launchLimitMarkerPath?: string,
  ): Promise<void> {
    const bridgeDist = path.join(appRoot, "bridges", bridgeName, "dist");
    await fs.mkdir(bridgeDist, { recursive: true });
    await fs.writeFile(
      path.join(bridgeDist, "index.js"),
      `
      ${FAKE_BRIDGE_STARTUP}
      const http = require("node:http");
      const port = Number(process.env.PORT);
      ${
        environmentMarkerPath
          ? `require("node:fs").writeFileSync(${JSON.stringify(environmentMarkerPath)}, process.env.${bridgeName === "claude-bridge" ? "CLAUDE_CLI_PATH" : "CODEX_PATH"} ?? "");`
          : ""
      }
      ${
        versionMarkerPath
          ? `require("node:fs").writeFileSync(${JSON.stringify(versionMarkerPath)}, process.env.ORKESTRATOR_VERSION ?? "");`
          : ""
      }
      ${
        launchLimitMarkerPath
          ? `require("node:fs").writeFileSync(${JSON.stringify(launchLimitMarkerPath)}, process.env.${bridgeName === "claude-bridge" ? "BASH_MAX_TIMEOUT_MS" : "CODEX_MAX_CONCURRENT_THREADS_PER_SESSION"} ?? "");`
          : ""
      }
      http.createServer((req, res) => {
        if (req.url === "/global/auth-check") {
          res.writeHead(bridgeAuthStatus(req.headers.authorization)).end();
          return;
        }
        if (req.url === "/global/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        ${
          modelCatalog
            ? `if (req.url?.split("?")[0] === "/config/models") {
          res.writeHead(200, {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
          });
          res.end(${JSON.stringify(JSON.stringify(modelCatalog))});
          return;
        }`
            : ""
        }
        res.writeHead(404);
        res.end();
      }).listen(port, "127.0.0.1", announceBridgeReady);
    `,
    );
  }

  /**
   * Stands in for an in-container bridge on a fixed port. `isHealthy` is consulted
   * per request so a test can flip health between the handler's own check and the
   * one inside `startContainerServer`.
   */
  async function startControllableHealthServer(
    port: number,
    isHealthy: () => boolean,
  ): Promise<{ close: () => Promise<void> }> {
    const server = http.createServer((request, response) => {
      response.writeHead(request.url === "/global/health" && isHealthy() ? 200 : 503);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return {
      close: () =>
        new Promise<void>((resolve, reject) => {
          // Dropping keep-alive sockets can already stop the listener, so a
          // "not running" close is success rather than a leaked port.
          server.closeAllConnections();
          server.close((error) =>
            !error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING"
              ? resolve()
              : reject(error),
          );
        }),
    };
  }

  async function startAuthenticatedContainerServer(
    port: number,
    options: {
      isHealthy: () => boolean;
      isAuthorized: (request: http.IncomingMessage) => boolean;
      /** Records OpenCode's directory-scoped status reads (instance warm-up). */
      statusReads?: Array<{ url: string; authorized: boolean }>;
    },
  ): Promise<{ close: () => Promise<void> }> {
    const server = http.createServer((request, response) => {
      if (!options.isHealthy()) {
        // A stopped container process refuses the connection. This lets the
        // production reachability check distinguish it from a live 401.
        request.socket.destroy();
        return;
      }
      if (options.statusReads && request.url?.startsWith("/session/status")) {
        const authorized = options.isAuthorized(request);
        options.statusReads.push({ url: request.url, authorized });
        response.writeHead(authorized ? 200 : 401);
        response.end("{}");
        return;
      }
      if (request.url === "/global/health") {
        const suppliedCredential =
          request.headers.authorization || request.headers["x-orkestrator-claude-token"];
        response.writeHead(suppliedCredential && !options.isAuthorized(request) ? 401 : 200);
        response.end();
        return;
      }
      if (request.url === "/global/auth-check") {
        response.writeHead(options.isAuthorized(request) ? 200 : 401);
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return {
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) =>
            !error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING"
              ? resolve()
              : reject(error),
          );
        }),
    };
  }

  function readTestCredential(file: string): string {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }

  async function requestOk(
    port: number,
    requestPath: string,
    headers?: Record<string, string>,
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const request = http.get(
        {
          host: "127.0.0.1",
          port,
          path: requestPath,
          timeout: 2_000,
          headers,
        },
        (response) => {
          response.resume();
          resolve((response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300);
        },
      );
      request.once("timeout", () => {
        request.destroy(new Error("request timed out"));
      });
      request.once("error", reject);
    });
  }

  async function runGit(cwd: string, args: string[]): Promise<void> {
    await execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  }

  async function gitOutput(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, { cwd });
    return stdout.trim();
  }

  // A committed worktree whose `origin` has `main` costs ten Git processes (a
  // bare init and a push among them). It is built once per file outside the
  // per-test temporary directories and copied per test, so every test still
  // owns an independent repository and remote.
  let gitWorktreeTemplate: Promise<string> | undefined;

  async function createGitWorktreeWithOrigin(): Promise<{ worktree: string; remote: string }> {
    gitWorktreeTemplate ??= buildGitWorktreeWithOrigin(
      path.join(fixtureRoot, "git-worktree-template"),
    ).catch((error: unknown) => {
      gitWorktreeTemplate = undefined;
      throw error;
    });
    const templateRoot = await gitWorktreeTemplate;
    const root = await createTempDir("ork-electron-git-");
    await fs.cp(templateRoot, root, { recursive: true });
    // The worktree's `origin` is an absolute path; point it at this copy's remote.
    const configPath = path.join(root, "worktree", ".git", "config");
    const config = await fs.readFile(configPath, "utf8");
    if (!config.includes(templateRoot)) {
      throw new Error("The template worktree config no longer names its origin path");
    }
    await fs.writeFile(configPath, config.replaceAll(templateRoot, root));
    return { worktree: path.join(root, "worktree"), remote: path.join(root, "origin.git") };
  }

  async function buildGitWorktreeWithOrigin(root: string): Promise<string> {
    const remote = path.join(root, "origin.git");
    const worktree = path.join(root, "worktree");

    await fs.mkdir(root, { recursive: true });
    await runGit(root, ["init", "--bare", remote]);
    await fs.mkdir(worktree, { recursive: true });
    await runGit(worktree, ["init"]);
    await runGit(worktree, ["checkout", "-b", "main"]);
    await runGit(worktree, ["config", "user.name", "Test User"]);
    await runGit(worktree, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(worktree, "tracked.txt"), "base\n");
    await runGit(worktree, ["add", "tracked.txt"]);
    await runGit(worktree, ["commit", "-m", "base"]);
    await runGit(worktree, ["remote", "add", "origin", remote]);
    await runGit(worktree, ["push", "-u", "origin", "main"]);

    return root;
  }

  // Points the Codex lookup at empty managed/resource roots so it falls back to the
  // fake `codex` on PATH instead of a cached or legacy packaged binary.
  async function isolateCodexBinaryLookup(context: CommandContext): Promise<void> {
    const root = await createTempDir("ork-codex-root-");
    context.appRoot = root;
    context.resourceRoot = root;
    context.toolchainBinDir = root;
  }

  async function createGitRepoOnBranch(branch: string): Promise<string> {
    const repo = await createTempDir("ork-electron-rename-repo-");
    await runGit(repo, ["init"]);
    await runGit(repo, ["checkout", "-b", branch]);
    await fs.writeFile(path.join(repo, "tracked.txt"), "base\n");
    await runGit(repo, ["add", "tracked.txt"]);
    await runGit(repo, ["commit", "-m", "base"]);
    return repo;
  }

  async function currentGitBranch(repo: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", repo, "branch", "--show-current"]);
    return stdout.trim();
  }

  async function currentGitCommit(repo: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"]);
    return stdout.trim();
  }

  // `git config --get` exits non-zero for a key that is not set, and an absent
  // upstream is exactly what these tests assert, so a missing key reads as "".
  async function configuredGitUpstream(
    repo: string,
    branch: string,
  ): Promise<{
    remote: string;
    merge: string;
  }> {
    return {
      remote: await gitOutput(repo, ["config", "--get", `branch.${branch}.remote`]).catch(() => ""),
      merge: await gitOutput(repo, ["config", "--get", `branch.${branch}.merge`]).catch(() => ""),
    };
  }

  async function configuredGitPushBehaviour(repo: string): Promise<{
    pushDefault: string;
    autoSetupRemote: string;
  }> {
    return {
      pushDefault: await gitOutput(repo, ["config", "--get", "push.default"]).catch(() => ""),
      autoSetupRemote: await gitOutput(repo, ["config", "--get", "push.autoSetupRemote"]).catch(
        () => "",
      ),
    };
  }

  // The start path records the canonical root (`validateWorktreeLocation`), so
  // a root under a symlink such as macOS `/tmp` or `/var/folders` appears in
  // storage under its real path.
  function expectedManagedWorktreePath(
    context: CommandContext,
    projectName: string,
    branch: string,
  ): string {
    return path.join(canonicalWorktreePath(context.worktreeDir!), `${projectName}-${branch}`);
  }

  async function expectLocalWorktreeRolledBack(
    projectPath: string,
    worktreePath: string,
    branch: string,
  ): Promise<void> {
    expect(existsSync(worktreePath)).toBe(false);

    const { stdout: branches } = await execFileAsync("git", [
      "-C",
      projectPath,
      "branch",
      "--list",
      branch,
    ]);
    expect(branches.trim()).toBe("");

    const { stdout: worktrees } = await execFileAsync("git", [
      "-C",
      projectPath,
      "worktree",
      "list",
      "--porcelain",
    ]);
    expect(worktrees).not.toContain(worktreePath);
  }

  // Stub `codex` that writes the requested slug JSON to the --output-last-message path.
  function codexSlugScript(slug: string): string {
    return `#!/bin/sh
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
printf '%s\\n' '{"slug":"${slug}"}' > "$out"
`;
  }

  async function withFakeDocker(
    scriptBody: string,
    run: (logs: { all: string; rm: string; exec: string; home: string }) => Promise<void>,
    // Starting a container syncs the host's Claude Code credential into it. On
    // macOS that reads the login Keychain; everywhere else — and on macOS whenever
    // the Keychain lookup fails — it reads `~/.claude/.credentials.json`. Stubbing
    // only `security` would leave that second path pointed at the developer's real
    // home, so `HOME` is redirected too (see below). Exit 1 is what `security`
    // reports for a missing item, so the default stub falls through to the (empty)
    // fake home and the lookup yields nothing on every platform.
    securityScriptBody = "#!/bin/sh\nexit 1\n",
    // Contents to seed at `$HOME/.claude/.credentials.json` in the fake home.
    // Supplying this is how a test exercises the non-darwin resolution path.
    claudeCredentialsOnDisk?: string,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-fake-docker-");
    const binDir = path.join(root, "bin");
    const home = path.join(root, "home");
    const all = path.join(root, "docker.log");
    const rm = path.join(root, "docker-rm.log");
    const exec = path.join(root, "docker-exec.log");
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const scenario = path.join(binDir, "docker-scenario");
    await fs.writeFile(scenario, scriptBody);
    await fs.chmod(scenario, 0o755);
    // Most command fixtures model an image from before the later capabilities.
    // Their ad-hoc Docker scripts do not answer the boot probe, so this answers
    // it with a ready record for the current boot instead of letting empty
    // output bypass production readiness checks. New containers do need staged inputs, so the image is
    // resolved and declares that one capability unless the scenario refuses. Only
    // a real image id gets a manifest: a scenario's placeholder stays unreadable.
    const manifestArchive = await imageManifestArchive(root);
    // Cached by image id, and another fixture may have answered for this id.
    resetImageManifestCache();
    await fs.writeFile(
      path.join(binDir, "docker"),
      `#!/bin/sh
case "$*" in
  *boot-status.json*) printf '%s\\n1\\n' '${READY_BOOT_RECORD}'; exit 0 ;;
  "image inspect --format"*)
    answer=$('${scenario}' "$@") || { status=$?; printf '%s' "$answer"; exit $status; }
    case "$answer" in
      sha256:*) printf '%s\\n' "$answer" ;;
      *) printf '%s\\t[]\\tamd64\\n' '${FIXTURE_IMAGE_ID}' ;;
    esac
    exit 0 ;;
  create\\ *manifest-probe*sha256:*) printf 'manifest-probe\\n'; exit 0 ;;
  cp\\ manifest-probe:*) cat '${manifestArchive}'; exit 0 ;;
  "rm -f manifest-probe") exit 0 ;;
esac
exec '${scenario}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "docker"), 0o755);
    await fs.writeFile(path.join(binDir, "security"), securityScriptBody);
    await fs.chmod(path.join(binDir, "security"), 0o755);
    if (claudeCredentialsOnDisk !== undefined) {
      await fs.mkdir(path.join(home, ".claude"), { recursive: true });
      await fs.writeFile(path.join(home, ".claude", ".credentials.json"), claudeCredentialsOnDisk);
    }

    const originalPath = process.env.PATH;
    const originalHome = process.env.HOME;
    const originalAgentTestHostHome = process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME;
    const originalAgentTestClaudeConfigDir =
      process.env.ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR;
    const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const originalDockerLog = process.env.FAKE_DOCKER_LOG;
    const originalDockerRmLog = process.env.FAKE_DOCKER_RM_LOG;
    const originalDockerExecLog = process.env.FAKE_DOCKER_EXEC_LOG;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    // Bun caches `os.homedir()`, so set the explicit agent-test host-home override
    // as well as HOME. This keeps developer credentials out of fake-docker logs and
    // makes every home-derived path in these tests hermetic.
    process.env.HOME = home;
    // Bun caches `os.homedir()` on some versions, so changing HOME alone is
    // not a reliable credential boundary. Pin the explicit host paths consumed
    // by `resolveContainerClaudeCredentials` and keep an inherited Claude
    // config override from escaping the fixture home.
    process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = home;
    process.env.ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR = path.join(home, ".claude");
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.FAKE_DOCKER_LOG = all;
    process.env.FAKE_DOCKER_RM_LOG = rm;
    process.env.FAKE_DOCKER_EXEC_LOG = exec;

    try {
      await run({ all, rm, exec, home });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalAgentTestHostHome === undefined) {
        delete process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME;
      } else {
        process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = originalAgentTestHostHome;
      }
      if (originalAgentTestClaudeConfigDir === undefined) {
        delete process.env.ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR;
      } else {
        process.env.ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR =
          originalAgentTestClaudeConfigDir;
      }
      if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
      if (originalDockerLog === undefined) delete process.env.FAKE_DOCKER_LOG;
      else process.env.FAKE_DOCKER_LOG = originalDockerLog;
      if (originalDockerRmLog === undefined) delete process.env.FAKE_DOCKER_RM_LOG;
      else process.env.FAKE_DOCKER_RM_LOG = originalDockerRmLog;
      if (originalDockerExecLog === undefined) delete process.env.FAKE_DOCKER_EXEC_LOG;
      else process.env.FAKE_DOCKER_EXEC_LOG = originalDockerExecLog;
    }
  }

  /** Puts a `git` on PATH that prints `output` for `subcommand` and still exits 0. */
  async function withFakeGitSubcommandOutput(
    subcommand: string,
    output: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-fake-git-output-");
    const binDir = path.join(root, "bin");
    const { stdout } = await execFileAsync("which", ["git"]);
    const realGit = stdout.trim().replaceAll("'", "'\\''");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '${subcommand.replaceAll("'", "'\\''")}' ]; then
    printf '%s\\n' '${output.replaceAll("'", "'\\''")}'
    exit 0
  fi
done
exec '${realGit}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "git"), 0o755);

    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      await run();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  }

  /**
   * Provides a `base64` that understands GNU's `-w0`, so the container script can be
   * run on a developer machine. macOS base64 rejects the flag but never wraps, and
   * GNU base64 wraps at 76 columns without it, so each needs opposite handling.
   */
  async function withGnuBase64Shim(run: (env: NodeJS.ProcessEnv) => Promise<void>): Promise<void> {
    const root = await createTempDir("ork-electron-base64-shim-");
    const binDir = path.join(root, "bin");
    const { stdout } = await execFileAsync("which", ["base64"]);
    const realBase64 = stdout.trim().replaceAll("'", "'\\''");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(binDir, "base64"),
      `#!/bin/sh
if printf '' | '${realBase64}' -w0 >/dev/null 2>&1; then
  exec '${realBase64}' "$@"
fi
if [ "$1" = "-w0" ]; then shift; fi
exec '${realBase64}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "base64"), 0o755);

    await run({ ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` });
  }

  /**
   * Records every `git` invocation containing `subcommand` and forwards it to the
   * real git, so a test can assert that a subcommand was - or was not - reached.
   */
  async function withGitSubcommandLog(
    subcommand: string,
    run: (logPath: string) => Promise<void>,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-git-log-");
    const binDir = path.join(root, "bin");
    const logPath = path.join(root, "git-invocations.log");
    const { stdout } = await execFileAsync("which", ["git"]);
    const realGit = stdout.trim().replaceAll("'", "'\\''");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '${subcommand.replaceAll("'", "'\\''")}' ]; then
    printf '%s\\n' "$*" >> '${logPath.replaceAll("'", "'\\''")}'
    break
  fi
done
exec '${realGit}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "git"), 0o755);

    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      await run(logPath);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  }

  async function withFailingGitSubcommand(
    subcommand: string,
    run: () => Promise<void>,
    message = `forced ${subcommand} failure`,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-fake-git-");
    const binDir = path.join(root, "bin");
    const { stdout } = await execFileAsync("which", ["git"]);
    const realGit = stdout.trim().replaceAll("'", "'\\''");
    await fs.mkdir(binDir, { recursive: true });
    const escapedMessage = message.replaceAll("'", "'\\''");
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '${subcommand.replaceAll("'", "'\\''")}' ]; then
    printf '%s\\n' '${escapedMessage}' >&2
    exit 42
  fi
done
exec '${realGit}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "git"), 0o755);

    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      await run();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  }

  /**
   * Run with a `git` shim whose `case` body decides, per invocation, what to do
   * with the joined arguments in `$*`. Each branch may run `real_git "$@"` first,
   * which is how a test reproduces a command that took effect and still reported
   * failure (a timeout, a killed `docker exec`). Anything the body does not match
   * falls through to the real git.
   */
  async function withGitArgumentStub(caseBody: string, run: () => Promise<void>): Promise<void> {
    const root = await createTempDir("ork-electron-git-stub-");
    const binDir = path.join(root, "bin");
    const { stdout } = await execFileAsync("which", ["git"]);
    const realGit = stdout.trim().replaceAll("'", "'\\''");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh
real_git() {
  '${realGit}' "$@"
}
case "$*" in
${caseBody}
esac
exec '${realGit}' "$@"
`,
    );
    await fs.chmod(path.join(binDir, "git"), 0o755);

    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      await run();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  }

  async function withFakeGh(
    scriptBody: string,
    run: (logPath: string) => Promise<void>,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-fake-gh-");
    const binDir = path.join(root, "bin");
    const log = path.join(root, "gh.log");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, "gh"), scriptBody);
    await fs.chmod(path.join(binDir, "gh"), 0o755);

    const originalPath = process.env.PATH;
    const originalGhLog = process.env.FAKE_GH_LOG;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    process.env.FAKE_GH_LOG = log;

    try {
      await run(log);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalGhLog === undefined) delete process.env.FAKE_GH_LOG;
      else process.env.FAKE_GH_LOG = originalGhLog;
    }
  }

  async function withFakeCodex(
    scriptBody: string,
    run: (logPath: string) => Promise<void>,
  ): Promise<void> {
    const root = await createTempDir("ork-electron-fake-codex-");
    const binDir = path.join(root, "bin");
    const log = path.join(root, "codex.log");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, "codex"), scriptBody);
    await fs.chmod(path.join(binDir, "codex"), 0o755);

    const originalPath = process.env.PATH;
    const originalCodexLog = process.env.FAKE_CODEX_LOG;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    process.env.FAKE_CODEX_LOG = log;

    try {
      await run(log);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalCodexLog === undefined) delete process.env.FAKE_CODEX_LOG;
      else process.env.FAKE_CODEX_LOG = originalCodexLog;
    }
  }

  function expectedLocalShellPath(): string {
    const configuredShell = process.env.SHELL?.trim();
    if (configuredShell && path.isAbsolute(configuredShell) && existsSync(configuredShell)) {
      return configuredShell;
    }
    return (
      ["/bin/zsh", "/bin/bash", "/bin/sh"].find((candidate) => existsSync(candidate)) ??
      configuredShell ??
      "zsh"
    );
  }

  const ASYNC_TEST_WAIT_TIMEOUT_MS = 10_000;

  /**
   * Per-test hang watchdog for the tests that use the wait helpers below.
   *
   * It matches the shared preload's default (`tests/default-test-timeout.ts`,
   * 60s) rather than undercutting it: a test here runs real subprocesses
   * (`spawnSync` bash, git, fake docker), and a host saturated by the aggregate
   * can spend a 30s budget on process startup alone. It still fails a test that
   * is stuck, and does not decide what a test asserts.
   */
  const ASYNC_TEST_BUDGET_MS = 60_000;

  async function waitForPtyProcessCount(
    count: number,
    timeoutMs = ASYNC_TEST_WAIT_TIMEOUT_MS,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (ptyProcesses.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for ${count} PTY process(es), saw ${ptyProcesses.length}`);
  }

  async function waitForCondition(
    condition: () => boolean,
    description: string,
    timeoutMs = ASYNC_TEST_WAIT_TIMEOUT_MS,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  function isProcessRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }

  /**
   * A child that never exits. `pid` must come from `fakePid(...)`: a plausible
   * pid could name a live process on this host if the child ever reached real
   * termination.
   */
  function createFakeChild(pid: number): ChildProcessWithoutNullStreams {
    if (pid < FAKE_PID_BASE) {
      throw new RangeError(`createFakeChild needs a fakePid(...) pid, got ${pid}`);
    }
    return {
      pid,
      exitCode: null,
      signalCode: null,
      kill: mock(() => true),
    } as unknown as ChildProcessWithoutNullStreams;
  }

  function createDeferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  } {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  /** Registry owner of the default fixture data directory. */
  const FIXTURE_DOCKER_OWNER = dockerOwnerNamespace(DEFAULT_DATA_DIR);
  /**
   * Shell lines answering the lifecycle ownership probe (`owner\tstatus\tapp\tid`)
   * for any container as owned by `owner` and in `state`. Insert them after a
   * fake's logging line; other `inspect` formats fall through to the fake.
   */
  const ownedContainerInspect = (owner = FIXTURE_DOCKER_OWNER, state = "running") =>
    `if [ "$1" = "inspect" ]; then
  case "$*" in
    *'{{.State.Running}}'*)
      printf '%s\\n' '${state === "running" ? "true" : "false"}'
      exit 0
      ;;
    *'index .Config.Labels "orkestrator-owner"'*)
      printf '%s\\t%s\\torkestrator-v2\\t%s\\n' '${owner}' '${state}' "$4"
      exit 0
      ;;
  esac
fi`;

  // Fake `docker` that reports the container as running and succeeds on exec,
  // returning a deterministic HEAD commit for `git rev-parse`.
  const RUNNING_CONTAINER_DOCKER_SCRIPT = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
${ownedContainerInspect()}
if [ "$1" = "inspect" ]; then
  printf 'running\\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
  case "$*" in
    *ORKESTRATOR_SETUP_CAPABILITIES*)
      printf '\\036ORKESTRATOR_PREPARE_SUPPORTED\\037'
      exit 0
      ;;
    *--prepare-only*)
      printf '\\036ORKESTRATOR_PREPARE_OK\\037'
      exit 0
      ;;
    *rev-parse*)
      printf '1111111111111111111111111111111111111111\\n'
      ;;
  esac
  exit 0
fi
exit 0
`;

  // Bun captures a hook's budget when registered. Callers configure their file
  // timeout only after this factory returns, so give teardown its own budget
  // for the bounded queue drain and the existing owned-process shutdown grace.
  afterEach(async () => {
    try {
      for (const retire of retireLocalServerHooks.splice(0)) retire();
      // A test can leave a deliberately blocked lifecycle operation behind.
      // Bound only its queue drain so owned children are still terminated and
      // the finally cleanup can release every runtime and fixture directory.
      await shutdownLocalServers({ operationDrainTimeoutMs: 1_000 });
    } finally {
      setAgentSkillsHomeForTesting(undefined);
      // Commands like set_environment_pr arm PR monitoring as a side effect;
      // shutting each runtime down drops those entries, so a scheduled poll
      // cannot spawn `gh` against a fixture worktree later in the run.
      shutdownRuntimes();
      resetLocalServerHooks();
      await Promise.all(
        tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
      );
      ptySpawn.mockClear();
      ptyProcesses.splice(0);
    }
  }, ASYNC_TEST_BUDGET_MS);

  afterAll(async () => {
    try {
      const commands = createCommandRegistry();
      await commands.get("stop_local_codex_server_cmd")?.(
        { environmentId: "env-local" },
        createContext(createEnvironment()).context,
      );
    } finally {
      shutdownRuntimes();
      if (originalDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = originalDockerHost;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalLocalServerPoll === undefined) delete process.env[LOCAL_SERVER_POLL_OVERRIDE_ENV];
      else process.env[LOCAL_SERVER_POLL_OVERRIDE_ENV] = originalLocalServerPoll;
      cancelScheduledEnvironmentCleanup(DEFAULT_DATA_DIR);
      closeEnvironmentCleanupStorage(DEFAULT_DATA_DIR);
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  return {
    APP_SLUG,
    APP_VERSION,
    ASYNC_TEST_BUDGET_MS,
    ASYNC_TEST_WAIT_TIMEOUT_MS,
    CONTAINER_UNTRACKED_STATS_SCANNER,
    CommandFailedError,
    GitRemoteTimeoutError,
    ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES,
    EnvironmentLifecycleTaskTracker,
    getLocalProjectForCreate,
    RUNNING_CONTAINER_DOCKER_SCRIPT,
    FIXTURE_DOCKER_OWNER,
    ownedContainerInspect,
    SETUP_DONE_OSC,
    SETUP_FAILED_OSC,
    TERMINAL_ACTIVITY_SETTLE_TEST_WAIT_MS,
    UNATTENDED_AGENT_INTERACTION_POLICY,
    afterAll,
    afterEach,
    codexSlugScript,
    commandTesting,
    configuredGitPushBehaviour,
    configuredGitUpstream,
    createCommandRegistry,
    environmentBranchBase,
    createContext,
    createDeferred,
    createRuntime,
    createEnvironment,
    createFakeChild,
    createGitRepoOnBranch,
    createGitWorktreeWithOrigin,
    createHash,
    createReviewPackageWorktree,
    createTempDir,
    currentGitBranch,
    currentGitCommit,
    describe,
    dockerOwnerNamespace,
    execFile,
    execFileAsync,
    existsSync,
    expect,
    expectClearsPendingAgentLaunch,
    expectLocalWorktreeRolledBack,
    expectedLocalShellPath,
    expectedManagedWorktreePath,
    framedContainerGitStatus,
    freshFetchedAt,
    fs,
    gitOutput,
    http,
    isImmutableCommitRef,
    isPersistedReviewPackage,
    isReviewPackageReference,
    isPaneLayoutRevisionConflict,
    isProcessRunning,
    isolateCodexBinaryLookup,
    liveDockerTest,
    mock,
    os,
    paneLayoutRevisionConflictMessage,
    path,
    pathToFileURL,
    promisify,
    ptyProcesses,
    ptySpawn,
    randomUUID,
    readFileSync,
    readTestCredential,
    requestOk,
    reserveFreePort,
    resolveBrowserOpenCommand,
    resolveFileManagerRevealCommands,
    runGit,
    scheduleMergeCleanupRecovery,
    setAgentSkillsHomeForTesting,
    localServerHooks,
    shutdownLocalServers,
    spawnCommand,
    spawnSync,
    spyOn,
    startAuthenticatedContainerServer,
    startControllableHealthServer,
    tempDirs,
    terminalSessionResult,
    test,
    toClientEnvironment,
    updatesWithStatus,
    waitForCondition,
    waitForPtyProcessCount,
    withFailingGitSubcommand,
    withFakeCodex,
    withFakeDocker,
    withFakeGh,
    withFakeGitSubcommandOutput,
    withFixedDate,
    withGitArgumentStub,
    withGitSubcommandLog,
    withGnuBase64Shim,
    writeBridgeEntrypoint,
    writeBridgeServer,
  };
}

export type {
  ChildProcessWithoutNullStreams,
  CommandContext,
  Environment,
  MockPtyProcess,
  PtyExitEvent,
  RepositoryConfig,
};
