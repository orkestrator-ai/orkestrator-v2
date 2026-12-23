/**
 * `@` mentions of machines: this one and the nodes it controls. Only
 * coordinators on the command node offer them, because only their tools take
 * a node ID.
 */
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import type { FileCandidate, MachineMentionTarget } from "@/types";
import { mentionNameRank } from "./environment-mentions";

/** Rows of the menu's machine section; a narrower query reaches the rest. */
export const MAX_MACHINE_MENTION_RESULTS = 20;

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
  return nodeId.replace(/^bk_/, "").slice(0, 8);
}

/**
 * `entries` (matching projects and environments) with the matching machines
 * after them, or before them when a machine's name is the better match. A
 * project or environment also matches by its machine's name, so `@studio`
 * would otherwise list everything on Studio above Studio itself.
 */
export function placeMachineMentions(
  entries: FileCandidate[],
  machines: readonly MachineMentionTarget[],
  query: string,
): FileCandidate[] {
  const needle = query.trim().toLowerCase();
  const matching = machines
    .map((machine, index) => ({ machine, index, rank: mentionNameRank(machine.name, needle) }))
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
  return entries.length === 0 || entryNameMatchesAsWell
    ? [...entries, ...rows]
    : [...rows, ...entries];
}
