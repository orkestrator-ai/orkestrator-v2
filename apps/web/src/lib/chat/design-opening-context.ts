import { designAgentInstructions } from "@orkestrator/protocol/design-operations";
import {
  buildPromptWithTranscriptAnnotations,
  sendableTranscriptAnnotations,
  type TranscriptAnnotation,
} from "./transcript-annotations";

/** The id that marks a tab's design reference as the one that opened it. */
export function designOpeningAnnotationId(tabId: string): string {
  return `${tabId}-design-context`;
}

function isOpeningContext(tabId: string, annotation: TranscriptAnnotation): boolean {
  return annotation.source === "design" && annotation.id === designOpeningAnnotationId(tabId);
}

/**
 * The canvas a design workspace reference names, or null for any other quote.
 * Matches the app-generated starter, including drafts saved before guidance
 * moved out of the chip.
 */
export function designOpeningCanvasId(
  annotation: Pick<TranscriptAnnotation, "text" | "source">,
): string | null {
  if (annotation.source !== "design") return null;
  const [heading, name, identity] = annotation.text.split("\n", 3);
  if (heading !== "Design workspace" || !name?.startsWith("Canvas: ")) return null;
  return (
    /^Canvas ID: ([a-zA-Z0-9_-]+)$/.exec(identity ?? "")?.[1] ??
    /^Use the orkestrator-design MCP server for this design workspace\. Canvas ID: ([a-zA-Z0-9_-]+)\.$/.exec(
      identity ?? "",
    )?.[1] ??
    null
  );
}

export function hasStandaloneAnnotations(
  tabId: string,
  annotations: readonly TranscriptAnnotation[],
): boolean {
  return sendableTranscriptAnnotations(annotations).some(
    (annotation) => !isOpeningContext(tabId, annotation),
  );
}

export function hasDesignOpeningContext(
  tabId: string,
  annotations: readonly TranscriptAnnotation[],
): boolean {
  return annotations.some(
    (annotation) => isOpeningContext(tabId, annotation) && !annotation.migratedTo,
  );
}

export const DESIGN_OPENING_COMMAND_REFUSAL =
  "Remove the design context before sending a slash command.";

export function buildNativeComposerPrompt(
  prompt: string,
  tabId: string,
  annotations: readonly TranscriptAnnotation[],
): string {
  const starter = annotations.find(
    (annotation) => isOpeningContext(tabId, annotation) && !annotation.migratedTo,
  );
  if (!starter) return buildPromptWithTranscriptAnnotations(prompt, annotations);

  // Only the canvas identifier enters the instructions.
  const canvasId = designOpeningCanvasId(starter);
  if (!canvasId) return buildPromptWithTranscriptAnnotations(prompt, annotations);
  const [heading, name] = starter.text.split("\n", 2);
  const references = annotations.map((annotation) =>
    annotation === starter
      ? { ...starter, text: `${heading}\n${name}\nCanvas ID: ${canvasId}` }
      : annotation,
  );
  return `${designAgentInstructions(canvasId)}\n\n${buildPromptWithTranscriptAnnotations(prompt, references)}`;
}
