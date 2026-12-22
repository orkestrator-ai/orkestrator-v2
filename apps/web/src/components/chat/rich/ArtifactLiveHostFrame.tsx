import {
  clearArtifactResultCandidates,
  publishArtifactResultCandidate,
} from "@/lib/chat/artifact-result-candidates";
import { useCallback, useEffect, useMemo, useRef, useLayoutEffect, useState } from "react";
import {
  ARTIFACT_LIVENESS_INTERVAL_MS,
  ARTIFACT_LIVENESS_MISSES,
} from "@orkestrator/protocol/artifact-frame-channel";
import type { ArtifactLiveSessionResponse } from "@orkestrator/protocol/transcript-artifact-commands";
import { PREVIEW_ADMISSION_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { ArtifactFrameSession, artifactShellLocation } from "@/lib/chat/artifact-frame-session";
import {
  prefersReducedMotion,
  readStaticHtmlThemeTokens,
  type AppAppearance,
} from "@/lib/chat/artifact-theme";
import type { LiveHostSession } from "@/stores/artifactLiveHostStore";
import { HOST_DETACHING_EVENT } from "@/lib/stable-host";
import { cn } from "@/lib/utils";

/**
 * Browser-mode executable document, loaded through the trusted viewer shell
 * (`session.shellUrl`, `/s/<capability>` on the dedicated content origin).
 * The shell frames exactly the prepared document in an opaque-origin
 * `sandbox="allow-scripts"` iframe; its `frame-src` names only that URL, so
 * the artifact cannot navigate its frame anywhere else (the application's
 * pages cannot carry such a `frame-src`: Browser tabs frame arbitrary URLs).
 *
 * The shell iframe itself is sandboxed with `allow-scripts allow-same-origin`
 * and no other privilege: it keeps the content origin (a different site from
 * the application, so never same-origin with this page), which lets this host
 * check `event.origin` and address it exactly, and lets the document's
 * `frame-ancestors` name it. The shell URL must be on the document's origin
 * and never on this page's origin, or nothing is loaded.
 *
 * Messages are accepted only from the captured shell window with the content
 * origin, through the strict channel parser and rate limiter. The shell's
 * `shell-disposed` (the artifact frame loaded again or tried to navigate) and
 * a second `load` of the shell both end the channel and show the saved
 * preview. Theme messages go to the shell window only, after `ready`.
 *
 * The shell also says that it pings the document, and each time the document
 * answers. From `ready` on, silence then means the page hung, or the browser ended the process it ran in
 * (perhaps for something another page did); either way the frame stays on
 * screen, blank or frozen, with no event to say so. Silence is counted in this
 * window's own ticks, and not while the window is hidden, so a sleeping
 * computer or a throttled tab is never mistaken for a stopped page.
 */

/** Generous allowance for the live document to announce readiness. */
export const LIVE_READY_TIMEOUT_MS = PREVIEW_ADMISSION_POLICY.readinessMs * 2;

/** The shell's sandbox: scripts and its own (content) origin only. */
export const ARTIFACT_SHELL_SANDBOX = "allow-scripts allow-same-origin";

const STOPPED_RESPONDING = "The page stopped responding.";
const NAVIGATION_STOPPED = "The interactive document tried to navigate or reload and was stopped.";

type Report = (
  patch: Partial<Pick<LiveHostSession, "phase" | "message" | "linkRequest">> & { height?: number },
) => void;

export function ArtifactLiveHostFrame({
  session,
  title,
  appearance,
  report,
  readyTimeoutMs = LIVE_READY_TIMEOUT_MS,
  ownProcess = false,
  onDetaching,
  attach,
  className,
}: {
  session: ArtifactLiveSessionResponse;
  title: string;
  appearance: AppAppearance;
  report: Report;
  readyTimeoutMs?: number;
  /** Run the page in a process no other page shares; see `artifactShellLocation`. */
  ownProcess?: boolean;
  /**
   * A layout move is about to reload this frame: its channel is over, through no
   * fault of the document. The owner replaces it with a new live session.
   */
  onDetaching?: () => void;
  /** The mounted frame element, for its owner's focus tracking. */
  attach?: (element: HTMLIFrameElement | null) => void;
  className?: string;
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  // Decided once: a later answer about the browser must not reload a running page.
  const [isolated] = useState(ownProcess);
  const shell = useMemo(
    () => artifactShellLocation(session, window.location.origin, isolated),
    [session, isolated],
  );
  const shellOrigin = shell?.origin ?? null;
  // Opened by the effect that listens for it, and invalidated with it: an effect
  // that runs again (StrictMode's second mount) must not inherit a dead channel.
  const channelRef = useRef<ArtifactFrameSession | null>(null);
  const reportRef = useRef(report);
  useLayoutEffect(() => {
    reportRef.current = report;
  });

  const sendTheme = useCallback(
    (nextAppearance: AppAppearance) => {
      const channel = channelRef.current;
      const frame = frameRef.current;
      const target = frame?.contentWindow;
      if (!channel || !frame || !target || !shellOrigin) return;
      const message = channel.themeMessage({
        appearance: nextAppearance,
        reducedMotion: prefersReducedMotion(),
        viewport: { width: frame.clientWidth, height: frame.clientHeight },
        tokens: readStaticHtmlThemeTokens(nextAppearance),
      });
      // Addressed to the shell's exact origin; the shell re-validates the
      // theme and hands it to the artifact frame it captured.
      if (message) target.postMessage(message, shellOrigin);
    },
    [shellOrigin],
  );
  const appearanceRef = useRef(appearance);
  useLayoutEffect(() => {
    appearanceRef.current = appearance;
  });

  useEffect(() => {
    if (shell) return;
    reportRef.current({
      phase: "error",
      message: "The interactive view is unavailable: the backend did not provide a viewer shell.",
    });
  }, [shell]);

  useEffect(() => {
    if (!shell) return;
    const channel = new ArtifactFrameSession({
      artifactId: session.artifactId,
      revision: session.revision,
      generation: session.generation,
      readinessNonce: session.readinessNonce,
      expectedOrigin: shell.origin,
    });
    channelRef.current = channel;
    const clearCandidates = () =>
      clearArtifactResultCandidates(session.artifactId, session.revision, session.generation);
    let silentTicks = 0;
    let watch: ReturnType<typeof setInterval> | undefined;
    /** The shell said it pings the page. One from an older backend does not, and is not judged. */
    let watched = false;
    const checkAlive = () => {
      if (document.hidden) {
        silentTicks = 0;
        return;
      }
      silentTicks += 1;
      if (silentTicks <= ARTIFACT_LIVENESS_MISSES) return;
      clearInterval(watch);
      channel.invalidate();
      clearCandidates();
      reportRef.current({ phase: "unresponsive", message: STOPPED_RESPONDING, linkRequest: null });
    };
    const startWatch = () => {
      watch ??= setInterval(checkAlive, ARTIFACT_LIVENESS_INTERVAL_MS);
    };
    const onMessage = (event: MessageEvent) => {
      const outcome = channel.handle(
        { source: event.source, data: event.data, origin: event.origin },
        frameRef.current?.contentWindow ?? null,
      );
      switch (outcome.kind) {
        case "ready":
          reportRef.current({ phase: "ready", message: null });
          sendTheme(appearanceRef.current);
          // From here on, not from the first answer: a page that hangs at once gives none.
          if (watched) startWatch();
          break;
        case "size":
          reportRef.current({ height: outcome.height });
          break;
        case "link":
          reportRef.current({
            linkRequest: { href: outcome.href, hostname: outcome.hostname, label: outcome.label },
          });
          break;
        case "result-candidate":
          publishArtifactResultCandidate({
            artifactId: outcome.artifactId,
            revision: outcome.revision,
            generation: outcome.generation,
            candidateId: outcome.candidateId,
            value: outcome.value,
          });
          break;
        case "watching":
          watched = true;
          break;
        case "alive":
          silentTicks = 0;
          startWatch();
          break;
        case "disposed":
          clearInterval(watch);
          clearCandidates();
          // The shell already tore the artifact frame down; show the saved preview.
          reportRef.current({
            phase: "navigation-blocked",
            message: NAVIGATION_STOPPED,
            linkRequest: null,
          });
          break;
        default:
          break;
      }
    };
    window.addEventListener("message", onMessage);
    const readyTimer = setTimeout(() => {
      if (!channel.ready) {
        reportRef.current({
          phase: "unresponsive",
          message: "The interactive view did not become ready.",
        });
      }
    }, readyTimeoutMs);
    return () => {
      clearTimeout(readyTimer);
      clearInterval(watch);
      window.removeEventListener("message", onMessage);
      channel.invalidate();
      clearCandidates();
    };
  }, [
    readyTimeoutMs,
    sendTheme,
    session.artifactId,
    session.generation,
    session.readinessNonce,
    session.revision,
    shell,
  ]);

  // Theme changes are presentation only; they never claim verification.
  useEffect(() => {
    if (channelRef.current?.ready) sendTheme(appearance);
  }, [appearance, sendTheme]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (channelRef.current?.ready) sendTheme(appearanceRef.current);
      }, 250);
    });
    observer.observe(frame);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [sendTheme]);

  const detachingRef = useRef(onDetaching);
  useLayoutEffect(() => {
    detachingRef.current = onDetaching;
  });
  const detached = useRef(false);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onDetach = () => {
      if (!detachingRef.current) return;
      detached.current = true;
      channelRef.current?.invalidate();
      detachingRef.current();
    };
    frame.addEventListener(HOST_DETACHING_EVENT, onDetach);
    return () => frame.removeEventListener(HOST_DETACHING_EVENT, onDetach);
  }, []);

  const setFrame = useCallback(
    (element: HTMLIFrameElement | null) => {
      frameRef.current = element;
      attach?.(element);
    },
    [attach],
  );
  const loads = useRef(0);
  if (!shell) return null;
  return (
    <iframe
      ref={setFrame}
      title={`Interactive artifact: ${title}`}
      src={shell.url}
      sandbox={ARTIFACT_SHELL_SANDBOX}
      referrerPolicy="no-referrer"
      allow=""
      data-artifact-live-frame={session.generation}
      className={cn("block h-full w-full border-0 bg-transparent", className)}
      // The shell and the document follow the theme's colour scheme; a frame
      // whose scheme differs from this element's gets an opaque white canvas.
      style={{ colorScheme: appearance }}
      onLoad={() => {
        loads.current += 1;
        if (loads.current > 1 && !detached.current) {
          // The shell itself reloaded or navigated: this channel is over.
          channelRef.current?.invalidate();
          clearArtifactResultCandidates(session.artifactId, session.revision, session.generation);
          reportRef.current({
            phase: "navigation-blocked",
            message: NAVIGATION_STOPPED,
            linkRequest: null,
          });
        }
      }}
    />
  );
}
