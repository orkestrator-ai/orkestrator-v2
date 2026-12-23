import type {
  AutomationChoice,
  AutomationEvent,
  AutomationEventType,
} from "@orkestrator/protocol/automation-events";

/**
 * What an event source promises the engine.
 *
 * A source owns every fact about its events: their catalogue entries, how
 * their state is read, who can be told and which text is someone else's. The
 * engine compares each reading with the last one and publishes what changed,
 * so a source never publishes, counts or remembers deliveries itself. How to
 * add one is in `docs/architecture/automations.md`.
 */

/** One event type that is true of a subject right now, or was last reported of it. */
export interface ReadingEvent {
  type: string;
  /**
   * Which occurrence this is. The event is published when the key differs
   * from the last reading's, so it must be stable while nothing new happened
   * and differ when the same thing happens again.
   */
  key: string;
  /** Values of the type's own fields, added to the reading's. */
  facts?: Record<string, string>;
  /** One line without outside text. */
  summary: string;
  /** Request keys (`request:<id>`) of whatever started this, if known. */
  causes?: string[];
  /**
   * The earliest it can have happened, when that is recorded. A deadline
   * passed before then fires first. Never the time it was noticed.
   */
  occurredAt?: string;
  /**
   * This was reported before and is not known to be true now, or somebody is
   * already dealing with it. Its key is remembered so the same occurrence is
   * not published again, but it does not count as being so.
   */
  kept?: true;
}

export interface EventReading {
  /** Stable identity within the source. */
  subject: string;
  projectId: string;
  environmentId?: string;
  /** Facts known whatever the state: which session, which project. */
  facts: Record<string, string>;
  /** Changes whenever anything about the subject moves, event or not. */
  state: string;
  /** Every declared event that is true now, and those only `kept`. */
  events: ReadingEvent[];
  /** Small content-free notes the source wants back at the next reading. */
  memory?: Record<string, string>;
  /**
   * The state cannot be settled yet, or somebody else is already dealing with
   * it. Everything remembered stays, so the event is published later if it is
   * still true then.
   */
  deferred?: true;
  /** Why this one subject could not be read, without outside text. */
  unreadable?: string;
}

export interface SourceReading {
  readings: EventReading[];
  /** Why nothing could be read, without outside text. */
  unreadable?: string;
}

export interface SubjectMemory {
  memory: Readonly<Record<string, string>>;
  /** The last keys published, by event type. */
  keys: Readonly<Record<string, string>>;
}

export interface ReadContext {
  previous(subject: string): SubjectMemory | null;
}

export interface EventTab {
  environmentId: string;
  tabId: string;
}

/** Text someone else wrote, fetched only to be delivered and never saved. */
export interface EventDetails {
  /** What the text is, in our words ("Failed checks"). */
  title: string;
  text: string;
}

export interface EventSource {
  readonly id: string;
  readonly types: readonly AutomationEventType[];
  /** Every subject and what is true of it now. */
  read(context: ReadContext): Promise<SourceReading>;
  /** Calls back when something may have changed. A hint: sweeps find the rest. */
  watch?(changed: () => void): () => void;
  /** Current values of a field declared `lookup`. */
  choices?(field: string, filter: { projectId?: string }): Promise<AutomationChoice[]>;
  /**
   * A short display name for a stored value, without outside text. With a
   * project, something of another project gets the answer something absent gets.
   */
  label?(field: string, value: string, filter?: { projectId?: string }): Promise<string | null>;
  /** Whether what an identifying value names still exists; null when unknown. Scoped like `label`. */
  exists?(field: string, value: string, filter?: { projectId?: string }): Promise<boolean | null>;
  /** The open tab in a declared role, or null when it is gone. */
  resolveTarget?(
    event: AutomationEvent,
    role: string,
    memory: Readonly<Record<string, string>>,
  ): Promise<EventTab | null>;
  /** Outside text about the event, at most `maxChars` characters. */
  details?(event: AutomationEvent, maxChars: number): Promise<EventDetails | null>;
}

/** One source's result within a refresh, as the scheduler reads it. */
export interface RefreshedSource {
  source: EventSource;
  reading: SourceReading;
  /**
   * The source was not being followed until now, so what it found was
   * remembered without being published. Automations take a new starting point.
   */
  baseline: boolean;
}

export interface EventRefresh {
  head: number;
  sources: RefreshedSource[];
}
