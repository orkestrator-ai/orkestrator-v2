/**
 * Asks the environment about a validation run without taking one bad answer for
 * the end of it. Multi Review, the build pipeline, the Test step of both and
 * graph validation go through here.
 *
 * The commands run in a detached worker inside the environment. A request to
 * start, read or stop them is a short command beside it, which a machine under
 * full load can fail or be too slow for while the tests carry on. So a request
 * without an answer is made again, with a growing pause and up to
 * {@link MAX_UNREAD_TRIES}. The count is on the run (`ReviewValidationRun.unread`),
 * so it goes on after a restart of the backend.
 *
 * Every request may be made again, because each names the run by its id:
 *
 * - `status` only reads.
 * - `start` claims the run by creating its state file, which only one request can
 *   do. Any later one finds the file and reads the run (`validation-worker.ts`).
 * - `cancel` leaves a mark that also keeps a worker from starting. It starts nothing.
 *
 * What proves the run is over ends it at once: an environment that is gone or
 * stopped, a state that belongs to another run or is missing, a worker whose
 * process has ended.
 */
import {
  REVIEW_VALIDATION_WORKER_LOST,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { readLostWorkerNote } from "./validation-worker-ends.js";

/**
 * The pauses double from 5 seconds to a minute: soon enough that one hiccup goes
 * unnoticed, and rare enough not to add to the load that caused it.
 */
const FIRST_UNREAD_PAUSE_MS = 5_000;
const MAX_UNREAD_PAUSE_MS = 60_000;
/**
 * Requests in a row without an answer before the workflow stops asking. The 29
 * pauses between them add up to 26 minutes. With 20 seconds for each read it is
 * at most 36 minutes, and at most 56 for a stop, which gets a minute.
 *
 * That is long enough for a crowded machine or a restart of Docker to pass, and
 * waiting is cheap: the tests carry on meanwhile, while stopping needs a person.
 * It is short beside the hours a review can take, so a run nobody can read does
 * not look alive all day.
 *
 * Requests are counted, not time, because the clock also runs while the machine
 * sleeps or Orkestrator is closed, when nobody asked.
 */
export const MAX_UNREAD_TRIES = 30;
const MAX_ERROR_LENGTH = 500;

/** Written by the control program for a state that is not this run's, or is not there. */
export const VALIDATION_IDENTITY_CHANGED = "Validation identity changed";
export const VALIDATION_STATE_MISSING =
  "Validation state is missing; execution will not be automatically repeated";

export type ValidationRequest = "start" | "status" | "cancel";

/** The run is over, or never could start. Asking again would not change that. */
export class ValidationRunEndedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ValidationRunEndedError";
  }
}

/**
 * The limit is reached and the run may still be going on. The workflow stops in
 * a state its user can resume, and keeps `run` for that.
 */
export class ValidationUnreadError extends Error {
  constructor(
    message: string,
    readonly run: ReviewValidationRun,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ValidationUnreadError";
  }
}

/** Starts the message of {@link ValidationUnreadError}, for a record that keeps only text. */
const UNREAD_MESSAGE = "The environment did not answer";
export const isUnreadMessage = (message: string | undefined): boolean =>
  message?.startsWith(UNREAD_MESSAGE) === true;

/** What a review or a build that pauses at the limit says; only those have a Resume. */
export const unreadPauseMessage = (message: string): string =>
  `${message.replace(/[.\s]+$/, "")}. Resume to ask again: what has finished is kept.`;

const ASKED: Record<ValidationRequest, string> = {
  start: "to start the tests",
  status: "for the status of the tests",
  cancel: "to stop the tests",
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface EnvironmentState {
  status?: string | undefined;
  deletionRequestedAt?: string | null | undefined;
}

/** Why no command of a run can still be running, or undefined when one can. */
function environmentGone(environment: EnvironmentState | null | undefined): string | undefined {
  if (!environment) return "The environment was deleted, so its tests cannot go on.";
  if (environment.deletionRequestedAt)
    return "The environment is being deleted, so its tests cannot go on.";
  return environment.status === "stopped" || environment.status === "stopping"
    ? "The environment was stopped, so its tests cannot go on."
    : undefined;
}

/** Whether the answer itself says that the run cannot go on. */
function provesEnd(error: unknown): boolean {
  if (error instanceof ValidationRunEndedError) return true;
  const message = errorMessage(error);
  if (message.includes(VALIDATION_IDENTITY_CHANGED) || message.includes(VALIDATION_STATE_MISSING))
    return true;
  // A worker that is only silent, its process still there, may be as starved as
  // the request was. Without that note nothing speaks for it.
  return (
    message.includes(REVIEW_VALIDATION_WORKER_LOST) &&
    readLostWorkerNote(message)?.processEnded !== false
  );
}

export interface ValidationQuestion {
  run: ReviewValidationRun;
  request: ValidationRequest;
  send(): Promise<ReviewValidationRun>;
  /** The environment as it is now. */
  environment(): Promise<EnvironmentState | null | undefined>;
  /** Errors the caller deals with itself; they are thrown as they are. */
  handles?: (error: unknown) => boolean;
  /** Wall clock in milliseconds; the real one by default. */
  now?: () => number;
}

/** How long to wait before the run is asked about again; 0 when it is due. */
export function unreadPauseMs(run: ReviewValidationRun, now: number): number {
  if (!run.unread || run.unread.exhausted) return 0;
  const left = Date.parse(run.unread.retryAt) - now;
  // A clock that was set back does not prolong the pause.
  return left > 0 && left <= MAX_UNREAD_PAUSE_MS ? left : 0;
}

/** The run with a fresh count, for a person who resumes it or asks for something else. */
export function forgetUnread(run: ReviewValidationRun | undefined): void {
  if (run) delete run.unread;
}

/**
 * Makes the request, unless the run still pauses after one without an answer.
 * Resolves with the run as the environment gave it, or with the given run and
 * the new count when there was no answer. The caller saves what changed.
 *
 * @throws {ValidationRunEndedError} The environment is gone.
 * @throws {ValidationUnreadError} The limit is reached.
 */
export async function askValidationRun(question: ValidationQuestion): Promise<ReviewValidationRun> {
  const { run, request } = question;
  const now = question.now ?? Date.now;
  const requireEnvironment = async (cause?: unknown): Promise<void> => {
    let gone: string | undefined;
    try {
      gone = environmentGone(await question.environment());
    } catch {
      // A record that cannot be read proves nothing either.
    }
    if (gone) throw new ValidationRunEndedError(gone, { cause });
  };
  if (unreadPauseMs(run, now()) > 0) {
    await requireEnvironment();
    return run;
  }
  try {
    const answer = await question.send();
    if (!answer.unread) return answer;
    const { unread: _answered, ...read } = answer;
    return read;
  } catch (error) {
    if (question.handles?.(error)) throw error;
    await requireEnvironment(error);
    if (provesEnd(error)) throw error;
    const tries = Math.min((run.unread?.tries ?? 0) + 1, MAX_UNREAD_TRIES);
    const pause = Math.min(MAX_UNREAD_PAUSE_MS, FIRST_UNREAD_PAUSE_MS * 2 ** (tries - 1));
    const unread = { tries, retryAt: new Date(now() + pause).toISOString() };
    if (tries < MAX_UNREAD_TRIES) return { ...run, unread };
    const reason = errorMessage(error).trim().slice(0, MAX_ERROR_LENGTH);
    throw new ValidationUnreadError(
      `${UNREAD_MESSAGE} when asked ${ASKED[request]}, ${tries} times in a row. The tests may still be running there. Last error: ${reason || "none given"}`,
      { ...run, unread: { ...unread, exhausted: true } },
      { cause: error },
    );
  }
}
