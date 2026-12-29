import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { BACKEND_CAPABILITIES } from "@orkestrator/protocol/backend-profile";

import type { CommandContext, CommandHandler } from "../commands/context.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import { BlockGate } from "../file-transfers/engine-test-support.js";
import type { StorageService } from "../storage/index.js";
import { NodeFiles } from "./node-files.js";
import { NodeFileTransfer } from "./node-file-transfer.js";
import { NodeTransfers } from "./node-transfers.js";

/**
 * Test-only: machines with the real file commands, the real transfer engine
 * and its data route on a loopback port. The first is the command node; its
 * calls to the others go through JSON and the command contracts.
 */

const COMMANDS = new Map<string, CommandHandler>();
registerNodeCommands(registrarFrom((name, handler) => COMMANDS.set(name, handler)));

const DOMAINS = { "node-files": { min: 1, max: 1 } };

export class TransferNode {
  readonly root: string;
  readonly checkout: string;
  readonly dataDir: string;
  /** What the container environments of this node hold. */
  readonly workspace: string;
  readonly files: NodeFiles;
  readonly transfers: NodeTransfers;
  /** Commands this node was asked to run. */
  readonly received: string[] = [];
  readonly mail: Array<{ origin: unknown; message: Record<string, unknown> }> = [];
  readonly events: string[] = [];
  /** Environments besides `e1`, a worktree that is the checkout. */
  readonly environments = new Map<string, Record<string, unknown>>();
  /** File data this node serves. */
  readonly blocks = new BlockGate();
  older = false;
  online = true;
  private readonly helpers = new Set<ChildProcess>();
  private server: Server | null = null;
  private origin = "";
  readonly link: Record<string, unknown>;
  private readonly context: CommandContext;

  constructor(
    readonly id: string,
    world: ReadonlyMap<string, TransferNode>,
    /** A real store with its own folders; without one, project `p1` in a temporary folder. */
    own?: StorageService,
  ) {
    this.root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ork-node-transfers-")));
    this.checkout = path.join(this.root, "checkout");
    this.workspace = path.join(this.root, "workspace");
    mkdirSync(this.workspace);
    this.dataDir = own?.getDataDir() ?? path.join(this.root, "data");
    const storage = own ?? {
      getDataDir: () => this.dataDir,
      getProject: async (id: string) => (id === "p1" ? { id, localPath: this.checkout } : null),
      getEnvironment: async (id: string) =>
        id === "e1"
          ? { id, projectId: "p1", environmentType: "local", worktreePath: this.checkout }
          : (this.environments.get(id) ?? null),
      getRepositoryConfig: async () => ({ filesToCopy: [] }),
      sendAgentMail: async (origin: unknown, message: Record<string, unknown>) => {
        this.mail.push({ origin, message });
      },
    };
    this.files = new NodeFiles(storage as never, {
      receivingScopes: () => this.transfers.receivingScopes(),
      // The helper runs beside the test, with a folder for the workspace.
      startContainerHelper: (_containerId, [command, ...args]) => {
        const helper = spawn(
          command!,
          args.map((arg) => (arg === "/workspace" ? this.workspace : arg)),
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        this.helpers.add(helper);
        helper.once("close", () => this.helpers.delete(helper));
        return helper;
      },
    });
    this.transfers = new NodeTransfers({
      storage: storage as never,
      nodes: {
        selfIdentity: async () => id,
        selfProfile: async () => ({ displayName: `The ${id.slice(3)} machine` }),
        link: (other: string) => world.get(other)?.link ?? null,
      } as never,
      files: this.files,
      emit: ((event: string | { name: string }) => {
        this.events.push(typeof event === "string" ? event : event.name);
      }) as never,
      onNodeConnected: () => () => undefined,
    });
    this.context = {
      nodeCoordination: { files: this.files, transfers: this.transfers, projectFiles: {} },
      nodes: {},
    } as unknown as CommandContext;
    const now = <T>(get: () => T) => ({ get, enumerable: true });
    this.link = Object.defineProperties(
      {
        displayName: `The ${id.slice(3)} machine`,
        transport: () => (this.online ? { baseUrl: this.origin } : null),
        invoke: (command: string, args: Record<string, unknown>) => this.invoke(command, args),
      },
      {
        connected: now(() => this.online),
        hello: now(() =>
          this.online
            ? {
                domains: DOMAINS,
                capabilities: this.older ? {} : { [BACKEND_CAPABILITIES.nodeTransfers]: 1 },
              }
            : null,
        ),
        httpsOrigins: now(() => [this.origin]),
      },
    );
  }

  async start(): Promise<void> {
    await Bun.write(path.join(this.checkout, ".keep"), "");
    this.server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://local");
      void (async () => {
        await this.blocks.pass(url.pathname.split("/").at(-1) ?? "");
        if (!(await this.transfers.serve(request, response, url))) response.writeHead(404).end();
      })();
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
    this.received.push(command);
    const handler = COMMANDS.get(command);
    if (!handler) throw new Error(`Unknown command: ${command}`);
    const sent = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
    const answer = await handler(sent, this.context);
    return (answer === undefined ? undefined : JSON.parse(JSON.stringify(answer))) as T;
  }

  path(name: string): string {
    return path.join(this.checkout, name);
  }

  /** What runs in this node's containers ends, as when they stop. */
  async stopContainers(): Promise<void> {
    await Promise.all(
      Array.from(this.helpers, (helper) => {
        const closed = new Promise((resolve) => helper.once("close", resolve));
        helper.kill("SIGKILL");
        return closed;
      }),
    );
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
    await this.transfers.dispose();
    rmSync(this.root, { recursive: true, force: true });
  }
}

export class TransferNodes {
  readonly nodes = new Map<string, TransferNode>();
  transfer!: NodeFileTransfer;

  static async of(...ids: string[]): Promise<TransferNodes> {
    const world = new TransferNodes();
    for (const id of ids) {
      const node = new TransferNode(id, world.nodes);
      world.nodes.set(id, node);
      await node.start();
    }
    const [self] = Array.from(world.nodes.values());
    world.transfer = new NodeFileTransfer({
      invokerFor: (id) => (command, args) => world.nodes.get(id)!.invoke(command, args),
      engine: self!.transfers,
    });
    return world;
  }

  node(id: string): TransferNode {
    return this.nodes.get(id)!;
  }

  async stop(): Promise<void> {
    for (const node of this.nodes.values()) await node.stop();
  }
}
