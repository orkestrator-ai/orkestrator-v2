import { createRef, useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { buildPromptWithTranscriptAnnotations } from "@orkestrator/protocol/transcript-annotations";
import { NativeComposeBar } from "./NativeComposeBar";
import { QueuedPromptStack } from "./QueuedPromptStack";
import type { MentionableInputRef } from "./MentionableInput";
import type { NativeComposeQueuedPrompt } from "./QueuedPromptStack";

interface HarnessOptions {
  text?: string;
  prompts?: readonly string[];
  steerable?: (id: string) => boolean;
  keyboardMenuOpen?: boolean;
  comboboxExpanded?: boolean;
  /** Steering resolves without the prompt leaving the queue (a refused steer). */
  refuseSteer?: boolean;
}

function renderHarness({
  text = "Draft in progress",
  prompts = ["First queued", "Second queued", "Third queued"],
  steerable = () => true,
  keyboardMenuOpen = false,
  comboboxExpanded = false,
  refuseSteer = false,
}: HarnessOptions = {}) {
  const inputRef = createRef<MentionableInputRef>();
  const steered: string[] = [];
  const onKeyDown = mock(() => {});
  const onTextAndMentionsChange = mock(() => {});
  let replaceQueue!: (items: { id: string; text: string }[]) => void;
  let withdrawSteering!: () => void;

  function Harness() {
    const [draft, setDraft] = useState(text);
    const [canSteer, setCanSteer] = useState(true);
    const [queued, setQueued] = useState(() =>
      prompts.map((prompt, index) => ({ id: `q${index + 1}`, text: prompt })),
    );
    useLayoutEffect(() => {
      replaceQueue = setQueued;
      withdrawSteering = () => setCanSteer(false);
    }, []);
    const items: NativeComposeQueuedPrompt[] = queued.map((item) => ({
      ...item,
      onSteer:
        canSteer && steerable(item.id)
          ? async () => {
              steered.push(item.id);
              await Promise.resolve();
              if (!refuseSteer) setQueued((current) => current.filter((q) => q.id !== item.id));
            }
          : undefined,
      onRemove: () => setQueued((current) => current.filter((q) => q.id !== item.id)),
      onEdit: async () => {
        await Promise.resolve();
        setDraft(item.text);
        setQueued((current) => current.filter((q) => q.id !== item.id));
      },
    }));
    return (
      <NativeComposeBar
        attachments={[]}
        onRemoveAttachment={() => {}}
        inputRef={inputRef}
        inputContainerRef={createRef<HTMLDivElement>()}
        text={draft}
        mentions={[]}
        onTextAndMentionsChange={onTextAndMentionsChange}
        onCursorPositionChange={() => {}}
        onKeyDown={onKeyDown}
        inputComboboxAria={comboboxExpanded ? { expanded: true } : undefined}
        keyboardMenuOpen={keyboardMenuOpen}
        placeholder="Ask anything"
        primaryControls={null}
        isLoading
        onSend={() => {}}
        queue={{ length: queued.length, items, onOpen: () => {} }}
      />
    );
  }

  render(<Harness />);
  const input = screen.getByRole("textbox", { name: "Ask anything" });
  const steerButton = (position: number, total: number) =>
    screen.getByRole("button", {
      name: new RegExp(`^Steer queued prompt ${position} of ${total}:`),
    });
  const placeCaret = (offset: number) => act(() => inputRef.current!.focusAtOffset(offset));
  const press = (key: string, target: Element = document.activeElement ?? document.body) =>
    fireEvent.keyDown(target, { key });
  return {
    input,
    inputRef,
    steered,
    onKeyDown,
    onTextAndMentionsChange,
    steerButton,
    placeCaret,
    press,
    replaceQueue: (items: { id: string; text: string }[]) => act(() => replaceQueue(items)),
    withdrawSteering: () => act(() => withdrawSteering()),
  };
}

describe("queued prompt stack", () => {
  afterEach(() => {
    cleanup();
    window.getSelection()?.removeAllRanges();
  });

  test("renders every queued prompt with its own labelled Steer, edit and remove", () => {
    renderHarness();
    const rows = screen.getAllByTestId("compose-queue-item");
    expect(rows.map((row) => row.dataset.queuedPromptId)).toEqual(["q1", "q2", "q3"]);
    expect(
      screen
        .getAllByRole("button", { name: /^Steer queued prompt/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Steer queued prompt 1 of 3: First queued",
      "Steer queued prompt 2 of 3: Second queued",
      "Steer queued prompt 3 of 3: Third queued",
    ]);
    expect(screen.getAllByRole("button", { name: /^Remove queued prompt/ })).toHaveLength(3);
    // One roving tab stop: the strip nearest the input.
    expect(
      screen
        .getAllByRole("button", { name: /^Steer queued prompt/ })
        .map((button) => button.tabIndex),
    ).toEqual([0, -1, -1]);
  });

  test("ArrowUp from the first line focuses the Steer nearest the input", () => {
    const { input, steerButton, placeCaret, press, onKeyDown } = renderHarness();
    placeCaret(5);
    const event = press("ArrowUp", input);
    expect(event).toBe(false);
    expect(document.activeElement).toBe(steerButton(1, 3));
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(steerButton(1, 3).getAttribute("aria-describedby")).toBeTruthy();
  });

  test("ArrowUp below the first line moves the caret instead", () => {
    const { input, placeCaret, press, onKeyDown } = renderHarness({
      text: "First line\nSecond line\nThird line",
    });
    placeCaret(15);
    expect(press("ArrowUp", input)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    placeCaret(4);
    press("ArrowUp", input);
    expect(document.activeElement).not.toBe(input);
  });

  test.each([
    ["a menu owns the keyboard", { keyboardMenuOpen: true }],
    ["the completion popup is open", { comboboxExpanded: true }],
    ["no queued prompt has actions", { prompts: [] }],
  ] as const)("ArrowUp stays in the input when %s", (_, options) => {
    const { input, placeCaret, press, onKeyDown } = renderHarness(options);
    placeCaret(0);
    expect(press("ArrowUp", input)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  test("modified ArrowUp is left to the input", () => {
    const { input, placeCaret } = renderHarness();
    placeCaret(0);
    fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
    expect(document.activeElement).toBe(input);
  });

  test("Up, Up, Down, Down walks the strips and returns to the input with the caret restored", () => {
    const { input, inputRef, steerButton, placeCaret, press, onTextAndMentionsChange } =
      renderHarness();
    placeCaret(5);
    press("ArrowUp", input);
    expect(document.activeElement).toBe(steerButton(1, 3));
    press("ArrowUp");
    expect(document.activeElement).toBe(steerButton(2, 3));
    expect(steerButton(2, 3).tabIndex).toBe(0);
    expect(steerButton(1, 3).tabIndex).toBe(-1);
    press("ArrowUp");
    press("ArrowUp"); // Stops at the top.
    expect(document.activeElement).toBe(steerButton(3, 3));
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(steerButton(1, 3));
    press("ArrowDown");
    expect(document.activeElement).toBe(input);
    expect(inputRef.current!.getCursorPosition()).toBe(5);
    expect(input.textContent).toBe("Draft in progress");
    expect(onTextAndMentionsChange).not.toHaveBeenCalled();
  });

  test("navigation reaches Edit and Remove on non-steerable rows", async () => {
    const { input, steerButton, placeCaret, press } = renderHarness({
      steerable: (id) => id !== "q2",
    });
    placeCaret(0);
    press("ArrowUp", input);
    press("ArrowUp");
    const remove = screen.getByRole("button", { name: "Remove queued prompt 2 of 3" });
    const edit = screen.getByRole("button", { name: "Edit queued prompt 2 of 3" });
    expect(document.activeElement).toBe(edit);
    expect(remove.tabIndex).toBe(0);
    press("ArrowUp");
    expect(document.activeElement).toBe(steerButton(3, 3));
    expect(screen.queryByRole("button", { name: /^Steer queued prompt 2 of 3/ }) === null).toBe(
      true,
    );
    press("ArrowDown");
    expect(document.activeElement).toBe(edit);
    act(() => remove.focus()); // Tab's native focus movement is covered in the browser.
    expect(press("Enter")).toBe(true);
    await act(async () => fireEvent.click(remove));
    expect(document.activeElement).toBe(steerButton(2, 2));
  });

  test("a non-steerable head is reachable before a steerable later row", () => {
    const { input, steerButton, placeCaret, press } = renderHarness({
      steerable: (id) => id !== "q1",
    });
    placeCaret(4);
    press("ArrowUp", input);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit queued prompt 1 of 3" }),
    );
    press("ArrowUp");
    expect(document.activeElement).toBe(steerButton(2, 3));
  });

  test("keyboard Edit on a non-steerable head returns to the loaded draft's end", async () => {
    const { input, inputRef, placeCaret, press } = renderHarness({
      text: "",
      steerable: (id) => id !== "q1",
    });
    placeCaret(0);
    press("ArrowUp", input);
    const edit = screen.getByRole("button", { name: "Edit queued prompt 1 of 3" });
    expect(document.activeElement).toBe(edit);
    expect(press("Enter")).toBe(true);
    await act(async () => fireEvent.click(edit));
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.textContent).toBe("First queued");
    expect(inputRef.current!.getCursorPosition()).toBe("First queued".length);
  });

  test("external removal of the focused row focuses the next row", () => {
    const { input, steerButton, placeCaret, press, replaceQueue } = renderHarness();
    placeCaret(4);
    press("ArrowUp", input);
    replaceQueue([{ id: "q2", text: "Second queued" }]);
    expect(document.activeElement).toBe(steerButton(1, 1));
  });

  test("withdrawing steering focuses a surviving action on the same row", () => {
    const { input, placeCaret, press, withdrawSteering } = renderHarness();
    placeCaret(4);
    press("ArrowUp", input);
    withdrawSteering();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit queued prompt 1 of 3" }),
    );
    press("ArrowDown");
    expect(document.activeElement).toBe(input);
  });

  test("externally emptying the queue restores the saved composer offset", () => {
    const { input, inputRef, placeCaret, press, replaceQueue } = renderHarness();
    placeCaret(4);
    press("ArrowUp", input);
    replaceQueue([]);
    expect(document.activeElement).toBe(input);
    expect(inputRef.current!.getCursorPosition()).toBe(4);
  });

  test.each([false, true])(
    "external updates preserve focus after leaving the stack (blur: %s)",
    (blur) => {
      const { input, placeCaret, press, replaceQueue } = renderHarness();
      placeCaret(4);
      press("ArrowUp", input);
      const outside = document.createElement("button");
      document.body.append(outside);
      try {
        outside.focus();
        if (blur) outside.blur();
        const active = document.activeElement;
        replaceQueue([]);
        expect(document.activeElement).toBe(active);
      } finally {
        outside.remove();
      }
    },
  );

  test("Escape returns to the input and is not taken as a stop", () => {
    const { input, inputRef, steerButton, placeCaret, press } = renderHarness();
    const stop = mock((event: KeyboardEvent) => event.defaultPrevented);
    window.addEventListener("keydown", stop);
    try {
      placeCaret(3);
      press("ArrowUp", input);
      press("ArrowUp");
      expect(document.activeElement).toBe(steerButton(2, 3));
      press("Escape");
      expect(document.activeElement).toBe(input);
      expect(inputRef.current!.getCursorPosition()).toBe(3);
      expect(stop.mock.results.at(-1)?.value).toBe(true);
    } finally {
      window.removeEventListener("keydown", stop);
    }
  });

  test("Enter on a focused Steer steers that prompt and focus moves to the next strip", async () => {
    const { input, steerButton, placeCaret, press, steered, onTextAndMentionsChange } =
      renderHarness();
    placeCaret(0);
    press("ArrowUp", input);
    press("ArrowUp");
    const second = steerButton(2, 3);
    // Enter's activation is the browser's; the stack must not swallow it.
    expect(press("Enter")).toBe(true);
    await act(async () => {
      fireEvent.click(second);
    });
    expect(steered).toEqual(["q2"]);
    // The prompt that ran after it takes its slot and the focus.
    await waitFor(() => expect(document.activeElement).toBe(steerButton(2, 2)));
    expect(steerButton(2, 2).getAttribute("aria-label")).toBe(
      "Steer queued prompt 2 of 2: Third queued",
    );
    expect(input.textContent).toBe("Draft in progress");
    expect(onTextAndMentionsChange).not.toHaveBeenCalled();
  });

  test("steering the last strip moves focus to the one below it", async () => {
    const { input, steerButton, placeCaret, press, steered } = renderHarness({
      prompts: ["First queued", "Second queued"],
    });
    placeCaret(0);
    press("ArrowUp", input);
    press("ArrowUp");
    await act(async () => {
      fireEvent.click(steerButton(2, 2));
    });
    expect(steered).toEqual(["q2"]);
    await waitFor(() => expect(document.activeElement).toBe(steerButton(1, 1)));
  });

  test("steering the only strip returns focus to the input with the caret restored", async () => {
    const { input, inputRef, steerButton, placeCaret, press } = renderHarness({
      prompts: ["Only queued"],
    });
    placeCaret(6);
    press("ArrowUp", input);
    await act(async () => {
      fireEvent.click(steerButton(1, 1));
    });
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(inputRef.current!.getCursorPosition()).toBe(6);
    expect(screen.queryByTestId("compose-queue-strip") === null).toBe(true);
    expect(input.textContent).toBe("Draft in progress");
  });

  test("a refused steer keeps focus on its strip", async () => {
    const { input, steerButton, placeCaret, press, steered } = renderHarness({ refuseSteer: true });
    placeCaret(0);
    press("ArrowUp", input);
    await act(async () => {
      fireEvent.click(steerButton(1, 3));
    });
    expect(steered).toEqual(["q1"]);
    expect(document.activeElement).toBe(steerButton(1, 3));
  });

  test("a mouse steer leaves focus in the input", async () => {
    const { input, steerButton, placeCaret, steered } = renderHarness();
    placeCaret(2);
    const button = steerButton(3, 3);
    expect(fireEvent.mouseDown(button)).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(steered).toEqual(["q3"]);
    expect(document.activeElement).toBe(input);
  });
});

describe("QueuedPromptStack without a queue manager", () => {
  afterEach(cleanup);

  test("announces the count itself and offers no View all", () => {
    render(
      <QueuedPromptStack
        queue={{ length: 1, items: [{ id: "q1", text: "First queued" }] }}
        onExit={() => {}}
      />,
    );

    expect(screen.queryByRole("button", { name: /View queued prompts/ }) === null).toBe(true);
    expect(screen.getByText("1 queued").getAttribute("aria-hidden")).toBeNull();
  });

  test("shows why a row waits for the turn under its text", () => {
    render(
      <QueuedPromptStack
        queue={{
          length: 1,
          items: [
            {
              id: "q1",
              text: "First queued",
              note: "Claude cannot be steered here, so this is sent when the turn ends.",
              onEdit: () => {},
            },
          ],
        }}
        onExit={() => {}}
      />,
    );

    expect(screen.getByTestId("compose-queue-item-note").textContent).toBe(
      "Claude cannot be steered here, so this is sent when the turn ends.",
    );
    expect(screen.queryByRole("button", { name: /^Steer queued prompt/ }) === null).toBe(true);
  });

  test("hides the path-reference block and shows the attachments compactly", () => {
    const text = buildInitialPromptWithAttachmentReferences("Compare against this", [
      { name: "shot.png", path: "/workspace/.orkestrator/attachments/a/shot.png" },
    ]);
    render(
      <QueuedPromptStack
        queue={{
          length: 3,
          items: [
            {
              id: "q1",
              text,
              attachments: [
                {
                  name: "shot.png",
                  path: "/workspace/.orkestrator/attachments/a/shot.png",
                  type: "image",
                },
              ],
              onSteer: () => {},
            },
            // Without structured attachments the block's own names are shown.
            { id: "q2", text, onEdit: () => {} },
            {
              id: "q3",
              text: buildInitialPromptWithAttachmentReferences("", [
                { name: "a.md", path: "/workspace/a.md" },
                { name: "b.md", path: "/workspace/b.md" },
              ]),
              onEdit: () => {},
            },
          ],
        }}
        onExit={() => {}}
      />,
    );

    const rows = screen.getAllByTestId("compose-queue-item");
    for (const row of rows) {
      expect(row.textContent).not.toContain("orkestrator-attachment-paths");
      expect(row.textContent).not.toContain("/workspace/");
    }
    expect(rows[0]!.textContent).toContain("Compare against this");
    const chips = screen.getAllByTestId("compose-queue-item-attachments");
    expect(chips.map((chip) => chip.textContent)).toEqual(["shot.png", "shot.png", "2 files"]);
    expect(chips[2]!.getAttribute("title")).toBe("a.md, b.md");
    expect(
      screen.getByRole("button", { name: /^Steer queued prompt/ }).getAttribute("aria-label"),
    ).toBe("Steer queued prompt 1 of 3: Compare against this");
  });
});

describe("QueuedPromptStack quotes", () => {
  afterEach(() => cleanup());

  test("queued and waiting rows read as the user wrote them and count the quotes", () => {
    const quotes = [{ id: "a", text: "The cache is never cleared", comment: "Is this true?" }];
    const commented = buildPromptWithTranscriptAnnotations("", quotes);
    render(
      <QueuedPromptStack
        queue={{
          length: 2,
          items: [
            { id: "q1", text: commented, onSteer: () => {} },
            { id: "q2", text: buildPromptWithTranscriptAnnotations("Check the store", quotes) },
          ],
          waiting: [
            { id: "w1", text: commented, note: "Waiting", onInterrupt: () => {} },
            {
              id: "w2",
              text: buildPromptWithTranscriptAnnotations("", [{ ...quotes[0]!, comment: "" }]),
              note: "Waiting",
            },
          ],
        }}
        onExit={() => {}}
      />,
    );
    const strip = screen.getByTestId("compose-queue-strip");
    expect(strip.outerHTML).not.toContain("orkestrator_transcript_annotations");
    expect(strip.outerHTML).not.toContain("userComment");
    expect(screen.getAllByTitle("Is this true?")).toHaveLength(2);
    expect(screen.getByTitle("Check the store").textContent).toBe("Check the store");
    // The row's own text, and the tooltip of its sign.
    expect(screen.getAllByTitle("“The cache is never cleared”")).toHaveLength(2);
    expect(screen.getAllByTestId("queued-prompt-quotes").map((sign) => sign.textContent)).toEqual([
      "1 quote",
      "1 quote",
      "1 quote",
      "1 quote",
    ]);
    expect(
      screen.getAllByRole("img", {
        name: /^1 quote: “The cache is never cleared”\s+Your comment: Is this true\?$/,
      }),
    ).toHaveLength(3);
    expect(
      screen.getByRole("button", { name: "Steer queued prompt 1 of 2: Is this true?" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Interrupt and send waiting message 1 of 2: Is this true?",
      }),
    ).toBeTruthy();
  });
});

describe("QueuedPromptStack interrupt and waiting messages", () => {
  test("offers Interrupt and send beside Steer only where the row has it", () => {
    const onInterrupt = mock(() => {});
    render(
      <QueuedPromptStack
        queue={{
          length: 2,
          items: [
            { id: "q1", text: "Use the new schema", onSteer: () => {}, onInterrupt },
            { id: "q2", text: "Then update the docs", onSteer: () => {} },
          ],
        }}
        onExit={() => {}}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: /^Interrupt and send/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute("aria-label")).toBe(
      "Interrupt and send queued prompt 1 of 2: Use the new schema",
    );
    fireEvent.click(buttons[0]!);
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  test("lists messages waiting to be read without counting them as queued", () => {
    const waiting = [
      { id: "w1", text: "Check the logs", note: "Waiting for Claude's current step" },
    ];
    const { rerender } = render(
      <QueuedPromptStack queue={{ length: 0, items: [], waiting }} onExit={() => {}} />,
    );
    const row = screen.getByTestId("compose-waiting-message");
    expect(row.textContent).toContain("Check the logs");
    expect(row.textContent).toContain("Waiting for Claude's current step");
    expect(row.querySelector("button") === null).toBe(true);
    expect(screen.queryByText(/queued$/) === null).toBe(true);

    rerender(
      <QueuedPromptStack
        queue={{ length: 1, items: [{ id: "q1", text: "Next" }], waiting }}
        onExit={() => {}}
      />,
    );
    expect(screen.getByText("1 queued")).toBeTruthy();
    expect(screen.getAllByTestId("compose-waiting-message")).toHaveLength(1);

    rerender(<QueuedPromptStack queue={{ length: 0, items: [] }} onExit={() => {}} />);
    expect(screen.queryByTestId("compose-queue-strip") === null).toBe(true);
  });

  const waitingRow = (id: string, text: string, onInterrupt?: () => void | Promise<void>) => ({
    id,
    text,
    note: "Waiting for Claude's current step",
    onInterrupt,
  });

  test("a waiting message has its own Interrupt and send, named after it", async () => {
    let finish!: () => void;
    const interrupt = mock(() => new Promise<void>((resolve) => (finish = resolve)));
    const other = mock(() => {});
    render(
      <QueuedPromptStack
        queue={{
          length: 0,
          items: [],
          waiting: [
            waitingRow("w1", "Check the logs", interrupt),
            waitingRow("w2", "Then the docs", other),
            waitingRow("w3", "No action here"),
          ],
        }}
        onExit={() => {}}
      />,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Interrupt and send waiting message 1 of 3: Check the logs",
      "Interrupt and send waiting message 2 of 3: Then the docs",
    ]);
    // In the tab order, so a keyboard reaches it.
    expect(buttons.every((button) => button.tabIndex === 0)).toBe(true);
    fireEvent.click(buttons[0]!);
    // One at a time, and it does not claim to have interrupted yet.
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(screen.getByText("Interrupting the current step…")).toBeTruthy();
    await act(async () => finish());
    expect(screen.queryByText("Interrupting the current step…") === null).toBe(true);
    fireEvent.click(buttons[1]!);
    expect(other).toHaveBeenCalledTimes(1);
    await act(async () => {});
  });

  test("shows why an interrupt did not work beside the waiting note", () => {
    render(
      <QueuedPromptStack
        queue={{
          length: 0,
          items: [],
          waiting: [
            { ...waitingRow("w1", "Check the logs", () => {}), problem: "Claude did not confirm." },
          ],
        }}
        onExit={() => {}}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Waiting for Claude's current step");
    expect(status.textContent).toContain("Claude did not confirm.");
  });

  test("keyboard focus moves on when the message it was on has been read", () => {
    const onExit = mock(() => {});
    const stack = (...ids: string[]) => (
      <QueuedPromptStack
        queue={{
          length: 0,
          items: [],
          waiting: ids.map((id) => waitingRow(id, `Message ${id}`, () => {})),
        }}
        onExit={onExit}
      />
    );
    const { rerender } = render(stack("w1", "w2"));
    screen.getByRole("button", { name: /Message w1$/ }).focus();
    rerender(stack("w2"));
    const left = screen.getByRole("button", { name: /Message w2$/ });
    expect(document.activeElement === left).toBe(true);
    fireEvent.keyDown(left, { key: "Escape" });
    expect(onExit).toHaveBeenCalledTimes(1);
    left.blur();
    left.focus();
    rerender(stack());
    expect(onExit).toHaveBeenCalledTimes(2);
  });
});
