import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import type { NativeMessageProps } from "@/components/chat/NativeMessage.shared";
import type { NativeMessage } from "@/lib/chat/native-message-types";

/** The props `NativeChatShell`'s row element hands its message renderer. */
export type NativeChatRowProps = Omit<NativeMessageProps, "actions"> & {
  messageActions?: (message: NativeMessage) => ReactNode;
};

/**
 * The message element inside one `NativeChatShell` row.
 *
 * `renderMessage` returns the row's `MessageRenderBoundary` with the message
 * renderer as its only child, so a list stub that inspects or instruments the
 * row has to look one element down. Returns undefined for anything else.
 */
export function nativeChatRowMessage(row: ReactNode): ReactElement<NativeChatRowProps> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(row)) return undefined;
  const child = row.props.children;
  if (!isValidElement<NativeChatRowProps>(child)) return undefined;
  return typeof child.props.message === "object" && child.props.message !== null
    ? child
    : undefined;
}

/**
 * The props `memo(NativeMessage)` receives for one row: the row's own props
 * with its actions resolved the way the shell's row renderer resolves them.
 */
export function resolveNativeChatRowProps(props: NativeChatRowProps): NativeMessageProps {
  const { messageActions, ...rest } = props;
  return { ...rest, actions: messageActions?.(props.message) };
}

/**
 * The same row with its message renderer swapped for `child`, keeping the
 * row's boundary in the tree so a stub still renders the production structure.
 */
export function replaceNativeChatRowMessage(row: ReactNode, child: ReactNode): ReactNode {
  return isValidElement(row) ? cloneElement(row, undefined, child) : row;
}
