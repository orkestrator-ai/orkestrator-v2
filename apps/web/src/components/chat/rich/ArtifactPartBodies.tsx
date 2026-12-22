import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { toast } from "sonner";
import { Code2, Download, Image as ImageIcon, RefreshCw } from "lucide-react";
import { parseChartSpec } from "@orkestrator/protocol/chart-spec";
import {
  validateWorkflowSnapshot,
  type WorkflowSnapshotV1,
} from "@orkestrator/protocol/workflow-snapshot";
import type { TranscriptArtifactRef } from "@orkestrator/protocol/transcript-artifacts";
import type {
  ArtifactPublicationView,
  ArtifactRepresentationResponse,
} from "@orkestrator/protocol/transcript-artifact-commands";
import {
  isCurrentArtifactScopeGeneration,
  readWholeRepresentation,
  rememberArtifactSearchBody,
  useArtifactRepresentation,
  type ArtifactReadScope,
  type ArtifactReader,
  type ArtifactRequestState,
} from "@/lib/chat/artifact-requests";
import { writeText } from "@/lib/native/clipboard";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { artifactFilename, downloadText } from "@/lib/chat/artifact-download";
import { sanitizeSvg } from "@/lib/chat/svg-sanitize";
import { artifactBodySearchText } from "@/lib/chat/rich-search-text";
import { useRichViewField, type RichViewChoice } from "@/stores/richContentViewStore";
import { cn } from "@/lib/utils";
import { NativeChart } from "./NativeChart";
import { NativeChartSource } from "./NativeChartData";
import { WorkflowSnapshotCard } from "./WorkflowSnapshotCard";
import { RichSearchMirror } from "./RichMarkdownBlocks.shared";

/**
 * Per-kind bodies of a published artifact card. Every body reads exact
 * representations by publication through the authorized scope and checks
 * that the response names the same artifact revision before showing it.
 */

export interface BodyProps {
  artifactRef: TranscriptArtifactRef;
  scope: ArtifactReadScope & { backendId: string };
  occurrenceKey: string;
}

export function artifactVerificationLabels(view: ArtifactPublicationView): {
  profile: string;
  semantics: string | null;
} {
  const profile = view.receipt.profile;
  let profileLabel: string;
  if (profile) {
    profileLabel = `Verified at ${profile.theme} ${profile.viewport.width}×${profile.viewport.height}`;
  } else if (view.kind === "chart") {
    profileLabel = "Validated by the native chart renderer";
  } else if (view.kind === "mermaid") {
    profileLabel = "Rendered under the strict diagram policy";
  } else if (view.kind === "workflow-snapshot") {
    profileLabel = "Captured from the workflow service";
  } else {
    profileLabel = "Preview profile not recorded";
  }
  if (view.kind !== "html-static" && view.kind !== "html-interactive")
    return { profile: profileLabel, semantics: null };
  const probes = view.receipt.probeSummary;
  const semantics =
    view.receipt.semantics === "probes-passed" && probes && probes.total > 0
      ? `Interactions verified by ${probes.passed} probe${probes.passed === 1 ? "" : "s"}`
      : "Semantics not assessed";
  return { profile: profileLabel, semantics };
}

export function sameRevision(
  response: ArtifactRepresentationResponse,
  artifactRef: TranscriptArtifactRef,
): boolean {
  return (
    response.artifactId === artifactRef.artifactId && response.revision === artifactRef.revision
  );
}

export function BodyStatus({
  state,
  label,
}: {
  state: ArtifactRequestState<unknown> & { retry: () => void };
  label: string;
}) {
  if (state.status === "error") {
    return (
      <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground" role="note">
        <span>
          {state.code === "not_found"
            ? "This representation is not available."
            : `${label} could not be loaded.`}
        </span>
        <button
          type="button"
          onClick={state.retry}
          className="inline-flex items-center gap-1 underline"
        >
          <RefreshCw aria-hidden="true" className="size-3" /> Retry
        </button>
      </div>
    );
  }
  return (
    <div className="px-3 py-3 text-xs text-muted-foreground" aria-live="polite">
      {label}…
    </div>
  );
}

export function RevisionMismatch() {
  return (
    <p role="note" className="px-3 py-3 text-xs text-muted-foreground">
      The stored representation names a different revision than this publication, so it is not
      shown.
    </p>
  );
}

function BodyToolbar({ children }: { children: ReactNode }) {
  return (
    <div
      role="toolbar"
      aria-label="Artifact actions"
      data-rich-chrome="true"
      className="flex select-none flex-wrap items-center gap-1 px-3 pt-2 text-[11px]"
    >
      {children}
    </div>
  );
}

function ToolbarAction({
  label,
  onClick,
  pressed,
  disabled,
  icon,
  children,
  title,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  children?: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded border border-border px-1.5 text-foreground outline-none hover:bg-elevated focus-hairline disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-3",
        pressed && "bg-elevated",
      )}
    >
      {icon}
      {children ?? label}
    </button>
  );
}

export function downloadRepresentation(
  reader: ArtifactReader,
  scope: ArtifactReadScope,
  artifactRef: TranscriptArtifactRef,
  representation: "source" | "rendered-svg",
  extension: string,
  mimeType: string,
): void {
  void readWholeRepresentation(reader, scope, artifactRef.publicationId, representation)
    .then((response) => {
      if (!isCurrentArtifactScopeGeneration(scope) || !sameRevision(response, artifactRef)) return;
      if (response.encoding !== "utf8") throw new Error("not text");
      const data =
        representation === "rendered-svg" ? sanitizeSvg(response.data).svg : response.data;
      downloadText(data, artifactFilename(artifactRef.title, extension), mimeType);
    })
    .catch(() => toast.error("Download failed"));
}

export function copyArtifactSource(
  reader: ArtifactReader,
  scope: ArtifactReadScope,
  artifactRef: TranscriptArtifactRef,
): void {
  void readWholeRepresentation(reader, scope, artifactRef.publicationId, "source")
    .then(async (response) => {
      if (!isCurrentArtifactScopeGeneration(scope)) return;
      if (response.encoding !== "utf8") throw new Error("not text");
      await writeText(response.data);
      toast.success("Copied source");
    })
    .catch(() =>
      toast.error("Could not copy the source", { description: "Use Download source instead." }),
    );
}

export function useArtifactSearchBodyPublisher(
  artifactRef: TranscriptArtifactRef,
  scope: ArtifactReadScope,
): (text: string | null) => void {
  const { publicationId, artifactId, revision } = artifactRef;
  const { backendId, environmentId, logicalSessionKey } = scope;
  return useCallback(
    (text) =>
      rememberArtifactSearchBody({ publicationId, artifactId, revision }, text, {
        backendId,
        environmentId,
        logicalSessionKey,
      }),
    [artifactId, backendId, environmentId, logicalSessionKey, publicationId, revision],
  );
}

/**
 * Publish the body text this card shows to find's synchronous cache, and
 * withdraw it when the card stops showing it (e.g. Mermaid back to preview).
 * Unmounting (scrolling away) keeps it: the body is still the card's content.
 */
function useArtifactSearchBody(
  artifactRef: TranscriptArtifactRef,
  scope: ArtifactReadScope,
  text: string | null,
): void {
  const publish = useArtifactSearchBodyPublisher(artifactRef, scope);
  useEffect(() => {
    publish(text);
  }, [publish, text]);
}

/**
 * The loaded body's searchable labels as the card's second search root. The
 * drawing itself is excluded from find; this hidden mirror holds exactly the
 * text find's projection indexes for the body.
 */
export function BodySearchRoot({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div data-agent-chat-search-content="true" data-artifact-search-body="true">
      <RichSearchMirror text={text} />
    </div>
  );
}

export function ChartArtifactBody({ artifactRef, scope, occurrenceKey }: BodyProps) {
  const representation = useArtifactRepresentation(scope, artifactRef.publicationId, "chart-json");
  const parsed = useMemo(
    () => (representation.status === "ready" ? parseChartSpec(representation.value.data) : null),
    [representation],
  );
  const searchText = useMemo(
    () =>
      representation.status === "ready" &&
      sameRevision(representation.value, artifactRef) &&
      parsed?.ok
        ? artifactBodySearchText("chart", representation.value.data)
        : null,
    [artifactRef, parsed, representation],
  );
  useArtifactSearchBody(artifactRef, scope, searchText);
  if (representation.status !== "ready")
    return <BodyStatus state={representation} label="Loading chart data" />;
  if (!sameRevision(representation.value, artifactRef)) return <RevisionMismatch />;
  if (!parsed || !parsed.ok) {
    return (
      <div>
        <p role="note" className="px-3 pt-2 text-xs text-muted-foreground">
          The stored chart specification did not validate in this client
          {parsed && !parsed.ok
            ? `: ${parsed.errors
                .map((error) => `${error.path}: ${error.message}`)
                .slice(0, 5)
                .join("; ")}`
            : ""}
          .
        </p>
        <NativeChartSource source={representation.value.data} />
      </div>
    );
  }
  return (
    <div className="px-2 pb-2">
      <div data-rich-search-exclude="true">
        <NativeChart
          spec={parsed.value}
          viewKey={occurrenceKey}
          source={representation.value.data}
          provenance={{ kind: "published", revision: artifactRef.revision }}
        />
      </div>
      <BodySearchRoot text={searchText} />
    </div>
  );
}

export function MermaidArtifactBody({ artifactRef, scope, occurrenceKey }: BodyProps) {
  const nodeBackend = useScopeBackend();
  const [view, setView] = useRichViewField(occurrenceKey, "view", "preview" as RichViewChoice);
  const showSource = view === "source";
  const svg = useArtifactRepresentation(scope, artifactRef.publicationId, "rendered-svg", {
    enabled: !showSource,
  });
  const source = useArtifactRepresentation(scope, artifactRef.publicationId, "source", {
    enabled: showSource,
  });
  // Source text is searchable only while the source view shows it.
  const sourceSearchText =
    showSource && source.status === "ready" && sameRevision(source.value, artifactRef)
      ? artifactBodySearchText("mermaid-source", source.value.data)
      : null;
  useArtifactSearchBody(artifactRef, scope, sourceSearchText);
  const sanitized = useMemo(() => {
    if (svg.status !== "ready" || !sameRevision(svg.value, artifactRef)) return null;
    try {
      // Sanitized again here: stored output is never trusted into the application DOM.
      return { ok: true as const, svg: sanitizeSvg(svg.value.data).svg };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : "Invalid SVG",
      };
    }
  }, [artifactRef, svg]);

  return (
    <div>
      <BodyToolbar>
        <ToolbarAction
          label="Diagram"
          pressed={!showSource}
          onClick={() => setView("preview")}
          icon={<ImageIcon aria-hidden="true" />}
        />
        <ToolbarAction
          label="Source"
          pressed={showSource}
          onClick={() => setView("source")}
          icon={<Code2 aria-hidden="true" />}
        />
        <ToolbarAction
          label="Download SVG"
          onClick={() =>
            downloadRepresentation(
              nodeBackend,
              scope,
              artifactRef,
              "rendered-svg",
              "svg",
              "image/svg+xml",
            )
          }
          icon={<Download aria-hidden="true" />}
        />
        <ToolbarAction
          label="Download source"
          onClick={() =>
            downloadRepresentation(
              nodeBackend,
              scope,
              artifactRef,
              "source",
              "mmd",
              "text/plain;charset=utf-8",
            )
          }
          icon={<Download aria-hidden="true" />}
        />
      </BodyToolbar>
      {showSource ? (
        source.status === "ready" ? (
          sameRevision(source.value, artifactRef) ? (
            <div data-agent-chat-search-content="true" data-artifact-search-body="true">
              <NativeChartSource source={source.value.data} />
            </div>
          ) : (
            <RevisionMismatch />
          )
        ) : (
          <BodyStatus state={source} label="Loading source" />
        )
      ) : svg.status !== "ready" ? (
        <BodyStatus state={svg} label="Loading diagram" />
      ) : !sanitized ? (
        <RevisionMismatch />
      ) : sanitized.ok ? (
        <div
          role="img"
          aria-label={`Diagram: ${artifactRef.title}`}
          data-artifact-mermaid="true"
          className="max-h-[70vh] overflow-auto p-3 [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: sanitized.svg }}
        />
      ) : (
        <p role="note" className="px-3 py-3 text-xs text-muted-foreground">
          The stored diagram failed the SVG safety policy ({sanitized.message}). Use Source to
          inspect it.
        </p>
      )}
    </div>
  );
}

export function WorkflowArtifactBody({ artifactRef, scope, occurrenceKey }: BodyProps) {
  const representation = useArtifactRepresentation(
    scope,
    artifactRef.publicationId,
    "workflow-json",
  );
  const parsed = useMemo((): { ok: true; value: WorkflowSnapshotV1 } | { ok: false } | null => {
    if (representation.status !== "ready") return null;
    try {
      const result = validateWorkflowSnapshot(JSON.parse(representation.value.data));
      return result.ok ? { ok: true, value: result.value } : { ok: false };
    } catch {
      return { ok: false };
    }
  }, [representation]);
  const searchText = useMemo(
    () =>
      representation.status === "ready" &&
      sameRevision(representation.value, artifactRef) &&
      parsed?.ok
        ? artifactBodySearchText("workflow-snapshot", representation.value.data)
        : null,
    [artifactRef, parsed, representation],
  );
  useArtifactSearchBody(artifactRef, scope, searchText);
  if (representation.status !== "ready")
    return <BodyStatus state={representation} label="Loading workflow snapshot" />;
  if (!sameRevision(representation.value, artifactRef)) return <RevisionMismatch />;
  if (!parsed || !parsed.ok) {
    return (
      <p role="note" className="px-3 py-3 text-xs text-muted-foreground">
        The stored workflow snapshot did not validate in this client and is not drawn.
      </p>
    );
  }
  return (
    <div className="px-2 pb-2">
      <div data-rich-search-exclude="true">
        <WorkflowSnapshotCard
          snapshot={parsed.value}
          viewKey={occurrenceKey}
          environmentId={scope.environmentId}
        />
      </div>
      <BodySearchRoot text={searchText} />
    </div>
  );
}
