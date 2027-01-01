/**
 * The coordinator's `get_node_diagnostics` across two real backends: each is a
 * whole `OrkestratorBackend` with its own store, the leaf behind a real
 * gateway on loopback, linked by the real `NodeService`/`NodeLink`.
 *
 * `scripts/qa-node-diagnostics.ts` runs the same read across two processes.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CONTROLLER_HEADER,
  type NodeStatus,
  type NodeView,
} from "@orkestrator/protocol/command-nodes";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import { retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";

import { chooseFixturePorts } from "../../../scripts/two-node/harness.js";
import { requestUrl, startGateway } from "./gateway-test-harness.js";
import type { CommandContext } from "../src/core/commands/context.js";
import type { ControlMcpInvoker } from "../src/core/control-shared-actions.js";
import type { MachineDiagnostics } from "../src/core/control-mcp/node-diagnostics-read.js";
import { registerNodeTools } from "../src/core/control-mcp/nodes.js";
import { OrkestratorBackend } from "../src/core/index.js";
import { leavePortableWorker } from "../src/core/portable-worker-test-support.js";

// Both backends are ordinary installs; a portable worker cannot register machines.
let restorePortableWorker: () => void;
beforeEach(() => {
  restorePortableWorker = leavePortableWorker();
});
afterEach(() => restorePortableWorker());

const COMMAND = "get_node_diagnostics";
const STAMP = "2026-12-01T12:00:00.000Z";

function backend(dataDir: string) {
  return new OrkestratorBackend({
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
}

/** `main.ts` does this once the gateway has bound, after `init()` opened the links. */
function gatewayBound(command: OrkestratorBackend) {
  command.setSelfAccessSource(async () => ({ token: "command-gateway-fixture", origins: [] }));
}

type Input = Record<string, unknown>;
type Handler = (input: Input) => Promise<{ structuredContent: MachineDiagnostics }>;

/** The registered coordinator tool itself, over the command node's own Control MCP invoker. */
function diagnosticsTool(command: OrkestratorBackend, timeoutMs?: number) {
  const tools = new Map<string, Handler>();
  registerNodeTools(
    { registerTool: (name: string, _: unknown, run: Handler) => tools.set(name, run) } as never,
    (command as unknown as { controlMcp: { invoke: ControlMcpInvoker } }).controlMcp.invoke,
    { projectId: "p", coordinatorId: "c", conversationId: "v" },
    { diagnosticsTimeoutMs: timeoutMs },
  );
  return async (input: Input) => (await tools.get(COMMAND)!(input)).structuredContent;
}

/** The snapshot, or the text of the error a coordinator would see instead. */
const answer = (command: OrkestratorBackend, input: Input) =>
  diagnosticsTool(command)(input).catch((error: Error) => error.message);

/** The link is up and the command node has recorded it, so it is in command mode. */
async function connected(command: OrkestratorBackend) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { nodes } = await command.invoke<{ nodes: NodeView[] }>("list_nodes");
    const { mode } = await command.invoke<NodeStatus>("get_node_status");
    if (mode === "command" && nodes[0]?.connection.state === "connected") return;
    if (Date.now() > deadline) throw new Error("The leaf did not connect.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function pair() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ork-node-diagnostics-"));
  const commandDir = path.join(dir, "command");
  const leafDir = path.join(dir, "leaf");
  const leaf = backend(leafDir);
  let command = backend(commandDir);
  await Promise.all([leaf.init(), command.init()]);
  // Chosen before they are bound, so neither is one the production app uses.
  const remote = await retryOnAddressInUse(async () => {
    const [port, controlPort] = await chooseFixturePorts(2);
    return startGateway({
      port,
      strictPort: true,
      controlPort,
      backend: leaf,
      backendHello: () => leaf.backendHelloIdentity(),
      nodeHooks: leaf.nodeGateway(),
    });
  });
  await command.invoke("set_command_node_enabled", { enabled: true });
  const logs = path.join(leafDir, "backend", "logs");
  await mkdir(logs, { recursive: true });
  const routes = [
    { id: "primary", kind: "https", enabled: true, origin: new URL(remote.info.url).origin },
  ];
  return {
    leaf,
    remote,
    command: () => command,
    writeLog: (text: string) => writeFile(path.join(logs, "node.log"), text),
    attach: async () => {
      const { nodeId } = await command.invoke<NodeView>("add_node", {
        routes,
        token: remote.info.token,
      });
      await connected(command);
      return nodeId;
    },
    /** A machine the desktop saved without ever verifying who it is. */
    importUnverified: async () => {
      const { token } = remote.info;
      await command.invoke("import_desktop_connections", {
        entries: [{ importedFrom: "saved-1", fallbackName: "Leaf", routes, token }],
      });
      await connected(command);
      return (await command.invoke<{ nodes: NodeView[] }>("list_nodes")).nodes[0]!.nodeId;
    },
    /** A new process over the same data; its gateway binds after the link is up. */
    restartCommand: async () => {
      await command.shutdown();
      command = backend(commandDir);
      await command.init();
      await connected(command);
      gatewayBound(command);
    },
    stop: async () => {
      await command.shutdown();
      await leaf.shutdown();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a coordinator reads a leaf's diagnostics, also after links that opened before the gateway", async () => {
  const nodes = await pair();
  try {
    await nodes.writeLog(`${STAMP} info [backend] one\n${STAMP} info [backend] two\n`);
    // The leaf is first attached before the command node's gateway token is known.
    const nodeId = await nodes.attach();
    gatewayBound(nodes.command());
    const expected = {
      nodeId,
      version: expect.any(String),
      freeDiskBytes: expect.any(Number),
      freeMemoryBytes: expect.any(Number),
      failures: [],
      logs: [`${STAMP} info [backend] one`, `${STAMP} info [backend] two`],
      truncated: false,
    };
    expect(await answer(nodes.command(), { nodeId, lines: 5 })).toEqual(
      expect.objectContaining(expected),
    );
    await nodes.restartCommand();
    const linked = await answer(nodes.command(), { nodeId, lines: 5 });
    expect(linked).toEqual(expect.objectContaining(expected));
    // The command node reads itself the same way, without any link.
    const own = await answer(nodes.command(), { lines: 5 });
    expect(own).toMatchObject({ freeDiskBytes: expect.any(Number), failures: [] });
    expect(own).not.toHaveProperty("missing");
    expect(Object.keys((own as MachineDiagnostics).setup!)).toEqual(
      Object.keys((linked as MachineDiagnostics).setup!),
    );
  } finally {
    await nodes.stop();
  }
}, 30_000);

test("an imported machine that adopted its identity still answers after the command node restarts", async () => {
  const nodes = await pair();
  try {
    gatewayBound(nodes.command());
    const nodeId = await nodes.importUnverified();
    expect(nodeId).not.toStartWith("provisional:");
    const expected = expect.objectContaining({ nodeId });
    expect(await answer(nodes.command(), { nodeId })).toEqual(expected);
    await nodes.restartCommand();
    expect(await answer(nodes.command(), { nodeId })).toEqual(expected);
  } finally {
    await nodes.stop();
  }
}, 30_000);

test("a leaf bound to an older command node's lost proof says so, and answers once added again", async () => {
  const nodes = await pair();
  try {
    const { nodeId: controllerId } = await nodes
      .command()
      .invoke<{ nodeId: string }>("get_node_status");
    // What a command node before the fix sent when its links won the race.
    const bound = await requestUrl(
      new URL("/__orkestrator/invoke", nodes.remote.info.url).toString(),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${nodes.remote.info.token}`,
          "content-type": "application/json",
          [CONTROLLER_HEADER]: controllerId,
          "x-orkestrator-node-link": "orklink_" + "R".repeat(43),
        },
        body: JSON.stringify({
          command: "attach_controller",
          args: { controllerId, displayName: "Desk", portalOrigins: [] },
        }),
      },
    );
    expect(bound.status).toBe(200);
    gatewayBound(nodes.command());
    // No key of this command node is trusted there, so nothing shows that the
    // new proof comes from the same one. The user has to add the machine again.
    const nodeId = await nodes.attach();
    // How it is set up needs no proof, so the answer holds that and says what is missing.
    const refused = await answer(nodes.command(), { nodeId });
    expect(refused).toMatchObject({
      nodeId,
      freeDiskBytes: null,
      setup: { providers: expect.any(Array), github: { signIn: { state: "not-checked" } } },
      missing: [
        {
          part: "logs",
          why: expect.stringContaining(
            "forget the machine in Settings → Machines and add it again",
          ),
        },
        { part: "failures" },
        { part: "free disk" },
      ],
    });
    expect(refused).not.toHaveProperty("logs");
    await nodes.command().invoke("forget_node", { nodeId });
    await nodes.attach();
    expect(await answer(nodes.command(), { nodeId })).toEqual(expect.objectContaining({ nodeId }));
  } finally {
    await nodes.stop();
  }
}, 30_000);

test("long logs and many failures are cut and marked; a failed read names its reason", async () => {
  const nodes = await pair();
  const { leaf } = nodes;
  const real = leaf.invoke.bind(leaf);
  try {
    gatewayBound(nodes.command());
    const nodeId = await nodes.attach();
    const read = diagnosticsTool(nodes.command());

    await nodes.writeLog(`${STAMP} info [backend] ${"é".repeat(1_000)}\n`.repeat(1_000));
    const { storage } = (leaf as unknown as { context: CommandContext }).context;
    const environments = spyOn(storage, "readEnvironmentsSnapshot").mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => ({
        id: `env-${i}`,
        name: `Box ${i}`,
        createdAt: STAMP,
        deletionError: "Failed",
      })) as never,
    );
    const cut = await read({ nodeId, lines: 500 });
    environments.mockRestore();
    expect(cut).toMatchObject({ truncated: true, failuresTruncated: true });
    expect(cut.logs!.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(cut.logs!.join("\n"))).toBeLessThanOrEqual(64 * 1024);
    expect(cut.failures).toHaveLength(10);

    // Refused by the leaf's own rules, across the wire.
    await expect(read({ nodeId, since: "monday" })).rejects.toThrow("refused the filters");

    let reply: (signal?: AbortSignal) => Promise<unknown> = async () => {
      throw unknownCommand(COMMAND);
    };
    const override = spyOn(leaf, "invoke").mockImplementation((async (
      ...args: Parameters<typeof real>
    ) => (args[0] === COMMAND ? reply(args[2]?.signal) : real(...args))) as typeof leaf.invoke);
    // A leaf from before the read still answers the commands Settings uses.
    expect(await read({ nodeId })).toMatchObject({
      setup: { run: { kind: null }, unknown: expect.arrayContaining(["how it runs"]) },
      missing: expect.arrayContaining([
        { part: "logs", why: expect.stringContaining("without this read") },
      ]),
    });

    reply = async () => {
      throw new Error("ENOENT: /home/someone/.config/token=hunter2");
    };
    const hidden = JSON.stringify(await read({ nodeId }));
    expect(hidden).toContain("for a reason this version does not know");
    expect(hidden).not.toMatch(/ENOENT|someone|hunter2/);

    // The leaf's own call is told to stop too, rather than running on unread.
    const stopped = Promise.withResolvers<void>();
    reply = async (signal) => {
      signal!.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
    };
    await expect(diagnosticsTool(nodes.command(), 100)({ nodeId })).rejects.toThrow(
      "did not answer within 0.1 seconds",
    );
    await stopped.promise;
    override.mockRestore();

    await nodes.command().invoke("update_node", { nodeId, enabled: false });
    await expect(read({ nodeId })).rejects.toThrow("is not connected");
  } finally {
    await nodes.stop();
  }
}, 30_000);
