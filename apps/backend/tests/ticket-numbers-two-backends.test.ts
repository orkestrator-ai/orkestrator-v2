/**
 * One ticket number across two real backends (docs/architecture/tickets.md,
 * "Ticket numbers"): each is a whole `OrkestratorBackend` with its own store in
 * a throwaway folder, the leaf behind a real gateway on a free loopback port,
 * linked by the real `NodeService`/`NodeLink`. Nothing here starts a sync: the
 * board changes, the leaf's announcement and the reconnect do.
 *
 * The rules themselves are in `core/nodes/node-ticket-sync-numbers.test.ts`.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NodeView } from "@orkestrator/protocol/command-nodes";
import { retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";

import { chooseFixturePorts } from "../../../scripts/two-node/harness.js";
import { startGateway } from "./gateway-test-harness.js";
import { OrkestratorBackend } from "../src/core/index.js";
import { leavePortableWorker } from "../src/core/portable-worker-test-support.js";
import type { KanbanTask } from "../src/core/storage/index.js";
import { createProject, StorageService } from "../src/core/storage/service.js";

// Both backends are ordinary installs; a portable worker cannot register machines.
let restorePortableWorker: () => void;
beforeEach(() => {
  restorePortableWorker = leavePortableWorker();
});
afterEach(() => restorePortableWorker());

const TEMPORARY = /^temp-[a-z]+$/;

async function machine(dataDir: string) {
  const storage = new StorageService(dataDir);
  await storage.init();
  const project = await storage.addProject(createProject("https://github.com/acme/repo.git"));
  storage.close?.();
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    runtimeFlavor: "agent-test",
    emit: () => undefined,
    agentTools: {
      start: async () => undefined,
      stop: async () => undefined,
      connection: () => ({ url: "http://127.0.0.1:43210/mcp", token: "test-token" }),
      revokeEnvironment: () => undefined,
    },
    startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
  });
  await backend.init();
  return {
    backend,
    create: (title: string) =>
      backend.invoke<KanbanTask>("add_kanban_task", {
        projectId: project.id,
        title,
        description: "",
      }),
    numbers: async () =>
      Object.fromEntries(
        (await backend.invoke<KanbanTask[]>("get_kanban_tasks", { projectId: project.id })).map(
          (task) => [task.title, task.ticketNumber!],
        ),
      ),
  };
}

async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("both machines show the command node's numbers, also after working apart and a detach", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ork-ticket-numbers-"));
  const leaf = await machine(path.join(dir, "leaf"));
  const command = await machine(path.join(dir, "command"));
  try {
    const remote = await retryOnAddressInUse(async () => {
      const [port, controlPort] = await chooseFixturePorts(2);
      return startGateway({
        port,
        strictPort: true,
        controlPort,
        backend: leaf.backend,
        backendHello: () => leaf.backend.backendHelloIdentity(),
        nodeHooks: leaf.backend.nodeGateway(),
      });
    });
    await command.backend.invoke("set_command_node_enabled", { enabled: true });
    command.backend.setSelfAccessSource(async () => ({ token: "fixture", origins: [] }));
    // Both boards gave their first number to another ticket.
    const old = await leaf.create("Only on the leaf");
    const first = await command.create("First");
    expect(old.ticketNumber).toBe(first.ticketNumber);

    const { nodeId } = await command.backend.invoke<NodeView>("add_node", {
      routes: [
        { id: "primary", kind: "https", enabled: true, origin: new URL(remote.info.url).origin },
      ],
      token: remote.info.token,
    });
    await until("the first sync", async () => "First" in (await leaf.numbers()));
    const attached = await leaf.numbers();
    expect(attached.First).toBe(first.ticketNumber!);
    expect(attached["Only on the leaf"]).toMatch(TEMPORARY);

    const settled = async () => {
      const { "Only on the leaf": own, ...shared } = await leaf.numbers();
      const numbers = await command.numbers();
      return (
        TEMPORARY.test(own!) &&
        Object.keys(shared).length === Object.keys(numbers).length &&
        Object.entries(shared).every(([title, number]) => numbers[title] === number)
      );
    };
    expect((await leaf.create("Connected")).ticketNumber).toMatch(TEMPORARY);
    await until("the connected leaf's ticket", settled);

    await command.backend.invoke("update_node", { nodeId, enabled: false });
    const [apart] = await Promise.all([leaf.create("Leaf apart"), command.create("Command apart")]);
    expect(apart.ticketNumber).toMatch(TEMPORARY);
    await command.backend.invoke("update_node", { nodeId, enabled: true });
    await until("the tickets made apart", settled);
    const shared = await command.numbers();
    expect(Object.keys(shared).sort()).toEqual([
      "Command apart",
      "Connected",
      "First",
      "Leaf apart",
    ]);
    expect(new Set(Object.values(shared)).size).toBe(4);
    expect(shared.First).toBe(first.ticketNumber!);

    await command.backend.invoke("forget_node", { nodeId });
    await until(
      "the standalone leaf to number its own ticket",
      async () => !TEMPORARY.test((await leaf.numbers())["Only on the leaf"]!),
    );
    const own = await leaf.numbers();
    expect(own).toMatchObject(shared);
    expect(new Set(Object.values(own)).size).toBe(5);
  } finally {
    await command.backend.shutdown();
    await leaf.backend.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
