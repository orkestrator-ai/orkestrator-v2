import { BACKEND_CAPABILITIES, hasBackendCapability } from "@orkestrator/protocol/backend-profile";
import type { BackendId } from "@orkestrator/protocol/federation";
import type {
  NodeLinkRepairLoss,
  NodeLinkRepairResult,
} from "@orkestrator/protocol/contract/domains/nodes";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { Schema } from "effect";

import { runWithTimeout } from "../abortable-timing.js";
import { isLinkRefusal, readableDiagnostics } from "./diagnostics-link.js";
import type { NodeLink } from "./node-link.js";

/** What a repair needs of a node's link; tests hand in a smaller one. */
export type RepairableLink = Pick<
  NodeLink,
  "nodeId" | "displayName" | "connected" | "hello" | "view" | "invoke" | "rebind"
>;

export interface NodeLinkRepairDeps {
  selfId(): Promise<BackendId>;
  /** The live link, or an error that says why this node cannot repair it now. */
  link(nodeId: unknown): Promise<RepairableLink>;
  /** Sync tickets with the node, then whether changes made there are still waiting. */
  ticketChangesWaiting(link: RepairableLink): Promise<boolean>;
  /** The same without the sync, while it is held. */
  ticketChangesQueued(link: RepairableLink): Promise<boolean>;
  /** Stop ticket syncs with the node until the result is called, which starts one. */
  holdTicketSync(nodeId: BackendId, timeoutMs: number): Promise<() => void>;
  /** Collect the mail waiting on the node. */
  collectMail(nodeId: BackendId): Promise<unknown>;
  timeoutMs?: number;
}

const STEP_TIMEOUT_MS = 20_000;

/** The part of a leaf's Remote access view that says which keys it trusts. */
const trustView = Schema.Struct({
  machines: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      key: Schema.optionalKey(
        Schema.Struct({ state: Schema.Literals(["new", "trusted", "changed"]) }),
      ),
    }),
  ),
});

/** What was found on the connection with this epoch, and may be repaired there. */
interface Checked {
  epoch: number;
  ends: NodeLinkRepairLoss[];
}

/**
 * The user's Repair link (docs/architecture/command-nodes.md, "Repair a
 * machine's link"): a connected leaf bound to another link proof refuses its
 * logs, so have it let go of that proof and attach again over the live link.
 * The registry record, the routing and everything followed there stay as they
 * are.
 *
 * It asks the leaf for nothing it would not do for forget and add, so the rule
 * that protects a working binding is unchanged. A binding that works is never
 * replaced: the leaf has to refuse a read first, on the connection it is then
 * replaced on.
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
      const agreed = Array.isArray(accepted) ? accepted : [];
      return await (staysAttached(link)
        ? this.replaceProof(link, agreed)
        : this.detachAndAttach(link, agreed));
    } finally {
      this.running.delete(link.nodeId);
    }
  }

  private async replaceProof(
    link: RepairableLink,
    accepted: unknown[],
  ): Promise<NodeLinkRepairResult> {
    const checked = await this.check(link, accepted);
    return "outcome" in checked ? checked : this.rebind(link, accepted, checked);
  }

  /**
   * An older leaf has no command node until it is attached again, and a detach
   * there drops its queued ticket changes. So collect what waits first, and
   * look once more right before the detach: collecting takes a while, and the
   * link may have reconnected, or someone there changed a ticket or trusted a
   * key, since the user was asked.
   */
  private async detachAndAttach(
    link: RepairableLink,
    accepted: unknown[],
  ): Promise<NodeLinkRepairResult> {
    const first = await this.check(link, accepted, () => this.deps.ticketChangesWaiting(link));
    if ("outcome" in first) return first;
    await this.within(() => this.deps.collectMail(link.nodeId)).catch(() => undefined);
    const resume = await this.deps
      .holdTicketSync(link.nodeId, this.timeoutMs)
      .catch((error: unknown) => {
        throw new Error(
          `Tickets are still being synced with ${link.displayName}. Nothing was changed. Try again in a moment.`,
          { cause: error },
        );
      });
    try {
      const last = await this.check(link, accepted, () => this.deps.ticketChangesQueued(link));
      if ("outcome" in last) return last;
      const result = await this.rebind(link, accepted, last);
      void this.deps.collectMail(link.nodeId).catch(() => undefined);
      return result;
    } finally {
      resume();
    }
  }

  /** What to repair, or the answer when there is nothing to do or the user has to agree first. */
  private async check(
    link: RepairableLink,
    accepted: unknown[],
    ticketChanges?: () => Promise<boolean>,
  ): Promise<Checked | NodeLinkRepairResult> {
    const { epoch } = link.view;
    if (!(await this.refuses(link, "Nothing was changed."))) {
      return { outcome: "not-needed", ends: [] };
    }
    const ends: NodeLinkRepairLoss[] = [];
    if (await this.keyTrusted(link)) ends.push("remote-access-key");
    if (!staysAttached(link)) {
      // What cannot be read counts as waiting, so the user decides.
      if (ticketChanges && (await this.within(ticketChanges).catch(() => true)))
        ends.push("ticket-changes");
      ends.push("work-in-transit");
    }
    return ends.every((loss) => accepted.includes(loss))
      ? { epoch, ends }
      : { outcome: "confirm", ends };
  }

  private async rebind(
    link: RepairableLink,
    accepted: unknown[],
    { epoch, ends }: Checked,
  ): Promise<NodeLinkRepairResult> {
    const endTrustedKey = accepted.includes("remote-access-key");
    // Trusted since the check: the leaf kept it, and the user has not agreed to end it.
    if ((await link.rebind({ epoch, endTrustedKey })) === "key-trusted")
      return { outcome: "confirm", ends: ["remote-access-key", ...ends] };
    if (await this.refuses(link, "Its link was attached again.")) {
      const name = link.displayName;
      throw new Error(
        `${name} was attached again but still refuses its logs. Another program may be using its gateway token: change the token on ${name}, enter the new one here, and repair the link again.`,
      );
    }
    return { outcome: "repaired", ends };
  }

  /**
   * Whether the leaf refuses its diagnostics because of the link. False only
   * for an answer Settings can show. `state` ends any other failure.
   */
  private async refuses(link: RepairableLink, state: string): Promise<boolean> {
    let answer: unknown;
    try {
      answer = await link.invoke(
        "get_node_diagnostics",
        { lines: 1 },
        { timeoutMs: this.timeoutMs },
      );
    } catch (error) {
      if (isLinkRefusal(error)) return true;
      throw new Error(
        incompatibility(error, "get_node_diagnostics")
          ? `${link.displayName} runs an Orkestrator version without logs to read. Update Orkestrator there. ${state}`
          : `${link.displayName} could not be asked for its logs. ${state} Try again in a moment.`,
        { cause: error },
      );
    }
    if (readableDiagnostics(answer)) return false;
    throw new Error(
      `${link.displayName} answered with logs this version cannot read. ${state} Update Orkestrator on both machines.`,
    );
  }

  /** Whether the leaf's user trusted a key of this command node, which a repair ends. */
  private async keyTrusted(link: RepairableLink): Promise<boolean> {
    const selfId = await this.deps.selfId();
    let answer: unknown;
    try {
      answer = await link.invoke("get_remote_access", {}, { timeoutMs: this.timeoutMs });
    } catch (error) {
      const incompatible = incompatibility(error, "get_remote_access");
      // From before remote access: there is no key to lose.
      if (incompatible?.code === "unknown-command") return false;
      throw incompatible
        ? this.unclearTrust(link, error)
        : new Error(
            `Could not check what a repair would end on ${link.displayName}. Nothing was changed. Try again in a moment.`,
            { cause: error },
          );
    }
    let view: typeof trustView.Type;
    try {
      view = Schema.decodeUnknownSync(trustView)(answer);
    } catch (error) {
      throw this.unclearTrust(link, error);
    }
    // A leaf lists each command node attached to it, so this one is missing only by mistake.
    const self = view.machines.find((machine) => machine.id === selfId);
    if (!self) throw this.unclearTrust(link);
    return self.key !== undefined && self.key.state !== "new";
  }

  private unclearTrust(link: RepairableLink, cause?: unknown): Error {
    return new Error(
      `${link.displayName} did not say in a form this version can read whether it trusts a key that a repair would end. Nothing was changed. Update Orkestrator on both machines.`,
      { cause },
    );
  }

  private get timeoutMs(): number {
    return this.deps.timeoutMs ?? STEP_TIMEOUT_MS;
  }

  private within<T>(work: () => Promise<T>): Promise<T> {
    return runWithTimeout(() => work(), { timeoutMs: this.timeoutMs });
  }
}

/** The leaf replaces its link proof without detaching, so nothing in transit is lost. */
function staysAttached(link: RepairableLink): boolean {
  return hasBackendCapability(link.hello, BACKEND_CAPABILITIES.nodeLinkRelease);
}
