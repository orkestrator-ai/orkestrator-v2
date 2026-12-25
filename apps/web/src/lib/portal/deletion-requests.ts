import { actionKey } from "./action-request-key";
import type { ActionRequestDecision } from "./action-requests";
import { resolveNodeActionRequest, type NodeActionRequestView } from "./portal-store";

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
  blocked: Array<{ request: NodeActionRequestView; reason: string; rows: DeletionRow[] }>;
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

function statusLabels(targets: DeletionTarget[]): Pick<DeletionRow, "warnings" | "skipped"> {
  const previews = targets.flatMap((target) => target.deletion ?? []);
  const verified = previews.filter((preview) => !preview.unavailable);
  if (!verified.length && previews.length < targets.length) return { warnings: ["Status unknown"] };
  const shown = verified.length ? verified : previews;
  // Two requests can have read it at different times: show every warning.
  return {
    warnings: [
      shown.some((preview) => preview.running) ? "Running" : "",
      shown.some((preview) => preview.uncommitted)
        ? "Uncommitted changes"
        : shown.some((preview) => preview.uncommitted === null)
          ? "Git status unknown"
          : "",
      shown.some((preview) => preview.openPr) ? "Open PR" : "",
    ].filter(Boolean),
    ...(verified.length ? {} : { skipped: previews[0]!.unavailable }),
  };
}

function deletionRows(requests: NodeActionRequestView[], names: DeletionNames): DeletionRow[] {
  const byKey = new Map<
    string,
    Array<{ request: NodeActionRequestView; target: DeletionTarget }>
  >();
  for (const request of requests) {
    for (const target of request.targets) {
      const key = targetKey(request, target);
      byKey.set(key, [...(byKey.get(key) ?? []), { request, target }]);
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
      ...statusLabels(entries.map((entry) => entry.target)),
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
  const rows = deletionRows(approvable, names);
  return {
    approvable,
    rows,
    count: rows.filter((row) => !row.skipped).length,
    blocked: requests.flatMap((request) => {
      const reason = rejectOnlyReason(request);
      return reason === null ? [] : [{ request, reason, rows: deletionRows([request], names) }];
    }),
  };
}

export interface DeletionOutcome {
  row: DeletionRow;
  /** `pending` while a request that names it is still running. */
  status: "pending" | "deleted" | "failed" | "unknown";
  reason?: string;
}

type TargetResult = Pick<DeletionOutcome, "status" | "reason">;

function targetResult(target: DeletionTarget, resolved: NodeActionRequestView): TargetResult {
  const { state, result } = resolved;
  if (result?.deletions) {
    const entry = result.deletions.find(
      (deletion) =>
        deletion.nodeId === target.nodeId && deletion.environmentId === target.environmentId,
    );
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

/** At most this many approvals run at once for one machine's environments. */
const PER_MACHINE = 4;

/** Runs jobs of one key at most `limit` at a time; other keys never wait for them. */
function createLanes(limit: number) {
  const lanes = new Map<string, { active: number; waiting: Array<() => void> }>();
  return async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const lane = lanes.get(key) ?? { active: 0, waiting: [] };
    lanes.set(key, lane);
    // A finished job hands its place over, so `active` does not change then.
    if (lane.active < limit) lane.active += 1;
    else await new Promise<void>((resolve) => lane.waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = lane.waiting.shift();
      if (next) next();
      else lane.active -= 1;
    }
  };
}

function laneKey(request: NodeActionRequestView): string {
  const machines = Array.from(new Set(request.targets.map((target) => target.nodeId)));
  return JSON.stringify([request.owner, machines.sort((a, b) => a.localeCompare(b))]);
}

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

/**
 * Approve every reviewed request on its own machine. They run side by side,
 * so a slow or failing machine holds up nothing else; only requests that name
 * the same environment follow each other, so it is deleted once. Reports the
 * outcomes so far after each request, and returns the final ones (none when
 * no request was still listed). Never rejects.
 */
export async function approveDeletions(
  review: Pick<DeletionReview, "approvable" | "rows">,
  dismiss: Dismiss,
  onProgress: (outcomes: DeletionOutcome[]) => void,
): Promise<DeletionOutcome[]> {
  const claimed = claim(review.approvable, dismiss);
  const results = new Map<string, Array<TargetResult | null>>();
  for (const { request } of claimed) {
    for (const target of request.targets) {
      const key = targetKey(request, target);
      results.set(key, [...(results.get(key) ?? []), null]);
    }
  }
  const outcomes = () =>
    review.rows.flatMap((row): DeletionOutcome[] => {
      const found = results.get(row.key);
      if (!found) return [];
      const settled = found.filter((result) => result !== null);
      return [
        { row, ...(settled.length < found.length ? { status: "pending" } : combined(settled)) },
      ];
    });
  const record = (request: NodeActionRequestView, result: (t: DeletionTarget) => TargetResult) => {
    for (const target of request.targets) {
      const found = results.get(targetKey(request, target))!;
      found[found.indexOf(null)] = result(target);
    }
  };

  const inLane = createLanes(PER_MACHINE);
  const lastFor = new Map<string, Promise<void>>();
  const runs = claimed.map(({ request, handle }) => {
    const keys = request.targets.map((target) => targetKey(request, target));
    const earlier = keys.flatMap((key) => lastFor.get(key) ?? []);
    const run = Promise.all(earlier).then(() =>
      inLane(laneKey(request), async () => {
        try {
          const resolved = await resolveNodeActionRequest(
            request.requestId,
            "approve",
            undefined,
            request.owner,
          );
          record(request, (target) => targetResult(target, resolved));
        } catch (error) {
          // A lost reply looks like a refusal here, so neither is claimed.
          record(request, () => ({ status: "unknown", reason: errorText(error) }));
        } finally {
          handle.finish();
          onProgress(outcomes());
        }
      }),
    );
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
