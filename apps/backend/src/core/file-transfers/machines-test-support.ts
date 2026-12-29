import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { localEndsApi, failureAnswer, unwrapAnswer, type EndsApi } from "./ends-api.js";
import { BlockGate } from "./engine-test-support.js";
import { asTransferError } from "./errors.js";
import type { DestinationFiles, SourceFiles } from "./files.js";
import { FolderDestination, FolderSource } from "./folder-files.js";
import type { LinkTiming } from "./remote-ends.js";
import type { TransferMachines } from "./routes.js";
import { SpaceBook } from "./space.js";
import { TransferEnds } from "./transfer-ends.js";
import { TransferManager, type StartTransfer, type TransferRecord } from "./transfer-manager.js";

/**
 * Test-only: several machines in one process, each with its own data folder,
 * end service and data route on a real port. The first is the command node.
 * Control calls go through JSON as they do between real machines. Who can
 * reach whom, and when, is up to the test.
 */
export class Machine {
  readonly folder: string;
  ends!: TransferEnds;
  private server!: Server;
  /** Changes when every connection to it is cut. */
  private connections = 0;
  port = 0;
  /** Bytes of file data that crossed this machine's network. */
  bytes = 0;
  /** Requests on the data route, by operation. */
  readonly requests: string[] = [];
  down = false;
  wrapSource: (files: SourceFiles) => SourceFiles = (files) => files;
  wrapDestination: (files: DestinationFiles) => DestinationFiles = (files) => files;
  space: SpaceBook | undefined;
  /** Read when a run starts. */
  readonly linkTiming: Partial<LinkTiming> = {};

  constructor(
    private readonly world: World,
    readonly id: string,
  ) {
    this.folder = path.join(world.root, id);
    mkdirSync(path.join(this.folder, "files"), { recursive: true });
  }

  file(name: string): string {
    return path.join(this.folder, "files", name);
  }

  async start(): Promise<void> {
    this.down = false;
    const scope = { root: async () => path.join(this.folder, "files") };
    this.ends = new TransferEnds({
      dataDir: path.join(this.folder, "data"),
      installationId: () => this.id,
      sourceFiles: async () => this.wrapSource(new FolderSource(scope)),
      destinationFiles: async () => this.wrapDestination(new FolderDestination(scope)),
      space: this.space ?? new SpaceBook({ reserve: 0 }),
      fetcher: (url, init) => this.world.fetch(this, url, init),
      linkTiming: this.linkTiming,
      onBytes: (_id, bytes) => {
        this.bytes += bytes;
      },
    });
    await this.listen();
  }

  private async listen(): Promise<void> {
    this.server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://local");
      const op = url.pathname.split("/").at(-1) ?? "";
      this.requests.push(op);
      const { connections } = this;
      void (async () => {
        await this.world.blocks.pass(op);
        // It was still waiting when its connection was cut.
        if (connections !== this.connections) return;
        if (!(await this.ends.route.handle(request, response, url))) response.writeHead(404).end();
      })();
    });
    await new Promise<void>((resolve) => this.server.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Every request that waits for an answer loses its connection. */
  cutConnections(): void {
    this.connections += 1;
    this.server.closeAllConnections();
  }

  /** The process ends without a goodbye to the others. */
  async stop(): Promise<void> {
    this.down = true;
    this.cutConnections();
    await new Promise((resolve) => this.server.close(resolve));
    await this.ends.dispose();
  }

  /** It is reached at another port from now on, as when an SSH tunnel comes back. */
  async moveAddress(): Promise<void> {
    const old = this.server;
    this.port = 0;
    // The new one listens first, so that it cannot get the port of the old one.
    await this.listen();
    this.connections += 1;
    old.closeAllConnections();
    await new Promise((resolve) => old.close(resolve));
    this.world.announce(this.id);
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
    this.world.announce(this.id);
  }
}

export class World {
  readonly root = mkdtempSync(path.join(tmpdir(), "file-machines-"));
  readonly machines = new Map<string, Machine>();
  manager!: TransferManager;
  readonly finished: TransferRecord[] = [];
  /** `from>to` pairs that cannot connect to each other for data. */
  readonly blocked = new Set<string>();
  /** Machines the command node cannot reach at the moment. */
  readonly offline = new Set<string>();
  readonly older = new Set<string>();
  readonly removed = new Set<string>();
  /** Milliseconds each control call takes. */
  controlDelay = 0;
  private readonly listeners = new Set<(id: string) => void>();
  /**
   * Comes before every request for data, `op` being its operation: throws to
   * fail it, and never settles to have it go silent.
   */
  interfere: ((from: string, to: string, op: string) => Promise<void> | void) | null = null;
  /** Blocks of all machines together. */
  readonly blocks = new BlockGate();
  /** An address others are given instead of the machine's own. */
  readonly addresses = new Map<string, string>();

  static async of(...ids: string[]): Promise<World> {
    const world = new World();
    for (const id of ids) {
      const machine = new Machine(world, id);
      world.machines.set(id, machine);
      await machine.start();
    }
    world.startManager();
    return world;
  }

  get command(): Machine {
    return this.machines.values().next().value!;
  }

  machine(id: string): Machine {
    return this.machines.get(id)!;
  }

  async fetch(from: Machine, address: string, init: RequestInit): Promise<Response> {
    const { port } = new URL(address);
    const target = Array.from(this.machines.values()).find(
      (machine) =>
        String(machine.port) === port || this.addresses.get(machine.id)?.endsWith(`:${port}`),
    );
    if (target && this.blocked.has(`${from.id}>${target.id}`))
      throw Object.assign(new Error("blocked"), { code: "ConnectionRefused" });
    if (target && this.interfere) {
      const op = new URL(address).pathname.split("/").at(-1) ?? "";
      const { signal } = init;
      signal?.throwIfAborted();
      const interfering = (async () => this.interfere?.(from.id, target.id, op))();
      const givenUp = new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
      await Promise.race([interfering, givenUp]);
    }
    return fetch(address, init);
  }

  announce(id: string): void {
    for (const listener of Array.from(this.listeners)) listener(id);
  }

  startManager(): void {
    const { command } = this;
    const machines: TransferMachines = {
      selfId: command.id,
      name: (id) => `The ${id}`,
      state: (id) => {
        if (this.removed.has(id) || !this.machines.has(id)) return "unknown";
        if (this.older.has(id)) return "older";
        return this.offline.has(id) || this.machine(id).down ? "offline" : "ready";
      },
      ends: (id) => (id === command.id ? localEndsApi(command.ends) : this.remote(id)),
      linkUrl: (id) =>
        this.offline.has(id) || this.machine(id).down
          ? null
          : `http://127.0.0.1:${this.machine(id).port}`,
      directUrls: (id) => [this.addresses.get(id) ?? `http://127.0.0.1:${this.machine(id).port}`],
      onConnected: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    };
    this.manager = new TransferManager({
      machines,
      ends: command.ends,
      store: {
        save: (id, createdAt, record) => command.ends.journal.saveRecord(id, createdAt, record),
        load: () => command.ends.journal.loadRecords(),
        remove: (id) => command.ends.journal.removeRecord(id),
      },
      changed: () => undefined,
      finished: async (record) => {
        this.finished.push(record);
      },
    });
  }

  /** Another machine's commands: JSON both ways, failures as answers. */
  private remote(id: string): EndsApi {
    const local = localEndsApi(this.machine(id).ends);
    return new Proxy(local, {
      get: (api, key: keyof EndsApi) => {
        return async (...args: unknown[]) => {
          if (this.controlDelay > 0) await Bun.sleep(this.controlDelay);
          const method = api[key] as (...input: unknown[]) => Promise<object | undefined>;
          const sent = JSON.parse(JSON.stringify(args)) as unknown[];
          const answer = await method(...sent).then(
            (value) => value ?? {},
            (error: unknown) => failureAnswer(asTransferError(error)),
          );
          return unwrapAnswer(JSON.parse(JSON.stringify(answer)) as object);
        };
      },
    });
  }

  /** The command node's program ends and starts again. */
  async restartCommand(between?: () => Promise<void>): Promise<void> {
    await this.manager.dispose();
    await this.command.stop();
    await between?.();
    await this.command.start();
    this.startManager();
    this.manager.resume();
  }

  transfer(from: string, to: string, paths: string[], input: Partial<StartTransfer> = {}) {
    return this.manager.start({
      from: { nodeId: from, scope: {} },
      to: { nodeId: to, scope: {} },
      paths,
      existing: "fail",
      actor: "test",
      ...input,
    }).transferId;
  }

  async dispose(): Promise<void> {
    await this.manager.dispose();
    for (const machine of this.machines.values()) if (!machine.down) await machine.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}
