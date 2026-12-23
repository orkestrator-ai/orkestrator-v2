import {
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
  type KeyboardEvent,
  type ClipboardEvent,
  type FormEvent,
} from "react";
import { isFocusHeldElsewhere } from "@/lib/background-focus";
import { cn } from "@/lib/utils";
import type { FileMention } from "@/types";
import { createUuid } from "@/lib/uuid";
import {
  isEnvironmentMention,
  isMachineMention,
  isProjectMention,
  mentionLabel,
} from "@/lib/chat/environment-mentions";
import {
  fileMentionToken,
  findMentionTokenRange,
  mentionsAfterEdit,
  mentionOccurrences,
} from "@/lib/chat/mention-occurrences";

/**
 * Popup-completion semantics for an input that owns a listbox (the `/` menu).
 * Focus never leaves the input; the highlighted row is announced through
 * `aria-activedescendant`.
 */
export interface MentionableInputComboboxAria {
  expanded: boolean;
  /** Id of the listbox, present only while it is rendered. */
  controls?: string;
  activeDescendant?: string;
}

interface MentionableInputProps {
  value: string;
  mentions: FileMention[];
  onChange: (text: string, mentions: FileMention[]) => void;
  onCursorChange?: (position: number, text: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  minHeight?: number;
  maxHeight?: number;
  comboboxAria?: MentionableInputComboboxAria;
}

export interface MentionableInputRef {
  focus: () => void;
  /**
   * Focus and park the caret after the last character of the expected value.
   * Callers that replace the whole draft (slash-command completion) need this:
   * the caret is otherwise restored to the offset it held in the text the user
   * typed, landing mid-word in the completed command.
   */
  focusAtEnd: (expectedValue: string) => void;
  /** Focus and put the caret at a text offset, such as one saved before focus left. */
  focusAtOffset: (offset: number) => void;
  blur: () => void;
  getCursorPosition: () => number;
  /**
   * Whether ArrowUp would leave the input rather than move the caret: the
   * caret is in the first paragraph and, where layout is available, on its
   * first visual line.
   */
  isCaretOnFirstLine: () => boolean;
  insertMention: (mention: FileMention) => void;
  insertMentionAtCursor: (mention: FileMention) => void;
}

function isBlockElement(el: HTMLElement): boolean {
  const tag = el.tagName;
  return tag === "DIV" || tag === "P" || tag === "BLOCKQUOTE";
}

export function extractText(element: HTMLElement): string {
  return readEditorText(element);
}

function readEditorText(
  element: HTMLElement,
  onMention?: (node: HTMLElement, start: number) => void,
  offset = 0,
): string {
  let text = "";
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent || "";
    } else if (node instanceof HTMLElement) {
      if (node.dataset.mention === "true") {
        onMention?.(node, offset + text.length);
        text += node.textContent || "";
      } else if (node.tagName === "BR") {
        text += "\n";
      } else if (isBlockElement(node)) {
        // Block elements created by contenteditable (e.g. <div> on Enter)
        // need a newline separator unless we're at the start
        if (text.length > 0 && !text.endsWith("\n")) {
          text += "\n";
        }
        text += readEditorText(node, onMention, offset + text.length);
      } else {
        text += readEditorText(node, onMention, offset + text.length);
      }
    }
  }
  return text;
}

/**
 * Recognizes a possible browser deletion placeholder (`<br>` or
 * `<div><br></div>`). Authored breaks can have the same shape, so the input
 * event must also identify a deletion before this content can be discarded.
 */
export function isEditorVisuallyEmpty(element: HTMLElement): boolean {
  if ((element.textContent ?? "") !== "") return false;
  if (element.querySelector('[data-mention="true"]')) return false;
  if (element.childNodes.length === 0) return true;
  if (element.childNodes.length !== 1) return false;
  const child = element.firstChild;
  return (
    child instanceof HTMLElement &&
    (child.tagName === "BR" || (isBlockElement(child) && isEditorVisuallyEmpty(child)))
  );
}

/**
 * The text before `(container, offset)`, measured the way `extractText` reads
 * the editor, without copying anything. Mirrors cloning the range from the
 * editor's start to the caret and extracting the clone's text: a partly
 * covered node counts only the part before the caret, and a partly covered
 * block still gets the newline it would start with. One pass per level.
 */
interface CaretTextMeasure {
  length: number;
  last: string;
  reached: boolean;
}

function measureTextBefore(parent: Node, container: Node, offset: number): CaretTextMeasure {
  let length = 0;
  let last = "";
  const add = (count: number, lastCharacter: string) => {
    if (count === 0) return;
    length += count;
    last = lastCharacter;
  };
  const children = parent.childNodes;
  for (let index = 0; index < children.length; index += 1) {
    if (parent === container && index >= offset) return { length, last, reached: true };
    const node = children[index]!;
    const holdsCaret = node === container || node.contains(container);
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      const counted = holdsCaret ? text.slice(0, offset) : text;
      add(counted.length, counted.at(-1) ?? "");
      if (holdsCaret) return { length, last, reached: true };
      continue;
    }
    if (!(node instanceof HTMLElement)) {
      if (holdsCaret) return { length, last, reached: true };
      continue;
    }
    if (node.dataset.mention === "true") {
      const text = holdsCaret ? plainTextBefore(node, container, offset) : (node.textContent ?? "");
      add(text.length, text.at(-1) ?? "");
    } else if (node.tagName === "BR") {
      add(1, "\n");
    } else {
      if (isBlockElement(node) && length > 0 && last !== "\n") add(1, "\n");
      const inner = holdsCaret
        ? measureTextBefore(node, container, offset)
        : measureTextBefore(node, node, Number.POSITIVE_INFINITY);
      add(inner.length, inner.last);
    }
    if (holdsCaret) return { length, last, reached: true };
  }
  return { length, last, reached: parent === container };
}

/** A mention's own text before the caret: it is read as plain text. */
function plainTextBefore(element: Node, container: Node, offset: number): string {
  let text = "";
  const visit = (node: Node): boolean => {
    if (node === container && node.nodeType !== Node.TEXT_NODE) {
      const children = node.childNodes;
      for (let index = 0; index < Math.min(offset, children.length); index += 1) {
        text += children[index]!.textContent ?? "";
      }
      return true;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (node === container) {
        text += (node.textContent ?? "").slice(0, offset);
        return true;
      }
      text += node.textContent ?? "";
      return false;
    }
    for (const child of node.childNodes) {
      if (visit(child)) return true;
    }
    return false;
  };
  visit(element);
  return text;
}

/** Text offset of a DOM position inside `element`, as `extractText` counts it. */
export function textOffsetAt(element: HTMLElement, container: Node, offset: number): number {
  return measureTextBefore(element, container, offset).length;
}

function getCursorOffset(element: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return 0;
  }

  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer)) {
    return extractText(element).length;
  }
  return textOffsetAt(element, range.startContainer, range.startOffset);
}

function caretTop(range: Range): number | null {
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  return rect && rect.height > 0 ? rect.top : null;
}

function isCaretOnFirstLine(element: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer)) return false;
  if (extractText(element).slice(0, getCursorOffset(element)).includes("\n")) return false;
  // A long first paragraph soft-wraps; compare against where the text starts.
  // An element-boundary range has no text box even in a layout-capable
  // browser. Measure the first rendered character instead.
  const caret = range.cloneRange();
  caret.collapse(true);
  const start = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let firstText = walker.nextNode();
  while (firstText && !firstText.textContent?.length) firstText = walker.nextNode();
  if (!firstText) return true;
  start.setStart(firstText, 0);
  start.setEnd(firstText, 1);
  const caretY = caretTop(caret);
  const startY = caretTop(start);
  // Empty inputs and DOM-only test environments may have no layout.
  if (caretY === null || startY === null) return true;
  const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || 16;
  return caretY < startY + lineHeight / 2;
}

function setCursorOffset(element: HTMLElement, offset: number): void {
  const selection = window.getSelection();
  if (!selection) return;

  let currentOffset = 0;
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    null,
  );

  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const nodeText = textNode.textContent || "";
      if (currentOffset + nodeText.length >= offset) {
        const range = document.createRange();
        range.setStart(textNode, Math.max(0, offset - currentOffset));
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
        return;
      }
      currentOffset += nodeText.length;
      continue;
    }

    if (!(node instanceof HTMLElement) || node.tagName !== "BR") continue;

    const newlineEnd = currentOffset + 1;
    if (newlineEnd >= offset) {
      const parent = node.parentNode;
      if (!parent) continue;
      const childIndex = Array.prototype.indexOf.call(parent.childNodes, node);
      const range = document.createRange();
      range.setStart(parent, childIndex + Math.max(0, Math.min(1, offset - currentOffset)));
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    currentOffset = newlineEnd;
  }

  const range = document.createRange();
  range.selectNodeContents(element);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function readEditorDraft(input: HTMLElement, mentions: readonly FileMention[]) {
  if (mentions.length === 0) return { text: extractText(input), mentions: [] };
  const byId = new Map(mentions.map((mention) => [mention.id, mention]));
  const seen = new Set<string>();
  const selected: FileMention[] = [];
  const text = readEditorText(input, (chip, start) => {
    const mention = byId.get(chip.dataset.id ?? "");
    if (!mention || chip.textContent !== fileMentionToken(mention)) return;
    // A restored draft can have repeated chips with the same legacy id.
    const id = seen.has(mention.id) ? createUuid() : mention.id;
    if (id !== mention.id) chip.dataset.id = id;
    selected.push({ ...mention, id, start });
    seen.add(mention.id);
  });
  return { text, mentions: selected };
}

function renderMentionHtml(mention: FileMention): string {
  const pattern = escapeHtml(fileMentionToken(mention));
  const target = isProjectMention(mention)
    ? {
        kind: "project",
        color: "text-sky-500",
        identity: `data-project-key="${escapeAttr(mention.project.key)}"`,
        label: mentionLabel({ project: mention.project }),
      }
    : isMachineMention(mention)
      ? {
          kind: "machine",
          color: "text-violet-500",
          identity: `data-node-id="${escapeAttr(mention.machine.nodeId)}"`,
          label: mentionLabel({ machine: mention.machine }),
        }
      : isEnvironmentMention(mention)
        ? {
            kind: "environment",
            color: "text-emerald-500",
            identity: `data-environment-id="${escapeAttr(mention.environment.id)}"`,
            label: mentionLabel({ environment: mention.environment }),
          }
        : null;
  if (target) {
    return `<span class="${target.color} font-medium" data-mention="true" data-mention-kind="${target.kind}" data-id="${escapeAttr(mention.id)}" data-filename="${escapeAttr(mention.filename)}" ${target.identity} title="${escapeAttr(target.label!)}" contenteditable="false">${pattern}</span>`;
  }
  return `<span class="text-blue-500 font-medium" data-mention="true" data-id="${escapeAttr(mention.id)}" data-filename="${escapeAttr(mention.filename)}" data-path="${escapeAttr(mention.relativePath)}" contenteditable="false">${pattern}</span>`;
}

function renderContent(text: string, mentions: FileMention[]): string {
  const plainText = (value: string) => escapeHtml(value).replace(/\n/g, "<br>");
  let result = "";
  let end = 0;
  for (const span of mentionOccurrences(text, mentions, fileMentionToken)) {
    result += plainText(text.slice(end, span.start)) + renderMentionHtml(span.mention);
    end = span.end;
  }
  return result + plainText(text.slice(end));
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function areMentionsEqual(a: FileMention[], b: FileMention[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((mention, index) => {
    const other = b[index];
    return (
      mention.id === other?.id &&
      mention.filename === other.filename &&
      mention.relativePath === other.relativePath &&
      mention.start === other.start &&
      // Every field a chip's identity or title (`mentionLabel`) reads.
      sameDirectoryTarget(mention.project, other.project) &&
      sameDirectoryTarget(mention.environment, other.environment) &&
      sameDirectoryTarget(mention.machine, other.machine)
    );
  });
}

function sameDirectoryTarget(a: object | undefined, b: object | undefined): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function focusEditableElement(element: HTMLElement): void {
  element.focus({ preventScroll: true });
}

export const MentionableInput = forwardRef<MentionableInputRef, MentionableInputProps>(
  function MentionableInput(
    {
      value,
      mentions,
      onChange,
      onCursorChange,
      onKeyDown,
      placeholder = "Type a message...",
      ariaLabel,
      disabled = false,
      className,
      minHeight = 28,
      maxHeight = 216,
      comboboxAria,
    },
    ref,
  ) {
    const inputRef = useRef<HTMLDivElement>(null);
    const lastValueRef = useRef(value);
    const lastMentionsRef = useRef(mentions);
    const isComposingRef = useRef(false);
    const pendingCursorRef = useRef<number | null>(null);
    const pendingFocusRef = useRef(false);
    /** A caret position a sync could not place without taking focus. */
    const deferredCaretRef = useRef<number | null>(null);
    const initializedRef = useRef(false);
    const lastCursorPositionRef = useRef(value.length);

    useImperativeHandle(ref, () => ({
      focus: () => {
        if (inputRef.current) {
          focusEditableElement(inputRef.current);
        }
      },
      focusAtEnd: (expectedValue) => {
        const input = inputRef.current;
        if (!input) return;
        const renderedValue = extractText(input);
        const replacementIsPending = renderedValue !== expectedValue;
        pendingCursorRef.current = replacementIsPending ? expectedValue.length : null;
        pendingFocusRef.current = replacementIsPending;
        focusEditableElement(input);

        // Store-backed callers can commit the replacement synchronously before
        // invoking this method, leaving no subsequent render to consume the
        // pending cursor. Move the live selection as well, and only leave a
        // request queued when the expected replacement has not rendered yet.
        const cursorPosition = renderedValue.length;
        lastCursorPositionRef.current = cursorPosition;
        setCursorOffset(input, cursorPosition);
      },
      focusAtOffset: (offset) => {
        const input = inputRef.current;
        if (!input) return;
        focusEditableElement(input);
        const cursorPosition = Math.max(0, Math.min(offset, extractText(input).length));
        lastCursorPositionRef.current = cursorPosition;
        setCursorOffset(input, cursorPosition);
      },
      blur: () => inputRef.current?.blur(),
      getCursorPosition: () => (inputRef.current ? getCursorOffset(inputRef.current) : 0),
      isCaretOnFirstLine: () => (inputRef.current ? isCaretOnFirstLine(inputRef.current) : false),
      insertMention: (mention: FileMention) => {
        if (!inputRef.current) return;

        const activeSelection = window.getSelection();
        const cursorPos =
          activeSelection &&
          activeSelection.rangeCount > 0 &&
          inputRef.current.contains(activeSelection.getRangeAt(0).startContainer)
            ? getCursorOffset(inputRef.current)
            : lastCursorPositionRef.current;
        const { text: currentText, mentions: currentMentions } = readEditorDraft(
          inputRef.current,
          mentions,
        );
        const tokenRange = findMentionTokenRange(currentText, cursorPos);

        if (tokenRange) {
          const trailingText = currentText.slice(tokenRange.end);
          const separator = trailingText.length > 0 && /^\s/.test(trailingText) ? "" : " ";
          const newText =
            currentText.slice(0, tokenRange.start) +
            `@${mention.filename}${separator}` +
            trailingText;
          const newMentions = [
            ...mentionsAfterEdit(
              currentMentions,
              tokenRange.start,
              tokenRange.end,
              1 + mention.filename.length + separator.length,
            ),
            { ...mention, start: tokenRange.start },
          ];

          // Place the caret immediately after the inserted "@filename" plus any
          // separator we added. When `separator` is "" we reused the existing
          // trailing whitespace, so the caret must stop before it.
          pendingCursorRef.current =
            tokenRange.start + 1 + mention.filename.length + separator.length;
          lastCursorPositionRef.current = pendingCursorRef.current;
          pendingFocusRef.current = true;
          focusEditableElement(inputRef.current);
          onChange(newText, newMentions);
        }
      },
      insertMentionAtCursor: (mention: FileMention) => {
        if (!inputRef.current) return;

        // Preserve the last compose-bar caret position while the attachment
        // picker dialog has focus, then add whitespace only where needed.
        const activeSelection = window.getSelection();
        const cursorPos =
          activeSelection &&
          activeSelection.rangeCount > 0 &&
          inputRef.current.contains(activeSelection.getRangeAt(0).startContainer)
            ? getCursorOffset(inputRef.current)
            : lastCursorPositionRef.current;
        const { text: currentText, mentions: currentMentions } = readEditorDraft(
          inputRef.current,
          mentions,
        );
        const leadingText = currentText.slice(0, cursorPos);
        const trailingText = currentText.slice(cursorPos);
        const leadingSeparator = leadingText.length > 0 && !/\s$/.test(leadingText) ? " " : "";
        const trailingSeparator = trailingText.length > 0 && /^\s/.test(trailingText) ? "" : " ";
        const insertedText = `${leadingSeparator}@${mention.filename}${trailingSeparator}`;
        const newText = leadingText + insertedText + trailingText;
        const newMentions = [
          ...mentionsAfterEdit(currentMentions, cursorPos, cursorPos, insertedText.length),
          { ...mention, start: cursorPos + leadingSeparator.length },
        ];

        pendingCursorRef.current = cursorPos + insertedText.length;
        lastCursorPositionRef.current = pendingCursorRef.current;
        pendingFocusRef.current = true;
        focusEditableElement(inputRef.current);
        onChange(newText, newMentions);
      },
    }));

    useLayoutEffect(() => {
      const input = inputRef.current;
      if (!input) return;

      // On first render, always sync the DOM with the store value (restores draft text)
      const isFirstRender = !initializedRef.current;
      if (isFirstRender) {
        initializedRef.current = true;
      }

      const hasContentChange =
        isFirstRender ||
        value !== lastValueRef.current ||
        !areMentionsEqual(mentions, lastMentionsRef.current);
      const pendingCursor = pendingCursorRef.current;
      const shouldRestoreFocus = pendingFocusRef.current;

      if (!hasContentChange && pendingCursor === null && !shouldRestoreFocus) {
        return;
      }

      lastValueRef.current = value;
      lastMentionsRef.current = mentions;

      const selection = window.getSelection();
      const hasEditorSelection =
        selection !== null && selection.rangeCount > 0 && input.contains(selection.anchorNode);
      const savedCursor =
        !hasEditorSelection && deferredCaretRef.current !== null
          ? deferredCaretRef.current
          : getCursorOffset(input);
      const cursorPos = Math.min(
        value.length,
        pendingCursor ?? (isFirstRender ? value.length : savedCursor),
      );
      lastCursorPositionRef.current = cursorPos;

      // Only rewrite the DOM when the content actually changed; rewriting on a
      // pure focus/cursor restore would needlessly clobber the live selection.
      if (hasContentChange) {
        input.innerHTML = renderContent(value, mentions);
      }
      if (shouldRestoreFocus) {
        focusEditableElement(input);
      }
      // Placing the caret focuses the editor, so a sync while the user is in
      // another open panel leaves the caret for the editor's next focus.
      if (shouldRestoreFocus || !isFocusHeldElsewhere(input)) {
        setCursorOffset(input, cursorPos);
        deferredCaretRef.current = null;
      } else {
        deferredCaretRef.current = cursorPos;
      }

      pendingCursorRef.current = null;
      pendingFocusRef.current = false;
    }, [value, mentions]);

    // Chromium keeps a caret placed during the focus event, and a click
    // still moves it to where the user clicked afterwards.
    const handleFocus = useCallback(() => {
      const input = inputRef.current;
      const caret = deferredCaretRef.current;
      deferredCaretRef.current = null;
      if (input && caret !== null) setCursorOffset(input, caret);
    }, []);

    // Callers disable the input while a prompt is in flight. It stays
    // focusable meanwhile (see `tabIndex` below), so focus survives the send;
    // once editing is allowed again the browser still needs a caret inside the
    // element before keystrokes land. Runs after the value sync above so the
    // caret lands in the cleared or restored draft.
    const wasDisabledRef = useRef(disabled);
    useLayoutEffect(() => {
      const wasDisabled = wasDisabledRef.current;
      wasDisabledRef.current = disabled;
      const input = inputRef.current;
      if (disabled || !wasDisabled || !input || document.activeElement !== input) return;
      const cursorPosition = extractText(input).length;
      lastCursorPositionRef.current = cursorPosition;
      setCursorOffset(input, cursorPosition);
    }, [disabled]);

    const handleInput = useCallback(
      (event?: FormEvent<HTMLDivElement>) => {
        if (!inputRef.current || isComposingRef.current) return;

        // A cleared editor keeps the browser's `<br>` placeholder, which would
        // otherwise read as a "\n" draft: the placeholder text never returned
        // and the stray draft followed the user to other clients.
        if (
          (event?.nativeEvent as InputEvent | undefined)?.inputType?.startsWith("delete") &&
          inputRef.current.childNodes.length > 0 &&
          isEditorVisuallyEmpty(inputRef.current)
        ) {
          inputRef.current.replaceChildren();
        }
        const { text: newText, mentions: remainingMentions } = readEditorDraft(
          inputRef.current,
          mentions,
        );

        lastValueRef.current = newText;
        lastMentionsRef.current = remainingMentions;
        onChange(newText, remainingMentions);

        if (onCursorChange) {
          const cursorPosition = getCursorOffset(inputRef.current);
          lastCursorPositionRef.current = cursorPosition;
          onCursorChange(cursorPosition, newText);
        }
      },
      [mentions, onChange, onCursorChange],
    );

    const handleCompositionStart = useCallback(() => {
      isComposingRef.current = true;
    }, []);

    const handleCompositionEnd = useCallback(() => {
      isComposingRef.current = false;
      handleInput();
    }, [handleInput]);

    useEffect(() => {
      const handleSelectionChange = () => {
        if (!inputRef.current || !onCursorChange) return;

        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;

        const range = selection.getRangeAt(0);
        if (!inputRef.current.contains(range.commonAncestorContainer)) return;

        const cursorPosition = getCursorOffset(inputRef.current);
        // Programmatic restores and input already record their caret position.
        // A queued selectionchange at that position is not a caret move.
        if (cursorPosition === lastCursorPositionRef.current) return;
        lastCursorPositionRef.current = cursorPosition;
        onCursorChange(cursorPosition, extractText(inputRef.current));
      };

      document.addEventListener("selectionchange", handleSelectionChange);
      return () => document.removeEventListener("selectionchange", handleSelectionChange);
    }, [onCursorChange]);

    const handlePaste = useCallback(
      (event: ClipboardEvent<HTMLDivElement>) => {
        event.preventDefault();
        if (disabled) return;
        const text = event.clipboardData.getData("text/plain");

        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;

        const range = selection.getRangeAt(0);
        range.deleteContents();

        const textNode = document.createTextNode(text);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.setEndAfter(textNode);
        selection.removeAllRanges();
        selection.addRange(range);

        handleInput();
      },
      [disabled, handleInput],
    );

    const handleKeyDown = useCallback(
      (event: KeyboardEvent<HTMLDivElement>) => {
        if (disabled) {
          if (event.key === "Enter") event.preventDefault();
          return;
        }
        if (event.key === "Enter" && !event.shiftKey) {
          // Enter confirms an active IME composition. It must remain available
          // to the browser and must not reach provider submit handlers.
          //
          // `isComposing` alone is not enough. WebKit — Safari and the
          // WKWebView the iOS app loads the UI in — fires `compositionend`
          // *before* this keydown, so both `isComposing` and our own
          // `isComposingRef` are already false on the keystroke that is still
          // only confirming the candidate. `keyCode` 229 is the one signal
          // every engine still sets there.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          onKeyDown?.(event);
          return;
        }

        onKeyDown?.(event);
      },
      [disabled, onKeyDown],
    );

    const showPlaceholder = !value;

    // The input and its placeholder share one grid cell, so a placeholder
    // that wraps on a narrow composer grows the box instead of spilling over
    // the controls below it.
    return (
      <div className="relative grid">
        <div
          ref={inputRef}
          contentEditable={!disabled}
          // A non-editable div is not focusable, so disabling the focused
          // input during a send would drop focus to the document and force a
          // click before the next prompt. Keep it programmatically focusable,
          // and out of the tab order, while disabled.
          tabIndex={disabled ? -1 : undefined}
          suppressContentEditableWarning
          onInput={handleInput}
          onFocus={handleFocus}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          role="textbox"
          aria-label={ariaLabel ?? placeholder}
          aria-multiline="true"
          aria-placeholder={placeholder}
          aria-disabled={disabled}
          {...(comboboxAria
            ? {
                "aria-autocomplete": "list" as const,
                "aria-haspopup": "listbox" as const,
                "aria-expanded": comboboxAria.expanded,
                ...(comboboxAria.controls ? { "aria-controls": comboboxAria.controls } : {}),
                ...(comboboxAria.activeDescendant
                  ? { "aria-activedescendant": comboboxAria.activeDescendant }
                  : {}),
              }
            : {})}
          className={cn(
            "native-compose-input [grid-area:1/1] w-full min-w-0 resize-none overflow-y-auto border-none bg-transparent px-1 py-1 text-sm text-foreground outline-none transition-colors",
            disabled && "cursor-not-allowed opacity-50",
            className,
          )}
          style={{
            minHeight,
            maxHeight,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
          data-placeholder={placeholder}
        />
        {showPlaceholder && (
          <div
            className="native-compose-placeholder pointer-events-none [grid-area:1/1] self-start px-1 py-1 text-sm text-muted-foreground"
            data-native-compose-placeholder
            aria-hidden="true"
          >
            {placeholder}
          </div>
        )}
      </div>
    );
  },
);
