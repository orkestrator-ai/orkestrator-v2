import { AUTOMATION_LIMITS, type AutomationEvent } from "@orkestrator/protocol/automation-events";
import type { StorageDatabase } from "../storage/index.js";
import { AUTOMATION_EVENTS_STORE } from "./layout.js";
import type { EventReading, SourceReading, SubjectMemory } from "./types.js";

/**
 * Saved events, and the last known state of everything they are about.
 *
 * A reading is compared with the remembered state and the difference is
 * published in the same `BEGIN IMMEDIATE` transaction that remembers the new
 * state. That one transaction is what makes an event happen once: reading the
 * same state again, from this process, another one or after a restart, finds
 * nothing new. It also means nothing is lost while the backend is stopped,
 * because the next reading is compared with the state from before the stop.
 */

interface SubjectRow {
  source: string;
  subject: string;
  projectId: string;
  environmentId?: string;
  state: string;
  /** Published key of every event type that was true at the last reading. */
  keys: Record<string, string>;
  memory: Record<string, string>;
  changedAt: string;
  /** Set when a reading no longer listed it; dropped after {@link GONE_KEEP_MS}. */
  goneAt?: string;
}

interface CauseRow {
  chain: string[];
  at: string;
}

/** Long enough for something to disappear and come back without repeating its events. */
const GONE_KEEP_MS = 7 * 24 * 60 * 60_000;
const MEMORY_ENTRIES = 12;
const TEXT_MAX = 300;

const eventKey = (seq: number) => String(seq).padStart(12, "0");
const subjectKey = (source: string, subject: string) => `${source}:${subject}`;

/** Too many things to follow. Said on every automation that uses the source. */
export class EventCapacityError extends Error {}

export interface AppliedReading {
  head: number;
  published: number;
}

export class EventLedger {
  /** Rows as of `revision`, so a quiet sweep parses nothing. */
  private cache: {
    revision: number | null;
    subjects: Map<string, SubjectRow>;
    events: AutomationEvent[];
  } | null = null;

  constructor(private readonly database: () => StorageDatabase) {}

  head(): number {
    const raw = this.present() ? this.rows().get("head", "meta") : undefined;
    return raw === undefined ? 0 : (JSON.parse(raw) as { seq: number }).seq;
  }

  /** Saved events after `cursor`, oldest first, and how many are already gone. */
  since(cursor: number): { events: AutomationEvent[]; missed: number } {
    const { events } = this.load();
    const oldest = events[0]?.seq ?? this.head() + 1;
    return {
      events: events.filter((event) => event.seq > cursor),
      missed: Math.max(0, oldest - 1 - cursor),
    };
  }

  /** Whether the thing `subject` names moved after `since`. */
  changedSince(subject: string, since: string): boolean {
    const row = this.load().subjects.get(subject);
    return row !== undefined && row.changedAt > since;
  }

  previous(source: string, subject: string): SubjectMemory | null {
    const row = this.load().subjects.get(subjectKey(source, subject));
    return row ? { memory: row.memory, keys: row.keys } : null;
  }

  /** `subject` as an event carries it, with its source in front. */
  memoryOf(subject: string): Readonly<Record<string, string>> {
    return this.load().subjects.get(subject)?.memory ?? {};
  }

  /** Whether readings of `source` are compared with what came before. */
  following(source: string): boolean {
    return this.present() && this.rows().get(source, "sources") !== undefined;
  }

  /**
   * Stops comparing `sources`. The next reading of each is a new starting
   * point, so what happened in between is never acted on.
   */
  unfollow(sources: readonly string[]): void {
    const followed = sources.filter((source) => this.following(source));
    if (followed.length === 0) return;
    this.database().transaction(() => {
      for (const source of followed) this.rows().delete(source, "sources");
    }, AUTOMATION_EVENTS_STORE);
  }

  /** Remembers `reading` and publishes what is new in it. */
  apply(source: string, reading: SourceReading, nowMs: number): AppliedReading {
    const at = new Date(nowMs).toISOString();
    const database = this.database();
    return database.transaction(() => {
      const rows = this.rows();
      const baseline = !this.following(source);
      const { subjects } = this.load();
      let head = this.head();
      const first = head;
      const present = new Set<string>();
      let count = subjects.size;
      const put = (key: string, row: SubjectRow) =>
        rows.put(key, JSON.stringify(row), { collection: "subjects" });
      for (const item of reading.readings) {
        const key = subjectKey(source, item.subject);
        present.add(key);
        if (item.deferred || item.unreadable !== undefined) continue;
        const row = subjects.get(key);
        const next = nextRow(source, item, row, at);
        if (!baseline) {
          for (const event of item.events) {
            if (row?.keys[event.type] === event.key) continue;
            head += 1;
            const chain = this.chainFor(item, event.causes ?? []);
            const saved: AutomationEvent = {
              seq: head,
              type: event.type,
              subject: key,
              projectId: item.projectId,
              ...(item.environmentId ? { environmentId: item.environmentId } : {}),
              facts: boundedText({ ...item.facts, ...event.facts }, 24),
              summary: event.summary.slice(0, AUTOMATION_LIMITS.summaryMaxChars),
              at,
              ...(chain.length > 0 ? { chain } : {}),
            };
            rows.put(eventKey(head), JSON.stringify(saved), { collection: "events" });
          }
        }
        if (row && JSON.stringify(row) === JSON.stringify(next)) continue;
        if (!row) {
          count += 1;
          if (count > AUTOMATION_LIMITS.maxSubjects) {
            throw new EventCapacityError(
              `More than ${AUTOMATION_LIMITS.maxSubjects} things would have to be followed`,
            );
          }
        }
        put(key, next);
      }
      if (reading.unreadable === undefined) {
        for (const [key, row] of subjects) {
          if (row.source !== source || present.has(key)) continue;
          if (!row.goneAt) put(key, { ...row, goneAt: at });
          else if (nowMs - Date.parse(row.goneAt) > GONE_KEEP_MS) rows.delete(key, "subjects");
        }
      }
      if (baseline) rows.put(source, JSON.stringify({ since: at }), { collection: "sources" });
      if (head !== first) {
        rows.put("head", JSON.stringify({ seq: head }), { collection: "meta" });
        const keep = eventKey(head - AUTOMATION_LIMITS.maxSavedEvents + 1);
        for (const entry of rows.list({ collection: "events", values: false })) {
          if (entry.key < keep) rows.delete(entry.key, "events");
        }
      }
      return { head, published: head - first };
    }, AUTOMATION_EVENTS_STORE);
  }

  /**
   * Remembers that `chain` led to whatever carries one of `causes`:
   * `request:<id>` for the turn a request starts, `run:<id>` for the workflow
   * it starts, `environment:<id>` for
   * everything in an environment an automation launched.
   */
  recordCauses(causes: readonly string[], chain: readonly string[], nowMs: number): void {
    if (causes.length === 0 || chain.length === 0) return;
    this.database().transaction(() => {
      const rows = this.rows();
      const row: CauseRow = { chain: [...chain], at: new Date(nowMs).toISOString() };
      for (const cause of causes) {
        rows.put(cause.slice(0, TEXT_MAX), JSON.stringify(row), { collection: "causes" });
      }
      const saved = rows.list({ collection: "causes" });
      const excess = saved.length - AUTOMATION_LIMITS.maxCauses;
      if (excess <= 0) return;
      // Turns are over long before environments are, so their causes go first.
      const age = (entry: (typeof saved)[number]) =>
        `${entry.key.startsWith("request:") ? "0" : "1"}${(JSON.parse(entry.value ?? "{}") as CauseRow).at}`;
      for (const entry of saved.sort((a, b) => age(a).localeCompare(age(b))).slice(0, excess)) {
        rows.delete(entry.key, "causes");
      }
    }, AUTOMATION_EVENTS_STORE);
  }

  private chainFor(reading: EventReading, causes: readonly string[]): string[] {
    const chain: string[] = [];
    const keys = [
      ...causes,
      ...(reading.environmentId ? [`environment:${reading.environmentId}`] : []),
    ];
    for (const key of keys) {
      const raw = this.rows().get(key.slice(0, TEXT_MAX), "causes");
      if (raw) chain.push(...(JSON.parse(raw) as CauseRow).chain);
    }
    return [...new Set(chain)];
  }

  private present(): boolean {
    return this.database().hasStore(AUTOMATION_EVENTS_STORE);
  }

  private rows() {
    return this.database().rows(AUTOMATION_EVENTS_STORE);
  }

  private load(): NonNullable<EventLedger["cache"]> {
    const revision = this.present() ? this.database().storeRevision(AUTOMATION_EVENTS_STORE) : null;
    if (this.cache && this.cache.revision === revision) return this.cache;
    const subjects = new Map<string, SubjectRow>();
    const events: AutomationEvent[] = [];
    if (revision !== null) {
      for (const entry of this.rows().list({ collection: "subjects" })) {
        subjects.set(entry.key, JSON.parse(entry.value!) as SubjectRow);
      }
      for (const entry of this.rows().list({ collection: "events" })) {
        events.push(JSON.parse(entry.value!) as AutomationEvent);
      }
      events.sort((left, right) => left.seq - right.seq);
    }
    this.cache = { revision, subjects, events };
    return this.cache;
  }
}

function boundedText(values: Record<string, string>, entries: number): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values)
      .slice(0, entries)
      .map(([key, value]) => [key, value.slice(0, TEXT_MAX)]),
  );
}

function nextRow(
  source: string,
  reading: EventReading,
  row: SubjectRow | undefined,
  at: string,
): SubjectRow {
  const keys = Object.fromEntries(reading.events.map((event) => [event.type, event.key]));
  const state = reading.state.slice(0, TEXT_MAX);
  const moved = !row || row.state !== state || JSON.stringify(row.keys) !== JSON.stringify(keys);
  return {
    source,
    subject: reading.subject,
    projectId: reading.projectId,
    ...(reading.environmentId ? { environmentId: reading.environmentId } : {}),
    state,
    keys,
    memory: boundedText(reading.memory ?? row?.memory ?? {}, MEMORY_ENTRIES),
    changedAt: moved ? at : row.changedAt,
  };
}
