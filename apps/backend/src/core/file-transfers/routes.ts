import type { NodeTransferRoute } from "@orkestrator/protocol/node-transfers";

import type { EndsApi, ProbeAnswer } from "./ends-api.js";
import { asTransferError, transient, type TransferError } from "./errors.js";
import type { EndRole } from "./journal.js";
import type { PendingFile } from "./ends.js";
import type { EndStatus, PeerEnd, TransferEnds } from "./transfer-ends.js";
import type { TransferPlace, TransferRecord } from "./transfer-manager.js";

/** What the engine asks about the machines this command node knows. */
export interface TransferMachines {
  readonly selfId: string;
  name(nodeId: string): string;
  /**
   * `older`: connected, without this engine. `unknown`: not one of this
   * command node's machines (any more).
   */
  state(nodeId: string): "ready" | "offline" | "older" | "unknown";
  /** The machine's end commands; this machine's own directly. */
  ends(nodeId: string): EndsApi;
  /** This command node's working link to the machine; null while it has none. */
  linkUrl(nodeId: string): string | null;
  /** Encrypted addresses of the machine that others may be able to reach. */
  directUrls(nodeId: string): string[];
  onConnected(listener: (nodeId: string) => void): () => void;
}

export interface ChosenRoute {
  route: NodeTransferRoute;
  /** Where the loop that moves the data runs. */
  active: { nodeId: string; role: EndRole | "relay" };
  /** Direct between two leaves: the address of the serving one. */
  url?: string;
}

/** A tried address is believed for this long, a failed try for less. */
const REACHED_MS = 10 * 60_000;
const NOT_REACHED_MS = 2 * 60_000;
/** A route that broke while in use is left alone for this long. */
const BROKEN_MS = 60_000;

interface Reach {
  url: string | null;
  failure?: { kind: string; message: string };
  until: number;
}

/** A route with everything the active machine needs to use it. */
export interface PreparedRun {
  chosen: ChosenRoute;
  peers: { source: PeerEnd | null; destination: PeerEnd | null };
}

type Keys = { source: string; destination: string };

/**
 * Chooses how the data of a transfer travels: directly between the two
 * machines, in whichever direction one can reach the other, and through this
 * machine only when neither can. Every direct route is tried for real, with
 * the serving machine proving itself, before it is chosen.
 */
export class TransferRoutes {
  /** `prober>target`: whether one machine can reach another. */
  private readonly reach = new Map<string, Reach>();
  /** The links each run was started over; a new tunnel has another address. */
  private readonly links = new Map<string, string>();

  constructor(
    private readonly machines: TransferMachines,
    /** This machine's own ends, which also hold its side of a relay. */
    private readonly here: TransferEnds,
    private readonly now: () => number,
  ) {}

  /** A machine came back, perhaps on another network. */
  forget(nodeId: string): void {
    for (const key of Array.from(this.reach.keys()))
      if (key.split(">").includes(nodeId)) this.reach.delete(key);
  }

  isLeafPair(from: TransferPlace, to: TransferPlace): boolean {
    const { selfId } = this.machines;
    return from.nodeId !== to.nodeId && from.nodeId !== selfId && to.nodeId !== selfId;
  }

  /** The direct route in use failed; the relay takes over for now. */
  broken(from: TransferPlace, to: TransferPlace, failure: TransferError): void {
    for (const [prober, target] of [
      [to.nodeId, from.nodeId],
      [from.nodeId, to.nodeId],
    ]) {
      const known = this.reach.get(`${prober}>${target}`);
      if (known && !known.url && known.until > this.now()) continue;
      this.reach.set(`${prober}>${target}`, {
        url: null,
        failure: { kind: failure.kind, message: failure.message },
        until: this.now() + BROKEN_MS,
      });
    }
  }

  private async choose(
    record: TransferRecord,
    keys: Keys,
    signal: AbortSignal,
  ): Promise<ChosenRoute> {
    const { from, to } = record;
    const { selfId } = this.machines;
    if (from.nodeId === to.nodeId)
      return {
        route: { kind: "local" },
        active: { nodeId: to.nodeId, role: "destination" },
      };
    if (to.nodeId === selfId)
      return { route: { kind: "direct" }, active: { nodeId: selfId, role: "destination" } };
    if (from.nodeId === selfId)
      return { route: { kind: "direct" }, active: { nodeId: selfId, role: "source" } };
    const direct = await this.direct(record, keys);
    signal.throwIfAborted();
    if (direct) return direct;
    return {
      route: {
        kind: "relay",
        through: this.machines.name(selfId),
        reason: this.reason(from.nodeId, to.nodeId),
      },
      active: { nodeId: selfId, role: "relay" },
    };
  }

  /** Whether a relayed transfer can go directly by now. */
  async directAgain(record: TransferRecord, keys: Keys, signal: AbortSignal): Promise<boolean> {
    const { from, to } = record;
    if (this.machines.state(from.nodeId) !== "ready" || this.machines.state(to.nodeId) !== "ready")
      return false;
    this.reach.delete(`${to.nodeId}>${from.nodeId}`);
    this.reach.delete(`${from.nodeId}>${to.nodeId}`);
    const direct = await this.direct(record, keys).catch(() => null);
    signal.throwIfAborted();
    return direct !== null;
  }

  /** The first direction that works; the destination fetching is preferred when both are known. */
  private async direct(record: TransferRecord, keys: Keys): Promise<ChosenRoute | null> {
    const { from, to, transferId } = record;
    const pull = { prober: to.nodeId, target: from.nodeId, key: keys.source };
    const push = { prober: from.nodeId, target: to.nodeId, key: keys.destination };
    const chosen = (way: typeof pull, url: string): ChosenRoute => ({
      route: { kind: "direct" },
      active: { nodeId: way.prober, role: way === pull ? "destination" : "source" },
      url,
    });
    for (const way of [pull, push]) {
      const known = this.known(way.prober, way.target);
      if (!known?.url) continue;
      // Asked all the same: the machine then has its connection, and the other's
      // proof of identity, by the time it is told to start.
      const { ends } = this.machines;
      const target = { installationId: way.target, publicKey: way.key };
      void Promise.resolve()
        .then(() => ends(way.prober).probe(transferId, target, [known.url!]))
        .catch(() => undefined);
      return chosen(way, known.url);
    }
    const untried = [pull, push].filter((way) => !this.known(way.prober, way.target));
    const tries = untried.map(async (way) => {
      const url = await this.probe(transferId, way);
      if (!url) throw transient("unreachable", "Not reachable.");
      return chosen(way, url);
    });
    return Promise.any(tries).catch(() => null);
  }

  private known(prober: string, target: string): Reach | null {
    const known = this.reach.get(`${prober}>${target}`);
    return known && known.until > this.now() ? known : null;
  }

  private async probe(
    transferId: string,
    { prober, target, key }: { prober: string; target: string; key: string },
  ): Promise<string | null> {
    const urls = this.machines.directUrls(target);
    let answer: ProbeAnswer;
    try {
      answer =
        urls.length === 0
          ? {
              failure: {
                kind: "transient",
                code: "no-address",
                message: "it has no HTTPS address other machines can use",
              },
            }
          : await this.machines
              .ends(prober)
              .probe(transferId, { installationId: target, publicKey: key }, urls);
    } catch (error) {
      // The question itself failed; that says nothing about the address.
      const { message } = asTransferError(error);
      this.reach.set(`${prober}>${target}`, {
        url: null,
        failure: { kind: "transient", message },
        until: this.now() + 5_000,
      });
      return null;
    }
    const url = "url" in answer && urls.includes(answer.url) ? answer.url : null;
    this.reach.set(`${prober}>${target}`, {
      url,
      ...("failure" in answer
        ? { failure: { kind: answer.failure.kind, message: answer.failure.message } }
        : {}),
      until: this.now() + (url ? REACHED_MS : NOT_REACHED_MS),
    });
    return url;
  }

  private reason(from: string, to: string): string {
    const { name } = this.machines;
    const unaddressed = [from, to].filter((id) => this.machines.directUrls(id).length === 0);
    if (unaddressed.length === 2)
      return `Neither ${name(from)} nor ${name(to)} has an HTTPS address the other could use.`;
    const one = (prober: string, target: string) => {
      const failure = this.reach.get(`${prober}>${target}`)?.failure;
      const why = failure ? `: ${failure.message.replace(/\.$/, "")}` : "";
      return `${name(prober)} cannot use a direct route to ${name(target)}${why}.`;
    };
    return `${one(to, from)} ${one(from, to)}`;
  }

  private linksOf({ from, to }: TransferRecord): string {
    return [from, to].map(({ nodeId }) => this.machines.linkUrl(nodeId) ?? "").join(" ");
  }

  /** Whether this machine reaches one of the others at a new address since the run started. */
  linkChanged(record: TransferRecord): boolean {
    return this.links.get(record.transferId) !== this.linksOf(record);
  }

  /** Ends this machine's part as a relay, if it had one. */
  async stopRelay(transferId: string): Promise<void> {
    this.links.delete(transferId);
    await this.here.close(transferId, "relay", false);
  }

  /**
   * Chooses the route and gets the active machine its passes. Needs only the
   * keys of both ends, so it can go on while the list is still being sent.
   */
  async prepare(record: TransferRecord, keys: Keys, signal: AbortSignal): Promise<PreparedRun> {
    const chosen = await this.choose(record, keys, signal);
    return { chosen, peers: await this.peers(record, keys, chosen) };
  }

  /** Lets a machine that sends know what the other needs without asking it. */
  withPending({ chosen, peers }: PreparedRun, pending: PendingFile[]): PreparedRun {
    const destination = peers.destination && { ...peers.destination, pending };
    return { chosen, peers: { ...peers, destination } };
  }

  private async peers(
    record: TransferRecord,
    keys: Keys,
    { active, route, url }: ChosenRoute,
  ): Promise<PreparedRun["peers"]> {
    const { machines } = this;
    const { transferId, from, to } = record;
    this.links.set(transferId, this.linksOf(record));
    const peer = async (
      role: EndRole,
      nodeId: string,
      address: string | null,
      peerKey: string,
    ): Promise<PeerEnd> => {
      if (!address) throw transient("offline", `Waiting for ${machines.name(nodeId)}.`);
      const issued = await machines.ends(nodeId).pass(transferId, role, peerKey);
      return {
        url: address,
        installationId: nodeId,
        publicKey: issued.publicKey,
        pass: issued.pass,
        session: issued.session,
        // This machine's own link was proven when it was made.
        proven: url === undefined,
      };
    };
    if (route.kind === "local") return { source: null, destination: null };
    if (active.role === "relay") {
      const key = this.here.relayKey(transferId);
      const [source, destination] = await Promise.all([
        peer("source", from.nodeId, machines.linkUrl(from.nodeId), key),
        peer("destination", to.nodeId, machines.linkUrl(to.nodeId), key),
      ]);
      return { source, destination };
    }
    if (active.role === "destination") {
      const address = url ?? machines.linkUrl(from.nodeId);
      const source = await peer("source", from.nodeId, address, keys.destination);
      return { source, destination: null };
    }
    const address = url ?? machines.linkUrl(to.nodeId);
    const destination = await peer("destination", to.nodeId, address, keys.source);
    return { source: null, destination };
  }

  /** Starts the active machine. */
  run(
    { transferId }: TransferRecord,
    { chosen: { active }, peers }: PreparedRun,
    waitMs: number,
  ): Promise<EndStatus> {
    return this.machines.ends(active.nodeId).run(transferId, active.role, peers, waitMs);
  }
}
