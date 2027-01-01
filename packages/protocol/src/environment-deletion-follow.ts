/**
 * Following a deletion whose answer was lost, by reading only: the machine
 * that deletes an environment records how far it is, and an environment that
 * is gone is no longer found. The command node uses this for approved
 * requests, the window for a deletion from the sidebar. Nothing here can send
 * a deletion.
 *
 * Browser-safe. See docs/architecture/environment-deletion.md, "Following a
 * deletion on another machine".
 */
import {
  environmentDeletionFailure,
  environmentDeletionStep,
  environmentDeletionStepLabel,
  environmentHasDeletionTombstone,
  isEnvironmentDeletionStep,
  type EnvironmentDeletionStep,
} from "./node-summaries.js";

export interface DeletionFollowTiming {
  /** Between two reads. */
  pollMs: number;
  /** The most one run asks for. Longer than the deleting machine's own step deadlines together. */
  limitMs: number;
  /**
   * How long the environment must be there, and not being deleted, before that
   * counts as an answer: a deletion waits in the machine's queue unmarked.
   */
  notStartedMs: number;
  /**
   * The least an interrupted run asks for when it goes on near or past its
   * limit: after a start the connection to the machine is not there at once.
   */
  resumeMs: number;
}

export const DELETION_FOLLOW_TIMING: Readonly<DeletionFollowTiming> = {
  pollMs: 5_000,
  limitMs: 60 * 60_000,
  notStartedMs: 2 * 60_000,
  resumeMs: 60_000,
};

/** What is known while a deletion is followed. Empty: the machine has not said that it deletes. */
export interface DeletionWait {
  /** It was sent and its answer is awaited. Nobody has asked how far it is. */
  sent?: true;
  /** The machine said that it is deleting the environment. */
  deleting?: true;
  /** The step it last reported. */
  step?: EnvironmentDeletionStep;
  /** The last question was not answered. */
  unreachable?: true;
}

export type DeletionEnd =
  | { outcome: "deleted" }
  | { outcome: "failed"; reason: string }
  | { outcome: "unknown"; reason: string }
  /** The caller stopped asking. Says nothing about the deletion. */
  | { outcome: "stopped" };

type DeletionReading =
  | { state: "gone" }
  | { state: "failed"; reason: string }
  | { state: "deleting"; step: EnvironmentDeletionStep | null }
  /** `busy`: another operation runs, which a deletion would wait for. */
  | { state: "present"; busy: boolean; reason?: string };

/**
 * Names the failed deletion an environment already carries, or null. Read
 * before a new deletion is sent, so that the old failure is not taken for its
 * result while the machine has not begun.
 */
export function failedDeletionMark(environment: unknown): string | null {
  const raw = (environment ?? {}) as Record<string, unknown>;
  const failure = environmentDeletionFailure(raw);
  return failure === null
    ? null
    : JSON.stringify([raw.deletionRequestedAt ?? null, failure.slice(0, 300)]);
}

/**
 * A container operation (a stop, a rebuild) that runs now. It shares the
 * deletion's queue and sets no `lifecycleOperation`.
 */
function hasRunningContainerOperation(raw: Record<string, unknown>): boolean {
  const lifecycle = raw.containerLifecycle as { operation?: { status?: unknown } | null } | null;
  return lifecycle?.operation?.status === "running";
}

/** Throws on anything that is not an answer about this very environment. */
function recordOf(answer: unknown, environmentId: string): Record<string, unknown> | null {
  if (answer === null) return null;
  const raw = answer as Record<string, unknown> | undefined;
  // Never by name: one made later can carry the same name.
  if (typeof raw !== "object" || raw.id !== environmentId)
    throw new Error("The machine answered about something else.");
  return raw;
}

function readDeletion(
  raw: Record<string, unknown> | null,
  earlier: string | null | undefined,
): DeletionReading {
  if (!raw) return { state: "gone" };
  const failure = environmentDeletionFailure(raw);
  if (failure !== null && failedDeletionMark(raw) !== earlier)
    return { state: "failed", reason: failure };
  if (failure === null && environmentHasDeletionTombstone(raw))
    return { state: "deleting", step: environmentDeletionStep(raw) };
  return {
    state: "present",
    busy:
      raw.status === "creating" ||
      hasRunningContainerOperation(raw) ||
      (typeof raw.lifecycleOperation === "string" &&
        !["", "deleting"].includes(raw.lifecycleOperation)),
    ...(failure === null ? {} : { reason: failure }),
  };
}

/** Ends early, and never rejects, when `signal` fires. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Ask until the deletion has ended or the limit is reached. `read` answers
 * with the environment record, or null when the machine no longer has it, and
 * throws when there was no answer. `onWait` hears each change once.
 */
export async function followDeletion(options: {
  environmentId: string;
  read: () => Promise<unknown>;
  /**
   * `failedDeletionMark` from before the deletion was sent. Left out when
   * nobody read it: a failure in the first answer may then be an old one, and
   * counts only once the deletion has had its time to begin.
   */
  earlier?: string | null;
  /** When to give up (epoch ms), from an earlier run. By default `limitMs` from now. */
  endsAt?: number;
  /** What an interrupted run knew already. */
  known?: DeletionWait;
  onWait?: (wait: DeletionWait) => Promise<void> | void;
  signal?: AbortSignal;
  timing?: Partial<DeletionFollowTiming>;
}): Promise<DeletionEnd> {
  const { environmentId, signal } = options;
  const { pollMs, limitMs, notStartedMs } = { ...DELETION_FOLLOW_TIMING, ...options.timing };
  const endsAt = options.endsAt ?? Date.now() + limitMs;
  let { earlier } = options;
  let { deleting, step } = options.known ?? {};
  let notDeletingSince: number | null = null;
  let told: string | undefined;
  for (;;) {
    if (signal?.aborted) return { outcome: "stopped" };
    const reading = await options
      .read()
      .then((answer) => {
        const raw = recordOf(answer, environmentId);
        if (earlier === undefined) earlier = failedDeletionMark(raw);
        return readDeletion(raw, earlier);
      })
      .catch(() => null);
    if (signal?.aborted) return { outcome: "stopped" };
    if (reading?.state === "gone") return { outcome: "deleted" };
    if (reading?.state === "failed") return { outcome: "failed", reason: reading.reason };
    const now = Date.now();
    if (reading?.state === "present" && !reading.busy) {
      notDeletingSince ??= now;
      if (now - notDeletingSince >= notStartedMs)
        return {
          outcome: "failed",
          reason: reading.reason ?? "The machine did not carry it out. Ask again to delete it.",
        };
    } else notDeletingSince = null;
    if (reading?.state === "deleting") {
      deleting = true;
      step = reading.step ?? undefined;
    } else if (reading) {
      deleting = undefined;
      step = undefined;
    }
    if (now >= endsAt)
      return {
        outcome: "unknown",
        reason: !reading
          ? "The machine could not be reached, so the outcome is unknown. Check it before retrying."
          : reading.state === "deleting"
            ? "The machine was still deleting it when the wait ended. Check it before retrying."
            : "The machine did not say what became of it. Check it before retrying.",
      };
    const wait: DeletionWait = {
      ...(deleting ? { deleting } : {}),
      ...(step ? { step } : {}),
      ...(reading ? {} : { unreachable: true }),
    };
    if (told !== JSON.stringify(wait)) {
      told = JSON.stringify(wait);
      // Showing it is best effort: a failed save must not end the wait.
      await (async () => options.onWait?.(wait))().catch(() => undefined);
    }
    await pause(Math.min(pollMs, Math.max(0, endsAt - now)), signal);
  }
}

/** The wait as one sentence for the user. `wait` may come from a newer node. */
export function deletionWaitText(machine: string, wait: DeletionWait): string {
  if (wait.sent) return `Waiting for ${machine}.`;
  if (wait.unreachable) return `${machine} does not answer. Asking again until it does.`;
  if (isEnvironmentDeletionStep(wait.step))
    return `Still being deleted: ${environmentDeletionStepLabel(wait.step)}.`;
  return wait.deleting ? "Still being deleted." : `Asking ${machine} whether it is being deleted.`;
}
