// The root test group runs in two invocations (plan item 3004, V-7): the DOM
// set with Happy DOM and the renderer mocks, and the node set, which loads no
// DOM. The node set is the checked-in list in scripts/root-node-test-files.ts; the
// aggregate runner, `mise run test:files` and the failing-file rerun start it
// with this variable set, and tests/root-preload.ts then loads the node-only
// preload instead of the DOM one. Bun's `--parallel` workers inherit the
// environment but not `--config`, which is why this is a variable.
export const NODE_ONLY_TEST_ENV = "ORKESTRATOR_TEST_NODE_ONLY";

/**
 * The DOM globals a node-set file must not touch. Each is absent from Bun's
 * own globals, so defining it here never hides a native implementation.
 */
export const GUARDED_DOM_GLOBALS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "localStorage",
  "KeyboardEvent",
  "FileReader",
] as const;

export function nodeOnlyDomMessage(name: string): string {
  return (
    `\`${name}\` is not available: this test file is in the root group's node set ` +
    "(scripts/root-node-test-files.ts), which runs without the DOM preload. " +
    "Fix: remove the file from that list (or rerun " +
    "`bun scripts/classify-root-test-files.ts --write <test-file>`) so it runs in the DOM set."
  );
}

export class NodeOnlyDomAccessError extends ReferenceError {
  override name = "NodeOnlyDomAccessError";
}

/**
 * Whether the code reading a guarded global is a dependency. `stack` is an
 * `Error().stack` taken inside the getter; the getter's own frames are
 * skipped, and the first frame left decides.
 */
export function isDependencyAccess(stack: string | undefined): boolean {
  const frames = (stack ?? "").split("\n").filter((line) => /^\s+at /.test(line));
  const caller = frames.find((line) => !line.includes("tests/node-only.ts"));
  return caller !== undefined && caller.includes("/node_modules/");
}

/**
 * Makes each guarded DOM global throw an error that names the fix, instead of
 * the bare `ReferenceError: document is not defined` a node-set file would
 * otherwise get, whenever repository code (a test, a helper, app source)
 * reads it. A dependency probing for a DOM (`typeof document` in
 * playwright-core, for one) reads `undefined`, exactly as without the guard:
 * Node is what those libraries see when no DOM is registered, so they are no
 * reason to keep a file out of the node set.
 */
export function installNodeOnlyDomGuard(target: object = globalThis): void {
  for (const name of GUARDED_DOM_GLOBALS) {
    if (name in target) continue;
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: false,
      get() {
        if (isDependencyAccess(new Error().stack)) return undefined;
        throw new NodeOnlyDomAccessError(nodeOnlyDomMessage(name));
      },
      set(value: unknown) {
        // A test may install its own stand-in; that replaces the guard.
        Object.defineProperty(target, name, {
          configurable: true,
          enumerable: false,
          writable: true,
          value,
        });
      },
    });
  }
}
