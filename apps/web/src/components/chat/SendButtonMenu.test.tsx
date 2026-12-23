import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  getLongPressTimingsForTests,
  restoreLongPressTimingsForTests,
  setLongPressTimingsForTests,
} from "@/hooks/useLongPressAction";
import { NativeComposeBar, type NativeComposeBarProps } from "./NativeComposeBar";
import type { MentionableInputRef } from "./MentionableInput";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";

function renderBar(props: Partial<NativeComposeBarProps> = {}) {
  const calls: string[] = [];
  const note = (name: string) => () => void calls.push(name);
  render(
    <NativeComposeBar
      attachments={[]}
      onRemoveAttachment={() => {}}
      inputRef={createRef<MentionableInputRef>()}
      inputContainerRef={createRef<HTMLDivElement>()}
      text="Ship it"
      mentions={[]}
      onTextAndMentionsChange={() => {}}
      onCursorPositionChange={() => {}}
      onKeyDown={() => {}}
      placeholder="Ask anything"
      primaryControls={null}
      onSend={note("send")}
      onSendAndGoToNext={note("next")}
      {...props}
    />,
  );
  return calls;
}

const button = () => screen.getByRole("button", { name: "Send message" });
const items = () =>
  within(screen.getByRole("menu", { name: "Send options" })).getAllByRole("menuitem");
const labels = () => items().map((item) => item.textContent);

beforeEach(() => setLongPressTimingsForTests(5, 1_000));
afterEach(() => {
  cleanup();
  restoreLongPressTimingsForTests();
  expect(getLongPressTimingsForTests().pressMs).toBe(550);
});

describe("the send button's menu", () => {
  test("a right-click offers both sends with the shortcut, and sends nothing by itself", async () => {
    const calls = renderBar();
    fireEvent.contextMenu(button());
    await screen.findByRole("menu", { name: "Send options" });
    expect(labels()).toEqual(["Send", "Send and go to nextCtrl+Enter"]);
    expect(calls).toEqual([]);
    fireEvent.click(items()[1]!);
    expect(calls).toEqual(["next"]);
    await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
    // The plain click is as it was.
    fireEvent.click(button());
    expect(calls).toEqual(["next", "send"]);
  });

  test("Interrupt and send is listed only while the turn can be interrupted", async () => {
    const onInterruptAndSend = mock(() => {});
    renderBar({ onInterruptAndSend });
    fireEvent.contextMenu(button());
    await screen.findByRole("menu");
    expect(labels()[2]).toBe("Interrupt and send");
    fireEvent.click(items()[2]!);
    expect(onInterruptAndSend).toHaveBeenCalledTimes(1);
  });

  test("press and hold opens it without sending, whichever way the finger lifts", async () => {
    const calls = renderBar();
    // The open menu hides the rest of the page from role queries.
    const send = button();
    fireEvent.pointerDown(send, { pointerType: "touch", isPrimary: true });
    await screen.findByRole("menu");
    fireEvent.pointerUp(send, { pointerType: "touch" });
    // The click some browsers add, on the button or on what is now under the finger.
    fireEvent.click(send, { detail: 1 });
    fireEvent.click(items()[0]!, { detail: 1 });
    expect(calls).toEqual([]);
    expect(items()).toHaveLength(2);

    fireEvent.pointerDown(items()[1]!, { pointerType: "touch" });
    fireEvent.click(items()[1]!, { detail: 1 });
    expect(calls).toEqual(["next"]);
  });

  test("a finger that moves is scrolling, so no menu opens", () => {
    const hold = installControlledTimeout(5, { label: "long press" });
    try {
      renderBar();
      fireEvent.pointerDown(button(), { pointerType: "touch", clientX: 10, clientY: 10 });
      expect(hold.pendingCount()).toBe(1);
      fireEvent.pointerMove(button(), { pointerType: "touch", clientX: 10, clientY: 40 });
      expect(hold.pendingCount()).toBe(0);
      expect(screen.queryByRole("menu") === null).toBe(true);
    } finally {
      hold.restore();
    }
  });

  test.each([{ key: "F10", shiftKey: true }, { key: "ContextMenu" }])(
    "the keyboard opens it from the focused button (%o)",
    async (key) => {
      const calls = renderBar();
      button().focus();
      fireEvent.keyDown(button(), key);
      const menu = await screen.findByRole("menu");
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      await waitFor(() => expect(document.activeElement).toBe(items()[0]!));
      fireEvent.keyDown(items()[0]!, { key: "ArrowDown" });
      await waitFor(() => expect(document.activeElement).toBe(items()[1]!));
      fireEvent.keyDown(items()[1]!, { key: "Enter" });
      expect(calls).toEqual(["next"]);
    },
  );

  test("with nothing to send the menu opens but its actions are disabled", async () => {
    const calls = renderBar({ sendDisabled: true });
    fireEvent.contextMenu(screen.getByTestId("send-button-menu-trigger"));
    await screen.findByRole("menu");
    for (const item of items()) {
      expect(item.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(item);
    }
    expect(calls).toEqual([]);
  });

  test("a composer that offers no next tab has no menu", () => {
    renderBar({ onSendAndGoToNext: undefined });
    expect(fireEvent.contextMenu(button())).toBe(true);
    expect(screen.queryByRole("menu") === null).toBe(true);
  });
});
