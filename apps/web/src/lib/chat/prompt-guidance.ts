import {
  SYSTEM_INSTRUCTIONS_FRAME_CLOSE,
  SYSTEM_INSTRUCTIONS_FRAME_OPEN,
  stripSystemInstructions,
} from "@orkestrator/protocol/review-evidence-frames";
import {
  USER_COMMAND_CONTEXT_CLOSE_TAG,
  stripUserCommandContext,
} from "@orkestrator/protocol/user-commands";
import { designAgentInstructions } from "@orkestrator/protocol/design-operations";
import { designOpeningCanvasId } from "./design-opening-context";
import type { TranscriptAnnotation } from "./transcript-annotations";

/** Text Orkestrator wrapped around the user's words for the agent, hidden while they edit. */
export interface PromptGuidance {
  /** Goes in front of the prompt, with the blank line that separates it. */
  before: string;
  /** Goes behind the user's words, with the blank line that separates it. */
  after: string;
}

/** The canvas instructions a design reference brought: they leave with it. */
export interface DesignOpening {
  frame: string;
  quoteId: string;
}

/** Whether `text` holds nothing but blocks the transcript hides. */
function isGuidance(text: string): boolean {
  return stripSystemInstructions(stripUserCommandContext(text)).trim() === "";
}

/**
 * Splits the complete guidance blocks at either end of a prompt from the words
 * between them. One the person typed around stays in the text.
 */
export function splitPromptGuidance(prompt: string): { text: string; guidance: PromptGuidance } {
  let start = 0;
  for (const close of [USER_COMMAND_CONTEXT_CLOSE_TAG, SYSTEM_INSTRUCTIONS_FRAME_CLOSE]) {
    for (let at = prompt.indexOf(close); at >= 0; at = prompt.indexOf(close, at + 1)) {
      const end = at + close.length;
      if (end > start && isGuidance(prompt.slice(0, end))) start = end;
    }
  }
  let end = prompt.length;
  for (
    let at = prompt.indexOf(SYSTEM_INSTRUCTIONS_FRAME_OPEN, start);
    at >= 0;
    at = prompt.indexOf(SYSTEM_INSTRUCTIONS_FRAME_OPEN, at + 1)
  ) {
    if (isGuidance(prompt.slice(at))) {
      end = at;
      break;
    }
  }
  if (start === 0 && end === prompt.length) {
    return { text: prompt, guidance: { before: "", after: "" } };
  }
  return {
    text: prompt.slice(start, end).trim(),
    guidance: {
      before: start > 0 ? `${prompt.slice(0, start)}\n\n` : "",
      after: end < prompt.length ? `\n\n${prompt.slice(end)}` : "",
    },
  };
}

/**
 * The canvas instructions in `guidance` that a design reference among `quotes`
 * generated. Known by the frame's first line, which names the canvas, so a
 * prompt queued by a version with other wording is still recognised.
 * Instructions with no such reference belong to the prompt itself.
 */
export function findDesignOpening(
  guidance: PromptGuidance,
  quotes: readonly TranscriptAnnotation[],
): DesignOpening | undefined {
  for (const quote of quotes) {
    const canvasId = designOpeningCanvasId(quote);
    if (!canvasId) continue;
    const opening = designAgentInstructions(canvasId).split("\n", 2).join("\n");
    const start = guidance.before.indexOf(opening);
    if (start < 0) continue;
    const end = guidance.before.indexOf(SYSTEM_INSTRUCTIONS_FRAME_CLOSE, start);
    if (end < 0) continue;
    return {
      frame: guidance.before.slice(start, end + SYSTEM_INSTRUCTIONS_FRAME_CLOSE.length),
      quoteId: quote.id,
    };
  }
  return undefined;
}

/** `guidance` without the canvas instructions; everything else in it is kept. */
export function withoutDesignOpening(
  guidance: PromptGuidance,
  opening: DesignOpening,
): PromptGuidance {
  const rest = guidance.before
    .split(opening.frame)
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  return { before: rest ? `${rest}\n\n` : "", after: guidance.after };
}
