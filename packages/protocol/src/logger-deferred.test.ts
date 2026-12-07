import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { THROTTLE_LOG_EVENTS, type LogAreaSpec } from "./log-vocabulary/define.js";
import {
  configureLogger,
  createLogger,
  deferLogVocabulary,
  LOG_HELD_ENTRIES_MAX,
  LOG_HELD_BYTES_MAX,
  resetLogger,
  type LogArea,
  type LogOutput,
} from "./logger-core.js";
// The `logging` area, for the dropped-entries line, as every process has it.
import { LOGGING_LOG_AREAS } from "./log-vocabulary/logging.js";
import { registerLogAreas } from "./log-areas.js";

/**
 * The renderer's deferred vocabulary (efficiency item 2011): entries for an
 * area whose definition has not arrived are held, then written through the
 * normal checks. Each test names its own areas, which no other test registers,
 * so the process-wide registry cannot leak between them.
 */

let outputs: LogOutput[];
let areaCount = 0;

beforeEach(() => {
  outputs = [];
  registerLogAreas(LOGGING_LOG_AREAS);
  configureLogger({ sink: (output) => void outputs.push(output) });
});

afterEach(resetLogger);

const lines = () => outputs.map((output) => output.line);

function freshArea(): { area: LogArea; spec: Record<string, LogAreaSpec> } {
  areaCount += 1;
  const area = `test.deferred-${areaCount}`;
  return {
    area: area as LogArea,
    spec: {
      [area]: {
        description: "A test area.",
        events: { "thing.happened": "A thing happened.", ...THROTTLE_LOG_EVENTS },
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("a vocabulary that arrives later", () => {
  test("holds entries of an unregistered area, then writes them in order with their own time", async () => {
    const { area, spec } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const write = createLogger(area) as unknown as { info(event: string, fields?: object): void };
    write.info("thing.happened", { step: 1 });
    write.info("not.listed");
    write.info("thing.happened", { step: 2 });
    expect(outputs).toEqual([]);

    const heldAt = Date.now();
    load.resolve(spec);
    await settled;
    expect(lines()).toEqual([
      `[${area}] thing.happened step=1`,
      `[${area}] invalid-event`,
      `[${area}] thing.happened step=2`,
    ]);
    expect(Date.parse(outputs[0]!.record!.ts)).toBeLessThanOrEqual(heldAt);

    write.info("thing.happened", { step: 3 });
    expect(lines().at(-1)).toBe(`[${area}] thing.happened step=3`);
  });

  test("a registered area is never held", async () => {
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    createLogger("logging").warn("write.failed");
    expect(lines()).toEqual(["[logging] write.failed"]);
    load.resolve({});
    await settled;
  });

  test(`holds at most ${LOG_HELD_ENTRIES_MAX} entries and reports how many it dropped`, async () => {
    const { area, spec } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const write = createLogger(area) as unknown as { info(event: string): void };
    for (let index = 0; index < LOG_HELD_ENTRIES_MAX + 5; index += 1) write.info("thing.happened");
    expect(outputs).toEqual([]);
    load.resolve(spec);
    await settled;
    expect(outputs).toHaveLength(LOG_HELD_ENTRIES_MAX + 1);
    expect(lines().at(-1)).toBe("[logging] entries.dropped entries=5 reason=vocabulary-pending");
  });

  test("snapshots sanitized fields and reports byte overflow below the entry cap", async () => {
    const { area, spec } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const write = createLogger(area) as unknown as { info(event: string, fields: object): void };
    const fields = { text: "é".repeat(1_000_000), extra: { raw: "private" }, index: 0 };
    const entries = 100;
    expect(entries).toBeLessThan(LOG_HELD_ENTRIES_MAX);
    for (let index = 0; index < entries; index += 1) {
      fields.index = index;
      write.info("thing.happened", fields);
    }
    fields.index = -1;
    fields.text = "mutated";
    expect(outputs).toEqual([]);

    load.resolve(spec);
    await settled;
    const held = outputs.slice(0, -1).map(({ record }) => record!);
    expect(held.length).toBeGreaterThan(1);
    expect(held.length).toBeLessThan(entries);
    expect(
      held.reduce((bytes, record) => bytes + JSON.stringify(record).length * 3, 0),
    ).toBeLessThanOrEqual(LOG_HELD_BYTES_MAX);
    expect(held.map(({ fields }) => fields?.index)).toEqual(held.map((_, index) => index));
    expect(held[0]?.fields).toMatchObject({ extra: "[rejected:object]" });
    expect(String(held[0]?.fields?.text).length).toBeLessThanOrEqual(2048);
    expect(String(held[0]?.fields?.text)).toContain("[truncated");
    expect(outputs.at(-1)?.record?.fields).toEqual({
      entries: entries - held.length,
      reason: "vocabulary-pending",
    });
  });

  test("a vocabulary that fails to load writes held and later entries unvalidated", async () => {
    const { area } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const write = createLogger(area) as unknown as { warn(event: string, fields?: object): void };
    write.warn("thing.happened", { attempt: 1 });
    load.reject(new Error("chunk failed"));
    await settled;
    write.warn("thing.happened", { attempt: 2 });
    expect(lines()).toEqual([
      `[${area}] thing.happened attempt=1`,
      `[${area}] thing.happened attempt=2`,
    ]);
  });

  test("a filtered level holds nothing", async () => {
    const { area, spec } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const write = createLogger(area) as unknown as { debug(event: string): void };
    write.debug("thing.happened");
    load.resolve(spec);
    await settled;
    expect(outputs).toEqual([]);
  });

  test("a throttled first occurrence is held and checked once the area arrives", async () => {
    const { area, spec } = freshArea();
    const load = deferred<Record<string, LogAreaSpec>>();
    const settled = deferLogVocabulary(() => load.promise);
    const log = createLogger(area) as unknown as {
      throttled(level: "warn", event: string, options: { kind: string }): void;
    };
    log.throttled("warn", "thing.happened", { kind: "timeout" });
    log.throttled("warn", "thing.happened", { kind: "timeout" });
    load.resolve(spec);
    await settled;
    expect(lines()).toEqual([`[${area}] thing.happened kind=timeout`]);
  });

  test("once complete, an unregistered area is unknown again", async () => {
    await deferLogVocabulary(async () => freshArea().spec);
    const write = createLogger("test.never-registered" as LogArea) as unknown as {
      info(event: string): void;
    };
    write.info("thing.happened");
    expect(lines()).toEqual(["[logging] unknown-area"]);
  });
});
