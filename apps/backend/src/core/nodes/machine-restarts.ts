import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  isActiveHostUpdateJob,
  isHostMaintenanceSnapshot,
  type HostMaintenanceSnapshot,
  type HostRestartImpact,
} from "@orkestrator/protocol/host-maintenance";
import {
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
   * machine has it. `not-back`: it stopped answering and did not return.
   */
  state: "waiting" | "asking" | "asked" | "restarted" | "failed" | "not-back" | "not-attempted";
  /** What a restart would have interrupted when it was asked for; null when unreadable. */
  impact?: HostRestartImpact | null;
  fromStartedAt?: string;
  byHand?: string;
  /** How far the machine said it is. */
  phase?: HostRestartJobState;
  /** Since when it has not answered, without a break. */
  silentSince?: string;
  /** What came back. */
  startedAt?: string;
  version?: string;
  message?: string;
}

export interface MachineRestarts {
  /** The user confirmed that running work is interrupted. Otherwise each waits for idle. */
  now: boolean;
  /** In the order of the request's targets. */
  machines: MachineRestartProgress[];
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

/** Why a machine cannot be asked to restart now, in words for the user; null when it can. */
export function machineRestartRefusal(
  snapshot: HostMaintenanceSnapshot,
  now: boolean,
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
  // Interrupting work replaces a restart that still waits for it.
  if (isActiveHostRestart(restart.job) && !(now && isCancellableHostRestart(restart.job))) {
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
  now: boolean;
  invoke: MachineInvoke;
  at: number;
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

function afterAnswer(
  entry: MachineRestartProgress,
  job: HostRestartJob | null,
): MachineRestartProgress {
  if (job?.state === "failed") {
    return fail(entry, `${job.error ?? "The restart failed."}${byHandSentence(entry.byHand)}`);
  }
  if (job?.state === "cancelled") return fail(entry, "The restart was cancelled.");
  return { ...entry, state: "asked", ...(job ? { phase: job.state } : {}) };
}

async function ask(entry: MachineRestartProgress, step: Step): Promise<MachineRestartProgress> {
  const key = keyOf(step.requestId, entry.nodeId);
  try {
    const answer = await step.invoke(
      entry.nodeId,
      "request_host_restart",
      { requestId: key, drain: step.now ? "now" : "when-idle" },
      key,
    );
    return afterAnswer(entry, jobOf(answer));
  } catch (error) {
    if (unanswered(error)) return silent(entry, step.at);
    return fail(
      entry,
      incompatibility(error, "request_host_restart")
        ? "Its version of Orkestrator cannot be asked to restart."
        : text(error),
    );
  }
}

/** One look at a machine, and what follows from it. Saves before it asks. */
async function advance(
  previous: MachineRestartProgress,
  step: Step,
  save: (entry: MachineRestartProgress) => Promise<void>,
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
  const { restart } = snapshot;
  if (entry.state === "waiting") {
    const refusal = machineRestartRefusal(snapshot, step.now);
    if (refusal || !restart) return fail(entry, refusal ?? "It cannot be asked to restart.");
    const asking: MachineRestartProgress = {
      ...entry,
      state: "asking",
      fromStartedAt: restart.startedAt,
      ...(restart.byHand ? { byHand: restart.byHand } : {}),
    };
    if (isActiveHostRestart(restart.job)) {
      // The next look finds it cancelled, or begun meanwhile.
      await step
        .invoke(entry.nodeId, "cancel_host_restart", { jobId: restart.job!.id })
        .catch(() => undefined);
      return entry;
    }
    await save(asking);
    return ask(asking, step);
  }
  if (restart && restart.startedAt !== entry.fromStartedAt) {
    return {
      ...entry,
      state: "restarted",
      startedAt: restart.startedAt,
      version: snapshot.version,
    };
  }
  if (restart?.job?.requestId === keyOf(step.requestId, entry.nodeId)) {
    return afterAnswer(entry, restart.job);
  }
  // The request did not arrive, or a later one took its place; its own answer says which.
  return ask(entry, step);
}

function describe(entry: MachineRestartProgress, name: string): string {
  switch (entry.state) {
    case "restarted":
      return `${name}: restarted, running since ${entry.startedAt} on version ${entry.version}.`;
    case "not-attempted":
      return `${name}: not restarted, because an earlier machine did not come back.`;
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

/** A line per machine, in request order. */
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
  deps: { invoke: MachineInvoke; now(): number },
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
  const summary = () =>
    describeMachineRestarts({ ...request, machineRestarts: { ...plan, machines } }).join("\n");
  for (let index = 0; index < machines.length; index += 1) {
    const entry = machines[index]!;
    if (FINAL.has(entry.state)) continue;
    const next = await advance(
      entry,
      { requestId: request.requestId, now: plan.now, invoke: deps.invoke, at: deps.now() },
      (saved) => save(index, saved),
    );
    await save(index, next);
    if (next.state === "not-back") {
      // Something is wrong with it, or with what they share: leave the others running.
      for (let rest = index + 1; rest < machines.length; rest += 1) {
        await save(rest, { ...machines[rest]!, state: "not-attempted" });
      }
      break;
    }
    if (FINAL.has(next.state)) continue;
    return {
      code: "restarting",
      message: summary(),
      retryAfterMs: next.phase === "waiting-for-idle" ? IDLE_POLL_MS : POLL_MS,
    };
  }
  const restarted = machines.filter((entry) => entry.state === "restarted").length;
  return {
    code: restarted === machines.length ? "restarted" : "not-all-restarted",
    message: summary(),
    failed: restarted !== machines.length,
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
