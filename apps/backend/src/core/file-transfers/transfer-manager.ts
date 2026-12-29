import { randomUUID } from "node:crypto";

import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  nodeTransferActive,
  type NodeTransferRoute,
  type NodeTransferStatus,
  type NodeTransferView,
} from "@orkestrator/protocol/node-transfers";

import type { DestinationProgress, ExistingFiles } from "./destination-end.js";
import type { EndsApi, FinishedEnd } from "./ends-api.js";
import type { PendingFile } from "./ends.js";
import { asTransferError, fatal, transient, TransferError } from "./errors.js";
import type { EndRole } from "./journal.js";
import { DIRECT_PATIENCE_MS, NO_PROGRESS_LIMIT_MS } from "./limits.js";
import {
  TransferRoutes,
  type ChosenRoute,
  type PreparedRun,
  type TransferMachines,
} from "./routes.js";
import { sleep } from "./sleep.js";
import { TransferSlots } from "./transfer-slots.js";
import type { EndFile, EndResult, EndStatus, Omissions, TransferEnds } from "./transfer-ends.js";

const log = createLogger("file-transfers");

/**
 * The command node's side of every transfer: it opens both ends, chooses the
 * route, follows the progress and keeps the record. File data passes through
 * here only when no direct route works, and then only through memory.
 *
 * Each transfer is one loop (`drive`). Whatever interrupts it, a lost
 * machine, a restart of any of the three, a route that stops working, the
 * loop starts again from what the ends' journals hold.
 */

const HISTORY = 200;
/** Files a finished transfer names one by one; a larger one is only counted. */
export const MAX_NAMED_RESULTS = 1_000;
const FIRST_PAUSE_MS = 500;
const LONGEST_PAUSE_MS = 30_000;
const FOLLOW_MS = 1_000;
/** While a relay works, the direct route is tried again after this, then twice as long. */
const RETRY_DIRECT_MS = 60_000;
const RETRY_DIRECT_MAX_MS = 10 * 60_000;
const SPEED_WINDOW_MS = 10_000;

export interface TransferPlace {
  nodeId: string;
  scope: Record<string, unknown>;
}

export interface StartTransfer {
  from: TransferPlace;
  to: TransferPlace;
  /** Files and folders, relative to the source scope. */
  paths: string[];
  toDirectory?: string;
  existing: ExistingFiles;
  expectedSourceSha256?: Readonly<Record<string, string>>;
  /** Replace only while the destination has this SHA-256, or nothing (`null`). */
  expectedDestinationSha256?: Readonly<Record<string, string | null>>;
  actor: string;
  /** Kept out of the list people see: a part of something with its own display. */
  hidden?: boolean;
  /** Who is told when it ends; the engine only stores it. */
  notify?: Record<string, unknown>;
  /**
   * Someone waits for the answer: it fails after this long without progress
   * instead of a day, and nothing is kept to continue from.
   */
  patienceMs?: number;
}

export interface TransferRecord extends StartTransfer {
  transferId: string;
  status: NodeTransferStatus;
  createdAt: number;
  finishedAt?: number;
  /** The list is at the destination, checked and with room for it. */
  sealed: boolean;
  route?: NodeTransferRoute;
  /** The node that moves the data of the present run. */
  active?: { nodeId: string; role: EndRole | "relay" };
  progress?: DestinationProgress;
  restarted: number;
  omissions: Omissions;
  results?: EndResult[];
  failure?: { code: string; message: string };
  waitingFor?: string;
  /** Ends that could not be told yet that the transfer is over. */
  toClose?: Array<{ nodeId: string; role: EndRole; parked: boolean }>;
  notified?: boolean;
  /** Set when an ended transfer still has its verified blocks. */
  parkedAt?: number;
}

interface Driven {
  record: TransferRecord;
  stop: AbortController;
  done: Promise<void>;
  /** Settles a wait early: a machine is back. */
  wake: (() => void) | null;
  samples: Array<{ at: number; bytes: number }>;
  /** The most bytes seen at the destination. */
  furthest: number;
  /** Signs of work counted by the present run and the destination. */
  work: number;
  /** When either last grew. */
  progressAt: number;
}

export interface TransferManagerOptions {
  machines: TransferMachines;
  /** This machine's own ends. */
  ends: TransferEnds;
  store: {
    save(id: string, createdAt: number, record: object): void;
    load(): unknown[];
    remove(id: string): void;
  };
  /** Something people see changed. */
  changed(): void;
  /** A transfer ended, once; also after a restart that hid the end. */
  finished?(record: TransferRecord): Promise<void>;
  now?: () => number;
}

export class TransferManager {
  private readonly driven = new Map<string, Driven>();
  private records: Map<string, TransferRecord> | null = null;
  private readonly routes: TransferRoutes;
  private readonly slots = new TransferSlots();
  private readonly unsubscribe: () => void;
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly closing = new Set<Promise<void>>();
  private disposed = false;

  constructor(private readonly options: TransferManagerOptions) {
    this.routes = new TransferRoutes(options.machines, options.ends, () => this.now());
    this.unsubscribe = options.machines.onConnected((nodeId) => this.connected(nodeId));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The records, read with the first question about them. */
  private all(): Map<string, TransferRecord> {
    if (this.records) return this.records;
    this.records = new Map();
    for (const value of this.options.store.load()) {
      const record = value as TransferRecord;
      if (typeof record?.transferId === "string") this.records.set(record.transferId, record);
    }
    return this.records;
  }

  /** Goes on with what an earlier run of this program left. */
  resume(): void {
    if (this.disposed) return;
    for (const record of this.all().values()) {
      if (nodeTransferActive(record)) {
        if (record.patienceMs) {
          void this.end(
            record,
            "failed",
            fatal("interrupted", "Orkestrator restarted during the transfer."),
          ).catch(() => undefined);
          continue;
        }
        // Whatever showed it is gone with the earlier run.
        delete record.hidden;
        this.begin(record);
      } else {
        if (record.toClose) this.closeRemaining(record);
        this.tell(record);
      }
    }
  }

  start(input: StartTransfer): TransferRecord {
    if (this.disposed) throw transient("closed", "File transfers have stopped.");
    if (input.paths.length === 0) throw fatal("no-files", "Name at least one file to transfer.");
    const record: TransferRecord = {
      ...input,
      transferId: randomUUID(),
      status: "preparing",
      createdAt: this.now(),
      sealed: false,
      restarted: 0,
      omissions: { count: 0, named: [] },
    };
    this.all().set(record.transferId, record);
    this.save(record);
    this.trim();
    this.begin(record);
    return structuredClone(record);
  }

  /** Continues a failed or cancelled transfer from what has arrived. */
  async retry(transferId: string): Promise<TransferRecord> {
    const record = this.record(transferId);
    if (nodeTransferActive(record)) return structuredClone(record);
    if (record.status === "completed") throw fatal("completed", "The transfer is complete.");
    await this.driven.get(transferId)?.done;
    await this.settleClosing(record);
    record.status = "preparing";
    for (const key of [
      "failure",
      "finishedAt",
      "waitingFor",
      "notified",
      "route",
      "parkedAt",
    ] as const)
      delete record[key];
    this.save(record);
    this.begin(record);
    return structuredClone(record);
  }

  async cancel(transferId: string): Promise<TransferRecord> {
    const record = this.record(transferId);
    const driven = this.driven.get(transferId);
    if (driven && nodeTransferActive(record)) {
      record.status = "cancelled";
      record.finishedAt = this.now();
      driven.stop.abort();
      await driven.done;
    }
    return structuredClone(record);
  }

  private record(transferId: string): TransferRecord {
    const record = this.all().get(transferId);
    if (!record) throw fatal("unknown-transfer", "That transfer is not known.");
    return record;
  }

  get(transferId: string): TransferRecord {
    return structuredClone(this.record(transferId));
  }

  /**
   * Has `notify` told when the transfer ends, for a caller that stops waiting.
   * One that has ended is returned, and told about only once it is continued.
   */
  async notifyLater(transferId: string, notify: Record<string, unknown>): Promise<TransferRecord> {
    const record = this.record(transferId);
    if (!nodeTransferActive(record)) {
      await this.wait(transferId);
      record.notified = true;
    }
    record.notify = notify;
    this.save(record);
    return structuredClone(record);
  }

  /** The record once the transfer ended, or as it is after `ms`. */
  async wait(transferId: string, ms?: number): Promise<TransferRecord> {
    const record = this.record(transferId);
    if (nodeTransferActive(record) || this.driven.has(transferId))
      await new Promise<void>((resolve) => {
        const waiting = this.waiters.get(transferId) ?? new Set();
        this.waiters.set(transferId, waiting);
        const timer = ms === undefined ? undefined : setTimeout(() => done(), ms);
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve();
        };
        waiting.add(done);
      });
    return structuredClone(record);
  }

  list(): NodeTransferView[] {
    return Array.from(this.all().values())
      .filter((record) => !record.hidden)
      .toSorted((a, b) => b.createdAt - a.createdAt)
      .map((record) => this.view(record));
  }

  view(record: TransferRecord): NodeTransferView {
    const { progress, from, to } = record;
    const active = nodeTransferActive(record);
    const end = ({ nodeId, scope }: TransferPlace) => ({
      nodeId,
      nodeName: this.options.machines.name(nodeId),
      ...(typeof scope.environmentId === "string" ? { environmentId: scope.environmentId } : {}),
      ...(typeof scope.projectId === "string" ? { projectId: scope.projectId } : {}),
    });
    const bytes = progress && progress.bytes - progress.bytesKept - progress.bytesGone;
    const bytesDone = progress ? progress.bytesDone + progress.bytesOpen : 0;
    const speed = active && record.status === "running" ? this.speed(record.transferId) : 0;
    const message = record.failure?.message ?? (active ? record.waitingFor : undefined);
    return {
      transferId: record.transferId,
      status: record.status,
      from: end(from),
      to: end(to),
      paths: record.paths.slice(0, 20),
      pathCount: record.paths.length,
      ...(record.toDirectory ? { toDirectory: record.toDirectory } : {}),
      actor: record.actor,
      createdAt: new Date(record.createdAt).toISOString(),
      ...(record.finishedAt ? { finishedAt: new Date(record.finishedAt).toISOString() } : {}),
      ...(progress && record.sealed
        ? { files: progress.files - progress.filesKept - progress.filesGone, bytes }
        : {}),
      filesDone: progress?.filesDone ?? 0,
      bytesDone,
      filesKept: progress?.filesKept ?? 0,
      ...(speed > 0 ? { bytesPerSecond: Math.round(speed) } : {}),
      ...(speed > 0 && bytes !== undefined
        ? { secondsLeft: Math.ceil(Math.max(0, bytes - bytesDone) / speed) }
        : {}),
      ...(record.route ? { route: record.route } : {}),
      ...(message ? { message } : {}),
      ...(record.failure ? { failureCode: record.failure.code } : {}),
      leftOut: record.omissions.count,
      ...(record.omissions.named.length > 0 ? { leftOutPaths: record.omissions.named } : {}),
      ...(record.restarted > 0 ? { restartedFiles: record.restarted } : {}),
      ...((record.status === "failed" || record.status === "cancelled") && !record.patienceMs
        ? { canRetry: true }
        : {}),
    };
  }

  private speed(transferId: string): number {
    const samples = this.driven.get(transferId)?.samples ?? [];
    const [first, last] = [samples[0], samples.at(-1)];
    if (!first || !last || last.at - first.at < 500) return 0;
    return ((last.bytes - first.bytes) * 1000) / (last.at - first.at);
  }

  private save(record: TransferRecord): void {
    this.options.store.save(record.transferId, record.createdAt, record);
    if (!record.hidden) this.options.changed();
  }

  /**
   * Keeps the history short. What nobody sees goes first, then what is over
   * for good, and last what could still be continued.
   */
  private trim(): void {
    const all = this.all();
    const ended = Array.from(all.values()).filter(
      (record) => !nodeTransferActive(record) && !record.toClose,
    );
    const rank = ({ hidden, parkedAt }: TransferRecord) => (hidden ? 0 : parkedAt ? 2 : 1);
    for (const { transferId } of ended.toSorted((a, b) => rank(a) - rank(b))) {
      if (all.size <= HISTORY) return;
      all.delete(transferId);
      this.options.store.remove(transferId);
    }
  }

  private connected(nodeId: string): void {
    this.routes.forget(nodeId);
    for (const driven of this.driven.values()) driven.wake?.();
    if (!this.records) return;
    for (const record of this.records.values())
      if (!nodeTransferActive(record) && record.toClose?.some((end) => end.nodeId === nodeId))
        this.closeRemaining(record);
  }

  /*
   * One transfer
   */

  private begin(record: TransferRecord): void {
    if (this.driven.has(record.transferId)) return;
    const driven: Driven = {
      record,
      stop: new AbortController(),
      done: Promise.resolve(),
      wake: null,
      samples: [],
      furthest: -1,
      work: 0,
      progressAt: this.now(),
    };
    this.driven.set(record.transferId, driven);
    driven.done = this.drive(driven)
      .catch((error: unknown) => {
        log.error("transfer.loop-failed", { error: formatLogError(error, { message: false }) });
      })
      .finally(() => {
        this.driven.delete(record.transferId);
        if (nodeTransferActive(record)) return;
        for (const done of Array.from(this.waiters.get(record.transferId) ?? [])) done();
        this.waiters.delete(record.transferId);
      });
  }

  private async drive(driven: Driven): Promise<void> {
    const { record, stop } = driven;
    const { signal } = stop;
    let pause = FIRST_PAUSE_MS;
    for (;;) {
      try {
        await this.attempt(driven);
        await this.end(record, "completed");
        return;
      } catch (error) {
        if (this.disposed) return;
        if (signal.aborted) {
          await this.end(record, "cancelled");
          return;
        }
        const failure = asTransferError(error);
        if (this.progressed(driven)) pause = FIRST_PAUSE_MS;
        // Nothing here starts an environment, so a transfer that has not begun
        // says so instead of waiting for one.
        const stopped = failure.code === "environment-stopped" && !record.sealed;
        if (failure.kind === "fatal" || stopped) {
          await this.end(record, "failed", failure);
          return;
        }
        if (this.outOfPatience(driven)) {
          await this.end(
            record,
            "failed",
            record.patienceMs
              ? failure
              : fatal("no-progress", `Nothing has arrived for 24 hours. ${failure.message}`),
          );
          return;
        }
        this.waiting(record, failure.message);
        await this.rest(driven, pause * (0.75 + Math.random() / 2));
        pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
      }
    }
  }

  /** Notes how far the destination is; whether that is further than before. */
  private progressed(driven: Driven): boolean {
    const { progress } = driven.record;
    const reached = progress ? progress.bytesDone + progress.bytesOpen : 0;
    if (reached <= driven.furthest) return false;
    driven.furthest = reached;
    driven.progressAt = this.now();
    return true;
  }

  private outOfPatience({ record, progressAt }: Driven): boolean {
    return this.now() - progressAt > (record.patienceMs ?? NO_PROGRESS_LIMIT_MS);
  }

  private waiting(record: TransferRecord, message: string): void {
    if (record.status === "waiting" && record.waitingFor === message) return;
    record.status = "waiting";
    record.waitingFor = message;
    this.save(record);
  }

  /** A pause that a machine coming back ends early. */
  private async rest(driven: Driven, ms: number): Promise<void> {
    const woken = new AbortController();
    driven.wake = () => woken.abort();
    const either = AbortSignal.any([driven.stop.signal, woken.signal]);
    await sleep(ms, either).catch(() => undefined);
    driven.wake = null;
  }

  private api(nodeId: string): EndsApi {
    const { machines } = this.options;
    const state = machines.state(nodeId);
    if (state === "unknown")
      throw fatal(
        "machine-removed",
        `${machines.name(nodeId)} is no longer connected to this one.`,
      );
    if (state === "older")
      throw fatal(
        "older-machine",
        `Update Orkestrator on ${machines.name(nodeId)} to transfer files of this size.`,
      );
    if (state === "offline")
      throw transient("offline", `Waiting for ${machines.name(nodeId)} to be reachable.`);
    return machines.ends(nodeId);
  }

  private async attempt(driven: Driven): Promise<void> {
    const { record } = driven;
    const { signal } = driven.stop;
    const { transferId, from, to } = record;
    const source = this.api(from.nodeId);
    const destination = this.api(to.nodeId);
    const controllerId = this.options.machines.selfId;
    const [openSource, openDestination] = await all([
      source.open(
        {
          transferId,
          role: "source",
          controllerId,
          scope: from.scope,
          paths: record.paths,
          ...(record.expectedSourceSha256 ? { expected: record.expectedSourceSha256 } : {}),
        },
        !record.sealed,
      ),
      destination.open(
        {
          transferId,
          role: "destination",
          controllerId,
          scope: to.scope,
          existing: record.existing,
        },
        false,
      ),
    ]);
    signal.throwIfAborted();
    const keys = { source: openSource.publicKey, destination: openDestination.publicKey };
    const { listing } = openSource;
    // A file's number means nothing outside the list the source has now.
    const listed = openDestination.sealed && openDestination.listing === listing;

    let slot: (() => void) | null = null;
    // The route is looked for while the list is on its way.
    let early: Promise<PreparedRun> | null = null;
    try {
      const adopted = listed ? await this.adopt(driven) : null;
      if (!listed) {
        record.sealed = false;
        early = quiet(this.routes.prepare(record, keys, signal));
        const pending = await this.copyList(driven, source, destination, openSource);
        early = quiet(early.then((prepared) => this.routes.withPending(prepared, pending)));
        driven.progressAt = this.now();
      } else if (!record.progress) {
        record.progress = (await destination.status(transferId, "destination", 0)).progress;
      }
      record.sealed = true;
      this.save(record);
      const { bytes = 0, bytesDone = 0 } = record.progress ?? {};
      slot = this.slots.tryAcquire([from.nodeId, to.nodeId], bytes - bytesDone);
      if (!slot) {
        this.waiting(record, "Waiting for other transfers of these machines to finish.");
        slot = await this.slots.acquire([from.nodeId, to.nodeId], bytes - bytesDone, signal);
        // Its turn came now; the time in the queue says nothing about the route.
        driven.progressAt = this.now();
        early = null;
      }
      await this.move(driven, keys, adopted, early);
    } finally {
      slot?.();
    }
  }

  /** Whether a run an earlier life of this program started is still going. */
  private async adopt({ record }: Driven): Promise<ChosenRoute | null> {
    const { active, route } = record;
    if (!active || !route || active.role === "relay") return null;
    // A run here goes on asking at the address its link had: after an SSH
    // tunnel came back on another port nobody answers there.
    if (active.nodeId === this.options.machines.selfId && this.routes.linkChanged(record))
      return null;
    const { run } = await this.api(active.nodeId).status(record.transferId, active.role, 0);
    if (run?.state !== "running" && run?.state !== "waiting" && run?.state !== "finished")
      return null;
    return { route, active };
  }

  /** Hands the source's list to the destination, page by page, and has it checked. */
  private async copyList(
    driven: Driven,
    source: EndsApi,
    destination: EndsApi,
    { listing, page: first }: Awaited<ReturnType<EndsApi["open"]>>,
  ): Promise<PendingFile[]> {
    const { record, stop } = driven;
    const { transferId, toDirectory, expectedDestinationSha256: expected } = record;
    const prefix = toDirectory ? `${toDirectory.replace(/\/+$/, "")}/` : "";
    let page = first ?? (await source.page(transferId, -1));
    let after = -1;
    for (;;) {
      stop.signal.throwIfAborted();
      const files = page.files.map((file): EndFile => ({
        ...file,
        path: `${prefix}${file.path}`,
        ...(expected && Object.hasOwn(expected, file.path)
          ? { expected: expected[file.path] ?? "" }
          : {}),
      }));
      // A slow listing answers with a page that is empty and not the last.
      after = page.files.at(-1)?.file ?? after;
      const { done } = page;
      const next = done ? null : quiet(source.page(transferId, after));
      const { progress, pending } =
        files.length > 0 || done ? await destination.add(transferId, listing, files, done) : {};
      if (progress) record.progress = progress;
      if (page.omissions) record.omissions = page.omissions;
      if (!next) return pending ?? [];
      page = await next;
    }
  }

  /** Chooses a route and follows the run, changing the route when it has to. */
  private async move(
    driven: Driven,
    keys: { source: string; destination: string },
    adopted: ChosenRoute | null,
    early: Promise<PreparedRun> | null,
  ): Promise<void> {
    const { record, stop } = driven;
    const { transferId, from, to } = record;
    let chosen = adopted;
    let retryDirect = RETRY_DIRECT_MS;
    let retryAt = this.now() + retryDirect;
    let status: EndStatus | null = null;
    for (;;) {
      stop.signal.throwIfAborted();
      if (!chosen) {
        const prepared = await (early ?? this.routes.prepare(record, keys, stop.signal));
        early = null;
        ({ chosen } = prepared);
        record.route = chosen.route;
        record.active = chosen.active;
        status = await this.routes.run(record, prepared, FOLLOW_MS / 2);
        retryAt = this.now() + retryDirect;
      }
      status ??= await this.api(chosen.active.nodeId).status(
        transferId,
        chosen.active.role,
        FOLLOW_MS,
      );
      const { run }: EndStatus = status;
      if (!status.open || !run)
        throw transient("restarted", "A machine restarted; the transfer goes on.");
      await this.follow(driven, status);
      status = null;
      if (run.state === "finished") return;
      const failure = run.failure
        ? new TransferError(
            run.failure.kind as TransferError["kind"],
            run.failure.code,
            run.failure.message,
          )
        : transient("waiting", "The connection between the machines was lost.");
      if (run.state === "failed") throw failure;
      if (this.outOfPatience(driven)) throw failure;
      const direct = chosen.route.kind === "direct" && this.routes.isLeafPair(from, to);
      // A machine that restarted forgot the pass: both ends are opened again.
      if (run.state === "needs-pass") throw failure;
      if (run.state === "refused") {
        if (!direct) throw failure;
        log.warn("route.refused", { code: failure.code });
        this.routes.broken(from, to, failure);
        chosen = null;
      } else if (run.state === "waiting" && direct && run.waitingMs > DIRECT_PATIENCE_MS) {
        this.routes.broken(from, to, failure);
        log.info("route.changed", { to: "relay" });
        chosen = null;
      } else if (run.state === "waiting") {
        this.waiting(record, failure.message);
        if (
          chosen.active.nodeId === this.options.machines.selfId &&
          this.routes.linkChanged(record)
        )
          throw failure;
      } else if (chosen.route.kind === "relay" && this.now() >= retryAt) {
        retryDirect = Math.min(retryDirect * 2, RETRY_DIRECT_MAX_MS);
        retryAt = this.now() + retryDirect;
        if (await this.routes.directAgain(record, keys, stop.signal)) {
          log.info("route.changed", { to: "direct" });
          await this.routes.stopRelay(transferId);
          chosen = null;
        }
      }
    }
  }

  private async follow(driven: Driven, status: EndStatus): Promise<void> {
    const { record, samples } = driven;
    const { transferId, to, active } = record;
    let { progress, restarted } = status;
    // Closing the destination answers with the same.
    if (!progress && active?.nodeId !== undefined && status.run?.state !== "finished") {
      const at = await this.api(to.nodeId).status(transferId, "destination", 0);
      ({ progress, restarted } = at);
    }
    if (progress) record.progress = progress;
    if (status.results) record.results = status.results;
    record.restarted = Math.max(record.restarted, restarted ?? 0);
    const now = this.now();
    samples.push({
      at: now,
      bytes: (progress?.bytesDone ?? 0) + (progress?.bytesOpen ?? 0),
    });
    while (samples.length > 2 && now - samples[0]!.at > SPEED_WINDOW_MS) samples.shift();
    this.progressed(driven);
    // The end of a large file is checked without another byte arriving. That
    // it runs says nothing: its request may never be answered.
    const work = (status.run?.work ?? 0) + (progress?.work ?? 0);
    if (work > driven.work) driven.progressAt = now;
    driven.work = work;
    if (status.run?.state === "running" && record.status !== "running") {
      record.status = "running";
      delete record.waitingFor;
    }
    this.save(record);
  }

  /*
   * The end
   */

  private async end(
    record: TransferRecord,
    status: "completed" | "failed" | "cancelled",
    failure?: TransferError,
  ): Promise<void> {
    const parked = status !== "completed" && !record.patienceMs;
    await this.routes.stopRelay(record.transferId);
    record.toClose = [
      { nodeId: record.from.nodeId, role: "source", parked },
      { nodeId: record.to.nodeId, role: "destination", parked },
    ];
    record.status = status;
    record.finishedAt = this.now();
    delete record.active;
    delete record.waitingFor;
    if (parked) record.parkedAt = this.now();
    if (failure) record.failure = { code: failure.code, message: failure.message };
    if (this.disposed) return;
    // Recorded first: once the ends forget the transfer, only this says how it ended.
    this.save(record);
    // With everything known already, the ends are told while the caller goes on.
    if (status === "completed" && this.accounted(record)) this.closeRemaining(record);
    else await this.closeEnds(record);
    if (this.disposed) return;
    this.save(record);
    log.info("transfer.finished", {
      status,
      route: record.route?.kind ?? "none",
      ...(failure ? { code: failure.code } : {}),
    });
    this.tell(record);
  }

  /** Whether the receipt is complete before the ends have answered. */
  private accounted({ results, progress }: TransferRecord): boolean {
    return (
      results !== undefined &&
      progress !== undefined &&
      results.every(({ status }) => status !== "left-out") &&
      results.length >= progress.files
    );
  }

  /** Tells both ends; one that cannot be reached is told when it is back. */
  private async closeEnds(record: TransferRecord): Promise<void> {
    const ends = record.toClose ?? [];
    const left = await Promise.all(
      ends.map(async (end) => {
        let answer: FinishedEnd;
        try {
          answer = await this.api(end.nodeId).close(record.transferId, end.role, end.parked);
        } catch (error) {
          // A machine that is gone for good has nothing left to be told.
          return asTransferError(error).kind === "fatal" ? null : end;
        }
        if (answer.omissions) record.omissions = answer.omissions;
        if (answer.progress) record.progress = answer.progress;
        if (answer.results && !end.parked) record.results = answer.results;
        return null;
      }),
    );
    record.toClose = left.filter((end) => end !== null);
    if (record.toClose.length === 0) delete record.toClose;
  }

  private closeRemaining(record: TransferRecord): void {
    const closing = this.closeEnds(record).then(() => {
      if (!this.disposed) this.save(record);
    });
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }

  /** Before a retry: a close still on its way would end the new run. */
  private async settleClosing(record: TransferRecord): Promise<void> {
    await Promise.all(this.closing);
    delete record.toClose;
  }

  private tell(record: TransferRecord): void {
    if (record.notified || !record.notify || !this.options.finished) return;
    const telling = this.options
      .finished(structuredClone(record))
      .then(() => {
        record.notified = true;
        if (!this.disposed) this.save(record);
      })
      .catch((error: unknown) => {
        log.warn("transfer.notify-failed", { error: formatLogError(error, { message: false }) });
      });
    this.closing.add(telling);
    void telling.finally(() => this.closing.delete(telling));
  }

  /** Stops following; the ends go on by themselves and are found again by `resume`. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubscribe();
    const running = Array.from(this.driven.values());
    for (const driven of running) driven.stop.abort();
    await Promise.all(running.map((driven) => driven.done));
    await Promise.allSettled(this.closing);
  }
}

/** Both, or the first failure, without leaving the other's rejection unhandled. */
async function all<A, B>(work: [Promise<A>, Promise<B>]): Promise<[A, B]> {
  const settled = await Promise.allSettled(work);
  for (const each of settled) if (each.status === "rejected") throw each.reason;
  return settled.map((each) => (each as PromiseFulfilledResult<unknown>).value) as [A, B];
}

function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}
