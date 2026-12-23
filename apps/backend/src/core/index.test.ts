import { describe, expect, mock, spyOn, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendRuntime } from "./backend-runtime.js";
import { defaultDataDir } from "../data-dir.js";
import { OrkestratorBackend } from "./index.js";
import { RECURRING_JOB_CATALOGUE } from "@orkestrator/protocol/recurring-work";
import type { BackendActivityJob } from "./backend-activity-jobs.js";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { ManualTime } from "./recurring/test-support.js";
import type { AgentToolConnection } from "./agent-tools.js";
import { EnvironmentLifecycleTaskTracker } from "./environments/lifecycle-tasks.js";
import { createEnvironment, StorageService } from "./storage/service.js";
import { nativeSessionInvalidationMetrics } from "./native-session-invalidation-metrics.js";

function fakeAgentTools(
  overrides: {
    start?: () => Promise<void>;
    stop?: () => Promise<void>;
  } = {},
) {
  return {
    start: mock(overrides.start ?? (async () => undefined)),
    stop: mock(overrides.stop ?? (async () => undefined)),
    connection: mock(
      (
        _environmentId: string,
        _projectId: string,
        _target: "host" | "container",
      ): AgentToolConnection => ({
        url: "http://127.0.0.1:43210/mcp",
        token: "test-token",
      }),
    ),
    revokeEnvironment: mock(() => undefined),
  };
}

test("activity transition events name their session and carry the observer stamp", async () => {
  const events: Array<{ event: string; payload: unknown }> = [];
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-activity-stamp-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: (event, payload) => events.push({ event, payload }),
    agentTools: fakeAgentTools(),
  });
  try {
    const transition = (
      backend as unknown as {
        nativeAgents: {
          options: { onActivityTransition?: (event: Record<string, unknown>) => void };
        };
      }
    ).nativeAgents.options.onActivityTransition;

    transition?.({
      environmentId: "env-1",
      sessionKey: "private-storage-key",
      providerSessionId: "private-provider-id",
      previousState: "idle",
      state: "working",
      agent: "cursor",
      logicalSessionKey: "env-env-1:tab-1",
      observation: { generation: "observer-1", revision: 7 },
    });

    // Additive and content-free: the addressable session and the stamp a client
    // uses to invalidate exactly that view and to detect a missed transition.
    expect(events).toEqual([
      {
        event: "native-agent-session-activity",
        payload: {
          environment_id: "env-1",
          previous_state: "idle",
          state: "working",
          cause: "transition",
          agent: "cursor",
          logical_session_key: "env-env-1:tab-1",
          generation: "observer-1",
          revision: 7,
        },
      },
    ]);
  } finally {
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("content announcements name their cause and are counted by it", async () => {
  const events: Array<{ event: string; payload: unknown }> = [];
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-content-cause-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: (event, payload) => events.push({ event, payload }),
    agentTools: fakeAgentTools(),
  });
  try {
    const invalidate = (
      backend as unknown as {
        nativeAgents: {
          options: { onObservationInvalidation?: (event: Record<string, unknown>) => void };
        };
      }
    ).nativeAgents.options.onObservationInvalidation;
    const before = nativeSessionInvalidationMetrics.snapshot().byScope.codex?.["content-revision"];

    invalidate?.({
      environmentId: "env-1",
      sessionKey: "private-storage-key",
      providerSessionId: "private-provider-id",
      state: "idle",
      owner: "environment",
      agent: "codex",
      logicalSessionKey: "env-env-1:tab-1",
      observation: { generation: "observer-1", revision: 8 },
      cause: "content-revision",
    });

    expect(events).toEqual([
      {
        event: "native-agent-session-activity",
        payload: {
          environment_id: "env-1",
          previous_state: "idle",
          state: "idle",
          reason: "content",
          cause: "content-revision",
          agent: "codex",
          logical_session_key: "env-env-1:tab-1",
          generation: "observer-1",
          revision: 8,
        },
      },
    ]);
    expect(nativeSessionInvalidationMetrics.snapshot().byScope.codex?.["content-revision"]).toBe(
      (before ?? 0) + 1,
    );
  } finally {
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("activity transition events omit backend-only provider session identifiers", async () => {
  const events: Array<{ event: string; payload: unknown }> = [];
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-activity-event-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: (event, payload) => events.push({ event, payload }),
    agentTools: fakeAgentTools(),
  });
  try {
    const transition = (
      backend as unknown as {
        nativeAgents: {
          options: {
            onActivityTransition?: (event: Record<string, unknown>) => void;
          };
        };
      }
    ).nativeAgents.options.onActivityTransition;

    transition?.({
      environmentId: "env-1",
      sessionKey: "private-storage-key",
      providerSessionId: "private-provider-id",
      previousState: "working",
      state: "idle",
    });

    expect(events).toEqual([
      {
        event: "native-agent-session-activity",
        payload: {
          environment_id: "env-1",
          previous_state: "working",
          state: "idle",
          cause: "transition",
        },
      },
    ]);
  } finally {
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("probes for an agent-created PR on the backend's own agent-idle edge", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-idle-probe-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    expect(backend.hasCommand("pr_monitor_probe_environment")).toBe(true);
    const internal = backend as unknown as {
      context: { storage: StorageService };
      nativeAgents: {
        options: {
          onActivityTransition?: (event: Record<string, unknown>) => void;
        };
      };
    };
    const transition = internal.nativeAgents.options.onActivityTransition;
    // The probe's first act is reading the environment it was asked about, so
    // this counts probes without letting a real `gh` run.
    const getEnvironment = spyOn(internal.context.storage, "getEnvironment");
    const session = { sessionKey: "private-key", providerSessionId: "private-provider" };

    // A first observation is a restart or an adopted session, not a turn that
    // ended here; a turn that just started is not a completion either. Neither
    // may cost a `gh` call.
    transition?.({ environmentId: "env-1", ...session, state: "idle" });
    transition?.({
      environmentId: "env-1",
      ...session,
      previousState: "idle",
      state: "working",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getEnvironment).not.toHaveBeenCalled();

    transition?.({
      environmentId: "env-1",
      ...session,
      previousState: "working",
      state: "idle",
    });
    await waitForCondition(
      () => getEnvironment.mock.calls.length === 1,
      "the ended turn to probe once",
    );
    expect(getEnvironment).toHaveBeenLastCalledWith("env-1");

    // A parked turn that is finally released ends the turn too.
    transition?.({
      environmentId: "env-1",
      ...session,
      previousState: "waiting",
      state: "idle",
    });
    await waitForCondition(
      () => getEnvironment.mock.calls.length === 2,
      "the released turn to probe once",
    );
    expect(getEnvironment).toHaveBeenCalledTimes(2);
  } finally {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("shares its multi-review supervisor with the command context", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-multi-review-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    const internals = backend as unknown as {
      context: { multiReviews: unknown };
      multiReviews: unknown;
    };
    expect(internals.context.multiReviews).toBe(internals.multiReviews);
  } finally {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

describe("agent-tools lifecycle", () => {
  test("starts before reapers and stops during shutdown", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-tools-"));
    const calls: string[] = [];
    const tools = fakeAgentTools({
      start: async () => {
        calls.push("tools:start");
      },
      stop: async () => {
        calls.push("tools:stop");
      },
    });
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: tools,
      startupReapers: {
        localServers: async () => {
          calls.push("pid");
          return [];
        },
        claudeTmuxRuntimes: async () => {
          calls.push("tmux");
          return [];
        },
      },
    });
    try {
      await backend.init();
      expect(calls).toEqual(["tools:start", "pid", "tmux"]);
      await backend.shutdown();
      expect(calls).toEqual(["tools:start", "pid", "tmux", "tools:stop"]);
      expect(tools.start).toHaveBeenCalledTimes(1);
      expect(tools.stop).toHaveBeenCalledTimes(1);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("surfaces bind failures and still permits lifecycle cleanup", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-tools-"));
    const tools = fakeAgentTools({
      start: async () => {
        throw new Error("bind failed");
      },
    });
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: tools,
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    try {
      await expect(backend.init()).rejects.toThrow("bind failed");
      expect(tools.start).toHaveBeenCalledTimes(1);
      await backend.shutdown();
      expect(tools.stop).toHaveBeenCalledTimes(1);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("propagates stop failures and retries cleanup on a later shutdown", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-tools-"));
    let attempts = 0;
    const tools = fakeAgentTools({
      stop: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("stop failed");
      },
    });
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: tools,
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    try {
      await backend.init();
      await expect(backend.shutdown()).rejects.toThrow("stop failed");
      await expect(backend.shutdown()).resolves.toBeUndefined();
      expect(tools.stop).toHaveBeenCalledTimes(2);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test("reports registered commands and routes agent completion through the registry", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-command-route-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    expect(backend.hasCommand("pr_monitor_agent_turn_completed")).toBe(true);
    expect(backend.hasCommand("not_a_backend_command")).toBe(false);

    const internal = backend as unknown as {
      context: {
        storage: StorageService;
        notifyAgentTurnCompleted: (environmentId: string) => Promise<void>;
        probeAgentCreatedPullRequest: (environmentId: string) => Promise<void>;
      };
    };
    const getEnvironment = spyOn(internal.context.storage, "getEnvironment");
    await internal.context.notifyAgentTurnCompleted("missing-env");
    expect(getEnvironment).toHaveBeenCalledWith("missing-env");

    // The tmux poll loop reaches the probe through this hook rather than
    // importing the registry, so it has to route the same way.
    await internal.context.probeAgentCreatedPullRequest("missing-env");
    expect(getEnvironment).toHaveBeenCalledTimes(2);
    expect(getEnvironment).toHaveBeenLastCalledWith("missing-env");
  } finally {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createFakeChild(pid: number): ChildProcessWithoutNullStreams {
  return {
    pid,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  } as unknown as ChildProcessWithoutNullStreams;
}

async function waitForCondition(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function resolvesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<"resolved" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => "resolved" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("startup runs the tmux reaper after the PID reaper even when PID reaping fails", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-init-"));
  const calls: string[] = [];
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    startupReapers: {
      localServers: async () => {
        calls.push("pid");
        throw new Error("PID scan failed");
      },
      claudeTmuxRuntimes: async () => {
        calls.push("tmux");
        return [];
      },
    },
  });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await backend.init();
    expect(calls).toEqual(["pid", "tmux"]);
  } finally {
    console.warn = originalWarn;
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("startup remains available when the tmux runtime reaper fails", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-init-"));
  const calls: string[] = [];
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    startupReapers: {
      localServers: async () => {
        calls.push("pid");
        return [];
      },
      claudeTmuxRuntimes: async () => {
        calls.push("tmux");
        throw new Error("tmux scan failed");
      },
    },
  });
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await expect(backend.init()).resolves.toBeUndefined();
    expect(calls).toEqual(["pid", "tmux"]);
  } finally {
    console.warn = originalWarn;
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("supervisor failures are isolated during restore and shutdown", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-native-lifecycle-"));
  const calls: string[] = [];
  const tools = fakeAgentTools({
    start: async () => {
      calls.push("tools:start");
    },
    stop: async () => {
      calls.push("tools:stop");
    },
  });
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: tools,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  const internals = backend as unknown as {
    buildPipelines: {
      init: () => Promise<void>;
      shutdown: () => Promise<void>;
    };
    multiReviews: {
      init: () => Promise<void>;
      shutdown: () => Promise<void>;
    };
    nativeAgents: {
      init: () => Promise<void>;
      shutdown: () => Promise<void>;
      ensureSession: (input: Record<string, unknown>) => Promise<unknown>;
    };
  };
  internals.buildPipelines.init = mock(async () => {
    calls.push("pipelines:init");
  });
  internals.multiReviews.init = mock(async () => {
    calls.push("reviews:init");
    throw new Error("review restore failed");
  });
  internals.nativeAgents.init = mock(async () => {
    calls.push("native:init");
    throw new Error("restore failed");
  });
  // A complete session record: the result schema is the model (plan item 7010).
  internals.nativeAgents.ensureSession = mock(async (input) => ({
    ...input,
    version: 1,
    key: "env-1:codex:env-env-1:tab-1",
    origin: "interactive-native",
    interactionPolicy: { version: 1, mode: "interactive" },
    createdAt: "2026-11-07T00:00:00.000Z",
    updatedAt: "2026-11-07T00:00:00.000Z",
    providerSessionId: "provider-1",
  }));
  internals.nativeAgents.shutdown = mock(async () => {
    calls.push("native:shutdown");
    throw new Error("native drain failed");
  });
  internals.buildPipelines.shutdown = mock(async () => {
    calls.push("pipelines:shutdown");
  });
  internals.multiReviews.shutdown = mock(async () => {
    calls.push("reviews:shutdown");
    throw new Error("review drain failed");
  });

  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    await expect(backend.init()).resolves.toBeUndefined();
    expect(calls).toEqual(["tools:start", "pipelines:init", "reviews:init", "native:init"]);
    await expect(
      backend.invoke("ensure_native_agent_session", {
        environmentId: "env-1",
        agent: "codex",
        logicalSessionKey: "env-env-1:tab-1",
      }),
    ).resolves.toMatchObject({ providerSessionId: "provider-1" });
    expect(internals.nativeAgents.ensureSession).toHaveBeenCalledWith({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: "env-env-1:tab-1",
      title: undefined,
      model: undefined,
      reasoningEffort: undefined,
      phase: undefined,
    });

    await expect(backend.shutdown()).resolves.toBeUndefined();
    expect(calls.slice(-4)).toEqual([
      "native:shutdown",
      "pipelines:shutdown",
      "reviews:shutdown",
      "tools:stop",
    ]);
  } finally {
    console.warn = originalWarn;
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("starts Control MCP after recovery and re-reserves preview ports on late success until shutdown", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-control-ready-"));
  let releaseNativeInit!: () => void;
  let markNativeInitStarted!: () => void;
  const nativeInitGate = new Promise<void>((resolve) => {
    releaseNativeInit = resolve;
  });
  const nativeInitStarted = new Promise<void>((resolve) => {
    markNativeInitStarted = resolve;
  });
  let stateChanged: () => void = () => undefined;
  let info: { url: string; descriptorFile: string } | null = null;
  const emit = mock((_event: string, _payload: unknown) => undefined);
  const controlMcp = {
    onStateChange: (listener: () => void) => {
      stateChanged = listener;
      return () => undefined;
    },
    getInfo: mock(() => info),
    getSettings: mock(() => ({
      enabled: true,
      running: false,
      url: "http://127.0.0.1:34122/mcp",
      token: "",
      error: null,
      credentials: [],
    })),
    rotateToken: mock(async () => {
      throw new Error("not used");
    }),
    createCredential: mock(async () => {
      throw new Error("not used");
    }),
    rotateCredential: mock(async () => {
      throw new Error("not used");
    }),
    revokeCredential: mock(async () => {
      throw new Error("not used");
    }),
    issueCoordinatorCredential: mock(() => {
      throw new Error("not used");
    }),
    revokeCoordinatorCredentials: mock(() => undefined),
    start: mock(async () => undefined),
    stop: mock(async () => undefined),
  };
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit,
    agentTools: fakeAgentTools(),
    controlMcp,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  const internals = backend as unknown as {
    nativeAgents: { init: () => Promise<void> };
  };
  internals.nativeAgents.init = mock(async () => {
    markNativeInitStarted();
    await nativeInitGate;
  });

  try {
    const initialization = backend.init();
    await nativeInitStarted;
    expect(controlMcp.start).not.toHaveBeenCalled();

    releaseNativeInit();
    await initialization;
    expect(controlMcp.start).toHaveBeenCalledTimes(1);
    const reserve = spyOn(backend.previews!, "reservePorts");
    try {
      info = { url: "http://127.0.0.1:45001/mcp", descriptorFile: "unused" };
      stateChanged();
      expect(reserve).toHaveBeenCalledWith("backend", [45001]);
      expect(emit).toHaveBeenCalledWith("control-mcp-state-changed", {});
      reserve.mockClear();
      emit.mockClear();
      const stopping = backend.shutdown();
      stateChanged();
      expect(reserve).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      await stopping;
    } finally {
      reserve.mockRestore();
    }
  } finally {
    releaseNativeInit();
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

type ControlledInterval = {
  active: boolean;
  callback: () => void;
  delay: number;
  handle: ReturnType<typeof setInterval>;
  unref: ReturnType<typeof mock>;
};

/**
 * Replace the global interval timers so a sweep can be driven by hand.
 *
 * The sweep under test fires every two seconds and must keep firing for the
 * life of the backend, which no real-time test can observe without either
 * sleeping or accepting flakiness.
 */
function controlledIntervals() {
  const intervals: ControlledInterval[] = [];
  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    delay = 0,
  ) => {
    const unref = mock(() => undefined);
    const handle = { unref } as unknown as ReturnType<typeof setInterval>;
    intervals.push({ active: true, callback, delay, handle, unref });
    return handle;
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(globalThis, "clearInterval").mockImplementation(((
    handle: ReturnType<typeof setInterval>,
  ) => {
    const interval = intervals.find((candidate) => candidate.handle === handle);
    if (interval) interval.active = false;
  }) as typeof clearInterval);
  return {
    intervals,
    clearIntervalSpy,
    tick(delay: number): void {
      for (const interval of intervals) {
        if (interval.active && interval.delay === delay) interval.callback();
      }
    },
    restore(): void {
      clearIntervalSpy.mockRestore();
      setIntervalSpy.mockRestore();
    },
  };
}

describe("native-agent activity reconciliation lifecycle", () => {
  test("fences interrupted setup and adopts pending setup exactly once", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-interrupted-setup-"));
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
      context: { storage: StorageService };
    };
    const ensureEnvironmentSetup = mock(async () => undefined);
    internals.commands.set("ensure_environment_setup", ensureEnvironmentSetup);

    const interrupted = {
      ...createEnvironment("project-1"),
      id: "env-setup-interrupted",
      status: "running" as const,
      setupPhase: "running" as const,
      setupScriptsComplete: false,
      setupSessionId: "setup-env-setup-interrupted",
      setupStartedAt: "2026-08-04T10:00:00.000Z",
      pendingAgentLaunch: true,
    };
    const pending = {
      ...createEnvironment("project-1"),
      id: "env-setup-pending",
      status: "running" as const,
      setupPhase: "pending" as const,
      setupScriptsComplete: false,
      pendingAgentLaunch: true,
    };
    const failed = {
      ...createEnvironment("project-1"),
      id: "env-setup-failed",
      status: "running" as const,
      setupPhase: "failed" as const,
      setupScriptsComplete: false,
      lifecycleError: "Keep this failure",
    };
    await internals.context.storage.addEnvironment(interrupted);
    await internals.context.storage.addEnvironment(pending);
    await internals.context.storage.addEnvironment(failed);

    try {
      await backend.init();
      await backend.init();

      expect(ensureEnvironmentSetup).toHaveBeenCalledTimes(1);
      expect(ensureEnvironmentSetup).toHaveBeenCalledWith(
        { environmentId: pending.id },
        expect.any(Object),
      );
      expect(await internals.context.storage.getEnvironment(interrupted.id)).toMatchObject({
        status: "running",
        setupPhase: "failed",
        setupScriptsComplete: false,
        setupSessionId: interrupted.setupSessionId,
        setupStartedAt: interrupted.setupStartedAt,
        setupCompletedAt: expect.any(String),
        lifecycleError: "Environment setup was interrupted. Retry setup to continue.",
        pendingAgentLaunch: true,
      });
      expect(await internals.context.storage.getEnvironment(pending.id)).toMatchObject({
        setupPhase: "pending",
        setupScriptsComplete: false,
        pendingAgentLaunch: true,
      });
      expect(await internals.context.storage.getEnvironment(failed.id)).toMatchObject({
        setupPhase: "failed",
        lifecycleError: "Keep this failure",
      });
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("coalesces tab-resource sweeps on a one-minute cadence", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-tab-resource-sweep-"));
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      activityJobClock: { now: time.now, timers: time.timerFactory },
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const teardownGate = deferred<unknown>();
    const orphanGate = deferred<unknown>();
    const reconcileTabTeardowns = mock(() =>
      reconcileTabTeardowns.mock.calls.length === 1
        ? Promise.resolve({ completed: 0 })
        : teardownGate.promise,
    );
    const reconcileOrphans = mock(() =>
      reconcileOrphans.mock.calls.length === 1
        ? Promise.resolve({ terminals: 0, nativeSessions: 0, tmuxSessions: 0 })
        : orphanGate.promise,
    );
    const internals = backend as unknown as {
      commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.commands.set("reconcile_tab_teardowns", reconcileTabTeardowns);
    internals.commands.set("reconcile_orphaned_tab_resources", reconcileOrphans);
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
    const quiet = backend as unknown as {
      promptQueues: { drainAll: () => Promise<void> };
      agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
      coordinators: {
        reconcileWorkflowNotifications: () => Promise<void>;
        reconcileWorkerDelegations: () => Promise<void>;
      };
    };
    quiet.promptQueues.drainAll = mock(async () => undefined);
    quiet.agentMail.refreshPresence = mock(async () => undefined);
    quiet.agentMail.drainInjects = mock(async () => undefined);
    quiet.coordinators.reconcileWorkflowNotifications = mock(async () => undefined);
    quiet.coordinators.reconcileWorkerDelegations = mock(async () => undefined);

    try {
      await backend.init();
      expect(reconcileTabTeardowns).toHaveBeenCalledTimes(1);
      expect(reconcileOrphans).toHaveBeenCalledTimes(1);

      // The tab-teardowns and tab-orphans jobs run on an elapsed 60 s
      // deadline; a pass still in flight holds the next one back.
      await time.advance(60_000);
      await time.advance(60_000);
      expect(reconcileTabTeardowns).toHaveBeenCalledTimes(2);
      expect(reconcileOrphans).toHaveBeenCalledTimes(2);

      teardownGate.resolve({ completed: 0 });
      orphanGate.resolve({ terminals: 0, nativeSessions: 0, tmuxSessions: 0 });
      await waitForCondition(async () => {
        await time.advance(60_000);
        return (
          reconcileTabTeardowns.mock.calls.length === 3 && reconcileOrphans.mock.calls.length === 3
        );
      }, "completed tab-resource sweep to release its coalescing guard");
      expect(reconcileTabTeardowns).toHaveBeenCalledTimes(3);
      expect(reconcileOrphans).toHaveBeenCalledTimes(3);

      await backend.shutdown();
      await time.advance(180_000);
      expect(reconcileTabTeardowns).toHaveBeenCalledTimes(3);
      expect(reconcileOrphans).toHaveBeenCalledTimes(3);
    } finally {
      teardownGate.resolve({ completed: 0 });
      orphanGate.resolve({ terminals: 0, nativeSessions: 0, tmuxSessions: 0 });
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("awaits initial activity hydration before startup completes", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-native-activity-init-"));
    const hydration = deferred<void>();
    const calls: string[] = [];
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => {
      calls.push("hydrate:start");
      await hydration.promise;
      calls.push("hydrate:end");
    });

    try {
      let initialized = false;
      const initialization = backend.init().then(() => {
        initialized = true;
      });
      await waitForCondition(
        () => calls.includes("hydrate:start"),
        "initial native-agent activity hydration",
      );

      expect(initialized).toBe(false);
      expect(calls).toEqual(["hydrate:start"]);

      hydration.resolve(undefined);
      await initialization;
      expect(initialized).toBe(true);
      expect(calls).toEqual(["hydrate:start", "hydrate:end"]);
    } finally {
      hydration.resolve(undefined);
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("isolates an initial activity hydration failure and leaves commands available", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ork-backend-native-activity-failure-"),
    );
    const tools = fakeAgentTools();
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: tools,
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => {
      throw new Error("activity snapshot unavailable");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await expect(backend.init()).resolves.toBeUndefined();
      await expect(
        backend.invoke("get_environment_snapshots", {
          projectId: "project-1",
        }),
      ).resolves.toEqual([]);
      expect(tools.start).toHaveBeenCalledTimes(1);
      expect(internals.nativeAgents.reconcileAgentActivity).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /startup\.step-failed step=native-agent-activity .*activity snapshot unavailable/,
        ),
      );
    } finally {
      warn.mockRestore();
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("runs activity reconciliation periodically and stops it on shutdown", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-native-activity-sweep-"));
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      activityJobClock: { now: time.now, timers: time.timerFactory },
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
      promptQueues: {
        drainAll: () => Promise<void>;
        shutdown: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
    internals.promptQueues.drainAll = mock(async () => undefined);
    internals.promptQueues.shutdown = mock(async () => undefined);
    const reconcilePendingEnvironmentRenames = mock(async () => undefined);
    internals.commands.set(
      "reconcile_pending_environment_renames",
      reconcilePendingEnvironmentRenames,
    );

    const agentMail = (
      backend as unknown as {
        agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
      }
    ).agentMail;
    agentMail.refreshPresence = mock(async () => undefined);
    agentMail.drainInjects = mock(async () => undefined);

    try {
      await backend.init();
      expect(internals.nativeAgents.reconcileAgentActivity).toHaveBeenCalledTimes(1);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(1);
      expect(reconcilePendingEnvironmentRenames).toHaveBeenCalledTimes(1);

      await time.advance(2_000);
      expect(internals.nativeAgents.reconcileAgentActivity).toHaveBeenCalledTimes(2);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(2);
      expect(reconcilePendingEnvironmentRenames).toHaveBeenCalledTimes(2);

      await backend.shutdown();
      expect(internals.promptQueues.shutdown).toHaveBeenCalledTimes(1);

      await time.advance(4_000);
      expect(internals.nativeAgents.reconcileAgentActivity).toHaveBeenCalledTimes(2);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(2);
      expect(reconcilePendingEnvironmentRenames).toHaveBeenCalledTimes(2);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("slows the tmux queue drain while nothing is pending and wakes it on a queue change", async () => {
    // Efficiency 2001 (L-4): a pass that finds no tmux queue with work asks
    // for the 30 s safety cadence; a prompt-queue change pulls it forward.
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-tmux-queue-cadence-"));
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      activityJobClock: { now: time.now, timers: time.timerFactory },
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
      promptQueues: {
        drainAll: () => Promise<number>;
        shutdown: () => Promise<void>;
      };
      context: {
        storage: { context: { changes: { announce: (resource: string, id: string) => void } } };
      };
      agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
    let pending = 0;
    internals.promptQueues.drainAll = mock(async () => pending);
    internals.promptQueues.shutdown = mock(async () => undefined);
    internals.agentMail.refreshPresence = mock(async () => undefined);
    internals.agentMail.drainInjects = mock(async () => undefined);

    try {
      await backend.init();
      // The startup pass, then the job's first pass.
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(1);
      await time.advance(2_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(2);

      // Nothing pending: no pass for the next 2 s ticks.
      await time.advance(10_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(2);

      // A queued prompt arrives during the long interval and is drained now.
      pending = 1;
      internals.context.storage.context.changes.announce("prompt-queue", "tmux\0environment\0tab");
      await time.advance(0);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(3);

      // While it is pending the 2 s cadence is back.
      await time.advance(2_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(4);

      // Once drained, the safety pass still runs within 30 s.
      pending = 0;
      await time.advance(2_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(5);
      await time.advance(28_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(5);
      await time.advance(2_000);
      expect(internals.promptQueues.drainAll).toHaveBeenCalledTimes(6);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("isolates a rejected sweep and keeps reconciling on the next tick", async () => {
    // The activity job is a separate failure boundary from the awaited
    // hydration at startup: a bridge that is briefly unreachable rejects here
    // every two seconds, and an unhandled rejection would tear the backend
    // down rather than simply skipping one sweep.
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ork-backend-native-activity-tick-failure-"),
    );
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      activityJobClock: { now: time.now, timers: time.timerFactory },
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    let sweeps = 0;
    internals.nativeAgents.reconcileAgentActivity = mock(async () => {
      sweeps += 1;
      // The first call is the awaited startup hydration, which is covered by
      // its own test; only the interval callback fails here.
      if (sweeps > 1) throw new Error("activity sweep unavailable");
    });
    const quiet = backend as unknown as {
      promptQueues: { drainAll: () => Promise<void> };
      agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
      coordinators: {
        reconcileWorkflowNotifications: () => Promise<void>;
        reconcileWorkerDelegations: () => Promise<void>;
      };
    };
    quiet.promptQueues.drainAll = mock(async () => undefined);
    quiet.agentMail.refreshPresence = mock(async () => undefined);
    quiet.agentMail.drainInjects = mock(async () => undefined);
    quiet.coordinators.reconcileWorkflowNotifications = mock(async () => undefined);
    quiet.coordinators.reconcileWorkerDelegations = mock(async () => undefined);
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await backend.init();
      expect(sweeps).toBe(1);

      await time.advance(2_000);
      await waitForCondition(
        () =>
          warn.mock.calls.some(([message]) =>
            /job\.failed scope=\S*:activity /.test(String(message)),
          ),
        "the failed sweep to be reported",
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/job\.failed scope=\S*:activity .*activity sweep unavailable/),
      );

      // The backend is still serving commands, and the job survived its own
      // run throwing.
      await expect(
        backend.invoke("get_environment_snapshots", {
          projectId: "project-1",
        }),
      ).resolves.toEqual([]);
      await time.advance(2_000);
      await waitForCondition(() => sweeps === 3, "a later sweep after the failed one");
    } finally {
      await backend.shutdown().catch(() => undefined);
      warn.mockRestore();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("arms the activity sweep once across repeated init calls", async () => {
    // `init()` is re-entered by supervisors that retry a partially failed
    // startup. A second set of activity jobs would double every bridge poll
    // for the life of the process, and only the newest would stop on shutdown.
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ork-backend-native-activity-idempotent-"),
    );
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      activityJobClock: { now: time.now, timers: time.timerFactory },
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      context: { storage: StorageService };
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
    const clearBackendTerminalSessionIds = spyOn(
      internals.context.storage,
      "clearBackendTerminalSessionIds",
    );
    const quiet = backend as unknown as {
      promptQueues: { drainAll: () => Promise<void> };
      agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
      coordinators: {
        reconcileWorkflowNotifications: () => Promise<void>;
        reconcileWorkerDelegations: () => Promise<void>;
      };
    };
    quiet.promptQueues.drainAll = mock(async () => undefined);
    quiet.agentMail.refreshPresence = mock(async () => undefined);
    quiet.agentMail.drainInjects = mock(async () => undefined);
    quiet.coordinators.reconcileWorkflowNotifications = mock(async () => undefined);
    quiet.coordinators.reconcileWorkerDelegations = mock(async () => undefined);

    try {
      await backend.init();
      await backend.init();

      const jobs = (backend as unknown as { activityJobs: { jobs: BackendActivityJob[] } })
        .activityJobs.jobs;
      expect(jobs.filter((job) => job.name === "activity")).toHaveLength(1);
      expect(clearBackendTerminalSessionIds).toHaveBeenCalledTimes(1);
      await time.advance(2_000);
      // Two init calls, one activity job: three reconciles, not four.
      expect(internals.nativeAgents.reconcileAgentActivity).toHaveBeenCalledTimes(3);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("runs the activity bundle as named due jobs with elapsed maintenance deadlines", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-activity-jobs-"));
    const time = new ManualTime(0);
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
      activityJobClock: { now: time.now, timers: time.timerFactory },
    });
    const internals = backend as unknown as {
      context: { storage: StorageService };
      commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
      promptQueues: { drainAll: () => Promise<void> };
      agentMail: {
        refreshPresence: () => Promise<void>;
        drainInjects: () => Promise<void>;
      };
      coordinators: {
        reconcileWorkflowNotifications: () => Promise<void>;
        reconcileWorkerDelegations: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => undefined);
    internals.nativeAgents.init = mock(async () => undefined);
    let activityGate: Promise<void> | null = null;
    internals.nativeAgents.reconcileAgentActivity = mock(async () => {
      if (activityGate) await activityGate;
    });
    internals.promptQueues.drainAll = mock(async () => undefined);
    internals.agentMail.refreshPresence = mock(async () => undefined);
    internals.agentMail.drainInjects = mock(async () => undefined);
    internals.coordinators.reconcileWorkflowNotifications = mock(async () => undefined);
    internals.coordinators.reconcileWorkerDelegations = mock(async () => undefined);
    const renames = mock(async () => undefined);
    internals.commands.set("reconcile_pending_environment_renames", renames);
    const teardowns = mock(async () => ({ completed: 0 }));
    internals.commands.set("reconcile_tab_teardowns", teardowns);
    const retiredReviews = spyOn(internals.context.storage, "reconcileRetiredLoopedReviews");
    const { intervals, restore } = controlledIntervals();

    try {
      await backend.init();
      await backend.init();
      const jobs = (backend as unknown as { activityJobs: { jobs: BackendActivityJob[] } })
        .activityJobs.jobs;
      for (const name of ["coordinator-repair", "claude-state", "pending-renames"]) {
        const job = jobs.find((entry) => entry.name === name);
        expect(job).toBeDefined();
        expect(job!.priority).toBe("recovery");
        expect(RECURRING_JOB_CATALOGUE[job!.kind].priority).toBe(job!.priority);
      }
      const retirementJob = jobs.find((entry) => entry.name === "retired-looped-reviews");
      expect(retirementJob?.priority).toBe("maintenance");
      expect(retirementJob?.intervalMs).toBe(60_000);
      expect(retiredReviews.mock.calls.length).toBeGreaterThan(0);
      // No 2 s bundle and no 60 s tab timer: the jobs own those cadences. The
      // node ticket-sync fallback and the log detail expiry check are separate
      // 60 s timers, not tab cleanup; a repeated init must not add a second.
      const ticketSyncTimer = (
        backend as unknown as { nodeCoordination: { ticketSyncTimer: unknown } }
      ).nodeCoordination.ticketSyncTimer;
      expect(ticketSyncTimer).toBeDefined();
      // The log-detail expiry check is the log policy service's own 60 s
      // timer; a second `init` must not start a second service beside it.
      const logPolicyExpiryTimer = (
        backend as unknown as { runtime: { logPolicy?: { expiryTimer: unknown } } }
      ).runtime.logPolicy?.expiryTimer;
      expect(logPolicyExpiryTimer).toBeDefined();
      expect(intervals.filter((interval) => interval.handle === logPolicyExpiryTimer)).toHaveLength(
        1,
      );
      // The shared usage readings' last-resort sync is a third separate 60 s
      // timer, also started once however many times init runs.
      const usageSyncTimer = (backend as unknown as { usageSyncTimer: unknown }).usageSyncTimer;
      expect(usageSyncTimer).toBeTruthy();
      expect(intervals.filter((interval) => interval.handle === usageSyncTimer)).toHaveLength(1);
      expect(intervals.filter((interval) => interval.delay === 2_000)).toHaveLength(0);
      expect(
        intervals.filter(
          (interval) =>
            interval.delay === 60_000 &&
            interval.handle !== ticketSyncTimer &&
            interval.handle !== logPolicyExpiryTimer &&
            interval.handle !== usageSyncTimer,
        ),
      ).toHaveLength(0);
      const startup = {
        activity: (internals.nativeAgents.reconcileAgentActivity as ReturnType<typeof mock>).mock
          .calls.length,
        presence: (internals.agentMail.refreshPresence as ReturnType<typeof mock>).mock.calls
          .length,
        repair: (internals.coordinators.reconcileWorkflowNotifications as ReturnType<typeof mock>)
          .mock.calls.length,
        teardowns: teardowns.mock.calls.length,
        retiredReviews: retiredReviews.mock.calls.length,
      };

      // A hung activity sweep no longer holds back presence refreshes, which
      // must keep renewing the 4 s presence TTL every 2 s.
      let release!: () => void;
      activityGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await time.advance(10_000);
      expect(
        (internals.nativeAgents.reconcileAgentActivity as ReturnType<typeof mock>).mock.calls
          .length - startup.activity,
      ).toBe(1);
      expect(
        (internals.agentMail.refreshPresence as ReturnType<typeof mock>).mock.calls.length -
          startup.presence,
      ).toBe(5);
      release();
      activityGate = null;

      // Maintenance runs on its own elapsed 60 s deadline, once per minute.
      await time.advance(50_000);
      expect(
        (internals.coordinators.reconcileWorkflowNotifications as ReturnType<typeof mock>).mock
          .calls.length - startup.repair,
      ).toBe(1);
      expect(teardowns.mock.calls.length - startup.teardowns).toBe(1);
      expect(retiredReviews.mock.calls.length - startup.retiredReviews).toBe(1);
      await time.advance(60_000);
      expect(teardowns.mock.calls.length - startup.teardowns).toBe(2);
      expect(retiredReviews.mock.calls.length - startup.retiredReviews).toBe(2);

      await backend.shutdown();
      const afterShutdown = teardowns.mock.calls.length;
      const retirementsAfterShutdown = retiredReviews.mock.calls.length;
      await time.advance(120_000);
      expect(teardowns.mock.calls.length).toBe(afterShutdown);
      expect(retiredReviews.mock.calls.length).toBe(retirementsAfterShutdown);
    } finally {
      await backend.shutdown().catch(() => undefined);
      restore();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("activity fault wiring isolates owners and reports suppression and recovery", async () => {
    const create = async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-activity-jobs-"));
      const time = new ManualTime(0);
      const backend = new OrkestratorBackend({
        dataDir,
        toolchainBinDir: "",
        appRoot: "",
        resourceRoot: "",
        emit: () => undefined,
        agentTools: fakeAgentTools(),
        startupReapers: {
          localServers: async () => [],
          claudeTmuxRuntimes: async () => [],
        },
        activityJobClock: { now: time.now, timers: time.timerFactory },
      });
      const internals = backend as unknown as {
        logScope: string;
        context: { storage: StorageService };
        commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
        buildPipelines: { init: () => Promise<void> };
        nativeAgents: {
          init: () => Promise<void>;
          reconcileAgentActivity: () => Promise<void>;
        };
        promptQueues: { drainAll: () => Promise<void> };
        agentMail: {
          refreshPresence: () => Promise<void>;
          drainInjects: () => Promise<void>;
        };
        coordinators: {
          reconcileWorkflowNotifications: () => Promise<void>;
          reconcileWorkerDelegations: () => Promise<void>;
        };
      };
      internals.buildPipelines.init = mock(async () => undefined);
      internals.nativeAgents.init = mock(async () => undefined);
      internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
      internals.promptQueues.drainAll = mock(async () => undefined);
      internals.agentMail.refreshPresence = mock(async () => undefined);
      internals.agentMail.drainInjects = mock(async () => undefined);
      internals.coordinators.reconcileWorkflowNotifications = mock(async () => undefined);
      internals.coordinators.reconcileWorkerDelegations = mock(async () => undefined);
      const renames = mock(async () => undefined);
      internals.commands.set("reconcile_pending_environment_renames", renames);
      const teardowns = mock(async () => ({ completed: 0 }));
      internals.commands.set("reconcile_tab_teardowns", teardowns);
      await backend.init();
      return { backend, dataDir, internals, time };
    };
    const owners: Awaited<ReturnType<typeof create>>[] = [];
    const logs = captureLogs();
    let clock: ReturnType<typeof spyOn> | undefined;
    try {
      owners.push(await create());
      owners.push(await create());
      const [failed, healthy] = owners;
      const tick = async () => {
        await failed!.time.advance(2_000);
        await healthy!.time.advance(2_000);
      };
      let broken = true;
      failed!.internals.nativeAgents.reconcileAgentActivity = async () => {
        if (broken) throw new TypeError("activity unavailable");
      };
      let now = Date.now();
      clock = spyOn(Date, "now").mockImplementation(() => now);
      const events = () =>
        logs
          .records()
          .filter(
            (record) =>
              record.area === "backend.activity" &&
              owners.some((owner) =>
                String(record.fields?.scope).startsWith(`${owner.internals.logScope}:`),
              ),
          );
      for (let pass = 0; pass < 3; pass += 1) {
        await tick();
      }
      expect(events().map((record) => record.event)).toEqual(["job.failed"]);
      expect(events()[0]?.fields?.scope).toEqual(expect.stringMatching(/:activity$/));
      now += 60_000;
      await tick();
      expect(events().map((record) => record.event)).toEqual(["job.failed", "throttle.suppressed"]);
      broken = false;
      await tick();
      expect(events().map((record) => record.event)).toEqual([
        "job.failed",
        "throttle.suppressed",
        "throttle.recovered",
      ]);
      expect(events().at(-1)?.fields?.scope).toBe(events()[0]?.fields?.scope);
    } finally {
      clock?.mockRestore();
      for (const owner of owners) {
        await owner.backend.shutdown();
        await fs.rm(owner.dataDir, { recursive: true, force: true });
      }
      logs.restore();
    }
  });

  test("hydrates activity only after native agent launches are restored", async () => {
    // Reconciling first would read an empty launch registry and publish `idle`
    // for every environment whose agent is about to be restored.
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-native-activity-order-"));
    const calls: string[] = [];
    const backend = new OrkestratorBackend({
      dataDir,
      toolchainBinDir: "",
      appRoot: "",
      resourceRoot: "",
      emit: () => undefined,
      agentTools: fakeAgentTools(),
      startupReapers: {
        localServers: async () => [],
        claudeTmuxRuntimes: async () => [],
      },
    });
    const internals = backend as unknown as {
      buildPipelines: { init: () => Promise<void> };
      nativeAgents: {
        init: () => Promise<void>;
        reconcileAgentActivity: () => Promise<void>;
      };
    };
    internals.buildPipelines.init = mock(async () => {
      calls.push("pipelines:init");
    });
    internals.nativeAgents.init = mock(async () => {
      calls.push("native:init");
    });
    internals.nativeAgents.reconcileAgentActivity = mock(async () => {
      calls.push("native:reconcile");
    });

    try {
      await backend.init();
      expect(calls).toEqual(["pipelines:init", "native:init", "native:reconcile"]);
    } finally {
      await backend.shutdown().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test("shutdown clears backend-owned PR watch state before a new backend starts", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-pr-shutdown-"));
  const options = {
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  };
  const first = new OrkestratorBackend(options);
  let second: OrkestratorBackend | undefined;
  try {
    await first.init();
    const project = await first.invoke<{ id: string }>("add_project", {
      gitUrl: "https://github.com/acme/repo.git",
    });
    const environment = await first.invoke<{ id: string }>("create_environment", {
      projectId: project.id,
      name: "PR watch",
      // This test exercises backend-owned PR watch shutdown, not worktree
      // admission. The remote-only project deliberately has no local checkout.
      environmentType: "containerized",
    });
    await first.invoke("pr_monitor_watch", {
      environmentId: environment.id,
      mode: "create-pending",
    });
    await expect(
      first.invoke<{ entries: unknown[] }>("get_pr_monitor_state"),
    ).resolves.toMatchObject({ entries: [expect.objectContaining({ mode: "create-pending" })] });

    await first.shutdown();
    second = new OrkestratorBackend(options);
    await second.init();
    // The snapshot is also stamped with the new service's generation/revision.
    await expect(
      second.invoke<{ entries: unknown[] }>("get_pr_monitor_state"),
    ).resolves.toMatchObject({
      entries: [],
    });
  } finally {
    await first.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("shutdown closes lifecycle admission before draining accepted work", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-lifecycle-shutdown-"));
  const lifecycleTasks = new EnvironmentLifecycleTaskTracker();
  let finishOperation!: () => void;
  const operationBlocked = new Promise<void>((resolve) => {
    finishOperation = resolve;
  });
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    environmentLifecycleTasks: lifecycleTasks,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    await backend.init();
    const operation = lifecycleTasks.admit(() => operationBlocked);
    const shutdown = backend.shutdown();
    let shutdownFinished = false;
    void shutdown.then(() => {
      shutdownFinished = true;
    });

    await Promise.resolve();
    expect(shutdownFinished).toBe(false);
    expect(lifecycleTasks.isAccepting()).toBe(false);
    await expect(backend.invoke("greet", { name: "late" })).rejects.toThrow(
      "Backend is shutting down",
    );

    finishOperation();
    await operation;
    await expect(shutdown).resolves.toBeUndefined();
    expect(shutdownFinished).toBe(true);
  } finally {
    finishOperation();
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("startup reconciles a persisted creating environment before accepting commands", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-lifecycle-recovery-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: "interrupted",
    projectId: "project",
    name: "Interrupted",
    branch: "interrupted",
    containerId: null,
    status: "creating",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
  });
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    await backend.init();
    await expect(
      backend.invoke<{ status: string; lifecycleError?: string }[]>("get_environments", {
        projectId: "project",
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "interrupted",
        status: "error",
        lifecycleError: expect.stringContaining("interrupted"),
      }),
    ]);
  } finally {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("startup completes a persisted environment rename without renderer hydration", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-rename-recovery-"));
  const toolchainBinDir = path.join(dataDir, "bin");
  await fs.mkdir(toolchainBinDir, { recursive: true });
  const codexPath = path.join(toolchainBinDir, "codex");
  await fs.writeFile(
    codexPath,
    `#!/bin/sh
out=""
previous=""
for argument in "$@"; do
  if [ "$previous" = "--output-last-message" ]; then out="$argument"; fi
  previous="$argument"
done
[ -n "$out" ] || exit 2
printf '%s\n' '{"slug":"Backend Managed Name"}' > "$out"
`,
    { mode: 0o755 },
  );
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    ...createEnvironment("project", {
      name: "20260827-154209",
      environmentType: "local",
      pendingRenamePrompt: "Keep naming active when no renderer is mounted",
    }),
    id: "pending-backend-rename",
    status: "running",
    setupScriptsComplete: true,
    setupPhase: "ready",
  });
  const events: string[] = [];
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir,
    appRoot: "",
    resourceRoot: "",
    emit: (event) => events.push(event),
    agentTools: fakeAgentTools(),
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  try {
    await backend.init();
    const internalStorage = (backend as unknown as { context: { storage: StorageService } }).context
      .storage;
    // The event is emitted after persistence, so waiting on it covers both
    // observable effects and cannot race the assertion below.
    await waitForCondition(
      () => events.includes("environment-renamed"),
      "the backend-owned environment rename event",
    );

    const renamed = await internalStorage.getEnvironment("pending-backend-rename");
    expect(renamed).toMatchObject({
      name: "backend-managed-name",
      branch: "backend-managed-name-pendingbacke-r1",
    });
    expect(renamed).not.toHaveProperty("pendingRenamePrompt");
    expect(events).toContain("environment-renamed");
  } finally {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("startup re-admits interrupted deletion while its tombstone continues blocking writes", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-delete-recovery-"));
  const storage = new StorageService(dataDir);
  const releaseTermination = deferred<void>();
  const terminationStarted = deferred<void>();
  const environmentId = "interrupted-delete";
  const originalWarn = console.warn;
  await storage.init();
  await storage.addEnvironment({
    id: environmentId,
    projectId: "project",
    name: "Interrupted delete",
    branch: "interrupted-delete",
    containerId: null,
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: path.join(dataDir, "interrupted-delete-worktree"),
    deletionRequestedAt: new Date(1).toISOString(),
    lifecycleOperation: "deleting",
    lifecycleOperationStartedAt: new Date(1).toISOString(),
  });
  const runtime = new BackendRuntime({
    emit: () => undefined,
    localServers: {
      terminateProcessTree: async () => {
        terminationStarted.resolve();
        await releaseTermination.promise;
        return true;
      },
    },
  });
  runtime.localServers.adoptProcess(`codex:${environmentId}`, createFakeChild(fakePid(96001)));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    runtime,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });

  try {
    // An empty fixture worktree has no tmux runtime to clean up. That
    // best-effort warning is unrelated to lifecycle recovery under test.
    console.warn = () => undefined;
    await backend.init();
    await terminationStarted.promise;

    await expect(
      storage.savePromptQueue(`codex env-${environmentId}:tab-1`, environmentId, [{ id: "late" }]),
    ).rejects.toThrow("being deleted");
    await expect(storage.getEnvironment(environmentId)).resolves.toMatchObject({
      deletionRequestedAt: expect.any(String),
      lifecycleOperation: "deleting",
    });

    releaseTermination.resolve();
    await waitForCondition(
      async () => (await storage.getEnvironment(environmentId)) === null,
      "re-admitted deletion to remove the environment",
    );
    expect(runtime.localServers.process(`codex:${environmentId}`)).toBeUndefined();
  } finally {
    console.warn = originalWarn;
    releaseTermination.resolve();
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("shutdown applies one deadline across lifecycle and local-operation drains", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-shutdown-deadline-"));
  const storage = new StorageService(dataDir);
  const releaseFirstTermination = deferred<void>();
  const firstTerminationStarted = deferred<void>();
  const environmentId = "blocked-delete";
  let terminationAttempts = 0;
  const originalWarn = console.warn;
  await storage.init();
  await storage.addEnvironment({
    id: environmentId,
    projectId: "project",
    name: "Blocked delete",
    branch: "blocked-delete",
    containerId: null,
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: path.join(dataDir, "blocked-delete-worktree"),
  });
  const runtime = new BackendRuntime({
    emit: () => undefined,
    localServers: {
      terminateProcessTree: async () => {
        terminationAttempts += 1;
        if (terminationAttempts === 1) {
          firstTerminationStarted.resolve();
          await releaseFirstTermination.promise;
        }
        return true;
      },
    },
  });
  runtime.localServers.adoptProcess(`codex:${environmentId}`, createFakeChild(fakePid(96002)));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    runtime,
    environmentLifecycleDrainTimeoutMs: 20,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });

  let deletion: Promise<void> | undefined;
  const design = (backend as unknown as { context: { design: { close(): Promise<void> } } }).context
    .design;
  const closeDesign = spyOn(design, "close");
  try {
    // An empty fixture worktree has no tmux runtime to clean up. That
    // best-effort warning is unrelated to shutdown coordination under test.
    console.warn = () => undefined;
    await backend.init();
    deletion = backend.invoke("delete_environment", { environmentId });
    await firstTerminationStarted.promise;

    const shutdown = backend.shutdown();
    await expect(resolvesWithin(shutdown, 1_000)).resolves.toBe("resolved");
    expect(terminationAttempts).toBe(2);
    expect(runtime.localServers.process(`codex:${environmentId}`)).toBeUndefined();
    expect(closeDesign).not.toHaveBeenCalled();

    releaseFirstTermination.resolve();
    // Await directly so a rejection reports its cause, not just a failed
    // `.resolves` matcher (this previously hid a closed design coordinator).
    expect(await deletion).toBeUndefined();
    expect(await storage.getEnvironment(environmentId)).toBeNull();
    await waitForCondition(() => closeDesign.mock.calls.length === 1, "deferred design close");
    await closeDesign.mock.results[0]!.value;
  } finally {
    console.warn = originalWarn;
    releaseFirstTermination.resolve();
    await deletion?.catch(() => undefined);
    await backend.shutdown().catch(() => undefined);
    closeDesign.mockRestore();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("startup fails closed when reconciliation cannot persist its result", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-lifecycle-failclosed-"));
  const seed = new StorageService(dataDir);
  await seed.init();
  await seed.addEnvironment({
    id: "interrupted",
    projectId: "project",
    name: "Interrupted",
    branch: "interrupted",
    containerId: null,
    status: "creating",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
  });
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    startupReapers: {
      localServers: async () => [],
      claudeTmuxRuntimes: async () => [],
    },
  });
  const storage = (
    backend as unknown as {
      context: { storage: StorageService };
    }
  ).context.storage;
  const realUpdate = storage.updateEnvironment.bind(storage);
  storage.updateEnvironment = (async () => {
    throw new Error("environments.json is read-only");
  }) as StorageService["updateEnvironment"];

  try {
    // Serving commands on top of a `creating` record this backend can never
    // finish would report progress that will never arrive, so init must reject
    // rather than continue past a failed reconciliation.
    await expect(backend.init()).rejects.toThrow("environments.json is read-only");
    storage.updateEnvironment = realUpdate;
    await expect(storage.getEnvironment("interrupted")).resolves.toMatchObject({
      status: "creating",
    });
  } finally {
    storage.updateEnvironment = realUpdate;
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("turn-end observation finishes before the same-edge prompt queue drain", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-turn-end-order-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
  });
  const internal = backend as unknown as {
    context: { webAnnotations: { noteTurnEnded: (input: unknown) => Promise<void> } };
    nativeAgents: {
      options: { onActivityTransition: (event: Record<string, unknown>) => void };
      drainPromptQueueForSession: (input: unknown) => Promise<void>;
    };
  };
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const order: string[] = [];
  const note = spyOn(internal.context.webAnnotations, "noteTurnEnded").mockImplementation(
    async () => {
      order.push("observe");
      await paused;
      order.push("outcome-recorded");
    },
  );
  const drain = spyOn(internal.nativeAgents, "drainPromptQueueForSession").mockImplementation(
    async () => {
      order.push("next-prompt");
    },
  );
  try {
    internal.nativeAgents.options.onActivityTransition({
      environmentId: "env-1",
      logicalSessionKey: "env-env-1:tab-1",
      agent: "codex",
      owner: "environment",
      previousState: "working",
      state: "idle",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(note).toHaveBeenCalledTimes(1);
    expect(drain).not.toHaveBeenCalled();
    resume();
    await waitForCondition(() => drain.mock.calls.length === 1, "same-edge prompt drain");
    expect(order).toEqual(["observe", "outcome-recorded", "next-prompt"]);
  } finally {
    resume();
    note.mockRestore();
    drain.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("production activity wiring forwards worker waiting/idle/working edges and preserves the tab key", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worker-edges-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
  });
  const internal = backend as unknown as {
    nativeAgents: { options: { onActivityTransition: (event: Record<string, unknown>) => void } };
    coordinators: { noteWorkerActivity: (event: unknown) => Promise<void> };
  };
  const note = spyOn(internal.coordinators, "noteWorkerActivity").mockResolvedValue(undefined);
  try {
    const base = {
      environmentId: "env:one",
      logicalSessionKey: "env-env:one:tab:two",
      owner: "environment",
    };
    const transition = internal.nativeAgents.options.onActivityTransition;
    for (const state of ["waiting", "idle", "waiting", "working"]) transition({ ...base, state });
    for (const state of ["unknown"]) transition({ ...base, state });
    transition({ ...base, state: "waiting", owner: "coordinator" });
    transition({ ...base, state: "waiting", logicalSessionKey: "env-other:tab:two" });
    transition({ ...base, state: "waiting", logicalSessionKey: undefined });
    expect(note.mock.calls).toEqual([
      [{ environmentId: "env:one", tabId: "tab:two", state: "waiting" }],
      [{ environmentId: "env:one", tabId: "tab:two", state: "idle" }],
      [{ environmentId: "env:one", tabId: "tab:two", state: "waiting" }],
      [{ environmentId: "env:one", tabId: "tab:two", state: "working" }],
    ]);
  } finally {
    note.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("production excerpt wiring looks up the exact session and falls back within five seconds", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worker-excerpt-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
  });
  const internal = backend as unknown as {
    context: { storage: StorageService };
    nativeAgents: { getProjection: (input: unknown) => Promise<{ messages: unknown[] }> };
    coordinators: {
      options: {
        lastAssistantExcerpt: (environmentId: string, tabId: string) => Promise<string | undefined>;
      };
    };
  };
  const sessions = spyOn(
    internal.context.storage,
    "readNativeAgentSessionsSnapshot",
  ).mockResolvedValue([
    { environmentId: "e", logicalSessionKey: "env-e:other", agent: "claude" },
    { environmentId: "e", logicalSessionKey: "env-e:tab:one", agent: "codex" },
  ] as Awaited<ReturnType<StorageService["listNativeAgentSessions"]>>);
  const projection = spyOn(internal.nativeAgents, "getProjection").mockResolvedValue({
    messages: [{ role: "assistant", content: "Worker result" }],
  });
  try {
    const excerpt = internal.coordinators.options.lastAssistantExcerpt;
    expect(await excerpt("e", "missing")).toBeUndefined();
    expect(projection).not.toHaveBeenCalled();
    expect(await excerpt("e", "tab:one")).toBe("Worker result");
    expect(projection).toHaveBeenLastCalledWith({
      environmentId: "e",
      logicalSessionKey: "env-e:tab:one",
      agent: "codex",
      messageLimit: 6,
    });
    projection.mockRejectedValueOnce(new Error("bridge offline"));
    expect(await excerpt("e", "tab:one")).toBeUndefined();
    let rejectLate!: (error: Error) => void;
    projection.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        }),
    );
    const startedAt = performance.now();
    expect(await excerpt("e", "tab:one")).toBeUndefined();
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4_900);
    expect(performance.now() - startedAt).toBeLessThan(6_000);
    rejectLate(new Error("late bridge rejection"));
    await Promise.resolve();
  } finally {
    sessions.mockRestore();
    projection.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
}, 10_000);

test("production waiting-blocker wiring reads the worker's pending interactions", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worker-blocker-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: fakeAgentTools(),
  });
  const internal = backend as unknown as {
    context: { storage: StorageService };
    nativeAgents: {
      getProjection: (input: unknown) => Promise<unknown>;
      getSessionStateUpdate: (input: unknown) => Promise<unknown>;
    };
    coordinators: {
      options: {
        waitingBlocker: (environmentId: string, tabId: string) => Promise<unknown>;
      };
    };
  };
  const sessions = spyOn(
    internal.context.storage,
    "readNativeAgentSessionsSnapshot",
  ).mockResolvedValue([
    { environmentId: "e", logicalSessionKey: "env-e:tab", agent: "claude" },
  ] as Awaited<ReturnType<StorageService["listNativeAgentSessions"]>>);
  const projection = spyOn(internal.nativeAgents, "getProjection");
  const state = spyOn(internal.nativeAgents, "getSessionStateUpdate").mockResolvedValue({
    status: "snapshot",
    value: { interactions: [{ kind: "command-approval", state: "pending" }] },
  });
  try {
    const blocker = internal.coordinators.options.waitingBlocker;
    expect(await blocker("e", "missing")).toBeUndefined();
    expect(await blocker("e", "tab")).toEqual({ blocker: "approval" });
    // The interactions need no transcript: a state read, never a projection.
    expect(state).toHaveBeenLastCalledWith({
      environmentId: "e",
      logicalSessionKey: "env-e:tab",
      agent: "claude",
      viewVersion: 1,
      forceSnapshot: true,
    });
    expect(projection).not.toHaveBeenCalled();
    state.mockRejectedValueOnce(new Error("bridge offline"));
    expect(await blocker("e", "tab")).toBeUndefined();
    state.mockResolvedValueOnce({ status: "unavailable", error: "bridge offline" });
    expect(await blocker("e", "tab")).toBeUndefined();
  } finally {
    sessions.mockRestore();
    projection.mockRestore();
    state.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});

test("the backend constructor gives only its default data directory the fixed Control MCP port", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-port-owner-"));
  const home = spyOn(os, "homedir").mockReturnValue(root);
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    ORKESTRATOR_CONTROL_MCP_PORT: process.env.ORKESTRATOR_CONTROL_MCP_PORT,
  };
  const backends: OrkestratorBackend[] = [];
  try {
    process.env.NODE_ENV = "production";
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    delete process.env.ORKESTRATOR_CONTROL_MCP_PORT;
    for (const dataDir of [defaultDataDir(), path.join(root, "second")]) {
      backends.push(
        new OrkestratorBackend({
          dataDir,
          toolchainBinDir: "",
          appRoot: "",
          resourceRoot: "",
          emit: () => undefined,
          agentTools: fakeAgentTools(),
          transcriptArtifactRuntime: false,
          runtimeFlavor: "production",
        }),
      );
    }
    // Inspect the constructor's real server without binding the production fixed port.
    expect(backends[0]!.getControlMcpEndpointState()).toEqual({
      running: false,
      url: "http://127.0.0.1:34122/mcp",
    });
    expect(backends[1]!.getControlMcpEndpointState()).toEqual({ running: false });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    home.mockRestore();
    for (const backend of backends) await backend.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe("backend dispatch hold lifecycle", () => {
  for (const config of [
    { flavor: "agent-test", isolated: "1", installed: true },
    { flavor: "production", isolated: "1", installed: false },
    { flavor: "development", isolated: "1", installed: false },
    { flavor: "agent-test", isolated: "0", installed: false },
  ] as const) {
    test(`${config.flavor}, isolation ${config.isolated}: installs and detaches as configured`, async () => {
      const { promptDispatchHold, DISPATCH_HOLD_FIXTURE_DIR } =
        await import("./agent-test-dispatch-hold.js");
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-hold-lifecycle-"));
      const previous = process.env.ORKESTRATOR_AGENT_TEST_ISOLATED;
      process.env.ORKESTRATOR_AGENT_TEST_ISOLATED = config.isolated;
      const backend = new OrkestratorBackend({
        dataDir,
        runtimeFlavor: config.flavor,
        toolchainBinDir: "",
        appRoot: "",
        resourceRoot: "",
        emit: () => undefined,
        agentTools: fakeAgentTools(),
      });
      try {
        const directory = path.join(dataDir, DISPATCH_HOLD_FIXTURE_DIR);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, "hold-before-send"), "");
        const held = promptDispatchHold("before-send", { agent: "pi", sessionId: "s" });
        const outcome = held?.catch((error) => error);
        expect(held !== undefined).toBe(config.installed);
        expect(await fs.readdir(directory)).toContain("hold-before-send");
        if (config.installed) {
          expect(await fs.readdir(directory)).toContain("held-before-send.json");
        }
        await backend.shutdown();
        if (config.installed) expect(await outcome).toMatchObject({ name: "PromptRejectedError" });
        expect(promptDispatchHold("before-send", { agent: "pi", sessionId: "s" })).toBeUndefined();
      } finally {
        await backend.shutdown().catch(() => undefined);
        if (previous === undefined) delete process.env.ORKESTRATOR_AGENT_TEST_ISOLATED;
        else process.env.ORKESTRATOR_AGENT_TEST_ISOLATED = previous;
        await fs.rm(dataDir, { recursive: true, force: true });
      }
    });
  }
});
