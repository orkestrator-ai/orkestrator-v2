import type { BackendId } from "@orkestrator/protocol/federation";
import type {
  NodeLinkRepairLoss,
  NodeLinkRepairResult,
} from "@orkestrator/protocol/contract/domains/nodes";
import { incompatibility } from "@orkestrator/protocol/contract/errors";

import { runWithTimeout } from "../abortable-timing.js";
import { isLinkRefusal } from "./diagnostics-link.js";
import type { NodeLink } from "./node-link.js";

/** What a repair needs of a node's link; tests hand in a smaller one. */
export type RepairableLink = Pick<
  NodeLink,
  "nodeId" | "displayName" | "connected" | "hello" | "invoke" | "rebind"
>;

export interface NodeLinkRepairDeps {
  selfId(): Promise<BackendId>;
  /** The live link, or an error that says why this node cannot repair it now. */
  link(nodeId: unknown): Promise<RepairableLink>;
  /** Sync tickets with the node, then whether changes made there are still waiting. */
  ticketChangesWaiting(link: RepairableLink): Promise<boolean>;
  /** Collect the mail waiting on the node. */
  collectMail(nodeId: BackendId): Promise<unknown>;
  /** The node forgot this node's ticket copies and cursor: send the boards again. */
  syncTickets(nodeId: BackendId): Promise<unknown>;
  timeoutMs?: number;
}

const STEP_TIMEOUT_MS = 20_000;

/**
 * The user's Repair link (docs/architecture/command-nodes.md, "Repair a
 * machine's link"): a connected leaf bound to another link proof refuses its
 * logs, so detach there and attach again over the live link. The registry
 * record, the routing and everything followed there stay as they are.
 *
 * It asks the leaf for nothing it would not do for forget and add, so the rule
 * that protects a working binding is unchanged. A binding that works is never
 * detached: the leaf has to refuse a read first.
 */
export class NodeLinkRepair {
  private readonly running = new Set<BackendId>();

  constructor(private readonly deps: NodeLinkRepairDeps) {}

  async repair(nodeId: unknown, accepted: unknown): Promise<NodeLinkRepairResult> {
    const link = await this.deps.link(nodeId);
    if (this.running.has(link.nodeId))
      throw new Error(`The link of ${link.displayName} is already being repaired.`);
    this.running.add(link.nodeId);
    try {
      return await this.run(link, Array.isArray(accepted) ? accepted : []);
    } finally {
      this.running.delete(link.nodeId);
    }
  }

  private async run(link: RepairableLink, accepted: unknown[]): Promise<NodeLinkRepairResult> {
    const name = link.displayName;
    if (!(await this.refuses(link, "Nothing was changed."))) {
      return { outcome: "not-needed", ends: [] };
    }
    const ends = await this.losses(link);
    if (ends.some((loss) => !accepted.includes(loss))) return { outcome: "confirm", ends };
    // While the leaf has no command node, a worker's message to its coordinator
    // would find none. What waits already is kept for this node either way.
    await this.within(() => this.deps.collectMail(link.nodeId)).catch(() => undefined);
    await link.rebind();
    void this.deps.syncTickets(link.nodeId).catch(() => undefined);
    void this.deps.collectMail(link.nodeId).catch(() => undefined);
    if (await this.refuses(link, "Its link was attached again.")) {
      throw new Error(
        `${name} was attached again but still refuses its logs. Another program may be using its gateway token: change the token on ${name}, enter the new one here, and repair the link again.`,
      );
    }
    return { outcome: "repaired", ends };
  }

  /** Whether the leaf refuses its diagnostics because of the link. `state` ends any other failure. */
  private async refuses(link: RepairableLink, state: string): Promise<boolean> {
    try {
      await link.invoke("get_node_diagnostics", { lines: 1 }, { timeoutMs: this.timeoutMs });
      return false;
    } catch (error) {
      if (isLinkRefusal(error)) return true;
      throw new Error(
        incompatibility(error, "get_node_diagnostics")
          ? `${link.displayName} runs an Orkestrator version without logs to read. Update Orkestrator there. ${state}`
          : `${link.displayName} could not be asked for its logs. ${state} Try again in a moment.`,
        { cause: error },
      );
    }
  }

  private async losses(link: RepairableLink): Promise<NodeLinkRepairLoss[]> {
    const ends: NodeLinkRepairLoss[] = [];
    if (await this.keyTrusted(link)) ends.push("remote-access-key");
    // What cannot be read counts as waiting, so the user decides.
    if (await this.within(() => this.deps.ticketChangesWaiting(link)).catch(() => true))
      ends.push("ticket-changes");
    return ends;
  }

  /** Whether the leaf's user trusted a key of this command node, which a detach drops. */
  private async keyTrusted(link: RepairableLink): Promise<boolean> {
    const selfId = await this.deps.selfId();
    try {
      const view = await link.invoke<{
        machines?: Array<{ id?: unknown; key?: { state?: unknown } }>;
      }>("get_remote_access", {}, { timeoutMs: this.timeoutMs });
      const key = view?.machines?.find((machine) => machine.id === selfId)?.key;
      return key?.state === "trusted" || key?.state === "changed";
    } catch (error) {
      // From before remote access: there is no key to lose.
      if (incompatibility(error, "get_remote_access")) return false;
      throw new Error(
        `Could not check what a repair would end on ${link.displayName}. Nothing was changed. Try again in a moment.`,
        { cause: error },
      );
    }
  }

  private get timeoutMs(): number {
    return this.deps.timeoutMs ?? STEP_TIMEOUT_MS;
  }

  private within<T>(work: () => Promise<T>): Promise<T> {
    return runWithTimeout(() => work(), { timeoutMs: this.timeoutMs });
  }
}
