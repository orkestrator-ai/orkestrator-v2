import {
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { ArrowUp, CornerUpRight, Zap } from "lucide-react";
import { INTERRUPT_AND_SEND_LABEL } from "@/components/chat/QueuedPromptStack";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useLongPressAction } from "@/hooks/useLongPressAction";
import {
  detectShortcutPlatform,
  SEND_AND_GO_TO_NEXT_SHORTCUT,
  shortcutKeys,
} from "@/lib/keyboard-shortcuts";

const MENU_GAP_PX = 6;

function shortcutLabel(): string {
  const platform = detectShortcutPlatform();
  const keys = shortcutKeys(SEND_AND_GO_TO_NEXT_SHORTCUT, platform) ?? [];
  return keys.join(platform === "mac" ? "" : "+");
}

/**
 * The ways to send, in a menu on the send button (`children`): right-click it,
 * press and hold it on a touch screen, or press Shift+F10 or the menu key while
 * it has focus. A plain click or tap is the button's own and still just sends.
 */
export function SendButtonMenu({
  disabled,
  showShortcut,
  onSend,
  onSendAndGoToNext,
  onInterruptAndSend,
  children,
}: {
  /** Nothing can be sent now: the menu opens, with its actions disabled. */
  disabled: boolean;
  showShortcut: boolean;
  onSend: () => void | Promise<void>;
  onSendAndGoToNext: () => void | Promise<void>;
  /** Only while the running step can be stopped for this message. */
  onInterruptAndSend?: (() => void | Promise<void>) | undefined;
  children: ReactNode;
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  // The gap kept below the menu, so it opens above the button and not under the finger.
  const [bottomPadding, setBottomPadding] = useState(0);
  // A press that began on the menu itself, so the end of the one that opened it chooses nothing.
  const pressedInMenuRef = useRef(false);
  /** Radix opens at the point of a `contextmenu` event, so every way in sends one. */
  const openMenu = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const { left, top } = trigger.getBoundingClientRect();
    trigger.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: left,
        clientY: top - MENU_GAP_PX,
      }),
    );
  };
  const longPress = useLongPressAction(openMenu);
  return (
    <ContextMenu
      onOpenChange={(next) => {
        if (next) {
          const top = triggerRef.current?.getBoundingClientRect().top ?? window.innerHeight;
          setBottomPadding(Math.max(0, window.innerHeight - top + MENU_GAP_PX));
          pressedInMenuRef.current = false;
        }
        setOpen(next);
      }}
    >
      <ContextMenuTrigger asChild>
        <span
          ref={triggerRef}
          data-testid="send-button-menu-trigger"
          className="inline-flex shrink-0 touch-manipulation select-none [-webkit-touch-callout:none]"
          {...longPress.handlers}
          onClickCapture={(event: MouseEvent) => {
            // The click some browsers add when a held finger lifts must not send.
            if (!longPress.shouldSuppressClick() && !open) return;
            event.preventDefault();
            event.stopPropagation();
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
            event.preventDefault();
            openMenu();
          }}
        >
          {children}
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent
        aria-label="Send options"
        collisionPadding={{ top: 8, left: 8, right: 8, bottom: bottomPadding }}
        // Gone at once: focus is back in the composer before the next tab opens.
        className="min-w-56 data-[state=closed]:animate-none"
        onPointerDownCapture={(_event: PointerEvent) => {
          pressedInMenuRef.current = true;
        }}
        onClickCapture={(event: MouseEvent) => {
          // `detail` is 0 for a key press or a script, which need no press.
          if (event.detail === 0 || pressedInMenuRef.current) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <ContextMenuItem disabled={disabled} onSelect={() => void onSend()}>
          <ArrowUp aria-hidden="true" />
          Send
        </ContextMenuItem>
        <ContextMenuItem disabled={disabled} onSelect={() => void onSendAndGoToNext()}>
          <CornerUpRight aria-hidden="true" />
          {SEND_AND_GO_TO_NEXT_SHORTCUT.description}
          {showShortcut ? <ContextMenuShortcut>{shortcutLabel()}</ContextMenuShortcut> : null}
        </ContextMenuItem>
        {onInterruptAndSend ? (
          <ContextMenuItem disabled={disabled} onSelect={() => void onInterruptAndSend()}>
            <Zap aria-hidden="true" />
            {INTERRUPT_AND_SEND_LABEL}
          </ContextMenuItem>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
