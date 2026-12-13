import { describe, expect, test } from "bun:test";
import { reloadFlowReaderStore } from "@/test/flow-reader-reload";
import { MAX_REMEMBERED_FLOW_VIEWS } from "./flowGraphViewStore";
import { MAX_REMEMBERED_INSPECTOR_TABS, useFlowReaderStore } from "./flowReaderStore";

const store = () => useFlowReaderStore.getState();

describe("flowReaderStore", () => {
  test("keeps the pin, inspector tabs and both overview offsets across a reload", async () => {
    store().setPinned("node\u0000run-1", "plan");
    store().setInspectorTab("node\u0000run-1", "review", "tests");
    store().setScrollTop("node\u0000run-1", "expanded", 420);
    store().setScrollTop("node\u0000run-1", "collapsed", 80);
    await reloadFlowReaderStore();
    expect(store().entries["node\u0000run-1"]).toEqual({
      pinnedId: "plan",
      inspectorTabs: { review: "tests" },
      scrollTop: { expanded: 420, collapsed: 80 },
    });
  });

  test("unpinning keeps following the run and forgets an empty view", async () => {
    store().setPinned("view", "plan");
    store().setPinned("view", null);
    expect(store().entries.view).toBeUndefined();
    store().setPinned("view", "plan");
    store().setScrollTop("view", "expanded", 10);
    store().setPinned("view", null);
    await reloadFlowReaderStore();
    expect(store().entries.view).toEqual({ scrollTop: { expanded: 10 } });
  });

  test("remembers a bounded number of views and inspector tabs, oldest dropped", () => {
    for (let index = 0; index <= MAX_REMEMBERED_FLOW_VIEWS; index += 1) {
      store().setPinned(`view-${index}`, "plan");
    }
    const keys = Object.keys(store().entries);
    expect(keys).toHaveLength(MAX_REMEMBERED_FLOW_VIEWS);
    expect(keys[0]).toBe("view-1");
    for (let index = 0; index <= MAX_REMEMBERED_INSPECTOR_TABS; index += 1) {
      store().setInspectorTab("tabs", `node-${index}`, "tests");
    }
    const tabs = Object.keys(store().entries.tabs!.inspectorTabs!);
    expect(tabs).toHaveLength(MAX_REMEMBERED_INSPECTOR_TABS);
    expect(tabs[0]).toBe("node-1");
  });

  test("ignores unusable stored values", async () => {
    const name = useFlowReaderStore.persist.getOptions().name!;
    window.sessionStorage.setItem(
      name,
      JSON.stringify({
        version: 1,
        state: {
          entries: {
            good: { pinnedId: "plan", scrollTop: { expanded: -5, collapsed: 12 } },
            junk: { pinnedId: 4, inspectorTabs: { a: 1 }, scrollTop: "far" },
            other: "nope",
          },
        },
      }),
    );
    await useFlowReaderStore.persist.rehydrate();
    expect(store().entries).toEqual({
      good: { pinnedId: "plan", scrollTop: { collapsed: 12 } },
    });
    store().setScrollTop("good", "expanded", Number.NaN);
    expect(store().entries.good!.scrollTop).toEqual({ collapsed: 12 });
  });
});
