import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  HOST_UPDATE_IDLE_WAIT,
  isActiveHostUpdateJob,
  isHostMaintenanceSnapshot,
  type HostMaintenanceSnapshot,
  type HostRestartImpact,
} from "@orkestrator/protocol/host-maintenance";
import {
  asSentence,
  HOST_RESTART_RETURN_MS,
  isActiveHostRestart,
  isCancellableHostRestart,
  type HostRestartJob,
  type HostRestartJobState,
} from "@orkestrator/protocol/host-restart";
import type {
  NodeActionExecutorHooks,
  NodeActionExecutorOutcome,
  NodeActionRequest,
} from "./node-action-requests.js";
import { NodeOutcomeUnknownError } from "./node-link.js";

/**
 * Restarts Orkestrator on the machines of a `restart-machines` request, one
 * after another, the machine this runs on last.
 *
 * The request is the durable record: each machine's progress is saved before
 * anything is sent to it, so the run goes on in the next process after this
 * machine restarted itself. Every machine is asked with a key of its own,
 * which its backend remembers, so a lost answer is asked again and never
 * restarts it twice. A machine counts as restarted only when it answers with
 * another start time. See `docs/architecture/host-updates.md`.
 */

export interface MachineRestartProgress {
  nodeId: string;
  /**
   * `asking`: the request is being sent, and may have arrived. `asked`: the
   * machine has it. `not-back`: whether it restarts is not known, or it did
   * not return.
   */
  state: "waiting" | "asking" | "asked" | "restarted" | "failed" | "not-back" | "not-attempted";
  /** What a restart would have interrupted when it was asked for; null when unreadable. */
  impact?: HostRestartImpact | null;
  /** The user confirmed that the work in `impact` is interrupted. Otherwise it waits for idle. */
  now?: true;
  /** With `now`: the restart that waited there when the user was asked, and the process it is of. */
  replaces?: { jobId: string; fromStartedAt: string };
  /** The restart to replace had already begun, so its outcome is this machine's. */
  follows?: true;
  fromStartedAt?: string;
  byHand?: string;
  /** How far the machine said it is. */
  phase?: HostRestartJobState;
  /** Since when it says so. */
  phaseSince?: string;
  /** Since when it answers, but does not confirm what it is asked. */
  unconfirmedSince?: string;
  /** Since when it has not answered, without a break. */
  silentSince?: string;
  /** What came back. */
  startedAt?: string;
  version?: string;
  message?: string;
}

export interface MachineRestarts {
  /** In the order of the request's targets. */
  machines: MachineRestartProgress[];
  /** Named by the user too, but not asked, and why. */
  refused?: Array<{ name: string; reason: string }>;
}

export type MachineInvoke = (
  nodeId: string,
  command: string,
  args: Record<string, unknown>,
  requestKey?: string,
) => Promise<unknown>;

/** A machine that answers nothing before it was asked: a short break in the link, or gone. */
const CONNECT_GRACE_MS = 60_000;
const POLL_MS = 3_000;
const IDLE_POLL_MS = 15_000;
const FINAL: ReadonlySet<MachineRestartProgress["state"]> = new Set([
  "restarted",
  "failed",
  "not-back",
  "not-attempted",
]);

const byHandSentence = (byHand: string | null | undefined) =>
  byHand ? ` To restart it by hand: ${byHand}` : "";

/**
 * Why a machine cannot be asked to restart now, in words for the user; null
 * when it can. `replaces`: a restart that still waits there may be replaced.
 */
export function machineRestartRefusal(
  snapshot: HostMaintenanceSnapshot,
  replaces: boolean,
): string | null {
  const { restart, job } = snapshot;
  if (!restart) {
    return `It runs Orkestrator ${snapshot.version}, which cannot be asked to restart. Update it in Settings (an update restarts it too), or restart it by hand.`;
  }
  if (!restart.available) {
    return `${restart.reason ?? "It cannot restart itself."}${byHandSentence(restart.byHand)}`;
  }
  if (isActiveHostUpdateJob(job)) {
    return "An update is in progress there, which restarts it anyway.";
  }
  if (isActiveHostRestart(restart.job) && !(replaces && isCancellableHostRestart(restart.job))) {
    return restart.job?.state === "restarting"
      ? "It is already restarting."
      : "A restart is already waiting there for its work to end.";
  }
  return null;
}

/** The machine's key for one request: the same for every repeat, and no other request's. */
function keyOf(requestId: string, nodeId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([requestId, nodeId]))
    .digest("hex");
  return `machine-restart:${digest}`;
}

function jobOf(answer: unknown): HostRestartJob | null {
  const job = (answer as { job?: HostRestartJob } | null)?.job;
  return job && typeof job.state === "string" ? job : null;
}

function text(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

/** No answer, as against an answer that refuses. */
function unanswered(error: unknown): boolean {
  if (error instanceof NodeOutcomeUnknownError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "node-unavailable") return true;
  // An aborted or timed-out call, and a connection cut while the machine stops.
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

interface Step {
  requestId: string;
  invoke: MachineInvoke;
  at: number;
  /** Work that the user was not told a restart would interrupt still runs there. */
  held(nodeId: string): Promise<boolean>;
}

const iso = (at: number) => new Date(at).toISOString();
const fail = (entry: MachineRestartProgress, message: string): MachineRestartProgress => ({
  ...entry,
  state: "failed",
  message,
});

/** The entry after a call that got no answer. */
function silent(entry: MachineRestartProgress, at: number): MachineRestartProgress {
  const since = entry.silentSince ?? iso(at);
  const waited = at - Date.parse(since);
  if (entry.state === "waiting") {
    return waited < CONNECT_GRACE_MS
      ? { ...entry, silentSince: since }
      : fail(entry, "It is not connected, so it was not asked to restart.");
  }
  if (waited < HOST_RESTART_RETURN_MS) return { ...entry, silentSince: since };
  return {
    ...entry,
    silentSince: since,
    state: "not-back",
    message: `It was asked to restart, stopped answering and has not come back in ${HOST_RESTART_RETURN_MS / 60_000} minutes.${byHandSentence(entry.byHand)}`,
  };
}

const RETURN_MINUTES = HOST_RESTART_RETURN_MS / 60_000;

function restarted(
  entry: MachineRestartProgress,
  startedAt: string | null,
  version: string | null,
): MachineRestartProgress {
  return {
    ...entry,
    state: "restarted",
    ...(startedAt ? { startedAt } : {}),
    ...(version ? { version } : {}),
  };
}

/** The entry after a machine that can be read did not confirm what it was asked. */
function unconfirmed(entry: MachineRestartProgress, at: number): MachineRestartProgress {
  const since = entry.unconfirmedSince ?? iso(at);
  if (at - Date.parse(since) < HOST_RESTART_RETURN_MS) return { ...entry, unconfirmedSince: since };
  if (entry.state === "waiting") {
    return fail(
      entry,
      `It did not confirm in ${RETURN_MINUTES} minutes that the restart waiting there was cancelled, so it was not asked for another.`,
    );
  }
  return {
    ...entry,
    state: "not-back",
    message: `It answers, but has not confirmed in ${RETURN_MINUTES} minutes that it was asked to restart.${byHandSentence(entry.byHand)}`,
  };
}

/** How long a machine may say the same about its restart. Only waiting for idle takes long. */
function phaseLimit(job: HostRestartJob): number {
  const begins = job.state === "restarting" || job.drain === "now";
  return HOST_RESTART_RETURN_MS + (begins ? 0 : HOST_UPDATE_IDLE_WAIT.maxSeconds * 1000);
}

function afterAnswer(
  previous: MachineRestartProgress,
  job: HostRestartJob | null,
  at: number,
): MachineRestartProgress {
  if (!job) return unconfirmed(previous, at);
  const { unconfirmedSince: _unconfirmedSince, ...entry } = previous;
  if (job.state === "failed") {
    return fail(
      entry,
      `${asSentence(job.error ?? "The restart failed")}${byHandSentence(entry.byHand)}`,
    );
  }
  if (job.state === "cancelled") return fail(entry, "The restart was cancelled.");
  // The same request again, after it was carried out.
  if (job.state === "succeeded") return restarted(entry, job.startedAt, job.version);
  const phaseSince = (entry.phase === job.state && entry.phaseSince) || iso(at);
  const asked: MachineRestartProgress = {
    ...entry,
    state: "asked",
    phase: job.state,
    phaseSince,
    fromStartedAt: job.fromStartedAt,
  };
  if (at - Date.parse(phaseSince) < phaseLimit(job)) return asked;
  return {
    ...asked,
    state: "not-back",
    message: `${
      job.state === "restarting"
        ? `It said that it restarts, but ${RETURN_MINUTES} minutes later the same Orkestrator still runs.`
        : "It took the request to restart, but did not begin in the time given."
    }${byHandSentence(entry.byHand)}`,
  };
}

async function ask(entry: MachineRestartProgress, step: Step): Promise<MachineRestartProgress> {
  const key = keyOf(step.requestId, entry.nodeId);
  try {
    const answer = await step.invoke(
      entry.nodeId,
      "request_host_restart",
      { requestId: key, drain: entry.now ? "now" : "when-idle" },
      key,
    );
    return afterAnswer(entry, jobOf(answer), step.at);
  } catch (error) {
    if (unanswered(error)) return unconfirmed(entry, step.at);
    return fail(
      entry,
      incompatibility(error, "request_host_restart")
        ? "Its version of Orkestrator cannot be asked to restart."
        : text(error),
    );
  }
}

type Save = (entry: MachineRestartProgress) => Promise<void>;

/** One look at a machine, and what follows from it. Saves before it asks. */
async function advance(
  previous: MachineRestartProgress,
  step: Step,
  save: Save,
  cancelRefusal?: string,
): Promise<MachineRestartProgress> {
  let snapshot: unknown;
  try {
    snapshot = await step.invoke(previous.nodeId, "get_host_maintenance", {});
  } catch (error) {
    // Once asked, a refusal (a gateway still starting) also means: not back yet.
    if (previous.state === "waiting" && !unanswered(error)) return fail(previous, text(error));
    return silent(previous, step.at);
  }
  if (!isHostMaintenanceSnapshot(snapshot)) return silent(previous, step.at);
  const { silentSince: _silentSince, ...entry } = previous;
  if (entry.state === "waiting") return begin(entry, snapshot, step, save, cancelRefusal);
  const { restart } = snapshot;
  const job = restart?.job;
  const own =
    job &&
    (job.requestId === keyOf(step.requestId, entry.nodeId) ||
      (entry.follows && job.id === entry.replaces?.jobId))
      ? job
      : null;
  // A request that only reached a later process still has its restart to come.
  const toCome = own && isActiveHostRestart(own) && own.fromStartedAt === restart?.startedAt;
  if (restart && restart.startedAt !== entry.fromStartedAt && !toCome) {
    return restarted(entry, restart.startedAt, snapshot.version);
  }
  if (own) return afterAnswer(entry, own, step.at);
  // The request did not arrive, or a later one took its place; its own answer says which.
  return ask(entry, step);
}

/**
 * Asks a machine whose turn it is, once. The user confirmed replacing one
 * restart, the one that waited there when they were asked: when it has run
 * since, the machine was restarted, and any other one is left alone.
 */
async function begin(
  entry: MachineRestartProgress,
  snapshot: HostMaintenanceSnapshot,
  step: Step,
  save: Save,
  cancelRefusal?: string,
): Promise<MachineRestartProgress> {
  const { restart } = snapshot;
  const { replaces } = entry;
  const active = restart?.job && isActiveHostRestart(restart.job) ? restart.job : null;
  const byHand = restart?.byHand ? { byHand: restart.byHand } : {};
  if (restart && replaces && restart.startedAt !== replaces.fromStartedAt) {
    return restarted(entry, restart.startedAt, snapshot.version);
  }
  const replacing = active !== null && active.id === replaces?.jobId;
  if (replacing && active.state === "restarting") {
    return afterAnswer({ ...entry, ...byHand, follows: true }, active, step.at);
  }
  const refusal = machineRestartRefusal(snapshot, replacing);
  if (refusal || !restart) return fail(entry, refusal ?? "It cannot be asked to restart.");
  if (entry.now && (await step.held(entry.nodeId))) return entry;
  if (active) {
    // Still there after the machine refused to cancel it.
    if (cancelRefusal) return fail(entry, cancelRefusal);
    try {
      await step.invoke(
        entry.nodeId,
        "cancel_host_restart",
        { jobId: active.id },
        `${keyOf(step.requestId, entry.nodeId)}:cancel`,
      );
    } catch (error) {
      if (unanswered(error)) return unconfirmed(entry, step.at);
      // It may have ended or begun meanwhile, which another look tells.
      return advance(entry, step, save, text(error));
    }
  }
  const { unconfirmedSince: _unconfirmedSince, ...known } = entry;
  // The next look finds it cancelled.
  if (active) return known;
  const asking: MachineRestartProgress = {
    ...known,
    ...byHand,
    state: "asking",
    fromStartedAt: restart.startedAt,
  };
  await save(asking);
  return ask(asking, step);
}

function describe(entry: MachineRestartProgress, name: string): string {
  switch (entry.state) {
    case "restarted":
      return `${name}: restarted, running since ${entry.startedAt} on version ${entry.version}.`;
    case "not-attempted":
      return `${name}: not restarted, because an earlier machine did not come back or did not confirm its restart.`;
    case "failed":
      return `${name}: not restarted. ${entry.message ?? ""}`.trim();
    case "not-back":
      return `${name}: ${entry.message ?? "it did not come back."}`;
    case "waiting":
      return `${name}: waiting for its turn.`;
    default:
      return entry.phase === "waiting-for-idle"
        ? `${name}: waiting for its running work to end.`
        : `${name}: restarting.`;
  }
}

/** A line per machine that is restarted, in request order. */
export function describeMachineRestarts(
  request: Pick<NodeActionRequest, "targets" | "machineRestarts">,
): string[] {
  return (request.machineRestarts?.machines ?? []).map((entry, index) =>
    describe(entry, request.targets[index]?.nodeName ?? entry.nodeId),
  );
}

/**
 * Takes the request as far as it goes without waiting. The executor of
 * `restart-machines`; it runs again after `retryAfterMs` until every machine
 * has an outcome.
 */
export async function runMachineRestarts(
  request: NodeActionRequest,
  hooks: Pick<NodeActionExecutorHooks, "machineRestarts">,
  deps: {
    invoke: MachineInvoke;
    now(): number;
    /** Whether a machine whose work may be interrupted has to wait even so. */
    held?(nodeId: string): Promise<boolean>;
  },
): Promise<NodeActionExecutorOutcome> {
  const plan = request.machineRestarts;
  if (!plan || plan.machines.length !== request.targets.length) {
    throw new Error("A restart names its machines.");
  }
  const machines = [...plan.machines];
  const save = async (index: number, entry: MachineRestartProgress) => {
    if (isDeepStrictEqual(machines[index], entry)) return;
    machines[index] = entry;
    await hooks.machineRestarts({ ...plan, machines });
  };
  /** Nothing goes on past a machine that is not known to be back: saved together with it. */
  const stopAt = async (index: number, entry: MachineRestartProgress) => {
    const stopped = machines.map((machine, other): MachineRestartProgress => {
      if (other === index) return entry;
      return other < index || FINAL.has(machine.state)
        ? machine
        : { ...machine, state: "not-attempted" };
    });
    if (isDeepStrictEqual(machines, stopped)) return;
    machines.splice(0, machines.length, ...stopped);
    await hooks.machineRestarts({ ...plan, machines });
  };
  const summary = () =>
    [
      ...describeMachineRestarts({ ...request, machineRestarts: { ...plan, machines } }),
      ...(plan.refused ?? []).map(({ name, reason }) => `${name}: not restarted. ${reason}`),
    ].join("\n");
  for (let index = 0; index < machines.length; index += 1) {
    const entry = machines[index]!;
    const next = FINAL.has(entry.state)
      ? entry
      : await advance(
          entry,
          {
            requestId: request.requestId,
            invoke: deps.invoke,
            at: deps.now(),
            held: async (nodeId) => (await deps.held?.(nodeId)) ?? false,
          },
          (saved) => save(index, saved),
        );
    if (next.state === "not-back") {
      // Something is wrong with it, or with what they share: leave the others running.
      await stopAt(index, next);
      break;
    }
    await save(index, next);
    if (FINAL.has(next.state)) continue;
    return {
      code: "restarting",
      message: summary(),
      retryAfterMs: next.phase === "waiting-for-idle" ? IDLE_POLL_MS : POLL_MS,
    };
  }
  const done = machines.filter((entry) => entry.state === "restarted").length;
  return {
    code: done === machines.length && !plan.refused?.length ? "restarted" : "not-all-restarted",
    message: summary(),
    failed: done !== machines.length,
  };
}

/** Runs unfinished restarts again when they are due; `dispose` stops it. */
export class MachineRestartTimer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dueAt = Infinity;
  private disposed = false;

  constructor(private readonly resume: () => void) {}

  after(ms: number): void {
    const at = Date.now() + ms;
    if (this.disposed || at >= this.dueAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.dueAt = Infinity;
      this.resume();
      // Past the request's own retry time, which is set after this was.
    }, ms + 50);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
