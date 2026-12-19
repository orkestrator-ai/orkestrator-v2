import { isActiveBuildPhase, type BuildPhase } from "@orkestrator/protocol/build-pipeline";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import {
  NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
  toNodeEnvironmentSummary,
  toNodeProjectSummary,
  type NodeProjectSummary,
} from "@orkestrator/protocol/node-summaries";
import { acceptanceCriteriaTally } from "@orkestrator/protocol/ticket-sections";
import { runWithTimeout, WorkTimeoutError } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { isWorkingPipelineRecord } from "../nodes/index.js";
import { isRecord, type JsonRecord } from "./tool-support.js";

const reads = {
  get_environment_snapshots: NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
  list_build_pipelines: { omitDetail: true },
  get_kanban_tasks: { omitBodies: true },
};
export const HOME_STATUS_READS: ReadonlySet<string> = new Set(Object.keys(reads));

/** `activityKnown`: the local inventory carried coordinator activity. A remote
 * copy learns it from the leaf's live inventory instead. */
type Copy = {
  machine: string;
  local: boolean;
  project: NodeProjectSummary;
  activityKnown?: boolean;
};

const ENRICHED_INVENTORY = { summaryIcons: true, includeCoordinatorPromptTime: true };
const PLAIN_INVENTORY = { summaryIcons: true };

function text(value: unknown) {
  return typeof value === "string" ? value.slice(0, 160) : undefined;
}

// Never forward raw records, even from older nodes that ignore the omission flags.
function environment(row: JsonRecord, project: NodeProjectSummary) {
  const env = toNodeEnvironmentSummary(project.ref.backendId, row);
  if (!env || typeof row.status !== "string") throw new Error("Unreadable environment");
  return {
    environmentId: env.ref.environmentId,
    name: env.name,
    branch: env.branch,
    status: env.status,
    activity: env.activity,
    waiting: env.hasWaitingNativeTab,
    buildActive: env.buildActive,
    unreadReason: env.unreadReason,
    updatedAt: env.activityUpdatedAt ?? env.lastActivityAt,
    pr:
      env.prState || row.prUrl
        ? {
            number:
              typeof row.prUrl === "string"
                ? parseGitHubPullRequestLink(row.prUrl)?.number
                : undefined,
            state: env.prState,
            confirmed: env.prMonitorConfirmed === true,
            conflicts: env.prHasMergeConflicts,
            checks: env.prCheckSummary,
          }
        : undefined,
  };
}

function pipeline(row: JsonRecord) {
  const snapshot = row.snapshot;
  if (!isRecord(snapshot) || typeof snapshot.phase !== "string")
    throw new Error("Unreadable pipeline");
  return {
    environmentId: text(row.environmentId),
    title: text(snapshot.taskTitle),
    phase: text(snapshot.phase),
    // Agents in flight. A stalled or setting-up build is still ongoing
    // (`active`) but not working.
    working: isWorkingPipelineRecord({ snapshot }),
    stalled: snapshot.stallWarning !== undefined,
    updatedAt: text(row.updatedAt),
  };
}

function ticket(row: JsonRecord) {
  if (typeof row.status !== "string") throw new Error("Unreadable ticket");
  const criteria = isRecord(row.sections) ? row.sections.acceptanceCriteria : undefined;
  return {
    lastCriteriaChecks:
      Array.isArray(criteria) && criteria.length ? acceptanceCriteriaTally(criteria) : undefined,
    number: text(row.ticketNumber),
    title: text(row.title),
    status: text(row.status),
    environmentId: text(row.environmentId),
    updatedAt: text(row.updatedAt ?? row.createdAt),
  };
}

function recent<T extends { updatedAt?: string | undefined }>(
  items: T[],
  active: (item: T) => boolean,
) {
  items.sort(
    (a, b) =>
      Number(active(b)) - Number(active(a)) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  );
  return { total: items.length, active: items.filter(active).length, items: items.slice(0, 6) };
}

/** One cache per tool call. A leaf may have removed or repointed a project
 * since its last summary. Confirm membership before asking for its records. */
export function createProjectStatusReader(invoke: ControlMcpInvoker, timeoutMs = 4000) {
  const inventories = new Map<string, Promise<{ rows: unknown; activityKnown: boolean }>>();
  function attempt(copy: Copy, command: string, args: JsonRecord) {
    return runWithTimeout(
      async (signal) => {
        if (copy.local) return invoke<unknown>(command, args, { signal });
        const routed = await invoke<{ outcome: string; result?: unknown }>(
          "invoke_on_node",
          {
            nodeId: copy.project.ref.backendId,
            command,
            args,
          },
          { signal },
        );
        return routed.outcome === "ok" ? routed.result : null;
      },
      { timeoutMs },
    );
  }
  function read(copy: Copy, command: string, args: JsonRecord) {
    return attempt(copy, command, args).catch(() => null);
  }
  /** Coordinator activity is optional enrichment: when only it fails, the
   * plain inventory still confirms the copy. A timed-out leaf is not asked
   * twice. */
  async function inventory(copy: Copy) {
    const enriched = await attempt(copy, "get_projects", ENRICHED_INVENTORY).catch(
      (error: unknown) => (error instanceof WorkTimeoutError ? error : null),
    );
    if (Array.isArray(enriched)) return { rows: enriched, activityKnown: true };
    if (enriched instanceof WorkTimeoutError) return { rows: null, activityKnown: false };
    return { rows: await read(copy, "get_projects", PLAIN_INVENTORY), activityKnown: false };
  }

  return async (copy: Copy) => {
    const { backendId: nodeId, projectId } = copy.project.ref;
    const identity = { nodeId, machine: copy.machine, projectId };
    let project = copy.project;
    let activityKnown = copy.local && copy.activityKnown === true;
    if (!copy.local) {
      let live = inventories.get(nodeId);
      if (!live) {
        live = inventory(copy);
        inventories.set(nodeId, live);
      }
      const { rows, activityKnown: known } = await live;
      activityKnown = known;
      const row =
        Array.isArray(rows) && rows.find((item) => isRecord(item) && item.id === projectId);
      const current = isRecord(row) && toNodeProjectSummary(nodeId, row, 0);
      if (!current || current.repositoryHint !== project.repositoryHint) {
        return { ...identity, status: "unavailable" };
      }
      project = current;
    }

    async function section<T>(command: keyof typeof reads, summarize: (rows: JsonRecord[]) => T) {
      const rows = await read(copy, command, { projectId, ...reads[command] });
      if (
        !Array.isArray(rows) ||
        !rows.every((row) => isRecord(row) && row.projectId === projectId)
      )
        return null;
      try {
        return summarize(rows);
      } catch {
        return null;
      }
    }
    const [environments, pipelines, tickets] = await Promise.all([
      section("get_environment_snapshots", (rows) =>
        recent(
          rows.map((row) => environment(row, project)),
          (env) => env.activity !== "idle" || !!env.waiting || !!env.buildActive,
        ),
      ),
      section("list_build_pipelines", (rows) =>
        recent(
          rows.map(pipeline),
          (item) => item.phase !== undefined && isActiveBuildPhase(item.phase as BuildPhase),
        ),
      ),
      section("get_kanban_tasks", (rows) =>
        recent(
          rows.map(ticket),
          (item) => item.status === "in-progress" || item.status === "review",
        ),
      ),
    ]);
    const missing = [environments, pipelines, tickets].filter((value) => value === null).length;
    return {
      ...identity,
      status: missing === 3 ? "unavailable" : missing ? "partial" : "available",
      // Null when the activity could not be read, unlike an idle coordinator.
      coordinatorActivity: activityKnown ? (project.coordinatorActivity ?? "idle") : null,
      environments,
      pipelines,
      tickets,
    };
  };
}
