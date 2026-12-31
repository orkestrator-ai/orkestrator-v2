import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useDockerNotReadyState } from "@/contexts/DockerAvailabilityContext";
import {
  useStartupActionsAllowed,
  warnStartupActionsBlocked,
} from "@/contexts/StartupStatusContext";
import { warnDockerNotReady } from "@/lib/docker-readiness";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import {
  ArrowLeft,
  ArrowRight,
  Code2,
  ExternalLink,
  Globe2,
  Link2,
  Loader2,
  LogIn,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type {
  BrowserPreviewBounds,
  BrowserPreviewServiceTarget,
  BrowserPreviewState,
  BrowserPreviewTransportState,
} from "@orkestrator/protocol/browser-preview";
import {
  formatPreviewServiceUri,
  previewErrorFromUnknown,
  type PreviewCapabilities,
  type PreviewScheme,
  type PreviewServiceDefinition,
  type PreviewServiceRef,
  type PreviewServiceSnapshot,
  type PreviewTabTarget,
} from "@orkestrator/protocol/preview-services";
import type { WebAnnotationPageIdentity } from "@orkestrator/protocol/web-annotations";
import { toast } from "sonner";

import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type * as backend from "@/lib/backend";
import { backendForScope } from "@/lib/backend/scope-backend";
import { previewNodeFor } from "@/lib/native/browser-preview";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { backendOnThisDevice } from "@/lib/gateway-url";
import { isWkWebViewClient } from "@/lib/client-platform";
import {
  attachBrowserPreview,
  goBackBrowserPreview,
  goForwardBrowserPreview,
  hasNativeBrowserPreview,
  hasNativeServiceExternalOpen,
  openBrowserPreviewDevTools,
  reloadBrowserPreview,
  dismissBrowserPreviewSessionNotice,
  openBrowserPreviewSignIn,
  resetBrowserPreviewServiceSiteData,
  startBrowserPreviewSessionImport,
  setBrowserPreviewVisible,
} from "@/lib/native/browser-preview";
import { openServiceExternally } from "@/lib/preview-external";
import { logPageOpenFailure } from "@/lib/open-page";
import { openLinkExternally } from "@/lib/preview-link-external";
import {
  diagnoseService,
  parseServiceAddressInput,
  relocationCandidates,
  serviceDisplayUrl,
  serviceReadiness,
  type DiagnosisAction,
} from "@/lib/preview-service-display";
import { cn } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { usePaneLayoutStore } from "@/stores/paneLayoutStore";
import {
  ensurePreviewServiceSync,
  previewServiceStore,
  usePreviewServiceStore,
} from "@/stores/previewServiceStore";
import type { BrowserTabData } from "@/types/paneLayout";
import { AnnotatedPreviewArea, AnnotationsButton } from "./annotations/BrowserAnnotationsLayout";
import { currentPageForService } from "./annotations/format";
import { useBrowserAnnotations } from "./annotations/useBrowserAnnotations";
import {
  BROWSER_ADDRESS_FORM_CLASS,
  BROWSER_ADDRESS_FRAME_CLASS,
  BROWSER_ADDRESS_INPUT_CLASS,
  BROWSER_TOOLBAR_ACTIONS_CLASS,
  BROWSER_TOOLBAR_CLASS,
  errorMessage,
  useAddressBarShortcut,
  useBlockingOverlay,
  useDeferredPreviewHide,
  useObservedElement,
} from "./browser-tab-hooks";
import { PreviewDiagnostics } from "./PreviewDiagnostics";
import { PreviewServiceDialog } from "./PreviewServiceDialog";
import { PreviewSessionBanner, PreviewSessionImportDialog } from "./PreviewSessionImport";
import { PreviewServicePicker, ReadinessDot } from "./PreviewServicePicker";
import { commandClient } from "@/lib/node-scope/app-window-scope";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const LazyEnvironmentSettingsDialog = lazyWithPreload(
  async () =>
    (await import("@/components/environments/EnvironmentSettingsDialog")).EnvironmentSettingsDialog,
);

type ServiceTarget = Extract<PreviewTabTarget, { kind: "service" | "intent" }>;

export interface ServiceBrowserTabProps {
  tabId: string;
  environmentId: string;
  data: BrowserTabData;
  isActive: boolean;
  refreshRequestId?: number;
  target: ServiceTarget;
}

type Mode = "desktop-tunnel" | "top-level" | "unsupported";

export function ServiceBrowserTab(props: ServiceBrowserTabProps) {
  const { target } = props;
  const previewScope = useNodeScope();
  useEffect(() => ensurePreviewServiceSync(previewScope), [previewScope]);
  if (target.kind === "intent")
    return <PreviewIntentChooser key={target.url} {...props} target={target} />;
  return <ServicePreview {...props} serviceRef={target.ref} />;
}

/**
 * Why a service of `scheme` cannot open in an external browser, or `null` when
 * it can: through the private preview origin, or on a remote desktop through
 * main's desktop tunnel.
 */
function externalPreviewBlocker(
  capabilities: PreviewCapabilities | null,
  scheme: PreviewScheme,
  remoteDesktop: boolean,
): string | null {
  if (!capabilities) return "Preview support is still loading.";
  if (!capabilities.access.available)
    return capabilities.access.reason ?? "Preview access is unavailable.";
  const { browserTopLevel, desktopTunnel } = capabilities.surfaces;
  const label = scheme.toUpperCase();
  if (browserTopLevel.available)
    return browserTopLevel.upstreamSchemes.includes(scheme)
      ? null
      : `The private preview origin cannot open ${label} services.`;
  if (!remoteDesktop) return browserTopLevel.reason ?? "External browser previews are unavailable.";
  if (!desktopTunnel.available)
    return desktopTunnel.reason ?? "The desktop preview tunnel is unavailable.";
  return desktopTunnel.upstreamSchemes.includes(scheme)
    ? null
    : `The desktop preview tunnel cannot open ${label} services.`;
}

function supportsExternalPreview(
  capabilities: PreviewCapabilities | null,
  scheme: PreviewScheme,
  remoteDesktop: boolean,
): boolean {
  return externalPreviewBlocker(capabilities, scheme, remoteDesktop) === null;
}

function useEnvironmentServices(environmentId: string, isActive: boolean) {
  const capabilities = usePreviewServiceStore((state) => state.capabilities);
  const status = usePreviewServiceStore((state) => state.status);
  const environment = usePreviewServiceStore((state) => state.environments[environmentId]);
  const refreshEnvironment = usePreviewServiceStore((state) => state.refreshEnvironment);
  // Rehydrate from the authoritative snapshot whenever the tab becomes active:
  // events may have been missed while it was hidden.
  useEffect(() => {
    if (isActive) void refreshEnvironment(environmentId);
  }, [environmentId, isActive, refreshEnvironment]);
  return {
    capabilities,
    status,
    services: environment?.snapshot?.services ?? [],
    snapshotLoaded: Boolean(environment?.snapshot),
    refreshEnvironment,
  };
}

/** A tab's app-relative path and the view navigation it was chosen against. */
interface PreviewRoute {
  path: string;
  basis?: number;
}

/** Recent local writes whose navigation basis is remembered. */
const PERSISTED_BASES_MAX = 32;

/**
 * Whether the tab still shows the target a chooser action started from. An
 * action that awaits (a registration, a port move) must not overwrite a
 * navigation another client or tab action made meanwhile, nor a closed tab.
 */
function useTabStillShows(tabId: string, environmentId: string) {
  const findPane = usePaneLayoutStore((state) => state.findPaneWithTab);
  return useCallback(
    (initiated: Pick<BrowserTabData, "url" | "navigationRequestId">) => {
      const tab = findPane(tabId, environmentId)?.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type !== "browser" || !tab.browserData) return false;
      return (
        tab.browserData.url === initiated.url &&
        tab.browserData.navigationRequestId === initiated.navigationRequestId
      );
    },
    [environmentId, findPane, tabId],
  );
}

/** Replace this tab's durable target. The pane store persists and merges it. */
function useRetarget(tabId: string, environmentId: string) {
  const updateTabBrowserUrl = usePaneLayoutStore((state) => state.updateTabBrowserUrl);
  return useCallback(
    (value: string, navigationRequestId?: string) =>
      updateTabBrowserUrl(tabId, value, environmentId, [], -1, navigationRequestId),
    [environmentId, tabId, updateTabBrowserUrl],
  );
}

/**
 * A late event from the view of a previously selected service must not be
 * mistaken for navigation within the current one.
 */
function isCurrentService(
  service: NonNullable<BrowserPreviewState["service"]>,
  ref: PreviewServiceRef,
): boolean {
  const identity = service as Partial<PreviewServiceRef>;
  return (
    identity.serviceId === ref.serviceId &&
    (identity.backendInstanceId === undefined ||
      identity.backendInstanceId === ref.backendInstanceId) &&
    (identity.environmentId === undefined || identity.environmentId === ref.environmentId)
  );
}

function ServicePreview({
  tabId,
  environmentId,
  data,
  isActive,
  refreshRequestId = 0,
  serviceRef,
}: ServiceBrowserTabProps & { serviceRef: PreviewServiceRef }) {
  const nodeBackend = useScopeBackend();
  const dockerState = useDockerNotReadyState();
  const startupActionsAllowed = useStartupActionsAllowed();
  // This node's backend (plan item 4001); the command node outside a node scope.
  const backendScope = useScopesWithCommandFallback().scope;
  // Another node's tab in the window's tree is shown by that node's preview
  // runtime in main (its partition and service transport); the window's own
  // node names none (plan items 2009, 4001).
  const previewNode = previewNodeFor(backendScope);
  const { capabilities, status, services, snapshotLoaded, refreshEnvironment } =
    useEnvironmentServices(serviceRef.environmentId, isActive);
  const retarget = useRetarget(tabId, environmentId);
  const environment = useEnvironmentStore((state) => state.getEnvironmentById(environmentId));
  const updateEnvironment = useEnvironmentStore((state) => state.updateEnvironment);
  const service =
    services.find((candidate) => candidate.definition.serviceId === serviceRef.serviceId) ?? null;
  const nativeBrowserPreview = hasNativeBrowserPreview();
  // `basis` is the view navigation the path was chosen against (see
  // `BrowserPreviewAttachInput.navigationBasis`): main never navigates the
  // view to a path chosen before its latest navigation, which is what keeps a
  // routine re-attach from undoing a link, a redirect or Back.
  const [route, setRouteState] = useState<PreviewRoute>(() => ({ path: serviceRef.path }));
  const path = route.path;
  // Event handlers compare against the latest route, not a render's closure.
  const routeRef = useRef(route);
  const setRoute = useCallback((next: PreviewRoute) => {
    routeRef.current = next;
    setRouteState(next);
  }, []);
  const viewNavigation = useRef<number | undefined>(undefined);
  /** A path the user or another client asked for, against the latest view navigation. */
  const setPath = useCallback(
    (next: string) => setRoute({ path: next, basis: viewNavigation.current }),
    [setRoute],
  );
  // Match acknowledgements by write identity, never by a previously visited
  // path: another client can intentionally request that same path again.
  const [writerId] = useState(() => createUuid());
  const persistedBases = useRef(new Map<string, number | undefined>());
  const [address, setAddress] = useState("");
  const [nativeState, setNativeState] = useState<BrowserPreviewState | null>(null);
  const [transport, setTransport] = useState<BrowserPreviewTransportState | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [attachNonce, setAttachNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<null | "register" | "edit" | "settings">(null);
  const [confirmingSessionImport, setConfirmingSessionImport] = useState(false);
  const locallyPersistedRequest = useRef<string | null>(null);
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const [previewHost, setPreviewHost] = useObservedElement(previewHostRef);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const optionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The menu trigger a dialog was opened from: its menu item is gone by the
  // time the dialog closes, so Radix would otherwise drop focus on the body.
  const dialogOpenerRef = useRef<HTMLElement | null>(null);
  const nativeAttachedRef = useRef(false);
  const previousRefresh = useRef(refreshRequestId);
  const hasBlockingOverlay = useBlockingOverlay(nativeBrowserPreview, {
    host: previewHost,
  });
  const { claim: claimPreviewHide, release: releasePreviewHide } = useDeferredPreviewHide();
  useAddressBarShortcut({
    tabId,
    environmentId,
    isActive,
    // On the web the shortcut belongs to the user's own browser.
    enabled: nativeBrowserPreview,
    inputRef: addressInputRef,
  });
  const [nativeAttached, setNativeAttached] = useState(false);
  const serviceLabel = service?.definition.label;
  const currentPage = useMemo(
    () => currentPageForService(serviceRef.serviceId, path, serviceLabel),
    [path, serviceLabel, serviceRef.serviceId],
  );
  const navigateToPageRef = useRef<
    (page: WebAnnotationPageIdentity) => {
      ok: boolean;
      message?: string;
    }
  >(() => ({ ok: false }));
  const navigateToPage = useCallback(
    (page: WebAnnotationPageIdentity) => navigateToPageRef.current(page),
    [],
  );
  const annotations = useBrowserAnnotations({
    tabId,
    environmentId,
    isActive,
    data,
    currentPage,
    previewAttached: nativeBrowserPreview && nativeAttached,
    navigateToPage,
  });
  const stopAnnotationForPageChange = annotations.stopSelection;

  const backendMismatch =
    capabilities !== null && capabilities.backendInstanceId !== serviceRef.backendInstanceId;
  const mode: Mode = useMemo(() => {
    // Until capabilities load, assume the client's own transport; nothing
    // attaches without a service from the same snapshot anyway.
    if (!capabilities) return nativeBrowserPreview ? "desktop-tunnel" : "top-level";
    if (nativeBrowserPreview) {
      return capabilities.surfaces.desktopTunnel.available ? "desktop-tunnel" : "unsupported";
    }
    return capabilities.surfaces.browserTopLevel.available ? "top-level" : "unsupported";
  }, [capabilities, nativeBrowserPreview]);

  // Follow the durable path when another client (or an undo) changes it.
  useEffect(() => {
    const requestId = data.navigationRequestId;
    if (requestId && locallyPersistedRequest.current === requestId) {
      locallyPersistedRequest.current = null;
      return;
    }
    if (requestId?.startsWith(`${writerId}:`)) {
      // Only our own write can reuse its historical basis. An evicted write
      // (or one made before the first view event) fails closed with basis zero.
      setRoute({ path: serviceRef.path, basis: persistedBases.current.get(requestId) ?? 0 });
      return;
    }
    setPath(serviceRef.path);
  }, [data.navigationRequestId, serviceRef.path, setPath, setRoute, writerId]);

  const displayUrl = service ? serviceDisplayUrl(service.definition, path) : path;
  useEffect(() => setAddress(displayUrl), [displayUrl]);

  const persistPath = useCallback(
    (nextPath: string) => {
      if (nextPath === serviceRef.path) return;
      const requestId = `${writerId}:${createUuid()}`;
      locallyPersistedRequest.current = requestId;
      const bases = persistedBases.current;
      bases.set(
        requestId,
        routeRef.current.path === nextPath ? routeRef.current.basis : viewNavigation.current,
      );
      if (bases.size > PERSISTED_BASES_MAX) bases.delete(bases.keys().next().value!);
      retarget(formatPreviewServiceUri({ ...serviceRef, path: nextPath }), requestId);
    },
    [retarget, serviceRef, writerId],
  );

  // Only ever invoked by an explicit user action in the annotations panel.
  navigateToPageRef.current = (page: WebAnnotationPageIdentity) => {
    if (page.requiresNavigation) {
      return {
        ok: false,
        message:
          "Private parts of this page's address were removed when it was saved. Navigate to it yourself, then reselect the target.",
      };
    }
    if (page.service.kind !== "service") {
      return {
        ok: false,
        message: "This note was taken on a manual address. Open that address in a browser tab.",
      };
    }
    const targetServiceId = page.service.serviceId;
    stopAnnotationForPageChange();
    if (targetServiceId === serviceRef.serviceId) {
      setPath(page.route);
      persistPath(page.route);
      return { ok: true };
    }
    if (!services.some((candidate) => candidate.definition.serviceId === targetServiceId)) {
      return { ok: false, message: "That preview service is no longer registered here." };
    }
    retarget(
      formatPreviewServiceUri({ ...serviceRef, serviceId: targetServiceId, path: page.route }),
    );
    return { ok: true };
  };

  const applyNativeState = useCallback(
    (state: BrowserPreviewState | null) => {
      if (!state || state.tabId !== tabId) return;
      if (state.service && !isCurrentService(state.service, serviceRef)) return;
      setNativeState(state);
      if (state.transport) setTransport(state.transport);
      const navigation = state.service?.navigation;
      if (
        navigation !== undefined &&
        viewNavigation.current !== undefined &&
        navigation < viewNavigation.current
      )
        return;
      if (navigation !== undefined) viewNavigation.current = navigation;
      const nextPath = state.service?.path;
      // The view has not navigated since this path was chosen, so the state still
      // reports the page being left (main sends one as the load starts). Adopting
      // it would re-attach that page and cancel the load.
      const awaitingCommit = navigation !== undefined && navigation === routeRef.current.basis;
      if (nextPath !== undefined && nextPath !== routeRef.current.path && !awaitingCommit) {
        setRoute({ path: nextPath, basis: navigation });
        persistPath(nextPath);
      } else if (
        nextPath !== undefined &&
        routeRef.current.basis === undefined &&
        navigation !== undefined
      ) {
        setRoute({ path: nextPath, basis: navigation });
      }
    },
    [persistPath, serviceRef, setRoute, tabId],
  );
  // The attach effect reads the latest handler through this ref: the handler
  // is rebuilt whenever the service list refreshes, and re-running the effect
  // for that would re-attach the view for no reason.
  const applyNativeStateRef = useRef(applyNativeState);
  useLayoutEffect(() => {
    applyNativeStateRef.current = applyNativeState;
  }, [applyNativeState]);

  useEffect(() => {
    if (!nativeBrowserPreview) return;
    return commandClient().listenRaw<BrowserPreviewState>(
      "browser-preview-state",
      applyNativeState,
    );
  }, [applyNativeState, nativeBrowserPreview]);

  const attachTarget: BrowserPreviewServiceTarget | null =
    service && !backendMismatch && service.endpoint.state !== "unavailable"
      ? { ...serviceRef, path }
      : null;

  // Which page the native view shows. A change replaces the page, so the old
  // one must not stay on screen while the new attach is in flight.
  const previewIdentity = `${mode}\u0000${serviceRef.environmentId}\u0000${serviceRef.serviceId}`;
  const shownIdentityRef = useRef<string | null>(null);

  // `attachTarget` is rebuilt every render; only its identity (service and
  // path) should re-run the attach, or every render would re-attach the view.
  /* oxlint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (!nativeBrowserPreview) return;
    let disposed = false;
    const host = previewHostRef.current;
    const hide = () => void setBrowserPreviewVisible(tabId, false).catch(() => undefined);
    const visible =
      isActive && !hasBlockingOverlay && dialog === null && !annotations.previewHidden;
    const identityChanged =
      shownIdentityRef.current !== null && shownIdentityRef.current !== previewIdentity;
    shownIdentityRef.current = previewIdentity;
    // The previous run's cleanup deferred its hide so a re-run that keeps the
    // view showing does not flash it away. A re-run that must hide it (an
    // overlay, deactivation, a different service) hides now: the attach below
    // waits for main, and for a service preview on the tunnel, which can take
    // arbitrarily long or fail.
    claimPreviewHide(tabId);
    const canAttach = host && mode === "desktop-tunnel" && attachTarget;
    if (!canAttach || !visible || identityChanged) hide();
    if (!canAttach) {
      return () => {
        disposed = true;
      };
    }
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = host.getBoundingClientRect();
        const bounds: BrowserPreviewBounds = {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        };
        void attachBrowserPreview({
          tabId,
          service: attachTarget,
          ...(route.basis === undefined ? {} : { navigationBasis: route.basis }),
          bounds,
          visible,
          ...previewNode,
        })
          .then((state) => {
            if (disposed) return;
            nativeAttachedRef.current = true;
            setNativeAttached(true);
            setAttachError(null);
            applyNativeStateRef.current(state);
          })
          .catch((error: unknown) => {
            if (disposed) return;
            const preview = previewErrorFromUnknown(error);
            setTransport({
              mode: "desktop-tunnel",
              state: "unavailable",
              failure: preview?.category ?? "internal",
              message: preview?.message,
            });
            setAttachError(preview ? null : errorMessage(error));
            hide();
          });
      });
    };
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    sync();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
      releasePreviewHide(tabId, hide);
    };
  }, [
    annotations.previewHidden,
    attachNonce,
    attachTarget?.serviceId,
    attachTarget?.path,
    claimPreviewHide,
    dialog,
    hasBlockingOverlay,
    isActive,
    mode,
    nativeBrowserPreview,
    previewIdentity,
    releasePreviewHide,
    route.basis,
    tabId,
  ]);
  /* oxlint-enable react-hooks/exhaustive-deps */

  useEffect(() => {
    const changed = refreshRequestId !== previousRefresh.current;
    previousRefresh.current = refreshRequestId;
    if (changed && refreshRequestId > 0 && nativeAttachedRef.current) {
      void reloadBrowserPreview(tabId)
        .then(applyNativeState)
        .catch(() => undefined);
    }
  }, [applyNativeState, refreshRequestId, tabId]);

  const selectService = useCallback(
    (next: PreviewServiceSnapshot) => {
      stopAnnotationForPageChange();
      retarget(
        formatPreviewServiceUri({
          backendInstanceId: capabilities?.backendInstanceId ?? serviceRef.backendInstanceId,
          environmentId: next.definition.environmentId,
          serviceId: next.definition.serviceId,
          path: next.definition.serviceId === serviceRef.serviceId ? path : "/",
        }),
      );
    },
    [capabilities?.backendInstanceId, path, retarget, serviceRef, stopAnnotationForPageChange],
  );

  const submitAddress = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!service) return;
      const parsed = parseServiceAddressInput(address, service.definition);
      if (parsed.kind === "invalid") {
        setAttachError(parsed.message);
        return;
      }
      setAttachError(null);
      if (parsed.kind === "path") {
        stopAnnotationForPageChange();
        const resubmitted = parsed.path === routeRef.current.path;
        setPath(parsed.path);
        persistPath(parsed.path);
        if (resubmitted && nativeAttachedRef.current) {
          void reloadBrowserPreview(tabId)
            .then(applyNativeState)
            .catch((error: unknown) => setAttachError(errorMessage(error)));
        } else if (resubmitted) setAttachNonce((value) => value + 1);
        return;
      }
      try {
        const resolution = await backendForScope(backendScope).resolvePreviewTarget({
          intent: {
            url: parsed.url,
            source: "address-bar",
            environmentId: serviceRef.environmentId,
            mode: "service",
          },
        });
        if (resolution.kind === "service") {
          retarget(
            formatPreviewServiceUri({
              ...serviceRef,
              serviceId: resolution.service.definition.serviceId,
              path: resolution.path,
            }),
          );
        } else {
          setAttachError(
            "No registered service listens on that port. Register it from the service menu.",
          );
        }
      } catch (error) {
        setAttachError(previewErrorFromUnknown(error)?.message ?? errorMessage(error));
      }
    },
    [
      backendScope,
      address,
      applyNativeState,
      tabId,
      persistPath,
      retarget,
      service,
      serviceRef,
      setPath,
      stopAnnotationForPageChange,
    ],
  );

  const retry = useCallback(async () => {
    setBusy(true);
    try {
      if (service)
        await backendForScope(backendScope)
          .probePreviewService(service.definition.serviceId)
          .catch(() => undefined);
      await refreshEnvironment(serviceRef.environmentId, { force: true });
      setTransport(null);
      setAttachNonce((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }, [backendScope, refreshEnvironment, service, serviceRef.environmentId]);

  const openExternally = useCallback(() => {
    // Pre-open synchronously inside the click so popup blockers allow it.
    // iOS hands URLs to Safari and cancels about:blank, so it never pre-opens.
    const opener =
      nativeBrowserPreview || isWkWebViewClient() ? null : window.open("about:blank", "_blank");
    void openServiceExternally({ ...serviceRef, path }, { opener, scope: backendScope }).catch(
      (error: unknown) => {
        toast.error("Could not open the preview", {
          description: previewErrorFromUnknown(error)?.message ?? errorMessage(error),
        });
      },
    );
  }, [backendScope, nativeBrowserPreview, path, serviceRef]);

  const reportSessionImportError = useCallback((error: unknown) => {
    toast.error("Could not copy your sign-in", {
      description: previewErrorFromUnknown(error)?.message ?? errorMessage(error),
    });
  }, []);
  const startSessionImport = useCallback(() => {
    void startBrowserPreviewSessionImport(tabId)
      .then(applyNativeState)
      .catch(reportSessionImportError);
  }, [applyNativeState, reportSessionImportError, tabId]);
  const dismissSessionNotice = useCallback(() => {
    void dismissBrowserPreviewSessionNotice(tabId)
      .then(applyNativeState)
      .catch(reportSessionImportError);
  }, [applyNativeState, reportSessionImportError, tabId]);
  // Where the user's own browser reaches this service. An unpublished container
  // service has no such address, so the sign-in cannot start from here.
  const browserPort = service?.endpoint.hostPort ?? null;
  const openSignInInBrowser = useCallback(() => {
    if (browserPort === null) return;
    void openBrowserPreviewSignIn(tabId, browserPort)
      .then(applyNativeState)
      .catch(reportSessionImportError);
  }, [applyNativeState, browserPort, reportSessionImportError, tabId]);

  const onAction = useCallback(
    (action: DiagnosisAction) => {
      switch (action) {
        case "retry":
        case "reconnect":
          void retry();
          return;
        case "start-environment":
          if (environment?.environmentType === "local") {
            if (!startupActionsAllowed) {
              warnStartupActionsBlocked();
              return;
            }
          } else if (dockerState) {
            warnDockerNotReady(dockerState, "Start Docker before starting this environment.");
            return;
          }
          setBusy(true);
          void nodeBackend
            .startEnvironmentInBackground(environmentId)
            .then(() => toast.success("Starting environment"))
            .catch((error: unknown) =>
              toast.error("Could not start the environment", { description: errorMessage(error) }),
            )
            .finally(() => setBusy(false));
          return;
        case "configure-mapping":
          setDialog("settings");
          return;
        case "choose-service":
          addressInputRef.current?.focus();
          return;
        case "open-top-level":
          openExternally();
          return;
        case "use-relay":
          void retry();
          return;
        case "confirm-association":
          if (!service) return;
          void nodeBackend
            .confirmPreviewService(
              service.definition.serviceId,
              service.definition.definitionRevision,
            )
            .then(() => retry())
            .catch((error: unknown) =>
              toast.error("Could not confirm the service", {
                description: previewErrorFromUnknown(error)?.message ?? errorMessage(error),
              }),
            );
          return;
      }
    },
    [
      dockerState,
      environment?.environmentType,
      environmentId,
      openExternally,
      retry,
      service,
      nodeBackend,
      startupActionsAllowed,
    ],
  );

  const diagnosis = backendMismatch
    ? {
        severity: "error" as const,
        title: "Different backend",
        detail:
          "This tab was saved against another backend. Choose one of this backend's services.",
        actions: ["choose-service" as const],
      }
    : snapshotLoaded || status === "error"
      ? diagnoseService(service, { transport, capabilities, backendOnline: status !== "error" })
      : null;

  const readiness = service ? serviceReadiness(service) : null;
  const loading = Boolean(nativeState?.loading) && mode === "desktop-tunnel";
  const canNavigate = nativeAttachedRef.current && nativeBrowserPreview;
  const serviceTarget: BrowserPreviewServiceTarget = { ...serviceRef, path };

  return (
    <div
      className={cn(
        "@container/browser absolute inset-0 flex min-w-0 flex-col overflow-hidden bg-background",
        !isActive && "hidden",
      )}
    >
      <div className={BROWSER_TOOLBAR_CLASS}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          aria-label="Back"
          disabled={!nativeState?.canGoBack}
          onClick={() =>
            void goBackBrowserPreview(tabId)
              .then(applyNativeState)
              .catch(() => undefined)
          }
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          aria-label="Forward"
          disabled={!nativeState?.canGoForward}
          onClick={() =>
            void goForwardBrowserPreview(tabId)
              .then(applyNativeState)
              .catch(() => undefined)
          }
        >
          <ArrowRight className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          aria-label="Reload preview"
          disabled={!canNavigate}
          onClick={() => {
            stopAnnotationForPageChange();
            void reloadBrowserPreview(tabId)
              .then(applyNativeState)
              .catch(() => undefined);
          }}
        >
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
        </Button>
        <form
          className={BROWSER_ADDRESS_FORM_CLASS}
          onSubmit={(event) => void submitAddress(event)}
        >
          <div
            className={cn(
              BROWSER_ADDRESS_FRAME_CLASS,
              attachError
                ? "border-destructive/70 [--browser-address-outline-color:var(--color-destructive)]"
                : "border-border",
            )}
          >
            <PreviewServicePicker
              services={services}
              selectedServiceId={serviceRef.serviceId}
              onSelect={selectService}
              onRegister={() => {
                dialogOpenerRef.current = pickerTriggerRef.current;
                setDialog("register");
              }}
              triggerRef={pickerTriggerRef}
            />
            <input
              ref={addressInputRef}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              className={BROWSER_ADDRESS_INPUT_CLASS}
              aria-label="Browser address"
              aria-invalid={Boolean(attachError)}
              placeholder="/path"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            {loading && (
              <Loader2 className="mr-2 h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
            )}
          </div>
          <Button type="submit" size="sm" className="ml-1.5 h-8 shrink-0 px-3" disabled={!service}>
            Go
          </Button>
        </form>
        <div className={BROWSER_TOOLBAR_ACTIONS_CLASS}>
          <AnnotationsButton annotations={annotations} />
          {nativeBrowserPreview && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              aria-label="Open preview DevTools"
              disabled={!canNavigate}
              onClick={() =>
                void openBrowserPreviewDevTools(tabId)
                  .then(applyNativeState)
                  .catch(() => undefined)
              }
            >
              <Code2 className="h-4 w-4" />
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={optionsTriggerRef}
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label="Preview options"
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem
                disabled={
                  !service ||
                  !supportsExternalPreview(
                    capabilities,
                    service.definition.scheme,
                    hasNativeServiceExternalOpen() && !backendOnThisDevice(backendScope),
                  )
                }
                onSelect={openExternally}
                className="gap-2"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open externally
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!service}
                onSelect={() => {
                  void navigator.clipboard
                    .writeText(displayUrl)
                    .then(() => toast.success("Copied the application address"));
                }}
                className="gap-2"
              >
                <Link2 className="h-3.5 w-3.5" />
                Copy application address
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!service || !capabilities?.surfaces.browserTopLevel.available}
                onSelect={() => {
                  if (!service) return;
                  void nodeBackend
                    .getPreviewPublicOrigin(service.definition.serviceId)
                    .then(({ origin }) => {
                      if (!origin) throw new Error("This service is not published.");
                      return navigator.clipboard.writeText(`${origin}${path}`);
                    })
                    .then(() =>
                      toast.success("Copied the preview link", {
                        description:
                          "It is private to your tailnet. Anyone opening it must also sign in through Orkestrator; copying it grants no access.",
                      }),
                    )
                    .catch((error: unknown) =>
                      toast.error("Could not copy the preview link", {
                        description: errorMessage(error),
                      }),
                    );
                }}
                className="gap-2"
              >
                <Link2 className="h-3.5 w-3.5" />
                Copy preview link
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!service}
                onSelect={() => {
                  dialogOpenerRef.current = optionsTriggerRef.current;
                  setDialog("edit");
                }}
                className="gap-2"
              >
                <Pencil className="h-3.5 w-3.5" />
                Edit service…
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!nativeBrowserPreview || mode !== "desktop-tunnel"}
                onSelect={() => {
                  void resetBrowserPreviewServiceSiteData(serviceTarget)
                    .then(() =>
                      toast.success("Site data cleared", {
                        description: "This service may ask you to sign in again.",
                      }),
                    )
                    .catch((error: unknown) =>
                      toast.error("Could not clear site data", {
                        description: errorMessage(error),
                      }),
                    );
                }}
                className="gap-2"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset this site's data
              </DropdownMenuItem>
              {nativeState?.sessionImport && (
                <DropdownMenuItem
                  onSelect={() => {
                    dialogOpenerRef.current = optionsTriggerRef.current;
                    setConfirmingSessionImport(true);
                  }}
                  className="gap-2"
                >
                  <LogIn className="h-3.5 w-3.5" />
                  Bring sign-in from browser…
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <PreviewDiagnostics
        diagnosis={diagnosis}
        service={service}
        transport={transport}
        mode={mode}
        onAction={onAction}
        busy={busy}
      />
      {nativeState?.sessionImport && (
        <PreviewSessionBanner
          sessionImport={nativeState.sessionImport}
          blockedHost={nativeState.blockedNavigation?.host}
          canOpenInBrowser={browserPort !== null}
          onOpenInBrowser={openSignInInBrowser}
          onBringBack={() => setConfirmingSessionImport(true)}
          onDismiss={dismissSessionNotice}
        />
      )}
      {(attachError || nativeState?.error) && (
        <div
          role="alert"
          className="min-w-0 shrink-0 border-b border-destructive/20 bg-destructive/10 px-3 py-1.5 text-xs text-failure break-words [overflow-wrap:anywhere]"
        >
          {attachError ?? nativeState?.error}
        </div>
      )}

      <AnnotatedPreviewArea annotations={annotations}>
        {nativeBrowserPreview && mode === "desktop-tunnel" ? (
          <div
            ref={setPreviewHost}
            data-native-browser-preview={tabId}
            className="absolute inset-0 block h-full w-full bg-background"
          />
        ) : (
          <div className="absolute inset-0 grid place-items-center p-6 text-center">
            <div className="w-full max-w-sm">
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-background shadow-sm">
                <Globe2 className="h-6 w-6 text-primary" />
              </div>
              <h2 className="flex items-center justify-center gap-2 text-base font-semibold text-foreground">
                {readiness && <ReadinessDot tone={readiness.tone} />}
                {service ? service.definition.label : "Preview service"}
              </h2>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                {mode === "top-level"
                  ? "Embedded previews are not supported in this browser yet. Open the service in its own tab; it uses a private preview address on your tailnet."
                  : mode === "unsupported"
                    ? "This client cannot preview services from this backend. Open the Orkestrator desktop app, or ask the operator to enable private preview publication."
                    : "Waiting for the service to become available."}
              </p>
              {mode === "top-level" && service && (
                <Button type="button" className="mt-4 gap-2" onClick={openExternally}>
                  <ExternalLink className="h-4 w-4" />
                  Open {service.definition.label}
                </Button>
              )}
            </div>
          </div>
        )}
      </AnnotatedPreviewArea>

      <PreviewSessionImportDialog
        open={confirmingSessionImport}
        applicationPort={service?.definition.applicationPort}
        onOpenChange={setConfirmingSessionImport}
        onConfirm={startSessionImport}
        onCloseAutoFocus={(event) => {
          const opener = dialogOpenerRef.current;
          dialogOpenerRef.current = null;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      />
      {dialog === "register" || dialog === "edit" ? (
        <PreviewServiceDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          onCloseAutoFocus={(event) => {
            const opener = dialogOpenerRef.current;
            dialogOpenerRef.current = null;
            if (!opener?.isConnected) return;
            event.preventDefault();
            opener.focus();
          }}
          environmentId={serviceRef.environmentId}
          environmentType={environment?.environmentType === "local" ? "local" : "containerized"}
          existing={dialog === "edit" ? (service?.definition ?? null) : null}
          onSaved={(definition: PreviewServiceDefinition) => {
            void refreshEnvironment(serviceRef.environmentId, { force: true });
            if (dialog === "register") {
              retarget(
                formatPreviewServiceUri({
                  ...serviceRef,
                  serviceId: definition.serviceId,
                  path: "/",
                }),
              );
            }
          }}
        />
      ) : null}
      {dialog === "settings" && environment && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              label="Loading environment settings…"
              isLoading={LazyEnvironmentSettingsDialog.isLoading}
            />
          }
        >
          <LazyEnvironmentSettingsDialog
            open
            onOpenChange={(open) => !open && setDialog(null)}
            environment={environment}
            onUpdate={(updated) => updateEnvironment(updated.id, updated)}
            onRestart={backendForScope(backendScope).recreateEnvironment}
          />
        </LazyLoadBoundary>
      )}
    </div>
  );
}

/**
 * A link from a terminal or agent that has not been bound to a service yet.
 * The backend interprets it in its source environment; ambiguity produces a
 * choice and an unregistered port produces an explicit registration offer —
 * never a guess based on whichever service happens to own a host port.
 */
function PreviewIntentChooser({
  tabId,
  environmentId,
  data,
  isActive,
  target,
}: ServiceBrowserTabProps & { target: Extract<PreviewTabTarget, { kind: "intent" }> }) {
  const nodeBackend = useScopeBackend();
  // This node's backend (plan item 4001); the command node outside a node scope.
  const backendScope = useScopesWithCommandFallback().scope;
  const retarget = useRetarget(tabId, environmentId);
  const tabStillShows = useTabStillShows(tabId, environmentId);
  const { capabilities, status, services, refreshEnvironment } = useEnvironmentServices(
    target.environmentId,
    isActive,
  );
  const environment = useEnvironmentStore((state) =>
    state.getEnvironmentById(target.environmentId),
  );
  const [resolution, setResolution] = useState<backend.PreviewTargetResolution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const [opening, setOpening] = useState(false);
  const [moving, setMoving] = useState(false);
  const previewScope = useNodeScope();
  const previews = previewScope.store(previewServiceStore);

  useEffect(() => {
    let cancelled = false;
    void previews
      .getState()
      .loadCapabilities()
      .then((loaded) => {
        if (cancelled) return;
        if (!loaded) return;
        return backendForScope(backendScope)
          .resolvePreviewTarget({
            intent: { url: target.url, source: target.source, environmentId: target.environmentId },
          })
          .then((result) => {
            if (cancelled) return;
            if (result.kind === "service") {
              retarget(
                formatPreviewServiceUri({
                  backendInstanceId: loaded.backendInstanceId,
                  environmentId: target.environmentId,
                  serviceId: result.service.definition.serviceId,
                  path: result.path,
                }),
              );
            } else if (result.kind === "manual") {
              retarget(target.url);
            } else {
              setResolution(result);
            }
          });
      })
      .catch((failure: unknown) => {
        if (!cancelled)
          setError(previewErrorFromUnknown(failure)?.message ?? errorMessage(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [backendScope, previews, retarget, target.environmentId, target.source, target.url]);

  const bind = (serviceId: string, path: string) =>
    retarget(
      formatPreviewServiceUri({
        backendInstanceId: capabilities!.backendInstanceId,
        environmentId: target.environmentId,
        serviceId,
        path,
      }),
    );
  /** The tab write after an await: skipped when the tab moved on or closed. */
  const bindIfCurrent = (
    initiated: Pick<BrowserTabData, "url" | "navigationRequestId">,
    serviceId: string,
    path: string,
  ) => {
    if (tabStillShows(initiated)) bind(serviceId, path);
  };

  const path = resolution?.path ?? "/";
  const container =
    (resolution?.kind === "unregistered" && resolution.suggestion.targetKind === "container") ||
    target.source === "container-terminal" ||
    (target.source === "agent-link" && environment?.environmentType === "containerized");
  // An external browser has no desktop gateway session. A remote worktree
  // needs an explicit registration before main can forward its port.
  const remoteDesktop = hasNativeServiceExternalOpen() && !backendOnThisDevice(previewScope);
  // The gateway proxy is no fallback here (an external browser has no gateway
  // session), so say why the combined action cannot run instead of hiding it.
  const externalBlocker =
    !container && remoteDesktop && resolution?.kind === "unregistered"
      ? externalPreviewBlocker(capabilities, resolution.suggestion.scheme, remoteDesktop)
      : null;
  const externalBlockerId = useId();
  const registerAndOpen = async () => {
    if (!capabilities || resolution?.kind !== "unregistered" || opening) return;
    const { suggestion } = resolution;
    const initiated = { url: data.url, navigationRequestId: data.navigationRequestId };
    setOpening(true);
    setError(null);
    try {
      const result = await nodeBackend.registerPreviewService({
        ...suggestion,
        environmentId: target.environmentId,
        label: `port ${suggestion.applicationPort}`,
      });
      if (result.kind !== "definition") throw new Error("Could not register the preview service.");
      const { serviceId } = result.definition;
      void refreshEnvironment(target.environmentId, { force: true });
      // Registration persists even if the browser fails to launch. Leave
      // the tab bound so its Open action retries without registering again,
      // unless the tab was navigated elsewhere while registration ran: that
      // newer target wins. The user still asked for the browser, so open it.
      bindIfCurrent(initiated, serviceId, path);
      await openServiceExternally(
        {
          backendInstanceId: capabilities.backendInstanceId,
          environmentId: target.environmentId,
          serviceId,
          path,
        },
        { scope: previewScope },
      ).catch((failure: unknown) => {
        toast.error("Could not open the preview", {
          description: previewErrorFromUnknown(failure)?.message ?? errorMessage(failure),
        });
      });
    } catch (failure) {
      setError(previewErrorFromUnknown(failure)?.message ?? errorMessage(failure));
    } finally {
      setOpening(false);
    }
  };
  const relocations =
    resolution?.kind === "unregistered"
      ? relocationCandidates(services, resolution.suggestion)
      : [];
  // Port increments are explicit: the user picks which service moved.
  const move = (candidate: PreviewServiceSnapshot, applicationPort: number) => {
    const initiated = { url: data.url, navigationRequestId: data.navigationRequestId };
    setMoving(true);
    setError(null);
    void nodeBackend
      .updatePreviewService(
        candidate.definition.serviceId,
        candidate.definition.definitionRevision,
        { applicationPort },
      )
      .then(() => {
        void refreshEnvironment(target.environmentId, { force: true });
        bindIfCurrent(initiated, candidate.definition.serviceId, path);
      })
      .catch((failure: unknown) =>
        setError(previewErrorFromUnknown(failure)?.message ?? errorMessage(failure)),
      )
      .finally(() => setMoving(false));
  };
  return (
    <div
      className={cn(
        "absolute inset-0 grid place-items-center overflow-auto bg-background p-6",
        !isActive && "hidden",
      )}
    >
      <div className="w-full max-w-md space-y-3 text-sm">
        <h2 className="text-base font-semibold">Open {target.url}</h2>
        {status === "loading" || (!resolution && !error) ? (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Resolving the service in this environment…
          </p>
        ) : null}
        {error && (
          <p role="alert" className="text-failure">
            {error}
          </p>
        )}
        {resolution?.kind === "choose" && (
          <div className="space-y-2">
            <p className="text-muted-foreground">Several services use this port. Choose one:</p>
            {resolution.candidates.map((candidate) => (
              <Button
                key={candidate.definition.serviceId}
                type="button"
                variant="secondary"
                className="w-full justify-start gap-2"
                onClick={() => bind(candidate.definition.serviceId, path)}
              >
                <ReadinessDot tone={serviceReadiness(candidate).tone} />
                {candidate.definition.label} · {candidate.definition.targetKind}:
                {candidate.definition.applicationPort}
              </Button>
            ))}
          </div>
        )}
        {resolution?.kind === "unregistered" && (
          <div className="space-y-2">
            <p className="text-muted-foreground">
              {container
                ? `Port ${resolution.suggestion.applicationPort} inside this environment's container is not a registered preview service.`
                : `Port ${resolution.suggestion.applicationPort} is not registered for this environment.`}
              {resolution.bindHint
                ? " The server prints 0.0.0.0, which is its bind address, not a reachable host."
                : ""}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={opening || moving}
                onClick={() => setRegistering(true)}
              >
                Register port {resolution.suggestion.applicationPort}
              </Button>
              {!container && remoteDesktop && (
                <Button
                  type="button"
                  variant="secondary"
                  className="gap-2"
                  disabled={opening || moving || externalBlocker !== null}
                  aria-describedby={externalBlocker ? externalBlockerId : undefined}
                  onClick={() => void registerAndOpen()}
                >
                  <ExternalLink className="h-4 w-4" />
                  Register and open in browser
                </Button>
              )}
              {!container && !remoteDesktop && (
                <Button
                  type="button"
                  variant="secondary"
                  className="gap-2"
                  onClick={() =>
                    void openLinkExternally({
                      environmentId: target.environmentId,
                      sourceTabId: tabId,
                      url: target.url,
                      scope: previewScope,
                      unresolved: "gateway-proxy",
                    }).catch(logPageOpenFailure)
                  }
                >
                  <ExternalLink className="h-4 w-4" />
                  Open in browser
                </Button>
              )}
            </div>
            {externalBlocker && (
              <p id={externalBlockerId} className="text-xs text-muted-foreground">
                Cannot open this port in your browser from here: {externalBlocker}
              </p>
            )}
            {relocations.length > 0 && (
              <div className="space-y-1 pt-2">
                <p className="text-xs text-muted-foreground">
                  If a server moved here because its usual port was taken, move its service to port{" "}
                  {resolution.suggestion.applicationPort}:
                </p>
                {relocations.map((candidate) => (
                  <Button
                    key={candidate.definition.serviceId}
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="w-full justify-start gap-2"
                    disabled={moving || opening}
                    onClick={() => move(candidate, resolution.suggestion.applicationPort)}
                  >
                    Move {candidate.definition.label} from port{" "}
                    {candidate.definition.applicationPort} to{" "}
                    {resolution.suggestion.applicationPort}
                  </Button>
                ))}
              </div>
            )}
            {services.length > 0 && (
              <div className="space-y-1 pt-2">
                <p className="text-xs text-muted-foreground">Or open a registered service:</p>
                {services.map((candidate) => (
                  <Button
                    key={candidate.definition.serviceId}
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start gap-2"
                    onClick={() => bind(candidate.definition.serviceId, "/")}
                  >
                    <ReadinessDot tone={serviceReadiness(candidate).tone} />
                    {candidate.definition.label} · {candidate.definition.applicationPort}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
        {registering && resolution?.kind === "unregistered" && (
          <PreviewServiceDialog
            open
            onOpenChange={setRegistering}
            environmentId={target.environmentId}
            environmentType={environment?.environmentType === "local" ? "local" : "containerized"}
            suggestion={{
              ...resolution.suggestion,
              label: `port ${resolution.suggestion.applicationPort}`,
            }}
            onSaved={(definition) => {
              void refreshEnvironment(target.environmentId, { force: true });
              bind(definition.serviceId, path);
            }}
          />
        )}
      </div>
    </div>
  );
}
