import { expect, test } from "bun:test";
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import type { FileCandidate } from "@/types";
import {
  MAX_MACHINE_MENTION_RESULTS,
  machineMentions,
  placeMachineMentions,
} from "./machine-mentions";

const self = { nodeId: "bk_self-node", name: "Studio" };

function machines(...nodes: Array<[nodeId: string, name: string]>) {
  return machineMentions(
    nodes.map(
      ([nodeId, displayName]) =>
        ({ nodeId, available: true, view: { displayName } }) as NodeSummary,
    ),
    self,
  );
}

/** `count` machines named Mini, whose ids start `n00`, `n01`, … */
const minis = (count: number) =>
  Array.from({ length: count }, (_, index): [string, string] => [
    `bk_N${String(index).padStart(2, "0")}-suffix-id`,
    "Mini",
  ]);

const ids = (rows: FileCandidate[]) => rows.map((row) => row.machine?.nodeId ?? row.filename);

test("the row limit keeps the best matches, not the first machines", () => {
  const many = machines(
    ...minis(MAX_MACHINE_MENTION_RESULTS + 5),
    ["bk_x", "My mini"],
    ["bk_y", "Min"],
  );
  const rows = ids(placeMachineMentions([], many, "min"));
  expect(rows).toHaveLength(MAX_MACHINE_MENTION_RESULTS);
  // An exact name listed after more matches than fit still comes first.
  expect(rows[0]).toBe("bk_y");
  expect(rows[1]).toBe("bk_N00-suffix-id");
  expect(rows).not.toContain("bk_x");
});

test("a machine past the limit is reached by the id its row shows", () => {
  const twins = machines(...minis(MAX_MACHINE_MENTION_RESULTS + 1), ["bk_n99-other", "Laptop"]);
  const last = twins.find(({ nodeId }) => nodeId === "bk_N20-suffix-id")!;
  expect(last.hint).toBe("id N20-suff");
  expect(ids(placeMachineMentions([], twins, "mini"))).not.toContain(last.nodeId);
  for (const query of ["n20", "N20-suff", "n20-suffix-id", "bk_N20-suffix-id"])
    expect(ids(placeMachineMentions([], twins, query))).toEqual([last.nodeId]);
  // The shared prefix names no machine, and an id that no row shows needs typing in full.
  expect(placeMachineMentions([], twins, "bk_")).toEqual([]);
  expect(placeMachineMentions([], twins, "n99")).toEqual([]);
  expect(ids(placeMachineMentions([], twins, "bk_n99-other"))).toEqual(["bk_n99-other"]);
});

test("a machine matched only by its id follows the other entries", () => {
  // The environment matches by its branch, which its name does not show.
  const entry: FileCandidate = { filename: "build", relativePath: "" };
  const twins = machines(...minis(2));
  expect(ids(placeMachineMentions([entry], twins, "n01"))).toEqual(["build", "bk_N01-suffix-id"]);
  expect(ids(placeMachineMentions([entry], twins, "mini"))).toEqual([
    "bk_N00-suffix-id",
    "bk_N01-suffix-id",
    "build",
  ]);
});
