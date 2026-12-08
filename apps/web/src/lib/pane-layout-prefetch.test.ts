import { afterEach, describe, expect, test } from "bun:test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { PersistedPaneLayout } from "@/types/paneLayout";
import {
  clearPrefetchedPaneLayouts,
  invalidatePrefetchedPaneLayout,
  MAX_PANE_LAYOUT_PREFETCHES,
  PANE_LAYOUT_PREFETCH_TTL_MS,
  prefetchPaneLayout,
  setPaneLayoutPrefetchClockForTests,
  takePrefetchedPaneLayout,
} from "./pane-layout-prefetch";

const windowScopes: WindowScope[] = [];
afterEach(() => {
  for (const windowScope of windowScopes.splice(0)) windowScope.dispose();
});

function layout(environmentId: string, revision = 1): PersistedPaneLayout {
  return {
    environmentId,
    version: PANE_LAYOUT_VERSION,
    containerId: null,
    activePaneId: "default",
    root: {
      kind: "leaf",
      id: "default",
      tabs: [{ id: "tab", type: "plain" }],
      activeTabId: "tab",
    },
    updatedAt: "2026-12-08T00:00:00.000Z",
    revision,
  };
}

function nodeScope(response: (args: Readonly<Record<string, unknown>>) => unknown) {
  const client = new FakeNodeClient({ invoke: { get_pane_layout: response } });
  const windowScope = new WindowScope();
  windowScopes.push(windowScope);
  const scope = windowScope.open({ role: "command", client });
  let now = 1_000;
  setPaneLayoutPrefetchClockForTests(scope, () => now);
  return {
    client,
    scope,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("pane-layout prefetch", () => {
  test("a prefetched layout answers hydration once, without a second read", async () => {
    const { client, scope } = nodeScope((args) => layout(String(args.environmentId)));
    expect(prefetchPaneLayout("env-1", scope)).toBe(true);
    // Pointer intent repeats while the read is young: still one read.
    expect(prefetchPaneLayout("env-1", scope)).toBe(false);
    expect(client.calls("get_pane_layout")).toHaveLength(1);

    const taken = takePrefetchedPaneLayout("env-1", scope);
    expect(await taken).toMatchObject({ environmentId: "env-1", revision: 1 });
    expect(takePrefetchedPaneLayout("env-1", scope)).toBeUndefined();
    expect(client.calls("get_pane_layout")).toHaveLength(1);
  });

  test("a prefetch for an environment never opened changes no visible state", async () => {
    const { scope } = nodeScope((args) => layout(String(args.environmentId)));
    const panes = scope.store(paneLayoutStore);
    const before = panes.getState();
    prefetchPaneLayout("env-never-opened", scope);
    await Promise.resolve();
    await Promise.resolve();
    const after = panes.getState();
    expect(after.environments).toBe(before.environments);
    expect(after.hydration).toBe(before.hydration);
    expect(after.environments.has("env-never-opened")).toBe(false);
  });

  test("an environment already hydrating or hydrated is not read ahead", () => {
    const { client, scope } = nodeScope((args) => layout(String(args.environmentId)));
    scope.store(paneLayoutStore).getState().beginHydration("env-1");
    expect(prefetchPaneLayout("env-1", scope)).toBe(false);
    expect(client.calls("get_pane_layout")).toHaveLength(0);
  });

  test("an old prefetch is not used and a new one may start", () => {
    const { client, scope, advance } = nodeScope((args) => layout(String(args.environmentId)));
    prefetchPaneLayout("env-1", scope);
    advance(PANE_LAYOUT_PREFETCH_TTL_MS);
    expect(takePrefetchedPaneLayout("env-1", scope)).toBeUndefined();
    prefetchPaneLayout("env-1", scope);
    advance(PANE_LAYOUT_PREFETCH_TTL_MS);
    expect(prefetchPaneLayout("env-1", scope)).toBe(true);
    expect(client.calls("get_pane_layout")).toHaveLength(3);
  });

  test("a layout change or a resync drops the held read", () => {
    const { scope } = nodeScope((args) => layout(String(args.environmentId)));
    prefetchPaneLayout("env-1", scope);
    prefetchPaneLayout("env-2", scope);
    invalidatePrefetchedPaneLayout("env-1", scope);
    expect(takePrefetchedPaneLayout("env-1", scope)).toBeUndefined();
    clearPrefetchedPaneLayouts(scope);
    expect(takePrefetchedPaneLayout("env-2", scope)).toBeUndefined();
  });

  test("a failed prefetch is replaced by a fresh read", async () => {
    let calls = 0;
    let fail!: (error: Error) => void;
    const { client, scope } = nodeScope((args) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_, reject) => {
          fail = reject;
        });
      }
      return layout(String(args.environmentId), 2);
    });
    prefetchPaneLayout("env-1", scope);
    const taken = takePrefetchedPaneLayout("env-1", scope);
    fail(new Error("node unreachable"));
    expect(await taken).toMatchObject({ revision: 2 });
    expect(client.calls("get_pane_layout")).toHaveLength(2);
  });

  test("holds a bounded number of reads, dropping the oldest", () => {
    const { scope } = nodeScope((args) => layout(String(args.environmentId)));
    for (let index = 0; index <= MAX_PANE_LAYOUT_PREFETCHES; index += 1) {
      prefetchPaneLayout(`env-${index}`, scope);
    }
    expect(takePrefetchedPaneLayout("env-0", scope)).toBeUndefined();
    expect(takePrefetchedPaneLayout(`env-${MAX_PANE_LAYOUT_PREFETCHES}`, scope)).toBeDefined();
  });
});
