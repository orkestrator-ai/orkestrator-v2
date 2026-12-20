/**
 * The last container bridge connection a full start check confirmed, per
 * agent and container (efficiency report T-1, plan item 2002).
 *
 * Every native read of a container session used to resolve its bridge
 * through the start command: an account reconcile, a login sync, the
 * agent-tools fingerprint, the token file, `docker port` and health probes,
 * eight to ten Docker processes and one or two HTTP probes each time, twice
 * per live update. A read inside {@link CONTAINER_BRIDGE_CONNECTION_REUSE_MS} of a
 * passed check reuses its `{hostPort, authToken}` instead; prompt dispatch
 * and every other mutation keep the full path.
 *
 * An entry is dropped by anything that could replace or reconfigure the
 * bridge: any operation on the container's bridge queue (start, stop, login
 * sync, account reconcile, input revocation) clears it as it begins and only
 * a start that finishes records a new one; an active-account switch or a
 * login renewal clears the platform; a container lifecycle operation clears
 * the container; and a failed or unauthorised bridge request clears the
 * entry it used. A bridge replaced outside all of those is noticed by the
 * first read after the window, or after the first request that fails.
 */
import type { LocalServerKind } from "./local-server-runtime.js";

/**
 * How long a passed check stands for reads. The same window local bridges
 * use for their reuse health check (`LOCAL_SERVER_HEALTHY_REUSE_MS`), so both
 * kinds of bridge behave alike.
 */
export const CONTAINER_BRIDGE_CONNECTION_REUSE_MS = 2_000;

/**
 * Entries kept at most. One per agent and container at a time, so this is
 * only a bound against a leak; the oldest entry goes first. Each entry is a
 * port, a bridge token (at most 47 characters) and two ids, so the count
 * bound is also the byte bound (well under 100 KiB).
 */
export const CONTAINER_BRIDGE_CONNECTION_MEMO_MAX_ENTRIES = 512;

export type CheckedContainerBridge = { hostPort: number; authToken: string };

type Entry = CheckedContainerBridge & {
  agent: string;
  containerId: string;
  at: number;
};

/** Docker accepts any unique prefix of an id, so callers may hold either. */
function sameContainer(known: string, id: string): boolean {
  return Boolean(known && id && (known === id || known.startsWith(id) || id.startsWith(known)));
}

/** Whether a start command's answer names a connection worth remembering. */
function connectionOf(value: unknown): CheckedContainerBridge | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { hostPort, authToken } = value as { hostPort?: unknown; authToken?: unknown };
  if (typeof hostPort !== "number" || !Number.isInteger(hostPort) || hostPort <= 0)
    return undefined;
  if (typeof authToken !== "string" || !authToken) return undefined;
  return { hostPort, authToken };
}

export class ContainerBridgeConnectionMemo {
  private readonly entries = new Map<string, Entry>();

  /**
   * Bridge kinds a start has brought up in each container, kept apart from the
   * reuse window and its invalidations: a backend restart must bring back
   * every bridge the container stop kills, including one only a workflow used
   * and one whose connection expired long ago. Bounded like the entries.
   */
  private readonly started = new Map<string, Set<string>>();

  // Keep fences only while work can still publish a result. Invalidation
  // matches the same scopes and Docker ID prefixes as the memo itself.
  private readonly checking = new Set<{ agent: string; containerId: string }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly reuseMs = CONTAINER_BRIDGE_CONNECTION_REUSE_MS,
    private readonly maxEntries = CONTAINER_BRIDGE_CONNECTION_MEMO_MAX_ENTRIES,
  ) {}

  async check<T>(
    agent: LocalServerKind,
    containerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const id = containerId.trim();
    this.forget(agent, id);
    const check = { agent, containerId: id };
    this.checking.add(check);
    try {
      const answer = await operation();
      if (this.checking.delete(check)) this.rememberStart(agent, id, answer);
      return answer;
    } finally {
      this.checking.delete(check);
    }
  }

  /**
   * Records a start command's answer for `agent` on `containerId`, if it
   * names a connection. Called by the bridge queue as the start finishes, so
   * no later operation on the same queue can have begun yet.
   */
  rememberStart(agent: LocalServerKind | string, containerId: string, answer: unknown): void {
    const connection = connectionOf(answer);
    const id = containerId.trim();
    if (!connection || !id) return;
    this.recordStarted(agent, id);
    this.forget(agent, id);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(`${agent}\0${id}`, { ...connection, agent, containerId: id, at: this.now() });
  }

  private recordStarted(agent: string, id: string): void {
    for (const [known, agents] of this.started) {
      if (!sameContainer(known, id)) continue;
      agents.add(agent);
      return;
    }
    while (this.started.size >= this.maxEntries) {
      const oldest = this.started.keys().next().value;
      if (oldest === undefined) break;
      this.started.delete(oldest);
    }
    this.started.set(id, new Set([agent]));
  }

  /** Every bridge kind a start brought up in `containerId`, however long ago. */
  startedAgents(containerId: string): string[] {
    const id = containerId.trim();
    const agents = new Set<string>();
    for (const [known, kinds] of this.started) {
      if (sameContainer(known, id)) for (const agent of kinds) agents.add(agent);
    }
    return Array.from(agents);
  }

  /** The container is gone; none of its bridges can come back. */
  forgetStarted(containerId: string): void {
    const id = containerId.trim();
    for (const known of Array.from(this.started.keys()))
      if (sameContainer(known, id)) this.started.delete(known);
  }

  /** A connection checked within the reuse window, or `undefined`. */
  checked(agent: string, containerId: string): CheckedContainerBridge | undefined {
    const id = containerId.trim();
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.agent !== agent || !sameContainer(entry.containerId, id)) continue;
      const age = now - entry.at;
      if (age < 0 || age >= this.reuseMs) {
        this.entries.delete(key);
        return undefined;
      }
      return { hostPort: entry.hostPort, authToken: entry.authToken };
    }
    return undefined;
  }

  /**
   * Invalidates entries and pending checks for `containerId`: one agent's, or every agent's when
   * `agent` is undefined.
   */
  forget(agent: string | undefined, containerId: string): void {
    const id = containerId.trim();
    if (!id) return;
    for (const check of Array.from(this.checking)) {
      if ((agent === undefined || check.agent === agent) && sameContainer(check.containerId, id)) {
        this.checking.delete(check);
      }
    }
    for (const [key, entry] of Array.from(this.entries)) {
      if ((agent === undefined || entry.agent === agent) && sameContainer(entry.containerId, id)) {
        this.entries.delete(key);
      }
    }
  }

  /** A request failure only invalidates the coordinates used by that request. */
  forgetFailedConnection(
    agent: string,
    containerId: string,
    connection: CheckedContainerBridge,
  ): void {
    const id = containerId.trim();
    for (const [key, entry] of this.entries) {
      if (
        entry.agent === agent &&
        sameContainer(entry.containerId, id) &&
        entry.hostPort === connection.hostPort &&
        entry.authToken === connection.authToken
      ) {
        this.entries.delete(key);
        return;
      }
    }
  }

  /** Invalidates entries and pending checks for one agent platform. */
  forgetAgent(agent: string): void {
    for (const check of Array.from(this.checking)) {
      if (check.agent === agent) this.checking.delete(check);
    }
    for (const [key, entry] of Array.from(this.entries)) {
      if (entry.agent === agent) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
