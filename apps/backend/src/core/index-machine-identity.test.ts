import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MachineToolHost } from "./agent-tools-machine.js";
import { OrkestratorBackend } from "./index.js";

test("a real backend tells its environment agents and coordinators its machine's name", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-machine-identity-"));
  let host: MachineToolHost | null = null;
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    agentTools: {
      start: async () => undefined,
      stop: async () => undefined,
      connection: () => ({ url: "http://127.0.0.1:43210/mcp", token: "test-token" }),
      revokeEnvironment: () => undefined,
      setMachineToolHost: (value) => {
        host = value;
      },
    },
    startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
  });
  try {
    await backend.init();
    const profile = await backend.invoke<{ revision: number }>("get_backend_profile");
    await backend.invoke("update_backend_profile", {
      expectedRevision: profile.revision,
      displayName: "Mini",
    });

    const machine = host as MachineToolHost | null;
    expect(await machine?.name()).toBe("Mini");
    expect(await machine?.nodeId()).toBe(
      (await backend.invoke<{ nodeId: string }>("get_node_status")).nodeId,
    );
    expect(machine?.load().cpuCores).toBeGreaterThan(0);
    // This fresh backend is standalone: the name, and how to read this machine.
    expect(await backend["nativeAgents"]["options"].coordinatorNodeContext?.()).toMatch(
      /^This machine: you run on the machine named "Mini" in Orkestrator\.\nMachine setup: [^\n]+\n$/,
    );
  } finally {
    await backend.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}, 60_000);
