import { describe, expect, test } from "bun:test";
import { DEFAULT_ESSENTIAL_LOG_BOUNDS } from "@orkestrator/protocol/node/essential-log";
import { RENDERER_ERROR_WINDOW_MS } from "../../apps/backend/src/core/renderer-error-recorder";
import {
  ENTRY_ARRIVAL_MS,
  ENTRY_BUDGET_MS,
  ERROR_WINDOW_MS,
  EVENT_REFILL_MS,
  LOGGED_ERROR_BUDGET_MS,
  rendererErrorEntryProblems,
  rendererErrorUploadAnswer,
  UPLOAD_BUDGET_MS,
  waitForLoggedError,
  type LoggedRendererError,
  type RendererErrorUploadAnswer,
} from "./renderer-error-entry";

const ENTRY = {
  boundary: "window",
  count: 1,
  errorClass: "TypeError",
  fingerprint: "0badf00d",
  route: "browser",
};

test("the copied limits are the backend's own", () => {
  expect(EVENT_REFILL_MS).toBe(DEFAULT_ESSENTIAL_LOG_BOUNDS.eventRefillMs);
  expect(ERROR_WINDOW_MS).toBe(RENDERER_ERROR_WINDOW_MS);
});

describe("rendererErrorEntryProblems", () => {
  test("accepts the five documented fields", () => {
    expect(rendererErrorEntryProblems(ENTRY)).toEqual([]);
  });

  test("accepts the count of entries the log held back before this one (flake 11145)", () => {
    expect(rendererErrorEntryProblems({ ...ENTRY, suppressed: 3 })).toEqual([]);
  });

  test("names an undocumented field, also beside a suppressed count", () => {
    expect(rendererErrorEntryProblems({ ...ENTRY, message: "private" })).toEqual([
      "undocumented field message",
    ]);
    expect(rendererErrorEntryProblems({ ...ENTRY, suppressed: 3, stack: "private" })).toEqual([
      "undocumented field stack",
    ]);
  });

  test("names a missing field, and every one when the entry has none", () => {
    const { fingerprint: _fingerprint, ...rest } = ENTRY;
    expect(rendererErrorEntryProblems(rest)).toEqual(["missing field fingerprint"]);
    expect(rendererErrorEntryProblems(undefined)).toHaveLength(5);
  });

  test.each([0, -1, 1.5, "3", null, undefined])(
    "refuses %p as a suppressed count",
    (suppressed) => {
      expect(rendererErrorEntryProblems({ ...ENTRY, suppressed })).toEqual([
        "suppressed is not a positive whole number",
      ]);
    },
  );
});

describe("rendererErrorUploadAnswer", () => {
  const batch = [{ fingerprint: "00000001" }, { fingerprint: "00000002" }];

  test("says whether the accepted start of the batch holds the error", () => {
    expect(rendererErrorUploadAnswer(batch, 2, "00000002")).toBe("accepted");
    expect(rendererErrorUploadAnswer(batch, 1, "00000002")).toBe("dropped");
    expect(rendererErrorUploadAnswer(batch, 0, "00000001")).toBe("dropped");
  });

  test("ignores an upload of other errors", () => {
    expect(rendererErrorUploadAnswer(batch, 2, "00000003")).toBeUndefined();
  });
});

describe("waitForLoggedError", () => {
  /** What becomes of one throw: its upload's answer, and its log entry. Absent means never. */
  interface Outcome {
    answer?: RendererErrorUploadAnswer;
    /** From the throw to the answer, which is when the backend recorded the error. */
    answerAfterMs?: number;
    entry?: { suppressed?: number };
    /** From the answer to the line in the file. */
    writtenAfterMs?: number;
  }

  /** Runs the wait on a clock that only its own sleeps move. */
  async function run(outcome: (attempt: number, atMs: number) => Outcome) {
    let clock = 0;
    const throws: number[] = [];
    const progress: number[] = [];
    const answers: { at: number; answer: RendererErrorUploadAnswer }[] = [];
    const entries: { at: number; entry: LoggedRendererError }[] = [];
    const wait = waitForLoggedError({
      throwError: async () => {
        throws.push(clock);
        const {
          answer,
          answerAfterMs = 0,
          entry,
          writtenAfterMs = 0,
        } = outcome(throws.length, clock);
        const recordedAt = clock + answerAfterMs;
        if (answer) answers.push({ at: recordedAt, answer });
        if (entry) {
          entries.push({
            at: recordedAt + writtenAfterMs,
            entry: { ts: new Date(recordedAt).toISOString(), fields: { ...ENTRY, ...entry } },
          });
        }
      },
      nextAnswer: () =>
        answers[0] && answers[0].at <= clock ? answers.shift()?.answer : undefined,
      findEntry: async () => entries.find(({ at }) => at <= clock)?.entry,
      progress: () => progress.push(clock),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const result = await wait.then(
      (entry) => ({ entry, error: undefined }),
      (error: Error) => ({ entry: undefined, error: error.message }),
    );
    return { ...result, throws, progress, endedAt: clock };
  }

  test("throws once when the entry arrives", async () => {
    const { entry, throws } = await run(() => ({
      answer: "accepted",
      entry: {},
      writtenAfterMs: 5_000,
    }));
    expect(entry?.fields).toEqual(ENTRY);
    expect(throws).toEqual([0]);
  });

  test("fails on a lost first upload without throwing again", async () => {
    // A second throw would be held back, and a third would carry the count.
    const { error, throws, endedAt } = await run((attempt) =>
      attempt === 1 ? {} : { answer: "accepted", entry: { suppressed: 1 } },
    );
    expect(error).toBe("the upload of the error never reached the backend");
    expect(throws).toEqual([0]);
    expect(endedAt).toBe(UPLOAD_BUDGET_MS);
  });

  test("waits for a slow first upload, whose entry has no suppressed count", async () => {
    const { entry, throws } = await run(() => ({
      answer: "accepted",
      answerAfterMs: ENTRY_ARRIVAL_MS + 30_000,
      entry: {},
    }));
    expect(entry?.fields).toEqual(ENTRY);
    expect(throws).toEqual([0]);
  });

  test("accepts a first entry that the log wrote late, without a suppressed count", async () => {
    const { entry, throws } = await run((attempt) =>
      attempt === 1
        ? { answer: "accepted", entry: {}, writtenAfterMs: ENTRY_ARRIVAL_MS + 10_000 }
        : { answer: "accepted" },
    );
    expect(entry?.fields).toEqual(ENTRY);
    expect(throws).toEqual([0, ENTRY_ARRIVAL_MS]);
  });

  test("repeats the error until the log's budget has refilled", async () => {
    const { entry, throws, progress, endedAt } = await run((attempt, at) => ({
      answer: "accepted",
      answerAfterMs: attempt === 1 ? 0 : 10_000,
      ...(at + 10_000 >= EVENT_REFILL_MS ? { entry: { suppressed: attempt - 1 } } : {}),
    }));
    expect(entry?.fields?.suppressed).toBe(throws.length - 1);
    expect(endedAt).toBeGreaterThanOrEqual(EVENT_REFILL_MS);
    expect(endedAt).toBeLessThan(ENTRY_BUDGET_MS);
    // The suite's runner stops a run that prints nothing for 5 minutes.
    const gaps = [...progress, endedAt].map((at, index, all) => at - (all[index - 1] ?? 0));
    expect(Math.max(...gaps)).toBeLessThan(5 * 60_000);
  });

  test("fails when a repeat is logged but the first was not counted", async () => {
    const { error } = await run((attempt) => ({
      answer: "accepted",
      ...(attempt === 1 ? {} : { entry: {} }),
    }));
    expect(error).toBe("the log lost the first error without counting it as suppressed");
  });

  test("throws again in the next minute after the bound per minute dropped the error", async () => {
    const { entry, throws } = await run((attempt) =>
      attempt === 1 ? { answer: "dropped" } : { answer: "accepted", entry: {} },
    );
    expect(entry?.fields).toEqual(ENTRY);
    expect(throws).toEqual([0, 60_000]);
  });

  test("gives up within the upload budget when every upload is dropped", async () => {
    const { error, endedAt } = await run(() => ({ answer: "dropped" }));
    expect(error).toBe("the backend's bound per minute kept dropping the error");
    expect(endedAt).toBeLessThanOrEqual(UPLOAD_BUDGET_MS);
  });

  test("ends exactly at its budget when no entry ever arrives", async () => {
    // The slowest upload that still counts, so the whole budget is used.
    const { error, endedAt } = await run((attempt) => ({
      answer: "accepted",
      answerAfterMs: attempt === 1 ? UPLOAD_BUDGET_MS : 0,
    }));
    expect(error).toBe("the error never reached the essential log");
    expect(endedAt).toBe(LOGGED_ERROR_BUDGET_MS);
  });
});
