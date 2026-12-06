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
import { loadWebAnnotationCapture } from "@/lib/web-annotations/assets";
import { useWebAnnotationCache } from "@/hooks/useWebAnnotations";
import { webAnnotationCommand } from "@/lib/web-annotations/client";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { annotationStateLabel, annotationTitle, pageLabel } from "./format";
import { useAnnotationPanel } from "./panel-context";
import { OUTCOME_LABELS } from "./ResultReview";

type NoteFacts = Pick<WebAnnotationSummary, "id" | "title" | "targetLabel" | "page" | "state">;

/** Credit each note only for observations made on its selected logical page. */
export function coveredComponentNotes(
  pages: ReadonlyMap<string, WebAnnotationPageIdentity | null>,
  result: WebAnnotationResult | null,
  observedPages: ReadonlyMap<string, WebAnnotationPageIdentity>,
): Set<string> {
  const covered = new Set<string>();
  for (const observation of result?.observations ?? []) {
    const expected = pages.get(observation.annotationId);
    const actual = observedPages.get(observation.captureId);
    if (expected && actual && webAnnotationPageKey(expected) === webAnnotationPageKey(actual)) {
      covered.add(observation.annotationId);
    }
  }
  return covered;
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

  const captureKey = [
    ...request.selections.map((selection) => selection.captureId),
    ...(result?.observations ?? []).map((observation) => observation.captureId),
  ].join("|");
  useEffect(() => {
    if (!framing || !captureKey) return;
    for (const id of new Set(captureKey.split("|"))) {
      void loadWebAnnotationCapture(environmentId, id, annotationScope);
    }
  }, [annotationScope, captureKey, environmentId, framing]);

  if (!framing) return null;
  const pages = new Map(
    request.selections.map((selection) => [
      selection.annotationId,
      cache.captures.get(selection.captureId)?.page ?? null,
    ]),
  );
  const observed = new Map(
    (result?.observations ?? []).flatMap((observation) => {
      const page = cache.captures.get(observation.captureId)?.page;
      return page ? [[observation.captureId, page] as const] : [];
    }),
  );
  const covered = coveredComponentNotes(pages, result, observed);
  const observedNotes = new Set((result?.observations ?? []).map((item) => item.annotationId));
  const selectedPages = new Set<string>();
  const capturedPages = new Set<string>();
  let unknownPages = 0;
  for (const [annotationId, page] of pages) {
    if (!page) {
      unknownPages++;
      continue;
    }
    const key = webAnnotationPageKey(page);
    selectedPages.add(key);
    if (covered.has(annotationId)) capturedPages.add(key);
  }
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
        Captured on {capturedPages.size} of {selectedPages.size} {unknownPages > 0 ? "known " : ""}
        selected page
        {selectedPages.size === 1 ? "" : "s"}.
        {unknownPages > 0 &&
          ` Selected page unavailable for ${unknownPages} note${unknownPages === 1 ? "" : "s"}.`}{" "}
        Check every page, and accept each note in its own thread.
      </p>
      <ul className="space-y-1">
        {request.selections.map((selection) => {
          const note = facts(selection.annotationId);
          const page = pages.get(selection.annotationId);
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
                {page ? pageLabel(page) : "Page unavailable"} ·{" "}
                {OUTCOME_LABELS[outcome?.outcome ?? "unreported"]} ·{" "}
                {covered.has(selection.annotationId)
                  ? "result captured"
                  : observedNotes.has(selection.annotationId)
                    ? "capture does not verify this page"
                    : "not captured yet"}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {page && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => {
                      const navigation = navigateToPage(page);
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
