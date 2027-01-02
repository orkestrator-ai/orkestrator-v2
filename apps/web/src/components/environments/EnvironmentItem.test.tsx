import { useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AgentActivityState, Environment, EnvironmentType } from "@/types";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { claimSidebarAction, releaseSidebarAction } from "@/stores/sidebarActionStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { environmentDiffStore } from "@/stores/environmentDiffStore";
import { changeProjectionStore } from "@/stores/changeProjectionStore";
import {
  environmentProjectionFixture,
  exactCount,
  resetChangeProjectionStore,
  unknownCount,
} from "@/components/files-panel/change-projection-test-fixture";
import { HOVER_TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/hover-tooltip";
import { EnvironmentItem } from "./EnvironmentItem";
import { appCommandStore } from "@/test/app-command-store";
import { invoke } from "@/lib/native/backend";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { mockToastSuccess } from "../../../../../tests/mocks/sonner";
import { mockWritePendingText, mockWriteText } from "../../../../../tests/mocks/clipboard";

function environmentFixture(overrides: Partial<Environment> & { name?: string } = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "Build: Pulsing icon",
    branch: "feature/pulsing-icon",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-09-17T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    agentActivityState: "idle",
    agentActivityUpdatedAt: "2026-09-17T09:00:00.000Z",
    ...overrides,
  };
}

const callbacks = {
  onSelect: mock(() => undefined),
  onDelete: mock(() => undefined),
  onStart: mock(() => undefined),
  onStop: mock(() => undefined),
  onRestart: mock((_environmentId: string) => undefined),
};

function environmentIcon(name = /Pulsing icon/): HTMLElement {
  const row = screen.getByRole("button", { name });
  const ring = row.querySelector<HTMLElement>('[data-testid="environment-status-ring"]');
  if (!ring) throw new Error("Environment status marker was not rendered");
  return ring;
}

function environmentMarker(name: RegExp): HTMLElement {
  const marker = screen
    .getByRole("button", { name })
    .querySelector<HTMLElement>('[data-testid="environment-status-marker"]');
  if (!marker) throw new Error("Environment status marker was not rendered");
  return marker;
}

function seedPipeline(
  overrides: Parameters<typeof buildPipelineFixture>[0] = {},
): ReturnType<typeof buildPipelineFixture> {
  const pipeline = buildPipelineFixture({
    environmentId: "env-1",
    phase: "addressing-findings",
    ...overrides,
  });
  appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
  return pipeline;
}

function renderItem(environment: Environment = environmentFixture()) {
  return renderInAppCommandScope(
    <EnvironmentItem environment={environment} isSelected={false} {...callbacks} />,
  );
}

function expectWorking(halo: HTMLElement) {
  expect(halo.parentElement?.getAttribute("data-state")).toBe("working");
  expect(halo.classList).toContain("environment-working-spinner");
  expect(halo.classList).not.toContain("animate-pulse");
  expect(halo.classList).not.toContain("bg-yellow-400/50");
}

function expectIdle(halo: HTMLElement) {
  expect(halo.parentElement?.getAttribute("data-state")).toBe("idle");
  expect(halo.classList).toContain("opacity-0");
  expect(halo.classList).not.toContain("environment-working-spinner");
  expect(halo.classList).not.toContain("animate-pulse");
}

function expectWaiting(halo: HTMLElement) {
  expect(halo.parentElement?.getAttribute("data-state")).toBe("waiting");
  expect(halo.classList).toContain("bg-yellow-400/50");
  expect(halo.classList).toContain("animate-pulse");
  expect(halo.classList).not.toContain("environment-working-spinner");
}

beforeEach(() => {
  appCommandStore(agentActivityStore).setState({
    containerStates: {},
    containerStateUpdatedAt: {},
  });
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
    activeBuildEnvironmentIds: new Set(),
    viewedSessionIds: new Map(),
  });
  resetChangeProjectionStore();
  appCommandStore(environmentDiffStore).setState({ stats: new Map(), syncStatus: "idle" });
});

afterEach(cleanup);

test("restarting a local backend asks before interrupting the selected environment", async () => {
  callbacks.onRestart.mockClear();
  renderItem();
  const request = async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Restart backend…" }));
    // Await the dialog's code itself: on a busy host it can outlast the query's timeout.
    await act(async () => {
      await import("@/components/layout/shell-features");
    });
    return screen.findByRole("alertdialog", { name: "Restart backend?" });
  };
  const dialog = await request();
  expect(dialog.textContent).toContain("Pulsing icon");
  expect(dialog.textContent).toContain("terminal processes");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(callbacks.onRestart).not.toHaveBeenCalled();
  await request();
  fireEvent.click(screen.getByRole("button", { name: "Restart backend" }));
  expect(callbacks.onRestart.mock.calls).toEqual([["env-1"]]);
});

describe("EnvironmentItem build pipeline activity", () => {
  test("shows a pulsing blue computer while a pipeline step is in progress", () => {
    seedPipeline();
    renderItem();

    expectWorking(environmentIcon());
  });

  test("returns the computer to idle green after the pipeline finishes", () => {
    const pipeline = seedPipeline();
    renderItem();

    act(() => {
      appCommandStore(buildPipelineStore)
        .getState()
        .replacePipeline({
          ...pipeline,
          phase: "complete",
          backendRevision: pipeline.backendRevision + 1,
        });
    });

    expectIdle(environmentIcon());
  });

  test("ignores a pipeline that belongs to a different environment", () => {
    seedPipeline({ environmentId: "env-other", taskId: "task-other", id: "pipeline-other" });
    renderItem();

    expectIdle(environmentIcon());
  });

  test.each(["paused", "failed"] as const)(
    "leaves idle green when this environment's pipeline is %s",
    (phase) => {
      seedPipeline({ phase });
      renderItem();

      expectIdle(environmentIcon());
    },
  );

  test.each(["waiting-for-setup", "creating-environment", "starting-environment"] as const)(
    "does not force working during setup phase %s",
    (phase) => {
      seedPipeline({ phase });
      renderItem();

      expectIdle(environmentIcon());
    },
  );

  test("falls back to waiting amber while setup is still pending", () => {
    seedPipeline({ phase: "waiting-for-setup" });
    renderItem(environmentFixture({ agentActivityState: "waiting" }));

    expectWaiting(environmentIcon());
  });

  test("keeps the working ring during a quiet background wait and drops it when the wait clears", () => {
    const pipeline = seedPipeline({
      stallWarning: { sessionId: "s1", detectedAt: "2026-09-17T09:15:00.000Z" },
      currentSessionIndex: 0,
      sessions: [
        {
          phase: "address-findings",
          iteration: 0,
          sessionKey: "address-1",
          sdkSessionId: "s1",
          label: "Address Findings",
          status: "running",
          startedAt: "2026-09-17T09:00:00.000Z",
          awaitingBackgroundWork: true,
          activity: { backgroundTasks: [{ id: "tests", kind: "shell", status: "running" }] },
        },
      ],
    });
    renderItem();
    expectWorking(environmentIcon());
    act(() => {
      seedPipeline({
        ...pipeline,
        backendRevision: 2,
        sessions: [
          { ...pipeline.sessions[0]!, awaitingBackgroundWork: false, activity: undefined },
        ],
      });
    });
    expectIdle(environmentIcon());
  });

  test("does not force working for a stall warning alone", () => {
    seedPipeline({
      stallWarning: {
        sessionId: "session-1",
        detectedAt: "2026-09-17T09:00:00.000Z",
      },
    });
    renderItem();

    expectIdle(environmentIcon());
  });

  test("an active pipeline overrides a waiting agent with working blue", () => {
    seedPipeline();
    renderItem(environmentFixture({ agentActivityState: "waiting" }));

    expectWorking(environmentIcon());
  });

  test("spins around the container icon for a containerized environment", () => {
    seedPipeline({ environmentType: "containerized" });
    renderItem(
      environmentFixture({
        environmentType: "containerized" satisfies EnvironmentType,
        containerId: "container-1",
      }),
    );

    expectWorking(environmentIcon());
  });

  test("falls back to the environment's own working state after the pipeline finishes", () => {
    const pipeline = seedPipeline();
    renderItem(environmentFixture({ agentActivityState: "working" satisfies AgentActivityState }));

    act(() => {
      appCommandStore(buildPipelineStore)
        .getState()
        .replacePipeline({
          ...pipeline,
          phase: "complete",
          backendRevision: pipeline.backendRevision + 1,
        });
    });

    expectWorking(environmentIcon());
  });
});

describe("EnvironmentItem project home", () => {
  test("labels the project checkout instead of showing the record's name", () => {
    renderItem(environmentFixture({ name: "project-home", projectHome: true }));

    const row = screen.getByRole("button", { name: /Project home/ });
    expect(row.textContent).toContain("Project home");
    expect(row.textContent).not.toContain("project-home");
    expect(environmentMarker(/Project home/).dataset.shape).toBe("circle");
  });

  test("marks a local environment with a dot and a container with a square", () => {
    renderItem(environmentFixture({ name: "feature-work" }));
    expect(environmentMarker(/feature-work/).dataset.shape).toBe("circle");
    cleanup();

    renderItem(
      environmentFixture({
        name: "boxed-work",
        environmentType: "containerized",
        containerId: "container-1",
      }),
    );
    expect(environmentMarker(/boxed-work/).dataset.shape).toBe("square");
  });
});

describe("EnvironmentItem shift-click", () => {
  test("a shift mouse-down does not start a text selection, a plain one still does", () => {
    renderItem();
    const row = screen.getByRole("button", { name: /Pulsing icon/ });

    expect(fireEvent.mouseDown(row, { shiftKey: true })).toBe(false);
    expect(fireEvent.mouseDown(row)).toBe(true);
  });

  test("a shift-click still reaches the selection handler", () => {
    callbacks.onSelect.mockClear();
    renderItem();

    fireEvent.click(screen.getByRole("button", { name: /Pulsing icon/ }), { shiftKey: true });
    expect(callbacks.onSelect).toHaveBeenCalledWith("env-1", { shiftKey: true, metaKey: false });
  });
});

describe("EnvironmentItem auto-merge", () => {
  test("shows a white merge icon to the right of the name while auto-merge is on", () => {
    renderItem(environmentFixture({ name: "feature-work", autoMerge: true }));
    const icon = screen.getByRole("img", { name: "Auto-merge on" });
    expect(icon.getAttribute("class")).toContain("text-white");
    const name = screen.getByText("feature-work");
    expect(name.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("shows no merge icon when auto-merge is off or unknown", () => {
    renderItem(environmentFixture({ name: "feature-work", autoMerge: false }));
    expect(screen.queryByRole("img", { name: "Auto-merge on" }) === null).toBe(true);
    cleanup();
    renderItem(environmentFixture({ name: "feature-work" }));
    expect(screen.queryByRole("img", { name: "Auto-merge on" }) === null).toBe(true);
  });
});

describe("EnvironmentItem merged pull request", () => {
  test("shows the violet PR merged icon to the right of the name once merged", () => {
    renderItem(environmentFixture({ name: "feature-work", prState: "merged", autoMerge: true }));
    const icon = screen.getByRole("img", { name: "Merged" });
    expect(icon.getAttribute("class")).toContain("text-violet-400");
    const name = screen.getByText("feature-work");
    expect(name.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The merged icon replaces the auto-merge icon rather than doubling it.
    expect(screen.queryByRole("img", { name: "Auto-merge on" }) === null).toBe(true);
  });

  test("shows no merged icon while the PR is open or closed", () => {
    renderItem(environmentFixture({ name: "feature-work", prState: "open" }));
    expect(screen.queryByRole("img", { name: "Merged" }) === null).toBe(true);
    cleanup();
    renderItem(environmentFixture({ name: "feature-work", prState: "closed" }));
    expect(screen.queryByRole("img", { name: "Merged" }) === null).toBe(true);
  });
});

test("a renamed project home shows its saved display name", () => {
  renderItem(environmentFixture({ projectHome: true, name: "Release checkout" }));
  expect(screen.getByRole("button", { name: /Release checkout/ })).toBeTruthy();
  expect(Boolean(screen.queryByText("Project home"))).toBe(false);
});

describe("EnvironmentItem change badge", () => {
  const legacyStats = { additions: 99, deletions: 98, filesChanged: 7, truncated: false };

  function badge() {
    return screen.queryByTestId("environment-change-badge");
  }

  test("renders the backend projection's counters instead of the legacy mirror", () => {
    appCommandStore(environmentDiffStore).setState({ stats: new Map([["env-1", legacyStats]]) });
    appCommandStore(changeProjectionStore)
      .getState()
      .applyProjection(environmentProjectionFixture("env-1"));
    renderItem();

    expect(badge()?.textContent).toBe("+12-3");
    expect(badge()?.getAttribute("data-measurement-id")).toBe("m-1");
    expect(badge()?.getAttribute("title")).toContain("Environment changes");
    expect(document.body.textContent).not.toContain("+99");
  });

  test("an unknown count renders as ? and never as 0", () => {
    appCommandStore(changeProjectionStore)
      .getState()
      .applyProjection(
        environmentProjectionFixture("env-1", {
          state: "partial",
          coverageState: "partial",
          counters: { additions: unknownCount(), deletions: exactCount(4), changedFiles: null },
          reasonKeys: ["changes.reason.untracked-scan-capped"],
        }),
      );
    renderItem();

    expect(badge()?.textContent).toBe("~+?-4");
    expect(badge()?.textContent).not.toContain("+0");
    expect(badge()?.getAttribute("data-change-state")).toBe("partial");
    expect(badge()?.getAttribute("title")).toContain("Too many untracked files to count them all");
  });

  test("a stale projection keeps the approximate mark and explains it on hover", async () => {
    appCommandStore(changeProjectionStore)
      .getState()
      .applyProjection(
        environmentProjectionFixture("env-1", {
          state: "stale",
          observationState: "stale",
          reasonKeys: ["changes.reason.stale"],
        }),
      );
    renderItem();
    expect(badge()?.textContent).toBe("~+12-3");

    fireEvent.mouseEnter(screen.getByRole("button", { name: /Pulsing icon/ }));
    await waitFor(() => expect(screen.getByTestId("environment-change-summary")).toBeTruthy());
    const summary = screen.getByTestId("environment-change-summary").textContent ?? "";
    expect(summary).toContain("2 files changed");
    expect(summary).toContain("Last refresh failed; showing the previous result");
    expect(summary).toContain("+12 added");
  });

  test("the backend's hidden badge stays hidden even when the legacy mirror has numbers", () => {
    appCommandStore(environmentDiffStore).setState({ stats: new Map([["env-1", legacyStats]]) });
    appCommandStore(changeProjectionStore)
      .getState()
      .applyProjection(
        environmentProjectionFixture("env-1", {
          badge: { visible: false, mode: "none" },
          hasFileChanges: false,
          counters: { additions: exactCount(0), deletions: exactCount(0), changedFiles: 0 },
        }),
      );
    renderItem();
    expect(badge()).toBeNull();
    expect(document.body.textContent).not.toContain("+99");
  });

  test("an older backend without a projection falls back to the legacy mirror", () => {
    appCommandStore(environmentDiffStore).setState({ stats: new Map([["env-1", legacyStats]]) });
    renderItem();
    expect(badge()).toBeNull();
    expect(document.body.textContent).toContain("+99-98");
  });

  test("marks the legacy counts while their mirror is stale, and clears it when current", () => {
    appCommandStore(environmentDiffStore).setState({
      stats: new Map([["env-1", legacyStats]]),
      syncStatus: "current",
    });
    renderItem();
    const counts = () => screen.getByTestId("environment-diff-stats");
    expect(counts().querySelector("[data-freshness]") === null).toBe(true);

    act(() => appCommandStore(environmentDiffStore).getState().setSyncStatus("degraded"));
    expect(counts().querySelector('[data-freshness="degraded"]')).toBeTruthy();
    // The counts themselves are kept: stale data stays visible.
    expect(counts().textContent).toContain("+99");

    act(() => appCommandStore(environmentDiffStore).getState().setSyncStatus("current"));
    expect(counts().querySelector("[data-freshness]") === null).toBe(true);
  });

  test("the projection's own quality wins over the legacy mirror's freshness", () => {
    appCommandStore(environmentDiffStore).setState({ stats: new Map(), syncStatus: "degraded" });
    appCommandStore(changeProjectionStore)
      .getState()
      .applyProjection(environmentProjectionFixture("env-1"));
    renderItem();
    expect(document.querySelector("[data-freshness]") === null).toBe(true);
  });
});

describe("EnvironmentItem delete shortcut", () => {
  test("⌘⌫ on the focused row asks first and deletes only once confirmed", () => {
    callbacks.onDelete.mockClear();
    renderItem();
    const row = screen.getByRole("button", { name: /Pulsing icon/ });
    row.focus();

    expect(fireEvent.keyDown(row, { key: "Backspace", metaKey: true })).toBe(false);
    expect(screen.getByRole("alertdialog", { name: "Delete environment" })).toBeTruthy();
    expect(callbacks.onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(callbacks.onDelete).toHaveBeenCalledWith("env-1");
  });

  test("Ctrl+Backspace asks too, and cancelling deletes nothing", async () => {
    callbacks.onDelete.mockClear();
    renderItem();
    const row = screen.getByRole("button", { name: /Pulsing icon/ });

    fireEvent.keyDown(row, { key: "Backspace", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(callbacks.onDelete).not.toHaveBeenCalled();
  });

  test("after a click, ⌘⌫ asks even once another field has taken focus", () => {
    callbacks.onDelete.mockClear();
    renderItem();
    const field = document.createElement("textarea");
    document.body.append(field);

    fireEvent.click(screen.getByRole("button", { name: /Pulsing icon/ }));
    field.focus();
    expect(fireEvent.keyDown(field, { key: "Backspace", metaKey: true })).toBe(false);
    expect(screen.getByRole("alertdialog", { name: "Delete environment" })).toBeTruthy();
    expect(callbacks.onDelete).not.toHaveBeenCalled();
    field.remove();
  });

  test("a normal click leaving multi-select arms the newly selected row", () => {
    function Selection() {
      const [multi, setMulti] = useState(true);
      return (
        <EnvironmentItem
          environment={environmentFixture()}
          isSelected={!multi}
          isMultiSelectMode={multi}
          {...callbacks}
          onSelect={() => setMulti(false)}
        />
      );
    }
    renderInAppCommandScope(<Selection />);
    const field = document.createElement("textarea");
    const fieldKeys = mock(() => undefined);
    field.addEventListener("keydown", fieldKeys);
    document.body.append(field);
    fireEvent.click(screen.getByRole("button", { name: /Pulsing icon/ }));
    field.focus();
    expect(fireEvent.keyDown(field, { key: "Backspace", metaKey: true })).toBe(false);
    expect(screen.getAllByRole("alertdialog").length).toBe(1);
    expect(fieldKeys).not.toHaveBeenCalled();
    field.remove();
  });

  test("starting multi-select, disabling Delete, or unmounting disarms a clicked row", () => {
    for (const change of ["multi-select", "disabled", "unmount"]) {
      const env = environmentFixture();
      const view = renderItem(env);
      fireEvent.click(screen.getByRole("button", { name: /Pulsing icon/ }));
      if (change === "multi-select") {
        view.rerender(
          <EnvironmentItem environment={env} isSelected={false} isMultiSelectMode {...callbacks} />,
        );
      } else if (change === "disabled") {
        act(() => {
          claimSidebarAction("env-1");
        });
      } else {
        view.unmount();
      }
      expect(fireEvent.keyDown(window, { key: "Backspace", metaKey: true })).toBe(true);
      expect(screen.queryByRole("alertdialog") === null).toBe(true);
      view.unmount();
      act(() => {
        releaseSidebarAction("env-1");
      });
    }
  });

  test("a click followed by typing does not ask", () => {
    renderItem();
    const field = document.createElement("textarea");
    document.body.append(field);

    fireEvent.click(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.keyDown(field, { key: "x" });
    expect(fireEvent.keyDown(field, { key: "Backspace", metaKey: true })).toBe(true);
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    field.remove();
  });

  test("plain, shifted and held Backspace do not ask", () => {
    renderItem();
    const row = screen.getByRole("button", { name: /Pulsing icon/ });

    expect(fireEvent.keyDown(row, { key: "Backspace" })).toBe(true);
    fireEvent.keyDown(row, { key: "Backspace", metaKey: true, shiftKey: true });
    fireEvent.keyDown(row, { key: "Backspace", metaKey: true, repeat: true });
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
  });

  test("a row whose Delete is disabled does not ask", () => {
    claimSidebarAction("env-1");
    try {
      renderItem();
      const row = screen.getByRole("button", { name: /Pulsing icon/ });

      expect(row.getAttribute("aria-keyshortcuts")).toBeNull();
      fireEvent.keyDown(row, { key: "Backspace", metaKey: true });
      expect(screen.queryByRole("alertdialog") === null).toBe(true);
    } finally {
      releaseSidebarAction("env-1");
    }
  });
});

describe("EnvironmentItem initial prompt copy (UI-performance item 2005)", () => {
  const invokeMock = invoke as ReturnType<typeof mock>;

  beforeEach(() => {
    mockWritePendingText.mockClear();
  });

  afterEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("a row that only says it has a prompt reads it from the record on copy", async () => {
    invokeMock.mockImplementation(async (command: string) =>
      command === "get_environment"
        ? { ...environmentFixture(), initialPrompt: "Build the pulsing icon" }
        : undefined,
    );
    renderItem(environmentFixture({ hasInitialPrompt: true }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy initial prompt" }));
    await waitFor(() => expect(mockWritePendingText).toHaveBeenCalledTimes(1));
    const [pending] = mockWritePendingText.mock.calls[0]!;
    expect(await pending).toBe("Build the pulsing icon");
    expect(invokeMock.mock.calls.some(([command]) => command === "get_environment")).toBe(true);
  });

  test("a row holding its prompt copies it without a read", async () => {
    renderItem(environmentFixture({ initialPrompt: "Held prompt" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy initial prompt" }));
    expect(invokeMock.mock.calls.some(([command]) => command === "get_environment")).toBe(false);
    expect(mockWritePendingText).not.toHaveBeenCalled();
  });

  test("copying a held prompt supersedes a pending prompt and its confirmation", async () => {
    const older = Promise.withResolvers<Environment>();
    invokeMock.mockImplementation(async (command: string) =>
      command === "get_environment" ? older.promise : undefined,
    );
    mockToastSuccess.mockClear();
    mockWriteText.mockClear();
    const view = renderItem(environmentFixture({ hasInitialPrompt: true }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy initial prompt" }));
    expect(mockWritePendingText.mock.calls[0]?.[1]?.()).toBe(true);

    view.rerender(
      <EnvironmentItem
        environment={environmentFixture({ initialPrompt: "Held prompt" })}
        isSelected={false}
        {...callbacks}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy initial prompt" }));
    expect(mockWriteText.mock.calls[0]?.[0]).toBe("Held prompt");
    expect(mockWritePendingText.mock.calls[0]?.[1]?.()).toBe(false);
    await act(async () => older.resolve(environmentFixture({ initialPrompt: "Older prompt" })));
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });

  test("a row with no prompt offers no copy", async () => {
    renderItem();
    fireEvent.contextMenu(screen.getByRole("button", { name: /Pulsing icon/ }));
    await screen.findByRole("menuitem", { name: "Copy environment ID" });
    expect(screen.queryByRole("menuitem", { name: "Copy initial prompt" }) === null).toBe(true);
  });
});

describe("EnvironmentItem tooltip", () => {
  // Flake 11038: dismissing the "Copied environment ID" toast with the mouse
  // gives focus back to the row, and its tooltip then covered the next row.
  test("the tooltip opens for keyboard focus, not for focus a mouse action gave back", () => {
    const openDelay = installControlledTimeout(HOVER_TOOLTIP_OPEN_DELAY_MS, {
      label: "row tooltip",
    });
    try {
      renderItem(environmentFixture({ environmentType: "containerized" }));
      const row = screen.getByRole("button", { name: /Pulsing icon/ });
      const matches = spyOn(row, "matches").mockReturnValue(false);
      fireEvent.focus(row);
      expect(matches).toHaveBeenCalledWith(":focus-visible");
      expect(openDelay.pendingCount()).toBe(0);

      matches.mockReturnValue(true);
      fireEvent.focus(row);
      act(() => void openDelay.advance());
      expect(screen.getByText("Restricted network")).toBeTruthy();
      matches.mockRestore();
    } finally {
      openDelay.restore();
    }
  });
});
