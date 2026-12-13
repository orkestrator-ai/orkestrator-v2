// Hook for managing terminal sessions with Electron backend
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  listen,
  listenOn,
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  TERMINAL_EVENT_STREAM_CONNECTED_EVENT,
  UnlistenFn,
} from "@/lib/native/events";
import { toast } from "sonner";
import { createLogger, formatLogError } from "@/lib/logger";
import {
  TERMINAL_INPUT_CLOSED_MESSAGE,
  TERMINAL_INPUT_NOT_DELIVERED_MESSAGE,
} from "@orkestrator/protocol/terminal-input-sequencer";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createTerminalsApi } from "@/lib/backend/terminals";
import { createWorkflowsApi } from "@/lib/backend/workflows";
import { terminalSizeClientId } from "@/lib/terminal-size-client";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { isAppCommandScope, onReconnectInScope } from "@/lib/node-scope-slots";
import { createTerminalTargetIdentity } from "./terminal-target-identity";
import { resumableCursor, type TerminalResumeSlot } from "@/lib/terminal-resume-cursor";
import { useScopeBackend } from "@/hooks/useScopeBackend";

// Reaches the browser console only: the desktop saves nothing from the renderer
// but the allowlisted startup markers (docs/architecture/logging.md).
const log = createLogger("terminal");

type TerminalSizeSession = {
  views: number;
  pending: number;
  drain?: { promise: Promise<void>; resolve: () => void };
  release?: Promise<void>;
};

// Portal moves can replace a hook instance while its last resize is in flight.
const terminalSizeSessions = new WeakMap<NodeScope, Map<string, TerminalSizeSession>>();

const RESUME_ADVICE =
  "Check the terminal before resuming: part of your last input may have reached the shell.";

const TERMINAL_RECONCILE_BUFFER_MAX_BYTES = 2 * 1024 * 1024;
const TERMINAL_RECONCILE_BUFFER_MAX_FRAMES = 1_024;
const TERMINAL_RECONCILE_RETRY_MS = 100;
export const TERMINAL_INPUT_SILENCE_MS = 750;

/**
 * Wire shape of a `terminal-output-<sessionId>` event.
 *
 * `text` is the current plain UTF-8 form. Base64 and `number[]` forms remain
 * accepted during one rolling-upgrade window, and `desynced` is the gateway
 * telling this client that frames were dropped for it under backpressure and
 * the authoritative buffer must be replayed.
 */
export type TerminalOutputPayload =
  | Uint8Array
  | number[]
  | string
  | {
      bytesBase64?: string;
      text?: string;
      full?: boolean;
      bytes?: number[] | Uint8Array;
      data?: number[];
      desynced?: boolean;
      revision?: number;
      generation?: number;
    };

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Returns the frame's bytes, or `null` when it is a desync notice. */
export function decodeTerminalOutputPayload(payload: TerminalOutputPayload): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (typeof payload === "string") return decodeBase64Bytes(payload);
  if (Array.isArray(payload)) return new Uint8Array(payload);
  if (!payload || typeof payload !== "object") return new Uint8Array(0);
  if (payload.desynced) return null;
  if (typeof payload.text === "string") return new TextEncoder().encode(payload.text);
  if (typeof payload.bytesBase64 === "string") return decodeBase64Bytes(payload.bytesBase64);
  if (payload.bytes instanceof Uint8Array) return payload.bytes;
  if (Array.isArray(payload.bytes)) return new Uint8Array(payload.bytes);
  if (Array.isArray(payload.data)) return new Uint8Array(payload.data);
  return new Uint8Array(0);
}

function terminalOutputCursor(payload: TerminalOutputPayload): {
  revision: number | null;
  generation: number | null;
} {
  if (
    !payload ||
    typeof payload !== "object" ||
    payload instanceof Uint8Array ||
    Array.isArray(payload)
  ) {
    return { revision: null, generation: null };
  }
  const revision =
    Number.isSafeInteger(payload.revision) && (payload.revision ?? -1) >= 0
      ? payload.revision!
      : null;
  const generation =
    Number.isSafeInteger(payload.generation) && (payload.generation ?? -1) >= 0
      ? payload.generation!
      : null;
  return { revision, generation };
}

interface UseTerminalOptions {
  containerId: string | null;
  /** Environment ID - required for local environments */
  environmentId?: string;
  /** Whether this is a local (worktree) environment */
  isLocal?: boolean;
  cols?: number;
  rows?: number;
  onData?: (data: Uint8Array) => unknown;
  /** Reconcile the client view with an authoritative backend buffer snapshot. */
  onReplay?: (
    data: Uint8Array,
    metadata: {
      preserveExisting: boolean;
      append?: boolean;
      historyTruncated?: boolean;
      historyGap?: boolean;
      degraded?: "snapshot-error" | "truncated";
      error?: string;
    },
  ) => unknown;
  /** Stable tab identity used by the backend to make session creation idempotent. */
  terminalKey?: string;
  /** Existing session ID to reconnect to (for tab moves between panes) */
  existingSessionId?: string | null;
  /** If true, don't close the session on unmount (session persists for tab moves) */
  persistSession?: boolean;
  /** User to run the terminal session as (e.g., "orkroot" for root access) */
  user?: string;
  /** Replay the backend's bounded output buffer when attaching to an existing PTY */
  replayOutputBuffer?: boolean;
  /** Whether the pane and its environment are visible. Applies to demand-driven transports. */
  outputVisible?: boolean;
  /** Attach only to an existing backend-owned PTY; never create a replacement session. */
  attachExistingOnly?: boolean;
  /** Persist prompt and settled-output activity for this environment-owned agent PTY. */
  trackEnvironmentActivity?: boolean;
  /**
   * Where the xterm buffer this hook writes into stands in the session's
   * output stream, kept beside the xterm instance across remounts
   * (`terminal-resume-cursor.ts`). A replaying attachment resumes from it,
   * asking only for the output it missed, and keeps it current.
   */
  resumeSlot?: TerminalResumeSlot;
  /**
   * What the input-failure toast's Reconnect does, when the owner recovers a
   * terminal differently from a plain reattach (a launched tab asks the backend
   * for a new shell). Defaults to this hook's own `reconnect`. The callback
   * must not route back through the toast, so it should call `reconnect`.
   */
  onReconnectRequest?: () => void;
}

interface UseTerminalReturn {
  sessionId: string | null;
  bootstrapped: boolean;
  isConnected: boolean;
  isConnecting: boolean;
  error: string | null;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** Publish a successful backend bootstrap only if this session still owns the hook. */
  markBootstrapped: (sessionId: string) => boolean;
  /**
   * Reports this view's geometry after a layout change. The backend applies it
   * only while this window owns the shared terminal's size, or nobody does
   * (`terminal-size-client.ts`).
   */
  resize: (cols: number, rows: number) => Promise<boolean>;
  /**
   * Takes the shared terminal's size for this window and applies this
   * geometry. For deliberate interaction only: focus, a click, typing.
   */
  claimSize: (cols: number, rows: number) => Promise<boolean>;
  write: (data: string) => Promise<void>;
  /** Tear down the current attachment and attach again from scratch. */
  reconnect: () => Promise<void>;
}

/**
 * The terminal commands of `scope`'s node (plan item 3010): the
 * `@/lib/backend` named exports (which suites mock) on the app's command
 * scope, otherwise the scope's own client. Input therefore goes through that
 * node's transport, whose input sequencer orders it per node.
 */
export function terminalBackendForScope(scope: NodeScope) {
  return {
    ...backendApiForScope(scope, createTerminalsApi, {
      acknowledgeTerminalSnapshot: backend.acknowledgeTerminalSnapshot,
      createTerminalSession: backend.createTerminalSession,
      detachTerminal: backend.detachTerminal,
      getTerminalOutputSnapshot: backend.getTerminalOutputSnapshot,
      getTerminalSession: backend.getTerminalSession,
      getTerminalStateSnapshot: backend.getTerminalStateSnapshot,
      rejectTerminalSnapshot: backend.rejectTerminalSnapshot,
      claimTerminalSize: backend.claimTerminalSize,
      releaseTerminalSize: backend.releaseTerminalSize,
      resizeTerminal: backend.resizeTerminal,
      resumeTerminalInput: backend.resumeTerminalInput,
      startTerminalSession: backend.startTerminalSession,
      writeTerminal: backend.writeTerminal,
    }),
    ...backendApiForScope(scope, createWorkflowsApi, {
      closeLocalTerminalSession: backend.closeLocalTerminalSession,
      createLocalTerminalSession: backend.createLocalTerminalSession,
      resizeLocalTerminal: backend.resizeLocalTerminal,
      startLocalTerminalSession: backend.startLocalTerminalSession,
      writeLocalTerminal: backend.writeLocalTerminal,
    }),
  };
}

/**
 * One session's output frames on `scope`'s node. The app's command scope keeps
 * the window `listen` (what suites mock); any other scope reads its client's
 * terminal transport (`scope.client.terminal`), with the same readiness wait
 * and abort.
 */
function listenTerminalOutput(
  scope: NodeScope,
  sessionId: string,
  handler: (payload: TerminalOutputPayload) => unknown,
  signal: AbortSignal,
): Promise<UnlistenFn> {
  const event = `terminal-output-${sessionId}`;
  if (isAppCommandScope(scope)) {
    return listen<TerminalOutputPayload>(event, (message) => handler(message.payload), { signal });
  }
  const terminal = scope.client.terminal;
  return listenOn<TerminalOutputPayload>(
    {
      listen: (_event, callback) =>
        terminal.listenOutput(sessionId, callback as (payload: unknown) => void),
      eventStreamReady: () => terminal.outputReady(sessionId),
    },
    event,
    (message) => handler(message.payload),
    { signal },
  );
}

/**
 * The stream-reconnected notices a replaying terminal re-reads on. The app's
 * command scope keeps both window events; any other scope follows its
 * client's connection (`onReconnectInScope`).
 */
async function listenTerminalReconnects(
  scope: NodeScope,
  handler: () => void,
  signal: AbortSignal,
  isDisposed: () => boolean,
): Promise<UnlistenFn[]> {
  const unlisteners: UnlistenFn[] = [];
  if (!isAppCommandScope(scope)) {
    const unlisten = await onReconnectInScope(scope, handler);
    if (isDisposed() || signal.aborted) safelyUnlisten(unlisten);
    else unlisteners.push(unlisten);
    return unlisteners;
  }
  for (const event of [
    NATIVE_EVENT_STREAM_CONNECTED_EVENT,
    TERMINAL_EVENT_STREAM_CONNECTED_EVENT,
  ]) {
    const unlisten = await listen(event, handler, { signal });
    if (isDisposed()) {
      safelyUnlisten(unlisten);
      break;
    }
    unlisteners.push(unlisten);
  }
  return unlisteners;
}

function safelyUnlisten(unlisten: UnlistenFn | null): void {
  if (!unlisten) return;
  try {
    unlisten();
  } catch (error) {
    log.error("listener.remove-failed", { error: formatLogError(error) });
  }
}

export function useTerminal({
  containerId,
  environmentId,
  isLocal = false,
  cols = 80,
  rows = 24,
  onData,
  onReplay,
  terminalKey,
  existingSessionId,
  persistSession = false,
  user,
  replayOutputBuffer = false,
  outputVisible = true,
  attachExistingOnly = false,
  trackEnvironmentActivity = false,
  onReconnectRequest,
  resumeSlot,
}: UseTerminalOptions): UseTerminalReturn {
  const nodeBackend = useScopeBackend();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The node this terminal's PTY lives on (plan item 3010).
  const scope = useNodeScope();
  const api = useMemo(() => terminalBackendForScope(scope), [scope]);
  const shouldListenOutput =
    outputVisible || !replayOutputBuffer || !scope.client.terminal.suspendOutputWhenHidden;
  const outputVisibleRef = useRef(shouldListenOutput);
  const checkSilentOutputRef = useRef<(() => void) | null>(null);
  const syncOutputVisibilityRef = useRef<((visible: boolean) => void) | null>(null);

  useLayoutEffect(() => {
    outputVisibleRef.current = shouldListenOutput;
    syncOutputVisibilityRef.current?.(shouldListenOutput);
  }, [shouldListenOutput]);

  const unlistenRef = useRef<UnlistenFn | null>(null);
  const listenAbortControllerRef = useRef<AbortController | null>(null);
  const onDataRef = useRef(onData);
  const onReplayRef = useRef(onReplay);
  const resumeSlotRef = useRef(resumeSlot);
  const isConnectedRef = useRef(false);
  const isConnectingRef = useRef(false);
  const connectGenerationRef = useRef(0);
  const isMountedRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const activeSessionLocalRef = useRef(isLocal);
  const persistSessionRef = useRef(persistSession);
  const isLocalRef = useRef(isLocal);

  // Keep onData ref up to date
  useEffect(() => {
    onDataRef.current = onData;
  }, [onData]);

  useEffect(() => {
    onReplayRef.current = onReplay;
  }, [onReplay]);

  // A layout effect, so a connect started by a mount effect already sees it.
  useLayoutEffect(() => {
    resumeSlotRef.current = resumeSlot;
  }, [resumeSlot]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const cleanupEventListener = useCallback(() => {
    listenAbortControllerRef.current?.abort();
    listenAbortControllerRef.current = null;
    const unlisten = unlistenRef.current;
    if (unlisten) {
      unlistenRef.current = null;
      safelyUnlisten(unlisten);
    }
  }, []);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    persistSessionRef.current = persistSession;
  }, [persistSession]);

  useEffect(() => {
    isLocalRef.current = isLocal;
  }, [isLocal]);

  const terminalTargetIdentity = createTerminalTargetIdentity({
    containerId,
    environmentId,
    isLocal,
    terminalKey,
    user,
    replayOutputBuffer,
    attachExistingOnly,
    trackEnvironmentActivity,
  });
  const previousTerminalTargetIdentityRef = useRef(terminalTargetIdentity);
  const previousExistingSessionIdRef = useRef(existingSessionId ?? null);

  // Invalidate all pending work when any part of the terminal target changes.
  // The generation changes even before a session ID exists, so awaits in status,
  // create, listener registration, snapshot, and start cannot publish stale state.
  useEffect(() => {
    const nextExistingSessionId = existingSessionId ?? null;
    const targetChanged = previousTerminalTargetIdentityRef.current !== terminalTargetIdentity;
    const requestedSessionChanged = previousExistingSessionIdRef.current !== nextExistingSessionId;
    if (!targetChanged && !requestedSessionChanged) return;

    previousTerminalTargetIdentityRef.current = terminalTargetIdentity;
    previousExistingSessionIdRef.current = nextExistingSessionId;

    // PersistentTerminal publishes the session returned by this hook into its
    // store, which then feeds back as existingSessionId. That is adoption of the
    // current connection, not a request to replace it.
    if (
      !targetChanged &&
      requestedSessionChanged &&
      nextExistingSessionId === sessionIdRef.current
    ) {
      return;
    }

    connectGenerationRef.current += 1;
    cleanupEventListener();

    const activeSessionId = sessionIdRef.current;
    if (activeSessionId && !persistSessionRef.current) {
      if (activeSessionLocalRef.current) {
        void api.closeLocalTerminalSession(activeSessionId).catch(() => {});
      } else {
        void api.detachTerminal(activeSessionId).catch(() => {});
      }
    }

    sessionIdRef.current = null;
    isConnectedRef.current = false;
    isConnectingRef.current = false;
    setSessionId(null);
    setBootstrapped(false);
    setIsConnected(false);
    setIsConnecting(false);
    setError(null);
  }, [terminalTargetIdentity, existingSessionId, cleanupEventListener, api]);

  const sizeAttachmentRef = useRef<{
    sessionId: string;
    scope: NodeScope;
    state: TerminalSizeSession;
  } | null>(null);
  useLayoutEffect(() => {
    if (!sessionId) return;
    let sessions = terminalSizeSessions.get(scope);
    if (!sessions) {
      sessions = new Map();
      terminalSizeSessions.set(scope, sessions);
    }
    let state = sessions.get(sessionId);
    if (!state) {
      state = { views: 0, pending: 0 };
      sessions.set(sessionId, state);
    }
    state.views += 1;
    const attachment = { sessionId, scope, state };
    sizeAttachmentRef.current = attachment;

    return () => {
      sizeAttachmentRef.current = null;
      state.views -= 1;
      if (state.views > 0) return;

      // Drain both input-ordered resizes and independent claims before release.
      // A replacement view waits for the release before applying its own size.
      const release = Promise.all([state.release, state.drain?.promise])
        .then(() => api.releaseTerminalSize(sessionId, terminalSizeClientId()))
        .catch((err: unknown) => {
          log.debug("size.release-failed", () => ({ sessionId, error: formatLogError(err) }));
        })
        .finally(() => {
          if (state.release !== release) return;
          state.release = undefined;
          if (state.views === 0) sessions.delete(sessionId);
        });
      state.release = release;
    };
  }, [api, scope, sessionId]);

  const runSizeOperation = useCallback(
    async (operation: (isAttached: () => boolean) => Promise<boolean>) => {
      const attachment = sizeAttachmentRef.current;
      if (!attachment || attachment.sessionId !== sessionId || attachment.scope !== scope)
        return false;
      const isAttached = () =>
        sizeAttachmentRef.current === attachment && sessionIdRef.current === sessionId;
      const { state } = attachment;
      if (state.release) await state.release;
      if (!isAttached()) return false;
      state.drain ??= Promise.withResolvers<void>();
      state.pending += 1;
      try {
        return (await operation(isAttached)) && isAttached();
      } finally {
        state.pending -= 1;
        if (state.pending === 0) {
          state.drain.resolve();
          state.drain = undefined;
        }
      }
    },
    [scope, sessionId],
  );

  // Unmount means "not currently visible", not "stop the terminal". Always
  // release only renderer consumption here; explicit disconnect/tab-close
  // actions own backend process teardown.
  useEffect(() => {
    return () => {
      log.debug("session.unmounted", () => ({
        sessionId: sessionIdRef.current,
        persist: persistSessionRef.current,
      }));
      connectGenerationRef.current += 1;
      if (unlistenRef.current) {
        log.debug("listener.released", () => ({ sessionId: sessionIdRef.current }));
      }
      cleanupEventListener();
      isConnectedRef.current = false;
      isConnectingRef.current = false;
    };
  }, [cleanupEventListener]);

  const connect = useCallback(async () => {
    log.debug("connect.called", () => ({
      containerId,
      environmentId,
      isLocal,
      existingSessionId,
      attachExistingOnly,
    }));

    if (attachExistingOnly && !existingSessionId) {
      setError(null);
      return;
    }
    if (isLocal ? !environmentId : !containerId) {
      setError(
        isLocal ? "No environment ID provided for local environment" : "No container ID provided",
      );
      return;
    }
    if (isConnectingRef.current || isConnectedRef.current) return;

    isConnectingRef.current = true;
    const connectGeneration = connectGenerationRef.current + 1;
    connectGenerationRef.current = connectGeneration;
    const isCurrentConnect = () => connectGenerationRef.current === connectGeneration;
    setIsConnecting(true);
    setError(null);

    let targetSessionId: string | null = null;
    let targetCreated = false;
    let targetShouldStart = false;
    let existingSessionRunning: boolean | null = null;
    let targetBootstrapped = false;

    // Stable/persistent sessions are backend-owned and may have been adopted by
    // another renderer after create returned. Only ephemeral renderer-owned
    // sessions can be destroyed by stale or failed connection work.
    const releaseCreatedSession = async (id: string | null, created: boolean): Promise<void> => {
      const backendOwnsStableSession = Boolean(terminalKey) && Boolean(environmentId);
      if (!id || !created || backendOwnsStableSession) return;
      if (isLocal) {
        await api.closeLocalTerminalSession(id).catch(() => {});
      } else {
        await api.detachTerminal(id).catch(() => {});
      }
    };

    const createSession = async (): Promise<backend.TerminalSessionCreateResult> => {
      if (isLocal) {
        return api.createLocalTerminalSession(
          environmentId!,
          cols,
          rows,
          trackEnvironmentActivity,
          terminalKey,
        );
      }
      return api.createTerminalSession(
        containerId!,
        cols,
        rows,
        user,
        trackEnvironmentActivity,
        environmentId,
        terminalKey,
      );
    };

    type OutputAttachment = {
      dispose: UnlistenFn;
      reconcileInitial: () => Promise<void>;
    };

    const attachOutput = async (
      id: string,
      preserveExisting: boolean,
    ): Promise<OutputAttachment> => {
      type PendingOutput = {
        data: Uint8Array;
        revision: number | null;
        generation: number | null;
      };

      const listenAbortController = new AbortController();
      listenAbortControllerRef.current = listenAbortController;
      const pendingLiveOutput: PendingOutput[] = [];
      let pendingLiveBytes = 0;
      let pendingLiveOverflow = false;
      let disposed = false;
      let outputController: AbortController | null = null;
      let stopOutput: UnlistenFn | null = null;
      let outputReady = Promise.resolve();
      let initialSnapshotRequested = false;
      let outputSnapshotStarted = false;
      // Buffer immediately; output can arrive after the output listener is
      // registered but before the lifecycle listener and first snapshot exist.
      let snapshotPending = replayOutputBuffer;
      let activeGeneration: number | null = null;
      let lastAppliedRevision = 0;
      let lastReceivedRevision = 0;
      let liveApplicationTail = Promise.resolve();
      let reconciliationQueued = false;
      let reconciliationPromise: Promise<void> | null = null;
      let reconciliationRetryTimer: ReturnType<typeof setTimeout> | null = null;
      let snapshotErrorActive = false;
      // The xterm buffer outlives this attachment. Its cursor is published
      // only while it describes the buffer exactly: after a snapshot or delta
      // was applied, and as each later frame is parsed.
      const resume = replayOutputBuffer ? resumeSlotRef.current : undefined;
      const cursorOwner = Symbol();
      let cursorTrusted = false;
      const publishCursor = (): void => {
        if (!resume || resume.owner !== cursorOwner) return;
        resume.cursor =
          cursorTrusted && activeGeneration !== null
            ? { sessionId: id, generation: activeGeneration, revision: lastAppliedRevision }
            : null;
      };
      const distrustCursor = (): void => {
        cursorTrusted = false;
        publishCursor();
      };

      const bufferLiveOutput = (pending: PendingOutput): void => {
        if (
          pendingLiveOutput.length >= TERMINAL_RECONCILE_BUFFER_MAX_FRAMES ||
          pendingLiveBytes + pending.data.byteLength > TERMINAL_RECONCILE_BUFFER_MAX_BYTES
        ) {
          pendingLiveOutput.length = 0;
          pendingLiveBytes = 0;
          pendingLiveOverflow = true;
          reconciliationQueued = true;
          return;
        }
        pendingLiveOutput.push(pending);
        pendingLiveBytes += pending.data.byteLength;
      };

      const applyReplay = async (
        data: Uint8Array,
        metadata: Parameters<NonNullable<UseTerminalOptions["onReplay"]>>[1],
      ): Promise<void> => {
        if (disposed || !isCurrentConnect()) throw new DOMException("Aborted", "AbortError");
        const application = Promise.resolve(onReplayRef.current?.(data, metadata));
        let onAbort: (() => void) | null = null;
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          listenAbortController.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          await Promise.race([application, aborted]);
        } finally {
          if (onAbort) listenAbortController.signal.removeEventListener("abort", onAbort);
        }
      };

      const applyLiveOutput = (pending: PendingOutput): Promise<void> => {
        let outputApplication: unknown;
        try {
          // Invoke immediately so xterm receives frames in transport order. Its
          // completion promise is then sequenced with earlier applications.
          outputApplication = onDataRef.current?.(pending.data);
        } catch (error) {
          outputApplication = Promise.reject(error);
        }
        const application = Promise.all([liveApplicationTail, outputApplication]).then(() => {
          if (
            pending.revision !== null &&
            pending.generation !== null &&
            pending.generation === activeGeneration
          ) {
            lastAppliedRevision = Math.max(lastAppliedRevision, pending.revision);
          }
          publishCursor();
        });
        liveApplicationTail = application.catch(() => {
          // A rejected parser write can have applied part of its frame. Only
          // a replacement snapshot can recover the exact parser state.
          activeGeneration = null;
          distrustCursor();
          if (replayOutputBuffer) snapshotPending = true;
          void reconcileSnapshot();
        });
        return application;
      };

      const deliverWithoutSnapshot = (pending: PendingOutput): void => {
        // Legacy payloads have no cursor and therefore cannot be deduplicated.
        if (pending.revision === null || pending.generation === null) {
          void applyLiveOutput(pending).catch(() => undefined);
          return;
        }

        if (activeGeneration !== pending.generation) {
          activeGeneration = pending.generation;
          lastAppliedRevision = 0;
          lastReceivedRevision = 0;
          distrustCursor();
        }
        if (pending.revision <= lastReceivedRevision) return;
        lastReceivedRevision = pending.revision;
        void applyLiveOutput(pending).catch(() => undefined);
      };

      const reconcileOnce = async (): Promise<void> => {
        snapshotPending = true;
        // Whatever this reconciliation writes replaces or extends the buffer;
        // until it has, the kept cursor no longer describes it.
        distrustCursor();
        try {
          await liveApplicationTail;
          if (disposed || !isCurrentConnect()) return;
          const requestedCursor =
            activeGeneration === null
              ? undefined
              : { revision: lastAppliedRevision, generation: activeGeneration };
          let snapshot: backend.TerminalOutputSnapshot | backend.TerminalStateSnapshot | null =
            requestedCursor
              ? await api.getTerminalOutputSnapshot(id, requestedCursor).catch(() => null)
              : null;
          if (disposed || !isCurrentConnect()) return;
          // A delta from a different generation cannot restore the screen.
          if (snapshot?.mode === "delta" && snapshot.generation !== requestedCursor?.generation) {
            snapshot = null;
          }
          let stateSnapshot: Awaited<ReturnType<typeof backend.getTerminalStateSnapshot>> = null;
          if (!snapshot || snapshot.mode !== "delta") {
            stateSnapshot = await api.getTerminalStateSnapshot(id).catch(() => null);
            if (disposed || !isCurrentConnect()) return;
            if (!stateSnapshot && !snapshot) snapshot = await api.getTerminalOutputSnapshot(id);
          }
          if (disposed || !isCurrentConnect()) return;

          if (
            snapshot?.mode === "delta" &&
            requestedCursor &&
            snapshot.generation === requestedCursor.generation
          ) {
            if (snapshot.output) {
              await applyReplay(new TextEncoder().encode(snapshot.output), {
                preserveExisting: true,
                append: true,
              });
            }
          } else if (stateSnapshot) {
            await applyReplay(
              new TextEncoder().encode(`${stateSnapshot.output}${stateSnapshot.pendingOutput}`),
              {
                preserveExisting: false,
                historyTruncated: stateSnapshot.historyTruncated,
                historyGap: stateSnapshot.historyGap,
              },
            );
            snapshot = stateSnapshot;
          } else {
            if (!snapshot) throw new Error("Backend returned no terminal recovery snapshot");
            if ("truncated" in snapshot && snapshot.truncated) {
              throw new Error("Backend cannot provide a safe current-state terminal snapshot");
            }
            await applyReplay(new TextEncoder().encode(snapshot.output), {
              // A reconciliation fallback replaces the local view exactly.
              preserveExisting: requestedCursor ? false : preserveExisting,
            });
          }
          if (disposed || !isCurrentConnect()) return;
          if (!snapshot) throw new Error("Backend returned no terminal recovery snapshot");
          await api.acknowledgeTerminalSnapshot(id, snapshot).catch(() => undefined);
          if (disposed || !isCurrentConnect()) return;
          activeGeneration = snapshot.generation;
          lastAppliedRevision = snapshot.revision;
          lastReceivedRevision = snapshot.revision;
          cursorTrusted = true;
          publishCursor();
          if (snapshotErrorActive) {
            snapshotErrorActive = false;
            setError(null);
          }

          const buffered = pendingLiveOutput.splice(0);
          pendingLiveBytes = 0;
          if (pendingLiveOverflow) {
            pendingLiveOverflow = false;
            reconciliationQueued = true;
            return;
          }
          snapshotPending = false;
          for (const pending of buffered) {
            if (disposed || !isCurrentConnect()) return;
            if (pending.revision === null || pending.generation === null) {
              await applyLiveOutput(pending);
              continue;
            }
            if (pending.generation !== activeGeneration) {
              bufferLiveOutput(pending);
              reconciliationQueued = true;
              continue;
            }
            if (pending.revision <= lastAppliedRevision) continue;
            if (pending.revision !== lastReceivedRevision + 1) {
              bufferLiveOutput(pending);
              reconciliationQueued = true;
              continue;
            }
            lastReceivedRevision = pending.revision;
            await applyLiveOutput(pending);
          }
        } catch (snapshotError) {
          if (disposed || !isCurrentConnect()) return;
          log.warn("output.reconcile-failed", {
            sessionId: id,
            error: formatLogError(snapshotError),
          });
          snapshotErrorActive = true;
          const message =
            snapshotError instanceof Error ? snapshotError.message : "Unknown snapshot error";
          setError(`Failed to synchronize terminal output: ${message}`);
          try {
            await applyReplay(new Uint8Array(), {
              preserveExisting,
              degraded: "snapshot-error",
              error: message,
            });
          } catch {
            // The degraded replay can fail too. Live output can still be delivered.
          }
          if (disposed || !isCurrentConnect()) return;
          void api.rejectTerminalSnapshot(id).catch(() => undefined);

          // Keep the existing view. Live output should continue even though
          // history cannot be made authoritative until a later reconnect.
          snapshotPending = false;
          const buffered = pendingLiveOutput.splice(0);
          pendingLiveBytes = 0;
          pendingLiveOverflow = false;
          for (const pending of buffered) deliverWithoutSnapshot(pending);
        } finally {
          snapshotPending = false;
        }
      };

      const reconcileSnapshot = (): Promise<void> => {
        if (disposed || !isCurrentConnect() || !outputSnapshotStarted || !replayOutputBuffer) {
          return Promise.resolve();
        }
        if (reconciliationPromise) {
          reconciliationQueued = true;
          return reconciliationPromise;
        }

        // Deferring the runner one microtask ensures the promise is assigned
        // before a synchronously resolved snapshot can trigger more events.
        reconciliationPromise = Promise.resolve()
          .then(async () => {
            let attempts = 0;
            do {
              reconciliationQueued = false;
              await reconcileOnce();
              attempts += 1;
            } while (
              reconciliationQueued &&
              // One coalesced follow-up closes the normal event/snapshot race.
              // If an inconsistent backend keeps returning an older generation,
              // wait for the next live/reconnect trigger instead of tight-looping.
              attempts < 2 &&
              !disposed &&
              outputSnapshotStarted &&
              isCurrentConnect()
            );
          })
          .finally(() => {
            reconciliationPromise = null;
            if (reconciliationQueued && !disposed && outputSnapshotStarted && isCurrentConnect()) {
              if (reconciliationRetryTimer) clearTimeout(reconciliationRetryTimer);
              reconciliationRetryTimer = setTimeout(() => {
                reconciliationRetryTimer = null;
                void reconcileSnapshot();
              }, TERMINAL_RECONCILE_RETRY_MS);
            }
          });
        return reconciliationPromise;
      };

      // A reconnected stream or terminal-scoped desync can mean the backend
      // restarted and took this PTY with it. Reconciliation then redraws saved
      // history over a session that no longer exists, and every keystroke is
      // refused. Drop the stale connection so the owner starts a replacement
      // shell. Attach-only sessions are backend-owned and never replaced here.
      const releaseIfSessionStopped = async (): Promise<void> => {
        if (attachExistingOnly || disposed || !isCurrentConnect()) return;
        const status = await api.getTerminalSession(id).catch(() => null);
        if (disposed || !isCurrentConnect() || !isConnectedRef.current) return;
        if (status?.id !== id || status.running !== false || sessionIdRef.current !== id) return;
        log.warn("session.stopped-while-disconnected", { sessionId: id });
        connectGenerationRef.current += 1;
        cleanupEventListener();
        sessionIdRef.current = null;
        isConnectedRef.current = false;
        isConnectingRef.current = false;
        setSessionId(null);
        setBootstrapped(false);
        setIsConnected(false);
        setIsConnecting(false);
      };

      // Input and output travel independently. A writable PTY can outlive a
      // silent output stream without a disconnect or a later frame to expose
      // the revision gap. After a delivered write, a check reads the snapshot
      // once no new output has arrived for the silence window. Writes share a
      // pending check; one delivered after a check was armed has not had its
      // full window, so it gets a trailing check of its own. Only output that
      // advances the stream cancels a check: a duplicate frame is no sign of
      // life, and output a write's acknowledgement wait overlapped may be an
      // earlier keystroke's echo rather than this one's response.
      let silenceTimer: ReturnType<typeof setTimeout> | null = null;
      let silenceCheckRunning = false;
      /** Output frames that advanced the stream, or triggered a reconciliation. */
      let outputProgress = 0;
      /** Delivered writes the silence check has to cover. */
      let quietWrites = 0;
      /** Writes a completed check, or later progress, has covered. */
      let coveredWrites = 0;
      /** Writes delivered before the pending timer was armed. */
      let armedWrites = 0;
      const clearSilenceTimer = () => {
        if (silenceTimer !== null) clearTimeout(silenceTimer);
        silenceTimer = null;
      };
      const noteOutputProgress = () => {
        outputProgress += 1;
        coveredWrites = quietWrites;
        clearSilenceTimer();
      };
      const armSilenceCheck = () => {
        if (
          silenceTimer !== null ||
          silenceCheckRunning ||
          coveredWrites >= quietWrites ||
          disposed ||
          !isCurrentConnect() ||
          !outputSnapshotStarted ||
          !replayOutputBuffer
        )
          return;
        armedWrites = quietWrites;
        silenceTimer = setTimeout(runSilenceCheck, TERMINAL_INPUT_SILENCE_MS);
      };
      const recoverSilentOutput = () => {
        // Listeners stay registered: removing the last one would tear down a
        // WebSocket channel that still owes acknowledgements for input, and a
        // shared stream stays shared. The transport replaces the carrier, and
        // its reopen or resubscription reconciles the handoff.
        let recovering = false;
        try {
          recovering = scope.client.terminal.recoverOutput?.(id) ?? false;
        } catch (error) {
          log.warn("output.recover-failed", { sessionId: id, error: formatLogError(error) });
        }
        if (!recovering) {
          // Main owns the stream, or nothing holds one: snapshots keep
          // catching this terminal up after each quiet write.
          log.debug("output.recover-unavailable", () => ({ sessionId: id }));
          return;
        }
        log.info("output.recovered-silent-stream", { sessionId: id });
      };
      const runSilenceCheck = (): void => {
        silenceTimer = null;
        if (disposed || !isCurrentConnect() || !outputSnapshotStarted) return;
        const through = armedWrites;
        const activity = outputProgress;
        const generation = activeGeneration;
        const revision = lastReceivedRevision;
        silenceCheckRunning = true;
        void reconcileSnapshot()
          .then(() => {
            // A password prompt or a program with echo off may have produced
            // nothing. Only replace a carrier the snapshot proved missed output.
            if (
              disposed ||
              !isCurrentConnect() ||
              !outputSnapshotStarted ||
              activity !== outputProgress ||
              !cursorTrusted ||
              (generation === activeGeneration && lastAppliedRevision <= revision)
            )
              return;
            recoverSilentOutput();
          })
          .catch(() => undefined)
          .finally(() => {
            silenceCheckRunning = false;
            coveredWrites = Math.max(coveredWrites, through);
            armSilenceCheck();
          });
      };
      const checkSilentOutput = () => {
        if (disposed || !isCurrentConnect() || !outputSnapshotStarted || !replayOutputBuffer)
          return;
        quietWrites += 1;
        armSilenceCheck();
      };

      const handleOutput = (payload: TerminalOutputPayload) => {
        if (disposed || !isCurrentConnect()) return;
        const data = decodeTerminalOutputPayload(payload);
        if (data === null) {
          // A desync triggers its own reconciliation.
          noteOutputProgress();
          void releaseIfSessionStopped();
          return reconcileSnapshot();
        }
        const cursor = terminalOutputCursor(payload);
        const pending: PendingOutput = {
          data,
          revision: cursor.revision,
          generation: cursor.generation,
        };
        // A frame already covered (a replay overlapping a snapshot, or a
        // repeat) says nothing about whether the stream still delivers.
        if (
          pending.revision === null ||
          pending.generation === null ||
          pending.generation !== activeGeneration ||
          pending.revision > lastReceivedRevision
        ) {
          noteOutputProgress();
        }

        if (snapshotPending) {
          bufferLiveOutput(pending);
          return;
        }
        if (pending.revision === null || pending.generation === null) {
          return applyLiveOutput(pending);
        }
        if (activeGeneration === null) {
          activeGeneration = pending.generation;
          lastAppliedRevision = 0;
          lastReceivedRevision = pending.revision;
          return applyLiveOutput(pending);
        }
        if (
          pending.generation !== activeGeneration ||
          pending.revision > lastReceivedRevision + 1
        ) {
          bufferLiveOutput(pending);
          return reconcileSnapshot();
        }
        if (pending.revision <= lastReceivedRevision) return;
        lastReceivedRevision = pending.revision;
        return applyLiveOutput(pending);
      };

      const reconcileWhenReady = async (): Promise<void> => {
        const controller = outputController;
        if (!controller) return;
        await outputReady;
        if (controller !== outputController || disposed || !isCurrentConnect()) return;
        outputSnapshotStarted = true;
        await reconcileSnapshot();
      };

      const syncOutputVisibility = (visible: boolean): void => {
        if (visible === Boolean(outputController)) return;
        outputSnapshotStarted = false;
        if (!visible) {
          // A hidden pane listens to nothing; revealing it reads a snapshot.
          noteOutputProgress();
          outputController?.abort();
          outputController = null;
          safelyUnlisten(stopOutput);
          stopOutput = null;
          outputReady = Promise.resolve();
          return;
        }
        const controller = new AbortController();
        outputController = controller;
        snapshotPending = replayOutputBuffer;
        outputReady = listenTerminalOutput(scope, id, handleOutput, controller.signal)
          .then((unlisten) => {
            if (controller.signal.aborted) safelyUnlisten(unlisten);
            else stopOutput = unlisten;
          })
          .catch((error: unknown) => {
            if (!controller.signal.aborted) throw error;
          });
        if (!initialSnapshotRequested) {
          // The initial attachment awaits this; visibility can replace it
          // while the lifecycle subscription is still being registered.
          void outputReady.catch(() => undefined);
        } else {
          void reconcileWhenReady().catch((error: unknown) => {
            if (disposed || outputController !== controller) return;
            setError(
              error instanceof Error ? error.message : "Failed to listen for terminal output",
            );
          });
        }
      };

      const reconnectUnlisteners: UnlistenFn[] = [];
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        if (resume) {
          // Writes already handed to xterm still land after this, and keep
          // the cursor current as they do; the next attachment waits for them.
          const pendingReplay = reconciliationPromise;
          resume.settled = Promise.allSettled([
            resume.settled,
            liveApplicationTail,
            pendingReplay,
          ]).then(() => undefined);
        }
        listenAbortController.abort();
        if (listenAbortControllerRef.current === listenAbortController) {
          listenAbortControllerRef.current = null;
        }
        if (checkSilentOutputRef.current === checkSilentOutput) checkSilentOutputRef.current = null;
        if (syncOutputVisibilityRef.current === syncOutputVisibility) {
          syncOutputVisibilityRef.current = null;
        }
        syncOutputVisibility(false);
        clearSilenceTimer();
        for (const unlisten of reconnectUnlisteners) safelyUnlisten(unlisten);
        if (reconciliationRetryTimer) clearTimeout(reconciliationRetryTimer);
        reconciliationRetryTimer = null;
      };

      // Lifecycle and live output have separate subscriptions. Hiding a pane
      // changes only output demand, leaving the terminal attached.
      unlistenRef.current = dispose;
      syncOutputVisibilityRef.current = syncOutputVisibility;
      checkSilentOutputRef.current = checkSilentOutput;
      try {
        syncOutputVisibility(outputVisibleRef.current);
        await outputReady;
        if (replayOutputBuffer) {
          reconnectUnlisteners.push(
            ...(await listenTerminalReconnects(
              scope,
              () => {
                void reconcileSnapshot();
                void releaseIfSessionStopped();
              },
              listenAbortController.signal,
              () => disposed,
            )),
          );
        }
      } catch (listenerError) {
        dispose();
        if (unlistenRef.current === dispose) {
          unlistenRef.current = null;
        }
        throw listenerError;
      }

      if (!isCurrentConnect()) {
        dispose();
        if (unlistenRef.current === dispose) {
          unlistenRef.current = null;
        }
        return {
          dispose: () => {},
          reconcileInitial: async () => {},
        };
      }

      return {
        dispose,
        reconcileInitial: async () => {
          // A buffer that already holds this session's output up to a kept
          // cursor asks only for what came after it. The reconciliation below
          // falls back to the full snapshot when the backend no longer has it.
          if (resume) {
            const cursor = await resumableCursor(resume, id);
            if (disposed || !isCurrentConnect()) return;
            // Claim publication after the wait. An older write can still finish
            // after the deadline, but its cursor cannot describe this recovery.
            resume.owner = cursorOwner;
            if (cursor && activeGeneration === null) {
              activeGeneration = cursor.generation;
              lastAppliedRevision = cursor.revision;
              lastReceivedRevision = cursor.revision;
            }
          }
          initialSnapshotRequested = true;
          return reconcileWhenReady();
        },
      };
    };

    let targetListenerDisposer: UnlistenFn | null = null;
    const releaseTargetListener = (): void => {
      const dispose = targetListenerDisposer;
      if (!dispose) return;
      targetListenerDisposer = null;
      dispose();
      if (unlistenRef.current === dispose) {
        unlistenRef.current = null;
      }
    };

    const finishAttachment = async (
      id: string,
      created: boolean,
      shouldStart: boolean,
    ): Promise<void> => {
      sessionIdRef.current = id;
      activeSessionLocalRef.current = isLocal;
      setSessionId(id);
      cleanupEventListener();
      const attachment = await attachOutput(id, created);
      targetListenerDisposer = attachment.dispose;
      if (!isCurrentConnect()) {
        releaseTargetListener();
        await releaseCreatedSession(id, created);
        return;
      }
      await attachment.reconcileInitial();
      if (!isCurrentConnect()) {
        releaseTargetListener();
        await releaseCreatedSession(id, created);
        return;
      }
      if (shouldStart) {
        if (isLocal) {
          await api.startLocalTerminalSession(id);
        } else {
          await api.startTerminalSession(id);
        }
      }
    };

    try {
      if (existingSessionId) {
        const existingStatus = await nodeBackend
          .getTerminalSession(existingSessionId)
          .catch(() => null);
        if (!isCurrentConnect()) return;
        existingSessionRunning = existingStatus?.running ?? false;
        targetBootstrapped = existingStatus?.bootstrapped ?? false;
        if (existingSessionRunning || attachExistingOnly) {
          targetSessionId = existingSessionId;
        } else {
          const created = await createSession();
          targetSessionId = created.sessionId;
          targetCreated = created.created;
          targetShouldStart = true;
          targetBootstrapped = created.bootstrapped;
        }
      } else {
        const created = await createSession();
        targetSessionId = created.sessionId;
        targetCreated = created.created;
        targetShouldStart = true;
        targetBootstrapped = created.bootstrapped;
      }

      if (!isCurrentConnect()) {
        await releaseCreatedSession(targetSessionId, targetCreated);
        return;
      }

      await finishAttachment(targetSessionId, targetCreated, targetShouldStart);
      if (!isCurrentConnect()) return;

      if (attachExistingOnly && existingSessionRunning === false) {
        setError("Backend terminal session is not running");
        return;
      }

      isConnectedRef.current = true;
      setBootstrapped(targetBootstrapped);
      setIsConnected(true);
    } catch (err) {
      releaseTargetListener();
      if (!isCurrentConnect()) {
        await releaseCreatedSession(targetSessionId, targetCreated);
        if (sessionIdRef.current === targetSessionId) {
          sessionIdRef.current = null;
        }
        return;
      }

      const message = err instanceof Error ? err.message : "Failed to connect to terminal";
      if (attachExistingOnly) {
        setError(message);
        sessionIdRef.current = null;
        isConnectedRef.current = false;
        setSessionId(null);
        setBootstrapped(false);
        toast.error("Terminal connection failed", { description: message });
        return;
      }

      if (existingSessionId) {
        // A failed attach may mean the supplied session disappeared. Use the
        // same attachment/reconciliation path for the replacement.
        await releaseCreatedSession(targetSessionId, targetCreated);
        sessionIdRef.current = null;
        setSessionId(null);
        setBootstrapped(false);
        targetSessionId = null;
        targetCreated = false;
        targetShouldStart = false;

        try {
          const replacement = await createSession();
          targetSessionId = replacement.sessionId;
          targetCreated = replacement.created;
          targetShouldStart = true;
          targetBootstrapped = replacement.bootstrapped;
          if (!isCurrentConnect()) {
            await releaseCreatedSession(targetSessionId, targetCreated);
            return;
          }
          await finishAttachment(targetSessionId, targetCreated, targetShouldStart);
          if (!isCurrentConnect()) return;
          isConnectedRef.current = true;
          setBootstrapped(targetBootstrapped);
          setIsConnected(true);
          return;
        } catch (fallbackErr) {
          releaseTargetListener();
          await releaseCreatedSession(targetSessionId, targetCreated);
          if (!isCurrentConnect()) return;
          const fallbackMessage =
            fallbackErr instanceof Error
              ? fallbackErr.message
              : "Failed to create terminal session";
          setError(`Reconnect failed and new session creation failed: ${fallbackMessage}`);
          toast.error("Terminal connection failed", {
            description: fallbackMessage,
          });
          sessionIdRef.current = null;
          setSessionId(null);
          setBootstrapped(false);
        }
      } else {
        await releaseCreatedSession(targetSessionId, targetCreated);
        setError(message);
        toast.error("Terminal connection failed", { description: message });
        sessionIdRef.current = null;
        isConnectedRef.current = false;
        setSessionId(null);
        setBootstrapped(false);
      }
    } finally {
      // A superseded connect must not clear the in-flight state of the newer
      // generation that replaced it.
      if (isCurrentConnect()) {
        isConnectingRef.current = false;
        if (isMountedRef.current) setIsConnecting(false);
      }
    }
  }, [
    containerId,
    environmentId,
    isLocal,
    cols,
    rows,
    existingSessionId,
    user,
    replayOutputBuffer,
    attachExistingOnly,
    trackEnvironmentActivity,
    terminalKey,
    cleanupEventListener,
    api,
    scope,
    nodeBackend,
  ]);

  const disconnect = useCallback(async () => {
    connectGenerationRef.current += 1;
    isConnectingRef.current = false;
    cleanupEventListener();

    const activeSessionId = sessionIdRef.current;
    const activeSessionIsLocal = activeSessionLocalRef.current;
    sessionIdRef.current = null;
    isConnectedRef.current = false;
    setSessionId(null);
    setBootstrapped(false);
    setIsConnected(false);
    setIsConnecting(false);
    setError(null);

    if (!activeSessionId) return;

    try {
      // Detach terminal (use appropriate method based on isLocal)
      if (activeSessionIsLocal) {
        await api.closeLocalTerminalSession(activeSessionId);
      } else {
        await api.detachTerminal(activeSessionId);
      }
    } catch (err) {
      log.error("session.disconnect-failed", {
        sessionId: activeSessionId,
        error: formatLogError(err),
      });
    } finally {
      // Clear ref immediately to prevent stale writes
      // State was cleared before awaiting the close so stale writes and pending
      // connection phases are cancelled immediately.
    }
  }, [api, cleanupEventListener]);

  const markBootstrapped = useCallback((targetSessionId: string): boolean => {
    if (
      !isMountedRef.current ||
      !isConnectedRef.current ||
      sessionIdRef.current !== targetSessionId
    ) {
      return false;
    }
    setBootstrapped(true);
    return true;
  }, []);

  // A failed write fences the terminal's input queue, while output keeps
  // streaming so the terminal still looks alive. The failure toast's Resume
  // input is the non-destructive way out: it re-arms the queue and keeps the
  // shell. Reconnect restarts the shell, for a terminal that really is broken.
  //
  // `connect` refuses while a renderer-owned connection is already established,
  // so that session has to restart. Attach-only sessions are backend-owned,
  // however, and an explicit detach would destroy their retained history. The
  // renderer may also retain a dead attach-only id after an unsuccessful attach,
  // even though there is no live renderer attachment to release.
  const reconnect = useCallback(async () => {
    if (isConnectedRef.current && !attachExistingOnly) {
      await disconnect();
    } else {
      connectGenerationRef.current += 1;
      // connect() checks the refs synchronously, before React commits the reset.
      isConnectedRef.current = false;
      isConnectingRef.current = false;
      cleanupEventListener();
      sessionIdRef.current = null;
      setSessionId(null);
      setBootstrapped(false);
      setIsConnected(false);
      setIsConnecting(false);
      setError(null);
    }
    await connect();
  }, [attachExistingOnly, connect, disconnect, cleanupEventListener]);
  const reconnectRef = useRef<() => void>(() => {});
  useEffect(() => {
    reconnectRef.current = onReconnectRequest ?? (() => void reconnect());
  }, [onReconnectRequest, reconnect]);

  const applyResize = useCallback(
    async (newCols: number, newRows: number) => {
      if (!sessionId) return false;

      const clientId = terminalSizeClientId();
      try {
        const result = isLocalRef.current
          ? await api.resizeLocalTerminal(sessionId, newCols, newRows, clientId)
          : await api.resizeTerminal(sessionId, newCols, newRows, clientId);
        // Legacy backends may acknowledge a resize with an empty result.
        return result == null || (result.delivered && result.applied !== false);
      } catch (err) {
        // Session not found errors are expected during cleanup/tab switching
        const errMsg = String(err);
        if (!errMsg.includes("Session not found")) {
          log.error("session.resize-failed", { sessionId, error: formatLogError(err) });
        }
        return false;
      }
    },
    [api, sessionId],
  );

  const resize = useCallback(
    (cols: number, rows: number) => runSizeOperation(() => applyResize(cols, rows)),
    [applyResize, runSizeOperation],
  );

  // A claim is not ordered against input (it is not a resize lifecycle
  // command), so claiming while typing never holds keystrokes back. A backend
  // that predates size ownership applies every resize anyway, so there the
  // claim becomes an ordinary one; the answer is remembered per backend.
  const claimUnsupportedRef = useRef<{ api: unknown; unsupported: boolean }>({
    api: null,
    unsupported: false,
  });
  const claimSize = useCallback(
    (newCols: number, newRows: number) =>
      runSizeOperation(async (isAttached) => {
        if (!sessionId) return false;
        if (claimUnsupportedRef.current.api !== api) {
          claimUnsupportedRef.current = { api, unsupported: false };
        }
        if (!claimUnsupportedRef.current.unsupported) {
          try {
            const result = await api.claimTerminalSize(
              sessionId,
              newCols,
              newRows,
              terminalSizeClientId(),
            );
            if (result !== "unsupported") {
              return result == null || (result.delivered && result.applied !== false);
            }
            claimUnsupportedRef.current = { api, unsupported: true };
          } catch (err) {
            if (!String(err).includes("Session not found")) {
              log.error("session.resize-failed", { sessionId, error: formatLogError(err) });
            }
            return false;
          }
        }
        return isAttached() && applyResize(newCols, newRows);
      }),
    [api, applyResize, runSizeOperation, sessionId],
  );

  // Every way a keystroke can fail to reach a shell reports the same way. The
  // silent cases below are the ones that made a dead terminal indistinguishable
  // from a live one: the user types, nothing echoes, and nothing says why.
  //
  // Resume is offered only when a live shell may hold part of the input: with
  // no session, or once the backend says the shell is gone, only a restart
  // can help.
  const reportInputFailure = useCallback(
    (description: string, failedSessionId: string | null, { resumable = true } = {}) => {
      // Keyed on the session so repeated failures against one shell collapse
      // into a single toast. A terminal with no session has no such key, so
      // it falls back to its own stable identity.
      const id = `terminal-input-${
        failedSessionId ?? terminalKey ?? environmentId ?? containerId ?? "unknown"
      }`;
      const reconnectAction = { label: "Reconnect", onClick: () => reconnectRef.current() };
      if (!failedSessionId || !resumable) {
        toast.error("Terminal input failed", { id, description, action: reconnectAction });
        return;
      }
      const local = isLocalRef.current;
      toast.error("Terminal input failed", {
        id,
        description: `${/[.!?]$/.test(description) ? description : `${description}.`} ${RESUME_ADVICE}`,
        action: {
          label: "Resume input",
          onClick: (event) => {
            // Stay open until the queue is re-armed, so Reconnect remains
            // available if it was not.
            event.preventDefault();
            void api
              .resumeTerminalInput(failedSessionId, { local })
              .then((resumed) => {
                if (resumed) toast.dismiss(id);
              })
              .catch((err: unknown) => {
                log.error("input.resume-failed", {
                  sessionId: failedSessionId,
                  error: formatLogError(err),
                });
              });
          },
        },
        cancel: reconnectAction,
      });
    },
    [api, containerId, environmentId, terminalKey],
  );

  // One terminal, across the sessions it holds, so a replacement shell clears it.
  const inputLogScope = terminalKey ?? environmentId ?? containerId ?? "unknown";

  // Use ref-based write function to always have access to current sessionId
  const write = useCallback(
    async (data: string) => {
      const currentSessionId = sessionIdRef.current;
      if (!currentSessionId) {
        // Xterm accepts input as soon as it mounts, before the asynchronous
        // create/attach path has published a session id. That normal type-ahead
        // remains undelivered, but it is not evidence of a dead shell.
        if (isConnectingRef.current) return;
        // Not an error state the user can see anywhere else: the terminal keeps
        // rendering whatever was replayed into it, so without this it just
        // stops accepting input for no stated reason.
        log.throttled("warn", "input.undelivered", { scope: inputLogScope, kind: "no-session" });
        reportInputFailure("This terminal is not connected to a running shell.", null);
        return;
      }

      try {
        const delivered = isLocalRef.current
          ? await api.writeLocalTerminal(currentSessionId, data)
          : await api.writeTerminal(currentSessionId, data);
        // The backend refuses in band rather than throwing when the PTY is
        // gone, so a resolved promise is not proof the keystroke landed.
        if (delivered) {
          // Even when output overlapped the acknowledgement wait: it may be an
          // earlier keystroke's echo. The check is cancelled by later progress.
          if (sessionIdRef.current === currentSessionId) checkSilentOutputRef.current?.();
          log.recovered("input.undelivered", inputLogScope);
        } else {
          log.throttled("warn", "input.undelivered", {
            scope: inputLogScope,
            kind: "not-delivered",
            fields: () => ({ sessionId: currentSessionId }),
          });
          reportInputFailure(
            "The shell for this terminal is no longer running.",
            currentSessionId,
            {
              resumable: false,
            },
          );
        }
      } catch (err) {
        log.error("input.write-failed", {
          sessionId: currentSessionId,
          error: formatLogError(err),
        });
        const message = err instanceof Error ? err.message : String(err);
        // Electron prefixes errors crossing invoke; the browser receives the
        // sequencer message directly. Both identify the same definitive refusal.
        const refusal = message.replace(
          /^Error invoking remote method 'orkestrator:invoke': Error: /,
          "",
        );
        reportInputFailure(message, currentSessionId, {
          resumable:
            refusal !== TERMINAL_INPUT_NOT_DELIVERED_MESSAGE &&
            refusal !== TERMINAL_INPUT_CLOSED_MESSAGE,
        });
      }
    },
    [api, inputLogScope, reportInputFailure], // Otherwise refs, for sessionId and isLocal
  );

  // Auto-connect when containerId changes
  useEffect(() => {
    if (containerId && !isConnected && !isConnecting) {
      // Don't auto-connect for now - let the component decide
    }
  }, [containerId, isConnected, isConnecting]);

  return {
    sessionId,
    bootstrapped,
    isConnected,
    isConnecting,
    error,
    connect,
    disconnect,
    markBootstrapped,
    resize,
    claimSize,
    write,
    reconnect,
  };
}
