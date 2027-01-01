import { useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ArrowUp, FileText, Loader2, MessageSquareText, Square, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  COMPOSE_MAX_INPUT_HEIGHT,
  COMPOSE_MIN_INPUT_HEIGHT,
} from "@/components/chat/compose-metrics";
import {
  MentionableInput,
  type MentionableInputComboboxAria,
  type MentionableInputRef,
} from "@/components/chat/MentionableInput";
import {
  INTERRUPT_AND_SEND_LABEL,
  INTERRUPT_AND_SEND_TITLE,
  QueuedPromptStack,
  type NativeComposeQueuedPrompt,
  type NativeComposeQueueState,
  type QueuedPromptStackHandle,
} from "@/components/chat/QueuedPromptStack";
import { SendButtonMenu } from "@/components/chat/SendButtonMenu";
import { MediaGalleryDialog } from "@/components/chat/rich/MediaGallery";
import type { GalleryItem } from "@/lib/chat/rich-markdown/media-gallery-registry";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { cn } from "@/lib/utils";
import type { FileMention } from "@/types";
import {
  transcriptAnnotationSourceLabel,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";

export const MOBILE_CHAT_PLACEHOLDER = "@ to mention, ! to run a command";
/** The mobile hint before an agent is assigned: a first message refuses `!` commands. */
export const MOBILE_FIRST_MESSAGE_PLACEHOLDER = "@ to mention a file";

export const COMPOSE_FRAME_CLASS_NAME =
  "rounded-xl border border-border/70 bg-compose-surface p-3 shadow-xl shadow-black/20 transition-colors duration-150 has-[.native-compose-input:focus]:border-zinc-700 has-[textarea:focus]:border-zinc-700";

export const COMPOSE_COLUMN_CLASS_NAME =
  "mx-auto w-[calc(100%_-_0.75rem)] shrink-0 sm:w-[min(calc(100%_-_2rem),56rem)]";

export interface NativeComposeAttachment {
  id: string;
  type: "file" | "image";
  name: string;
  path: string;
  previewUrl?: string;
}

export type { NativeComposeQueuedPrompt, NativeComposeQueueState };

export interface NativeComposeBarProps {
  testId?: string;
  layout?: "bottom" | "centered";
  attachments: readonly NativeComposeAttachment[];
  onRemoveAttachment: (id: string) => void;
  annotations?: readonly TranscriptAnnotation[];
  onClearAnnotations?: () => void;
  /** Open the web annotation thread a migrated legacy browser note now lives in. */
  onOpenMigratedAnnotation?: (annotationId: string) => void;
  inputRef: RefObject<MentionableInputRef | null>;
  inputContainerRef: RefObject<HTMLDivElement | null>;
  text: string;
  mentions: FileMention[];
  onTextAndMentionsChange: (text: string, mentions: FileMention[]) => void;
  onCursorPositionChange: (position: number, text: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Completion-popup semantics while a menu such as `/` owns the input. */
  inputComboboxAria?: MentionableInputComboboxAria;
  /**
   * A menu (`/` commands, `@` files) owns the arrow keys, so ArrowUp must not
   * leave the input for the queued prompts.
   */
  keyboardMenuOpen?: boolean;
  placeholder: string;
  /** Keep a status or task-specific instruction in place of the mobile chat hint. */
  preservePlaceholder?: boolean;
  /** The short hint shown at mobile width; only name what this composer accepts. */
  mobilePlaceholder?: string;
  disabled?: boolean;
  isSending?: boolean;
  isLoading?: boolean;
  menus?: ReactNode;
  primaryControls: ReactNode;
  queue?: NativeComposeQueueState;
  onStop?: () => void | Promise<void>;
  /**
   * A stop has been asked for and the turn is still running. The Stop button
   * reads "Stopping…" until the backend reports the turn over; it stays
   * pressable so a stop that did not take can be sent again.
   */
  isStopping?: boolean;
  showAddressAll?: boolean;
  onAddressAll?: () => void | Promise<void>;
  showSendButton?: boolean;
  sendDisabled?: boolean;
  sendTitle?: string;
  onSend: () => void | Promise<void>;
  /**
   * Stop the running step and send this next, beside a Send that would
   * otherwise wait for the step. Absent when the draft or the turn cannot.
   */
  onInterruptAndSend?: () => void | Promise<void>;
  /**
   * Send, then open the next tab that needs the user. With it the send button
   * has a menu of every way to send; without it, none.
   */
  onSendAndGoToNext?: () => void | Promise<void>;
  footer?: ReactNode;
}

/**
 * The only visual composer used by native agents.
 *
 * Provider runtimes supply neutral state and intents. This component does not
 * know how Claude, Codex, or OpenCode encode a prompt or model selection.
 */
export function NativeComposeBar({
  testId,
  layout = "bottom",
  attachments,
  onRemoveAttachment,
  annotations: allAnnotations = [],
  onClearAnnotations,
  onOpenMigratedAnnotation,
  inputRef,
  inputContainerRef,
  text,
  mentions,
  onTextAndMentionsChange,
  onCursorPositionChange,
  onKeyDown,
  inputComboboxAria,
  keyboardMenuOpen = false,
  placeholder,
  preservePlaceholder = false,
  mobilePlaceholder = MOBILE_CHAT_PLACEHOLDER,
  disabled = false,
  isSending = false,
  isLoading = false,
  menus,
  primaryControls,
  queue,
  onStop,
  isStopping = false,
  showAddressAll = false,
  onAddressAll,
  showSendButton = true,
  sendDisabled = false,
  sendTitle,
  onSend,
  onInterruptAndSend,
  onSendAndGoToNext,
  footer,
}: NativeComposeBarProps) {
  const isMobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  // Migrated legacy browser notes are links to their thread, never prompt content.
  const annotations = allAnnotations.filter((annotation) => !annotation.migratedTo);
  const migrated = allAnnotations.filter((annotation) => annotation.migratedTo);
  const onlyDesignAnnotations =
    annotations.length > 0 && annotations.every((annotation) => annotation.source === "design");
  const annotationPillLabel = onlyDesignAnnotations
    ? annotations.length === 1
      ? "Design context"
      : `${annotations.length} design contexts`
    : `${annotations.length} annotation${annotations.length === 1 ? "" : "s"}`;
  const [gallery, setGallery] = useState<{
    items: GalleryItem[];
    index: number;
    initialSource: string;
  } | null>(null);
  const openImagePreview = (attachmentId: string) => {
    const images = attachments.filter(
      (attachment) => attachment.type === "image" && attachment.previewUrl,
    );
    const index = images.findIndex((image) => image.id === attachmentId);
    const initialSource = images[index]?.previewUrl;
    if (!initialSource) return;
    setGallery({
      items: images.map((image) => ({
        title: image.name,
        element: () => null,
        load: () => Promise.resolve(image.previewUrl ?? null),
      })),
      index,
      initialSource,
    });
  };
  const queueStackRef = useRef<QueuedPromptStackHandle>(null);
  // Where the caret was when ArrowUp moved focus to the queued prompts.
  const queueReturnCaretRef = useRef<number | null>(null);
  const returnFromQueue = (caret: "restore" | "end") => {
    const offset = caret === "restore" ? queueReturnCaretRef.current : null;
    queueReturnCaretRef.current = null;
    inputRef.current?.focusAtOffset(offset ?? Number.MAX_SAFE_INTEGER);
  };
  const handleInputKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const input = inputRef.current;
    if (
      event.key === "ArrowUp" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.nativeEvent.isComposing &&
      !keyboardMenuOpen &&
      !inputComboboxAria?.expanded &&
      input?.isCaretOnFirstLine()
    ) {
      const caret = input.getCursorPosition();
      if (queueStackRef.current?.enter()) {
        event.preventDefault();
        queueReturnCaretRef.current = caret;
        return;
      }
    }
    onKeyDown(event);
  };
  const sendButton = (
    <Button
      type="button"
      size="icon"
      className={cn(
        "h-7 w-7 rounded-lg transition-colors",
        /*
          Queueing is still a send, so it keeps the send button's
          shape and colour and only steps back in weight — a
          different-coloured control here reads as a different action.
        */
        isLoading
          ? "bg-primary-fill/30 text-blue-100 hover:bg-primary-fill/45"
          : "bg-primary-fill text-primary-foreground hover:bg-primary-fill/85",
      )}
      disabled={sendDisabled}
      // Clicking Send must not pull focus out of the prompt input, so
      // the next prompt can be typed straight away.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void onSend()}
      title={sendTitle ?? (isLoading ? "Add to queue" : "Send message")}
      aria-label={sendTitle ?? (isLoading ? "Add to queue" : "Send message")}
    >
      <ArrowUp className="h-4 w-4" />
    </Button>
  );
  return (
    <>
      <div className={cn(COMPOSE_COLUMN_CLASS_NAME, layout === "bottom" ? "mb-4 mt-2" : "my-0")}>
        {queue ? (
          <QueuedPromptStack ref={queueStackRef} queue={queue} onExit={returnFromQueue} />
        ) : null}
        <div data-testid={testId} className={COMPOSE_FRAME_CLASS_NAME}>
          {attachments.length > 0 || annotations.length > 0 || migrated.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {migrated.map((annotation) => (
                <div
                  key={annotation.id}
                  data-testid="compose-migrated-annotation"
                  className="flex h-9 items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-3 text-xs text-muted-foreground"
                >
                  <MessageSquareText className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Browser note moved to a web annotation thread</span>
                  {onOpenMigratedAnnotation ? (
                    <button
                      type="button"
                      className="underline underline-offset-2 hover:text-foreground"
                      onClick={() => onOpenMigratedAnnotation(annotation.migratedTo!)}
                    >
                      Open note
                    </button>
                  ) : null}
                </div>
              ))}
              {annotations.length > 0 ? (
                <Tooltip delayDuration={250}>
                  <TooltipTrigger asChild>
                    <div
                      data-testid="compose-annotation-count"
                      className="flex h-9 items-center gap-1.5 rounded-full border border-blue-400/30 bg-blue-500/10 px-3 text-sm text-blue-100 shadow-[inset_0_0_0_1px_rgba(59,130,246,0.04)]"
                    >
                      <MessageSquareText className="h-4 w-4 text-blue-300" aria-hidden="true" />
                      <span>{annotationPillLabel}</span>
                      {onClearAnnotations ? (
                        <button
                          type="button"
                          onClick={onClearAnnotations}
                          disabled={disabled || isSending}
                          className="-mr-1 ml-0.5 rounded-full p-0.5 text-blue-200/70 transition-colors hover:bg-blue-400/15 hover:text-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
                          aria-label={
                            onlyDesignAnnotations
                              ? `Remove ${annotations.length === 1 ? "design context" : "all design contexts"}`
                              : "Remove all annotations"
                          }
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </div>
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="w-[min(28rem,calc(100vw-2rem))] max-w-none p-4 text-left text-sm text-pretty"
                  >
                    <ol className="space-y-3">
                      {annotations.map((annotation, index) => (
                        <li
                          key={annotation.id}
                          className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-2"
                        >
                          <span className="text-muted-foreground">{index + 1}.</span>
                          <div className="min-w-0 space-y-1.5">
                            <div>
                              <p className="text-xs font-medium text-muted-foreground">
                                {transcriptAnnotationSourceLabel(
                                  annotation.pageNote === undefined ? annotation.source : "browser",
                                )}
                              </p>
                              <p className="mt-0.5 max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-foreground">
                                {annotation.text}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs font-medium text-muted-foreground">
                                {annotation.pageNote === undefined
                                  ? "User comment"
                                  : "Note from the page"}
                              </p>
                              <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">
                                {annotation.pageNote === undefined
                                  ? annotation.comment.trim() || "No comment added"
                                  : annotation.pageNote.trim() || "No note"}
                              </p>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </TooltipContent>
                </Tooltip>
              ) : null}
              {attachments.map((attachment) =>
                attachment.type === "image" && attachment.previewUrl ? (
                  <div
                    key={attachment.id}
                    data-testid="compose-image-attachment"
                    className="relative h-12 w-12 shrink-0 overflow-hidden rounded-md border border-border bg-muted"
                  >
                    <button
                      type="button"
                      onClick={() => openImagePreview(attachment.id)}
                      className="block h-full w-full outline-none focus-hairline"
                      aria-label={`Preview ${attachment.name}`}
                      title={attachment.name}
                    >
                      <img
                        src={attachment.previewUrl}
                        alt={attachment.name}
                        className="h-full w-full object-cover"
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(attachment.id)}
                      disabled={disabled || isSending}
                      className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-background/90 text-foreground shadow-sm hover:bg-background disabled:cursor-not-allowed disabled:opacity-50"
                      aria-label={`Remove ${attachment.name}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <div
                    key={attachment.id}
                    className="group relative flex items-center gap-1.5 rounded border border-border bg-muted/50 px-2 py-1 text-xs"
                  >
                    <FileText className="h-4 w-4 text-muted-foreground" />
                    <span className="max-w-[120px] truncate">{attachment.name}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(attachment.id)}
                      disabled={disabled || isSending}
                      className="ml-1 rounded-full p-0.5 hover:bg-muted"
                      aria-label={`Remove ${attachment.name}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ),
              )}
            </div>
          ) : null}

          <div className="relative" data-mentionable-input ref={inputContainerRef}>
            {menus}
            <MentionableInput
              ref={inputRef}
              value={text}
              mentions={mentions}
              onChange={onTextAndMentionsChange}
              onCursorChange={onCursorPositionChange}
              onKeyDown={handleInputKeyDown}
              comboboxAria={inputComboboxAria}
              ariaLabel={placeholder}
              placeholder={isMobile && !preservePlaceholder ? mobilePlaceholder : placeholder}
              disabled={disabled || isSending}
              minHeight={COMPOSE_MIN_INPUT_HEIGHT}
              maxHeight={COMPOSE_MAX_INPUT_HEIGHT}
              className={cn((disabled || isSending) && "opacity-60")}
            />
          </div>

          <div
            data-native-compose-toolbar
            // A fixed height: controls that arrive with the session (model, approvals)
            // fill reserved space instead of growing the composer under the user.
            className="flex min-h-10 min-w-0 items-center gap-1 overflow-x-auto pt-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <div
              data-native-compose-controls="primary"
              className="flex min-w-0 flex-1 items-center gap-1"
            >
              {primaryControls}
            </div>

            <div
              data-native-compose-controls="secondary"
              className="flex shrink-0 items-center gap-1"
            >
              {isLoading ? (
                <button
                  type="button"
                  onClick={() => void onStop?.()}
                  // Not `disabled`: that locks input while a prompt is being
                  // submitted, and a prompt the provider has not accepted yet is
                  // one a user may need to stop. Escape stops it too.
                  disabled={!onStop}
                  data-stopping={isStopping ? "true" : undefined}
                  aria-busy={isStopping || undefined}
                  className={cn(
                    "flex h-7 items-center justify-center gap-1.5 rounded-lg bg-destructive text-white transition-colors hover:bg-destructive/85 disabled:cursor-not-allowed disabled:opacity-50",
                    isStopping ? "bg-destructive/70 px-2.5 text-xs font-medium" : "w-7",
                  )}
                  // The control keeps its name while stopping: it still stops
                  // the turn if pressed again, and the working indicator
                  // announces "Stopping…" as a status.
                  title="Stop current query"
                  aria-label="Stop current query"
                >
                  {isStopping ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      <span>Stopping…</span>
                    </>
                  ) : (
                    <Square className="h-3.5 w-3.5 fill-current" />
                  )}
                </button>
              ) : null}

              {showAddressAll && !isLoading ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void onAddressAll?.()}
                  disabled={disabled || isSending || !onAddressAll}
                  className="h-7 rounded-lg px-3 text-xs"
                  title="Send the review follow-up prompt"
                >
                  Address all
                </Button>
              ) : null}

              {onInterruptAndSend ? (
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  className="h-7 w-7 rounded-lg"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void onInterruptAndSend()}
                  title={INTERRUPT_AND_SEND_TITLE}
                  aria-label={INTERRUPT_AND_SEND_LABEL}
                >
                  <Zap className="h-4 w-4" aria-hidden="true" />
                </Button>
              ) : null}

              {!showSendButton ? null : onSendAndGoToNext ? (
                <SendButtonMenu
                  disabled={sendDisabled}
                  showShortcut={!isMobile}
                  onSend={onSend}
                  onSendAndGoToNext={onSendAndGoToNext}
                  onInterruptAndSend={onInterruptAndSend}
                >
                  {sendButton}
                </SendButtonMenu>
              ) : (
                sendButton
              )}
            </div>
          </div>
        </div>
      </div>
      {footer}
      {gallery ? (
        <MediaGalleryDialog
          open
          items={gallery.items}
          initialIndex={gallery.index}
          initialSource={gallery.initialSource}
          onOpenChange={(open) => {
            if (!open) setGallery(null);
          }}
        />
      ) : null}
    </>
  );
}
