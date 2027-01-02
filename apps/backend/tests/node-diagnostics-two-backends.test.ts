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
import type { NodeLinkRepairResult } from "@orkestrator/protocol/contract/domains/nodes";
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

const coordinationOf = (node: OrkestratorBackend) =>
  (node as unknown as { context: CommandContext }).context.nodeCoordination!;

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
  let leaf = backend(leafDir);
  let command = backend(commandDir);
  await Promise.all([leaf.init(), command.init()]);
  // Chosen before they are bound, so neither is one the production app uses.
  const serveLeaf = (port: number, controlPort: number) =>
    startGateway({
      port,
      strictPort: true,
      controlPort,
      backend: leaf,
      backendHello: () => leaf.backendHelloIdentity(),
      nodeHooks: leaf.nodeGateway(),
    });
  let ports: number[] = [];
  const remote = await retryOnAddressInUse(async () => {
    ports = await chooseFixturePorts(2);
    return serveLeaf(ports[0]!, ports[1]!);
  });
  let gateway = remote.gateway;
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
    /** A new process over the same data, at the same address. */
    restartLeaf: async () => {
      await gateway.stop();
      await leaf.shutdown();
      leaf = backend(leafDir);
      await leaf.init();
      ({ gateway } = await serveLeaf(ports[0]!, ports[1]!));
      await command.invoke("reconnect_node", {
        nodeId: (await command.invoke<{ nodes: NodeView[] }>("list_nodes")).nodes[0]!.nodeId,
      });
      await connected(command);
    },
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

const OTHER_PROOF = "orklink_" + "R".repeat(43);

/** The leaf bound to another proof for this command node: a temporary one of old, or a lasting one. */
async function bindToOtherProof(nodes: Awaited<ReturnType<typeof pair>>, lasting = false) {
  const { nodeId: controllerId } = await nodes
    .command()
    .invoke<{ nodeId: string }>("get_node_status");
  const bound = await requestUrl(
    new URL("/__orkestrator/invoke", nodes.remote.info.url).toString(),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${nodes.remote.info.token}`,
        "content-type": "application/json",
        [CONTROLLER_HEADER]: controllerId,
        "x-orkestrator-node-link": OTHER_PROOF,
        ...(lasting ? { "x-orkestrator-node-link-stable": "1" } : {}),
      },
      body: JSON.stringify({
        command: "attach_controller",
        args: { controllerId, displayName: "Desk", portalOrigins: [] },
      }),
    },
  );
  expect(bound.status).toBe(200);
  return controllerId;
}

const viewOf = async (command: OrkestratorBackend) =>
  (await command.invoke<{ nodes: NodeView[] }>("list_nodes")).nodes[0]!;

async function until(what: string, done: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Every repair the command node started by itself so far is over. */
async function automaticRepairsOver(command: OrkestratorBackend) {
  const { running } = coordinationOf(command).linkRepair as unknown as { running: Set<string> };
  await until("the automatic repair", async () => running.size === 0);
}

/** Has the leaf answer `name` with `answer` until the result is called; counts the calls. */
function intercept(
  leaf: OrkestratorBackend,
  name: string,
  answer: (real: () => Promise<unknown>) => Promise<unknown>,
) {
  const real = leaf.invoke.bind(leaf);
  const calls: unknown[] = [];
  const spy = spyOn(leaf, "invoke").mockImplementation(((...args: Parameters<typeof real>) => {
    if (args[0] !== name) return real(...args);
    calls.push(args[1]);
    return answer(() => real(...args));
  }) as typeof leaf.invoke);
  return { calls, restore: () => spy.mockRestore() };
}

test("a leaf bound to an older command node's temporary proof is repaired on connecting, and the user is told once", async () => {
  const nodes = await pair();
  try {
    await nodes.writeLog(`${STAMP} info [backend] one\n`);
    await bindToOtherProof(nodes);
    gatewayBound(nodes.command());
    const releases = intercept(nodes.leaf, "detach_controller", (real) => real());
    const nodeId = await nodes.attach();
    await until(
      "the notice",
      async () => (await viewOf(nodes.command())).linkRepairedAt !== undefined,
    );
    expect(releases.calls).toEqual([
      expect.objectContaining({ linkOnly: true, endTrustedKey: false, unmarkedOnly: true }),
    ]);
    releases.restore();
    expect((await viewOf(nodes.command())).connection).toMatchObject({ state: "connected" });
    expect((await viewOf(nodes.command())).connection.linkRefused).toBeUndefined();
    const read = expect.objectContaining({ nodeId, logs: [`${STAMP} info [backend] one`] });
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);

    // No window was open. The next one is told, and only the first that asks.
    await nodes.restartCommand();
    expect((await viewOf(nodes.command())).linkRepairedAt).toBeString();
    const take = () =>
      nodes.command().invoke<{ taken: boolean }>("take_node_link_repair_notice", { nodeId });
    const taken = await Promise.all([take(), take()]);
    expect(taken.filter((entry) => entry.taken)).toHaveLength(1);
    expect((await viewOf(nodes.command())).linkRepairedAt).toBeUndefined();
    await nodes.restartCommand();
    expect(await take()).toEqual({ taken: false });
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);
    await nodes.restartLeaf();
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);
  } finally {
    await nodes.stop();
  }
}, 60_000);

test("a repair that would end a trusted key, or whose leaf cannot say which proof it holds, is left to the user", async () => {
  for (const [name, command, change] of [
    [
      "a trusted key",
      "get_remote_access",
      (view: { machines: { key?: object }[] }) => ({
        ...view,
        machines: view.machines.map((machine) => ({ ...machine, key: { state: "trusted" } })),
      }),
    ],
    [
      "a leaf from before the answer",
      "attach_controller",
      (attached: object) => ({ ...attached, boundLinkStable: undefined }),
    ],
  ] as const) {
    const nodes = await pair();
    try {
      await bindToOtherProof(nodes);
      gatewayBound(nodes.command());
      const changed = intercept(nodes.leaf, command, async (real) =>
        (change as (value: unknown) => unknown)(await real()),
      );
      const nodeId = await nodes.attach();
      await automaticRepairsOver(nodes.command());
      expect({ name, asked: changed.calls.length > 0 }).toEqual({ name, asked: true });
      const view = await viewOf(nodes.command());
      expect(view.connection.linkRefused).toBe(true);
      expect(view.linkRepairedAt).toBeUndefined();
      expect(await answer(nodes.command(), { nodeId })).not.toHaveProperty("logs");
      // Repair link is there, and asks about what it would end.
      expect(
        await nodes.command().invoke<NodeLinkRepairResult>("repair_node_link", { nodeId }),
      ).toEqual(
        command === "get_remote_access"
          ? { outcome: "confirm", ends: ["remote-access-key"] }
          : { outcome: "repaired", ends: [] },
      );
      changed.restore();
    } finally {
      await nodes.stop();
    }
  }
}, 60_000);

test("an automatic repair that fails is not tried again on later connections, and Repair link works", async () => {
  const nodes = await pair();
  try {
    await bindToOtherProof(nodes);
    gatewayBound(nodes.command());
    const failing = intercept(nodes.leaf, "detach_controller", async () => {
      throw new Error("lost");
    });
    const nodeId = await nodes.attach();
    await until("the failed attempt", async () => failing.calls.length > 0);
    await automaticRepairsOver(nodes.command());
    for (let i = 0; i < 3; i += 1) {
      await nodes.command().invoke("reconnect_node", { nodeId });
      await connected(nodes.command());
      await automaticRepairsOver(nodes.command());
    }
    expect(failing.calls).toHaveLength(1);
    failing.restore();
    const view = await viewOf(nodes.command());
    expect(view.connection.linkRefused).toBe(true);
    expect(view.linkRepairedAt).toBeUndefined();
    expect(
      await nodes.command().invoke<NodeLinkRepairResult>("repair_node_link", { nodeId }),
    ).toEqual({ outcome: "repaired", ends: [] });
    // The user did this, so there is nothing to tell them.
    expect((await viewOf(nodes.command())).linkRepairedAt).toBeUndefined();
  } finally {
    await nodes.stop();
  }
}, 60_000);

test("a leaf bound to a lasting proof of another client names the repair, and answers after it and after restarts", async () => {
  const nodes = await pair();
  try {
    const controllerId = await bindToOtherProof(nodes, true);
    gatewayBound(nodes.command());
    // Someone else may hold the leaf's token, so the user has to see it: it is
    // not repaired by itself.
    const nodeId = await nodes.attach();
    // How it is set up, what it can run and its disks need no proof, so the
    // answer holds those and says what is missing.
    const refused = await answer(nodes.command(), { nodeId });
    expect(refused).toMatchObject({
      nodeId,
      freeDiskBytes: expect.any(Number),
      setup: { providers: expect.any(Array), github: { signIn: { state: "not-checked" } } },
      machine: { canRun: expect.any(Array), disks: expect.any(Array), pauses: expect.any(Array) },
      missing: [
        {
          part: "logs",
          why: expect.stringContaining("choose Repair link"),
        },
        { part: "failures" },
        { part: "busiest processes" },
      ],
    });
    expect(refused).not.toHaveProperty("logs");
    expect(refused).not.toHaveProperty("processes");
    const view = () => viewOf(nodes.command());
    await nodes.command().invoke("update_node", { nodeId, fallbackName: "Shed" });
    // The command node's own record of the machine, and work the leaf has queued for it.
    const stored = async () => {
      const { storage } = (nodes.command() as unknown as { context: CommandContext }).context;
      const record = (await storage.nodes.getNodeRegistry()).nodes[0]!;
      const { lastConnectedAt: _, ...kept } = record as typeof record & {
        lastConnectedAt?: unknown;
      };
      return kept;
    };
    const before = await stored();
    await automaticRepairsOver(nodes.command());
    expect((await view()).connection.linkRefused).toBe(true);
    expect((await view()).linkRepairedAt).toBeUndefined();
    // A result a worker there has queued, which the coordinator has no room for yet.
    const { leafMail } = coordinationOf(nodes.leaf);
    let room = false;
    const results: string[] = [];
    const inbox = coordinationOf(nodes.command()) as unknown as {
      deliverToCoordinator(input: { body: string }): Promise<void>;
    };
    const deliveries = spyOn(inbox, "deliverToCoordinator").mockImplementation(async (input) => {
      if (!room) throw new Error("No room.");
      results.push(input.body);
    });
    await leafMail.enqueue(controllerId as never, {
      requestId: "result-1",
      fromEnvironmentId: "env-worker",
      fromTabId: "tab-1",
      toCoordinator: { environmentId: "coordinator:c1:conv-1", tabId: "coord-tab" },
      body: "The build finished.",
    });

    // A second command node of the same leaf. A result sent while the link is
    // between its two proofs must not go there.
    const other = "bk_other" as never;
    await nodes.leaf.invoke("attach_controller", {
      controllerId: other,
      displayName: "Other",
      portalOrigins: [],
    });
    await leafMail.recordOrigin("env-worker", {
      controllerId: controllerId as never,
      coordinatorEnvironmentId: "coordinator:c1:conv-1",
      coordinatorTabId: "coord-tab",
    });
    const router = (nodes.leaf as unknown as { context: CommandContext }).context.storage
      .nodeMailRouter!;
    const sender = { fromEnvironmentId: "env-worker", fromTabId: "tab-1" };
    const real = nodes.leaf.invoke.bind(nodes.leaf);
    const destinations: unknown[] = [];
    const attaching = spyOn(nodes.leaf, "invoke").mockImplementation((async (
      ...args: Parameters<typeof real>
    ) => {
      if (args[0] === "attach_controller") {
        const destination = await router.route({ ...sender, toEnvironmentId: "coordinator" });
        destinations.push(destination?.controllerId);
        await router.enqueue(destination!, {
          ...sender,
          requestId: "result-2",
          body: "The tests passed.",
        });
      }
      return real(...args);
    }) as typeof nodes.leaf.invoke);

    expect(
      await nodes.command().invoke<NodeLinkRepairResult>("repair_node_link", { nodeId }),
    ).toEqual({ outcome: "repaired", ends: [] });
    attaching.mockRestore();
    expect(destinations).toEqual([controllerId]);
    expect((await leafMail.collect(other, 0)).items).toEqual([]);
    const read = expect.objectContaining({ nodeId, logs: expect.any(Array) });
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);
    expect((await view()).connection.linkRefused).toBeUndefined();
    expect(await stored()).toEqual(before);
    room = true;
    await coordinationOf(nodes.command()).collector.collect(nodeId as never);
    expect(results).toEqual([
      expect.stringContaining("The build finished."),
      expect.stringContaining("The tests passed."),
    ]);
    expect((await leafMail.collect(controllerId as never, 0)).items).toEqual([]);
    deliveries.mockRestore();

    await nodes.restartCommand();
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);
    await nodes.restartLeaf();
    expect(await answer(nodes.command(), { nodeId })).toEqual(read);
    expect(await stored()).toEqual(before);
  } finally {
    await nodes.stop();
  }
}, 60_000);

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
