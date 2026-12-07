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

/** Folds the separators runners use between titles into one, for matching. */
function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s*(?:›|>|::)\s*/g, " > ")
    .replace(/\s+/g, " ")
    .trim();
}

function sameFile(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return true;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * The failure triage's verdict on a failing test, matched on its file and its
 * title. The triage writes the runner's full title, which may carry more
 * context (a project, the file) than the list's, so its last titles are what
 * must agree.
 */
export function matchTestVerdict(
  test: ReviewValidationTestCase,
  verdicts: readonly ReviewValidationTestVerdict[] | undefined,
): ReviewValidationTestVerdict | undefined {
  if (!verdicts || test.status !== "failed") return undefined;
  const leaf = normalizeTitle(test.name);
  const full = normalizeTitle([...test.groups, test.name].join(" > "));
  return verdicts.find((verdict) => {
    if (!sameFile(verdict.file, test.file)) return false;
    const name = normalizeTitle(verdict.name);
    return (
      name === full || name === leaf || name.endsWith(` > ${full}`) || name.endsWith(` > ${leaf}`)
    );
  });
}

/**
 * The tests to show. A report with no list of its own (an older run, a runner
 * whose output the worker could not read) still lists the failures the
 * triage named.
 */
export function reportTests(report: ReviewValidationTestReport): ReviewValidationTestCase[] {
  if (report.tests.length > 0 || !report.verdicts?.length) return report.tests;
  return report.verdicts.map((verdict) => ({
    file: verdict.file,
    groups: [],
    name: verdict.name,
    status: "failed",
    runner: "triage",
  }));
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
    const verdict = matchTestVerdict(test, verdicts);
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

/** "2 failed · 46 passed · 1 skipped", in that order, omitting zeros. */
export function testCountsLabel(counts: TestCounts): string {
  return [
    counts.failed ? `${counts.failed} failed` : "",
    counts.passed ? `${counts.passed} passed` : "",
    counts.skipped ? `${counts.skipped} skipped` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
