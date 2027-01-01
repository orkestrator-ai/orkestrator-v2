/** Run the real main.ts composition in a private process with no host services. */
import { expect, mock } from "bun:test";
import type { EventLoopStallMonitorOptions } from "@orkestrator/protocol/event-loop-stall-monitor";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standaloneLayout } from "@orkestrator/protocol/node/standalone-service";

const directory = await mkdtemp(join(tmpdir(), "main-stage-probe-"));
const scenario = process.argv[2] ?? "success";
const events: string[] = [];
const exited = Promise.withResolvers<void>();
const stub = (relative: string, exports: Record<string, unknown>) =>
  mock.module(new URL(relative, import.meta.url).pathname, () => exports);
const event = (name: string) => {
  events.push(name);
};
const info = {
  bindAddress: "127.0.0.1",
  port: 0,
  url: "http://127.0.0.1:0",
  browserUrl: "http://127.0.0.1:1",
  authFile: join(directory, "auth"),
  token: "fixture",
};

stub("../options.ts", {
  assertSupportedPlatform: () => {},
  parseOptions: () => ({
    dataDir: directory,
    runtimeFlavor: scenario === "production" ? "production" : "agent-test",
    credentialSources: [],
    standaloneUpdaterDir: standaloneLayout(directory).root,
  }),
});
stub("../bounded-console.ts", { installBoundedConsole: () => ({ flush: async () => {} }) });
stub("../standalone-logging.ts", {
  installStandaloneBackendLogging: () => null,
  // Exit hands the node log's stop to the bounded flush; observe both.
  stopStandaloneBackendLogging: async (
    _logging: unknown,
    _timeoutMs: number,
    nodeLogStop?: Promise<unknown>,
  ) => {
    event(nodeLogStop ? "logging:stop+node-log" : "logging:stop");
    await nodeLogStop;
  },
});
// The node log is installed only once this process owns the data directory.
stub("../desktop-backend-ownership.ts", {
  acquireBackendOwnership: async () => {
    event("ownership:acquired");
  },
});
// The nodes barrel would load the whole node subsystem, past the stubs above.
stub("../core/nodes/index.ts", {
  installNodeLog: () => {
    event("node-log:install");
    return {
      flush: async () => {},
      stop: async () => {
        await Promise.resolve();
        event("node-log:stopped");
        return 0;
      },
    };
  },
});
stub("../shutdown.ts", {
  createBackendExitHandler:
    (options: { stopLogging: () => Promise<void> | void }) => async (code: number) => {
      await options.stopLogging();
      event(`exit:${code}`);
      exited.resolve();
    },
});
// Hold PATH until preflight has reached the gateway port diagnostics.
let settlePath: () => void = () => {};
stub("../core/fix-path.ts", {
  refreshPathForMissingTool: async () => {},
  fixPath: ({ signal }: { signal: AbortSignal }) => {
    event("path:started");
    return new Promise<void>((resolve) => {
      const abort = () => {
        event("path:cancelled");
        resolve();
      };
      signal.addEventListener("abort", abort, { once: true });
      settlePath = () => {
        signal.removeEventListener("abort", abort);
        event("path:settled");
        resolve();
      };
    });
  },
});
stub("../core/agent-tools.ts", { dropInheritedAgentToolConnection: () => {} });
stub("../gateway-port-policy.ts", {
  logGatewayPortPolicy: async () => {
    event("gateway-port-policy");
    if (scenario === "stop-path") process.emit("SIGTERM");
    else if (scenario === "preflight-fails") throw new Error("Preflight failed");
    else setTimeout(settlePath, 0);
  },
});
stub("../ssh-agent-socket.ts", {
  configureSshAgentSocketEnvironment: async () => {
    event("ssh-agent:discovery");
    return null;
  },
});
mock.module("@orkestrator/toolchain/manager", () => ({
  leaseActivatedToolchainSet: async () => {},
}));
let parentDied: () => void = () => {};
mock.module("@orkestrator/protocol/parent-watchdog", () => ({
  startReparentWatchdog: ({ onReparented }: { onReparented: () => void }) => {
    event("watchdog:armed");
    parentDied = onReparented;
  },
}));
mock.module("@orkestrator/protocol/node/host-cpu-times", () => ({
  readHostCpuTimes: () => [123_000, 456_000],
}));
mock.module("@orkestrator/protocol/event-loop-stall-monitor", () => ({
  startEventLoopStallMonitor: (options: EventLoopStallMonitorOptions) => {
    expect(options.hostCpuTimes).toBeFunction();
    expect(options.hostCpuTimes!()).toEqual([123_000, 456_000]);
    expect(options.cpuUsage!()).toBeGreaterThanOrEqual(0);
  },
  addEventLoopStallContext: () => {},
}));
stub("../core/index.ts", {
  OrkestratorBackend: class {
    previews = { reservePorts: () => {} };
    hostMaintenance = { markReady: () => event("maintenance:ready") };
    startAutomaticToolInstalls() {
      event("tool-installs:start");
    }
    async init() {
      event("backend:init");
      if (scenario === "init-fails") throw new Error("fixture init failure");
    }
    recordPlannedStop() {
      event("planned-stop:recorded");
    }
    async shutdown() {
      event("backend:shutdown");
    }
    nodeGateway() {
      return undefined;
    }
    setPortalOriginsSource() {}
    setSelfAccessSource() {}
    setTranscriptArtifactApplicationOrigins() {}
    onControlMcpStateChange() {
      return () => {};
    }
    getControlMcpEndpointState() {
      return null;
    }
    getControlMcpInfo() {
      return null;
    }
    async invoke() {
      event("descriptor:identity");
      return { result: { backend: { installationId: "fixture", generation: "fixture" } } };
    }
  },
});
stub("../gateway.ts", {
  OrkestratorGateway: class {
    async start() {
      event("gateway:start");
      if (scenario === "gateway-fails") throw new Error("fixture gateway failure");
      return info;
    }
    async stop() {
      event("gateway:stop");
    }
  },
});
stub("../preview-publication.ts", {
  PreviewPublicationManager: class {
    async start() {
      event("preview:start");
      if (scenario === "stop-preview") process.emit("SIGTERM");
    }
    async dispose() {
      event("preview:dispose");
    }
  },
});
stub("../instance-descriptor-publication.ts", {
  createInstanceDescriptorPublication: () => ({
    published: scenario !== "descriptor-fails",
    async refresh() {
      event("descriptor:publish");
      if (scenario === "descriptor-fails") throw new Error("fixture descriptor failure");
    },
    async close() {
      event("descriptor:close");
    },
  }),
});
stub("../host-standalone-updater.ts", {
  createStandaloneUpdater: ({ shutdown }: { shutdown: () => void }) => ({
    start: () => {
      event("updater:start");
      if (scenario === "updater-restarts") shutdown();
    },
  }),
});

// Observe the real machine-readable announcement without putting even fixture
// connection data into the test's output. Leave logger writes alone.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
  if (String(chunk).includes('"type":"orkestrator-backend-ready"')) {
    event("stdout:ready");
    return true;
  }
  return write(chunk);
}) as typeof process.stdout.write;
try {
  await import("../main.js");
  if (scenario === "parent-dies") parentDied();
  // A failed startup has already exited.
  if (!events.some((name) => name.startsWith("exit:"))) process.emit("SIGTERM");
  await exited.promise;
  write(JSON.stringify({ events }) + "\n");
} finally {
  await rm(directory, { recursive: true, force: true });
}
