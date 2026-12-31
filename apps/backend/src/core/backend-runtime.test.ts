import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agentAccountLoginProgress, cancelAgentAccountLogin } from "./agent-accounts/accounts.js";
import { claudeLoginHandoff } from "./agent-accounts/containers.js";
import { contextUsageWithPlanUsage } from "./plan-usage/cache.js";
import { BackendRuntime } from "./backend-runtime.js";
import { OrkestratorBackend } from "./index.js";
import { dockerOwnerNamespace } from "./containers/ownership.js";
import type { CommandContext } from "./commands/context.js";
import { createCommandRegistry } from "./commands/registry.js";
import { EnvironmentLifecycleTaskTracker } from "./environments/lifecycle-tasks.js";
import type { PtyProcess } from "./pty.js";
import type { StorageService } from "./storage/service.js";
import type { DockerCleanupGrant } from "./containers/cleanup-grants.js";
import type { CursorSdkLoginHandle } from "./cursor-sdk-bridge.js";
import { beginAgentAccountLogin, type AgentAccountLoginHandle } from "./agent-accounts/login.js";
import type { runCommand } from "./shell.js";
import type { KanbanTask } from "./storage/shared.js";
import { TmuxBackend } from "./tmux/backend.js";
import { TmuxSession } from "./tmux/session-manager.js";
import type { ContainerUsageSnapshot } from "@orkestrator/protocol/container-resources";
import type { OpenCodeProviderAuthSnapshot } from "@orkestrator/protocol/opencode-provider-auth";
import type { PlanUsageSnapshot } from "@orkestrator/protocol/plan-usage";

/**
 * Two backends in one process own separate state: whatever one registers is
 * invisible to the other (docs/architecture/backend-runtime.md).
 */

/** A promise and its resolver, for work held in flight. */
function held<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const runtimes: BackendRuntime[] = [];

function createRuntime(
  options: ConstructorParameters<typeof BackendRuntime>[0] = {
    emit: () => undefined,
  },
): BackendRuntime {
  const runtime = new BackendRuntime(options);
  runtimes.push(runtime);
  return runtime;
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.shutdown();
});

function fakePty(): PtyProcess & { writes: string[] } {
  const writes: string[] = [];
  return {
    pid: fakePid(4242),
    writes,
    write: (data: string) => writes.push(data),
    resize: () => undefined,
    kill: mock(() => undefined),
    terminate: async () => true,
  } as unknown as PtyProcess & { writes: string[] };
}

function fakeChild(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), {
    pid: fakePid(5151),
    killed: false,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcessWithoutNullStreams;
}

function contextFor(runtime: BackendRuntime): CommandContext {
  return {
    storage: {} as StorageService,
    emit: () => undefined,
    appRoot: "",
    resourceRoot: "",
    environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    runtime,
  };
}

describe("two BackendRuntimes in one process", () => {
  test("a terminal registered in one backend is invisible to the other's commands", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const commands = createCommandRegistry();
    const call = async (name: string, args: Record<string, unknown>, context: CommandContext) =>
      commands.get(name)!(args, context);
    const pty = fakePty();
    first.terminals.rememberSession("env-1:terminal", {
      kind: "local",
      environmentId: "env-1",
      cols: 80,
      rows: 24,
    });
    first.terminals.registerProcess("env-1:terminal", pty);
    first.terminals.appendOutput("env-1:terminal", "hello");

    expect(await call("list_terminal_sessions", {}, contextFor(first))).toEqual(["env-1:terminal"]);
    expect(await call("list_terminal_sessions", {}, contextFor(second))).toEqual([]);

    expect(
      await call("terminal_write", { sessionId: "env-1:terminal", data: "ls" }, contextFor(second)),
    ).toEqual({ delivered: false });
    expect(pty.writes).toEqual([]);
    expect(
      await call("get_terminal_output_buffer", { sessionId: "env-1:terminal" }, contextFor(second)),
    ).toBe("");
    expect(
      await call("get_terminal_output_buffer", { sessionId: "env-1:terminal" }, contextFor(first)),
    ).toBe("hello");

    // Closing every terminal of the environment in one backend leaves the
    // other's untouched, and vice versa.
    second.terminals.cleanupSessionsForEnvironment("env-1");
    expect(first.terminals.hasProcess("env-1:terminal")).toBe(true);
    first.terminals.cleanupSessionsForEnvironment("env-1");
    expect(first.terminals.hasProcess("env-1:terminal")).toBe(false);
  });

  test("a local server owned by one backend is invisible to the other", async () => {
    const terminated: string[] = [];
    const first = createRuntime({
      emit: () => undefined,
      localServers: {
        terminateProcessTree: async (child) => {
          terminated.push(String(child.pid));
          return true;
        },
      },
    });
    const second = createRuntime({
      emit: () => undefined,
      localServers: {
        terminateProcessTree: async (child) => {
          terminated.push(`second:${child.pid}`);
          return true;
        },
      },
    });
    const child = fakeChild();
    first.localServers.adoptProcess("codex:env-1", child, {
      workingDirectory: "/work/env-1",
      accountId: "account-a",
    });
    first.localServers.recordBridgeToken("codex", "env-1", "token-a");

    expect(first.localServers.process("codex:env-1")).toBe(child);
    expect(second.localServers.process("codex:env-1")).toBeUndefined();
    expect(second.localServers.processCount()).toBe(0);
    expect(second.localServers.bridgeToken("codex", "env-1")).toBeUndefined();
    expect(second.localServers.isAccountInUse("codex", "account-a")).toBe(false);
    expect(first.localServers.isAccountInUse("codex", "account-a")).toBe(true);

    // Shutting one backend down neither closes the other's admission nor
    // terminates a process it does not own.
    await second.localServers.shutdown();
    expect(second.localServers.isShuttingDown()).toBe(true);
    expect(first.localServers.isShuttingDown()).toBe(false);
    expect(terminated).toEqual([]);
    expect(first.localServers.process("codex:env-1")).toBe(child);

    await first.localServers.shutdown();
    expect(terminated).toEqual([String(fakePid(5151))]);
    expect(first.localServers.processCount()).toBe(0);
    expect(first.localServers.bridgeToken("codex", "env-1")).toBeUndefined();
  });

  test("environment operations and their guards are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();

    expect(first.environments.beginDelete("env-1")).toBe(true);
    expect(() => first.environments.assertNotDeleting("env-1")).toThrow(
      "Environment is being deleted: env-1",
    );
    expect(() => second.environments.assertNotDeleting("env-1")).not.toThrow();
    expect(second.environments.beginDelete("env-1")).toBe(true);

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tasks = new EnvironmentLifecycleTaskTracker();
    const queued = first.environments.enqueueLifecycleOperation("env-1", tasks, () => held);
    expect(first.environments.hasLifecycleWork("env-1")).toBe(true);
    expect(second.environments.hasLifecycleWork("env-1")).toBe(false);
    release();
    await queued;
  });

  test("the replacement and move fence is per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const commands = createCommandRegistry();

    let finishReplacement!: () => void;
    const replacement = first.environments.fence.withReplacement(
      "env-1",
      () => new Promise<void>((resolve) => (finishReplacement = resolve)),
    );
    expect(() => first.environments.fence.beginAgentWork("env-1")).toThrow("being rebuilt");
    second.environments.fence.beginAgentWork("env-1")();
    finishReplacement();
    await replacement;
    first.environments.fence.beginAgentWork("env-1")();

    expect(first.environments.fence.beginMove("env-1")).toBe(true);
    expect(() => first.environments.fence.beginMutation("env-1")).toThrow("being moved");
    second.environments.fence.beginMutation("env-1")();
    // The command surface reads the fence of the backend it runs in: a shell
    // in the moving folder is refused by the first backend only.
    const open = (runtime: BackendRuntime) =>
      commands.get("create_local_terminal_session")!(
        { environmentId: "env-1" },
        {
          ...contextFor(runtime),
          storage: { getEnvironment: async () => null } as unknown as StorageService,
        },
      );
    await expect(open(first)).rejects.toThrow("being moved");
    await expect(open(second)).rejects.not.toThrow("being moved");
    first.environments.fence.endMove("env-1");
    expect(second.environments.fence.beginMove("env-1")).toBe(true);
    second.environments.fence.endMove("env-1");
  });

  test("host OpenCode starts take turns within one backend only", async () => {
    const first = createRuntime();
    const second = createRuntime();

    const releaseFirst = await first.localServers.openCode2.startGate.acquire();
    // The other backend's turn is not held behind this one.
    const releaseSecond = await second.localServers.openCode2.startGate.acquire();
    let queued = false;
    const next = first.localServers.openCode2.startGate.acquire().then((release) => {
      queued = true;
      return release;
    });
    await Bun.sleep(5);
    expect(queued).toBe(false);
    releaseFirst();
    (await next)();
    releaseSecond();
  });

  test("Pi catalogue probes and the container-state snapshot are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();

    let probes = 0;
    const emptyProbe = async () => {
      probes += 1;
      return [];
    };
    expect(await first.localServers.piCatalog.discover(false, emptyProbe)).toEqual([]);
    // The first backend backs off after its empty probe; the second still probes.
    expect(await first.localServers.piCatalog.discover(false, emptyProbe)).toEqual([]);
    expect(probes).toBe(1);
    await second.localServers.piCatalog.discover(false, emptyProbe);
    expect(probes).toBe(2);
    expect(first.localServers.piCatalog.nextProbeKey()).toBe("pi:catalog-seed:1");
    expect(second.localServers.piCatalog.nextProbeKey()).toBe("pi:catalog-seed:1");

    let fetches = 0;
    const fetchStates = async () => {
      fetches += 1;
      return new Map();
    };
    const snapshot = first.containerStates.read("legacy", fetchStates);
    expect(first.containerStates.read("legacy", fetchStates)).toBe(snapshot);
    expect(fetches).toBe(1);
    expect(second.containerStates.read("legacy", fetchStates)).not.toBe(snapshot);
    expect(fetches).toBe(2);
    second.containerStates.invalidate();
    expect(first.containerStates.read("legacy", fetchStates)).toBe(snapshot);
    expect(fetches).toBe(2);
  });

  test("terminal history and terminal account homes are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const dataDir = await mkdtemp(path.join(tmpdir(), "ork-runtime-history-"));
    try {
      const historyId = first.terminals.history.configure({
        sessionId: "env-1:terminal",
        dataDir,
        stableIdentity: "env-1:tab-1",
        cols: 80,
        rows: 24,
      });
      expect(historyId).not.toBeNull();
      expect(first.terminals.history.stats().configurations).toBe(1);
      expect(second.terminals.history.stats().configurations).toBe(0);
      expect(await second.terminals.history.page("env-1:terminal")).toBeNull();

      first.terminals.recordAccountHome("env-1:terminal:/accounts/a", "/accounts/a");
      expect(first.terminals.isAccountHomeInUse("/accounts/a")).toBe(true);
      expect(second.terminals.isAccountHomeInUse("/accounts/a")).toBe(false);
      // Closing the session in the other backend does not release this one's home.
      second.terminals.cleanupSession("env-1:terminal", { explicit: true });
      expect(first.terminals.isAccountHomeInUse("/accounts/a")).toBe(true);
      first.terminals.cleanupSession("env-1:terminal", { explicit: true });
      expect(first.terminals.isAccountHomeInUse("/accounts/a")).toBe(false);
      await first.terminals.history.flush(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("PR monitoring and merge cleanup are per backend", async () => {
    const scheduled: string[] = [];
    const runtimeWithScheduler = (name: string) =>
      createRuntime({
        emit: () => undefined,
        prMonitor: {
          scheduleMergeCleanup: (environmentId) => scheduled.push(`${name}:${environmentId}`),
        },
      });
    const first = runtimeWithScheduler("first");
    const second = runtimeWithScheduler("second");
    const contextWithNoEnvironments = (runtime: BackendRuntime): CommandContext => ({
      ...contextFor(runtime),
      storage: {
        loadEnvironments: async () => [],
        getEnvironment: async () => null,
      } as unknown as StorageService,
    });
    await first.prMonitor.sync(contextWithNoEnvironments(first));
    await second.prMonitor.sync(contextWithNoEnvironments(second));

    expect(first.prMonitor.service).not.toBe(second.prMonitor.service);
    first.prMonitor.resumeTerminalEffects("env-1", {
      url: "https://github.com/o/r/pull/1",
      state: "merged",
    });
    expect(scheduled).toEqual(["first:env-1"]);

    // Shutting one monitor down leaves the other's service in place.
    const secondService = second.prMonitor.service;
    first.prMonitor.shutdown();
    expect(second.prMonitor.service).toBe(secondService);
  });
  test("claude-tmux sessions, interactive panes and the orphan sweep are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const commands = createCommandRegistry();
    const session = new TmuxSession("env-1", "tab-1", TmuxBackend.local("/tmp"), "/tmp");
    spyOn(session, "tmuxAlive").mockResolvedValue(true);
    first.tmux.sessions.insert("env-1", "tab-1", session);

    const status = (context: CommandContext) =>
      commands.get("claude_tmux_status")!({ environmentId: "env-1", tabId: "tab-1" }, context);
    expect(await status(contextFor(first))).toMatchObject({ tab_id: "tab-1", running: true });
    expect(await status(contextFor(second))).toBeNull();
    await expect(
      commands.get("claude_tmux_interrupt")!(
        { environmentId: "env-1", tabId: "tab-1" },
        contextFor(second),
      ),
    ).rejects.toThrow("tmux session not running");

    const terminalId = first.tmux.interactiveTerminals.create(session, 80, 24);
    await expect(second.tmux.interactiveTerminals.resize(terminalId, 100, 30)).rejects.toThrow(
      "not found",
    );

    // Each backend sweeps orphans once a minute on its own clock.
    expect(first.tmux.beginOrphanSweep(1_000_000)).toBe(true);
    expect(first.tmux.beginOrphanSweep(1_000_001)).toBe(false);
    expect(second.tmux.beginOrphanSweep(1_000_001)).toBe(true);
    expect(first.tmux.orphanFirstSeen("env-1\0orphan", 5)).toBe(5);
    expect(first.tmux.orphanFirstSeen("env-1\0orphan", 9)).toBe(5);
    expect(second.tmux.orphanFirstSeen("env-1\0orphan", 9)).toBe(9);
    first.tmux.sessions.removeEnvironment("env-1");
  });

  test("tmux activity writes read only their own backend's sessions", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const working = new TmuxSession("env-1", "tab-1", TmuxBackend.local("/tmp"), "/tmp");
    spyOn(working, "activityState").mockReturnValue("working");
    first.tmux.sessions.insert("env-1", "tab-1", working);
    const written: string[] = [];
    const contextWithActivity = (runtime: BackendRuntime, name: string): CommandContext => ({
      ...contextFor(runtime),
      storage: {
        getEnvironment: async () => ({ id: "env-1" }),
        setEnvironmentAgentActivity: async (_id: string, state: string) => {
          written.push(`${name}:${state}`);
        },
      } as unknown as StorageService,
    });
    await first.tmux.persistEnvironmentActivity(contextWithActivity(first, "first"), "env-1");
    await second.tmux.persistEnvironmentActivity(contextWithActivity(second, "second"), "env-1");
    expect(written).toEqual(["first:working", "second:idle"]);
    first.tmux.sessions.removeEnvironment("env-1");
  });

  test("Claude state polls are per backend and stop with it", async () => {
    const pollOptions = {
      readState: async () => "idle",
      schedule: () => 1,
      cancel: () => undefined,
    };
    const first = createRuntime({ emit: () => undefined, tmux: { claudeStatePolls: pollOptions } });
    const second = createRuntime({
      emit: () => undefined,
      tmux: { claudeStatePolls: pollOptions },
    });
    const commands = createCommandRegistry();
    const context: CommandContext = {
      ...contextFor(first),
      storage: {
        readEnvironmentsSnapshot: async () => [
          { id: "env-1", status: "running", containerId: "container-1" },
        ],
      } as unknown as StorageService,
    };
    await commands.get("reconcile_claude_state_polling")!({}, context);
    expect(first.tmux.claudeStatePolls.status().containers).toBe(1);
    expect(second.tmux.claudeStatePolls.status().containers).toBe(0);
    second.tmux.shutdown();
    expect(first.tmux.claudeStatePolls.status().containers).toBe(1);
    first.tmux.shutdown();
    expect(first.tmux.claudeStatePolls.status().containers).toBe(0);
  });

  test("Docker cleanup grants and the container usage sample are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const grant: DockerCleanupGrant = {
      owner: "owner",
      expiresAt: first.dockerCleanupGrants.expiryFrom(0),
      containers: new Map(),
      volumes: new Set(["volume-1"]),
      networks: new Set(),
    };
    first.dockerCleanupGrants.record("token", grant, 0);
    expect(second.dockerCleanupGrants.take("token", "owner", 1)).toBeUndefined();
    expect(first.dockerCleanupGrants.take("token", "other-owner", 1)).toBeUndefined();
    expect(first.dockerCleanupGrants.take("token", "owner", 1)).toBe(grant);
    // The token is consumed.
    expect(first.dockerCleanupGrants.take("token", "owner", 1)).toBeUndefined();

    let samples = 0;
    const sampleNow = async (): Promise<ContainerUsageSnapshot> => {
      samples += 1;
      return {
        scope: "installation",
        sampledAt: new Date().toISOString(),
        stale: false,
        containers: [],
        error: null,
      };
    };
    await first.containerUsage.sample(sampleNow);
    await first.containerUsage.sample(sampleNow);
    expect(samples).toBe(1);
    await second.containerUsage.sample(sampleNow);
    expect(samples).toBe(2);
    // Neither backend follows Docker events until it starts its own follower.
    expect(first.containerOom.count("container-1")).toBeNull();
    expect(second.containerOom).not.toBe(first.containerOom);
  });

  test("container log followers are per backend and stop with it", async () => {
    const firstDocker = fakeDockerFollowers();
    const secondDocker = fakeDockerFollowers();
    const first = createRuntime({ emit: () => undefined, ...firstDocker.options });
    const second = createRuntime({ emit: () => undefined, ...secondDocker.options });
    const firstOpened = first.containerLogs.open("container-1");
    const secondOpened = second.containerLogs.open("container-1");
    // The same container followed by two backends is two followers, one each.
    expect(firstDocker.logs).toHaveLength(1);
    expect(secondDocker.logs).toHaveLength(1);
    expect(() =>
      second.containerLogs.read(firstOpened.subscriptionId, firstOpened.sourceId, 0),
    ).toThrow("expired");
    first.shutdown();
    expect(firstDocker.logs[0]!.child.exitCode).toBe(143);
    expect(secondDocker.logs[0]!.child.exitCode).toBeNull();
    expect(
      second.containerLogs.read(
        secondOpened.subscriptionId,
        secondOpened.sourceId,
        secondOpened.cursor,
      ),
    ).toMatchObject({ kind: "records", ended: false });
    expect(() => first.containerLogs.open("container-2")).toThrow("shutting down");
  });

  test("GitHub and Linear locks, feature builds and public API reconciliations are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();

    const comment = held<string>();
    const firstComment = first.integrationLocks.withGitHubCompletionComment(
      "pipeline-1",
      () => comment.promise,
    );
    // The other backend's comment for the same pipeline does not queue behind it.
    expect(
      await second.integrationLocks.withGitHubCompletionComment("pipeline-1", async () => "second"),
    ).toBe("second");
    expect(
      await second.integrationLocks.withLinearCompletionComment("pipeline-1", async () => "linear"),
    ).toBe("linear");
    comment.resolve("first");
    expect(await firstComment).toBe("first");

    let setups = 0;
    const labels = held<void>();
    const setup = () => {
      setups += 1;
      return labels.promise;
    };
    const firstSetup = first.integrationLocks.joinWorkflowLabelSetup("o/r", setup);
    const joined = first.integrationLocks.joinWorkflowLabelSetup("o/r", setup);
    const secondSetup = second.integrationLocks.joinWorkflowLabelSetup("o/r", setup);
    expect(setups).toBe(2);
    labels.resolve();
    await Promise.all([firstSetup, joined, secondSetup]);

    const resolution = held<KanbanTask>();
    const firstTask = first.featureBuilds.resolveTask("project:request", () => resolution.promise);
    expect(first.featureBuilds.resolveTask("project:request", async () => ({}) as KanbanTask)).toBe(
      firstTask,
    );
    const other = { id: "task-2" } as KanbanTask;
    expect(await second.featureBuilds.resolveTask("project:request", async () => other)).toBe(
      other,
    );
    resolution.resolve({ id: "task-1" } as KanbanTask);
    await firstTask;
    let refined = 0;
    first.featureBuilds.refineTitle("task-1", async () => void refined++);
    second.featureBuilds.refineTitle("task-1", async () => void refined++);
    await Promise.all([
      first.featureBuilds.titleRefinementsSettled(),
      second.featureBuilds.titleRefinementsSettled(),
    ]);
    expect(refined).toBe(2);

    const evaluation = held<null>();
    const observed = first.publicApi.observeRun("operation-1", () => evaluation.promise);
    expect(first.publicApi.observeRun("operation-1", async () => null)).toBe(observed);
    expect(second.publicApi.observeRun("operation-1", async () => null)).not.toBe(observed);
    expect(second.publicApi.reconcileExec("operation-1", async () => null)).not.toBe(observed);
    evaluation.resolve(null);
    await observed;
  });

  test("the GitHub CLI sign-in is per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const begin = held<AgentAccountLoginHandle>();
    const starting = first.localServers.gitHubCliLogin.start(() => begin.promise);
    expect(first.localServers.gitHubCliLogin.progress()).toMatchObject({ state: "pending" });
    expect(second.localServers.gitHubCliLogin.progress()).toEqual({ state: "idle" });

    const cancel = mock(() => undefined);
    begin.resolve({
      url: "https://github.com/login/device",
      needsCode: false,
      completion: held<void>().promise,
      submitCode: () => undefined,
      cancel,
    });
    await starting;
    expect(second.localServers.gitHubCliLogin.cancel()).toEqual({ state: "idle" });
    expect(cancel).not.toHaveBeenCalled();
    expect(first.localServers.gitHubCliLogin.cancel()).toEqual({ state: "idle" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("shutdown cancels a GitHub sign-in still waiting for approval", async () => {
    const runtime = createRuntime();
    const cancel = mock(() => undefined);
    await runtime.localServers.gitHubCliLogin.start(async () => ({
      url: "https://github.com/login/device",
      needsCode: false,
      completion: held<void>().promise,
      submitCode: () => undefined,
      cancel,
    }));
    runtime.shutdown();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("shutdown stops a GitHub sign-in that has shown no code yet", async () => {
    const runtime = createRuntime();
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: mock((signal: NodeJS.Signals): boolean => {
        child.signalCode = signal;
        child.emit("exit", null, signal);
        return true;
      }),
    });
    const outcome = runtime.localServers.gitHubCliLogin
      .start((signal) =>
        beginAgentAccountLogin(
          "github",
          { command: "gh", args: [], env: {} },
          { signal, spawnImpl: () => child as unknown as ChildProcessWithoutNullStreams },
        ),
      )
      .catch((error: unknown) => error);
    runtime.shutdown();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.signalCode).toBe("SIGTERM");
    expect(await outcome).toMatchObject({ message: "The sign-in was cancelled" });
  });

  test("the OpenCode provider sign-in, login changes and list flight are per backend", async () => {
    const first = createRuntime();
    const second = createRuntime();
    const firstLogin = first.localServers.openCodeProviderLogin;
    const secondLogin = second.localServers.openCodeProviderLogin;

    // A login change on one backend leaves the other free to make its own.
    const release = firstLogin.reserveMutation();
    expect(() => firstLogin.reserveMutation()).toThrow("Another OpenCode sign-in");
    secondLogin.reserveMutation()();
    release();

    // Each backend asks its own server for the provider list.
    const reads = { first: 0, second: 0 };
    const listing = held<OpenCodeProviderAuthSnapshot>();
    const read = (name: keyof typeof reads) => () => {
      reads[name] += 1;
      return listing.promise;
    };
    const flights = [
      firstLogin.listProviders(read("first")),
      firstLogin.listProviders(read("first")),
      secondLogin.listProviders(read("second")),
    ];
    expect(reads).toEqual({ first: 1, second: 1 });
    listing.resolve({ providers: [] } as unknown as OpenCodeProviderAuthSnapshot);
    await Promise.all(flights);

    // A sign-in on one backend is not progress on the other, nor can it cancel it.
    const controller = new AbortController();
    firstLogin.begin({
      controller,
      progress: { state: "pending", operationId: "operation-1", providerId: "openai" },
    });
    expect(firstLogin.progress()).toMatchObject({ state: "pending" });
    expect(secondLogin.progress()).toEqual({ state: "idle" });
    expect(secondLogin.cancel()).toEqual({ state: "idle" });
    expect(controller.signal.aborted).toBe(false);
    firstLogin.cancel();
    expect(controller.signal.aborted).toBe(true);
  });

  test("each backend's gh runs follow its own selected credential", async () => {
    const tokens: Array<string | undefined> = [];
    const commands = createCommandRegistry({
      projectCreation: {
        runCommand: (async (
          _command: string,
          _args: string[],
          options?: { env?: NodeJS.ProcessEnv },
        ) => {
          tokens.push(options?.env?.GH_TOKEN);
          return { stdout: "octocat\n", stderr: "" };
        }) as typeof runCommand,
      },
    });
    const contextSelecting = (githubToken: string): CommandContext => ({
      ...contextFor(createRuntime()),
      storage: {
        loadConfig: async () => ({ global: { useHostGitHubCredentials: false, githubToken } }),
      } as unknown as StorageService,
    });
    const first = contextSelecting("first-pat");
    const second = contextSelecting("second-pat");

    await commands.get("list_github_clone_accounts")!({}, first);
    expect(new Set(tokens)).toEqual(new Set(["first-pat"]));
    tokens.length = 0;
    await commands.get("list_github_clone_accounts")!({}, second);
    expect(new Set(tokens)).toEqual(new Set(["second-pat"]));
    tokens.length = 0;
    await commands.get("list_github_clone_accounts")!({}, first);
    expect(new Set(tokens)).toEqual(new Set(["first-pat"]));
  });

  test("the Cursor SDK login and agent-account state are per backend", async () => {
    let refreshes = 0;
    const first = createRuntime({
      emit: () => undefined,
      accounts: { localClaudeLoginRefresher: async () => void refreshes++ },
    });
    const second = createRuntime();

    const begin = held<CursorSdkLoginHandle>();
    const starting = first.localServers.cursorSdkLogin.start(() => begin.promise);
    expect(first.localServers.cursorSdkLogin.progress()).toEqual({ state: "pending" });
    expect(second.localServers.cursorSdkLogin.progress()).toEqual({ state: "idle" });
    const cancel = mock(() => undefined);
    begin.resolve({
      loginUrl: "https://cursor.example/login",
      completion: held<void>().promise,
      cancel,
    });
    expect(await starting).toEqual({ loginUrl: "https://cursor.example/login" });
    second.localServers.cursorSdkLogin.cancel();
    expect(cancel).not.toHaveBeenCalled();
    first.localServers.cursorSdkLogin.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);

    expect(await first.accounts.refreshLocalClaudeLogin()).toBe(true);
    expect(await second.accounts.refreshLocalClaudeLogin()).toBe(false);
    expect(refreshes).toBe(1);
    expect(first.accounts.claimCoordinatorKeychainClear("/coordinator")).toBe(true);
    expect(first.accounts.claimCoordinatorKeychainClear("/coordinator")).toBe(false);
    expect(second.accounts.claimCoordinatorKeychainClear("/coordinator")).toBe(true);

    // Account mutations queue within one backend only.
    const mutation = held<void>();
    const holding = first.accounts.withMutation(() => mutation.promise);
    let secondRan = false;
    await second.accounts.withMutation(async () => {
      secondRan = true;
    });
    expect(secondRan).toBe(true);
    let firstQueued = false;
    const queued = first.accounts.withMutation(async () => {
      firstQueued = true;
    });
    await Promise.resolve();
    expect(firstQueued).toBe(false);
    mutation.resolve();
    await Promise.all([holding, queued]);
    expect(firstQueued).toBe(true);

    // A sign-in on one backend is not progress on the other, nor can it cancel it.
    const contexts = [contextFor(first), contextFor(second)] as const;
    first.accounts.claimLogin({
      operationId: "operation-1",
      platform: "claude",
      accountId: "account",
      mode: "add",
      state: "pending",
    });
    expect(agentAccountLoginProgress(contexts[0])).toMatchObject({ state: "pending" });
    expect(agentAccountLoginProgress(contexts[1])).toEqual({ state: "idle" });
    expect(cancelAgentAccountLogin(contexts[1])).toEqual({ state: "idle" });
    expect(agentAccountLoginProgress(contexts[0])).toMatchObject({ state: "pending" });
    expect(cancelAgentAccountLogin(contexts[0])).toEqual({ state: "idle" });

    // Per-account usage, its generations and what was pushed into each container.
    const cached = { expiresAt: 1, snapshot: {} as PlanUsageSnapshot };
    first.accounts.cacheUsage("root:claude:account", cached);
    first.accounts.bumpUsageGeneration("root:claude:generation");
    first.accounts.rememberPushedClaudeLogin("container-1", "digest");
    expect(first.accounts.cachedUsage("root:claude:account")).toBe(cached);
    expect(second.accounts.cachedUsage("root:claude:account")).toBeUndefined();
    expect(first.accounts.usageGeneration("root:claude:generation")).toBe(1);
    expect(second.accounts.usageGeneration("root:claude:generation")).toBe(0);
    expect(first.accounts.pushedClaudeLogin("container-1")).toBe("digest");
    expect(second.accounts.pushedClaudeLogin("container-1")).toBeUndefined();

    // The MCP refresh tokens one backend saw on the host are its own.
    const credentials = JSON.stringify({
      claudeAiOauth: { accessToken: "a", expiresAt: Date.now() + 3_600_000 },
      mcpOAuth: { linear: { accessToken: "m", refreshToken: "seen-by-first" } },
    });
    const handedOver = JSON.parse(claudeLoginHandoff(first.accounts, credentials)!.payload);
    expect(Object.keys(handedOver.hostMcpRefresh)).toEqual(["linear"]);
    expect(second.accounts.hostMcpRefreshDigests.snapshot()).toEqual({});

    // One backend's active account filters only its own session windows.
    first.accounts.planUsage.setActiveAccount("claude", "account-on-first");
    second.accounts.planUsage.setActiveAccount("claude", "account-on-second");
    const report = { usedTokens: 1, account: [{ window: "five_hour", usedPercent: 40 }] };
    contextUsageWithPlanUsage(first.accounts.planUsage, "claude", report, "account-on-second");
    expect(first.accounts.planUsage.cache.peek("claude")).toBeUndefined();
    contextUsageWithPlanUsage(second.accounts.planUsage, "claude", report, "account-on-second");
    expect(first.accounts.planUsage.cache.peek("claude")).toBeUndefined();
    expect(second.accounts.planUsage.cache.peek("claude")?.windows[0]?.usedPercent).toBe(40);
    first.accounts.readPlanUsage.invalidate("claude");
    expect(second.accounts.planUsage.cache.peek("claude")?.windows[0]?.usedPercent).toBe(40);

    // The loaded store is per backend: the second reads the file afresh.
    const accountsRoot = await mkdtemp(path.join(tmpdir(), "ork-runtime-usage-"));
    try {
      const reading: PlanUsageSnapshot = {
        platform: "claude",
        status: "ok",
        plan: "max",
        windows: [],
        fetchedAt: "2026-10-01T00:00:00.000Z",
      };
      const failure: PlanUsageSnapshot = {
        platform: "claude",
        status: "error",
        windows: [],
        message: "HTTP 429",
        fetchedAt: "2026-10-02T00:00:00.000Z",
      };
      await first.accounts.lastUsage.remember(accountsRoot, "claude", "account", reading);
      await rm(path.join(accountsRoot, "last-usage.json"));
      const now = Date.parse(failure.fetchedAt);
      expect(
        await first.accounts.lastUsage.withLastKnown(
          accountsRoot,
          "claude",
          "account",
          failure,
          now,
        ),
      ).toMatchObject({ plan: "max", stale: true });
      expect(
        await second.accounts.lastUsage.withLastKnown(
          accountsRoot,
          "claude",
          "account",
          failure,
          now,
        ),
      ).toBe(failure);
    } finally {
      await rm(accountsRoot, { recursive: true, force: true });
    }
  });
});

/** A Docker follower child: its output is written by the test. */
class FakeFollower extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  kill() {
    this.exitCode = 143;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", 143);
    return true;
  }
}

/** Records every follower one backend spawns, by Docker subcommand. */
function fakeDockerFollowers() {
  const oom: { args: string[]; child: FakeFollower }[] = [];
  const logs: { args: string[]; child: FakeFollower }[] = [];
  const spawnInto =
    (into: typeof oom) =>
    (_command: string, args: string[]): never => {
      const child = new FakeFollower();
      into.push({ args, child });
      return child as never;
    };
  return {
    oom,
    logs,
    options: { containerOom: { spawn: spawnInto(oom) }, containerLogs: { spawn: spawnInto(logs) } },
  };
}

type BackendInternals = {
  context: Pick<CommandContext, "storage">;
  runtime: BackendRuntime;
  claudeLoginKeeper: {
    refreshLocalLoginIfDue(): Promise<unknown>;
    refreshHostIfDue(): Promise<unknown>;
  } | null;
  codexLoginRefresher: ((home: string) => Promise<void>) | null;
};

const OOM_CONTAINER = "a".repeat(64);
const oomLine = (seconds: number) => `${OOM_CONTAINER}\t${BigInt(seconds) * 1_000_000_000n}\n`;

describe("two OrkestratorBackends in one process (#1398)", () => {
  test("each owns its OOM follower, login refreshers and log followers, and stops only its own", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ork-two-backends-"));
    const backends: OrkestratorBackend[] = [];
    const create = (name: string) => {
      const docker = fakeDockerFollowers();
      const dataDir = path.join(root, name);
      const backend = new OrkestratorBackend({
        dataDir,
        toolchainBinDir: "",
        appRoot: "",
        resourceRoot: "",
        emit: () => undefined,
        transcriptArtifactRuntime: false,
        agentTools: {
          connection: () => ({ url: "http://127.0.0.1:1/mcp", token: "test-token" }),
          revokeEnvironment() {},
          async start() {},
          async stop() {},
        },
        startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
        dockerFollowers: docker.options,
      });
      backends.push(backend);
      return { backend, docker, dataDir, owner: backend as unknown as BackendInternals };
    };
    try {
      const first = create("first");
      const second = create("second");
      await Promise.all([first.backend.init(), second.backend.init()]);

      // OOM: each backend follows its own owner namespace and counts only its own events.
      for (const { docker, dataDir } of [first, second]) {
        expect(docker.oom).toHaveLength(1);
        expect(docker.oom[0]!.args).toContain(
          `label=orkestrator-owner=${dockerOwnerNamespace(dataDir)}`,
        );
      }
      expect(dockerOwnerNamespace(first.dataDir)).not.toBe(dockerOwnerNamespace(second.dataDir));
      first.docker.oom[0]!.child.stdout.write(oomLine(1_000));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(first.owner.runtime.containerOom.count(OOM_CONTAINER)).toBe(1);
      expect(second.owner.runtime.containerOom.count(OOM_CONTAINER)).toBe(0);

      // Login refreshers: each backend's callers reach its own keeper and Codex refresher.
      const keepers = [first, second].map(({ owner }) => ({
        local: spyOn(owner.claudeLoginKeeper!, "refreshLocalLoginIfDue").mockResolvedValue(
          undefined,
        ),
        host: spyOn(owner.claudeLoginKeeper!, "refreshHostIfDue").mockResolvedValue(undefined),
      }));
      const codex = [first, second].map(({ owner }) => {
        const refresh = mock(async (_home: string) => undefined);
        owner.codexLoginRefresher = refresh;
        return refresh;
      });
      expect(await second.owner.runtime.accounts.refreshLocalClaudeLogin()).toBe(true);
      expect(await second.owner.runtime.accounts.refreshHostClaudeLogin()).toBe(true);
      expect(await second.owner.runtime.accounts.refreshLocalCodexLogin("/second-home")).toBe(true);
      expect(keepers[0]!.local).not.toHaveBeenCalled();
      expect(keepers[0]!.host).not.toHaveBeenCalled();
      expect(codex[0]).not.toHaveBeenCalled();
      expect(keepers[1]!.local).toHaveBeenCalledTimes(1);
      expect(keepers[1]!.host).toHaveBeenCalledTimes(1);
      expect(codex[1]).toHaveBeenCalledWith("/second-home");

      // Logs: each backend spawns its own follower for its own subscription.
      // The command guard requires each registry's own persisted association;
      // fake followers alone are not proof that a container belongs to it.
      for (const { owner } of [first, second]) {
        await owner.context.storage.addEnvironment({
          id: "logs-environment",
          projectId: "fixture-project",
          name: "Logs fixture",
          branch: "main",
          containerId: "container-1",
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: new Date(0).toISOString(),
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "containerized",
        });
      }
      type Opened = { subscriptionId: string; sourceId: string; cursor: number };
      await first.backend.invoke<Opened>("open_container_logs", { containerId: "container-1" });
      const opened = await second.backend.invoke<Opened>("open_container_logs", {
        containerId: "container-1",
      });
      expect(first.docker.logs).toHaveLength(1);
      expect(second.docker.logs).toHaveLength(1);
      second.docker.logs[0]!.child.stdout.write("still following\n");

      await first.backend.shutdown();

      // The first backend's followers stopped; the second's did not.
      expect(first.docker.oom[0]!.child.exitCode).toBe(143);
      expect(first.docker.logs[0]!.child.exitCode).toBe(143);
      expect(second.docker.oom[0]!.child.exitCode).toBeNull();
      expect(second.docker.logs[0]!.child.exitCode).toBeNull();
      expect(first.owner.runtime.containerOom.count(OOM_CONTAINER)).toBeNull();
      second.docker.oom[0]!.child.stdout.write(oomLine(1_001));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(second.owner.runtime.containerOom.count(OOM_CONTAINER)).toBe(1);
      await expect(
        second.backend.invoke("read_container_logs", {
          subscriptionId: opened.subscriptionId,
          sourceId: opened.sourceId,
          cursor: opened.cursor,
        }),
      ).resolves.toMatchObject({
        kind: "records",
        sourceId: opened.sourceId,
        records: [{ text: "still following\n" }],
        ended: false,
      });
      // The second backend still refreshes on demand; the first asks nothing.
      expect(await first.owner.runtime.accounts.refreshLocalClaudeLogin()).toBe(false);
      expect(await first.owner.runtime.accounts.refreshLocalCodexLogin("/first-home")).toBe(false);
      expect(await second.owner.runtime.accounts.refreshLocalClaudeLogin()).toBe(true);
      expect(await second.owner.runtime.accounts.refreshHostClaudeLogin()).toBe(true);
      expect(await second.owner.runtime.accounts.refreshLocalCodexLogin("/second-home")).toBe(true);
      expect(keepers[1]!.local).toHaveBeenCalledTimes(2);
      expect(keepers[1]!.host).toHaveBeenCalledTimes(2);
      expect(codex[1]).toHaveBeenCalledTimes(2);
      expect(codex[0]).not.toHaveBeenCalled();
    } finally {
      for (const backend of backends) await backend.shutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
