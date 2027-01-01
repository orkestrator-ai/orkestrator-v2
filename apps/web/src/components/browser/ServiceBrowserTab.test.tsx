import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { mockToastError, mockToastWarning } from "../../../../../tests/mocks/sonner";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { BrowserPreviewState } from "@orkestrator/protocol/browser-preview";
import {
  FIXTURE_BACKEND_INSTANCE_ID,
  FIXTURE_ENVIRONMENT_ID,
  FIXTURE_SERVICE_ID,
  fixturePreviewCapabilities,
  fixturePreviewService,
  fixturePreviewSnapshot,
} from "@orkestrator/protocol/testing/preview-contract-fixtures";
import {
  formatPreviewIntentUri,
  formatPreviewServiceUri,
  parsePreviewTabTarget,
  previewError,
} from "@orkestrator/protocol/preview-services";

import { invoke as nativeInvoke } from "@/lib/native/backend";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import {
  ensurePreviewServiceSync,
  previewServiceStore,
  resetPreviewServiceSyncForTests,
} from "@/stores/previewServiceStore";
import { resetWebAnnotationSyncForTests } from "@/lib/web-annotations/sync";
import { FakeWebAnnotationBackend } from "@/test/web-annotation-fakes";
import type { BrowserTabData } from "@/types/paneLayout";
import { BrowserTab } from "./BrowserTab";
import { createPersistedPaneLayoutInput } from "@/lib/pane-layout-persistence";
import { reconcilePersistedLayout } from "@/lib/pane-layout-restore";
import { appCommandStore } from "@/test/app-command-store";

const invokeMock = nativeInvoke as unknown as ReturnType<typeof mock>;
const originalGateway = window.orkestratorGateway;
const originalOrkestrator = window.orkestrator;
const originalDesktopIdentity = window.orkestratorDesktopIdentity;
const originalRaf = window.requestAnimationFrame;
const originalCancelRaf = window.cancelAnimationFrame;
const API_SERVICE_ID = "svc_fixture_api_0002";

function tabData(store = appCommandStore(paneLayoutStore)): BrowserTabData {
  const layout = store.getState().environments.get(FIXTURE_ENVIRONMENT_ID)!;
  return (layout.root as { tabs: Array<{ browserData?: BrowserTabData }> }).tabs[0]!.browserData!;
}

function tabUrl(store = appCommandStore(paneLayoutStore)): string {
  return tabData(store).url;
}

function seedTab(url: string, store = appCommandStore(paneLayoutStore)) {
  store.setState({
    activeEnvironmentId: FIXTURE_ENVIRONMENT_ID,
    hydration: new Map([[FIXTURE_ENVIRONMENT_ID, "done"]]),
    environments: new Map([
      [
        FIXTURE_ENVIRONMENT_ID,
        {
          root: {
            kind: "leaf",
            id: "pane-1",
            tabs: [{ id: "browser-1", type: "browser", browserData: { url } }],
            activeTabId: "browser-1",
          },
          activePaneId: "pane-1",
          containerId: "container-1",
        },
      ],
    ]),
  });
}

function TabHarness({ isActive }: { isActive: boolean }) {
  const browserData = usePaneLayoutStore((state) => {
    const layout = state.environments.get(FIXTURE_ENVIRONMENT_ID);
    return (layout?.root as { tabs: Array<{ browserData?: BrowserTabData }> } | undefined)?.tabs[0]
      ?.browserData;
  });
  return (
    <BrowserTab
      tabId="browser-1"
      environmentId={FIXTURE_ENVIRONMENT_ID}
      data={browserData ?? { url: "" }}
      isActive={isActive}
    />
  );
}

function renderTab(isActive = true) {
  return renderInAppCommandScope(<TabHarness isActive={isActive} />);
}

interface Backend {
  capabilities: ReturnType<typeof fixturePreviewCapabilities> | null;
  services: ReturnType<typeof fixturePreviewService>[];
  resolution?: unknown;
  snapshot?: () => Promise<ReturnType<typeof fixturePreviewSnapshot>>;
  /** Awaited before `register_preview_service` answers, to hold a registration open. */
  beforeRegister?: () => Promise<void>;
}

function installBackend(backend: Backend, native = true) {
  let stateListener: ((state: BrowserPreviewState) => void) | undefined;
  let focusAddressListener: ((tabId: string) => void) | undefined;
  invokeMock.mockClear();
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    switch (command) {
      case "get_preview_capabilities":
        if (!backend.capabilities)
          throw new Error("Unknown backend command: get_preview_capabilities");
        return backend.capabilities;
      case "get_preview_services":
        return backend.snapshot ? backend.snapshot() : fixturePreviewSnapshot(backend.services);
      case "resolve_preview_target":
        return backend.resolution;
      case "probe_preview_service":
        return backend.services[0];
      case "get_environment_work":
        return { namespace: "n", installationId: "owner", operation: null };
      case "run_environment_lifecycle":
        return [
          {
            environmentId: FIXTURE_ENVIRONMENT_ID,
            operation: { state: "running", actions: ["refresh"] },
          },
        ];
      case "register_preview_service":
        await backend.beforeRegister?.();
        return {
          kind: "definition",
          replayed: false,
          definition: fixturePreviewService({
            definition: {
              serviceId: "svc_registered_0003",
              applicationPort: (args.service as { applicationPort: number }).applicationPort,
            },
          }).definition,
        };
      default:
        return undefined;
    }
  });
  const browserPreview = {
    attach: mock(
      async (input: {
        tabId: string;
        navigationBasis?: number;
        service?: {
          backendInstanceId?: string;
          environmentId?: string;
          serviceId: string;
          path: string;
        };
      }): Promise<BrowserPreviewState> => ({
        tabId: input.tabId,
        url: `http://127.0.0.1:41000${input.service?.path ?? "/"}`,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
        ...(input.service
          ? {
              service: {
                serviceId: input.service.serviceId,
                path: input.service.path,
                displayUrl: `http://localhost:3000${input.service.path}`,
              },
              transport: { mode: "desktop-tunnel" as const, state: "ready" as const },
            }
          : {}),
      }),
    ),
    setVisible: mock(async () => null),
    setBounds: mock(async () => null),
    reload: mock(async () => null),
    resetServiceSiteData: mock(async () => undefined),
    startSessionImport: mock(async (tabId: string): Promise<BrowserPreviewState> => ({
      tabId,
      url: "http://127.0.0.1:41000/",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
      sessionImport: { state: "waiting" },
    })),
    dismissSessionNotice: mock(async (tabId: string): Promise<BrowserPreviewState> => ({
      tabId,
      url: "http://127.0.0.1:41000/",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
      sessionImport: { state: "idle" },
    })),
    openServiceSignIn: mock(async (tabId: string): Promise<BrowserPreviewState> => ({
      tabId,
      url: "http://127.0.0.1:41000/",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
    })),
  };
  window.orkestrator = {
    invoke: invokeMock,
    listen: (event: string, callback: (payload: unknown) => void) => {
      if (event === "browser-preview-state")
        stateListener = callback as (state: BrowserPreviewState) => void;
      if (event === "browser-preview-focus-address") {
        focusAddressListener = callback as (tabId: string) => void;
        return () => {
          if (focusAddressListener === callback) focusAddressListener = undefined;
        };
      }
      return () => undefined;
    },
    ...(native ? { browserPreview } : {}),
  } as never;
  return {
    browserPreview,
    emitState: (state: BrowserPreviewState) => act(() => stateListener?.(state)),
    /** Main's Cmd/Ctrl+L from inside a native preview view. */
    focusAddress: (tabId: string) => act(() => focusAddressListener?.(tabId)),
  };
}

/**
 * The narrow-pane toolbar contract, asserted by class because happy-dom cannot
 * measure (keep in step with `BrowserTab.test.tsx`). One row only from `@2xl`
 * (672 px). Below it, so at the 519 px pane of an 800×600 window, the buttons
 * share the first row and the address form takes a full-width second row. On
 * one row the address keeps at least min(10rem, 60%).
 */
function expectBrowserToolbarLayout(toolbar: HTMLElement) {
  const classes = (element: Element | null | undefined) => element?.className.split(/\s+/) ?? [];
  const input = toolbar.querySelector('input[aria-label="Browser address"]');
  const form = input?.closest("form");
  const actions = form?.nextElementSibling;
  expect(classes(toolbar)).toEqual(
    expect.arrayContaining(["flex-wrap", "@2xl/browser:flex-nowrap"]),
  );
  expect(toolbar.className).not.toMatch(/@(md|lg|xl)\/browser:flex-nowrap/);
  expect(form?.parentElement).toBe(toolbar);
  expect(classes(form)).toEqual(
    expect.arrayContaining([
      "order-last",
      "w-full",
      "basis-full",
      "@2xl/browser:order-none",
      "@2xl/browser:basis-0",
      "@2xl/browser:flex-1",
    ]),
  );
  expect(classes(input)).toEqual(expect.arrayContaining(["min-w-[min(10rem,60%)]", "flex-1"]));
  expect(classes(input)).not.toContain("min-w-0");
  // Everything after the form is one right-aligned group on the button row.
  expect((actions?.nextElementSibling ?? null) === null).toBe(true);
  expect(classes(actions)).toEqual(expect.arrayContaining(["ml-auto", "shrink-0"]));
  expect(actions?.querySelector('button[aria-label^="Annotations"]') != null).toBe(true);
}

const serviceUri = (path = "/", serviceId = FIXTURE_SERVICE_ID) =>
  formatPreviewServiceUri({
    backendInstanceId: FIXTURE_BACKEND_INSTANCE_ID,
    environmentId: FIXTURE_ENVIRONMENT_ID,
    serviceId,
    path,
  });

/**
 * Runs everything the tab has scheduled for the native view. In this suite an
 * animation frame is a microtask (see `beforeAll`), the deferred hide
 * (`useDeferredPreviewHide`) is a microtask and the preview mocks settle at
 * once, so none of that work waits on a timer: one macrotask turn drains it
 * all. A check that something did not happen is then final, not a race.
 */
const flushScheduledViewWork = () =>
  act(() => new Promise<void>((resolve) => setImmediate(resolve)));

describe("service browser tabs", () => {
  beforeAll(() => {
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      queueMicrotask(() => callback(performance.now()));
      return 1;
    };
    window.cancelAnimationFrame = () => undefined;
  });
  afterAll(() => {
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });
  beforeEach(() => {
    resetPreviewServiceSyncForTests();
    resetWebAnnotationSyncForTests();
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: FIXTURE_ENVIRONMENT_ID,
          projectId: "p",
          name: "env",
          order: 0,
          environmentType: "containerized",
          containerId: "container-1",
          status: "running",
        } as never,
      ],
    });
  });
  afterEach(() => {
    cleanup();
    cleanupNodeScopes();
    window.orkestratorDesktopIdentity = originalDesktopIdentity;
    window.orkestratorGateway = originalGateway;
    window.orkestrator = originalOrkestrator;
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("Show any process confirms with the current revision then probes and refreshes", async () => {
    const waiting = fixturePreviewService({
      definition: {
        targetKind: "worktree",
        provenance: "entry-port",
        userOverride: false,
        definitionRevision: 7,
      },
    });
    waiting.endpoint = {
      ...waiting.endpoint,
      state: "unavailable",
      listener: "unattributed",
      failure: previewError("target-unverified", { retryable: true }),
    };
    installBackend({ capabilities: fixturePreviewCapabilities(), services: [waiting] });
    seedTab(serviceUri("/"));
    renderTab();
    const button = await screen.findByRole("button", { name: "Show any process" });
    invokeMock.mockClear();
    fireEvent.click(button);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "update_preview_service",
        expect.objectContaining({ serviceId: FIXTURE_SERVICE_ID, expectedRevision: 7, patch: {} }),
      ),
    );
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("probe_preview_service", {
        serviceId: FIXTURE_SERVICE_ID,
      }),
    );
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "get_preview_services",
        expect.objectContaining({ environmentId: FIXTURE_ENVIRONMENT_ID }),
      ),
    );
    const commands = invokeMock.mock.calls.map((call) => call[0]);
    expect(commands.indexOf("update_preview_service")).toBeLessThan(
      commands.indexOf("probe_preview_service"),
    );
    expect(commands.indexOf("probe_preview_service")).toBeLessThan(
      commands.lastIndexOf("get_preview_services"),
    );
  });

  test("attaches the service reference through the desktop tunnel and persists in-page navigation", async () => {
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    const input = browserPreview.attach.mock.calls.at(-1)![0];
    expect(input.service).toEqual({
      backendInstanceId: FIXTURE_BACKEND_INSTANCE_ID,
      environmentId: FIXTURE_ENVIRONMENT_ID,
      serviceId: FIXTURE_SERVICE_ID,
      path: "/start",
    });
    expect((screen.getByLabelText("Browser address") as HTMLInputElement).value).toBe(
      "http://localhost:3000/start",
    );

    emitState({
      tabId: "browser-1",
      url: "http://127.0.0.1:41000/next?x=1",
      loading: false,
      canGoBack: true,
      canGoForward: false,
      error: null,
      service: {
        serviceId: FIXTURE_SERVICE_ID,
        path: "/next?x=1",
        displayUrl: "http://localhost:3000/next?x=1",
      },
    });
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/next?x=1")));
    // The runtime transport URL never reaches the persisted tab.
    expect(tabUrl()).not.toContain("127.0.0.1");
  });

  test("attaches each path with the view navigation it was chosen against", async () => {
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    // Nothing reported yet: older-main behaviour, no basis.
    expect(browserPreview.attach.mock.calls.at(-1)![0]).not.toHaveProperty("navigationBasis");

    // The page navigated itself: its path is followed with that navigation's basis.
    emitState({
      tabId: "browser-1",
      url: "http://127.0.0.1:41000/next",
      loading: false,
      canGoBack: true,
      canGoForward: false,
      error: null,
      service: {
        serviceId: FIXTURE_SERVICE_ID,
        path: "/next",
        displayUrl: "http://localhost:3000/next",
        navigation: 3,
      },
    });
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
        service: { path: "/next" },
        navigationBasis: 3,
      }),
    );

    // A path the user asks for is chosen against the latest navigation seen.
    const address = screen.getByLabelText("Browser address") as HTMLInputElement;
    fireEvent.change(address, { target: { value: "/typed" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
        service: { path: "/typed" },
        navigationBasis: 3,
      }),
    );
  });

  function savedLayout() {
    return createPersistedPaneLayoutInput(
      appCommandStore(paneLayoutStore).getState().environments.get(FIXTURE_ENVIRONMENT_ID)!,
    );
  }

  function applyLayout(input: ReturnType<typeof savedLayout>, revision: number) {
    // Exercise the save/restore boundary: request identity must survive it.
    const restored = reconcilePersistedLayout(
      { ...input, environmentId: FIXTURE_ENVIRONMENT_ID, revision, updatedAt: "2026-10-18" },
      { environmentId: FIXTURE_ENVIRONMENT_ID, containerId: "container-1", isLocal: false },
    )!;
    act(() =>
      appCommandStore(paneLayoutStore)
        .getState()
        .applyAuthoritativeLayout(FIXTURE_ENVIRONMENT_ID, restored),
    );
  }

  function viewState(path: string, navigation?: number): BrowserPreviewState {
    return {
      tabId: "browser-1",
      url: `http://127.0.0.1:41000${path}`,
      loading: false,
      canGoBack: true,
      canGoForward: false,
      error: null,
      service: {
        serviceId: FIXTURE_SERVICE_ID,
        path,
        displayUrl: `http://localhost:3000${path}`,
        ...(navigation === undefined ? {} : { navigation }),
      },
    };
  }

  describe("a typed path while the view still shows the page being left", () => {
    /** A view on /next (navigation 3) whose user has just typed /sign-in. */
    async function typeAgainstView() {
      const backend = installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab(serviceUri("/start"));
      renderTab();
      await waitFor(() => expect(backend.browserPreview.attach).toHaveBeenCalled());
      backend.emitState(viewState("/next", 3));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/next")));
      const address = screen.getByLabelText("Browser address") as HTMLInputElement;
      fireEvent.change(address, { target: { value: "/sign-in" } });
      fireEvent.submit(address.closest("form")!);
      await waitFor(() =>
        expect(backend.browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
          service: { path: "/sign-in" },
          navigationBasis: 3,
        }),
      );
      return { ...backend, address };
    }

    /** Long enough for a re-attach, which waits for an animation frame, to be sent. */
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

    function expectStillOnTypedPath({
      browserPreview,
      address,
    }: Awaited<ReturnType<typeof typeAgainstView>>) {
      expect(address.value).toBe("http://localhost:3000/sign-in");
      expect(tabUrl()).toBe(serviceUri("/sign-in"));
      // Re-attaching /next with the same basis is what cancelled the new load.
      expect(browserPreview.attach.mock.calls.at(-1)![0].service?.path).toBe("/sign-in");
    }

    test("main's state for the starting load does not undo it", async () => {
      const typed = await typeAgainstView();
      typed.emitState({ ...viewState("/next", 3), loading: true });
      await settle();
      expectStillOnTypedPath(typed);

      typed.emitState(viewState("/sign-in", 4));
      await settle();
      expectStillOnTypedPath(typed);

      // Once it has committed, the view's own navigations are followed again.
      typed.emitState(viewState("/after", 5));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/after")));
    });

    test("a failed load keeps the address so its error stays next to it", async () => {
      const typed = await typeAgainstView();
      typed.emitState({ ...viewState("/next", 3), error: "ERR_CONNECTION_REFUSED" });
      await settle();
      expectStillOnTypedPath(typed);
    });

    test("submitting the refused path again explicitly retries the native load", async () => {
      const typed = await typeAgainstView();
      typed.emitState({
        ...viewState("/next", 3),
        blockedNavigation: { host: "sso.example" },
        sessionImport: { state: "idle" },
      });
      const address = screen.getByLabelText("Browser address") as HTMLInputElement;
      expect(address.value).toBe("http://localhost:3000/sign-in");
      fireEvent.submit(address.closest("form")!);
      await waitFor(() => expect(typed.browserPreview.reload).toHaveBeenCalledWith("browser-1"));
    });

    test("a redirect commits as a navigation and is followed", async () => {
      const typed = await typeAgainstView();
      typed.emitState({ ...viewState("/next", 3), loading: true });
      typed.emitState(viewState("/redirected", 4));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/redirected")));
      await waitFor(() => expect(typed.address.value).toBe("http://localhost:3000/redirected"));
    });
  });

  describe("a sign-in that cannot run inside the preview", () => {
    async function renderWithState(state: Partial<BrowserPreviewState>) {
      const backend = installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab(serviceUri("/sign-in"));
      renderTab();
      await waitFor(() => expect(backend.browserPreview.attach).toHaveBeenCalled());
      backend.emitState({ ...viewState("/sign-in", 3), ...state });
      return backend;
    }
    const blocked = {
      sessionImport: { state: "idle" as const },
      blockedNavigation: { host: "accounts.google.com" },
    };

    test("says nothing until the page is refused, and nothing on a client that cannot offer it", async () => {
      await renderWithState({ sessionImport: { state: "idle" } });
      expect(screen.queryByRole("status") === null).toBe(true);
      cleanup();
      await renderWithState({ blockedNavigation: { host: "accounts.google.com" } });
      expect(screen.queryByRole("status") === null).toBe(true);
    });

    test("names the refused site and opens the page in the browser at its own port", async () => {
      const { browserPreview } = await renderWithState(blocked);
      expect(screen.getByRole("status").textContent).toContain(
        "accounts.google.com can't open inside a preview.",
      );
      fireEvent.click(screen.getByRole("button", { name: "Open in browser" }));
      await waitFor(() => expect(browserPreview.openServiceSignIn).toHaveBeenCalled());
      expect(browserPreview.openServiceSignIn.mock.calls[0]).toEqual([
        "browser-1",
        fixturePreviewService().endpoint.hostPort,
      ] as never);
    });

    test("copying needs a confirmation that says how far it reaches", async () => {
      const { browserPreview } = await renderWithState(blocked);
      fireEvent.click(screen.getByRole("button", { name: "Bring sign-in back" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("every cookie");
      expect(dialog.textContent).toContain("your other local apps");
      expect(browserPreview.startSessionImport).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Copy sign-in" }));
      await waitFor(() =>
        expect(browserPreview.startSessionImport).toHaveBeenCalledWith("browser-1"),
      );
    });

    test("cancelling the confirmation copies nothing", async () => {
      const { browserPreview } = await renderWithState(blocked);
      fireEvent.click(screen.getByRole("button", { name: "Bring sign-in back" }));
      await screen.findByRole("alertdialog");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
      expect(browserPreview.startSessionImport).not.toHaveBeenCalled();
    });

    test("a waiting import can be cancelled", async () => {
      const { browserPreview } = await renderWithState({ sessionImport: { state: "waiting" } });
      expect(screen.getByRole("status").textContent).toContain("Waiting for your browser.");
      expect(screen.queryByRole("button", { name: "Bring sign-in back" }) === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(browserPreview.dismissSessionNotice).toHaveBeenCalledWith("browser-1"),
      );
      await waitFor(() => expect(screen.queryByRole("status") === null).toBe(true));
    });

    test.each([
      ["empty", "has no sign-in for localhost"],
      ["expired", "one-time page expired"],
      ["failed", "Could not copy your sign-in"],
    ] as const)("%s offers another try", async (state, text) => {
      await renderWithState({ sessionImport: { state } });
      expect(screen.getByRole("status").textContent).toContain(text);
      screen.getByRole("button", { name: "Bring sign-in back" });
    });

    test("a failed browser launch keeps its failure notice after a refused navigation", async () => {
      await renderWithState({ ...blocked, sessionImport: { state: "failed" } });
      expect(screen.getByRole("status").textContent).toContain("Could not copy your sign-in");
      screen.getByRole("button", { name: "Bring sign-in back" });
    });

    test("a copied sign-in reports its count, and what could not be used", async () => {
      await renderWithState({ sessionImport: { state: "imported", cookies: 2, skipped: 1 } });
      expect(screen.getByRole("status").textContent).toContain("Copied 2 cookies; 1 could not");
      expect(screen.queryByRole("button", { name: "Bring sign-in back" }) === null).toBe(true);
    });

    test("a refusal after copying replaces success with the host and retry actions", async () => {
      await renderWithState({
        ...blocked,
        sessionImport: { state: "imported", cookies: 1, skipped: 0 },
      });
      expect(screen.getByRole("status").textContent).toContain("accounts.google.com can't open");
      expect(screen.getByRole("status").textContent).not.toContain("Sign-in copied");
      screen.getByRole("button", { name: "Bring sign-in back" });
      screen.getByRole("button", { name: "Open in browser" });
    });

    test("a service the browser cannot reach cannot start the sign-in there", async () => {
      const backend = installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [
          {
            ...fixturePreviewService(),
            endpoint: { ...fixturePreviewService().endpoint, hostPort: null },
          },
        ],
      });
      seedTab(serviceUri("/sign-in"));
      renderTab();
      await waitFor(() => expect(backend.browserPreview.attach).toHaveBeenCalled());
      backend.emitState({ ...viewState("/sign-in", 3), ...blocked });
      expect(screen.queryByRole("button", { name: "Open in browser" }) === null).toBe(true);
      screen.getByRole("button", { name: "Bring sign-in back" });
    });
  });

  test("a newer cross-client request for an earlier path wins while its old acknowledgement stays stale", async () => {
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    let currentPath = "/a";
    let navigation = 3;
    browserPreview.attach.mockImplementation(async (input) => {
      if ((input.navigationBasis ?? 0) >= navigation) currentPath = input.service!.path;
      return viewState(currentPath, navigation);
    });
    emitState(viewState("/a", 3));
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/a")));
    const oldAcknowledgement = savedLayout();
    currentPath = "/b";
    navigation = 4;
    emitState(viewState("/b", 4));
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/b")));

    applyLayout(oldAcknowledgement, 1);
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
        service: { path: "/b" },
        navigationBasis: 4,
      }),
    );
    expect(
      browserPreview.attach.mock.calls.some(
        ([input]) => input.service?.path === "/a" && input.navigationBasis === 3,
      ),
    ).toBe(true);
    expect(currentPath).toBe("/b");
    expect(tabUrl()).toBe(serviceUri("/b"));

    const remote = savedLayout();
    if (remote.root.kind !== "leaf") throw new Error("Expected a leaf");
    remote.root.tabs[0]!.browserData = {
      url: serviceUri("/a"),
      navigationRequestId: "another-client-request",
    };
    applyLayout(remote, 2);
    await waitFor(() => expect(currentPath).toBe("/a"));
    expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
      service: { path: "/a" },
      navigationBasis: 4,
    });
    expect(tabUrl()).toBe(serviceUri("/a"));
    currentPath = "/c";
    navigation = 5;
    emitState(viewState("/c", 5));
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/c")));
    applyLayout(oldAcknowledgement, 3);
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/c")));
    expect(currentPath).toBe("/c");
  });

  test("an evicted local write remains stale after more than 32 persisted navigations", async () => {
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    emitState(viewState("/first", 1));
    const oldest = savedLayout();
    for (let navigation = 2; navigation <= 34; navigation++) {
      emitState(viewState(`/page-${navigation}`, navigation));
    }
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/page-34")));
    applyLayout(oldest, 1);
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
        service: { path: "/first" },
        navigationBasis: 0,
      }),
    );
  });

  test("a local write made before any navigation event falls back to basis zero on acknowledgement", async () => {
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    const address = screen.getByLabelText("Browser address");
    fireEvent.change(address, { target: { value: "/early" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/early")));
    const early = savedLayout();
    emitState(viewState("/later", 5));
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/later")));
    applyLayout(early, 1);
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0]).toMatchObject({
        service: { path: "/early" },
        navigationBasis: 0,
      }),
    );
  });

  test("counts notes for the logical service route and opens a note's page only on request", async () => {
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    const annotations = new FakeWebAnnotationBackend(FIXTURE_ENVIRONMENT_ID);
    const page = {
      service: { kind: "service" as const, serviceId: FIXTURE_SERVICE_ID },
      route: "/start",
      displayUrl: "http://localhost:3000/start",
      title: "Start",
      requiresNavigation: false,
    };
    annotations.seed({ id: "annotation-here", title: "On this page", page });
    annotations.seed({
      id: "annotation-there",
      title: "Elsewhere",
      page: { ...page, route: "/billing", displayUrl: "http://localhost:3000/billing" },
    });
    const previewCommands = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) =>
      command.startsWith("web_annotation")
        ? annotations.handle(command, args)
        : previewCommands(command, args),
    );
    seedTab(serviceUri("/start"));
    renderTab();
    fireEvent.click(
      await screen.findByRole("button", { name: "Annotations, 1 open on this page" }),
    );
    fireEvent.change(await screen.findByRole("combobox", { name: "Pages" }), {
      target: { value: "all" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Open note: Elsewhere" }));
    fireEvent.click(await screen.findByRole("button", { name: "Show “Elsewhere” on the page" }));
    const open = await screen.findByRole("button", { name: "Open that page" });
    // Opening a thread never navigated the preview.
    expect(tabUrl()).toBe(serviceUri("/start"));
    fireEvent.click(open);
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/billing")));
  });

  test("a late state from the previous service's view is not persisted for the new one", async () => {
    const api = fixturePreviewService({
      definition: { serviceId: API_SERVICE_ID, applicationPort: 8000, label: "api", entry: false },
    });
    const { browserPreview, emitState } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService(), api],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    act(() =>
      appCommandStore(paneLayoutStore)
        .getState()
        .updateTabBrowserUrl(
          "browser-1",
          serviceUri("/", API_SERVICE_ID),
          FIXTURE_ENVIRONMENT_ID,
          [],
          -1,
        ),
    );
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0].service?.serviceId).toBe(API_SERVICE_ID),
    );

    // Every URL the tab is persisted with from here on, transient ones included.
    const persisted: string[] = [];
    const stopRecording = appCommandStore(paneLayoutStore).subscribe(() =>
      persisted.push(tabUrl()),
    );
    try {
      emitState({
        tabId: "browser-1",
        url: "http://127.0.0.1:41000/stale",
        loading: false,
        canGoBack: true,
        canGoForward: false,
        error: null,
        service: {
          serviceId: FIXTURE_SERVICE_ID,
          path: "/stale",
          displayUrl: "http://localhost:3000/stale",
        },
      });
      expect(tabUrl()).toBe(serviceUri("/", API_SERVICE_ID));
      expect((screen.getByLabelText("Browser address") as HTMLInputElement).value).not.toContain(
        "/stale",
      );
      // States are handled in arrival order, so once the new service's next
      // state is persisted, everything the stale one could have caused has run.
      emitState({
        tabId: "browser-1",
        url: "http://127.0.0.1:41000/fresh",
        loading: false,
        canGoBack: true,
        canGoForward: false,
        error: null,
        service: {
          serviceId: API_SERVICE_ID,
          path: "/fresh",
          displayUrl: "http://localhost:8000/fresh",
        },
      });
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/fresh", API_SERVICE_ID)));
    } finally {
      stopRecording();
    }
    expect(persisted.filter((url) => url.includes("stale"))).toEqual([]);
  });

  test("hides the view at once while the next service's attach is still pending", async () => {
    const api = fixturePreviewService({
      definition: { serviceId: API_SERVICE_ID, applicationPort: 8000, label: "api", entry: false },
    });
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService(), api],
    });
    seedTab(serviceUri("/start"));
    const view = renderTab();
    await waitFor(() =>
      expect(browserPreview.attach).toHaveBeenLastCalledWith(
        expect.objectContaining({ visible: true }),
      ),
    );

    // The next service's tunnel never comes up.
    browserPreview.attach.mockImplementation(() => new Promise<BrowserPreviewState>(() => {}));
    browserPreview.setVisible.mockClear();
    act(() =>
      appCommandStore(paneLayoutStore)
        .getState()
        .updateTabBrowserUrl(
          "browser-1",
          serviceUri("/", API_SERVICE_ID),
          FIXTURE_ENVIRONMENT_ID,
          [],
          -1,
        ),
    );
    await waitFor(() =>
      expect(browserPreview.attach.mock.calls.at(-1)![0].service?.serviceId).toBe(API_SERVICE_ID),
    );
    // The previous service's page does not stay on screen for the new one.
    expect(browserPreview.setVisible).toHaveBeenCalledWith("browser-1", false);

    // Deactivating while that attach is pending hides now, not when it settles.
    browserPreview.setVisible.mockClear();
    view.rerender(<TabHarness isActive={false} />);
    expect(browserPreview.setVisible).toHaveBeenCalledWith("browser-1", false);
  });

  test("a service snapshot refresh never hides the view", async () => {
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/start"));
    renderTab();
    await waitFor(() =>
      expect(browserPreview.attach).toHaveBeenLastCalledWith(
        expect.objectContaining({ visible: true }),
      ),
    );
    browserPreview.setVisible.mockClear();
    browserPreview.attach.mockClear();
    for (let refresh = 0; refresh < 3; refresh += 1) {
      await act(async () => {
        await appCommandStore(previewServiceStore)
          .getState()
          .refreshEnvironment(FIXTURE_ENVIRONMENT_ID);
      });
    }
    await flushScheduledViewWork();
    expect(browserPreview.setVisible).not.toHaveBeenCalledWith("browser-1", false);
    expect(browserPreview.attach).not.toHaveBeenCalledWith(
      expect.objectContaining({ visible: false }),
    );
  });

  test("with the tunnel off the desktop explains it cannot preview and attaches nothing", async () => {
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities({
        surfaces: {
          ...fixturePreviewCapabilities().surfaces,
          desktopTunnel: { available: false, reason: "disabled", upstreamSchemes: ["http"] },
        },
      }),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri("/a"));
    renderTab();
    expect(await screen.findByText(/This client cannot preview services/)).toBeTruthy();
    expect(browserPreview.attach).not.toHaveBeenCalled();
    expect(screen.queryByText("Compatibility mode") === null).toBe(true);
  });

  test("a stopped environment explains itself and offers to start it", async () => {
    const service = fixturePreviewService();
    service.endpoint = {
      ...service.endpoint,
      state: "unavailable",
      hostPort: null,
      failure: previewError("environment-stopped"),
    };
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [service],
    });
    seedTab(serviceUri());
    const preview = (ready: boolean) => (
      <DockerAvailabilityProvider available={ready} ready={ready}>
        <TabHarness isActive />
      </DockerAvailabilityProvider>
    );
    mockToastWarning.mockClear();
    const view = renderInAppCommandScope(preview(false));
    const start = await screen.findByRole("button", { name: "Start environment" });
    expect(browserPreview.attach).not.toHaveBeenCalled();
    fireEvent.click(start);
    expect(mockToastWarning).toHaveBeenCalledWith(
      "Docker is still being checked",
      expect.anything(),
    );
    expect(invokeMock).not.toHaveBeenCalledWith("run_environment_lifecycle", expect.anything());

    view.rerender(preview(true));
    fireEvent.click(start);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "run_environment_lifecycle",
        expect.objectContaining({
          kind: "start",
          environmentIds: [FIXTURE_ENVIRONMENT_ID],
          background: true,
        }),
      ),
    );
  });

  test("wraps the address onto its own row in narrow panes; the picker shrinks before the address", async () => {
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri());
    const { container } = renderTab();
    const input = (await screen.findByLabelText("Browser address")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("http://localhost:3000/"));
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("@container/browser");
    expectBrowserToolbarLayout(root.firstElementChild as HTMLElement);
    const options = screen.getByRole("button", { name: "Preview options" });
    expect(options.parentElement).toBe(input.closest("form")!.nextElementSibling as HTMLElement);

    const picker = screen.getByRole("button", { name: /^Preview service / });
    expect(picker.nextElementSibling).toBe(input);
    const pickerClasses = picker.className.split(/\s+/);
    expect(pickerClasses).toEqual(
      expect.arrayContaining(["shrink", "min-w-[4.5rem]", "max-w-[14rem]"]),
    );
    expect(pickerClasses).not.toContain("shrink-0");
  });

  test("the address bar navigates by path within the service", async () => {
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri());
    renderTab();
    const input = (await screen.findByLabelText("Browser address")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("http://localhost:3000/"));
    fireEvent.change(input, { target: { value: "/settings?tab=2" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/settings?tab=2")));
  });

  test("Cmd/Ctrl+L from the app or from inside the native view focuses and selects the address", async () => {
    const { focusAddress } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri());
    renderTab();
    const input = (await screen.findByLabelText("Browser address")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("http://localhost:3000/"));
    const selected = () =>
      document.activeElement === input &&
      input.selectionStart === 0 &&
      input.selectionEnd === input.value.length;

    fireEvent.keyDown(window, { key: "l", metaKey: true });
    expect(selected()).toBe(true);
    input.blur();
    fireEvent.keyDown(window, { key: "L", ctrlKey: true, shiftKey: true });
    expect(document.activeElement).not.toBe(input);

    focusAddress("another-tab");
    expect(document.activeElement).not.toBe(input);
    focusAddress("browser-1");
    expect(selected()).toBe(true);
  });

  test("a registered remote preview can reopen in the browser with only a desktop tunnel", async () => {
    window.orkestratorGateway = { enabled: true, desktop: true, baseUrl: "https://remote.test" };
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    const open = mock(async () => undefined);
    Object.assign(browserPreview, { openServiceExternally: open });
    seedTab(serviceUri("/comparison.mp4"));
    renderTab();
    await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
    fireEvent.pointerDown(screen.getByRole("button", { name: "Preview options" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open externally" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          serviceId: FIXTURE_SERVICE_ID,
          path: "/comparison.mp4",
        }),
      ),
    );
  });

  test("closing the service dialog returns focus to the menu trigger it was opened from", async () => {
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri());
    renderTab();
    await screen.findByLabelText("Browser address");
    for (const [trigger, item, title] of [
      [/^Preview service /, /Register a service/, "Register preview service"],
      [/^Preview options$/, /Edit service/, "Edit preview service"],
    ] as const) {
      const button = await screen.findByRole("button", { name: trigger });
      button.focus();
      fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
      const dialog = await screen.findByRole("dialog", { name: title });
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
      await waitFor(() => expect(document.activeElement).toBe(button));
    }
  });

  test("web clients get the top-level preview instead of an embedded frame", async () => {
    installBackend(
      {
        capabilities: fixturePreviewCapabilities({
          surfaces: {
            ...fixturePreviewCapabilities().surfaces,
            browserTopLevel: { available: true, upstreamSchemes: ["http", "https"] },
          },
        }),
        services: [fixturePreviewService()],
      },
      false,
    );
    seedTab(serviceUri());
    renderTab();
    expect(await screen.findByRole("button", { name: /Open web/ })).toBeTruthy();
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });

  test("a container terminal intent binds to the matching service in its environment", async () => {
    const api = fixturePreviewService({
      definition: { serviceId: API_SERVICE_ID, applicationPort: 8000, label: "api", entry: false },
    });
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService(), api],
      resolution: { kind: "service", service: api, path: "/health" },
    });
    seedTab(
      formatPreviewIntentUri({
        environmentId: FIXTURE_ENVIRONMENT_ID,
        source: "container-terminal",
        url: "http://localhost:8000/health",
      }),
    );
    renderTab();
    await waitFor(() => expect(tabUrl()).toBe(serviceUri("/health", API_SERVICE_ID)));
    expect(invokeMock).toHaveBeenCalledWith("resolve_preview_target", {
      intent: {
        url: "http://localhost:8000/health",
        source: "container-terminal",
        environmentId: FIXTURE_ENVIRONMENT_ID,
      },
    });
  });

  test.each(["container-terminal", "agent-link"] as const)(
    "an unregistered container %s offers registration without a host fallback",
    async (source) => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
        resolution: {
          kind: "unregistered",
          path: "/",
          bindHint: true,
          suggestion: { targetKind: "container", applicationPort: 4000, scheme: "http" },
        },
      });
      seedTab(
        formatPreviewIntentUri({
          environmentId: FIXTURE_ENVIRONMENT_ID,
          source,
          url: "http://0.0.0.0:4000/",
        }),
      );
      renderTab();
      const register = await screen.findByRole("button", { name: "Register port 4000" });
      expect(
        screen.queryByRole("button", { name: "Open as a temporary backend host port" }) === null,
      ).toBe(true);
      expect(screen.getByText(/0\.0\.0\.0, which is its bind address/)).toBeTruthy();
      expect(screen.getByText(/inside this environment's container/)).toBeTruthy();
      fireEvent.click(register);
      fireEvent.click(await screen.findByRole("button", { name: "Register" }));
      await waitFor(() =>
        expect(parsePreviewTabTarget(tabUrl())).toMatchObject({
          kind: "service",
          ref: { serviceId: "svc_registered_0003" },
        }),
      );
    },
  );

  test("an unregistered host terminal port offers to open the original URL in the browser", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) => ({
        ...environment,
        environmentType: "local",
        containerId: null,
      })),
    }));
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [],
      resolution: {
        kind: "unregistered",
        path: "/health?check=1#status",
        bindHint: false,
        suggestion: { targetKind: "worktree", applicationPort: 4000, scheme: "http" },
      },
    });
    const url = "http://localhost:4000/health?check=1#status";
    const intentUri = formatPreviewIntentUri({
      environmentId: FIXTURE_ENVIRONMENT_ID,
      source: "worktree-terminal",
      url,
    });
    seedTab(intentUri);
    renderTab();

    const open = await screen.findByRole("button", { name: "Open in browser" });
    expect(tabUrl()).toBe(intentUri);
    expect(browserPreview.attach).not.toHaveBeenCalled();
    fireEvent.click(open);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("open_in_browser", { url }));
    expect(tabUrl()).toBe(intentUri);
    expect(invokeMock).toHaveBeenCalledWith("resolve_preview_target", {
      intent: { url, source: "worktree-terminal", environmentId: FIXTURE_ENVIRONMENT_ID },
    });
  });

  test.each(["success", "registration failure", "launch failure"])(
    "remote MP4 registration and external open (%s)",
    async (outcome) => {
      const path = "/comparison.mp4?part=2#t=4";
      const url = `http://127.0.0.1:48179${path}`;
      appCommandStore(environmentStore).setState((state) => ({
        environments: state.environments.map((environment) => ({
          ...environment,
          environmentType: "local",
          containerId: null,
        })),
      }));
      window.orkestratorGateway = { enabled: true, desktop: true, baseUrl: "https://remote.test" };
      const suggestion = { targetKind: "worktree", applicationPort: 48179, scheme: "http" };
      const { browserPreview } = installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [],
        resolution: { kind: "unregistered", path, bindHint: false, suggestion },
      });
      const open = mock(async () => {
        if (outcome === "launch failure") throw new Error("Launch failed");
      });
      Object.assign(browserPreview, { openServiceExternally: open });
      const intent = formatPreviewIntentUri({
        environmentId: FIXTURE_ENVIRONMENT_ID,
        source: "agent-link",
        url,
      });
      seedTab(intent);
      renderTab();
      const button = await screen.findByRole("button", { name: "Register and open in browser" });
      expect(invokeMock.mock.calls.some(([name]) => name === "register_preview_service")).toBe(
        false,
      );
      if (outcome === "registration failure")
        invokeMock.mockRejectedValueOnce(new Error("Registration failed"));
      fireEvent.click(button);
      expect(invokeMock).toHaveBeenCalledWith(
        "register_preview_service",
        expect.objectContaining({
          service: expect.objectContaining({
            ...suggestion,
            environmentId: FIXTURE_ENVIRONMENT_ID,
          }),
        }),
      );
      if (outcome === "registration failure") {
        await screen.findByText("Registration failed");
        expect(open).not.toHaveBeenCalled();
        expect(tabUrl()).toBe(intent);
      } else {
        await waitFor(() =>
          expect(open).toHaveBeenCalledWith({
            backendInstanceId: FIXTURE_BACKEND_INSTANCE_ID,
            environmentId: FIXTURE_ENVIRONMENT_ID,
            serviceId: "svc_registered_0003",
            path,
          }),
        );
        expect(parsePreviewTabTarget(tabUrl())).toMatchObject({
          kind: "service",
          ref: { serviceId: "svc_registered_0003", path },
        });
        if (outcome === "launch failure")
          await waitFor(() =>
            expect(mockToastError).toHaveBeenCalledWith("Could not open the preview", {
              description: "Launch failed",
            }),
          );
      }
      expect(invokeMock.mock.calls.some(([name]) => name === "open_in_browser")).toBe(false);
    },
  );

  /** A desktop window whose backend runs on another computer, for a local worktree environment. */
  function useRemoteDesktopWorktree() {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) => ({
        ...environment,
        environmentType: "local",
        containerId: null,
      })),
    }));
    window.orkestratorGateway = { enabled: true, desktop: true, baseUrl: "https://remote.test" };
  }

  test("a navigation while registration is pending keeps the newer target and still opens the browser", async () => {
    useRemoteDesktopWorktree();
    const path = "/comparison.mp4";
    const url = `http://127.0.0.1:48179${path}`;
    let finishRegistration!: () => void;
    const registration = new Promise<void>((resolve) => {
      finishRegistration = resolve;
    });
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [fixturePreviewService()],
      resolution: {
        kind: "unregistered",
        path,
        bindHint: false,
        suggestion: { targetKind: "worktree", applicationPort: 48179, scheme: "http" },
      },
      beforeRegister: () => registration,
    });
    const open = mock(async () => undefined);
    Object.assign(browserPreview, { openServiceExternally: open });
    const intent = formatPreviewIntentUri({
      environmentId: FIXTURE_ENVIRONMENT_ID,
      source: "agent-link",
      url,
    });
    seedTab(intent);
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Register and open in browser" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("register_preview_service", expect.anything()),
    );

    // Another client moves the same tab on while the registration is in flight.
    const newer = serviceUri("/elsewhere");
    act(() =>
      appCommandStore(paneLayoutStore)
        .getState()
        .updateTabBrowserUrl(
          "browser-1",
          newer,
          FIXTURE_ENVIRONMENT_ID,
          [intent, newer],
          1,
          "nav-newer",
        ),
    );
    await act(async () => finishRegistration());

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ serviceId: "svc_registered_0003", path }),
      ),
    );
    // The stale bind would have replaced the URL and cleared this history.
    const data = tabData();
    expect(data).toMatchObject({ url: newer, navigationRequestId: "nav-newer", historyIndex: 1 });
    expect(data.history).toHaveLength(2);
    expect(data.history?.[1]).toBe(newer);
  });

  test.each([
    {
      name: "the desktop tunnel is down",
      scheme: "http" as const,
      capabilities: fixturePreviewCapabilities({
        surfaces: {
          ...fixturePreviewCapabilities().surfaces,
          desktopTunnel: {
            available: false,
            reason: "The desktop tunnel is offline.",
            upstreamSchemes: ["http"],
          },
        },
      }),
      reason: "The desktop tunnel is offline.",
    },
    {
      name: "the tunnel forwards only HTTP and the port serves HTTPS",
      scheme: "https" as const,
      capabilities: fixturePreviewCapabilities(),
      reason: "The desktop preview tunnel cannot open HTTPS services.",
    },
    {
      name: "preview access is turned off",
      scheme: "http" as const,
      capabilities: fixturePreviewCapabilities({
        access: { available: false, reason: "Preview access is turned off." },
      }),
      reason: "Preview access is turned off.",
    },
  ])(
    "a remote worktree port says why it cannot open in the browser when $name",
    async ({ scheme, capabilities, reason }) => {
      useRemoteDesktopWorktree();
      const { browserPreview } = installBackend({
        capabilities,
        services: [],
        resolution: {
          kind: "unregistered",
          path: "/",
          bindHint: false,
          suggestion: { targetKind: "worktree", applicationPort: 48179, scheme },
        },
      });
      const open = mock(async () => undefined);
      Object.assign(browserPreview, { openServiceExternally: open });
      seedTab(
        formatPreviewIntentUri({
          environmentId: FIXTURE_ENVIRONMENT_ID,
          source: "agent-link",
          url: `${scheme}://127.0.0.1:48179/`,
        }),
      );
      renderTab();

      const button = (await screen.findByRole("button", {
        name: "Register and open in browser",
      })) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      const explanation = screen.getByText(
        `Cannot open this port in your browser from here: ${reason}`,
      );
      expect(button.getAttribute("aria-describedby")).toBe(explanation.id);
      // The gateway proxy is never offered to an external browser from a remote desktop.
      expect(screen.queryByRole("button", { name: "Open in browser" }) === null).toBe(true);
      fireEvent.click(button);
      expect(invokeMock).not.toHaveBeenCalledWith("register_preview_service", expect.anything());
      expect(open).not.toHaveBeenCalled();
    },
  );

  test("a desktop on the backend's own computer keeps the direct Open in browser and offers no registration", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) => ({
        ...environment,
        environmentType: "local",
        containerId: null,
      })),
    }));
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [],
      resolution: {
        kind: "unregistered",
        path: "/",
        bindHint: false,
        suggestion: { targetKind: "worktree", applicationPort: 4000, scheme: "http" },
      },
    });
    Object.assign(browserPreview, { openServiceExternally: mock(async () => undefined) });
    seedTab(
      formatPreviewIntentUri({
        environmentId: FIXTURE_ENVIRONMENT_ID,
        source: "worktree-terminal",
        url: "http://localhost:4000/",
      }),
    );
    renderTab();
    await screen.findByRole("button", { name: "Open in browser" });
    expect(screen.queryByRole("button", { name: "Register and open in browser" }) === null).toBe(
      true,
    );
    expect(screen.queryByText(/Cannot open this port in your browser/) === null).toBe(true);
  });

  test.each([
    { name: "a remote desktop with a tunnel", remote: true, enabled: true },
    {
      name: "a remote desktop with preview access off",
      remote: true,
      access: { available: false, reason: "Preview access is turned off." },
      enabled: false,
    },
    { name: "a remote desktop and an HTTPS service", remote: true, https: true, enabled: false },
    {
      name: "a desktop on the backend's computer without a private origin",
      remote: false,
      enabled: false,
    },
  ])(
    "Open externally on a registered service follows $name",
    async ({ remote, access, https, enabled }) => {
      if (remote)
        window.orkestratorGateway = {
          enabled: true,
          desktop: true,
          baseUrl: "https://remote.test",
        };
      const service = fixturePreviewService(https ? { definition: { scheme: "https" } } : {});
      const { browserPreview } = installBackend({
        capabilities: fixturePreviewCapabilities(access ? { access } : {}),
        services: [service],
      });
      Object.assign(browserPreview, { openServiceExternally: mock(async () => undefined) });
      seedTab(serviceUri("/"));
      renderTab();
      await waitFor(() => expect(browserPreview.attach).toHaveBeenCalled());
      fireEvent.pointerDown(screen.getByRole("button", { name: "Preview options" }), {
        button: 0,
        ctrlKey: false,
      });
      const item = await screen.findByRole("menuitem", { name: "Open externally" });
      expect(item.hasAttribute("data-disabled")).toBe(!enabled);
    },
  );

  test("a leaf's unregistered remote port registers and opens on that leaf", async () => {
    const leafId = "bk_leaf-remote" as BackendId;
    window.orkestratorDesktopIdentity = {
      connectionId: "connection-1",
      backendId: "bk_command-here",
      legacyOrigin: null,
      localInstallationId: "bk_command-here",
    };
    const path = "/comparison.mp4?part=2#t=4";
    const url = `http://127.0.0.1:48179${path}`;
    const suggestion = { targetKind: "worktree", applicationPort: 48179, scheme: "http" } as const;
    const { browserPreview } = installBackend({ capabilities: null, services: [] });
    const open = mock(async () => undefined);
    Object.assign(browserPreview, { openServiceExternally: open });
    const capabilities = fixturePreviewCapabilities();
    const client = new FakeNodeClient({
      nodeId: leafId,
      invoke: {
        get_preview_capabilities: capabilities,
        get_preview_services: fixturePreviewSnapshot([]),
        resolve_preview_target: { kind: "unregistered", path, bindHint: false, suggestion },
        register_preview_service: {
          kind: "definition",
          replayed: false,
          definition: fixturePreviewService({
            definition: { serviceId: "svc_registered_0003", applicationPort: 48179 },
          }).definition,
        },
      },
    });
    const windowScope = new WindowScope();
    const leaf = windowScope.open({ role: "leaf", client });
    leaf.store(environmentStore).setState({
      environments: [
        {
          id: FIXTURE_ENVIRONMENT_ID,
          projectId: "p",
          name: "env",
          order: 0,
          environmentType: "local",
          containerId: null,
          status: "running",
        } as never,
      ],
    });
    const intent = formatPreviewIntentUri({
      environmentId: FIXTURE_ENVIRONMENT_ID,
      source: "agent-link",
      url,
    });
    const layout = leaf.store(paneLayoutStore);
    seedTab(intent, layout);
    renderInNodeScope(<TabHarness isActive />, { client, windowScope });

    fireEvent.click(await screen.findByRole("button", { name: "Register and open in browser" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        {
          backendInstanceId: capabilities.backendInstanceId,
          environmentId: FIXTURE_ENVIRONMENT_ID,
          serviceId: "svc_registered_0003",
          path,
        },
        { nodeId: leafId },
      ),
    );
    expect(client.calls("register_preview_service")).toHaveLength(1);
    expect(client.calls("register_preview_service")[0]!.args).toMatchObject({
      service: { ...suggestion, environmentId: FIXTURE_ENVIRONMENT_ID },
    });
    // Nothing reached the command node's backend.
    expect(invokeMock).not.toHaveBeenCalledWith("register_preview_service", expect.anything());
    expect(parsePreviewTabTarget(tabUrl(layout))).toMatchObject({
      kind: "service",
      ref: { serviceId: "svc_registered_0003", path },
    });
  });

  test("a dev server on the next free port is offered as a move of its service, never moved on its own", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) => ({
        ...environment,
        environmentType: "local",
        containerId: null,
      })),
    }));
    const app = fixturePreviewService({
      definition: { label: "app", targetKind: "worktree", applicationPort: 3000 },
    });
    installBackend({
      capabilities: fixturePreviewCapabilities(),
      services: [app],
      resolution: {
        kind: "unregistered",
        path: "/",
        bindHint: false,
        suggestion: { targetKind: "worktree", applicationPort: 3001, scheme: "http" },
      },
    });
    seedTab(
      formatPreviewIntentUri({
        environmentId: FIXTURE_ENVIRONMENT_ID,
        source: "worktree-terminal",
        url: "http://localhost:3001/",
      }),
    );
    renderTab();

    const move = await screen.findByRole("button", { name: "Move app from port 3000 to 3001" });
    expect(invokeMock).not.toHaveBeenCalledWith("update_preview_service", expect.anything());
    fireEvent.click(move);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "update_preview_service",
        expect.objectContaining({
          serviceId: app.definition.serviceId,
          expectedRevision: app.definition.definitionRevision,
          patch: { applicationPort: 3001 },
        }),
      ),
    );
    await waitFor(() =>
      expect(parsePreviewTabTarget(tabUrl())).toMatchObject({
        kind: "service",
        ref: { serviceId: app.definition.serviceId },
      }),
    );
  });

  test("a tab saved against another backend asks for a new service", async () => {
    const { browserPreview } = installBackend({
      capabilities: fixturePreviewCapabilities({ backendInstanceId: "bk_other_backend_01" }),
      services: [fixturePreviewService()],
    });
    seedTab(serviceUri());
    renderTab();
    expect(await screen.findByText("Different backend")).toBeTruthy();
    expect(browserPreview.attach).not.toHaveBeenCalled();
  });

  describe("legacy URL tabs", () => {
    // The fixture service is container port 3000 published on host port 49152.
    const legacyUrl = "http://127.0.0.1:49152/app/next?tab=2";
    // With the tunnel off the tab keeps the manual offer rather than migrating.
    const offerCapabilities = () => {
      const capabilities = fixturePreviewCapabilities();
      return {
        ...capabilities,
        surfaces: {
          ...capabilities.surfaces,
          desktopTunnel: {
            available: false,
            reason: "Service preview transport is disabled in settings.",
            upstreamSchemes: ["http" as const],
          },
        },
      };
    };

    test("a desktop tab migrates to its one service without a click, keeping the path", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab(legacyUrl);
      renderTab();
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
    });

    test("a matching address another client sets after mount stays a URL tab with the offer", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab("http://localhost:4000/");
      renderTab();
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", legacyUrl, FIXTURE_ENVIRONMENT_ID),
      );
      expect(await screen.findByRole("button", { name: "Open as service" })).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);
    });

    test("a typed address resolves as an address-bar intent, never a raw host port", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab("");
      renderTab();
      const input = screen.getByLabelText("Browser address");
      fireEvent.change(input, { target: { value: "localhost:4000/x" } });
      fireEvent.submit(input.closest("form")!);
      await waitFor(() =>
        expect(parsePreviewTabTarget(tabUrl())).toEqual({
          kind: "intent",
          environmentId: FIXTURE_ENVIRONMENT_ID,
          source: "address-bar",
          url: "localhost:4000/x",
        }),
      );
    });

    test("a saved URL no service owns opens in the browser and attaches no view", async () => {
      const { browserPreview } = installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab("http://localhost:4000/docs");
      renderTab();
      fireEvent.click(await screen.findByRole("button", { name: "Open in browser" }));
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith("open_in_browser", {
          url: "http://localhost:4000/docs",
        }),
      );
      expect(browserPreview.attach).not.toHaveBeenCalled();
      expect(tabUrl()).toBe("http://localhost:4000/docs");
    });

    test("a page that cannot open in the browser is logged and shows its address", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      const url = "http://localhost:4000/docs";
      seedTab(url);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open in browser" });
      const answer = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command: string, ...args: unknown[]) =>
        command === "open_in_browser"
          ? Promise.reject(new Error("no handler"))
          : answer(command, ...args),
      );
      mockToastError.mockClear();
      const logs = captureLogs();
      try {
        fireEvent.click(open);
        await waitFor(() =>
          expect(logs.records()).toContainEqual(
            expect.objectContaining({ level: "error", area: "web.page", event: "open-failed" }),
          ),
        );
        expect(mockToastError).toHaveBeenCalledWith(
          "Could not open the page here",
          expect.objectContaining({ description: url }),
        );
      } finally {
        logs.restore();
      }
    });

    test("an unmatched localhost URL stays a URL with the tunnel available", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab("http://localhost:3000/");
      renderTab();
      await act(async () => {
        await appCommandStore(previewServiceStore).getState().loadCapabilities();
      });
      expect(tabUrl()).toBe("http://localhost:3000/");
    });

    test("StrictMode retries a cancelled automatic confirmation", async () => {
      const backend: Backend = {
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      await act(async () => {
        ensurePreviewServiceSync();
        await appCommandStore(previewServiceStore).getState().loadCapabilities();
        await appCommandStore(previewServiceStore)
          .getState()
          .refreshEnvironment(FIXTURE_ENVIRONMENT_ID);
      });
      const pending: Array<(snapshot: ReturnType<typeof fixturePreviewSnapshot>) => void> = [];
      backend.snapshot = () => new Promise((done) => pending.push(done));
      renderInAppCommandScope(
        <StrictMode>
          <TabHarness isActive />
        </StrictMode>,
      );
      await waitFor(() => expect(pending.length).toBeGreaterThan(0));
      expect(tabUrl()).toBe(legacyUrl);
      backend.snapshot = async () => fixturePreviewSnapshot(backend.services);
      await act(async () => {
        for (const done of pending) done(fixturePreviewSnapshot(backend.services));
      });
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
    });

    test("a failed automatic confirmation stops retrying", async () => {
      const backend: Backend = {
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      let reads = 0;
      backend.snapshot = async () => {
        if (++reads > 1) throw new Error("unavailable");
        return fixturePreviewSnapshot(backend.services);
      };
      seedTab(legacyUrl);
      renderTab();
      await screen.findByText(/could not|couldn.t|failed/i);
      const settled = reads;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(reads).toBe(settled);
      expect(tabUrl()).toBe(legacyUrl);
    });

    test("another client's navigation cancels delayed automatic migration", async () => {
      const backend: Backend = {
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      let resolve!: (snapshot: ReturnType<typeof fixturePreviewSnapshot>) => void;
      let reads = 0;
      backend.snapshot = async () =>
        ++reads === 1
          ? fixturePreviewSnapshot(backend.services)
          : new Promise((done) => {
              resolve = done;
            });
      seedTab(legacyUrl);
      renderTab();
      await waitFor(() => expect(resolve).toBeDefined());
      const next = "http://127.0.0.1:49152/new";
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", next, FIXTURE_ENVIRONMENT_ID),
      );
      await act(async () => {
        resolve(fixturePreviewSnapshot(backend.services));
      });
      expect(tabUrl()).toBe(next);
      expect(parsePreviewTabTarget(tabUrl()).kind).toBe("url");
    });

    test("an inactive tab migrates only once it becomes active", async () => {
      installBackend({
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab(legacyUrl);
      const view = renderTab(false);
      // Load the snapshot the tab would match against, as another tab would.
      await act(async () => {
        ensurePreviewServiceSync();
        await appCommandStore(previewServiceStore).getState().loadCapabilities();
        await appCommandStore(previewServiceStore)
          .getState()
          .refreshEnvironment(FIXTURE_ENVIRONMENT_ID);
      });
      expect(tabUrl()).toBe(legacyUrl);

      view.rerender(<TabHarness isActive />);
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
    });

    test("a browser client keeps the offer: its service tab would need publication", async () => {
      installBackend(
        { capabilities: fixturePreviewCapabilities(), services: [fixturePreviewService()] },
        false,
      );
      seedTab(legacyUrl);
      renderTab();
      expect(await screen.findByRole("button", { name: "Open as service" })).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);
    });

    test("a tab whose binding changes during migration stays put and asks", async () => {
      const backend: Backend = {
        capabilities: fixturePreviewCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      // The first read makes the match; the confirming read sees a recreated container.
      const rebound = fixturePreviewService();
      rebound.endpoint = { ...rebound.endpoint, endpointGeneration: 2 };
      let reads = 0;
      backend.snapshot = async () =>
        fixturePreviewSnapshot(++reads === 1 ? [fixturePreviewService()] : [rebound]);
      seedTab(legacyUrl);
      renderTab();
      expect(await screen.findByText(/changed while this was checked/)).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);
      const settled = reads;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(reads).toBe(settled);
    });

    test("a port one current service owns offers Open as service, keeping the path", async () => {
      installBackend({
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      });
      seedTab(legacyUrl);
      renderTab();
      expect(await screen.findByText(/Port 49152 is the web preview service/)).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);

      fireEvent.click(screen.getByRole("button", { name: "Open as service" }));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
      expect(invokeMock).toHaveBeenCalledWith("get_preview_services", expect.anything());
    });

    test.each(["external", "service", "unmount"])(
      "delayed conversion cannot overwrite %s navigation",
      async (kind) => {
        const backend: Backend = {
          capabilities: offerCapabilities(),
          services: [fixturePreviewService()],
        };
        installBackend(backend);
        seedTab(legacyUrl);
        const view = renderTab();
        const open = await screen.findByRole("button", { name: "Open as service" });
        let resolve!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
        backend.snapshot = () =>
          new Promise((done) => {
            resolve = done;
          });
        fireEvent.click(open);
        await waitFor(() => expect(resolve).toBeDefined());
        const next = kind === "service" ? serviceUri("/new") : "http://127.0.0.1:49152/new";
        if (kind === "unmount") {
          view.unmount();
        } else {
          act(() =>
            appCommandStore(paneLayoutStore)
              .getState()
              .updateTabBrowserUrl("browser-1", next, FIXTURE_ENVIRONMENT_ID),
          );
        }
        const expected = kind === "unmount" ? legacyUrl : next;
        await act(async () => {
          resolve(fixturePreviewSnapshot(backend.services));
        });
        expect(tabUrl()).toBe(expected);
      },
    );

    test("a superseded attempt cannot commit after navigating away and back", async () => {
      const backend: Backend = {
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open as service" });
      let resolveOld!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      backend.snapshot = () =>
        new Promise((done) => {
          resolveOld = done;
        });
      fireEvent.click(open);
      await waitFor(() => expect(resolveOld).toBeDefined());
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", "http://127.0.0.1:49152/other", FIXTURE_ENVIRONMENT_ID),
      );
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", legacyUrl, FIXTURE_ENVIRONMENT_ID),
      );
      await act(async () => {
        resolveOld(fixturePreviewSnapshot(backend.services));
      });
      expect(tabUrl()).toBe(legacyUrl);
      let resolveNew!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      backend.snapshot = () =>
        new Promise((done) => {
          resolveNew = done;
        });
      fireEvent.click(screen.getByRole("button", { name: "Open as service" }));
      await waitFor(() => expect(resolveNew).toBeDefined());
      await act(async () => {
        resolveNew(fixturePreviewSnapshot(backend.services));
      });
      expect(tabUrl()).toBe(serviceUri("/app/next?tab=2"));
    });

    test("only the latest conversion attempt can commit while confirmations overlap", async () => {
      const backend: Backend = {
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open as service" });
      let resolveOld!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      backend.snapshot = () =>
        new Promise((done) => {
          resolveOld = done;
        });
      fireEvent.click(open);
      await waitFor(() => expect(resolveOld).toBeDefined());
      const next = "http://127.0.0.1:49152/new-attempt";
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", next, FIXTURE_ENVIRONMENT_ID),
      );
      fireEvent.click(screen.getByRole("button", { name: "Open as service" }));
      let resolveNew!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      backend.snapshot = () =>
        new Promise((done) => {
          resolveNew = done;
        });
      await act(async () => {
        resolveOld(fixturePreviewSnapshot(backend.services));
      });
      await waitFor(() => expect(resolveNew).toBeDefined());
      expect(tabUrl()).toBe(next);
      expect(screen.getByRole("button", { name: "Open as service" }).hasAttribute("disabled")).toBe(
        true,
      );
      await act(async () => {
        resolveNew(fixturePreviewSnapshot(backend.services));
      });
      expect(tabUrl()).toBe(serviceUri("/new-attempt"));
    });

    test("a failed confirmation retains the offer and can be retried", async () => {
      const backend: Backend = {
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open as service" });
      backend.snapshot = async () => {
        throw new Error("temporarily offline");
      };
      fireEvent.click(open);
      expect(await screen.findByText(/Could not check the preview service/)).toBeTruthy();
      expect(screen.queryByText(/changed while this was checked/) === null).toBe(true);
      expect(tabUrl()).toBe(legacyUrl);
      backend.snapshot = undefined;
      fireEvent.click(screen.getByRole("button", { name: "Open as service" }));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
    });

    test("confirmation waits for a post-click snapshot behind an earlier request", async () => {
      const backend: Backend = {
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open as service" });
      let resolveOld!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      const old = fixturePreviewSnapshot(backend.services);
      backend.snapshot = () =>
        new Promise((done) => {
          resolveOld = done;
        });
      const pending = appCommandStore(previewServiceStore)
        .getState()
        .refreshEnvironment(FIXTURE_ENVIRONMENT_ID);
      await waitFor(() => expect(resolveOld).toBeDefined());
      fireEvent.click(open);
      const rebound = fixturePreviewService();
      rebound.endpoint.endpointGeneration += 1;
      backend.services = [rebound];
      let resolveNew!: (value: ReturnType<typeof fixturePreviewSnapshot>) => void;
      backend.snapshot = () =>
        new Promise((done) => {
          resolveNew = done;
        });
      await act(async () => {
        resolveOld(old);
        await pending;
      });
      await waitFor(() => expect(resolveNew).toBeDefined());
      expect(tabUrl()).toBe(legacyUrl);
      await act(async () => {
        resolveNew(fixturePreviewSnapshot([rebound]));
      });
      expect(await screen.findByText(/changed while this was checked/)).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);
      const requests = invokeMock.mock.calls.filter(
        ([command]) => command === "get_preview_services",
      );
      expect(requests.at(-1)![1]).not.toHaveProperty("knownRevision");
    });

    test("an ambiguous port keeps the tab as it is", async () => {
      const api = fixturePreviewService({
        definition: { serviceId: API_SERVICE_ID, label: "api", entry: false },
      });
      installBackend({
        capabilities: offerCapabilities(),
        services: [fixturePreviewService(), api],
      });
      seedTab(legacyUrl);
      renderTab();
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith("get_preview_services", expect.anything()),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.queryByRole("button", { name: "Open as service" }) === null).toBe(true);
      expect(tabUrl()).toBe(legacyUrl);
    });

    test("a binding that changed after the offer was shown is not followed", async () => {
      const backend: Backend = {
        capabilities: offerCapabilities(),
        services: [fixturePreviewService()],
      };
      installBackend(backend);
      seedTab(legacyUrl);
      renderTab();
      const open = await screen.findByRole("button", { name: "Open as service" });

      // The container was recreated: same service and host port, new generation.
      const rebound = fixturePreviewService();
      rebound.endpoint = { ...rebound.endpoint, endpointGeneration: 2 };
      backend.services = [rebound];
      fireEvent.click(open);
      expect(await screen.findByText(/changed while this was checked/)).toBeTruthy();
      expect(tabUrl()).toBe(legacyUrl);

      // The new binding is offered afresh and only converts on a second request.
      fireEvent.click(screen.getByRole("button", { name: "Open as service" }));
      await waitFor(() => expect(tabUrl()).toBe(serviceUri("/app/next?tab=2")));
    });
  });
});
