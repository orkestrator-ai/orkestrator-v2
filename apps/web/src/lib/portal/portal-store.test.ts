import { afterEach, beforeEach, expect, test, type mock } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { PortalStore, REFRESH_DEBOUNCE_MS } from "./portal-store";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const A = "bk_a" as BackendId;
const B = "bk_b" as BackendId;
const nodes = [A, B].map((nodeId) => ({ nodeId, projects: [], environments: [] }));

let clock: ReturnType<typeof installControlledTimeout>;
beforeEach(() => {
  clock = installControlledTimeout(REFRESH_DEBOUNCE_MS, { label: "the portal's read" });
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string) =>
    command === "get_node_summaries" ? { selfId: "bk_self", nodes } : undefined,
  );
});
afterEach(() => {
  clock.restore();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

/** A store that has read everything once, so it reads a named node alone. */
async function loadedStore(): Promise<PortalStore> {
  const store = new PortalStore();
  await store.refresh();
  invokeMock.mockClear();
  return store;
}

/** Lets the debounce pass and its reads finish; the nodes each read named (none: everything). */
async function readsAfterDebounce(): Promise<Array<string[] | undefined>> {
  clock.advance();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return invokeMock.mock.calls
    .filter(([command]) => command === "get_node_summaries")
    .map(([, args]) => (args as { nodeIds?: string[] } | undefined)?.nodeIds);
}

test.each([
  ["one machine", A],
  ["everything", undefined],
])("a cancelled read of %s neither happens nor joins the next one", async (_name, nodeId) => {
  const store = await loadedStore();
  store.scheduleRefresh(nodeId);
  expect(clock.pendingCount()).toBe(1);
  store.cancelScheduledRefresh();
  expect(clock.pendingCount()).toBe(0);
  expect(await readsAfterDebounce()).toEqual([]);

  store.scheduleRefresh(B);
  expect(await readsAfterDebounce()).toEqual([[B]]);
});
