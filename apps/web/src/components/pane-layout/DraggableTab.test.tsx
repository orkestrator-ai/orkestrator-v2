import { createSessionKey } from "@/lib/utils";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realSortable from "@dnd-kit/sortable";
import type { TabInfo } from "@/types/paneLayout";
import { createDraggableTabId } from "@/types/paneLayout";
import { sessionStore } from "@/stores/sessionStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { fileDirtyStore } from "@/stores";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { configStore } from "@/stores/configStore";
import { previewServiceStore } from "@/stores/previewServiceStore";
import {
  formatPreviewServiceUri,
  type PreviewRegistrySnapshot,
} from "@orkestrator/protocol/preview-services";
import {
  MULTI_REVIEW_ADDRESS_FINDINGS_TAB_TITLE,
  MULTI_REVIEW_LEGACY_FIX_TAB_TITLE,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { appCommandStore } from "@/test/app-command-store";
import { designStore, emptyProjection } from "@/stores/designStore";
import type { DesignCanvas } from "@orkestrator/protocol/design-canvas";

const realSortableSnapshot = { ...realSortable };

// Mutable so a test can exercise the isDragging styling branch. The factory
// result is cached by Bun, but the hook body re-reads this on every render.
let sortableIsDragging = false;
let sortableAttributes: Record<string, unknown> = {};
let sortableListeners: Record<string, unknown> = {};
let sortableTransform: unknown = null;
let sortableTransition: string | null = null;
let sortableHookId: unknown;
/** One per DraggableTab render: the component calls `useSortable` once each time. */
let sortableRenderCount = 0;
const sortableSetNodeRefMock = mock((_node: HTMLElement | null) => {});
const sortablePointerDownMock = mock((_event: unknown) => {});

function resetSortableMock() {
  sortableIsDragging = false;
  sortableAttributes = {};
  sortableListeners = {};
  sortableTransform = null;
  sortableTransition = null;
  sortableHookId = undefined;
  sortableSetNodeRefMock.mockReset();
  sortablePointerDownMock.mockReset();
}

mock.module("@dnd-kit/sortable", () => ({
  useSortable: ({ id }: { id: unknown }) => {
    sortableHookId = id;
    sortableRenderCount++;
    return {
      attributes: sortableAttributes,
      listeners: sortableListeners,
      setNodeRef: sortableSetNodeRefMock,
      transform: sortableTransform,
      transition: sortableTransition,
      isDragging: sortableIsDragging,
    };
  },
}));

const { DraggableTab } = await import("./DraggableTab");

afterAll(() => {
  mock.module("@dnd-kit/sortable", () => realSortableSnapshot);
});

function renderTab(tab: TabInfo, index = 0) {
  return renderInAppCommandScope(
    <DraggableTab
      tab={tab}
      paneId="pane-1"
      index={index}
      isActive={false}
      canClose
      onSelect={() => {}}
    />,
  );
}

/** Seed a build pipeline whose only field the tab reads is taskTitle. */
function seedPipeline(pipelineId: string, taskTitle: string) {
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map([[pipelineId, { id: pipelineId, taskTitle } as never]]),
  });
}

describe("DraggableTab title precedence", () => {
  beforeEach(() => {
    cleanup();
    resetSortableMock();
    appCommandStore(sessionStore).setState({ sessions: new Map() });
    appCommandStore(nativeAgentProjectionStore).setState({ projections: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
    appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  });

  afterEach(() => {
    cleanup();
  });

  test("includes both working and unsaved changes in the accessible name", () => {
    appCommandStore(fileDirtyStore).getState().hydrateDraft("file", "edited", "original");
    renderInAppCommandScope(
      <DraggableTab
        tab={{
          id: "file",
          type: "file",
          fileData: { filePath: "src/report.ts", containerId: "c" },
        }}
        paneId="pane-1"
        index={0}
        isActive
        isWorking
        canClose
        onSelect={() => undefined}
      />,
    );
    expect(screen.getByRole("tab", { name: "report.ts, working, unsaved changes" })).toBeTruthy();
  });

  test("a design tab is named after its design, with the tab number after it", () => {
    const canvasId = "00000000-0000-4000-8000-000000000001";
    const tab: TabInfo = { id: "design", type: "design-canvas", designCanvasData: { canvasId } };
    const render = () =>
      renderInAppCommandScope(
        <DraggableTab
          tab={tab}
          environmentId="env-1"
          paneId="pane-1"
          index={0}
          isActive={false}
          canClose
          onSelect={() => {}}
        />,
      );
    appCommandStore(designStore).setState({ projections: new Map() });
    render();
    // Until the canvas has loaded there is no name to show.
    expect(screen.getByText("Design 1")).toBeTruthy();
    cleanup();
    const key = `local|env-1|${canvasId}`;
    appCommandStore(designStore).setState({
      projections: new Map([
        [
          key,
          {
            ...emptyProjection(key, "env-1", canvasId),
            canvas: { name: "Checkout flow" } as DesignCanvas,
          },
        ],
      ]),
    });
    render();
    expect(screen.getByText("Checkout flow 1")).toBeTruthy();
    appCommandStore(designStore).setState({ projections: new Map() });
  });

  test("key-information uses the pipeline title and amber document icon", () => {
    seedPipeline("pipeline-1", "Review the brief");
    const tab: TabInfo = {
      id: "brief",
      type: "key-information",
      keyInformationTabData: {
        environmentId: "env-1",
        pipelineId: "pipeline-1",
      },
    };
    const { container } = renderTab(tab);
    expect(screen.getByText("Key info: Review the brief")).toBeTruthy();
    expect(container.querySelector("svg.lucide-file-text.text-amber-400")).toBeTruthy();
    cleanup();
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    renderTab(tab);
    expect(screen.getByText("Key information 1")).toBeTruthy();
  });

  test("the notes view of a key-information tab is titled and drawn as notes", () => {
    seedPipeline("pipeline-1", "Review the brief");
    const tab: TabInfo = {
      id: "notes",
      type: "key-information",
      keyInformationTabData: {
        environmentId: "env-1",
        pipelineId: "pipeline-1",
        view: "notes",
      },
    };
    const { container } = renderTab(tab);
    expect(screen.getByText("Notes: Review the brief")).toBeTruthy();
    expect(container.querySelector("svg.lucide-sticky-note.text-amber-400")).toBeTruthy();
    cleanup();
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    renderTab(tab);
    expect(screen.getByText("Notes 1")).toBeTruthy();
  });

  test("session.name beats every other source", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "agent-native",
      displayTitle: "Implementation",
      nativeAgentData: { platform: "claude", environmentId: "env-1" },
    };

    appCommandStore(sessionStore).setState({
      sessions: new Map([
        [
          "sess-1",
          {
            id: "sess-1",
            environmentId: "env-1",
            tabId: "tab-a",
            name: "Custom",
            status: "connected",
            sessionType: "claude",
            containerId: "c-1",
            createdAt: "2024-01-01T00:00:00.000Z",
            lastActivityAt: "2024-01-01T00:00:00.000Z",
            order: 0,
          },
        ],
      ]),
    });
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-a"), { title: "Auto Title" } as never],
      ]),
    });

    renderTab(tab, 2);

    expect(screen.getByText("Claude 3 · Custom")).toBeDefined();
  });

  test("re-renders for its own session's name, not for another terminal's session", () => {
    const tab: TabInfo = { id: "tab-a", type: "plain" };
    const session = (id: string, tabId: string, name: string) =>
      [
        id,
        {
          id,
          environmentId: "env-1",
          tabId,
          name,
          status: "connected",
          sessionType: "plain",
          containerId: "c-1",
          createdAt: "2024-01-01T00:00:00.000Z",
          lastActivityAt: "2024-01-01T00:00:00.000Z",
          order: 0,
        },
      ] as const;
    const sessions = appCommandStore(sessionStore);
    sessions.setState({
      sessions: new Map([session("sess-a", "tab-a", "Mine"), session("sess-b", "tab-b", "Other")]),
    } as never);
    renderTab(tab);
    expect(screen.getByText("Mine 1")).toBeTruthy();
    const rendersBefore = sortableRenderCount;

    // Another tab's session changes: the Map is replaced, this tab's name is not.
    act(() =>
      sessions.setState({
        sessions: new Map([
          session("sess-a", "tab-a", "Mine"),
          session("sess-b", "tab-b", "Renamed"),
        ]),
      } as never),
    );
    expect(sortableRenderCount).toBe(rendersBefore);

    act(() =>
      sessions.setState({
        sessions: new Map([
          session("sess-a", "tab-a", "Mine too"),
          session("sess-b", "tab-b", "Renamed"),
        ]),
      } as never),
    );
    expect(screen.getByText("Mine too 1")).toBeTruthy();
  });

  test("review tabs keep their numbered workflow title after the agent names the session", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "agent-native",
      displayTitle: "Review",
      isReviewTab: true,
      nativeAgentData: { platform: "claude", environmentId: "env-1" },
    };

    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-a"), { title: "Auto Title" } as never],
      ]),
    });

    renderTab(tab, 0);

    expect(screen.getByText("Review 1")).toBeDefined();
    expect(screen.queryByText("Auto Title") === null).toBe(true);
  });

  test("custom Multi Review fix tabs keep their fix title", () => {
    const tab: TabInfo = {
      id: "tab-fix",
      type: "agent-native",
      displayTitle: MULTI_REVIEW_ADDRESS_FINDINGS_TAB_TITLE,
      isReviewTab: true,
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-fix"), { title: "Generated review title" } as never],
      ]),
    });

    renderTab(tab, 3);

    expect(screen.getByText("Address Findings 4")).toBeDefined();
    expect(screen.queryByText("Review 4") === null).toBe(true);
    expect(screen.queryByText("Generated review title") === null).toBe(true);
  });

  test("restored custom Address Findings tabs migrate the former long title to Address Findings", () => {
    const tab: TabInfo = {
      id: "tab-restored-fix",
      type: "agent-native",
      displayTitle: MULTI_REVIEW_LEGACY_FIX_TAB_TITLE,
      isReviewTab: true,
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    renderTab(tab, 1);

    expect(screen.getByText("Address Findings 2")).toBeDefined();
    expect(screen.queryByText("Review 2") === null).toBe(true);
  });

  test("restored tabs saved with the former Fix title show Address Findings", () => {
    const tab: TabInfo = {
      id: "tab-restored-short-fix",
      type: "agent-native",
      displayTitle: "Fix",
      isReviewTab: true,
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    renderTab(tab, 1);

    expect(screen.getByText("Address Findings 2")).toBeDefined();
    expect(screen.queryByText("Review 2") === null).toBe(true);
  });

  test("workflow tabs keep their label and reveal the user-defined session name on hover", async () => {
    const tab: TabInfo = {
      id: "tab-review",
      type: "agent-native",
      displayTitle: "Review",
      isReviewTab: true,
      nativeAgentData: { platform: "claude", environmentId: "env-1" },
    };
    appCommandStore(sessionStore).setState({
      sessions: new Map([
        [
          "session-review",
          {
            id: "session-review",
            environmentId: "env-1",
            tabId: "tab-review",
            name: "Payment retry review",
            status: "connected",
            sessionType: "claude",
            containerId: "container-1",
            createdAt: "2026-07-20T10:00:00.000Z",
            lastActivityAt: "2026-07-20T10:00:00.000Z",
            order: 0,
          },
        ],
      ]),
    });
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-review"), { title: "Generated review title" } as never],
      ]),
    });

    renderTab(tab);

    const trigger = screen.getByText("Review 1").closest("div")!;
    expect(screen.queryByText("Payment retry review") === null).toBe(true);
    expect(screen.queryByText("Generated review title") === null).toBe(true);
    fireEvent.mouseEnter(trigger);

    await waitFor(() => {
      expect(screen.getByText("Payment retry review")).toBeTruthy();
    });
    expect(screen.queryByText("Generated review title") === null).toBe(true);
  });

  test("workflow hover text falls back to the agent-generated session title", async () => {
    const tab: TabInfo = {
      id: "tab-pr",
      type: "agent-native",
      displayTitle: "PR",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-pr"), { title: "Prepare release pull request" } as never],
      ]),
    });

    renderTab(tab);

    const trigger = screen.getByText("PR 1").closest("div")!;
    fireEvent.mouseEnter(trigger);

    await waitFor(() => {
      expect(screen.getByText("Prepare release pull request")).toBeTruthy();
    });
  });

  test("PR tabs keep their numbered workflow title after Codex names the session", () => {
    const tab: TabInfo = {
      id: "tab-codex",
      type: "agent-native",
      displayTitle: "PR",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-2", "tab-codex"), { title: "Wrong environment" } as never],
        [createSessionKey("env-1", "other-tab"), { title: "Wrong tab" } as never],
        [createSessionKey("env-1", "tab-codex"), { title: "Codex title" } as never],
      ]),
    });

    renderTab(tab);

    expect(screen.getByText("PR 1")).toBeDefined();
    expect(screen.queryByText("Codex title") === null).toBe(true);
  });

  test("resolve tabs keep their numbered workflow title after OpenCode names the session", () => {
    const tab: TabInfo = {
      id: "tab-opencode",
      type: "agent-native",
      displayTitle: "Resolve",
      nativeAgentData: { platform: "opencode", environmentId: "env-1" },
    };
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-opencode"), { title: "OpenCode title" } as never],
      ]),
    });

    renderTab(tab, 2);

    expect(screen.getByText("Resolve 3")).toBeDefined();
    expect(screen.queryByText("OpenCode title") === null).toBe(true);
  });

  test("restored legacy Conflict tabs use the Resolve label", () => {
    const tab: TabInfo = {
      id: "tab-codex",
      type: "agent-native",
      displayTitle: "Conflict",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-codex"), { title: "Codex title" } as never],
      ]),
    });

    renderTab(tab, 1);

    expect(screen.getByText("Resolve 2")).toBeDefined();
    expect(screen.queryByText("Codex title") === null).toBe(true);
  });

  test("uses the OpenCode title before the workflow display title", () => {
    const tab: TabInfo = {
      id: "tab-opencode",
      type: "agent-native",
      displayTitle: "Implementation",
      nativeAgentData: { platform: "opencode", environmentId: "env-1" },
    };
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-opencode"), { title: "OpenCode title" } as never],
      ]),
    });

    renderTab(tab);

    expect(screen.getByText("OpenCode 1 · OpenCode title")).toBeDefined();
    expect(screen.queryByText("Implementation 1") === null).toBe(true);
  });

  test("a custom terminal session name beats a Codex session title", () => {
    const tab: TabInfo = {
      id: "tab-codex",
      type: "agent-native",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };
    appCommandStore(sessionStore).setState({
      sessions: new Map([
        [
          "terminal-session",
          {
            id: "terminal-session",
            environmentId: "env-1",
            tabId: "tab-codex",
            name: "Pinned name",
            status: "connected",
            sessionType: "codex",
            containerId: "container-1",
            createdAt: "2026-07-20T10:00:00.000Z",
            lastActivityAt: "2026-07-20T10:00:00.000Z",
            order: 0,
          },
        ],
      ]),
    });
    appCommandStore(nativeAgentProjectionStore).setState({
      projections: new Map([
        [createSessionKey("env-1", "tab-codex"), { title: "Codex title" } as never],
      ]),
    });

    renderTab(tab, 2);

    expect(screen.getByText("Codex 3 · Pinned name")).toBeDefined();
    expect(screen.queryByText("Codex title") === null).toBe(true);
  });

  test("displayTitle is used when no claude session title exists", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "agent-native",
      displayTitle: "Review",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    renderTab(tab, 0);

    expect(screen.getByText("Codex 1 · Review")).toBeDefined();
  });

  test("displayTitle includes the tab number from index + 1", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "agent-native",
      displayTitle: "PR",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    renderTab(tab, 4);

    expect(screen.getByText("PR 5")).toBeDefined();
  });

  test("falls back to type-default when no title sources are present", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "agent-native",
      nativeAgentData: { platform: "codex", environmentId: "env-1" },
    };

    renderTab(tab, 1);

    expect(screen.getByText("Codex 2")).toBeDefined();
  });

  test("claude-tmux tab falls back to the Claude default label", () => {
    const tab: TabInfo = {
      id: "tab-tmux",
      type: "claude-tmux",
      claudeTmuxData: { environmentId: "env-1" },
    };
    renderTab(tab, 0);
    expect(screen.getByText("Claude 1")).toBeDefined();
  });

  test("claude-tmux tab uses displayTitle when provided", () => {
    const tab: TabInfo = {
      id: "tab-tmux",
      type: "claude-tmux",
      displayTitle: "Custom Tmux",
      claudeTmuxData: { environmentId: "env-1" },
    };
    renderTab(tab, 2);
    expect(screen.getByText("Claude 3 · Custom Tmux")).toBeDefined();
  });

  test("browser tabs use the browser label", () => {
    renderTab({ id: "browser-a", type: "browser", browserData: { url: "" } }, 1);
    expect(screen.getByText("Browser 2")).toBeDefined();
  });

  test("service tabs are named after their service once it is known", () => {
    const ref = {
      backendInstanceId: "backend-instance-1",
      environmentId: "env-1",
      serviceId: "service-web-1",
      path: "/app",
    };
    const url = formatPreviewServiceUri(ref);
    try {
      // Not loaded yet, or another service: the generic label.
      renderTab({ id: "svc-a", type: "browser", browserData: { url } }, 0);
      expect(screen.getByText("Browser 1")).toBeDefined();
      cleanup();

      appCommandStore(previewServiceStore).setState({
        environments: {
          "env-1": {
            loading: false,
            error: null,
            snapshot: {
              services: [{ definition: { serviceId: ref.serviceId, label: "storybook" } }],
            } as unknown as PreviewRegistrySnapshot,
          },
        },
      });
      renderTab({ id: "svc-a", type: "browser", browserData: { url } }, 0);
      expect(screen.getByText("storybook 1")).toBeDefined();
      cleanup();
      renderTab(
        {
          id: "svc-b",
          type: "browser",
          browserData: { url: formatPreviewServiceUri({ ...ref, serviceId: "service-api-22" }) },
        },
        1,
      );
      expect(screen.getByText("Browser 2")).toBeDefined();
    } finally {
      appCommandStore(previewServiceStore).getState().reset();
    }
  });

  test("multi-review tabs show a checkmark after an interactive handoff", () => {
    const workflow = {
      version: 1 as const,
      controller: "backend" as const,
      id: "multi-1",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      phase: "interactive" as const,
      reviewers: [],
      addressFindingsModel: { agent: "codex" as const, model: "gpt-5.6" },
      createdAt: "2026-08-14T00:00:00.000Z",
      updatedAt: "2026-08-14T00:00:00.000Z",
      backendRevision: 1,
    } satisfies Pick<
      MultiReviewWorkflow,
      | "version"
      | "controller"
      | "id"
      | "environmentId"
      | "projectId"
      | "targetBranch"
      | "phase"
      | "reviewers"
      | "addressFindingsModel"
      | "createdAt"
      | "updatedAt"
      | "backendRevision"
    >;
    appCommandStore(multiReviewStore)
      .getState()
      .replaceWorkflow(workflow as MultiReviewWorkflow);

    renderTab({
      id: "multi-interactive",
      type: "multi-review",
      multiReviewTabData: {
        environmentId: "env-1",
        workflowId: workflow.id,
        isLocal: true,
      },
    });

    expect(screen.getByText("Multi Review ✓")).toBeDefined();
  });

  test("file tab title uses the basename and ignores displayTitle", () => {
    const tab: TabInfo = {
      id: "tab-a",
      type: "file",
      displayTitle: "Should not show",
      fileData: { filePath: "src/components/Foo/Bar.tsx" },
    };

    renderTab(tab, 0);

    expect(screen.getByText("Bar.tsx")).toBeDefined();
  });

  test("file tab title ignores trailing path separators", () => {
    renderTab({
      id: "tab-directory-like-path",
      type: "file",
      fileData: { filePath: "src/components/Foo/" },
    });

    expect(screen.getByText("Foo")).toBeDefined();
    expect(screen.queryByText("src/components/Foo/") === null).toBe(true);
  });

  test("build tabs use the pipeline task title", () => {
    seedPipeline("pipeline-1", "Add search");

    renderTab(
      {
        id: "tab-build",
        type: "claude-build",
        buildTabData: {
          environmentId: "env-1",
          pipelineId: "pipeline-1",
          taskId: "task-1",
        },
      },
      0,
    );

    expect(screen.getByText("Build: Add search")).toBeDefined();
  });

  test("build tabs fall back to the numbered Build label when the pipeline is unknown", () => {
    renderTab(
      {
        id: "tab-build",
        type: "claude-build",
        buildTabData: {
          environmentId: "env-1",
          pipelineId: "missing-pipeline",
          taskId: "task-1",
        },
      },
      2,
    );

    expect(screen.getByText("Build 3")).toBeDefined();
  });

  test("build tabs prefer displayTitle over the pipeline task title", () => {
    seedPipeline("pipeline-1", "Add search");

    renderTab(
      {
        id: "tab-build",
        type: "claude-build",
        displayTitle: "Pipeline",
        buildTabData: {
          environmentId: "env-1",
          pipelineId: "pipeline-1",
          taskId: "task-1",
        },
      },
      0,
    );

    expect(screen.getByText("Pipeline 1")).toBeDefined();
    expect(screen.queryByText("Build: Add search") === null).toBe(true);
  });

  test("root tabs use the ROOT label", () => {
    renderTab({ id: "tab-root", type: "root" }, 1);

    expect(screen.getByText("ROOT 2")).toBeDefined();
  });

  test("falls back to a generic Tab label when no branch matches", () => {
    // A file tab without fileData skips the basename branch and every
    // type-default branch below it.
    renderTab({ id: "tab-unknown", type: "file" }, 3);

    expect(screen.getByText("Tab 4")).toBeDefined();
  });
});

describe("DraggableTab icons", () => {
  beforeEach(() => {
    cleanup();
    resetSortableMock();
    appCommandStore(sessionStore).setState({ sessions: new Map() });
    appCommandStore(nativeAgentProjectionStore).setState({ projections: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
    appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  });

  afterEach(() => {
    cleanup();
  });

  const iconCases: Array<{ name: string; tab: TabInfo; selector: string }> = [
    {
      name: "file",
      tab: { id: "t", type: "file", fileData: { filePath: "a/b.ts" } },
      selector: "svg.lucide-file-code",
    },
    {
      name: "browser",
      tab: { id: "t", type: "browser", browserData: { url: "" } },
      selector: "svg.text-sky-400",
    },
    {
      name: "opencode",
      tab: { id: "t", type: "opencode" },
      selector: "svg.text-green-500",
    },
    {
      name: "agent-native",
      tab: {
        id: "t",
        type: "agent-native",
        nativeAgentData: { platform: "opencode", environmentId: "env-1" },
      },
      selector: "svg.text-green-500",
    },
    {
      name: "claude",
      tab: { id: "t", type: "claude" },
      selector: "svg.text-orange-400",
    },
    {
      name: "agent-native",
      tab: {
        id: "t",
        type: "agent-native",
        nativeAgentData: { platform: "claude", environmentId: "env-1" },
      },
      selector: "svg.text-orange-400",
    },
    {
      name: "claude-tmux",
      tab: {
        id: "t",
        type: "claude-tmux",
        claudeTmuxData: { environmentId: "env-1" },
      },
      selector: "svg.text-orange-400",
    },
    {
      name: "codex",
      tab: { id: "t", type: "codex" },
      selector: "svg.text-emerald-400",
    },
    {
      name: "agent-native",
      tab: {
        id: "t",
        type: "agent-native",
        nativeAgentData: { platform: "codex", environmentId: "env-1" },
      },
      selector: "svg.text-emerald-400",
    },
    {
      name: "claude-build",
      tab: {
        id: "t",
        type: "claude-build",
        buildTabData: {
          environmentId: "env-1",
          pipelineId: "pipeline-1",
          taskId: "task-1",
        },
      },
      selector: "svg.lucide-hammer.text-yellow-400",
    },
    {
      name: "plain",
      tab: { id: "t", type: "plain" },
      selector: "svg.lucide-terminal",
    },
    {
      name: "root",
      tab: { id: "t", type: "root" },
      selector: "svg.lucide-terminal",
    },
  ];

  for (const { name, tab, selector } of iconCases) {
    test(`renders the ${name} icon`, () => {
      const { container } = renderTab(tab, 0);

      expect(container.querySelector(selector)).toBeTruthy();
    });
  }

  test("the browser icon is the globe rather than the default terminal", () => {
    const { container } = renderTab({ id: "t", type: "browser", browserData: { url: "" } }, 0);

    expect(container.querySelector("svg.lucide-earth")).toBeTruthy();
    expect(container.querySelector("svg.lucide-terminal") === null).toBe(true);
  });
});

describe("DraggableTab tooltip and context menu structure", () => {
  beforeEach(() => {
    cleanup();
    resetSortableMock();
    appCommandStore(sessionStore).setState({ sessions: new Map() });
    appCommandStore(nativeAgentProjectionStore).setState({ projections: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  });

  afterEach(() => {
    cleanup();
  });

  test("shows a path tooltip for file tabs", async () => {
    const tab: TabInfo = {
      id: "tab-file",
      type: "file",
      fileData: { filePath: "src/components/Foo/Bar.tsx" },
    };

    renderTab(tab, 0);

    const trigger = screen.getByText("Bar.tsx").closest("div");
    expect(trigger).toBeTruthy();
    fireEvent.mouseEnter(trigger!);

    await waitFor(() => {
      expect(screen.getByText("src/components/Foo/Bar.tsx")).toBeTruthy();
    });
  });

  test("does not wrap the title of a non-file tab in a tooltip trigger", () => {
    const tab: TabInfo = {
      id: "tab-terminal",
      type: "plain",
    };

    renderTab(tab, 0);

    expect(screen.getByText("Terminal 1").getAttribute("data-slot") === null).toBe(true);
  });

  test("marks an active tab with an accent even when its pane is not focused", () => {
    const { container } = renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive
        isFocused={false}
        canClose={false}
        onSelect={() => {}}
      />,
    );

    const indicator = container.querySelector("[aria-hidden='true'].bg-primary");
    expect(indicator).toBeTruthy();
    expect(indicator?.className).toContain("opacity-60");
  });

  test("renders a close button that calls onClose without selecting the tab", () => {
    const onClose = mock(() => {});
    const onSelect = mock(() => {});

    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close Terminal 1" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    // handleClose stops propagation so the tab is not also selected.
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("does not render a close button when canClose is false", () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose={false}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(screen.queryByRole("button") === null).toBe(true);
  });

  test("exposes the close actions through the context menu", () => {
    const onClose = mock(() => {});

    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
        onClose={onClose}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    expect(screen.getByText("Close")).toBeDefined();
    expect(screen.getByText("Close all")).toBeDefined();
    expect(screen.getByText("Close others")).toBeDefined();
    expect(screen.getByText("Close to the right")).toBeDefined();
    expect(screen.queryByText("Refresh") === null).toBe(true);

    fireEvent.click(screen.getByText("Close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("exposes Refresh for server-backed agent tabs", () => {
    const onRefresh = mock(() => {});

    renderInAppCommandScope(
      <DraggableTab
        tab={{
          id: "tab-claude",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId: "env-1" },
        }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Claude 1"));
    fireEvent.click(screen.getByText("Refresh"));

    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  test("offers no messages panel action, even with agent messaging enabled", () => {
    const tab: TabInfo = {
      id: "tab-claude",
      type: "agent-native",
      nativeAgentData: { platform: "claude", environmentId: "env-1" },
    };
    const config = structuredClone(appCommandStore(configStore).getInitialState().config);
    config.global.agentMessaging = { ...config.global.agentMessaging!, enabled: true };
    appCommandStore(configStore).setState({ config });
    renderTab(tab);
    fireEvent.contextMenu(screen.getByText("Claude 1"));
    // Mail is read inline in the transcript.
    expect(screen.queryByText("Messages…") === null).toBe(true);
  });

  test("hides the file tooltip again on mouse leave", async () => {
    renderTab(
      {
        id: "tab-file",
        type: "file",
        fileData: { filePath: "src/components/Foo/Bar.tsx" },
      },
      0,
    );

    const trigger = screen.getByText("Bar.tsx").closest("div")!;
    fireEvent.mouseEnter(trigger);
    await waitFor(() => {
      expect(screen.getByText("src/components/Foo/Bar.tsx")).toBeTruthy();
    });

    fireEvent.mouseLeave(trigger);

    await waitFor(
      () => {
        expect(screen.queryByText("src/components/Foo/Bar.tsx") === null).toBe(true);
      },
      { timeout: 10_000 },
    );
  }, 20_000);

  test("shows the file tooltip on focus and hides it on blur", async () => {
    renderTab(
      {
        id: "tab-file",
        type: "file",
        fileData: { filePath: "src/lib/util.ts" },
      },
      0,
    );

    const trigger = screen.getByText("util.ts").closest("div")!;
    fireEvent.focus(trigger);
    await waitFor(() => {
      expect(screen.getByText("src/lib/util.ts")).toBeTruthy();
    });

    fireEvent.blur(trigger);

    await waitFor(
      () => {
        expect(screen.queryByText("src/lib/util.ts") === null).toBe(true);
      },
      { timeout: 10_000 },
    );
  }, 20_000);

  test("marks a focused active tab with a full-opacity accent", () => {
    const { container } = renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive
        isFocused
        canClose={false}
        onSelect={() => {}}
      />,
    );

    const indicator = container.querySelector("[aria-hidden='true'].bg-primary");
    expect(indicator).toBeTruthy();
    expect(indicator?.className).not.toContain("opacity-60");
  });

  test("dims and raises the tab while it is being dragged", () => {
    sortableIsDragging = true;

    renderTab({ id: "tab-terminal", type: "plain" }, 0);

    const tab = screen.getByText("Terminal 1").closest("div")!;
    expect(tab.className).toContain("opacity-50");
    expect(tab.className).toContain("z-50");
  });

  test("wires pane-scoped dragging and omits non-unit scales from unequal-width tabs", () => {
    sortableListeners = { onPointerDown: sortablePointerDownMock };
    sortableTransform = { x: 12, y: 6, scaleX: 2.5, scaleY: 0.75 };
    sortableTransition = "transform 200ms ease";

    renderTab({ id: "tab-terminal", type: "plain" });

    const tab = screen.getByText("Terminal 1").closest("div")!;
    expect(sortableHookId).toBe(createDraggableTabId("tab-terminal", "pane-1"));
    expect(sortableSetNodeRefMock).toHaveBeenCalledWith(tab);
    expect(tab.style.transform).toBe("translate3d(12px, 6px, 0)");
    expect(tab.style.transition).toBe("transform 200ms ease");

    fireEvent.pointerDown(tab);
    expect(sortablePointerDownMock).toHaveBeenCalledTimes(1);
  });

  test("does not dim the tab when it is not being dragged", () => {
    renderTab({ id: "tab-terminal", type: "plain" }, 0);

    const tab = screen.getByText("Terminal 1").closest("div")!;
    expect(tab.className).not.toContain("opacity-50");
    expect(tab.className).not.toContain("z-50");
  });

  test("renders an unsaved-changes dot for a dirty file tab", () => {
    appCommandStore(fileDirtyStore).setState({
      dirtyFiles: new Map([["tab-file", { content: "edited", originalContent: "on disk" }]]),
    });

    const { container } = renderTab(
      {
        id: "tab-file",
        type: "file",
        fileData: { filePath: "src/lib/util.ts" },
      },
      0,
    );

    expect(container.querySelector("[title='Unsaved changes']")).toBeTruthy();
  });

  test("renders no dot when the file tab content matches disk", () => {
    appCommandStore(fileDirtyStore).setState({
      dirtyFiles: new Map([["tab-file", { content: "same", originalContent: "same" }]]),
    });

    const { container } = renderTab(
      {
        id: "tab-file",
        type: "file",
        fileData: { filePath: "src/lib/util.ts" },
      },
      0,
    );

    expect(container.querySelector("[title='Unsaved changes']") === null).toBe(true);
  });

  test("never renders the dot for a non-file tab sharing the dirty tab id", () => {
    appCommandStore(fileDirtyStore).setState({
      dirtyFiles: new Map([["tab-terminal", { content: "edited", originalContent: "on disk" }]]),
    });

    const { container } = renderTab({ id: "tab-terminal", type: "plain" }, 0);

    expect(container.querySelector("[title='Unsaved changes']") === null).toBe(true);
  });

  test("invokes the bulk close handlers from the context menu", () => {
    const onCloseAll = mock(() => {});
    const onCloseOthers = mock(() => {});
    const onCloseToRight = mock(() => {});

    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
        onClose={() => {}}
        onCloseAll={onCloseAll}
        onCloseOthers={onCloseOthers}
        onCloseToRight={onCloseToRight}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    fireEvent.click(screen.getByText("Close all"));
    expect(onCloseAll).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(screen.getByText("Terminal 1"));
    fireEvent.click(screen.getByText("Close others"));
    expect(onCloseOthers).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(screen.getByText("Terminal 1"));
    fireEvent.click(screen.getByText("Close to the right"));
    expect(onCloseToRight).toHaveBeenCalledTimes(1);
  });

  test("disables the bulk close items when the pane says they are unavailable", () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        canCloseAll={false}
        canCloseOthers={false}
        canCloseToRight={false}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    for (const label of ["Close all", "Close others", "Close to the right"]) {
      expect(screen.getByText(label).getAttribute("aria-disabled")).toBe("true");
    }
    // Close itself stays available: canClose is true and onClose was provided.
    expect(screen.getByText("Close").getAttribute("aria-disabled") === null).toBe(true);
  });

  test("disables bulk close items when their handlers are absent", () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    for (const label of ["Close all", "Close others", "Close to the right"]) {
      expect(screen.getByText(label).getAttribute("aria-disabled")).toBe("true");
    }
  });

  test("disables Close when the tab cannot be closed", () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose={false}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    expect(screen.getByText("Close").getAttribute("aria-disabled")).toBe("true");
  });

  test("disables Close when no onClose handler was supplied", () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-terminal", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 1"));

    expect(screen.getByText("Close").getAttribute("aria-disabled")).toBe("true");
  });
});

describe("DraggableTab tab semantics", () => {
  beforeEach(() => {
    cleanup();
    resetSortableMock();
    appCommandStore(sessionStore).setState({ sessions: new Map() });
    appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  });

  afterEach(() => {
    cleanup();
  });

  function renderKeyboardTab(
    props: Partial<Parameters<typeof DraggableTab>[0]> = {},
    tab: TabInfo = { id: "tab-terminal", type: "plain" },
  ) {
    renderInAppCommandScope(
      <DraggableTab
        tab={tab}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
        {...props}
      />,
    );
    return screen.getByRole("tab", { name: tab.type === "file" ? "Bar.tsx" : "Terminal 1" });
  }

  test("the shell is the one focusable tab, whatever useSortable's attributes say", () => {
    sortableAttributes = {
      role: "button",
      tabIndex: 7,
      "aria-pressed": true,
      "aria-roledescription": "sortable",
      "aria-describedby": "drag-instructions",
    };

    const tab = renderKeyboardTab({ isActive: true });

    expect(tab.getAttribute("role")).toBe("tab");
    expect(tab.getAttribute("tabindex")).toBe("0");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.getAttribute("aria-pressed") === null).toBe(true);
    expect(tab.getAttribute("aria-roledescription") === null).toBe(true);
    expect(tab.getAttribute("aria-describedby")).toBe("drag-instructions");
    // Named without the close button it holds.
    expect(tab.getAttribute("aria-label")).toBe("Terminal 1");
    expect(screen.getByRole("button", { name: "Close Terminal 1" }).getAttribute("tabindex")).toBe(
      "-1",
    );
  });

  test("an unselected tab says so", () => {
    expect(renderKeyboardTab().getAttribute("aria-selected")).toBe("false");
  });

  test("names unsaved changes, which the label would otherwise hide", () => {
    appCommandStore(fileDirtyStore).setState({
      dirtyFiles: new Map([["tab-file", { content: "edited", originalContent: "on disk" }]]),
    });
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-file", type: "file", fileData: { filePath: "src/Bar.tsx" } }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
      />,
    );
    expect(screen.getByRole("tab", { name: "Bar.tsx, unsaved changes" })).toBeTruthy();
  });

  test("Delete closes the focused tab through the keyboard route", () => {
    const onClose = mock(() => {});
    const onKeyboardClose = mock(() => {});
    const tab = renderKeyboardTab({ onClose, onKeyboardClose });

    expect(tab.getAttribute("aria-keyshortcuts")).toBe("Delete");
    fireEvent.keyDown(tab, { key: "Delete" });

    expect(onKeyboardClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  test("the Mac delete key closes once and advertises Backspace", () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    try {
      const onKeyboardClose = mock(() => {});
      const tab = renderKeyboardTab({ onKeyboardClose });
      expect(tab.getAttribute("aria-keyshortcuts")).toBe("Delete Backspace");
      fireEvent.keyDown(tab, { key: "Backspace" });
      fireEvent.keyDown(tab, { key: "Backspace", repeat: true });
      fireEvent.keyDown(tab, { key: "Backspace", metaKey: true });
      expect(onKeyboardClose).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(navigator, "platform", original);
      else Reflect.deleteProperty(navigator, "platform");
    }
  });

  test("Delete falls back to onClose when no keyboard route is given", () => {
    const onClose = mock(() => {});
    fireEvent.keyDown(renderKeyboardTab({ onClose }), { key: "Delete" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("Delete leaves a tab that cannot close, a held key and a modified key alone", () => {
    const onClose = mock(() => {});
    const tab = renderKeyboardTab({ onClose });

    fireEvent.keyDown(tab, { key: "Delete", repeat: true });
    fireEvent.keyDown(tab, { key: "Delete", ctrlKey: true });
    expect(onClose).not.toHaveBeenCalled();

    cleanup();
    const locked = renderKeyboardTab({ onClose, canClose: false });
    expect(locked.getAttribute("aria-keyshortcuts") === null).toBe(true);
    fireEvent.keyDown(locked, { key: "Delete" });
    expect(onClose).not.toHaveBeenCalled();
  });

  test("Enter selects with a real click, so the pane's click handling runs too", () => {
    const onSelect = mock(() => {});
    const onPaneClick = mock(() => {});
    const onKeyDown = mock((_event: unknown) => {});
    sortableListeners = { onKeyDown };
    renderInAppCommandScope(
      <div onClick={onPaneClick}>
        <DraggableTab
          tab={{ id: "tab-terminal", type: "plain" }}
          paneId="pane-1"
          index={0}
          isActive={false}
          canClose
          onSelect={onSelect}
        />
      </div>,
    );

    fireEvent.keyDown(screen.getByRole("tab", { name: "Terminal 1" }), { key: "Enter" });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onPaneClick).toHaveBeenCalledTimes(1);
    // It does not also pick the tab up.
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  test("Space picks up the selected tab", () => {
    const onSelect = mock(() => {});
    const onKeyDown = mock((_event: unknown) => {});
    sortableListeners = { onKeyDown };

    fireEvent.keyDown(renderKeyboardTab({ onSelect, isActive: true }), { key: " ", code: "Space" });

    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("keys during a keyboard drag belong to the drag, not the tab", () => {
    sortableIsDragging = true;
    const onSelect = mock(() => {});
    const onKeyboardClose = mock(() => {});
    const onKeyDown = mock((_event: unknown) => {});
    sortableListeners = { onKeyDown };
    const tab = renderKeyboardTab({ onSelect, onKeyboardClose });

    fireEvent.keyDown(tab, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(tab, { key: "Delete", code: "Delete" });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onKeyboardClose).not.toHaveBeenCalled();
    expect(onKeyDown).toHaveBeenCalledTimes(2);
  });

  test("keys on the close button stay on the close button", () => {
    const onSelect = mock(() => {});
    const onKeyboardClose = mock(() => {});
    const onKeyDown = mock((_event: unknown) => {});
    sortableListeners = { onKeyDown };
    renderKeyboardTab({ onSelect, onKeyboardClose });

    const close = screen.getByRole("button", { name: "Close Terminal 1" });
    fireEvent.keyDown(close, { key: "Enter" });
    fireEvent.keyDown(close, { key: " ", code: "Space" });
    fireEvent.keyDown(close, { key: "Delete" });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onKeyboardClose).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  test.each([
    ["the context-menu key", { key: "ContextMenu" }],
    ["Shift+F10", { key: "F10", shiftKey: true }],
  ])("%s opens the tab's menu", (_label, keys) => {
    const tab = renderKeyboardTab({ onClose: () => {} });
    expect(tab.getAttribute("aria-haspopup")).toBe("menu");

    fireEvent.keyDown(tab, keys);

    expect(screen.getByRole("menuitem", { name: "Close" })).toBeTruthy();
  });

  test("the menu's Close keeps focus in the strip only when chosen by keyboard", () => {
    const onClose = mock(() => {});
    const onKeyboardClose = mock(() => {});
    const tab = renderKeyboardTab({ onClose, onKeyboardClose });

    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByText("Close"), { detail: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onKeyboardClose).not.toHaveBeenCalled();

    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByText("Close"), { detail: 0 });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onKeyboardClose).toHaveBeenCalledTimes(1);
  });

  test("the file tooltip still shows when the tab takes focus", async () => {
    renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-file", type: "file", fileData: { filePath: "src/lib/Bar.tsx" } }}
        paneId="pane-1"
        index={0}
        isActive={false}
        canClose
        onSelect={() => {}}
      />,
    );

    fireEvent.focus(screen.getByRole("tab", { name: "Bar.tsx" }));

    await waitFor(() => {
      expect(screen.getByText("src/lib/Bar.tsx")).toBeTruthy();
    });
  });
});

describe("DraggableTab active state", () => {
  beforeEach(() => {
    cleanup();
    resetSortableMock();
    appCommandStore(sessionStore).setState({ sessions: new Map() });
    appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  });

  afterEach(() => {
    cleanup();
  });

  function renderPlainTab(isActive: boolean, isFocused?: boolean) {
    const { container } = renderInAppCommandScope(
      <DraggableTab
        tab={{ id: "tab-a", type: "plain" }}
        paneId="pane-1"
        index={0}
        isActive={isActive}
        isFocused={isFocused}
        canClose
        onSelect={() => {}}
      />,
    );
    return container.querySelector<HTMLElement>('[class*="cursor-grab"]')!;
  }

  // The active tab shares `bg-background` with the strip and the pane below it,
  // so the accent is the only thing marking it. It sits at the bottom edge,
  // against the strip's own rule, rather than at the top where it read as a
  // border belonging to the action bar above. The accent's opacity is covered
  // by the focused/unfocused pair in "DraggableTab icons"; this pins where it
  // is drawn.
  test("draws the active accent along the bottom edge of the tab", () => {
    const active = renderPlainTab(true, true);
    const indicator = active.querySelector<HTMLElement>('[aria-hidden="true"].bg-primary')!;

    expect(indicator).toBeTruthy();
    expect(indicator.className).toContain("bottom-0");
    expect(indicator.className).not.toContain("top-0");
  });

  // Every tab shares the strip's background. Selection belongs exclusively to
  // the blue bottom accent, so a row of open tabs reads as one continuous bar.
  test("keeps active and inactive tabs flush with the tab strip", () => {
    const inactive = renderPlainTab(false);
    expect(inactive.className).toContain("bg-background");
    expect(inactive.className).not.toContain("bg-white/[0.06]");
    expect(inactive.className).not.toContain("hover:bg-white/[0.12]");
    expect(inactive.querySelector('[aria-hidden="true"].bg-primary') === null).toBe(true);

    cleanup();
    expect(renderPlainTab(true).className).toContain("bg-background");
  });
});
