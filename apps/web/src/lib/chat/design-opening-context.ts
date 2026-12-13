import { designAgentInstructions } from "@orkestrator/protocol/design-operations";
import {
  buildPromptWithTranscriptAnnotations,
  sendableTranscriptAnnotations,
  type TranscriptAnnotation,
} from "./transcript-annotations";

function isOpeningContext(tabId: string, annotation: TranscriptAnnotation): boolean {
  return annotation.source === "design" && annotation.id === `${tabId}-design-context`;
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

  // Match the app-generated starter, including drafts saved before guidance
  // moved out of the chip. Only the canvas identifier enters the instructions.
  const [heading, name, identity] = starter.text.split("\n", 3);
  const canvasId =
    /^Canvas ID: ([a-zA-Z0-9_-]+)$/.exec(identity ?? "")?.[1] ??
    /^Use the orkestrator-design MCP server for this design workspace\. Canvas ID: ([a-zA-Z0-9_-]+)\.$/.exec(
      identity ?? "",
    )?.[1];
  if (heading !== "Design workspace" || !name?.startsWith("Canvas: ") || !canvasId) {
    return buildPromptWithTranscriptAnnotations(prompt, annotations);
  }
  const references = annotations.map((annotation) =>
    annotation === starter
      ? { ...starter, text: `${heading}\n${name}\nCanvas ID: ${canvasId}` }
      : annotation,
  );
  return `${designAgentInstructions(canvasId)}\n\n${buildPromptWithTranscriptAnnotations(prompt, references)}`;
}
