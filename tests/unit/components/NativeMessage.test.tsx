import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useEffect } from "react";
import type { NativeMessage as NativeMessageType } from "../../../apps/web/src/lib/chat/native-message-types";
import type { LegacyPayloadSummary } from "../../../apps/web/src/lib/backend/changes";
import { environmentChangeResourceKey } from "@orkestrator/protocol/change-resources";
import { mockWriteText } from "../../mocks/clipboard";
import { RichTranscriptScopeContext } from "../../../apps/web/src/lib/chat/rich-identity";
import {
  type CreateFileTabOptions,
  TerminalProvider,
  useTerminalContext,
} from "../../../apps/web/src/contexts/TerminalContext";

const mockOpenInBrowser = mock(async () => {});
const mockReadFileBase64 = mock(async () => "image-base64");
const mockReadContainerFileBase64 = mock(async () => "container-image-base64");
const mockPinTranscriptMedia = mock(async (input: Record<string, unknown>) => ({
  ...(input.thumbnail ? { thumbnail: true } : {}),
  status: "pinned" as const,
  capturedAt: "2026-03-07T12:00:01.000Z",
  sha256: "0".repeat(64),
  byteLength: 12,
  dataBase64: "pinned-base64",
}));
// Backend change commands. Legacy rows are measured by the backend; by default
// it has nothing to say, so rows show their path and raw output only.
const mockMeasureLegacyToolPayload = mock(
  async (_input: Record<string, unknown>): Promise<LegacyPayloadSummary | null> => null,
);
const mockGetToolChangePresentations = mock(async () => ({ presentations: {}, projections: {} }));
const mockGetChangeView = mock(async () => ({ kind: "deleted", resourceKey: "" }));
const mockGetChangeDiff = mock(async () => undefined);

mock.module("@/lib/backend", () => ({
  openInBrowser: mockOpenInBrowser,
  readContainerFileBase64: mockReadContainerFileBase64,
  readFileBase64: mockReadFileBase64,
  pinTranscriptMedia: mockPinTranscriptMedia,
  measureLegacyToolPayload: mockMeasureLegacyToolPayload,
  getToolChangePresentations: mockGetToolChangePresentations,
  getChangeView: mockGetChangeView,
  getChangeDiff: mockGetChangeDiff,
}));

/** A backend legacy-payload measurement with one file of the given rows. */
function legacySummary(
  additions: number,
  deletions: number,
  lines: Array<["add" | "remove" | "context", string]>,
): LegacyPayloadSummary {
  const exact = (value: number) => ({
    value,
    quality: "complete" as const,
    bound: "exact" as const,
  });
  return {
    provenanceLabelKey: "changes.provenance.legacy-payload",
    additions: exact(additions),
    deletions: exact(deletions),
    changedFiles: 1,
    contentLines: null,
    reasonKeys: [],
    files: [
      {
        pathId: "legacy",
        oldPathDisplay: null,
        newPathDisplay: null,
        status: "modified",
        fileKind: "text",
        bodyAvailability: "available",
        reasonKey: null,
        truncated: false,
        hunks: [
          {
            header: "@@ -1 +1 @@",
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: lines.map(([type, text]) => ({ type, text, oldLine: null, newLine: null })),
          },
        ],
      },
    ],
  };
}

import { NativeMessage } from "../../../apps/web/src/components/chat/NativeMessage";
import { clearImagePreviewCache } from "../../../apps/web/src/lib/chat/image-preview-cache";
import { normalizeClaudeMessagesForDisplay } from "../../../apps/web/src/lib/chat/native-message-adapters";
import { useMessagePartExpansionStore } from "../../../apps/web/src/stores/messagePartExpansionStore";
import { resetChangePartCachesForTests } from "../../../apps/web/src/components/chat/NativeMessage.change-parts";
import { NativeChangeScopeContext } from "../../../apps/web/src/components/chat/NativeMessage.change-scope";

function TerminalContextHarness({
  children,
  createFileTab,
}: {
  children: React.ReactNode;
  createFileTab?: (path: string, options?: CreateFileTabOptions) => void;
}) {
  return (
    <TerminalProvider>
      <ConfigureTerminalContext createFileTab={createFileTab} />
      {children}
    </TerminalProvider>
  );
}

function ConfigureTerminalContext({
  createFileTab,
}: {
  createFileTab?: (path: string, options?: CreateFileTabOptions) => void;
}) {
  const { setCreateFileTab } = useTerminalContext();

  useEffect(() => {
    setCreateFileTab(createFileTab ?? null);
    return () => setCreateFileTab(null);
  }, [createFileTab, setCreateFileTab]);

  return null;
}

function getClassTokens(element: Element | null | undefined): string[] {
  return element?.getAttribute("class")?.split(/\s+/).filter(Boolean) ?? [];
}

describe("NativeMessage", () => {
  afterEach(() => {
    cleanup();
    // Thinking expansion outlives unmount by design, so clear it between tests.
    useMessagePartExpansionStore.getState().reset();
    // So does the preview cache; a cached image would otherwise suppress the
    // backend read a later case asserts on.
    clearImagePreviewCache();
    mockOpenInBrowser.mockReset();
    mockOpenInBrowser.mockImplementation(async () => {});
    mockReadFileBase64.mockReset();
    mockReadFileBase64.mockImplementation(async () => "image-base64");
    mockReadContainerFileBase64.mockReset();
    mockReadContainerFileBase64.mockImplementation(async () => "container-image-base64");
    mockPinTranscriptMedia.mockClear();
    mockWriteText.mockReset();
    mockWriteText.mockImplementation(async () => {});
    mockMeasureLegacyToolPayload.mockReset();
    mockMeasureLegacyToolPayload.mockImplementation(async () => null);
    resetChangePartCachesForTests();
  });

  test("renders single newlines as visible line breaks in text parts", () => {
    const message: NativeMessageType = {
      id: "msg-line-breaks",
      role: "user",
      content: "First line\nSecond line\nThird line",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "First line\nSecond line\nThird line" }],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);
    const lineBreaks = container.querySelectorAll("br");

    expect(container.textContent).toContain("First line");
    expect(container.textContent).toContain("Second line");
    expect(container.textContent).toContain("Third line");
    expect(lineBreaks).toHaveLength(2);
  });

  test("truncates user prompts longer than 12 lines by default", () => {
    const content = Array.from({ length: 13 }, (_, index) => `Line ${index + 1}`).join("\n");
    const message: NativeMessageType = {
      id: "msg-long-user-prompt",
      role: "user",
      content,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const toggle = screen.getByRole("button", { name: "show more" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect((toggle.previousElementSibling as HTMLElement).style.maxHeight).toContain("12");

    fireEvent.click(toggle);

    const collapseToggle = screen.getByRole("button", { name: "show less" });
    expect(collapseToggle.getAttribute("aria-expanded")).toBe("true");
    expect((collapseToggle.previousElementSibling as HTMLElement).style.maxHeight).toBe("");

    fireEvent.click(collapseToggle);

    expect(screen.getByRole("button", { name: "show more" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  test("keeps an expanded user prompt open when its virtualized row remounts", () => {
    const content = Array.from({ length: 13 }, (_, index) => `Line ${index + 1}`).join("\n");
    const message: NativeMessageType = {
      id: "msg-long-user-prompt-remount",
      role: "user",
      content,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content }],
    };

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: "show more" }));
    first.unmount();

    renderInAppCommandScope(<NativeMessage message={message} />);

    const toggle = screen.getByRole("button", { name: "show less" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect((toggle.previousElementSibling as HTMLElement).style.maxHeight).toBe("");
  });

  test("does not add prompt truncation controls to short user or assistant messages", () => {
    const shortContent = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");
    const longContent = Array.from({ length: 13 }, (_, index) => `Line ${index + 1}`).join("\n");
    const shortUserMessage: NativeMessageType = {
      id: "msg-short-user-prompt",
      role: "user",
      content: shortContent,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "text",
          content: shortContent,
        },
      ],
    };
    const longAssistantMessage: NativeMessageType = {
      id: "msg-long-assistant-message",
      role: "assistant",
      content: longContent,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "text",
          content: longContent,
        },
      ],
    };

    const { rerender } = renderInAppCommandScope(<NativeMessage message={shortUserMessage} />);

    expect(screen.queryByRole("button", { name: "show more" }) === null).toBe(true);

    rerender(<NativeMessage message={longAssistantMessage} />);

    expect(screen.queryByRole("button", { name: "show more" }) === null).toBe(true);
  });

  test("truncates long fallback user content when no text parts are present", () => {
    const content = Array.from({ length: 13 }, (_, index) => `Fallback line ${index + 1}`).join(
      "\n",
    );
    const message: NativeMessageType = {
      id: "msg-long-user-fallback-prompt",
      role: "user",
      content,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const toggle = screen.getByRole("button", { name: "show more" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect((toggle.previousElementSibling as HTMLElement).style.maxHeight).toContain("12");
  });

  test("counts CRLF and CR line endings when truncating user prompts", () => {
    const crlfContent = Array.from({ length: 13 }, (_, index) => `CRLF line ${index + 1}`).join(
      "\r\n",
    );
    const crContent = Array.from({ length: 13 }, (_, index) => `CR line ${index + 1}`).join("\r");
    const crlfMessage: NativeMessageType = {
      id: "msg-crlf-user-prompt",
      role: "user",
      content: crlfContent,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: crlfContent }],
    };
    const crMessage: NativeMessageType = {
      id: "msg-cr-user-prompt",
      role: "user",
      content: crContent,
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: crContent }],
    };

    const { rerender } = renderInAppCommandScope(<NativeMessage message={crlfMessage} />);

    expect(screen.getByRole("button", { name: "show more" })).toBeTruthy();

    rerender(<NativeMessage message={crMessage} />);

    expect(screen.getByRole("button", { name: "show more" })).toBeTruthy();
  });

  test("renders user copy control below the bubble with the timestamp row", async () => {
    const message: NativeMessageType = {
      id: "msg-user-copy",
      role: "user",
      content: "Copy this user prompt",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "Copy this user prompt" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    const bubble = screen.getByText("Copy this user prompt").closest(".rounded-xl") as HTMLElement;
    expect(bubble.textContent).not.toContain("12:00");
    expect(bubble.className).toContain("[&_.prose_p]:my-2");
    expect(bubble.className).toContain("[&_.prose>:first-child]:mt-0");
    expect(bubble.className).toContain("[&_.prose>:last-child]:mb-0");
    expect(bubble.className).not.toContain("[&_.prose_p]:my-0");

    const copy = screen.getByRole("button", { name: "Copy text" });
    const actionRow = copy.parentElement?.parentElement?.parentElement;
    const classTokens = getClassTokens(actionRow);
    expect(classTokens).toContain("opacity-100");
    expect(classTokens).toContain("md:hover-fine:opacity-0");
    expect(classTokens).toContain("md:hover-fine:group-hover:opacity-100");
    expect(classTokens).toContain("md:hover-fine:focus-within:opacity-100");
    expect(actionRow?.textContent).toContain("12:00");

    fireEvent.click(copy);

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Copy this user prompt");
    });
  });

  test("renders separate metadata and copy controls for delayed Claude text blocks", async () => {
    const messages = normalizeClaudeMessagesForDisplay([
      {
        id: "claude-delayed-blocks",
        role: "assistant",
        content: "FirstSecond",
        createdAt: "2026-03-07T12:00:00.000Z",
        parts: [
          {
            type: "text",
            content: "First",
            createdAt: "2026-03-07T12:00:00.000Z",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
          },
          {
            type: "text",
            content: "Second",
            createdAt: "2026-03-07T12:02:01.000Z",
          },
        ],
      },
    ]);

    renderInAppCommandScope(
      <>
        {messages.map((message, index) => (
          <NativeMessage
            key={message.id}
            message={message}
            previousMessage={messages[index - 1]}
            assistantLabel="Claude"
          />
        ))}
      </>,
    );

    expect(screen.getAllByText("Claude", { exact: true })).toHaveLength(3);
    const copyButtons = screen.getAllByRole("button", { name: "Copy text" });
    expect(copyButtons).toHaveLength(2);

    fireEvent.click(copyButtons[1]!);
    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Second");
    });
  });

  test("opens markdown links through the system browser", () => {
    const message: NativeMessageType = {
      id: "msg-link",
      role: "assistant",
      content: "Read [the docs](https://example.com/docs).",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "Read [the docs](https://example.com/docs)." }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("link", { name: "the docs" }));

    expect(mockOpenInBrowser).toHaveBeenCalledWith("https://example.com/docs");
  });

  test("does not ask the system browser to open an empty markdown destination", () => {
    const message: NativeMessageType = {
      id: "msg-empty-link",
      role: "assistant",
      content: "Read [the missing destination]().",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "Read [the missing destination]()." }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const emptyLink = screen.getByText("the missing destination").closest("a");
    expect(emptyLink).toBeTruthy();
    fireEvent.click(emptyLink!);
    expect(mockOpenInBrowser).not.toHaveBeenCalled();
  });

  test("reports system-browser failures without throwing from link clicks", async () => {
    const logs = captureLogs();
    mockOpenInBrowser.mockImplementationOnce(async () => {
      throw new Error("browser unavailable");
    });
    const message: NativeMessageType = {
      id: "msg-link-error",
      role: "assistant",
      content: "Read [the docs](https://example.com/docs).",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "Read [the docs](https://example.com/docs)." }],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);
      fireEvent.click(screen.getByRole("link", { name: "the docs" }));

      await waitFor(() => {
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.chat",
            event: "message.link-open-failed",
            fields: expect.objectContaining({
              error: expect.objectContaining({ message: "browser unavailable" }),
            }),
          }),
        );
      });
      expect(logs.lines.join("\n")).not.toContain("example.com");
    } finally {
      logs.restore();
    }
  });

  test("preserves chronological order for interleaved text and tool parts", () => {
    const message: NativeMessageType = {
      id: "msg-chronological-order",
      role: "assistant",
      content: "First explanation. Then a tool call. Then more explanation.",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "text", content: "First explanation." },
        {
          type: "tool-invocation",
          content: "",
          toolName: "Read",
          toolArgs: { file_path: "/workspace/src/example.ts" },
          toolState: "success",
        },
        { type: "text", content: "More explanation after the tool call." },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);
    const renderedText = container.textContent ?? "";

    const firstTextIndex = renderedText.indexOf("First explanation.");
    const toolIndex = renderedText.indexOf("Read");
    const fileIndex = renderedText.indexOf("example.ts");
    const secondTextIndex = renderedText.indexOf("More explanation after the tool call.");

    expect(firstTextIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(firstTextIndex);
    expect(fileIndex).toBeGreaterThanOrEqual(toolIndex);
    expect(secondTextIndex).toBeGreaterThan(fileIndex);
  });

  test("uses uniform part spacing after subagents and for fallback text after tools", () => {
    const subagentMessage: NativeMessageType = {
      id: "msg-subagent-lead-in",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Lovelace",
          subagentId: "agent-1",
          subagentName: "Lovelace",
          subagentRole: "explorer",
          subagentActionCount: 1,
          toolState: "success",
          subagentActions: [
            {
              type: "tool-invocation",
              content: "exec_command",
              toolName: "exec_command",
              toolState: "success",
            },
            {
              type: "tool-result",
              content: "done",
            },
            {
              type: "text",
              content: "Child text after tool",
            },
          ],
        },
        { type: "text", content: "Top-level text after subagent" },
      ],
    };

    const { unmount } = renderInAppCommandScope(<NativeMessage message={subagentMessage} />);

    const topLevelText = screen.getByText("Top-level text after subagent");
    expect(topLevelText.closest(".prose")?.parentElement?.className).toContain(
      "[&_.prose>:first-child]:mt-0",
    );
    expect(topLevelText.closest(".prose")?.parentElement?.className).not.toContain("pt-2");

    fireEvent.click(screen.getByRole("button", { name: /lovelace/i }));
    const childText = screen
      .getAllByText("Child text after tool")
      .find((element) => element.closest(".prose"));
    expect(childText).toBeTruthy();
    expect(childText!.closest(".prose")?.parentElement?.className).toContain(
      "[&_.prose>:first-child]:mt-0",
    );
    expect(childText!.closest(".prose")?.parentElement?.className).not.toContain("pt-2");

    unmount();

    const fallbackMessage: NativeMessageType = {
      id: "msg-fallback-lead-in",
      role: "assistant",
      content: "Fallback text after tool",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Read",
          toolState: "success",
        },
        {
          type: "tool-result",
          content: "done",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={fallbackMessage} />);

    const fallbackText = screen.getByText("Fallback text after tool");
    expect(fallbackText.closest(".prose")?.parentElement?.className).toContain(
      "[&_.prose>:first-child]:mt-0",
    );
    expect(fallbackText.closest(".prose")?.parentElement?.className).not.toContain("pt-2");
  });

  test("renders system and error messages distinctly and shows continuation metadata", () => {
    const systemMessage: NativeMessageType = {
      id: "system-naming-1",
      role: "assistant",
      content: "Generated environment name",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [],
    };

    const { container, rerender } = renderInAppCommandScope(
      <NativeMessage message={systemMessage} />,
    );

    expect(screen.getByText("Generated environment name")).toBeTruthy();
    expect(container.querySelector(".italic")).toBeTruthy();
    expect(screen.queryByText("Assistant") === null).toBe(true);

    const errorMessage: NativeMessageType = {
      id: "error-session-1",
      role: "assistant",
      content: "Bridge unavailable",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [],
    };

    rerender(<NativeMessage message={errorMessage} />);

    expect(screen.getByText("Bridge unavailable")).toBeTruthy();
    // Error text uses the failure red; destructive is reserved for fills.
    expect(container.querySelector(".text-failure")).toBeTruthy();
    expect(screen.queryByText("Assistant") === null).toBe(true);

    const previousMessage: NativeMessageType = {
      id: "assistant-previous",
      role: "assistant",
      content: "Previous response",
      createdAt: "2026-03-07T12:00:15.000Z",
      parts: [{ type: "text", content: "Previous response" }],
    };
    const continuationMessage: NativeMessageType = {
      id: "assistant-continuation",
      role: "assistant",
      content: "Continuation response",
      createdAt: "2026-03-07T12:00:45.000Z",
      parts: [{ type: "text", content: "Continuation response" }],
    };

    rerender(
      <NativeMessage
        message={continuationMessage}
        previousMessage={previousMessage}
        assistantLabel="Worker"
      />,
    );

    expect(screen.getByText("Continuation response")).toBeTruthy();
    // A same-minute continuation still attributes its separately timestamped
    // block, so transcript metadata never presents the time by itself.
    expect(screen.getByText("Worker")).toBeTruthy();
  });

  test("eagerly loads a workspace image the agent read through a generic Read tool", async () => {
    const message: NativeMessageType = {
      id: "msg-image-read-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "/workspace/assets/layout.png" },
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    expect(screen.getByText("Image read")).toBeTruthy();
    const thumbnail = await screen.findByAltText("Thumbnail: layout.png");
    expect(mockReadContainerFileBase64).toHaveBeenCalledWith("container-1", "assets/layout.png");
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(thumbnail.getAttribute("src")).toBe("data:image/png;base64,container-image-base64");
  });

  test("keeps an unreadable absolute image path as a plain container tool row", () => {
    const message: NativeMessageType = {
      id: "msg-container-image-read-outside-workspace",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "/tmp/shot.png" },
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    expect(screen.queryByText("Image read") === null).toBe(true);
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("does not synthesize container previews for tilde or Windows image paths", () => {
    const message: NativeMessageType = {
      id: "msg-container-image-read-unsupported-paths",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "~/shot.png" },
        },
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "C:\\Users\\Ada\\shot.png" },
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    expect(screen.queryByText("Image read") === null).toBe(true);
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("drops a recovered preview whose host read the backend refuses", async () => {
    // `read_file_base64` is confined to workspace storage and will not traverse
    // a symbolic link, so an absolute path is not proof of a readable file. The
    // tool row must be what survives, not a red badge.
    mockReadFileBase64.mockImplementation(async () => {
      throw new Error("Invalid file path: file is outside Orkestrator workspace storage");
    });
    const message: NativeMessageType = {
      id: "msg-host-image-read-outside-worktree",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "/Users/ada/Downloads/outside.png" },
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    await waitFor(() => {
      expect(mockReadFileBase64).toHaveBeenCalledWith("/Users/ada/Downloads/outside.png");
    });
    await waitFor(() => {
      expect(screen.queryByText("Image read") === null).toBe(true);
    });
    expect(screen.queryByAltText(/Thumbnail:/) === null).toBe(true);
    expect(screen.queryByLabelText(/Open full image/) === null).toBe(true);
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    // The call itself is still reported; only the picture went away.
    expect(screen.getAllByText("Read").length > 0).toBe(true);
  });

  test("renders a provider-registered temp image read through its scoped detail", async () => {
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      fileDataUrl: "data:image/png;base64,registered-temp-image",
    }));
    const message: NativeMessageType = {
      id: "msg-host-image-read-registered-temp",
      role: "assistant",
      content: "",
      createdAt: "2026-09-17T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "/private/tmp/codex-view.png" },
          imageDetailRef: "registered-temp-preview",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} loadToolDetails={loadToolDetails} />);

    const thumbnail = await screen.findByAltText("Thumbnail: codex-view.png");
    expect(thumbnail.getAttribute("src")).toBe("data:image/png;base64,registered-temp-image");
    expect(loadToolDetails).toHaveBeenCalledWith("registered-temp-preview", true);
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("loads a host image from a Windows drive-letter path", async () => {
    const message: NativeMessageType = {
      id: "msg-host-windows-image",
      role: "user",
      content: "",
      createdAt: "2026-09-17T10:00:00.000Z",
      parts: [{ type: "file", content: "C:\\Users\\Ada\\AppData\\Local\\Temp\\shot.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(await screen.findByAltText("Thumbnail: shot.png")).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledWith(
      "C:\\Users\\Ada\\AppData\\Local\\Temp\\shot.png",
    );
  });

  test("does not re-read a recovered preview that already failed once", async () => {
    // The transcript is virtualized, so this row remounts every time the user
    // scrolls past it. Repeating a refused read on each pass is pure waste.
    mockReadFileBase64.mockImplementation(async () => {
      throw new Error("Invalid file path: file is outside Orkestrator workspace storage");
    });
    const message: NativeMessageType = {
      id: "msg-host-image-read-retry",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: "/Users/ada/Downloads/outside-twice.png" },
        },
      ],
    };

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    await waitFor(() => {
      expect(screen.queryByText("Image read") === null).toBe(true);
    });
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
    first.unmount();

    renderInAppCommandScope(<NativeMessage message={message} />);
    await waitFor(() => {
      expect(screen.queryByText("Image read") === null).toBe(true);
    });
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
  });

  test("keeps a first-class image row visible when its bytes cannot be read", async () => {
    // The counterpart to the case above: a transcript that reported the image
    // still names a real reference, so it keeps its row and its badge.
    mockReadFileBase64.mockImplementation(async () => {
      throw new Error("Invalid file path: file is outside Orkestrator workspace storage");
    });
    const message: NativeMessageType = {
      id: "msg-first-class-image-unreadable",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "image",
          content: "/tmp/reported.png",
          filename: "reported.png",
          fileUrl: "file:///tmp/reported.png",
          imageSource: "viewed",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(await screen.findByText("preview unavailable")).toBeTruthy();
    expect(screen.getByText("Image read")).toBeTruthy();
  });

  test("does not fetch a remote image read until the user opens it", async () => {
    const remote = "https://example.test/screens/remote.png";
    const message: NativeMessageType = {
      id: "msg-remote-image-read",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolState: "success",
          toolArgs: { file_path: remote },
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const tile = await screen.findByLabelText("Open full image: remote.png");
    // A model-supplied URL is a request to a host the user did not choose, so
    // nothing is fetched while the row merely sits in the transcript.
    expect(screen.queryByAltText(/Thumbnail:/) === null).toBe(true);
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();

    fireEvent.click(tile);

    const overlay = await screen.findByRole("dialog");
    expect(overlay.getAttribute("aria-label")).toBe("Image preview: remote.png");
    expect(screen.getByAltText("remote.png").getAttribute("src")).toBe(remote);
  });

  test("opens local image previews and closes the overlay with Escape", async () => {
    const message: NativeMessageType = {
      id: "msg-local-file-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/tmp/screenshot.png",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /screenshot\.png/i }));

    const image = await screen.findByAltText("screenshot.png");
    expect(mockReadFileBase64).toHaveBeenCalledWith("/tmp/screenshot.png");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,image-base64");

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByAltText("screenshot.png") === null).toBe(true);
    });
  });

  test("opens AVIF previews with the correct MIME type", async () => {
    const message: NativeMessageType = {
      id: "msg-local-avif-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/app-preview.AVIF" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /app-preview\.AVIF/i }));

    const image = await screen.findByAltText("app-preview.AVIF");
    expect(mockReadFileBase64).toHaveBeenCalledWith("/tmp/app-preview.AVIF");
    expect(image.getAttribute("src")).toBe("data:image/avif;base64,image-base64");
  });

  test("renders generated marked attachments without transport text and survives remount", async () => {
    const content = buildInitialPromptWithAttachmentReferences("Use these", [
      { name: "shot.png", path: "/tmp/shot.png" },
      { name: "notes.md", path: "/tmp/notes.md" },
    ]);
    const message: NativeMessageType = {
      id: "marked-ui",
      role: "user",
      content,
      createdAt: "2026-10-21T12:00:00Z",
      parts: [{ type: "text", content }],
    };
    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    for (const remount of [false, true]) {
      if (remount) {
        first.unmount();
        renderInAppCommandScope(<NativeMessage message={JSON.parse(JSON.stringify(message))} />);
      }
      expect(screen.getByText("Use these")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Open full image: shot.png" })).toHaveLength(1);
      expect(screen.getByRole("button", { name: /Preview file: notes.md/ })).toBeTruthy();
      expect(document.body.textContent).not.toContain("orkestrator-attachment-paths");
      expect(document.body.textContent).not.toContain("Attached files have been saved");
      expect(document.body.textContent).not.toContain("/tmp/");
    }
  });

  test("renders an OpenCode image carrier beside a marker-only document without a duplicate thumbnail", async () => {
    const content = buildInitialPromptWithAttachmentReferences("Use these", [
      { name: "opencode.png", path: "/workspace/opencode.png" },
      { name: "notes.md", path: "/workspace/notes.md" },
    ]);
    const message: NativeMessageType = {
      id: "opencode-marked-ui",
      role: "user",
      content,
      createdAt: "2026-10-21T12:00:00Z",
      parts: [
        { type: "text", content },
        {
          type: "image",
          imageSource: "attachment",
          content: "opencode.png",
          fileUrl: "data:image/png;base64,QUJD",
        },
      ],
    };
    renderInAppCommandScope(<NativeMessage message={message} />);
    expect(await screen.findByAltText("Thumbnail: opencode.png")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Open full image: opencode.png" })).toHaveLength(
      1,
    );
    expect(screen.getByRole("button", { name: /Preview file: notes.md/ })).toBeTruthy();
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("keeps a user image named through loading and decode failure, hiding the caption only after load", async () => {
    let resolveRead!: (value: string) => void;
    mockReadFileBase64.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const message: NativeMessageType = {
      id: "caption-states",
      role: "user",
      content: "",
      createdAt: "2026-10-21T12:00:00Z",
      parts: [{ type: "file", content: "/tmp/caption.png" }],
    };
    renderInAppCommandScope(<NativeMessage message={message} />);
    const tile = screen.getByRole("button", { name: "Open full image: caption.png" });
    expect(tile.textContent).toContain("caption.png");
    await waitFor(() => expect(tile.getAttribute("aria-busy")).toBe("true"));
    resolveRead("QUJD");
    const image = await screen.findByAltText("Thumbnail: caption.png");
    fireEvent.load(image);
    expect(tile.textContent).not.toContain("caption.png");
    fireEvent.error(image);
    expect(tile.textContent).toContain("caption.png");
    expect(tile.textContent).toContain("preview unavailable");
  });

  test("keeps the filename on an unreadable user image", async () => {
    mockReadFileBase64.mockRejectedValueOnce(new Error("Missing image"));
    const message: NativeMessageType = {
      id: "caption-read-error",
      role: "user",
      content: "",
      createdAt: "2026-10-21T12:00:00Z",
      parts: [{ type: "file", content: "/tmp/missing-caption.png" }],
    };
    renderInAppCommandScope(<NativeMessage message={message} />);
    expect(await screen.findByText("preview unavailable")).toBeTruthy();
    expect(screen.getByText("missing-caption.png")).toBeTruthy();
  });

  test("flows adjacent attachment previews and lets them wrap", () => {
    const message: NativeMessageType = {
      id: "msg-attachment-flow",
      role: "user",
      content: "Compare these screenshots",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "text", content: "Compare these screenshots" },
        { type: "file", content: "/tmp/first.png" },
        { type: "file", content: "/tmp/second.png" },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    const flow = container.querySelector('[data-message-attachment-flow="true"]');
    expect(flow).toBeTruthy();
    expect(getClassTokens(flow)).toContain("flex-wrap");
    expect(getClassTokens(flow)).toContain("w-full");
    expect(getClassTokens(flow)).toEqual(
      expect.arrayContaining(["flex", "min-w-0", "items-start", "gap-3"]),
    );

    const attachmentButtons = flow?.querySelectorAll("button") ?? [];
    expect(attachmentButtons).toHaveLength(2);
    for (const attachment of attachmentButtons) {
      expect(attachment.getAttribute("data-image-presentation")).toBe("thumbnail");
      expect(getClassTokens(attachment)).toEqual(
        expect.arrayContaining(["max-w-full", "shrink-0"]),
      );
    }
  });

  test("keeps separated attachment flows around interleaved text", () => {
    const message: NativeMessageType = {
      id: "msg-separated-attachment-flows",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "file", content: "/tmp/before.png" },
        { type: "text", content: "Explain the difference" },
        { type: "file", content: "/tmp/after.png" },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    const flows = Array.from(container.querySelectorAll('[data-message-attachment-flow="true"]'));
    expect(flows).toHaveLength(2);
    expect(flows[0]?.querySelectorAll("button")).toHaveLength(1);
    expect(flows[1]?.querySelectorAll("button")).toHaveLength(1);

    const text = screen.getByText("Explain the difference");
    expect(flows[0]!.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text.compareDocumentPosition(flows[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("reopens a cached local image preview without reading the file again", async () => {
    const message: NativeMessageType = {
      id: "msg-cached-local-file-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/cached.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    const attachment = screen.getByRole("button", { name: /cached\.png/i });

    fireEvent.click(attachment);
    await screen.findByAltText("cached.png");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByAltText("cached.png") === null).toBe(true));

    fireEvent.click(attachment);

    expect(await screen.findByAltText("cached.png")).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
  });

  test("closes image previews from the backdrop and close button but not the image panel", async () => {
    // The shared gallery is a modal dialog: the image sits on its own panel
    // (the pan/zoom stage) inside the dialog content, the backdrop is the
    // dialog overlay, and the close control is a labelled toolbar button.
    const message: NativeMessageType = {
      id: "msg-overlay-controls",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/overlay.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    const attachment = screen.getByRole("button", { name: /overlay\.png/i });
    fireEvent.click(attachment);

    let image = await screen.findByAltText("overlay.png");
    const panel = image.parentElement as HTMLElement;
    fireEvent.pointerDown(panel);
    fireEvent.click(panel);
    fireEvent.click(image);
    expect(screen.getByAltText("overlay.png")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Image preview: overlay.png" })).toBeTruthy();

    const backdrop = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement;
    expect(backdrop).toBeTruthy();
    expect(backdrop.contains(image)).toBe(false);
    // Radix completes an outside press on the click that follows pointerdown.
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    await waitFor(() => expect(screen.queryByAltText("overlay.png") === null).toBe(true));

    fireEvent.click(attachment);
    image = await screen.findByAltText("overlay.png");
    const closeButton = screen.getByRole("button", { name: "Close image preview" });
    // The control is not nested inside another clickable element.
    expect(closeButton.parentElement?.closest("button") === null).toBe(true);
    fireEvent.click(closeButton);
    await waitFor(() => expect(screen.queryByAltText("overlay.png") === null).toBe(true));
    // Reopening reused the cached bytes.
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
  });

  test("offers non-image attachments as a preview that reads nothing until opened", async () => {
    // Non-image files used to be a disabled row. They now open a MIME-aware
    // preview; the protected invariant is unchanged: rendering the transcript
    // performs no file read, and only an explicit open reads the file, once.
    mockReadFileBase64.mockImplementation(async () => btoa("plain notes"));
    const message: NativeMessageType = {
      id: "msg-text-attachment",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/notes.txt" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const attachment = screen.getByRole("button", { name: "Preview file: notes.txt (Text)" });
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
    // Not an image: no image gallery entry point.
    expect(screen.queryByRole("button", { name: /Open full image/ }) === null).toBe(true);

    fireEvent.click(attachment);

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(await screen.findByText("plain notes")).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
    expect(mockReadFileBase64).toHaveBeenCalledWith("/tmp/notes.txt");
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
  });

  test("loads safe container image previews through the container reader", async () => {
    const message: NativeMessageType = {
      id: "msg-container-file-preview",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/workspace/.orkestrator/clipboard/screenshot.png",
          fileUrl: "/workspace/.orkestrator/clipboard/screenshot.png",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    fireEvent.click(screen.getByRole("button", { name: /screenshot\.png/i }));

    const image = await screen.findByAltText("screenshot.png");
    expect(mockReadContainerFileBase64).toHaveBeenCalledWith(
      "container-1",
      ".orkestrator/clipboard/screenshot.png",
    );
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(image.getAttribute("src")).toBe("data:image/png;base64,container-image-base64");
  });

  test("keeps decoded file URLs inside the container trust boundary", async () => {
    const message: NativeMessageType = {
      id: "msg-container-file-url-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/workspace/screen shots/shot.png",
          fileUrl: "file:///workspace/screen%20shots/shot.png",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);
    fireEvent.click(screen.getByRole("button", { name: /shot\.png/i }));

    await screen.findByAltText("shot.png");
    expect(mockReadContainerFileBase64).toHaveBeenCalledWith(
      "container-1",
      "screen shots/shot.png",
    );
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("rejects a container file URL that resolves outside the workspace", async () => {
    const logs = captureLogs();
    const message: NativeMessageType = {
      id: "msg-container-unsafe-file-url",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/workspace/safe-looking.png",
          fileUrl: "file:///etc/secret.png",
        },
      ],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);
      fireEvent.click(screen.getByRole("button", { name: /safe-looking\.png/i }));

      await waitFor(() => expect(screen.getByText("preview unavailable")).toBeTruthy());
      expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
      expect(mockReadFileBase64).not.toHaveBeenCalled();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.chat",
          event: "image-preview.load-failed",
          fields: expect.objectContaining({ hasPath: true, hasFileUrl: true }),
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("secret.png");
      expect(logs.lines.join("\n")).not.toContain("safe-looking.png");
    } finally {
      logs.restore();
    }
  });

  test("rejects the workspace directory itself as a container image path", async () => {
    const logs = captureLogs();
    const message: NativeMessageType = {
      id: "msg-container-workspace-root",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/workspace", fileUrl: "preview.png" }],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);
      fireEvent.click(screen.getByRole("button", { name: /workspace/i }));

      // Only the file URL's name suggests an image. A hint that cannot be read
      // falls back to a plain file chip rather than a broken image.
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Preview file: workspace (File)" })).toBeTruthy(),
      );
      expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
      expect(mockReadFileBase64).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  test("does not fall back to host file reads for unsafe container image paths", async () => {
    const logs = captureLogs();
    const message: NativeMessageType = {
      id: "msg-unsafe-container-file-preview",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/etc/passwd.png",
          fileUrl: "/etc/passwd.png",
        },
      ],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

      fireEvent.click(screen.getByRole("button", { name: /passwd\.png/i }));

      await waitFor(() => {
        expect(screen.getByText("preview unavailable")).toBeTruthy();
      });
      expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
      expect(mockReadFileBase64).not.toHaveBeenCalled();
      expect(screen.queryByAltText("passwd.png") === null).toBe(true);
    } finally {
      logs.restore();
    }
  });

  test("rejects traversal and control-character variants in container image paths", async () => {
    const logs = captureLogs();
    const unsafePaths = [
      "../secrets.png",
      "/workspace/../secrets.png",
      "/workspace\\..\\secrets.png",
      "/workspace//etc/passwd.png",
      "/workspace/\\etc\\secrets.png",
      "/workspace/C:\\Users\\Ada\\secrets.png",
      "C:\\Users\\Ada\\secrets.png",
      "\\etc\\secrets.png",
      "\\\\server\\share\\secrets.png",
      "/workspace/bad\0name.png",
      "/workspace/bad\nname.png",
      "/workspace/bad\rname.png",
    ];

    try {
      for (const [index, unsafePath] of unsafePaths.entries()) {
        const message: NativeMessageType = {
          id: `msg-unsafe-container-variant-${index}`,
          role: "assistant",
          content: "",
          createdAt: "2026-03-07T12:00:00.000Z",
          parts: [{ type: "file", content: unsafePath }],
        };
        const { container, unmount } = renderInAppCommandScope(
          <NativeMessage message={message} containerId="container-1" />,
        );

        fireEvent.click(container.querySelector("button") as HTMLButtonElement);
        await waitFor(() => {
          expect(container.textContent).toContain("preview unavailable");
        });
        unmount();
      }

      expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
      expect(mockReadFileBase64).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  test("opens data URL and remote image previews without local file reads", async () => {
    const dataUrl = "data:image/png;base64,inline-image";
    const dataUrlMessage: NativeMessageType = {
      id: "msg-data-url-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "inline.png",
          fileUrl: dataUrl,
        },
      ],
    };

    const { rerender } = renderInAppCommandScope(<NativeMessage message={dataUrlMessage} />);

    fireEvent.click(screen.getByRole("button", { name: /inline\.png/i }));

    const inlineImage = await screen.findByAltText("inline.png");
    expect(inlineImage.getAttribute("src")).toBe(dataUrl);
    expect(mockReadFileBase64).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByAltText("inline.png") === null).toBe(true);
    });

    const remoteUrl = "https://example.com/remote.webp";
    const remoteMessage: NativeMessageType = {
      id: "msg-remote-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "remote.webp",
          fileUrl: remoteUrl,
        },
      ],
    };

    rerender(<NativeMessage message={remoteMessage} />);

    fireEvent.click(screen.getByRole("button", { name: /remote\.webp/i }));

    const remoteImage = await screen.findByAltText("remote.webp");
    expect(remoteImage.getAttribute("src")).toBe(remoteUrl);
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("opens HTTP image previews without local file reads", async () => {
    const remoteUrl = "http://example.com/remote.gif";
    const message: NativeMessageType = {
      id: "msg-http-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "remote.gif", fileUrl: remoteUrl }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /remote\.gif/i }));

    const image = await screen.findByAltText("remote.gif");
    expect(image.getAttribute("src")).toBe(remoteUrl);
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
  });

  test("does not load a remote user image until the user opens it", async () => {
    const remoteUrl = "https://attacker.example/tracker.png";
    const message: NativeMessageType = {
      id: "msg-remote-user-preview",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "tracker.png", fileUrl: remoteUrl }],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.querySelector(`img[src="${remoteUrl}"]`) === null).toBe(true);
    expect(screen.getByText("tracker.png")).toBeTruthy();
    expect(mockReadFileBase64).not.toHaveBeenCalled();
    expect(mockReadContainerFileBase64).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open full image: tracker.png",
      }),
    );

    expect(
      await screen.findByRole("dialog", {
        name: "Image preview: tracker.png",
      }),
    ).toBeTruthy();
    expect(document.querySelectorAll(`img[src="${remoteUrl}"]`)).toHaveLength(2);
  });

  test("decodes percent-encoded Unix paths from file URLs", async () => {
    const message: NativeMessageType = {
      id: "msg-unix-file-url-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "error #1.png",
          fileUrl: "file:///tmp/screen%20shots/error%20%231.png",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /error #1\.png/i }));

    await screen.findByAltText("error #1.png");
    expect(mockReadFileBase64).toHaveBeenCalledWith("/tmp/screen shots/error #1.png");
  });

  test("reads decoded local image paths from file URLs", async () => {
    const windowsFileUrlMessage: NativeMessageType = {
      id: "msg-windows-file-url-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "windows-shot.png",
          fileUrl: "file:///C:/Users/Ada/Pictures/windows-shot.png",
        },
      ],
    };

    const { rerender } = renderInAppCommandScope(<NativeMessage message={windowsFileUrlMessage} />);

    fireEvent.click(screen.getByRole("button", { name: /windows-shot\.png/i }));

    await screen.findByAltText("windows-shot.png");
    expect(mockReadFileBase64).toHaveBeenCalledWith("C:/Users/Ada/Pictures/windows-shot.png");

    mockReadFileBase64.mockClear();

    const uncFileUrlMessage: NativeMessageType = {
      id: "msg-unc-file-url-preview",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "network-shot.png",
          fileUrl: "file://server/share/folder/network-shot.png",
        },
      ],
    };

    rerender(<NativeMessage message={uncFileUrlMessage} />);

    fireEvent.click(screen.getByRole("button", { name: /network-shot\.png/i }));

    await screen.findByAltText("network-shot.png");
    expect(mockReadFileBase64).toHaveBeenCalledWith("//server/share/folder/network-shot.png");
  });

  test("falls back to absolute attachment paths for malformed local file URLs", async () => {
    const malformedUrls = ["file:///tmp/bad%ZZ.png", "file://[invalid-host]/bad.png"];

    for (const [index, fileUrl] of malformedUrls.entries()) {
      const path = `/tmp/fallback-${index}.png`;
      const message: NativeMessageType = {
        id: `msg-malformed-file-url-${index}`,
        role: "assistant",
        content: "",
        createdAt: "2026-03-07T12:00:00.000Z",
        parts: [{ type: "file", content: path, fileUrl }],
      };
      const { unmount } = renderInAppCommandScope(<NativeMessage message={message} />);

      fireEvent.click(
        screen.getByRole("button", {
          name: new RegExp(`fallback-${index}`),
        }),
      );
      await screen.findByAltText(`fallback-${index}.png`);
      expect(mockReadFileBase64).toHaveBeenLastCalledWith(path);
      unmount();
    }

    expect(mockReadFileBase64).toHaveBeenCalledTimes(malformedUrls.length);
  });

  test("shows an error for a relative local image without a container", async () => {
    const logs = captureLogs();
    const message: NativeMessageType = {
      id: "msg-relative-local-image",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "screenshots/relative.png" }],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);
      fireEvent.click(screen.getByRole("button", { name: /relative\.png/i }));

      await waitFor(() => expect(screen.getByText("preview unavailable")).toBeTruthy());
      expect(mockReadFileBase64).not.toHaveBeenCalled();
      expect(mockReadContainerFileBase64).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  test("shows an error state when local image preview loading fails", async () => {
    const logs = captureLogs();
    mockReadFileBase64.mockImplementationOnce(async () => {
      throw new Error("not found");
    });
    const message: NativeMessageType = {
      id: "msg-file-preview-error",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "file",
          content: "/tmp/missing.png",
        },
      ],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);

      fireEvent.click(screen.getByRole("button", { name: /missing\.png/i }));

      await waitFor(() => {
        expect(screen.getByText("preview unavailable")).toBeTruthy();
      });
      expect(mockReadFileBase64).toHaveBeenCalledWith("/tmp/missing.png");
      expect(screen.queryByAltText("missing.png") === null).toBe(true);
    } finally {
      logs.restore();
    }
  });

  test("retries a failed local image preview read", async () => {
    const logs = captureLogs();
    mockReadFileBase64
      .mockImplementationOnce(async () => {
        throw new Error("transient read failure");
      })
      .mockImplementationOnce(async () => "retry-base64");
    const message: NativeMessageType = {
      id: "msg-file-preview-retry",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/retry.png" }],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);
      const trigger = screen.getByRole("button", { name: /retry\.png/i });

      fireEvent.click(trigger);
      await waitFor(() => expect(screen.getByText("preview unavailable")).toBeTruthy());

      fireEvent.click(trigger);
      const image = await screen.findByAltText("retry.png");
      expect(image.getAttribute("src")).toBe("data:image/png;base64,retry-base64");
      expect(screen.queryByText("preview unavailable") === null).toBe(true);
      expect(mockReadFileBase64).toHaveBeenCalledTimes(2);
    } finally {
      logs.restore();
    }
  });

  test("opens a legacy edit's current file diff only as an explicit action", async () => {
    const createFileTab = mock(() => {});
    const message: NativeMessageType = {
      id: "msg-edit-diff",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/example.ts",
            before: "const value = 1;",
            after: "const value = 2;",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <NativeChangeScopeContext.Provider value={{ environmentId: "env-1" }}>
        <TerminalContextHarness createFileTab={createFileTab}>
          <NativeMessage message={message} />
        </TerminalContextHarness>
      </NativeChangeScopeContext.Provider>,
    );

    const editTrigger = screen.getByRole("button", { name: /edit/i });
    expect(editTrigger.parentElement?.className).toContain("my-0");

    fireEvent.click(editTrigger);
    // A legacy row has no historical identity, so it never opens today's file
    // as if it were the tool's change; the current file is a separate action.
    expect(screen.queryByTitle("Open diff in new tab") === null).toBe(true);
    fireEvent.click(screen.getByTitle("Open current file diff"));

    expect(createFileTab).toHaveBeenCalledWith("/workspace/src/example.ts", {
      isDiff: true,
      changeDiff: {
        kind: "live",
        resourceKey: environmentChangeResourceKey("env-1"),
        path: "/workspace/src/example.ts",
        title: "example.ts (current)",
      },
    });
    await waitFor(() => expect(mockMeasureLegacyToolPayload).toHaveBeenCalledTimes(1));
  });

  test.each([
    ["the file-tab callback is unavailable", "/workspace/src/example.ts", undefined],
    ["the diff has no file path", undefined, mock(() => {})],
  ])("omits the edit pop-outs when %s", (_reason, filePath, createFileTab) => {
    const message: NativeMessageType = {
      id: `msg-edit-no-popout-${filePath ? "callback" : "path"}`,
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            ...(filePath ? { filePath } : {}),
            before: "before",
            after: "after",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <NativeChangeScopeContext.Provider value={{ environmentId: "env-1" }}>
        <TerminalContextHarness createFileTab={createFileTab}>
          <NativeMessage message={message} />
        </TerminalContextHarness>
      </NativeChangeScopeContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));

    expect(screen.queryByTitle("Open diff in new tab") === null).toBe(true);
    expect(screen.queryByTitle("Open current file diff") === null).toBe(true);
    if (createFileTab) {
      expect(createFileTab).not.toHaveBeenCalled();
    }
  });

  test("renders edit tool labels through the shared display-name helper", () => {
    const message: NativeMessageType = {
      id: "msg-edit-display-label",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/example.ts",
            before: "const value = 1;",
            after: "const value = 2;",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    expect(screen.getByRole("button", { name: /edit/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /example\.ts/i })).toBeTruthy();
  });

  test("renders backend hunks for a recorded diff and routes payload-less edits to the generic row", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async () =>
      legacySummary(1, 1, [
        ["remove", "old"],
        ["add", "new"],
      ]),
    );
    const diff = "--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new";
    const unifiedDiffMessage: NativeMessageType = {
      id: "msg-edit-unified-diff",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: { filePath: "/workspace/src/example.ts", diff },
        },
      ],
    };

    const { rerender } = renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={unifiedDiffMessage} />
      </TerminalContextHarness>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /edit example\.ts \+1 -1 success/i }),
    );
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Edit",
      filePath: "/workspace/src/example.ts",
      diff,
    });
    expect(screen.getByText("-old")).toBeTruthy();
    expect(screen.getByText("+new")).toBeTruthy();

    const rawOutputMessage: NativeMessageType = {
      id: "msg-edit-raw-output",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolOutput: "Applied patch without a diff preview",
        },
      ],
    };

    rerender(
      <TerminalContextHarness>
        <NativeMessage message={rawOutputMessage} />
      </TerminalContextHarness>,
    );

    // No diff payload and no backend presentation: the tool name alone does
    // not make an edit card.
    fireEvent.click(screen.getByRole("button", { name: /edit success/i }));
    expect(screen.getByText("Applied patch without a diff preview")).toBeTruthy();
    expect(screen.queryByText("Unknown file") === null).toBe(true);

    const errorOnlyMessage: NativeMessageType = {
      id: "msg-edit-error-only",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "failure",
          toolError: "Patch failed to apply",
        },
      ],
    };

    rerender(
      <TerminalContextHarness>
        <NativeMessage message={errorOnlyMessage} />
      </TerminalContextHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: /edit failure/i }));
    expect(screen.getByText("Patch failed to apply")).toBeTruthy();
  });

  test("shows no client numbers for counts-only metadata without a payload", () => {
    const message: NativeMessageType = {
      id: "msg-edit-precomputed-stats",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/stats.ts",
            additions: 7,
            deletions: 3,
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    // Without a payload or a backend presentation this is a generic row; the
    // provider's own counts are not chosen by the client.
    const trigger = screen.getByRole("button", { name: /edit success/i });
    expect(trigger.textContent).not.toContain("+7");
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    expect(mockMeasureLegacyToolPayload).not.toHaveBeenCalled();
  });

  test("sends one-sided legacy payloads to the backend as recorded", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async (input: Record<string, unknown>) =>
      input.filePath === "/workspace/src/deleted.ts"
        ? legacySummary(0, 1, [["remove", "removed only"]])
        : legacySummary(1, 0, [["add", "created only"]]),
    );
    const message: NativeMessageType = {
      id: "msg-edit-one-sided-diffs",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/deleted.ts",
            before: "removed only",
          },
        },
        {
          type: "tool-invocation",
          content: "",
          toolName: "Write",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/created.ts",
            after: "created only",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /edit deleted\.ts \+0 -1 success/i }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /write created\.ts \+1 -0 success/i }),
    );

    expect(screen.getByText("-removed only")).toBeTruthy();
    expect(screen.getByText("+created only")).toBeTruthy();
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Edit",
      filePath: "/workspace/src/deleted.ts",
      before: "removed only",
    });
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Write",
      filePath: "/workspace/src/created.ts",
      after: "created only",
    });
  });

  test("keeps empty sides as recorded content for the backend to interpret", async () => {
    const message: NativeMessageType = {
      id: "msg-edit-empty-boundaries",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Write",
          toolState: "success",
          toolDiff: { filePath: "/workspace/created.ts", before: "", after: "created" },
        },
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: { filePath: "/workspace/empty.ts", before: "", after: "" },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );
    // Whether a write's empty `before` means "no prior state" is the backend
    // adapter's call; the client forwards it unchanged.
    await waitFor(() => expect(mockMeasureLegacyToolPayload).toHaveBeenCalledTimes(2));
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Write",
      filePath: "/workspace/created.ts",
      before: "",
      after: "created",
    });
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Edit",
      filePath: "/workspace/empty.ts",
      before: "",
      after: "",
    });
  });

  test("sends every recorded field and renders whatever the backend selected", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async () =>
      legacySummary(0, 0, [["context", "diff metadata without plus or minus markers"]]),
    );
    const message: NativeMessageType = {
      id: "msg-edit-metadata-fallback",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/fallback.ts",
            diff: "diff metadata without plus or minus markers",
            before: "old fallback",
            after: "new fallback",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );
    await waitFor(() => expect(mockMeasureLegacyToolPayload).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /edit fallback\.ts/i }));

    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
      toolName: "Edit",
      filePath: "/workspace/src/fallback.ts",
      before: "old fallback",
      after: "new fallback",
      diff: "diff metadata without plus or minus markers",
    });
    expect(await screen.findByText("diff metadata without plus or minus markers")).toBeTruthy();
    expect(screen.queryByText("-old fallback") === null).toBe(true);
  });

  test("does not forward an empty provider diff string", async () => {
    // An empty `diff` is a patch field the provider never filled in, not a
    // provider asserting "nothing changed".
    const message: NativeMessageType = {
      id: "msg-edit-empty-diff",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/empty.ts",
            diff: "",
            before: "old empty",
            after: "new empty",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    await waitFor(() =>
      expect(mockMeasureLegacyToolPayload).toHaveBeenCalledWith({
        toolName: "Edit",
        filePath: "/workspace/src/empty.ts",
        before: "old empty",
        after: "new empty",
      }),
    );
  });

  test("renders a non-edit tool carrying only an empty diff as a generic tool row", () => {
    // `hasRenderableDiff` gates the edit treatment. An empty diff string must
    // not pull a search tool into the diff renderer.
    const message: NativeMessageType = {
      id: "msg-search-empty-diff",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Search for references",
          toolName: "search",
          toolState: "success",
          toolDiff: { filePath: "/workspace/src/looked-at.ts", diff: "" },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    expect(screen.queryByRole("button", { name: /edit looked-at\.ts/i }) === null).toBe(true);
    expect(screen.getByText(/^search$/i)).toBeTruthy();
  });

  test("measures a legacy payload once per distinct value, not per object identity", async () => {
    // Normalization rebuilds every part object on each streaming frame, so the
    // request is keyed on the fields it sends. A new object with identical
    // values must not ask again, and changed values must.
    mockMeasureLegacyToolPayload.mockImplementation(async (input: Record<string, unknown>) =>
      legacySummary(1, 1, [
        ["remove", String(input.before)],
        ["add", String(input.after)],
      ]),
    );
    const buildMessage = (before: string, after: string): NativeMessageType => ({
      id: "msg-edit-value-deps",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          // A fresh object every call, exactly as a streaming frame produces.
          toolDiff: { filePath: "/workspace/src/deps.ts", before, after },
        },
      ],
    });

    const { rerender } = renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={buildMessage("first old", "first new")} />
      </TerminalContextHarness>,
    );
    fireEvent.click(screen.getByRole("button", { name: /edit deps\.ts/i }));
    expect(await screen.findByText("-first old")).toBeTruthy();
    expect(screen.getByText("+first new")).toBeTruthy();

    rerender(
      <TerminalContextHarness>
        <NativeMessage message={buildMessage("first old", "first new")} />
      </TerminalContextHarness>,
    );
    expect(screen.getByText("-first old")).toBeTruthy();
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledTimes(1);

    rerender(
      <TerminalContextHarness>
        <NativeMessage message={buildMessage("second old", "second new")} />
      </TerminalContextHarness>,
    );
    expect(await screen.findByText("-second old")).toBeTruthy();
    expect(screen.getByText("+second new")).toBeTruthy();
    expect(screen.queryByText("-first old") === null).toBe(true);
    expect(mockMeasureLegacyToolPayload).toHaveBeenCalledTimes(2);
  });

  test("disables path-only edit rows that have nothing to expand", () => {
    const createFileTab = mock(() => {});
    const message: NativeMessageType = {
      id: "msg-edit-no-details",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: { filePath: "/workspace/src/no-details.ts" },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness createFileTab={createFileTab}>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    expect(
      (
        screen.getByRole("button", {
          name: /edit success/i,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(screen.queryByTitle("Open diff in new tab") === null).toBe(true);
    expect(createFileTab).not.toHaveBeenCalled();
  });

  test("shows shell commands in collapsed Claude Bash tool rows", () => {
    const message: NativeMessageType = {
      id: "msg-claude-bash-command-summary",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolTitle: "Bash",
          toolArgs: {
            command: "pwd && rg --files | head -200",
          },
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", {
      name: /Run Command pwd && rg --files \| head -200 success/i,
    });
    expect(trigger).toBeTruthy();
    expect(screen.queryByText("Bash") === null).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByText("$ pwd && rg --files | head -200")).toBeTruthy();
  });

  test("shows search, URL, and query arguments in collapsed generic tool rows", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-summaries",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Glob",
          toolName: "Glob",
          toolArgs: { pattern: "src/**/*.tsx" },
          toolState: "success",
        },
        {
          type: "tool-invocation",
          content: "Grep",
          toolName: "Grep",
          toolArgs: { regex: "TODO|FIXME" },
          toolState: "success",
        },
        {
          type: "tool-invocation",
          content: "WebFetch",
          toolName: "WebFetch",
          toolArgs: { url: "https://docs.example.com/reference" },
          toolState: "success",
        },
        {
          type: "tool-invocation",
          content: "WebFetch",
          toolName: "WebFetch",
          toolArgs: { url: "not a valid url" },
          toolState: "failure",
        },
        {
          type: "tool-invocation",
          content: "WebSearch",
          toolName: "WebSearch",
          toolArgs: { query: "react suspense testing" },
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /^Show 5 tool calls:/ }));

    expect(screen.getByRole("button", { name: /glob src\/\*\*\/\*\.tsx success/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /grep todo\|fixme success/i })).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /webfetch docs\.example\.com success/i,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /webfetch not a valid url failure/i,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /websearch react suspense testing success/i,
      }),
    ).toBeTruthy();
  });

  test("renders task-list thinking parts as collapsible activity", () => {
    const message: NativeMessageType = {
      id: "msg-thinking-task-list",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "thinking",
          content: "- [ ] Review diff\n- [x] Run tests",
        },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", { name: /thinking task list/i });
    expect(trigger).toBeTruthy();

    fireEvent.click(trigger);

    expect(screen.getByText("Review diff")).toBeTruthy();
    expect(screen.getByText("Run tests")).toBeTruthy();
    expect(container.querySelectorAll("[data-task-list-icon]")).toHaveLength(2);
    expect(container.querySelector("[data-task-list-icon][data-state='checked']")).toBeTruthy();
    expect(container.querySelector("[data-task-list-icon][data-state='unchecked']")).toBeTruthy();
  });

  test("normalizes away empty thinking without leaving an activity shell", () => {
    const message: NativeMessageType = {
      id: "msg-empty-thinking",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "thinking", content: "" },
        { type: "thinking", content: "  \n\t " },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.queryByRole("button", { name: /thinking/i }) === null).toBe(true);
    expect(container.querySelector(".border-zinc-700\\/70") === null).toBe(true);
  });

  test("renders no control for an empty nested thinking update", () => {
    const message: NativeMessageType = {
      id: "msg-empty-nested-thinking",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Reviewer",
          subagentId: "empty-thinking-agent",
          toolState: "pending",
          subagentActions: [{ type: "thinking", content: "  \n\t " }],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    const buttonCount = screen.getAllByRole("button").length;
    fireEvent.click(screen.getByRole("button", { name: /reviewer active/i }));

    expect(screen.getAllByRole("button")).toHaveLength(buttonCount);
  });

  test("does not render a shell for an empty tool group", () => {
    const message: NativeMessageType = {
      id: "msg-empty-tool-group",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "text", content: "Before tools" },
        { type: "tool-group", content: "", parts: [] },
        { type: "text", content: "After tools" },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Before tools")).toBeTruthy();
    expect(screen.getByText("After tools")).toBeTruthy();
    expect(container.querySelector(".border-zinc-700\\/70") === null).toBe(true);
  });

  test("uses Response when the latest task text update is empty", () => {
    const message: NativeMessageType = {
      id: "msg-empty-task-text",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "task-group",
          content: "Agent",
          task: {
            type: "tool-invocation",
            content: "Agent",
            toolName: "Agent",
            toolState: "pending",
          },
          childTools: [{ type: "text", content: "  \n\t " }],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Response")).toBeTruthy();
    expect(screen.queryByText("Waiting for activity.") === null).toBe(true);
  });

  test("renders transcript-derived subagent groups as collapsible activity stacks", () => {
    const message: NativeMessageType = {
      id: "msg-subagent",
      role: "assistant",
      content: "Main agent response",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Lovelace",
          subagentId: "agent-1",
          subagentName: "Lovelace",
          subagentRole: "explorer",
          subagentPrompt: "Inspect the Codex integration",
          subagentActionCount: 1,
          toolState: "pending",
          subagentActions: [
            {
              type: "tool-invocation",
              content: "exec_command",
              toolName: "exec_command",
              toolArgs: {
                command: 'rg -n "codex" src',
              },
              toolState: "success",
              toolTitle: "exec_command",
              toolOutput: "matches",
            },
          ],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Agent")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("1 tool")).toBeTruthy();
    expect(screen.getByText("1 update")).toBeTruthy();
    // Still working, so the collapsed row tracks the latest action rather than
    // repeating the static spawn prompt for the child's whole lifetime.
    expect(screen.getByText('rg -n "codex" src')).toBeTruthy();
    expect(screen.queryByText("Inspect the Codex integration") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /lovelace/i }));

    expect(screen.getByText("Inspect the Codex integration")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Exec Command rg -n "codex" src success/i }),
    ).toBeTruthy();
    fireEvent.click(screen.getAllByText("Exec Command")[0]!);
    expect(screen.getByText('$ rg -n "codex" src')).toBeTruthy();
    expect(screen.getByText("matches")).toBeTruthy();
  });

  test("renders finished and failed subagent states when no activity was captured", () => {
    const message: NativeMessageType = {
      id: "msg-subagent-empty-states",
      role: "assistant",
      content: "Main agent response",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Hopper",
          subagentId: "agent-success",
          subagentName: "Hopper",
          subagentRole: "explorer",
          subagentActionCount: 0,
          toolState: "success",
          subagentActions: [],
        },
        {
          type: "subagent",
          content: "Shannon",
          subagentId: "agent-failure",
          subagentName: "Shannon",
          subagentRole: "worker",
          subagentActionCount: 0,
          toolState: "failure",
          subagentActions: [],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getAllByText("No activity captured.")).toHaveLength(2);
  });

  test("shows waiting preview when a pending subagent has no actions", () => {
    const message: NativeMessageType = {
      id: "msg-subagent-waiting",
      role: "assistant",
      content: "Main agent response",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Lovelace",
          subagentId: "agent-pending",
          subagentName: "Lovelace",
          subagentRole: "explorer",
          subagentActionCount: 0,
          toolState: "pending",
          subagentActions: [],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Waiting for activity.")).toBeTruthy();
  });

  test("uses text updates and tool titles as subagent preview fallbacks", () => {
    const message: NativeMessageType = {
      id: "msg-subagent-preview-fallbacks",
      role: "assistant",
      content: "Main agent response",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Turing",
          subagentId: "agent-text-preview",
          subagentName: "Turing",
          subagentRole: "worker",
          subagentActionCount: 0,
          toolState: "success",
          subagentActions: [
            {
              type: "text",
              content: "Summarized the repository layout.",
            },
          ],
        },
        {
          type: "subagent",
          content: "Kay",
          subagentId: "agent-title-preview",
          subagentName: "Kay",
          subagentRole: "explorer",
          subagentActionCount: 1,
          toolState: "success",
          subagentActions: [
            {
              type: "tool-invocation",
              content: "exec_command",
              toolName: "exec_command",
              toolTitle: "grep",
              toolState: "success",
            },
          ],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Summarized the repository layout.")).toBeTruthy();
    expect(screen.getByText("grep")).toBeTruthy();
  });

  test("uses display names for subagent tool-name previews without commands or titles", () => {
    const message: NativeMessageType = {
      id: "msg-subagent-display-tool-name",
      role: "assistant",
      content: "Main agent response",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Hamilton",
          subagentId: "agent-display-name-preview",
          subagentName: "Hamilton",
          subagentRole: "worker",
          subagentActionCount: 1,
          toolState: "success",
          subagentActions: [
            {
              type: "tool-invocation",
              content: "shell",
              toolName: "bash",
              toolState: "success",
            },
          ],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Run Command")).toBeTruthy();
    expect(screen.queryByText("bash") === null).toBe(true);
  });

  test("uses the latest task child title when no command is available", () => {
    const message: NativeMessageType = {
      id: "msg-task-latest-child-title",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "task-group",
          content: "",
          task: {
            type: "tool-invocation",
            content: "",
            toolName: "task",
            toolState: "success",
            toolUseId: "task-latest-child-title",
            toolArgs: { agent_name: "Reviewer" },
          },
          childTools: [
            {
              type: "tool-invocation",
              content: "",
              toolName: "glob",
              toolTitle: "Search files",
              toolState: "success",
              toolArgs: { pattern: "src/**/*.ts" },
            },
          ],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Reviewer")).toBeTruthy();
    expect(screen.getByText("Search files")).toBeTruthy();
  });

  test("falls back safely for empty and malformed task metadata", () => {
    const message: NativeMessageType = {
      id: "msg-task-malformed-metadata",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "task-group",
          content: "",
          task: {
            type: "tool-invocation",
            content: "",
            toolName: "task",
            toolState: "pending",
            toolUseId: "task-malformed-metadata",
            toolArgs: {
              description: 42,
              prompt: "   ",
              subagent_type: false,
              agent_name: "",
            },
          },
          childTools: [],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", { name: /Subagent Active/i });
    expect(screen.getByText("Waiting for activity.")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByText("No child actions yet.")).toBeTruthy();
    expect(screen.queryByText("42") === null).toBe(true);
  });

  test("removes an agent expansion key when the group is closed", () => {
    const message: NativeMessageType = {
      id: "msg-task-expansion-close",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "task-group",
          content: "",
          task: {
            type: "tool-invocation",
            content: "",
            toolName: "task",
            toolState: "pending",
            toolUseId: "task-expansion-close",
            toolArgs: {
              agent_name: "Closer",
              prompt: "Inspect expansion state",
            },
          },
          childTools: [],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    const trigger = screen.getByRole("button", { name: /Closer Active/i });

    fireEvent.click(trigger);
    expect(screen.getByText("Inspect expansion state")).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.queryByText("Inspect expansion state") === null).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByText("Inspect expansion state")).toBeTruthy();
  });

  test("uses display names for task-group titles when no tool title is present", () => {
    const message: NativeMessageType = {
      id: "msg-task-group-display-tool-name",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "task-group",
          content: "",
          task: {
            type: "tool-invocation",
            content: "",
            toolName: "bash",
            toolState: "success",
          },
          childTools: [],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("button", { name: /Run Command/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /\bbash\b/i }) === null).toBe(true);
  });

  test("reveals tool errors for non-edit tools when the row is expanded", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-error",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolArgs: { command: "rg --files" },
          toolState: "failure",
          toolError: "rg: command not found",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", {
      name: /Run Command rg --files failure/i,
    });
    expect(screen.queryByText("rg: command not found") === null).toBe(true);

    fireEvent.click(trigger);

    expect(screen.getByText("rg: command not found")).toBeTruthy();
  });

  test("formats non-command tool arguments as pretty-printed JSON", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-json-input",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Glob",
          toolName: "Glob",
          toolArgs: { pattern: "*.ts", path: "/workspace/src" },
          toolState: "success",
        },
      ],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /glob \*\.ts success/i }));

    const input = container.querySelector("pre");
    expect(input?.textContent).toBe('{\n  "pattern": "*.ts",\n  "path": "/workspace/src"\n}');
  });

  test("labels pending tools as running and colours terminal tool states", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-states",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolArgs: { command: "sleep 1" },
          toolState: "pending",
        },
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolArgs: { command: "echo ok" },
          toolState: "success",
        },
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolArgs: { command: "echo bad" },
          toolState: "failure",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /^Show 3 tool calls:/ }));

    // The pending row, and the group line above it that reports it.
    const running = screen.getAllByText("running...");
    expect(running).toHaveLength(2);
    for (const label of running) {
      expect(label.className).toContain("animate-pulse");
      expect(label.className).toContain("text-yellow-600");
    }
    expect(screen.queryByText("pending") === null).toBe(true);

    expect(screen.getByText("success").className).toContain("text-success");
    expect(screen.getByText("failure").className).toContain("text-failure");
  });

  test("disables generic tool rows with nothing to expand and hides the chevron", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-no-details",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Bash",
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", { name: /Run Command success/i });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    expect(trigger.className).toContain("cursor-default");

    const chevron = trigger.querySelector("svg");
    expect(chevron?.getAttribute("class")).toContain("opacity-0");
  });

  test("shows a label for file paths without a directory separator", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-bare-file-path",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolArgs: { file_path: "README.md" },
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("button", { name: /read README\.md success/i })).toBeTruthy();
  });

  test("prefers the command over other argument keys in collapsed tool rows", () => {
    const message: NativeMessageType = {
      id: "msg-generic-tool-arg-precedence",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolArgs: {
            command: "ls -la",
            file_path: "/workspace/src/other.ts",
            pattern: "*.ts",
            query: "unused query",
          },
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", {
      name: /Run Command ls -la success/i,
    });
    expect(trigger.textContent).not.toContain("other.ts");
    expect(trigger.textContent).not.toContain("unused query");
  });

  test("never counts a raw diff found in tool output", () => {
    const rawDiff = [
      "--- a/src/raw.ts",
      "+++ b/src/raw.ts",
      "@@ -1,2 +1,3 @@",
      " const value = 1;",
      "-const removed = true;",
      "+const added = true;",
      "+const alsoAdded = true;",
    ].join("\n");
    const message: NativeMessageType = {
      id: "msg-edit-raw-diff-stats",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolOutput: rawDiff,
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    const trigger = screen.getByRole("button", { name: /edit success/i });
    expect(trigger.textContent).not.toContain("+2");
    expect(trigger.textContent).not.toContain("-1");
    fireEvent.click(trigger);
    // Shown as the plain text it is.
    expect(screen.getByText(/const alsoAdded = true;/)).toBeTruthy();
  });

  test("renders backend context lines with muted styling", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async () =>
      legacySummary(1, 1, [
        ["context", "unchanged line"],
        ["remove", "old line"],
        ["add", "new line"],
      ]),
    );
    const message: NativeMessageType = {
      id: "msg-edit-diff-context-lines",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/context.ts",
            diff: "@@ -1,3 +1,3 @@\n unchanged line\n-old line\n+new line",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: /edit context\.ts/i }));

    const contextLine = await screen.findByText("unchanged line");
    expect(contextLine.className).toContain("text-foreground/60");
    expect(contextLine.className).not.toContain("bg-success/20");
    expect(contextLine.className).not.toContain("bg-failure/20");

    expect(screen.getByText("+new line").className).toContain("bg-success/20");
    expect(screen.getByText("-old line").className).toContain("bg-failure/20");
    expect(screen.getByText("@@ -1 +1 @@").className).toContain("text-blue-400");
  });

  test("renders both the diff and the error for a partially failed edit", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async () =>
      legacySummary(1, 1, [
        ["remove", "before"],
        ["add", "after"],
      ]),
    );
    const message: NativeMessageType = {
      id: "msg-edit-diff-with-error",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "failure",
          toolError: "Failed to write remaining hunks",
          toolDiff: {
            filePath: "/workspace/src/partial.ts",
            diff: "@@ -1 +1 @@\n-before\n+after",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: /edit partial\.ts/i }));

    expect(await screen.findByText("-before")).toBeTruthy();
    expect(screen.getByText("+after")).toBeTruthy();
    expect(screen.getByText("Failed to write remaining hunks")).toBeTruthy();
  });

  test("labels pending edit tools as running", () => {
    const message: NativeMessageType = {
      id: "msg-edit-pending-state",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "pending",
          toolDiff: {
            filePath: "/workspace/src/pending.ts",
            after: "const pending = true;",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    const running = screen.getByText("running...");
    expect(running.className).toContain("animate-pulse");
    expect(screen.getByRole("button", { name: /edit pending\.ts running/i })).toBeTruthy();
  });

  test("derives image mime types from the container attachment extension", async () => {
    const message: NativeMessageType = {
      id: "msg-container-mime-types",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "file", content: "/workspace/shots/screenshot.jpg" },
        { type: "file", content: "/workspace/icons/logo.svg" },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    fireEvent.click(screen.getByRole("button", { name: /screenshot\.jpg/i }));
    const jpeg = await screen.findByAltText("screenshot.jpg");
    expect(jpeg.getAttribute("src")).toBe("data:image/jpeg;base64,container-image-base64");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByAltText("screenshot.jpg") === null).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: /logo\.svg/i }));
    const svg = await screen.findByAltText("logo.svg");
    expect(svg.getAttribute("src")).toBe("data:image/svg+xml;base64,container-image-base64");
  }, 20_000);

  test.each([
    ["gif", "image/gif"],
    ["jpeg", "image/jpeg"],
    ["bmp", "image/bmp"],
    ["ico", "image/x-icon"],
    ["tif", "image/tiff"],
    ["tiff", "image/tiff"],
  ])("maps .%s container images to %s", async (extension, mimeType) => {
    const filename = `alias.${extension}`;
    const message: NativeMessageType = {
      id: `msg-container-mime-${extension}`,
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: `/workspace/${filename}` }],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: `Open full image: ${filename}`,
      }),
    );

    const image = await screen.findByAltText(filename);
    expect(image.getAttribute("src")).toBe(`data:${mimeType};base64,container-image-base64`);
  });

  test("strips query strings and fragments from image paths and defaults unknown extensions to png", async () => {
    const message: NativeMessageType = {
      id: "msg-mime-query-and-fallback",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "file", content: "/workspace/shots/photo.webp?v=2#top" },
        { type: "file", content: "/workspace/shots/fragment.jpg#preview" },
        { type: "file", content: "/workspace/shots/archive.png.bak" },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    fireEvent.click(screen.getByRole("button", { name: /photo\.webp/i }));
    const webp = await screen.findByAltText("photo.webp?v=2#top");
    expect(webp.getAttribute("src")).toBe("data:image/webp;base64,container-image-base64");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByAltText("photo.webp?v=2#top") === null).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: /fragment\.jpg/i }));
    const fragment = await screen.findByAltText("fragment.jpg#preview");
    expect(fragment.getAttribute("src")).toBe("data:image/jpeg;base64,container-image-base64");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByAltText("fragment.jpg#preview") === null).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: /archive\.png\.bak/i }));
    const fallback = await screen.findByAltText("archive.png.bak");
    expect(fallback.getAttribute("src")).toBe("data:image/png;base64,container-image-base64");
  });

  test("shows an in-flight loading state while an image attachment is read", async () => {
    let resolveRead: ((value: string) => void) | undefined;
    const pendingRead = new Promise<string>((resolve) => {
      resolveRead = resolve;
    });
    mockReadFileBase64.mockImplementationOnce(() => pendingRead);
    const message: NativeMessageType = {
      id: "msg-file-preview-loading",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/slow.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /slow\.png/i }));

    const attachment = screen.getByRole("button", { name: /slow\.png/i });
    expect(attachment.className).toContain("opacity-50");
    expect(attachment.getAttribute("aria-busy")).toBe("true");
    expect((attachment as HTMLButtonElement).disabled).toBe(false);

    resolveRead?.("slow-base64");

    const image = await screen.findByAltText("slow.png");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,slow-base64");
    await waitFor(() => expect(attachment.getAttribute("aria-busy")).toBe("false"));
  });

  test("shares an eager user-image read with clicks while loading", async () => {
    let resolveRead: ((value: string) => void) | undefined;
    const pendingRead = new Promise<string>((resolve) => {
      resolveRead = resolve;
    });
    mockReadFileBase64.mockImplementationOnce(() => pendingRead);
    const message: NativeMessageType = {
      id: "msg-eager-single-flight",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/eager.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    await waitFor(() => expect(mockReadFileBase64).toHaveBeenCalledTimes(1));
    const attachment = screen.getByRole("button", {
      name: "Open full image: eager.png",
    });
    fireEvent.click(attachment);
    fireEvent.click(attachment);
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);

    resolveRead?.("eager-base64");

    expect(
      await screen.findByRole("dialog", {
        name: "Image preview: eager.png",
      }),
    ).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
    expect(screen.getByAltText("Thumbnail: eager.png").getAttribute("src")).toBe(
      "data:image/png;base64,eager-base64",
    );
  });

  test("leaves an assistant image part as a compact chip and does not read it", async () => {
    const message: NativeMessageType = {
      id: "msg-assistant-image-chip",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/assistant-shot.png" }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const attachment = screen.getByRole("button", {
      name: "Open full image: assistant-shot.png",
    });
    // Only surfaces that eagerly load get the thumbnail tile; without this the
    // chip becomes a large card that never fills in.
    expect(getClassTokens(attachment)).toContain("inline-flex");
    expect(attachment.getAttribute("data-image-presentation")).toBe("chip");
    expect(attachment.textContent).toContain("assistant-shot.png");
    expect(screen.queryByAltText("Thumbnail: assistant-shot.png") === null).toBe(true);
    // The eager effect runs during render, so a missing call here is decisive.
    expect(mockReadFileBase64).not.toHaveBeenCalled();

    fireEvent.click(attachment);
    expect(await screen.findByAltText("assistant-shot.png")).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);
  });

  test("reads a file again when a row outside a transcript remounts", async () => {
    const message: NativeMessageType = {
      id: "msg-preview-cache-remount",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/remounted.png" }],
    };

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    expect(await screen.findByAltText("Thumbnail: remounted.png")).toBeTruthy();
    expect(mockReadFileBase64).toHaveBeenCalledTimes(1);

    first.unmount();
    // The file changed meanwhile: a live read is never served from the cache.
    mockReadFileBase64.mockImplementation(async () => "changed-base64");
    renderInAppCommandScope(<NativeMessage message={message} />);

    await waitFor(() =>
      expect(screen.getByAltText("Thumbnail: remounted.png").getAttribute("src")).toBe(
        "data:image/png;base64,changed-base64",
      ),
    );
    expect(mockReadFileBase64).toHaveBeenCalledTimes(2);
    expect(mockPinTranscriptMedia).not.toHaveBeenCalled();
  });

  test("reuses a pinned preview when a virtualized transcript row remounts", async () => {
    const message: NativeMessageType = {
      id: "msg-preview-pin-remount",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/pinned.png" }],
    };
    const scope = {
      backendId: "backend-1",
      environmentId: "env-1",
      logicalSessionKey: "tab-1",
      generation: "g1",
    };
    const inTranscript = () => (
      <RichTranscriptScopeContext.Provider value={scope}>
        <NativeMessage message={message} />
      </RichTranscriptScopeContext.Provider>
    );

    const first = renderInAppCommandScope(inTranscript());
    expect(await screen.findByAltText("Thumbnail: pinned.png")).toBeTruthy();
    expect(mockPinTranscriptMedia).toHaveBeenCalledTimes(1);
    expect(mockPinTranscriptMedia.mock.calls[0]?.[0]).toEqual({
      environmentId: "env-1",
      logicalSessionKey: "tab-1",
      messageId: "msg-preview-pin-remount",
      thumbnail: true,
      path: "/tmp/pinned.png",
    });

    first.unmount();
    renderInAppCommandScope(inTranscript());

    // Painted from the cache on the first render, with no second backend read.
    expect(screen.getByAltText("Thumbnail: pinned.png").getAttribute("src")).toBe(
      "data:image/webp;base64,pinned-base64",
    );
    expect(mockPinTranscriptMedia).toHaveBeenCalledTimes(1);
    expect(mockReadFileBase64).not.toHaveBeenCalled();
  });

  test("keeps preview caches for the same path in different containers apart", async () => {
    const message: NativeMessageType = {
      id: "msg-preview-cache-container",
      role: "user",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "workspace/shared.png" }],
    };

    const first = renderInAppCommandScope(
      <NativeMessage message={message} containerId="container-1" />,
    );
    expect(await screen.findByAltText("Thumbnail: shared.png")).toBeTruthy();
    expect(mockReadContainerFileBase64).toHaveBeenCalledTimes(1);

    first.unmount();
    mockReadContainerFileBase64.mockImplementation(async () => "second-container-base64");
    renderInAppCommandScope(<NativeMessage message={message} containerId="container-2" />);

    await waitFor(() =>
      expect(screen.getByAltText("Thumbnail: shared.png").getAttribute("src")).toBe(
        "data:image/png;base64,second-container-base64",
      ),
    );
    expect(mockReadContainerFileBase64).toHaveBeenCalledTimes(2);
  });

  test("shows the error state when an image read rejects with a non-Error value", async () => {
    const logs = captureLogs();
    mockReadFileBase64.mockImplementationOnce(async () => {
      throw "boom";
    });
    const message: NativeMessageType = {
      id: "msg-file-preview-non-error-rejection",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/broken.png" }],
    };

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);

      fireEvent.click(screen.getByRole("button", { name: /broken\.png/i }));

      await waitFor(() => expect(screen.getByText("preview unavailable")).toBeTruthy());
      expect(screen.queryByAltText("broken.png") === null).toBe(true);
      expect(screen.getByRole("button", { name: /broken\.png/i }).getAttribute("aria-busy")).toBe(
        "false",
      );
    } finally {
      logs.restore();
    }
  });

  test("falls back to the raw path and a generic label for attachment display names", () => {
    const message: NativeMessageType = {
      id: "msg-file-display-name-fallbacks",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "file", content: "notes-only.txt" },
        { type: "file", content: "" },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    // Non-image rows are preview buttons named by their display name and type;
    // the display name still falls back to the raw path, then to "file".
    const named = screen.getByRole("button", { name: "Preview file: notes-only.txt (Text)" });
    expect(named.textContent).toBe("notes-only.txt");
    const generic = screen.getByRole("button", { name: "Preview file: file (File)" });
    expect(generic.textContent).toBe("file");
  });

  test("ignores non-Escape keys and detaches the overlay listener on unmount", async () => {
    const message: NativeMessageType = {
      id: "msg-overlay-key-handling",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "file", content: "/tmp/overlay-keys.png" }],
    };

    const { unmount } = renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /overlay-keys\.png/i }));
    await screen.findByAltText("overlay-keys.png");

    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByAltText("overlay-keys.png")).toBeTruthy();

    const consoleError = console.error;
    const mockConsoleError = mock(() => {});
    console.error = mockConsoleError as typeof console.error;
    try {
      unmount();
      fireEvent.keyDown(window, { key: "Escape" });

      expect(screen.queryByAltText("overlay-keys.png") === null).toBe(true);
      expect(mockConsoleError).not.toHaveBeenCalled();
    } finally {
      console.error = consoleError;
    }
  });

  test("keeps the copy control on subagent child text updates", () => {
    const message: NativeMessageType = {
      id: "msg-subagent-child-copy",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "subagent",
          content: "Noether",
          subagentId: "agent-child-copy",
          subagentName: "Noether",
          subagentActionCount: 1,
          toolState: "success",
          subagentActions: [{ type: "text", content: "Child summary worth copying." }],
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.queryAllByRole("button", { name: "Copy text" })).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /noether/i }));

    expect(screen.getAllByRole("button", { name: "Copy text" })).toHaveLength(1);
  });

  test("truncates user prompts strictly above the collapsed line count", () => {
    const buildContent = (lines: number) =>
      Array.from({ length: lines }, (_, index) => `Line ${index + 1}`).join("\n");
    const boundaryMessage: NativeMessageType = {
      id: "msg-user-prompt-boundary-12",
      role: "user",
      content: buildContent(12),
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: buildContent(12) }],
    };
    const overBoundaryMessage: NativeMessageType = {
      id: "msg-user-prompt-boundary-13",
      role: "user",
      content: buildContent(13),
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: buildContent(13) }],
    };

    const { rerender } = renderInAppCommandScope(<NativeMessage message={boundaryMessage} />);

    expect(screen.queryByRole("button", { name: "show more" }) === null).toBe(true);

    rerender(<NativeMessage message={overBoundaryMessage} />);

    expect(screen.getByRole("button", { name: "show more" })).toBeTruthy();
  });

  test("renders explicit system roles with system-message styling", () => {
    const message: NativeMessageType = {
      id: "ordinary-message-id",
      role: "system",
      content: "Workspace configuration changed",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [],
    };

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Workspace configuration changed")).toBeTruthy();
    expect(container.querySelector(".italic")).toBeTruthy();
    expect(screen.queryByText("Assistant") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Copy text" }) === null).toBe(true);
  });

  test("shows a fresh assistant header after a previous error in the same minute", () => {
    const previousMessage: NativeMessageType = {
      id: "error-previous-response",
      role: "assistant",
      content: "Temporary bridge failure",
      createdAt: "2026-03-07T12:00:05.000Z",
      parts: [],
    };
    const message: NativeMessageType = {
      id: "assistant-after-error",
      role: "assistant",
      content: "Recovered response",
      createdAt: "2026-03-07T12:00:20.000Z",
      parts: [{ type: "text", content: "Recovered response" }],
    };

    renderInAppCommandScope(
      <NativeMessage message={message} previousMessage={previousMessage} assistantLabel="Worker" />,
    );

    expect(screen.getByText("Worker")).toBeTruthy();
    expect(screen.getByText("Recovered response")).toBeTruthy();
  });

  test("uses message content for copying when the only text part is whitespace", async () => {
    const message: NativeMessageType = {
      id: "msg-whitespace-text-copy-fallback",
      role: "user",
      content: "Fallback copy content",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [{ type: "text", content: "  \n\t " }],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.queryByText("Fallback copy content") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Fallback copy content");
    });
  });

  test("joins multiple assistant text parts when copying the message", async () => {
    const message: NativeMessageType = {
      id: "msg-multiple-assistant-text-copy",
      role: "assistant",
      content: "Legacy combined content",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        { type: "text", content: "First assistant block" },
        { type: "text", content: "Second assistant block" },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("First assistant block")).toBeTruthy();
    expect(screen.getByText("Second assistant block")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Copy text" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("First assistant block\n\nSecond assistant block");
    });
  });

  test("trims model IDs before resolving and rendering assistant labels", () => {
    const resolveModelLabel = mock((modelId: string) => `  ${modelId} label  `);
    const message: NativeMessageType = {
      id: "msg-trimmed-model-id",
      role: "assistant",
      content: "Model-labelled response",
      createdAt: "2026-03-07T12:00:00.000Z",
      modelId: "  gpt-example  ",
      parts: [{ type: "text", content: "Model-labelled response" }],
    };

    renderInAppCommandScope(
      <NativeMessage
        message={message}
        assistantLabel="Fallback assistant"
        resolveModelLabel={resolveModelLabel}
      />,
    );

    expect(resolveModelLabel).toHaveBeenCalledWith("gpt-example");
    expect(screen.getByText("gpt-example label")).toBeTruthy();
    expect(screen.queryByText("Fallback assistant") === null).toBe(true);
  });

  test("omits a filename summary for generic tool paths ending in a separator", () => {
    const message: NativeMessageType = {
      id: "msg-tool-trailing-separator",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Read",
          toolName: "Read",
          toolArgs: { file_path: "/workspace/src/" },
          toolState: "success",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", { name: /read success/i });
    expect(trigger.textContent).not.toContain("workspace");
    expect(trigger.textContent).not.toContain("src");

    fireEvent.click(trigger);
    expect(screen.getByText(/"file_path": "\/workspace\/src\/"/)).toBeTruthy();
  });

  test("uses an edit tool title when a trailing-separator path has no filename", async () => {
    mockMeasureLegacyToolPayload.mockImplementation(async () =>
      legacySummary(1, 1, [
        ["remove", "old value"],
        ["add", "new value"],
      ]),
    );
    const message: NativeMessageType = {
      id: "msg-edit-title-without-filename",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolTitle: "Apply Workspace Patch",
          toolState: "success",
          toolDiff: {
            filePath: "/workspace/src/",
            before: "old value",
            after: "new value",
          },
        },
      ],
    };

    renderInAppCommandScope(
      <TerminalContextHarness>
        <NativeMessage message={message} />
      </TerminalContextHarness>,
    );

    const trigger = await screen.findByRole("button", {
      name: /edit apply workspace patch \+1 -1 success/i,
    });
    expect(trigger.textContent).not.toContain("src");

    fireEvent.click(trigger);
    expect(screen.getByText("/workspace/src/")).toBeTruthy();
    expect(screen.getByText("-old value")).toBeTruthy();
    expect(screen.getByText("+new value")).toBeTruthy();
  });

  test("expands generic tools that have output but no arguments", () => {
    const message: NativeMessageType = {
      id: "msg-generic-output-only",
      role: "assistant",
      content: "",
      createdAt: "2026-03-07T12:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Inspect",
          toolName: "Inspect",
          toolState: "success",
          toolOutput: "Inspection completed without input arguments.",
        },
      ],
    };

    renderInAppCommandScope(<NativeMessage message={message} />);

    const trigger = screen.getByRole("button", { name: /inspect success/i });
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("Inspection completed without input arguments.") === null).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByText("Inspection completed without input arguments.")).toBeTruthy();
  });
});
