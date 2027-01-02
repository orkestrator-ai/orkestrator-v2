import { BACKEND_CAPABILITIES, hasBackendCapability } from "@orkestrator/protocol/backend-profile";
import type { BackendId } from "@orkestrator/protocol/federation";
import type {
  NodeLinkRepairLoss,
  NodeLinkRepairResult,
} from "@orkestrator/protocol/contract/domains/nodes";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { Schema } from "effect";

import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { runWithTimeout } from "../abortable-timing.js";
import { isLinkRefusal, readableDiagnostics } from "./diagnostics-link.js";
import type { NodeLink } from "./node-link.js";

const log = createLogger("nodes");

/** What a repair needs of a node's link; tests hand in a smaller one. */
export type RepairableLink = Pick<
  NodeLink,
  | "nodeId"
  | "displayName"
  | "connected"
  | "hello"
  | "view"
  | "boundToUnmarkedProof"
  | "invoke"
  | "rebind"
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
  /** A link was repaired without the user, who is told of it once. */
  repairedByItself(nodeId: BackendId): Promise<void>;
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
 * Repair link, by the user or by itself (docs/architecture/command-nodes.md, "Repair a
 * machine's link"): a connected leaf bound to another link proof refuses its
 * logs, so have it let go of that proof and attach again over the live link.
 * The registry record, the routing and everything followed there stay as they
 * are.
 *
 * It asks the leaf for nothing it would not do for forget and add, so the rule
 * that protects a working binding is unchanged. A binding that works is never
 * replaced: the leaf has to refuse a read first, on the connection it is then
 * replaced on. {@link repairByItself} holds the narrower rules for a repair
 * nobody asked for.
 */
export class NodeLinkRepair {
  private readonly running = new Set<BackendId>();
  /** The repairs of {@link repairByItself} among them. They never reject. */
  private readonly automatic = new Map<BackendId, Promise<void>>();
  /** The connection each link was last looked at on, and the links it was tried for. */
  private readonly looked = new WeakMap<RepairableLink, number>();
  private readonly tried = new WeakSet<RepairableLink>();
  /** Tried, and the connection was lost before it was certain whether that worked. */
  private readonly unfinished = new WeakSet<RepairableLink>();

  constructor(private readonly deps: NodeLinkRepairDeps) {}

  async repair(nodeId: unknown, accepted: unknown): Promise<NodeLinkRepairResult> {
    const link = await this.deps.link(nodeId);
    // The user need not know that one runs: wait, then see what is left to do.
    // One that ends on a newer connection starts the next before this resumes.
    for (let run = this.automatic.get(link.nodeId); run; run = this.automatic.get(link.nodeId))
      await run;
    if (this.running.has(link.nodeId))
      throw new Error(`The link of ${link.displayName} is already being repaired.`);
    this.running.add(link.nodeId);
    const unfinished = this.unfinished.delete(link);
    try {
      const agreed = Array.isArray(accepted) ? accepted : [];
      return await (staysAttached(link)
        ? this.replaceProof(link, agreed)
        : this.detachAndAttach(link, agreed));
    } catch (error) {
      // Still not certain, so the user is still to be told if the automatic one worked.
      if (unfinished) this.unfinished.add(link);
      throw error;
    } finally {
      this.running.delete(link.nodeId);
    }
  }

  /**
   * Repair a link that an older version left bound to a temporary proof, when
   * that ends nothing on the leaf. Called on every change of any link.
   *
   * Only for a leaf that says on this connection that its proof lacks the mark
   * of a lasting one. A lasting proof that is not ours can mean that someone
   * else holds the leaf's token, so the user has to see it. Anything a repair
   * would end is the user's to give up. The leaf checks both again itself.
   *
   * It looks once per connection, and asks a leaf to let go at most once as
   * long as this process runs and the machine stays registered. A failed
   * attempt drops the connection, so trying on each new one would be a loop, and
   * so would two command nodes that take the binding from each other. The
   * user's Repair link is not limited by this.
   */
  repairByItself(link: RepairableLink): Promise<void> {
    const { nodeId } = link;
    const { epoch, linkRefused } = link.view;
    if (!link.connected) return Promise.resolve();
    // Connecting attached again, and the leaf had let go: it worked after all.
    if (this.unfinished.delete(link) && !linkRefused) return this.repaired(nodeId);
    if (
      !link.boundToUnmarkedProof ||
      !staysAttached(link) ||
      this.tried.has(link) ||
      this.looked.get(link) === epoch ||
      this.running.has(nodeId)
    )
      return Promise.resolve();
    this.looked.set(link, epoch);
    this.running.add(nodeId);
    const run = this.tryByItself(link, epoch)
      .catch((error: unknown) => {
        log.warn("link.auto-repair-failed", {
          nodeId,
          error: formatLogError(error, { message: false }),
        });
      })
      .finally(() => {
        this.running.delete(nodeId);
        this.automatic.delete(nodeId);
        // A connection that was made meanwhile has not been looked at.
        void this.repairByItself(link);
      });
    this.automatic.set(nodeId, run);
    return run;
  }

  private async tryByItself(link: RepairableLink, epoch: number): Promise<void> {
    const { nodeId } = link;
    if ((await this.deps.link(nodeId)) !== link) return;
    const checked = await this.check(link, []);
    if ("outcome" in checked) {
      if (checked.outcome === "confirm")
        log.info("link.auto-repair-held", { nodeId, reason: checked.ends.join(",") });
      return;
    }
    if (link.view.epoch !== epoch) return;
    this.tried.add(link);
    const outcome = await link
      .rebind({ epoch, endTrustedKey: false, unmarkedOnly: true })
      .catch((error: unknown) => {
        this.unfinished.add(link);
        throw error;
      });
    if (outcome !== "rebound") {
      log.info("link.auto-repair-held", { nodeId, reason: outcome });
      return;
    }
    if (await this.confirmed(link)) await this.repaired(nodeId);
  }

  /**
   * After an automatic rebind: whether it is certain now that it worked. The
   * leaf already said so when it was attached again, so a read that fails for
   * another reason than the link does not take that back. When the connection
   * was lost during the read, the next one decides. An error when the leaf
   * refuses the link.
   */
  private async confirmed(link: RepairableLink): Promise<boolean> {
    const { epoch } = link.view;
    try {
      await this.assertAccepted(link);
      return true;
    } catch (error) {
      if (link.view.linkRefused) throw error;
      log.warn("link.auto-repair-unread", {
        nodeId: link.nodeId,
        error: formatLogError(error, { message: false }),
      });
      if (link.connected && link.view.epoch === epoch) return true;
      this.unfinished.add(link);
      return false;
    }
  }

  private async repaired(nodeId: BackendId): Promise<void> {
    log.info("link.auto-repaired", { nodeId });
    await this.deps.repairedByItself(nodeId).catch((error: unknown) => {
      log.warn("link.auto-repair-notice-failed", {
        nodeId,
        error: formatLogError(error, { message: false }),
      });
    });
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
    await this.assertAccepted(link);
    return { outcome: "repaired", ends };
  }

  /** After a rebind: an error when the leaf still refuses its logs. */
  private async assertAccepted(link: RepairableLink): Promise<void> {
    if (await this.refuses(link, "Its link was attached again.")) {
      const name = link.displayName;
      throw new Error(
        `${name} was attached again but still refuses its logs. Another program may be using its gateway token: change the token on ${name}, enter the new one here, and repair the link again.`,
      );
    }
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
