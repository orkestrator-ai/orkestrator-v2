/**
 * Efficiency item 3002: counts the components React renders in each commit.
 *
 * Preload it ahead of a web test (`--preload`) to fill the reader in
 * `src/test/react-render-probe.ts`. It installs the hook React DOM looks for
 * at load time (`__REACT_DEVTOOLS_GLOBAL_HOOK__`, the one the DevTools use), so
 * it must run before anything imports `react-dom/client`.
 *
 * A component counts as rendered in a commit when its function or class ran:
 * a mount, or an update whose fiber carries React's `PerformedWork` flag. The
 * walk follows only subtrees React reconciled (a subtree whose child pointer
 * is unchanged bailed out wholesale), the same rule the DevTools profiler
 * uses, so a memoised component that bailed out is not counted, and a
 * component the compiler memoised is counted while the children whose
 * elements it kept are not.
 */

interface Fiber {
  tag: number;
  flags: number;
  type: unknown;
  elementType: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
}

interface FiberRoot {
  current: Fiber;
}

export interface RenderProbeTotals {
  commits: number;
  componentRenders: number;
  byComponent: Record<string, number>;
}

// React's work tags for components whose render function runs.
const FUNCTION_COMPONENT = 0;
const CLASS_COMPONENT = 1;
const FORWARD_REF = 11;
const SIMPLE_MEMO_COMPONENT = 15;
const COMPONENT_TAGS = new Set([
  FUNCTION_COMPONENT,
  CLASS_COMPONENT,
  FORWARD_REF,
  SIMPLE_MEMO_COMPONENT,
]);
// ReactFiberFlags.PerformedWork.
const PERFORMED_WORK = 0b1;

function componentName(fiber: Fiber): string {
  const type = (fiber.type ?? fiber.elementType) as
    | { displayName?: string; name?: string; render?: { displayName?: string; name?: string } }
    | undefined;
  if (typeof type === "function" || (type && typeof type === "object")) {
    return (
      type.displayName || type.name || type.render?.displayName || type.render?.name || "Anonymous"
    );
  }
  return "Anonymous";
}

let totals: RenderProbeTotals = { commits: 0, componentRenders: 0, byComponent: {} };
let injected = false;

function count(fiber: Fiber): void {
  const name = componentName(fiber);
  totals.componentRenders += 1;
  totals.byComponent[name] = (totals.byComponent[name] ?? 0) + 1;
}

function countMounted(first: Fiber | null): void {
  for (let fiber = first; fiber; fiber = fiber.sibling) {
    if (COMPONENT_TAGS.has(fiber.tag)) count(fiber);
    countMounted(fiber.child);
  }
}

function countUpdated(first: Fiber | null): void {
  for (let fiber = first; fiber; fiber = fiber.sibling) {
    const previous = fiber.alternate;
    if (!previous) {
      if (COMPONENT_TAGS.has(fiber.tag)) count(fiber);
      countMounted(fiber.child);
      continue;
    }
    if (COMPONENT_TAGS.has(fiber.tag) && (fiber.flags & PERFORMED_WORK) !== 0) count(fiber);
    // An unchanged child pointer means React bailed out of the whole subtree.
    if (fiber.child !== previous.child) countUpdated(fiber.child);
  }
}

const globals = globalThis as typeof globalThis & {
  __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown;
  __orkestratorRenderProbe?: {
    reset(): void;
    read(): RenderProbeTotals;
  };
};

if (globals.__REACT_DEVTOOLS_GLOBAL_HOOK__ === undefined) {
  globals.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    isDisabled: false,
    supportsFiber: true,
    renderers: new Map(),
    inject() {
      injected = true;
      return 1;
    },
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    setStrictMode() {},
    onCommitFiberRoot(_rendererId: number, root: FiberRoot) {
      totals.commits += 1;
      // The host root is not a component; walking from it applies the same
      // bail-out rule to its own child.
      countUpdated(root.current);
    },
  };
}

globals.__orkestratorRenderProbe = {
  reset() {
    totals = { commits: 0, componentRenders: 0, byComponent: {} };
  },
  read() {
    if (!injected) {
      throw new Error(
        "render probe: React DOM loaded before the probe preload; pass it first with --preload",
      );
    }
    return { ...totals, byComponent: { ...totals.byComponent } };
  },
};
