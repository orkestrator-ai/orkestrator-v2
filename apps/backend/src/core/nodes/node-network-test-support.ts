import { gunzipSync } from "node:zlib";
import { eventSink } from "../backend-emit.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { withRelayController } from "../public-api/relay-context.js";
import type { BackendProfile } from "@orkestrator/protocol/backend-profile";
import { BACKEND_HELLO_PATH, CLIENT_API_VERSION } from "@orkestrator/protocol/backend-profile";
import { GATEWAY_EVENT_CURSOR_PARAM } from "@orkestrator/protocol/gateway-event-stream";
import {
  CONTROLLER_HEADER,
  emptyNodeAttachments,
  emptyNodeRegistry,
  type NodeAttachments,
  type NodeRegistry,
} from "@orkestrator/protocol/command-nodes";

import {
  emptyControllerSettingsStore,
  type ControllerSettingsStore,
} from "@orkestrator/protocol/controller-settings";
import {
  isIncompatibilityError,
  toWire,
  unknownCommand,
} from "@orkestrator/protocol/contract/errors";

import type { CommandContext, CommandHandler } from "../commands/context.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import { NodePortal } from "./node-portal.js";
import { NodeService, type NodeServiceOptions, type NodeServiceStorage } from "./node-service.js";
import type { NodeLinkTimers } from "./node-link.js";

/**
 * Test-only: several in-memory nodes behind one fake `fetch`. Each node is
 * reachable at `https://<name>.test`, answers the authenticated hello like
 * the gateway does, and runs the real node commands over `/invoke`.
 */

export class MemoryNodeStorage implements NodeServiceStorage {
  registry: NodeRegistry = emptyNodeRegistry();
  attachments: NodeAttachments = emptyNodeAttachments();
  controllerSettings: ControllerSettingsStore = emptyControllerSettingsStore();
  writes = { registry: 0, attachments: 0 };
  /** One object stands in for both stores, so a test can patch either here. */
  readonly nodes = this;
  readonly previewServices = this;

  constructor(
    readonly instanceId: string,
    public profile: BackendProfile,
  ) {}

  async getNodeRegistry(): Promise<NodeRegistry> {
    return structuredClone(this.registry);
  }

  /** `null` until a mutation writes the registry, as the real store answers. */
  async getNodeRegistryStrict(): Promise<NodeRegistry | null> {
    return this.writes.registry === 0 ? null : structuredClone(this.registry);
  }

  async mutateNodeRegistry<T>(
    mutate: (current: NodeRegistry) => { next: NodeRegistry | null; result: T },
  ): Promise<T> {
    const { next, result } = mutate(structuredClone(this.registry));
    if (next) {
      this.registry = structuredClone({ ...next, revision: this.registry.revision + 1 });
      this.writes.registry += 1;
    }
    return result;
  }

  async getNodeAttachments(): Promise<NodeAttachments> {
    return structuredClone(this.attachments);
  }

  async mutateNodeAttachments<T>(
    mutate: (current: NodeAttachments) => { next: NodeAttachments | null; result: T },
  ): Promise<T> {
    const { next, result } = mutate(structuredClone(this.attachments));
    if (next) {
      this.attachments = structuredClone(next);
      this.writes.attachments += 1;
    }
    return result;
  }

  async getControllerSettings(): Promise<ControllerSettingsStore> {
    return structuredClone(this.controllerSettings);
  }

  async mutateControllerSettings<T>(
    mutate: (current: ControllerSettingsStore) => {
      next: ControllerSettingsStore | null;
      result: T;
    },
  ): Promise<T> {
    const { next, result } = mutate(structuredClone(this.controllerSettings));
    if (next) this.controllerSettings = structuredClone(next);
    return result;
  }

  async getBackendProfile(): Promise<BackendProfile> {
    return this.profile;
  }

  async getPreviewBackendIdentity(): Promise<{ instanceId: string; created: boolean }> {
    return { instanceId: this.instanceId, created: false };
  }
}

/** Timers that never fire unless a test runs them. */
export class ManualTimers implements NodeLinkTimers {
  private next = 1;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, { callback, ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  runAll(): void {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    for (const [, entry] of entries) entry.callback();
  }
}

export interface TestNode {
  name: string;
  origin: string;
  token: string;
  storage: MemoryNodeStorage;
  service: NodeService;
  events: Array<{ event: string; payload: unknown }>;
  /** Commands this node received over `/invoke`, in order. */
  received: Array<{ command: string; controller: string | null }>;
  /**
   * Every authenticated request this node answered, in order: the hello,
   * event streams and invokes (with their command), to count what a link
   * costs (network-bytes 2015).
   */
  requests: Array<{ path: string; command?: string; events?: string; cursor?: string }>;
  /** Advertise `public-action-relay` (false: a leaf from before node routing). */
  publicActionRelay: boolean;
  /** Advertise `node-link-release` (false: a leaf from before it, which a repair detaches). */
  linkRelease: boolean;
  /** Advertise `coded-invoke-bodies` and decode gzip invoke bodies as a gateway does. */
  codedInvokeBodies?: boolean;
  /** Each invoke body as it arrived: its coding and its bytes on the wire and decoded. */
  invokeBodies: Array<{
    command: string;
    encoding: string | null;
    wireBytes: number;
    bytes: number;
  }>;
  /** Answer the hello with a different identity (a route that reaches another machine). */
  impersonate?: string;
  /** Replaces hello fields: a new version or generation, or `undefined` to omit one. */
  helloOverrides?: Record<string, unknown>;
  /** Extra `gateway.connected` fields for each new stream (a push offer). */
  connectedPayload?: () => Record<string, unknown>;
  online: boolean;
  portal: NodePortal;
  /**
   * Extra commands this node answers (projects, environments, writes).
   * `signal` is the request's, standing in for the gateway's call signal: it
   * aborts when the command node gives up on the request.
   */
  commands: Map<string, (args: Record<string, unknown>, signal?: AbortSignal) => unknown>;
  /** Open event streams; `emit` pushes to all of them. */
  streams: Set<ReadableStreamDefaultController<Uint8Array>>;
  emit(event: string, payload: unknown): void;
  /** Drop every open event stream (a lost connection). */
  dropStreams(): void;
}

/** Networks not yet stopped, so a test file's `afterEach` can stop what a test left. */
const liveNetworks = new Set<TestNodeNetwork>();

/**
 * Stops every network a test left running. Each node's portal runs a
 * recurring summary job registered in the process-wide diagnostics registry;
 * in a run without file isolation, networks left running filled its 32
 * scheduler slots and a later test's job was refused (flake 1318). Call from
 * `afterEach` in every file that creates a {@link TestNodeNetwork}.
 */
export async function stopTestNodeNetworks(): Promise<void> {
  const networks = [...liveNetworks];
  await Promise.all(networks.map((network) => network.stop()));
}

export class TestNodeNetwork {
  readonly nodes = new Map<string, TestNode>();
  readonly timers = new ManualTimers();
  private readonly commands = new Map<string, CommandHandler>();

  constructor() {
    liveNetworks.add(this);
    registerNodeCommands(registrarFrom((name, handler) => this.commands.set(name, handler)));
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const node = [...this.nodes.values()].find((entry) => entry.origin === url.origin);
    if (!node || !node.online) throw new TypeError("fetch failed");
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== `Bearer ${node.token}`) {
      return json(401, { error: "Authentication required" });
    }
    const controller = headers.get(CONTROLLER_HEADER);
    if (controller) node.service.noteControllerContact(controller);
    if (url.pathname === "/__orkestrator/events") {
      const cursor = url.searchParams.get(GATEWAY_EVENT_CURSOR_PARAM);
      node.requests.push({
        path: url.pathname,
        events: url.searchParams.get("events") ?? "",
        ...(cursor ? { cursor } : {}),
      });
    } else if (url.pathname !== "/__orkestrator/invoke") {
      node.requests.push({ path: url.pathname });
    }
    if (url.pathname === BACKEND_HELLO_PATH) {
      return json(200, await this.hello(node, controller));
    }
    if (url.pathname === "/__orkestrator/status") return json(200, { ok: true });
    if (url.pathname === "/__orkestrator/events") {
      let own: ReadableStreamDefaultController<Uint8Array> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          own = controller;
          node.streams.add(controller);
          const payload = { status: "fresh", ...node.connectedPayload?.() };
          controller.enqueue(
            new TextEncoder().encode(
              `id: c1\ndata: ${JSON.stringify({ event: "gateway.connected", payload })}\n\n`,
            ),
          );
        },
        cancel() {
          if (own) node.streams.delete(own);
        },
      });
      init?.signal?.addEventListener("abort", () => {
        if (own) node.streams.delete(own);
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/__orkestrator/invoke") {
      const encoding = new Headers(init?.headers).get("content-encoding");
      if (encoding && !(encoding === "gzip" && node.codedInvokeBodies)) {
        return json(415, { error: "Unsupported request content encoding" });
      }
      const raw = init?.body ?? "{}";
      const wire =
        typeof raw === "string" ? Buffer.from(raw) : Buffer.from(raw as Uint8Array<ArrayBuffer>);
      const text = encoding === "gzip" ? gunzipSync(wire).toString("utf8") : wire.toString("utf8");
      const body = JSON.parse(text) as {
        command: string;
        args: Record<string, unknown>;
      };
      node.invokeBodies.push({
        command: body.command,
        encoding,
        wireBytes: wire.byteLength,
        bytes: Buffer.byteLength(text),
      });
      node.received.push({ command: body.command, controller });
      node.requests.push({ path: url.pathname, command: body.command });
      const extra = node.commands.get(body.command);
      const handler = this.commands.get(body.command);
      if (!handler && !extra) {
        // A real gateway answers with the backend's own wording, coded (plan item 1005).
        return json(500, toWire(unknownCommand(body.command)));
      }
      try {
        // As a real fetch does, an aborted request rejects rather than answering.
        const aborted = init?.signal
          ? new Promise<never>((_, reject) =>
              init.signal!.addEventListener(
                "abort",
                () => reject(new DOMException("The request was aborted.", "AbortError")),
                { once: true },
              ),
            )
          : null;
        const answer = extra
          ? extra(
              body.command === "public_action" && controller
                ? withRelayController(body.args ?? {}, controller)
                : (body.args ?? {}),
              init?.signal ?? undefined,
            )
          : handler!(body.args ?? {}, {
              nodes: node.service,
              nodePortal: node.portal,
            } as unknown as CommandContext);
        const result = aborted
          ? await Promise.race([Promise.resolve(answer), aborted])
          : await answer;
        return json(200, { result });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        if (isIncompatibilityError(error)) return json(500, toWire(error));
        return json(500, {
          error: error instanceof Error ? error.message : String(error),
          code: (error as { code?: string }).code,
        });
      }
    }
    return json(404, { error: "Not found" });
  }) as typeof fetch;

  async add(
    name: string,
    options: {
      forceRegistration?: boolean;
      extra?: Partial<NodeServiceOptions>;
      /** What an earlier process of this node left behind. */
      storage?: MemoryNodeStorage;
    } = {},
  ): Promise<TestNode> {
    const storage =
      options.storage ??
      new MemoryNodeStorage(`bk_${name}`, {
        revision: 1,
        displayName: `${name} machine`,
        colorToken: "teal",
        updatedAt: "2026-10-21T00:00:00.000Z",
      });
    const events: TestNode["events"] = [];
    const service = new NodeService({
      storage,
      emit: eventSink((event, payload) => events.push({ event, payload })),
      forceRegistration: options.forceRegistration ?? false,
      portalOrigins: () => [`https://${name}.test`],
      fetchImpl: this.fetch,
      timers: this.timers,
      ...options.extra,
    });
    const portal = new NodePortal({
      nodes: service,
      emit: eventSink((event, payload) => events.push({ event, payload })),
      local: {
        invoke: async <T>(command: string, args: Record<string, unknown> = {}) => {
          const handler = node.commands.get(command);
          if (!handler) throw unknownCommand(command);
          return (await handler(args)) as T;
        },
      },
      fetchImpl: this.fetch,
    });
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
    let sequence = 1;
    const node: TestNode = {
      name,
      origin: `https://${name}.test`,
      token: `token-${name}-secret`,
      storage,
      service,
      events,
      received: [],
      invokeBodies: [],
      requests: [],
      publicActionRelay: true,
      linkRelease: true,
      online: true,
      portal,
      commands: new Map(),
      streams,
      emit(event, payload) {
        sequence += 1;
        const frame = new TextEncoder().encode(
          `id: c${sequence}\ndata: ${JSON.stringify({ event, payload })}\n\n`,
        );
        for (const controller of streams) {
          try {
            controller.enqueue(frame);
          } catch {
            streams.delete(controller);
          }
        }
      },
      dropStreams() {
        for (const controller of streams) {
          try {
            controller.error(new Error("connection lost"));
          } catch {
            // Already closed.
          }
        }
        streams.clear();
      },
    };
    this.nodes.set(name, node);
    await service.start();
    await portal.start();
    return node;
  }

  /** Stops every node's portal and service, so no link outlives the test. */
  async stop(): Promise<void> {
    liveNetworks.delete(this);
    // Reject even a request that reaches fetch after its link has stopped.
    for (const node of this.nodes.values()) node.online = false;
    const results = await Promise.allSettled(
      Array.from(this.nodes.values(), async (node) => {
        try {
          node.portal.stop();
        } finally {
          try {
            node.dropStreams();
          } finally {
            await node.service.stop();
          }
        }
      }),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, "Failed to stop test node network");
  }

  private async hello(node: TestNode, controller: string | null) {
    return {
      schemaVersion: 1,
      installationId: node.impersonate ?? node.storage.instanceId,
      generation: "generation-1",
      appVersion: "9.9.9-test",
      clientApi: { minVersion: 1, maxVersion: CLIENT_API_VERSION },
      capabilities: {
        "backend-profile": 1,
        "summary-reads": 1,
        "node-attachment": 1,
        ...(node.publicActionRelay ? { "public-action-relay": 1 } : {}),
        ...(node.linkRelease ? { "node-link-release": 1 } : {}),
        ...(node.codedInvokeBodies ? { "coded-invoke-bodies": 1 } : {}),
      },
      profile: node.storage.profile,
      endpointRole: "client",
      nodeMode: node.service.mode(),
      // As the gateway answers a caller that names itself; an override of
      // `undefined` stands in for a leaf from before the answer.
      ...(controller
        ? {
            controllerAttached: node.service
              .listControllers()
              .some((entry) => entry.controllerId === controller),
          }
        : {}),
      ...node.helloOverrides,
    };
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Let queued microtasks and immediately-resolved fetches settle. */
export async function settle(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await new Promise((r) => setTimeout(r, 0));
}

/**
 * Poll `condition` until it holds, failing after `timeoutMs`. A fixed number
 * of `settle` rounds is no clock: zero-delay timers run far faster on Bun 1.5
 * than before, so a count that once outlasted a 20 ms job no longer does. Use
 * this to wait for anything scheduled on a real timer.
 */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition())) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
