import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { NodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import { WorkTimeoutError, runWithTimeout } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import type { homeFleet } from "../coordinator/index.js";
import { NodeUnavailableError } from "../nodes/index.js";
import { isRecord, type JsonRecord } from "./tool-support.js";

/**
 * `list_waiting_on_user` across every connected machine: one page of the
 * merged list, the total, and everything that could not be read. It contacts
 * no coordinator and uses no model. A machine's answer is reduced to known,
 * bounded fields; what it cannot confirm is named as unknown, never left out.
 */

const COMMAND = "list_waiting_on_user";
export const HOME_WAITING_PAGE = 50;
const NODE_TIMEOUT_MS = 10_000;
const MAX_UNKNOWN = 100;
/** Sorts after every ISO time, as each machine sorts an item without one. */
const NO_TIME = "~";
/** Sorts after every item ID. */
const LAST = "\uffff";

type Fleet = ReturnType<typeof homeFleet>;
type Cursor = { since: string; nodeId: string; id: string };
type Waiting = JsonRecord & { id: string; nodeId: string; since: string | null };
type Unknown = { machine: string; project?: string; reason: string };

function text(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const position = (item: Waiting): Cursor => ({
  since: item.since ?? NO_TIME,
  nodeId: item.nodeId,
  id: item.id,
});

function comparePositions(left: Cursor, right: Cursor): number {
  return (
    compare(left.since, right.since) ||
    compare(left.nodeId, right.nodeId) ||
    compare(left.id, right.id)
  );
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.since, cursor.nodeId, cursor.id])).toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((v) => typeof v === "string"))
      return { since: parsed[0]!, nodeId: parsed[1]!, id: parsed[2]! };
  } catch {
    // Refused below.
  }
  throw new Error("Unknown cursor. Read the list again from the start.");
}

/** Where one machine's own list continues after a position in the merged one. */
function after(cursor: Cursor, nodeId: string): { since: string; id: string } {
  const order = compare(nodeId, cursor.nodeId);
  return { since: cursor.since, id: order === 0 ? cursor.id : order < 0 ? LAST : "" };
}

function failure(error: unknown): string {
  if (incompatibility(error, COMMAND)) return "It runs an older version without this list.";
  if (error instanceof NodeUnavailableError) return "It is not connected.";
  if (error instanceof WorkTimeoutError) return "It did not answer in time.";
  return "It could not be read.";
}

export async function readWaitingOnUser(
  invoke: ControlMcpInvoker,
  fleet: Fleet,
  options: { keys?: readonly string[]; cursor?: string; timeoutMs?: number } = {},
) {
  const from = options.cursor ? decodeCursor(options.cursor) : null;
  const keys = options.keys?.length ? new Set(options.keys) : null;
  const machines = new Map<string, Fleet["machines"][number]>(
    fleet.machines.map((machine) => [machine.nodeId, machine]),
  );
  const unknown: Unknown[] = [];
  /** Each machine's selected copies, by project ID there. */
  const wanted = new Map<
    string,
    Map<string, { label: string; key: string; copy: NodeProjectSummary }>
  >();
  for (const entry of fleet.projects) {
    if (keys && !keys.has(entry.project.key)) continue;
    for (const { project: copy } of entry.copies) {
      const { backendId, projectId } = copy.ref;
      const machine = machines.get(backendId);
      if (!machine) continue;
      if (!machine.reachable) {
        unknown.push({
          machine: machine.machine,
          project: entry.project.label,
          reason: "Its machine is not connected.",
        });
        continue;
      }
      const copies = wanted.get(backendId) ?? new Map();
      copies.set(projectId, { label: entry.project.label, key: entry.project.key, copy });
      wanted.set(backendId, copies);
    }
  }
  if (!keys)
    for (const machine of fleet.machines) {
      if (!machine.reachable && machine.projects.length === 0)
        unknown.push({
          machine: machine.machine,
          reason: "It is not connected and its projects are not known.",
        });
      else if (machine.truncated)
        unknown.push({
          machine: machine.machine,
          reason: "It has more projects than could be listed.",
        });
    }

  let total = 0;
  const merged: Waiting[] = [];
  await Promise.all(
    Array.from(wanted, async ([nodeId, copies]) => {
      const machine = machines.get(nodeId)!;
      try {
        const args = {
          projectIds: Array.from(copies.keys()),
          after: from ? after(from, nodeId) : null,
          // One more than a page, so the merged list knows whether another follows.
          limit: HOME_WAITING_PAGE + 1,
        };
        const answer = await runWithTimeout(
          async (signal) => {
            if (machine.local) return invoke<unknown>(COMMAND, args, { signal });
            const routed = await invoke<{ outcome: string; result?: unknown }>(
              "invoke_on_node",
              { nodeId, command: COMMAND, args },
              { signal },
            );
            return routed.outcome === "ok" ? routed.result : null;
          },
          { timeoutMs: options.timeoutMs ?? NODE_TIMEOUT_MS },
        );
        if (
          !isRecord(answer) ||
          !Array.isArray(answer.items) ||
          !Array.isArray(answer.projects) ||
          typeof answer.total !== "number"
        )
          throw new Error("Unreadable answer");
        const confirmed = new Map(
          answer.projects.filter(isRecord).map((row) => [row.projectId, row]),
        );
        const counted = new Set<string>();
        for (const [projectId, { label, copy }] of copies) {
          const row = confirmed.get(projectId);
          const note = (reason: string) =>
            unknown.push({ machine: machine.machine, project: label, reason });
          if (!row) note("Its machine did not report on it.");
          else if (row.found !== true) note("It is no longer on that machine.");
          else if ((row.repositoryHint ?? undefined) !== copy.repositoryHint)
            note("Its repository changed; read the project list again.");
          else {
            counted.add(projectId);
            total += typeof row.count === "number" ? row.count : 0;
            if (Array.isArray(row.unreadable))
              for (const part of row.unreadable.slice(0, 20)) {
                const what = text(part);
                if (what) note(`Could not read ${what}.`);
              }
          }
        }
        for (const item of answer.items) {
          if (!isRecord(item) || typeof item.projectId !== "string") continue;
          const id = text(item.id, 512);
          const project = copies.get(item.projectId);
          if (!id || !project || !counted.has(item.projectId)) continue;
          merged.push({
            id,
            project: project.label,
            key: project.key,
            machine: machine.machine,
            nodeId,
            kind: text(item.kind, 20),
            title: text(item.title) ?? "Waiting for you",
            since: text(item.since, 40) ?? null,
            environment: text(item.environmentName),
            environmentId: text(item.environmentId, 256),
            tabId: text(item.tabId, 256),
            coordinator: text(item.coordinator),
            ...(item.blocking === false ? { blocking: false } : {}),
          });
        }
      } catch (error) {
        const reason = failure(error);
        for (const { label } of copies.values())
          unknown.push({ machine: machine.machine, project: label, reason });
      }
    }),
  );
  merged.sort((left, right) => comparePositions(position(left), position(right)));
  const items = merged.slice(0, HOME_WAITING_PAGE);
  const last = items.at(-1);
  unknown.sort(
    (left, right) =>
      compare(left.machine, right.machine) || compare(left.project ?? "", right.project ?? ""),
  );
  return {
    total,
    items: items.map(({ id: _id, ...item }) => item),
    nextCursor: last && merged.length > items.length ? encodeCursor(position(last)) : null,
    /** Not the same as nothing waiting. */
    unknownTotal: unknown.length,
    unknown: unknown.slice(0, MAX_UNKNOWN),
    ...(keys
      ? {
          notVisible: Array.from(keys).filter(
            (key) => !fleet.projects.some((entry) => entry.project.key === key),
          ),
        }
      : {}),
  };
}

/** Questions project coordinators asked about delegated work, which wait in this conversation. */
export async function readDelegatedQuestions(
  invoke: ControlMcpInvoker,
  identity: JsonRecord,
): Promise<JsonRecord[] | null> {
  try {
    const questions: JsonRecord[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page: { tasks: JsonRecord[]; nextOffset: number | null } = await invoke(
        "list_home_project_work",
        { ...identity, offset },
      );
      for (const task of page.tasks)
        if (task.status === "question")
          questions.push({
            project: task.project,
            machine: task.machine,
            requestId: task.requestId,
            questionIds: task.questionIds,
          });
      offset = page.nextOffset;
    }
    return questions;
  } catch {
    return null;
  }
}
