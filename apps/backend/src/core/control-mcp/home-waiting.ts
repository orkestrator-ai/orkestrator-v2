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
export const HOME_WAITING_UNKNOWN_PAGE = 100;
/** Sorts after every ISO time, as each machine sorts an item without one. */
const NO_TIME = "~";
/** Sorts after every item ID. */
const LAST = "\uffff";

type Fleet = ReturnType<typeof homeFleet>;
type Position = { since: string; nodeId: string; id: string };
/** `unknown` is set once every item was read and only unknown entries are left. */
type Cursor = { item: Position | null; unknown: string[] | null };
type Waiting = JsonRecord & { id: string; nodeId: string; since: string | null };
/** `at` orders and pages the entries; it is not part of the answer. */
type Unknown = { at: string[]; machine: string; project?: string; reason: string };

function text(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const position = (item: Waiting): Position => ({
  since: item.since ?? NO_TIME,
  nodeId: item.nodeId,
  id: item.id,
});

function comparePositions(left: Position, right: Position): number {
  return (
    compare(left.since, right.since) ||
    compare(left.nodeId, right.nodeId) ||
    compare(left.id, right.id)
  );
}

/** Names first, so the list reads in order; the IDs keep equal names apart. */
function unknownEntry(
  machine: { nodeId: string; machine: string },
  reason: string,
  project?: { id: string; label: string },
): Unknown {
  return {
    at: [
      machine.machine.slice(0, 100),
      project?.label.slice(0, 100) ?? "",
      machine.nodeId,
      project?.id ?? "",
      reason,
    ],
    machine: machine.machine,
    ...(project ? { project: project.label } : {}),
    reason,
  };
}

function compareUnknown(left: readonly string[], right: readonly string[]): number {
  for (const [index, part] of left.entries()) {
    const order = compare(part, right[index] ?? "");
    if (order) return order;
  }
  return 0;
}

const texts = (value: unknown, length: number): value is string[] =>
  Array.isArray(value) && value.length === length && value.every((v) => typeof v === "string");

function encodeCursor({ item, unknown }: Cursor): string {
  return Buffer.from(
    JSON.stringify([item && [item.since, item.nodeId, item.id], unknown]),
  ).toString("base64url");
}

function decodeCursor(cursor: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [item, unknown] = parsed as unknown[];
      if ((item === null || texts(item, 3)) && (unknown === null || texts(unknown, 5)))
        return { item: item && { since: item[0]!, nodeId: item[1]!, id: item[2]! }, unknown };
    }
  } catch {
    // Refused below.
  }
  throw new Error("Unknown cursor. Read the list again from the start.");
}

/** Where one machine's own list continues after a position in the merged one. */
function after(cursor: Position, nodeId: string): { since: string; id: string } {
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
        unknown.push(
          unknownEntry(machine, "Its machine is not connected.", {
            id: projectId,
            label: entry.project.label,
          }),
        );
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
        unknown.push(unknownEntry(machine, "It is not connected and its projects are not known."));
      else if (machine.truncated)
        unknown.push(unknownEntry(machine, "It has more projects than could be listed."));
    }

  let total = 0;
  const merged: Waiting[] = [];
  await Promise.all(
    Array.from(wanted, async ([nodeId, copies]) => {
      const machine = machines.get(nodeId)!;
      const read = async (projectIds: string[], signal: AbortSignal) => {
        const args = {
          projectIds,
          after: from?.item ? after(from.item, nodeId) : null,
          // One more than a page, so the merged list knows whether another follows.
          limit: HOME_WAITING_PAGE + 1,
        };
        let answer: unknown;
        if (machine.local) answer = await invoke<unknown>(COMMAND, args, { signal });
        else {
          const routed = await invoke<{ outcome: string; result?: unknown }>(
            "invoke_on_node",
            { nodeId, command: COMMAND, args },
            { signal },
          );
          answer = routed.outcome === "ok" ? routed.result : null;
        }
        if (
          !isRecord(answer) ||
          !Array.isArray(answer.items) ||
          !Array.isArray(answer.projects) ||
          typeof answer.total !== "number"
        )
          throw new Error("Unreadable answer");
        return {
          items: answer.items as unknown[],
          projects: new Map(answer.projects.filter(isRecord).map((row) => [row.projectId, row])),
        };
      };
      /** Why this machine's rows for a project cannot be used, or null when they can. */
      const refusal = (row: JsonRecord | undefined, copy: NodeProjectSummary): string | null => {
        if (!row) return "Its machine did not report on it.";
        if (row.found !== true) return "It is no longer on that machine.";
        if ((row.repositoryHint ?? undefined) !== copy.repositoryHint)
          return "Its repository changed; read the project list again.";
        return null;
      };
      try {
        const refused = new Map<string, string>();
        const answer = await runWithTimeout(
          async (signal) => {
            for (;;) {
              const projectIds = Array.from(copies.keys()).filter((id) => !refused.has(id));
              const page = await read(projectIds, signal);
              const before = refused.size;
              for (const projectId of projectIds) {
                const reason = refusal(page.projects.get(projectId), copies.get(projectId)!.copy);
                if (reason) refused.set(projectId, reason);
              }
              // The machine cut its page before these projects were refused, so
              // their rows may stand in front of usable ones: read without them.
              // Each repeat asks for fewer projects, so this ends.
              if (
                refused.size === before ||
                refused.size === copies.size ||
                page.items.length <= HOME_WAITING_PAGE
              )
                return page;
            }
          },
          { timeoutMs: options.timeoutMs ?? NODE_TIMEOUT_MS },
        );
        for (const [id, { label }] of copies) {
          const note = (reason: string) =>
            unknown.push(unknownEntry(machine, reason, { id, label }));
          const reason = refused.get(id);
          if (reason) {
            note(reason);
            continue;
          }
          const row = answer.projects.get(id)!;
          total += typeof row.count === "number" ? row.count : 0;
          if (Array.isArray(row.unreadable))
            for (const part of row.unreadable.slice(0, 20)) {
              const what = text(part);
              if (what) note(`Could not read ${what}.`);
            }
        }
        for (const item of answer.items) {
          if (!isRecord(item) || typeof item.projectId !== "string") continue;
          const id = text(item.id, 512);
          const project = copies.get(item.projectId);
          if (!id || !project || refused.has(item.projectId)) continue;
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
        for (const [id, { label }] of copies)
          unknown.push(unknownEntry(machine, reason, { id, label }));
      }
    }),
  );
  merged.sort((left, right) => comparePositions(position(left), position(right)));
  const items = merged.slice(0, HOME_WAITING_PAGE);
  const last = items.at(-1);
  unknown.sort((left, right) => compareUnknown(left.at, right.at));
  const unknownFrom = from?.unknown;
  const unknownLeft = unknownFrom
    ? unknown.filter((entry) => compareUnknown(entry.at, unknownFrom) > 0)
    : unknown;
  const unknownPage = unknownLeft.slice(0, HOME_WAITING_UNKNOWN_PAGE);
  const moreItems = merged.length > items.length;
  const moreUnknown = unknownLeft.length > unknownPage.length;
  const next: Cursor = {
    item: last ? position(last) : (from?.item ?? null),
    // Every page of items repeats the first unknown entries, so a machine that
    // fails between two pages is named. The rest follow once the items end.
    unknown: moreItems ? (unknownFrom ?? null) : (unknownPage.at(-1)?.at ?? unknownFrom ?? null),
  };
  return {
    total,
    items: items.map(({ id: _id, ...item }) => item),
    nextCursor: moreItems || moreUnknown ? encodeCursor(next) : null,
    /** Not the same as nothing waiting. */
    unknownTotal: unknown.length,
    unknown: unknownPage.map(({ at: _at, ...entry }) => entry),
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
