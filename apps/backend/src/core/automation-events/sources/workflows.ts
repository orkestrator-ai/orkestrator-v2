import type { AutomationEventType } from "@orkestrator/protocol/automation-events";
import type { GraphRun } from "@orkestrator/protocol/graphs/run";
import { multiReviewStatus } from "../../coordinator/index.js";
import type { PersistedMultiReviewWorkflow } from "../../models.js";
import type { BuildPipelineStanding } from "../../storage/index.js";
import type { EventReading, EventSource, ReadContext } from "../types.js";
import {
  environmentField,
  isWithin,
  latestTime,
  offered,
  onChange,
  places,
  projectField,
  shortName,
  type ChangesHost,
  type PlacesHost,
} from "./shared.js";

/**
 * Workflows: a build pipeline, a Multi Review or a graph run finished.
 *
 * All three are durable records, so what finished while the backend was
 * stopped is found by the next reading. A graph run that a review is a view
 * of is reported once, as the review.
 */

export interface WorkflowsHost {
  storage: PlacesHost &
    ChangesHost & {
      listBuildPipelineStates(): Promise<BuildPipelineStanding[]>;
      listAllMultiReviewWorkflows(): Promise<PersistedMultiReviewWorkflow[]>;
      graphRuns: { listAllGraphRuns(): Promise<GraphRun[]> };
    };
}

type Kind = "build" | "review" | "graph";
type Result = "completed" | "report-ready" | "failed" | "cancelled";

const KIND_LABELS: Record<Kind, string> = {
  build: "Build pipeline",
  review: "Multi Review",
  graph: "Graph run",
};
const RESULT_TEXT: Record<Result, string> = {
  completed: "completed",
  "report-ready": "has its report ready",
  failed: "failed",
  cancelled: "was cancelled",
};

const workflowField = {
  name: "workflow",
  label: "Workflow",
  description: "One build pipeline, Multi Review or graph run, by its id",
  lookup: true,
  identifies: true,
} as const;

const FINISHED: AutomationEventType = {
  name: "workflow.finished",
  area: "workflows",
  areaLabel: "Workflows",
  label: "Workflow finished",
  description: "A build pipeline, Multi Review or graph run came to its end",
  about: "workflow",
  signal: "neutral",
  fields: [
    workflowField,
    {
      name: "kind",
      label: "Kind",
      description: "Which kind of workflow",
      choices: Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label })),
    },
    {
      name: "result",
      label: "Result",
      description: "How it ended. A Multi Review whose report waits for you is “Report ready”",
      choices: [
        { value: "completed", label: "Completed" },
        { value: "report-ready", label: "Report ready" },
        { value: "failed", label: "Failed" },
        { value: "cancelled", label: "Cancelled" },
      ],
    },
    environmentField,
    projectField,
  ],
  targets: [],
  check: "Its saved record says it ended",
};

interface Standing {
  id: string;
  kind: Kind;
  projectId: string;
  environmentId?: string;
  /** Null while it is not over. */
  ended: { result: Result; key: string } | null;
  /** The earliest it can have ended, when that is recorded. */
  endedAfter?: string | undefined;
  /** Between two states that belong together: keep what was known. */
  between?: boolean;
  state: string;
}

export class WorkflowsSource implements EventSource {
  readonly id = "workflows";
  readonly types = [FINISHED];

  constructor(private readonly host: WorkflowsHost) {}

  watch(changed: () => void): () => void {
    return onChange(this.host.storage, ["build-pipeline", "multi-review", "graph-run"], changed);
  }

  async read(context: ReadContext) {
    const [standings, environments] = await Promise.all([
      this.standings(),
      this.host.storage.loadEnvironments(),
    ]);
    const names = new Map(environments.map((item) => [item.id, shortName(item.name)]));
    return {
      readings: standings.map((item): EventReading => {
        const name = item.environmentId && names.get(item.environmentId);
        const unsettled = item.between && context.previous(item.id)?.keys[FINISHED.name];
        return {
          subject: item.id,
          projectId: item.projectId,
          ...(item.environmentId ? { environmentId: item.environmentId } : {}),
          facts: {
            workflow: item.id,
            kind: item.kind,
            project: item.projectId,
            ...(item.environmentId ? { environment: item.environmentId } : {}),
          },
          state: item.state,
          events: item.ended
            ? [
                {
                  type: FINISHED.name,
                  key: item.ended.key,
                  facts: { result: item.ended.result },
                  summary: `${KIND_LABELS[item.kind]}${name ? ` in “${name}”` : ""} ${RESULT_TEXT[item.ended.result]}`,
                  causes: [`run:${item.id}`],
                  ...(item.endedAfter ? { occurredAt: item.endedAfter } : {}),
                },
              ]
            : [],
          ...(unsettled ? { deferred: true } : {}),
        };
      }),
    };
  }

  private async standings(filter: { projectId?: string } = {}): Promise<Standing[]> {
    const { storage } = this.host;
    const [builds, reviews, runs] = await Promise.all([
      storage.listBuildPipelineStates(),
      storage.listAllMultiReviewWorkflows(),
      storage.graphRuns.listAllGraphRuns(),
    ]);
    const environments = new Map(
      (await storage.loadEnvironments()).map((item) => [item.id, item.projectId]),
    );
    const views = new Set<string>();
    const reviewed = reviews.flatMap((record) => {
      const snapshot = (record.snapshot ?? {}) as Record<string, unknown>;
      const link = snapshot.graphRun as { runId?: unknown } | undefined;
      if (typeof link?.runId === "string") views.add(link.runId);
      const projectId = environments.get(record.environmentId) ?? snapshot.projectId;
      return typeof projectId === "string"
        ? [reviewStanding(record.id, projectId, record.environmentId, snapshot)]
        : [];
    });
    return [
      ...builds.map(buildStanding),
      ...reviewed,
      ...runs.filter((run) => !run.mock && !views.has(run.id)).map(graphStanding),
    ].filter((item) => isWithin(filter, item.projectId));
  }

  async choices(field: string, filter: { projectId?: string }) {
    if (field !== workflowField.name) {
      return (await places.choices(this.host.storage, field, filter)) ?? [];
    }
    const names = new Map(
      (await this.host.storage.loadEnvironments()).map((item) => [item.id, item.name]),
    );
    const standings = await this.standings(filter);
    return offered(
      // Those still running first: there is little to wait for in the others.
      standings
        .reverse()
        .sort((left, right) => Number(left.ended !== null) - Number(right.ended !== null))
        .map((item) => ({
          value: item.id,
          label: workflowLabel(item, names.get(item.environmentId ?? "")),
          detail: item.ended ? RESULT_TEXT[item.ended.result] : "running",
        })),
    );
  }

  async label(
    field: string,
    value: string,
    filter: { projectId?: string } = {},
  ): Promise<string | null> {
    if (field !== workflowField.name) return places.label(this.host.storage, field, value, filter);
    const found = (await this.standings(filter)).find((item) => item.id === value);
    if (!found) return null;
    const environments = await this.host.storage.loadEnvironments();
    return workflowLabel(found, environments.find((item) => item.id === found.environmentId)?.name);
  }

  async exists(
    field: string,
    value: string,
    filter: { projectId?: string } = {},
  ): Promise<boolean | null> {
    if (field !== workflowField.name) return places.exists(this.host.storage, field, value, filter);
    return (await this.standings(filter)).some((item) => item.id === value);
  }
}

function workflowLabel(item: Standing, environmentName: string | undefined): string {
  return `${KIND_LABELS[item.kind]}${environmentName ? ` in ${shortName(environmentName)}` : ""}`;
}

function buildStanding(build: BuildPipelineStanding): Standing {
  const result: Result | null =
    build.phase === "complete"
      ? "completed"
      : build.phase === "failed"
        ? build.cancelled
          ? "cancelled"
          : "failed"
        : null;
  return {
    id: build.id,
    kind: "build",
    projectId: build.projectId,
    environmentId: build.environmentId,
    ended: result && { result, key: `${result}:${build.attempt}` },
    endedAfter: build.endedAfter,
    state: `${build.phase}:${build.attempt}`,
  };
}

function reviewStanding(
  id: string,
  projectId: string,
  environmentId: string,
  snapshot: Record<string, unknown>,
): Standing {
  const { phase } = snapshot;
  const status = multiReviewStatus(snapshot, id);
  // The key's tail names the report or the fix, whatever the review did with it since.
  const tail = status?.key.slice(status.key.indexOf(":") + 1) ?? "";
  let ended: Standing["ended"] = null;
  let between = false;
  if (phase === "completed" || phase === "failed" || phase === "cancelled") {
    ended = status && { result: phase, key: phase };
    between = !status;
  } else if (phase === "ready") {
    const goesOn =
      snapshot.autoAddressFindings === true &&
      status?.state === "ready" &&
      status.tone === "attention";
    // A Test step that ended is the outcome; the report no longer waits.
    const result =
      status?.state === "tests-failed"
        ? "failed"
        : status?.state === "tests-passed"
          ? "completed"
          : "report-ready";
    ended = status && !goesOn ? { result, key: `report:${tail}` } : null;
    between = !status;
  } else if (phase === "interactive" && snapshot.addressPromptPending !== true) {
    ended =
      (status &&
        status.state !== "stalled" && {
          result:
            status.state === "fix-failed" || status.state === "tests-failed"
              ? "failed"
              : "completed",
          key: `fix:${tail}`,
        }) ||
      null;
    between = !status;
  }
  return {
    id,
    kind: "review",
    projectId,
    environmentId,
    ended,
    endedAfter: latestTime(
      [snapshot.reviewSession, snapshot.addressFindingsSession, snapshot.testing].map(
        (session) => (session as { completedAt?: unknown } | undefined)?.completedAt,
      ),
    ),
    ...(between ? { between } : {}),
    state: `${String(phase)}:${status?.key ?? ""}`,
  };
}

function graphStanding(run: GraphRun): Standing {
  const result: Result | null =
    run.status === "complete"
      ? "completed"
      : run.status === "failed" || run.status === "cancelled"
        ? run.status
        : null;
  return {
    id: run.id,
    kind: "graph",
    projectId: run.projectId,
    ...(run.environmentId ? { environmentId: run.environmentId } : {}),
    ended: result && { result, key: `${result}:${run.finishedAt ?? ""}` },
    endedAfter: latestTime([run.finishedAt]),
    state: `${run.status}:${run.activations.length}`,
  };
}
