/**
 * Two limits of the backend, copied: what a spec imports from outside this folder
 * decides which changes start the whole browser suite. This module's unit test
 * fails when a copy differs from `DEFAULT_ESSENTIAL_LOG_BOUNDS.eventRefillMs` or
 * from `RENDERER_ERROR_WINDOW_MS` in apps/backend/src/core/renderer-error-recorder.ts.
 */
export const EVENT_REFILL_MS = 10 * 60_000;
export const ERROR_WINDOW_MS = 60_000;

/**
 * What a `renderer-errors` `error.recorded` entry may hold
 * (docs/architecture/logging.md, "Renderer failures in the essential log").
 * Listed here rather than read from the log vocabulary, so a field added there
 * fails the specs until somebody decides that it is content-free.
 */
export const RENDERER_ERROR_ENTRY_FIELDS = [
  "boundary",
  "count",
  "errorClass",
  "fingerprint",
  "route",
] as const;

/**
 * What is wrong with an entry's field names; empty when nothing is.
 *
 * Every entry has all five fields. The essential log may add one of its own,
 * `suppressed`: how many entries of the same event its budget held back since
 * the last one it wrote ("A repeating fault" in the same document). Whether it
 * is there depends on what the profile logged before, so it is allowed, but
 * only as the count it is documented to be. Any other field is a problem.
 */
export function rendererErrorEntryProblems(
  fields: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const { suppressed, ...own } = fields ?? {};
  const known: ReadonlySet<string> = new Set(RENDERER_ERROR_ENTRY_FIELDS);
  const problems = [
    ...RENDERER_ERROR_ENTRY_FIELDS.filter((name) => !(name in own)).map(
      (name) => `missing field ${name}`,
    ),
    ...Object.keys(own)
      .filter((name) => !known.has(name))
      .map((name) => `undocumented field ${name}`),
  ];
  if (
    fields &&
    "suppressed" in fields &&
    !(typeof suppressed === "number" && Number.isInteger(suppressed) && suppressed > 0)
  ) {
    problems.push("suppressed is not a positive whole number");
  }
  return problems;
}

/** One `error.recorded` line, as far as the wait below reads it. */
export interface LoggedRendererError {
  /** When the backend recorded the error, which is before it answers the upload. */
  ts?: string;
  fields?: Readonly<Record<string, unknown>>;
}

/**
 * What the backend did with one error of an upload: `accepted` handed it to the
 * essential log, `dropped` means the bound per minute took it.
 */
export type RendererErrorUploadAnswer = "accepted" | "dropped";

/**
 * The answer for the error with this fingerprint, or `undefined` when the upload
 * did not carry it. The backend accepts a batch from its start.
 */
export function rendererErrorUploadAnswer(
  entries: readonly { fingerprint?: unknown }[],
  accepted: number,
  fingerprint: string,
): RendererErrorUploadAnswer | undefined {
  const index = entries.findIndex((entry) => entry.fingerprint === fingerprint);
  if (index === -1) return undefined;
  return index < accepted ? "accepted" : "dropped";
}

/**
 * For the first upload to be accepted. The tab sends at once or after 10 s, and
 * waits 20, 40 and 80 s after failed sends, which a loaded host may cause.
 */
export const UPLOAD_BUDGET_MS = 180_000;
/** From the accepted upload to its line in the file, on a loaded host. */
export const ENTRY_ARRIVAL_MS = 90_000;
/** How long each repeat of the error gets before the next one. */
export const RETHROW_INTERVAL_MS = 30_000;
/**
 * From the accepted upload to the entry. The log writes 10 entries of one event,
 * then one per `EVENT_REFILL_MS`, for every test in the profile together. After
 * earlier tests used those up, the next entry is written only once the log has
 * earned it (flake 11145).
 */
export const ENTRY_BUDGET_MS = EVENT_REFILL_MS + ENTRY_ARRIVAL_MS;
/** The longest {@link waitForLoggedError} waits; a test's timeout has to allow for it. */
export const LOGGED_ERROR_BUDGET_MS = UPLOAD_BUDGET_MS + ENTRY_BUDGET_MS;

const POLL_MS = 1_000;

/**
 * Throws an error in the tab and waits for its entry in the essential log.
 *
 * The first upload has to be accepted before the error is thrown again, so a
 * lost one fails here and no later upload can stand in for it. From then on the
 * log has either written the error or counted it as held back. An entry recorded
 * after the error was repeated shows that the first was held back, and must say
 * so in `suppressed`. One recorded earlier was only slow to reach the file.
 */
export async function waitForLoggedError<Entry extends LoggedRendererError>(steps: {
  throwError(): Promise<void>;
  /** The next answer to an upload of this error that was not returned before. */
  nextAnswer(): RendererErrorUploadAnswer | undefined;
  /** The first entry of this error in the log. */
  findEntry(): Promise<Entry | undefined>;
  /** The suite's runner stops a run that prints nothing for 5 minutes. */
  progress(message: string): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<Entry> {
  const now = steps.now ?? Date.now;
  const sleep = steps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const poll = async <Value>(
    read: () => Promise<Value | undefined>,
    until: number,
  ): Promise<Value | undefined> => {
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      const left = until - now();
      if (left <= 0) return undefined;
      await sleep(Math.min(POLL_MS, left));
    }
  };

  const uploadDeadline = now() + UPLOAD_BUDGET_MS;
  for (;;) {
    steps.progress("Waiting for the backend to accept the tab's error");
    await steps.throwError();
    const answer = await poll(async () => steps.nextAnswer(), uploadDeadline);
    if (answer === undefined) throw new Error("the upload of the error never reached the backend");
    if (answer === "accepted") break;
    // Not lost: an earlier test used up the backend's bound for this minute.
    const left = uploadDeadline - now();
    if (left <= ERROR_WINDOW_MS) {
      throw new Error("the backend's bound per minute kept dropping the error");
    }
    await sleep(ERROR_WINDOW_MS);
  }

  const acceptedAt = now();
  const deadline = acceptedAt + ENTRY_BUDGET_MS;
  steps.progress("The backend accepted the error; waiting for its log entry");
  let entry = await poll(() => steps.findEntry(), acceptedAt + ENTRY_ARRIVAL_MS);
  if (entry) return entry;
  // The log only counts an entry its budget holds back, so the error has to
  // happen again once the budget has refilled.
  const rethrownAt = now();
  while (!entry) {
    const waited = now() - acceptedAt;
    if (waited >= ENTRY_BUDGET_MS) throw new Error("the error never reached the essential log");
    steps.progress(
      `No entry after ${Math.round(waited / 1000)} s; the log's budget may be used up`,
    );
    await steps.throwError();
    entry = await poll(() => steps.findEntry(), Math.min(now() + RETHROW_INTERVAL_MS, deadline));
  }
  const recordedAt = Date.parse(entry.ts ?? "");
  if (Number.isNaN(recordedAt)) throw new Error("the log entry has no time");
  const suppressed = entry.fields?.suppressed;
  if (recordedAt >= rethrownAt && !(typeof suppressed === "number" && suppressed > 0)) {
    throw new Error("the log lost the first error without counting it as suppressed");
  }
  return entry;
}
