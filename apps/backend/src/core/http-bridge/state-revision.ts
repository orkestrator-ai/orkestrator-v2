import { runtimeTimeoutTimers, type TimeoutTimers } from "@orkestrator/protocol/timers";
import {
  BRIDGE_KNOWN_COMPOSER_REVISION_PARAM,
  BRIDGE_KNOWN_STATE_REVISION_PARAM,
  isBridgeStateRevision,
  isBridgeStateUnchanged,
} from "@orkestrator/protocol/bridge-state-revision";
import { ProviderUnavailableError, type BridgeConnection } from "../agent-provider-contract.js";
import {
  MAX_TRACKED_INTERACTION_SESSIONS,
  asRecord,
  setBoundedMapEntry,
} from "../agent-provider-runtime.js";
import type { HttpBridgeAgent } from "./catalog.js";
import {
  httpBridgeSessionStatePath,
  readHttpBridgeStateBody,
  readHttpBridgeStateConfig,
  readHttpBridgeStateQueue,
  type HttpBridgeSessionStateSource,
} from "./progressive.js";
import { assertOk, boundedJson, bridgeFetch } from "./transport.js";

interface CachedState extends HttpBridgeSessionStateSource {
  stateRevision: string;
}

/** A state body the body-only read last saw, and its encoded size. */
interface CachedBody {
  stateRevision: string;
  payload: Record<string, unknown>;
  bytes: number;
}

/** What the body-only read returns: the state body, and its revision when the bridge sent one. */
export interface HttpBridgeStateBody {
  payload: Record<string, unknown>;
  stateRevision?: string;
}

// The supervisor polls every 1.5 s and approvals may expire after 2 s.
const INTERACTION_REVISION_WAIT_MS = 100;
/** The body-only observer keeps the same response budget as the status read. */
const STATE_BODY_READ_MAX_BYTES = 16 * 1024 * 1024;
/** Largest state body the body-only read keeps for an `unchanged` answer. */
export const STATE_BODY_CACHE_ENTRY_MAX_BYTES = 512 * 1024;
/** Bytes of state bodies kept across sessions; the oldest are dropped first. */
export const STATE_BODY_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export interface HttpBridgeStateReadsMetrics {
  /** State reads sent to the bridge. */
  reads: number;
  /** Answered `unchanged`: the side routes were not read. */
  unchanged: number;
  /** Pi composers reused from the cache. */
  composerReused: number;
  /** Side-route reads skipped because the state revision had not moved. */
  sideRoutesSkipped: number;
  /** Body-only state reads sent (the pipeline pass's status read and its gate). */
  bodyReads: number;
  /** Body-only reads answered `unchanged`. */
  bodyUnchanged: number;
}

/**
 * The backend's conditional state read of one HTTP bridge connection (to-do
 * 8102 task 2, design D7; the contract is
 * `@orkestrator/protocol/bridge-state-revision`).
 *
 * - The state route is read with the last `stateRevision` this connection got
 *   for the session. A bridge that answers `{ unchanged: true }` costs one
 *   small request: the last body, Codex's `/config` and Pi's `/queue` are
 *   reused, and the interaction adapter reuses its side routes too
 *   (`sideRoutes`).
 * - Pi's composer has its own revision: a body that omits it reuses the last
 *   composer of the same revision. Bounded per session.
 * - A bridge that predates this ignores the query and answers a full body
 *   without `stateRevision`; nothing is cached for it and every read stays as
 *   it was. Codex's `/config` and Pi's `/queue` are then read beside the state,
 *   as before; with a revision they are read only after a moved state.
 * - Concurrent reads of one session join, so the state read and the
 *   interaction read of one round share one request.
 *
 * - `readBody` is the same conditional read of the state route alone, with no
 *   Codex `/config` or Pi `/queue`: what a status observer (a build-pipeline
 *   pass) needs. It keeps its own last body per session, so a pass over an
 *   unchanged session costs one small request. A concurrent interaction read
 *   can join that observation (efficiency item 2005, L-1).
 *
 * The cache holds bridge bodies in memory only, per session, bounded by
 * `MAX_TRACKED_INTERACTION_SESSIONS`; the body-only cache is also bounded in
 * bytes. A restarted bridge has a new process generation, so its revisions
 * never match the old ones.
 */
export class HttpBridgeStateReads {
  private readonly states = new Map<string, CachedState>();
  private readonly composers = new Map<string, { revision: string; composer: unknown }>();
  private readonly inflight = new Map<string, Promise<HttpBridgeSessionStateSource | "missing">>();
  /** The revision each in-flight or last read answered with, for the side-route gate. */
  private readonly lastRevision = new Map<string, string>();
  /** Side-route payloads per session, and the state revision they were read at. */
  private readonly sides = new Map<string, { stateRevision: string; payloads: unknown[] }>();
  /** Body-only reads: the last body per session, and the reads in flight. */
  private readonly bodies = new Map<string, CachedBody>();
  private bodyBytes = 0;
  private readonly bodyInflight = new Map<string, Promise<HttpBridgeStateBody | "missing">>();
  private readonly interactionWaits = new WeakMap<Promise<unknown>, Promise<string | undefined>>();
  /**
   * Whether this bridge reports state revisions: learned from the latest
   * state body it sent, `undefined` until then. The side-route gate reads the
   * status observation only once this is true. A bridge that predates
   * revisions keeps sequential reads.
   */
  private reportsRevisions: boolean | undefined;
  private readonly counters: HttpBridgeStateReadsMetrics = {
    reads: 0,
    unchanged: 0,
    composerReused: 0,
    sideRoutesSkipped: 0,
    bodyReads: 0,
    bodyUnchanged: 0,
  };

  constructor(
    private readonly agent: HttpBridgeAgent,
    private readonly connection: BridgeConnection,
    private readonly fetchImpl: typeof fetch,
    private readonly timers: TimeoutTimers = runtimeTimeoutTimers,
  ) {}

  canJoinInteractionObservation(): boolean {
    return this.reportsRevisions === true;
  }

  /** One state read of `sessionId`; joins a read already in flight. */
  read(sessionId: string): Promise<HttpBridgeSessionStateSource | "missing"> {
    const pending = this.inflight.get(sessionId);
    if (pending) return pending;
    const read = this.readOnce(sessionId, true).finally(() => {
      if (this.inflight.get(sessionId) === read) this.inflight.delete(sessionId);
    });
    this.inflight.set(sessionId, read);
    return read;
  }

  /**
   * The state body alone, by a conditional read of the state route; joins a
   * full read or another body read already in flight. A bridge without
   * revisions gets exactly the unconditional status read it always got.
   * A post-answer read must sample the bridge independently of earlier reads.
   */
  readBody(sessionId: string, fresh = false): Promise<HttpBridgeStateBody | "missing"> {
    if (fresh) return this.readBodyOnce(sessionId, false, false);
    const full = this.inflight.get(sessionId);
    if (full) {
      return full.then(
        (source) => {
          if (source === "missing") return "missing" as const;
          const stateRevision = this.lastRevision.get(sessionId);
          return { payload: source.payload, ...(stateRevision ? { stateRevision } : {}) };
        },
        // The full read failed (its smaller budget, a side route): read alone.
        () => this.joinBodyRead(sessionId),
      );
    }
    return this.joinBodyRead(sessionId);
  }

  private joinBodyRead(sessionId: string): Promise<HttpBridgeStateBody | "missing"> {
    const pending = this.bodyInflight.get(sessionId);
    if (pending) return pending;
    const read = this.readBodyOnce(sessionId, true).finally(() => {
      if (this.bodyInflight.get(sessionId) === read) this.bodyInflight.delete(sessionId);
    });
    this.bodyInflight.set(sessionId, read);
    return read;
  }

  /**
   * Join an existing state observation only. Interaction-only polling must
   * never start a status read, which can touch liveness or hydrate history.
   * One observation gets one wait budget, even across repeated approval reads.
   */
  private revisionGate(sessionId: string): Promise<string | undefined> | undefined {
    if (!this.canJoinInteractionObservation()) return undefined;
    const body = this.bodyInflight.get(sessionId);
    const full = this.inflight.get(sessionId);
    const pending = body ?? full;
    if (!pending) return undefined;
    const previous = this.interactionWaits.get(pending);
    if (previous) return previous;

    const revision = body
      ? body.then((source) => (source === "missing" ? undefined : source.stateRevision))
      : full!.then((source) =>
          source === "missing" ? undefined : this.lastRevision.get(sessionId),
        );
    let timer: unknown;
    const deadline = new Promise<undefined>((resolve) => {
      timer = this.timers.setTimeout(() => resolve(undefined), INTERACTION_REVISION_WAIT_MS);
    });
    const wait = Promise.race([revision, deadline])
      .catch(() => undefined)
      .finally(() => this.timers.clearTimeout(timer));
    this.interactionWaits.set(pending, wait);
    return wait;
  }

  /**
   * The interaction adapter's side routes (questions, plan approvals,
   * interactions, approvals): the payloads `read` last returned while the
   * state revision they were read at still stands, else a fresh `read`.
   */
  async sideRoutes<T>(
    sessionId: string,
    read: () => Promise<T[] | "missing">,
  ): Promise<T[] | "missing"> {
    const stateRevision = await this.revisionGate(sessionId);
    const kept = stateRevision ? this.sides.get(sessionId) : undefined;
    if (kept && kept.stateRevision === stateRevision) {
      this.counters.sideRoutesSkipped += 1;
      return kept.payloads as T[];
    }
    const payloads = await read();
    if (stateRevision && payloads !== "missing") {
      setBoundedMapEntry(
        this.sides,
        sessionId,
        { stateRevision, payloads },
        MAX_TRACKED_INTERACTION_SESSIONS,
      );
    } else {
      this.sides.delete(sessionId);
    }
    return payloads;
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId);
    this.composers.delete(sessionId);
    this.lastRevision.delete(sessionId);
    this.sides.delete(sessionId);
    this.dropBody(sessionId);
  }

  metrics(): HttpBridgeStateReadsMetrics {
    return { ...this.counters };
  }

  private async readOnce(
    sessionId: string,
    conditional: boolean,
  ): Promise<HttpBridgeSessionStateSource | "missing"> {
    const cached = conditional ? this.states.get(sessionId) : undefined;
    const composer = conditional ? this.composers.get(sessionId) : undefined;
    const query = new URLSearchParams();
    if (cached) query.set(BRIDGE_KNOWN_STATE_REVISION_PARAM, cached.stateRevision);
    if (this.agent === "pi" && composer) {
      query.set(BRIDGE_KNOWN_COMPOSER_REVISION_PARAM, composer.revision);
    }
    const path = httpBridgeSessionStatePath(this.agent, sessionId);
    const encoded = encodeURIComponent(sessionId);
    // Speculate on the cold path for legacy bridges. Once a bridge has
    // advertised a revision, collect side responses after its state snapshot.
    const parallel = !cached;
    this.counters.reads += 1;
    const [response, parallelConfig, parallelQueue] = await Promise.all([
      bridgeFetch(
        this.connection,
        query.size > 0 ? `${path}?${query.toString()}` : path,
        {},
        this.fetchImpl,
      ),
      parallel ? this.fetchConfig(encoded) : Promise.resolve(undefined),
      parallel ? this.fetchQueue(encoded) : Promise.resolve(undefined),
    ]);
    if (response.status === 404) {
      await Promise.all([parallelConfig?.body?.cancel(), parallelQueue?.body?.cancel()]).catch(
        () => undefined,
      );
      this.forget(sessionId);
      return "missing";
    }
    const body = await readHttpBridgeStateBody(
      { agent: this.agent, connection: this.connection, fetchImpl: this.fetchImpl },
      response,
    );
    if (isBridgeStateUnchanged(body)) {
      if (cached && body.stateRevision === cached.stateRevision) {
        this.counters.unchanged += 1;
        this.lastRevision.set(sessionId, cached.stateRevision);
        return cached;
      }
      // Nothing to reuse (never sent a revision we do not hold): read in full.
      this.forget(sessionId);
      return this.readOnce(sessionId, false);
    }
    let payload = body;
    if (this.agent === "pi") {
      const composerRevision = isBridgeStateRevision(body.composerRevision)
        ? body.composerRevision
        : undefined;
      if (body.composer === undefined && composerRevision !== undefined) {
        if (composer?.revision !== composerRevision) {
          // The bridge left out a composer this cache does not hold.
          this.forget(sessionId);
          return this.readOnce(sessionId, false);
        }
        this.counters.composerReused += 1;
        payload = { ...body, composer: composer.composer };
      } else if (composerRevision !== undefined && body.composer !== undefined) {
        setBoundedMapEntry(
          this.composers,
          sessionId,
          { revision: composerRevision, composer: body.composer },
          MAX_TRACKED_INTERACTION_SESSIONS,
        );
      } else {
        this.composers.delete(sessionId);
      }
    }
    const stateRevision = isBridgeStateRevision(body.stateRevision)
      ? body.stateRevision
      : undefined;
    this.reportsRevisions = stateRevision !== undefined;
    if (parallel && stateRevision) {
      for (const side of [parallelConfig, parallelQueue]) {
        void side?.body?.cancel().catch(() => undefined);
      }
    }
    const [configResponse, queueResponse] =
      parallel && !stateRevision
        ? [parallelConfig, parallelQueue]
        : await Promise.all([this.fetchConfig(encoded), this.fetchQueue(encoded)]);
    const config = configResponse ? await readHttpBridgeStateConfig(configResponse) : undefined;
    const queue = this.agent === "pi" ? await readHttpBridgeStateQueue(queueResponse) : undefined;
    const source: HttpBridgeSessionStateSource = {
      payload,
      ...(config === undefined ? {} : { config }),
      ...(queue === undefined ? {} : { queue }),
    };
    // A successful side read is reusable only when the same revision covers
    // both ends of the read. Under continuous changes, return without caching.
    const reusable =
      stateRevision &&
      config !== null &&
      queue !== null &&
      ((this.agent !== "codex" && this.agent !== "pi") ||
        (await this.stillCurrent(path, stateRevision)));
    if (stateRevision && reusable) {
      setBoundedMapEntry(
        this.states,
        sessionId,
        { ...source, stateRevision },
        MAX_TRACKED_INTERACTION_SESSIONS,
      );
      setBoundedMapEntry(
        this.lastRevision,
        sessionId,
        stateRevision,
        MAX_TRACKED_INTERACTION_SESSIONS,
      );
    } else {
      this.states.delete(sessionId);
      this.lastRevision.delete(sessionId);
    }
    return source;
  }

  private async readBodyOnce(
    sessionId: string,
    conditional: boolean,
    retain = true,
  ): Promise<HttpBridgeStateBody | "missing"> {
    const cached = conditional ? this.bodies.get(sessionId) : undefined;
    const path = httpBridgeSessionStatePath(this.agent, sessionId);
    const query = cached
      ? `?${new URLSearchParams({ [BRIDGE_KNOWN_STATE_REVISION_PARAM]: cached.stateRevision })}`
      : "";
    this.counters.reads += 1;
    this.counters.bodyReads += 1;
    const response = await bridgeFetch(this.connection, `${path}${query}`, {}, this.fetchImpl);
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      if (retain) this.forget(sessionId);
      return "missing";
    }
    assertOk(response, `${this.agent} status read`);
    const budget = { remaining: STATE_BODY_READ_MAX_BYTES };
    const payload =
      asRecord(await boundedJson(response, `${this.agent} status read`, budget)) ?? {};
    if (isBridgeStateUnchanged(payload)) {
      if (!retain) throw this.unexpectedUnchanged();
      if (cached && payload.stateRevision === cached.stateRevision) {
        this.counters.unchanged += 1;
        this.counters.bodyUnchanged += 1;
        // Most recently used: the byte bound drops the oldest first.
        if (this.bodies.get(sessionId) === cached) {
          this.bodies.delete(sessionId);
          this.bodies.set(sessionId, cached);
        }
        return { payload: cached.payload, stateRevision: cached.stateRevision };
      }
      // An answer to a revision this cache does not hold: read in full.
      this.dropBody(sessionId);
      if (!cached) {
        this.reportsRevisions = false;
        throw this.unexpectedUnchanged();
      }
      return this.readBodyOnce(sessionId, false);
    }
    if (!retain) return { payload };
    const stateRevision = isBridgeStateRevision(payload.stateRevision)
      ? payload.stateRevision
      : undefined;
    this.reportsRevisions = stateRevision !== undefined;
    this.dropBody(sessionId);
    const bytes = STATE_BODY_READ_MAX_BYTES - budget.remaining;
    if (stateRevision && bytes <= STATE_BODY_CACHE_ENTRY_MAX_BYTES) {
      this.keepBody(sessionId, { stateRevision, payload, bytes });
    }
    return { payload, ...(stateRevision ? { stateRevision } : {}) };
  }

  private unexpectedUnchanged(): ProviderUnavailableError {
    return new ProviderUnavailableError(
      `${this.agent} returned unchanged without a known state revision`,
    );
  }

  private keepBody(sessionId: string, entry: CachedBody): void {
    this.bodies.set(sessionId, entry);
    this.bodyBytes += entry.bytes;
    while (
      this.bodies.size > MAX_TRACKED_INTERACTION_SESSIONS ||
      this.bodyBytes > STATE_BODY_CACHE_MAX_BYTES
    ) {
      const oldest = this.bodies.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.dropBody(oldest);
    }
  }

  private dropBody(sessionId: string): void {
    const entry = this.bodies.get(sessionId);
    if (!entry) return;
    this.bodies.delete(sessionId);
    this.bodyBytes -= entry.bytes;
  }

  private async stillCurrent(path: string, revision: string): Promise<boolean> {
    const query = new URLSearchParams({ [BRIDGE_KNOWN_STATE_REVISION_PARAM]: revision });
    this.counters.reads += 1;
    try {
      const response = await bridgeFetch(this.connection, `${path}?${query}`, {}, this.fetchImpl);
      const body = await readHttpBridgeStateBody(
        { agent: this.agent, connection: this.connection, fetchImpl: this.fetchImpl },
        response,
      );
      return isBridgeStateUnchanged(body) && body.stateRevision === revision;
    } catch {
      return false;
    }
  }

  private fetchConfig(encodedSessionId: string): Promise<Response | undefined> {
    if (this.agent !== "codex") return Promise.resolve(undefined);
    return bridgeFetch(this.connection, `/session/${encodedSessionId}/config`, {}, this.fetchImpl);
  }

  private fetchQueue(encodedSessionId: string): Promise<Response | undefined> {
    if (this.agent !== "pi") return Promise.resolve(undefined);
    return bridgeFetch(
      this.connection,
      `/session/${encodedSessionId}/queue`,
      {},
      this.fetchImpl,
    ).catch(() => undefined);
  }
}
