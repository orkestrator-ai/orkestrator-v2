import type { DeletionWait } from "@orkestrator/protocol/environment-deletion-follow";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { actionKey, NODE_ACTION_REQUESTS_CHANGED_EVENT } from "./action-request-key";
import type { ActionRequestDecision } from "./action-requests";
import {
  readNodeActionRequest,
  resolveNodeActionRequest,
  type NodeActionRequestView,
} from "./portal-store";

/**
 * Every pending deletion request as one review, and one decision sent to each
 * of them on the machine that holds it. Loaded with the deletion popup.
 */

type DeletionTarget = NodeActionRequestView["targets"][number];

/** One environment, however many requests name it. */
export interface DeletionRow {
  key: string;
  name: string;
  projectName?: string;
  nodeName: string;
  /** Status labels as of the request. */
  warnings: string[];
  /** No request can delete it: its owner could not verify it for review. */
  skipped?: string;
  reasons: string[];
}

export interface DeletionReview {
  /** The requests one approval covers. */
  approvable: NodeActionRequestView[];
  /** Their environments, each listed once, in the order they were asked for. */
  rows: DeletionRow[];
  /** How many of `rows` an approval deletes. */
  count: number;
  /** Requests that can only be rejected, with the reason. */
  blocked: Array<{
    request: NodeActionRequestView;
    reason: string;
    /** Its environments that no row before it lists. */
    rows: DeletionRow[];
    /** The rows, here or in an earlier blocked request, that list the others. */
    listed: DeletionRow[];
  }>;
}

/** Names the window knows, for a record from before its owner sent them. */
export interface DeletionNames {
  machine(nodeId: string): string | undefined;
  /** The coordinator's project on the machine that holds the request. */
  project(request: NodeActionRequestView): string | undefined;
}

function targetKey(request: NodeActionRequestView, target: DeletionTarget): string {
  // Without an environment ID nothing can match it to another request.
  return JSON.stringify(
    target.environmentId
      ? [target.nodeId, target.environmentId]
      : [actionKey(request), request.targets.indexOf(target)],
  );
}

/** Its owner could not verify it for review, so an approval skips it. */
const isSkipped = (target: DeletionTarget) => !!target.deletion?.unavailable;

/** `others`: what requests listed elsewhere read of the same environment. */
function statusLabels(
  targets: DeletionTarget[],
  others: DeletionTarget[],
): Pick<DeletionRow, "warnings" | "skipped"> {
  const skipped = targets.every(isSkipped) ? targets[0]!.deletion!.unavailable : undefined;
  // Two requests can have read it at different times: show every warning.
  const shown = [
    ...targets.filter((target) => skipped || !isSkipped(target)),
    ...others.filter((target) => !isSkipped(target)),
  ].flatMap((target) => target.deletion ?? []);
  return {
    warnings: [
      shown.some((preview) => preview.running) ? "Running" : "",
      shown.some((preview) => preview.uncommitted)
        ? "Uncommitted changes"
        : shown.some((preview) => preview.uncommitted === null)
          ? "Git status unknown"
          : "",
      shown.some((preview) => preview.openPr) ? "Open PR" : "",
      // Its owner checks nothing before this deletion, whatever another request read.
      targets.some((target) => !target.deletion) ? "Status unknown" : "",
    ].filter(Boolean),
    ...(skipped ? { skipped } : {}),
  };
}

/** One row for each environment `requests` name; `all` adds the warnings other requests read. */
function deletionRows(
  requests: NodeActionRequestView[],
  all: NodeActionRequestView[],
  names: DeletionNames,
): DeletionRow[] {
  const byKey = new Map<
    string,
    Array<{ request: NodeActionRequestView; target: DeletionTarget }>
  >();
  const others = new Map<string, DeletionTarget[]>();
  for (const request of all) {
    for (const target of request.targets) {
      const key = targetKey(request, target);
      if (requests.includes(request))
        byKey.set(key, [...(byKey.get(key) ?? []), { request, target }]);
      else others.set(key, [...(others.get(key) ?? []), target]);
    }
  }
  return Array.from(byKey, ([key, entries]) => {
    const { target } = entries[0]!;
    const projectName =
      entries.map((entry) => entry.target.projectName).find(Boolean) ??
      entries.map((entry) => names.project(entry.request)).find(Boolean);
    return {
      key,
      name:
        entries.map((entry) => entry.target.environmentName).find(Boolean) ??
        target.environmentId ??
        "Unnamed environment",
      ...(projectName ? { projectName } : {}),
      nodeName: names.machine(target.nodeId) ?? target.nodeName,
      ...statusLabels(
        entries.map((entry) => entry.target),
        others.get(key) ?? [],
      ),
      reasons: Array.from(new Set(entries.flatMap((entry) => entry.request.reason ?? []))),
    };
  });
}

/** Why a request can only be rejected, or null. */
function rejectOnlyReason(request: NodeActionRequestView): string | null {
  if (request.approvalUnavailable) return request.approvalUnavailable;
  // An approval would skip every environment it names.
  const reasons = request.targets.map((target) => target.deletion?.unavailable);
  if (!reasons.every(Boolean)) return null;
  return `${Array.from(new Set(reasons)).join(" ")} Reject it, then ask the Coordinator again.`;
}

export function reviewDeletions(
  requests: NodeActionRequestView[],
  names: DeletionNames,
): DeletionReview {
  const approvable = requests.filter((request) => rejectOnlyReason(request) === null);
  const rows = deletionRows(approvable, requests, names);
  // An environment has one row in the whole review; a later request points at it.
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return {
    approvable,
    rows,
    count: rows.filter((row) => !row.skipped).length,
    blocked: requests.flatMap((request) => {
      const reason = rejectOnlyReason(request);
      if (reason === null) return [];
      const named = deletionRows([request], requests, names);
      const listed = named.flatMap((row) => byKey.get(row.key) ?? []);
      const fresh = named.filter((row) => !byKey.has(row.key));
      for (const row of fresh) byKey.set(row.key, row);
      return [{ request, reason, rows: fresh, listed }];
    }),
  };
}

export interface DeletionOutcome {
  row: DeletionRow;
  /** `pending` while a request that names it is still running. */
  status: "pending" | "deleted" | "failed" | "unknown";
  reason?: string;
  /** With `pending`: its machine did not answer the deletion and is asked how far it is. */
  wait?: DeletionWait;
}

type TargetResult = Pick<DeletionOutcome, "status" | "reason">;

const deletionEntry = ({ result }: NodeActionRequestView, target: DeletionTarget) =>
  result?.deletions?.find(
    (deletion) =>
      deletion.nodeId === target.nodeId && deletion.environmentId === target.environmentId,
  );

function targetResult(target: DeletionTarget, resolved: NodeActionRequestView): TargetResult {
  const { state, result } = resolved;
  if (result?.deletions) {
    const entry = deletionEntry(resolved, target);
    if (entry?.status === "deleted") return { status: "deleted" };
    return {
      status: !entry || entry.status === "outcome-unknown" ? "unknown" : "failed",
      reason: entry?.reason ?? (entry ? "Nothing was deleted." : "Its result was not reported."),
    };
  }
  if (state === "executed") return { status: "deleted" };
  if (state === "stale") return { status: "failed", reason: "It had already been deleted." };
  return {
    status: state === "failed" ? "failed" : "unknown",
    reason: result?.message ?? `The request is ${state}.`,
  };
}

/** The best result wins: a second request finds the environment already gone. */
function combined(results: TargetResult[]): TargetResult {
  return (
    results.find((result) => result.status === "deleted") ??
    results.find((result) => result.status === "unknown") ??
    results[0]!
  );
}

/**
 * An approval holds its HTTP request open until its deletions finish, or for
 * a few seconds when they take longer (`detach`; an older node holds it to the
 * end). A plain-HTTP browser allows about six connections per origin and the
 * window's event streams hold two or more (docs/architecture/remote-gateway.md,
 * "Browser connection capacity"), so the window has at most this many open.
 */
const MAX_APPROVALS = 2;

/** Lets go of a place early; both are safe to repeat. */
interface Slot {
  /** The job holds no connection any more. */
  detach(): void;
  /** The job has nothing left to do on this machine. */
  free(machine: string): void;
}

/**
 * Runs one job at a time for each machine and has `limit` connections open in
 * all. Machines take turns: a free place goes to the job whose machines have
 * waited longest.
 */
function createSlots(limit: number) {
  const busy = new Set<string>();
  const lastStart = new Map<string, number>();
  let active = 0;
  let starts = 0;
  let waiting: Array<{ machines: string[]; start: () => void }> = [];
  const startNext = () => {
    while (active < limit) {
      const last = (job: { machines: string[] }) =>
        Math.max(0, ...job.machines.map((machine) => lastStart.get(machine) ?? 0));
      const [job] = waiting
        .filter(({ machines }) => !machines.some((machine) => busy.has(machine)))
        .sort((a, b) => last(a) - last(b));
      if (!job) return;
      waiting = waiting.filter((entry) => entry !== job);
      active += 1;
      starts += 1;
      for (const machine of job.machines) {
        busy.add(machine);
        lastStart.set(machine, starts);
      }
      job.start();
    }
  };
  return async <T>(machines: string[], run: (slot: Slot) => Promise<T>): Promise<T> => {
    await new Promise<void>((start) => {
      waiting.push({ machines, start });
      startNext();
    });
    const held = new Set(machines);
    let connected = true;
    const slot: Slot = {
      detach() {
        if (!connected) return;
        connected = false;
        active -= 1;
        startNext();
      },
      free(machine) {
        if (!held.delete(machine)) return;
        busy.delete(machine);
        startNext();
      },
    };
    try {
      return await run(slot);
    } finally {
      for (const machine of machines) slot.free(machine);
      slot.detach();
    }
  };
}

/** Shared by every press in this window: a later popup's approvals wait their turn too. */
const inSlot = createSlots(MAX_APPROVALS);

/** The machines an approval deletes on; a skipped environment uses none. */
function machinesOf(request: NodeActionRequestView): string[] {
  const targets = request.targets.filter((target) => !isSkipped(target));
  return Array.from(new Set(targets.map((target) => target.nodeId)));
}

/** An older owner's record, or one it could not read: it checks nothing before deleting. */
const isUnchecked = (request: NodeActionRequestView) =>
  request.targets.some((target) => !target.deletion);

type Dismiss = (request: NodeActionRequestView) => ActionRequestDecision | undefined;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Take the requests out of the queue. One that is no longer listed was
 * decided or expired meanwhile, and gets no decision from here.
 */
function claim(requests: NodeActionRequestView[], dismiss: Dismiss) {
  return requests.flatMap((request) => {
    const handle = dismiss(request);
    return handle ? [{ request, handle }] : [];
  });
}

/** A change is announced by its owner; this only covers a missed announcement. */
const REREAD_MS = 10_000;
/** How long an owner may leave every read unanswered. */
const OWNER_SILENT_MS = 60 * 60_000;

/**
 * Read an approved request until it has its outcome, with short reads that
 * hold no connection. `onProgress` gets each record read before that. The
 * owner ends every request by itself, so this gives up only on a silent owner.
 */
async function followRequest(
  { requestId, owner }: NodeActionRequestView,
  onProgress: (record: NodeActionRequestView) => void,
): Promise<NodeActionRequestView> {
  let changed = false;
  let wake = () => {};
  const announce = () => {
    changed = true;
    wake();
  };
  const subscriber = {
    events: [NODE_ACTION_REQUESTS_CHANGED_EVENT],
    onEvent: announce,
    onResync: announce,
  };
  const unsubscribe = owner
    ? subscribeNodeEvents(owner, subscriber)
    : subscribeCommandNodeEvents(subscriber);
  try {
    let answeredAt = Date.now();
    for (;;) {
      changed = false;
      const record = await readNodeActionRequest(requestId, owner).catch(() => undefined);
      if (record === null) throw new Error("Its request is no longer recorded.");
      if (record) {
        if (record.state !== "approved") return record;
        answeredAt = Date.now();
        onProgress(record);
      } else if (Date.now() - answeredAt > OWNER_SILENT_MS)
        throw new Error("The machine that holds the request does not answer.");
      if (changed) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REREAD_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    unsubscribe();
  }
}

/** What one request knows of one environment it names. */
interface TargetState {
  request: NodeActionRequestView;
  target: DeletionTarget;
  result?: TargetResult;
  /** Its place among the results: the first one gives the reason. */
  settledAs?: number;
  wait?: DeletionWait;
}

/**
 * Approve every reviewed request on its own machine, a few at a time, so a
 * slow or failing machine holds up nothing else (`createSlots`). Requests that
 * would delete the same environment follow each other, so it is deleted once,
 * and one its owner checks first goes before one it does not: when the check
 * refuses the deletion, the unchecked request is not sent and stays pending.
 * One that takes longer is followed by reading it. Reports the outcomes so far
 * on every change, and returns the final ones (none when no request was still
 * listed). Never rejects.
 */
export async function approveDeletions(
  review: Pick<DeletionReview, "approvable" | "rows">,
  dismiss: Dismiss,
  onProgress: (outcomes: DeletionOutcome[]) => void,
): Promise<DeletionOutcome[]> {
  const claimed = claim(review.approvable, dismiss);
  const states = new Map<string, TargetState[]>();
  for (const { request } of claimed) {
    for (const target of request.targets) {
      const key = targetKey(request, target);
      states.set(key, [...(states.get(key) ?? []), { request, target }]);
    }
  }
  const outcomes = () =>
    review.rows.flatMap((row): DeletionOutcome[] => {
      const found = states.get(row.key);
      if (!found) return [];
      const settled = found
        .filter((state) => state.result)
        // A request that skips it says least about it, so its reason comes last.
        .sort(
          (a, b) =>
            Number(isSkipped(a.target)) - Number(isSkipped(b.target)) ||
            (a.settledAs ?? 0) - (b.settledAs ?? 0),
        )
        .flatMap(({ result }) => result ?? []);
      if (settled.length === found.length) return [{ row, ...combined(settled) }];
      const wait = found.find((entry) => !entry.result && entry.wait)?.wait;
      return [{ row, status: "pending", ...(wait ? { wait } : {}) }];
    });
  /** Whether a checked request deleted the environment, once one was answered. */
  const checked = new Map<string, boolean>();
  const statesOf = (request: NodeActionRequestView) =>
    request.targets.map((target) => {
      const key = targetKey(request, target);
      return { key, state: states.get(key)!.find((entry) => entry.target === target)! };
    });
  let settledCount = 0;
  const settle = (key: string, state: TargetState, result: TargetResult) => {
    state.result = result;
    state.settledAs ??= settledCount++;
    if (state.target.deletion && !isSkipped(state.target))
      checked.set(key, checked.get(key) === true || result.status === "deleted");
  };
  const record = (request: NodeActionRequestView, result: (t: DeletionTarget) => TargetResult) => {
    for (const { key, state } of statesOf(request)) settle(key, state, result(state.target));
  };

  /** What a request that still runs knows already. */
  const note = (request: NodeActionRequestView, running: NodeActionRequestView, slot: Slot) => {
    const own = statesOf(request);
    for (const { key, state } of own) {
      const entry = deletionEntry(running, state.target);
      state.wait = entry?.waiting;
      if (entry && !entry.waiting && entry.status !== "not-attempted")
        settle(key, state, targetResult(state.target, running));
    }
    // The next request for a machine need not wait for one that is finished
    // there, nor for one that waits until the machine is back.
    for (const machine of machinesOf(request)) {
      const there = own.filter(({ state }) => state.target.nodeId === machine);
      if (there.every(({ state }) => state.result ?? state.wait?.unreachable)) slot.free(machine);
    }
    onProgress(outcomes());
  };
  const send = async (request: NodeActionRequestView, slot: Slot) => {
    const { requestId, owner } = request;
    try {
      let resolved = await resolveNodeActionRequest(
        requestId,
        "approve",
        undefined,
        owner,
        true,
      ).catch(async (error: unknown) => {
        // A lost reply looks like a refusal here. The request says which it is.
        const stored = await readNodeActionRequest(requestId, owner).catch(() => null);
        if (!stored || stored.state === "pending") throw error;
        return stored;
      });
      if (resolved.state === "approved") {
        slot.detach();
        note(request, resolved, slot);
        resolved = await followRequest(request, (running) => note(request, running, slot));
      }
      record(request, (target) => targetResult(target, resolved));
    } catch (error) {
      record(request, () => ({ status: "unknown", reason: errorText(error) }));
    }
  };

  const lastFor = new Map<string, Promise<void>>();
  const ordered = [
    ...claimed.filter(({ request }) => !isUnchecked(request)),
    ...claimed.filter(({ request }) => isUnchecked(request)),
  ];
  const runs = ordered.map(({ request, handle }) => {
    // One that skips an environment writes nothing there and waits for nobody.
    const keys = request.targets
      .filter((target) => !isSkipped(target))
      .map((target) => targetKey(request, target));
    const earlier = keys.flatMap((key) => lastFor.get(key) ?? []);
    const run = Promise.all(earlier).then(async () => {
      if (isUnchecked(request) && keys.some((key) => checked.get(key) === false))
        record(request, () => ({
          status: "failed",
          reason: "Not sent, because another request to delete it was not carried out.",
        }));
      else await inSlot(machinesOf(request), (slot) => send(request, slot));
      handle.finish();
      onProgress(outcomes());
    });
    for (const key of keys) lastFor.set(key, run);
    return run;
  });
  await Promise.all(runs);
  return outcomes();
}

/** Reject every request on its own machine. Returns the ones that could not be. */
export async function rejectDeletions(
  requests: NodeActionRequestView[],
  dismiss: Dismiss,
): Promise<Array<{ request: NodeActionRequestView; reason: string }>> {
  const failures = await Promise.all(
    claim(requests, dismiss).map(async ({ request, handle }) => {
      try {
        await resolveNodeActionRequest(request.requestId, "reject", undefined, request.owner);
        return [];
      } catch (error) {
        return [{ request, reason: errorText(error) }];
      } finally {
        handle.finish();
      }
    }),
  );
  return failures.flat();
}
