import { isBuildPipeline, type BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  answerTicketLaunchRequestCommand,
  collectTicketLaunchRequestsCommand,
  type TicketLaunch,
} from "@orkestrator/protocol/contract/domains/pipelines";
import {
  TICKET_LAUNCH_REQUESTED_EVENT,
  ticketLaunchRequestedEvent,
} from "@orkestrator/protocol/contract/domains/events";
import type {
  AnyCommandDef,
  EncodedArgsOf,
  EncodedResultOf,
} from "@orkestrator/protocol/contract/command";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { intentFingerprint } from "./public-api/operation-ledger.js";
import { NODE_HEARTBEAT_MS } from "./nodes/index.js";
import { isNotStarted, notStarted, unavailable } from "./ticket-admission-copies.js";
import { MULTIPLE_CONTROLLERS } from "./ticket-operations.js";
import type { CommandContext, CommandRegistrar } from "./commands/index.js";

/**
 * A leaf's own board launch, admitted by its command node
 * (docs/architecture/backend-operations.md, "Ticket build admission").
 *
 * Only a command node admits a Kanban or Linear build, so one build runs per
 * ticket attempt across the fleet. A leaf has no link to its command node
 * (links go from command node to leaf), so a launch made on the leaf itself
 * (its own window, or its own `launch_ticket_build`) waits here while the
 * leaf announces it on its own event stream (`node-ticket-launch-requested`),
 * which the command node already follows. The command node collects it
 * (`collect_ticket_launch_requests`), admits it for this leaf under the
 * launch's own request key exactly as a routed launch from its window would,
 * which runs it here through `execute_ticket_build`, and answers
 * (`answer_ticket_launch_request`). The capability launch authority uses the
 * same request and answer shape (`capabilities/launch-authority.ts`).
 *
 * Only a leaf attached to exactly one command node relays: with two, neither
 * ledger would see the other's builds, and this leaf refuses
 * `execute_ticket_build` anyway. Pending launches live in memory: the caller
 * is waiting on them, and a launch already taken is held by the command
 * node's admission ledger and recovered there.
 */

const log = createLogger("build-pipeline");

/** How long a launch waits for its command node to take it. Nothing ran when it expires. */
export const LEAF_RELAY_CLAIM_MS = 20_000;
/** How long a taken launch waits for the admission's answer (an environment may be created meanwhile). */
export const LEAF_RELAY_ANSWER_MS = 10 * 60 * 1000;
/** Launches waiting at once on one leaf. */
export const MAX_RELAYED_LAUNCHES = 32;

export const LEAF_DIRECT_BUILD = "Start ticket builds through the command node";
const NO_CONTROLLER =
  "This machine is not attached to a command node that can admit the build. Attach it to one, or start the build from the command node.";

type Answer = { pipelineId: string } | { error: string; notStarted: boolean };

interface Pending {
  controllerId: string;
  fingerprint: string;
  launch: TicketLaunch;
  claimed: boolean;
  timer: ReturnType<typeof setTimeout>;
  settle(answer: Answer): void;
  done: Promise<Answer>;
}

/** This leaf's launches waiting for its command node. */
export class LeafTicketLaunchRelay {
  private readonly pending = new Map<string, Pending>();
  claimMs = LEAF_RELAY_CLAIM_MS;
  answerMs = LEAF_RELAY_ANSWER_MS;

  /**
   * Waits for `controllerId` to admit `launch`. `announce` rings the command
   * node. A retry of the same request joins the one still waiting.
   */
  request(
    controllerId: string,
    controllerName: string,
    launch: TicketLaunch,
    announce: () => void,
  ) {
    const fingerprint = intentFingerprint("build.launch", launch);
    const existing = this.pending.get(launch.requestId);
    if (existing) {
      if (existing.controllerId !== controllerId || existing.fingerprint !== fingerprint)
        throw new Error("Build request id already used with different choices");
      announce();
      return existing.done;
    }
    if (this.pending.size >= MAX_RELAYED_LAUNCHES)
      throw notStarted(
        new Error("Too many builds are waiting for the command node. Try again shortly."),
      );
    let settle!: (answer: Answer) => void;
    const done = new Promise<Answer>((resolve) => (settle = resolve));
    const requestId = launch.requestId;
    const entry: Pending = {
      controllerId,
      fingerprint,
      launch,
      claimed: false,
      timer: this.expire(requestId, this.claimMs, {
        error: `${controllerName} did not take the build request. Check that it is running, connected to this machine and up to date, then try again.`,
        notStarted: true,
      }),
      settle: (answer) => {
        if (this.pending.get(requestId) !== entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        settle(answer);
      },
      done,
    };
    this.pending.set(requestId, entry);
    announce();
    return done;
  }

  /** Every launch waiting for `controllerId`, each now taken. */
  collect(controllerId: string): TicketLaunch[] {
    const launches: TicketLaunch[] = [];
    for (const [requestId, entry] of this.pending) {
      if (entry.controllerId !== controllerId) continue;
      if (!entry.claimed) {
        entry.claimed = true;
        clearTimeout(entry.timer);
        entry.timer = this.expire(requestId, this.answerMs, {
          error: unavailable,
          notStarted: false,
        });
      }
      launches.push(entry.launch);
    }
    return launches;
  }

  answer(controllerId: string, requestId: string, answer: Answer): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.controllerId !== controllerId) return false;
    entry.settle(answer);
    return true;
  }

  /** Ends every wait; the callers hear the outcome is unknown and read the receipt. */
  dispose(): void {
    for (const entry of Array.from(this.pending.values()))
      entry.settle({ error: unavailable, notStarted: false });
  }

  private expire(requestId: string, ms: number, answer: Answer) {
    const timer = setTimeout(() => this.pending.get(requestId)?.settle(answer), ms);
    timer.unref?.();
    return timer;
  }
}

const relays = new WeakMap<object, LeafTicketLaunchRelay>();

/** The relay of the leaf whose node service is `nodes`. */
export function leafTicketLaunchRelay(nodes: object): LeafTicketLaunchRelay {
  let relay = relays.get(nodes);
  if (!relay) {
    relay = new LeafTicketLaunchRelay();
    relays.set(nodes, relay);
  }
  return relay;
}

/**
 * A board launch on a leaf: sent to its one command node, which admits it and
 * runs it here. Refuses, with nothing started, a launch that is not
 * revision-bound (the command node runs only those on another machine) and a
 * leaf without exactly one reachable command node.
 */
export async function relayLeafTicketLaunch(
  context: CommandContext,
  requestId: string,
  launch: TicketLaunch | undefined,
): Promise<BuildPipeline> {
  const nodes = context.nodes;
  if (!nodes || !launch || launch.requestId !== requestId)
    throw notStarted(new Error(LEAF_DIRECT_BUILD));
  const controllers = nodes.listControllers();
  if (controllers.length !== 1)
    throw notStarted(new Error(controllers.length ? MULTIPLE_CONTROLLERS : NO_CONTROLLER));
  const controller = controllers[0]!;
  const name = controller.displayName || "The command node";
  // Heartbeats reach a leaf every NODE_HEARTBEAT_MS while its command node is linked.
  const contact = Date.parse(controller.lastContactAt ?? "");
  if (Number.isFinite(contact) && Date.now() - contact > 3 * NODE_HEARTBEAT_MS)
    throw notStarted(
      new Error(
        `${name} has not been in contact with this machine recently, so it cannot admit the build. Try again once it is connected.`,
      ),
    );
  const answer = await leafTicketLaunchRelay(nodes).request(
    controller.controllerId,
    name,
    launch,
    () => context.emit(ticketLaunchRequestedEvent, { controllerId: controller.controllerId }),
  );
  if ("error" in answer)
    throw answer.notStarted ? notStarted(new Error(answer.error)) : new Error(answer.error);
  const saved = (await context.storage.getBuildPipeline(answer.pipelineId))?.snapshot;
  if (!isBuildPipeline(saved)) throw new Error(unavailable);
  return saved;
}

/** The leaf's commands: its command node collects and answers relayed launches. */
export function registerTicketLaunchRelay(
  register: CommandRegistrar,
  attachedController: (args: { controllerId: string }, context: CommandContext) => string,
) {
  register(collectTicketLaunchRequestsCommand, ({ controllerId }, context) => {
    attachedController({ controllerId }, context);
    if (!context.nodes) return { launches: [] };
    return { launches: leafTicketLaunchRelay(context.nodes).collect(controllerId) };
  });
  register(
    answerTicketLaunchRequestCommand,
    ({ controllerId, requestId, pipelineId, error, notStarted }, context) => {
      attachedController({ controllerId }, context);
      if (!context.nodes) return { answered: false };
      const answer: Answer = pipelineId
        ? { pipelineId }
        : { error: error || "The command node refused the build", notStarted };
      return {
        answered: leafTicketLaunchRelay(context.nodes).answer(controllerId, requestId, answer),
      };
    },
  );
}

interface RelayLink {
  invokeCommand<C extends AnyCommandDef>(
    def: C,
    args: EncodedArgsOf<C>,
  ): Promise<EncodedResultOf<C>>;
}

export interface TicketLaunchAdmitterDeps {
  selfId(): Promise<string>;
  /** Only a command node admits; a node that is itself a leaf refuses. */
  isCommandNode(): boolean;
  /** The connected link to a leaf, or null. */
  link(nodeId: string): RelayLink | null;
  /** Admits `launch` for `nodeId` as a routed launch from this node's window would. */
  admit(launch: TicketLaunch, nodeId: string): Promise<Pick<BuildPipeline, "id">>;
}

/**
 * The command node's side: collects the launches a leaf announces, admits
 * each for that leaf and answers it. Collected on the announcement and on
 * every reconnect, so a missed announcement or a restart here is recovered.
 */
export class TicketLaunchAdmitter {
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  /** Launches being admitted here now, by node and request id. */
  private readonly admitting = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: TicketLaunchAdmitterDeps) {}

  dispose(): void {
    this.disposed = true;
  }

  /** Read-model events from a node's stream. */
  handleNodeEvent(event: string, payload: unknown, nodeId: string): void {
    if (event === "native-event-stream-connected" || event === "resync") {
      void this.collect(nodeId);
      return;
    }
    if (event !== TICKET_LAUNCH_REQUESTED_EVENT) return;
    void this.deps
      .selfId()
      .then((selfId) => {
        const target = (payload as { controllerId?: unknown } | null)?.controllerId;
        if (target === selfId) void this.collect(nodeId);
      })
      .catch(() => undefined);
  }

  /** Collects and admits the node's waiting launches. Concurrent calls share a pass. */
  collect(nodeId: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const running = this.running.get(nodeId);
    if (running) {
      this.again.add(nodeId);
      return running;
    }
    const run = (async () => {
      for (let pass = 0; pass < 5 && !this.disposed; pass++) {
        this.again.delete(nodeId);
        await this.collectOnce(nodeId);
        if (!this.again.has(nodeId)) break;
      }
    })().finally(() => this.running.delete(nodeId));
    this.running.set(nodeId, run);
    return run;
  }

  private async collectOnce(nodeId: string) {
    const link = this.deps.link(nodeId);
    if (!link) return;
    const controllerId = await this.deps.selfId();
    // A leaf that predates relayed launches answers `unknown-command`: it has none.
    const collected = await link
      .invokeCommand(collectTicketLaunchRequestsCommand, { controllerId })
      .catch(() => null);
    for (const launch of collected?.launches ?? []) {
      const key = `${nodeId}\0${launch.requestId}`;
      if (this.admitting.has(key)) continue;
      this.admitting.add(key);
      void this.admitOne(nodeId, controllerId, launch).finally(() => this.admitting.delete(key));
    }
  }

  private async admitOne(nodeId: string, controllerId: string, launch: TicketLaunch) {
    const admitted = this.deps.isCommandNode()
      ? this.deps.admit(launch, nodeId)
      : Promise.reject(notStarted(new Error("Only a command node admits ticket builds")));
    const answer = await admitted.then(
      (pipeline) => ({ pipelineId: pipeline.id, error: null, notStarted: false }),
      (error: unknown) => ({
        pipelineId: null,
        error: error instanceof Error ? error.message : String(error),
        notStarted: isNotStarted(error),
      }),
    );
    // A lost answer leaves the launch taken on the leaf: it is collected again
    // on reconnect and replays the same admission.
    await this.deps
      .link(nodeId)
      ?.invokeCommand(answerTicketLaunchRequestCommand, {
        controllerId,
        requestId: launch.requestId,
        ...answer,
      })
      .catch((error: unknown) =>
        log.warn("ticket-launch-relay.answer-failed", {
          error: formatLogError(error, { message: false }),
        }),
      );
  }
}
