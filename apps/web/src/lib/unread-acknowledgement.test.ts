import { describe, expect, test } from "bun:test";
import type { EnvironmentPaneState } from "@/stores/paneLayoutStore";
import type { TabInfo } from "@/types/paneLayout";
import { unreadAcknowledgement as decide } from "./unread-acknowledgement";

const key = (tabId: string) => `env-env-1:${tabId}`;

function unreadAcknowledgement(
  environment: Parameters<typeof decide>[0],
  layout: Parameters<typeof decide>[1],
  hydration: Parameters<typeof decide>[2],
  mobile = false,
) {
  return decide(
    environment,
    layout,
    hydration,
    mobile,
    new Map(
      (environment.unreadSessionKeys ?? []).map((key) => [
        key,
        { activityAt: new Date(0).toISOString(), sessionId: key },
      ]),
    ),
  );
}

function tab(id: string, extra: Partial<TabInfo> = {}): TabInfo {
  return { id, type: "agent-native", ...extra } as TabInfo;
}

function layout(
  leaves: Array<{ tabs: TabInfo[]; activeTabId: string | null }>,
): EnvironmentPaneState {
  const [first, second] = leaves.map((leaf, index) => ({
    kind: "leaf" as const,
    id: `pane-${index}`,
    ...leaf,
  }));
  return {
    root: second
      ? { kind: "split", id: "split", direction: "horizontal", children: [first!, second] }
      : first!,
    activePaneId: "pane-0",
    containerId: null,
  } as EnvironmentPaneState;
}

describe("unreadAcknowledgement", () => {
  test("a badge without attributed sessions belongs to the environment", () => {
    expect(unreadAcknowledgement({ id: "env-1" }, undefined, undefined)).toEqual({
      kind: "environment",
    });
    expect(
      unreadAcknowledgement({ id: "env-1", unreadSessionKeys: [] }, undefined, "done"),
    ).toEqual({ kind: "environment" });
  });

  test("a shown Claude tmux tab acknowledges its failure without a render receipt", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("term"), key("native")] };
    const shown = layout([
      { tabs: [tab("term", { type: "claude-tmux" })], activeTabId: "term" },
      { tabs: [tab("native")], activeTabId: "native" },
    ]);
    // No receipts at all: only the terminal is acknowledged by being shown.
    expect(decide(environment, shown, "done", false, new Map())).toEqual({
      kind: "sessions",
      sessionKeys: [key("term")],
    });
    const hidden = layout([
      { tabs: [tab("term", { type: "claude-tmux" }), tab("other")], activeTabId: "other" },
    ]);
    expect(decide(environment, hidden, "done", false, new Map())).toEqual({ kind: "none" });
  });

  test("waits for the environment's tabs before deciding", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("a")] };
    expect(unreadAcknowledgement(environment, undefined, undefined).kind).toBe("pending");
    const known = layout([{ tabs: [tab("a")], activeTabId: "a" }]);
    expect(unreadAcknowledgement(environment, known, "pending").kind).toBe("pending");
  });

  test("only the selected tab of a pane acknowledges its session", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("a")] };
    const otherSelected = layout([{ tabs: [tab("a"), tab("b")], activeTabId: "b" }]);
    expect(unreadAcknowledgement(environment, otherSelected, "done")).toEqual({ kind: "none" });
    const selected = layout([{ tabs: [tab("a"), tab("b")], activeTabId: "a" }]);
    expect(unreadAcknowledgement(environment, selected, "done")).toEqual({
      kind: "sessions",
      sessionKeys: [key("a")],
    });
  });

  test("every split pane's selected tab is on screen; unseen sessions remain", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("a"), key("c"), key("d")] };
    const split = layout([
      { tabs: [tab("a"), tab("b")], activeTabId: "a" },
      { tabs: [tab("c"), tab("d")], activeTabId: "c" },
    ]);
    expect(unreadAcknowledgement(environment, split, "done")).toEqual({
      kind: "sessions",
      sessionKeys: [key("a"), key("c")],
    });
  });

  test("an attributed result stays unread after a layout restore without its tab", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("closed"), key("a")] };
    const fallback = layout([{ tabs: [tab("a"), tab("b")], activeTabId: "b" }]);
    expect(unreadAcknowledgement(environment, fallback, "done")).toEqual({ kind: "none" });
    const placeholder = layout([{ tabs: [], activeTabId: null }]);
    expect(unreadAcknowledgement(environment, placeholder, undefined)).toEqual({ kind: "pending" });
  });

  test("only the selected mobile pane can acknowledge even when both views have read updates", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("a"), key("b")] };
    const split = layout([
      { tabs: [tab("a")], activeTabId: "a" },
      { tabs: [tab("b")], activeTabId: "b" },
    ]);
    expect(unreadAcknowledgement(environment, split, "done", true)).toEqual({
      kind: "sessions",
      sessionKeys: [key("a")],
    });
    expect(
      unreadAcknowledgement(environment, { ...split, activePaneId: "pane-1" }, "done", true),
    ).toEqual({
      kind: "sessions",
      sessionKeys: [key("b")],
    });
  });

  test("an agent embedded in a shown design canvas is on screen unless its panel is closed", () => {
    const environment = { id: "env-1", unreadSessionKeys: [key("agent")] };
    const open = layout([
      {
        tabs: [
          tab("canvas", { type: "design-canvas" } as Partial<TabInfo>),
          tab("agent", { embeddedIn: "canvas" }),
        ],
        activeTabId: "canvas",
      },
    ]);
    expect(unreadAcknowledgement(environment, open, "done").kind).toBe("sessions");
    const closed = layout([
      {
        tabs: [
          tab("canvas", {
            type: "design-canvas",
            designCanvasData: { canvasId: "c", agentPanel: { dock: "left", open: false } },
          } as Partial<TabInfo>),
          tab("agent", { embeddedIn: "canvas" }),
        ],
        activeTabId: "canvas",
      },
    ]);
    expect(unreadAcknowledgement(environment, closed, "done")).toEqual({ kind: "none" });
  });
});
