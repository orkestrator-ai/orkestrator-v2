import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Expand } from "lucide-react";
import { clampArtifactFrameHeight } from "@orkestrator/protocol/artifact-frame-channel";
import {
  FRAME_CHANNEL_POLICY,
  FRONTEND_RENDER_POLICY,
} from "@orkestrator/protocol/rich-content-policy";
import type { ArtifactLiveSessionResponse } from "@orkestrator/protocol/transcript-artifact-commands";
import type { TranscriptArtifactRef } from "@orkestrator/protocol/transcript-artifacts";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import {
  artifactConversationStatus,
  artifactErrorInfo,
  noteScopedReadFailure,
  type ArtifactReadScope,
} from "@/lib/chat/artifact-requests";
import { artifactShellLocation } from "@/lib/chat/artifact-frame-session";
import type { ArtifactNetworkBlock } from "@/lib/chat/artifact-network-block";
import { useAppAppearance } from "@/lib/chat/artifact-theme";
import { createFrameHeightStabilizer } from "@/lib/chat/frame-height-stabilizer";
import { useRichBlockVisibility, useRichRenderPriority } from "@/lib/chat/rich-render-priority";
import type { FrameRank } from "@/stores/frameSlots";
import {
  nextInteractiveFrameRequest,
  useInteractiveFrameSlot,
} from "@/stores/interactiveFrameSlots";
import { useRichViewField } from "@/stores/richContentViewStore";
import { cn } from "@/lib/utils";
import { ArtifactLinkRequest, ArtifactNetworkNote, ArtifactStatusNote } from "./ArtifactNotes";
import { ArtifactLiveHostFrame } from "./ArtifactLiveHostFrame";

/**
 * A published `html-interactive` revision running in its own transcript row.
 *
 * It starts when the reader reaches it and holds one of the window's few
 * interactive slots; without one, before the page is ready and after any
 * failure, the row shows the saved preview at the same height. The document
 * runs behind the same viewer shell, capability and opaque sandbox as the
 * movable host (`ArtifactLiveHostFrame`); nothing about running it in the row
 * widens what it can do. Leaving the row ends the session.
 *
 * Reaching the page starts it only where the browser enforces the page's
 * network block. Elsewhere the row says the page can use the network and waits
 * for the reader to run it.
 */

interface LinkAsk {
  href: string;
  hostname: string;
  label: string;
}

interface RunEvents {
  onReady: () => void;
  onHeight: (height: number) => void;
  onLink: (link: LinkAsk | null) => void;
  onFailure: (message: string) => void;
  /** This run is over, whatever ended it. */
  onReleased: () => void;
  /** A layout move is reloading the frame; start again in the new place. */
  onDetaching: () => void;
}

const START_FAILED = "The interactive view could not be started.";

/** Follows focus into a cross-origin frame, which the page sees only as its active element. */
function useFrameFocus(frame: HTMLIFrameElement | null): boolean {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!frame) return;
    const { ownerDocument } = frame;
    const view = ownerDocument.defaultView ?? window;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = false;
    const update = () => {
      const next = ownerDocument.activeElement === frame;
      if (next === last) return;
      last = next;
      setFocused(next);
      // The browser fires no focus event on the frame element itself. The list
      // keeps the row holding focus mounted, so tell it: what the reader typed
      // or set in the page is lost when its row unmounts.
      if (next) frame.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    };
    const onBlur = () => {
      if (timer) clearTimeout(timer);
      // Some engines move the active element just after the window's blur.
      timer = setTimeout(update, 0);
    };
    view.addEventListener("blur", onBlur);
    ownerDocument.addEventListener("focusin", update);
    return () => {
      if (timer) clearTimeout(timer);
      view.removeEventListener("blur", onBlur);
      ownerDocument.removeEventListener("focusin", update);
      if (last) setFocused(false);
    };
  }, [frame]);
  return focused;
}

/** One live session, opened on mount and closed on unmount. */
function InteractiveRun({
  artifactRef,
  scope,
  requiredOrigin,
  ownProcess,
  attach,
  className,
  events,
}: {
  artifactRef: TranscriptArtifactRef;
  scope: ArtifactReadScope & { backendId: string };
  /** The one content origin this page may load from: the one the network block was checked on. */
  requiredOrigin: string | null;
  ownProcess: boolean;
  attach: (element: HTMLIFrameElement | null) => void;
  className?: string;
  events: RunEvents;
}) {
  const backend = useScopeBackend();
  const appearance = useAppAppearance();
  const [session, setSession] = useState<ArtifactLiveSessionResponse | null>(null);
  const latest = useRef(events);
  useLayoutEffect(() => {
    latest.current = events;
  });
  const { publicationId, artifactId, revision } = artifactRef;
  const { backendId, environmentId, logicalSessionKey, generation } = scope;

  useEffect(() => {
    let over = false;
    let opened: ArtifactLiveSessionResponse | null = null;
    const close = (live: ArtifactLiveSessionResponse) =>
      void backend
        .closeTranscriptArtifactLiveSession({ generation: live.generation })
        // Best effort: the capability also expires on its own.
        .catch(() => {});
    backend
      .openTranscriptArtifactLiveSession({ environmentId, logicalSessionKey, publicationId })
      .then((live) => {
        if (over) return close(live);
        if (live.artifactId !== artifactId || live.revision !== revision) {
          close(live);
          latest.current.onFailure("The live session did not match this artifact revision.");
          return;
        }
        if (
          requiredOrigin !== null &&
          artifactShellLocation(live, window.location.origin)?.origin !== requiredOrigin
        ) {
          close(live);
          latest.current.onFailure("The page moved while it was starting.");
          return;
        }
        opened = live;
        setSession(live);
      })
      .catch(async (error: unknown) => {
        // The saved preview may be cached from before access ended, so a refusal
        // is checked against the conversation before that preview is kept. A
        // confirmed revocation clears it, even when this row has gone.
        await noteScopedReadFailure(
          { backendId, environmentId, logicalSessionKey, generation },
          error,
          backend,
        );
        if (over) return;
        const { message } = artifactErrorInfo(error);
        latest.current.onFailure(
          message && message !== "The request failed" ? message : START_FAILED,
        );
      });
    return () => {
      over = true;
      if (opened) close(opened);
      latest.current.onReleased();
    };
  }, [
    artifactId,
    backend,
    backendId,
    environmentId,
    generation,
    logicalSessionKey,
    publicationId,
    requiredOrigin,
    revision,
  ]);

  const report = useCallback<Parameters<typeof ArtifactLiveHostFrame>[0]["report"]>((patch) => {
    if (patch.height !== undefined) latest.current.onHeight(patch.height);
    if (patch.linkRequest !== undefined) latest.current.onLink(patch.linkRequest);
    if (patch.phase === "ready") latest.current.onReady();
    else if (patch.phase !== undefined) latest.current.onFailure(patch.message ?? START_FAILED);
  }, []);
  const onDetaching = useCallback(() => latest.current.onDetaching(), []);

  if (!session) return null;
  return (
    <ArtifactLiveHostFrame
      session={session}
      title={artifactRef.title}
      appearance={appearance}
      report={report}
      ownProcess={ownProcess}
      onDetaching={onDetaching}
      attach={attach}
      className={className}
    />
  );
}

export function InlineInteractiveArtifact({
  artifactRef,
  scope,
  occurrenceKey,
  preview,
  captureHeight,
  contentOrigin,
  networkBlock,
  acceptedAt,
  onAccept,
  onExpand,
}: {
  artifactRef: TranscriptArtifactRef;
  scope: ArtifactReadScope & { backendId: string };
  occurrenceKey: string;
  /** The saved preview, shown until the page is ready and whenever it is not running. */
  preview: ReactNode;
  captureHeight: number | null;
  /** The backend's content origin, which `networkBlock` describes. */
  contentOrigin: string;
  networkBlock: ArtifactNetworkBlock;
  /** When the reader chose to run this page without the block; 0 until then. */
  acceptedAt: number;
  onAccept: () => void;
  onExpand: () => void;
}) {
  const { observe, visibility } = useRichBlockVisibility();
  const { priority } = useRichRenderPriority(visibility);
  const visible = priority === "visible";
  const [attempt, setAttempt] = useState(0);
  /** When the reader last asked for this page to run; the latest request wins a slot. */
  const [turn, setTurn] = useState(0);
  const asked = Math.max(turn, acceptedAt);
  const mayRun = networkBlock === "enforced" || acceptedAt > 0;
  const runKey = `${scope.generation}:${artifactRef.publicationId}:${attempt}`;
  const [settled, setSettled] = useState<{ key: string; failure: string } | null>(null);
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const [link, setLink] = useState<LinkAsk | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [measured, setMeasured] = useRichViewField(occurrenceKey, "measuredHeight", 0);
  const interacting = useFrameFocus(frame);
  const failure = settled?.key === runKey ? settled.failure : null;
  const revoked = artifactConversationStatus(scope) === "revoked";
  const rank: FrameRank | null =
    failure !== null || revoked || !mayRun
      ? null
      : interacting || (asked > 0 && visible)
        ? "interacting"
        : visible
          ? "visible"
          : "held";
  const granted = useInteractiveFrameSlot(occurrenceKey, rank, asked);
  const running = granted && failure === null && !revoked && mayRun;
  const ready = running && readyKey === runKey;

  const events = useMemo<RunEvents>(() => {
    const heights = createFrameHeightStabilizer();
    return {
      onReady: () => setReadyKey(runKey),
      onHeight: (height) => {
        const next = heights.next(height);
        setOverflowing(next > FRAME_CHANNEL_POLICY.maxInlineHeight);
        setMeasured(next);
      },
      onLink: setLink,
      onFailure: (message) => setSettled({ key: runKey, failure: message }),
      onReleased: () => {
        setReadyKey((key) => (key === runKey ? null : key));
        setLink(null);
      },
      onDetaching: () => setAttempt((value) => value + 1),
    };
  }, [runKey, setMeasured]);

  const height = clampArtifactFrameHeight(measured > 0 ? measured : (captureHeight ?? 0));
  const state = revoked
    ? "revoked"
    : failure !== null
      ? "failed"
      : ready
        ? "running"
        : running
          ? "starting"
          : !mayRun
            ? networkBlock === "checking"
              ? "checking"
              : "needs-click"
            : visible
              ? "deferred"
              : "waiting";

  if (revoked) {
    return (
      <p
        role="note"
        data-artifact-interactive-state="revoked"
        className="text-xs text-muted-foreground"
      >
        Access to this conversation's content ended, so this page is no longer shown.
      </p>
    );
  }
  return (
    <div ref={observe} data-artifact-interactive-state={state}>
      <span role="status" className="sr-only">
        {state === "starting" ? "Starting the interactive page…" : ""}
      </span>
      {link ? (
        <ArtifactLinkRequest what="page" link={link} onDismiss={() => setLink(null)} />
      ) : null}
      {failure !== null ? (
        <ArtifactStatusNote onRetry={() => setAttempt((value) => value + 1)}>
          {failure} Showing the saved preview.
        </ArtifactStatusNote>
      ) : null}
      {state === "needs-click" ? <ArtifactNetworkNote onRun={onAccept} /> : null}
      {state === "deferred" ? (
        <ArtifactStatusNote
          action={
            <button
              type="button"
              onClick={() => setTurn(nextInteractiveFrameRequest())}
              className="underline"
            >
              Run this one
            </button>
          }
        >
          Saved preview: {FRONTEND_RENDER_POLICY.inlineInteractiveFramesPerWindow} interactive pages
          are already running.
        </ArtifactStatusNote>
      ) : null}
      <div
        className="relative"
        style={ready ? { height } : measured > 0 ? { minHeight: height } : undefined}
      >
        {ready ? null : preview}
        {running ? (
          <InteractiveRun
            key={runKey}
            artifactRef={artifactRef}
            scope={scope}
            requiredOrigin={acceptedAt > 0 ? null : contentOrigin}
            ownProcess={networkBlock === "enforced"}
            attach={setFrame}
            className={cn(!ready && "pointer-events-none absolute inset-0 opacity-0")}
            events={events}
          />
        ) : null}
      </div>
      {ready && overflowing ? (
        <div className="mt-2">
          <ArtifactStatusNote
            action={
              <button
                type="button"
                onClick={onExpand}
                className="inline-flex items-center gap-1 underline"
              >
                <Expand aria-hidden="true" className="size-3" /> Full screen
              </button>
            }
          >
            This page is taller than the {FRAME_CHANNEL_POLICY.maxInlineHeight} px inline limit;
            scroll inside it, or open it full screen.
          </ArtifactStatusNote>
        </div>
      ) : null}
    </div>
  );
}
