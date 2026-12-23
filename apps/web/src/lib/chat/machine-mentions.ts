/**
 * `@` mentions of machines: this one and the nodes it controls. Only
 * coordinators on the command node offer them, because only their tools take
 * a node ID.
 */
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import type { FileCandidate, MachineMentionTarget } from "@/types";
import { mentionNameRank } from "./environment-mentions";

/** Rows of the menu's machine section; a narrower query, or a node ID, reaches the rest. */
export const MAX_MACHINE_MENTION_RESULTS = 20;

/** Below every name match (`mentionNameRank`). */
const NODE_ID_RANK = 3;

/** This machine, then every connected node. */
export function machineMentions(
  nodes: readonly NodeSummary[],
  self: { nodeId: string; name: string },
): MachineMentionTarget[] {
  const machines = [
    self,
    ...nodes
      .filter((node) => node.available && node.nodeId !== self.nodeId)
      .map((node) => ({ nodeId: node.nodeId, name: node.view.displayName })),
  ].flatMap(({ nodeId, name }): MachineMentionTarget[] =>
    name.trim() ? [{ nodeId, name: name.trim() }] : [],
  );
  const names = new Map<string, number>();
  for (const { name } of machines) names.set(name, (names.get(name) ?? 0) + 1);
  return machines.map((machine) =>
    names.get(machine.name)! > 1 ? { ...machine, hint: `id ${shortNodeId(machine)}` } : machine,
  );
}

/** Node IDs share a `bk_` prefix, so the short form keeps what follows it. */
function shortNodeId({ nodeId }: MachineMentionTarget): string {
  return withoutNodeIdPrefix(nodeId).slice(0, 8);
}

function withoutNodeIdPrefix(nodeId: string): string {
  return nodeId.replace(/^bk_/, "");
}

/**
 * How well a machine matches: by name, then by node ID. Machines sharing a name
 * can be told apart only by the ID their row shows, so typing its start finds
 * one. Any other machine's ID is not on screen and matches only in full.
 */
function machineMentionRank(machine: MachineMentionTarget, needle: string): number {
  const nameRank = mentionNameRank(machine.name, needle);
  if (nameRank >= 0) return nameRank;
  const nodeId = machine.nodeId.toLowerCase();
  const matchesId =
    nodeId === needle ||
    (machine.hint !== undefined && withoutNodeIdPrefix(nodeId).startsWith(needle));
  return matchesId ? NODE_ID_RANK : -1;
}

/**
 * `entries` (matching projects and environments) with the matching machines
 * after them, or before them when a machine's name is the better match. A
 * project or environment also matches by its machine's name, so `@studio`
 * would otherwise list everything on Studio above Studio itself. A machine
 * matched only by its node ID never leads.
 */
export function placeMachineMentions(
  entries: FileCandidate[],
  machines: readonly MachineMentionTarget[],
  query: string,
): FileCandidate[] {
  const needle = query.trim().toLowerCase();
  const matching = machines
    .map((machine, index) => ({ machine, index, rank: machineMentionRank(machine, needle) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, MAX_MACHINE_MENTION_RESULTS);
  if (matching.length === 0) return entries;
  const rows = matching.map(({ machine }) => ({
    filename: machine.name,
    relativePath: "",
    machine,
  }));
  const best = matching[0]!.rank;
  const entryNameMatchesAsWell = entries.some(({ filename }) => {
    const rank = mentionNameRank(filename, needle);
    return rank >= 0 && rank <= best;
  });
  return best === NODE_ID_RANK || entryNameMatchesAsWell
    ? [...entries, ...rows]
    : [...rows, ...entries];
}
