/**
 * The root group's two aggregate invocations (plan item 3004, V-7): the DOM
 * set and the node set of `root-test-sets.ts`, sharing the workers
 * `planWorkers` gave the root group.
 */
import type { TestGroup } from "./test-all";
import { isRootNodeTestFile, ROOT_NODE_TEST_ENV, ROOT_NODE_TEST_FILES } from "./root-test-sets";
import { isContentionSensitiveTestFile, isSlowTestFile, rootSuiteOwner } from "./test-files";
import type { TestContention, TestTier } from "./test-tiers";

/** The root group's DOM-set invocation (every root file outside the node set). */
export const ROOT_DOM_GROUP = "root and agent-support tests";
/** The root group's node-set invocation (`scripts/root-test-sets.ts`). */
export const ROOT_NODE_GROUP = "root node-only tests";

/**
 * How the root group's workers are shared between its two invocations. With
 * two or more they run side by side and split the root share (the DOM set,
 * the heavier one, takes the odd worker); with one they run one after the
 * other in the same lane. Either way the root group never uses more workers
 * than `planWorkers` gave it.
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

/**
 * The node-set files a tier runs, as `./`-prefixed paths; with a contention
 * class, only that class's files (`test-tiers.ts`).
 */
export function rootNodeTestPaths(
  tier: TestTier,
  files: readonly string[] = ROOT_NODE_TEST_FILES,
  contention?: TestContention,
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
    .filter(
      (file) =>
        contention === undefined ||
        isContentionSensitiveTestFile(file, owner) === (contention === "sensitive"),
    )
    .map((file) => `./${file}`);
}

/**
 * The root group's invocations for one aggregate run. `selection` is the
 * tier's root selection (`tierArguments`), `undefined` when the tier runs no
 * root file; `flags(name, parallel)` gives the arguments both invocations
 * share, with `name` naming the durations file. With a contention class the
 * selection is that class's (`tierArguments` with the same class), the groups
 * carry the class, and the sensitive class's names and durations files gain
 * {@link CONTENTION_SENSITIVE_SUFFIX}.
 */
export function buildRootGroups(
  tier: TestTier,
  selection: string[] | undefined,
  rootWorkers: number,
  flags: (name: string, parallel: number) => string[],
  contention?: TestContention,
): TestGroup[] {
  // The DOM set leaves the node set out: by path for an explicit file list
  // (the slow tier, or the sensitive class), by ignore pattern under a
  // discovery root.
  const explicit = tier === "slow" || contention === "sensitive";
  const domSelection =
    selection && explicit
      ? selection.filter((file) => !isRootNodeTestFile(file))
      : selection && [
          ...selection,
          ...ROOT_NODE_TEST_FILES.map((file) => `--path-ignore-patterns=${file}`),
        ];
  const nodePaths = rootNodeTestPaths(tier, ROOT_NODE_TEST_FILES, contention);
  const workers = splitRootWorkers(rootWorkers);
  const withDom = domSelection !== undefined && domSelection.length > 0;
  const sensitive = contention === "sensitive" && tier !== "slow";
  const suffix = sensitive ? CONTENTION_SENSITIVE_SUFFIX : "";
  const timingsSuffix = sensitive ? "-contention-sensitive" : "";
  const marked = contention ? { contention } : {};
  const domName = ROOT_DOM_GROUP + suffix;
  const groups: TestGroup[] = [];
  if (withDom)
    groups.push({
      name: domName,
      workers: workers.dom,
      command: "bun",
      args: ["test", ...domSelection, ...flags(`root${timingsSuffix}`, workers.dom)],
      ...marked,
    });
  if (nodePaths.length > 0)
    groups.push({
      // No Happy DOM and no renderer mocks, through tests/root-preload.ts.
      // Bun's workers inherit the variable that selects it.
      name: ROOT_NODE_GROUP + suffix,
      workers: workers.node,
      command: "bun",
      args: ["test", ...nodePaths, ...flags(`root-node${timingsSuffix}`, workers.node)],
      env: { ...ROOT_NODE_TEST_ENV },
      ...marked,
      // One root worker: the node set waits for the DOM set, in its lane.
      ...(workers.sequential && withDom ? { after: domName } : {}),
    });
  return groups;
}

/**
 * Appended to a contention-sensitive group's name when the same run also has
 * a tolerant group for the same files' package (`test-tiers.ts`).
 */
export const CONTENTION_SENSITIVE_SUFFIX = " (contention-sensitive)";
