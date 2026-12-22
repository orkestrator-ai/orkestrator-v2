import { expect, test } from "bun:test";
import { createRef } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { formatDirectoryReference } from "@orkestrator/protocol/mention-references";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { persistedStates, PERSISTED_LAYOUT_VERSION } from "@/hooks/virtuoso-persisted-state";
import { ConversationBoundary } from "./ConversationBoundary";
import { NativeChatShell } from "./NativeChatShell";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";

test("a wider failure shows only recent text, retries once and leaves manual recovery available", () => {
  const timer = installControlledTimeout(2500);
  let broken = false;
  function Chat() {
    if (broken) throw new Error("failed update");
    return (
      <NativeChatShell
        agentLabel="Codex"
        platform="codex"
        isActive
        agentExpansionScope="sample"
        connectionState="connected"
        onRetry={() => {}}
        isLoading={false}
        elapsedSeconds={null}
        finalElapsedSeconds={null}
        centerCompose={false}
        composer={<textarea />}
        isAtBottom
        scrollToBottom={() => {}}
        scrollProps={{
          followOutput: () => false,
          atBottomStateChange: () => {},
          atBottomThreshold: 100,
          restoreStateFrom: undefined,
        }}
        virtuosoRef={createRef()}
        messages={[
          {
            id: "ask",
            role: "user",
            content: "Visible",
            parts: [
              {
                type: "text",
                content:
                  "Visible\n<orkestrator-system-instructions>private</orkestrator-system-instructions>",
              },
            ],
            createdAt: "2026-12-21",
          },
          {
            id: "ask-mention",
            role: "user",
            content: "",
            parts: [
              {
                type: "text",
                content: `Ask ${formatDirectoryReference(
                  "org/app-one",
                  "project",
                  { projectKey: "github.com/org/app-one", nodeIds: ["bk_hidden"] },
                  { name: "org/app-one", machines: ["Studio"] },
                )} now`,
              },
            ],
            createdAt: "2026-12-21",
          },
          {
            id: "answer",
            role: "assistant",
            content: "Answer",
            parts: [
              { type: "text", content: "Answer" },
              { type: "thinking", content: "hidden thinking" },
            ],
            createdAt: "2026-12-21",
          },
          // A provider's inline error row is assistant-shaped, but it is a
          // failure alert, not a reply: the fallback must not label it one.
          {
            id: "error-opencode-failed",
            role: "assistant",
            content: "Provider diagnostic 401",
            parts: [{ type: "text", content: "Provider diagnostic 401" }],
            createdAt: "2026-12-21",
          },
        ]}
      />
    );
  }
  const view = () => (
    <ConversationBoundary sessionKey="sample" loadingFallback={null}>
      <Chat />
    </ConversationBoundary>
  );
  try {
    const { rerender } = renderInAppCommandScope(view());
    persistedStates.set("sample", {
      layout: "test",
      version: PERSISTED_LAYOUT_VERSION,
      widthPx: 600,
      snapshot: { ranges: [], scrollTop: 50 },
      wantsStick: false,
      anchor: null,
    });
    broken = true;
    rerender(view());
    expect(persistedStates.has("sample")).toBe(false);
    expect(screen.getByText(/Restoring chat/)).toBeTruthy();
    expect(screen.getByText("Visible")).toBeTruthy();
    // The fallback shows plain text: the mention, with no Markdown escapes.
    expect(screen.getByText("Ask @org/app-one now")).toBeTruthy();
    expect(screen.getByText("Answer")).toBeTruthy();
    expect(screen.queryByText(/hidden thinking|private|Provider diagnostic/) === null).toBe(true);
    expect(screen.getAllByText("Coordinator")).toHaveLength(1);
    expect(screen.queryByRole("textbox") === null).toBe(true);
    act(() => {
      expect(timer.advance()).toBe(1);
    });
    expect(screen.getByText(/couldn’t be restored/)).toBeTruthy();
    timer.assertDrained();
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry view" }));
    expect(screen.getByRole("textbox")).toBeTruthy();
  } finally {
    cleanup();
    timer.restore();
  }
});

test("transient recovery remounts the view and switching conversations cancels retries", () => {
  const timer = installControlledTimeout(2500);
  let broken = true;
  function Chat() {
    if (broken) throw new Error("offline");
    return <div>Recovered</div>;
  }
  const view = (id: string) => (
    <ConversationBoundary key={id} sessionKey="sample" loadingFallback={null}>
      <Chat />
    </ConversationBoundary>
  );
  try {
    const { rerender } = renderInAppCommandScope(view("one"));
    broken = false;
    act(() => {
      expect(timer.advance()).toBe(1);
    });
    expect(screen.getByText("Recovered")).toBeTruthy();
    broken = true;
    rerender(view("two"));
    expect(timer.pendingCount()).toBe(1);
    broken = false;
    rerender(view("three"));
    timer.assertDrained();
  } finally {
    cleanup();
    timer.restore();
  }
});

test("a module failure retains the reload control without attempting to render again", () => {
  const timer = installControlledTimeout(2500);
  function Broken(): never {
    throw new Error("Failed to fetch dynamically imported module");
  }
  try {
    renderInAppCommandScope(
      <ConversationBoundary sessionKey="sample" loadingFallback={null}>
        <Broken />
      </ConversationBoundary>,
    );
    expect(screen.getByRole("button", { name: "Reload application" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry view" }) === null).toBe(true);
    timer.assertDrained();
  } finally {
    cleanup();
    timer.restore();
  }
});
