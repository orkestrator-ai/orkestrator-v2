import {
  forwardRef,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  Clock,
  CornerDownRight,
  ImageIcon,
  LockOpen,
  Paperclip,
  Pencil,
  Quote,
  Trash2,
  Zap,
} from "lucide-react";
import {
  queuedPromptDisplay,
  queuedPromptPreview,
  queuedPromptQuoteDescription,
  type QueuedPromptAttachment,
  type QueuedPromptQuote,
} from "@/lib/chat/queued-prompt-text";
import type { QueuedPromptEditState } from "@/lib/prompt-queue-edit";
import { cn } from "@/lib/utils";

export interface NativeComposeQueuedPrompt {
  id: string;
  /**
   * The queued text as it is sent. What Orkestrator added to it for the agent
   * is hidden here, as the transcript hides it; the files and quotes it names
   * are shown beside the user's words (`queuedPromptDisplay`).
   */
  text: string;
  /** A web annotation request, whose text is a brief the user did not write. */
  webAnnotation?: boolean;
  /** Files sent with this prompt. Defaults to those its path-reference block names. */
  attachments?: readonly QueuedPromptAttachment[];
  /**
   * Why this prompt waits for the turn to end instead of offering Steer: the
   * provider cannot steer, or steering it was refused. Shown under the text.
   */
  note?: string;
  /**
   * Steer this prompt into the running turn, draining it from the queue.
   * Absent when there is no live turn to steer or this prompt cannot be steered.
   */
  onSteer?: () => void | Promise<void>;
  /**
   * Stop the running step and send this prompt next. Absent when the agent
   * cannot, or when this prompt cannot be steered.
   */
  onInterrupt?: () => void | Promise<void>;
  /**
   * Edit this prompt: in place where the surface supports it, otherwise by
   * loading it back into the composer. Absent when it cannot be edited here.
   */
  onEdit?: () => void | Promise<void>;
  /**
   * Whether an in-place edit holds this prompt back from delivery
   * (`@/lib/prompt-queue-edit`). Absent when none does.
   */
  editState?: QueuedPromptEditState;
  /** Release an unfinished edit unchanged so the prompt can be sent. */
  onRelease?: () => void | Promise<void>;
  /** Remove this prompt from the queue. Absent when it needs the dialog to confirm. */
  onRemove?: () => void | Promise<void>;
}

/** A message the agent has accepted and will read after its current step. */
export interface NativeComposeWaitingMessage {
  id: string;
  text: string;
  note: string;
  /** Why the last attempt to interrupt for it did not work. */
  problem?: string;
  /** Stop the running step so this is read next. Absent when the agent cannot. */
  onInterrupt?: () => void | Promise<void>;
}

export const INTERRUPT_AND_SEND_LABEL = "Interrupt and send";
export const INTERRUPT_AND_SEND_TITLE = "Stop the current step and send this next";

export interface NativeComposeQueueState {
  length: number;
  error?: { message: string } | null;
  /** Opens the full queue manager (edit, reorder, remove). Absent when a surface has none. */
  onOpen?: () => void;
  /** Queued prompts in run order: the first one is sent next. */
  items: readonly NativeComposeQueuedPrompt[];
  /** The in-place editor for the prompt this client is editing, shown above the list. */
  editor?: ReactNode;
  /** Sent into the running turn and not read yet, oldest first. Not in the queue. */
  waiting?: readonly NativeComposeWaitingMessage[];
}

export interface QueuedPromptStackHandle {
  /** Focus the first action nearest the input. False when no row has actions. */
  enter: () => boolean;
}

type QueuedPromptAction = "steer" | "interrupt" | "edit" | "release" | "remove";

const ACTION_KEYS = {
  steer: "onSteer",
  interrupt: "onInterrupt",
  edit: "onEdit",
  release: "onRelease",
  remove: "onRemove",
} as const satisfies Record<QueuedPromptAction, keyof NativeComposeQueuedPrompt>;

const EDIT_STATE_LABELS: Record<QueuedPromptEditState, string> = {
  local: "Editing",
  elsewhere: "Editing elsewhere",
  review: "Edit unfinished",
};

const EDIT_TITLES: Record<QueuedPromptEditState | "none", string> = {
  none: "Edit queued prompt",
  local: "Edit queued prompt",
  elsewhere: "Take over editing from the other device",
  review: "Review the unfinished edit",
};

function hasActions(item: NativeComposeQueuedPrompt): boolean {
  return Boolean(
    item.onSteer || item.onInterrupt || item.onEdit || item.onRelease || item.onRemove,
  );
}

/** A keyboard-started action whose prompt may leave the queue, taking focus with it. */
interface PendingFocus {
  id: string;
  action: QueuedPromptAction;
  /** Prompt ids in run order when the action started. */
  order: string[];
  settled: boolean;
}

interface OwnedFocus {
  id: string;
  element: HTMLElement;
  order: string[];
}

const LABEL_PREVIEW_CHARS = 80;

function labelPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > LABEL_PREVIEW_CHARS ? `${flat.slice(0, LABEL_PREVIEW_CHARS)}…` : flat;
}

/** One chip for the row's files: the name for one, a count for several. */
function QueuedPromptAttachments({
  attachments,
}: {
  attachments: readonly QueuedPromptAttachment[];
}) {
  if (attachments.length === 0) return null;
  const names = attachments.map((attachment) => attachment.name).join(", ");
  const Icon = attachments.every((attachment) => attachment.type === "image")
    ? ImageIcon
    : Paperclip;
  return (
    <span
      data-testid="compose-queue-item-attachments"
      className="inline-flex max-w-[45%] shrink-0 items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-px text-[11px] text-muted-foreground"
      title={names}
      aria-label={`${attachments.length} attachment${attachments.length === 1 ? "" : "s"}: ${names}`}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate">
        {attachments.length === 1 ? attachments[0]!.name : `${attachments.length} files`}
      </span>
    </span>
  );
}

/** The number of quotes a prompt carries, so none is hidden silently. */
export function QueuedPromptQuotes({ quotes }: { quotes: readonly QueuedPromptQuote[] }) {
  if (quotes.length === 0) return null;
  const count = `${quotes.length} quote${quotes.length === 1 ? "" : "s"}`;
  const descriptions = quotes.map(queuedPromptQuoteDescription);
  return (
    <span
      data-testid="queued-prompt-quotes"
      role="img"
      className="inline-flex shrink-0 items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-px text-[11px] text-muted-foreground"
      title={descriptions.join("\n\n")}
      aria-label={`${count}: ${descriptions.join("; ")}`}
    >
      <Quote className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{count}</span>
    </span>
  );
}

/**
 * A phone row has little room beside its actions, so the signs of a quoting
 * prompt move under its words instead of squeezing them away.
 */
function rowTextClass(quotes: boolean): string {
  return cn("flex min-w-0 items-center gap-1.5", quotes && "max-sm:flex-wrap max-sm:gap-y-0.5");
}

function focusIsLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body;
}

interface QueuedPromptStackProps {
  queue: NativeComposeQueueState;
  /** Return focus to the prompt input, at the saved caret or at the end of its text. */
  onExit: (caret: "restore" | "end") => void;
}

/**
 * Every queued prompt as a strip on top of the composer, the next to run
 * nearest the input. Each strip can steer its own prompt into the running
 * turn, edit it (in place, in the editor shown above the list, where the
 * surface supports that; otherwise by loading it back into the composer), or
 * drop it.
 *
 * Actionable rows form a roving tab stop. The composer hands focus in with
 * ArrowUp from its first line; ArrowUp and ArrowDown move between strips,
 * ArrowDown from the lowest strip or Escape goes back to the input.
 */
export const QueuedPromptStack = forwardRef<QueuedPromptStackHandle, QueuedPromptStackProps>(
  function QueuedPromptStack({ queue, onExit }, ref) {
    const [pending, setPending] = useState(false);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [interruptingId, setInterruptingId] = useState<string | null>(null);
    const waitingListRef = useRef<HTMLUListElement>(null);
    /** The waiting message whose button holds focus. It can be read, and leave, at any time. */
    const waitingFocusRef = useRef<string | null>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const rows = useRef(new Map<string, HTMLLIElement>());
    const ownedFocusRef = useRef<OwnedFocus | null>(null);
    const pendingFocusRef = useRef<PendingFocus | null>(null);
    const itemsRef = useRef(queue.items);
    const onExitRef = useRef(onExit);
    const hintId = useId();
    const { items, length } = queue;
    // Run order; index 0 sits nearest the input.
    const actionable = items.filter(hasActions).map((item) => item.id);
    const tabStopId =
      activeId !== null && actionable.includes(activeId) ? activeId : (actionable[0] ?? null);

    const focusRow = (id: string | undefined): boolean => {
      const button = id === undefined ? undefined : rows.current.get(id)?.querySelector("button");
      if (!button) return false;
      button.focus({ preventScroll: true });
      button.scrollIntoView?.({ block: "nearest" });
      return true;
    };

    useImperativeHandle(ref, () => ({
      enter: () => {
        pendingFocusRef.current = null;
        return focusRow(actionable[0]);
      },
    }));

    // Once a keyboard-started steer or removal takes its strip away, focus
    // would fall to the page. Move it to the strip that runs after it (which
    // takes its place), else the nearest one left, else the input.
    const settleFocus = () => {
      const after = pendingFocusRef.current;
      if (!after) return;
      const current = itemsRef.current;
      if (current.some((item) => item.id === after.id)) {
        // Still queued once settled: the action failed or the item came back.
        if (after.settled && focusIsLost()) focusRow(after.id);
        return;
      }
      // A composer edit loads the replacement draft after removing the queue
      // item; an in-place edit keeps the item and focuses its editor.
      if (after.action === "edit" && !after.settled) return;
      pendingFocusRef.current = null;
      if (!focusIsLost()) return;
      if (after.action === "edit") {
        onExitRef.current("end");
        return;
      }
      focusSurvivor(after, current);
    };

    const focusSurvivor = (
      after: { id: string; order: string[] },
      current: readonly NativeComposeQueuedPrompt[],
    ) => {
      // If only the focused action disappeared, prefer another action on its row.
      if (focusRow(after.id)) return;
      const live = new Set(current.filter(hasActions).map((item) => item.id));
      const index = after.order.indexOf(after.id);
      const later = after.order.slice(index + 1).find((id) => live.has(id));
      const earlier = after.order
        .slice(0, index)
        .reverse()
        .find((id) => live.has(id));
      if (!focusRow(later ?? earlier ?? live.values().next().value)) onExitRef.current("restore");
    };

    useLayoutEffect(() => {
      itemsRef.current = items;
      onExitRef.current = onExit;
    });
    const onQueueChange = useEffectEvent(() => {
      const after = pendingFocusRef.current;
      settleFocus();
      const owned = ownedFocusRef.current;
      if (!pendingFocusRef.current && owned && !owned.element.isConnected) {
        ownedFocusRef.current = null;
        if (focusIsLost()) focusSurvivor(owned, itemsRef.current);
      }
      // A settled action whose prompt is still here after the queue changed
      // did not take it away; stop tracking it.
      if (after?.settled && pendingFocusRef.current === after) pendingFocusRef.current = null;
    });
    // Which prompts and actions are available, not the array identity, which a
    // provider tab rebuilds on every render.
    const queueSignature = JSON.stringify(
      items.map((item) => [
        item.id,
        !!item.onSteer,
        !!item.onInterrupt,
        !!item.onEdit,
        !!item.onRelease,
        !!item.onRemove,
      ]),
    );
    useEffect(() => {
      onQueueChange();
    }, [queueSignature]);

    useEffect(() => {
      const releaseFocus = (event: FocusEvent) => {
        if (event.target instanceof Node && !listRef.current?.contains(event.target)) {
          ownedFocusRef.current = null;
          pendingFocusRef.current = null;
        }
        if (event.target instanceof Node && !waitingListRef.current?.contains(event.target)) {
          waitingFocusRef.current = null;
        }
      };
      document.addEventListener("focusin", releaseFocus);
      return () => document.removeEventListener("focusin", releaseFocus);
    }, []);

    const run = async (item: NativeComposeQueuedPrompt, action: QueuedPromptAction) => {
      const callback = item[ACTION_KEYS[action]];
      if (!callback || pending) return;
      const active = document.activeElement;
      const fromStack = Boolean(active && listRef.current?.contains(active));
      const tracked: PendingFocus | null = fromStack
        ? { id: item.id, action, order: items.map((candidate) => candidate.id), settled: false }
        : null;
      pendingFocusRef.current = tracked;
      setPending(true);
      try {
        await callback();
      } finally {
        setPending(false);
        if (tracked && pendingFocusRef.current === tracked) {
          tracked.settled = true;
          settleFocus();
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "Escape") {
        // Handled here so the tab's Escape-to-stop does not also fire.
        event.preventDefault();
        pendingFocusRef.current = null;
        onExit("restore");
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const row = (event.target as HTMLElement).closest<HTMLElement>("[data-queued-prompt-id]");
      const index = actionable.indexOf(row?.dataset.queuedPromptId ?? "");
      if (index === -1) return;
      event.preventDefault();
      pendingFocusRef.current = null;
      if (event.key === "ArrowUp") {
        focusRow(actionable[index + 1]);
      } else if (!focusRow(actionable[index - 1])) {
        onExit("restore");
      }
    };

    const waiting = queue.waiting ?? [];
    const interruptFor = async (message: NativeComposeWaitingMessage) => {
      if (!message.onInterrupt || pending) return;
      setPending(true);
      setInterruptingId(message.id);
      try {
        await message.onInterrupt();
      } finally {
        setInterruptingId(null);
        setPending(false);
      }
    };
    const onWaitingChange = useEffectEvent(() => {
      if (waitingFocusRef.current === null || !focusIsLost()) return;
      waitingFocusRef.current = null;
      const next = waitingListRef.current?.querySelector("button");
      if (next) next.focus();
      else onExit("restore");
    });
    const waitingSignature = JSON.stringify(
      waiting.map((message) => [message.id, !!message.onInterrupt]),
    );
    useEffect(() => {
      onWaitingChange();
    }, [waitingSignature]);
    if (length === 0 && !queue.editor && waiting.length === 0) return null;
    const actionClass =
      "shrink-0 rounded text-muted-foreground outline-none transition-colors focus-hairline focus-hairline-outset aria-disabled:cursor-wait aria-disabled:opacity-50";
    return (
      <div
        data-testid="compose-queue-strip"
        className="mx-auto w-[95%] rounded-t-lg border border-b-0 border-border/70 bg-input-surface text-xs"
      >
        {length > 0 ? (
          <div className="flex items-center gap-2 border-b border-border/40 px-3 py-0.5 text-[11px] text-muted-foreground">
            {queue.error ? (
              <AlertCircle className="h-3 w-3 shrink-0 text-failure" aria-hidden="true" />
            ) : null}
            {/* The button below announces the count when there is one. */}
            <span className="min-w-0 flex-1 truncate" aria-hidden={queue.onOpen ? true : undefined}>
              {queue.error ? `Blocked: ${queue.error.message}` : `${length} queued`}
            </span>
            {queue.onOpen ? (
              <button
                type="button"
                onClick={queue.onOpen}
                className="shrink-0 rounded outline-none transition-colors hover:text-foreground focus-hairline focus-hairline-outset"
                aria-label={
                  queue.error
                    ? `${length} queued prompts blocked: ${queue.error.message}`
                    : `View queued prompts (${length})`
                }
                title={
                  queue.error
                    ? `Queued prompt was not sent: ${queue.error.message}`
                    : "View queued prompts"
                }
              >
                View all
              </button>
            ) : null}
          </div>
        ) : null}
        {queue.editor}
        <span id={hintId} className="sr-only">
          Up and Down arrows move between queued prompts. Escape returns to the prompt input.
        </span>
        {/* Reversed so the next prompt sits nearest the input and the list
            opens scrolled to it; DOM and reading order stay in run order. */}
        <ul
          ref={listRef}
          aria-label="Queued prompts"
          onKeyDown={handleKeyDown}
          onFocusCapture={(event) => {
            const element = event.target as HTMLElement;
            const id =
              element.closest<HTMLElement>("[data-queued-prompt-id]")?.dataset.queuedPromptId;
            if (!id) return;
            setActiveId(id);
            ownedFocusRef.current = { id, element, order: items.map((item) => item.id) };
          }}
          className="flex max-h-28 flex-col-reverse overflow-y-auto pb-0.5"
        >
          {items.map((item, index) => {
            const position = `${index + 1} of ${length}`;
            const tabIndex = item.id === tabStopId ? 0 : -1;
            const display = queuedPromptDisplay(item.text, item.attachments, {
              webAnnotation: item.webAnnotation,
            });
            const preview = queuedPromptPreview(display);
            const text = (
              <span className={rowTextClass(display.quotes.length > 0)}>
                {item.editState ? (
                  <span
                    data-testid="compose-queue-item-edit-state"
                    data-edit-state={item.editState}
                    className={cn(
                      "shrink-0 rounded px-1 py-px text-[10px] font-medium",
                      item.editState === "review"
                        ? "bg-failure/15 text-failure"
                        : "bg-primary-fill/15 text-foreground",
                    )}
                  >
                    {EDIT_STATE_LABELS[item.editState]}
                  </span>
                ) : null}
                {display.text ? (
                  <span className="min-w-0 truncate text-muted-foreground" title={display.text}>
                    {display.text}
                  </span>
                ) : null}
                <QueuedPromptQuotes quotes={display.quotes} />
                <QueuedPromptAttachments attachments={display.attachments} />
              </span>
            );
            return (
              <li
                key={item.id}
                ref={(row) => {
                  if (row) rows.current.set(item.id, row);
                  else rows.current.delete(item.id);
                }}
                data-testid="compose-queue-item"
                data-queued-prompt-id={item.id}
                className="flex min-w-0 items-center gap-3 px-3 py-1 focus-within:bg-muted/40"
              >
                {item.note ? (
                  <span className="flex min-w-0 flex-1 flex-col">
                    {text}
                    <span
                      data-testid="compose-queue-item-note"
                      className="truncate text-[11px] text-muted-foreground/80"
                      title={item.note}
                    >
                      {item.note}
                    </span>
                  </span>
                ) : (
                  <span className="min-w-0 flex-1">{text}</span>
                )}
                {item.onSteer ? (
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    // A mouse steer keeps focus in the prompt input, as the send button does.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void run(item, "steer")}
                    // Not `disabled`: that would drop keyboard focus mid-steer.
                    aria-disabled={pending || undefined}
                    aria-busy={pending}
                    aria-label={`Steer queued prompt ${position}: ${labelPreview(preview)}`}
                    aria-describedby={hintId}
                    title="Send this prompt into the running turn"
                    className={cn(
                      actionClass,
                      "flex items-center gap-1 px-0.5 hover:text-foreground",
                    )}
                  >
                    <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                    Steer
                  </button>
                ) : null}
                {item.onInterrupt ? (
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void run(item, "interrupt")}
                    aria-disabled={pending || undefined}
                    aria-busy={pending}
                    aria-label={`${INTERRUPT_AND_SEND_LABEL} queued prompt ${position}: ${labelPreview(preview)}`}
                    title={INTERRUPT_AND_SEND_TITLE}
                    className={cn(
                      actionClass,
                      "flex items-center gap-1 px-0.5 hover:text-foreground",
                    )}
                  >
                    <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">{INTERRUPT_AND_SEND_LABEL}</span>
                  </button>
                ) : null}
                {item.onEdit ? (
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void run(item, "edit")}
                    aria-disabled={pending || undefined}
                    aria-busy={pending}
                    aria-label={`${EDIT_TITLES[item.editState ?? "none"]} ${position}`}
                    title={EDIT_TITLES[item.editState ?? "none"]}
                    className={cn(actionClass, "hover:text-foreground")}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {item.onRelease ? (
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void run(item, "release")}
                    aria-disabled={pending || undefined}
                    aria-busy={pending}
                    aria-label={`Release queued prompt ${position} unchanged`}
                    title="Release the unfinished edit and send this prompt as it is"
                    className={cn(actionClass, "hover:text-foreground")}
                  >
                    <LockOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {item.onRemove ? (
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void run(item, "remove")}
                    aria-disabled={pending || undefined}
                    aria-busy={pending}
                    aria-label={`Remove queued prompt ${position}`}
                    title="Remove queued prompt"
                    className={cn(actionClass, "hover:text-failure")}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
        {waiting.length > 0 ? (
          <ul
            ref={waitingListRef}
            aria-label="Messages waiting to be read"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              // Handled here so the tab's Escape-to-stop does not also fire.
              event.preventDefault();
              waitingFocusRef.current = null;
              onExit("restore");
            }}
            className={cn(
              "max-h-28 overflow-y-auto pb-0.5",
              (length > 0 || queue.editor) && "border-t border-border/40",
            )}
          >
            {waiting.map((message, index) => {
              const display = queuedPromptDisplay(message.text);
              const preview = queuedPromptPreview(display);
              return (
                <li
                  key={message.id}
                  data-testid="compose-waiting-message"
                  className="flex min-w-0 items-center gap-2 px-3 py-1"
                >
                  <Clock
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={rowTextClass(display.quotes.length > 0)}>
                      {display.text ? (
                        <span
                          className="min-w-0 truncate text-muted-foreground"
                          title={display.text}
                        >
                          {display.text}
                        </span>
                      ) : null}
                      <QueuedPromptQuotes quotes={display.quotes} />
                      <QueuedPromptAttachments attachments={display.attachments} />
                    </span>
                    <span role="status" className="flex min-w-0 flex-col text-[11px]">
                      <span className="truncate text-muted-foreground/80">
                        {interruptingId === message.id
                          ? "Interrupting the current step…"
                          : message.note}
                      </span>
                      {message.problem && interruptingId !== message.id ? (
                        // Not truncated: it is the only place that says why.
                        <span
                          data-testid="compose-waiting-message-problem"
                          className="text-failure"
                        >
                          {message.problem}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {message.onInterrupt ? (
                    <button
                      type="button"
                      // A mouse press keeps focus in the prompt input.
                      onMouseDown={(event) => event.preventDefault()}
                      onFocus={() => (waitingFocusRef.current = message.id)}
                      onClick={() => void interruptFor(message)}
                      // Not `disabled`: that would drop keyboard focus.
                      aria-disabled={pending || undefined}
                      aria-busy={interruptingId === message.id}
                      aria-label={`${INTERRUPT_AND_SEND_LABEL} waiting message ${index + 1} of ${waiting.length}: ${labelPreview(preview)}`}
                      title={INTERRUPT_AND_SEND_TITLE}
                      className={cn(
                        actionClass,
                        "flex items-center justify-center gap-1 px-0.5 hover:text-foreground",
                        // The icon alone on a phone, with room for a finger.
                        "max-sm:-my-1 max-sm:size-10 pointer-coarse:min-h-10",
                      )}
                    >
                      <Zap className="h-3.5 w-3.5 max-sm:h-4 max-sm:w-4" aria-hidden="true" />
                      <span className="hidden sm:inline">{INTERRUPT_AND_SEND_LABEL}</span>
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    );
  },
);
