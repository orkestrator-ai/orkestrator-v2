import type {
  AutomationChoice,
  AutomationEvent,
  AutomationEventTrigger,
  AutomationEventType,
} from "@orkestrator/protocol/automation-events";
import { AUTOMATION_LIMITS } from "@orkestrator/protocol/automation-events";
import { EventCapacityError, type EventLedger } from "./ledger.js";
import type {
  EventDetails,
  EventReading,
  EventRefresh,
  EventSource,
  EventTab,
  RefreshedSource,
  SourceReading,
} from "./types.js";

/**
 * Follows the event sources that some automation uses.
 *
 * Every source is read in a sweep once a minute and shortly after it hints
 * that something changed. The sweep is what the guarantees rest on; a hint
 * only makes it sooner. Reads run one refresh at a time, outside the
 * scheduler's tick, so a slow source never delays a timed schedule.
 */

export const EVENT_SWEEP_MS = 60_000;
const HINT_DELAY_MS = 400;
/** Busy machines hint constantly; refreshes that follow hints are at least this far apart. */
const HINT_SPACING_MS = 2_000;
/** A source that takes longer is reported as unreadable for this sweep. */
const READ_TIMEOUT_MS = 20_000;

export interface AutomationEventWarning {
  event: "events.source-failed" | "events.sweep-failed";
  source?: string;
}

export interface AutomationEventServiceOptions {
  ledger: EventLedger;
  sources: readonly EventSource[];
  isWriter: () => boolean;
  enabled: () => boolean | Promise<boolean>;
  now?: () => number;
  readTimeoutMs?: number;
  log?: (warning: AutomationEventWarning, error?: unknown) => void;
}

/** How reading one source went last, and when it last worked. */
interface SourceReads {
  triedAt: number;
  readAt: number | undefined;
  /** Things that could not be read when the source itself could. */
  unreadable: readonly EventReading[];
}

export class AutomationEventService {
  private readonly now: () => number;
  private readonly byType = new Map<string, EventSource>();
  private readonly stops: Array<() => void> = [];
  private readonly reading = new Map<string, Promise<unknown>>();
  private readonly reads = new Map<string, SourceReads>();
  private interest: () => ReadonlySet<string> = () => new Set();
  private refreshed: (refresh: EventRefresh) => void | Promise<void> = () => undefined;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private started = false;
  private refreshedAt = 0;

  constructor(private readonly options: AutomationEventServiceOptions) {
    this.now = options.now ?? Date.now;
    for (const source of options.sources) {
      for (const type of source.types) {
        if (this.byType.has(type.name)) throw new Error(`Event ${type.name} is declared twice`);
        this.byType.set(type.name, source);
      }
    }
  }

  // -------------------------------------------------------------------------
  // The catalogue

  types(): AutomationEventType[] {
    return this.options.sources.flatMap((source) => [...source.types]);
  }

  async choices(
    event: string,
    field: string,
    filter: { projectId?: string } = {},
  ): Promise<AutomationChoice[]> {
    const declared = this.byType
      .get(event)
      ?.types.find((type) => type.name === event)
      ?.fields.find((candidate) => candidate.name === field);
    if (!declared) return [];
    if (declared.choices) return declared.choices;
    return declared.lookup ? ((await this.byType.get(event)?.choices?.(field, filter)) ?? []) : [];
  }

  /**
   * `trigger` with display names for the values it filters on. An owner that
   * belongs to a project gets no names of what is in another one.
   */
  async labelled(
    trigger: AutomationEventTrigger,
    projectId?: string,
  ): Promise<AutomationEventTrigger> {
    const labels = { ...trigger.labels };
    for (const condition of [...trigger.on, ...(trigger.until ?? [])]) {
      const source = this.byType.get(condition.event);
      for (const [field, values] of Object.entries(condition.where ?? {})) {
        for (const value of values) {
          if (labels[value] !== undefined) continue;
          const label = await source
            ?.label?.(field, value, projectId ? { projectId } : {})
            .catch(() => null);
          if (label) labels[value] = label.slice(0, AUTOMATION_LIMITS.labelMaxChars);
        }
      }
    }
    return { ...trigger, labels };
  }

  async exists(
    event: string,
    field: string,
    value: string,
    projectId?: string,
  ): Promise<boolean | null> {
    const filter = projectId ? { projectId } : {};
    return (await this.byType.get(event)?.exists?.(field, value, filter)) ?? null;
  }

  async resolveTarget(event: AutomationEvent, role: string): Promise<EventTab | null> {
    const source = this.byType.get(event.type);
    if (!source?.resolveTarget) return null;
    return source.resolveTarget(event, role, this.options.ledger.memoryOf(event.subject));
  }

  async details(event: AutomationEvent, maxChars: number): Promise<EventDetails | null> {
    return (await this.byType.get(event.type)?.details?.(event, maxChars)) ?? null;
  }

  // -------------------------------------------------------------------------
  // Saved events

  head(): number {
    return this.options.ledger.head();
  }

  since(cursor: number): { events: AutomationEvent[]; missed: number } {
    return this.options.ledger.since(cursor);
  }

  changedSince(subject: string, since: string): boolean {
    return this.options.ledger.changedSince(subject, since);
  }

  recordCauses(causes: readonly string[], chain: readonly string[]): void {
    this.options.ledger.recordCauses(causes, chain, this.now());
  }

  /** The automations that led to something about `reading`, oldest first. */
  chainOf(reading: Pick<EventReading, "environmentId">, causes: readonly string[]): string[] {
    return this.options.ledger.chainOf(reading, causes);
  }

  /** When reading every source of `types` was last tried, or null when one never was. */
  sweptAt(types: readonly string[]): number | null {
    let oldest = Number.POSITIVE_INFINITY;
    for (const type of types) {
      const reads = this.reads.get(this.byType.get(type)?.id ?? "");
      if (!reads) return null;
      oldest = Math.min(oldest, reads.triedAt);
    }
    return Number.isFinite(oldest) ? oldest : null;
  }

  /** What of `type` could not be read since `sinceMs`: `all` of it, or these things. */
  unread(type: string, sinceMs: number): "all" | readonly EventReading[] {
    const reads = this.reads.get(this.byType.get(type)?.id ?? "");
    return reads?.readAt !== undefined && reads.readAt >= sinceMs ? reads.unreadable : "all";
  }

  /** Whether the thing `subject` names, with its source in front, was read since `sinceMs`. */
  readSince(subject: string, sinceMs: number): boolean {
    const at = subject.indexOf(":");
    const reads = this.reads.get(subject.slice(0, at));
    return (
      reads?.readAt !== undefined &&
      reads.readAt >= sinceMs &&
      !reads.unreadable.some((item) => item.subject === subject.slice(at + 1))
    );
  }

  // -------------------------------------------------------------------------
  // Following

  /** Connects the scheduler: which event types matter, and what to do with a refresh. */
  attach(
    interest: () => ReadonlySet<string>,
    refreshed: (refresh: EventRefresh) => void | Promise<void>,
  ): void {
    this.interest = interest;
    this.refreshed = refreshed;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const source of this.options.sources) {
      const stop = source.watch?.(() => this.hint());
      if (stop) this.stops.push(stop);
    }
    this.refresh();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.again = false;
    for (const stop of this.stops.splice(0)) stop();
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.sweepTimer = null;
    this.hintTimer = null;
    await this.running;
  }

  /** Something may have changed: refresh shortly, together with what follows it. */
  hint(): void {
    if (!this.started || this.hintTimer) return;
    const since = Date.now() - this.refreshedAt;
    this.hintTimer = setTimeout(
      () => {
        this.hintTimer = null;
        this.refresh();
      },
      Math.max(HINT_DELAY_MS, Math.min(HINT_SPACING_MS, HINT_SPACING_MS - since)),
    );
    (this.hintTimer as { unref?: () => void }).unref?.();
  }

  /** Refreshes now, or once more after the refresh already running. */
  refresh(): void {
    if (!this.started) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    this.refreshedAt = Date.now();
    this.running = this.sweep()
      .catch((error: unknown) => this.options.log?.({ event: "events.sweep-failed" }, error))
      .finally(() => {
        this.running = null;
        if (!this.started) return;
        if (this.again) {
          this.again = false;
          this.refresh();
          return;
        }
        this.sweepTimer = setTimeout(() => this.refresh(), EVENT_SWEEP_MS);
        (this.sweepTimer as { unref?: () => void }).unref?.();
      });
  }

  /** Resolves when no refresh is running. Tests only. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** One pass over the sources in use. Exposed for tests. */
  async sweep(): Promise<void> {
    if (!this.options.isWriter()) return;
    if (!(await this.options.enabled())) {
      // Nothing that happens while the feature is off is ever acted on.
      this.options.ledger.unfollow(
        this.options.sources.map((source) => source.id),
        this.now(),
      );
      return;
    }
    const interest = this.interest();
    const wanted = this.options.sources.filter((source) =>
      source.types.some((type) => interest.has(type.name)),
    );
    this.options.ledger.unfollow(
      this.options.sources.filter((source) => !wanted.includes(source)).map((source) => source.id),
      this.now(),
    );
    const sources = await Promise.all(wanted.map((source) => this.refreshSource(source)));
    // Read after every source has been applied, so it covers all of them.
    if (sources.length > 0) await this.refreshed({ head: this.head(), sources });
  }

  private async refreshSource(source: EventSource): Promise<RefreshedSource> {
    const startedAt = this.now();
    let reading: SourceReading;
    let baseline = false;
    try {
      reading = await this.read(source);
      if (reading.unreadable === undefined) {
        baseline = !this.options.ledger.following(source.id);
        this.options.ledger.apply(source.id, reading, this.now());
      }
    } catch (error) {
      this.options.log?.({ event: "events.source-failed", source: source.id }, error);
      baseline = false;
      reading = {
        readings: [],
        unreadable:
          error instanceof EventCapacityError || error instanceof SourceTimeoutError
            ? error.message
            : "It could not be read on this machine",
      };
    }
    const failed = reading.unreadable !== undefined;
    const before = this.reads.get(source.id);
    this.reads.set(source.id, {
      triedAt: startedAt,
      readAt: failed ? before?.readAt : startedAt,
      unreadable: failed
        ? (before?.unreadable ?? [])
        : reading.readings.filter((item) => item.unreadable !== undefined),
    });
    return { source, reading, baseline };
  }

  private async read(source: EventSource): Promise<SourceReading> {
    // A read that outlived its time limit is still running; never stack another.
    if (this.reading.has(source.id)) throw new SourceTimeoutError("It is taking too long to read");
    const work = source
      .read({ previous: (subject) => this.options.ledger.previous(source.id, subject) })
      .finally(() => this.reading.delete(source.id));
    this.reading.set(source.id, work);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new SourceTimeoutError("It is taking too long to read")),
        this.options.readTimeoutMs ?? READ_TIMEOUT_MS,
      );
    });
    // A read that fails after the limit has nobody left to report to.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }
}

class SourceTimeoutError extends Error {}
