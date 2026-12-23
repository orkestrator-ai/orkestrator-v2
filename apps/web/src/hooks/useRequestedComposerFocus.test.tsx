import { afterEach, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { useRef } from "react";
import { composerFocusStore, requestComposerFocus } from "@/lib/native-interaction-navigation";
import { appCommandScope } from "@/lib/node-scope-slots";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useRequestedComposerFocus } from "./useRequestedComposerFocus";

function Composer({
  tabId,
  isActive,
  questionsTakeFocus,
}: {
  tabId: string;
  isActive: boolean;
  questionsTakeFocus?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useRequestedComposerFocus({
    environmentId: "env",
    tabId,
    isActive,
    focus: () => ref.current?.focus(),
    questionsTakeFocus,
  });
  return <textarea ref={ref} aria-label={tabId} />;
}

/** Two panes side by side, both on show; `focused` is the one that owns the keyboard. */
const panes = (focused: "a" | "b", questionsTakeFocus = false) => (
  <>
    <Composer tabId="a" isActive={focused === "a"} questionsTakeFocus={questionsTakeFocus} />
    <Composer tabId="b" isActive={focused === "b"} questionsTakeFocus={questionsTakeFocus} />
    <div role="dialog">
      <input aria-label="In a dialog" />
    </div>
  </>
);
const request = (tabId: string, interactionId?: string) =>
  act(() =>
    requestComposerFocus(appCommandScope(), { environmentId: "env", tabId, interactionId }),
  );
const frame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
const pending = () => appCommandStore(composerFocusStore).getState().target;
const field = (name: string) => screen.getByRole("textbox", { name });

afterEach(() => {
  cleanup();
  requestComposerFocus(appCommandScope(), null);
});

test("a tab already on show takes the keyboard once its pane is the focused one, and only once", async () => {
  const { rerender } = renderInAppCommandScope(panes("a"));
  field("a").focus();
  request("b");
  await frame();
  expect(document.activeElement).toBe(field("a"));
  rerender(panes("b"));
  await frame();
  expect(document.activeElement).toBe(field("b"));
  expect(pending()).toBeNull();

  field("a").focus();
  rerender(panes("a"));
  rerender(panes("b"));
  await frame();
  expect(document.activeElement).toBe(field("a"));
});

test("an open dialog keeps the keyboard", async () => {
  renderInAppCommandScope(panes("b"));
  field("In a dialog").focus();
  request("b");
  await frame();
  expect(document.activeElement).toBe(field("In a dialog"));
  expect(pending()).toBeNull();
});

test("a request that names a question is left to the question's card", async () => {
  const { rerender } = renderInAppCommandScope(panes("b", true));
  request("b", "ask-1");
  await frame();
  expect(document.activeElement).not.toBe(field("b"));
  // A tab whose questions have no card of their own takes it.
  rerender(panes("b"));
  await frame();
  expect(document.activeElement).toBe(field("b"));
});
