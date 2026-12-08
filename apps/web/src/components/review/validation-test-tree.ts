/**
 * Shapes one validation command's per-test results
 * (`ReviewValidationTestReport`) into the Tests table's expandable tree:
 * file, then each enclosing group, then the tests, with counts and durations
 * rolled up so a collapsed group still says what it holds.
 */
import type {
  ReviewValidationTestCase,
  ReviewValidationTestReport,
  ReviewValidationTestVerdict,
} from "@orkestrator/protocol/review-workflow";

export type TestCounts = { passed: number; failed: number; skipped: number };
export type TestTreeFilter = "all" | "failed" | "skipped";

export interface TestTreeNode {
  /** Stable within one report: the path of labels from the root. */
  id: string;
  label: string;
  /** The top level of a tree whose tests name their file. */
  isFile: boolean;
  counts: TestCounts;
  /** Sum of the known durations below this node. */
  durationMs?: number;
  children: TestTreeNode[];
  /** Set on a leaf. */
  test?: ReviewValidationTestCase;
  verdict?: ReviewValidationTestVerdict;
}

const emptyCounts = (): TestCounts => ({ passed: 0, failed: 0, skipped: 0 });

function titleParts(text: string): string[] {
  const separator = text.includes(" › ") ? " › " : text.includes(" > ") ? " > " : "::";
  return text
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizedFile(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function fileRank(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 2 : 1;
  const left = normalizedFile(a);
  const right = normalizedFile(b);
  if (left === right) return 3;
  return left.endsWith("/" + right) || right.endsWith("/" + left) ? 2 : 0;
}

function isFlaky(verdict: ReviewValidationTestVerdict): boolean {
  return verdict.outcome === "flaky" || verdict.reasons.includes("passed-on-retry");
}

/** Match full titles before using an unqualified, unambiguous leaf title. */
export function matchTestVerdict(
  test: ReviewValidationTestCase,
  verdicts: readonly ReviewValidationTestVerdict[] | undefined,
  uniqueLeaf = true,
  uniqueFileLeaf = uniqueLeaf,
): ReviewValidationTestVerdict | undefined {
  if (!verdicts || test.status === "skipped" || test.count !== undefined) return undefined;
  const normalize = (title: string) => titleParts(title).join(" > ");
  const full = normalize([...test.groups, test.name].join(" > "));
  const leaf = normalize(test.name);
  let match: ReviewValidationTestVerdict | undefined;
  let best = 0;
  for (const verdict of verdicts) {
    if (test.status === "passed" && !isFlaky(verdict)) continue;
    const file = fileRank(verdict.file, test.file);
    if (file === 0) continue;
    const title = normalize(verdict.name);
    // A suffix can also be the full path of a different case in this file.
    const unique = file === 3 ? uniqueFileLeaf : uniqueLeaf;
    const titleRank =
      title === full
        ? 3
        : unique && test.groups.length > 0 && title.endsWith(" > " + full)
          ? 2
          : unique && title === leaf
            ? 1
            : 0;
    if (titleRank === 0 || (test.groups.length === 0 && !unique)) continue;
    // A missing file cannot distinguish equally plausible titles in two files.
    const rank = file === 1 ? 1 : titleRank * 4 + file;
    if (rank > best) {
      best = rank;
      match = verdict;
    } else if (rank === best) {
      match = undefined;
    }
  }
  return match;
}

/** Use triage's named cases when the worker could not produce a list. */
export function reportTests(report: ReviewValidationTestReport): ReviewValidationTestCase[] {
  if (report.tests.length > 0 || !report.verdicts?.length) return report.tests;
  return report.verdicts.map((verdict) => {
    const groups = titleParts(verdict.name);
    const name = groups.pop() ?? verdict.name;
    return {
      file: verdict.file,
      groups,
      name,
      status: isFlaky(verdict) ? "passed" : "failed",
      runner: "triage",
    };
  });
}

export function buildTestTree(
  tests: readonly ReviewValidationTestCase[],
  verdicts?: readonly ReviewValidationTestVerdict[],
): TestTreeNode[] {
  const roots: TestTreeNode[] = [];
  const index = new Map<string, TestTreeNode>();
  const child = (siblings: TestTreeNode[], parentId: string, label: string, isFile: boolean) => {
    const id = `${parentId}\u0000${isFile ? "f" : "g"}:${label}`;
    let node = index.get(id);
    if (!node) {
      node = { id, label, isFile, counts: emptyCounts(), children: [] };
      index.set(id, node);
      siblings.push(node);
    }
    return node;
  };
  const leafCounts = new Map<string, number>();
  const fileLeafCounts = new Map<string, number>();
  const leafKey = (test: ReviewValidationTestCase) => JSON.stringify([test.file, test.name]);
  if (verdicts?.length) {
    for (const test of tests) {
      const key = leafKey(test);
      leafCounts.set(test.name, (leafCounts.get(test.name) ?? 0) + 1);
      fileLeafCounts.set(key, (fileLeafCounts.get(key) ?? 0) + 1);
    }
  }
  tests.forEach((test, position) => {
    const path: TestTreeNode[] = [];
    let siblings = roots;
    let parentId = "";
    const labels: Array<[string, boolean]> = [
      ...(test.file !== null ? [[test.file, true] as [string, boolean]] : []),
      ...test.groups.map((group) => [group, false] as [string, boolean]),
    ];
    for (const [label, isFile] of labels) {
      const node = child(siblings, parentId, label, isFile);
      path.push(node);
      siblings = node.children;
      parentId = node.id;
    }
    const count = test.count ?? 1;
    const leaf: TestTreeNode = {
      id: `${parentId}\u0000t:${position}`,
      label: test.name,
      isFile: false,
      counts: { ...emptyCounts(), [test.status]: count },
      children: [],
      test,
      ...(test.durationMs !== undefined ? { durationMs: test.durationMs } : {}),
    };
    const uniqueLeaf = leafCounts.get(test.name) === 1;
    const uniqueFileLeaf = fileLeafCounts.get(leafKey(test)) === 1;
    const verdict = matchTestVerdict(test, verdicts, uniqueLeaf, uniqueFileLeaf);
    if (verdict) leaf.verdict = verdict;
    siblings.push(leaf);
    for (const node of path) {
      node.counts[test.status] += count;
      if (test.durationMs !== undefined) node.durationMs = (node.durationMs ?? 0) + test.durationMs;
    }
  });
  return roots;
}

export function totalCounts(nodes: readonly TestTreeNode[]): TestCounts {
  const total = emptyCounts();
  for (const node of nodes) {
    total.passed += node.counts.passed;
    total.failed += node.counts.failed;
    total.skipped += node.counts.skipped;
  }
  return total;
}

/** Keeps the tests of one status and the groups that hold them. */
export function filterTestTree(
  nodes: readonly TestTreeNode[],
  filter: TestTreeFilter,
): TestTreeNode[] {
  if (filter === "all") return nodes as TestTreeNode[];
  const kept: TestTreeNode[] = [];
  for (const node of nodes) {
    if (node.counts[filter] === 0) continue;
    if (node.test) kept.push(node);
    else kept.push({ ...node, children: filterTestTree(node.children, filter) });
  }
  return kept;
}

/** Groups that open by default: every group holding a failure. */
export function defaultExpandedGroups(nodes: readonly TestTreeNode[]): Set<string> {
  const expanded = new Set<string>();
  const visit = (list: readonly TestTreeNode[]) => {
    for (const node of list) {
      if (node.test || node.counts.failed === 0) continue;
      expanded.add(node.id);
      visit(node.children);
    }
  };
  visit(nodes);
  return expanded;
}

export function formatTestDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;
}
