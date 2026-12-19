/**
 * Plan item 3003 (LA-6): while the command node's workspace waits for its
 * first authoritative read, the main area draws the selected environment's
 * last tab bar and panes from the snapshot instead of project cards. The
 * replica is a picture: no interactive control, no real tab component, and
 * generic labels only.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import {
  NODE_SNAPSHOT_VERSION,
  type NodeSnapshot,
  type SnapshotPaneLayout,
} from "@/lib/node-scope/snapshot-store";
import { NodeSnapshotPreview } from "./NodeSnapshotPreview";

const NOW = new Date(10_000);

function snapshot(layout: Partial<SnapshotPaneLayout> = {}): NodeSnapshot {
  return {
    version: NODE_SNAPSHOT_VERSION,
    nodeId: "bk_local",
    savedAt: 5_000,
    projects: [
      {
        id: "project-1",
        name: "Checkout",
        gitUrl: "git@github.com:acme/checkout.git",
        localPath: null,
        addedAt: "2026-11-01T10:00:00.000Z",
        order: 0,
      },
    ],
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "feature",
        branch: "feature/x",
        containerId: null,
        status: "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: "2026-11-02T10:00:00.000Z",
        networkAccessMode: "full",
        order: 0,
        environmentType: "local",
      },
    ],
    config: null,
    paneLayouts: [
      {
        environmentId: "env-1",
        activePaneId: "left",
        activeTabId: "t1",
        tabIds: ["t1", "t2", "t3"],
        ...layout,
      },
    ],
    selection: { projectId: "project-1", environmentId: "env-1" },
  };
}

const SPLIT_SHAPE: SnapshotPaneLayout["shape"] = [
  { kind: "split", direction: "horizontal", sizes: [60, 40] },
  {
    kind: "leaf",
    id: "left",
    active: 0,
    tabs: [{ type: "agent-native", platform: "claude" }, { type: "plain" }],
  },
  { kind: "leaf", id: "right", active: 0, tabs: [{ type: "file" }] },
];

describe("NodeSnapshotPreview's layout replica (3003)", () => {
  afterEach(() => {
    cleanup();
    mock.restore();
  });

  test("draws the selected environment's tab bar and panes with generic labels", () => {
    render(
      <NodeSnapshotPreview
        snapshot={snapshot({ shape: SPLIT_SHAPE })}
        machine="This machine"
        phase="refreshing"
        now={NOW}
      />,
    );
    const replica = screen.getByTestId("snapshot-layout-replica");
    expect(screen.queryByTestId("node-snapshot-preview") === null).toBe(true);
    expect(replica.querySelectorAll("[data-replica-pane]")).toHaveLength(2);
    expect(replica.querySelectorAll("[data-replica-tab-strip]")).toHaveLength(2);
    const labels = Array.from(replica.querySelectorAll("[data-replica-tab]"), (tab) =>
      tab.textContent?.trim(),
    );
    expect(labels).toEqual(["Claude 1", "Terminal 2", "File 3"]);
    // Each pane shows the placeholder of its selected tab's type.
    const surfaces = Array.from(
      replica.querySelectorAll("[data-testid=tab-launch-shimmer]"),
      (node) => node.getAttribute("data-surface"),
    );
    expect(surfaces).toEqual(["agent", "file"]);
    // The split keeps its sizes, as the resizable panels lay them out.
    const panels = replica.querySelectorAll<HTMLElement>("[data-replica-panel]");
    expect(Array.from(panels, (panel) => panel.style.flexGrow)).toEqual(["60", "40"]);
    // The stale marker stays outside the inert picture, so it is still announced.
    expect(screen.getByRole("status").textContent).toContain("Refreshing");
  });

  test("renders no interactive control and mounts no real tab component", () => {
    render(
      <NodeSnapshotPreview
        snapshot={snapshot({ shape: SPLIT_SHAPE })}
        machine="This machine"
        phase="refreshing"
        now={NOW}
      />,
    );
    const replica = screen.getByTestId("snapshot-layout-replica");
    expect(
      replica.querySelectorAll(
        "button, a, input, textarea, select, [tabindex], [role=tab], [role=tablist], [role=button], [contenteditable]",
      ),
    ).toHaveLength(0);
    // Real panes and tabs carry these; the replica draws neither.
    expect(replica.querySelectorAll("[data-pane-leaf], [data-tab-close], .xterm")).toHaveLength(0);
    const picture = replica.firstElementChild as HTMLElement;
    expect(picture.hasAttribute("inert")).toBe(true);
    expect(picture.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
  });

  test("on a phone it reserves the switcher row and only draws the selected pane", () => {
    spyOn(window, "matchMedia").mockImplementation((query) => {
      const media = new EventTarget();
      return Object.assign(media, {
        matches: true,
        media: query,
        onchange: null,
      }) as MediaQueryList;
    });
    render(
      <NodeSnapshotPreview
        snapshot={snapshot({ shape: SPLIT_SHAPE, activePaneId: "right" })}
        machine="This machine"
        phase="refreshing"
      />,
    );
    const replica = screen.getByTestId("snapshot-layout-replica");
    expect(replica.querySelector("[data-replica-pane-switcher]")?.textContent).toBe(
      "1. Claude 12. File 3",
    );
    expect(replica.querySelectorAll("[data-replica-pane]")).toHaveLength(1);
    expect(
      Array.from(replica.querySelectorAll("[data-replica-tab]"), (tab) => tab.textContent),
    ).toEqual(["File 3"]);
    expect(replica.querySelectorAll("button, [role=tab], [tabindex]")).toHaveLength(0);
  });

  test.each([
    { phone: false, rows: 2 },
    { phone: true, rows: 0 },
  ])(
    "a project Home's toolbar placeholders match the live workspace (phone: $phone)",
    ({ phone, rows }) => {
      const saved = snapshot({ shape: SPLIT_SHAPE });
      const home: NodeSnapshot = {
        ...saved,
        environments: saved.environments.map((environment) => ({
          ...environment,
          projectHome: true,
        })),
        selection: { ...saved.selection, projectHomeVisible: true },
      };
      const { container } = render(
        <NodeSnapshotPreview
          snapshot={home}
          machine="This machine"
          phase="refreshing"
          now={NOW}
          remoteChrome={{ showFiles: false, phone }}
        />,
      );
      // The desktop reserves the toolbar and the project navigation row; a
      // phone's live workspace draws neither, so its preview reserves nothing
      // and the panes do not move when the workspace takes over.
      const placeholder = container.querySelector("main")!.previousElementSibling;
      expect(placeholder?.children.length ?? 0).toBe(rows);
    },
  );

  test("a snapshot from the previous build (no shape) falls back to the project list", () => {
    render(
      <NodeSnapshotPreview
        snapshot={snapshot()}
        machine="This machine"
        phase="refreshing"
        now={NOW}
      />,
    );
    expect(screen.queryByTestId("snapshot-layout-replica") === null).toBe(true);
    expect(screen.getByTestId("node-snapshot-preview")).toBeDefined();
    expect(screen.getByText("Checkout")).toBeDefined();
  });
});
