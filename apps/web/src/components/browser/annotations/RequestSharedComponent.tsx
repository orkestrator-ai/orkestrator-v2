/**
 * Per-page review of a shared-component request (to-do 8339, retired): one change was
 * asked for across notes on several pages, so the card lists every selected
 * note with its page, the agent's outcome for it and whether the app has
 * captured the result there. Each note is still reviewed and accepted in its
 * own thread; nothing here accepts a note.
 */
import { useEffect, useState } from "react";
import {
  WEB_ANNOTATION_COMMANDS,
  webAnnotationPageKey,
  type WebAnnotationPageIdentity,
  type WebAnnotationRequest,
  type WebAnnotationResult,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";
import { Button } from "@/components/ui/button";
import { useWebAnnotationCache } from "@/hooks/useWebAnnotations";
import { webAnnotationCommand } from "@/lib/web-annotations/client";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { annotationStateLabel, annotationTitle, pageLabel } from "./format";
import { useAnnotationPanel } from "./panel-context";
import { OUTCOME_LABELS } from "./ResultReview";

type NoteFacts = Pick<WebAnnotationSummary, "id" | "title" | "targetLabel" | "page" | "state">;

/** "Captured on 1 of 2 selected pages": pages with an app-observed capture. */
export function sharedComponentCaptureCount(
  pages: ReadonlyMap<string, WebAnnotationPageIdentity | null>,
  result: WebAnnotationResult | null,
): { captured: number; total: number } {
  const byPage = new Map<string, boolean>();
  const observed = new Set((result?.observations ?? []).map((item) => item.annotationId));
  for (const [annotationId, page] of pages) {
    if (!page) continue;
    const key = webAnnotationPageKey(page);
    byPage.set(key, (byPage.get(key) ?? false) || observed.has(annotationId));
  }
  return {
    captured: [...byPage.values()].filter(Boolean).length,
    total: byPage.size,
  };
}

export function SharedComponentReview({
  request,
  result,
  currentAnnotationId,
  componentName,
}: {
  request: WebAnnotationRequest;
  result: WebAnnotationResult | null;
  currentAnnotationId: string;
  /** The open note's page-declared component name, when it is on the group. */
  componentName: string | null;
}) {
  const annotationScope = useScopesWithCommandFallback().scope;
  const { environmentId, navigateToPage, selectAnnotation } = useAnnotationPanel();
  const cache = useWebAnnotationCache(environmentId);
  const [loaded, setLoaded] = useState<Map<string, NoteFacts>>(new Map());
  const [message, setMessage] = useState<string | null>(null);
  const framing = request.sharedComponent;

  const facts = (annotationId: string): NoteFacts | null =>
    cache.summaries.get(annotationId) ?? loaded.get(annotationId) ?? null;
  const missing = request.selections
    .map((selection) => selection.annotationId)
    .filter((id) => !cache.summaries.has(id) && !loaded.has(id));
  const missingKey = missing.join(",");

  // A request holds at most twenty notes; read the ones the list cache lacks.
  useEffect(() => {
    if (!framing || missingKey === "") return;
    let cancelled = false;
    void (async () => {
      const found = new Map<string, NoteFacts>();
      for (const annotationId of missingKey.split(",")) {
        try {
          const { annotation } = await webAnnotationCommand(
            WEB_ANNOTATION_COMMANDS.get,
            { environmentId, annotationId, entryLimit: 1 },
            undefined,
            annotationScope,
          );
          found.set(annotationId, annotation);
        } catch {
          // A deleted or unreadable note keeps its reference-only row.
        }
      }
      if (!cancelled && found.size > 0) {
        setLoaded((current) => new Map([...current, ...found]));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [annotationScope, environmentId, framing, missingKey]);

  if (!framing) return null;
  const pages = new Map(
    request.selections.map((selection) => [
      selection.annotationId,
      facts(selection.annotationId)?.page ?? null,
    ]),
  );
  const counts = sharedComponentCaptureCount(pages, result);
  const observed = new Set((result?.observations ?? []).map((item) => item.annotationId));
  const outcomes = new Map((result?.outcomes ?? []).map((item) => [item.annotationId, item]));

  return (
    <section
      aria-label="Shared component review"
      className="space-y-1 rounded border border-border/60 p-1.5"
      data-shared-component-review={framing.source}
    >
      <p className="font-medium">
        One change to a shared component
        {framing.source === "source-hint" && componentName ? ` (${componentName})` : ""}
        {framing.source === "user" ? " (your grouping)" : ""}
      </p>
      <p className="text-muted-foreground" data-shared-capture-count>
        Captured on {counts.captured} of {counts.total} selected page
        {counts.total === 1 ? "" : "s"}. Check every page, and accept each note in its own thread.
      </p>
      <ul className="space-y-1">
        {request.selections.map((selection) => {
          const note = facts(selection.annotationId);
          const outcome = outcomes.get(selection.annotationId);
          const current = selection.annotationId === currentAnnotationId;
          return (
            <li
              key={selection.annotationId}
              className="space-y-0.5 border-t border-border/40 pt-1 first:border-t-0 first:pt-0"
              data-shared-review-note={selection.annotationId}
            >
              <p className="break-words">
                [{selection.reference}] {note ? annotationTitle(note) : "Note"}
                {current ? " · this note" : ""}
                {note ? ` · ${annotationStateLabel(note)}` : ""}
              </p>
              <p className="break-words text-muted-foreground">
                {note ? pageLabel(note.page) : "Page unavailable"} ·{" "}
                {OUTCOME_LABELS[outcome?.outcome ?? "unreported"]} ·{" "}
                {observed.has(selection.annotationId) ? "result captured" : "not captured yet"}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {note && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => {
                      const navigation = navigateToPage(note.page);
                      if (!navigation.ok && navigation.message) setMessage(navigation.message);
                    }}
                  >
                    Open page
                  </Button>
                )}
                {!current && note && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => selectAnnotation(selection.annotationId)}
                  >
                    Review note
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {message && <p className="text-muted-foreground">{message}</p>}
    </section>
  );
}
