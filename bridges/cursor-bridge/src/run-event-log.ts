/**
 * Append-only run events for the SDK's JSONL store (efficiency item 2006, B-1).
 *
 * `JsonlLocalAgentStore.runEvents.append` in `@cursor/sdk` 1.5.3 reads the
 * whole `run_events.ndjson`, parses every line, scans it for the idempotency
 * key, computes the next sequence over every event, pushes one record and
 * rewrites the whole file with an fsync. The SDK awaits that for every stream
 * update (text, thinking and partial tool-call deltas, tool start and end,
 * turn end), and the file holds every run of every agent, so each delta cost
 * the whole history and back-pressured the stream.
 *
 * This wrapper replaces only `runEvents.append`. It keeps, per run, the last
 * sequence and the idempotency keys already written — seeded from one read of
 * that run's events through the SDK's own `list` — and appends exactly one
 * line per event, in the record shape the SDK writes and reads back:
 *
 *   {"runId","seq","offset","eventType","payload","payloadRef","idempotencyKey","createdAt"}
 *
 * with `offset` the decimal sequence and `createdAt` an ISO string, returned to
 * the caller as epoch milliseconds exactly as the SDK's own append does. Each
 * append is flushed with `fdatasync` before it resolves, so an event the SDK
 * would have found after a crash is still found.
 *
 * Every other operation goes to the SDK store untouched. The two that rewrite
 * the file — `runEvents.delete`, and `runs.delete`, which deletes its runs'
 * events internally — run on the same queue as the appends, so a rewrite can
 * never drop a line appended between its read and its rename, and they forget
 * the remembered runs, which are re-seeded from the file on their next append.
 *
 * The SDK's reader tolerates an unparsable last line, but an append after one
 * would bury it mid-file, where the reader refuses the whole file. The first
 * append of the process, and the first after any failed append, therefore
 * checks the file's tail and repairs a torn last line first.
 *
 * Re-check on every `@cursor/sdk` bump (`docs/development/upgrade-agents.md`):
 * the record shape, the sequence rule, the idempotency rule and the set of
 * methods that rewrite `run_events.ndjson` are the SDK's, read from its bundle.
 */
import { mkdir, open, readFile, stat, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  JSONL_LOCAL_AGENT_STORE_FILES,
  type LocalAgentRunEventDocument,
  type LocalAgentStore,
} from "@cursor/sdk";

/** The SDK's file name for run events (`run_events.ndjson`). */
export const RUN_EVENTS_FILE: string = JSONL_LOCAL_AGENT_STORE_FILES.runEvents;
/** Runs whose sequence and keys stay remembered; others are re-seeded on demand. */
export const MAX_TRACKED_RUNS = 64;
/** Idempotency keys remembered per run before keyed appends consult the file. */
export const MAX_KEYS_PER_RUN = 1_024;
/** UTF-16 code units of idempotency keys remembered per run, same fallback. */
export const MAX_KEY_CHARS_PER_RUN = 64 * 1024;
/** Paging for the seeding read; one read of the file per page. */
const SEED_PAGE_LIMIT = Number.MAX_SAFE_INTEGER;

type RunEvents = LocalAgentStore["runEvents"];
type AppendInput = Parameters<RunEvents["append"]>[0];

interface RunCursor {
  lastSeq: number;
  /** Idempotency key → sequence of the event that carries it. */
  keys: Map<string, number>;
  keyChars: number;
  /** False once a key was not remembered (a bound was reached). */
  keysComplete: boolean;
}

/** The record exactly as the SDK writes it to `run_events.ndjson`. */
interface StoredRunEvent {
  runId: string;
  seq: number;
  offset: string;
  eventType: string;
  payload: unknown;
  payloadRef: string | null;
  idempotencyKey: string | null;
  createdAt: string;
}

/** File operations, replaceable so a test or measurement can count them. */
export interface RunEventLogIo {
  appendLine(path: string, line: string): Promise<void>;
  /** Repair a torn last line; returns true when the file changed. */
  repairTail(path: string): Promise<boolean>;
}

export const defaultRunEventLogIo: RunEventLogIo = {
  async appendLine(path, line) {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, "a", 0o600);
    try {
      await handle.write(line);
      await handle.datasync();
    } finally {
      await handle.close();
    }
  },
  async repairTail(path) {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
      throw error;
    }
    if (size === 0) return false;
    const handle = await open(path, "r");
    let last: number;
    try {
      const byte = Buffer.alloc(1);
      await handle.read(byte, 0, 1, size - 1);
      last = byte[0]!;
    } finally {
      await handle.close();
    }
    if (last === 0x0a) return false;
    // Rare: only a crash mid-append leaves this. Read once and decide.
    const content = await readFile(path);
    const cut = content.lastIndexOf(0x0a) + 1;
    const tail = content.subarray(cut).toString("utf8");
    if (completeRecord(tail)) {
      // Whole record, only its newline missing: the SDK's reader finds it,
      // so keep it and finish the line.
      const handle = await open(path, "a");
      try {
        await handle.write("\n");
        await handle.datasync();
      } finally {
        await handle.close();
      }
      return true;
    }
    // A torn record the SDK's reader already skips: drop it.
    await truncate(path, cut);
    return true;
  },
};

function completeRecord(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as Partial<StoredRunEvent> | null;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.runId === "string" &&
      typeof parsed.seq === "number"
    );
  } catch {
    return false;
  }
}

function toDocument(record: StoredRunEvent): LocalAgentRunEventDocument {
  return { ...record, createdAt: new Date(record.createdAt).getTime() };
}

/**
 * The run-event writer for one store root. One per process per root: the
 * remembered sequences are only correct while this object is the file's only
 * appender, which the store proxy below guarantees within the bridge.
 */
export class RunEventAppendLog {
  readonly path: string;
  private readonly runs = new Map<string, RunCursor>();
  private queue: Promise<unknown> = Promise.resolve();
  private tailChecked = false;
  private readonly now: () => Date;

  constructor(
    root: string,
    private readonly sdk: RunEvents,
    private readonly io: RunEventLogIo = defaultRunEventLogIo,
    options: { now?: () => Date } = {},
  ) {
    this.path = join(root, RUN_EVENTS_FILE);
    this.now = options.now ?? (() => new Date());
  }

  /** Runs operations one at a time, in call order, whatever each one's outcome. */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.catch(() => undefined);
    return next;
  }

  append(input: AppendInput): Promise<LocalAgentRunEventDocument> {
    return this.serialize(() => this.appendNow(input));
  }

  /** Forget remembered runs after the SDK rewrote the file. All when no ids. */
  forget(runIds?: readonly string[]): void {
    if (!runIds || runIds.length === 0) {
      this.runs.clear();
      return;
    }
    for (const runId of runIds) this.runs.delete(runId);
  }

  /** Remembered runs, for tests and the count bound. */
  trackedRunCount(): number {
    return this.runs.size;
  }

  private async appendNow(input: AppendInput): Promise<LocalAgentRunEventDocument> {
    if (!this.tailChecked) {
      if (await this.io.repairTail(this.path)) this.runs.clear();
      this.tailChecked = true;
    }
    const key = input.idempotencyKey;
    let cursor = await this.cursorFor(input.runId);
    if (key) {
      const existing = await this.existingEvent(input.runId, cursor, key);
      if (existing) return existing;
      // A remembered key whose event is gone: the file changed under us.
      // Re-seed so the sequence is computed from what is actually there.
      if (existing === null) cursor = await this.seed(input.runId);
    }
    const seq = cursor.lastSeq + 1;
    const record: StoredRunEvent = {
      runId: input.runId,
      seq,
      offset: String(seq),
      eventType: input.eventType,
      payload: input.payload ?? null,
      payloadRef: input.payloadRef ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt: this.now().toISOString(),
    };
    try {
      await this.io.appendLine(this.path, `${JSON.stringify(record)}\n`);
    } catch (error) {
      // A failed write may have left part of the line: check the tail again
      // before the next append, and re-seed this run from the file.
      this.tailChecked = false;
      this.runs.delete(input.runId);
      throw error;
    }
    cursor.lastSeq = seq;
    if (key) this.rememberKey(cursor, key, seq);
    return toDocument(record);
  }

  private async cursorFor(runId: string): Promise<RunCursor> {
    const cursor = this.runs.get(runId);
    if (!cursor) return this.seed(runId);
    // Most recently used last, so the bound evicts the run idle longest.
    this.runs.delete(runId);
    this.runs.set(runId, cursor);
    return cursor;
  }

  /** One read of the file, through the SDK's own parser, for one run. */
  private async seed(runId: string): Promise<RunCursor> {
    const events = await this.readRun(runId);
    const cursor: RunCursor = { lastSeq: 0, keys: new Map(), keyChars: 0, keysComplete: true };
    for (const event of events) {
      cursor.lastSeq = Math.max(cursor.lastSeq, event.seq);
      if (event.idempotencyKey) this.rememberKey(cursor, event.idempotencyKey, event.seq);
    }
    this.runs.delete(runId);
    this.runs.set(runId, cursor);
    while (this.runs.size > MAX_TRACKED_RUNS) {
      const oldest = this.runs.keys().next().value;
      if (oldest === undefined) break;
      this.runs.delete(oldest);
    }
    return cursor;
  }

  private async readRun(runId: string): Promise<readonly LocalAgentRunEventDocument[]> {
    const items: LocalAgentRunEventDocument[] = [];
    let afterOffset: string | undefined;
    do {
      const page = await this.sdk.list({
        runId,
        limit: SEED_PAGE_LIMIT,
        ...(afterOffset ? { afterOffset } : {}),
      });
      items.push(...page.items);
      afterOffset = page.nextOffset;
    } while (afterOffset);
    return items;
  }

  private rememberKey(cursor: RunCursor, key: string, seq: number): void {
    if (cursor.keys.has(key)) return;
    if (
      cursor.keys.size >= MAX_KEYS_PER_RUN ||
      cursor.keyChars + key.length > MAX_KEY_CHARS_PER_RUN
    ) {
      cursor.keysComplete = false;
      return;
    }
    cursor.keys.set(key, seq);
    cursor.keyChars += key.length;
  }

  /**
   * The event already written under `key`: its document, `undefined` when
   * there is none, or `null` when a remembered one is no longer in the file.
   */
  private async existingEvent(
    runId: string,
    cursor: RunCursor,
    key: string,
  ): Promise<LocalAgentRunEventDocument | null | undefined> {
    const seq = cursor.keys.get(key);
    if (seq !== undefined) {
      const page = await this.sdk.list({ runId, afterOffset: String(seq - 1), limit: 1 });
      const event = page.items[0];
      return event && event.seq === seq && event.idempotencyKey === key ? event : null;
    }
    if (cursor.keysComplete) return undefined;
    // Past the bound: the file is the only complete record of this run's keys.
    return (await this.readRun(runId)).find((event) => event.idempotencyKey === key);
  }
}

const wrapped = new WeakSet<object>();

function bound(target: object, property: string | symbol): unknown {
  const value = Reflect.get(target, property, target) as unknown;
  return typeof value === "function" ? value.bind(target) : value;
}

/**
 * The same store with append-only run events. `root` must be the directory
 * the store writes `run_events.ndjson` into. Idempotent.
 */
export function withAppendOnlyRunEvents(
  store: LocalAgentStore,
  root: string,
  io?: RunEventLogIo,
): LocalAgentStore {
  if (wrapped.has(store)) return store;
  const log = new RunEventAppendLog(root, store.runEvents, io);
  const runEvents = new Proxy(store.runEvents, {
    get(target, property) {
      if (property === "append") return (input: AppendInput) => log.append(input);
      if (property === "delete") {
        return (input: Parameters<RunEvents["delete"]>[0]) =>
          log.serialize(async () => {
            try {
              return await target.delete(input);
            } finally {
              log.forget(input?.filter?.runIds);
            }
          });
      }
      return bound(target, property);
    },
  });
  const runs = new Proxy(store.runs, {
    get(target, property) {
      if (property !== "delete") return bound(target, property);
      // The SDK's run delete also rewrites the event file for the runs it
      // removed, outside this proxy; which runs those were is not returned.
      return (input: Parameters<LocalAgentStore["runs"]["delete"]>[0]) =>
        log.serialize(async () => {
          try {
            return await target.delete(input);
          } finally {
            log.forget();
          }
        });
    },
  });
  const result = new Proxy(store, {
    get(target, property) {
      if (property === "runEvents") return runEvents;
      if (property === "runs") return runs;
      return bound(target, property);
    },
  });
  wrapped.add(result);
  return result;
}
