import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { detectShortcutPlatform, isZoomResetShortcut } from "@/lib/keyboard-shortcuts";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@/lib/native/events";
import { exit, restart } from "@/lib/native/process";
import { getCurrentWindow } from "@/lib/native/window";
import { toast } from "sonner";
import { AppShell } from "@/components/layout";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TerminalProvider } from "@/contexts";
import { useConfigStore } from "@/stores/configStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { setReadCoordinatorConnection } from "@/lib/read-coordinator";
import { connectionListDisconnected, setTransportDisconnected } from "@/lib/transport-connectivity";
import { ConnectionStatusBanner } from "@/components/layout/ConnectionStatusBanner";
import { noteRichContentConnection } from "@/lib/chat/rich-content-reset";
import { COMMAND_SCOPE_SERVICES, startScopeServices } from "@/lib/scope-services";
import { hydrateCommandScopeFromSnapshot } from "@/lib/node-snapshots";
import { Toaster } from "@/components/ui/sonner";
import { ErrorDetailsDialog } from "@/components/errors";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { LazyHostPathPickerDialog } from "@/components/host-path/LazyHostPathPickerDialog";
import { LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { LazyGitHubCliSetup } from "@/components/github/LazyGitHubCliSetup";
import { Checkbox } from "@/components/ui/checkbox";
import {
  checkDocker,
  checkClaudeCli,
  checkClaudeConfig,
  checkGithubCli,
  getAvailableAiCli,
  getGitHubCliStatus,
  setGitHubCliReminderDismissed,
  getConfig,
  syncAllEnvironmentsWithDocker,
  type GitHubCliStatus,
} from "@/lib/backend";
import { useNotificationSoundService } from "@/hooks/useNotificationSoundService";
import { useProjectHomeActivation } from "@/hooks/useProjectHomeActivation";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { MODAL_CONTENT_CLASS_NAME } from "@/components/ui/modal-theme";
import { cn } from "@/lib/utils";
import { pinLayoutRootScroll } from "@/lib/pinned-scroll";
import { useDialogFocusReturn, useDialogFocusReturnGroup } from "@/lib/dialog-focus";
import { Loader2 } from "lucide-react";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { StartupBlockedScopeContext, StartupStatusContext } from "@/contexts/StartupStatusContext";
import {
  clearStartupHandoff,
  startupConnectionList,
  startupMacOsPermissions,
} from "@/lib/startup-handoff";
import type {
  DockerAvailability,
  DockerUnavailableReason,
} from "@orkestrator/protocol/docker-availability";
import {
  LOCAL_CONNECTION_ID,
  connectionDisplayName,
  type ConnectionList,
} from "@orkestrator/protocol/connections";
import {
  hasBlockingMacOsPermissions,
  type MacOsPermissionsStatus,
  type MacOsPrivacySettingsPane,
} from "@orkestrator/protocol/macos-permissions";
import { subscribeToConnections } from "@/lib/connections";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { SshPromptDialog } from "@/components/federation/SshPromptDialog";
import { FederationEffects } from "@/components/federation/FederationEffects";
import {
  loadAlertObserver,
  loadArtifactLiveHost,
  loadBackendVersionReminder,
  loadAgentMailFullNotice,
  loadContainerHostReachabilityNotice,
  loadCoordinatorAccountSwitchNotices,
  loadHostUpdateBanner,
  loadNodeActionRequestsDialog,
  loadNodeSshPromptDialog,
  loadRemoteShellApprovalDialog,
} from "@/lib/window-view-loaders";
import { LazyFileTransfersDialog } from "@/components/federation/LazyFileTransfersDialog";
import { LazyProjectCopyDialog } from "@/components/federation/LazyProjectCopyDialog";
import { LazyCommandHandoverDialog } from "@/components/federation/LazyCommandHandoverDialog";
import { createLogger, formatLogError } from "@/lib/logger";
import {
  CommandNodeScopeProvider,
  NodeScopeProvider,
  useNodeScope,
  WindowScopeProvider,
} from "@/lib/node-scope/providers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { NodeErrorBoundary } from "@/components/federation/NodeErrorBoundary";
import { ScopeSnapshotGate } from "@/components/federation/ScopeSnapshotGate";
import {
  useNodeBootHydration,
  useNodeWorkspaceServices,
  WorkspaceContent,
} from "@/components/layout/WorkspaceContent";
import { commandClient, getWindowScope } from "@/lib/node-scope/app-window-scope";

const log = createLogger("web.app");
const LazyAlertObserver = lazy(loadAlertObserver);
const LazyArtifactLiveHost = lazy(loadArtifactLiveHost);
const LazyBackendVersionReminder = lazy(loadBackendVersionReminder);
const LazyContainerHostReachabilityNotice = lazy(loadContainerHostReachabilityNotice);
const LazyCoordinatorAccountSwitchNotices = lazy(loadCoordinatorAccountSwitchNotices);
const LazyHostUpdateBanner = lazy(loadHostUpdateBanner);
const LazyAgentMailFullNotice = lazy(loadAgentMailFullNotice);
const LazyNodeActionRequestsDialog = lazy(() => loadNodeActionRequestsDialog());
const LazyNodeSshPromptDialog = lazy(loadNodeSshPromptDialog);
const LazyRemoteShellApprovalDialog = lazy(() => loadRemoteShellApprovalDialog());

export const DOCKER_AVAILABILITY_POLL_INTERVAL_MS = 60_000;
export const DOCKER_STARTUP_CONFIRMATION_DELAY_MS = 1_500;
export const HOST_TOOL_STARTUP_CONFIRMATION_DELAY_MS = 250;

type StartupCheckStatus = "checking" | "complete" | "error";

function activeConnectionDisplayName(list: ConnectionList): string | null {
  const activeConnection = list.connections.find(
    (connection) => connection.id === list.activeConnectionId,
  );
  return activeConnection ? connectionDisplayName(activeConnection) : null;
}

function localBackendUnavailableText(list: ConnectionList): string | null {
  return list.activeConnectionId === LOCAL_CONNECTION_ID && list.localAvailable === false
    ? "The Local backend stopped. Restart Orkestrator to recover local work."
    : null;
}

function desktopConnectionScopeSeed(): {
  activeConnectionId: string | null;
  resolved: boolean;
} {
  if (!window.orkestrator?.connections) {
    return { activeConnectionId: null, resolved: true };
  }
  // Read before the first render (UI-performance item 2002), so the first
  // frame already knows whether this window is Local or remote.
  const primed = startupConnectionList();
  if (primed) return { activeConnectionId: primed.activeConnectionId, resolved: true };
  if (window.orkestratorGateway?.desktop && window.orkestratorGateway.baseUrl) {
    return { activeConnectionId: window.orkestratorGateway.baseUrl, resolved: true };
  }
  return { activeConnectionId: null, resolved: false };
}

/**
 * How many consecutive failed probes it takes to confirm a transient Docker
 * outage. Startup keeps the bounded loading state visible for an updater-
 * sensitive missing-binary result; other diagnostics remain non-blocking while
 * confirmation runs. A daemon that was already seen healthy stays available
 * until the confirmation completes.
 */
export const DOCKER_UNAVAILABLE_CONFIRMATIONS = 2;

/**
 * A single daemon probe. It never rejects - the poll would otherwise leave an
 * unhandled rejection behind.
 */
async function probeDocker(
  source: "startup" | "retry" | "poll",
): Promise<DockerAvailability | null> {
  try {
    return await (source === "retry"
      ? checkDocker(undefined, { recheckPath: true })
      : checkDocker());
  } catch (error) {
    log.error("docker.check-failed", { source, error: formatLogError(error) });
    // A failed request says nothing about Docker. In particular, treating an
    // IPC/gateway startup race as `available: false` used to produce both the
    // Docker warning and the AI CLI onboarding dialog after an app upgrade.
    return null;
  }
}

function waitForDockerStartupConfirmation(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, DOCKER_STARTUP_CONFIRMATION_DELAY_MS);
  });
}

function waitForHostToolStartupConfirmation(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, HOST_TOOL_STARTUP_CONFIRMATION_DELAY_MS);
  });
}

function dockerUnavailableMessage(reason: DockerUnavailableReason | null): {
  title: string;
  description: ReactNode;
} {
  if (reason === "permission-denied") {
    return {
      title: "Docker permission required",
      description: (
        <>
          Orkestrator found Docker, but your user account cannot access the Docker daemon. On Linux,
          prefer rootless Docker when available. Otherwise, be aware that Docker group membership
          grants root-level host access. To grant that access, run{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
            sudo usermod -aG docker &quot;$USER&quot;
          </code>
          , then sign out and back in before restarting Orkestrator.
        </>
      ),
    };
  }
  if (reason === "not-installed") {
    return {
      title: "Docker is not installed",
      description:
        "Install Docker to use container environments. You do not need to restart Orkestrator.",
    };
  }
  if (reason === "timed-out") {
    return {
      title: "Docker check timed out",
      description:
        "Docker did not respond within 10 seconds. Check the Docker service and try again.",
    };
  }
  if (reason === "unknown") {
    return {
      title: "Docker is unavailable",
      description:
        "Orkestrator found Docker, but `docker info` failed. Run `docker info` in a terminal for more details, then try again.",
    };
  }
  return {
    title: "Docker is not running",
    description: "Start the Docker service or Docker Desktop, then try again.",
  };
}

// Moved with the workspace content; re-exported for its tests.
export { isEnvironmentContainerAvailable } from "@/components/layout/WorkspaceContent";

// The startup blocker is full-screen rather than a Radix dialog, but should
// read as one: same outline, radius and shadow, lifted onto `card` because
// there is no overlay darkening the page behind it.
const STARTUP_BLOCKER_PANEL_CLASS_NAME = cn(
  "w-full max-w-2xl border p-8",
  MODAL_CONTENT_CLASS_NAME,
  "bg-card",
);

function App() {
  // A stray `scrollIntoView` or `focus()` must not shift the whole window.
  useEffect(() => pinLayoutRootScroll(document), []);
  // The window scope and its command scope are the root of every per-node
  // store and service. Only the command scope exists yet, and nothing reads
  // it until the stores convert, so this mount changes no behaviour.
  return (
    <WindowScopeProvider>
      <CommandNodeScopeProvider>
        <ConnectedApp />
      </CommandNodeScopeProvider>
    </WindowScopeProvider>
  );
}

/**
 * The command scope's effect-only services, in their documented order. It
 * renders nothing: the hooks here subscribe to whole stores (the environment
 * list above all), and a subscription in `ConnectedApp` re-rendered the whole
 * shell on every environment change (efficiency finding R-1). It is rendered
 * as the last child of `ConnectedApp`, so its effects still run after the
 * shell's and before `ConnectedApp`'s own, as when they were called there.
 */
function CommandScopeServices({ scope }: { scope: NodeScope }): null {
  // The command node's workspace services (PR monitoring, activity, setup
  // lifecycle, unread sync): the same list a node in the window's tree runs.
  useNodeWorkspaceServices();
  // Sounds follow backend-owned unread transitions, even when an environment
  // or agent tab is not mounted in the foreground.
  useNotificationSoundService();
  // The command scope's services (`scope-services.ts`), in order: the backend
  // change feed before the store bindings that consume it, and both before
  // anything that reads a backend snapshot; then connectivity, the window's
  // data-saving policy, pane-layout persistence and build completion notes.
  useEffect(() => {
    // Plan item 4003: the command node's last snapshot, read before the first
    // render, fills its stores before anything authoritative can land.
    hydrateCommandScopeFromSnapshot(scope);
    return startScopeServices(scope, COMMAND_SCOPE_SERVICES);
  }, [scope]);
  // Renderer stores are projections of backend-owned queues and pipelines,
  // restored after the services above (`useNodeBootHydration`).
  useNodeBootHydration(scope);
  return null;
}

function ConnectedApp() {
  const zoomLevel = useUIChromeStore((state) => state.zoomLevel);
  const zoomIn = useUIChromeStore((state) => state.zoomIn);
  const zoomOut = useUIChromeStore((state) => state.zoomOut);
  const resetZoom = useUIChromeStore((state) => state.resetZoom);
  const setConfig = useConfigStore((state) => state.setConfig);
  const setConfigError = useConfigStore((state) => state.setError);
  const [dockerAvailable, setDockerAvailable] = useState<boolean | null>(null);
  const [dockerUnavailableReason, setDockerUnavailableReason] =
    useState<DockerUnavailableReason | null>(null);
  const [isCheckingDocker, setIsCheckingDocker] = useState(false);
  const [dockerWarningDismissed, setDockerWarningDismissed] = useState(false);
  const [dockerCheckStatus, setDockerCheckStatus] = useState<StartupCheckStatus>("checking");
  const dockerAvailableRef = useRef<boolean | null>(null);
  const dockerCheckInFlightRef = useRef<Promise<boolean> | null>(null);
  // Main's launch probe, when it found every permission granted: the window
  // starts from it instead of walking the same folders again (UI-performance
  // item 2002). "Check again" still walks.
  // Primed only from a desktop permissions API (`primeStartupHandoff`).
  const [macOsPermissionsHandoff] = useState<MacOsPermissionsStatus | null>(() =>
    startupMacOsPermissions(),
  );
  const [macOsPermissions, setMacOsPermissions] = useState<MacOsPermissionsStatus | null>(() =>
    window.orkestrator?.permissions ? macOsPermissionsHandoff : { supported: false, missing: [] },
  );
  const [isCheckingMacOsPermissions, setIsCheckingMacOsPermissions] = useState(
    Boolean(window.orkestrator?.permissions) && macOsPermissionsHandoff === null,
  );
  // Set while the hand-off stands in for the launch walk; a switch to a
  // remote connection clears it, so returning to Local walks as before.
  const macOsLaunchWalkHandedOffRef = useRef(macOsPermissionsHandoff !== null);
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(
    () => desktopConnectionScopeSeed().activeConnectionId,
  );
  const [activeConnectionName, setActiveConnectionName] = useState<string | null>(() => {
    const primed = startupConnectionList();
    return primed ? activeConnectionDisplayName(primed) : null;
  });
  const [connectionScopeResolved, setConnectionScopeResolved] = useState(
    () => desktopConnectionScopeSeed().resolved,
  );
  const [macOsAdvisoryDismissed, setMacOsAdvisoryDismissed] = useState(false);
  const macOsRefreshGenerationRef = useRef(0);

  // The command scope: its services run in `CommandScopeServices`, rendered
  // last below, so their store subscriptions never re-render this root.
  const commandScope = useNodeScope();
  const [claudeCliAvailable, setClaudeCliAvailable] = useState<boolean | null>(null);
  const [claudeConfigAvailable, setClaudeConfigAvailable] = useState<boolean | null>(null);
  const [githubCliAvailable, setGithubCliAvailable] = useState<boolean | null>(null);
  const [availableAiCli, setAvailableAiCli] = useState<string | null>(null);
  const [hostToolCheckStatus, setHostToolCheckStatus] = useState<StartupCheckStatus>("checking");
  const [isCheckingClaude, setIsCheckingClaude] = useState(false);
  const [githubCliWarningDismissed, setGithubCliWarningDismissed] = useState(false);
  const [githubCliSetupStatus, setGithubCliSetupStatus] = useState<GitHubCliStatus | null>(null);
  // Latched so the dialog stays open, showing the result, once the sign-in it
  // offered has finished.
  const [githubSignInOffered, setGithubSignInOffered] = useState(false);
  const [githubReminderOptOut, setGithubReminderOptOut] = useState(false);
  const [claudeLoginNoticeDismissed, setClaudeLoginNoticeDismissed] = useState(false);
  // The startup notices open on their own, over whatever the user is doing,
  // and have no trigger for Radix to return focus to. Keep the original
  // control until the last overlapping or chained notice closes.
  const startupNoticeFocus = useDialogFocusReturnGroup();
  const dockerWarningFocus = useDialogFocusReturn(startupNoticeFocus);
  const noAiCliFocus = useDialogFocusReturn(startupNoticeFocus);
  const claudeLoginFocus = useDialogFocusReturn(startupNoticeFocus);
  const githubWarningFocus = useDialogFocusReturn(startupNoticeFocus);
  const [localBackendUnavailableMessage, setLocalBackendUnavailableMessage] = useState<
    string | null
  >(() => {
    const primed = startupConnectionList();
    return primed ? localBackendUnavailableText(primed) : null;
  });

  useEffect(() => {
    const connectionsApi = window.orkestrator?.connections;
    if (!connectionsApi) return;
    let active = true;
    const applyConnectionList = (list: ConnectionList) => {
      if (!active) return;
      setActiveConnectionId(list.activeConnectionId);
      setActiveConnectionName(activeConnectionDisplayName(list));
      // Presentation reads are keyed by server identity; a switch resets the
      // command scope's (this list administers the command node)...
      setReadCoordinatorConnection(list.activeConnectionId, getWindowScope().commandScope());
      // ...and pause while that connection is known to be down.
      setTransportDisconnected(
        "desktop-connection",
        connectionListDisconnected(list),
        getWindowScope().commandScope(),
      );
      // So is protected rich transcript content (render caches, artifact reads),
      // noted on the command scope, whose connection this list administers.
      noteRichContentConnection(list.activeConnectionId, getWindowScope().commandScope());
      setConnectionScopeResolved(true);
      setLocalBackendUnavailableMessage(localBackendUnavailableText(list));
    };
    // The list read before the first render applies its side effects (read
    // coordination, transport state) at mount; the live read below follows.
    const primed = startupConnectionList();
    if (primed) applyConnectionList(primed);
    // A pushed list can overtake the initial IPC reply. An older outage
    // must not pause reads again after the desktop announced recovery.
    let receivedConnectionEvent = false;
    const unsubscribeConnections = subscribeToConnections((list) => {
      receivedConnectionEvent = true;
      applyConnectionList(list);
    });
    void connectionsApi
      .list()
      .then((list) => {
        if (!receivedConnectionEvent) applyConnectionList(list);
      })
      .catch(() => {
        if (!active || receivedConnectionEvent) return;
        setActiveConnectionId((current) => current ?? LOCAL_CONNECTION_ID);
        setConnectionScopeResolved(true);
      });
    const unsubscribeUnavailable = commandClient().listenRaw<{ message?: string }>(
      "local-backend-unavailable",
      (payload) => {
        if (!active) return;
        setLocalBackendUnavailableMessage(
          payload.message
            ? `The Local backend stopped: ${payload.message}`
            : "The Local backend stopped. Restart Orkestrator to recover local work.",
        );
      },
    );
    return () => {
      active = false;
      unsubscribeConnections();
      unsubscribeUnavailable();
      setTransportDisconnected("desktop-connection", false);
    };
  }, []);
  // The launch-time answers served this mount; a later one reads live sources.
  useEffect(() => clearStartupHandoff(), []);

  const refreshMacOsPermissions = useCallback(async () => {
    const permissionsApi = window.orkestrator?.permissions;
    if (!permissionsApi) {
      setMacOsPermissions({ supported: false, missing: [] });
      setIsCheckingMacOsPermissions(false);
      return;
    }

    const generation = ++macOsRefreshGenerationRef.current;
    setIsCheckingMacOsPermissions(true);
    try {
      const status = await permissionsApi.getMacOsStatus();
      if (generation !== macOsRefreshGenerationRef.current) return;
      setMacOsPermissions(status);
    } catch (error) {
      log.error("macos-permissions.check-failed", { error: formatLogError(error) });
      if (generation !== macOsRefreshGenerationRef.current) return;
      setMacOsPermissions({
        supported: true,
        missing: [],
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (generation === macOsRefreshGenerationRef.current) {
        setIsCheckingMacOsPermissions(false);
      }
    }
  }, []);
  const isRemoteBackendWindow =
    connectionScopeResolved &&
    activeConnectionId !== null &&
    activeConnectionId !== LOCAL_CONNECTION_ID;
  const macOsProbeFailed = Boolean(macOsPermissions?.error);
  const macOsHasBlockingMissing =
    macOsPermissions !== null && hasBlockingMacOsPermissions(macOsPermissions);
  const macOsHasAdvisoryMissing = Boolean(
    macOsPermissions?.supported &&
    macOsPermissions.missing.some((permission) => permission.id === "full-disk-access"),
  );
  const macOsPermissionsReady =
    isRemoteBackendWindow ||
    (connectionScopeResolved &&
      macOsPermissions !== null &&
      !macOsProbeFailed &&
      (!macOsPermissions.supported ||
        (!macOsHasBlockingMissing && (!macOsHasAdvisoryMissing || macOsAdvisoryDismissed))));
  const showMacOsPermissionGate =
    connectionScopeResolved &&
    !isRemoteBackendWindow &&
    macOsPermissions !== null &&
    (macOsProbeFailed ||
      macOsHasBlockingMissing ||
      (macOsHasAdvisoryMissing && !macOsAdvisoryDismissed));
  // Only a state that needs the user's decision covers the window
  // (UI-performance item 2002, Decision 1). The connection still resolving is
  // a check in progress: the title bar says so, and nothing that needs it can
  // start (`macOsPermissionsReady` is false until it resolves).
  const projectHomeActivation = useProjectHomeActivation(macOsPermissionsReady);

  useEffect(() => {
    if (!window.orkestrator?.permissions) return;
    if (!connectionScopeResolved) return;
    if (isRemoteBackendWindow) {
      macOsLaunchWalkHandedOffRef.current = false;
      return;
    }
    // Main walked these folders moments ago and found them granted; do not
    // walk again before Docker's check. Kept across StrictMode's re-run.
    if (macOsLaunchWalkHandedOffRef.current) return;
    let active = true;
    // Start the external probe after this commit, and fence StrictMode's
    // discarded mount before it can schedule loading state or a host read.
    void Promise.resolve().then(() => {
      if (active) return refreshMacOsPermissions();
    });
    return () => {
      active = false;
      macOsRefreshGenerationRef.current += 1;
    };
  }, [refreshMacOsPermissions, connectionScopeResolved, isRemoteBackendWindow]);

  const refreshDockerAvailability = useCallback(async (source: "startup" | "retry" | "poll") => {
    if (dockerCheckInFlightRef.current) return dockerCheckInFlightRef.current;

    const check = (async () => {
      const previous = dockerAvailableRef.current;
      if (source !== "poll") setDockerCheckStatus("checking");
      let result = await probeDocker(source);

      if (result === null && source === "startup") {
        await waitForDockerStartupConfirmation();
        result = await probeDocker(source);
      }
      if (result === null) {
        setDockerCheckStatus("error");
        return previous === true;
      }

      let available = result.available;
      const firstFailureReason = available ? null : result.reason;

      const publishResult = (next: DockerAvailability) => {
        dockerAvailableRef.current = next.available;
        setDockerAvailable(next.available);
        setDockerUnavailableReason(next.reason);
        if (next.available) setDockerWarningDismissed(false);
      };

      // Keep the established non-blocking startup behavior for daemon and
      // permission diagnostics. A first `not-installed` result is the special
      // updater-sensitive case: confirm it before telling the user a binary
      // that worked in the previous process has disappeared.
      const firstResultWasPublished =
        source === "startup" && (available || result.reason !== "not-installed");
      if (firstResultWasPublished) {
        publishResult(result);
      }

      // A single failed probe is not evidence of an outage. `check_docker`
      // shells out to `docker info` with a 10s timeout and reports any failure
      // - including that timeout - as "unavailable", so a loaded host or a
      // startup race can produce a false negative. Tearing down container-backed
      // UI on one of those is destructive, so confirm transient failures before
      // publishing them. This also includes a first `not-installed` result: an
      // updater relaunch can briefly expose an incomplete host execution
      // environment even though the next launch finds the same binary normally.
      // Durable permission denials and a probe that already consumed its 10s
      // timeout do not benefit from another blocking startup probe.
      for (
        let attempt = 1;
        !available &&
        (previous === true || source === "startup") &&
        result.reason !== "permission-denied" &&
        !(source === "startup" && result.reason === "timed-out") &&
        attempt < DOCKER_UNAVAILABLE_CONFIRMATIONS;
        attempt++
      ) {
        if (source === "startup") await waitForDockerStartupConfirmation();
        const confirmation = await probeDocker(source);
        if (confirmation === null) {
          setDockerCheckStatus("error");
          return previous === true;
        }
        result = confirmation;
        available = result.available;
      }

      // Preserve a diagnostic that the user may already be reading, but never
      // restore the deliberately withheld `not-installed` diagnosis after a
      // confirming probe proves that the Docker binary exists.
      if (!available && firstResultWasPublished && firstFailureReason !== null) {
        result = { available: false, reason: firstFailureReason };
      }

      log.debug("docker.checked", () => ({ source, available }));
      publishResult(result);
      setDockerCheckStatus("complete");

      // Reconcile container identities on startup and when Docker comes back,
      // but not on every healthy poll.
      if (available && previous !== true) {
        try {
          const clearedIds = await syncAllEnvironmentsWithDocker();
          if (clearedIds.length > 0) {
            log.debug("docker.orphans-cleared", () => ({ clearedCount: clearedIds.length }));
          }
        } catch (error) {
          log.error("docker.sync-failed", { error: formatLogError(error) });
          // Non-fatal - Docker-backed controls can still be enabled.
        }
      }

      return available;
    })();

    dockerCheckInFlightRef.current = check;
    try {
      return await check;
    } finally {
      if (dockerCheckInFlightRef.current === check) {
        dockerCheckInFlightRef.current = null;
      }
    }
  }, []);

  // Check Docker availability on startup and sync environments
  useEffect(() => {
    if (!macOsPermissionsReady) return;
    const initDocker = async () => {
      await refreshDockerAvailability("startup");
    };

    void initDocker();
  }, [macOsPermissionsReady, refreshDockerAvailability]);

  // Docker can be started or stopped while Orkestrator remains open. Keep the
  // shared capability state fresh in both directions without overlapping a
  // slow daemon probe.
  useEffect(() => {
    if (!macOsPermissionsReady) return;
    return startCoordinatedPoll({
      resource: "docker-availability",
      intervalMs: DOCKER_AVAILABILITY_POLL_INTERVAL_MS,
      priority: "auxiliary",
      read: () => refreshDockerAvailability("poll"),
      // Docker is the command node's; its outages and reconnects pace the poll.
      scope: commandScope,
    });
  }, [macOsPermissionsReady, refreshDockerAvailability, commandScope]);

  // Host CLI availability is independent of Docker. Run it in parallel with
  // the daemon probe so local worktree workflows receive the same onboarding.
  useEffect(() => {
    if (!macOsPermissionsReady) return;
    let active = true;
    const checkHostTools = async () => {
      setHostToolCheckStatus("checking");
      let results = await Promise.allSettled([
        checkClaudeCli(),
        checkClaudeConfig(),
        checkGithubCli(),
        getAvailableAiCli(),
      ]);

      const firstClaudeCli = results[0]?.status === "fulfilled" ? results[0].value : undefined;
      const firstClaudeConfig = results[1]?.status === "fulfilled" ? results[1].value : undefined;
      const firstGithubCli = results[2]?.status === "fulfilled" ? results[2].value : undefined;
      const firstAiCli = results[3]?.status === "fulfilled" ? results[3].value : undefined;
      const needsConfirmation =
        results.some((result) => result.status === "rejected") ||
        !firstAiCli ||
        firstGithubCli === false ||
        (firstClaudeCli === true && firstClaudeConfig === false);
      if (needsConfirmation) {
        await waitForHostToolStartupConfirmation();
        if (!active) return;
        results = await Promise.allSettled([
          checkClaudeCli(),
          checkClaudeConfig(),
          checkGithubCli(),
          getAvailableAiCli(),
        ]);
      }
      if (!active) return;

      const failures = results.flatMap((result, index) =>
        result.status === "rejected" ? [{ index, reason: result.reason }] : [],
      );
      if (failures.length > 0) {
        for (const failure of failures) {
          log.error("cli-check.failed", {
            check: failure.index + 1,
            error: formatLogError(failure.reason),
          });
        }
        // Unknown is not absent. Keep all definitive fulfilled values, but do
        // not show installation onboarding from an incomplete capability set.
        setHostToolCheckStatus("error");
      } else {
        setHostToolCheckStatus("complete");
      }

      const [claudeCli, claudeConfig, githubCli] = results.map((result) =>
        result.status === "fulfilled" ? result.value : null,
      );
      const aiCli = results[3]?.status === "fulfilled" ? results[3].value : undefined;
      if (typeof claudeCli === "boolean") setClaudeCliAvailable(claudeCli);
      if (typeof claudeConfig === "boolean") setClaudeConfigAvailable(claudeConfig);
      if (typeof githubCli === "boolean") setGithubCliAvailable(githubCli);
      if (typeof aiCli === "string" || aiCli === null) setAvailableAiCli(aiCli);

      if (failures.length === 0) {
        log.debug("cli-check.completed", () => ({ tool: "claude-cli", available: claudeCli }));
        log.debug("cli-check.completed", () => ({
          tool: "claude-config",
          available: claudeConfig,
        }));
        log.debug("cli-check.completed", () => ({ tool: "github-cli", available: githubCli }));
        log.debug("cli-check.completed", () => ({ tool: "ai-cli", selected: aiCli }));
      }
    };
    void checkHostTools();
    return () => {
      active = false;
    };
  }, [macOsPermissionsReady]);

  // Load config from backend on startup
  // This ensures repository configs (including default port mappings) are available
  // before the user opens any dialogs
  useEffect(() => {
    getConfig()
      .then((config) => {
        setConfig(config);
      })
      .catch((error) => {
        log.error("config.load-failed", { error: formatLogError(error) });
        // What waits for the settings can say so, and offer another try.
        setConfigError("The settings could not be loaded");
      });
  }, [setConfig, setConfigError]);

  // Handle retrying Docker check
  const handleRetryDockerCheck = async () => {
    setIsCheckingDocker(true);
    setDockerCheckStatus("checking");
    try {
      await refreshDockerAvailability("retry");
    } finally {
      setIsCheckingDocker(false);
    }
  };

  const handleOpenMacOsSettings = async (pane: MacOsPrivacySettingsPane) => {
    try {
      await window.orkestrator?.permissions?.openMacOsSettings(pane);
    } catch (error) {
      toast.error("Could not open System Settings", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleCloseApp = async () => {
    try {
      await exit(0);
    } catch (error) {
      log.error("exit.failed", { error: formatLogError(error) });
      window.close();
    }
  };

  // Handle retrying CLI checks (Claude, GitHub and the available agent platform)
  const handleRetryClaudeCheck = async () => {
    setIsCheckingClaude(true);
    setHostToolCheckStatus("checking");
    try {
      const [claudeCli, claudeConfig, githubCli, aiCli] = await Promise.all([
        checkClaudeCli(),
        checkClaudeConfig(),
        checkGithubCli(),
        getAvailableAiCli(),
      ]);
      log.debug("cli-check.retried", () => ({ claudeCli, githubCli, aiCli }));
      setClaudeCliAvailable(claudeCli);
      setClaudeConfigAvailable(claudeConfig);
      setGithubCliAvailable(githubCli);
      setAvailableAiCli(aiCli);
      setHostToolCheckStatus("complete");
    } catch (error) {
      log.error("cli-check.retry-failed", { error: formatLogError(error) });
      // The retry controls live in the current warning. Keep that warning
      // reachable and report the transient failure instead of silently
      // unmounting the user's only recovery path.
      setHostToolCheckStatus("complete");
      toast.error("Could not check CLI tools", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setIsCheckingClaude(false);
    }
  };

  // The dialog stays open after a sign-in so the user sees it worked; closing it
  // publishes what the setup found, and remembers a "don't remind me again".
  const handleCloseGithubCliSetup = () => {
    setGithubCliWarningDismissed(true);
    if (githubCliSetupStatus?.installed) setGithubCliAvailable(true);
    if (githubReminderOptOut && !githubCliSetupStatus?.authenticated) {
      void setGitHubCliReminderDismissed(true)
        .then(setConfig)
        .catch((error) => {
          toast.error("Could not save your reminder preference", {
            description: error instanceof Error ? error.message : String(error),
          });
        });
    }
  };

  // Prefer Chromium's real page zoom in Electron. Unlike CSS `zoom`, native page
  // zoom changes the layout viewport as well as the painted pixels, so the app
  // renders at the device pixel ratio rather than being upscaled. Browser
  // clients fall back to CSS `zoom`, which sizes correctly as long as the shell
  // measures itself against its container instead of viewport units.
  useEffect(() => {
    let active = true;
    const rootStyle = document.documentElement.style;
    const applyCssFallback = () => {
      rootStyle.zoom = `${zoomLevel}%`;
    };

    void getCurrentWindow()
      .setZoomFactor(zoomLevel / 100)
      .then((appliedNatively) => {
        if (!active) return;
        // Clear any fallback left over from a client that could not zoom
        // natively; leaving it set would compound with the native factor.
        if (appliedNatively) rootStyle.zoom = "";
        else applyCssFallback();
      })
      .catch((error) => {
        if (!active) return;
        log.warn("zoom.native-failed", { error: formatLogError(error) });
        applyCssFallback();
      });

    return () => {
      active = false;
    };
  }, [zoomLevel]);

  // Surface Claude credential refresh/push failures as a non-blocking toast.
  // The backend de-dupes (only emits after repeated failures or actual push
  // problems), but we also guard against toast spam here.
  const lastCredentialToastAt = useRef(0);
  useEffect(() => {
    const unlisten = listen<{ message: string; kind: string }>(
      "claude-credentials-error",
      (event) => {
        const now = Date.now();
        // Suppress repeated toasts within a 5 minute window.
        if (now - lastCredentialToastAt.current < 5 * 60 * 1000) return;
        lastCredentialToastAt.current = now;

        const title =
          event.payload.kind === "refresh_failed"
            ? "Claude credentials refresh failed"
            : "Failed to sync Claude credentials";
        toast.error(title, {
          description: event.payload.message,
          duration: 10_000,
        });
      },
    );
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  // Listen for menu zoom events from Electron backend
  useEffect(() => {
    const unlisten = listen<string>("menu-zoom", (event) => {
      switch (event.payload) {
        case "in":
          zoomIn();
          break;
        case "out":
          zoomOut();
          break;
        case "reset":
          resetZoom();
          break;
      }
    });

    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [zoomIn, zoomOut, resetZoom]);

  // Global keyboard shortcuts for zoom (CMD+/CMD- on Mac, Ctrl+/Ctrl- on Windows/Linux)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // A focused design canvas can claim its zoom reset in the capture phase.
      if (e.defaultPrevented) return;
      // Handle CMD (Mac) or Ctrl (Windows/Linux) key combinations
      // Require exactly one modifier key (not both)
      const hasModifier = e.metaKey || e.ctrlKey;
      const hasBothModifiers = e.metaKey && e.ctrlKey;
      if (!hasModifier || hasBothModifiers || e.altKey) return;

      // CMD/Ctrl+= or CMD/Ctrl++ (zoom in)
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        zoomIn();
        return;
      }

      // CMD/Ctrl+- (zoom out)
      if (e.key === "-") {
        e.preventDefault();
        zoomOut();
        return;
      }

      // CMD/Ctrl+0 (reset zoom); ⌃0 on macOS selects the last tab instead.
      if (isZoomResetShortcut(e, detectShortcutPlatform())) {
        e.preventDefault();
        resetZoom();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [zoomIn, zoomOut, resetZoom]);

  // Derived state for dialog visibility - makes conditions easier to read
  // When Docker is down, let its outage warning lead; host-tool onboarding is
  // shown after the user chooses to continue without containers.
  const hostToolWarningsVisible =
    (dockerCheckStatus === "error" && dockerAvailable === null) ||
    dockerAvailable === true ||
    (dockerAvailable === false && dockerWarningDismissed);

  const isCheckingCliTools = hostToolWarningsVisible && hostToolCheckStatus === "checking";

  // The backend's AI CLI selection covers every agent platform, including the
  // managed ones (Cursor, Grok, Pi) the per-CLI checks here do not probe.
  const noAiCliAvailable =
    hostToolWarningsVisible && hostToolCheckStatus === "complete" && availableAiCli === null;

  // A missing Claude login only affects Claude sessions, so the notice never
  // blocks the app: it can be dismissed and every other platform keeps working.
  const showClaudeLoginNotice =
    hostToolWarningsVisible &&
    hostToolCheckStatus === "complete" &&
    claudeCliAvailable === true &&
    claudeConfigAvailable === false &&
    !claudeLoginNoticeDismissed;

  // Orkestrator installs its own gh with the agent CLIs, so a missing one is
  // rare; a signed-out one is the usual reason GitHub features do not work.
  // Either is offered at startup unless the user asked not to be reminded.
  useEffect(() => {
    if (hostToolCheckStatus !== "complete" || githubCliAvailable === null) return;
    if (githubCliSetupStatus) return;
    let active = true;
    void getGitHubCliStatus()
      .then((status) => {
        if (!active) return;
        setGithubCliSetupStatus(status);
        const needsSetup = !status.installed || (!status.authenticated && status.canSignIn);
        if (needsSetup && !status.reminderDismissed) setGithubSignInOffered(true);
      })
      .catch((error) => log.warn("github-cli.status-failed", { error: formatLogError(error) }));
    return () => {
      active = false;
    };
  }, [hostToolCheckStatus, githubCliAvailable, githubCliSetupStatus]);

  const showGithubWarning =
    hostToolWarningsVisible &&
    hostToolCheckStatus === "complete" &&
    typeof availableAiCli === "string" &&
    !showClaudeLoginNotice &&
    githubSignInOffered &&
    !githubCliWarningDismissed;
  const githubCliMissing = githubCliSetupStatus
    ? !githubCliSetupStatus.installed
    : githubCliAvailable === false;

  const dockerWarning = dockerUnavailableMessage(dockerUnavailableReason);

  // Checks in progress are a title-bar status, not an overlay (UI-performance
  // item 2002, LA-1): the shell stays usable and every action that needs the
  // answer refuses until it arrives. A remote window is mostly waiting on the
  // server connection, so it says that instead of naming Docker.
  const startupStatus = !connectionScopeResolved
    ? "Starting…"
    : !isRemoteBackendWindow && macOsPermissions === null
      ? "Checking macOS file access…"
      : macOsPermissionsReady && dockerCheckStatus === "checking" && dockerAvailable === null
        ? isRemoteBackendWindow
          ? `Connecting to ${activeConnectionName ?? "remote machine"}…`
          : "Checking Docker…"
        : isCheckingCliTools
          ? "Checking CLI tools…"
          : null;

  const shell = (
    <FederationProvider>
      <TooltipProvider>
        <TerminalProvider>
          <DockerAvailabilityProvider
            available={dockerAvailable === true}
            ready={dockerAvailable !== null || dockerCheckStatus === "error"}
            checkFailed={dockerAvailable === null && dockerCheckStatus === "error"}
          >
            <StartupBlockedScopeContext.Provider
              value={macOsPermissionsReady ? null : commandScope}
            >
              <StartupStatusContext.Provider value={startupStatus}>
                <AppShell>
                  {localBackendUnavailableMessage && (
                    <div
                      role="alert"
                      className="fixed inset-x-4 top-4 z-[90] flex items-center justify-between gap-4 rounded-lg border border-failure/40 bg-failure/10 backdrop-blur-sm backdrop-brightness-10 px-4 py-3 text-sm text-failure shadow-xl"
                    >
                      <span>{localBackendUnavailableMessage}</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void restart().catch((error) => {
                            toast.error("Could not restart Orkestrator", {
                              description: error instanceof Error ? error.message : String(error),
                            });
                          });
                        }}
                      >
                        Restart Orkestrator
                      </Button>
                    </div>
                  )}
                  {/* The command node's own workspace: the same content a node in the
                  window's tree renders, in its own scope (report §5.2). */}
                  <NodeScopeProvider scope={commandScope}>
                    <NodeErrorBoundary nodeId={commandScope.nodeId} machine="This machine">
                      <ScopeSnapshotGate machine="This machine">
                        <WorkspaceContent
                          projectHomeActivation={projectHomeActivation}
                          startAllowed={macOsPermissionsReady}
                          dockerAvailable={dockerAvailable}
                        />
                      </ScopeSnapshotGate>
                    </NodeErrorBoundary>
                  </NodeScopeProvider>
                </AppShell>
                {/* Outside AppShell's content host, which is hidden while another
                node's workspace is shown: the banner follows the shown node. The
                Local backend's own alert replaces it only for this machine. */}
                <ConnectionStatusBanner
                  commandNoticeReplaced={Boolean(localBackendUnavailableMessage)}
                />
              </StartupStatusContext.Provider>
            </StartupBlockedScopeContext.Provider>
          </DockerAvailabilityProvider>
          <Toaster />
          {/* The window's single live interactive-artifact host, owned outside every transcript. */}
          <LazyLoadBoundary>
            <LazyArtifactLiveHost />
          </LazyLoadBoundary>
          <ErrorDetailsDialog />
          <LazyHostPathPickerDialog />
          <LazyLoadBoundary>
            <LazyContainerHostReachabilityNotice />
          </LazyLoadBoundary>
          <LazyLoadBoundary>
            <LazyBackendVersionReminder />
            <LazyHostUpdateBanner />
            <LazyAgentMailFullNotice />
          </LazyLoadBoundary>

          {macOsPermissionsReady && dockerCheckStatus === "error" && dockerAvailable === null && (
            <div
              role="alert"
              className="fixed inset-x-4 bottom-4 z-[90] flex items-center justify-between gap-4 rounded-lg border border-border bg-popover/95 px-4 py-3 text-sm text-popover-foreground shadow-xl backdrop-blur-sm"
            >
              <span>
                Orkestrator could not check Docker availability. Container actions remain disabled
                until the check succeeds.
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRetryDockerCheck}
                disabled={isCheckingDocker}
              >
                {isCheckingDocker ? "Checking..." : "Check Docker again"}
              </Button>
            </div>
          )}

          {/* macOS privacy access is resolved before any Docker probe starts. */}
          {showMacOsPermissionGate && (
            <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background px-6">
              {macOsProbeFailed ? (
                <div className={STARTUP_BLOCKER_PANEL_CLASS_NAME}>
                  <div className="mb-6">
                    <p className="mb-2 text-xs font-semibold tracking-widest text-primary uppercase">
                      Setup needed
                    </p>
                    <h1 className="text-2xl font-semibold">Could not check macOS file access</h1>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">
                      {macOsPermissions.error}
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      type="button"
                      onClick={() => void refreshMacOsPermissions()}
                      disabled={isCheckingMacOsPermissions}
                    >
                      {isCheckingMacOsPermissions ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Checking...
                        </>
                      ) : (
                        "Check again"
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        void restart().catch((error) => {
                          toast.error("Could not restart Orkestrator", {
                            description: error instanceof Error ? error.message : String(error),
                          });
                        });
                      }}
                    >
                      Restart app
                    </Button>
                  </div>
                </div>
              ) : (
                <div className={STARTUP_BLOCKER_PANEL_CLASS_NAME}>
                  <div className="mb-6">
                    <p className="mb-2 text-xs font-semibold tracking-widest text-primary uppercase">
                      {macOsHasBlockingMissing ? "Setup required" : "Recommended setup"}
                    </p>
                    <h1 className="text-2xl font-semibold">macOS file access</h1>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">
                      {macOsHasBlockingMissing
                        ? "Grant the missing folder, Photos, and Media access before continuing so agents can search your home directory without interrupting their work with macOS privacy prompts."
                        : "Full Disk Access is strongly recommended for searches that begin at the filesystem root. You can grant it now or continue and add it later."}
                    </p>
                  </div>

                  <ul className="mb-6 space-y-2" aria-label="Missing macOS permissions">
                    {macOsPermissions.missing.map((permission) => (
                      <li
                        key={permission.id}
                        className="flex items-center justify-between gap-4 rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3"
                      >
                        <span className="font-medium">{permission.label}</span>
                        <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                          {permission.id === "full-disk-access" ? "Recommended" : "Required"}
                        </span>
                      </li>
                    ))}
                  </ul>

                  <p className="mb-5 text-sm leading-6 text-muted-foreground">
                    In System Settings, enable Orkestrator in the indicated Privacy &amp; Security
                    panes, then return here and check again. Full Disk Access is never granted by a
                    prompt: add Orkestrator manually. macOS may require an app restart before a new
                    Full Disk Access grant takes effect.
                  </p>

                  <div className="flex flex-wrap justify-end gap-2">
                    {macOsPermissions.missing.some(
                      (permission) => permission.settingsPane === "files-and-folders",
                    ) && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleOpenMacOsSettings("files-and-folders")}
                      >
                        Open Files &amp; Folders settings
                      </Button>
                    )}
                    {macOsPermissions.missing.some(
                      (permission) => permission.settingsPane === "full-disk-access",
                    ) && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleOpenMacOsSettings("full-disk-access")}
                      >
                        Open Full Disk Access settings
                      </Button>
                    )}
                    {macOsPermissions.missing.some(
                      (permission) => permission.settingsPane === "photos",
                    ) && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleOpenMacOsSettings("photos")}
                      >
                        Open Photos settings
                      </Button>
                    )}
                    {macOsPermissions.missing.some(
                      (permission) => permission.settingsPane === "media-library",
                    ) && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void handleOpenMacOsSettings("media-library")}
                      >
                        Open Media Library settings
                      </Button>
                    )}
                    <Button
                      type="button"
                      onClick={() => void refreshMacOsPermissions()}
                      disabled={isCheckingMacOsPermissions}
                    >
                      {isCheckingMacOsPermissions ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Checking...
                        </>
                      ) : (
                        "Check again"
                      )}
                    </Button>
                    {!macOsHasBlockingMissing && macOsHasAdvisoryMissing && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setMacOsAdvisoryDismissed(true)}
                      >
                        Continue without Full Disk Access
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        void restart().catch((error) => {
                          toast.error("Could not restart Orkestrator", {
                            description: error instanceof Error ? error.message : String(error),
                          });
                        });
                      }}
                    >
                      Restart app
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Docker not available dialog */}
          <AlertDialog
            open={dockerAvailable === false && !dockerWarningDismissed}
            onOpenChange={(open) => {
              if (!open) setDockerWarningDismissed(true);
            }}
          >
            <AlertDialogContent
              {...dockerWarningFocus}
              className={Z_FULLSCREEN_DIALOG}
              overlayClassName={Z_FULLSCREEN_DIALOG}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>{dockerWarning.title}</AlertDialogTitle>
                <AlertDialogDescription>
                  {dockerWarning.description}
                  <br />
                  <br />
                  Container functionality is currently disabled. You can continue using local
                  worktree environments while Docker is unavailable. Orkestrator will check again
                  automatically every 60 seconds. Docker is available from{" "}
                  <a
                    href="https://docker.com"
                    className="text-primary underline"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    docker.com
                  </a>
                  .
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <Button
                  variant="outline"
                  onClick={handleRetryDockerCheck}
                  disabled={isCheckingDocker}
                >
                  {isCheckingDocker ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Checking...
                    </>
                  ) : (
                    "Check again"
                  )}
                </Button>
                <AlertDialogAction onClick={() => setDockerWarningDismissed(true)}>
                  Continue without Docker
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* AI CLI not installed dialog - shows only when no agent platform is available */}
          <AlertDialog open={noAiCliAvailable}>
            <AlertDialogContent
              {...noAiCliFocus}
              className={Z_FULLSCREEN_DIALOG}
              overlayClassName={Z_FULLSCREEN_DIALOG}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>AI CLI required</AlertDialogTitle>
                {/* A block of commands is not valid inside the description's own <p>. */}
                <AlertDialogDescription asChild>
                  <div>
                    No compatible AI CLI is installed on your system. Orkestrator AI requires Claude
                    Code, Codex, or OpenCode to create and manage AI-powered development
                    environments.
                    <br />
                    <br />
                    <strong>Option 1: Install Claude Code (recommended)</strong>
                    <pre className="my-2 rounded bg-muted p-2 text-sm font-mono">
                      curl -fsSL https://claude.ai/install.sh | bash
                    </pre>
                    Then run <code className="rounded bg-muted px-1 font-mono">claude</code> to
                    complete the setup.
                    <br />
                    <br />
                    <strong>Option 2: Install Codex</strong>
                    <pre className="my-2 rounded bg-muted p-2 text-sm font-mono">
                      npm install -g @openai/codex
                    </pre>
                    <br />
                    <br />
                    <strong>Option 3: Install OpenCode</strong>
                    <pre className="my-2 rounded bg-muted p-2 text-sm font-mono">
                      curl -fsSL https://opencode.ai/install | bash
                    </pre>
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <Button
                  variant="outline"
                  onClick={handleRetryClaudeCheck}
                  disabled={isCheckingClaude}
                >
                  {isCheckingClaude ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Checking...
                    </>
                  ) : (
                    "Retry"
                  )}
                </Button>
                <Button onClick={handleCloseApp}>Close application</Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Claude Code not logged in notice - non-blocking, dismissible; other platforms keep working */}
          <AlertDialog open={showClaudeLoginNotice}>
            <AlertDialogContent
              {...claudeLoginFocus}
              className={Z_FULLSCREEN_DIALOG}
              overlayClassName={Z_FULLSCREEN_DIALOG}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>Claude Code is not logged in</AlertDialogTitle>
                {/* A block of commands is not valid inside the description's own <p>. */}
                <AlertDialogDescription asChild>
                  <div>
                    Claude Code is installed but you haven't logged in yet. Claude sessions will not
                    start until you do; other agent platforms keep working.
                    <br />
                    <br />
                    Run the following command in your terminal:
                    <pre className="my-2 rounded bg-muted p-2 text-sm font-mono">claude</pre>
                    This will open a browser window to authenticate with your Anthropic account.
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <Button
                  variant="outline"
                  onClick={handleRetryClaudeCheck}
                  disabled={isCheckingClaude}
                >
                  {isCheckingClaude ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Checking...
                    </>
                  ) : (
                    "Retry"
                  )}
                </Button>
                <AlertDialogAction onClick={() => setClaudeLoginNoticeDismissed(true)}>
                  Continue without Claude
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* GitHub CLI setup dialog - non-blocking, dismissible; signs in gh */}
          <AlertDialog open={showGithubWarning}>
            <AlertDialogContent
              {...githubWarningFocus}
              className={Z_FULLSCREEN_DIALOG}
              overlayClassName={Z_FULLSCREEN_DIALOG}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {githubCliMissing ? "GitHub CLI not found" : "Sign in to GitHub"}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {githubCliMissing
                    ? "The GitHub CLI (gh) is not installed on your system. While not required, it enables features like PR detection and GitHub integration."
                    : "Orkestrator uses the GitHub CLI for PR detection, reviews and cloning private repositories. While not required, sign in to use them."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <LazyGitHubCliSetup onStatusChange={setGithubCliSetupStatus} />
              <AlertDialogFooter>
                {githubCliSetupStatus?.authenticated ? null : (
                  <label className="mr-auto flex items-center gap-2 text-sm text-muted-foreground">
                    <Checkbox
                      checked={githubReminderOptOut}
                      onCheckedChange={(checked) => setGithubReminderOptOut(checked === true)}
                    />
                    Don&apos;t remind me again
                  </label>
                )}
                <AlertDialogAction onClick={handleCloseGithubCliSetup}>
                  {githubCliMissing
                    ? "Continue without GitHub CLI"
                    : githubCliSetupStatus?.authenticated
                      ? "Done"
                      : "Not now"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </TerminalProvider>
        {/* Multi-machine prompts and effects belong to the window. */}
        <SshPromptDialog />
        <FederationEffects />
        <Suspense fallback={null}>
          <LazyNodeActionRequestsDialog />
        </Suspense>
        <Suspense fallback={null}>
          <LazyRemoteShellApprovalDialog />
        </Suspense>
        <LazyLoadBoundary>
          <LazyAlertObserver />
          <LazyCoordinatorAccountSwitchNotices />
          {/* SSH prompts from this node's own tunnels to the nodes it commands. */}
          <LazyNodeSshPromptDialog />
        </LazyLoadBoundary>
        <LazyProjectCopyDialog />
        <LazyFileTransfersDialog />
        <LazyCommandHandoverDialog />
      </TooltipProvider>
    </FederationProvider>
  );
  return (
    <>
      {shell}
      <CommandScopeServices scope={commandScope} />
    </>
  );
}

export default App;
