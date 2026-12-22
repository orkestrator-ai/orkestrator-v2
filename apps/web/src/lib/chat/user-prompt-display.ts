/**
 * Removes backend-only evidence frames from the text shown in a user bubble,
 * and folds each `@` mention's reference back to the mention the user typed.
 *
 * The provider must still receive and retain the complete prompt. This helper
 * is presentation-only: copy actions use the original source with only the
 * mention references folded (`userPromptCopyText`), and edit and resend use it
 * unchanged, so the agent can still resolve every mention.
 */
import {
  COORDINATOR_DELEGATION_FRAME_CLOSE,
  COORDINATOR_DELEGATION_FRAME_OPEN,
  COORDINATOR_DELEGATION_OMISSION_TEXT,
  COORDINATOR_DELEGATION_PRESENTATION,
  MULTI_REVIEW_CUSTOM_FIX_INSTRUCTIONS_PREFIX,
  MULTI_REVIEW_CUSTOM_ADDRESS_FINDINGS_PROMPT_CONTINUATION,
  REVIEW_EVIDENCE_FRAME_DISPLAY_CONTRACTS,
  REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION,
  STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT,
  STRUCTURED_REVIEW_FINDINGS_FRAME_INSTRUCTION,
  STRUCTURED_REVIEW_FINDINGS_PROMPT_CONTINUATION,
  SYSTEM_INSTRUCTIONS_FRAME_CLOSE,
  SYSTEM_INSTRUCTIONS_FRAME_OPEN,
  createCoordinatorMailOriginPrompt,
  isReviewValidationDiscoveryPrompt,
  parseCoordinatorDelegatedPrompt,
  stripSystemInstructions,
  type ReviewEvidenceFrameDisplayContract,
  type UserPromptPresentationKind,
} from "@orkestrator/protocol/review-evidence-frames";
import {
  MULTI_REVIEW_ADDRESS_USER_INSTRUCTION,
  MULTI_REVIEW_IMPLEMENTATION_MODE_INSTRUCTION,
  MULTI_REVIEW_INTERACTIVE_RESPONSE_INSTRUCTION,
} from "@orkestrator/protocol/multi-review";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";
import { parseJsonPayload, type JsonPayload } from "./json-payload";

export interface UserPromptPresentation {
  displayText: string;
  /** A fix prompt's framed report, rendered above its visible instructions. */
  evidencePayload: JsonPayload | null;
}

/** Keep legacy inline evidence from monopolising the renderer's Markdown pass. */
export const USER_PROMPT_RENDER_CHARACTER_LIMIT = 24_000;

function withCoordinatorDelegationNotice(
  presentation: UserPromptPresentation,
): UserPromptPresentation {
  return {
    ...presentation,
    displayText: presentation.displayText
      ? `${COORDINATOR_DELEGATION_OMISSION_TEXT}\n\n${presentation.displayText}`
      : COORDINATOR_DELEGATION_OMISSION_TEXT,
  };
}

/**
 * `fold` runs on the whole source before the cut: a mention's reference is far
 * longer than the mention, and one the limit cut through could not be folded.
 */
function boundedPromptDisplay(
  fullSource: string,
  fold: (text: string) => string,
): UserPromptPresentation {
  const source = fold(fullSource);
  if (source.length <= USER_PROMPT_RENDER_CHARACTER_LIMIT) {
    return { displayText: source, evidencePayload: null };
  }
  const omitted = source.length - USER_PROMPT_RENDER_CHARACTER_LIMIT;
  return {
    displayText: `${source.slice(0, USER_PROMPT_RENDER_CHARACTER_LIMIT)}\n\n[${omitted} additional characters omitted from the transcript view to keep it responsive. Copy the message to access the complete prompt.]`,
    evidencePayload: null,
  };
}

/** Decode the prompt-only escaping before exposing the evidence as readable JSON. */
function readableEvidencePayload(payload: JsonPayload): JsonPayload {
  return {
    ...payload,
    source: JSON.stringify(JSON.parse(payload.source), null, 2),
  };
}

function generatedReviewInstructionPresentation(source: string): UserPromptPresentation | null {
  const generatedPrompts = [
    `${MULTI_REVIEW_ADDRESS_USER_INSTRUCTION}\n\n${MULTI_REVIEW_IMPLEMENTATION_MODE_INSTRUCTION}`,
    `${MULTI_REVIEW_ADDRESS_USER_INSTRUCTION}\n\n${MULTI_REVIEW_INTERACTIVE_RESPONSE_INSTRUCTION}`,
  ];
  // Provider echo can trim trailing whitespace but sometimes preserves it; fold
  // either form back to the short user-facing sentence.
  return generatedPrompts.includes(source.trim())
    ? { displayText: MULTI_REVIEW_ADDRESS_USER_INSTRUCTION, evidencePayload: null }
    : null;
}

function reviewPackagePreparationPresentation(source: string): UserPromptPresentation | null {
  return isReviewValidationDiscoveryPrompt(source)
    ? { displayText: REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION, evidencePayload: null }
    : null;
}

function customAddressFindingsPresentation(
  source: string,
  fold: (text: string) => string,
): UserPromptPresentation | null {
  const instructionPrefix = `${MULTI_REVIEW_CUSTOM_FIX_INSTRUCTIONS_PREFIX}\n`;
  if (!source.startsWith(instructionPrefix)) return null;

  const contract = STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT;
  const close = source.lastIndexOf(contract.closeMarker);
  if (close < instructionPrefix.length) return null;
  // Current producers wrap the trailing continuation in a system-instructions
  // frame, so it is already gone once the frame is removed. The unwrapped
  // continuations are retained so transcripts produced before that still read.
  const afterFrame = stripSystemInstructions(
    source.slice(close + contract.closeMarker.length),
  ).trim();
  if (
    afterFrame !== "" &&
    afterFrame !== MULTI_REVIEW_CUSTOM_ADDRESS_FINDINGS_PROMPT_CONTINUATION &&
    afterFrame !== contract.continuationPrefix
  ) {
    return null;
  }

  const open = source.lastIndexOf(contract.openMarker, close);
  if (open < instructionPrefix.length) return null;
  const beforeFrame = source.slice(0, open);
  const hiddenContextSuffix = `\n\n${MULTI_REVIEW_INTERACTIVE_RESPONSE_INSTRUCTION}\n\n${STRUCTURED_REVIEW_FINDINGS_FRAME_INSTRUCTION}\n\n`;
  // The context between the user's instruction and the framed report is
  // entirely backend-owned: either a closed system-instructions frame (current)
  // or the shared prose (legacy). Requiring one of them keeps a user who typed
  // a marker-shaped instruction from being mistaken for a produced frame.
  const wrappedContext = beforeFrame.trimEnd().endsWith(SYSTEM_INSTRUCTIONS_FRAME_CLOSE);
  if (!wrappedContext && !beforeFrame.endsWith(hiddenContextSuffix)) return null;

  const instruction = (
    wrappedContext
      ? stripSystemInstructions(beforeFrame.slice(instructionPrefix.length))
      : beforeFrame.slice(instructionPrefix.length).slice(0, -hiddenContextSuffix.length)
  ).trim();
  if (!instruction) return null;

  const evidenceSource = source.slice(open + contract.openMarker.length, close).trim();
  const parsedEvidence = parseJsonPayload(evidenceSource);
  const instructionDisplay = boundedPromptDisplay(instruction, fold).displayText;
  return {
    displayText: parsedEvidence
      ? instructionDisplay
      : `${instructionDisplay}\n\n${contract.omissionText}`,
    evidencePayload: parsedEvidence ? readableEvidencePayload(parsedEvidence) : null,
  };
}

function presentationForContract(
  source: string,
  contract: ReviewEvidenceFrameDisplayContract,
): UserPromptPresentation | null {
  if (!source.trimStart().startsWith(contract.promptPrefix)) return null;

  const open = source.indexOf(contract.openMarker);
  if (open < 0) return null;

  // Search backwards for the last close that owns the expected continuation.
  // Reviewer JSON may contain marker-shaped strings, while later dynamic text
  // (including a valid Git branch name) may contain another close marker.
  let close = source.lastIndexOf(contract.closeMarker);
  while (close > open) {
    const afterFrame = source.slice(close + contract.closeMarker.length).trimStart();
    if (afterFrame.startsWith(contract.continuationPrefix)) {
      const evidenceSource = source.slice(open + contract.openMarker.length, close).trim();
      const rendersEvidence =
        contract === STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT &&
        afterFrame.startsWith(
          `${contract.continuationPrefix}\n\n${MULTI_REVIEW_CUSTOM_FIX_INSTRUCTIONS_PREFIX}\n`,
        );
      const parsedEvidence = rendersEvidence ? parseJsonPayload(evidenceSource) : null;
      const evidencePayload = parsedEvidence ? readableEvidencePayload(parsedEvidence) : null;
      const beforeFrame = source.slice(0, open).trimEnd();
      if (contract === STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT && rendersEvidence) {
        const legacyInstructionPrefix = `${contract.continuationPrefix}\n\n${MULTI_REVIEW_CUSTOM_FIX_INSTRUCTIONS_PREFIX}\n`;
        const legacyInstructionSuffix = `\n\n${MULTI_REVIEW_INTERACTIVE_RESPONSE_INSTRUCTION}`;
        if (
          afterFrame.startsWith(legacyInstructionPrefix) &&
          afterFrame.endsWith(legacyInstructionSuffix)
        ) {
          const instruction = afterFrame.slice(
            legacyInstructionPrefix.length,
            afterFrame.length - legacyInstructionSuffix.length,
          );
          if (instruction.trim()) {
            return {
              displayText: evidencePayload
                ? instruction
                : `${instruction}\n\n${contract.omissionText}`,
              evidencePayload,
            };
          }
        }
      }
      return {
        displayText: evidencePayload
          ? `${beforeFrame}\n\n${afterFrame}`
          : `${beforeFrame}\n\n${contract.omissionText}\n\n${afterFrame}`,
        evidencePayload,
      };
    }
    close = source.lastIndexOf(contract.closeMarker, close - 1);
  }

  return null;
}

function isAddressFindingsInstructionDisplay(displayText: string): boolean {
  const text = displayText.trim();
  return (
    text === STRUCTURED_REVIEW_FINDINGS_PROMPT_CONTINUATION ||
    text === MULTI_REVIEW_ADDRESS_USER_INSTRUCTION ||
    text.endsWith(`\n\n${STRUCTURED_REVIEW_FINDINGS_PROMPT_CONTINUATION}`) ||
    text.endsWith(`\n\n${MULTI_REVIEW_ADDRESS_USER_INSTRUCTION}`)
  );
}

const MAIL_ORIGIN_FRAME = createCoordinatorMailOriginPrompt("").frame;

/**
 * The sentence every launch producer's instruction starts with
 * (`COORDINATOR_JOB_DELEGATION_INSTRUCTION` and
 * `COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION`). It has not changed since
 * the frame was introduced, so a frame written by an older node still matches.
 */
export const COORDINATOR_DELEGATION_INSTRUCTION_LEAD =
  "This is a server-attested same-project worker delegation. ";

/**
 * The header lines a launch frame carries before its instruction, in producer
 * order: three required lines, then the optional base revision lines.
 */
const LAUNCH_FRAME_HEADER =
  /^\nProject: .+\nCoordinator: .+\nConversation: .+\n(?:Base branch: .+\n)?(?:Base commit: .+\n)?/;

/** Where the user's options say a text part sits within its message. */
export interface UserPromptPresentationOptions {
  /**
   * The part follows earlier visible prose in the same message. A delegation
   * frame there is something the user quoted, never a producer's preamble.
   */
  continuation?: boolean;
  /**
   * How a folded mention is written. `displayText` is Markdown everywhere it
   * is rendered or searched, so a name is escaped by default; a consumer that
   * shows the text verbatim asks for `plain`.
   */
  mentionText?: "markdown" | "plain";
}

interface PromptDisplaySource {
  source: string;
  /** Hidden content the reader should be told about. */
  omitted: boolean;
}

/**
 * Index of a coordinator delegation opener that starts the prompt, allowing
 * only whitespace and complete system-instructions frames before it; -1 when
 * the prompt does not start with one. A marker quoted inside one of those
 * system frames is skipped with the frame rather than mistaken for the start.
 */
function leadingDelegationOffset(source: string): number {
  let index = 0;
  for (;;) {
    while (index < source.length && /\s/.test(source[index]!)) index += 1;
    if (source.startsWith(COORDINATOR_DELEGATION_FRAME_OPEN, index)) return index;
    if (!source.startsWith(SYSTEM_INSTRUCTIONS_FRAME_OPEN, index)) return -1;
    // Pair markers the way stripSystemInstructions does, so a nested opener
    // does not end the frame early. An unclosed frame keeps the whole source.
    let depth = 0;
    let cursor = index;
    while (cursor < source.length) {
      if (source.startsWith(SYSTEM_INSTRUCTIONS_FRAME_OPEN, cursor)) {
        depth += 1;
        cursor += SYSTEM_INSTRUCTIONS_FRAME_OPEN.length;
      } else if (source.startsWith(SYSTEM_INSTRUCTIONS_FRAME_CLOSE, cursor)) {
        depth -= 1;
        cursor += SYSTEM_INSTRUCTIONS_FRAME_CLOSE.length;
        if (depth === 0) break;
      } else {
        cursor += 1;
      }
    }
    if (depth !== 0) return -1;
    index = cursor;
  }
}

/** True when an unmarked frame's body is exactly what a launch producer writes. */
function isProducerLaunchFrameBody(body: string): boolean {
  // An unmatched opener must not borrow the close of a later example.
  if (body.includes(COORDINATOR_DELEGATION_FRAME_OPEN)) return false;
  const header = LAUNCH_FRAME_HEADER.exec(body);
  if (!header) return false;
  const closeLine = `\n${COORDINATOR_DELEGATION_FRAME_CLOSE}`;
  if (!body.endsWith(closeLine)) return false;
  const instruction = body.slice(header[0].length, body.length - closeLine.length);
  return instruction.startsWith(COORDINATOR_DELEGATION_INSTRUCTION_LEAD);
}

/**
 * A remote job can lose its in-process presentation marker, and follow-up
 * prompts from mail never have one. Recognize the producer shapes for display
 * only: the exact mail-origin frame, and a launch frame whose instruction is a
 * producer's. Anything hidden beyond the fixed mail note is announced with the
 * omission notice, so an unattested frame never disappears silently. A frame
 * after user prose, in this part or an earlier one, stays visible. Strip only
 * the prefix here: the review presenters still need the original body frames.
 */
function promptDisplaySource(
  source: string,
  promptPresentation: UserPromptPresentationKind | undefined,
  options: UserPromptPresentationOptions,
): PromptDisplaySource {
  const unchanged = { source, omitted: false };
  if (options.continuation) return unchanged;
  const start = leadingDelegationOffset(source);
  if (start < 0) return unchanged;
  const delegation = parseCoordinatorDelegatedPrompt(source.slice(start));
  if (!delegation) return unchanged;
  if (promptPresentation === COORDINATOR_DELEGATION_PRESENTATION) {
    return { source: delegation.source, omitted: true };
  }
  if (delegation.frame === MAIL_ORIGIN_FRAME) return { source: delegation.source, omitted: false };
  const body = delegation.frame.slice(COORDINATOR_DELEGATION_FRAME_OPEN.length);
  return isProducerLaunchFrameBody(body) ? { source: delegation.source, omitted: true } : unchanged;
}

/**
 * True when this user row is the Fix tab's address or custom-fix opening prompt.
 *
 * Used to pin the durable Multi Review report to the handoff bubble rather than
 * to an earlier review-stage prompt or a later follow-up in a windowed
 * transcript.
 */
export function isAddressFindingsOpeningPrompt(
  source: string,
  promptPresentation?: UserPromptPresentationKind,
  options: UserPromptPresentationOptions = {},
): boolean {
  const displaySource = promptDisplaySource(source, promptPresentation, options).source;
  if (customAddressFindingsPresentation(displaySource, (text) => text) !== null) return true;
  if (generatedReviewInstructionPresentation(displaySource) !== null) return true;
  const presentation = userPromptPresentation(source, promptPresentation, options);
  if (presentation.evidencePayload !== null) return true;
  if (isAddressFindingsInstructionDisplay(presentation.displayText)) return true;
  const contract = STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT;
  const stripped = stripSystemInstructions(displaySource);
  return stripped.includes(
    `${contract.continuationPrefix}\n\n${MULTI_REVIEW_CUSTOM_FIX_INSTRUCTIONS_PREFIX}\n`,
  );
}

/** Recover a framed findings document from an address prompt before frames are stripped. */
function extractStructuredReviewFindings(source: string): JsonPayload | null {
  const contract = STRUCTURED_REVIEW_FINDINGS_DISPLAY_CONTRACT;
  const open = source.indexOf(contract.openMarker);
  if (open < 0) return null;
  let close = source.lastIndexOf(contract.closeMarker);
  while (close > open) {
    const evidenceSource = source.slice(open + contract.openMarker.length, close).trim();
    const parsedEvidence = parseJsonPayload(evidenceSource);
    if (parsedEvidence) return readableEvidencePayload(parsedEvidence);
    close = source.lastIndexOf(contract.closeMarker, close - 1);
  }
  return null;
}

function attachAddressFindings(
  source: string,
  presentation: UserPromptPresentation,
): UserPromptPresentation {
  if (
    presentation.evidencePayload ||
    !isAddressFindingsInstructionDisplay(presentation.displayText)
  ) {
    return presentation;
  }
  const evidencePayload = extractStructuredReviewFindings(source);
  return evidencePayload ? { ...presentation, evidencePayload } : presentation;
}

/** Build the visible prompt and any structured evidence rendered above it. */
export function userPromptPresentation(
  source: string,
  promptPresentation?: UserPromptPresentationKind,
  options: UserPromptPresentationOptions = {},
): UserPromptPresentation {
  const { source: displaySource, omitted: showDelegationNotice } = promptDisplaySource(
    source,
    promptPresentation,
    options,
  );
  // Each text is folded once, where the user's own words enter the display: a
  // folded name may itself look like a reference and must stay as it is.
  const fold = (text: string) =>
    foldMentionReferences(text, { markdown: options.mentionText !== "plain" });
  const finish = (presentation: UserPromptPresentation): UserPromptPresentation => {
    const withFindings = attachAddressFindings(displaySource, presentation);
    return showDelegationNotice ? withCoordinatorDelegationNotice(withFindings) : withFindings;
  };
  const customAddressFindings = customAddressFindingsPresentation(displaySource, fold);
  if (customAddressFindings !== null) return finish(customAddressFindings);
  const generatedReviewInstruction = generatedReviewInstructionPresentation(displaySource);
  if (generatedReviewInstruction !== null) return finish(generatedReviewInstruction);
  const reviewPackagePreparation = reviewPackagePreparationPresentation(displaySource);
  if (reviewPackagePreparation !== null) return finish(reviewPackagePreparation);
  // Backend producers wrap their provider-only guidance in a
  // system-instructions frame. Once it is removed, whatever remains is exactly
  // what the user wrote, so it is shown without any structural reconstruction.
  const strippedSystemInstructions = stripSystemInstructions(displaySource);
  const strippedPreparation = reviewPackagePreparationPresentation(strippedSystemInstructions);
  if (strippedPreparation !== null) return finish(strippedPreparation);
  const evidenceSource =
    strippedSystemInstructions === displaySource ? displaySource : strippedSystemInstructions;
  // Try the evidence contracts against the stripped prompt too: a producer that
  // frames only part of a consolidation prompt must still have its unframed
  // evidence hidden, not rendered as raw JSON by the bounded fallback.
  for (const contract of REVIEW_EVIDENCE_FRAME_DISPLAY_CONTRACTS) {
    const presentation = presentationForContract(evidenceSource, contract);
    if (presentation !== null)
      return finish({ ...presentation, displayText: fold(presentation.displayText) });
  }
  return finish(boundedPromptDisplay(evidenceSource, fold));
}

/** Hide the reviewer-report JSON that already has a structured presentation. */
export function userPromptDisplayText(
  source: string,
  promptPresentation?: UserPromptPresentationKind,
  options: UserPromptPresentationOptions = {},
): string {
  return userPromptPresentation(source, promptPresentation, options).displayText;
}

/** A quoted excerpt, or the comment on it, as Markdown with its mentions folded. */
export function transcriptReferenceDisplayText(source: string): string {
  return foldMentionReferences(source, { markdown: true });
}

/**
 * What copying a user message gives: the source exactly as sent, except that
 * each mention reference is folded to the mention the user typed. Edit and
 * resend keep the full reference so the agent can still resolve it.
 */
export function userPromptCopyText(source: string): string {
  return foldMentionReferences(source);
}
