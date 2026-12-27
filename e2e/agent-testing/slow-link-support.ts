/** The parts of `slow-link-live.spec.ts` that need no browser and no profile. */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { percentile, type LinkCategory, type LinkTotals } from "./remote-bandwidth-meter";

/**
 * The links to measure and the visits to each, from their settings. Throws on a
 * name that is not one of `known`, on one given twice, and on a run count that is
 * not a whole number above 0: a run that measured nothing must not pass.
 */
export function parseSelection(
  cells: string,
  runs: string,
  known: readonly string[],
): { cells: string[]; runs: number } {
  const names = cells.split(",").map((name) => name.trim());
  for (const [index, name] of names.entries()) {
    if (!known.includes(name)) {
      throw new Error(`Unknown link "${name}"; choose from ${known.join(", ")}`);
    }
    if (names.indexOf(name) !== index) throw new Error(`Link "${name}" is listed twice`);
  }
  if (!/^[1-9]\d{0,2}$/.test(runs.trim())) {
    throw new Error(`"${runs}" is not a number of runs from 1 to 999`);
  }
  return { cells: names, runs: Number(runs) };
}

/**
 * Runs `body`, then everything it deferred, last first. A cleanup that fails stops
 * no other, and never replaces an error of `body`; without one, it is thrown.
 */
export async function withCleanup<T>(
  body: (defer: (undo: () => unknown) => void) => Promise<T>,
  report: (message: string) => void = console.warn,
): Promise<T> {
  const undo: Array<() => unknown> = [];
  const cleanUp = async () => {
    const failures: unknown[] = [];
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  };
  let result: T;
  try {
    result = await body((step) => undo.push(step));
  } catch (error) {
    for (const failure of await cleanUp()) report(`Cleanup failed too: ${String(failure)}`);
    throw error;
  }
  const failures = await cleanUp();
  if (failures.length > 0) throw new AggregateError(failures, "Cleanup failed");
  return result;
}

/** Writes `file` and returns what puts it back, byte for byte, or removes it if it was not there. */
export async function replaceFile(file: string, text: string): Promise<() => Promise<void>> {
  const original = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return () => (original === null ? rm(file, { force: true }) : writeFile(file, original));
}

/** What one step is measured from. `sent` grows as the client sends commands. */
export interface StepSources<Sent extends { answered: boolean }> {
  link: { snapshot(): LinkTotals; resetPeak(): void };
  front: { requests(): Record<LinkCategory, number>; files(): readonly string[] };
  sent: readonly Sent[];
}

/** A command still unanswered then is counted without its answer's bytes, and reported. */
const ANSWERED_MAX_MS = 10_000;

/**
 * Runs one step, waits until every command it sent is answered, then reads all
 * counters at one moment. Without the wait, a command would count in this step and
 * its bytes in the next or in none.
 */
export async function measureStep<Sent extends { answered: boolean }, Times>(
  { link, front, sent }: StepSources<Sent>,
  run: () => Promise<Times>,
  maxMs = ANSWERED_MAX_MS,
) {
  link.resetPeak();
  const read = () => ({
    link: link.snapshot(),
    requests: front.requests(),
    files: front.files().length,
    sent: sent.length,
    at: Date.now(),
  });
  const unanswered = () => sent.filter(({ answered }) => !answered).length;
  const before = read();
  const times = await run();
  const deadline = Date.now() + maxMs;
  while (unanswered() > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Nothing may be awaited between these: they describe the same moment.
  const after = read();
  return {
    times,
    before: before.link,
    after: after.link,
    startedAt: before.at,
    elapsedMs: after.at - before.at,
    requests: {
      invoke: after.requests.invoke - before.requests.invoke,
      events: after.requests.events - before.requests.events,
      files: after.requests.other - before.requests.other,
    },
    files: front.files().slice(before.files, after.files),
    sent: sent.slice(before.sent, after.sent),
    unanswered: unanswered(),
  };
}

/**
 * What a reader saw of one streamed answer of `lines` lines: `steps` holds when
 * the text on screen changed and the line it had reached. Its age compares each
 * change with when the model wrote that line, so it leaves out the wait for the
 * first text; `sentToFirstTextMs` is that wait, from the moment of sending.
 */
export function streamTimes(input: {
  steps: ReadonlyArray<readonly [at: number, line: number]>;
  lines: number;
  sentAt: number;
  receivedAt: number;
  answeredAt: number;
  streamedAt: number;
}) {
  const { steps, lines, sentAt, receivedAt, answeredAt, streamedAt } = input;
  const writtenAt = (line: number) => answeredAt + ((streamedAt - answeredAt) * line) / lines;
  const ages = steps.filter(([, line]) => line > 0).map(([at, line]) => at - writtenAt(line));
  const gaps = steps.slice(1).map(([at], index) => at - steps[index]![0]);
  const last = steps.find(([, line]) => line === lines);
  return {
    sentToFirstTextMs: steps[0] ? steps[0][0] - sentAt : null,
    reachedModelMs: receivedAt - sentAt,
    streamedForMs: streamedAt - answeredAt,
    firstTextMs: steps[0] ? steps[0][0] - answeredAt : null,
    lastTextAfterModelMs: last ? last[0] - streamedAt : null,
    changesShown: steps.length,
    textAgeMs: { p50: percentile(ages, 0.5), p95: percentile(ages, 0.95) },
    longestPauseMs: percentile(gaps, 1),
  };
}
