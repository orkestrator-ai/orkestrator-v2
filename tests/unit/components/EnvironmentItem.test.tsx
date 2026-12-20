import { afterEach, describe, test, expect, jest, mock, beforeEach } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { Profiler } from "react";
import type { Environment, EnvironmentType } from "../../../apps/web/src/types";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../mocks/sonner";
import { mockWriteText } from "../../mocks/clipboard";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { HOVER_TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/hover-tooltip";
import { expectDomAbsent } from "../../bounded-test-diagnostics";

// Mock UI components that require providers.
// NOTE: @/components/ui/tooltip is already mocked by StatusIndicator.test.tsx
// with data-testid="tooltip-content". We re-use that shape here so both files
// share the same mock regardless of test execution order.
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
}));

mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="context-menu-content">{children}</div>
  ),
  ContextMenuItem: ({
    children,
    disabled,
    onClick,
    onSelect,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    onSelect?: () => void;
  }) => (
    <div
      role="menuitem"
      aria-disabled={disabled ? "true" : undefined}
      onClick={
        disabled
          ? undefined
          : () => {
              onClick?.();
              onSelect?.();
            }
      }
    >
      {children}
    </div>
  ),
  ContextMenuSeparator: () => <hr />,
}));

mock.module("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
    open ? <>{children}</> : null,
  AlertDialogAction: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => <button onClick={onClick}>{children}</button>,
  AlertDialogCancel: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

mock.module("@/components/ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    className,
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    className?: string;
  }) => (
    <input
      type="checkbox"
      aria-label="Select environment"
      className={className}
      checked={checked ?? false}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

mock.module("@/lib/backend", () => ({
  getEnvironments: async () => [],
  getEnvironment: async () => null,
  startEnvironment: async () => ({}),
  stopEnvironment: async () => {},
  createEnvironment: async () => ({}),
  deleteEnvironment: async () => {},
  recreateEnvironment: async () => {},
  updateEnvironmentStatus: async () => ({}),
  getContainerDiffStats: async () => null,
  getLocalDiffStats: async () => null,
  openInBrowser: async () => {},
  readFileBase64: async () => "",
}));

import {
  EnvironmentItem,
  resolveEnvironmentAgentActivity,
} from "../../../apps/web/src/components/environments/EnvironmentItem";
import { agentActivityStore } from "../../../apps/web/src/stores/agentActivityStore";
import { buildPipelineStore } from "../../../apps/web/src/stores/buildPipelineStore";
import { environmentDiffStore } from "../../../apps/web/src/stores/environmentDiffStore";
import { environmentStore } from "../../../apps/web/src/stores/environmentStore";
import { agentMailStore } from "../../../apps/web/src/stores/agentMailStore";
import { configStore } from "../../../apps/web/src/stores/configStore";
import { uiStore } from "../../../apps/web/src/stores/uiStore";
import { projectStore } from "../../../apps/web/src/stores/projectStore";
import { useAppDialogStore } from "../../../apps/web/src/stores/appDialogStore";
import { useMergePrRequestStore } from "../../../apps/web/src/stores/mergePrRequestStore";
import {
  resetEnvironmentCreateStoreForTests,
  setEnvironmentCreateNotice,
  useEnvironmentCreateStore,
} from "../../../apps/web/src/stores/environmentCreateStore";
import {
  environmentMarkerState,
  sidebarActivityFromMarkerState,
} from "../../../e2e/agent-testing/idle-observation-live-support";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "test-env",
    branch: "main",
    containerId: "container-1",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "containerized",
    ...overrides,
  };
}

const noopSelect = () => {};
const noopEnvironmentHandler = () => {};

type RenderOptions = {
  isSelected?: boolean;
  isMultiSelectMode?: boolean;
  isChecked?: boolean;
  onSelect?: (environmentId: string, modifiers?: { shiftKey?: boolean; metaKey?: boolean }) => void;
  onDelete?: (environmentId: string) => void;
  onStart?: (environmentId: string) => void;
  onStop?: (environmentId: string) => void;
  onRestart?: (environmentId: string) => void;
  onFork?: (environmentId: string, environmentType: EnvironmentType) => void;
};

function itemElement(env: Environment, options: RenderOptions = {}) {
  return (
    <EnvironmentItem
      environment={env}
      isSelected={options.isSelected ?? false}
      onSelect={options.onSelect ?? noopSelect}
      onDelete={options.onDelete ?? noopEnvironmentHandler}
      onStart={options.onStart ?? noopEnvironmentHandler}
      onStop={options.onStop ?? noopEnvironmentHandler}
      onRestart={options.onRestart ?? noopEnvironmentHandler}
      onFork={options.onFork}
      isMultiSelectMode={options.isMultiSelectMode}
      isChecked={options.isChecked}
    />
  );
}

function renderItem(env: Environment, options: RenderOptions = {}) {
  return renderInAppCommandScope(itemElement(env, options));
}

function getRowMarker(container: HTMLElement) {
  const marker = getRowButton(container).querySelector<HTMLElement>(
    '[data-testid="environment-status-marker"]',
  );
  if (!marker) throw new Error("Row status marker missing");
  return marker;
}

function getRowRing(container: HTMLElement) {
  const ring = getRowMarker(container).querySelector<HTMLElement>(
    '[data-testid="environment-status-ring"]',
  );
  if (!ring) throw new Error("Row status ring missing");
  return ring;
}

function findMenuItem(container: HTMLElement, label: string) {
  const menuItems = container.querySelectorAll('[role="menuitem"]');
  return Array.from(menuItems).find((item) => item.textContent?.includes(label));
}

// The HoverTooltip opens after a hover delay and renders its content through a
// portal into document.body, so callers must await it before asserting on the
// tooltip contents. We key the wait on the always-present "Created:" line so
// negative assertions run against an actually-open tooltip (not a vacuous pass).
async function showTooltip(container: HTMLElement) {
  const trigger = container.querySelector('div[role="button"]');
  expect(trigger).not.toBeNull();
  // The row opens its tooltip after a 500 ms hover delay. Advance that timer
  // explicitly: polling for it against waitFor's one-second deadline failed
  // whenever a stall let both timers expire before React committed the open.
  jest.useFakeTimers();
  try {
    fireEvent.mouseEnter(trigger!);
    act(() => {
      jest.advanceTimersByTime(HOVER_TOOLTIP_OPEN_DELAY_MS);
    });
  } finally {
    jest.useRealTimers();
  }
  expect(document.body.textContent).toContain("Created:");
}

beforeEach(() => {
  toastSuccessMock.mockClear();
  toastErrorMock.mockClear();
  useAppDialogStore.setState({ request: null });
  appCommandStore(agentActivityStore).setState({
    tabStates: {},
    containerStates: {},
    containerStateUpdatedAt: {},
  });
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
  appCommandStore(environmentStore).setState({
    deletingEnvironments: new Set<string>(),
    deletingStartedAt: new Map(),
    environments: [],
  });
  appCommandStore(environmentDiffStore).setState({ stats: new Map() });
  appCommandStore(buildPipelineStore).setState({
    buildEnvironmentIds: new Set<string>(),
    activeBuildEnvironmentIds: new Set<string>(),
  });
  appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
  const config = structuredClone(appCommandStore(configStore).getInitialState().config);
  config.global.agentMessaging = { ...config.global.agentMessaging!, enabled: true };
  appCommandStore(configStore).setState({ config });
  appCommandStore(projectStore).setState({ projects: [] });
});

afterEach(() => {
  cleanup();
});

test("does no hover-card formatting while the card is closed", () => {
  const environment = makeEnvironment();
  const originalToLocaleDateString = Date.prototype.toLocaleDateString;
  const formatDate = mock(() => "formatted date");
  Date.prototype.toLocaleDateString = formatDate;
  try {
    // The created date belongs to the hover card, which renders only when open.
    const view = renderItem(environment);
    expect(formatDate).toHaveBeenCalledTimes(0);
    view.rerender(itemElement(environment));
    expect(formatDate).toHaveBeenCalledTimes(0);
  } finally {
    Date.prototype.toLocaleDateString = originalToLocaleDateString;
  }
});

test("shows no agent-mail badges: mail is read in the transcript", () => {
  appCommandStore(agentMailStore).setState({
    summary: new Map([
      [
        "env-1\0agent",
        {
          mailboxId: "env-1\0agent",
          projectId: "project-1",
          environmentId: "env-1",
          tabId: "agent",
          unreadCount: 2,
          userUnseenCount: 2,
          agentUnackedCount: 2,
          pendingInjectCount: 0,
          failedInjectCount: 1,
          revision: 1,
        },
      ],
    ]),
  });

  renderItem(makeEnvironment());
  expect(screen.queryByLabelText("2 unread agent messages") === null).toBe(true);
  expect(screen.queryByLabelText("Agent message delivery failed") === null).toBe(true);
});

test("only reacts to its own resolved activity state", () => {
  const environment = makeEnvironment();
  const onRender = mock(() => undefined);
  renderInAppCommandScope(
    <Profiler id="environment-row" onRender={onRender}>
      {itemElement(environment)}
    </Profiler>,
  );
  expect(onRender).toHaveBeenCalledTimes(1);
  act(() => {
    appCommandStore(agentActivityStore).setState({
      containerStates: { "other-environment": "working" },
      containerStateUpdatedAt: {
        "other-environment": "2026-07-28T10:00:00.000Z",
      },
    });
  });
  expect(onRender).toHaveBeenCalledTimes(1);

  act(() => {
    appCommandStore(agentActivityStore).setState({
      containerStates: { [environment.id]: "working" },
      containerStateUpdatedAt: {
        [environment.id]: "2026-07-28T10:00:01.000Z",
      },
    });
  });
  expect(onRender.mock.calls.length).toBeGreaterThan(1);
});

// The mobile actions button is gated on a real media query rather than a
// `md:hidden` class, so tests can select a viewport instead of asserting on
// Tailwind class strings that happy-dom never evaluates.
const MOBILE_QUERY = "(max-width: 767px)";

function useViewport(kind: "mobile" | "desktop") {
  const original = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_QUERY && kind === "mobile",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = original;
  });
}

/** The row's own selectable region — deliberately not the whole row. */
function getRowButton(container: HTMLElement) {
  const row = container.querySelector('div[role="button"]');
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

function queryActionsTrigger(): HTMLElement | null {
  return document.body.querySelector('button[aria-label="Environment actions"]');
}

/**
 * Radix opens the dropdown on pointerdown and then settles its portal and
 * popper asynchronously, so the open is awaited inside `act` to keep those
 * follow-up renders out of the test's assertions.
 */
async function openActionsMenu() {
  const trigger = queryActionsTrigger();
  expect(trigger).not.toBeNull();
  await act(async () => {
    fireEvent.pointerDown(trigger!, { button: 0, ctrlKey: false, pointerType: "touch" });
  });
  return trigger!;
}

/** Radix portals the dropdown outside the render container. */
async function findActionsMenu() {
  let menu: HTMLElement | null = null;
  await waitFor(() => {
    menu = document.body.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
  });
  return menu!;
}

function actionsMenuLabels(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
    (item) => item.textContent ?? "",
  );
}

function findActionsMenuItem(menu: HTMLElement, label: string) {
  const item = Array.from(menu.querySelectorAll('[role="menuitem"]')).find(
    (candidate) => candidate.textContent === label,
  ) as HTMLElement | undefined;
  expect(item).not.toBeUndefined();
  return item!;
}

/** Choosing an item also closes the menu, so flush those renders too. */
async function selectActionsMenuItem(menu: HTMLElement, label: string) {
  const item = findActionsMenuItem(menu, label);
  await act(async () => {
    fireEvent.click(item);
  });
  return item;
}

/**
 * Dismisses a menu that a test only inspected, so Escape-to-close stays
 * exercised and no test hands an open modal layer to the next one.
 */
async function closeActionsMenu(menu: HTMLElement) {
  await act(async () => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
}

/** Labels the desktop context menu is currently offering, in order. */
function contextMenuLabels(container: HTMLElement) {
  const content = container.querySelector('[data-testid="context-menu-content"]');
  expect(content).not.toBeNull();
  return Array.from(content!.querySelectorAll('[role="menuitem"]')).map(
    (item) => item.textContent ?? "",
  );
}

describe("EnvironmentItem activity marker", () => {
  test("shows a pulsing blue container ring while tmux activity is working", () => {
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-1",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        },
      ]);

    const { container } = renderItem(makeEnvironment());

    const icon = getRowRing(container);
    expect(getRowMarker(container).getAttribute("data-shape")).toBe("square");
    expect(icon.getAttribute("class")).toContain("environment-working-spinner");
    expect(icon?.getAttribute("class")).not.toContain("animate-pulse");
  });

  test("hydrates a working icon from the backend-owned environment snapshot", () => {
    const { container } = renderItem(
      makeEnvironment({
        agentActivityState: "working",
        agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
      }),
    );

    const icon = getRowRing(container);
    expect(getRowMarker(container).getAttribute("data-shape")).toBe("square");
    expect(icon.getAttribute("class")).toContain("environment-working-spinner");
  });

  test("keeps a newer runtime observation over an older backend snapshot", () => {
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-1",
          agentActivityState: "waiting",
          agentActivityUpdatedAt: "2026-07-27T12:00:01.000Z",
        },
      ]);
    const { container } = renderItem(
      makeEnvironment({
        agentActivityState: "working",
        agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
      }),
    );

    const icon = getRowRing(container);
    expect(icon.getAttribute("class")).toContain("bg-yellow-400/50");
  });

  test("prefers a persisted observation when it is newer or equally recent", () => {
    const environment = makeEnvironment({
      agentActivityState: "working",
      agentActivityUpdatedAt: "2026-07-27T12:00:01.000Z",
    });

    expect(
      resolveEnvironmentAgentActivity(
        environment,
        { "env-1": "waiting" },
        { "env-1": "2026-07-27T12:00:00.000Z" },
      ),
    ).toBe("working");
    expect(
      resolveEnvironmentAgentActivity(
        environment,
        { "env-1": "waiting" },
        { "env-1": "2026-07-27T12:00:01.000Z" },
      ),
    ).toBe("working");
  });

  test("uses a runtime observation keyed by the legacy container ID", () => {
    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment(),
        { "container-1": "waiting" },
        { "container-1": "2026-07-27T12:00:00.000Z" },
      ),
    ).toBe("waiting");
  });

  test("selects the freshest of conflicting environment and container observations", () => {
    const environment = makeEnvironment();
    expect(
      resolveEnvironmentAgentActivity(
        environment,
        { "env-1": "working", "container-1": "waiting" },
        {
          "env-1": "2026-07-27T12:00:00.000Z",
          "container-1": "2026-07-27T12:00:01.000Z",
        },
      ),
    ).toBe("waiting");

    // Equal timestamps resolve deterministically to the environment ID, the
    // current canonical key, rather than depending on object insertion order.
    expect(
      resolveEnvironmentAgentActivity(
        environment,
        { "container-1": "waiting", "env-1": "working" },
        {
          "container-1": "2026-07-27T12:00:01.000Z",
          "env-1": "2026-07-27T12:00:01.000Z",
        },
      ),
    ).toBe("working");
  });

  test("does not let a malformed timestamp beat a valid observation", () => {
    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment({
          agentActivityState: "working",
          agentActivityUpdatedAt: "not-a-date",
        }),
        { "env-1": "waiting" },
        { "env-1": "2026-07-27T12:00:00.000Z" },
      ),
    ).toBe("waiting");

    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment({
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        }),
        { "env-1": "waiting" },
        { "env-1": "not-a-date" },
      ),
    ).toBe("working");
  });

  test("falls back to idle and ignores poisoned future ordering tokens", () => {
    expect(resolveEnvironmentAgentActivity(makeEnvironment(), {}, {})).toBe("idle");

    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment({
          agentActivityState: "working",
          agentActivityUpdatedAt: "+275760-09-13T00:00:00.000Z",
        }),
        { "env-1": "waiting" },
        { "env-1": new Date().toISOString() },
      ),
    ).toBe("waiting");

    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment({
          agentActivityState: "working",
          agentActivityUpdatedAt: "not-a-date",
        }),
        { "env-1": "waiting" },
        { "env-1": "also-not-a-date" },
      ),
    ).toBe("idle");
  });

  test("ignores a leftover container-keyed observation for a local environment", () => {
    // A local environment has no container, so runtime state under a container
    // id belongs to some earlier containerized incarnation and must not leak
    // into this one's icon.
    const local = makeEnvironment({
      environmentType: "local",
      containerId: null,
    });

    expect(
      resolveEnvironmentAgentActivity(
        local,
        { "container-1": "working" },
        { "container-1": new Date().toISOString() },
      ),
    ).toBe("idle");

    expect(
      resolveEnvironmentAgentActivity(
        local,
        { "container-1": "working", "env-1": "waiting" },
        {
          "container-1": new Date().toISOString(),
          "env-1": "2026-07-27T12:00:00.000Z",
        },
      ),
    ).toBe("waiting");
  });

  test("discards a persisted state that carries no ordering token", () => {
    // Legacy environments persisted before the token existed, and a backend
    // that answers without one gives no way to order against runtime state.
    expect(
      resolveEnvironmentAgentActivity(
        makeEnvironment({ agentActivityState: "working" }),
        { "env-1": "waiting" },
        { "env-1": "2026-07-27T12:00:00.000Z" },
      ),
    ).toBe("waiting");

    expect(
      resolveEnvironmentAgentActivity(makeEnvironment({ agentActivityState: "working" }), {}, {}),
    ).toBe("idle");
  });

  test("clears a stale runtime spinner from the backend snapshot", () => {
    // This is the case the whole feature exists for: another window finished
    // the turn, so the persisted idle must win over this window's last-seen
    // working and turn the icon green rather than leaving it pulsing blue.
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-1",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        },
      ]);

    const { container } = renderItem(
      makeEnvironment({
        agentActivityState: "idle",
        agentActivityUpdatedAt: "2026-07-27T12:00:05.000Z",
      }),
    );

    const icon = getRowRing(container);
    expect(getRowMarker(container).getAttribute("data-state")).toBe("idle");
    expect(icon.getAttribute("class")).toContain("opacity-0");
    expect(icon?.getAttribute("class")).not.toContain("animate-pulse");
  });

  test("shows a stopped outline without activity colour while the environment is not running", () => {
    const { container } = renderItem(
      makeEnvironment({
        status: "stopped",
        agentActivityState: "working",
        agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
      }),
    );

    const icon = getRowRing(container);
    expect(icon.getAttribute("class")).toContain("border-muted-foreground/40");
    expect(icon.getAttribute("class")).not.toContain("opacity-0");
    expect(icon.getAttribute("class")).not.toContain("animate-pulse");
    expect(icon.getAttribute("class")).not.toContain("environment-working-spinner");
    expect(getRowMarker(container).getAttribute("data-state")).toBe("inactive");
  });
});

describe("EnvironmentItem tooltip port display", () => {
  test("shows full port mapping when both entryPort and hostEntryPort are set", async () => {
    const env = makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 });
    const { container } = renderItem(env);
    await showTooltip(container);

    const html = document.body.innerHTML;
    expect(html).toContain("localhost:49152");
    expect(html).toContain("3000/tcp");
  });

  test("shows 'not mapped' when entryPort is set but hostEntryPort is missing", async () => {
    const env = makeEnvironment({ entryPort: 8080 });
    const { container } = renderItem(env);
    await showTooltip(container);

    const html = document.body.innerHTML;
    expect(html).toContain("8080/tcp");
    expect(html).toContain("(not mapped)");
  });

  test("does not show port info when entryPort is not set", async () => {
    const env = makeEnvironment();
    const { container } = renderItem(env);
    await showTooltip(container);

    const html = document.body.innerHTML;
    expect(html).not.toContain("Port:");
    expect(html).not.toContain("/tcp");
  });

  test("does not show port info for local environments even with entryPort", async () => {
    const env = makeEnvironment({
      environmentType: "local",
      entryPort: 3000,
      hostEntryPort: 49152,
    });
    const { container } = renderItem(env);
    await showTooltip(container);

    const html = document.body.innerHTML;
    expect(html).not.toContain("Port:");
    expect(html).not.toContain("3000/tcp");
  });
});

describe("EnvironmentItem diff stats", () => {
  test("marks truncated line counts as approximate in the badge and tooltip", async () => {
    appCommandStore(environmentDiffStore).setState({
      stats: new Map([
        [
          "env-1",
          {
            additions: 12,
            deletions: 3,
            filesChanged: 4,
            truncated: true,
          },
        ],
      ]),
    });

    const { container } = renderItem(makeEnvironment());

    const badge = Array.from(container.querySelectorAll("span")).find(
      (element) => element.textContent === "~+12-3",
    );
    expect(badge).not.toBeUndefined();

    await showTooltip(container);
    expect(document.body.textContent).toContain(
      "Line counts are approximate: too many untracked files to count them all.",
    );
  });

  test("does not mark exact line counts as approximate", async () => {
    appCommandStore(environmentDiffStore).setState({
      stats: new Map([
        [
          "env-1",
          {
            additions: 12,
            deletions: 3,
            filesChanged: 4,
            truncated: false,
          },
        ],
      ]),
    });

    const { container } = renderItem(makeEnvironment());
    expect(container.textContent).toContain("+12-3");
    expect(container.textContent).not.toContain("~");

    await showTooltip(container);
    expect(document.body.textContent).not.toContain("Line counts are approximate:");
  });
});

describe("EnvironmentItem copy address", () => {
  let writeTextMock: ReturnType<typeof mock>;

  beforeEach(() => {
    writeTextMock = mock(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      writable: true,
      configurable: true,
    });
  });

  test("clicking localhost address in tooltip copies to clipboard", async () => {
    const env = makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 });
    const { container } = renderItem(env);
    await showTooltip(container);

    const clickableSpan = document.body.querySelector('span[role="button"]');
    expect(clickableSpan).not.toBeNull();
    expect(clickableSpan!.textContent).toBe("localhost:49152");

    fireEvent.click(clickableSpan!);
    expect(writeTextMock).toHaveBeenCalledWith("localhost:49152");
  });

  test("context menu shows Copy address when port is mapped", () => {
    const env = makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 });
    const { container } = renderItem(env);

    const contextMenu = container.querySelector('[data-testid="context-menu-content"]');
    expect(contextMenu).not.toBeNull();
    expect(contextMenu!.textContent).toContain("Copy address");
  });

  test("context menu Copy address copies to clipboard when clicked", () => {
    const env = makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 });
    const { container } = renderItem(env);

    const copyItem = findMenuItem(container, "Copy address");
    expect(copyItem).not.toBeUndefined();

    fireEvent.click(copyItem!);
    expect(writeTextMock).toHaveBeenCalledWith("localhost:49152");
  });

  test("shows an error toast when copying an address fails", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const env = makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 });
    const { container } = renderItem(env);

    const copyItem = findMenuItem(container, "Copy address");
    expect(copyItem).not.toBeUndefined();
    fireEvent.click(copyItem!);

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy address");
    });
  });

  test("context menu does not show Copy address when no port is mapped", () => {
    const env = makeEnvironment({ entryPort: 3000 });
    const { container } = renderItem(env);

    const contextMenu = container.querySelector('[data-testid="context-menu-content"]');
    expect(contextMenu!.textContent).not.toContain("Copy address");
  });

  test("tooltip address is not clickable when port is not mapped", async () => {
    const env = makeEnvironment({ entryPort: 3000 });
    const { container } = renderItem(env);
    await showTooltip(container);

    const clickableSpan = document.body.querySelector('span[role="button"]');
    expect(clickableSpan).toBeNull();
  });
});

describe("EnvironmentItem copy environment ID", () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    mockWriteText.mockResolvedValue(undefined);
  });

  test("context menu copies the environment's ID", async () => {
    const env = makeEnvironment({ id: "env-copy-me" });
    const { container } = renderItem(env);

    fireEvent.click(findMenuItem(container, "Copy environment ID")!);

    expect(mockWriteText).toHaveBeenCalledWith("env-copy-me");
    await waitFor(() => {
      expect(toastSuccessMock).toHaveBeenCalledWith("Copied environment ID", {
        description: "env-copy-me",
      });
    });
  });

  test("shows an error toast when copying the ID fails", async () => {
    mockWriteText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const { container } = renderItem(makeEnvironment());

    fireEvent.click(findMenuItem(container, "Copy environment ID")!);

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy environment ID");
    });
  });
});

describe("EnvironmentItem copy initial prompt", () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
  });

  test("context menu shows Copy initial prompt when an initial prompt is stored", () => {
    const env = makeEnvironment({ initialPrompt: "Review the migration plan" });
    const { container } = renderItem(env);

    const contextMenu = container.querySelector('[data-testid="context-menu-content"]');
    expect(contextMenu).not.toBeNull();
    expect(contextMenu!.textContent).toContain("Copy initial prompt");
  });

  test("context menu Copy initial prompt copies the prompt to clipboard", () => {
    const env = makeEnvironment({ initialPrompt: "Review the migration plan" });
    const { container } = renderItem(env);

    const copyItem = findMenuItem(container, "Copy initial prompt");
    expect(copyItem).not.toBeUndefined();

    fireEvent.click(copyItem!);
    expect(mockWriteText).toHaveBeenCalledWith("Review the migration plan", expect.any(Function));
  });

  test("context menu Copy initial prompt trims stored prompt text before copying", () => {
    const env = makeEnvironment({ initialPrompt: "  Review the migration plan\n" });
    const { container } = renderItem(env);

    const copyItem = findMenuItem(container, "Copy initial prompt");
    expect(copyItem).not.toBeUndefined();

    fireEvent.click(copyItem!);
    expect(mockWriteText).toHaveBeenCalledWith("Review the migration plan", expect.any(Function));
  });

  test("context menu Copy initial prompt shows an error toast when clipboard write fails", async () => {
    mockWriteText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const env = makeEnvironment({ initialPrompt: "Review the migration plan" });
    const { container } = renderItem(env);

    const copyItem = findMenuItem(container, "Copy initial prompt");
    expect(copyItem).not.toBeUndefined();

    fireEvent.click(copyItem!);
    expect(mockWriteText).toHaveBeenCalledWith("Review the migration plan", expect.any(Function));
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy initial prompt");
    });
  });

  test("context menu does not show Copy initial prompt without stored prompt text", () => {
    const env = makeEnvironment({ initialPrompt: "   " });
    const { container } = renderItem(env);

    const contextMenu = container.querySelector('[data-testid="context-menu-content"]');
    expect(contextMenu!.textContent).not.toContain("Copy initial prompt");
  });
});

describe("EnvironmentItem menu actions and selection", () => {
  test("disables container lifecycle actions while Docker is unavailable", () => {
    const onStart = mock(() => {});
    const onRestart = mock(() => {});
    const { container } = renderInAppCommandScope(
      <DockerAvailabilityProvider available={false}>
        {itemElement(makeEnvironment({ status: "running" }), { onStart, onRestart })}
      </DockerAvailabilityProvider>,
    );

    const startItem = findMenuItem(container, "Start");
    const restartItem = findMenuItem(container, "Restart backend…");
    expect(startItem?.getAttribute("aria-disabled")).toBe("true");
    expect(restartItem?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(startItem!);
    fireEvent.click(restartItem!);
    expect(onStart).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();
  });

  test("context menu Settings requests the app-level settings dialog", () => {
    // The row only records the request: in the mobile projects drawer it
    // unmounts with the drawer, so `AppDialogHost` renders the dialog.
    const { container } = renderItem(makeEnvironment());

    const settingsItem = findMenuItem(container, "Settings");
    expect(settingsItem).not.toBeUndefined();
    fireEvent.click(settingsItem!);

    expect(useAppDialogStore.getState().request).toMatchObject({
      kind: "environment-settings",
      environmentId: "env-1",
    });
    expectDomAbsent(screen.queryByRole("status", { name: "Loading environment settings…" }));
  });

  test("local environments never enter the container transition lifecycle", () => {
    const localEnvironment = makeEnvironment({
      environmentType: "local",
      containerId: null,
      status: "creating",
    });
    const { container } = renderItem(localEnvironment);

    expect(getRowButton(container).querySelector("svg.animate-spin") === null).toBe(true);
    expect(getRowMarker(container).getAttribute("data-shape")).toBe("circle");
  });

  test("context menu Stop calls onStop for a running container environment", () => {
    const onStop = mock(() => {});
    const env = makeEnvironment({ status: "running" });
    const { container } = renderItem(env, { onStop });

    const stopItem = findMenuItem(container, "Stop");
    expect(stopItem).not.toBeUndefined();

    fireEvent.click(stopItem!);
    expect(onStop).toHaveBeenCalledWith("env-1");
  });

  test("context menu Start calls onStart for a stopped container environment", () => {
    const onStart = mock(() => {});
    const env = makeEnvironment({ status: "stopped" });
    const { container } = renderItem(env, { onStart });

    const startItem = findMenuItem(container, "Start");
    expect(startItem).not.toBeUndefined();

    fireEvent.click(startItem!);
    expect(onStart).toHaveBeenCalledWith("env-1");
  });

  test("context menu Restart is disabled when the container environment is stopped", () => {
    const onRestart = mock(() => {});
    const env = makeEnvironment({ status: "stopped" });
    const { container } = renderItem(env, { onRestart });

    const restartItem = findMenuItem(container, "Restart backend…");
    expect(restartItem).not.toBeUndefined();
    expect(restartItem!.getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(restartItem!);
    expect(onRestart).not.toHaveBeenCalled();
  });

  test("context menu Delete confirms before calling onDelete", () => {
    const onDelete = mock(() => {});
    const env = makeEnvironment({ name: "delete-me" });
    const { container } = renderItem(env, { onDelete });

    const deleteItem = findMenuItem(container, "Delete");
    expect(deleteItem).not.toBeUndefined();
    expect(container.textContent).not.toContain("Delete environment");

    fireEvent.click(deleteItem!);
    expect(container.textContent).toContain("Delete environment");
    expect(container.textContent).toContain("delete-me");
    expect(onDelete).not.toHaveBeenCalled();

    const confirmButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Delete",
    );
    expect(confirmButton).not.toBeUndefined();

    fireEvent.click(confirmButton!);
    expect(onDelete).toHaveBeenCalledWith("env-1");
  });

  test.each(["cleanupAfterMergeError", "deletionError"] as const)(
    "Retry delete forwards %s",
    (errorField) => {
      const onDelete = mock(() => {});
      const env = makeEnvironment({
        name: "failed-cleanup",
        [errorField]: "delete failed",
        deletionRequestedAt: "2026-01-02T00:00:00.000Z",
      });
      const { container } = renderItem(env, { onDelete });

      const deleteItem = findMenuItem(container, "Retry delete");
      expect(deleteItem).not.toBeUndefined();
      fireEvent.click(deleteItem!);

      const confirmButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Delete",
      );
      expect(confirmButton).not.toBeUndefined();
      fireEvent.click(confirmButton!);
      expect(onDelete).toHaveBeenCalledWith("env-1");
    },
  );

  test("a local retry uses this attempt's time before the old backend snapshot changes", () => {
    const env = makeEnvironment({
      deletionRequestedAt: "2026-01-02T00:00:00.000Z",
      lifecycleOperation: "deleting",
      lifecycleOperationStartedAt: "2026-01-02T00:00:00.000Z",
      deletionError: "failed",
    });
    appCommandStore(environmentStore).getState().setEnvironments([env]);
    const view = renderItem(env);
    expect(view.container.textContent).toContain("Delete failed");
    act(() => appCommandStore(environmentStore).getState().setDeleting(env.id, true));
    expect(view.container.textContent).not.toContain("Delete failed");
    expect(view.container.textContent).not.toContain("Still deleting after");
    expect(view.container.querySelector(".animate-spin")).not.toBeNull();
    act(() => appCommandStore(environmentStore).getState().setDeleting(env.id, false));
    expect(view.container.textContent).toContain("Delete failed");
    expect(view.container.querySelector(".animate-spin") === null).toBe(true);
  });

  test("click selection forwards ctrl or meta selection intent", () => {
    const onSelect = mock(() => {});
    const env = makeEnvironment();
    const { container } = renderItem(env, { onSelect });

    const trigger = container.querySelector('div[role="button"]');
    expect(trigger).not.toBeNull();

    fireEvent.click(trigger!, { ctrlKey: true });
    expect(onSelect).toHaveBeenCalledWith("env-1", {
      shiftKey: false,
      metaKey: true,
    });
  });

  test("keyboard selection forwards shift selection intent", () => {
    const onSelect = mock(() => {});
    const env = makeEnvironment();
    const { container } = renderItem(env, { onSelect });

    const trigger = container.querySelector('div[role="button"]');
    expect(trigger).not.toBeNull();

    fireEvent.keyDown(trigger!, { key: "Enter", shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith("env-1", {
      shiftKey: true,
      metaKey: false,
    });
  });
});

describe("EnvironmentItem unread activity indicator", () => {
  test("does not render the unread bell when the environment has no unread activity", () => {
    const { container } = renderItem(makeEnvironment());

    expect(container.querySelector('[aria-label="New completed activity"]') === null).toBe(true);
  });

  test("renders the unread bell when the environment is marked unread", () => {
    // Unread is a field on the environment now, so the badge follows the
    // backend record rather than this window's own list.
    const { container } = renderItem(makeEnvironment({ id: "env-1", hasUnreadWork: true }));

    expect(container.querySelector('[aria-label="New completed activity"]')).not.toBeNull();
  });

  test("only marks the matching environment unread, not its siblings", () => {
    const { container } = renderItem(makeEnvironment({ id: "env-1", hasUnreadWork: false }));

    expect(container.querySelector('[aria-label="New completed activity"]') === null).toBe(true);
  });

  test("shows the unread bell for local environments too (independent of container status)", () => {
    const { container } = renderItem(
      makeEnvironment({
        id: "env-1",
        hasUnreadWork: true,
        environmentType: "local",
        containerId: null,
        status: "stopped",
      }),
    );

    expect(container.querySelector('[aria-label="New completed activity"]')).not.toBeNull();
  });
});

describe("EnvironmentItem mobile actions menu", () => {
  useViewport("mobile");

  test("renders an actions trigger for the row", () => {
    renderItem(makeEnvironment());

    expect(queryActionsTrigger()).not.toBeNull();
  });

  test("the trigger is not nested inside the row's selectable region", () => {
    const { container } = renderItem(makeEnvironment());

    // ARIA treats the children of role="button" as presentational, so a control
    // nested there would be hidden from assistive tech on the one platform that
    // needs it. Keep the trigger a sibling of the selectable region.
    expect(getRowButton(container).contains(queryActionsTrigger())).toBe(false);
  });

  test("the trigger does not make the row ambiguous to query by name", () => {
    renderItem(makeEnvironment({ name: "test-env" }));

    // Folding the environment name into the trigger's label would give the page
    // two buttons named "test-env" and break every role+name lookup for a row.
    const named = screen.getAllByRole("button", { name: /test-env/ });
    expect(named).toHaveLength(1);
    expect(named[0]!.getAttribute("role")).toBe("button");
    expect(named[0]!.tagName).toBe("DIV");
  });

  test("the trigger describes itself with the row name instead of naming itself after it", () => {
    const { container } = renderItem(makeEnvironment({ name: "test-env" }));

    const trigger = queryActionsTrigger();
    const describedBy = trigger!.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(container.querySelector(`#${CSS.escape(describedBy!)}`)?.textContent).toBe("test-env");
  });

  test("pressing the trigger does not reach an ancestor pointerdown listener", async () => {
    // dnd-kit drag activation and Radix's context-menu long-press both hang off
    // pointerdown on an ancestor; the trigger must not start either.
    const ancestorPointerDown = mock(() => {});
    const { container } = renderInAppCommandScope(
      <div onPointerDown={ancestorPointerDown}>{itemElement(makeEnvironment())}</div>,
    );

    // Opens the dropdown as a side effect, so settle it inside act().
    await act(async () => {
      fireEvent.pointerDown(queryActionsTrigger()!, { button: 0, pointerType: "touch" });
    });
    expect(ancestorPointerDown).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.pointerDown(getRowButton(container), { button: 0, pointerType: "touch" });
    });
    expect(ancestorPointerDown).toHaveBeenCalled();
  });

  test("choosing Stop stops the environment without selecting the row", async () => {
    const onSelect = mock(() => {});
    const onStop = mock(() => {});
    renderItem(makeEnvironment({ status: "running" }), { onSelect, onStop });

    await openActionsMenu();
    const menu = await findActionsMenu();

    await selectActionsMenuItem(menu, "Stop");
    expect(onStop).toHaveBeenCalledWith("env-1");
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("offers exactly the actions the desktop context menu offers", async () => {
    const { container } = renderItem(
      makeEnvironment({
        status: "running",
        entryPort: 3000,
        hostEntryPort: 49152,
        initialPrompt: "Review the migration plan",
      }),
    );

    await openActionsMenu();
    const menu = await findActionsMenu();

    expect(actionsMenuLabels(menu)).toEqual([
      "Settings",
      "Copy environment ID",
      "Copy address",
      "Copy initial prompt",
      "Fork local",
      "Fork container",
      "Stop",
      "Restart backend…",
      "Delete",
    ]);
    expect(actionsMenuLabels(menu)).toEqual(contextMenuLabels(container));

    await closeActionsMenu(menu);
  });

  test("omits container lifecycle actions for a local environment", async () => {
    const { container } = renderItem(
      makeEnvironment({ environmentType: "local", containerId: null, status: "stopped" }),
    );

    await openActionsMenu();
    const menu = await findActionsMenu();

    expect(actionsMenuLabels(menu)).toEqual([
      "Settings",
      "Copy environment ID",
      "Fork local",
      "Fork container",
      "Restart backend…",
      "Delete",
    ]);
    expect(actionsMenuLabels(menu)).toEqual(contextMenuLabels(container));

    await closeActionsMenu(menu);
  });

  test("offers Start and a disabled Restart for a stopped container environment", async () => {
    const onStart = mock(() => {});
    const onRestart = mock(() => {});
    renderItem(makeEnvironment({ status: "stopped" }), { onStart, onRestart });

    await openActionsMenu();
    const menu = await findActionsMenu();

    expect(actionsMenuLabels(menu)).toEqual([
      "Settings",
      "Copy environment ID",
      "Fork local",
      "Fork container",
      "Start",
      "Restart backend…",
      "Delete",
    ]);

    const restart = findActionsMenuItem(menu, "Restart backend…");
    expect(restart.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(restart);
    expect(onRestart).not.toHaveBeenCalled();

    await selectActionsMenuItem(menu, "Start");
    expect(onStart).toHaveBeenCalledWith("env-1");
  });

  test("disables Stop and Restart while the container is transitioning", async () => {
    const onStop = mock(() => {});
    const onRestart = mock(() => {});
    renderItem(makeEnvironment({ status: "stopping" }), { onStop, onRestart });

    await openActionsMenu();
    const menu = await findActionsMenu();

    // A "stopping" container still reports isRunning === false, so the power
    // action offers Start; both lifecycle actions must be inert either way.
    for (const label of ["Start", "Restart backend…"]) {
      const item = findActionsMenuItem(menu, label);
      expect(item.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(item);
    }
    expect(onStop).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();

    await closeActionsMenu(menu);
  });

  test("Copy address copies the mapped host address", async () => {
    const writeText = mock(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      writable: true,
      configurable: true,
    });
    renderItem(makeEnvironment({ entryPort: 3000, hostEntryPort: 49152 }));

    await openActionsMenu();
    const menu = await findActionsMenu();

    await selectActionsMenuItem(menu, "Copy address");
    expect(writeText).toHaveBeenCalledWith("localhost:49152");
  });

  test("Copy initial prompt copies the trimmed prompt", async () => {
    mockWriteText.mockClear();
    renderItem(makeEnvironment({ initialPrompt: "  Review the migration plan\n" }));

    await openActionsMenu();
    const menu = await findActionsMenu();

    await selectActionsMenuItem(menu, "Copy initial prompt");
    expect(mockWriteText).toHaveBeenCalledWith("Review the migration plan", expect.any(Function));
  });

  test("Settings requests the app-level settings dialog", async () => {
    renderItem(makeEnvironment());

    await openActionsMenu();
    const menu = await findActionsMenu();

    await selectActionsMenuItem(menu, "Settings");
    expect(useAppDialogStore.getState().request).toMatchObject({
      kind: "environment-settings",
      environmentId: "env-1",
    });
  });

  test("Delete asks for confirmation instead of deleting immediately", async () => {
    const onDelete = mock(() => {});
    const { container } = renderItem(makeEnvironment({ name: "delete-me" }), { onDelete });

    await openActionsMenu();
    const menu = await findActionsMenu();

    await selectActionsMenuItem(menu, "Delete");
    await waitFor(() => {
      expect(container.textContent).toContain("Delete environment");
    });
    expect(onDelete).not.toHaveBeenCalled();

    const confirm = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Delete",
    );
    fireEvent.click(confirm!);
    expect(onDelete).toHaveBeenCalledWith("env-1");
  });

  test("Fork local and Fork container call onFork with the selected type", async () => {
    const onFork = mock((_environmentId: string, _environmentType: EnvironmentType) => {});
    renderItem(makeEnvironment(), { onFork });

    await openActionsMenu();
    const menu = await findActionsMenu();
    await selectActionsMenuItem(menu, "Fork local");
    expect(onFork).toHaveBeenCalledWith("env-1", "local");

    await openActionsMenu();
    const nextMenu = await findActionsMenu();
    await selectActionsMenuItem(nextMenu, "Fork container");
    expect(onFork).toHaveBeenCalledWith("env-1", "containerized");
  });

  test("disables Fork container when Docker is unavailable", async () => {
    const onFork = mock((_environmentId: string, _environmentType: EnvironmentType) => {});
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={false}>
        {itemElement(makeEnvironment(), { onFork })}
      </DockerAvailabilityProvider>,
    );

    await openActionsMenu();
    const menu = await findActionsMenu();
    const item = findActionsMenuItem(menu, "Fork container");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(onFork).not.toHaveBeenCalled();
  });

  test("disables Fork local when the project has no checkout", async () => {
    const onFork = mock((_environmentId: string, _environmentType: EnvironmentType) => {});
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project One",
          gitUrl: "https://example.test/project-one.git",
          localPath: null,
          addedAt: "2026-08-11T00:00:00.000Z",
          order: 0,
        },
      ],
    });
    renderItem(makeEnvironment(), { onFork });

    await openActionsMenu();
    const menu = await findActionsMenu();
    const item = findActionsMenuItem(menu, "Fork local");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(onFork).not.toHaveBeenCalled();
  });
});

describe("EnvironmentItem on a desktop viewport", () => {
  useViewport("desktop");

  test("does not render the mobile actions trigger", () => {
    renderItem(makeEnvironment());

    expect(queryActionsTrigger()).toBeNull();
  });

  test("leaves the row as the only element matching its name", () => {
    renderItem(makeEnvironment({ name: "test-env" }));

    expect(screen.getAllByRole("button", { name: /test-env/ })).toHaveLength(1);
  });

  test("still exposes every action through the context menu", () => {
    const { container } = renderItem(
      makeEnvironment({ status: "running", entryPort: 3000, hostEntryPort: 49152 }),
    );

    expect(contextMenuLabels(container)).toEqual([
      "Settings",
      "Copy environment ID",
      "Copy address",
      "Fork local",
      "Fork container",
      "Stop",
      "Restart backend…",
      "Delete",
    ]);
  });
});

describe("EnvironmentItem multi-select", () => {
  test("renders a selection checkbox only in multi-select mode", () => {
    const { container: plain } = renderItem(makeEnvironment());
    expect(plain.querySelector('input[type="checkbox"]') === null).toBe(true);

    cleanup();

    const { container: multi } = renderItem(makeEnvironment(), { isMultiSelectMode: true });
    expect(multi.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  test("the checkbox sits outside the row's selectable region", () => {
    const { container } = renderItem(makeEnvironment(), { isMultiSelectMode: true });

    const checkbox = container.querySelector('input[type="checkbox"]');
    expect(getRowButton(container).contains(checkbox)).toBe(false);
  });

  test("toggling the checkbox forwards a meta-click selection intent", () => {
    const onSelect = mock(() => {});
    const { container } = renderItem(makeEnvironment(), { isMultiSelectMode: true, onSelect });

    fireEvent.click(container.querySelector('input[type="checkbox"]')!);
    expect(onSelect).toHaveBeenCalledWith("env-1", { metaKey: true });
  });

  test("reflects the checked state without hiding the environment icon slot", () => {
    const { container } = renderItem(makeEnvironment(), {
      isMultiSelectMode: true,
      isChecked: true,
    });

    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(
      true,
    );
    // The checkbox replaces the status marker rather than sitting beside it.
    expect(
      getRowButton(container).querySelector('[data-testid="environment-status-marker"]') === null,
    ).toBe(true);
  });

  test("a deleting environment shows the delete spinner instead of the checkbox", () => {
    appCommandStore(environmentStore).getState().setDeleting("env-1", true);

    const { container } = renderItem(makeEnvironment(), { isMultiSelectMode: true });

    expect(container.querySelector('input[type="checkbox"]') === null).toBe(true);
    const icon = container.querySelector('div[role="button"] svg');
    expect(icon?.getAttribute("class")).toContain("text-destructive");
    expect(icon?.getAttribute("class")).toContain("animate-spin");
  });
});

describe("EnvironmentItem transitioning state", () => {
  test("shows the amber spinner while the container is creating", () => {
    const { container } = renderItem(makeEnvironment({ status: "creating" }));

    const icon = container.querySelector('div[role="button"] svg');
    expect(icon?.getAttribute("class")).toContain("text-amber-500");
    expect(icon?.getAttribute("class")).toContain("animate-spin");
  });

  test("never shows the transitioning spinner for a local environment", () => {
    const { container } = renderItem(
      makeEnvironment({ environmentType: "local", containerId: null, status: "creating" }),
    );

    expect(getRowMarker(container).getAttribute("data-shape")).toBe("circle");
    expect(getRowButton(container).querySelector("svg.animate-spin") === null).toBe(true);
  });

  test("clears the spinner once its environment settles", () => {
    // A settings change that starts a transition reaches the row through the
    // environment store, as a new status.
    const { container, rerender } = renderItem(makeEnvironment({ status: "creating" }));
    expect(container.querySelector('div[role="button"] svg')?.getAttribute("class")).toContain(
      "animate-spin",
    );

    rerender(itemElement(makeEnvironment({ status: "running" })));

    expect(getRowMarker(container).getAttribute("data-shape")).toBe("square");
    expect(getRowMarker(container).getAttribute("data-state")).toBe("idle");
    expect(getRowRing(container).classList).toContain("opacity-0");
    expect(getRowButton(container).querySelector("svg.animate-spin") === null).toBe(true);
  });
});

describe("EnvironmentItem build pipeline naming", () => {
  test("strips the Build: prefix and marks build environments with a pipe icon", () => {
    appCommandStore(buildPipelineStore).setState({ buildEnvironmentIds: new Set(["env-1"]) });

    const { container } = renderItem(makeEnvironment({ name: "Build: checkout-flow" }));

    const name = getRowButton(container).querySelector("span span span");
    expect(name?.textContent).toBe("checkout-flow");
    expect(name?.getAttribute("class")).not.toContain("text-yellow-400");
    expect(getRowButton(container).querySelector("svg.lucide-pipe") === null).toBe(false);
  });

  test("leaves the name untouched for a non-build environment", () => {
    const { container } = renderItem(makeEnvironment({ name: "Build: checkout-flow" }));

    expect(container.textContent).toContain("Build: checkout-flow");
    expect(getRowButton(container).querySelector("svg.lucide-pipe") === null).toBe(true);
  });
});

// The live agent-testing specs read the sidebar through this probe; a markup
// change that blinds it must fail here, not in an opt-in live run.
describe("live-spec sidebar probe", () => {
  const readRow = (name: string) => sidebarActivityFromMarkerState(environmentMarkerState(name));

  test("reads each row's marker state, not its colours", () => {
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-working",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        },
        {
          id: "env-waiting",
          agentActivityState: "waiting",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        },
      ]);
    renderInAppCommandScope(
      <>
        {itemElement(makeEnvironment({ id: "env-working", name: "probe-working" }))}
        {itemElement(makeEnvironment({ id: "env-waiting", name: "probe-waiting" }))}
        {itemElement(
          makeEnvironment({
            id: "env-idle",
            name: "probe-idle",
            environmentType: "local",
            containerId: null,
          }),
        )}
        {itemElement(
          makeEnvironment({ id: "env-stopped", name: "probe-stopped", status: "stopped" }),
        )}
      </>,
    );

    expect(readRow("probe-working")).toBe("working");
    expect(readRow("probe-waiting")).toBe("waiting");
    expect(readRow("probe-idle")).toBe("idle");
    expect(readRow("probe-stopped")).toBe("stopped");
    expect(readRow("probe-absent")).toBe("unknown");
  });

  test("a row showing a spinner reads unknown instead of a neighbour's state, and other labels are skipped", () => {
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-working",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-07-27T12:00:00.000Z",
        },
      ]);
    renderInAppCommandScope(
      <>
        <span id="pane-title">probe-working</span>
        {itemElement(makeEnvironment({ id: "env-working", name: "probe-working" }))}
        {itemElement(
          makeEnvironment({ id: "env-stopping", name: "probe-stopping", status: "stopping" }),
        )}
      </>,
    );

    // A same-named label outside any row is passed over, not read as unknown.
    expect(readRow("probe-working")).toBe("working");
    expect(environmentMarkerState("probe-stopping")).toBeNull();
  });
});

describe("EnvironmentItem Merge PR", () => {
  const openPr = {
    prUrl: "https://github.com/org/repo/pull/7",
    prState: "open" as const,
    hasMergeConflicts: false,
  };

  beforeEach(() => {
    useMergePrRequestStore.setState({ request: null });
  });

  test("offers Merge PR first while the action bar would show its Merge PR button", () => {
    const { container } = renderItem(makeEnvironment(openPr));

    expect(contextMenuLabels(container)[0]).toBe("Merge PR");
    expect(findMenuItem(container, "Merge PR")!.getAttribute("aria-disabled")).toBeNull();
  });

  test("opens the environment and asks the action bar for its merge dialog", () => {
    const onSelect = mock(
      (_environmentId: string, _modifiers?: { shiftKey?: boolean; metaKey?: boolean }) => {},
    );
    const { container } = renderItem(makeEnvironment({ ...openPr, id: "env-merge" }), {
      onSelect,
      isMultiSelectMode: true,
    });

    fireEvent.click(findMenuItem(container, "Merge PR")!);

    // A plain selection, as a click on the row, so multi-select is left.
    expect(onSelect).toHaveBeenCalledWith("env-merge");
    expect(useMergePrRequestStore.getState().request?.environmentId).toBe("env-merge");
  });

  test("is disabled, as the button is, while the container is not running", () => {
    const onSelect = mock(() => {});
    const { container } = renderItem(makeEnvironment({ ...openPr, status: "stopped" }), {
      onSelect,
    });

    const item = findMenuItem(container, "Merge PR")!;
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(onSelect).not.toHaveBeenCalled();
    expect(useMergePrRequestStore.getState().request).toBeNull();
  });

  test("is absent when the action bar shows no Merge PR button", () => {
    for (const overrides of [
      {},
      { ...openPr, prState: "merged" as const },
      { ...openPr, prState: "closed" as const },
      { ...openPr, hasMergeConflicts: true },
      { ...openPr, hasMergeConflicts: null },
    ]) {
      const { container, unmount } = renderItem(makeEnvironment(overrides));
      expect(contextMenuLabels(container)).not.toContain("Merge PR");
      unmount();
    }
  });
});

describe("EnvironmentItem create notice (ui-performance 2006, FB-6)", () => {
  afterEach(() => resetEnvironmentCreateStoreForTests());

  test("shows a create warning on the row until it is dismissed", () => {
    act(() =>
      setEnvironmentCreateNotice("env-notice", {
        title: "No GitHub CLI credentials found",
        description: "Private repositories will not clone.",
      }),
    );
    const onSelect = mock(() => {});
    renderItem(makeEnvironment({ id: "env-notice" }), { onSelect });

    const notice = screen.getByTestId("environment-create-notice");
    expect(notice.textContent).toBe("No GitHub CLI credentials found");
    expect(notice.getAttribute("title")).toBe("Private repositories will not clone.");

    // Dismissing is its own control: it does not select the row.
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss: No GitHub CLI credentials found" }),
    );
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByTestId("environment-create-notice") === null).toBe(true);
    expect(useEnvironmentCreateStore.getState().notices.size).toBe(0);
  });

  test("shows nothing for a row with no notice", () => {
    renderItem(makeEnvironment({ id: "env-quiet" }));
    expect(screen.queryByTestId("environment-create-notice") === null).toBe(true);
    expect(screen.queryByRole("button", { name: /^Dismiss/ }) === null).toBe(true);
  });
});
