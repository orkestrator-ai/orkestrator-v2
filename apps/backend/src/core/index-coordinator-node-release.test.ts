import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrkestratorBackend } from "./index.js";
import { CoordinatorService } from "./coordinator/service.js";
import { hasStore, seedStore } from "./storage/test-support.js";
import { NodeService } from "./nodes/node-service.js";
import { leavePortableWorker } from "./portable-worker-test-support.js";

let restorePortableWorker = () => {};
beforeEach(() => {
  restorePortableWorker = leavePortableWorker();
});
afterEach(() => restorePortableWorker());

function createBackend(dataDir: string) {
  return new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: {
      start: async () => undefined,
      stop: async () => undefined,
      connection: () => ({ url: "http://127.0.0.1:43210/mcp", token: "fixture" }),
      revokeEnvironment: () => undefined,
    },
    startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
  });
}

test("a fresh backend sweeps node releases without a registry warning; a damaged one still warns", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-release-fresh-"));
  const logs = captureLogs();
  const failures = () =>
    logs.records().filter((entry) => entry.event === "node-release.reconcile-failed").length;
  const backend = createBackend(dataDir);
  try {
    await backend.init();
    await backend["coordinators"].reconcileWorkerDelegations();
    expect(hasStore(dataDir, "node-registry.json")).toBe(false);
    expect(failures()).toBe(0);

    seedStore(dataDir, "node-registry.json", { version: 2, nodes: [] });
    await backend["coordinators"].reconcileWorkerDelegations();
    expect(failures()).toBe(1);
  } finally {
    await backend.shutdown();
    logs.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("composition root connects node release and registry authority to coordinators", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-release-wiring-"));
  const remote = spyOn(CoordinatorService.prototype, "setRemoteAccess");
  const released = spyOn(CoordinatorService.prototype, "nodesReleased").mockResolvedValue();
  const ids = spyOn(NodeService.prototype, "registeredNodeIds").mockResolvedValue(
    new Set(["bk_leaf"]),
  );
  const backend = createBackend(dataDir);
  try {
    const adapter = remote.mock.calls.at(-1)![0];
    expect(await adapter.registeredNodeIds!()).toEqual(new Set(["bk_leaf"]));
    expect(ids).toHaveBeenCalledTimes(1);
    // Exercise the actual NodeService hook via forget's normal persisted path.
    seedStore(dataDir, "node-registry.json", {
      version: 1,
      registrationEnabled: true,
      nodes: [
        {
          nodeId: "bk_leaf",
          enabled: false,
          routes: [{ id: "https", kind: "https", enabled: true, origin: "https://leaf.test" }],
          addedAt: new Date().toISOString(),
        },
      ],
    });
    await backend.init();
    await backend.nodes.forgetNode({ nodeId: "bk_leaf" });
    expect(released).toHaveBeenCalled();
  } finally {
    await backend.shutdown();
    remote.mockRestore();
    released.mockRestore();
    ids.mockRestore();
    await rm(dataDir, { recursive: true, force: true });
  }
});
