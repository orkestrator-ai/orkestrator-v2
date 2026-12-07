/**
 * What a build stage's agent is doing that its transcript does not show.
 *
 * An interactive agent tab reads this from its session projection: the
 * provider's background tasks, and what a running turn is busy with
 * (compacting, a long thinking block). A pipeline stage has no projection; the
 * supervisor reads the same bridge snapshot on every pass and keeps this
 * bounded copy on the stage's session, so the stage view can draw the same
 * task cards and status line (docs/architecture/build-pipeline-view.md,
 * "What the agent is doing").
 *
 * The copy lives in the pipeline's control record, which is rewritten on every
 * save, so it is bounded far more tightly than the projection: a fixed number
 * of tasks, shorter text, and a byte budget that sheds detail before dropping tasks.
 * `pipelineSessionActivity` produces exactly what `isPipelineSessionActivity`
 * accepts. That matters: a save refuses a record that fails validation, and a
 * refused save fails the supervisor pass.
 */
import type {
  NativeAgentBackgroundTaskKind,
  NativeAgentBackgroundTaskSummary,
  NativeAgentTurnActivity,
  NativeAgentWorkflowAgent,
  NativeAgentWorkflowAgentCounts,
  NativeAgentWorkflowAgentStatus,
} from "./native-agent.js";

export interface PipelineSessionActivity {
  /**
   * The provider's background tasks for this session, at most
   * {@link MAX_PIPELINE_SESSION_BACKGROUND_TASKS}. Kept once the stage ends,
   * so its cards still say how each task finished.
   */
  backgroundTasks?: NativeAgentBackgroundTaskSummary[];
  /** What the running turn is busy with; present only while a turn runs. */
  turn?: NativeAgentTurnActivity;
}

export const MAX_PIPELINE_SESSION_BACKGROUND_TASKS = 24;
export const MAX_PIPELINE_SESSION_WORKFLOW_AGENTS = 16;
/** Serialized size of the whole activity record, in UTF-8 bytes. */
export const MAX_PIPELINE_SESSION_ACTIVITY_BYTES = 64 * 1024;

const TASK_STATUSES = new Set<NativeAgentBackgroundTaskSummary["status"]>([
  "pending",
  "running",
  "completed",
  "failed",
  "killed",
  "paused",
]);
const TASK_KINDS = new Set<NativeAgentBackgroundTaskKind>([
  "shell",
  "agent",
  "workflow",
  "remote-agent",
  "mcp",
  "teammate",
  "media",
  "other",
]);
const END_REASONS = new Set<NonNullable<NativeAgentBackgroundTaskSummary["endReason"]>>([
  "process-restart",
  "resume-cleanup",
]);
const WORKFLOW_AGENT_STATUSES = new Set<NativeAgentWorkflowAgentStatus>([
  "queued",
  "running",
  "completed",
  "failed",
  "stopped",
  "skipped",
]);

type TaskTextField =
  | "description"
  | "toolUseId"
  | "startedAt"
  | "settledAt"
  | "error"
  | "summary"
  | "outputFile"
  | "agentRole"
  | "parentTaskId"
  | "prompt"
  | "command"
  | "outputTail"
  | "workflowName"
  | "lastToolName"
  | "progressSummary";

/** Longest value kept for each text field. */
const TASK_TEXT_LIMITS: Record<TaskTextField, number> = {
  description: 1_000,
  toolUseId: 512,
  startedAt: 64,
  settledAt: 64,
  error: 1_000,
  summary: 1_000,
  outputFile: 4_096,
  agentRole: 256,
  parentTaskId: 512,
  prompt: 1_000,
  command: 1_000,
  outputTail: 1_000,
  workflowName: 256,
  lastToolName: 256,
  progressSummary: 1_000,
};
const TASK_TEXT_FIELDS = Object.keys(TASK_TEXT_LIMITS) as TaskTextField[];
const TASK_NUMBER_FIELDS = ["durationMs", "pausedMs", "workflowAgentsOmitted"] as const;
const TASK_BOOLEAN_FIELDS = ["cancellable", "ambient"] as const;
const TASK_ID_MAX_LENGTH = 512;

type WorkflowAgentTextField =
  "label" | "phase" | "agentRole" | "model" | "lastToolName" | "activity" | "error" | "startedAt";
const WORKFLOW_AGENT_TEXT_LIMITS: Record<WorkflowAgentTextField, number> = {
  label: 256,
  phase: 256,
  agentRole: 256,
  model: 256,
  lastToolName: 256,
  activity: 500,
  error: 500,
  startedAt: 64,
};
const WORKFLOW_AGENT_TEXT_FIELDS = Object.keys(
  WORKFLOW_AGENT_TEXT_LIMITS,
) as WorkflowAgentTextField[];
const WORKFLOW_AGENT_NUMBER_FIELDS = ["totalTokens", "toolUses", "durationMs"] as const;
const WORKFLOW_COUNT_FIELDS = ["total", "running", "queued", "finished", "failed"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

/** A shell's output tail keeps its end, where the newest output is. */
function clampText(field: string, value: string, max: number): string {
  if (value.length <= max) return value;
  return field === "outputTail" ? value.slice(value.length - max) : value.slice(0, max);
}

function utf8Length(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function sanitizedWorkflowAgent(value: unknown): NativeAgentWorkflowAgent | undefined {
  if (!isRecord(value)) return undefined;
  if (!isCount(value.index) || !Number.isInteger(value.index)) return undefined;
  if (typeof value.label !== "string") return undefined;
  if (!WORKFLOW_AGENT_STATUSES.has(value.status as NativeAgentWorkflowAgentStatus)) {
    return undefined;
  }
  const agent: Record<string, unknown> = { index: value.index, status: value.status };
  for (const field of WORKFLOW_AGENT_TEXT_FIELDS) {
    const text = value[field];
    if (typeof text === "string") {
      agent[field] = clampText(field, text, WORKFLOW_AGENT_TEXT_LIMITS[field]);
    }
  }
  for (const field of WORKFLOW_AGENT_NUMBER_FIELDS) {
    if (isCount(value[field])) agent[field] = value[field];
  }
  if (value.cached === true) agent.cached = true;
  return agent as unknown as NativeAgentWorkflowAgent;
}

function isWorkflowAgent(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isCount(value.index) || !Number.isInteger(value.index)) return false;
  if (!WORKFLOW_AGENT_STATUSES.has(value.status as NativeAgentWorkflowAgentStatus)) return false;
  if (typeof value.label !== "string") return false;
  return (
    WORKFLOW_AGENT_TEXT_FIELDS.every(
      (field) =>
        value[field] === undefined ||
        isBoundedText(value[field], WORKFLOW_AGENT_TEXT_LIMITS[field]),
    ) &&
    WORKFLOW_AGENT_NUMBER_FIELDS.every(
      (field) => value[field] === undefined || isCount(value[field]),
    ) &&
    (value.cached === undefined || value.cached === true)
  );
}

function sanitizedWorkflowCounts(value: unknown): NativeAgentWorkflowAgentCounts | undefined {
  if (!isRecord(value) || !WORKFLOW_COUNT_FIELDS.every((field) => isCount(value[field]))) {
    return undefined;
  }
  return {
    total: value.total as number,
    running: value.running as number,
    queued: value.queued as number,
    finished: value.finished as number,
    failed: value.failed as number,
    ...(value.partial === true ? { partial: true as const } : {}),
  };
}

function isWorkflowCounts(value: unknown): boolean {
  return (
    isRecord(value) &&
    WORKFLOW_COUNT_FIELDS.every((field) => isCount(value[field])) &&
    (value.partial === undefined || value.partial === true)
  );
}

function sanitizedTask(value: unknown): NativeAgentBackgroundTaskSummary | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string" || value.id.length === 0) return undefined;
  if (value.id.length > TASK_ID_MAX_LENGTH) return undefined;
  if (!TASK_STATUSES.has(value.status as NativeAgentBackgroundTaskSummary["status"])) {
    return undefined;
  }
  const task: Record<string, unknown> = { id: value.id, status: value.status };
  for (const field of TASK_TEXT_FIELDS) {
    const text = value[field];
    if (typeof text !== "string") continue;
    // File actions require the exact path.
    if (field === "outputFile" && text.length > TASK_TEXT_LIMITS[field]) continue;
    task[field] = clampText(field, text, TASK_TEXT_LIMITS[field]);
  }
  for (const field of TASK_NUMBER_FIELDS) {
    if (isCount(value[field])) task[field] = value[field];
  }
  for (const field of TASK_BOOLEAN_FIELDS) {
    if (typeof value[field] === "boolean") task[field] = value[field];
  }
  if (TASK_KINDS.has(value.kind as NativeAgentBackgroundTaskKind)) task.kind = value.kind;
  if (END_REASONS.has(value.endReason as never)) task.endReason = value.endReason;
  const usage = value.usage;
  if (
    isRecord(usage) &&
    isCount(usage.totalTokens) &&
    isCount(usage.toolUses) &&
    isCount(usage.durationMs)
  ) {
    task.usage = {
      totalTokens: usage.totalTokens,
      toolUses: usage.toolUses,
      durationMs: usage.durationMs,
    };
  }
  if (Array.isArray(value.workflowAgents)) {
    const agents = value.workflowAgents
      .slice(0, MAX_PIPELINE_SESSION_WORKFLOW_AGENTS)
      .flatMap((agent) => sanitizedWorkflowAgent(agent) ?? []);
    if (agents.length > 0) task.workflowAgents = agents;
    const dropped = value.workflowAgents.length - agents.length;
    if (dropped > 0) {
      task.workflowAgentsOmitted =
        (isCount(value.workflowAgentsOmitted) ? value.workflowAgentsOmitted : 0) + dropped;
    }
  }
  const counts = sanitizedWorkflowCounts(value.workflowAgentCounts);
  if (counts) task.workflowAgentCounts = counts;
  return task as unknown as NativeAgentBackgroundTaskSummary;
}

function isTask(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (value.id.length > TASK_ID_MAX_LENGTH) return false;
  if (!TASK_STATUSES.has(value.status as NativeAgentBackgroundTaskSummary["status"])) return false;
  const usage = value.usage;
  return (
    TASK_TEXT_FIELDS.every(
      (field) => value[field] === undefined || isBoundedText(value[field], TASK_TEXT_LIMITS[field]),
    ) &&
    TASK_NUMBER_FIELDS.every((field) => value[field] === undefined || isCount(value[field])) &&
    TASK_BOOLEAN_FIELDS.every(
      (field) => value[field] === undefined || typeof value[field] === "boolean",
    ) &&
    (value.kind === undefined || TASK_KINDS.has(value.kind as NativeAgentBackgroundTaskKind)) &&
    (value.endReason === undefined || END_REASONS.has(value.endReason as never)) &&
    (usage === undefined ||
      (isRecord(usage) &&
        isCount(usage.totalTokens) &&
        isCount(usage.toolUses) &&
        isCount(usage.durationMs))) &&
    (value.workflowAgents === undefined ||
      (Array.isArray(value.workflowAgents) &&
        value.workflowAgents.length <= MAX_PIPELINE_SESSION_WORKFLOW_AGENTS &&
        value.workflowAgents.every(isWorkflowAgent))) &&
    (value.workflowAgentCounts === undefined || isWorkflowCounts(value.workflowAgentCounts))
  );
}

function isLive(task: NativeAgentBackgroundTaskSummary): boolean {
  return task.status === "running" || task.status === "pending" || task.status === "paused";
}

function sanitizedTurn(value: unknown): NativeAgentTurnActivity | undefined {
  if (!isRecord(value)) return undefined;
  const compacting = value.compacting === true;
  const thinkingTokens =
    isCount(value.thinkingTokens) && value.thinkingTokens > 0 ? value.thinkingTokens : undefined;
  if (!compacting && thinkingTokens === undefined) return undefined;
  return {
    ...(compacting ? { compacting } : {}),
    ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
  };
}

function isTurn(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.compacting === undefined || value.compacting === true) &&
    (value.thinkingTokens === undefined || isCount(value.thinkingTokens))
  );
}

/**
 * Which tasks to keep: every live task first (they are what the agent is doing
 * now), then the most recently settled, in the provider's own order.
 */
function keptTasks(tasks: NativeAgentBackgroundTaskSummary[]): NativeAgentBackgroundTaskSummary[] {
  if (tasks.length <= MAX_PIPELINE_SESSION_BACKGROUND_TASKS) return tasks;
  const ranked = tasks
    .map((task, index) => ({ task, index }))
    .sort((left, right) => {
      const live = Number(isLive(right.task)) - Number(isLive(left.task));
      if (live !== 0) return live;
      return (right.task.settledAt ?? "").localeCompare(left.task.settledAt ?? "");
    })
    .slice(0, MAX_PIPELINE_SESSION_BACKGROUND_TASKS);
  return ranked.sort((left, right) => left.index - right.index).map(({ task }) => task);
}

function omitWorkflowAgents(task: NativeAgentBackgroundTaskSummary): void {
  if (!task.workflowAgents) return;
  task.workflowAgentsOmitted = (task.workflowAgentsOmitted ?? 0) + task.workflowAgents.length;
  delete task.workflowAgents;
}

function compactTask(task: NativeAgentBackgroundTaskSummary): NativeAgentBackgroundTaskSummary {
  const compact = { ...task };
  omitWorkflowAgents(compact);
  for (const field of TASK_TEXT_FIELDS) {
    switch (field) {
      case "description":
      case "agentRole":
      case "workflowName":
        if (compact[field] !== undefined) compact[field] = compact[field].slice(0, 80);
        break;
      case "toolUseId":
      case "parentTaskId":
      case "startedAt":
      case "settledAt":
        break;
      default:
        delete compact[field];
    }
  }
  return compact;
}

/**
 * Shed details before membership. Growing output can change which details fit
 * but should not add or remove cards or create a lifecycle transition.
 */
function withinBudget(activity: PipelineSessionActivity): PipelineSessionActivity {
  if (utf8Length(activity) <= MAX_PIPELINE_SESSION_ACTIVITY_BYTES) return activity;
  let tasks = activity.backgroundTasks ?? [];
  const current = (): PipelineSessionActivity => ({ ...activity, backgroundTasks: tasks });
  const fits = () => utf8Length(current()) <= MAX_PIPELINE_SESSION_ACTIVITY_BYTES;

  tasks = tasks.map((task) => (isLive(task) ? task : compactTask(task)));
  if (fits()) return current();
  tasks = tasks.map((task) => (isLive(task) ? compactTask(task) : task));
  if (fits()) return current();

  // Unusually large identifiers can crowd out even compact cards. Keep their
  // exact identities and outcomes, and prefer live cards if only some fit.
  tasks = tasks.map(({ id, status, kind, workflowAgentsOmitted }) => ({
    id,
    status,
    kind,
    workflowAgentsOmitted,
  }));
  while (!fits()) {
    const oldest = tasks
      .filter((task) => !isLive(task))
      .sort((left, right) => {
        const source = activity.backgroundTasks ?? [];
        const leftTime = source.find((task) => task.id === left.id)?.settledAt ?? "";
        const rightTime = source.find((task) => task.id === right.id)?.settledAt ?? "";
        return leftTime.localeCompare(rightTime);
      })[0];
    tasks = oldest ? tasks.filter((task) => task !== oldest) : tasks.slice(0, -1);
  }
  return current();
}

/**
 * The bounded record to keep for a stage, from what the bridge reported.
 * Undefined when there is nothing to show.
 */
export function pipelineSessionActivity(input: {
  backgroundTasks?: readonly unknown[];
  turn?: unknown;
}): PipelineSessionActivity | undefined {
  const tasks = keptTasks(
    (input.backgroundTasks ?? []).flatMap((task) => sanitizedTask(task) ?? []),
  );
  const turn = sanitizedTurn(input.turn);
  if (tasks.length === 0 && !turn) return undefined;
  return withinBudget({
    ...(tasks.length > 0 ? { backgroundTasks: tasks } : {}),
    ...(turn ? { turn } : {}),
  });
}

export function isPipelineSessionActivity(value: unknown): value is PipelineSessionActivity {
  if (!isRecord(value)) return false;
  const tasks = value.backgroundTasks;
  return (
    (tasks === undefined ||
      (Array.isArray(tasks) &&
        tasks.length <= MAX_PIPELINE_SESSION_BACKGROUND_TASKS &&
        tasks.every(isTask))) &&
    (value.turn === undefined || isTurn(value.turn)) &&
    utf8Length(value) <= MAX_PIPELINE_SESSION_ACTIVITY_BYTES
  );
}

/**
 * Whether a new record changes what a reader would see happen: a task started,
 * settled or went away, or compaction began or ended. Those are saved at once;
 * other movement (output tails, token estimates, progress lines) waits for the
 * transcript persist boundary like a transcript delta does.
 */
export function isPipelineSessionActivityTransition(
  previous: PipelineSessionActivity | undefined,
  next: PipelineSessionActivity | undefined,
): boolean {
  if (Boolean(previous?.turn?.compacting) !== Boolean(next?.turn?.compacting)) return true;
  const before = previous?.backgroundTasks ?? [];
  const after = next?.backgroundTasks ?? [];
  if (before.length !== after.length) return true;
  const statuses = new Map(before.map((task) => [task.id, task.status]));
  return after.some((task) => statuses.get(task.id) !== task.status);
}
