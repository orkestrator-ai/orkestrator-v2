import type { EnvironmentWork } from "@orkestrator/protocol/contract/domains/environments";
import { setEnvironmentCreateNotice } from "@/stores/environmentCreateStore";
import type { Environment } from "@/types";

/**
 * Rehydrates owner-managed environment work after a reload, a reconnect or
 * on a client that never issued the request. Each authoritative environment
 * list the window installs is checked against the owner's latest recorded
 * work, and a recorded failure is shown on the environment's row with its
 * stage and cause. Nothing here sends a mutation.
 */

type WorkReader = {
  listEnvironmentWork?: (ids: readonly string[]) => Promise<readonly EnvironmentWork[] | null>;
};

/** Bounds (AGENTS.md invariant 11): one entry per observed environment. */
const MAX_OBSERVED = 2_048;
const MAX_PER_READ = 128;
const observed = new Map<string, string>();

function signature(environment: Environment): string {
  return [
    environment.status,
    environment.setupPhase ?? "",
    environment.startupAgentSession?.status ?? "",
    environment.pendingAgentLaunch ? "pending" : "",
  ].join("|");
}

/** Environments whose owner-side work may hold a failure the row does not show yet. */
function worthObserving(environment: Environment): boolean {
  return (
    environment.status === "error" ||
    (environment.ownerManagedLaunch === true &&
      (environment.status !== "running" ||
        environment.startupAgentSession?.status === "error" ||
        environment.setupPhase === "failed"))
  );
}

function noticeTitle(work: EnvironmentWork): string {
  if (work.kind === "create" || work.kind === "fork") return "Startup failed";
  return `${work.kind[0]!.toUpperCase()}${work.kind.slice(1)} failed`;
}

const FAILED = new Set(["failed", "interrupted", "cancelled", "partial"]);

export function isFailedWork(work: EnvironmentWork): boolean {
  return work.actions.includes("review") || FAILED.has(work.state);
}

/** Reads the owner's latest work for changed environments and surfaces failures. */
export async function observeEnvironmentWork(
  api: WorkReader,
  environments: readonly Environment[],
): Promise<void> {
  if (typeof api.listEnvironmentWork !== "function") return;
  const due = environments
    .filter(
      (environment) =>
        worthObserving(environment) && observed.get(environment.id) !== signature(environment),
    )
    .slice(0, MAX_PER_READ);
  if (!due.length) return;
  for (const environment of due) {
    observed.delete(environment.id);
    observed.set(environment.id, signature(environment));
  }
  while (observed.size > MAX_OBSERVED) observed.delete(observed.keys().next().value!);
  let operations: readonly EnvironmentWork[] | null;
  try {
    operations = await api.listEnvironmentWork(due.map((environment) => environment.id));
  } catch {
    // A failed read is retried when the next list arrives.
    for (const environment of due) observed.delete(environment.id);
    return;
  }
  for (const work of operations ?? []) {
    if (!work.environmentId || !isFailedWork(work)) continue;
    setEnvironmentCreateNotice(work.environmentId, {
      title: noticeTitle(work),
      description: `Stopped during ${work.stage}. ${work.failure ?? "Review the environment."}`,
    });
  }
}

/** Tests only. */
export function resetObservedEnvironmentWork(): void {
  observed.clear();
}
