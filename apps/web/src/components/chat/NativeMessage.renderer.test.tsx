/**
 * Plan item 1004, U-4: message parts are memoised, and a collapsed tool row
 * does not pretty-print its arguments. The arguments carry a `toJSON` that
 * counts calls, so the count is exactly the number of times something
 * serialised them, which for these rows is only `ToolPart`'s formatted input.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { NativeMessagePart } from "@/lib/chat/native-message-types";
import { MessagePart } from "./NativeMessage.renderer";
import { NativeMessagePartRendererContext } from "./NativeMessage.shared";
import { ToolGroupPart } from "./NativeMessage.tool-group";

afterEach(cleanup);

type ToolInvocation = Extract<NativeMessagePart, { type: "tool-invocation" }>;

function countedArgs() {
  const counter = { serialised: 0 };
  const toolArgs: Record<string, unknown> = {
    pattern: "needle",
    path: "src",
    toJSON() {
      counter.serialised += 1;
      return { pattern: "needle", path: "src" };
    },
  };
  return { counter, toolArgs };
}

// Expansion state outlives a test (it is keyed by call id), so each test uses
// its own call.
let nextCall = 0;

function toolPart(toolArgs: Record<string, unknown>, overrides: Partial<ToolInvocation> = {}) {
  nextCall += 1;
  return {
    type: "tool-invocation",
    content: "",
    toolName: "Grep",
    toolUseId: `u4-call-${nextCall}`,
    toolState: "success",
    toolArgs,
    toolOutput: "src/a.ts:1: needle",
    ...overrides,
  } as ToolInvocation;
}

function renderPart(part: NativeMessagePart, partKey = "message-1/0") {
  return renderInAppCommandScope(<MessagePart part={part} partKey={partKey} />);
}

describe("ToolPart argument formatting (U-4)", () => {
  test("a collapsed ToolPart does not call JSON.stringify on its arguments", () => {
    const { counter, toolArgs } = countedArgs();
    const part = toolPart(toolArgs);
    const view = renderPart(part, "collapsed/0");
    expect(counter.serialised).toBe(0);
    // A new render of the same collapsed row, with new output, still formats nothing.
    view.rerender(<MessagePart part={{ ...part, toolOutput: "more" }} partKey="collapsed/0" />);
    expect(counter.serialised).toBe(0);
  });

  test("an expanded ToolPart formats its arguments and shows them", () => {
    const { counter, toolArgs } = countedArgs();
    renderPart(toolPart(toolArgs), "expanded/0");
    const trigger = screen.getAllByRole("button")[0]!;
    act(() => {
      fireEvent.click(trigger);
    });
    expect(counter.serialised).toBeGreaterThan(0);
    expect(screen.getByText(/"pattern": "needle"/)).toBeTruthy();
  });
});

describe("memoised message parts (U-4)", () => {
  test("re-rendering with the same part object does not re-render the part", () => {
    const { counter, toolArgs } = countedArgs();
    const part = toolPart(toolArgs);
    const view = renderPart(part, "memo/0");
    act(() => {
      fireEvent.click(screen.getAllByRole("button")[0]!);
    });
    const afterOpen = counter.serialised;
    expect(afterOpen).toBeGreaterThan(0);

    // The row re-renders (a live projection update) with the same part.
    view.rerender(<MessagePart part={part} partKey="memo/0" />);
    expect(counter.serialised).toBe(afterOpen);

    // A rebuilt part with the same fields: `MessagePart` renders, but
    // `ToolPart` receives the same field values and skips its render.
    view.rerender(<MessagePart part={{ ...part }} partKey="memo/0" />);
    expect(counter.serialised).toBe(afterOpen);

    // A changed field still renders: the counter is live.
    view.rerender(
      <MessagePart part={{ ...part, toolOutput: "src/b.ts:2: needle" }} partKey="memo/0" />,
    );
    expect(counter.serialised).toBe(afterOpen + 1);
    expect(screen.getByText("src/b.ts:2: needle")).toBeTruthy();
  });

  test("a text part still shows new content after a memoised re-render", () => {
    const part: NativeMessagePart = { type: "text", content: "first answer" };
    const view = renderPart(part, "text/0");
    expect(screen.getByText("first answer")).toBeTruthy();
    view.rerender(<MessagePart part={part} partKey="text/0" />);
    expect(screen.getByText("first answer")).toBeTruthy();
    view.rerender(
      <MessagePart part={{ type: "text", content: "second answer" }} partKey="text/0" />,
    );
    expect(screen.getByText("second answer")).toBeTruthy();
  });
});

test("expands a tool group through a memoised renderer supplied directly to the context", () => {
  renderInAppCommandScope(
    <NativeMessagePartRendererContext.Provider value={MessagePart}>
      <ToolGroupPart
        partKey="memo-renderer-group"
        part={{
          type: "tool-group",
          content: "",
          parts: ["git status", "git diff", "git log"].map((command) =>
            toolPart({ command }, { toolName: "Bash" }),
          ),
        }}
      />
    </NativeMessagePartRendererContext.Provider>,
  );
  const group = screen.getByRole("button", { name: /^Show 3 tool calls:/ });
  expect(group.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("git diff")).toBeTruthy();
});
