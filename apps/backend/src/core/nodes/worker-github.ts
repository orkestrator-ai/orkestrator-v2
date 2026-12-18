import { createHash } from "node:crypto";
import type { NodeRecord, NodeView } from "@orkestrator/protocol/command-nodes";
import type { RelayTarget } from "./node-relay.js";
import {
  githubCredential,
  WORKER_GITHUB_PATH,
  workerOrigin,
  workerSession,
} from "../portable-worker.js";

type Policy = NodeRecord["workerGitHub"];

export function readWorkerGitHub(value: unknown): Policy {
  if (value === null) return null;
  if (!value || typeof value !== "object") return;
  const { source, containers, token } = value as Record<string, unknown>;
  if (typeof containers !== "boolean") return;
  if (source === "command" && token === undefined) return { source, containers };
  if (source === "dedicated" && githubCredential(token)) return { source, containers, token };
  return;
}

export function changeWorkerGitHub(node: NodeRecord, args: Record<string, unknown>): NodeRecord {
  if (!workerSession(node.credential?.token) || node.nodeId.startsWith("provisional:"))
    throw new Error("Pair this portable worker first.");
  workerOrigin(node.routes);
  if (args.trusted === false && args.token === undefined) return { ...node, workerGitHub: null };
  const policy = readWorkerGitHub({
    source: args.source,
    containers: args.containers,
    token:
      args.source === "dedicated" && args.token === undefined
        ? node.workerGitHub?.token
        : args.token,
  });
  if (args.trusted !== true || !policy)
    throw new Error("Choose a GitHub credential and a container sharing preference.");
  return { ...node, workerGitHub: policy };
}

type Target = { node: NodeRecord; generation: string; epoch: number; transport: RelayTarget };
type Status = NodeView["workerGitHubSync"];

/** One coalesced send per verified link. Re-read policy after every await
 * before sending a secret. Never use a route supplied by a renderer. */
export class WorkerGitHubSync {
  private running?: Promise<void>;
  private dirty = false;
  private sent?: string;
  private status?: Status;

  constructor(
    private readonly current: () => Target | null,
    private readonly resolve: () => Promise<string | undefined>,
    private readonly fetchImpl: typeof fetch,
    private readonly changed: () => void,
    private readonly revoked?: (node: NodeRecord) => Promise<void>,
  ) {}

  get state() {
    return this.status;
  }

  /** The link republishes its state on a policy change or disconnect.
   * Never present the previous session's acknowledgement as current. */
  invalidate(): void {
    this.sent = undefined;
    this.status = undefined;
  }

  sync(): Promise<void> {
    this.dirty = true;
    if (!this.running)
      this.running = Promise.resolve().then(async () => {
        try {
          while (this.dirty) {
            this.dirty = false;
            try {
              await this.send();
            } catch {
              // Even a transport exception or response supplied by the worker
              // could contain the credential. Keep only a fixed status.
              this.sent = undefined;
              this.report("failed");
            }
          }
        } finally {
          this.running = undefined;
        }
      });
    return this.running;
  }

  private report(status: Status) {
    if (this.status === status) return;
    this.status = status;
    this.changed();
  }

  private async send() {
    const target = this.current();
    if (!target) return;
    const { node, epoch, generation, transport } = target;
    const policy = node.workerGitHub;
    if (policy === undefined || !transport.portableWorker) return;
    const origin = workerOrigin(node.routes);
    if (origin.origin !== new URL(transport.baseUrl).origin) throw new Error("Pairing changed");
    const valid = () => {
      const latest = this.current();
      return (
        latest?.epoch === epoch &&
        latest.generation === generation &&
        latest.node.nodeId === node.nodeId &&
        latest.node.credential?.token === node.credential?.token &&
        JSON.stringify(latest.node.workerGitHub) === JSON.stringify(policy)
      );
    };
    const token = policy?.source === "command" ? await this.resolve() : policy?.token;
    if (!valid()) return;
    const available = githubCredential(token);
    const containers = policy?.containers === true && available;
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([epoch, generation, policy?.source, containers, available ? token : null]),
      )
      .digest("hex");
    if (fingerprint === this.sent) return;
    this.sent = undefined;
    this.report("pending");
    const post = async (body: Record<string, unknown>) => {
      const response = await this.fetchImpl(new URL(WORKER_GITHUB_PATH, origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { ...transport.headers, "content-type": "application/json" },
        body: JSON.stringify({ installationId: node.nodeId, generation, ...body }),
      });
      await response.body?.cancel();
      if (response.status !== 204) throw new Error("Worker did not confirm the change");
      return response.headers.get("x-orkestrator-github");
    };
    // Older workers and stale pairings fail before any credential leaves.
    const grant = await post({ trusted: available });
    if (available) {
      if (!grant || !/^[0-9a-f-]{36}$/.test(grant)) throw new Error("Missing grant");
      if (!valid()) return;
      await post({ grant, token, containers });
    }
    if (!valid()) return;
    if (policy === null) {
      // A confirmed removal is a one-time intent. Leaving it in the
      // registry would erase a later device login on every reconnect.
      await this.revoked?.(node);
      this.report(undefined);
      return;
    }
    this.sent = fingerprint;
    this.report(policy && !available ? "unavailable" : "synced");
  }
}
