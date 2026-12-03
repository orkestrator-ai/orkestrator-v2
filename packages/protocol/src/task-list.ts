/**
 * The agent task list, reconstructed from task-tool traffic.
 *
 * Claude Code's `TaskCreate` / `TaskUpdate` / `TaskGet` / `TaskList` tools each
 * operate on one task at a time against state the CLI holds, unlike the
 * `TodoWrite` tool they replaced, which posted the whole list on every call. A
 * single call therefore says nothing about the list as a whole, so whoever sees
 * the tool traffic replays it into a `TaskRegistry` and stamps the resulting
 * snapshot onto the tool part. The renderer then shows the list as it stood at
 * that point in the transcript without re-deriving anything.
 *
 * This module lives in `protocol` because two different backends see that
 * traffic and must agree on what it means: the claude-bridge (Native Mode, from
 * SDK messages) and the backend's tmux session (from Claude's JSONL transcript).
 * There is deliberately no second implementation in the renderer.
 *
 * Everything is parsed from the tools' plain-text output, which is the only
 * place the assigned task id appears (`TaskCreate` takes a subject and returns
 * the id). That coupling is why `apply` reports "I could not parse this" as
 * `undefined` rather than guessing: a caller that receives no snapshot falls
 * back to showing the raw call, which is always honest.
 */

/** Display status of a task in the task list. */
export type TaskSnapshotStatus = "pending" | "in_progress" | "completed";

/** One task in a point-in-time view of the task list. */
export interface TaskSnapshotItem {
  id: string;
  subject: string;
  status: TaskSnapshotStatus;
}

/** A point-in-time view of the whole task list, as of one tool call. */
export interface TaskListSnapshot {
  /** The list, ordered the way `TaskList` reports it. */
  items: TaskSnapshotItem[];
  /**
   * The single task this call mutated, when it mutated one. Absent for the
   * read-only tools (`TaskList`, `TaskGet`), which change nothing.
   */
  changedTaskId?: string;
  /**
   * False when the registry knows its view is missing tasks — an update or read
   * arrived for a task it never saw created, so tasks created before it started
   * watching are absent. Consumers must not present an incomplete list as the
   * whole list. A later `TaskList` reconciles wholesale and restores it to true.
   */
  complete: boolean;
  /**
   * How many tasks were dropped from `items` by the size cap, when any were.
   * Never truncate silently: consumers surface this so a long list does not
   * quietly read as a short one.
   */
  truncated?: number;
}

/**
 * Cap on `items`. The snapshot is copied onto every task tool part and re-sent
 * with the whole message on each streaming update, so an unbounded list is
 * bandwidth spent on every frame of a turn. Well above any realistic list.
 */
export const MAX_SNAPSHOT_ITEMS = 200;

/**
 * Every member of `TaskSnapshotStatus`, as a value.
 *
 * Exported so consumers that validate a snapshot arriving from outside the
 * registry — a persisted transcript, a provider payload — check against this
 * list rather than keeping a hand-copied one. A private copy drifts silently:
 * adding a status here would still type-check in the consumer while its
 * validator quietly rejected the new value.
 */
export const TASK_SNAPSHOT_STATUSES: readonly TaskSnapshotStatus[] = [
  "pending",
  "in_progress",
  "completed",
];

/** `Task #12 created successfully: Wire up the parser` */
const CREATE_OUTPUT = /^Task #(\d+) created successfully:\s*([\s\S]+)$/;
/** `Updated task #12 subject, status` */
const UPDATE_OUTPUT = /^Updated task #(\d+)\b/;
/** `#12 [pending] Wire up the parser (owner) [blocked by #3, #4]` */
const LIST_LINE = /^#(\d+)\s+\[([a-z_ -]+)\]\s+([\s\S]+)$/i;
/** `Task #12: Wire up the parser` */
const GET_HEADER = /^Task #(\d+):\s*([\s\S]+)$/;
const GET_STATUS = /^Status:\s*([a-z_ -]+)$/im;

/** Trailing ` [blocked by #3, #4]` appended by TaskList. */
const LIST_BLOCKED_SUFFIX = /\s*\[blocked by #\d+(?:,\s*#\d+)*\]\s*$/i;
/** Trailing ` (agent-name)` appended by TaskList when a task has an owner. */
const LIST_OWNER_SUFFIX = /\s*\([^()]*\)\s*$/;

/**
 * `TaskList` reporting an empty list in prose rather than as empty output.
 *
 * Distinguishing this from output we simply failed to parse is the whole point:
 * the first means "clear the list", the second means "I know nothing, keep what
 * I have and let the caller show the raw text".
 */
const EMPTY_LIST_OUTPUT =
  /^(?:there are\s+)?no\s+(?:open\s+|matching\s+|remaining\s+)?tasks\b|^task list is empty\b|^\(no tasks\)$/i;

const TASK_TOOL_KINDS = {
  taskcreate: "create",
  task_create: "create",
  taskupdate: "update",
  task_update: "update",
  tasklist: "list",
  task_list: "list",
  taskget: "get",
  task_get: "get",
} as const;

type TaskToolKind = (typeof TASK_TOOL_KINDS)[keyof typeof TASK_TOOL_KINDS];

/** Which task tool this is, or undefined for anything the registry ignores. */
export function taskToolKind(toolName: string | undefined): TaskToolKind | undefined {
  if (typeof toolName !== "string") return undefined;
  return TASK_TOOL_KINDS[toolName.trim().toLowerCase() as keyof typeof TASK_TOOL_KINDS];
}

/** Whether a tool name is one of the task-list tools the registry models. */
export function isTaskListTool(toolName: string | undefined): boolean {
  return taskToolKind(toolName) !== undefined;
}

/**
 * The status this value denotes, or `undefined` for anything else.
 *
 * Exported alongside `TASK_SNAPSHOT_STATUSES` so a consumer validating a
 * foreign snapshot accepts exactly the spellings the registry itself accepts.
 */
export function parseTaskSnapshotStatus(value: unknown): TaskSnapshotStatus | undefined {
  if (typeof value !== "string") return undefined;
  // `[in progress]` and `[in-progress]` mean the same thing as `[in_progress]`;
  // accepting only the underscore spelling would silently drop the row.
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  return TASK_SNAPSHOT_STATUSES.includes(normalized as TaskSnapshotStatus)
    ? (normalized as TaskSnapshotStatus)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Order by task id the way TaskList reports it.
 *
 * Ids are numeric in every observed output, but `TaskUpdate` args are not
 * validated by us, so a non-numeric id must still sort deterministically rather
 * than feeding NaN to the comparator.
 */
function compareIds(a: string, b: string): number {
  const left = Number(a);
  const right = Number(b);
  const leftIsNumber = Number.isFinite(left);
  const rightIsNumber = Number.isFinite(right);

  if (leftIsNumber && rightIsNumber) return left - right;
  if (leftIsNumber) return -1;
  if (rightIsNumber) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Strip the decorations TaskList appends after the subject.
 *
 * Only used for tasks the registry has never seen created — when the subject is
 * already known from `TaskCreate` args it is preferred verbatim, because a
 * subject may legitimately end in a parenthetical that is indistinguishable
 * from an owner suffix.
 */
function stripListDecorations(subject: string): string {
  return subject.replace(LIST_BLOCKED_SUFFIX, "").replace(LIST_OWNER_SUFFIX, "").trim();
}

interface TaskEntry {
  id: string;
  subject: string;
  status: TaskSnapshotStatus;
  /**
   * False when the subject was synthesized from an id alone, i.e. an update
   * arrived for a task this registry never saw created. A later `TaskList`
   * reconciles it.
   */
  subjectKnown: boolean;
}

/** What one `apply` did, before it is turned into a snapshot. */
interface ApplyOutcome {
  /** The task this call mutated, for the renderer's highlight. */
  changedTaskId?: string;
}

export class TaskRegistry {
  private tasks = new Map<string, TaskEntry>();

  /**
   * False once the registry has had to invent an entry for a task it never saw
   * created, which means tasks that existed before it started watching are
   * missing from its view.
   */
  private complete = true;

  /**
   * Apply a completed task tool call and return the resulting list state.
   *
   * Returns `undefined` when the call changed nothing the registry could
   * understand — an unmodelled tool, or output in a shape it cannot parse. The
   * caller must treat that as "no snapshot" and fall back to rendering the call
   * itself, rather than showing a stale or empty list as though it were fact.
   */
  apply(
    toolName: string | undefined,
    toolArgs: Record<string, unknown> | undefined,
    toolOutput: string | undefined,
  ): TaskListSnapshot | undefined {
    let outcome: ApplyOutcome | undefined;

    switch (taskToolKind(toolName)) {
      case "create":
        outcome = this.applyCreate(toolArgs, toolOutput);
        break;
      case "update":
        outcome = this.applyUpdate(toolArgs, toolOutput);
        break;
      case "list":
        outcome = this.applyList(toolOutput);
        break;
      case "get":
        outcome = this.applyGet(toolArgs, toolOutput);
        break;
      default:
        return undefined;
    }

    if (!outcome) return undefined;
    return { ...this.snapshot(), changedTaskId: outcome.changedTaskId };
  }

  /** Current list state, independent of any particular call. */
  snapshot(): TaskListSnapshot {
    const ordered = Array.from(this.tasks.values()).sort((a, b) => compareIds(a.id, b.id));
    const items = ordered
      .slice(0, MAX_SNAPSHOT_ITEMS)
      .map((task) => ({ id: task.id, subject: task.subject, status: task.status }));
    const dropped = ordered.length - items.length;

    return {
      items,
      complete: this.complete,
      ...(dropped > 0 ? { truncated: dropped } : {}),
    };
  }

  private applyCreate(
    toolArgs: Record<string, unknown> | undefined,
    toolOutput: string | undefined,
  ): ApplyOutcome | undefined {
    const match = toolOutput?.trim().match(CREATE_OUTPUT);
    // No id means no task: inventing one from the args would put a row in the
    // list under an id nothing can ever update.
    if (!match) return undefined;

    const id = match[1]!;
    // The args carry the subject exactly as Claude wrote it; the echo in the
    // output is the same string but is the only source when args are absent.
    const subject = asNonEmptyString(toolArgs?.subject) ?? match[2]!.trim();

    this.tasks.set(id, { id, subject, status: "pending", subjectKnown: true });
    return { changedTaskId: id };
  }

  private applyUpdate(
    toolArgs: Record<string, unknown> | undefined,
    toolOutput: string | undefined,
  ): ApplyOutcome | undefined {
    const id =
      asNonEmptyString(toolArgs?.taskId) ??
      asNonEmptyString(toolArgs?.task_id) ??
      toolOutput?.trim().match(UPDATE_OUTPUT)?.[1];
    if (!id) return undefined;

    // `deleted` is not a display status — the task leaves the list entirely.
    if (asNonEmptyString(toolArgs?.status)?.toLowerCase() === "deleted") {
      this.tasks.delete(id);
      return { changedTaskId: id };
    }

    const existing = this.tasks.get(id);
    const subject = asNonEmptyString(toolArgs?.subject);
    const status = parseTaskSnapshotStatus(toolArgs?.status);

    // An update for a task we never saw created means the list predates us.
    if (!existing && !subject) this.complete = false;

    this.tasks.set(id, {
      id,
      subject: subject ?? existing?.subject ?? `Task #${id}`,
      status: status ?? existing?.status ?? "pending",
      subjectKnown: Boolean(subject) || (existing?.subjectKnown ?? false),
    });

    return { changedTaskId: id };
  }

  /** TaskList reports the whole list, so it is authoritative — replace state. */
  private applyList(toolOutput: string | undefined): ApplyOutcome | undefined {
    if (typeof toolOutput !== "string") return undefined;

    const trimmed = toolOutput.trim();
    const parsed = new Map<string, TaskEntry>();
    for (const line of toolOutput.split("\n")) {
      const match = line.trim().match(LIST_LINE);
      if (!match) continue;

      const [, id, rawStatus, rawSubject] = match;
      const existing = this.tasks.get(id!);
      parsed.set(id!, {
        id: id!,
        // Prefer the subject captured at creation: it is exact, whereas the
        // list line has owner/blocked decorations appended to it.
        subject: existing?.subjectKnown ? existing.subject : stripListDecorations(rawSubject!),
        status: parseTaskSnapshotStatus(rawStatus) ?? existing?.status ?? "pending",
        subjectKnown: true,
      });
    }

    // An empty list is a legitimate state, but so is output we failed to parse.
    // Trust a wholesale replacement only when a line parsed, the output was
    // genuinely empty, or the tool said in words that the list is empty.
    const isEmptyList = trimmed.length === 0 || EMPTY_LIST_OUTPUT.test(trimmed);
    if (parsed.size === 0 && !isEmptyList) return undefined;

    this.tasks = parsed;
    // A full listing is authoritative, so whatever we were missing, we are not
    // missing it any more.
    this.complete = true;
    // A listing reads; it changes nothing, so nothing is highlighted.
    return {};
  }

  private applyGet(
    toolArgs: Record<string, unknown> | undefined,
    toolOutput: string | undefined,
  ): ApplyOutcome | undefined {
    if (typeof toolOutput !== "string") return undefined;

    const header = toolOutput.trim().match(GET_HEADER);
    const id =
      header?.[1] ?? asNonEmptyString(toolArgs?.taskId) ?? asNonEmptyString(toolArgs?.task_id);
    if (!id) return undefined;

    const existing = this.tasks.get(id);
    const subject = asNonEmptyString(header?.[2]?.split("\n")[0]);
    const status = parseTaskSnapshotStatus(toolOutput.match(GET_STATUS)?.[1]);

    // Nothing usable came back beyond an id we already knew nothing about.
    if (!existing && !subject && !status) return undefined;
    if (!existing && !subject) this.complete = false;

    this.tasks.set(id, {
      id,
      subject: subject ?? existing?.subject ?? `Task #${id}`,
      status: status ?? existing?.status ?? "pending",
      subjectKnown: Boolean(subject) || (existing?.subjectKnown ?? false),
    });

    // A read changes nothing, so nothing is highlighted as changed.
    return {};
  }
}

// ---------------------------------------------------------------------------
// Normalised todo lists (every provider)
// ---------------------------------------------------------------------------
//
// Unlike Claude's `Task*` tools, every other provider's todo tool posts the
// whole list on every call: Claude `TodoWrite`, OpenCode `todowrite`, Cursor
// `updateTodos`, Grok `todo_write`, Codex `update_plan` and its plan items
// (`todo_list`), ACP `plan` entries (the bridge's synthetic `todo_list` card)
// and Pi's todo extensions. Each names its fields differently. The rules below
// read all of them into one `TodoListSnapshot`, which the backend projection
// stamps on the tool part as `todoSnapshot` for every provider, live and on
// reload, so the renderer shows one list shape and never re-parses a call.
//
// The renderer keeps the same rules as a fallback (`apps/web/src/lib/todo-tool.ts`
// delegates here) for a backend that predates the stamp.

/** Display status of one todo. `cancelled` covers deleted and abandoned items. */
export type TodoSnapshotStatus = "pending" | "in_progress" | "completed" | "cancelled";

export const TODO_SNAPSHOT_STATUSES: readonly TodoSnapshotStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
];

/** One todo as of one tool call. */
export interface TodoSnapshotItem {
  /** The provider's own id, when it gave one; rendered as `#id`, never invented. */
  id?: string;
  content: string;
  status: TodoSnapshotStatus;
}

/** The whole todo list (or plan) immediately after one tool call. */
export interface TodoListSnapshot {
  items: TodoSnapshotItem[];
  /** Plan id when the list came from a plan (ACP `planId`). */
  planId?: string;
  /** True when the provider removed the plan or list (ACP `plan_removed`). */
  cleared?: boolean;
  /** Items dropped by {@link MAX_TODO_SNAPSHOT_ITEMS}; never truncate silently. */
  truncated?: number;
}

/**
 * Cap on `items`. The snapshot rides on the tool part in every projection
 * frame, so it is bounded like `TaskListSnapshot`.
 */
export const MAX_TODO_SNAPSHOT_ITEMS = 200;
/** Longest todo text kept; a longer one is cut and marked with an ellipsis. */
export const MAX_TODO_CONTENT_CHARS = 1_000;
/** Longest todo or plan id kept; a longer one is dropped rather than cut. */
export const MAX_TODO_ID_CHARS = 128;

/** Todo-list tools whose call carries the whole list, by normalised name. */
const TODO_LIST_TOOL_NAMES = new Set([
  // Claude TodoWrite, OpenCode todowrite/todoread, Grok todo_write.
  "todowrite",
  "todo_write",
  "todoread",
  "todo_read",
  // Codex plan items and the ACP bridge's synthetic plan card.
  "todo_list",
  // Cursor.
  "updatetodos",
  "update_todos",
  // Codex exec `update_plan` function call.
  "update_plan",
  "updateplan",
  // Pi todo extensions.
  "todo",
  "todos",
  "write_todos",
]);

function normalizedToolName(toolName: string | undefined): string | undefined {
  return typeof toolName === "string" ? toolName.trim().toLowerCase() : undefined;
}

/** Whether a tool posts a whole todo list (or plan) that {@link todoListSnapshotFromToolCall} reads. */
export function isTodoListTool(toolName: string | undefined): boolean {
  const normalized = normalizedToolName(toolName);
  return normalized !== undefined && TODO_LIST_TOOL_NAMES.has(normalized);
}

/**
 * The status a provider's spelling denotes, or `undefined` for anything else.
 * Accepts every alias the providers use: `done`/`complete`, `running`/`active`,
 * `todo`/`open`, `canceled`/`deleted`, `in progress`/`in-progress`, and the
 * camel-case `inProgress` the Cursor SDK's `TodoItem` uses.
 */
export function parseTodoSnapshotStatus(status: unknown): TodoSnapshotStatus | undefined {
  if (typeof status !== "string") return undefined;
  const normalized = status
    .trim()
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  if (normalized === "complete" || normalized === "done") return "completed";
  if (normalized === "running" || normalized === "active") return "in_progress";
  if (normalized === "todo" || normalized === "open") return "pending";
  if (normalized === "canceled" || normalized === "deleted") return "cancelled";
  return TODO_SNAPSHOT_STATUSES.includes(normalized as TodoSnapshotStatus)
    ? (normalized as TodoSnapshotStatus)
    : undefined;
}

function readTodoString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function isTodoRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function looksLikePlaceholderTaskLabel(value: string): boolean {
  return /^(?:task\s*)?#?\d+$/.test(value.trim().toLowerCase());
}

/** The first meaningful text field, preferring a real label over `#12`. */
function bestTodoContent(record: Record<string, unknown>): string | undefined {
  const candidates = [
    record.subject,
    record.title,
    record.content,
    record.step,
    record.task,
    record.description,
    record.name,
    record.text,
    record.activeForm,
    record.active_form,
  ]
    .map((value) => readTodoString(value))
    .filter((value): value is string => typeof value === "string");
  return candidates.find((value) => !looksLikePlaceholderTaskLabel(value)) ?? candidates[0];
}

function todoRecordId(record: Record<string, unknown>): string | undefined {
  return readTodoString(record.taskId, record.taskID, record.task_id, record.id);
}

/** The list a payload carries, whichever key the provider used. */
function firstTodosArray(candidate: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(candidate.newTodos)) return candidate.newTodos;
  if (Array.isArray(candidate.new_todos)) return candidate.new_todos;
  if (Array.isArray(candidate.todos)) return candidate.todos;
  return undefined;
}

/** Plan entries: ACP `entries`, ACP v2 `plan.entries`, Codex `plan`. */
function planEntriesArray(candidate: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(candidate.entries)) return candidate.entries;
  if (Array.isArray(candidate.plan)) return candidate.plan;
  if (isTodoRecord(candidate.plan) && Array.isArray(candidate.plan.entries)) {
    return candidate.plan.entries;
  }
  return undefined;
}

// --- Legacy per-call item parser (the renderer's former rules) -------------

/** One todo as the per-call parser reads it, with the id folded into the text. */
export interface TodoCallItem {
  content: string;
  status: TodoSnapshotStatus;
}

function taskCandidatesFromPayload(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isTodoRecord(value)) return [];
  const todosArray = firstTodosArray(value);
  if (todosArray) return todosArray;
  if (Array.isArray(value.tasks)) return value.tasks;
  if (Array.isArray(value.items)) return value.items;
  if (isTodoRecord(value.task)) return [value.task];
  return [value];
}

function taskContentFromRecord(record: Record<string, unknown>): string | undefined {
  const taskId = todoRecordId(record);
  const content = bestTodoContent(record);
  const idPrefix = `#${taskId}`;
  if (content && taskId && !content.startsWith(`${idPrefix} `) && content !== idPrefix) {
    return `${idPrefix} ${content}`;
  }
  if (content) return content;
  if (taskId) return `Task #${taskId}`;
  return undefined;
}

function parseTaskItemsFromPayload(
  value: unknown,
  options?: { requireRecognizedStatus?: boolean },
): TodoCallItem[] {
  return taskCandidatesFromPayload(value).flatMap((candidate) => {
    if (typeof candidate === "string") {
      const content = candidate.trim();
      return content ? [{ content, status: "pending" as const }] : [];
    }
    if (!isTodoRecord(candidate)) return [];
    const content = taskContentFromRecord(candidate);
    if (!content) return [];
    const status = parseTodoSnapshotStatus(candidate.status);
    if (options?.requireRecognizedStatus && !status) return [];
    return [{ content, status: status ?? "pending" }];
  });
}

function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Todos from a tool's JSON output (`{ todos }`, `{ newTodos }` or a bare array). */
export function todoItemsFromOutput(toolOutput?: string): TodoCallItem[] {
  const parsed = parseJson(toolOutput);
  const todos = Array.isArray(parsed)
    ? parsed
    : isTodoRecord(parsed)
      ? (firstTodosArray(parsed) ?? [])
      : [];
  return parseTaskItemsFromPayload(todos, { requireRecognizedStatus: true });
}

/**
 * The renderer's per-call reading of a todo or task tool: the args' `todos`,
 * else (for a Claude task tool) the args themselves, else the output's todos,
 * else (for a task tool) the output's tasks. Ids are folded into the text
 * (`#3 Write tests`), as the fallback row has always shown them.
 */
export function todoItemsFromToolCall(
  toolName: string | undefined,
  toolArgs: Record<string, unknown> | undefined,
  toolOutput?: string,
): TodoCallItem[] {
  const todosFromArgs = Array.isArray(toolArgs?.todos)
    ? parseTaskItemsFromPayload(toolArgs.todos, { requireRecognizedStatus: true })
    : [];
  if (todosFromArgs.length > 0) return todosFromArgs;
  const isTaskTool = isTaskListTool(toolName);
  if (isTaskTool) {
    const tasksFromArgs = parseTaskItemsFromPayload(toolArgs);
    if (tasksFromArgs.length > 0) return tasksFromArgs;
  }
  const todosFromOutput = todoItemsFromOutput(toolOutput);
  if (todosFromOutput.length > 0) return todosFromOutput;
  return isTaskTool ? parseTaskItemsFromPayload(parseJson(toolOutput)) : [];
}

// --- Normalised snapshot ----------------------------------------------------

function boundedTodoId(value: unknown): string | undefined {
  const id = readTodoString(value);
  return id && id.length <= MAX_TODO_ID_CHARS ? id : undefined;
}

function boundedTodoContent(value: string): string {
  return value.length > MAX_TODO_CONTENT_CHARS
    ? `${value.slice(0, MAX_TODO_CONTENT_CHARS - 1)}…`
    : value;
}

/** Items of one list, bounded; entries without text or a known status are skipped. */
function snapshotItems(entries: readonly unknown[]): {
  items: TodoSnapshotItem[];
  truncated: number;
} {
  const items: TodoSnapshotItem[] = [];
  let truncated = 0;
  for (const entry of entries) {
    let item: TodoSnapshotItem | undefined;
    if (typeof entry === "string") {
      const content = entry.trim();
      if (content) item = { content: boundedTodoContent(content), status: "pending" };
    } else if (isTodoRecord(entry)) {
      const content = bestTodoContent(entry);
      const status =
        parseTodoSnapshotStatus(entry.status) ??
        (typeof entry.completed === "boolean"
          ? entry.completed
            ? "completed"
            : "pending"
          : undefined);
      if (content && status) {
        const id = boundedTodoId(todoRecordId(entry));
        item = { ...(id ? { id } : {}), content: boundedTodoContent(content), status };
      }
    }
    if (!item) continue;
    if (items.length >= MAX_TODO_SNAPSHOT_ITEMS) {
      truncated += 1;
      continue;
    }
    items.push(item);
  }
  return { items, truncated };
}

function planIdOf(record: Record<string, unknown>): string | undefined {
  return (
    boundedTodoId(record.planId) ??
    boundedTodoId(record.plan_id) ??
    (isTodoRecord(record.plan) ? boundedTodoId(record.plan.id) : undefined)
  );
}

function clearedFlag(record: Record<string, unknown>): boolean {
  return (
    record.cleared === true ||
    record.planRemoved === true ||
    record.plan_removed === true ||
    record.sessionUpdate === "plan_removed"
  );
}

function snapshotFromRecord(record: Record<string, unknown>): TodoListSnapshot | undefined {
  const planId = planIdOf(record);
  if (clearedFlag(record)) {
    return { items: [], ...(planId ? { planId } : {}), cleared: true };
  }
  const entries = firstTodosArray(record) ?? planEntriesArray(record);
  if (!entries) return undefined;
  const { items, truncated } = snapshotItems(entries);
  // A non-empty list in which nothing parsed is a shape we do not know, not
  // an empty list: report nothing and let the renderer show the raw call.
  if (items.length === 0 && entries.length > 0) return undefined;
  return {
    items,
    ...(planId ? { planId } : {}),
    ...(truncated > 0 ? { truncated } : {}),
  };
}

/**
 * The whole todo list one tool call left behind, for every provider's
 * whole-list todo tool ({@link isTodoListTool}); `undefined` for anything else,
 * including Claude's `Task*` tools (their list is `TaskListSnapshot`) and a
 * call whose list could not be read.
 *
 * Reads the args first (`todos`, `newTodos`, plan `entries`, Codex `plan`),
 * then the output's JSON. An explicit empty list is a real, empty snapshot;
 * a removed plan (`cleared`/`planRemoved`) is `{ items: [], cleared: true }`.
 */
export function todoListSnapshotFromToolCall(
  toolName: string | undefined,
  args: unknown,
  output?: unknown,
): TodoListSnapshot | undefined {
  if (isTaskListTool(toolName) || !isTodoListTool(toolName)) return undefined;
  if (Array.isArray(args)) return snapshotFromRecord({ todos: args });
  const fromArgs = isTodoRecord(args) ? snapshotFromRecord(args) : undefined;
  if (fromArgs) return fromArgs;
  const parsed = typeof output === "string" ? parseJson(output) : output;
  if (Array.isArray(parsed)) return snapshotFromRecord({ todos: parsed });
  return isTodoRecord(parsed) ? snapshotFromRecord(parsed) : undefined;
}

/**
 * A snapshot that arrived from outside (a bridge that stamps its own, a
 * persisted row), re-validated and re-bounded; `undefined` when malformed.
 */
export function parseTodoListSnapshot(value: unknown): TodoListSnapshot | undefined {
  if (!isTodoRecord(value) || !Array.isArray(value.items)) return undefined;
  const planId = boundedTodoId(value.planId);
  if (value.cleared === true) return { items: [], ...(planId ? { planId } : {}), cleared: true };
  const { items, truncated } = snapshotItems(value.items);
  const reported =
    typeof value.truncated === "number" && Number.isSafeInteger(value.truncated)
      ? Math.max(0, value.truncated)
      : 0;
  const total = truncated + reported;
  return { items, ...(planId ? { planId } : {}), ...(total > 0 ? { truncated: total } : {}) };
}
