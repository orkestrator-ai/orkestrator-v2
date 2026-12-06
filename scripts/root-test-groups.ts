/**
 * The root group's two aggregate invocations (plan item 3004, V-7): the DOM
 * set and the node set of `root-test-sets.ts`, sharing the workers
 * `planWorkers` gave the root group.
 */
import type { TestGroup } from "./test-all";
import { isRootNodeTestFile, ROOT_NODE_TEST_ENV, ROOT_NODE_TEST_FILES } from "./root-test-sets";
import { isSlowTestFile, rootSuiteOwner } from "./test-files";
import type { TestTier } from "./test-tiers";

/** The root group's DOM-set invocation (every root file outside the node set). */
export const ROOT_DOM_GROUP = "root and agent-support tests";
/** The root group's node-set invocation (`scripts/root-test-sets.ts`). */
export const ROOT_NODE_GROUP = "root node-only tests";

/**
 * How the root group's workers are shared between its two invocations. With
 * two or more they run side by side and split the root share (the DOM set,
 * the heavier one, takes the odd worker); with one they run one after the
 * other in the same lane. Either way the root group never uses more workers
 * than `planWorkers` gave it, so the aggregate ceiling is unchanged.
 */
export function splitRootWorkers(rootWorkers: number): {
  dom: number;
  node: number;
  sequential: boolean;
} {
  const workers = Math.max(1, Math.floor(rootWorkers));
  if (workers === 1) return { dom: 1, node: 1, sequential: true };
  const node = Math.floor(workers / 2);
  return { dom: workers - node, node, sequential: false };
}

/** The node-set files a tier runs, as `./`-prefixed paths. */
export function rootNodeTestPaths(
  tier: TestTier,
  files: readonly string[] = ROOT_NODE_TEST_FILES,
): string[] {
  const owner = rootSuiteOwner();
  return files
    .filter((file) =>
      tier === "all"
        ? true
        : tier === "slow"
          ? isSlowTestFile(file, owner)
          : !isSlowTestFile(file, owner),
    )
    .map((file) => `./${file}`);
}

/**
 * The root group's invocations for one aggregate run. `selection` is the
 * tier's root selection (`tierArguments`), `undefined` when the tier runs no
 * root file; `flags(name, parallel)` gives the arguments both invocations
 * share, with `name` naming the durations file.
 */
export function buildRootGroups(
  tier: TestTier,
  selection: string[] | undefined,
  rootWorkers: number,
  flags: (name: string, parallel: number) => string[],
): TestGroup[] {
  // The DOM set leaves the node set out: by path for the slow tier's explicit
  // file list, by ignore pattern under a discovery root.
  const domSelection =
    selection && tier === "slow"
      ? selection.filter((file) => !isRootNodeTestFile(file))
      : selection && [
          ...selection,
          ...ROOT_NODE_TEST_FILES.map((file) => `--path-ignore-patterns=${file}`),
        ];
  const nodePaths = rootNodeTestPaths(tier);
  const workers = splitRootWorkers(rootWorkers);
  const withDom = domSelection !== undefined && domSelection.length > 0;
  const groups: TestGroup[] = [];
  if (withDom)
    groups.push({
      name: ROOT_DOM_GROUP,
      workers: workers.dom,
      command: "bun",
      args: ["test", ...domSelection, ...flags("root", workers.dom)],
    });
  if (nodePaths.length > 0)
    groups.push({
      // No Happy DOM and no renderer mocks, through tests/root-preload.ts.
      // Bun's workers inherit the variable that selects it.
      name: ROOT_NODE_GROUP,
      workers: workers.node,
      command: "bun",
      args: ["test", ...nodePaths, ...flags("root-node", workers.node)],
      env: { ...ROOT_NODE_TEST_ENV },
      // One root worker: the node set waits for the DOM set, in its lane.
      ...(workers.sequential && withDom ? { after: ROOT_DOM_GROUP } : {}),
    });
  return groups;
}
