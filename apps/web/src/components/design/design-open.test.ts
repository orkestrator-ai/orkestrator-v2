import { describe, expect, test } from "bun:test";
import {
  decideDesignOpen,
  planDesignLaunch,
  type DesignLayoutFacts,
  type DesignTabLike,
} from "./design-open";

const MAX = 4;

function tabs(count: number, extra: DesignTabLike[] = []): DesignTabLike[] {
  return [
    ...Array.from({ length: count }, (_, index) => ({ id: `t${index}`, type: "plain" })),
    ...extra,
  ];
}

function facts(overrides: Partial<DesignLayoutFacts> = {}): DesignLayoutFacts {
  return { tabs: [], maxTabs: MAX, canSplit: true, hasCurrentPane: true, ...overrides };
}

const openCanvas: DesignTabLike = {
  id: "design-1",
  type: "design-canvas",
  designCanvasData: { canvasId: "canvas-a" },
};

describe("decideDesignOpen", () => {
  test("focuses an existing tab even at the tab limit and maximum split depth", () => {
    const decision = decideDesignOpen(
      "canvas-a",
      "split",
      facts({ tabs: tabs(MAX - 1, [openCanvas]), canSplit: false }),
    );
    expect(decision).toEqual({ kind: "focus", tabId: "design-1" });
  });

  test("does not treat another canvas's tab as a match", () => {
    const decision = decideDesignOpen("canvas-b", "current", facts({ tabs: [openCanvas] }));
    expect(decision).toEqual({ kind: "create", placement: "current", fellBack: false });
  });

  test("refuses a new tab at the tab limit, including the current pane", () => {
    for (const placement of ["split", "current"] as const) {
      const decision = decideDesignOpen("canvas-b", placement, facts({ tabs: tabs(MAX) }));
      expect(decision.kind).toBe("refuse");
      if (decision.kind === "refuse") {
        expect(decision.reason).toBe("tab-limit");
        expect(decision.message).toContain("never deletes the design");
        expect(decision.message).toContain("Saved designs");
        expect(decision.message).not.toContain("from Open");
      }
    }
  });

  test("falls back to the current pane when split depth prevents a split", () => {
    expect(decideDesignOpen("canvas-b", "split", facts({ canSplit: false }))).toEqual({
      kind: "create",
      placement: "current",
      fellBack: true,
    });
  });

  test("opens beside when a split is possible", () => {
    expect(decideDesignOpen("canvas-b", "split", facts())).toEqual({
      kind: "create",
      placement: "split",
      fellBack: false,
    });
  });

  test("refuses when there is no pane to receive the tab", () => {
    const decision = decideDesignOpen("canvas-b", "current", facts({ hasCurrentPane: false }));
    expect(decision.kind === "refuse" && decision.reason).toBe("no-pane");
  });
});

describe("planDesignLaunch", () => {
  test("needs one free tab, because the agent opens inside the design", () => {
    expect(
      planDesignLaunch({ environmentReady: true, facts: facts({ tabs: tabs(MAX - 1) }) }),
    ).toEqual({
      ok: true,
      placement: "current",
    });
    const full = planDesignLaunch({ environmentReady: true, facts: facts({ tabs: tabs(MAX) }) });
    expect(full.ok).toBe(false);
    if (!full.ok) {
      expect(full.reason).toBe("tab-limit");
      expect(full.message).toContain("a free tab");
    }
  });

  test("an agent embedded in an open design does not use up a tab", () => {
    const withEmbedded = [
      ...tabs(MAX - 2),
      { id: "design-1", type: "design-canvas", designCanvasData: { canvasId: "c1" } },
      { id: "agent-1", type: "claude", embeddedIn: "design-1" },
    ];
    expect(
      planDesignLaunch({ environmentReady: true, facts: facts({ tabs: withEmbedded }) }),
    ).toEqual({
      ok: true,
      placement: "current",
    });
  });

  test("refuses before creating anything when the environment is not ready", () => {
    const plan = planDesignLaunch({ environmentReady: false, facts: facts() });
    expect(plan.ok === false && plan.reason).toBe("environment");
  });

  test("opens a new design as a tab of the current pane, whatever the split depth", () => {
    for (const canSplit of [true, false])
      expect(
        planDesignLaunch({
          environmentReady: true,
          facts: facts({ canSplit }),
        }),
      ).toEqual({ ok: true, placement: "current" });
  });
});
