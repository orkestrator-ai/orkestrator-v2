import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { BACKEND_CAPABILITIES, hasBackendCapability } from "@orkestrator/protocol/backend-profile";
import {
  nodeFilesClient,
  type TransferEndsApi,
} from "@orkestrator/protocol/contract/domains/node-files";
import { nodeTransfersChanged } from "@orkestrator/protocol/contract/domains/events";
import { isBackendId } from "@orkestrator/protocol/federation";
import { nodeTransferActive, type NodeTransferView } from "@orkestrator/protocol/node-transfers";

import type { BackendEmit } from "../backend-emit.js";
import {
  asTransferError,
  failureAnswer,
  fatal,
  localEndsApi,
  transient,
  TransferEnds,
  TransferManager,
  unwrapAnswer,
  type EndFile,
  type EndsApi,
  type EndStatus,
  type ListPage,
  type OpenEndInput,
  type PeerEnd,
  type StartTransfer,
  type TransferMachines,
  type TransferRecord,
} from "../file-transfers/index.js";
import type { StorageService } from "../storage/index.js";
import { linkDomainApi } from "./node-domain-clients.js";
import { parseNodeFileScope, type NodeFiles } from "./node-files.js";
import type { NodeService } from "./node-service.js";

/**
 * The file-transfer engine (`../file-transfers/`) on this node: its ends for
 * whichever command node asks, and, on a command node, the manager of its own
 * transfers. Both start with the first transfer, or after a restart that
 * interrupted one.
 */

const CHANGED_EVERY_MS = 500;

interface Engine {
  selfId: string;
  ends: TransferEnds;
  manager: TransferManager;
}

export interface TransferNotify {
  projectId: string;
  coordinatorEnvironmentId: string;
  coordinatorTabId: string;
}

type Args = Record<string, unknown>;

export class NodeTransfers {
  private engine_: Promise<Engine> | null = null;
  private ready: Engine | null = null;
  private readonly names = new Map<string, string>();
  private changedTimer: ReturnType<typeof setTimeout> | null = null;
  private limit = 0;
  private disposed = false;

  constructor(
    private readonly options: {
      storage: StorageService;
      nodes: NodeService;
      files: NodeFiles;
      emit: BackendEmit;
      onNodeConnected(listener: (nodeId: string) => void): () => void;
    },
  ) {}

  private engine(): Promise<Engine> {
    if (this.disposed) return Promise.reject(transient("closed", "File transfers have stopped."));
    this.engine_ ??= this.create().catch((error: unknown) => {
      this.engine_ = null;
      throw error;
    });
    return this.engine_;
  }

  private async create(): Promise<Engine> {
    const { nodes, storage, files } = this.options;
    const selfId = await nodes.selfIdentity();
    this.names.set(selfId, (await nodes.selfProfile()).displayName);
    const ends = new TransferEnds({
      dataDir: storage.getDataDir(),
      installationId: () => selfId,
      sourceFiles: (scope) => files.transferSource(parseNodeFileScope(scope)),
      destinationFiles: (scope) => files.transferDestination(parseNodeFileScope(scope)),
    });
    ends.speedLimit.set(this.limit);
    const manager = new TransferManager({
      machines: this.machines(selfId, ends),
      ends,
      store: {
        save: (id, createdAt, record) => ends.journal.saveRecord(id, createdAt, record),
        load: () => ends.journal.loadRecords(),
        remove: (id) => ends.journal.removeRecord(id),
      },
      changed: () => this.changed(),
      finished: (record) => this.notify(record),
    });
    this.ready = { selfId, ends, manager };
    return this.ready;
  }

  private machines(selfId: string, ends: TransferEnds): TransferMachines {
    const { nodes } = this.options;
    const link = (nodeId: string) => (isBackendId(nodeId) ? nodes.link(nodeId) : null);
    return {
      selfId,
      name: (nodeId) => {
        const known = link(nodeId)?.displayName;
        if (known) this.names.set(nodeId, known);
        return this.names.get(nodeId) ?? "A machine that was removed";
      },
      state: (nodeId) => {
        if (nodeId === selfId) return "ready";
        const to = link(nodeId);
        if (!to) return "unknown";
        if (!to.connected || !to.hello) return "offline";
        return hasBackendCapability(to.hello, BACKEND_CAPABILITIES.nodeTransfers)
          ? "ready"
          : "older";
      },
      ends: (nodeId) => {
        if (nodeId === selfId) return localEndsApi(ends);
        const to = link(nodeId);
        if (!to) throw fatal("machine-removed", "The machine is no longer connected to this one.");
        return remoteEnds(() => linkDomainApi(to, nodeFilesClient).ends);
      },
      linkUrl: (nodeId) => link(nodeId)?.transport()?.baseUrl ?? null,
      directUrls: (nodeId) => link(nodeId)?.httpsOrigins ?? [],
      onConnected: (listener) => this.options.onNodeConnected(listener),
    };
  }

  /** Goes on with transfers a restart interrupted; does nothing without any. */
  async resume(): Promise<void> {
    const journal = path.join(
      this.options.storage.getDataDir(),
      "node-transfers",
      "journal.sqlite",
    );
    if (existsSync(journal)) (await this.engine()).manager.resume();
  }

  /** The gateway's data route. */
  async serve(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    return (await this.engine()).ends.route.handle(request, response, url);
  }

  /** Bytes per second for this machine's transfers together; 0 for no limit. */
  setSpeedLimit(bytesPerSecond: number): void {
    this.limit = bytesPerSecond;
    this.ready?.ends.speedLimit.set(bytesPerSecond);
  }

  /*
   * Command node: transfers
   */

  /** How a node takes part: `ready` for this engine. */
  async state(nodeId: string): Promise<ReturnType<TransferMachines["state"]>> {
    const { selfId, ends } = await this.engine();
    return this.machines(selfId, ends).state(nodeId);
  }

  async name(nodeId: string): Promise<string> {
    const { selfId, ends } = await this.engine();
    return this.machines(selfId, ends).name(nodeId);
  }

  async start(input: StartTransfer): Promise<TransferRecord> {
    const { selfId, manager } = await this.engine();
    // The command node is named in the list; the user may have renamed it.
    this.names.set(selfId, (await this.options.nodes.selfProfile()).displayName);
    return manager.start(input);
  }

  async wait(transferId: string, ms?: number): Promise<TransferRecord> {
    return (await this.engine()).manager.wait(transferId, ms);
  }

  async notifyLater(transferId: string, notify: Record<string, unknown>): Promise<TransferRecord> {
    return (await this.engine()).manager.notifyLater(transferId, notify);
  }

  async list(transferId?: string): Promise<NodeTransferView[]> {
    if (this.disposed) return [];
    const { manager } = await this.engine();
    return transferId ? [manager.view(manager.get(transferId))] : manager.list();
  }

  /** Cancels it, or with `goOn` continues a failed or cancelled one, and shows it. */
  async change(transferId: string, goOn: boolean): Promise<NodeTransferView> {
    const { manager } = await this.engine();
    return manager.view(await (goOn ? manager.retry(transferId) : manager.cancel(transferId)));
  }

  async retry(transferId: string): Promise<TransferRecord> {
    return (await this.engine()).manager.retry(transferId);
  }

  private changed(): void {
    this.changedTimer ??= setTimeout(() => {
      this.changedTimer = null;
      const active = this.ready?.manager.list().filter(nodeTransferActive).length ?? 0;
      if (!this.disposed) this.options.emit(nodeTransfersChanged, { active });
    }, CHANGED_EVERY_MS);
    this.changedTimer.unref?.();
  }

  /** Wakes the conversation that started a transfer it no longer waits for. */
  private async notify(record: TransferRecord): Promise<void> {
    const to = record.notify as Partial<TransferNotify> | undefined;
    if (!to?.projectId || !to.coordinatorEnvironmentId || !to.coordinatorTabId) return;
    const { manager } = await this.engine();
    const view = manager.view(record);
    const what = `${view.pathCount === 1 ? view.paths[0] : `${view.pathCount} paths`} from ${view.from.nodeName} to ${view.to.nodeName}`;
    const ended =
      view.status === "completed"
        ? "finished"
        : view.status === "cancelled"
          ? "cancelled"
          : "failed";
    await this.options.storage.sendAgentMail(
      {
        kind: "system",
        projectId: to.projectId,
        source: "workflow",
        resourceId: `file-transfer:${record.transferId}`,
      },
      {
        requestId: `file-transfer:${record.transferId}:${record.finishedAt ?? 0}`,
        toEnvironmentId: to.coordinatorEnvironmentId,
        toTabId: to.coordinatorTabId,
        subject: `File transfer ${ended}: ${what}`.slice(0, 200),
        body: [
          `The transfer ${record.transferId} of ${what} ${ended}.`,
          `${view.filesDone} file(s), ${view.bytesDone} bytes arrived.`,
          ...(view.filesKept > 0
            ? [`${view.filesKept} file(s) were there already and were kept.`]
            : []),
          ...(view.leftOut > 0
            ? [`${view.leftOut} path(s) were left out; manage_file_transfer lists them.`]
            : []),
          ...(view.message ? [view.message] : []),
        ].join(" "),
      },
    );
  }

  /*
   * This node's ends, for its command node
   */

  private async answer<T extends object>(run: (api: EndsApi, engine: Engine) => Promise<T>) {
    try {
      const engine = await this.engine();
      return await run(localEndsApi(engine.ends), engine);
    } catch (error) {
      return failureAnswer(asTransferError(error));
    }
  }

  openEnd(args: Args) {
    return this.answer((api) => {
      const input: OpenEndInput = {
        transferId: transferIdOf(args.transferId),
        role: roleOf(args.role),
        controllerId: typeof args.controllerId === "string" ? args.controllerId : null,
        scope: parseNodeFileScope(args.scope),
      };
      if (input.role === "source") {
        if (!Array.isArray(args.paths)) throw fatal("invalid-request", "Expected paths.");
        input.paths = args.paths.map((entry) => pathOf(entry));
        if (args.expected !== undefined) input.expected = hashesOf(args.expected);
      } else
        input.existing =
          args.existing === "overwrite" || args.existing === "keep" ? args.existing : "fail";
      return api.open(input, args.page === true);
    });
  }

  endFiles(args: Args) {
    return this.answer(async (api) => {
      const after = args.after === -1 ? -1 : numberOf(args.after);
      return { page: await api.page(transferIdOf(args.transferId), after) };
    });
  }

  addEndFiles(args: Args) {
    return this.answer((api) => {
      const files = Array.isArray(args.files) ? args.files : [];
      return api.add(
        transferIdOf(args.transferId),
        args.listing === undefined ? undefined : listingOf(args.listing),
        files.map((entry: Args): EndFile => {
          const { expected } = entry;
          if (expected !== undefined && expected !== "") hashOf(expected);
          return {
            file: numberOf(entry.file),
            path: pathOf(entry.path, 4096),
            size: numberOf(entry.size),
            executable: entry.executable === true,
            ...(typeof expected === "string" ? { expected } : {}),
          };
        }),
        args.last === true,
      );
    });
  }

  endPass(args: Args) {
    return this.answer((api) =>
      api.pass(transferIdOf(args.transferId), roleOf(args.role), String(args.peerKey)),
    );
  }

  probeRoutes(args: Args) {
    return this.answer(async (api) => {
      const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
      const target = {
        installationId: String(args.installationId),
        publicKey: String(args.publicKey),
      };
      const answer = await api.probe(transferIdOf(args.transferId), target, urls);
      return "url" in answer ? answer : { unreachable: answer.failure };
    });
  }

  runEnd(args: Args) {
    return this.answer((api) =>
      api.run(
        transferIdOf(args.transferId),
        roleOf(args.role),
        { source: peerOf(args.source), destination: peerOf(args.destination) },
        waitOf(args.waitMs),
      ),
    );
  }

  endStatus(args: Args) {
    return this.answer((api) =>
      api.status(transferIdOf(args.transferId), roleOf(args.role), waitOf(args.waitMs)),
    );
  }

  closeEnd(args: Args) {
    return this.answer((api) =>
      api.close(transferIdOf(args.transferId), roleOf(args.role), args.parked === true),
    );
  }

  async controllerDetached(controllerId: string): Promise<void> {
    await this.ready?.ends.controllerDetached(controllerId);
  }

  /** Scopes files are arriving in on this node now. */
  receivingScopes(): unknown[] {
    return this.ready?.ends.receivingScopes() ?? [];
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.changedTimer) clearTimeout(this.changedTimer);
    const engine = await this.engine_?.catch(() => null);
    await engine?.manager.dispose();
    await engine?.ends.dispose();
  }
}

/** Another node's end commands. Whatever is not an answer from there is a lost connection. */
export function remoteEnds(commands: () => TransferEndsApi): EndsApi {
  const ask = async <T extends object>(call: (api: TransferEndsApi) => Promise<T>): Promise<T> => {
    let answer: T;
    try {
      answer = await call(commands());
    } catch (error) {
      throw transient("offline", "The connection to the machine was lost.", error);
    }
    return unwrapAnswer(answer);
  };
  const statusOf = (answer: object): EndStatus => {
    const status = answer as Partial<EndStatus>;
    return {
      ...status,
      open: status.open === true,
      sealed: status.sealed === true,
      run: status.run ?? null,
    };
  };
  const incomplete = () => transient("protocol", "The machine's answer was not understood.");
  return {
    async open(input, page) {
      const { controllerId, ...rest } = input;
      const {
        publicKey,
        sealed,
        listing,
        page: first,
      } = await ask((api) =>
        api.open({ ...rest, ...(controllerId ? { controllerId } : {}), page }),
      );
      if (!publicKey) throw incomplete();
      return {
        publicKey,
        sealed: sealed === true,
        ...(listing ? { listing } : {}),
        ...(first ? { page: first as unknown as ListPage } : {}),
      };
    },
    async page(transferId, after) {
      const { page } = await ask((api) => api.list({ transferId, after }));
      if (!page) throw incomplete();
      return page as unknown as ListPage;
    },
    async add(transferId, listing, files, last) {
      const answer = await ask((api) =>
        api.add({ transferId, files, last, ...(listing ? { listing } : {}) }),
      );
      return answer as Awaited<ReturnType<EndsApi["add"]>>;
    },
    async pass(transferId, role, peerKey) {
      const { pass, session, publicKey } = await ask((api) =>
        api.pass({ transferId, role, peerKey }),
      );
      if (!pass || !session || !publicKey) throw incomplete();
      return { pass, session, publicKey };
    },
    async probe(transferId, target, urls) {
      const { url, unreachable } = await ask((api) =>
        api.probe({ transferId, ...target, urls: [...urls] }),
      );
      if (url) return { url };
      return { failure: unreachable ?? incomplete() };
    },
    run: async (transferId, role, { source, destination }, waitMs) =>
      statusOf(await ask((api) => api.run({ transferId, role, source, destination, waitMs }))),
    status: async (transferId, role, waitMs) =>
      statusOf(await ask((api) => api.status({ transferId, role, waitMs }))),
    async close(transferId, role, parked) {
      const { progress, results, omissions } = await ask((api) =>
        api.close({ transferId, role, parked }),
      );
      return { progress, results, omissions } as Awaited<ReturnType<EndsApi["close"]>>;
    },
  };
}

function invalid(what: string) {
  return fatal("invalid-request", `Expected ${what}.`);
}

function transferIdOf(value: unknown): string {
  // It becomes part of temporary file names.
  if (typeof value !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value))
    throw invalid("transferId");
  return value;
}

function listingOf(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 100) throw invalid("a listing");
  return value;
}

function roleOf(value: unknown): "source" | "destination" {
  if (value !== "source" && value !== "destination") throw invalid("role");
  return value;
}

function numberOf(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid("a whole number");
  return value as number;
}

const waitOf = (value: unknown): number =>
  typeof value === "number" && value > 0 ? Math.min(value, 20_000) : 0;

function pathOf(value: unknown, max = 1024): string {
  if (typeof value !== "string" || !value || value.length > max) throw invalid("a path");
  return value;
}

function hashOf(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw invalid("a sha256 hash");
  return value;
}

function hashesOf(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) throw invalid("hashes by path");
  return Object.fromEntries(
    Object.entries(value).map(([name, hash]) => [pathOf(name), hashOf(hash)]),
  );
}

function peerOf(value: unknown): PeerEnd | null {
  if (value === null || value === undefined) return null;
  const { url, installationId, publicKey, pass, session, pending } = value as Args;
  const fields = [url, installationId, publicKey, pass, session];
  if (!fields.every((field) => typeof field === "string" && field.length <= 2048))
    throw invalid("the other end");
  // `proven` is this machine's own knowledge, never something it is told.
  return {
    ...({ url, installationId, publicKey, pass, session } as PeerEnd),
    ...(Array.isArray(pending)
      ? {
          pending: pending.map((file: Args) => ({
            file: numberOf(file.file),
            size: numberOf(file.size),
          })),
        }
      : {}),
  };
}
