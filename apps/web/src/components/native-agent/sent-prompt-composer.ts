import { nativeComposerContent, type NativeComposeDraft } from "@/stores/nativeComposeStore";

export type ComposerContent = Pick<
  NativeComposeDraft,
  "text" | "mentions" | "attachments" | "annotations"
>;

const EMPTY_COMPOSER_CONTENT: ComposerContent = {
  text: "",
  mentions: [],
  attachments: [],
  annotations: [],
};

/**
 * What the composer shows of `draft`.
 *
 * A prompt the transcript already shows as sent is not unsent text, so the
 * composer looks empty. The draft itself stays in the store until the dispatch
 * settles: a stopped send, a remount and a reload all find it whole.
 */
export function composerContent(
  draft: NativeComposeDraft,
  shownInTranscript: boolean,
): ComposerContent {
  return shownInTranscript ? EMPTY_COMPOSER_CONTENT : draft;
}

/**
 * What the tab controller reads of its draft (UI-performance item 2001, IN-1).
 *
 * The controller renders the whole tab, so it must not follow the text a
 * keystroke at a time: everything here keeps its identity while only the text
 * or mentions change. Handlers that need the text read it through `getState()`;
 * the composer component subscribes to the draft itself.
 */
export interface TabDraftView {
  heldSubmit: NativeComposeDraft["heldSubmit"];
  submissionPending: boolean;
  submissionError: string | undefined;
  requestId: string | undefined;
  pendingTranscriptConfirmation: NativeComposeDraft["pendingTranscriptConfirmation"];
  /** The sent draft's: launches draw them with their prompt. */
  attachments: NativeComposeDraft["attachments"];
  /** The ones the composer shows, which the transcript highlights. */
  annotations: NativeComposeDraft["annotations"];
  commandSelection: NativeComposeDraft["commandSelection"];
  composerHidden: boolean;
  /** A held send whose text the user has since changed. */
  heldSubmitStale: boolean;
}

export function tabDraftView(draft: NativeComposeDraft): TabDraftView {
  const visible = nativeComposerContent(draft);
  return {
    heldSubmit: draft.heldSubmit,
    submissionPending: draft.submissionPending === true,
    submissionError: draft.submissionError,
    requestId: draft.requestId,
    pendingTranscriptConfirmation: draft.pendingTranscriptConfirmation,
    attachments: draft.attachments,
    annotations: visible.annotations,
    commandSelection: draft.commandSelection,
    composerHidden: draft.composerHidden === true,
    heldSubmitStale: draft.heldSubmit ? visible.text !== draft.heldSubmit.draftText : false,
  };
}

/**
 * Whether the composer shows anything a send would carry. It changes as the
 * first character is typed, so read it only where it decides something.
 */
export function composerShowsContent(draft: NativeComposeDraft): boolean {
  const visible = nativeComposerContent(draft);
  return (
    visible.text.trim().length > 0 ||
    visible.attachments.length > 0 ||
    visible.annotations.length > 0
  );
}
