import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import { DataRoute, type ServedEnd } from "./data-route.js";
import { DestinationEnd, type DestinationProgress, type ExistingFiles } from "./destination-end.js";
import { within, type PendingFile, type TransferDestination, type TransferSource } from "./ends.js";
import { asTransferError, transient, type TransferError } from "./errors.js";
import type { DestinationFiles, OmittedReason, SourceFiles } from "./files.js";
import { FILE_DONE, FILE_KEPT, TransferJournal, type EndRole } from "./journal.js";
import type { NewJournalFile } from "./journal.js";
import { KEEP_UNFINISHED_MS, PAGE_FILES, ROUTE_PROBE_MS } from "./limits.js";
import { Passes, TransferKeys, type IssuedPass } from "./passes.js";
import {
  proveIdentity,
  RemoteDestination,
  RemoteLink,
  RemoteSource,
  type Fetch,
  type LinkTiming,
  type RouteTarget,
} from "./remote-ends.js";
import { TransferRun, type RunState } from "./run.js";
import { SourceEnd } from "./source-end.js";
import { SpaceBook } from "./space.js";
import { SpeedLimit } from "./speed-limit.js";

const log = createLogger("file-transfers");

/**
 * The ends of transfers on this machine: what the command node opens, runs,
 * watches and closes here, over the commands it already uses.
 *
 * The command node is not needed while data flows. An end that is running
 * goes on by itself; what it verified is in the journal when either machine
 * restarts.
 */

/** Another machine's end, as the machine that moves the data reaches it. */
export interface PeerEnd extends Omit<RouteTarget, "transferId">, Omit<IssuedPass, "publicKey"> {
  /** The command node's own link proved this machine already. */
  proven?: boolean;
  /** The first files a destination still needs, when that is known already. */
  pending?: PendingFile[];
}

export interface OpenEndInput {
  transferId: string;
  role: EndRole;
  /** The command node that asks; detaching it ends its transfers here. */
  controllerId: string | null;
  /** Which files, in the caller's own terms; kept to open them after a restart. */
  scope: unknown;
  /** Source: the files and folders to list. */
  paths?: string[];
  /** Source: the SHA-256 the user compared, by path. */
  expected?: Record<string, string>;
  /** Destination. */
  existing?: ExistingFiles;
}

export interface EndFile {
  file: number;
  path: string;
  size: number;
  executable: boolean;
  /** Destination: SHA-256 of the file to replace, "" when it must be absent. */
  expected?: string;
}

export interface EndResult {
  file: number;
  path: string;
  size: number;
  status: "copied" | "kept" | "left-out";
  sha256?: string;
}

export interface EndStatus {
  open: boolean;
  sealed: boolean;
  run: RunState | null;
  /** Destination only. */
  progress?: DestinationProgress;
  restarted?: number;
  /** Once a destination's own run has finished: the first files, for a receipt. */
  results?: EndResult[];
}

/** What a machine answers when it opened an end. */
export interface OpenedEnd {
  publicKey: string;
  /** Destination: its list is complete and checked. */
  sealed: boolean;
  /**
   * Which list this is: the one the source built, or the one the destination
   * was given. A file's number means something only within one list.
   */
  listing?: string;
}

export interface Omissions {
  count: number;
  named: Array<{ path: string; reason: OmittedReason }>;
}

interface EndMeta {
  controllerId: string | null;
  scope: unknown;
  paths?: string[];
  expected?: Record<string, string>;
  existing?: ExistingFiles;
  /** Source: names the list, a new one each time it is built. Destination: whose list this is. */
  listing?: string;
  listed?: boolean;
  sealed?: boolean;
  /** Destination: the workspace that has the files put in place so far. */
  place?: string;
  /** Set when the command node closed a transfer that may be continued. */
  parked?: boolean;
  /** Over for good, but its temporary files could not be reached yet. */
  abandoned?: boolean;
}

/** Files one answer names; a larger transfer is only counted. */
export const NAMED_RESULTS = 1_000;
/** How long a probe's proof stands for the run it was made for. */
const PROVEN_MS = 30_000;

interface LiveTransfer {
  keys: TransferKeys;
  source?: SourceEnd;
  destination?: DestinationEnd;
  run?: TransferRun;
  /** The machine a probe has just proven, so that the run need not ask it again. */
  proven?: { url: string; publicKey: string; until: number };
  probing?: Promise<unknown>;
}

export interface TransferEndsOptions {
  /** The data folder; the journal gets a folder of its own in it. */
  dataDir: string;
  installationId(): string;
  /** Opens a scope's files; throws when the scope is not here. */
  sourceFiles(scope: unknown): Promise<SourceFiles>;
  destinationFiles(scope: unknown): Promise<DestinationFiles>;
  fetcher?: Fetch;
  linkTiming?: Partial<LinkTiming>;
  now?: () => number;
  space?: SpaceBook;
  /** Bytes that crossed this machine's network for a transfer. */
  onBytes?: (transferId: string, bytes: number) => void;
}

const SWEEP_MS = 60 * 60_000;
/** Ends open at once; the command node starts far fewer. */
const MAX_LIVE_TRANSFERS = 200;

export class TransferEnds {
  readonly speedLimit = new SpeedLimit();
  readonly passes: Passes;
  readonly route: DataRoute;
  private journal_: TransferJournal | null = null;
  private readonly live = new Map<string, LiveTransfer>();
  /** The last opening or closing of each transfer. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly space: SpaceBook;
  private sweeper: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private disposed = false;

  constructor(private readonly options: TransferEndsOptions) {
    this.passes = new Passes(options.now);
    this.space = options.space ?? new SpaceBook();
    this.route = new DataRoute({
      installationId: options.installationId,
      end: (id) => this.served(id),
      passes: this.passes,
      speedLimit: this.speedLimit,
      onBytes: options.onBytes,
      onArrived: (id, bytes) => this.live.get(id)?.destination?.arrived(bytes),
    });
    // Nothing is read at startup. What an earlier run left is cleaned later.
    if (existsSync(path.join(options.dataDir, "node-transfers", "journal.sqlite")))
      this.sweepLater(60_000);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The journal, opened with the first transfer. */
  get journal(): TransferJournal {
    if (this.disposed) throw transient("closed", "File transfers have stopped on this machine.");
    this.journal_ ??= new TransferJournal(path.join(this.options.dataDir, "node-transfers"));
    return this.journal_;
  }

  private served(transferId: string): ServedEnd | null {
    return this.live.get(transferId) ?? null;
  }

  private transfer(transferId: string): LiveTransfer {
    const live = this.live.get(transferId);
    if (!live) throw transient("not-open", "The transfer is not open on that machine.");
    return live;
  }

  private meta(transferId: string, role: EndRole): EndMeta | null {
    return this.journal.readEnd(transferId, role) as EndMeta | null;
  }

  private saveMeta(transferId: string, role: EndRole, change: Partial<EndMeta>): void {
    const meta = { ...this.meta(transferId, role), ...change };
    this.journal.saveEnd(transferId, role, meta, this.now());
  }

  /**
   * One opening or closing of a transfer after another. Both of its ends may
   * be on this machine, and they share what is kept for it here.
   */
  private inTurn<T>(transferId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(transferId) ?? Promise.resolve();
    const turn = previous.then(run, run);
    this.turns.set(transferId, turn);
    const forget = () => {
      if (this.turns.get(transferId) === turn) this.turns.delete(transferId);
    };
    turn.then(forget, forget);
    return turn;
  }

  /** Opens an end, or opens again the one an earlier run left. */
  open(input: OpenEndInput): Promise<OpenedEnd> {
    return this.inTurn(input.transferId, () => this.openNow(input));
  }

  private async openNow(input: OpenEndInput): Promise<OpenedEnd> {
    const { transferId, role } = input;
    let live = this.live.get(transferId);
    if (!live) {
      if (this.live.size >= MAX_LIVE_TRANSFERS)
        throw transient("busy", "Too many transfers are open on that machine.");
      this.live.set(transferId, (live = { keys: new TransferKeys() }));
    }
    try {
      if (role === "source") await this.openSource(live, input);
      else await this.openDestination(live, input);
    } catch (error) {
      this.forgetUnused(transferId, live);
      throw error;
    }
    this.sweepLater(SWEEP_MS);
    const { sealed, listing } = this.meta(transferId, role) ?? {};
    return {
      publicKey: live.keys.publicKey,
      sealed: sealed === true,
      ...(listing ? { listing } : {}),
    };
  }

  private forgetUnused(transferId: string, live: LiveTransfer): void {
    if (!live.source && !live.destination && this.live.get(transferId) === live)
      this.live.delete(transferId);
  }

  private assertRunning(): void {
    if (this.stopping) throw transient("closed", "File transfers have stopped on this machine.");
  }

  private async openSource(live: LiveTransfer, input: OpenEndInput): Promise<void> {
    const { transferId, controllerId, scope, expected } = input;
    // A list that could not be finished for a passing reason is built anew.
    if (live.source && live.source.failure?.kind !== "transient") return;
    const known = this.meta(transferId, "source");
    const listed = !live.source && known?.listed === true && known.listing !== undefined;
    const files = live.source ? null : await this.options.sourceFiles(scope);
    try {
      this.assertRunning();
      const end = live.source ?? new SourceEnd(transferId, this.journal, files!);
      this.saveMeta(transferId, "source", {
        controllerId,
        scope,
        paths: input.paths,
        expected,
        listing: listed ? known.listing : randomUUID(),
        listed,
        parked: false,
      });
      end.start(input.paths ?? [], {
        listed,
        expected,
        onListed: () => this.saveMeta(transferId, "source", { listed: true }),
      });
      live.source = end;
    } catch (error) {
      await files?.close();
      throw error;
    }
  }

  private async openDestination(live: LiveTransfer, input: OpenEndInput): Promise<void> {
    if (live.destination) return;
    const { transferId, controllerId, scope, existing = "fail" } = input;
    const known = this.meta(transferId, "destination");
    const files = await this.options.destinationFiles(scope);
    try {
      this.assertRunning();
      if (!known?.sealed) this.journal.clearFiles(transferId, "destination");
      this.saveMeta(transferId, "destination", {
        controllerId,
        scope,
        existing,
        parked: false,
        abandoned: false,
      });
      const end = new DestinationEnd(transferId, this.journal, files, this.space, {
        existing,
        now: this.options.now,
        ...(known?.place ? { place: known.place } : {}),
        onPlace: (place) => this.saveMeta(transferId, "destination", { place }),
      });
      live.destination = end;
      if (known?.sealed) await end.seal();
    } catch (error) {
      const end = live.destination;
      live.destination = undefined;
      await (end ?? files).close();
      throw error;
    }
  }

  /**
   * Destination: a page of the files to receive, in the order of their
   * numbers, from the source's list `listing`. The first page of another list
   * replaces the one before: its numbers mean other files.
   */
  async addFiles(
    transferId: string,
    listing: string | undefined,
    files: readonly EndFile[],
  ): Promise<void> {
    const { destination } = this.transfer(transferId);
    if (!destination) throw transient("not-open", "The transfer is not open on that machine.");
    const known = this.meta(transferId, "destination");
    if (known?.listing !== listing) {
      if (known?.listing !== undefined || known?.sealed) await destination.forgetList();
      this.saveMeta(transferId, "destination", { listing, sealed: false });
    }
    this.journal.addFiles(
      transferId,
      "destination",
      files.map((file): NewJournalFile => ({
        file: file.file,
        path: file.path,
        size: file.size,
        executable: file.executable,
        ...(file.expected === undefined ? {} : { expected: file.expected }),
      })),
    );
  }

  /** Destination: the list is complete. Refuses what cannot work before any data. */
  async seal(transferId: string): Promise<void> {
    const { destination } = this.transfer(transferId);
    if (!destination) throw transient("not-open", "The transfer is not open on that machine.");
    await destination.seal();
    this.saveMeta(transferId, "destination", { sealed: true });
  }

  /** Destination: the first files it still needs. */
  async pending(transferId: string): Promise<PendingFile[]> {
    return (await this.transfer(transferId).destination?.pending(-1)) ?? [];
  }

  /** Source: a page of the list, waiting for it while it is being built. */
  async files(transferId: string, after: number, waitMs?: number) {
    const { source } = this.transfer(transferId);
    if (!source) throw transient("not-open", "The transfer is not open on that machine.");
    return source.page(after, PAGE_FILES, waitMs);
  }

  /** Source: what was left out; all that will be, unless a listed file goes missing. */
  omissions(transferId: string): Omissions {
    return this.journal.omitted(transferId) as Omissions;
  }

  /** Destination: what happened to each file, in pages. */
  results(transferId: string, after: number, limit = PAGE_FILES): EndResult[] {
    return this.journal.filesAfter(transferId, "destination", after, limit).map((row) => ({
      file: row.file,
      path: row.path,
      size: row.size,
      status: row.status === FILE_DONE ? "copied" : row.status === FILE_KEPT ? "kept" : "left-out",
      ...(row.sha256 ? { sha256: row.sha256 } : {}),
    }));
  }

  /** A pass to this machine's end, for the machine whose transfer key is `peerKey`. */
  issuePass(transferId: string, role: EndRole, peerKey: string): IssuedPass {
    const live = this.transfer(transferId);
    if (!live[role]) throw transient("not-open", "The transfer is not open on that machine.");
    return { ...this.passes.issue(transferId, role, peerKey), publicKey: live.keys.publicKey };
  }

  /** Tries another machine's addresses for real, all at once. */
  async probe(
    transferId: string,
    target: Omit<RouteTarget, "url" | "transferId">,
    urls: readonly string[],
  ): Promise<{ url: string } | { failure: TransferError }> {
    const live = this.transfer(transferId);
    const probing = this.tryAddresses(live, transferId, target, urls);
    live.probing = probing;
    return probing;
  }

  private async tryAddresses(
    live: LiveTransfer,
    transferId: string,
    target: Omit<RouteTarget, "url" | "transferId">,
    urls: readonly string[],
  ): Promise<{ url: string } | { failure: TransferError }> {
    if (urls.length === 0)
      return { failure: transient("no-address", "The machine has no address others can use.") };
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(ROUTE_PROBE_MS)]);
    const failures: TransferError[] = [];
    try {
      const url = await Promise.any(
        urls.slice(0, 8).map(async (each) => {
          try {
            await proveIdentity({ ...target, transferId, url: each }, signal, this.options.fetcher);
            return each;
          } catch (error) {
            failures.push(asTransferError(error));
            throw error;
          }
        }),
      );
      live.proven = { url, publicKey: target.publicKey, until: this.now() + PROVEN_MS };
      return { url };
    } catch {
      // A machine that answered as another one is worth telling about.
      const worst = failures.find(({ kind }) => kind === "identity") ?? failures[0]!;
      return { failure: worst };
    } finally {
      stop.abort();
    }
  }

  /**
   * Starts moving the data on this machine, or goes on over another route.
   * `null` stands for the end here; a relay has both ends elsewhere.
   */
  async run(
    transferId: string,
    ends: { source: PeerEnd | null; destination: PeerEnd | null },
  ): Promise<void> {
    let live = this.live.get(transferId);
    if (!live && ends.source && ends.destination)
      this.live.set(transferId, (live = { keys: new TransferKeys() }));
    if (!live) throw transient("not-open", "The transfer is not open on that machine.");
    const { keys } = live;
    const targets: RouteTarget[] = [];
    const { probing } = live;
    const link = (peer: PeerEnd, onArrived?: (bytes: number) => void) => {
      const { url, installationId, publicKey, pass, session } = peer;
      const target = { url, installationId, publicKey, transferId };
      if (!peer.proven) targets.push(target);
      return new RemoteLink({
        target,
        issued: { pass, session },
        keys,
        fetcher: this.options.fetcher,
        timing: this.options.linkTiming,
        ...(onArrived ? { onArrived } : {}),
      });
    };
    const here = <T>(end: T | undefined): T => {
      if (!end) throw transient("not-open", "The transfer is not open on that machine.");
      return end;
    };
    const source: TransferSource = ends.source
      ? new RemoteSource(link(ends.source, (bytes) => live.destination?.arrived(bytes)))
      : here(live.source);
    const destination: TransferDestination = ends.destination
      ? new RemoteDestination(
          link(ends.destination),
          ends.source === null,
          ends.destination.pending,
        )
      : here(live.destination);
    await live.run?.stop();
    if (this.live.get(transferId) !== live) throw transient("closed", "The transfer was closed.");
    let first = true;
    const justProven = ({ url, publicKey }: RouteTarget) =>
      live.proven?.url === url &&
      live.proven.publicKey === publicKey &&
      this.now() < live.proven.until;
    live.run = new TransferRun({
      source,
      destination,
      prove: async (signal) => {
        // A probe on its way to the same address answers for the first try.
        if (first) await probing;
        const known = first && targets.length > 0 && targets.every(justProven);
        first = false;
        if (known) return;
        await Promise.all(
          targets.map((target) => proveIdentity(target, signal, this.options.fetcher)),
        );
      },
      ...(ends.source || ends.destination ? { speedLimit: this.speedLimit } : {}),
      onBytes: (bytes) => {
        if (ends.source || ends.destination) this.options.onBytes?.(transferId, bytes);
      },
      now: this.options.now,
    });
  }

  /** The public key this machine uses as a relay for the transfer. */
  relayKey(transferId: string): string {
    let live = this.live.get(transferId);
    if (!live) this.live.set(transferId, (live = { keys: new TransferKeys() }));
    return live.keys.publicKey;
  }

  async stopRun(transferId: string): Promise<void> {
    const live = this.live.get(transferId);
    await live?.run?.stop();
    if (live) live.run = undefined;
  }

  /** The state now, or when the run settles within `waitMs`. */
  async status(transferId: string, role: EndRole | "relay", waitMs = 0): Promise<EndStatus> {
    const live = this.live.get(transferId);
    if (live?.run && waitMs > 0) await within(live.run.settled, waitMs);
    const { destination } = live ?? {};
    return {
      open: role === "relay" ? live !== undefined : live?.[role] !== undefined,
      sealed:
        role === "destination" &&
        live !== undefined &&
        this.meta(transferId, role)?.sealed === true,
      run: live?.run?.state() ?? null,
      ...(role === "destination" && destination
        ? { progress: destination.progress(), restarted: destination.restarted }
        : {}),
      ...(role === "destination" && live?.run?.state().state === "finished"
        ? { results: this.results(transferId, -1, NAMED_RESULTS) }
        : {}),
    };
  }

  /**
   * Ends a transfer here. `parked` keeps what arrived, so that it can be
   * continued; otherwise the temporary files go.
   */
  close(transferId: string, role: EndRole | "relay", parked: boolean): Promise<void> {
    return this.inTurn(transferId, () => this.closeNow(transferId, role, parked));
  }

  private async closeNow(
    transferId: string,
    role: EndRole | "relay",
    parked: boolean,
  ): Promise<void> {
    const live = this.live.get(transferId);
    await live?.run?.stop();
    if (role !== "relay") {
      this.passes.revoke(transferId, role);
      if (parked) {
        await live?.[role]?.close();
        if (this.meta(transferId, role)) this.saveMeta(transferId, role, { parked: true });
        if (role === "destination") this.journal.forgetRestarts(transferId);
      } else if (role === "source" || (await this.discard(transferId, live?.destination))) {
        if (role === "source") await live?.source?.close();
        this.journal.removeEnd(transferId, role);
      } else {
        // Its journal is the only trace of the temporary files: the sweep goes on trying.
        this.saveMeta(transferId, role, { abandoned: true });
        this.sweepLater(SWEEP_MS);
      }
    }
    if (!live) return;
    if (role !== "relay") live[role] = undefined;
    if (!live.source && !live.destination) this.live.delete(transferId);
  }

  /**
   * Removes temporary files, also of an end nobody opened since a restart.
   * False when some cannot be reached now, as in a stopped container; a
   * workspace that is gone took them with it.
   */
  private async discard(transferId: string, live?: DestinationEnd): Promise<boolean> {
    try {
      if (live) await live.discard();
      else {
        const meta = this.meta(transferId, "destination");
        if (!meta || this.journal.openFiles(transferId).length === 0) return true;
        const files = await this.options.destinationFiles(meta.scope);
        await new DestinationEnd(transferId, this.journal, files, this.space, {
          existing: "keep",
        }).discard();
      }
      return true;
    } catch (error) {
      return asTransferError(error).kind !== "transient";
    }
  }

  /** A command node is no longer attached: nothing it arranged goes on here. */
  async controllerDetached(controllerId: string): Promise<void> {
    if (!this.journal_) return;
    for (const { id, role, meta } of this.journal.listEnds())
      if ((meta as EndMeta).controllerId === controllerId) await this.close(id, role, true);
  }

  /** Scopes that files are arriving in now. */
  receivingScopes(): unknown[] {
    return Array.from(this.live)
      .filter(([, live]) => live.destination)
      .map(([id]) => this.meta(id, "destination")?.scope);
  }

  private sweepLater(ms: number): void {
    if (this.sweeper || this.disposed) return;
    this.sweeper = setTimeout(() => {
      this.sweeper = null;
      void this.sweep()
        .catch((error: unknown) => {
          log.warn("sweep.failed", { error: formatLogError(error, { message: false }) });
        })
        .finally(() => {
          if (this.live.size > 0 || (this.journal_?.listEnds().length ?? 0) > 0)
            this.sweepLater(SWEEP_MS);
        });
    }, ms);
    this.sweeper.unref?.();
  }

  /** Removes what nobody continued in time, with its temporary files. */
  async sweep(): Promise<number> {
    let removed = 0;
    for (const { id, role, meta, updatedAt } of this.journal.listEnds()) {
      if (this.live.get(id)?.[role]) continue;
      const keep = role === "destination" ? KEEP_UNFINISHED_MS : KEEP_UNFINISHED_MS + SWEEP_MS;
      if (!(meta as EndMeta).abandoned && this.now() - updatedAt < keep) continue;
      try {
        await this.close(id, role, false);
        if (!this.journal.readEnd(id, role)) removed += 1;
      } catch (error) {
        log.warn("sweep.failed", { error: formatLogError(error, { message: false }) });
      }
    }
    if (removed > 0) log.info("sweep.removed", { ends: removed });
    return removed;
  }

  async dispose(): Promise<void> {
    this.stopping = true;
    if (this.sweeper) clearTimeout(this.sweeper);
    this.sweeper = null;
    for (const live of Array.from(this.live.values())) {
      await live.run?.stop();
      await live.source?.close();
      await live.destination?.close();
    }
    this.live.clear();
    this.passes.clear();
    this.disposed = true;
    this.journal_?.close();
    this.journal_ = null;
  }
}
