import { useCallback, useContext, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  ClipboardCopy,
  Download,
  Expand,
  Image as ImageIcon,
  PanelRight,
  Play,
  Printer,
  Square,
} from "lucide-react";
import type { TranscriptArtifactRef } from "@orkestrator/protocol/transcript-artifacts";
import type { ArtifactPublicationView } from "@orkestrator/protocol/transcript-artifact-commands";
import { clampArtifactFrameHeight } from "@orkestrator/protocol/artifact-frame-channel";
import {
  artifactErrorInfo,
  isCurrentArtifactScopeGeneration,
  useArtifactRepresentation,
  useCachedArtifactSearchBody,
  type ArtifactReadScope,
  type ArtifactReader,
} from "@/lib/chat/artifact-requests";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import {
  artifactFilename,
  defaultPrintPaper,
  downloadBase64,
  printStaticCapture,
} from "@/lib/chat/artifact-download";
import { artifactBodySearchText } from "@/lib/chat/rich-search-text";
import { useArtifactNetworkBlock } from "@/lib/chat/artifact-network-block";
import { mediaStreamingAvailable } from "@/lib/chat/media-presentation";
import {
  refreshTranscriptArtifactCapabilities,
  useTranscriptArtifactCapabilities,
} from "@/hooks/useTranscriptArtifactCapabilities";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { nextInteractiveFrameRequest } from "@/stores/interactiveFrameSlots";
import { useRichViewField, type RichViewChoice } from "@/stores/richContentViewStore";
import {
  LIVE_HOST_INVALIDATION_REASONS,
  isLiveOccurrence,
  useArtifactLiveHostStore,
  type LivePlacement,
} from "@/stores/artifactLiveHostStore";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { StaticDocumentFindContext } from "../chat-find-context";
import { StaticHtmlArtifactView } from "./StaticHtmlArtifactView";
import { staticHtmlPresentationSupported } from "./static-html-frame-source";
import { NativeChartSource } from "./NativeChartData";
import { ArtifactLivePlaceholder } from "./ArtifactLiveHost";
import { ArtifactWorkerPrepareAction } from "./ArtifactWorkerPrepareAction";
import { ArtifactActions, type ArtifactAction } from "./ArtifactActionsMenu";
import { InlineInteractiveArtifact } from "./InlineInteractiveArtifact";
import { RichToolbarButton } from "./RichBlockFrame";
import {
  BodySearchRoot,
  BodyStatus,
  RevisionMismatch,
  artifactVerificationLabels,
  copyArtifactSource,
  downloadRepresentation,
  sameRevision,
  useArtifactSearchBodyPublisher,
  type BodyProps,
} from "./ArtifactPartBodies";

/**
 * Download the backend's PDF of this exact revision: printed by the isolated
 * preview worker under the fixed print profile on first request, then
 * stored. Always saved as an attachment; never opened or printed in-page.
 */
function downloadPdfRepresentation(
  reader: ArtifactReader,
  scope: ArtifactReadScope,
  artifactRef: TranscriptArtifactRef,
  onSettled: () => void,
): void {
  const paper = defaultPrintPaper();
  const pending = toast.loading("Preparing PDF…");
  void reader
    .readTranscriptArtifactRepresentation({
      environmentId: scope.environmentId,
      logicalSessionKey: scope.logicalSessionKey,
      publicationId: artifactRef.publicationId,
      representation: "pdf",
      paper,
    })
    .then((response) => {
      if (!isCurrentArtifactScopeGeneration(scope) || !sameRevision(response, artifactRef)) {
        toast.dismiss(pending);
        return;
      }
      if (
        response.encoding !== "base64" ||
        response.mimeType !== "application/pdf" ||
        response.representation !== "pdf"
      )
        throw new Error("The backend did not return a PDF");
      downloadBase64(response.data, artifactFilename(artifactRef.title, "pdf"), "application/pdf");
      toast.success(
        `PDF saved (${response.print?.pageCount ?? "?"} page${response.print?.pageCount === 1 ? "" : "s"}, ${paper === "letter" ? "Letter" : "A4"})`,
        { id: pending },
      );
    })
    .catch((error: unknown) => {
      toast.error(`PDF unavailable: ${artifactErrorInfo(error).message}`, {
        id: pending,
        description: "Print saved preview remains available.",
      });
    })
    .finally(onSettled);
}

const SOURCE_DISPLAY_CHARACTERS = 200_000;

/**
 * A published HTML artifact, part of the reply rather than a card in it: the
 * document alone, with its actions above the corner on hover or focus.
 *
 * A static document is shown in its own frame; an interactive one runs in the
 * row (`InlineInteractiveArtifact`) wherever this page can reach the backend's
 * content origin. Where it cannot, the saved preview is shown and Run opens
 * the window's movable host.
 */
export function HtmlArtifactBody({
  artifactRef,
  view,
  scope,
  occurrenceKey,
}: BodyProps & { view: ArtifactPublicationView }) {
  const nodeBackend = useScopeBackend();
  const capabilities = useTranscriptArtifactCapabilities();
  const interactive = artifactRef.kind === "html-interactive";
  const liveEnabled = Boolean(
    interactive && capabilities?.liveInteractive && capabilities.rolloutFlags.liveInteractive,
  );
  // The frame loads from the same content origin that streams media.
  const runsInline =
    liveEnabled && mediaStreamingAvailable(capabilities?.contentOrigin, window.location);
  // Replay needs only stored bytes: not the preview worker or `liveInteractive`.
  const presentsDocument =
    artifactRef.kind === "html-static" &&
    capabilities?.rolloutFlags?.staticPresentation !== false &&
    staticHtmlPresentationSupported();
  const [choice, setChoice] = useRichViewField(
    occurrenceKey,
    "view",
    (presentsDocument || runsInline ? "document" : "preview") as RichViewChoice,
  );
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const showSource = choice === "source";
  const showDocument = presentsDocument && choice === "document";
  const closeExpanded = useCallback(() => setExpanded(false), []);
  const openExpanded = useCallback(() => setExpanded(true), []);
  // A static document's text exists only in its frame, so it arrives from there
  // rather than from a representation. Leaving the document view withdraws it;
  // scrolling away does not, and a remounted card finds it still in the cache.
  const publishSearchBody = useArtifactSearchBodyPublisher(artifactRef, scope);
  const publishDocumentText = useCallback(
    (text: string | null) =>
      publishSearchBody(text === null ? null : artifactBodySearchText("static-document", text)),
    [publishSearchBody],
  );
  useEffect(() => {
    if (!showDocument) publishSearchBody(null);
  }, [publishSearchBody, showDocument]);
  const documentSearchText = useCachedArtifactSearchBody(artifactRef);
  const finding = useContext(StaticDocumentFindContext) !== null;
  const firstCapture = view.receipt.captures[0] ?? null;
  const capture = useArtifactRepresentation(scope, artifactRef.publicationId, "capture", {
    enabled: firstCapture !== null,
    captureIndex: 0,
  });
  const source = useArtifactRepresentation(scope, artifactRef.publicationId, "source", {
    enabled: showSource,
  });
  const captureBase64 =
    capture.status === "ready" &&
    sameRevision(capture.value, artifactRef) &&
    capture.value.encoding === "base64" &&
    capture.value.mimeType === "image/png"
      ? capture.value.data
      : null;
  const captureUrl = captureBase64 ? `data:image/png;base64,${captureBase64}` : null;
  // The live host is window-owned; this occurrence is keyed by its node scope's id.
  const { scope: nodeScope } = useScopesWithCommandFallback();
  const nodeId = nodeScope.nodeId;
  const live = useArtifactLiveHostStore((state) =>
    isLiveOccurrence(state.active?.target, nodeId, occurrenceKey) ? state.active : null,
  );
  const ended = useArtifactLiveHostStore((state) =>
    isLiveOccurrence(state.ended, nodeId, occurrenceKey) ? state.ended : null,
  );
  const request = useArtifactLiveHostStore((state) => state.request);
  const stopHost = useArtifactLiveHostStore((state) => state.stop);
  const setPlacement = useArtifactLiveHostStore((state) => state.setPlacement);
  const invalidate = useArtifactLiveHostStore((state) => state.invalidate);
  const clearEnded = useArtifactLiveHostStore((state) => state.clearEnded);
  const runningInline = runsInline && choice === "document" && !live;
  const contentOrigin = runsInline ? (capabilities?.contentOrigin ?? null) : null;
  // Nobody answers at that address: the backend may have moved since it was read.
  const reread = useCallback(
    () => void refreshTranscriptArtifactCapabilities(nodeScope),
    [nodeScope],
  );
  const networkBlock = useArtifactNetworkBlock(contentOrigin, reread);
  // The reader's choice is about one page from one place. This row is reused for
  // another publication, session or content origin, which they have not been asked about.
  const consentKey = JSON.stringify([
    occurrenceKey,
    scope.generation,
    artifactRef.publicationId,
    contentOrigin,
  ]);
  const [consent, setConsent] = useState({ key: "", at: 0 });
  /** They have seen the note, so pressing Run after Stop is choice enough. */
  const told = consent.key === consentKey;
  /** When the reader ran this page knowing it can use the network; 0 while they have not. */
  const acceptedAt = told ? consent.at : 0;
  const accept = () => setConsent({ key: consentKey, at: nextInteractiveFrameRequest() });
  /** The browser enforces the network block for the page running here now. */
  const [confirmed, setConfirmed] = useState(false);
  const awaitsReader =
    runningInline && networkBlock === "not-enforced" && acceptedAt === 0 && !confirmed;

  // A scope change (session replaced) invalidates this occurrence's live channel.
  useEffect(() => {
    if (live && live.target.scope.generation !== scope.generation) {
      invalidate(LIVE_HOST_INVALIDATION_REASONS.sessionReplaced);
    }
  }, [invalidate, live, scope.generation]);

  const openHost = (placement: LivePlacement) => {
    const outcome = request(nodeScope, {
      occurrenceKey,
      publicationId: artifactRef.publicationId,
      artifactId: artifactRef.artifactId,
      revision: artifactRef.revision,
      title: artifactRef.title,
      scope: {
        backendId: scope.backendId,
        environmentId: scope.environmentId,
        logicalSessionKey: scope.logicalSessionKey,
        generation: scope.generation,
      },
      placement,
      ...(runsInline ? { runsInTranscript: true } : {}),
      ...(captureUrl ? { previewDataUrl: captureUrl } : {}),
      ...(firstCapture ? { initialHeight: clampArtifactFrameHeight(firstCapture.height) } : {}),
    });
    if (outcome === "already-active") setPlacement(placement);
  };
  const run = () => {
    if (awaitsReader || told) accept();
    if (runsInline) setChoice("document");
    else openHost("inline");
  };
  const stop = () => {
    if (live) stopHost();
    if (runsInline) setChoice("preview");
    setConsent((value) => ({ ...value, at: 0 }));
  };
  const expand = () => {
    if (liveEnabled) openHost("fullscreen");
    else if (showDocument) setExpanded(true);
    else setEnlarged(true);
  };

  const preview = captureUrl ? (
    <img
      src={captureUrl}
      alt={`Saved preview of ${artifactRef.title}`}
      width={firstCapture?.width}
      height={firstCapture?.height}
      data-artifact-capture="true"
      className="h-auto max-w-full"
    />
  ) : firstCapture === null ? (
    <p className="text-xs text-muted-foreground">
      No saved preview was recorded for this revision.
    </p>
  ) : (
    <BodyStatus state={capture} label="Loading saved preview" />
  );

  const labels = artifactVerificationLabels(view);
  const views = [
    ...(presentsDocument ? [{ value: "document", label: "Document" }] : []),
    ...(runsInline ? [{ value: "document", label: "Interactive" }] : []),
    { value: "preview", label: "Saved preview" },
    { value: "source", label: "Source" },
  ];
  const actions: ArtifactAction[] = [
    ...(liveEnabled
      ? [
          {
            label: "Open in side panel",
            icon: <PanelRight aria-hidden="true" />,
            onSelect: () => openHost("panel"),
          },
        ]
      : []),
    {
      label: "Enlarge saved preview",
      icon: <ImageIcon aria-hidden="true" />,
      disabled: !captureUrl,
      onSelect: () => setEnlarged(true),
    },
    {
      label: "Copy source",
      icon: <ClipboardCopy aria-hidden="true" />,
      onSelect: () => copyArtifactSource(nodeBackend, scope, artifactRef),
    },
    {
      label: "Download PNG",
      icon: <Download aria-hidden="true" />,
      disabled: !captureBase64,
      onSelect: () => {
        if (captureBase64)
          downloadBase64(captureBase64, artifactFilename(artifactRef.title, "png"), "image/png");
      },
    },
    {
      label: "Download PDF",
      icon: <Download aria-hidden="true" />,
      disabled: pdfBusy,
      onSelect: () => {
        setPdfBusy(true);
        downloadPdfRepresentation(nodeBackend, scope, artifactRef, () => setPdfBusy(false));
      },
    },
    {
      label: "Download HTML source",
      note: "Runs outside Orkestrator's isolation once saved",
      icon: <Download aria-hidden="true" />,
      onSelect: () =>
        downloadRepresentation(
          nodeBackend,
          scope,
          artifactRef,
          "source",
          "html",
          "application/octet-stream",
        ),
    },
    {
      label: "Print saved preview",
      icon: <Printer aria-hidden="true" />,
      disabled: !captureBase64,
      onSelect: () => {
        if (!captureBase64) return;
        try {
          printStaticCapture(captureBase64, artifactRef.title);
        } catch {
          toast.error("Printing is not available here");
        }
      },
    },
  ];

  return (
    <div className="relative">
      <ArtifactActions
        title={artifactRef.title}
        details={
          <span data-artifact-verification="true">
            Revision {artifactRef.revision} · {labels.profile}
            {labels.semantics ? ` · ${labels.semantics}` : ""}
          </span>
        }
        views={views}
        view={choice}
        onView={(value) => setChoice(value as RichViewChoice)}
        actions={actions}
        diagnostics={showDiagnostics}
        onDiagnostics={setShowDiagnostics}
      >
        {liveEnabled ? (
          live || (runningInline && !awaitsReader) ? (
            <RichToolbarButton label="Stop interactive" onClick={stop}>
              <Square aria-hidden="true" />
            </RichToolbarButton>
          ) : (
            <RichToolbarButton label="Run interactive" onClick={run}>
              <Play aria-hidden="true" />
            </RichToolbarButton>
          )
        ) : null}
        <RichToolbarButton
          label={liveEnabled ? "Full screen" : showDocument ? "Expand document" : "Enlarge preview"}
          disabled={!liveEnabled && !showDocument && !captureUrl}
          onClick={expand}
        >
          <Expand aria-hidden="true" />
        </RichToolbarButton>
      </ArtifactActions>
      {/* Find counts the summary, so it is on screen while a search is open. */}
      {artifactRef.summary ? (
        <p
          className={finding ? "mb-2 text-xs text-muted-foreground" : "sr-only"}
          data-artifact-summary="true"
          data-agent-chat-search-content="true"
        >
          {artifactRef.summary}
        </p>
      ) : null}
      {showSource ? (
        source.status === "ready" ? (
          sameRevision(source.value, artifactRef) ? (
            <>
              <NativeChartSource source={source.value.data.slice(0, SOURCE_DISPLAY_CHARACTERS)} />
              {source.value.data.length > SOURCE_DISPLAY_CHARACTERS ||
              source.value.nextOffsetBytes !== null ? (
                <p className="text-[11px] text-muted-foreground">
                  Source truncated for display; download it for the full text.
                </p>
              ) : null}
            </>
          ) : (
            <RevisionMismatch />
          )
        ) : (
          <BodyStatus state={source} label="Loading source" />
        )
      ) : showDocument ? (
        <StaticHtmlArtifactView
          artifactRef={artifactRef}
          view={view}
          scope={scope}
          occurrenceKey={occurrenceKey}
          preview={preview}
          expanded={expanded}
          onExpand={openExpanded}
          onCloseExpanded={closeExpanded}
          onDocumentText={publishDocumentText}
        />
      ) : runningInline && contentOrigin !== null ? (
        <InlineInteractiveArtifact
          artifactRef={artifactRef}
          scope={scope}
          occurrenceKey={occurrenceKey}
          preview={preview}
          captureHeight={firstCapture?.height ?? null}
          contentOrigin={contentOrigin}
          networkBlock={networkBlock}
          acceptedAt={acceptedAt}
          onAccept={accept}
          confirmed={confirmed}
          onConfirmed={setConfirmed}
          onExpand={() => openHost("fullscreen")}
        />
      ) : (
        <>
          {!live && ended ? (
            <p
              role="status"
              data-artifact-live-ended="true"
              className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            >
              <span>Interactive view closed: {ended.reason} Showing the saved preview.</span>
              <button
                type="button"
                className="underline"
                onClick={() => clearEnded(nodeId, occurrenceKey)}
              >
                Dismiss
              </button>
            </p>
          ) : null}
          {live ? <ArtifactLivePlaceholder occurrenceKey={occurrenceKey} /> : null}
          {live?.placement === "inline" ? null : preview}
        </>
      )}
      {showDiagnostics ? <ArtifactDiagnostics view={view} /> : null}
      {interactive ? <ArtifactWorkerPrepareAction /> : null}
      {showDocument ? <BodySearchRoot text={documentSearchText} /> : null}
      {enlarged && captureUrl ? (
        <Dialog open onOpenChange={setEnlarged}>
          <DialogContent size="6xl">
            <DialogTitle>{artifactRef.title}</DialogTitle>
            <DialogDescription>
              Saved preview of revision {artifactRef.revision}. This image is static.
            </DialogDescription>
            <img
              src={captureUrl}
              alt={`Saved preview of ${artifactRef.title}`}
              className="h-auto max-w-full"
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

function ArtifactDiagnostics({ view }: { view: ArtifactPublicationView }) {
  const { receipt, source } = view;
  const rows: Array<[string, string]> = [
    ["Receipt", receipt.receiptId],
    ["Verified", receipt.completedAt],
    [
      "Profile",
      receipt.profile
        ? `${receipt.profile.theme}, ${receipt.profile.viewport.width}×${receipt.profile.viewport.height}`
        : "not recorded",
    ],
    [
      "Captures",
      receipt.captures
        .map((capture) => `${capture.width}×${capture.height} (${capture.byteLength} bytes)`)
        .join(", ") || "none",
    ],
    [
      "Interaction probes",
      receipt.probeSummary
        ? `${receipt.probeSummary.passed} of ${receipt.probeSummary.total} passed`
        : "none declared",
    ],
    ["Semantics", receipt.semantics === "probes-passed" ? "probes passed" : "not assessed"],
    ["Source", `${source.byteLength} bytes · sha256 ${source.sha256}`],
    ["Displayed document", `sha256 ${source.effectiveSha256}`],
  ];
  return (
    <dl
      className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded border border-border/60 p-2 text-[11px]"
      data-artifact-diagnostics="true"
    >
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="break-all">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
