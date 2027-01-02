import type { Terminal } from "@xterm/xterm";
import {
  bindOsc52ClipboardGestures,
  suppressBackgroundOsc52Clipboard,
  suppressOsc52Clipboard,
} from "@/lib/terminal-osc52";
import { useEffect, useMemo, useRef, useCallback, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { writeText } from "@/lib/native/clipboard";
import { createTerminalTargetIdentity } from "@/hooks/terminal-target-identity";
import { useTerminal } from "@/hooks/useTerminal";
import { useTerminalSizeClaim } from "./use-terminal-size-claim";
import { useHiddenTerminalWrites } from "./use-hidden-terminal-writes";
import { useTerminalOpenSeed } from "./use-terminal-open-seed";
import { useAgentState } from "@/hooks/useAgentState";
import { useClipboardImagePaste } from "@/hooks/useClipboardImagePaste";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { shouldPublishTerminalGeometry } from "@/lib/terminal-geometry-owner";
import { TerminalResizeCoalescer } from "@/lib/terminal-resize-coalescer";
import { afterTerminalFontLoads, remeasureTerminalFont } from "@/lib/terminal-fonts";
import { createXtermTerminal } from "@/lib/terminal-xterm";
import { escapePathForTerminalInput, handleTerminalPaste } from "@/lib/terminal-paste";
import {
  terminalSessionStore,
  useTerminalSessionStore,
  createSessionKey,
  useConfigStore,
  usePaneLayoutStore,
  useEnvironmentStore,
} from "@/stores";
import { useAgentActivityStore } from "@/stores/agentActivityStore";
import { sessionStore, useSessionStore } from "@/stores/sessionStore";
import {
  useTerminalPortalStore,
  createTerminalKey,
  type PersistentTerminalData,
} from "@/stores/terminalPortalStore";
import { cn } from "@/lib/utils";
import { backendForScope } from "@/lib/backend/scope-backend";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import type { TabType } from "@/contexts";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  DEFAULT_TERMINAL_SCROLLBACK,
  ROOT_TERMINAL_USER,
  resolveTerminalBackgroundColor,
} from "@/constants/terminal";
import { serializeLegacyTerminalBuffer } from "./legacy-terminal-buffer";
import {
  stripAnsi,
  tabTypeToSessionType,
  detectContainerSetupReadiness,
  SETUP_DONE_OSC_ID,
  SETUP_DONE_OSC_DATA,
  SETUP_FAILED_OSC_DATA,
  SETUP_DONE_PRINTF_CMD,
  SETUP_FAILED_PRINTF_CMD,
} from "@/lib/terminal-utils";
import {
  forceTerminalVisibilityRedraw,
  hasLayoutBox,
  shouldTriggerEnvironmentVisibilityRedraw,
} from "./persistent-terminal-redraw";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ComposeBar, type ImageAttachment } from "@/components/terminal/ComposeBar";
import { TerminalWarningBanner } from "@/components/terminal/TerminalWarningBanner";
import { TerminalDisconnectedBanner } from "@/components/terminal/TerminalDisconnectedBanner";
import { toast } from "sonner";
import { restartLaunchedTerminal } from "./restart-launched-terminal";
import { ADDRESS_ALL_REVIEW_PROMPT } from "@orkestrator/protocol/git-workflow-prompts";
import { interactionModePreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import { buildAgentLaunchCommand } from "@/lib/agent-launch-command";
import { isKeyboardShortcutsShortcut } from "@/lib/keyboard-shortcuts";
import { MobileTerminalKeyBar, resolveTerminalKeyData } from "./MobileTerminalKeyBar";
import { FindBar } from "@/components/ui/find-bar";
import { TerminalHistoryPanel } from "./TerminalHistoryPanel";
import { isTerminalFindShortcut, useTerminalFind } from "./use-terminal-find";
import { TerminalCornerToolbar, useTerminalCornerHover } from "./TerminalCornerToolbar";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("terminal");
const setupLog = createLogger("terminal.setup");

// Threshold for detecting intermediate/cleared buffer state during React mount cycles.
// If new buffer is less than 50% of stored buffer size, it likely represents a cleared
// or intermediate state that shouldn't overwrite the valid stored content.
const BUFFER_SIZE_THRESHOLD = 0.5;
// A persistent buffer normally resolves almost immediately. Keep enough
// replacement-session output to bridge a slow storage read, but never retain an
// unbounded second copy of a noisy terminal while that read is hung.
const MAX_PENDING_DURABLE_REPLAY_BYTES = 1024 * 1024;
const TERMINAL_BOOTSTRAP_DELAY_MS = 300;
const TERMINAL_BOOTSTRAP_MAX_ATTEMPTS = 3;
// A connection can fail while the desktop event stream or backend process is
// recovering. Give the same target a small bounded retry budget, with backoff,
// without returning to the unbounded isConnecting-driven loop this gate
// replaced.
const TERMINAL_CONNECT_MAX_ATTEMPTS = 3;
const TERMINAL_CONNECT_RETRY_BASE_MS = 250;
// A terminal that has lost its PTY still renders its replayed scrollback and
// still takes focus, so nothing distinguishes it from a working one until the
// user types. Say so — but only once the connection machinery has stopped
// trying, so an ordinary slow attach does not flash a failure at the user.
const TERMINAL_DISCONNECTED_NOTICE_DELAY_MS = 3000;
/** Quiet period before a launched tab with no live shell gets a new one. */
const LAUNCHED_TERMINAL_RESTART_DELAY_MS = 1_250;
// Backoff for re-listing an environment's persisted sessions. Retrying rather
// than falling open matters: proceeding without an authoritative snapshot would
// create a duplicate persistent session for a tab that already has one.
const SESSION_SNAPSHOT_RETRY_BASE_MS = 250;
const SESSION_SNAPSHOT_RETRY_MAX_MS = 5000;
const terminalInputDisposables = new WeakMap<object, { dispose: () => void }>();

/**
 * Fits the terminal to its pane, unless the pane is not laid out (see
 * `hasLayoutBox`); its resize observer fits it once it is. Returns whether it
 * fitted.
 */
function fitToLaidOutPane(fitAddon: { fit: () => void }, wrapper: HTMLElement | null): boolean {
  if (!hasLayoutBox(wrapper)) return false;
  fitAddon.fit();
  return true;
}

type ReplayMetadata = {
  preserveExisting: boolean;
  append?: boolean;
  historyTruncated?: boolean;
  historyGap?: boolean;
  degraded?: "snapshot-error" | "truncated";
  error?: string;
};

type PendingDurableReplay = {
  chunks: Uint8Array[];
  byteLength: number;
  overflowed: boolean;
};

interface PersistentTerminalProps {
  /** Pre-created terminal data from portal store */
  terminalData: PersistentTerminalData;
  tabId: string;
  tabType: TabType;
  containerId: string | null;
  environmentId: string;
  /** Whether this environment is currently shown in the app */
  isEnvironmentVisible: boolean;
  isActive: boolean;
  isFirstTab: boolean;
  initialPrompt?: string;
  initialCommands?: string[];
  isReviewTab?: boolean;
  initialAgentModel?: string;
  initialReasoningEffort?: string;
  initialFastMode?: boolean;
  paneId: string;
  isSetupTab?: boolean;
  backendManagedTerminal?: boolean;
  backendTerminalSessionId?: string;
  onReady?: (payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => void;
  onSetupComplete?: (payload: { persistSetupComplete: boolean }) => void;
  onWrite?: (write: (data: string) => Promise<void>) => void;
}

// A retained xterm keeps its parsed output across attachments. An opened
// xterm may still be empty while its saved history loads.
const terminalsWithOutput = new WeakSet<Terminal>();

// The buffer last saved for each xterm, so a capture that finds the same
// buffer for the same persistent session does not upload it again: the
// capture below runs on every re-run of its effect, and a terminal painted
// early (the open_environment seed) already has content when its session id
// arrives (ui-performance 3004, PL-5).
const savedTerminalBuffers = new WeakMap<Terminal, { persistentId: string; buffer: string }>();

/**
 * PersistentTerminal component - handles PTY connection for a pre-created xterm.js Terminal.
 *
 * This component:
 * - Receives a pre-created Terminal instance (doesn't create its own)
 * - Attaches the terminal to DOM only once
 * - Survives pane moves without destruction
 */
export function PersistentTerminal({
  terminalData,
  tabId,
  tabType,
  containerId,
  environmentId,
  isEnvironmentVisible,
  isActive,
  isFirstTab,
  initialPrompt,
  initialCommands,
  isReviewTab = false,
  initialAgentModel,
  initialReasoningEffort,
  initialFastMode,
  paneId,
  isSetupTab,
  backendManagedTerminal = false,
  backendTerminalSessionId,
  onReady,
  onSetupComplete,
  onWrite,
}: PersistentTerminalProps) {
  // This node's backend (plan item 4001); the command node outside a node scope.
  const backendScope = useScopesWithCommandFallback().scope;
  const isMobile = useMediaQuery("(max-width: 767px)");
  // Mirrored into a ref so the focus effect below can read the current
  // viewport without listing isMobile as a dependency: crossing the
  // breakpoint must not re-fire focus on an already-active terminal.
  const isMobileRef = useRef(isMobile);
  const terminalRef = useRef<HTMLDivElement>(null);
  const writeRef = useRef<(data: string) => Promise<void>>(() => Promise.resolve());
  const [isEnvironmentReady, setIsEnvironmentReady] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [isComposeBarOpen, setIsComposeBarOpen] = useState(false);
  const [replayWarning, setReplayWarning] = useState<string | null>(null);
  const [bootstrapWarning, setBootstrapWarning] = useState<string | null>(null);
  // Dismissal is remembered as the exact message that was dismissed, not as a
  // boolean, and each warning slot keeps its own record.
  //
  // Clearing the warning state instead would only hide the banner until the
  // next time the same condition is observed. A truncated backend ring is a
  // property of the buffer rather than a one-off event, so every snapshot
  // reconciliation — on reconnect, and on any revision or generation gap —
  // re-raises the identical message and would re-open a banner the user had
  // already closed. Comparing the text means a *different* degradation still
  // surfaces, while the one that was dismissed stays dismissed.
  const [dismissedReplayWarning, setDismissedReplayWarning] = useState<string | null>(null);
  const [dismissedBootstrapWarning, setDismissedBootstrapWarning] = useState<string | null>(null);
  const composeBarOpenRef = useRef(false); // Ref for synchronous access in key handler
  const dataBufferRef = useRef<string>("");
  const setupCompleteRef = useRef(false);
  const workspaceReadySignaledRef = useRef(false);
  const bootstrapRequestedForSessionRef = useRef<string | null>(null);
  // A failed attachment leaves the hook disconnected. Remember the exact
  // target and its bounded retry budget so the fallback effect does not turn a
  // settled failure into a tight renderer/backend loop. A new session or target
  // gets a different key and is still allowed an immediate attempt.
  const connectionAttemptTargetRef = useRef<string | null>(null);
  const connectionAttemptCountRef = useRef(0);
  const connectionAttemptInFlightRef = useRef<symbol | null>(null);
  const connectionRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [connectionAttemptSettledRevision, setConnectionAttemptSettledRevision] = useState(0);
  // Render-visible, not a ref: the redraw effect below is a different effect
  // from the one that moves the DOM node, so a ref mutation would not schedule
  // it. A pane move that changes `paneId` without remounting re-runs only the
  // attachment effect, and the forced redraw would silently never fire.
  const [domReattachCount, setDomReattachCount] = useState(0);
  const handledDomReattachRef = useRef(0);
  const pendingDurableReplayRef = useRef<PendingDurableReplay | null>(null);
  const persistentBufferLoadPendingRef = useRef(false);
  const initialLaunchOptionsRef = useRef({
    model: initialAgentModel,
    reasoningEffort: initialReasoningEffort,
    fastMode: initialFastMode,
  });
  const initialLaunchOptionsPendingRef = useRef(
    Boolean(initialAgentModel || initialReasoningEffort || typeof initialFastMode === "boolean"),
  );
  const initialLaunchModel = initialLaunchOptionsRef.current.model;
  const initialLaunchReasoningEffort = initialLaunchOptionsRef.current.reasoningEffort;
  const clearTabInitialAgentOptions = usePaneLayoutStore(
    (state) => state.clearTabInitialAgentOptions,
  );
  const retireSetupTabMarker = usePaneLayoutStore((state) => state.retireSetupTabMarker);
  const previousContainerIdRef = useRef<string>(containerId);
  // Initialize with current paneId so first mount doesn't trigger false paneChanged
  const previousPaneIdRef = useRef<string>(paneId);
  // Track if this is the first mount for this effect
  const isFirstMountRef = useRef<boolean>(true);
  // Track if initial buffer restoration has completed - prevents cleanup from overwriting buffer during mount cycle
  const initialRestorationCompleteRef = useRef<boolean>(false);

  useEffect(() => {
    isMobileRef.current = isMobile;
  }, [isMobile]);

  const acknowledgeInitialLaunchOptions = useCallback(() => {
    if (!initialLaunchOptionsPendingRef.current) return;
    initialLaunchOptionsPendingRef.current = false;
    clearTabInitialAgentOptions(tabId, environmentId);
  }, [clearTabInitialAgentOptions, environmentId, tabId]);

  // Get terminal appearance settings from config
  const terminalAppearance =
    useConfigStore((state) => state.config.global.terminalAppearance) ||
    DEFAULT_TERMINAL_APPEARANCE;
  const terminalBackgroundColor = resolveTerminalBackgroundColor(
    terminalAppearance.backgroundColor,
  );
  const terminalScrollback =
    useConfigStore((state) => state.config.global.terminalScrollback) ??
    DEFAULT_TERMINAL_SCROLLBACK;

  // Create a container-scoped session key
  // For local environments (containerId is null), use environmentId to ensure uniqueness
  const sessionKey = createSessionKey(containerId, tabId, environmentId);
  const agentActivityState = useAgentActivityStore((state) => state.tabStates[tabId] ?? "idle");

  // Session persistence, on this terminal's node (plan item 3010).
  const terminalSessions = useNodeScope().store(terminalSessionStore);
  const persistentSessions = useNodeScope().store(sessionStore);
  const existingSession = useTerminalSessionStore((state) => state.sessions.get(sessionKey));
  const setSession = useTerminalSessionStore((state) => state.setSession);
  const setSerializedBuffer = useTerminalSessionStore((state) => state.setSerializedBuffer);
  // Backend-managed jobs publish their authoritative PTY identity in the pane
  // snapshot. Prefer it over renderer-local state, which may belong to an old
  // backend generation or may not exist when the tab is first rehydrated.
  const existingSessionId = backendManagedTerminal
    ? backendTerminalSessionId
    : existingSession?.sessionId;
  const serializedBuffer = existingSession?.serializedBuffer;
  const isReconnecting = !!existingSessionId;
  const isBackendManagedSetupTab =
    !!isSetupTab && (!initialCommands || initialCommands.length === 0);
  const attachExistingOnly = isBackendManagedSetupTab || backendManagedTerminal;
  // Every terminal view asks for the backend-owned transcript. The serialized
  // frontend buffer is retained as a durable fallback when the backend must
  // create a replacement PTY that has no transcript for the previous process.
  const shouldReplayBackendOutputBuffer = true;

  // Track if there was an existing session when component mounted (genuine reconnection)
  // This distinguishes between:
  // 1. App restart/tab switch where we're reconnecting to existing session
  // 2. Newly created environment where session ID gets stored during this mount cycle
  // The pane-carried backend id is an attach target, not proof that this fresh
  // renderer has already restored the terminal. Renderer-local state only
  // proves an in-place reconnect when it names that same authoritative PTY;
  // a backend restart can leave the renderer holding a previous generation's
  // id while the pane id is cleared or replaced.
  const hadExistingSessionAtMountRef = useRef(
    !!existingSession?.sessionId &&
      (!backendManagedTerminal || existingSession.sessionId === backendTerminalSessionId),
  );

  const [hasReconnected, setHasReconnected] = useState(false);

  // Get terminal store functions via narrow selectors (stable references) —
  // a selector-less subscription rerendered every terminal on any store write.
  const markTerminalOpened = useTerminalPortalStore((state) => state.markTerminalOpened);
  const setTerminalContainer = useTerminalPortalStore((state) => state.setTerminalContainer);
  const setTerminalPane = useTerminalPortalStore((state) => state.setTerminalPane);
  const recreateTerminal = useTerminalPortalStore((state) => state.recreateTerminal);

  // Subscribe to containerElement and isOpened from store to ensure we have the latest values
  // (props might be stale if store was updated after TerminalPortalHost rendered)
  const terminalNodeId = terminalData.nodeId;
  const terminalKey = createTerminalKey(terminalNodeId, environmentId, tabId);
  const storedContainerElement = useTerminalPortalStore(
    (state) => state.terminals.get(terminalKey)?.containerElement ?? null,
  );
  const terminalIsOpened = useTerminalPortalStore(
    (state) => state.terminals.get(terminalKey)?.isOpened ?? false,
  );

  // Check if this is a local environment (uses worktree instead of Docker container)
  const isLocalEnvironment = useEnvironmentStore(
    (state) => state.getEnvironmentById(environmentId)?.environmentType === "local",
  );

  // An agent started here stays out of plan mode by itself, as in a native tab.
  const taskEnvironment = useEnvironmentStore((state) =>
    interactionModePreventsPlanMode(state.getEnvironmentById(environmentId)?.interactionMode),
  );

  // The authoritative record of whether setup already finished. `setupCompleteRef`
  // is only ever set by a live OSC marker, so it resets to false on every mount —
  // a restored setup tab (whose `isSetupTab` marker is now durable) would
  // otherwise re-offer "Mark setup complete" for setup that finished long ago.
  const setupScriptsComplete = useEnvironmentStore(
    (state) => state.getEnvironmentById(environmentId)?.setupScriptsComplete ?? false,
  );

  useEffect(() => {
    if (!isSetupTab) return;
    setupLog.debug("attach.state-changed", () => ({
      environmentId,
      tabId,
      sessionKey,
      existingSessionId: existingSessionId ?? null,
      isBackendManagedSetupTab,
      shouldReplayBackendOutputBuffer,
      attachExistingOnly: isBackendManagedSetupTab,
      isLocalEnvironment,
      containerId,
      initialCommandCount: initialCommands?.length ?? 0,
      serializedBufferChars: serializedBuffer?.length ?? 0,
    }));
  }, [
    containerId,
    environmentId,
    existingSessionId,
    initialCommands?.length,
    isBackendManagedSetupTab,
    isLocalEnvironment,
    isSetupTab,
    serializedBuffer?.length,
    sessionKey,
    shouldReplayBackendOutputBuffer,
    tabId,
  ]);

  // Get worktree path for local environments (needed for image paste)
  const worktreePath = useEnvironmentStore(
    (state) => state.getEnvironmentById(environmentId)?.worktreePath ?? null,
  );

  // Extract terminal and addons from terminalData
  const { terminal, fitAddon, serializeAddon } = terminalData;
  // A hidden tab's output is parsed in idle time, after the shown tab's frames
  // (to-do 8312 task 2). Every byte still reaches xterm, in order.
  const hiddenWrites = useHiddenTerminalWrites(terminal, isActive && isEnvironmentVisible);

  // Track selection state for clipboard actions
  useEffect(() => {
    const updateSelection = () => {
      setHasSelection(terminal.hasSelection());
    };
    updateSelection();
    const disposable = terminal.onSelectionChange(updateSelection);
    return () => disposable.dispose();
  }, [terminal]);

  // Clipboard image paste handler
  const handleImageSaved = useCallback(
    async (filePath: string) => {
      const terminalPath = isLocalEnvironment ? escapePathForTerminalInput(filePath) : filePath;
      await writeRef.current(terminalPath + " ");
      terminal.focus();
    },
    [isLocalEnvironment, terminal],
  );

  const handleImageError = useCallback((error: string) => {
    log.error("clipboard.image-failed", {
      source: "PersistentTerminal",
      error: formatLogError(error),
    });
  }, []);

  useClipboardImagePaste({
    containerId,
    worktreePath,
    // Every shown terminal listens, whether or not its pane is the active one: the
    // keyboard moves focus between panes without making either active.
    isActive: isActive && isEnvironmentVisible && !isComposeBarOpen,
    surfaceRef: terminalRef,
    onImageSaved: handleImageSaved,
    onError: handleImageError,
  });

  const handleCopySelection = useCallback(async () => {
    const selection = terminal.getSelection();
    if (!selection) return;
    try {
      await writeText(selection);
    } catch (err) {
      log.error("clipboard.copy-failed", {
        source: "PersistentTerminal",
        error: formatLogError(err),
      });
    }
  }, [terminal]);

  const handleSelectAll = useCallback(() => {
    terminal.selectAll();
    terminal.focus();
  }, [terminal]);

  const handlePaste = useCallback(async () => {
    await handleTerminalPaste({
      writer: backendForScope(backendScope),
      containerId,
      worktreePath,
      writeToTerminal: writeRef.current,
      focusTerminal: () => terminal.focus(),
      componentName: "PersistentTerminal",
    });
  }, [containerId, worktreePath, terminal, backendScope]);

  // Keep compose bar ref in sync with state for synchronous access in key handler
  useEffect(() => {
    composeBarOpenRef.current = isComposeBarOpen;
  }, [isComposeBarOpen]);

  // Toggle compose bar
  const find = useTerminalFind(terminal, isActive && isEnvironmentVisible);
  const openFind = find.open;

  const toggleComposeBar = useCallback(() => {
    setIsComposeBarOpen((prev) => !prev);
  }, []);

  // Handle compose bar send - inject images and text into terminal.
  // Each item is sent one at a time with a delay to allow Claude Code to process each input.
  // Note: Text newlines are converted to spaces since Claude Code's input doesn't support
  // multi-line pasting - each Enter would submit the current line.
  const handleComposeSend = useCallback(
    async (images: ImageAttachment[], text: string) => {
      // Delay between sending images to allow Claude Code time to process each input.
      // Claude Code needs time to parse and acknowledge each file path before receiving the next.
      const CLAUDE_CODE_INPUT_DELAY_MS = 200;
      const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      // Send each image one by one with a delay to let Claude Code process each.
      // The img.id contains the saved attachment path (set by ComposeBar.handleSend).
      for (const img of images) {
        const terminalPath = isLocalEnvironment ? escapePathForTerminalInput(img.id) : img.id;
        await writeRef.current(terminalPath);
        await writeRef.current("\r");
        await delay(CLAUDE_CODE_INPUT_DELAY_MS);
      }

      // Then send the text
      if (text) {
        const singleLineText = text.replace(/[\r\n]+/g, " ").trim();
        await writeRef.current(singleLineText);
        await writeRef.current("\r");
      }

      // Keep compose bar open but refocus terminal
      terminal.focus();
    },
    [isLocalEnvironment, terminal],
  );

  // Track mount lifecycle - reset restoration flag on mount
  useEffect(() => {
    initialRestorationCompleteRef.current = false;
    return () => {
      // React Strict Mode cancels the first development-only connection before
      // replaying mount effects. Rearm the bounded connection gate for that
      // replay; a genuine remount receives a fresh ref and behaves the same way.
      connectionAttemptTargetRef.current = null;
      connectionAttemptCountRef.current = 0;
      connectionAttemptInFlightRef.current = null;
      if (connectionRetryTimerRef.current !== null) {
        clearTimeout(connectionRetryTimerRef.current);
        connectionRetryTimerRef.current = null;
      }
    };
  }, [tabId, environmentId]);

  // Reset state when containerId changes
  useEffect(() => {
    if (previousContainerIdRef.current !== containerId) {
      setIsEnvironmentReady(false);
      dataBufferRef.current = "";
      workspaceReadySignaledRef.current = false;
      connectionAttemptTargetRef.current = null;
      connectionAttemptCountRef.current = 0;
      connectionAttemptInFlightRef.current = null;
      if (connectionRetryTimerRef.current !== null) {
        clearTimeout(connectionRetryTimerRef.current);
        connectionRetryTimerRef.current = null;
      }
      terminalsWithOutput.delete(terminal);
      initialRestorationCompleteRef.current = false;
      previousContainerIdRef.current = containerId;
    }
  }, [containerId, tabId, terminal]);

  // NOTE: Pane tracking is updated in the main DOM attachment effect
  // We used to have a separate effect here, but it caused timing issues
  // because effects run in order and it would update previousPaneIdRef
  // before the main effect could check for pane changes.

  // Handle terminal data from backend
  const handleData = useCallback(
    (data: Uint8Array, onApplied?: () => void, replay = false): Promise<void> => {
      const pendingReplay = pendingDurableReplayRef.current;
      if (pendingReplay && !pendingReplay.overflowed) {
        if (pendingReplay.byteLength + data.length <= MAX_PENDING_DURABLE_REPLAY_BYTES) {
          pendingReplay.chunks.push(data.slice());
          pendingReplay.byteLength += data.length;
        } else {
          // The terminal already received every byte, so retain its current
          // valid parser state instead of later resetting it from an incomplete
          // pending tail.
          pendingReplay.chunks = [];
          pendingReplay.byteLength = 0;
          pendingReplay.overflowed = true;
          setReplayWarning(
            "Saved terminal history loaded too slowly. Current output was retained.",
          );
        }
      }

      const releaseClipboard = replay
        ? suppressOsc52Clipboard(terminal)
        : !isActive || !isEnvironmentVisible
          ? suppressBackgroundOsc52Clipboard(terminal)
          : () => {};
      const applied = new Promise<void>((resolve, reject) =>
        hiddenWrites.write(
          data,
          () => {
            releaseClipboard();
            if (data.length > 0) terminalsWithOutput.add(terminal);
            onApplied?.();
            resolve();
          },
          {
            immediate: replay,
            failed: (error) => {
              releaseClipboard();
              reject(error);
            },
          },
        ),
      );

      // Readiness detection is the only decoded-text consumer. Once ready,
      // bytes go straight to xterm without allocating a decoder and a
      // duplicate string for every output chunk.
      const text = isEnvironmentReady ? "" : new TextDecoder().decode(data);

      // For first tab only: detect environment ready state
      if (isFirstTab && !isEnvironmentReady) {
        dataBufferRef.current += text;
        const strippedBuffer = stripAnsi(dataBufferRef.current);

        if (isLocalEnvironment) {
          // Local environments: detect shell prompt readiness (no Docker markers exist)
          const hasShellPrompt = strippedBuffer.includes("➜") || strippedBuffer.includes("❯");
          // Match "$ " or "% " only at line start or after whitespace to avoid false positives on command output
          const hasGenericPrompt = /(?:^|\n)\s*[$%] /m.test(strippedBuffer);
          // Length fallback: only trigger if buffer ends with a newline (prompt line fully rendered)
          const hasLengthFallback =
            strippedBuffer.length > 500 && /(?:\r?\n)$/.test(strippedBuffer);

          if (hasShellPrompt || hasGenericPrompt || hasLengthFallback) {
            log.info("environment.ready-detected", { tabId, isFirstTab, isLocal: true });
            setIsEnvironmentReady(true);
            dataBufferRef.current = "";
            onReady?.({ persistSetupComplete: false, workspaceReady: true });
          } else if (dataBufferRef.current.length > 1024) {
            dataBufferRef.current = dataBufferRef.current.slice(-512);
          }
        } else {
          // Container environments: wait for explicit completion markers from workspace-setup.sh
          // IMPORTANT: We must NOT use shell prompt fallbacks because:
          // 1. Shell prompts (➜) appear between setup commands
          // 2. Git clone output contains "workspace", "main", etc.
          // 3. We need to wait for ALL setup scripts in orkestrator-ai.json to complete
          // 4. Reused containers short-circuit setup and emit "Workspace already set up."
          const { ready: readyDetected, failed: setupFailed } = detectContainerSetupReadiness(
            dataBufferRef.current,
          );

          if (readyDetected) {
            log.info("environment.ready-detected", { tabId, isFirstTab, isLocal: false });
            setIsEnvironmentReady(true);
            dataBufferRef.current = "";
            if (!workspaceReadySignaledRef.current) {
              workspaceReadySignaledRef.current = true;
              onReady?.({ persistSetupComplete: !setupFailed, workspaceReady: true });
            }
          }

          // Keep buffer from growing indefinitely, but use a larger window to catch markers
          if (dataBufferRef.current.length > 4096) {
            dataBufferRef.current = dataBufferRef.current.slice(-2048);
          }
        }
      }

      // For non-first tabs, consider immediately ready once we see a shell prompt
      if (!isFirstTab && !isEnvironmentReady) {
        dataBufferRef.current += text;
        const strippedBuffer = stripAnsi(dataBufferRef.current);

        const hasZshPrompt = strippedBuffer.includes("➜") || strippedBuffer.includes("❯");
        const hasWorkspace = strippedBuffer.includes("/workspace");

        if (hasZshPrompt || hasWorkspace || strippedBuffer.length > 100) {
          log.debug("shell.ready-detected", () => ({ tabId }));
          setIsEnvironmentReady(true);
          dataBufferRef.current = "";
        }

        if (dataBufferRef.current.length > 1024) {
          dataBufferRef.current = dataBufferRef.current.slice(-512);
        }
      }
      return applied;
    },
    [
      terminal,
      hiddenWrites,
      isActive,
      isEnvironmentVisible,
      isFirstTab,
      isLocalEnvironment,
      isEnvironmentReady,
      tabId,
      onReady,
    ],
  );

  const resetAndReplay = useCallback(
    async (data: Uint8Array) => {
      // Queue the reset and its replacement in the same call. Live frames
      // arriving later enter xterm after both, even with a deferred parser.
      hiddenWrites.afterParsed(() => {
        terminal.clear();
        terminal.reset();
        terminalsWithOutput.delete(terminal);
      });
      await handleData(data, undefined, true);
      terminal.scrollToBottom();
    },
    [handleData, hiddenWrites, terminal],
  );

  const handleReplay = useCallback(
    async (data: Uint8Array, metadata: ReplayMetadata) => {
      const { preserveExisting, append, historyTruncated, historyGap, degraded } = metadata;
      dataBufferRef.current = "";

      if (degraded === "snapshot-error") {
        setReplayWarning(
          "Terminal history could not be synchronized. Existing history and live output were retained.",
        );
      } else if (degraded === "truncated") {
        setReplayWarning("Terminal history was truncated. Earlier output may be unavailable.");
      } else if (historyGap) {
        setReplayWarning(
          "Some archived terminal output is unavailable. Current output is synchronized.",
        );
      } else if (historyTruncated) {
        setReplayWarning(
          "Current output is synchronized. Use Earlier output to view retained history.",
        );
      } else if (!append || historyGap !== undefined || historyTruncated !== undefined) {
        setReplayWarning(null);
      }

      if (append) {
        // Output missed while detached, after what the buffer already shows.
        // It is ordinary output: xterm follows it when the view is at the
        // bottom and leaves a scrolled-back view where the user left it.
        await handleData(data, undefined, true);
        return;
      }

      // A truncated snapshot can begin inside an ANSI escape sequence or UTF-8
      // character, so it must never be fed to xterm. A failed snapshot likewise
      // has no authoritative bytes with which to replace the current view. Only
      // a durable SerializeAddon buffer is safe to reset from; otherwise preserve
      // the existing parser state and wait for post-cursor live output.
      if (degraded) {
        pendingDurableReplayRef.current = null;
        if (serializedBuffer && !terminalsWithOutput.has(terminal)) {
          await resetAndReplay(new TextEncoder().encode(serializedBuffer));
        } else if (persistentBufferLoadPendingRef.current) {
          // Do not retain a truncated snapshot for the later reset. Only bytes
          // received after the snapshot cursor are safe to append to the durable
          // checkpoint when it arrives.
          pendingDurableReplayRef.current = {
            chunks: [],
            byteLength: 0,
            overflowed: false,
          };
        }
        terminal.scrollToBottom();
        return;
      }

      // A snapshot for a reused session is authoritative, including when it is
      // empty. A newly-created replacement session has no backend transcript of
      // the previous PTY, so restore the durable serialized view before showing
      // output produced by the replacement.
      let replayData = data;
      const trackUntilDurableHistoryLoads =
        preserveExisting && !serializedBuffer && persistentBufferLoadPendingRef.current;
      if (preserveExisting && serializedBuffer) {
        pendingDurableReplayRef.current = null;
        const durableData = new TextEncoder().encode(serializedBuffer);
        replayData = new Uint8Array(durableData.length + data.length);
        replayData.set(durableData);
        replayData.set(data, durableData.length);
      } else {
        pendingDurableReplayRef.current = null;
      }

      const replay = resetAndReplay(replayData);
      if (trackUntilDurableHistoryLoads) {
        // Persistent storage can finish loading after the replacement session
        // attaches. Keep the snapshot and any subsequent live bytes so the
        // durable view can be prepended later without dropping interim output.
        pendingDurableReplayRef.current = {
          chunks: data.length > 0 ? [data.slice()] : [],
          byteLength: data.length,
          overflowed: false,
        };
      }
      await replay;
    },
    [handleData, resetAndReplay, serializedBuffer, terminal],
  );

  useEffect(() => {
    const pendingReplay = pendingDurableReplayRef.current;
    if (!serializedBuffer) return;

    if (!pendingReplay) {
      // A completed setup terminal may have no live backend PTY to attach to.
      // Its durable checkpoint is therefore the only authoritative view. Render
      // it directly instead of waiting for an onReplay callback that cannot
      // arrive from attachExistingOnly without an existing session id.
      if (!isBackendManagedSetupTab || existingSessionId || terminalsWithOutput.has(terminal))
        return;
      void resetAndReplay(new TextEncoder().encode(serializedBuffer)).catch(
        reportDurableReplayFailure,
      );
      return;
    }

    pendingDurableReplayRef.current = null;
    if (pendingReplay.overflowed) {
      return;
    }

    const durableData = new TextEncoder().encode(serializedBuffer);
    const replayData = new Uint8Array(durableData.length + pendingReplay.byteLength);
    replayData.set(durableData);
    let offset = durableData.length;
    for (const chunk of pendingReplay.chunks) {
      replayData.set(chunk, offset);
      offset += chunk.length;
    }
    void resetAndReplay(replayData).catch(reportDurableReplayFailure);

    function reportDurableReplayFailure(error: unknown) {
      log.error("buffer.restore-failed", { error: formatLogError(error) });
      setReplayWarning("Saved terminal history could not be restored.");
    }
  }, [existingSessionId, resetAndReplay, isBackendManagedSetupTab, serializedBuffer, terminal]);

  // Register an invisible OSC escape handler for setup completion detection.
  // When the setup command finishes, it emits an OSC sequence that xterm.js
  // intercepts without rendering — no visible marker in the terminal.
  useEffect(() => {
    if (!isSetupTab) return;

    const disposable = terminal.parser.registerOscHandler(SETUP_DONE_OSC_ID, (data) => {
      if (setupCompleteRef.current) return true;
      if (data === SETUP_DONE_OSC_DATA || data === SETUP_FAILED_OSC_DATA) {
        const succeeded = data === SETUP_DONE_OSC_DATA;
        log.info("setup.scripts-completed", { tabId, succeeded });
        setupCompleteRef.current = true;
        onSetupComplete?.({ persistSetupComplete: succeeded });
      }
      return true;
    });

    return () => disposable.dispose();
  }, [terminal, isSetupTab, tabId, onSetupComplete]);

  // A first visit's focused plain terminal paints from the open_environment
  // seed while its own attachment is still reading (ui-performance 3004, PL-5).
  useTerminalOpenSeed({
    enabled:
      tabType === "plain" &&
      !backendManagedTerminal &&
      !isSetupTab &&
      shouldReplayBackendOutputBuffer,
    environmentId,
    tabId,
    resume: terminalData.resumeSlot,
    hasOutput: () => terminalsWithOutput.has(terminal),
    replay: handleReplay,
  });

  // Determine user based on tab type - root tabs connect as orkroot
  const terminalUser = tabType === "root" ? ROOT_TERMINAL_USER : undefined;
  const trackEnvironmentActivity =
    tabType === "claude" ||
    tabType === "opencode" ||
    tabType === "codex" ||
    tabType === "pi" ||
    tabType === "cursor" ||
    tabType === "grok";

  // The input-failure toast offers Reconnect too. For a launched tab that has
  // to be the same recovery the banner runs, because a plain reattach can never
  // bring back a shell the backend no longer has. `handleReconnect` is defined
  // further down, so the toast reaches it through a ref.
  const handleReconnectRef = useRef<() => void>(() => {});
  const requestLaunchedShellReconnect = useCallback(() => handleReconnectRef.current(), []);

  const {
    sessionId,
    bootstrapped,
    isConnected,
    isConnecting,
    connect,
    markBootstrapped,
    resize,
    claimSize,
    write,
    reconnect,
  } = useTerminal({
    containerId,
    environmentId,
    isLocal: isLocalEnvironment,
    onData: handleData,
    onReplay: handleReplay,
    terminalKey: tabId,
    existingSessionId,
    persistSession: true,
    user: terminalUser,
    replayOutputBuffer: shouldReplayBackendOutputBuffer,
    outputVisible: isActive && isEnvironmentVisible,
    attachExistingOnly,
    trackEnvironmentActivity,
    resumeSlot: terminalData.resumeSlot,
    onReconnectRequest:
      backendManagedTerminal && !isBackendManagedSetupTab
        ? requestLaunchedShellReconnect
        : undefined,
  });
  // A raw PTY cannot prove its agent is at an idle prompt in Build mode: an
  // approval, a selection menu or Plan mode look the same from here. So Address
  // all only fills the editable compose draft; the user sends it explicitly.
  const handleAddressAll = useCallback(() => {
    const store = terminalSessions.getState();
    const current = store.getComposeDraftText(sessionKey).trim();
    if (current.includes(ADDRESS_ALL_REVIEW_PROMPT)) return;
    store.setComposeDraftText(
      sessionKey,
      current ? `${current}\n\n${ADDRESS_ALL_REVIEW_PROMPT}` : ADDRESS_ALL_REVIEW_PROMPT,
    );
    toast.info("Check the agent is ready for work, then send the Address all prompt.");
  }, [terminalSessions, sessionKey]);

  // Keep connect ref up to date to avoid stale closures in effects
  const connectRef = useRef(connect);
  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  const connectionAttemptTarget = JSON.stringify({
    // Built from the same fields useTerminal invalidates a connection on. A
    // field that resets the hook but is missing here would strand a terminal
    // disconnected behind a gate that never reopens, so there is one builder.
    target: createTerminalTargetIdentity({
      containerId,
      environmentId,
      isLocal: isLocalEnvironment,
      terminalKey: tabId,
      user: terminalUser,
      replayOutputBuffer: shouldReplayBackendOutputBuffer,
      attachExistingOnly,
      trackEnvironmentActivity,
    }),
    // The session this attempt would attach to. The stored id is preferred so
    // that a store rewrite which drops `sessionId` — the persistent-session
    // metadata restore below does exactly that — falls back to the hook's own
    // session instead of reading as a brand new target. A genuinely different
    // session id *is* a new target: the fallback effect only runs while
    // disconnected, so attaching to it is the work that still needs doing.
    sessionId: existingSessionId ?? sessionId ?? null,
  });
  // Read through a ref so this callback keeps a stable identity. The
  // DOM/attachment effect below depends on it, and that effect's cleanup
  // serializes the entire scrollback into the session store — re-running it
  // every time the hook publishes a freshly created session id is work nobody
  // asked for, on the most side-effect-heavy effect in this file.
  const currentConnectionTargetRef = useRef(connectionAttemptTarget);
  useEffect(() => {
    currentConnectionTargetRef.current = connectionAttemptTarget;
    if (connectionAttemptTargetRef.current !== connectionAttemptTarget) {
      connectionAttemptCountRef.current = 0;
      connectionAttemptInFlightRef.current = null;
      if (connectionRetryTimerRef.current !== null) {
        clearTimeout(connectionRetryTimerRef.current);
        connectionRetryTimerRef.current = null;
      }
    }
  }, [connectionAttemptTarget]);
  const connectToCurrentTarget = useCallback(() => {
    const target = currentConnectionTargetRef.current;
    if (connectionAttemptTargetRef.current !== target) {
      connectionAttemptTargetRef.current = target;
      connectionAttemptCountRef.current = 0;
      connectionAttemptInFlightRef.current = null;
    }
    if (
      connectionAttemptInFlightRef.current ||
      connectionAttemptCountRef.current >= TERMINAL_CONNECT_MAX_ATTEMPTS
    ) {
      return false;
    }

    connectionAttemptCountRef.current += 1;
    const attemptToken = Symbol(target);
    connectionAttemptInFlightRef.current = attemptToken;
    void connectRef
      .current()
      // useTerminal currently reports failures through state and resolves, but
      // keep an unexpected rejection from becoming an unhandled promise while
      // still letting the retry budget observe that the attempt settled.
      .catch(() => undefined)
      .finally(() => {
        if (
          connectionAttemptTargetRef.current !== target ||
          connectionAttemptInFlightRef.current !== attemptToken
        ) {
          return;
        }
        connectionAttemptInFlightRef.current = null;
        setConnectionAttemptSettledRevision((revision) => revision + 1);
      });
    return true;
  }, []);

  // A later loss of a healthy connection is a new recovery episode even when
  // it points at the same backend PTY, so grant it a fresh bounded budget.
  useEffect(() => {
    if (!isConnected) return;
    connectionAttemptTargetRef.current = null;
    connectionAttemptCountRef.current = 0;
    connectionAttemptInFlightRef.current = null;
    if (connectionRetryTimerRef.current !== null) {
      clearTimeout(connectionRetryTimerRef.current);
      connectionRetryTimerRef.current = null;
    }
  }, [isConnected]);

  // Persistent session tracking
  const persistentSessionCreatedRef = useRef(false);
  const persistentSessionIdRef = useRef<string | null>(null);
  const creationInProgressRef = useRef(false);
  const hasRestoredFromPersistentRef = useRef(false);

  // Narrow selectors: actions are stable references; only the loading flag for
  // THIS environment is subscribed to reactively.
  const createPersistentSession = useSessionStore((state) => state.createSession);
  const updateSessionActivity = useSessionStore((state) => state.updateSessionActivity);
  const savePersistentSessionBuffer = useSessionStore((state) => state.saveSessionBuffer);
  const loadPersistentSessionBuffer = useSessionStore((state) => state.loadSessionBuffer);
  const getSessionsByEnvironment = useSessionStore((state) => state.getSessionsByEnvironment);
  const updateSessionStatus = useSessionStore((state) => state.updateSessionStatus);
  const loadSessionsForEnvironment = useSessionStore((state) => state.loadSessionsForEnvironment);
  const setPersistentSessionId = useTerminalSessionStore((state) => state.setPersistentSessionId);
  const sessionSnapshotGeneration = useSessionStore(
    (state) => state.sessionSnapshotGenerations.get(environmentId) ?? 0,
  );
  const sessionSnapshotBaselineRef = useRef({
    environmentId,
    generation: sessionSnapshotGeneration,
  });
  if (sessionSnapshotBaselineRef.current.environmentId !== environmentId) {
    sessionSnapshotBaselineRef.current = {
      environmentId,
      generation: sessionSnapshotGeneration,
    };
  }
  const sessionSnapshotBaseline = sessionSnapshotBaselineRef.current.generation;
  const [, setSessionHydrationCheck] = useState(0);
  const hasFreshSessionSnapshot = sessionSnapshotGeneration > sessionSnapshotBaseline;

  // Ensure sessions are loaded for this environment.
  //
  // This retries until the store publishes a snapshot newer than the one this
  // mount began with. An "ever loaded" marker is not sufficient: a remount must
  // not restore from stale renderer state while its current backend refresh is
  // pending or failed. A concurrent terminal's successful refresh also advances
  // the generation and can safely satisfy this mount.
  useEffect(() => {
    if (!environmentId) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const runLoad = () => {
      if (
        (persistentSessions.getState().sessionSnapshotGenerations.get(environmentId) ?? 0) >
        sessionSnapshotBaseline
      ) {
        setSessionHydrationCheck((revision) => revision + 1);
        return;
      }
      void loadSessionsForEnvironment(environmentId)
        .catch((err) => {
          log.error("persistent-sessions.load-failed", {
            environmentId,
            error: formatLogError(err),
          });
        })
        .then(() => {
          if (cancelled) return;
          // The promise resolving is not proof a fresh snapshot landed: the
          // store contains failures and superseded requests without publishing.
          // Only a newer successful generation is authoritative for this mount.
          if (
            (persistentSessions.getState().sessionSnapshotGenerations.get(environmentId) ?? 0) >
            sessionSnapshotBaseline
          ) {
            setSessionHydrationCheck((revision) => revision + 1);
            return;
          }
          const delay = Math.min(
            SESSION_SNAPSHOT_RETRY_BASE_MS * 2 ** attempt,
            SESSION_SNAPSHOT_RETRY_MAX_MS,
          );
          attempt += 1;
          retryTimer = setTimeout(runLoad, delay);
        });
    };

    runLoad();

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
  }, [environmentId, loadSessionsForEnvironment, persistentSessions, sessionSnapshotBaseline]);

  // Restore only after the store has received an authoritative snapshot. The
  // load effect above updates Zustand synchronously before awaiting the backend,
  // but this effect still observes values from the render that scheduled it.
  // Treating that initial empty map as authoritative permanently skipped the
  // saved buffer on cold mounts.
  useEffect(() => {
    if (!environmentId) return;
    // A PTY created during this mount is published to the terminal store before
    // an async persistent-session snapshot can arrive. Only a session that was
    // already present when this component mounted proves restoration is already
    // represented locally; consulting the live value would suppress the durable
    // buffer load on every cold connection slower than the PTY handshake.
    if (hadExistingSessionAtMountRef.current) return;
    if (hasRestoredFromPersistentRef.current) return;
    if (!hasFreshSessionSnapshot) return;

    const existingSessions = getSessionsByEnvironment(environmentId);
    const existingPersistentSession = existingSessions.find((s) => s.tabId === tabId);

    if (existingPersistentSession) {
      hasRestoredFromPersistentRef.current = true;

      log.debug("persistent-session.restoring", () => ({
        persistentSessionId: existingPersistentSession.id,
      }));

      setSession(sessionKey, {
        persistentSessionId: existingPersistentSession.id,
      });

      persistentBufferLoadPendingRef.current = true;
      loadPersistentSessionBuffer(existingPersistentSession.id)
        .then((buffer) => {
          persistentBufferLoadPendingRef.current = false;
          if (buffer) {
            log.debug("persistent-buffer.loaded", () => ({ bufferLength: buffer.length }));
            setSerializedBuffer(sessionKey, buffer);
          } else {
            pendingDurableReplayRef.current = null;
          }
        })
        .catch((err) => {
          persistentBufferLoadPendingRef.current = false;
          pendingDurableReplayRef.current = null;
          setReplayWarning(
            "Saved terminal history could not be loaded. Current output was retained.",
          );
          log.error("persistent-buffer.load-failed", {
            persistentSessionId: existingPersistentSession.id,
            error: formatLogError(err),
          });
        });
    } else {
      hasRestoredFromPersistentRef.current = true;
    }
  }, [
    acknowledgeInitialLaunchOptions,
    environmentId,
    tabId,
    sessionKey,
    hasFreshSessionSnapshot,
    loadPersistentSessionBuffer,
    getSessionsByEnvironment,
    setSession,
    setSerializedBuffer,
  ]);

  // Store session ID when we get one
  useEffect(() => {
    if (sessionId && sessionId !== existingSessionId) {
      log.debug("session.id-stored", () => ({ sessionKey, sessionId }));
      const currentSession = terminalSessions.getState().sessions.get(sessionKey);
      setSession(sessionKey, {
        ...currentSession,
        sessionId,
      });
    }
  }, [sessionId, existingSessionId, sessionKey, setSession, terminalSessions]);

  // Create persistent session for sidebar tracking
  useEffect(() => {
    if (!hasFreshSessionSnapshot) return;
    if (!sessionId || !environmentId) return;
    if (persistentSessionCreatedRef.current || creationInProgressRef.current) return;

    const existingSessions = getSessionsByEnvironment(environmentId);
    const existingPersistentSession = existingSessions.find((s) => s.tabId === tabId);

    if (existingPersistentSession) {
      log.debug("persistent-session.found", () => ({
        persistentSessionId: existingPersistentSession.id,
      }));
      persistentSessionCreatedRef.current = true;
      persistentSessionIdRef.current = existingPersistentSession.id;
      setPersistentSessionId(sessionKey, existingPersistentSession.id);
      if (existingPersistentSession.status === "disconnected") {
        updateSessionStatus(existingPersistentSession.id, "connected").catch((err) => {
          log.error("persistent-session.status-update-failed", {
            persistentSessionId: existingPersistentSession.id,
            error: formatLogError(err),
          });
        });
      }
    } else {
      creationInProgressRef.current = true;
      const sessionType = tabTypeToSessionType(tabType);
      const persistentContainerId = containerId ?? "";

      log.debug("persistent-session.creating", () => ({
        sessionId,
        environmentId,
        tabType: sessionType,
        persistentContainerId,
      }));
      createPersistentSession(environmentId, persistentContainerId, tabId, sessionType)
        .then((session) => {
          log.debug("persistent-session.created", () => ({ persistentSessionId: session.id }));
          persistentSessionIdRef.current = session.id;
          persistentSessionCreatedRef.current = true;
          setPersistentSessionId(sessionKey, session.id);
        })
        .catch((err) => {
          log.error("persistent-session.create-failed", {
            environmentId,
            tabId,
            error: formatLogError(err),
          });
        })
        .finally(() => {
          creationInProgressRef.current = false;
        });
    }
  }, [
    sessionId,
    containerId,
    environmentId,
    tabId,
    tabType,
    sessionKey,
    createPersistentSession,
    getSessionsByEnvironment,
    setPersistentSessionId,
    updateSessionStatus,
    hasFreshSessionSnapshot,
  ]);

  // Update session activity on user interaction
  const lastActivityUpdateRef = useRef<number>(0);
  const updateActivityThrottledRef = useRef<() => void>(() => {});

  useEffect(() => {
    updateActivityThrottledRef.current = () => {
      const now = Date.now();
      const persistentId = persistentSessionIdRef.current;
      if (persistentId && now - lastActivityUpdateRef.current > 30000) {
        lastActivityUpdateRef.current = now;
        updateSessionActivity(persistentId).catch((err) => {
          log.debug("persistent-session.activity-update-failed", () => ({
            error: formatLogError(err),
          }));
        });
      }
    };
  }, [updateSessionActivity]);

  // When reconnecting, restore metadata after the backend transcript replay.
  useEffect(() => {
    if (isReconnecting && isConnected && !hasReconnected) {
      // Mark initial restoration as complete - cleanup can now safely serialize
      initialRestorationCompleteRef.current = true;
      setHasReconnected(true);

      // Only call onReady from reconnection path if:
      // 1. This is not the first tab, OR
      // 2. This is the first tab but there was already a session at mount time (genuine reconnection)
      //
      // For the first tab on a NEW environment (no session at mount), we let handleData
      // detect when setup scripts have finished before calling onReady.
      // IMPORTANT: Don't set isEnvironmentReady to true in that case either, so handleData can
      // continue to monitor for setup completion.
      if (!isFirstTab || hadExistingSessionAtMountRef.current) {
        if (isFirstTab && !isLocalEnvironment) {
          const { ready, failed } = detectContainerSetupReadiness(serializedBuffer ?? "");
          if (ready) {
            setIsEnvironmentReady(true);
            log.debug("reconnect.setup-marker-found", () => ({ tabId }));
            if (!workspaceReadySignaledRef.current) {
              workspaceReadySignaledRef.current = true;
              onReady?.({ persistSetupComplete: !failed, workspaceReady: true });
            }
          } else {
            log.debug("reconnect.setup-marker-absent", () => ({ tabId }));
          }
        } else {
          setIsEnvironmentReady(true);
          log.debug("reconnect.completed", () => ({ tabId }));
          onReady?.({ persistSetupComplete: false, workspaceReady: false });
        }
      } else {
        // Leave isEnvironmentReady as false so handleData can detect setup completion
        log.debug("setup.awaiting-detection", () => ({ tabId }));
      }
    }
  }, [
    isReconnecting,
    isConnected,
    hasReconnected,
    tabId,
    environmentId,
    onReady,
    serializedBuffer,
    terminal,
    fitAddon,
    isFirstTab,
    isLocalEnvironment,
  ]);

  // Persistent session buffers can arrive after the PTY reconnection effect has
  // already run. If that restored buffer contains setup completion, rehydrate
  // the workspace-ready gate from it so inactive setup completion is not lost.
  useEffect(() => {
    if (!isFirstTab || isLocalEnvironment || isEnvironmentReady || !serializedBuffer) {
      return;
    }

    const { ready, failed } = detectContainerSetupReadiness(serializedBuffer);
    if (!ready) {
      return;
    }

    setIsEnvironmentReady(true);
    if (!workspaceReadySignaledRef.current) {
      workspaceReadySignaledRef.current = true;
      log.debug("restore.setup-marker-found", () => ({ tabId }));
      onReady?.({ persistSetupComplete: !failed, workspaceReady: true });
    }
  }, [isFirstTab, isLocalEnvironment, isEnvironmentReady, serializedBuffer, tabId, onReady]);

  // Monitor Claude activity state
  useAgentState(containerId, tabId);

  const fitAnimationFrameRef = useRef<number | null>(null);
  // Layout fits run every frame of a drag; the resizes they send to the PTY are
  // deduplicated and throttled (`terminal-resize-coalescer.ts`). The coalescer
  // reads the latest publisher through this ref when its timer fires.
  const publishLayoutGeometryRef = useRef<(cols: number, rows: number) => void>(() => {});
  const [resizeCoalescer] = useState(
    () =>
      new TerminalResizeCoalescer({
        send: (cols, rows) => publishLayoutGeometryRef.current(cols, rows),
      }),
  );
  const publishTerminalGeometry = useCallback(
    (cols: number, rows: number): Promise<void> => {
      if (!shouldPublishTerminalGeometry(isActive && isEnvironmentVisible))
        return Promise.resolve();
      return resizeCoalescer.publish(cols, rows, resize);
    },
    [isActive, isEnvironmentVisible, resize, resizeCoalescer],
  );
  const publishClaimedGeometry = useCallback(
    (cols: number, rows: number) => resizeCoalescer.publish(cols, rows, claimSize, true),
    [claimSize, resizeCoalescer],
  );
  useEffect(() => {
    publishLayoutGeometryRef.current = (cols, rows) => void publishTerminalGeometry(cols, rows);
  }, [publishTerminalGeometry]);
  // A click, tap or user input takes the shared terminal's size for this
  // window; layout changes alone only update a size this window already owns.
  const { claim: claimTerminalSize, claimOnInput: claimTerminalSizeOnInput } = useTerminalSizeClaim(
    {
      terminal,
      fitAddon,
      wrapperRef: terminalRef,
      canClaim: isActive && isEnvironmentVisible && isConnected,
      sessionId,
      claimSize: publishClaimedGeometry,
    },
  );
  const claimTerminalSizeOnInputRef = useRef(claimTerminalSizeOnInput);
  useEffect(() => {
    claimTerminalSizeOnInputRef.current = claimTerminalSizeOnInput;
  }, [claimTerminalSizeOnInput]);
  const scheduleFit = useCallback(() => {
    if (!fitAddon || !terminal) return;
    if (fitAnimationFrameRef.current !== null) {
      cancelAnimationFrame(fitAnimationFrameRef.current);
    }
    fitAnimationFrameRef.current = requestAnimationFrame(() => {
      fitAnimationFrameRef.current = null;
      if (!fitAddon || !terminal || !fitToLaidOutPane(fitAddon, terminalRef.current)) return;
      const { cols, rows } = terminal;
      resizeCoalescer.request(cols, rows);
    });
  }, [fitAddon, terminal, resizeCoalescer]);

  // Keep write ref up to date
  useEffect(() => {
    writeRef.current = write;
  }, [write]);

  useEffect(() => {
    if (isConnected) {
      onWrite?.(writeRef.current);
    }
  }, [isConnected, onWrite]);

  // Attach terminal to DOM and set up input handlers
  // This effect handles two cases:
  // 1. First mount: Create container element, open terminal to it, set up handlers
  // 2. Remount (after portal target changes): Reuse stored container element, set up handlers
  //
  // CRITICAL: xterm.js opens to a specific DOM element and cannot be moved.
  // We store the container element in terminalData and reuse it across remounts.
  // When remounting, we append the existing element to the new wrapper div.
  useEffect(() => {
    if (!terminalRef.current) return;

    // Use the stored container element from the store (most up-to-date)
    // instead of the prop which might be stale
    let containerElement = storedContainerElement;

    // xterm's own element is the authority on where it was opened. This effect
    // can run again before the store's `isOpened` and container reach this
    // render. Opening again then created a second, empty container (xterm
    // ignores a second open), the store kept that one, and the next remount
    // found no `.xterm` in it and replaced the terminal, losing its buffer,
    // resume cursor and scroll position.
    const openedContainer = terminal.element?.parentElement;
    const adoptedContainer = openedContainer instanceof HTMLDivElement ? openedContainer : null;
    if (terminalIsOpened && adoptedContainer && adoptedContainer !== containerElement) {
      containerElement = adoptedContainer;
      setTerminalContainer(terminalNodeId, environmentId, tabId, adoptedContainer);
    }

    // If terminal hasn't been opened yet, create container and open to it
    if (!terminalIsOpened) {
      // Mark first mount complete (no pane change detection on initial open)
      isFirstMountRef.current = false;
      previousPaneIdRef.current = paneId;

      if (adoptedContainer) {
        // Already opened by an earlier run of this effect.
        containerElement = adoptedContainer;
        if (containerElement.parentNode !== terminalRef.current) {
          terminalRef.current.appendChild(containerElement);
        }
      } else {
        // Create a new container element for the terminal
        containerElement = document.createElement("div");
        containerElement.style.width = "100%";
        containerElement.style.height = "100%";
        containerElement.style.position = "absolute";
        containerElement.style.inset = "0";

        // Append to wrapper and open terminal
        terminalRef.current.appendChild(containerElement);

        terminal.open(containerElement);
        bindOsc52ClipboardGestures(terminal, containerElement);
      }

      markTerminalOpened(terminalNodeId, environmentId, tabId);
      setTerminalContainer(terminalNodeId, environmentId, tabId, containerElement);

      fitToLaidOutPane(fitAddon, terminalRef.current);
      scheduleFit();

      // Immediately connect after opening terminal to avoid a race where the
      // portal store update has not yet exposed terminalIsOpened to the
      // fallback effect. The mount-lifecycle cleanup rearms this under Strict
      // Mode after useTerminal cancels the probe connection.
      if (connectionAttemptTargetRef.current !== currentConnectionTargetRef.current) {
        if (!isReconnecting) {
          initialRestorationCompleteRef.current = true;
        }
        connectToCurrentTarget();
      }
    } else if (containerElement) {
      // Terminal already opened - reuse the stored container element
      // Only move if it's not already attached to this wrapper
      const parentNode = containerElement.parentNode;
      const needsDOMMove = parentNode !== terminalRef.current;

      // Check if the terminal LOGICALLY moved to a different pane
      // This is the key distinction: DOM may need to reconnect even if pane didn't change
      // (e.g., when portal targets are recreated during pane structure changes)
      // We only need buffer restoration if the logical pane changed
      // Skip this check on first mount (use isFirstMountRef)
      const paneChanged = !isFirstMountRef.current && previousPaneIdRef.current !== paneId;

      // Update tracking refs AFTER using them for comparison
      previousPaneIdRef.current = paneId;
      isFirstMountRef.current = false;

      if (needsDOMMove) {
        // Check what's inside the container BEFORE moving
        const xtermElementBefore = containerElement.querySelector(".xterm");
        const hasXtermBefore = !!xtermElementBefore;

        // CRITICAL: If xterm's DOM structure is already missing, we need to recreate the terminal
        // This can happen when the container was detached from DOM for too long and xterm disposed itself
        if (!hasXtermBefore) {
          // Recreate the terminal - this will trigger a re-render with new terminalData
          const newTerminalData = recreateTerminal(
            terminalNodeId,
            environmentId,
            tabId,
            createXtermTerminal,
          );
          if (newTerminalData) {
            // Terminal was disposed and recreated - return empty cleanup since no handlers
            // were set up. The effect will re-run with the new terminalData from the store.
            return () => {};
          }
        }

        // Append the existing container element to the new wrapper
        // This moves the DOM node (with xterm attached) to the new location
        terminalRef.current.appendChild(containerElement);
        setDomReattachCount((count) => count + 1);
      }

      // Moving the DOM node retains the same xterm and its parser state.
      if (paneChanged || needsDOMMove) {
        requestAnimationFrame(() => {
          fitToLaidOutPane(fitAddon, terminalRef.current);
          terminal.refresh(0, terminal.rows - 1);
        });
      }
      if (paneChanged) {
        setTimeout(() => {
          fitToLaidOutPane(fitAddon, terminalRef.current);
          terminal.refresh(0, terminal.rows - 1);
        }, 100);
      }
    }

    // Always update pane tracking
    setTerminalPane(terminalNodeId, environmentId, tabId, paneId);

    // Handle user input. The xterm instance persists across portal moves, so
    // defensively remove any older input handler before installing this owner.
    terminalInputDisposables.get(terminal)?.dispose();
    const dataDisposable = terminal.onData((data) => {
      void writeRef.current(data);
      updateActivityThrottledRef.current();
    });
    terminalInputDisposables.set(terminal, dataDisposable);

    // Intercept clipboard shortcuts
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;

      const key = event.key.toLowerCase();
      const isMeta = event.metaKey;
      const isCtrl = event.ctrlKey;
      const isAlt = event.altKey;
      const isShift = event.shiftKey;

      // xterm.js maps Enter and Shift+Enter to the same carriage return. Send
      // LF explicitly so terminal TUIs receive their portable Ctrl+J newline
      // binding without submitting the prompt.
      if (key === "enter" && isShift && !isCtrl && !isMeta && !isAlt) {
        event.preventDefault();
        claimTerminalSizeOnInputRef.current();
        terminal.input("\n");
        return false;
      }

      // Cmd+W belongs to the application tab manager. If xterm processes it,
      // the window-level close shortcut never sees the focused-terminal event.
      if (isMeta && key === "w" && !isCtrl && !isAlt && !isShift) {
        return false;
      }

      // The keyboard shortcuts dialog toggle belongs to the window, not the shell.
      if (isKeyboardShortcutsShortcut(event)) {
        return false;
      }

      // Let Ctrl+digit keys pass through to global handler for tab switching
      // Return false to prevent xterm from handling, allowing event to bubble up
      if (isCtrl && !isMeta && !isAlt && !isShift && event.code?.startsWith("Digit")) {
        return false;
      }

      // Cmd+I / Ctrl+I: Toggle compose bar
      if ((isMeta || isCtrl) && key === "i" && !isAlt && !isShift) {
        toggleComposeBar();
        return false;
      }

      // Stopped here so a chat open in another pane does not open its own find.
      if (isTerminalFindShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return false;
      }

      // Copy: Cmd+C (Mac) or Ctrl+Shift+C (Linux/Windows)
      // Only intercept when there's a selection to preserve Ctrl+C for SIGINT
      const isCopyShortcut = (isMeta && key === "c") || (isCtrl && isShift && key === "c");
      if (isCopyShortcut && terminal.hasSelection() && !isAlt) {
        void handleCopySelection();
        return false;
      }

      // Select all: Cmd+A (Mac only)
      // Avoid overriding Ctrl+A which is "go to beginning of line" in shells
      if (isMeta && key === "a" && !isAlt) {
        handleSelectAll();
        return false;
      }

      // Paste: Cmd+V / Ctrl+V (handles both text and images)
      // Skip when compose bar is open - let it handle the paste
      const isPasteShortcut = (isCtrl || isMeta) && key === "v";
      if (isPasteShortcut && !isAlt) {
        if (composeBarOpenRef.current) {
          // Let the paste event propagate to the compose bar
          return false;
        }
        // Prevent default to stop browser from firing a paste event
        // (which would cause xterm to paste a second time)
        event.preventDefault();
        claimTerminalSizeOnInputRef.current();
        void handlePaste();
        return false;
      }

      if (!["Alt", "Control", "Meta", "Shift", "Dead", "Process", "CapsLock"].includes(event.key)) {
        claimTerminalSizeOnInputRef.current();
      }
      return true;
    });

    return () => {
      const restorationComplete = initialRestorationCompleteRef.current;

      const persistentId = persistentSessionIdRef.current;
      const owner = terminalSessions.getState().sessions.get(sessionKey);
      const reportCaptureFailure = (error: unknown) =>
        log.error("buffer.serialize-failed", { error: formatLogError(error) });
      if (restorationComplete && owner) {
        try {
          hiddenWrites.afterParsed(() => {
            // The same xterm stays live across pane moves. A terminal that has
            // been replaced or whose session was removed no longer owns this buffer.
            const current = useTerminalPortalStore
              .getState()
              .getTerminal(terminalNodeId, environmentId, tabId);
            const session = terminalSessions.getState().sessions.get(sessionKey);
            if (
              current?.terminal !== terminal ||
              !session ||
              session.sessionId !== owner.sessionId ||
              session.persistentSessionId !== owner.persistentSessionId
            )
              return;
            try {
              const buffer = serializeLegacyTerminalBuffer(
                (options) => serializeAddon.serialize(options),
                terminal.options.scrollback,
              );
              const previousLength = session.serializedBuffer?.length ?? 0;
              if (!buffer || buffer.length < previousLength * BUFFER_SIZE_THRESHOLD) return;
              terminalSessions.getState().setSerializedBuffer(sessionKey, buffer);
              const saved = savedTerminalBuffers.get(terminal);
              if (
                persistentId &&
                (saved?.persistentId !== persistentId || saved.buffer !== buffer)
              ) {
                savedTerminalBuffers.set(terminal, { persistentId, buffer });
                void savePersistentSessionBuffer(persistentId, buffer).catch((error: unknown) => {
                  // A failed save is retried by the next capture.
                  if (savedTerminalBuffers.get(terminal)?.buffer === buffer) {
                    savedTerminalBuffers.delete(terminal);
                  }
                  reportCaptureFailure(error);
                });
              }
            } catch (error) {
              reportCaptureFailure(error);
            }
          });
        } catch (error) {
          reportCaptureFailure(error);
        }
      }

      if (terminalInputDisposables.get(terminal) === dataDisposable) {
        terminalInputDisposables.delete(terminal);
        dataDisposable.dispose();
      }
      // NOTE: Don't remove the container element from DOM here
      // It will be moved when the component remounts with a new portal target
    };
  }, [
    terminal,
    hiddenWrites,
    fitAddon,
    serializeAddon,
    terminalIsOpened,
    storedContainerElement,
    tabId,
    paneId,
    containerId,
    environmentId,
    terminalNodeId,
    isReconnecting,
    markTerminalOpened,
    setTerminalContainer,
    setTerminalPane,
    recreateTerminal,
    scheduleFit,
    handleCopySelection,
    handlePaste,
    handleSelectAll,
    openFind,
    toggleComposeBar,
    connectToCurrentTarget,
    sessionKey,
    savePersistentSessionBuffer,
    terminalSessions,
  ]);

  // Refresh terminal when it becomes visible (isActive changes to true)
  // This is separate from the main effect to avoid re-running DOM setup on visibility changes
  // Initialize to false so that terminals active on mount get refreshed
  const wasActiveRef = useRef(false);
  useEffect(() => {
    if (isActive && !wasActiveRef.current && terminalIsOpened) {
      // Terminal just became visible - refresh to ensure content is drawn
      requestAnimationFrame(() => {
        fitToLaidOutPane(fitAddon, terminalRef.current);
        terminal.refresh(0, terminal.rows - 1);
      });
    }
    wasActiveRef.current = isActive;
  }, [isActive, terminalIsOpened, tabId, fitAddon, terminal]);

  // Force a real PTY resize when returning to a hidden environment.
  // Claude's TUI can keep a stale canvas until it receives the equivalent of a
  // tiny window resize, so bounce the PTY size once and then restore it.
  const wasEnvironmentVisibleRef = useRef(isEnvironmentVisible);
  useEffect(() => {
    if (!terminal || !fitAddon) return;

    const becameVisible = shouldTriggerEnvironmentVisibilityRedraw({
      isEnvironmentVisible,
      wasEnvironmentVisible: wasEnvironmentVisibleRef.current,
      wasDomReattached: domReattachCount !== handledDomReattachRef.current,
      isActive,
      terminalIsOpened,
      isConnected,
    });
    wasEnvironmentVisibleRef.current = isEnvironmentVisible;

    if (!becameVisible) {
      return;
    }
    handledDomReattachRef.current = domReattachCount;

    let cancelled = false;
    let redrawCleanup: { cancel: () => void } | null = null;

    void forceTerminalVisibilityRedraw({
      terminal,
      fitAddon,
      resize: publishTerminalGeometry,
      canFit: () => hasLayoutBox(terminalRef.current),
      isCancelled: () => cancelled,
    }).then((cleanup) => {
      redrawCleanup = cleanup;
    });

    return () => {
      cancelled = true;
      redrawCleanup?.cancel();
    };
  }, [
    isEnvironmentVisible,
    isActive,
    terminalIsOpened,
    isConnected,
    fitAddon,
    terminal,
    publishTerminalGeometry,
    domReattachCount,
  ]);

  // Update terminal appearance when settings change
  useEffect(() => {
    if (!terminal || !terminalAppearance) return;

    terminal.options.fontFamily = `"${terminalAppearance.fontFamily}", "Fira Code", "Menlo", "DejaVu Sans Mono", "Courier New", monospace`;
    terminal.options.fontSize = terminalAppearance.fontSize;
    terminal.options.theme = {
      ...terminal.options.theme,
      background: terminalBackgroundColor,
      cursorAccent: terminalBackgroundColor,
    };
    terminal.options.scrollback = terminalScrollback;

    fitToLaidOutPane(fitAddon, terminalRef.current);
  }, [
    terminal,
    fitAddon,
    terminalAppearance,
    terminalAppearance?.fontFamily,
    terminalAppearance?.fontSize,
    terminalBackgroundColor,
    terminalScrollback,
  ]);

  useEffect(() => {
    if (!terminalIsOpened) return;
    let current = true;
    afterTerminalFontLoads(terminal.options.fontFamily, terminal.options.fontSize, () => {
      if (!current) return;
      remeasureTerminalFont(terminal);
      scheduleFit();
    });
    return () => {
      current = false;
    };
  }, [
    terminal,
    terminalIsOpened,
    terminalAppearance?.fontFamily,
    terminalAppearance?.fontSize,
    scheduleFit,
  ]);

  // Handle resize. `publishTerminalGeometry` changes with the session and with
  // whether this view may own the size; either can leave the PTY at another
  // size, so the effect re-runs, forgets the published size and publishes the
  // current one. Regaining window focus does the same, as it always has.
  useEffect(() => {
    if (!fitAddon || !terminal || !terminalRef.current) return;

    const handleResize = () => scheduleFit();
    const handleFocus = () => {
      resizeCoalescer.forget();
      scheduleFit();
    };

    resizeCoalescer.forget();
    handleResize();

    const resizeObserver = new ResizeObserver(() => handleResize());
    resizeObserver.observe(terminalRef.current);

    window.addEventListener("resize", handleResize);
    window.addEventListener("focus", handleFocus);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("focus", handleFocus);
      resizeCoalescer.dispose();
      if (fitAnimationFrameRef.current !== null) {
        cancelAnimationFrame(fitAnimationFrameRef.current);
        fitAnimationFrameRef.current = null;
      }
    };
  }, [
    terminal,
    fitAddon,
    scheduleFit,
    resizeCoalescer,
    publishTerminalGeometry,
    sessionId,
    isConnected,
  ]);

  // Connect when terminal is opened to DOM
  // This is a fallback - primary connection happens immediately after terminal.open()
  //
  // `connectionAttemptTarget` is a dependency because it is what re-arms this
  // effect. `connectToCurrentTarget` is deliberately identity-stable, so a
  // terminal that is already disconnected when it starts pointing at a
  // different backend PTY — a new container, say — would otherwise never see
  // an attempt: none of the other dependencies change in that case.
  useEffect(() => {
    if (!terminalIsOpened) return;
    if (isConnected || isConnecting) return;
    if (connectionAttemptTargetRef.current !== connectionAttemptTarget) {
      connectToCurrentTarget();
      return;
    }
    if (connectionAttemptInFlightRef.current) return;
    if (connectionAttemptCountRef.current >= TERMINAL_CONNECT_MAX_ATTEMPTS) return;

    // Backend-managed setup tabs are rearmed only when their binding publishes
    // a different session/target. Retrying the same stopped setup id was the
    // original log flood; unlike an ordinary terminal, this view must never
    // create a replacement PTY itself.
    if (isBackendManagedSetupTab) return;
    if (connectionRetryTimerRef.current !== null) return;

    const delay =
      TERMINAL_CONNECT_RETRY_BASE_MS * 2 ** Math.max(0, connectionAttemptCountRef.current - 1);
    connectionRetryTimerRef.current = setTimeout(() => {
      connectionRetryTimerRef.current = null;
      if (currentConnectionTargetRef.current !== connectionAttemptTarget) return;
      connectToCurrentTarget();
    }, delay);

    return () => {
      if (connectionRetryTimerRef.current !== null) {
        clearTimeout(connectionRetryTimerRef.current);
        connectionRetryTimerRef.current = null;
      }
    };
  }, [
    terminalIsOpened,
    isConnected,
    isConnecting,
    isBackendManagedSetupTab,
    connectionAttemptTarget,
    connectionAttemptSettledRevision,
    connectToCurrentTarget,
    tabId,
  ]);

  /**
   * The launch payload, keyed on its contents rather than its props' identity.
   *
   * `initialCommands` is an array prop and every authoritative pane-layout
   * refresh hands down a fresh clone of it, so an effect that depends on the
   * array re-runs for a tab whose launch command never changed. That re-arms
   * the bootstrap while a request is still in flight; nothing double-launched
   * only because the backend deduplicates, which is not a guard the renderer
   * should be leaning on.
   */
  const initialCommandsKey = initialCommands?.join(" ") ?? null;
  const launchData = useMemo(() => {
    if (backendManagedTerminal) return null;
    const agentCommand = buildAgentLaunchCommand({
      tabType,
      initialPrompt,
      model: initialLaunchModel,
      reasoningEffort: initialLaunchReasoningEffort,
      fastMode: initialLaunchOptionsRef.current.fastMode,
      preventPlanMode: taskEnvironment,
    });
    if (agentCommand) return `${agentCommand}\n`;
    if (tabType !== "plain" || !initialCommands || initialCommands.length === 0) {
      return null;
    }
    const combinedCommand = initialCommands.join(" && ");
    if (isSetupTab) {
      // Always fire an OSC on completion so the UI unblocks even on failure.
      // Success vs failure is signalled via the OSC payload, and persistence is
      // gated on the success variant only.
      return `(${combinedCommand}) && ${SETUP_DONE_PRINTF_CMD} || ${SETUP_FAILED_PRINTF_CMD}\n`;
    }
    return `${combinedCommand}\n`;
    // `initialCommands` is read through `initialCommandsKey`, which encodes
    // exactly its contents; listing the array itself would reinstate the
    // identity churn this memo exists to absorb.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    tabType,
    initialPrompt,
    initialLaunchModel,
    initialLaunchReasoningEffort,
    taskEnvironment,
    initialCommandsKey,
    isSetupTab,
    backendManagedTerminal,
  ]);

  // Launch command based on tab type once environment is ready.
  // Setup tabs are the exception: their initial command is what produces the
  // container setup readiness marker, so waiting for readiness would deadlock.
  useEffect(() => {
    // A plain setup tab's only launch source is its initial commands, so a
    // non-null payload is the same condition as "it has commands to run".
    const shouldLaunchSetupCommand = isSetupTab && tabType === "plain" && launchData !== null;
    const canLaunch = isConnected && (isEnvironmentReady || shouldLaunchSetupCommand);

    if (!canLaunch || bootstrapped || !sessionId || !launchData) return;
    if (bootstrapRequestedForSessionRef.current === sessionId) return;

    const targetSessionId = sessionId;
    let disposed = false;
    let dispatched = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    log.debug("command.launching", () => ({ tabId }));

    setBootstrapWarning(null);
    const scheduleAttempt = (attempt: number): void => {
      // Latch at schedule time, not inside the timer. Anything else leaves a
      // window in which a re-render re-enters this effect and issues a second
      // request for the same session.
      bootstrapRequestedForSessionRef.current = targetSessionId;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (disposed) return;
        dispatched = true;

        void backendForScope(backendScope)
          .bootstrapTerminalSession(targetSessionId, launchData)
          .then((result) => {
            if (disposed || bootstrapRequestedForSessionRef.current !== targetSessionId) return;
            if (result.bootstrapped) {
              if (!markBootstrapped(targetSessionId)) return;
              setBootstrapWarning(null);
              acknowledgeInitialLaunchOptions();
              return;
            }

            bootstrapRequestedForSessionRef.current = null;
            if (attempt < TERMINAL_BOOTSTRAP_MAX_ATTEMPTS) {
              scheduleAttempt(attempt + 1);
              return;
            }
            setBootstrapWarning(
              "The terminal connected, but its launch command could not start. Reopen the terminal to try again.",
            );
          })
          .catch((error) => {
            if (disposed || bootstrapRequestedForSessionRef.current !== targetSessionId) return;
            bootstrapRequestedForSessionRef.current = null;
            log.error("bootstrap.failed", {
              sessionId: targetSessionId,
              attempt,
              error: formatLogError(error),
            });
            if (attempt < TERMINAL_BOOTSTRAP_MAX_ATTEMPTS) {
              scheduleAttempt(attempt + 1);
              return;
            }
            setBootstrapWarning(
              "The terminal connected, but its launch command failed. Reopen the terminal to try again.",
            );
          });
      }, TERMINAL_BOOTSTRAP_DELAY_MS);
    };

    scheduleAttempt(1);
    return () => {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      // Release the latch only when the attempt genuinely aborted before the
      // request went out. Once it has been dispatched the backend owns the
      // launch, so clearing here would let the next render send it again while
      // the first is still in flight.
      if (!dispatched && bootstrapRequestedForSessionRef.current === targetSessionId) {
        bootstrapRequestedForSessionRef.current = null;
      }
    };
  }, [
    backendScope,
    acknowledgeInitialLaunchOptions,
    bootstrapped,
    isEnvironmentReady,
    isConnected,
    sessionId,
    tabType,
    tabId,
    launchData,
    isSetupTab,
    markBootstrapped,
  ]);

  useEffect(() => {
    if (bootstrapped) acknowledgeInitialLaunchOptions();
  }, [acknowledgeInitialLaunchOptions, bootstrapped]);

  useEffect(() => {
    setBootstrapWarning(null);
  }, [sessionId]);

  // Focus when active. Mobile is excluded so activating a tab does not raise
  // the on-screen keyboard; the terminal still fits, and tapping it focuses.
  useEffect(() => {
    if (isActive && isConnected) {
      if (!isMobileRef.current) {
        terminal.focus();
      }
      scheduleFit();
    }
  }, [isActive, isConnected, terminal, scheduleFit]);

  // Get setActivePane to update focus when terminal is clicked
  const setActivePane = usePaneLayoutStore((state) => state.setActivePane);

  const handleTerminalClick = useCallback(() => {
    // Set this pane as active when clicked
    setActivePane(paneId, environmentId);
    if (isActive) {
      terminal.focus();
      claimTerminalSize();
    }
  }, [claimTerminalSize, environmentId, isActive, terminal, paneId, setActivePane]);

  const handleMobileKeyInput = useCallback(
    (data: string) => {
      void writeRef.current(resolveTerminalKeyData(data, terminal.modes.applicationCursorKeysMode));
      updateActivityThrottledRef.current();
      claimTerminalSizeOnInputRef.current();
    },
    [terminal],
  );

  const [manuallyCompleted, setManuallyCompleted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const cornerHover = useTerminalCornerHover();
  const handleMarkSetupComplete = useCallback(() => {
    if (!setupCompleteRef.current) {
      log.info("setup.marked-complete", { tabId });
      setupCompleteRef.current = true;
      setManuallyCompleted(true);
      onSetupComplete?.({ persistSetupComplete: false });
    }
  }, [tabId, onSetupComplete]);

  // Raised only after the connection machinery has been quiet for a while.
  // `isConnecting` and the settle revision are both dependencies so that every
  // attempt — including the backoff between bounded retries — pushes the notice
  // out; it therefore appears only once nothing is still trying to attach.
  const [disconnectedNoticeVisible, setDisconnectedNoticeVisible] = useState(false);
  const [disconnectedNoticeDismissed, setDisconnectedNoticeDismissed] = useState(false);

  // A launched tab (Run commands, an agent CLI tab) may not create its own
  // shell, so one whose shell went away, most often with a backend restart that
  // cleared the tab's session id, stayed dead until the user asked. Ordinary
  // tabs replace a missing shell silently whenever they connect; this does the
  // same, once per dead target, so the banner below is only for a start that
  // failed. The short wait spares a tab whose launch is still publishing its
  // session a needless call; a race would converge anyway, because both calls
  // resolve to the tab's one stable backend session.
  const [launchedShellRestarting, setLaunchedShellRestarting] = useState(false);
  // The target whose new shell could not be started, so the banner can say
  // Reconnect starts a new shell even when the tab still holds a dead id.
  const [launchedShellRestartFailedTarget, setLaunchedShellRestartFailedTarget] = useState<
    string | null
  >(null);
  const launchedShellRestartTargetRef = useRef<string | null>(null);
  const launchedShellRestartAttemptRef = useRef(0);
  const launchedShellTarget = `${environmentId}\0${tabId}\0${existingSessionId ?? ""}`;
  const currentLaunchedShellTargetRef = useRef(launchedShellTarget);
  const reconnectRef = useRef(reconnect);
  useEffect(() => {
    currentLaunchedShellTargetRef.current = launchedShellTarget;
    reconnectRef.current = reconnect;
  }, [launchedShellTarget, reconnect]);
  // A restart still in flight when this terminal goes away must not launch:
  // the tab may have been closed, and a launch would only start a shell nobody
  // shows. A remount runs its own restart for whatever target it then has.
  const launchedShellMountedRef = useRef(false);
  useEffect(() => {
    launchedShellMountedRef.current = true;
    return () => {
      launchedShellMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!backendManagedTerminal || isBackendManagedSetupTab) return;
    if (!terminalIsOpened || isConnected || isConnecting) return;
    const target = launchedShellTarget;
    if (launchedShellRestartTargetRef.current === target) return;
    const timer = setTimeout(() => {
      launchedShellRestartTargetRef.current = target;
      const attempt = ++launchedShellRestartAttemptRef.current;
      setLaunchedShellRestarting(true);
      void Promise.resolve()
        .then(() =>
          restartLaunchedTerminal({
            backend: backendForScope(backendScope),
            environmentId,
            tabId,
            tabType,
            existingSessionId,
            shouldLaunch: () =>
              launchedShellMountedRef.current && currentLaunchedShellTargetRef.current === target,
          }),
        )
        .then(async (outcome) => {
          if (outcome.kind === "cancelled") return;
          if (outcome.kind === "failed") {
            log.warn("reconnect.new-shell-failed", { tabId, error: outcome.message });
            setLaunchedShellRestartFailedTarget(target);
            return;
          }
          setLaunchedShellRestartFailedTarget(null);
          // A new session id arrives through the pane snapshot and connects on
          // its own. The tab still needs an explicit attach when its id did not
          // change: the shell restarted under the same stable id, or it was
          // already running again (another window restarted it after this one
          // had used up its attach retries). Only while this tab still points
          // at the target that was checked.
          if (
            (outcome.kind === "attach" || outcome.sessionId === existingSessionId) &&
            launchedShellMountedRef.current &&
            currentLaunchedShellTargetRef.current === target
          ) {
            await reconnectRef.current();
          }
        })
        .catch((error) => {
          log.warn("reconnect.new-shell-failed", { tabId, error: formatLogError(error) });
        })
        .finally(() => {
          if (launchedShellRestartAttemptRef.current === attempt) {
            setLaunchedShellRestarting(false);
          }
        });
    }, LAUNCHED_TERMINAL_RESTART_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    backendManagedTerminal,
    backendScope,
    environmentId,
    existingSessionId,
    isBackendManagedSetupTab,
    isConnected,
    isConnecting,
    launchedShellTarget,
    tabId,
    tabType,
    terminalIsOpened,
  ]);

  useEffect(() => {
    if (!terminalIsOpened || isConnected || isConnecting || launchedShellRestarting) {
      setDisconnectedNoticeVisible(false);
      return;
    }
    const timer = setTimeout(
      () => setDisconnectedNoticeVisible(true),
      TERMINAL_DISCONNECTED_NOTICE_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [
    terminalIsOpened,
    isConnected,
    isConnecting,
    launchedShellRestarting,
    connectionAttemptSettledRevision,
    connectionAttemptTarget,
  ]);

  // A reconnection the user asked for is a new recovery episode, so it is not
  // charged to the exhausted automatic budget that stopped the retries.
  useEffect(() => {
    if (isConnected) setDisconnectedNoticeDismissed(false);
  }, [isConnected]);
  const handleReconnect = useCallback(() => {
    setDisconnectedNoticeVisible(false);
    connectionAttemptCountRef.current = 0;
    connectionAttemptInFlightRef.current = null;
    if (isBackendManagedSetupTab) {
      const key = createSessionKey(containerId ?? null, tabId, environmentId);
      const terminalStore = terminalSessions.getState();
      const existing = terminalStore.sessions.get(key);
      const { sessionId: _deadSetupSession, ...preserved } = existing ?? {};
      let preservedBuffer = existing?.serializedBuffer;
      if (!preservedBuffer) {
        try {
          preservedBuffer = serializeLegacyTerminalBuffer(
            terminalData.serializeAddon.serialize.bind(terminalData.serializeAddon),
            terminal.options.scrollback,
          );
        } catch (error) {
          setupLog.warn("terminal.preserve-failed", { tabId, error: formatLogError(error) });
        }
      }
      terminalStore.setSession(key, {
        ...preserved,
        ...(preservedBuffer ? { serializedBuffer: preservedBuffer } : {}),
      });
      if (retireSetupTabMarker(tabId, environmentId)) {
        terminal.focus();
        return;
      }
    }
    if (backendManagedTerminal) {
      const target = launchedShellTarget;
      // The same gate as the automatic restart: it keeps the banner down while
      // the restart runs, and lowering it afterwards re-arms the banner, so a
      // failed start leaves the tab with a Reconnect button rather than none.
      launchedShellRestartTargetRef.current = target;
      const attempt = ++launchedShellRestartAttemptRef.current;
      setLaunchedShellRestarting(true);
      void restartLaunchedTerminal({
        backend: backendForScope(backendScope),
        environmentId,
        tabId,
        tabType,
        existingSessionId,
        shouldLaunch: () => launchedShellMountedRef.current,
      })
        .then(async (outcome) => {
          if (outcome.kind === "cancelled") return;
          if (outcome.kind === "failed") {
            log.warn("reconnect.new-shell-failed", { tabId, error: outcome.message });
            setLaunchedShellRestartFailedTarget(target);
            toast.error("Could not start a new shell", { description: outcome.message });
            return;
          }
          setLaunchedShellRestartFailedTarget(null);
          // A new session id reaches this tab through the pane snapshot, and
          // that new target connects on its own. Only an unchanged id (the old
          // shell exited while the backend kept running) needs an explicit attach.
          if (outcome.kind === "attach" || outcome.sessionId === existingSessionId) {
            await reconnect();
          }
        })
        .catch((error: unknown) => {
          log.warn("reconnect.new-shell-failed", { tabId, error: formatLogError(error) });
        })
        .finally(() => {
          if (launchedShellRestartAttemptRef.current === attempt) {
            setLaunchedShellRestarting(false);
          }
          terminal.focus();
        });
      return;
    }
    void reconnect().finally(() => terminal.focus());
  }, [
    backendManagedTerminal,
    backendScope,
    containerId,
    environmentId,
    existingSessionId,
    isBackendManagedSetupTab,
    launchedShellTarget,
    reconnect,
    retireSetupTabMarker,
    tabId,
    tabType,
    terminal,
    terminalData.serializeAddon,
    terminalSessions,
  ]);
  useEffect(() => {
    handleReconnectRef.current = handleReconnect;
  }, [handleReconnect]);
  const handleDismissDisconnectedNotice = useCallback(() => {
    setDisconnectedNoticeDismissed(true);
    // Same reason the warning banner hands focus back: the button unmounts with
    // the banner, and focus would otherwise fall to the document body.
    terminal.focus();
  }, [terminal]);

  // Each slot is suppressed only while it still holds the exact message that
  // was dismissed, so dismissing the bootstrap warning uncovers a replay
  // warning underneath it rather than hiding both.
  const visibleBootstrapWarning =
    bootstrapWarning !== null && bootstrapWarning !== dismissedBootstrapWarning
      ? bootstrapWarning
      : null;
  const visibleReplayWarning =
    replayWarning !== null && replayWarning !== dismissedReplayWarning ? replayWarning : null;
  const visibleWarning = visibleBootstrapWarning ?? visibleReplayWarning;

  const handleDismissWarning = useCallback(() => {
    if (visibleBootstrapWarning !== null) {
      setDismissedBootstrapWarning(visibleBootstrapWarning);
    } else if (visibleReplayWarning !== null) {
      setDismissedReplayWarning(visibleReplayWarning);
    }
    // The dismiss button unmounts with the banner, which would drop focus to
    // the document body and silently stop keystrokes reaching xterm. Hand it
    // back the way closing the compose bar does.
    terminal.focus();
  }, [terminal, visibleBootstrapWarning, visibleReplayWarning]);

  // Losing the shell outranks any warning about the transcript: the warnings
  // describe what is on screen, this describes why nothing the user types will
  // ever reach it. They share a slot, so only the more actionable one shows.
  const showDisconnectedNotice =
    disconnectedNoticeVisible && !disconnectedNoticeDismissed && isActive;
  const showHistoryButton = isActive && Boolean(sessionId) && !historyOpen && !find.isOpen;
  const showMarkSetupComplete =
    Boolean(isSetupTab) &&
    isActive &&
    !setupScriptsComplete &&
    !manuallyCompleted &&
    !setupCompleteRef.current;

  return (
    <>
      {showDisconnectedNotice && (
        <TerminalDisconnectedBanner
          message={
            backendManagedTerminal &&
            (!existingSessionId || launchedShellRestartFailedTarget === launchedShellTarget)
              ? "This terminal's shell is no longer running. Reconnect starts a new shell in this tab."
              : attachExistingOnly && !existingSessionId
                ? "This terminal's shell is no longer running, so it cannot accept input."
                : "This terminal is disconnected and is not accepting input."
          }
          onReconnect={handleReconnect}
          onDismiss={handleDismissDisconnectedNotice}
        />
      )}
      {visibleWarning !== null && isActive && !showDisconnectedNotice && (
        <TerminalWarningBanner message={visibleWarning} onDismiss={handleDismissWarning} />
      )}
      {isActive && historyOpen && sessionId && (
        <TerminalHistoryPanel sessionId={sessionId} onClose={() => setHistoryOpen(false)} />
      )}
      {find.isOpen && !historyOpen && (
        <FindBar
          {...find.bar}
          label="Find in terminal"
          inputLabel="Find in terminal"
          enterMoves="previous"
        />
      )}
      <TerminalCornerToolbar
        showHistoryButton={showHistoryButton}
        showMarkSetupComplete={showMarkSetupComplete}
        onOpenHistory={() => setHistoryOpen(true)}
        onMarkSetupComplete={handleMarkSetupComplete}
        hover={cornerHover}
      />
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={terminalRef}
            data-terminal-tab-id={tabId}
            // xterm.js keeps focus in a hidden helper textarea, so a tap on the
            // visible surface must not dismiss the iOS keyboard (RemoteWebView).
            data-keyboard-owner=""
            onClick={handleTerminalClick}
            onInputCapture={claimTerminalSizeOnInput}
            onPasteCapture={claimTerminalSizeOnInput}
            {...cornerHover.terminalHoverProps}
            className={cn(
              "absolute inset-x-0 top-0",
              isMobile ? "bottom-[calc(3rem+env(safe-area-inset-bottom))]" : "bottom-0",
              !isActive && "opacity-0 pointer-events-none",
            )}
            style={{ backgroundColor: terminalBackgroundColor }}
          />
        </ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(event) => {
            // Closing the menu returns focus to xterm, away from the find input
            // the menu just opened.
            if (!find.isOpen) return;
            event.preventDefault();
            openFind();
          }}
        >
          <ContextMenuItem onClick={() => void handleCopySelection()} disabled={!hasSelection}>
            Copy
          </ContextMenuItem>
          <ContextMenuItem
            onClick={() => {
              claimTerminalSizeOnInput();
              void handlePaste();
            }}
          >
            Paste
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={handleSelectAll}>Select all</ContextMenuItem>
          <ContextMenuItem onClick={openFind}>Find</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {isMobile && isActive && (
        <MobileTerminalKeyBar onInput={handleMobileKeyInput} disabled={!isConnected} />
      )}
      {isActive && (
        <ComposeBar
          sessionKey={sessionKey}
          environmentId={environmentId}
          isOpen={isComposeBarOpen}
          onClose={() => {
            setIsComposeBarOpen(false);
            terminal.focus();
          }}
          onSend={handleComposeSend}
          containerId={containerId}
          worktreePath={worktreePath}
          showAddressAll={isReviewTab && bootstrapped && agentActivityState !== "working"}
          onAddressAll={handleAddressAll}
          className={isMobile ? "bottom-[calc(3.5rem+env(safe-area-inset-bottom))]" : undefined}
        />
      )}
    </>
  );
}
