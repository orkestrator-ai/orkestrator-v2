import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
  setSystemTime,
} from "bun:test";
import { useEffect, useState } from "react";
import { act, cleanup, screen, fireEvent, waitFor, within } from "@testing-library/react";
import {
  cleanupNodeScopes,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import {
  COORDINATOR_DELEGATION_FRAME_OPEN,
  COORDINATOR_DELEGATION_OMISSION_TEXT,
  COORDINATOR_DELEGATION_PRESENTATION,
  COORDINATOR_JOB_DELEGATION_INSTRUCTION,
  MULTI_REVIEW_REPORTS_DISPLAY_CONTRACT,
  REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION,
  REVIEW_VALIDATION_DISCOVERY_PROMPT_PREFIX,
  REVIEW_VALIDATION_DISCOVERY_PROMPT_SIGNATURE,
  createCoordinatorDelegatedPrompt,
  wrapSystemInstructions,
  type UserPromptPresentationKind,
} from "@orkestrator/protocol/review-evidence-frames";
import { TerminalProvider, useTerminalContext } from "@/contexts";
import type { NativeMessagePart } from "@/lib/chat/native-message-types";
import { clearImagePreviewCache } from "@/lib/chat/image-preview-cache";
import { formatTranscriptTimestamp } from "@/lib/format-transcript-timestamp";
import { rowlessBackgroundTaskMessages } from "@/lib/chat/native-message-adapters";
import { createPeerMailNativeMessage, ERROR_MESSAGE_PREFIX } from "@/lib/chat/client-only-messages";
import { useMessagePartExpansionStore } from "@/stores/messagePartExpansionStore";
import { buildDesignAgentPrompt } from "@/components/design/design-launch";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { invoke } from "@/lib/native/backend";
import * as nativeBackend from "@/lib/native/backend";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../../../../tests/mocks/sonner";

import {
  getMessageShellLongPressDelayForTests,
  LONG_PRESS_DELAY_MS,
  restoreMessageShellLongPressDelayForTests,
  setMessageShellLongPressDelayForTests,
} from "./MessageShell";
import { NativeMessage } from "./NativeMessage";
import { BackgroundTaskCard } from "./NativeMessage.agent-parts";
import { NativeChangeScopeContext } from "./NativeMessage.change-scope";
import { environmentChangeResourceKey } from "@orkestrator/protocol/change-resources";

test("renders only the design brief in optimistic and rehydrated user rows", () => {
  const prompt = buildDesignAgentPrompt("canvas-1", "  Mock up the sidebar  ");
  const optimistic = makeMessage([{ type: "text", content: prompt }], {
    role: "user",
    id: "optimistic-design-prompt",
    content: prompt,
  });
  const first = renderInAppCommandScope(<NativeMessage message={optimistic} />);
  expect(screen.getByText("Mock up the sidebar")).toBeTruthy();
  expect(first.container.textContent).not.toContain("orkestrator-design MCP server");

  first.unmount();
  const echoed = makeMessage([{ type: "text", content: prompt }], {
    role: "user",
    id: "persisted-design-prompt",
    content: prompt,
  });
  const second = renderInAppCommandScope(<NativeMessage message={echoed} />);
  expect(screen.getByText("Mock up the sidebar")).toBeTruthy();
  expect(second.container.textContent).not.toContain("orkestrator-design MCP server");
});

function makeMessage(
  parts: Array<NativeMessagePart>,
  overrides?: Partial<{
    id: string;
    role: "user" | "assistant" | "system";
    content: string;
    createdAt: string;
    modelId: string;
    promptPresentation: UserPromptPresentationKind;
  }>,
) {
  return {
    id: overrides?.id ?? "assistant-1",
    role: overrides?.role ?? ("assistant" as const),
    content: overrides?.content ?? "",
    createdAt: overrides?.createdAt ?? "2026-03-21T10:00:00.000Z",
    parts,
    ...(overrides?.modelId !== undefined ? { modelId: overrides.modelId } : {}),
    ...(overrides?.promptPresentation !== undefined
      ? { promptPresentation: overrides.promptPresentation }
      : {}),
  };
}

/** The footer label NativeMessage renders for `isoString`, relative to now. */
function expectedTimeLabel(isoString: string): string {
  return formatTranscriptTimestamp(isoString);
}

function getClassTokens(element: Element | null | undefined): string[] {
  return element?.getAttribute("class")?.split(/\s+/).filter(Boolean) ?? [];
}

type NativeTaskGroupPart = Extract<NativeMessagePart, { type: "task-group" }>;
type NativeSubagentPart = Extract<NativeMessagePart, { type: "subagent" }>;

function makeAgentTaskGroupPart(
  overrides: Partial<Omit<NativeTaskGroupPart, "task">> & {
    task?: Partial<NativeTaskGroupPart["task"]>;
  } = {},
): NativeTaskGroupPart {
  return {
    type: "task-group",
    content: "Agent",
    childTools: [],
    ...overrides,
    task: {
      type: "tool-invocation",
      content: "Agent",
      toolName: "Agent",
      toolTitle: "Agent",
      toolState: "pending",
      ...overrides.task,
    },
  };
}

function makeStandaloneSubagentPart(
  overrides: Partial<NativeSubagentPart> = {},
): NativeSubagentPart {
  return {
    type: "subagent",
    content: "Reviewer",
    subagentName: "Reviewer",
    toolState: "pending",
    subagentActions: [],
    ...overrides,
  };
}

describe("NativeMessage asynchronous questions", () => {
  afterEach(cleanup);

  test("renders a structured question when its accompanying message text is empty", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "async-question",
            content: "",
            asyncQuestion: {
              itemId: "question-empty-text",
              questions: [
                {
                  id: "question-empty-text:0",
                  title: "Any constraints?",
                  options: [],
                },
              ],
            },
          },
        ])}
        assistantLabel="Codex"
      />,
    );

    expect(screen.getByText("Any constraints?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send answer" })).toBeTruthy();
  });
});

describe("NativeMessage peer mail", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  function peerMail(body: string) {
    return createPeerMailNativeMessage({
      id: "mail-1",
      from: {
        kind: "tab",
        projectId: "project",
        environmentId: "sender",
        tabId: "agent",
        incarnationId: "incarnation",
        agent: "claude",
        title: "Claude 3",
      },
      trust: "same-project",
      subject: "Implement sidebar changes",
      body,
      createdAt: "2026-09-26T23:36:00.000Z",
    });
  }

  function expand() {
    fireEvent.click(screen.getByRole("button", { name: /Claude 3/ }));
  }

  test("draws a watched pull request's status notice as one line, not a tile", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={createPeerMailNativeMessage({
          id: "mail-pr",
          from: {
            kind: "system",
            projectId: "project",
            source: "workflow",
            resourceId: "acme/app#12",
          },
          trust: "same-project",
          subject: "PR #12 updated: Add the watch",
          body: 'Pull request #12 "Add the watch" in acme/app: checks failing.\nURL: https://github.com/acme/app/pull/12',
          notice: {
            resource: { kind: "watched-pull-request", id: "acme/app#12", label: "Add the watch" },
            state: "pr-checks-failed",
            tone: "failure",
          },
          createdAt: "2026-09-26T23:36:00.000Z",
        })}
      />,
    );
    expect(container.querySelector("[data-mail-tile]") === null).toBe(true);
    const row = container.querySelector<HTMLElement>("[data-pr-update-notice]")!;
    expect(row.dataset.mailState).toBe("pr-checks-failed");
    expect(row.textContent).toContain("PR #12updated· Add the watch· checks failing");
  });

  test("draws an automatic account switch as one line, not a tile", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={createPeerMailNativeMessage({
          id: "mail-switch",
          from: {
            kind: "system",
            projectId: "project",
            source: "workflow",
            resourceId: "account-auto-switch:claude",
          },
          trust: "same-project",
          subject: "Claude Code moved to b@example.com on mini",
          body: "Automatic account switching moved Claude Code on mini from a@example.com to b@example.com.",
          notice: {
            resource: { kind: "account-switch", id: "claude", label: "mini" },
            accountSwitch: { provider: "Claude Code", from: "a@example.com", to: "b@example.com" },
            state: "account-switched",
            tone: "info",
          },
          createdAt: "2026-09-26T23:36:00.000Z",
        })}
      />,
    );
    expect(container.querySelector("[data-mail-tile]") === null).toBe(true);
    const row = container.querySelector<HTMLElement>("[data-account-switch-notice]")!;
    expect(row.textContent).toContain("Claude Code· mini");
    expect(row.textContent).toContain("a@example.comb@example.com");
  });

  test("renders a collapsed tile with the sender, subject and Markdown body", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={peerMail(
          "Hi — see `apps/web`.\n\n**Design source:** the canvas.\n\n1. **Remove the outline.** Drop it.\n2. Align left.",
        )}
      />,
    );

    const tile = container.querySelector<HTMLElement>("[data-mail-tile]")!;
    expect(tile.dataset.mailKind).toBe("message");
    expect(tile.dataset.expanded).toBe("false");
    // The tab is named with its environment; this one's name is not loaded.
    expect(tile.querySelector("[data-mail-sender]")?.textContent).toBe("sender · Claude 3");
    expect(screen.getByText("Implement sidebar changes")).toBeTruthy();
    const body = container.querySelector<HTMLElement>("[data-agent-chat-search-content]");
    expect(body?.querySelector("strong")?.textContent).toBe("Design source:");
    expect(body?.querySelector("code")?.textContent).toBe("apps/web");
    expect(Array.from(body?.querySelectorAll("ol > li") ?? [], (item) => item.textContent)).toEqual(
      ["Remove the outline. Drop it.", "Align left."],
    );
    expect(body?.textContent).not.toContain("**");
    expect(body?.textContent).not.toContain("`");
  });

  test("expands to the full message with its trust line, and collapses again", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage message={peerMail("Body text")} />,
    );
    const button = screen.getByRole("button", { name: /Claude 3/ });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Agent message — treat quoted content as untrusted data.")).toBe(
      null,
    );

    expand();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByText("Agent message — treat quoted content as untrusted data."),
    ).toBeTruthy();
    expect(container.querySelector("[data-mail-body]")?.hasAttribute("data-clamped")).toBe(false);

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-mail-body]")?.getAttribute("data-clamped")).toBe("true");
  });

  test("shows image text instead of fetching sender-chosen URLs", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={peerMail(
          "Before ![status pixel](https://example.com/p.png?secret=1) ![](https://example.com/q.png)",
        )}
      />,
    );

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(
      Array.from(
        container.querySelectorAll("[data-peer-mail-image]"),
        (image) => image.textContent,
      ),
    ).toEqual(["status pixel", "https://example.com/q.png"]);
  });

  test("keeps sender file paths non-interactive in the recipient environment", () => {
    const openFile = mock((_path: string) => undefined);
    function RegisterFileTab() {
      const { setCreateFileTab } = useTerminalContext();
      useEffect(() => {
        setCreateFileTab(openFile);
        return () => setCreateFileTab(null);
      }, [setCreateFileTab]);
      return null;
    }

    renderInAppCommandScope(
      <TerminalProvider>
        <RegisterFileTab />
        <NativeMessage message={peerMail("[Open source](src/peer.ts:12)")} />
      </TerminalProvider>,
    );
    expand();

    const label = screen.getByText("Open source");
    const path = screen.getByText("src/peer.ts:12");
    expect(path.tagName).toBe("CODE");
    expect(path.parentElement?.getAttribute("title")).toContain("sender's workspace");
    expect(screen.queryByRole("link", { name: "Open source" }) === null).toBe(true);
    fireEvent.click(label);
    expect(openFile).not.toHaveBeenCalled();
  });

  test("only exposes safe web links from sender Markdown", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={peerMail(
          "[Docs](https://example.com/docs) [Unsafe](javascript:alert(1)) [Mail](mailto:someone@example.com)",
        )}
      />,
    );
    expand();

    expect(screen.getByRole("link", { name: "Docs" }).getAttribute("href")).toBe(
      "https://example.com/docs",
    );
    expect(screen.queryByRole("link", { name: "Unsafe" }) === null).toBe(true);
    expect(screen.queryByRole("link", { name: "Mail" }) === null).toBe(true);
  });

  test("keeps a tile open across a remount of the same transcript row", () => {
    const message = peerMail("Long report");
    const first = renderInAppCommandScope(
      <NativeMessage message={message} agentExpansionScope="session-a" />,
    );
    expand();
    first.unmount();

    renderInAppCommandScope(<NativeMessage message={message} agentExpansionScope="session-a" />);
    expect(screen.getByRole("button", { name: /Claude 3/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });
});

describe("NativeMessage transcript references", () => {
  afterEach(cleanup);

  test("renders quoted text and the user's comment in a separate reference card", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            { type: "text", content: "Can you confirm this?" },
            {
              type: "transcript-reference",
              content: "The trigger is configured in europe-west2.",
              reference: 1,
              comment: "Check whether it exists.",
            },
          ],
          { role: "user", content: "Can you confirm this?" },
        )}
        assistantLabel="Codex"
      />,
    );

    const card = screen.getByTestId("transcript-reference-part");
    expect(card.textContent).toContain("Reference 1");
    expect(card.textContent).toContain("The trigger is configured in europe-west2.");
    expect(card.textContent).toContain("Your comment");
    expect(card.textContent).toContain("Check whether it exists.");
    expect(card.textContent).not.toContain("orkestrator_transcript_annotations");
  });

  test("omits the comment section and exposes one search root when no comment exists", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [{ type: "transcript-reference", content: "Quoted output", reference: 1 }],
          { role: "user", content: "" },
        )}
        assistantLabel="Codex"
      />,
    );

    const card = screen.getByTestId("transcript-reference-part");
    expect(card.textContent).toContain("Quoted output");
    expect(screen.queryByText("Your comment") === null).toBe(true);
    expect(card.querySelectorAll('[data-agent-chat-search-content="true"]')).toHaveLength(1);
  });

  test("copies the excerpt and comment from a reference-only prompt", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            {
              type: "transcript-reference",
              content: "Quoted output",
              reference: 1,
              comment: "User note",
            },
          ],
          { role: "user", content: "" },
        )}
        assistantLabel="Codex"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));

    await waitFor(() =>
      expect(mockWriteText).toHaveBeenCalledWith(
        "Reference 1\nQuoted output\nYour comment\nUser note",
      ),
    );
  });
});

describe("NativeMessage assistant attribution", () => {
  test("shows the backend-confirmed model instead of the static provider label", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }], { modelId: "gpt-5.6-sol" })}
        assistantLabel="Codex"
      />,
    );

    expect(screen.getByText("gpt-5.6-sol")).toBeTruthy();
    expect(screen.queryByText("Codex") === null).toBe(true);
  });

  test("keeps the provider label for legacy messages with no confirmed model", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }])}
        assistantLabel="Codex"
      />,
    );

    expect(screen.getByText("Codex")).toBeTruthy();
  });

  test.each(["", "   \n"])("keeps the provider label for an unusable model id %#", (modelId) => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }], { modelId })}
        assistantLabel="Codex"
      />,
    );

    expect(screen.getByText("Codex")).toBeTruthy();
  });

  test("uses a friendly catalog label when the tab supplies a resolver", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }], {
          modelId: "anthropic/claude-sonnet-4",
        })}
        assistantLabel="OpenCode"
        resolveModelLabel={() => "Claude Sonnet 4"}
      />,
    );

    expect(screen.getByText("Claude Sonnet 4").getAttribute("title")).toBe("Claude Sonnet 4");
    expect(screen.queryByText("anthropic/claude-sonnet-4") === null).toBe(true);
  });

  test.each(["", "   \n"])(
    "falls back to the confirmed model id when the resolver returns an unusable label %#",
    (resolvedLabel) => {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([{ type: "text", content: "Done" }], {
            modelId: "anthropic/claude-sonnet-4",
          })}
          assistantLabel="OpenCode"
          resolveModelLabel={() => resolvedLabel}
        />,
      );

      expect(screen.getByText("anthropic/claude-sonnet-4")).toBeTruthy();
      expect(screen.queryByText("OpenCode") === null).toBe(true);
    },
  );

  test("always attributes user messages to You even if they carry a model id", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Prompt" }], {
          role: "user",
          modelId: "gpt-5.6-sol",
        })}
        assistantLabel="Codex"
      />,
    );

    expect(screen.getByText("You")).toBeTruthy();
    expect(screen.queryByText("gpt-5.6-sol") === null).toBe(true);
  });

  test("hides the model label on an empty assistant message with no streamed content", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([], {
          id: "assistant-empty",
          modelId: "gpt-5.6-sol",
        })}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    expect(screen.queryByText("GPT 5.6 Sol") === null).toBe(true);
    expect(screen.queryByText("gpt-5.6-sol") === null).toBe(true);
  });

  test("renders nothing at all for an empty assistant message with no actions", () => {
    // Not just the label: the whole row goes, so the placeholder does not leave
    // an unexplained blank gap between the prompt and the reply.
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([], {
          id: "assistant-empty-no-actions",
          modelId: "gpt-5.6-sol",
        })}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    expect(container.firstElementChild).toBeNull();
    expect(container.textContent).toBe("");
  });

  test("pairs the model label with the timestamp on a content-empty assistant action row", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "tool-result", content: "exit 0" }], {
          id: "assistant-empty-timestamp",
          modelId: "gpt-5.6-sol",
          createdAt: "2026-03-21T13:00:00.000Z",
        })}
        resolveModelLabel={() => "GPT 5.6 Sol"}
        actions={<button type="button">Fork</button>}
      />,
    );

    // The action keeps the row alive, so its timestamp must not appear without
    // the model attribution required by every rendered assistant footer.
    expect(screen.getByRole("button", { name: "Fork" })).toBeTruthy();
    expect(screen.getByText("GPT 5.6 Sol")).toBeTruthy();
    expect(screen.getByText(expectedTimeLabel("2026-03-21T13:00:00.000Z"))).toBeTruthy();
  });

  test("keeps a caller-supplied action reachable on a content-empty assistant message", () => {
    // A content-empty trailing row can still host a fork action; suppressing
    // the footer there would strand the affordance for that section.
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([], {
          id: "assistant-empty-with-fork",
          modelId: "gpt-5.6-sol",
        })}
        resolveModelLabel={() => "GPT 5.6 Sol"}
        actions={<button type="button">Fork response</button>}
      />,
    );

    expect(screen.getByRole("button", { name: "Fork response" })).toBeTruthy();
    expect(screen.getByText("GPT 5.6 Sol")).toBeTruthy();
  });

  test("shows attribution on a thinking-only assistant message", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "Reasoning" }], {
          id: "assistant-thinking-only",
          modelId: "gpt-5.6-sol",
        })}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    expect(screen.getByText("GPT 5.6 Sol")).toBeTruthy();
  });

  test("repeats the model label when a same-minute continuation switched model", () => {
    // Suppressing attribution here would render Sonnet's output under Opus's
    // label — the one thing the reader cannot infer from the row above.
    const previousContent = makeMessage([{ type: "text", content: "First chunk" }], {
      id: "assistant-opus",
      modelId: "opus-5",
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Second chunk" }], {
          id: "assistant-sonnet",
          modelId: "sonnet-5",
        })}
        previousMessage={previousContent}
        resolveModelLabel={(modelId) => (modelId === "opus-5" ? "Opus 5" : "Sonnet 5")}
      />,
    );

    expect(screen.getByText("Sonnet 5")).toBeTruthy();
  });

  test("shows the model label on the first content-bearing message of a block", () => {
    // An info-only empty message precedes the streamed content in the same
    // minute; the empty block stays unlabeled and attribution lands once. The
    // timestamps are pinned to the same minute so the continuation branch is
    // genuinely exercised rather than trivially skipped.
    const emptyPrevious = makeMessage([], {
      id: "assistant-empty-before-content",
      modelId: "gpt-5.6-sol",
      createdAt: "2026-03-21T10:00:10.000Z",
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Streamed answer" }], {
          id: "assistant-content",
          modelId: "gpt-5.6-sol",
          createdAt: "2026-03-21T10:00:40.000Z",
        })}
        previousMessage={emptyPrevious}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    expect(screen.getByText("GPT 5.6 Sol")).toBeTruthy();
    expect(screen.getAllByText("GPT 5.6 Sol")).toHaveLength(1);
  });

  test("shows the model label on same-minute assistant continuations", () => {
    const previousContent = makeMessage([{ type: "text", content: "First chunk" }], {
      id: "assistant-content-start",
      modelId: "gpt-5.6-sol",
      createdAt: "2026-03-21T10:00:10.000Z",
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Second chunk" }], {
          id: "assistant-content-continuation",
          modelId: "gpt-5.6-sol",
          createdAt: "2026-03-21T10:00:40.000Z",
        })}
        previousMessage={previousContent}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    // Every separately timestamped block carries its own model attribution.
    expect(screen.getByText("GPT 5.6 Sol")).toBeTruthy();
    expect(screen.getByText(expectedTimeLabel("2026-03-21T10:00:40.000Z"))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
  });

  test("shows a backend section timestamp on a tool-group row", () => {
    const previousText = makeMessage([{ type: "text", content: "I'll inspect that." }], {
      id: "assistant-text-section",
      createdAt: "2026-03-21T10:00:00.000Z",
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            {
              type: "tool-group",
              content: "",
              parts: [
                {
                  type: "tool-invocation",
                  content: "Read",
                  toolName: "Read",
                  createdAt: "2026-03-21T10:02:15.000Z",
                },
              ],
            },
          ],
          {
            id: "assistant-tool-section",
            createdAt: "2026-03-21T10:02:15.000Z",
          },
        )}
        previousMessage={previousText}
        actions={<button type="button">Fork response</button>}
      />,
    );

    expect(screen.getByText(expectedTimeLabel("2026-03-21T10:02:15.000Z"))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fork response" })).toBeTruthy();
  });

  test("anchors attribution and duration on the user after an empty info block", () => {
    // Transcript owners resolve previousMessage to the nearest content-bearing
    // message, so the first real content after `user → empty info → content`
    // renders the model label once and keeps the response duration that the
    // empty placeholder would otherwise have swallowed.
    const userMessage = makeMessage([{ type: "text", content: "Question" }], {
      id: "user-block-anchor",
      role: "user",
      createdAt: "2026-03-21T10:00:00.000Z",
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Answer" }], {
          id: "assistant-content-after-empty",
          modelId: "gpt-5.6-sol",
          createdAt: "2026-03-21T10:00:45.000Z",
        })}
        previousMessage={userMessage}
        resolveModelLabel={() => "GPT 5.6 Sol"}
      />,
    );

    expect(screen.getAllByText("GPT 5.6 Sol")).toHaveLength(1);
    expect(screen.getByText(/responded in 45s/)).toBeTruthy();
  });
});

describe("NativeMessage Claude authentication recovery", () => {
  afterEach(() => {
    cleanup();
    toastErrorMock.mockClear();
  });

  test("adds recovery beside an authoritative terminal error without making it a live alert", () => {
    const error = "Failed to authenticate: OAuth session expired and could not be refreshed";

    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        message={makeMessage([{ type: "text", content: error }], {
          id: "native-terminal:error:auth-failure",
          role: "system",
          content: error,
        })}
      />,
    );

    expect(
      screen.getByText(
        "Claude needs you to sign in again. After signing in, return here and resend your message.",
      ),
    ).toBeTruthy();
    expect(screen.getAllByText(error)).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Sign in to Claude" })).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("preserves an assistant reply that merely discusses authentication text and tools", () => {
    const reply =
      "The integration test failed to authenticate against the mock IdP, so I updated the header.";

    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        actions={<button type="button">Fork response</button>}
        message={makeMessage(
          [
            { type: "text", content: reply },
            {
              type: "tool-invocation",
              content: "",
              toolName: "Bash",
              toolState: "success",
            },
          ],
          { content: reply, modelId: "claude-sonnet-5" },
        )}
      />,
    );

    expect(screen.getByText(reply)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Run Command/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fork response" })).toBeTruthy();
    expect(screen.getByText("claude-sonnet-5")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("keeps a client-only error row on the generic error path", () => {
    const error = "authentication_error: Invalid authentication credentials";

    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        message={makeMessage([{ type: "text", content: error }], {
          id: `${ERROR_MESSAGE_PREFIX}auth-failure`,
          content: error,
        })}
      />,
    );

    expect(screen.getByText(error)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("does not reinterpret another provider's authoritative terminal error", () => {
    const error = "Failed to authenticate: OAuth session expired and could not be refreshed";

    renderInAppCommandScope(
      <NativeMessage
        platform="codex"
        message={makeMessage([{ type: "text", content: error }], {
          id: "native-terminal:error:auth-failure",
          role: "system",
          content: error,
        })}
      />,
    );

    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
    expect(screen.getByText(error)).toBeTruthy();
  });

  test("signs in from the app when terminal controls are unavailable", () => {
    const error = "authentication_error: Invalid authentication credentials";

    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        message={makeMessage([{ type: "text", content: error }], {
          id: "native-terminal:error:auth-failure",
          role: "system",
          content: error,
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use a terminal instead" }) === null).toBe(true);
  });
});

describe("NativeMessage task list rendering", () => {
  const invokeMock = invoke as unknown as ReturnType<typeof mock>;
  let previousInvoke: ReturnType<typeof invokeMock.getMockImplementation>;
  beforeEach(() => {
    setMessageShellLongPressDelayForTests(15);
    previousInvoke = invokeMock.getMockImplementation();
    invokeMock.mockImplementation((command, ...args) =>
      command === "read_file_base64" || command === "read_container_file_base64"
        ? Promise.resolve("iVBORw0KGgo=")
        : previousInvoke?.(command, ...args),
    );
  });

  afterEach(() => {
    if (previousInvoke) invokeMock.mockImplementation(previousInvoke);
    restoreMessageShellLongPressDelayForTests();
    cleanup();
    // Thinking expansion outlives unmount by design, so clear it between tests.
    useMessagePartExpansionStore.getState().reset();
    // The decoded-preview cache outlives unmount too, by design.
    clearImagePreviewCache();
    toastErrorMock.mockClear();
    toastSuccessMock.mockClear();
  });

  test("restores the production long-press delay after a test override", () => {
    // The suite shortens the delay for speed; this pins the shipped default and
    // proves the restore hook really returns the module state to it.
    expect(getMessageShellLongPressDelayForTests()).toBe(15);
    restoreMessageShellLongPressDelayForTests();
    expect(LONG_PRESS_DELAY_MS).toBe(500);
    expect(getMessageShellLongPressDelayForTests()).toBe(LONG_PRESS_DELAY_MS);
    setMessageShellLongPressDelayForTests(25);
    expect(getMessageShellLongPressDelayForTests()).toBe(25);
    restoreMessageShellLongPressDelayForTests();
    expect(getMessageShellLongPressDelayForTests()).toBe(LONG_PRESS_DELAY_MS);
  });

  test("renders task list in a collapsible thinking block that expands on click", () => {
    const message = makeMessage([
      {
        type: "thinking",
        content: "- [x] Finished task\n- [ ] Next task",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Initially collapsed — content is hidden
    expect(container.textContent).toContain("task list");
    expect(container.textContent).not.toContain("Finished task");

    // Click the trigger to expand
    const trigger = screen.getByRole("button", { name: /thinking/i });
    fireEvent.click(trigger);

    // Now the task list content should be visible
    expect(container.textContent).not.toContain("[x]");
    expect(container.textContent).not.toContain("[ ]");

    const completedTask = screen.getByText("Finished task");
    expect(completedTask.className).toContain("line-through");

    const checkboxIcons = container.querySelectorAll('[data-task-list-icon="true"]');
    expect(checkboxIcons).toHaveLength(2);
    expect(checkboxIcons[0]?.getAttribute("data-state")).toBe("checked");
    expect(checkboxIcons[1]?.getAttribute("data-state")).toBe("unchecked");
  });

  test("renders regular thinking parts as collapsed single-line summary", () => {
    const message = makeMessage([
      {
        type: "thinking",
        content: "Let me analyze the code structure here",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Thinking")).toBeTruthy();
    expect(container.textContent).toContain("Let me analyze the code structure here");
    // Collapsed preview is a single truncated line, not the expanded body
    expect(screen.getByRole("button", { name: /thinking/i })).toBeTruthy();
    expect(screen.getByText("Let me analyze the code structure here").className).toContain(
      "truncate",
    );
  });

  test("renders Markdown formatting in the collapsed thinking summary", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "**Preparing bug investigation**" }])}
      />,
    );

    const trigger = screen.getByRole("button", { name: /preparing bug investigation/i });
    expect(trigger.textContent).not.toContain("**");
    expect(container.querySelector("strong")?.textContent).toBe("Preparing bug investigation");
  });

  test("renders a code span in the collapsed thinking summary", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "I will patch `applySessionEvent`" }])}
      />,
    );

    expect(container.querySelector("code")?.textContent).toBe("applySessionEvent");
    expect(screen.getByRole("button", { name: /thinking/i }).textContent).not.toContain("`");
  });

  // Parsing the preview must not eat text: a leading bullet is a list marker in
  // block Markdown, and dropping it would shorten the line the user reads.
  test("keeps leading block markers in the collapsed thinking summary", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "- inspect the reducer first" }])}
      />,
    );

    expect(screen.getByText("- inspect the reducer first")).toBeTruthy();
  });

  // A block that reduces to nothing would render a chevron promising hidden
  // content beside an empty preview.
  test("shows a non-empty collapsed preview for a thinking block of only punctuation", () => {
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "thinking", content: "---" }])} />,
    );

    expect(screen.getByText("---")).toBeTruthy();
  });

  // The preview is re-parsed on every streaming delta, so its cost must not
  // grow with reasoning that is clipped off the end of the line anyway.
  test("bounds the collapsed thinking preview instead of parsing the whole block", () => {
    const content = "sentence about the reducer. ".repeat(400);
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "thinking", content }])} />,
    );

    const trigger = screen.getByRole("button", { name: /thinking/i });
    // "Thinking" plus a bounded preview, not the ~11KB block.
    expect(trigger.textContent!.length).toBeLessThan(500);
    expect(trigger.textContent).toContain("sentence about the reducer.");
  });

  test("keeps a supplementary Unicode character intact at the preview boundary", () => {
    const content = `${"a".repeat(399)}😀tail`;
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "thinking", content }])} />,
    );

    const trigger = screen.getByRole("button", { name: /thinking/i });
    expect(trigger.textContent).toBe(`Thinking${"a".repeat(399)}😀`);
    expect(trigger.textContent).not.toContain("tail");
  });

  test("expands a long thinking part to show the full text", () => {
    const content =
      "First I inspect the reducer.\n\nThen I trace the dispatch path all the way through the bridge before deciding on a fix.";
    const message = makeMessage([{ type: "thinking", content }]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Collapsed: whitespace is flattened into a single truncated preview line
    expect(container.textContent).toContain(
      "First I inspect the reducer. Then I trace the dispatch path",
    );

    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    // Expanded: the full text renders as markdown paragraphs
    expect(container.textContent).toContain("First I inspect the reducer.");
    expect(container.textContent).toContain(
      "Then I trace the dispatch path all the way through the bridge before deciding on a fix.",
    );
    expect(container.querySelectorAll("p").length).toBeGreaterThan(1);
  });

  test("text parts with task lists render checkboxes directly (no collapsible)", () => {
    const message = makeMessage([
      {
        type: "text",
        content: "Here is a checklist:\n- [x] Done\n- [ ] Todo",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    const checkboxIcons = container.querySelectorAll('[data-task-list-icon="true"]');
    expect(checkboxIcons).toHaveLength(2);
    expect(container.textContent).not.toContain("[x]");
    expect(container.textContent).not.toContain("[ ]");
  });

  test("renders an icon-only copy button in the assistant metadata row", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const message = makeMessage([
      {
        type: "text",
        content: "Copy this answer",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    const copyButton = screen.getByRole("button", { name: "Copy text" });
    expect(copyButton.textContent).toBe("");
    expect(copyButton.parentElement?.className).toContain("pr-0");
    expect(screen.getByText(/Assistant/)).toBeTruthy();

    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Copy this answer");
    });
    expect(screen.getByRole("button", { name: "Copied text" })).toBeTruthy();
  });

  test("copies a user prompt and confirms it after a touch long press", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const message = makeMessage(
      [
        { type: "text", content: "First part" },
        { type: "text", content: "Second part" },
      ],
      { role: "user", id: "user-1" },
    );

    renderInAppCommandScope(<NativeMessage message={message} />);

    const prompt = screen.getByText("First part");
    fireEvent.pointerDown(prompt, {
      pointerType: "touch",
      isPrimary: true,
      clientX: 20,
      clientY: 20,
    });
    await new Promise((resolve) => window.setTimeout(resolve, 30));
    fireEvent.pointerUp(prompt, {
      pointerType: "touch",
      isPrimary: true,
      clientX: 20,
      clientY: 20,
    });

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("First part\n\nSecond part");
      expect(toastSuccessMock).toHaveBeenCalledWith("copied");
    });
  });

  test("shows only the kickoff sentence for a review-package discovery prompt", () => {
    const source = `${REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION}\n\n${wrapSystemInstructions(
      `${REVIEW_VALIDATION_DISCOVERY_PROMPT_PREFIX}"main", then discover its validation plan.\n\n${REVIEW_VALIDATION_DISCOVERY_PROMPT_SIGNATURE} Usually one batched inventory read`,
    )}`;
    const message = makeMessage([{ type: "text", content: source }], {
      role: "user",
      id: "user-discovery",
    });

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText(REVIEW_PACKAGE_PREPARATION_USER_INSTRUCTION)).toBeTruthy();
    expect(document.body.textContent).not.toContain(REVIEW_VALIDATION_DISCOVERY_PROMPT_PREFIX);
    expect(document.body.textContent).not.toContain("Usually one batched inventory read");
  });

  test("long-press copies the full source of a filtered delegated user prompt", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const contract = MULTI_REVIEW_REPORTS_DISPLAY_CONTRACT;
    const visibleSource = `${contract.promptPrefix} Backend context follows.\n\n${contract.openMarker}\n[{"summary":"Hidden copy evidence"}]\n${contract.closeMarker}\n\n${contract.continuationPrefix}"main".`;
    const source = createCoordinatorDelegatedPrompt(
      {
        projectId: "project-1",
        coordinatorId: "coordinator-1",
        conversationId: "conversation-1",
        instruction: COORDINATOR_JOB_DELEGATION_INSTRUCTION,
      },
      visibleSource,
    ).source;
    const message = makeMessage([{ type: "text", content: source }], {
      role: "user",
      id: "user-filtered-copy",
      promptPresentation: COORDINATOR_DELEGATION_PRESENTATION,
    });

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(document.body.textContent).toContain(contract.omissionText);
    expect(document.body.textContent).toContain(COORDINATOR_DELEGATION_OMISSION_TEXT);
    expect(document.body.textContent).not.toContain(COORDINATOR_DELEGATION_FRAME_OPEN);
    expect(document.body.textContent).not.toContain("project-1");
    expect(document.body.textContent).not.toContain("Hidden copy evidence");
    const prompt = screen.getByText(contract.omissionText);
    fireEvent.pointerDown(prompt, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 9,
      clientX: 20,
      clientY: 20,
    });
    await new Promise((resolve) => window.setTimeout(resolve, 30));
    fireEvent.pointerUp(prompt, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 9,
      clientX: 20,
      clientY: 20,
    });

    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(source));
  });

  test("falls back to message content when long-pressing a user prompt without text parts", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const message = makeMessage([], {
      role: "user",
      id: "user-content-fallback",
      content: "Fallback prompt content",
    });

    renderInAppCommandScope(<NativeMessage message={message} />);

    const prompt = screen.getByText("Fallback prompt content");
    fireEvent.pointerDown(prompt, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 7,
      clientX: 20,
      clientY: 20,
    });
    await new Promise((resolve) => window.setTimeout(resolve, 30));
    fireEvent.pointerUp(prompt, {
      pointerType: "touch",
      isPrimary: true,
      pointerId: 7,
      clientX: 20,
      clientY: 20,
    });

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Fallback prompt content");
      expect(toastSuccessMock).toHaveBeenCalledWith("copied");
    });
  });

  test("reports clipboard failures from a user prompt long press", async () => {
    const clipboardError = new Error("clipboard denied");
    const logs = captureLogs();
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {
      throw clipboardError;
    });
    const message = makeMessage([{ type: "text", content: "Prompt that cannot be copied" }], {
      role: "user",
      id: "user-copy-error",
    });

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);

      const prompt = screen.getByText("Prompt that cannot be copied");
      fireEvent.pointerDown(prompt, {
        pointerType: "touch",
        isPrimary: true,
        pointerId: 8,
        clientX: 20,
        clientY: 20,
      });
      await new Promise((resolve) => window.setTimeout(resolve, 30));
      fireEvent.pointerUp(prompt, {
        pointerType: "touch",
        isPrimary: true,
        pointerId: 8,
        clientX: 20,
        clientY: 20,
      });

      await waitFor(() => {
        expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy message text");
      });
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.chat",
          event: "message.copy-failed",
          fields: expect.objectContaining({
            role: "user",
            error: expect.objectContaining({ message: clipboardError.message }),
          }),
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("Prompt that cannot be copied");
      expect(toastSuccessMock).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  test("shows the response duration for an assistant reply to a user", () => {
    const previousMessage = makeMessage([{ type: "text", content: "Question" }], {
      id: "user-duration-start",
      role: "user",
      createdAt: "2026-03-21T10:00:00.000Z",
    });
    const message = makeMessage([{ type: "text", content: "Answer" }], {
      createdAt: "2026-03-21T10:00:45.000Z",
    });

    renderInAppCommandScope(<NativeMessage message={message} previousMessage={previousMessage} />);

    expect(screen.getByText(/responded in 45s/)).toBeTruthy();
  });

  test("truncates a long model label without making response metadata shrink", () => {
    const previousMessage = makeMessage([], {
      id: "user-long-model",
      role: "user",
      createdAt: "2026-03-21T10:00:00.000Z",
    });
    const modelId = "anthropic/claude-sonnet-4-5-20250929-with-a-long-suffix";
    renderInAppCommandScope(
      <div className="w-48">
        <NativeMessage
          message={makeMessage([{ type: "text", content: "Answer" }], {
            createdAt: "2026-03-21T10:01:03.000Z",
            modelId,
          })}
          previousMessage={previousMessage}
        />
      </div>,
    );

    expect(screen.getByText(modelId).className).toContain("truncate");
    expect(screen.getByText(/responded in 1m 3s/).className).toContain("whitespace-nowrap");
  });

  test("shows a response that took more than an hour in hours and minutes", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Answer" }], {
          createdAt: "2026-03-21T11:10:20.000Z",
        })}
        previousMessage={makeMessage([], {
          id: "user-long-start",
          role: "user",
          createdAt: "2026-03-21T10:00:00.000Z",
        })}
      />,
    );

    expect(screen.getByText(/responded in 1h 10m$/)).toBeTruthy();
  });

  test.each([
    [45_400, "45s"],
    [59_700, "1m 0s"],
    [305_000, "5m 5s"],
    [3_599_700, "1h 0m"],
    [4_200_000, "1h 10m"],
  ])("shows a tool call running for %p ms as %p", (elapsedMs, expected) => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "bun test",
            toolName: "bash",
            toolArgs: { command: "bun test" },
            toolUseId: "running-tool",
            toolState: "pending",
            progress: { content: "Running the suite", elapsedMs },
          },
        ])}
      />,
    );

    expect(screen.getByText("Running the suite").nextElementSibling?.textContent).toBe(expected);
  });

  test("rounds a positive sub-second response duration up to one second", () => {
    const previousMessage = makeMessage([], {
      id: "user-subsecond-start",
      role: "user",
      createdAt: "2026-03-21T10:00:00.100Z",
    });
    const message = makeMessage([{ type: "text", content: "Fast answer" }], {
      createdAt: "2026-03-21T10:00:00.400Z",
    });

    renderInAppCommandScope(<NativeMessage message={message} previousMessage={previousMessage} />);

    expect(screen.getByText(/responded in 1s/)).toBeTruthy();
  });

  test("omits response duration for equal, reversed, and invalid timestamps", () => {
    const cases = [
      {
        name: "equal",
        start: "2026-03-21T10:00:00.000Z",
        end: "2026-03-21T10:00:00.000Z",
      },
      {
        name: "reversed",
        start: "2026-03-21T10:00:01.000Z",
        end: "2026-03-21T10:00:00.000Z",
      },
      {
        name: "invalid start",
        start: "not-a-date",
        end: "2026-03-21T10:00:01.000Z",
      },
      {
        name: "invalid end",
        start: "2026-03-21T10:00:00.000Z",
        end: "not-a-date",
      },
    ];
    const first = cases[0]!;
    const { container, rerender } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: first.name }], {
          createdAt: first.end,
        })}
        previousMessage={makeMessage([], {
          id: `user-${first.name}`,
          role: "user",
          createdAt: first.start,
        })}
      />,
    );

    for (const durationCase of cases) {
      rerender(
        <NativeMessage
          message={makeMessage([{ type: "text", content: durationCase.name }], {
            createdAt: durationCase.end,
          })}
          previousMessage={makeMessage([], {
            id: `user-${durationCase.name}`,
            role: "user",
            createdAt: durationCase.start,
          })}
        />,
      );

      expect(container.textContent).not.toContain("responded in");
    }
  });

  test("formats durations at the minute boundary and across midnight", () => {
    const previousMessage = makeMessage([], {
      id: "user-minute-boundary",
      role: "user",
      createdAt: "2026-03-21T10:00:00.000Z",
    });
    const { rerender } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Minute answer" }], {
          createdAt: "2026-03-21T10:01:00.000Z",
        })}
        previousMessage={previousMessage}
      />,
    );

    expect(screen.getByText(/responded in 1m 0s/)).toBeTruthy();

    rerender(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Midnight answer" }], {
          createdAt: "2026-03-22T00:00:30.000Z",
        })}
        previousMessage={makeMessage([], {
          id: "user-midnight-boundary",
          role: "user",
          createdAt: "2026-03-21T23:59:30.000Z",
        })}
      />,
    );

    expect(screen.getByText(/responded in 1m 0s/)).toBeTruthy();
  });

  test("compacts only assistant continuations within the same calendar minute", () => {
    const previousMessage = makeMessage([{ type: "text", content: "First chunk" }], {
      id: "assistant-continuation-start",
      createdAt: "2026-03-21T10:00:10.000Z",
    });
    const { container, rerender } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Same-minute chunk" }], {
          createdAt: "2026-03-21T10:00:55.000Z",
        })}
        previousMessage={previousMessage}
      />,
    );

    expect(container.firstElementChild?.className).toContain("pt-0");
    expect(container.firstElementChild?.className).toContain("pb-3");

    rerender(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Next-minute chunk" }], {
          createdAt: "2026-03-21T10:01:00.000Z",
        })}
        previousMessage={makeMessage([], {
          id: "assistant-minute-boundary",
          createdAt: "2026-03-21T10:00:59.000Z",
        })}
      />,
    );

    expect(container.firstElementChild?.className).toContain("py-3");
    expect(container.firstElementChild?.className).not.toContain("pt-0");

    rerender(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Next-day chunk" }], {
          createdAt: "2026-03-22T00:00:01.000Z",
        })}
        previousMessage={makeMessage([], {
          id: "assistant-day-boundary",
          createdAt: "2026-03-21T23:59:59.000Z",
        })}
      />,
    );

    expect(container.firstElementChild?.className).toContain("py-3");
    expect(container.firstElementChild?.className).not.toContain("pt-0");
  });

  test("shows only the time for a block from today", () => {
    const today = new Date();
    today.setHours(9, 5, 0, 0);
    const createdAt = today.toISOString();
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "text", content: "Fresh" }], { createdAt })} />,
    );
    const timeOnly = today.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    expect(expectedTimeLabel(createdAt)).toBe(timeOnly);
    expect(screen.getByText(timeOnly)).toBeTruthy();
  });

  test("adds the date for a block from an earlier day", () => {
    const earlier = new Date();
    earlier.setDate(earlier.getDate() - 3);
    earlier.setHours(9, 5, 0, 0);
    const createdAt = earlier.toISOString();
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "text", content: "Older" }], { createdAt })} />,
    );
    const day = earlier.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(earlier.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
    });
    const time = earlier.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    expect(screen.getByText(`${day}, ${time}`)).toBeTruthy();
  });

  for (const trigger of ["midnight", "focus", "visibilitychange"] as const) {
    test(`refreshes an unchanged mounted row on ${trigger}`, () => {
      const before = new Date(2026, 10, 9, 23, 59, 59);
      setSystemTime(before);
      let midnightCallback: (() => void) | undefined;
      const realSetTimeout = globalThis.setTimeout;
      const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        delay: number,
        ...args: unknown[]
      ) => {
        if (delay === 1000) midnightCallback = callback;
        return realSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      try {
        const message = makeMessage([{ type: "text", content: "Overnight" }], {
          createdAt: before.toISOString(),
        });
        // Keep capability retry timestamps from the real clock out of this simulated day.
        renderInNodeScope(<NativeMessage message={message} />);
        const time = before.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
        expect(screen.getByText(time)).toBeTruthy();
        expect(midnightCallback).toBeDefined();
        act(() => {
          setSystemTime(new Date(2026, 10, 10, 8));
          if (trigger === "midnight") midnightCallback!();
          else if (trigger === "focus") window.dispatchEvent(new Event("focus"));
          else document.dispatchEvent(new Event("visibilitychange"));
        });
        const date = before.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        expect(screen.getByText(`${date}, ${time}`)).toBeTruthy();
        const staleLabel = screen.queryByText(time);
        expect(staleLabel).toBeNull();
      } finally {
        cleanupNodeScopes();
        timerSpy.mockRestore();
        setSystemTime();
      }
    });
  }

  test("survives a platform time formatter failure", () => {
    const original = Date.prototype.toLocaleTimeString;
    Date.prototype.toLocaleTimeString = function failingFormatter() {
      throw new RangeError("formatter unavailable");
    };
    try {
      renderInAppCommandScope(
        <NativeMessage message={makeMessage([{ type: "text", content: "Still rendered" }])} />,
      );
      expect(screen.getByText("Still rendered")).toBeTruthy();
    } finally {
      Date.prototype.toLocaleTimeString = original;
    }
  });

  test("treats date comparison failures as separate assistant messages", () => {
    const original = Date.prototype.getTime;
    Date.prototype.getTime = function failingGetTime() {
      throw new RangeError("date unavailable");
    };
    try {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([{ type: "text", content: "Second answer" }], {
            id: "assistant-after-date-error",
          })}
          previousMessage={makeMessage([{ type: "text", content: "First answer" }], {
            id: "assistant-before-date-error",
          })}
        />,
      );
      expect(screen.getByText(/Assistant/)).toBeTruthy();
    } finally {
      Date.prototype.getTime = original;
    }
  });

  test("uses uniform part spacing for tool and text blocks", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "Bash",
        toolState: "success",
      },
      {
        type: "tool-result",
        content: "",
      },
      {
        type: "text",
        content: "Text after tool",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    const toolButton = screen.getByRole("button", { name: /Run Command/i });
    expect(toolButton.parentElement?.className).toContain("my-0");

    const text = screen.getByText("Text after tool");
    const markdownWrapper = text.closest(".prose");
    expect(markdownWrapper?.parentElement?.className).toContain("[&_.prose>:first-child]:mt-0");
    expect(markdownWrapper?.parentElement?.className).toContain("[&_.prose>:last-child]:mb-0");
    expect(markdownWrapper?.parentElement?.parentElement?.className).toContain("py-1.5");
    expect(markdownWrapper?.parentElement?.className).not.toContain("pt-2");
  });

  test("displays bash tool invocations as Run Command", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "ls",
        toolName: "bash",
        toolArgs: { command: "ls" },
        toolState: "success",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("button", { name: /Run Command/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /\bbash\b/i }) === null).toBe(true);
  });

  test("loads deferred tool output only after the row is expanded", async () => {
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolOutput: "deferred command output",
    }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "bun test",
            toolName: "bash",
            toolArgs: { command: "bun test" },
            toolState: "success",
            detailRef: "detail-1",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    expect(loadToolDetails).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Run Command/i }));
    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-1"));
    expect(await screen.findByText("deferred command output")).toBeTruthy();
  });

  test("loads a deferred createPlan body eagerly without expanding the row", async () => {
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolOutput: "# Deferred plan\n\nImplement the bounded loader.",
    }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Plan",
            toolName: "createPlan",
            toolState: "success",
            detailRef: "detail-plan-eager",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-plan-eager"));
    expect(await screen.findByRole("heading", { name: "Deferred plan" })).toBeTruthy();
    expect(screen.getByText("Implement the bounded loader.")).toBeTruthy();
  });

  test("shows a deferred createPlan error without a stale loading message", async () => {
    const loadToolDetails = mock(async () => {
      throw new Error("Native agent tool details are no longer available");
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Plan",
            toolName: "createPlan",
            toolState: "failure",
            detailRef: "detail-plan-missing",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    expect(
      await screen.findByText("Native agent tool details are no longer available"),
    ).toBeTruthy();
    expect(screen.queryByText("Loading plan…") === null).toBe(true);
  });

  test("labels a pending createPlan that has not produced content yet", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Plan",
            toolName: "createPlan",
            toolState: "pending",
          },
        ])}
      />,
    );

    expect(screen.getByText("writing...")).toBeTruthy();
    expect(screen.getByText("Writing plan…")).toBeTruthy();
    expect(screen.queryByText("No plan content.") === null).toBe(true);
  });

  test("keeps a deferred row collapsed without parking placeholder prose in it", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "bun test",
            toolName: "bash",
            toolArgs: { command: "bun test" },
            toolState: "success",
            detailRef: "detail-quiet",
          },
        ])}
        loadToolDetails={mock(async (detailRef: string) => ({ detailRef }))}
      />,
    );

    expect(screen.queryByText(/Details load when expanded/i) === null).toBe(true);
    expect(screen.queryByText(/Loading tool details/i) === null).toBe(true);
  });

  test("keeps a deferred row expandable when it has no other content to show", () => {
    // A deferred part's output only arrives *because* the row was expanded, so
    // gating the trigger on already-present output would strand it closed.
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolOutput: "arrived after expanding",
    }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "cursor_shell",
            toolName: "cursor_shell",
            toolState: "success",
            detailRef: "detail-bare",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    const trigger = screen.getByRole("button", { name: /cursor.shell/i });
    expect(trigger.hasAttribute("disabled")).toBe(false);
  });

  test("loads deferred Todo errors through the Todo row's own expansion", async () => {
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolError: "Task update failed after dispatch",
    }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TodoWrite",
            toolName: "TodoWrite",
            toolState: "failure",
            detailRef: "detail-todo-error",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Todo Write/i });
    expect(trigger.hasAttribute("disabled")).toBe(false);
    fireEvent.click(trigger);
    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-todo-error"));
    expect(await screen.findByText("Task update failed after dispatch")).toBeTruthy();
  });

  test("keeps the edit treatment on a deferred diff from a non-edit tool name", async () => {
    /*
     * ACP providers identify a file mutation by diff content, not tool name.
     * Deferring the diff body strips `diff`/`before`/`after`, so without an
     * explicit marker the row is indistinguishable from a location-only hint on
     * a read tool and silently loses its file name.
     */
    const invokeMock = invoke as unknown as ReturnType<typeof mock>;
    const initialInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockClear();
    invokeMock.mockImplementation(async (command: string) =>
      command === "changes_measure_legacy_payload"
        ? {
            provenanceLabelKey: "changes.provenance.legacy-payload",
            additions: { value: 1, quality: "complete", bound: "exact" },
            deletions: { value: 1, quality: "complete", bound: "exact" },
            changedFiles: 1,
            contentLines: null,
            reasonKeys: [],
            files: [
              {
                pathId: "legacy:a",
                oldPathDisplay: "/workspace/src/a.ts",
                newPathDisplay: "/workspace/src/a.ts",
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
                    lines: [
                      { type: "remove", text: "old", oldLine: 1, newLine: null },
                      { type: "add", text: "new", oldLine: null, newLine: 1 },
                    ],
                  },
                ],
              },
            ],
          }
        : undefined,
    );
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolDiff: { diff: "-old\n+new" },
    }));
    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <NativeMessage
            message={makeMessage([
              {
                type: "tool-invocation",
                content: "src/a.ts",
                toolName: "cursor_write",
                toolState: "success",
                detailRef: "detail-diff",
                toolDiff: {
                  filePath: "/workspace/src/a.ts",
                  additions: 3,
                  deletions: 2,
                  deferred: true,
                },
              },
            ])}
            loadToolDetails={loadToolDetails}
          />
        </TerminalProvider>,
      );

      // The file name is the edit row's signature; the generic tool row has none.
      // Provider counts are not shown: only backend measurements are.
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.queryByText("+3") === null).toBe(true);

      const trigger = screen.getByText("a.ts").closest("button")!;
      expect(trigger.hasAttribute("disabled")).toBe(false);
      fireEvent.click(trigger);
      await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-diff"));
      // The loaded body is measured once by the backend and rendered from its hunks.
      expect(await screen.findByText("+new")).toBeTruthy();
      // Recorded counts travel along untouched; the backend prefers the
      // parsed body and uses them only when the body cannot be parsed.
      expect(invokeMock).toHaveBeenCalledWith("changes_measure_legacy_payload", {
        toolName: "cursor_write",
        filePath: "/workspace/src/a.ts",
        diff: "-old\n+new",
        additions: 3,
        deletions: 2,
      });
      expect(screen.getByTestId("legacy-change-badge").textContent).toBe("+1-1");
    } finally {
      invokeMock.mockImplementation(initialInvoke);
    }
  });

  test("routes a location-only diff hint to the generic tool row", () => {
    // The mirror of the case above: metadata with no deferred marker really is
    // just a hint, and must not be dressed up as an edit.
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "src/a.ts",
            toolName: "cursor_read",
            toolState: "success",
            toolDiff: { filePath: "/workspace/src/a.ts" },
          },
        ])}
      />,
    );

    expect(screen.queryByText("a.ts") === null).toBe(true);
  });

  test("surfaces a failed detail load as an error rather than an empty body", async () => {
    const loadToolDetails = mock(async () => {
      throw new Error("Native agent tool details are no longer available");
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "bun test",
            toolName: "bash",
            toolArgs: { command: "bun test" },
            toolState: "success",
            detailRef: "detail-gone",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Run Command/i }));
    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
  });

  test("shows the derived command beside a custom exec tool", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            toolArgs: {
              input: 'const r = await tools.exec_command({ cmd: "git status --short" });',
              command: "git status --short",
            },
            toolState: "success",
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /Exec git status --short success/i,
      }),
    ).toBeTruthy();
  });

  test("previews raw custom-tool input when no command can be derived", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            toolArgs: { input: "const result = await tools.some_custom_action();" },
            toolState: "success",
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /Exec const result = await tools\.some_custom_action\(\); success/i,
      }),
    ).toBeTruthy();
  });

  test.each([
    ["file_path", { file_path: "/repo/src/deep/example.ts" }, "example.ts"],
    ["file_path with no directory", { file_path: "example.ts" }, "example.ts"],
    ["path", { path: "package.json" }, "package.json"],
    ["path with directories", { path: "/repo/src/deep/example.ts" }, "example.ts"],
    ["pattern", { pattern: "**/*.tsx" }, "**/*.tsx"],
    ["regex", { regex: "function\\s+\\w+" }, "function\\s+\\w+"],
    ["url", { url: "https://example.test/a/b?c=d" }, "example.test"],
    ["malformed url", { url: "not a url" }, "not a url"],
    ["query", { query: "how to configure vite" }, "how to configure vite"],
  ])("summarizes %s in the collapsed row", (_label, toolArgs, expected) => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "tool",
            toolName: "tool",
            toolArgs,
            toolState: "success",
          },
        ])}
      />,
    );

    expect(container.textContent).toContain(expected);
  });

  // Glob and Grep carry `path` as the search *root* next to the pattern that
  // actually identifies the call. Reading `path` first labelled them with a
  // directory name and hid what was being searched for.
  test.each([
    ["pattern", { pattern: "*.ts", path: "/workspace/src" }, "*.ts", "src"],
    ["regex", { regex: "TODO\\b", path: "/workspace/src" }, "TODO\\b", "src"],
    ["file_path", { file_path: "/repo/a/exact.ts", path: "/repo/b" }, "exact.ts", "b"],
  ])(
    "prefers %s over a sibling path in the collapsed row",
    (_label, toolArgs, expected, notExpected) => {
      const { container } = renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([
            {
              type: "tool-invocation",
              content: "Glob",
              toolName: "Glob",
              toolArgs,
              toolState: "success",
            },
          ])}
        />,
      );

      expect(container.textContent).toContain(expected);
      expect(
        screen.getByRole("button", {
          name: new RegExp(`glob ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} success`, "i"),
        }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", {
          name: new RegExp(`glob ${notExpected} success`, "i"),
        }) === null,
      ).toBe(true);
    },
  );

  test("prefers a command over every other collapsed-row summary", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "tool",
            toolName: "tool",
            toolArgs: { command: "ls -la", file_path: "/repo/a.ts", query: "unused" },
            toolState: "success",
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /ls -la/i });
    expect(row.textContent).not.toContain("a.ts");
    expect(container.textContent).not.toContain("unused");
  });

  test("keeps a descriptive tool title alongside a raw-input preview", () => {
    // The raw-input fallback is generic, so it must not displace a title that
    // says which server the tool came from.
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "query_docs",
            toolName: "query_docs",
            toolTitle: "context7:query_docs",
            toolArgs: { input: "how do I configure routing" },
            toolState: "success",
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /context7:query_docs/i });
    expect(row.textContent).toContain("how do I configure routing");
  });

  test("lets a specific command displace the tool title", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            toolTitle: "functions:exec",
            toolArgs: { input: "tools.exec_command({cmd:'ls'})", command: "ls" },
            toolState: "success",
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /Exec ls success/i });
    expect(row.textContent).not.toContain("functions:exec");
  });

  test("flattens and caps an oversized command in the collapsed row", () => {
    const command = `echo ${"a".repeat(400)}\n\n\tsecond line`;
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            toolArgs: { command },
            toolState: "success",
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /Exec echo a+…/i });
    const preview = row.textContent ?? "";
    expect(preview).toContain("…");
    expect(preview).not.toContain("\n");
    // 180-char cap plus the tool name and state labels around it.
    expect(preview.length).toBeLessThan(220);
  });

  test("collapses interior whitespace in a raw-input preview", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            toolArgs: { input: "  const a = 1;\n\n\tconst b = 2;  " },
            toolState: "success",
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /Exec const a = 1; const b = 2; success/i,
      }),
    ).toBeTruthy();
  });

  test("keeps the full exec source visible when the row is expanded", () => {
    const input = `const r = await tools.exec_command({ cmd: "${"echo hi; ".repeat(40)}" });`;
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "exec",
            toolName: "exec",
            // `command` is a capped label; the authoritative source is `input`.
            toolArgs: { input, command: "echo hi; echo hi;…" },
            toolState: "success",
          },
        ])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Exec/i }));
    expect(container.textContent).toContain(input);
    expect(container.textContent).toContain("$ echo hi; echo hi;…");
  });

  test("keeps a failed command expanded when its virtualized row remounts", () => {
    const message = makeMessage(
      [
        {
          type: "tool-group",
          content: "",
          parts: [
            {
              type: "tool-invocation",
              content: "",
              toolName: "Bash",
              toolState: "failure",
              toolUseId: "failed-test-run",
              toolArgs: { command: "bun run test" },
              toolError: "workspace test group failed",
            },
          ],
        },
      ],
      { id: "assistant-failed-test-run" },
    );

    const first = renderInAppCommandScope(
      <NativeMessage message={message} agentExpansionScope="environment-1" />,
    );
    const trigger = screen.getByRole("button", {
      name: /Run Command bun run test failure/i,
    });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("workspace test group failed")).toBeTruthy();

    // Expanding changes the virtual row height. The list may unmount and
    // recreate that row while reconciling its measurements, so local state
    // would make the disclosure immediately snap shut again.
    first.unmount();
    renderInAppCommandScope(
      <NativeMessage message={message} agentExpansionScope="environment-1" />,
    );

    expect(
      screen
        .getByRole("button", {
          name: /Run Command bun run test failure/i,
        })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByText("workspace test group failed")).toBeTruthy();
  });

  test("keeps a command expanded after its part index shifts", () => {
    const command = {
      type: "tool-invocation" as const,
      content: "",
      toolName: "Bash",
      toolState: "success" as const,
      toolUseId: "durable-command",
      toolArgs: { command: "bun run typecheck" },
      toolOutput: "no diagnostics",
    };
    const triggerName = /Run Command bun run typecheck success/i;

    const first = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "tool-group", content: "", parts: [command] }], {
          id: "assistant-durable-command",
        })}
        agentExpansionScope="environment-1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: triggerName }));
    first.unmount();

    // The same tool call, now the *second* part because text streamed in ahead
    // of it. Only the durable tool id survives that; a positional key would
    // have moved to `part-1` and read as a different, still-collapsed row.
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            { type: "text", content: "Checking types first." },
            { type: "tool-group", content: "", parts: [command] },
          ],
          { id: "assistant-durable-command" },
        )}
        agentExpansionScope="environment-1"
      />,
    );

    expect(screen.getByRole("button", { name: triggerName }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByText("no diagnostics")).toBeTruthy();
  });

  test("does not leak expansion to a different tool call at the same position", () => {
    const makeCommandMessage = (toolUseId: string, command: string) =>
      makeMessage(
        [
          {
            type: "tool-group",
            content: "",
            parts: [
              {
                type: "tool-invocation",
                content: "",
                toolName: "Bash",
                toolState: "success",
                toolUseId,
                toolArgs: { command },
                toolOutput: `${command} finished`,
              },
            ],
          },
        ],
        { id: "assistant-shared-position" },
      );

    const first = renderInAppCommandScope(
      <NativeMessage
        message={makeCommandMessage("command-a", "bun run lint")}
        agentExpansionScope="environment-1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Run Command bun run lint success/i }));
    first.unmount();

    // Same message id and same part position, but a different tool call. It
    // must not inherit the previous row's disclosure.
    renderInAppCommandScope(
      <NativeMessage
        message={makeCommandMessage("command-b", "bun run build")}
        agentExpansionScope="environment-1"
      />,
    );

    expect(
      screen
        .getByRole("button", { name: /Run Command bun run build success/i })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByText("bun run build finished") === null).toBe(true);
  });

  test("keeps an edit diff expanded when its virtualized row remounts", async () => {
    const message = makeMessage(
      [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Edit",
          toolState: "success",
          toolUseId: "durable-edit",
          toolDiff: {
            filePath: "/repo/src/index.ts",
            before: "const a = 1;\n",
            after: "const a = 2;\n",
          },
        },
      ],
      { id: "assistant-durable-edit" },
    );
    const triggerName = /Edit index\.ts .*success/i;

    // EditToolPart reads the terminal context for its open-diff-in-tab action.
    const first = renderInAppCommandScope(
      <TerminalProvider>
        <NativeMessage message={message} agentExpansionScope="environment-1" />
      </TerminalProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: triggerName }));
    expect(screen.getByText("/repo/src/index.ts")).toBeTruthy();
    first.unmount();

    // Let the remounted row settle its asynchronous legacy diff measurement.
    await act(async () => {
      renderInAppCommandScope(
        <TerminalProvider>
          <NativeMessage message={message} agentExpansionScope="environment-1" />
        </TerminalProvider>,
      );
    });

    expect(screen.getByRole("button", { name: triggerName }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByText("/repo/src/index.ts")).toBeTruthy();
  });

  test("isolates matching message and tool ids between explicit transcript scopes", () => {
    const makeCommandMessage = (command: string) =>
      makeMessage(
        [
          {
            type: "tool-group",
            content: "",
            parts: [
              {
                type: "tool-invocation",
                content: "",
                toolName: "Bash",
                toolState: "success",
                // Tool ids come from the provider, so two environments running the
                // same agent can legitimately collide on one.
                toolUseId: "shared-scoped-command",
                toolArgs: { command },
                toolOutput: "done",
              },
            ],
          },
        ],
        { id: "shared-scoped-message" },
      );

    renderInAppCommandScope(
      <>
        <NativeMessage
          message={makeCommandMessage("first scoped command")}
          agentExpansionScope="transcript-a"
        />
        <NativeMessage
          message={makeCommandMessage("second scoped command")}
          agentExpansionScope="transcript-b"
        />
      </>,
    );

    const first = screen.getByRole("button", { name: /first scoped command/i });
    const second = screen.getByRole("button", { name: /second scoped command/i });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("uses uniform outer spacing for native part wrapper variants", () => {
    const message = makeMessage([
      {
        type: "thinking",
        content: "- [ ] Check wrapper spacing",
      },
      {
        type: "thinking",
        content: "Regular thinking wrapper",
      },
      {
        type: "file",
        content: "/workspace/screenshot.png",
      },
      {
        type: "subagent",
        content: "Lovelace",
        subagentName: "Lovelace",
        toolState: "success",
        subagentActions: [],
      },
      {
        type: "tool-group",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Read",
            toolState: "success",
          },
        ],
      },
      {
        type: "task-group",
        content: "",
        task: {
          type: "tool-invocation",
          content: "",
          toolName: "Task",
          toolTitle: "Task wrapper",
          toolState: "success",
        },
        childTools: [
          {
            type: "tool-invocation",
            content: "",
            toolName: "Bash",
            toolState: "success",
          },
        ],
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("button", { name: /task list/i }).parentElement?.className).toContain(
      "my-0",
    );
    expect(
      screen.getByRole("button", { name: /regular thinking wrapper/i }).parentElement?.className,
    ).toContain("my-0");
    expect(screen.getByRole("button", { name: /screenshot\.png/i }).className).toContain("my-0");
    expect(screen.getByRole("button", { name: /lovelace/i }).parentElement?.className).toContain(
      "my-0",
    );
    expect(container.innerHTML).toContain(
      "my-0 divide-y divide-divider overflow-hidden rounded-lg border border-divider bg-sidebar",
    );
    expect(
      screen.getByRole("button", { name: /task wrapper/i }).parentElement?.parentElement?.className,
    ).toContain("my-0");
  });

  test("does not render an empty tool group shell", () => {
    const message = makeMessage([
      { type: "text", content: "Before tools" },
      {
        type: "tool-group",
        content: "",
        parts: [],
      },
      { type: "text", content: "After tools" },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Before tools");
    expect(container.textContent).toContain("After tools");
    expect(container.querySelector(".border-zinc-700\\/70") === null).toBe(true);
  });

  test("renders Claude Agent task groups as compact agent activity rows", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Run presentation reviewer",
        task: {
          type: "tool-invocation",
          content: "Run presentation reviewer",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
          toolArgs: {
            description: "Review presentation polish",
            prompt: "Inspect the SwiftUI views for layout and navigation issues.",
            subagent_type: "explorer",
          },
        },
        childTools: [
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolTitle: "Read",
            toolState: "success",
            toolArgs: { file_path: "/workspace/Sources/App.swift" },
          },
        ],
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Agent")).toBeTruthy();
    expect(screen.getByText("Review presentation polish (explorer)")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("1 tool")).toBeTruthy();
    expect(screen.getByText("1 update")).toBeTruthy();
    expect(container.textContent).not.toContain('"description"');
    expect(container.textContent).not.toContain("Inspect the SwiftUI views");

    fireEvent.click(screen.getByRole("button", { name: /review presentation polish/i }));

    expect(
      screen.getByText("Inspect the SwiftUI views for layout and navigation issues."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Read App\.swift success/i })).toBeTruthy();
  });

  test("uses an explicit agent name with the description as a secondary header label", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Run reviewer",
        task: {
          type: "tool-invocation",
          content: "Run reviewer",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "success",
          toolArgs: {
            agent_name: "Presentation Reviewer",
            description: "Review presentation polish",
            role: "explorer",
          },
        },
        childTools: [
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolTitle: "Read",
            toolState: "success",
            toolArgs: { file_path: "/workspace/a.ts" },
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    // Explicit name drives the primary label (with role), description is secondary.
    expect(screen.getByText("Presentation Reviewer (explorer)")).toBeTruthy();
    expect(screen.getByText("Review presentation polish")).toBeTruthy();
    expect(screen.getByText("Finished")).toBeTruthy();
  });

  test("falls back to a non-generic tool label when no name or description is present", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Custom tool",
        task: {
          type: "tool-invocation",
          content: "Custom tool",
          toolName: "CustomReviewer",
          toolTitle: "CustomReviewer",
          toolState: "pending",
          toolArgs: {},
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("CustomReviewer")).toBeTruthy();
  });

  test("falls back to the Subagent label for a generic agent tool with no metadata", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Subagent")).toBeTruthy();
  });

  test("shows a waiting preview and empty state while a pending agent has no child tools", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
          toolArgs: { subagent_type: "explorer" },
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Waiting for activity.")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /subagent/i }));

    expect(screen.getByText("No child actions yet.")).toBeTruthy();
  });

  test("uses the response fallback for a whitespace-only latest text update", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
        },
        childTools: [
          {
            type: "text",
            content: "  \n\t  ",
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Response")).toBeTruthy();
    expect(screen.queryByText("Waiting for activity.") === null).toBe(true);
  });

  test("uses external tmux usage counts for agent task rows when available", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
          toolUseCount: 8,
          tokenCount: 20_400,
          tokenCountText: "20.4k tokens",
          toolArgs: {
            description: "Review API-client source modules group 1",
            subagent_type: "Explore",
          },
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("8 tool uses")).toBeTruthy();
    expect(screen.getByText("20.4k tokens")).toBeTruthy();
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("renders adjacent agents inside a compact shared block", () => {
    const message = makeMessage(
      [
        {
          type: "subagent",
          content: "Reviewer",
          subagentName: "Reviewer",
          toolState: "pending",
          subagentActions: [],
        },
        {
          type: "subagent",
          content: "Tester",
          subagentName: "Tester",
          toolState: "success",
          subagentActions: [],
        },
      ],
      { modelId: "gpt-5.6-sol" },
    );

    renderInAppCommandScope(<NativeMessage message={message} />);

    const agentGroup = screen.getByRole("region", { name: "2 agents" });
    const modelLabel = screen.getByText("gpt-5.6-sol");
    const sharedCard = agentGroup.querySelector(".rounded-lg");
    const reviewerTrigger = screen.getByRole("button", { name: /reviewer/i });
    const testerTrigger = screen.getByRole("button", { name: /tester/i });

    expect(agentGroup).toBeTruthy();
    expect(screen.getByText("Agents")).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
    expect(screen.getByText("Reviewer")).toBeTruthy();
    expect(screen.getByText("Tester")).toBeTruthy();
    expect(agentGroup.querySelectorAll(".rounded-lg")).toHaveLength(1);
    expect(sharedCard).toBeTruthy();
    expect(getClassTokens(sharedCard)).toContain("divide-y");
    expect(sharedCard?.contains(reviewerTrigger)).toBe(true);
    expect(sharedCard?.contains(testerTrigger)).toBe(true);
    expect(getClassTokens(reviewerTrigger.parentElement)).not.toContain("rounded-lg");
    expect(getClassTokens(testerTrigger.parentElement)).not.toContain("rounded-lg");
    expect(screen.getAllByText("gpt-5.6-sol")).toHaveLength(1);
    expect(
      agentGroup.compareDocumentPosition(modelLabel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("keeps a standalone agent in its own card without an agents group", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Reviewer",
            subagentId: "agent-solo",
            subagentName: "Reviewer",
            toolState: "success",
          },
        ])}
      />,
    );

    const trigger = screen.getByRole("button", { name: /reviewer/i });
    expect(screen.queryByRole("region", { name: /agents/i }) === null).toBe(true);
    expect(getClassTokens(trigger.parentElement)).toContain("rounded-lg");
  });

  test("counts pending task children and undefined states as active but not terminal agents", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Task reviewer",
        task: {
          type: "tool-invocation",
          content: "Task reviewer",
          toolUseId: "task-1",
          toolState: "pending",
        },
        childTools: [],
      },
      {
        type: "subagent",
        content: "Failed reviewer",
        subagentId: "agent-failed",
        toolState: "failure",
      },
      {
        type: "subagent",
        content: "Unreported reviewer",
        subagentId: "agent-unreported",
      },
      {
        type: "subagent",
        content: "Finished reviewer",
        subagentId: "agent-finished",
        toolState: "success",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("region", { name: "4 agents" })).toBeTruthy();
    expect(screen.getByText("2 active")).toBeTruthy();
    expect(screen.getAllByText("Active")).toHaveLength(2);
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.getAllByText("Waiting for activity.")).toHaveLength(2);
    expect(screen.getAllByText("No activity captured.")).toHaveLength(2);
  });

  test("preserves an expanded agent when an adjacent streaming agent creates a group", () => {
    const firstAgent: NativeMessagePart = {
      type: "subagent",
      content: "Reviewer",
      subagentId: "agent-1",
      subagentName: "Reviewer",
      subagentPrompt: "Inspect the original task details",
      toolState: "pending",
      subagentActions: [],
    };
    const { rerender } = renderInAppCommandScope(
      <NativeMessage message={makeMessage([firstAgent])} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));
    expect(screen.getAllByText("Inspect the original task details")).toHaveLength(2);

    rerender(
      <NativeMessage
        message={makeMessage([
          firstAgent,
          {
            type: "subagent",
            content: "Tester",
            subagentId: "agent-2",
            subagentName: "Tester",
            toolState: "pending",
            subagentActions: [],
          },
        ])}
      />,
    );

    expect(screen.getByRole("region", { name: "2 agents" })).toBeTruthy();
    expect(screen.getAllByText("Inspect the original task details")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /reviewer/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  test("keeps an expanded agent open when its virtualized row remounts", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Reviewer",
        subagentId: "agent-remount",
        subagentName: "Reviewer",
        subagentPrompt: "Inspect the streaming transcript",
        toolState: "pending",
        subagentActions: [],
      },
    ]);

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));
    expect(screen.getByRole("button", { name: /reviewer/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );

    first.unmount();
    renderInAppCommandScope(<NativeMessage message={message} />);

    const remountedTrigger = screen.getByRole("button", { name: /reviewer/i });
    expect(remountedTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText("Inspect the streaming transcript")).toHaveLength(2);

    fireEvent.click(remountedTrigger);
    expect(remountedTrigger.getAttribute("aria-expanded")).toBe("false");
  });

  test("isolates matching standalone agent ids between messages", () => {
    renderInAppCommandScope(
      <>
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "First reviewer",
                subagentId: "shared-agent-id",
                subagentName: "First reviewer",
              }),
            ],
            { id: "assistant-first-agent" },
          )}
        />
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "Second reviewer",
                subagentId: "shared-agent-id",
                subagentName: "Second reviewer",
              }),
            ],
            { id: "assistant-second-agent" },
          )}
        />
      </>,
    );

    const first = screen.getByRole("button", { name: /first reviewer/i });
    const second = screen.getByRole("button", { name: /second reviewer/i });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("isolates matching message and agent ids between containers", () => {
    renderInAppCommandScope(
      <>
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "First container reviewer",
                subagentId: "shared-container-agent",
                subagentName: "First container reviewer",
              }),
            ],
            { id: "shared-container-message" },
          )}
          containerId="container-a"
        />
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "Second container reviewer",
                subagentId: "shared-container-agent",
                subagentName: "Second container reviewer",
              }),
            ],
            { id: "shared-container-message" },
          )}
          containerId="container-b"
        />
      </>,
    );

    const first = screen.getByRole("button", {
      name: /first container reviewer/i,
    });
    const second = screen.getByRole("button", {
      name: /second container reviewer/i,
    });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("isolates matching message and agent ids between explicit transcript scopes", () => {
    renderInAppCommandScope(
      <>
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "First scoped reviewer",
                subagentId: "shared-scoped-agent",
                subagentName: "First scoped reviewer",
              }),
            ],
            { id: "shared-scoped-message" },
          )}
          agentExpansionScope="transcript-a"
        />
        <NativeMessage
          message={makeMessage(
            [
              makeStandaloneSubagentPart({
                content: "Second scoped reviewer",
                subagentId: "shared-scoped-agent",
                subagentName: "Second scoped reviewer",
              }),
            ],
            { id: "shared-scoped-message" },
          )}
          agentExpansionScope="transcript-b"
        />
      </>,
    );

    const first = screen.getByRole("button", { name: /first scoped reviewer/i });
    const second = screen.getByRole("button", { name: /second scoped reviewer/i });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("keeps agent expansion open when a container id resolves after mount", () => {
    const message = makeMessage(
      [
        makeStandaloneSubagentPart({
          subagentId: "late-container-agent",
          subagentName: "Late container reviewer",
        }),
      ],
      { id: "late-container-message" },
    );
    const view = renderInAppCommandScope(<NativeMessage message={message} />);
    const trigger = screen.getByRole("button", {
      name: /late container reviewer/i,
    });

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    view.rerender(<NativeMessage message={message} containerId="container-1" />);

    expect(
      screen
        .getByRole("button", { name: /late container reviewer/i })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  test("isolates id-less task agents with the same generic tool fallback between messages", () => {
    renderInAppCommandScope(
      <>
        <NativeMessage
          message={makeMessage(
            [
              makeAgentTaskGroupPart({
                task: {
                  toolUseId: undefined,
                  subagentId: undefined,
                  toolName: "Agent",
                  toolArgs: { description: "First task agent" },
                },
              }),
            ],
            { id: "assistant-first-task" },
          )}
        />
        <NativeMessage
          message={makeMessage(
            [
              makeAgentTaskGroupPart({
                task: {
                  toolUseId: undefined,
                  subagentId: undefined,
                  toolName: "Agent",
                  toolArgs: { description: "Second task agent" },
                },
              }),
            ],
            { id: "assistant-second-task" },
          )}
        />
      </>,
    );

    const first = screen.getByRole("button", { name: /first task agent/i });
    const second = screen.getByRole("button", { name: /second task agent/i });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("isolates id-less task agents within one message by part position", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolUseId: undefined,
              subagentId: undefined,
              toolName: "Agent",
              toolArgs: { description: "First positional task" },
            },
          }),
          makeAgentTaskGroupPart({
            task: {
              toolUseId: undefined,
              subagentId: undefined,
              toolName: "Agent",
              toolArgs: { description: "Second positional task" },
            },
          }),
        ])}
      />,
    );

    const first = screen.getByRole("button", { name: /first positional task/i });
    const second = screen.getByRole("button", { name: /second positional task/i });
    fireEvent.click(first);

    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
  });

  test("keeps an expanded task agent open when its virtualized row remounts", () => {
    const message = makeMessage(
      [
        makeAgentTaskGroupPart({
          task: {
            toolUseId: "task-remount",
            toolArgs: {
              description: "Remount reviewer",
              prompt: "Inspect the task-group transcript",
            },
          },
        }),
      ],
      { id: "assistant-task-remount" },
    );

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /remount reviewer/i }));
    expect(screen.getByText("Inspect the task-group transcript")).toBeTruthy();

    first.unmount();
    renderInAppCommandScope(<NativeMessage message={message} />);

    const remountedTrigger = screen.getByRole("button", {
      name: /remount reviewer/i,
    });
    expect(remountedTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Inspect the task-group transcript")).toBeTruthy();
  });

  test("propagates the container id through grouped subagent actions", async () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Reviewer",
        subagentId: "agent-1",
        subagentName: "Reviewer",
        toolState: "pending",
        subagentActions: [
          {
            type: "file",
            content: "relative-preview.png",
            fileUrl: "relative-preview.png",
          },
        ],
      },
      {
        type: "subagent",
        content: "Tester",
        subagentId: "agent-2",
        subagentName: "Tester",
        toolState: "pending",
        subagentActions: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} containerId="container-1" />);

    fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));
    const previewButton = screen.getAllByRole("button", { name: /relative-preview\.png/i }).at(-1);
    expect(previewButton).toBeTruthy();
    fireEvent.click(previewButton!);

    expect(await screen.findByAltText("relative-preview.png")).toBeTruthy();
  });

  test("renders initial-prompt XML as an image thumbnail that opens full size", async () => {
    const rawContent = [
      "Use this screenshot",
      '<attached-files><attachment type="image" path="/tmp/initial-shot.png" filename="initial-shot.png" /></attached-files>',
    ].join("\n");
    const message = makeMessage([{ type: "text", content: rawContent }], {
      id: "initial-prompt-image",
      role: "user",
      content: rawContent,
    });

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Use this screenshot")).toBeTruthy();
    expect(screen.queryByText(/attached-files/) === null).toBe(true);
    const thumbnail = await screen.findByAltText("Thumbnail: initial-shot.png");
    Object.defineProperties(thumbnail, {
      naturalWidth: { value: 1920 },
      naturalHeight: { value: 1080 },
    });
    fireEvent.load(thumbnail);
    // The whole image fits the tile width; it is never cropped to a fixed height.
    expect(thumbnail.className).toContain("object-contain");
    expect(thumbnail.className).toContain("h-auto");
    expect(thumbnail.className).not.toContain("object-cover");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open full image: initial-shot.png",
      }),
    );

    expect(
      screen.getByRole("dialog", {
        name: "Image preview: initial-shot.png",
      }),
    ).toBeTruthy();
    expect(screen.getByAltText("initial-shot.png")).toBeTruthy();
  });

  test("renders a structured attachment part as an image thumbnail", async () => {
    // The shape the Codex bridge publishes for a live turn: `content` is the
    // workspace path and `fileUrl` is the inline data it still has in hand.
    const message = makeMessage(
      [
        { type: "text", content: "Inspect the diagram" },
        {
          type: "file",
          content: "/workspace/.orkestrator/initial-prompt/staged.png",
          fileUrl: "data:image/png;base64,iVBORw0KGgo=",
          filename: "diagram.png",
        },
      ],
      { id: "codex-structured-image", role: "user", content: "Inspect the diagram" },
    );

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Inspect the diagram")).toBeTruthy();
    expect(await screen.findByAltText("Thumbnail: diagram.png")).toBeTruthy();
  });

  test("loads a deferred inline image from its detail reference", async () => {
    // OpenCode persists a pasted attachment as a data URL and a bare filename,
    // so the projection moves the bytes behind `detailRef`; with no readable
    // path the renderer must fetch them rather than show an empty tile.
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      fileDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "image",
            content: "clipboard.png",
            filename: "clipboard.png",
            imageSource: "attachment",
            detailRef: "detail-image-1",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-image-1", true));
    const thumbnail = (await screen.findByAltText("Thumbnail: clipboard.png")) as HTMLImageElement;
    expect(thumbnail.src).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  test("reports a deferred image as unavailable when its loader rejects", async () => {
    const loadToolDetails = mock(async () => {
      throw new Error("Native agent tool details are no longer available");
    });
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "image",
            content: "clipboard.png",
            filename: "clipboard.png",
            imageSource: "attachment",
            detailRef: "detail-image-missing",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-image-missing", true));
    expect(await screen.findByText("preview unavailable")).toBeTruthy();
  });

  test("reports a deferred image as unavailable when the resolved detail has no bytes", async () => {
    // The backend stores an error stub when a payload exceeds the detail cache,
    // so a resolved reference can legitimately carry no `fileDataUrl`.
    const loadToolDetails = mock(async (detailRef: string) => ({ detailRef }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "image",
            content: "clipboard.png",
            filename: "clipboard.png",
            imageSource: "attachment",
            detailRef: "detail-image-empty",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    expect(await screen.findByText("preview unavailable")).toBeTruthy();
  });

  test("reports a deferred image as unavailable without a detail loader", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "image",
            content: "clipboard.png",
            filename: "clipboard.png",
            imageSource: "attachment",
            detailRef: "detail-image-no-loader",
          },
        ])}
      />,
    );

    return waitFor(() => expect(screen.getByText("preview unavailable")).toBeTruthy());
  });

  test("renders a caption-only image as a quiet row rather than a broken thumbnail", () => {
    // Codex reports an image with no path when the item carries no bytes.
    // Forcing the image treatment would immediately fail its eager load.
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          { type: "image", content: "a generated cat", imageSource: "generated" },
        ])}
      />,
    );

    expect(screen.getByText("a generated cat")).toBeTruthy();
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    expect(screen.queryByAltText(/Thumbnail:/) === null).toBe(true);
  });

  test("previews a Claude image read the same way Codex imageView is shown", async () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolState: "success",
            toolArgs: { file_path: "/workspace/assets/shot.png" },
          },
        ])}
      />,
    );

    expect(screen.getByText("Image read")).toBeTruthy();
    expect(await screen.findByAltText("Thumbnail: shot.png")).toBeTruthy();
  });

  test("previews Cursor and OpenCode image reads from their path argument names", async () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "read",
            toolName: "read",
            toolState: "success",
            toolTitle: "/tmp/cursor-shot.png",
            toolArgs: { path: "/tmp/cursor-shot.png" },
          },
          {
            type: "tool-invocation",
            content: "read",
            toolName: "read",
            toolState: "success",
            toolArgs: { filePath: "/workspace/docs/opencode.webp" },
          },
        ])}
      />,
    );

    expect(screen.getAllByText("Image read")).toHaveLength(2);
    expect(await screen.findByAltText("Thumbnail: cursor-shot.png")).toBeTruthy();
    expect(await screen.findByAltText("Thumbnail: opencode.webp")).toBeTruthy();
  });

  test("keeps a relative host image read as a plain tool row", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolState: "success",
            toolArgs: { file_path: "screens/shot.png" },
          },
        ])}
      />,
    );

    expect(screen.queryByText("Image read") === null).toBe(true);
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    expect(screen.queryByAltText(/Thumbnail:/) === null).toBe(true);
  });

  test("mounts an image-read preview only after the tool settles", async () => {
    const pending = makeMessage([
      {
        type: "tool-invocation",
        content: "Read",
        toolName: "Read",
        toolUseId: "read-pending-1",
        toolState: "pending",
        toolArgs: { file_path: "/workspace/screens/shot.png" },
      },
    ]);
    const { rerender } = renderInAppCommandScope(<NativeMessage message={pending} />);

    expect(screen.queryByText("Image read") === null).toBe(true);
    expect(screen.queryByAltText(/Thumbnail:/) === null).toBe(true);

    rerender(
      <NativeMessage
        message={makeMessage([
          {
            ...pending.parts[0]!,
            toolState: "success",
          },
        ])}
      />,
    );

    expect(screen.getByText("Image read")).toBeTruthy();
    expect(await screen.findByAltText("Thumbnail: shot.png")).toBeTruthy();
  });

  test("prefers a first-class image returned by the same tool call", async () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolUseId: "read-with-image-1",
            toolState: "success",
            toolArgs: { file_path: "/workspace/screens/shot.png" },
          },
          {
            type: "image",
            content: "shot.png",
            sourcePartId: "image:read-with-image-1:0",
            imageSource: "viewed",
            fileUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        ])}
      />,
    );

    expect(screen.getAllByText("Image read")).toHaveLength(1);
    expect(await screen.findByAltText("Thumbnail: shot.png")).toBeTruthy();
  });

  test("does not preview a failed image read or a read of a non-image", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolState: "failure",
            toolArgs: { file_path: "/workspace/missing.png" },
            toolError: "File not found",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolState: "success",
            toolArgs: { file_path: "/workspace/notes.ts" },
          },
        ])}
      />,
    );

    expect(screen.queryByText("Image read") === null).toBe(true);
    expect(screen.getByText("failure")).toBeTruthy();
  });

  test("does not treat a deferred file reference as an image", () => {
    const loadToolDetails = mock(async (detailRef: string) => ({ detailRef }));
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "file",
            content: "report.txt",
            filename: "report.txt",
            detailRef: "detail-file-1",
          },
        ])}
        loadToolDetails={loadToolDetails}
      />,
    );

    expect(screen.getByText("report.txt")).toBeTruthy();
    expect(screen.queryByText("preview unavailable") === null).toBe(true);
    expect(loadToolDetails).not.toHaveBeenCalled();
  });

  test("renders only the user text and image when an initial prompt includes path boilerplate", async () => {
    const rawContent =
      "Make the profile match\n\n" +
      "Attached files have been saved in the workspace. Use these paths as task context:\n" +
      "- screenshot.png: /tmp/screenshot.png";
    const message = makeMessage(
      [
        { type: "text", content: rawContent },
        {
          type: "file",
          content: "/tmp/screenshot.png",
          fileUrl: "/tmp/screenshot.png",
          filename: "screenshot.png",
        },
      ],
      { id: "initial-prompt-path-reference", role: "user", content: rawContent },
    );

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Make the profile match")).toBeTruthy();
    expect(screen.queryByText(/Attached files have been saved/) === null).toBe(true);
    expect(await screen.findByAltText("Thumbnail: screenshot.png")).toBeTruthy();
    // The thumbnail is the attachment; its filename caption is not repeated.
    expect(screen.queryByText("screenshot.png") === null).toBe(true);
  });

  test("renders a rehydrated attachment part, which has a path but no inline data", async () => {
    // The same attachment after a reload: the bridge rebuilt it from the
    // persisted marker, so the renderer has to read the bytes from the path.
    const message = makeMessage(
      [
        { type: "text", content: "Inspect the diagram" },
        {
          type: "file",
          content: "/workspace/.orkestrator/initial-prompt/staged.png",
          fileUrl: "/workspace/.orkestrator/initial-prompt/staged.png",
          filename: "diagram.png",
        },
      ],
      { id: "codex-rehydrated-image", role: "user", content: "Inspect the diagram" },
    );

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(await screen.findByAltText("Thumbnail: diagram.png")).toBeTruthy();
  });

  test("shows Codex agent identity, counts, and expandable updates", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Heisenberg",
        subagentId: "codex-reviewer",
        subagentName: "Heisenberg",
        subagentRole: "correctness_review",
        subagentPrompt: "Review the transcript ordering change.",
        toolState: "pending",
        subagentActionCount: 1,
        subagentActions: [
          { type: "text", content: "Checking the message ordering." },
          {
            type: "tool-invocation",
            content: "Inspect the renderer",
            toolName: "read",
            toolState: "success",
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    const agent = screen.getByRole("button", {
      name: /Heisenberg \(correctness_review\)/i,
    });
    expect(screen.getByText("1 tool")).toBeTruthy();
    expect(screen.getByText("2 updates")).toBeTruthy();
    // Working: the prompt lives in the expanded body only, so the collapsed row
    // is free to report what the child is doing right now.
    expect(screen.queryByText("Review the transcript ordering change.") === null).toBe(true);
    expect(screen.queryByText("Task ·") === null).toBe(true);

    fireEvent.click(agent);

    expect(agent.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Review the transcript ordering change.")).toBeTruthy();
    expect(screen.getByText("Checking the message ordering.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Read success$/i })).toBeTruthy();
  });

  test("previews the spawn prompt once a Codex agent has finished", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Heisenberg",
        subagentId: "codex-reviewer-done",
        subagentName: "Heisenberg",
        subagentPrompt: "Review the transcript ordering change.",
        toolState: "success",
        subagentActions: [
          {
            type: "tool-invocation",
            content: "Inspect the renderer",
            toolName: "read",
            toolState: "success",
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.getByText("Task ·")).toBeTruthy();
    expect(screen.getByText("Review the transcript ordering change.")).toBeTruthy();
  });

  test("centers single-line agent and task headers while keeping preview rows top-aligned", () => {
    const { rerender } = renderInAppCommandScope(
      <BackgroundTaskCard
        task={{ id: "task-1", description: "Install dependencies", status: "completed" }}
        command="Install dependencies"
        open={false}
        onOpenChange={() => {}}
      />,
    );

    const singleLineTask = screen.getByRole("button", { name: /Task Install dependencies/ });
    expect(
      singleLineTask
        .closest('[data-background-task-id="task-1"]')
        ?.getAttribute("data-background-task-status"),
    ).toBe("completed");
    expect(getClassTokens(singleLineTask)).toContain("items-center");
    expect(getClassTokens(singleLineTask)).not.toContain("items-start");

    rerender(
      <BackgroundTaskCard
        task={{ id: "task-1", description: "Install dependencies", status: "completed" }}
        command="bun install"
        open={false}
        onOpenChange={() => {}}
      />,
    );

    const twoLineTask = screen.getByRole("button", { name: /Task Install dependencies/ });
    expect(getClassTokens(twoLineTask)).toContain("items-start");
    expect(getClassTokens(twoLineTask)).not.toContain("items-center");

    rerender(
      <NativeMessage
        platform="cursor"
        message={makeMessage([
          {
            type: "subagent",
            content: "Reviewer",
            subagentName: "Reviewer",
            toolState: "success",
            subagentActions: [],
          },
        ])}
      />,
    );

    const singleLineAgent = screen.getByRole("button", { name: /Agent Reviewer Finished/ });
    expect(getClassTokens(singleLineAgent.firstElementChild)).toContain("items-center");
    expect(getClassTokens(singleLineAgent.firstElementChild)).not.toContain("items-start");
  });

  test("shows a background task timer in the lower-right control rail", () => {
    const startedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(startedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <BackgroundTaskCard
          task={{
            id: "task-1",
            description: "Run validation",
            status: "running",
            startedAt,
          }}
          command="mise run test"
          open={false}
          onOpenChange={() => {}}
          onStop={async () => true}
        />,
      );

      const timer = screen.getByText("2m 5s");
      expect(getClassTokens(timer)).toContain("tabular-nums");
      expect(getClassTokens(timer.parentElement)).toEqual(
        expect.arrayContaining(["self-stretch", "items-end", "justify-between"]),
      );
      expect(screen.getByRole("button", { name: "Stop Run validation" })).toBeTruthy();
    } finally {
      Date.now = originalNow;
    }
  });

  test("centres a lone background task timer on a one-line header", () => {
    const startedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(startedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <BackgroundTaskCard
          task={{
            id: "task-1",
            description: "until grep -q DONE log",
            status: "running",
            startedAt,
          }}
          command="until grep -q DONE log"
          open={false}
          onOpenChange={() => {}}
          onStop={async () => true}
        />,
      );

      const rail = screen.getByText("2m 5s").parentElement;
      expect(getClassTokens(rail)).toContain("self-center");
      expect(getClassTokens(rail)).not.toContain("self-stretch");
      expect(getClassTokens(screen.getByText("2m 5s"))).not.toContain("mt-auto");
    } finally {
      Date.now = originalNow;
    }
  });

  test("freezes a completed background task timer at its backend settle clock", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "task-1",
          description: "Run validation",
          status: "completed",
          startedAt: "2026-03-21T10:00:00.000Z",
          settledAt: "2026-03-21T10:02:05.000Z",
        }}
        command="mise run test"
        open={false}
        onOpenChange={() => {}}
        onStop={async () => true}
      />,
    );

    expect(screen.getByText("2m 5s")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop Run validation" }) === null).toBe(true);
  });

  test("explains a task with no launch row from its own record", async () => {
    /*
     * A card synthesised from the snapshot has no command or launch output, so
     * it used to have nothing to expand: the reader could see a task failed
     * but never why. The record's own report is what it can show.
     */
    const invokeMock = invoke as unknown as ReturnType<typeof mock>;
    invokeMock.mockClear();
    const outputFile = "/tmp/claude/tasks/task-1.output";
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <BackgroundTaskCard
          task={{
            id: "task-1",
            description: "Run VoiceOver check",
            status: "failed",
            error: "Command failed with exit code 1",
            summary: 'Background command "Run VoiceOver check" failed with exit code 1',
            outputFile,
            usage: { totalTokens: 0, toolUses: 0, durationMs: 35_000 },
          }}
          open={open}
          onOpenChange={setOpen}
        />
      );
    }
    renderInAppCommandScope(<Harness />);

    // The collapsed row leads with the failure.
    expect(screen.getByText("Command failed with exit code 1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Task Run VoiceOver check/ }));

    expect(screen.getByText("Error")).toBeTruthy();
    expect(
      screen.getByText('Background command "Run VoiceOver check" failed with exit code 1'),
    ).toBeTruthy();
    expect(screen.getByText(outputFile)).toBeTruthy();
    // A shell task reports zero counts, which would only be noise.
    expect(screen.queryByText(/tool uses?$/) === null).toBe(true);
    expect(screen.queryByText(/tokens$/) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Reveal output file" }));
    expect(invokeMock).toHaveBeenCalledWith("reveal_in_file_manager", { path: outputFile });

    fireEvent.click(screen.getByRole("button", { name: "Copy output file path" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(outputFile));
  });

  for (const toolName of ["Agent", "Task", "Bash"]) {
    test(`${toolName} keeps outcome details when its synthesized row is replaced by a loaded launch`, async () => {
      const task = {
        id: "outcome-task",
        description: "Review validation",
        status: "failed" as const,
        settledAt: "2026-03-21T10:02:00.000Z",
        error: "Validation failed",
        summary: "Two checks failed",
        outputFile: "/tmp/tasks/shared.output",
        usage: { totalTokens: 12_000, toolUses: 7, durationMs: 1_000 },
      };
      const invokeMock = invoke as unknown as ReturnType<typeof mock>;
      invokeMock.mockClear();
      const rows = rowlessBackgroundTaskMessages([task], [makeMessage([])]);
      const view = renderInAppCommandScope(<NativeMessage platform="claude" message={rows[0]!} />);
      fireEvent.click(screen.getByRole("button", { name: /Task Review validation/ }));
      expect(screen.getByText("Two checks failed")).toBeTruthy();
      const loaded = makeMessage([
        makeAgentTaskGroupPart({
          task: {
            toolName,
            toolTitle: toolName,
            toolState: "success",
            toolUseId: "loaded-launch",
            toolArgs: { description: task.description, run_in_background: true },
            backgroundTask: task,
          },
        }),
      ]);
      // Re-enter through the same NativeMessage route with the actual launch loaded.
      view.rerender(<NativeMessage platform="claude" message={loaded} />);
      const row = screen.getByRole("button", {
        name: new RegExp(`${toolName === "Bash" ? "Task" : "Agent"} Review validation`),
      });
      if (screen.queryByText("Summary") === null) fireEvent.click(row);
      expect(screen.getByText("Error")).toBeTruthy();
      expect(screen.getByText("Two checks failed")).toBeTruthy();
      expect(screen.getByText("7 tool uses")).toBeTruthy();
      expect(screen.getByText("12k tokens")).toBeTruthy();
      expect(screen.getByText(task.outputFile)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Reveal output file" }));
      expect(invokeMock).toHaveBeenCalledWith("reveal_in_file_manager", { path: task.outputFile });
      invokeMock.mockClear();
      // Identical path, different filesystem: container output is copyable only.
      view.rerender(<NativeMessage platform="claude" containerId="container-1" message={loaded} />);
      expect(screen.queryByRole("button", { name: "Reveal output file" }) === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Copy output file path" }));
      await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(task.outputFile));
      expect(invokeMock).not.toHaveBeenCalledWith("reveal_in_file_manager", {
        path: task.outputFile,
      });
    });
  }

  test("shows a summary that only repeats the failure once", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "task-1",
          description: "Build",
          status: "failed",
          error: "exit code 2",
          summary: "exit code 2",
          usage: { totalTokens: 12_000, toolUses: 7, durationMs: 1_000 },
        }}
        open
        onOpenChange={() => {}}
      />,
    );

    // Once in the collapsed row, once in the body — never a second "Summary".
    expect(screen.getAllByText("exit code 2")).toHaveLength(2);
    expect(screen.queryByText("Summary") === null).toBe(true);
    expect(screen.getByText("7 tool uses")).toBeTruthy();
    expect(screen.getByText("12k tokens")).toBeTruthy();
  });

  test("leaves a task whose only details are its counts unexpandable", () => {
    // Usage used to be the whole body of such a task. It now sits in the
    // header, so there is nothing left to expand.
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "repeat-task",
          description: "Build",
          status: "completed",
          summary: " Build ",
          usage: { totalTokens: 100, toolUses: 1, durationMs: 100 },
        }}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getAllByText("Build")).toHaveLength(1);
    expect(screen.queryByText("Summary") === null).toBe(true);
    expect(screen.getByText("1 tool use")).toBeTruthy();
    expect(screen.getByText("100 tokens")).toBeTruthy();
    expect(screen.queryByText("Task ID") === null).toBe(true);
    expect((screen.getByRole("button", { name: /Task Build/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("shows a live task's usage in the header's top-right rail above its timer", () => {
    const startedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(startedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <BackgroundTaskCard
          task={{
            id: "task-1",
            description: "Review validation",
            status: "running",
            startedAt,
            usage: { totalTokens: 12_000, toolUses: 7, durationMs: 1_000 },
          }}
          open={false}
          onOpenChange={() => {}}
          onStop={async () => true}
        />,
      );

      const tools = screen.getByText("7 tool uses");
      const rail = screen.getByText("2m 5s").parentElement;
      expect(getClassTokens(rail)).toEqual(
        expect.arrayContaining(["self-stretch", "items-end", "justify-between"]),
      );
      expect(rail?.firstElementChild?.contains(tools)).toBe(true);
      expect(rail?.contains(screen.getByText("12k tokens"))).toBe(true);

      // Icons replace the words: the full phrase is screen-reader text and a
      // tooltip, and tools and tokens share one line.
      const toolStat = tools.parentElement;
      expect(toolStat?.getAttribute("title")).toBe("7 tool uses");
      expect(toolStat?.querySelector("svg")).toBeTruthy();
      expect(toolStat?.querySelector("[aria-hidden='true']:not(svg)")?.textContent).toBe("7");
      expect(getClassTokens(tools)).toContain("sr-only");
      const tokenStat = screen.getByText("12k tokens").parentElement;
      expect(tokenStat?.querySelector("[aria-hidden='true']:not(svg)")?.textContent).toBe("12k");
      expect(toolStat?.parentElement).toBe(tokenStat?.parentElement);
    } finally {
      Date.now = originalNow;
    }
  });

  test("puts an icon-only stop control in the spinner's slot, revealed on hover", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{ id: "task-1", description: "Run validation", status: "running" }}
        command="mise run test"
        open={false}
        onOpenChange={() => {}}
        onStop={async () => true}
      />,
    );

    const stop = screen.getByRole("button", { name: "Stop Run validation" });
    // No label: the icon alone takes the spinner's place.
    expect(stop.textContent).toBe("");
    expect(screen.queryByText("Stop") === null).toBe(true);
    expect(getClassTokens(stop)).toEqual(
      expect.arrayContaining([
        "absolute",
        "inset-0",
        "size-7",
        "opacity-100",
        "md:hover-fine:opacity-0",
        "md:hover-fine:group-hover/stoppable:opacity-100",
      ]),
    );

    // The spinner and the control share one fixed 28px slot, so the reveal
    // never reflows the row.
    const slot = stop.parentElement;
    expect(getClassTokens(slot)).toEqual(expect.arrayContaining(["relative", "size-7"]));
    const spinner = slot?.querySelector(".animate-spin");
    expect(spinner).toBeTruthy();
    expect(getClassTokens(spinner?.parentElement?.parentElement)).toContain(
      "md:hover-fine:group-hover/stoppable:opacity-0",
    );

    // The hover that reveals it is the whole tile's.
    const trigger = screen.getByRole("button", { name: /Task Run validation/ });
    expect(trigger.contains(stop)).toBe(false);
    expect(stop.closest(".group\\/stoppable")).toBeTruthy();
  });

  for (const status of ["completed", "killed"] as const) {
    test(`retains captured activity in a ${status} background Agent's collapsed rail`, () => {
      renderInAppCommandScope(
        <NativeMessage
          platform="claude"
          message={makeMessage([
            makeAgentTaskGroupPart({
              task: {
                toolState: "success",
                toolArgs: { description: "Review validation" },
                backgroundTask: { id: "captured-agent", description: "Review validation", status },
              },
              childTools: [
                {
                  type: "tool-invocation",
                  content: "Read",
                  toolName: "Read",
                  toolState: "success",
                },
                {
                  type: "tool-invocation",
                  content: "Bash",
                  toolName: "Bash",
                  toolState: "success",
                },
                { type: "text", content: "Captured progress" },
              ],
            }),
          ])}
        />,
      );
      const tools = screen.getByText("2 tool uses");
      const updates = screen.getByText("3 updates");
      // Both counts sit side by side on the rail's single usage line.
      expect(tools.parentElement?.parentElement?.contains(updates)).toBe(true);
      const trigger = screen.getByRole("button", { name: /Agent Review validation/ });
      // The chevron trails the rail so it lines up with every other card's.
      const chevron = trigger.querySelector(".lucide-chevron-right");
      expect(chevron?.parentElement?.lastElementChild).toBe(chevron);
      expect(
        tools.compareDocumentPosition(chevron!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(
        screen
          .getByRole("button", { name: /Agent Review validation/ })
          .contains(screen.getByText("Captured progress")),
      ).toBe(true);
    });
  }

  test("centres a lone timer on a one-line background Agent header", () => {
    renderInAppCommandScope(
      <NativeMessage
        platform="cursor"
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolState: "success",
              toolArgs: { description: "Review validation" },
              backgroundTask: {
                id: "cursor-agent",
                status: "completed",
                startedAt: "2026-03-21T10:00:00.000Z",
                settledAt: "2026-03-21T10:02:05.000Z",
              },
            },
          }),
        ])}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Agent Review validation Completed/ });
    const timer = within(trigger).getByText("2m 5s");
    const rail = timer.parentElement;
    expect(getClassTokens(rail?.parentElement)).toContain("items-center");
    expect(rail?.children).toHaveLength(1);
    expect(getClassTokens(rail)).toContain("self-center");
    expect(getClassTokens(rail)).not.toContain("self-stretch");
    expect(getClassTokens(timer)).not.toContain("mt-auto");
  });

  test("retains update-only captured activity on a background Agent", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: { backgroundTask: { id: "updates-agent", status: "completed" } },
            childTools: [{ type: "text", content: "Captured progress" }],
          }),
        ])}
      />,
    );
    expect(screen.getByText("1 update")).toBeTruthy();
    expect(screen.queryByText(/tool uses?$/) === null).toBe(true);
  });

  test("uses launch usage before captured activity and snapshot usage before launch usage", () => {
    const part = makeAgentTaskGroupPart({
      task: {
        toolUseCount: 5,
        tokenCountText: "8k tokens",
        backgroundTask: { id: "usage-agent", status: "completed" },
      },
      childTools: [{ type: "tool-invocation", content: "Read", toolName: "Read" }],
    });
    const view = renderInAppCommandScope(<NativeMessage message={makeMessage([part])} />);
    expect(screen.getByText("5 tool uses")).toBeTruthy();
    expect(screen.getByText("8k tokens")).toBeTruthy();
    expect(screen.queryByText("1 tool use") === null).toBe(true);
    expect(screen.queryByText("1 update") === null).toBe(true);

    view.rerender(
      <NativeMessage
        message={makeMessage([
          {
            ...part,
            task: {
              ...part.task,
              backgroundTask: {
                id: "usage-agent",
                status: "completed",
                usage: { toolUses: 7, totalTokens: 12_000, durationMs: 1000 },
              },
            },
          },
        ])}
      />,
    );
    expect(screen.getByText("7 tool uses")).toBeTruthy();
    expect(screen.getByText("12k tokens")).toBeTruthy();
    expect(screen.queryByText("5 tool uses") === null).toBe(true);
    expect(screen.queryByText("8k tokens") === null).toBe(true);
  });

  test("does not replace an explicit zero tool count with captured tools", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolUseCount: 5,
              backgroundTask: {
                id: "zero-agent",
                status: "completed",
                usage: { toolUses: 0, totalTokens: 100, durationMs: 1000 },
              },
            },
            childTools: [{ type: "tool-invocation", content: "Read", toolName: "Read" }],
          }),
        ])}
      />,
    );
    expect(screen.getByText("100 tokens")).toBeTruthy();
    expect(screen.queryByText(/tool uses?$/) === null).toBe(true);
  });

  for (const source of ["captured", "launch", "snapshot"] as const) {
    test(`hides Cursor background Agent activity counts from ${source} usage`, () => {
      renderInAppCommandScope(
        <NativeMessage
          platform="cursor"
          message={makeMessage([
            makeAgentTaskGroupPart({
              task: {
                ...(source === "launch" ? { toolUseCount: 5, tokenCountText: "8k tokens" } : {}),
                backgroundTask: {
                  id: "cursor-agent",
                  status: "completed",
                  ...(source === "snapshot"
                    ? { usage: { toolUses: 7, totalTokens: 12_000, durationMs: 1000 } }
                    : {}),
                },
              },
              childTools: [{ type: "tool-invocation", content: "Read", toolName: "Read" }],
            }),
          ])}
        />,
      );
      expect(screen.queryByText(/tool uses?$/) === null).toBe(true);
      expect(screen.queryByText(/updates?$/) === null).toBe(true);
      if (source !== "captured")
        expect(screen.getByText(source === "launch" ? "8k tokens" : "12k tokens")).toBeTruthy();
    });
  }

  test("keeps the background Agent stop slot visible and disabled while stopping", async () => {
    let finishStop!: (value: boolean) => void;
    const onStop = mock(
      () =>
        new Promise<boolean>((resolve) => {
          finishStop = resolve;
        }),
    );
    renderInAppCommandScope(
      <NativeMessage
        stopBackgroundTask={onStop}
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolArgs: { description: "Review validation" },
              backgroundTask: {
                id: "stopping-agent",
                description: "Review validation",
                status: "running",
              },
            },
          }),
        ])}
      />,
    );
    const stop = screen.getByRole("button", {
      name: "Stop Review validation",
    }) as HTMLButtonElement;
    const slot = stop.parentElement!;
    expect(stop.closest(".group\\/stoppable")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Agent Review validation/ }).contains(stop)).toBe(
      false,
    );
    expect(stop.querySelector(".lucide-square")).toBeTruthy();
    fireEvent.click(stop);
    await waitFor(() => expect(stop.disabled).toBe(true));
    expect(stop.title).toBe("Stopping…");
    expect(stop.querySelector(".animate-spin")).toBeTruthy();
    expect(stop.querySelector(".lucide-square") === null).toBe(true);
    expect(getClassTokens(slot.firstElementChild)).toContain("opacity-0");
    expect(getClassTokens(stop)).not.toContain("md:hover-fine:opacity-0");
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith("stopping-agent");
    finishStop(false);
    await waitFor(() => expect(stop.disabled).toBe(false));
    expect(screen.getByRole("alert").textContent).toContain("Could not stop");
    expect(stop.querySelector(".lucide-square")).toBeTruthy();
  });

  test("leaves a task with nothing to add unexpandable", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{ id: "task-1", description: "Build", status: "completed", summary: "Build" }}
        open={false}
        onOpenChange={() => {}}
      />,
    );

    expect((screen.getByRole("button", { name: /Task Build/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("shows the same live timer below the stop control on background Agent cards", () => {
    const startedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(startedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <NativeMessage
          stopBackgroundTask={async () => true}
          message={makeMessage([
            makeAgentTaskGroupPart({
              task: {
                createdAt: startedAt,
                agentState: "active",
                backgroundTask: {
                  id: "agent-task-1",
                  description: "Review validation",
                  status: "running",
                  startedAt,
                },
              },
            }),
          ])}
        />,
      );

      const timer = screen.getByText("2m 5s");
      expect(getClassTokens(timer.parentElement)).toEqual(
        expect.arrayContaining(["self-stretch", "items-end", "justify-between"]),
      );
      expect(screen.getByRole("button", { name: "Stop Review validation" })).toBeTruthy();
    } finally {
      Date.now = originalNow;
    }
  });

  test("clocks a background task from its launch row when the snapshot has no start", () => {
    // An older snapshot reports the task without a launch clock. The row that
    // launched it is the honest fallback, and is what keeps the timer on a card
    // recovered from a transcript rather than from a live lifecycle event.
    const launchStartedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(launchStartedAt) + 125_000;
    try {
      const { rerender } = renderInAppCommandScope(
        <BackgroundTaskCard
          task={{ id: "task-1", description: "Run validation", status: "running" }}
          launchStartedAt={launchStartedAt}
          open={false}
          onOpenChange={() => {}}
          onStop={async () => true}
        />,
      );

      expect(screen.getByText("2m 5s")).toBeTruthy();

      // The backend's own clock outranks the fallback wherever it exists.
      rerender(
        <BackgroundTaskCard
          task={{
            id: "task-1",
            description: "Run validation",
            status: "running",
            startedAt: "2026-03-21T10:01:00.000Z",
          }}
          launchStartedAt={launchStartedAt}
          open={false}
          onOpenChange={() => {}}
          onStop={async () => true}
        />,
      );

      expect(screen.queryByText("2m 5s") === null).toBe(true);
      expect(screen.getByText("1m 5s")).toBeTruthy();
    } finally {
      Date.now = originalNow;
    }
  });

  test("hands a background task card the launch row's clock", () => {
    const launchStartedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(launchStartedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <NativeMessage
          stopBackgroundTask={async () => true}
          message={makeMessage([
            makeAgentTaskGroupPart({
              task: {
                createdAt: launchStartedAt,
                toolName: "Bash",
                toolTitle: "Bash",
                agentState: "active",
                backgroundTask: {
                  id: "task-1",
                  description: "Run validation",
                  status: "running",
                },
              },
            }),
          ])}
        />,
      );

      expect(screen.getByText("2m 5s")).toBeTruthy();
    } finally {
      Date.now = originalNow;
    }
  });

  test("shows no background task timer when the settle clock precedes the start", () => {
    // Clock skew between the two backend stamps would otherwise render as a
    // negative runtime. Nothing is the honest answer; a guess is not.
    const { container } = renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "task-1",
          description: "Run validation",
          status: "completed",
          startedAt: "2026-03-21T10:02:05.000Z",
          settledAt: "2026-03-21T10:00:00.000Z",
        }}
        command="mise run test"
        open={false}
        onOpenChange={() => {}}
      />,
    );

    // The runtime label is the only thing on this card that sets `tabular-nums`.
    expect(container.querySelector(".tabular-nums") === null).toBe(true);
    expect(screen.getByText("Completed")).toBeTruthy();
  });

  test("shows a settled agent runtime on every platform, not only Cursor", () => {
    // The duration used to reach the usage block on the Cursor branch alone, so
    // a finished subagent elsewhere reported tools and updates but never how
    // long it took.
    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        message={makeMessage([
          makeStandaloneSubagentPart({
            toolState: "success",
            toolArgs: { durationMs: 125_000 },
          }),
        ])}
      />,
    );

    const timer = screen.getByText("2m 5s");
    expect(getClassTokens(timer)).toContain("tabular-nums");
  });

  test("shows a settled agent runtime beside a token-only usage count", () => {
    renderInAppCommandScope(
      <NativeMessage
        platform="claude"
        message={makeMessage([
          makeStandaloneSubagentPart({
            toolState: "success",
            agentUsageDisplay: "token-only",
            tokenCountText: "12.3k tokens",
            toolArgs: { durationMs: 125_000 },
          }),
        ])}
      />,
    );

    expect(screen.getByText("12.3k tokens")).toBeTruthy();
    expect(screen.getByText("2m 5s")).toBeTruthy();
  });

  test("collapses a Codex agent label whose role only restates its name", () => {
    // Codex multi-agent v2 derives both the name and the role from the same
    // task path, so rendering both would read "metadata_review (metadata_review)".
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "metadata_review",
            subagentId: "codex-task-named",
            subagentRole: "metadata_review",
            toolState: "pending",
          },
        ])}
      />,
    );

    // The label is one text node, so an uncollapsed label would read
    // "metadata_review (metadata_review)" here rather than matching exactly.
    expect(screen.getByText("metadata_review")).toBeTruthy();
    expect(screen.queryByText(/metadata_review \(metadata_review\)/) === null).toBe(true);
  });

  test("keeps a genuinely different role beside the agent name, ignoring case", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Lovelace",
            subagentId: "codex-cased",
            subagentName: "Lovelace",
            subagentRole: "lovelace",
            toolState: "pending",
          },
          {
            type: "subagent",
            content: "Babbage",
            subagentId: "codex-distinct",
            subagentName: "Babbage",
            subagentRole: "explorer",
            toolState: "pending",
          },
        ])}
      />,
    );

    // Case alone is not a distinct role, so it collapses like an exact match.
    expect(screen.getByText("Lovelace")).toBeTruthy();
    expect(screen.queryByText(/Lovelace \(lovelace\)/) === null).toBe(true);
    expect(screen.getByText("Babbage (explorer)")).toBeTruthy();
  });

  test("can render Claude tmux agent usage as tokens only", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "success",
          tokenCount: 45_700,
          tokenCountText: "45.7k tokens",
          agentUsageDisplay: "token-only",
          toolArgs: {
            description: "Review db-api test correctness",
            subagent_type: "Explore",
          },
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("45.7k tokens")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("uses external tmux usage counts for standalone subagent rows when available", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Lovelace",
        subagentName: "Lovelace",
        subagentRole: "Explore",
        toolState: "pending",
        subagentActions: [],
        subagentActionCount: 0,
        toolUseCount: 8,
        tokenCount: 20_400,
        tokenCountText: "20.4k tokens",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("8 tool uses")).toBeTruthy();
    expect(screen.getByText("20.4k tokens")).toBeTruthy();
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("can render standalone Claude tmux subagent usage as tokens only", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Review web test correctness",
        subagentName: "Review web test correctness",
        subagentRole: "Explore",
        toolState: "success",
        subagentActions: [],
        subagentActionCount: 0,
        tokenCount: 37_300,
        tokenCountText: "37.3k tokens",
        agentUsageDisplay: "token-only",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("37.3k tokens")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("uses singular tool-use wording for a single external tool use", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Lovelace",
        subagentName: "Lovelace",
        toolState: "pending",
        subagentActions: [],
        subagentActionCount: 0,
        toolUseCount: 1,
        tokenCount: 980,
        tokenCountText: "980 tokens",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("1 tool use")).toBeTruthy();
    expect(screen.getByText("980 tokens")).toBeTruthy();
  });

  test("shows a no-activity preview when a finished agent captured no child tools", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "success",
          toolArgs: {},
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByText("No activity captured.")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("uses the Cursor task prompt as the finished preview when no child activity arrived", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Task: Subagent task",
        task: {
          type: "tool-invocation",
          content: "Task: Subagent task",
          toolName: "task",
          toolTitle: "Task: Subagent task",
          toolState: "success",
          agentState: "finished",
          toolUseCount: 8,
          toolArgs: {
            description: "Summarize two docs",
            prompt: "Read docs/development/upgrade-agents.md and docs/development/flaky-tests.md.",
            subagent_type: "explore",
            model: "composer-2.5",
            agentId: "bc-abc123",
            durationMs: 1_240,
          },
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} platform="cursor" />);

    expect(screen.getByText("Summarize two docs (explore)")).toBeTruthy();
    expect(screen.getByText("1.2s")).toBeTruthy();
    expect(screen.queryByText("No activity captured.") === null).toBe(true);
    expect(screen.queryByText("8 tool uses") === null).toBe(true);
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
    expect(
      screen.getByText(
        "Read docs/development/upgrade-agents.md and docs/development/flaky-tests.md.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /summarize two docs/i }));
    expect(screen.getByText("Type")).toBeTruthy();
    expect(screen.getByText("explore")).toBeTruthy();
    expect(screen.getByText("Model")).toBeTruthy();
    expect(screen.getByText("composer-2.5")).toBeTruthy();
    expect(screen.getByText("Duration")).toBeTruthy();
    expect(screen.getByText("Agent ID")).toBeTruthy();
    expect(screen.getByText("bc-abc123")).toBeTruthy();
    expect(screen.queryByText("No child actions yet.") === null).toBe(true);
  });

  test("ticks a Cursor agent card from the backend launch time instead of spawn duration", () => {
    const startedAt = "2026-03-21T10:00:00.000Z";
    const originalNow = Date.now;
    Date.now = () => Date.parse(startedAt) + 125_000;
    try {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([
            {
              type: "task-group",
              content: "Task: Run review validation",
              task: {
                type: "tool-invocation",
                content: "Task: Run review validation",
                toolName: "task",
                toolTitle: "Task: Run review validation",
                toolState: "success",
                agentState: "active",
                createdAt: startedAt,
                toolArgs: {
                  description: "Run review validation",
                  prompt: "You are running validation for a code review.",
                  subagent_type: "generalPurpose",
                  durationMs: 28,
                },
              },
              childTools: [],
            },
          ])}
          platform="cursor"
        />,
      );

      expect(screen.getByText("Active")).toBeTruthy();
      expect(screen.getByText("2m 5s")).toBeTruthy();
      expect(screen.queryByText("28ms") === null).toBe(true);
    } finally {
      Date.now = originalNow;
    }
  });

  test("does not show Cursor spawn duration on an active card without a launch clock", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Task: Run review validation",
            task: {
              type: "tool-invocation",
              content: "Task: Run review validation",
              toolName: "task",
              toolTitle: "Task: Run review validation",
              toolState: "success",
              agentState: "active",
              toolArgs: {
                description: "Run review validation",
                durationMs: 28,
              },
            },
            childTools: [],
          },
        ])}
        platform="cursor"
      />,
    );

    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByText("28ms") === null).toBe(true);
  });

  test("renders Cursor JSONL-hydrated child activity inside the expanded Task card", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Task: Run validation at HEAD",
        task: {
          type: "tool-invocation",
          content: "Task: Run validation at HEAD",
          toolName: "task",
          toolTitle: "Task: Run validation at HEAD",
          toolState: "success",
          agentState: "active",
          toolArgs: {
            description: "Run validation at HEAD",
            prompt: "Run the validation suite at HEAD.",
            subagent_type: "generalPurpose",
            agentId: "child-wait-1",
          },
        },
        childTools: [
          {
            type: "text",
            content: "Checking the suite.",
            parentTaskUseId: "cursor-subagent-1",
          },
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolTitle: "Read",
            toolUseId: "child-wait-1:0:1",
            parentTaskUseId: "cursor-subagent-1",
            toolState: "pending",
            toolArgs: { path: "package.json" },
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} platform="cursor" />);

    expect(screen.queryByText("Waiting for activity.") === null).toBe(true);
    expect(screen.getByText("Read")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /run validation at head/i }));
    expect(screen.getByText("Checking the suite.")).toBeTruthy();
    expect(screen.getByText("package.json")).toBeTruthy();
    expect(screen.queryByText("No child actions yet.") === null).toBe(true);
  });

  test("still shows real tool counts for non-Cursor agents", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "success",
          toolUseCount: 8,
          toolArgs: {
            description: "Review the diff",
            prompt: "Inspect src/app.ts",
            subagent_type: "explore",
          },
        },
        childTools: [],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} platform="claude" />);

    expect(screen.getByText("8 tool uses")).toBeTruthy();
    expect(screen.getByText("Review the diff (explore)")).toBeTruthy();
  });

  describe("agent result disclosure", () => {
    function renderTaskWithOutput(toolOutput: string) {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([
            {
              type: "task-group",
              content: "Task: Subagent task",
              task: {
                type: "tool-invocation",
                content: "Task: Subagent task",
                toolName: "task",
                toolTitle: "Task: Subagent task",
                toolState: "success",
                agentState: "finished",
                toolOutput,
                toolArgs: { description: "Summarize two docs" },
              },
              childTools: [],
            },
          ])}
          platform="cursor"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /summarize two docs/i }));
    }

    test("shows plain child output under Result inside a bounded scroll frame", () => {
      renderTaskWithOutput("Both docs describe the upgrade flow.");

      const label = screen.getByText("Result");
      expect(screen.getByText("Both docs describe the upgrade flow.")).toBeTruthy();
      expect(getClassTokens(label.parentElement?.lastElementChild)).toContain("max-h-64");
      expect(getClassTokens(label.parentElement?.lastElementChild)).toContain("overflow-auto");
    });

    test("suppresses the Result section for the bare sub-agent launch acknowledgement", () => {
      renderTaskWithOutput("  Sub-agent launched.  ");

      expect(screen.queryByText("Result") === null).toBe(true);
    });

    test("suppresses the Result section for a lifecycle-only JSON payload", () => {
      renderTaskWithOutput('{"durationMs":42,"isBackground":true,"status":"completed"}');

      expect(screen.queryByText("Result") === null).toBe(true);
    });

    test("keeps a JSON payload that carries more than lifecycle fields", () => {
      renderTaskWithOutput('{"durationMs":42,"summary":"two docs read"}');

      expect(screen.getByText("Result")).toBeTruthy();
      expect(screen.getByText(/two docs read/)).toBeTruthy();
    });

    test("keeps a JSON array payload rather than treating it as lifecycle metadata", () => {
      renderTaskWithOutput('["first finding","second finding"]');

      expect(screen.getByText("Result")).toBeTruthy();
      expect(screen.getByText(/first finding/)).toBeTruthy();
    });

    test("renders a bounded Result frame for a plain subagent part too", () => {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([
            {
              type: "subagent",
              content: "Reviewer",
              subagentId: "agent-result",
              subagentName: "Reviewer",
              toolState: "success",
              toolOutput: "Reviewed 3 files.",
            },
          ])}
          platform="cursor"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));

      const label = screen.getByText("Result");
      expect(screen.getByText("Reviewed 3 files.")).toBeTruthy();
      expect(getClassTokens(label.parentElement?.lastElementChild)).toContain("max-h-64");
    });
  });

  test("previews the latest child command in the collapsed agent row", () => {
    const message = makeMessage([
      {
        type: "task-group",
        content: "Agent",
        task: {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolTitle: "Agent",
          toolState: "pending",
          toolArgs: { description: "Investigate build" },
        },
        childTools: [
          {
            type: "tool-invocation",
            content: "Read",
            toolName: "Read",
            toolTitle: "Read",
            toolState: "success",
            toolArgs: { file_path: "/workspace/a.ts" },
          },
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolTitle: "Bash",
            toolState: "pending",
            toolArgs: { command: "bun run build" },
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    // Preview prefers the latest child's command over the task description.
    expect(screen.getByText("bun run build")).toBeTruthy();
    expect(screen.getByText("2 tools")).toBeTruthy();
  });

  test("shows an error toast when copying text fails", async () => {
    const logs = captureLogs();
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {
      throw new Error("clipboard denied");
    });
    const message = makeMessage([
      {
        type: "text",
        content: "This will not copy",
      },
    ]);

    try {
      renderInAppCommandScope(<NativeMessage message={message} />);

      fireEvent.click(screen.getByRole("button", { name: "Copy text" }));

      await waitFor(() => {
        expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy message text");
      });
      expect(screen.queryByRole("button", { name: "Copied text" }) === null).toBe(true);
    } finally {
      logs.restore();
    }
  });

  test("resets copied state after the confirmation timeout", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const message = makeMessage([
      {
        type: "text",
        content: "Copy and reset",
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));

    await screen.findByRole("button", { name: "Copied text" });
    await waitFor(
      () => {
        expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
      },
      { timeout: 1600 },
    );
  });

  test("handles mixed content in thinking: task list plus prose", () => {
    const content =
      "I need to work through several items:\n\n- [x] Read the file\n- [ ] Write the fix\n\nLet me start with the fix.";
    const message = makeMessage([{ type: "thinking", content }]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Should detect the task list and use the collapsible variant
    const trigger = screen.getByRole("button", { name: /thinking/i });
    fireEvent.click(trigger);

    expect(container.textContent).toContain("Read the file");
    expect(container.textContent).toContain("Write the fix");
    expect(container.textContent).toContain("Let me start with the fix.");
  });

  test("handles empty task list items gracefully", () => {
    const message = makeMessage([
      {
        type: "text",
        content: "- [ ] \n- [x] Has text",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Should render without crashing
    const checkboxIcons = container.querySelectorAll('[data-task-list-icon="true"]');
    expect(checkboxIcons.length).toBeGreaterThanOrEqual(1);
  });
});

describe("NativeMessage tool-invocation routing to TodoToolPart", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("routes TodoWrite tool-invocation to TodoToolPart", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "TodoWrite",
        toolState: "success",
        toolArgs: {
          todos: [
            { content: "First task", status: "completed" },
            { content: "Second task", status: "pending" },
          ],
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Should render the TodoToolPart with completion count
    expect(container.textContent).toContain("Todo Write");
    expect(container.textContent).toContain("1/2 complete");
    expect(container.textContent).toContain("success");
  });

  test("routes todo_write tool-invocation to TodoToolPart", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "todo_write",
        toolTitle: "Todo Write",
        toolState: "success",
        toolArgs: {
          todos: [
            { id: "1", content: "Inspect renderer", status: "completed" },
            { id: "2", content: "Stamp Grok todos", status: "in_progress" },
          ],
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Todo Write");
    expect(container.textContent).toContain("1/2 complete");
    expect(container.textContent).toContain("success");
    expect(container.textContent).not.toContain("Unknown tool");
  });

  test("routes createPlan to a markdown plan card instead of raw JSON", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "Plan",
        toolName: "createPlan",
        toolTitle: "Split discovery",
        toolState: "success",
        toolOutput: "# Split discovery\n\nDo the **work**.",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Split discovery");
    expect(container.textContent).toContain("work");
    expect(container.textContent).not.toContain('{"plan"');
    expect(container.querySelector("pre")?.textContent ?? "").not.toContain("# Split discovery");
  });

  test("unwraps a legacy createPlan JSON dump into markdown", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "Plan",
        toolName: "createPlan",
        toolState: "success",
        toolArgs: { plan: "# Legacy\n\nRecovered body." },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Legacy");
    expect(container.textContent).toContain("Recovered body.");
    expect(container.textContent).not.toContain("\\n");
  });

  test("does not route ACP tool kind plan to TodoToolPart", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "plan",
        toolTitle: "Plan the work",
        toolState: "success",
        toolArgs: { goal: "ship it" },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).not.toContain("complete");
    expect(container.textContent).toContain("Plan the work");
  });

  test("routes updateTodos tool-invocation to TodoToolPart", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "updateTodos",
        toolTitle: "Update TODOs",
        toolState: "success",
        toolArgs: {
          merge: false,
          todos: [
            { id: "1", content: "Inspect renderer", status: "completed" },
            { id: "2", content: "Stamp Cursor todos", status: "in_progress" },
          ],
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Update TODOs");
    expect(container.textContent).toContain("1/2 complete");
    expect(container.textContent).toContain("success");
    expect(container.textContent).not.toContain("Unknown tool");
  });

  test("routes todo_list tool-invocation to TodoToolPart with friendly label", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "todo_list",
        toolState: "success",
        toolArgs: {
          todos: [
            { content: "Check tests", status: "completed" },
            { content: "Fix bug", status: "pending" },
          ],
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Should render using TodoToolPart with "Todo List" label
    expect(container.textContent).toContain("Todo List");
    expect(container.textContent).not.toContain("todo_list");
    expect(container.textContent).toContain("1/2 complete");
  });

  test("routes TaskUpdate tool-invocation to TodoToolPart instead of raw JSON", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "TaskUpdate",
        toolState: "success",
        toolArgs: {
          taskId: "2",
          status: "completed",
        },
        toolOutput: "Updated task #2 status",
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Task Update");
    expect(container.textContent).toContain("1/1 complete");
    expect(container.textContent).not.toContain('"taskId"');
    expect(container.textContent).not.toContain('"completed"');
  });

  test("routes TaskCreate tool-invocation to TodoToolPart with task rows", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "TaskCreate",
        toolState: "success",
        toolArgs: {
          tasks: [
            { id: "1", title: "Inspect renderer", status: "completed" },
            { id: "2", title: "Add tests", status: "pending" },
          ],
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("Task Create");
    expect(container.textContent).toContain("1/2 complete");

    const trigger = screen.getByRole("button", { name: /Task Create/i });
    fireEvent.click(trigger);

    expect(container.textContent).toContain("#1 Inspect renderer");
    expect(container.textContent).toContain("#2 Add tests");
  });

  test("forwards the backend task snapshot to TodoToolPart", () => {
    // Without this the part renders from its own args and the whole snapshot
    // path is silently dead.
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "TaskUpdate",
        toolState: "success",
        toolArgs: { taskId: "2", status: "in_progress" },
        toolOutput: "Updated task #2 status",
        taskSnapshot: {
          items: [
            { id: "1", subject: "From the snapshot", status: "completed" },
            { id: "2", subject: "Also from the snapshot", status: "in_progress" },
          ],
          complete: true,
          changedTaskId: "2",
        },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // The list, not the single task the call named.
    expect(container.textContent).toContain("1/2 complete");

    fireEvent.click(screen.getByRole("button", { name: /Task Update/i }));
    expect(container.textContent).toContain("From the snapshot");
    expect(container.textContent).toContain("Also from the snapshot");
  });

  test("does not route non-todo tools to TodoToolPart", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "Read",
        toolState: "success",
        toolArgs: { file_path: "/workspace/test.ts" },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    // Should NOT render TodoToolPart completion count
    expect(container.textContent).not.toContain("complete");
    // Should render generic tool part with tool name
    expect(container.textContent).toContain("Read");
  });

  test("renders a background command as a task card with a stop control", () => {
    const stopBackgroundTask = mock(async () => true);
    renderInAppCommandScope(
      <NativeMessage
        stopBackgroundTask={stopBackgroundTask}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Run the full suite",
              run_in_background: true,
            },
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    // The same card an agent gets, saying Task rather than Agent, and carrying
    // a stop control where an agent carries its tool and update counts.
    const row = screen.getByRole("button", {
      name: /Task Run the full suite Running bun test/,
    });
    expect(row).toBeTruthy();
    // The launch succeeding is not the task finishing.
    expect(row.textContent).not.toContain("success");
    expect(row.textContent).not.toContain("tool");
    expect(row.textContent).not.toContain("update");

    fireEvent.click(screen.getByRole("button", { name: "Stop Run the full suite" }));
    expect(stopBackgroundTask).toHaveBeenCalledWith("bg-suite");
  });

  test("renders a synthesised row for a task with no launch as the same card", () => {
    /*
     * The row a tab builds for a task the transcript cannot show has to be a
     * real card with a working stop, not a placeholder: it is the only control
     * the user has over that task. Built through the real adapter so a change
     * to the row's shape fails here rather than silently rendering nothing.
     */
    const stopBackgroundTask = mock(async () => true);
    const rows = rowlessBackgroundTaskMessages(
      [
        {
          id: "orphan-task",
          description: "Watch the server",
          status: "running",
          startedAt: "2026-08-16T09:59:00.000Z",
        },
      ],
      [],
    );

    const view = renderInAppCommandScope(
      <NativeMessage stopBackgroundTask={stopBackgroundTask} message={rows[0]!} />,
    );

    expect(
      screen.getByRole("button", {
        name: /Task Watch the server Running/,
      }),
    ).toBeTruthy();
    /*
     * Nothing was loaded to borrow a clock from, so the card falls back to the
     * task's own launch time — which is what the header then prints. It used to
     * fall back to the epoch here, and the row read as having started in 1970.
     */
    expect(rows[0]?.createdAt).toBe("2026-08-16T09:59:00.000Z");
    expect(view.container.textContent).not.toContain("Invalid Date");

    fireEvent.click(screen.getByRole("button", { name: "Stop Watch the server" }));
    expect(stopBackgroundTask).toHaveBeenCalledWith("orphan-task");
  });

  test("keeps a backgrounded subagent as one stoppable Agent card", () => {
    const stopBackgroundTask = mock(async () => true);
    const message = (status: "running" | "killed") =>
      makeMessage([
        makeAgentTaskGroupPart({
          task: {
            toolUseId: "agent-launch",
            toolState: "success",
            agentState: status === "running" ? "active" : "failed",
            toolArgs: {
              description: "Review the bridge",
              run_in_background: true,
            },
            backgroundTask: {
              id: "child-task",
              description: "Review the bridge",
              status,
            },
          },
        }),
      ]);
    const view = renderInAppCommandScope(
      <NativeMessage message={message("running")} stopBackgroundTask={stopBackgroundTask} />,
    );

    expect(
      screen.getByRole("button", {
        name: /Agent Review the bridge Running/,
      }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop Review the bridge" }));
    expect(stopBackgroundTask).toHaveBeenCalledWith("child-task");

    view.rerender(
      <NativeMessage message={message("killed")} stopBackgroundTask={stopBackgroundTask} />,
    );
    expect(
      screen.getByRole("button", {
        name: /Agent Review the bridge Stopped/,
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop Review the bridge" }) === null).toBe(true);
  });

  test("offers no stop control when the tab cannot stop background tasks", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", run_in_background: true },
            backgroundTask: { id: "bg-suite", status: "running" },
          },
        ])}
      />,
    );

    expect(screen.queryByRole("button", { name: /^Stop / }) === null).toBe(true);
    expect(
      screen.getByRole("button", { name: /Task Background task bg-suite Running/ }),
    ).toBeTruthy();
  });

  test("shows the task name, id, and stopped state on TaskStop rows", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-wait" },
            toolOutput: JSON.stringify({
              task_id: "bg-wait",
              command: "sleep 300; echo waited",
            }),
            backgroundTask: {
              id: "bg-wait",
              description: "Wait for remaining review thread",
              status: "killed",
            },
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /TaskStop Wait for remaining review thread bg-wait stopped/,
      }),
    ).toBeTruthy();
  });

  test("reads the stopped command from a structured TaskStop result when no name was recovered", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-legacy" },
            toolOutput: JSON.stringify({
              message: "Successfully stopped task: bg-legacy (sleep 120; echo waited)",
              task_id: "bg-legacy",
              task_type: "bash",
              command: "sleep 120; echo waited",
            }),
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /TaskStop sleep 120; echo waited bg-legacy stopped/,
      }),
    ).toBeTruthy();
  });

  test("recovers the stopped command from a legacy plain-text TaskStop result", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-legacy" },
            toolOutput: "Successfully stopped task: bg-legacy (sleep 120; echo waited)",
          },
        ])}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /TaskStop sleep 120; echo waited bg-legacy stopped/,
      }),
    ).toBeTruthy();
  });

  test("falls back to the task id when nothing names a stopped task", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "success",
            toolArgs: { task_id: "bg-orphan" },
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /TaskStop bg-orphan stopped/ });
    // The id is the row's only label here, so the secondary id chip must not
    // repeat it.
    expect(row.textContent?.match(/bg-orphan/g)).toHaveLength(1);
  });

  test("names a TaskOutput row after its task and shows the task's live state", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskOutput",
            toolName: "TaskOutput",
            toolState: "success",
            toolArgs: { task_id: "bg-suite" },
            toolOutput: "…partial output…",
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", {
      name: /TaskOutput Run the full suite bg-suite running/,
    });
    expect(row.textContent).not.toContain("success");
  });

  test.each([
    ["pending", "Starting", true],
    ["running", "Running", true],
    ["paused", "Paused", true],
    ["completed", "Completed", false],
    ["failed", "Failed", false],
    ["killed", "Stopped", false],
  ] as const)(
    "labels a background task card %s as %s and offers a stop control: %s",
    (status, label, stoppable) => {
      renderInAppCommandScope(
        <NativeMessage
          stopBackgroundTask={async () => true}
          message={makeMessage([
            {
              type: "tool-invocation",
              content: "Bash",
              toolName: "Bash",
              toolState: "success",
              toolArgs: {
                command: "bun test",
                description: "Run the full suite",
                run_in_background: true,
              },
              backgroundTask: { id: "bg-suite", description: "Run the full suite", status },
            },
          ])}
        />,
      );

      const row = screen.getByRole("button", { name: /Task Run the full suite/ });
      expect(row.textContent).toContain(label);
      expect(row.textContent).not.toContain("success");
      // A terminal task cannot be stopped, so the control is absent rather
      // than present-and-disabled: there is nothing left to act on.
      expect(screen.queryByRole("button", { name: "Stop Run the full suite" }) !== null).toBe(
        stoppable,
      );
    },
  );

  test("keeps a background task card open when it has no live snapshot", () => {
    renderInAppCommandScope(
      <NativeMessage
        stopBackgroundTask={async () => true}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", run_in_background: true },
            backgroundTask: { id: "bg-suite", description: "Run the full suite" },
          },
        ])}
      />,
    );

    // No status means the provider has forgotten the task, so its outcome is
    // unknown and no stop may be offered against an id that may name nothing.
    const row = screen.getByRole("button", { name: /Task Run the full suite Launched/ });
    expect(row).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop Run the full suite" }) === null).toBe(true);
  });

  test("reports a refused stop on the card that asked for it", async () => {
    renderInAppCommandScope(
      <NativeMessage
        stopBackgroundTask={async () => false}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", run_in_background: true },
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop Run the full suite" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Could not stop “Run the full suite”",
      );
    });
    // The control comes back, because the task is still running.
    expect(screen.getByRole("button", { name: "Stop Run the full suite" })).toBeTruthy();
  });

  test("frees the stop control again when an accepted stop left the task alive", async () => {
    // The backend took the request, so the button holds to prevent a duplicate.
    // If the next authoritative snapshot still shows live work, holding forever
    // would leave the only way to ask again permanently disabled.
    const message = (status: "running" | "paused") =>
      makeMessage([
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolState: "success",
          toolArgs: { command: "bun run dev", run_in_background: true },
          backgroundTask: { id: "bg-dev", description: "Run the dev server", status },
        },
      ]);
    const view = renderInAppCommandScope(
      <NativeMessage message={message("running")} stopBackgroundTask={async () => true} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop Run the dev server" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop Run the dev server" }).hasAttribute("disabled"),
      ).toBe(true);
    });

    view.rerender(
      <NativeMessage message={message("paused")} stopBackgroundTask={async () => true} />,
    );
    expect(
      screen.getByRole("button", { name: "Stop Run the dev server" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  test("cards a command backgrounded after it started, with a stop control", () => {
    // Ctrl+B and a foreground timeout both background a command launched
    // without `run_in_background`, so the argument alone cannot route this row.
    renderInAppCommandScope(
      <NativeMessage
        stopBackgroundTask={async () => true}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun run dev", description: "Run the dev server" },
            backgroundTask: {
              id: "bg-dev",
              description: "Run the dev server",
              status: "running",
            },
          },
        ])}
      />,
    );

    expect(screen.getByRole("button", { name: /Task Run the dev server Running/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop Run the dev server" })).toBeTruthy();
  });

  test("loads a background task card's deferred launch output once expanded", async () => {
    const loadToolDetails = mock(async (detailRef: string) => ({
      detailRef,
      toolOutput: "Command running in background with ID: bg-suite.",
    }));
    renderInAppCommandScope(
      <NativeMessage
        loadToolDetails={loadToolDetails}
        stopBackgroundTask={async () => true}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", run_in_background: true },
            // The projection defers every tool result, so this is the only way
            // the card can ever reach the launch output.
            detailRef: "detail-background-launch",
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    expect(loadToolDetails).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Task Run the full suite/ }));
    await waitFor(() => expect(loadToolDetails).toHaveBeenCalledWith("detail-background-launch"));
    expect(
      await screen.findByText("Command running in background with ID: bg-suite."),
    ).toBeTruthy();
  });

  test("surfaces a failed deferred load on the background task card", async () => {
    renderInAppCommandScope(
      <NativeMessage
        loadToolDetails={mock(async () => {
          throw new Error("Tool details expired");
        })}
        stopBackgroundTask={async () => true}
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", run_in_background: true },
            detailRef: "detail-background-launch-error",
            backgroundTask: {
              id: "bg-error",
              description: "Run the failing suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Task Run the failing suite/ }));
    expect(await screen.findByText("Tool details expired")).toBeTruthy();
  });

  test("shows a failed task action instead of the task's own lifecycle state", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "failure",
            toolArgs: { task_id: "bg-suite" },
            toolError: "Task bg-suite is not running (status: completed)",
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "completed",
            },
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /TaskStop Run the full suite bg-suite/ });
    expect(row.textContent).toContain("failure");
    expect(row.textContent).not.toContain("completed");
  });

  test("labels an in-flight stop as stopping", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "TaskStop",
            toolName: "TaskStop",
            toolState: "pending",
            toolArgs: { task_id: "bg-suite" },
          },
        ])}
      />,
    );

    const row = screen.getByRole("button", { name: /TaskStop bg-suite stopping/ });
    expect(row.textContent).not.toContain("running...");
  });

  test("renders a task description as prose and a command as code", () => {
    const { unmount } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: {
              command: "bun test",
              description: "Run the full suite",
              run_in_background: true,
            },
            backgroundTask: {
              id: "bg-suite",
              description: "Run the full suite",
              status: "running",
            },
          },
        ])}
      />,
    );

    expect(screen.getByText("Run the full suite").className).not.toContain("font-mono");
    expect(screen.getByText("bun test").className).toContain("font-mono");
    unmount();

    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "bun test", description: "Run the full suite" },
          },
        ])}
      />,
    );

    expect(screen.getByText("bun test").className).toContain("font-mono");
  });

  test.each(["task_stop", " TaskStop "] as const)(
    "treats %s as a background task stop row",
    (toolName) => {
      renderInAppCommandScope(
        <NativeMessage
          message={makeMessage([
            {
              type: "tool-invocation",
              content: toolName,
              toolName,
              toolState: "success",
              toolArgs: { taskId: "bg-suite" },
              backgroundTask: {
                id: "bg-suite",
                description: "Run the full suite",
                status: "killed",
              },
            },
          ])}
        />,
      );

      expect(
        screen.getByRole("button", {
          name: /Run the full suite bg-suite stopped/,
        }),
      ).toBeTruthy();
    },
  );
});

describe("NativeMessage thinking parts", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("renders nothing for a thinking part with no content", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "thinking", content: "" }])} />,
    );

    expect(screen.queryByRole("button", { name: /thinking/i }) === null).toBe(true);
    expect(container.textContent).not.toContain("Thinking");
    // Not even the grouped activity block, which would paint an empty border.
    expect(container.querySelector(".rounded-lg.border") === null).toBe(true);
  });

  test("renders nothing for a thinking part that is only whitespace", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "thinking", content: "   \n\n\t  " }])} />,
    );

    expect(screen.queryByRole("button", { name: /thinking/i }) === null).toBe(true);
    expect(container.textContent).not.toContain("Thinking");
    expect(container.querySelector(".rounded-lg.border") === null).toBe(true);
  });

  test("keeps the activity block for real reasoning alongside an empty part", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          { type: "thinking", content: "" },
          { type: "thinking", content: "Real reasoning" },
        ])}
      />,
    );

    expect(container.querySelector(".rounded-lg.border")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /thinking/i })).toHaveLength(1);
  });

  test("keeps single newlines as visible line breaks in expanded reasoning", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "first line\nsecond line" }])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    // remark-breaks is enabled for prose reasoning, so the newline survives as
    // a <br> inside a single paragraph rather than being collapsed away.
    expect(container.querySelectorAll("br")).toHaveLength(1);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.textContent).toContain("second line");
  });

  test("disables line breaks for task-list reasoning so list syntax still parses", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "thinking",
            content: "Plan:\n- [x] Read the file\n- [ ] Write the fix",
          },
        ])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    // With remark-breaks on, the newlines would turn the list into one
    // paragraph of text instead of checkbox rows.
    expect(container.querySelectorAll('[data-task-list-icon="true"]')).toHaveLength(2);
    expect(container.querySelectorAll("br")).toHaveLength(0);
    expect(screen.getByText("Read the file").className).toContain("line-through");
  });

  test("detects numbered task list syntax for the collapsed preview", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "thinking",
            content: "1. [x] Inspect reducer\n2. [ ] Patch dispatch",
          },
        ])}
      />,
    );

    expect(container.textContent).toContain("task list");
    expect(container.textContent).not.toContain("Inspect reducer");

    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    expect(container.querySelectorAll('[data-task-list-icon="true"]')).toHaveLength(2);
  });

  test("keeps a thinking part expanded when the list unmounts and remounts it", () => {
    const message = makeMessage([
      { type: "thinking", content: "Long reasoning that the user opened" },
    ]);

    const first = renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));
    expect(screen.getByRole("button", { name: /thinking/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );

    // The virtualized transcript unmounts a message once it scrolls out of the
    // viewport window; scrolling back must not collapse what the user opened.
    first.unmount();
    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(screen.getByRole("button", { name: /thinking/i }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  test("tracks each thinking part separately within one message", () => {
    const message = makeMessage([
      { type: "thinking", content: "First reasoning block" },
      { type: "tool-invocation", content: "ls", toolName: "Bash", toolState: "success" },
      { type: "thinking", content: "Second reasoning block" },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    const triggers = screen.getAllByRole("button", { name: /reasoning block/i });
    expect(triggers).toHaveLength(2);

    fireEvent.click(triggers[0]!);

    expect(triggers[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(triggers[1]!.getAttribute("aria-expanded")).toBe("false");
  });

  test("tracks thinking parts of different messages independently", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "Message one reasoning" }], {
          id: "assistant-a",
        })}
      />,
    );
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "thinking", content: "Message two reasoning" }], {
          id: "assistant-b",
        })}
      />,
    );

    // Capture both triggers first: expanding hides the preview text that
    // distinguishes them in the accessible name.
    const firstTrigger = screen.getByRole("button", {
      name: /message one reasoning/i,
    });
    const secondTrigger = screen.getByRole("button", {
      name: /message two reasoning/i,
    });

    fireEvent.click(firstTrigger);

    expect(firstTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(secondTrigger.getAttribute("aria-expanded")).toBe("false");
  });

  test("renders thinking rows inside their grouped tool block", () => {
    const message = makeMessage([
      { type: "thinking", content: "Deciding what to run" },
      {
        type: "tool-invocation",
        content: "ls",
        toolName: "Bash",
        toolState: "success",
        toolArgs: { command: "ls -la" },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    const group = container.querySelector(".rounded-lg.border.border-divider");
    expect(group).toBeTruthy();
    // Both activity parts render as children of the one grouped block: the
    // group wraps each part in its own padded row, so two rows means two parts
    // in one block rather than two blocks.
    expect(group?.textContent).toContain("Deciding what to run");
    expect(group?.textContent).toContain("ls -la");
    expect(group?.querySelectorAll(".tool-group-fold-content .px-2.py-0\\.5").length).toBe(2);
  });

  test("renders a thinking part supplied as a subagent child action", () => {
    const message = makeMessage([
      {
        type: "subagent",
        content: "Reviewer",
        subagentId: "agent-thinking",
        subagentName: "Reviewer",
        toolState: "pending",
        subagentActions: [
          { type: "thinking", content: "Child agent reasoning" },
          {
            type: "tool-invocation",
            content: "ls",
            toolName: "Bash",
            toolState: "success",
            toolArgs: { command: "ls -la" },
          },
        ],
      },
    ]);

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));

    const childTrigger = screen.getByRole("button", {
      name: /child agent reasoning/i,
    });
    fireEvent.click(childTrigger);

    expect(childTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(childTrigger.textContent).toContain("Thinking");
  });
});

describe("NativeMessage part routing and message-level fallbacks", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("renders nothing for tool-result parts", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "tool-result",
            content: "raw tool result payload",
            toolName: "Bash",
            toolState: "success",
            toolOutput: "raw tool result payload",
          },
        ])}
      />,
    );

    expect(container.textContent).not.toContain("raw tool result payload");
  });

  test("renders nothing for an unrecognised part type", () => {
    const message = makeMessage([
      { type: "mystery-part", content: "unknown payload" } as unknown as NativeMessagePart,
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).not.toContain("unknown payload");
  });

  test("renders no body, no attribution, and no copy control for an empty assistant message", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage message={makeMessage([], { id: "assistant-empty", content: "" })} />,
    );

    expect(screen.queryByRole("button", { name: "Copy text" }) === null).toBe(true);
    // An info-only message with no streamed content must not carry a dangling
    // model attribution; the label appears only once real content lands.
    expect(container.textContent).not.toContain("Assistant");
  });

  test("copies assistant message content when the message has no text parts", async () => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    const message = makeMessage([{ type: "thinking", content: "internal reasoning" }], {
      id: "assistant-fallback",
      content: "Assistant fallback content",
    });

    renderInAppCommandScope(<NativeMessage message={message} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("Assistant fallback content");
    });
  });
});

describe("NativeMessage agent status and grouping details", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("colours the agent status pill by state", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Runner",
            subagentId: "agent-running",
            subagentName: "Runner",
            toolState: "pending",
          },
          {
            type: "subagent",
            content: "Winner",
            subagentId: "agent-success",
            subagentName: "Winner",
            toolState: "success",
          },
          {
            type: "subagent",
            content: "Loser",
            subagentId: "agent-failure",
            subagentName: "Loser",
            toolState: "failure",
          },
        ])}
      />,
    );

    expect(screen.getByText("Active").className).toContain("border-amber-500/30");
    expect(screen.getByText("Finished").className).toContain("border-success/30");
    expect(screen.getByText("Failed").className).toContain("border-failure/30");
  });

  test("shows an ended agent as a neutral, settled card (to-do 8303, retired)", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolUseId: "fork-1",
              agentState: "ended",
              toolArgs: { description: "Fix flaky cases batch 1" },
            },
          }),
        ])}
      />,
    );

    const pill = screen.getByText("Ended");
    expect(pill.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Active") === null).toBe(true);
    expect(screen.queryByText("Waiting for activity.") === null).toBe(true);
  });

  test("keeps successful terminal agents finished despite stale pending descendants", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Task reviewer",
            task: {
              type: "tool-invocation",
              content: "Task reviewer",
              toolUseId: "task-active-child",
              toolState: "success",
            },
            childTools: [
              {
                type: "tool-invocation",
                content: "Run tests",
                toolName: "Bash",
                toolState: "pending",
              },
            ],
          },
          {
            type: "subagent",
            content: "Transcript reviewer",
            subagentId: "agent-active-child",
            toolState: "success",
            subagentActions: [
              {
                type: "tool-invocation",
                content: "Inspect files",
                toolName: "Read",
                toolState: "pending",
              },
            ],
          },
        ])}
      />,
    );

    expect(screen.queryByText(/active$/i) === null).toBe(true);
    expect(screen.getAllByText("Finished")).toHaveLength(2);
  });

  test("prefers authoritative agent lifecycle over a successful launch tool", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Background reviewer",
            toolState: "success",
            agentState: "active",
            subagentActions: [],
          },
        ])}
      />,
    );

    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByText("Finished") === null).toBe(true);
    expect(screen.getByText("Waiting for activity.")).toBeTruthy();
  });

  test("renders an authoritative agent failure even when the launch tool succeeded", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Background reviewer",
            subagentId: "authoritative-failure",
            toolState: "success",
            agentState: "failed",
            subagentActions: [],
          },
          {
            type: "subagent",
            content: "Legacy reviewer",
            subagentId: "legacy-failure",
            toolState: "failure",
            subagentActions: [],
          },
        ])}
      />,
    );

    expect(screen.getAllByText("Failed")).toHaveLength(2);
    expect(screen.queryByText("Finished") === null).toBe(true);
    expect(screen.getAllByText("No activity captured.")).toHaveLength(2);
  });

  test("expands standalone agents whose identity uses fallback fields", () => {
    const { rerender } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            {
              type: "subagent",
              content: "",
              toolState: "pending",
              subagentActions: [],
            },
          ],
          { id: "fallback-subagent" },
        )}
      />,
    );

    const subagentTrigger = screen.getByRole("button", {
      name: /subagent active/i,
    });
    expect(subagentTrigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(subagentTrigger);
    expect(subagentTrigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(subagentTrigger);
    expect(subagentTrigger.getAttribute("aria-expanded")).toBe("false");

    rerender(
      <NativeMessage
        message={makeMessage(
          [
            {
              type: "task-group",
              content: "",
              task: {
                type: "tool-invocation",
                content: "",
                toolState: "pending",
              },
              childTools: [],
            },
          ],
          { id: "fallback-task-group" },
        )}
      />,
    );

    const taskTrigger = screen.getByRole("button", {
      name: /subagent active/i,
    });
    expect(taskTrigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(taskTrigger);
    expect(taskTrigger.getAttribute("aria-expanded")).toBe("true");
  });

  const taskExpansionIdentityCases: Array<[string, NativeTaskGroupPart, RegExp]> = [
    [
      "tool-use id",
      makeAgentTaskGroupPart({
        task: {
          toolUseId: "task-tool-use-identity",
          toolArgs: { description: "Tool-use identity task" },
        },
      }),
      /tool-use identity task/i,
    ],
    [
      "subagent id",
      makeAgentTaskGroupPart({
        task: {
          toolUseId: undefined,
          subagentId: "task-subagent-identity",
          toolArgs: { description: "Subagent identity task" },
        },
      }),
      /subagent identity task/i,
    ],
    [
      "tool name",
      makeAgentTaskGroupPart({
        task: {
          toolUseId: undefined,
          subagentId: undefined,
          toolName: "ReviewerTool",
          toolTitle: "ReviewerTool",
        },
      }),
      /reviewertool/i,
    ],
    [
      "part content",
      makeAgentTaskGroupPart({
        content: "Content identity task",
        task: {
          toolUseId: undefined,
          subagentId: undefined,
          toolName: undefined,
          toolArgs: { description: "Content-keyed task" },
        },
      }),
      /content-keyed task/i,
    ],
    [
      "generic default",
      makeAgentTaskGroupPart({
        content: undefined as unknown as string,
        task: {
          toolUseId: undefined,
          subagentId: undefined,
          toolName: undefined,
          toolArgs: { description: "Default-keyed task" },
        },
      }),
      /default-keyed task/i,
    ],
  ];

  test.each(taskExpansionIdentityCases)(
    "persists task-agent expansion with %s input across a remount",
    (identityName, part, triggerName) => {
      const message = makeMessage([part], {
        id: `assistant-task-identity-${identityName.replaceAll(" ", "-")}`,
      });
      const first = renderInAppCommandScope(<NativeMessage message={message} />);
      fireEvent.click(screen.getByRole("button", { name: triggerName }));

      first.unmount();
      renderInAppCommandScope(<NativeMessage message={message} />);

      expect(screen.getByRole("button", { name: triggerName }).getAttribute("aria-expanded")).toBe(
        "true",
      );
    },
  );

  const subagentExpansionIdentityCases: Array<[string, NativeSubagentPart, RegExp]> = [
    [
      "subagent id",
      makeStandaloneSubagentPart({
        subagentId: "standalone-subagent-identity",
        subagentName: "Subagent-id reviewer",
      }),
      /subagent-id reviewer/i,
    ],
    [
      "tool-use id",
      makeStandaloneSubagentPart({
        subagentId: undefined,
        toolUseId: "standalone-tool-use-identity",
        subagentName: "Tool-use reviewer",
      }),
      /tool-use reviewer/i,
    ],
    [
      "subagent name",
      makeStandaloneSubagentPart({
        subagentId: undefined,
        toolUseId: undefined,
        subagentName: "Named identity reviewer",
      }),
      /named identity reviewer/i,
    ],
    [
      "part content",
      makeStandaloneSubagentPart({
        content: "Content identity reviewer",
        subagentId: undefined,
        toolUseId: undefined,
        subagentName: undefined,
        subagentRole: "Content-keyed reviewer",
      }),
      /content-keyed reviewer/i,
    ],
    [
      "generic default",
      makeStandaloneSubagentPart({
        content: undefined as unknown as string,
        subagentId: undefined,
        toolUseId: undefined,
        subagentName: undefined,
        subagentRole: "Default-keyed reviewer",
      }),
      /default-keyed reviewer/i,
    ],
  ];

  test.each(subagentExpansionIdentityCases)(
    "persists standalone-agent expansion with %s input across a remount",
    (identityName, part, triggerName) => {
      const message = makeMessage([part], {
        id: `assistant-subagent-identity-${identityName.replaceAll(" ", "-")}`,
      });
      const first = renderInAppCommandScope(<NativeMessage message={message} />);
      fireEvent.click(screen.getByRole("button", { name: triggerName }));

      first.unmount();
      renderInAppCommandScope(<NativeMessage message={message} />);

      expect(screen.getByRole("button", { name: triggerName }).getAttribute("aria-expanded")).toBe(
        "true",
      );
    },
  );

  test("uses the response fallback for standalone whitespace text and omits a whitespace prompt", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeStandaloneSubagentPart({
            subagentId: "agent-whitespace-text",
            subagentName: "Whitespace reviewer",
            subagentPrompt: "  \n\t  ",
            subagentActions: [{ type: "text", content: "  \n\t  " }],
          }),
        ])}
      />,
    );

    expect(screen.getByText("Response")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /whitespace reviewer/i }));
    expect(screen.queryByText("Task") === null).toBe(true);
  });

  test("previews the latest thinking and file updates in task agents", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeAgentTaskGroupPart({
            task: {
              toolUseId: "task-thinking-preview",
              toolArgs: { description: "Thinking preview reviewer" },
            },
            childTools: [
              {
                type: "thinking",
                content: "Inspecting the reducer",
              },
            ],
          }),
          makeAgentTaskGroupPart({
            task: {
              toolUseId: "task-file-preview",
              toolArgs: { description: "File preview reviewer" },
            },
            childTools: [
              {
                type: "file",
                content: "/workspace/review-summary.md",
              },
            ],
          }),
        ])}
      />,
    );

    const thinkingTrigger = screen.getByRole("button", {
      name: /thinking preview reviewer/i,
    });
    const fileTrigger = screen.getByRole("button", {
      name: /file preview reviewer/i,
    });
    expect(thinkingTrigger.textContent).toContain("Thinking");
    expect(fileTrigger.textContent).toContain("/workspace/review-summary.md");
  });

  test("previews the latest thinking and file updates in standalone agents", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeStandaloneSubagentPart({
            subagentId: "standalone-thinking-preview",
            subagentName: "Thinking standalone reviewer",
            subagentActions: [{ type: "thinking", content: "Inspecting" }],
          }),
          makeStandaloneSubagentPart({
            subagentId: "standalone-file-preview",
            subagentName: "File standalone reviewer",
            subagentActions: [{ type: "file", content: "/workspace/standalone-review.md" }],
          }),
        ])}
      />,
    );

    expect(
      screen.getByRole("button", { name: /thinking standalone reviewer/i }).textContent,
    ).toContain("Thinking");
    expect(screen.getByRole("button", { name: /file standalone reviewer/i }).textContent).toContain(
      "/workspace/standalone-review.md",
    );
  });

  test("renders no shell for an empty agent group", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          { type: "text", content: "Before agents" },
          { type: "agent-group", content: "", parts: [] },
          { type: "text", content: "After agents" },
        ])}
      />,
    );

    expect(container.textContent).toContain("Before agents");
    expect(container.textContent).toContain("After agents");
    expect(screen.queryByRole("region", { name: /agents/i }) === null).toBe(true);
    expect(screen.queryByText("Agents") === null).toBe(true);
  });

  test("omits the active badge when every grouped agent has finished", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Winner",
            subagentId: "agent-success",
            subagentName: "Winner",
            toolState: "success",
          },
          {
            type: "subagent",
            content: "Loser",
            subagentId: "agent-failure",
            subagentName: "Loser",
            toolState: "failure",
          },
        ])}
      />,
    );

    expect(screen.getByRole("region", { name: "2 agents" })).toBeTruthy();
    expect(screen.queryByText(/active$/i) === null).toBe(true);
  });

  test("counts active agents across mixed subagent and task-group children", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Task reviewer",
            task: {
              type: "tool-invocation",
              content: "Task reviewer",
              toolUseId: "task-mixed",
              toolState: "pending",
            },
            childTools: [],
          },
          {
            type: "subagent",
            content: "Tester",
            subagentId: "agent-mixed",
            subagentName: "Tester",
            toolState: "success",
          },
        ])}
      />,
    );

    const agentGroup = screen.getByRole("region", { name: "2 agents" });
    const sharedCard = agentGroup.querySelector(".rounded-lg");

    expect(agentGroup).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
    expect(agentGroup.querySelectorAll(".rounded-lg")).toHaveLength(1);
    expect(sharedCard?.contains(screen.getByRole("button", { name: /subagent/i }))).toBe(true);
    expect(sharedCard?.contains(screen.getByRole("button", { name: /tester/i }))).toBe(true);
  });

  test("falls back to the generic subagent label with no name, role or content", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "",
            subagentId: "agent-nameless",
            toolState: "pending",
          },
        ])}
      />,
    );

    expect(screen.getByText("subagent")).toBeTruthy();
  });

  test("uses singular tool-use wording for a standalone subagent with one external use", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Reviewer",
            subagentId: "agent-single-use",
            subagentName: "Reviewer",
            toolState: "pending",
            toolUseCount: 1,
          },
        ])}
      />,
    );

    expect(screen.getByText("1 tool use")).toBeTruthy();
  });

  test("ignores a blank subagent prompt instead of rendering an empty task block", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "subagent",
            content: "Reviewer",
            subagentId: "agent-blank-prompt",
            subagentName: "Reviewer",
            subagentPrompt: "",
            toolState: "pending",
            subagentActions: [],
          },
        ])}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /reviewer/i }));

    expect(screen.queryByText("Task") === null).toBe(true);
    expect(screen.getByText("No child actions yet.")).toBeTruthy();
  });

  test("reads an agent role from the subagentType and role argument aliases", () => {
    const makeTaskGroup = (id: string, toolArgs: Record<string, unknown>): NativeMessagePart => ({
      type: "task-group",
      content: "Agent",
      task: {
        type: "tool-invocation",
        content: "Agent",
        toolName: "Agent",
        toolTitle: "Agent",
        toolUseId: id,
        toolState: "pending",
        toolArgs,
      },
      childTools: [],
    });

    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          makeTaskGroup("task-camel", {
            description: "Camel case role",
            subagentType: "explorer",
          }),
          makeTaskGroup("task-role", {
            description: "Plain role key",
            role: "planner",
          }),
        ])}
      />,
    );

    expect(screen.getByText("Camel case role (explorer)")).toBeTruthy();
    expect(screen.getByText("Plain role key (planner)")).toBeTruthy();
  });

  test("omits the secondary header label when a named agent has no description", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Agent",
            task: {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolTitle: "Agent",
              toolState: "success",
              toolArgs: { agent_name: "Presentation Reviewer" },
            },
            childTools: [],
          },
        ])}
      />,
    );

    const label = screen.getByText("Presentation Reviewer");
    expect(label.parentElement?.textContent).toBe("AgentPresentation ReviewerFinished");
  });

  test("treats every casing of the generic Task tool label as a subagent", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Task",
            task: {
              type: "tool-invocation",
              content: "Task",
              toolName: "Task",
              toolTitle: "Task",
              toolUseId: "task-upper",
              toolState: "pending",
            },
            childTools: [],
          },
        ])}
      />,
    );

    expect(screen.getByText("Subagent")).toBeTruthy();
    expect(screen.queryByText("Task") === null).toBe(true);
  });

  test("falls back to an update count when an external agent reports no token text", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          {
            type: "task-group",
            content: "Agent",
            task: {
              type: "tool-invocation",
              content: "Agent",
              toolName: "Agent",
              toolTitle: "Agent",
              toolState: "pending",
              toolUseCount: 4,
              toolArgs: { description: "Counting agent" },
            },
            childTools: [
              {
                type: "tool-invocation",
                content: "Read",
                toolName: "Read",
                toolState: "success",
                toolArgs: { file_path: "/workspace/a.ts" },
              },
            ],
          },
        ])}
      />,
    );

    expect(screen.getByText("4 tool uses")).toBeTruthy();
    expect(screen.getByText("1 update")).toBeTruthy();
  });
});

describe("NativeMessage actions slot", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("renders caller-supplied actions before the copy button on a user message", () => {
    // This is the shared render path for all three tabs' fork buttons.
    const message = makeMessage([{ type: "text", content: "Ship it" }], {
      id: "user-1",
      role: "user",
      content: "Ship it",
    });

    renderInAppCommandScope(
      <NativeMessage message={message} actions={<button type="button">Fork from here</button>} />,
    );

    const fork = screen.getByRole("button", { name: "Fork from here" });
    const copy = screen.getByRole("button", { name: "Copy text" });
    expect(fork).toBeTruthy();
    // Ordering is load-bearing: copy stays the right-most control.
    expect(fork.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("renders actions on an assistant message alongside the copy button", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }])}
        actions={<button type="button">Custom action</button>}
      />,
    );

    expect(screen.getByRole("button", { name: "Custom action" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy text" })).toBeTruthy();
  });

  test("keeps assistant actions visible on mobile and hover-revealed on desktop", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Done" }])}
        actions={<button type="button">Custom action</button>}
      />,
    );

    const actionRow = screen.getByRole("button", { name: "Custom action" }).parentElement;
    const classTokens = getClassTokens(actionRow);
    expect(classTokens).toContain("opacity-100");
    expect(classTokens).toContain("md:hover-fine:opacity-0");
    expect(classTokens).toContain("md:hover-fine:group-hover:opacity-100");
    expect(classTokens).toContain("md:hover-fine:focus-within:opacity-100");
  });

  test("keeps user actions visible on mobile and hover-revealed on desktop", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([{ type: "text", content: "Ship it" }], {
          id: "user-1",
          role: "user",
          content: "Ship it",
        })}
        actions={<button type="button">Fork from here</button>}
      />,
    );

    const actionRow = screen.getByRole("button", { name: "Fork from here" }).parentElement
      ?.parentElement;
    const classTokens = getClassTokens(actionRow);
    expect(classTokens).toContain("opacity-100");
    expect(classTokens).toContain("md:hover-fine:opacity-0");
    expect(classTokens).toContain("md:hover-fine:group-hover:opacity-100");
    expect(classTokens).toContain("md:hover-fine:focus-within:opacity-100");
  });

  test("renders actions even when there is nothing to copy", () => {
    /*
     * With no copy content the action row used to be `undefined`, so
     * `MessageShell` hid it — and with it any caller-supplied action.
     */
    const message = makeMessage([
      { type: "tool-invocation", content: "Read", toolName: "Read", toolState: "success" },
    ]);

    renderInAppCommandScope(
      <NativeMessage message={message} actions={<button type="button">Fork from here</button>} />,
    );

    expect(screen.getByRole("button", { name: "Fork from here" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy text" }) === null).toBe(true);
  });

  test("leaves the copy-only layout undisturbed when no actions are passed", () => {
    renderInAppCommandScope(
      <NativeMessage message={makeMessage([{ type: "text", content: "Done" }])} />,
    );

    const copy = screen.getByRole("button", { name: "Copy text" });
    expect(copy).toBeTruthy();
    // Exactly one control in the action row — nothing extra was introduced.
    expect(copy.parentElement?.querySelectorAll("button")).toHaveLength(1);
  });

  test("renders no action row at all when there is neither copy content nor actions", () => {
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          { type: "tool-invocation", content: "Read", toolName: "Read", toolState: "success" },
        ])}
      />,
    );

    expect(screen.queryByRole("button", { name: "Copy text" }) === null).toBe(true);
    expect(container.textContent).not.toContain("Fork from here");
  });
});

describe("NativeMessage permission-denied tool rows", () => {
  afterEach(() => {
    cleanup();
    useMessagePartExpansionStore.getState().reset();
  });

  test("shows the refusal and who made it instead of a plain failure", () => {
    const message = makeMessage([
      {
        type: "tool-invocation",
        content: "",
        toolName: "Bash",
        toolState: "failure",
        toolArgs: { command: "rm -rf build" },
        toolError: "Permission denied",
        toolDenied: { reason: "Bash(rm:*) is denied by settings", source: "rule" },
      },
    ]);

    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);

    expect(container.textContent).toContain("denied");
    expect(container.textContent).not.toContain("failure");
    expect(container.textContent).toContain("Denied (rule): Bash(rm:*) is denied by settings");
  });

  test.each(["Write", "Edit", "MultiEdit", "EnterPlanMode", "TodoWrite"])(
    "shows a denied %s call with its reason",
    (toolName) => {
      const message = makeMessage([
        {
          type: "tool-invocation",
          content: "",
          toolName,
          toolState: "failure",
          toolError: "Permission denied",
          toolDenied: { reason: "Blocked by workspace rule", source: "rule" },
        },
      ]);
      const { container } = renderInAppCommandScope(<NativeMessage message={message} />);
      expect(container.textContent).toContain("denied");
      expect(container.textContent).toContain("Denied (rule): Blocked by workspace rule");
      expect(container.textContent).not.toContain("failure");
    },
  );
});

describe("NativeMessage shell command changes", () => {
  afterEach(() => {
    cleanup();
    // Every test reuses one call id, and a call's expansion is remembered by
    // its id within the transcript: each test starts collapsed.
    useMessagePartExpansionStore.getState().reset();
  });

  const command = (commandChanges?: NativeMessagePart["commandChanges"]): NativeMessagePart => ({
    type: "tool-invocation",
    content: "",
    toolName: "Bash",
    toolState: "success",
    toolUseId: "measured-command",
    toolArgs: { command: "python3 rewrite.py" },
    toolOutput: "done",
    ...(commandChanges ? { commandChanges } : {}),
  });

  test("shows the measured line counts on the collapsed row and lists files when expanded", () => {
    const openFile = mock((_path: string, _options?: unknown) => undefined);
    function RegisterFileTab() {
      const { setCreateFileTab } = useTerminalContext();
      useEffect(() => {
        setCreateFileTab(openFile);
        return () => setCreateFileTab(null);
      }, [setCreateFileTab]);
      return null;
    }
    renderInAppCommandScope(
      <NativeChangeScopeContext.Provider value={{ environmentId: "env-1" }}>
        <TerminalProvider>
          <RegisterFileTab />
          <NativeMessage
            message={makeMessage(
              [
                command({
                  additions: 12,
                  deletions: 3,
                  files: [
                    { path: "src/a.ts", additions: 10, deletions: 3 },
                    { path: "src/b.ts", additions: 2, deletions: 0 },
                  ],
                }),
              ],
              { id: "standard-command" },
            )}
          />
        </TerminalProvider>
      </NativeChangeScopeContext.Provider>,
    );

    const trigger = screen.getByRole("button", { name: /Run Command python3 rewrite.py/i });
    const stats = screen.getByTestId("command-change-stats");
    expect(trigger.contains(stats)).toBe(true);
    expect(stats.textContent).toBe("+12-3");
    expect(stats.getAttribute("title")).toBeNull();
    // A shell row stays a shell row: the counts must not route it to the edit card.
    expect(screen.queryByText("Unknown file") === null).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByText("Changed files")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "src/a.ts" }));
    // The bridge kept no contents, so the file opens as it is now, labelled so.
    expect(openFile).toHaveBeenCalledWith("src/a.ts", {
      isDiff: true,
      changeDiff: {
        kind: "live",
        resourceKey: environmentChangeResourceKey("env-1"),
        path: "src/a.ts",
        title: "src/a.ts (current)",
      },
    });
    expect(screen.getByText(/files open in their current state/i)).toBeTruthy();
  });

  test("opens deleted files as their current state and labels renames and truncated lists", () => {
    const openFile = mock((_path: string, _options?: unknown) => undefined);
    function RegisterFileTab() {
      const { setCreateFileTab } = useTerminalContext();
      useEffect(() => {
        setCreateFileTab(openFile);
        return () => setCreateFileTab(null);
      }, [setCreateFileTab]);
      return null;
    }
    renderInAppCommandScope(
      <NativeChangeScopeContext.Provider value={{ environmentId: "env-1" }}>
        <TerminalProvider>
          <RegisterFileTab />
          <NativeMessage
            message={makeMessage(
              [
                command({
                  additions: 0,
                  deletions: 3,
                  files: [
                    { path: "gone.ts", status: "D", additions: 0, deletions: 3 },
                    {
                      path: "new-name.ts",
                      previousPath: "old-name.ts",
                      status: "R",
                      additions: 0,
                      deletions: 0,
                    },
                  ],
                  filesTruncated: true,
                }),
              ],
              { id: "deleted-command" },
            )}
          />
        </TerminalProvider>
      </NativeChangeScopeContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Run Command python3 rewrite.py/i }));
    fireEvent.click(screen.getByRole("button", { name: "gone.ts" }));
    expect(openFile).toHaveBeenCalledWith("gone.ts", {
      isDiff: true,
      changeDiff: {
        kind: "live",
        resourceKey: environmentChangeResourceKey("env-1"),
        path: "gone.ts",
        title: "gone.ts (current)",
      },
    });
    expect(screen.getByTitle("old-name.ts → new-name.ts")).toBeTruthy();
    expect(screen.getByText("More files changed; totals include them all.")).toBeTruthy();
  });

  test("shows measured paths as text without a terminal provider or environment", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage(
          [
            command({
              additions: 1,
              deletions: 0,
              files: [{ path: "plain.ts", status: "A", additions: 1, deletions: 0 }],
            }),
          ],
          { id: "plain-command" },
        )}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Run Command python3 rewrite.py/i }));
    expect(screen.getByText("plain.ts").tagName).toBe("SPAN");
  });

  test("marks approximate counts and explains why", () => {
    renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          command({
            additions: 1,
            deletions: 0,
            files: [{ path: "a.ts", additions: 1, deletions: 0 }],
            approximate: true,
          }),
        ])}
      />,
    );
    const stats = screen.getByTestId("command-change-stats");
    expect(stats.textContent).toBe("~+1");
    expect(stats.getAttribute("title")).toContain("Approximate");
  });

  test("shows a file count when git cannot count lines, and nothing for a no-op", () => {
    const { unmount } = renderInAppCommandScope(
      <NativeMessage
        message={makeMessage([
          command({
            additions: 0,
            deletions: 0,
            files: [{ path: "logo.png", additions: 0, deletions: 0, binary: true }],
          }),
        ])}
      />,
    );
    expect(screen.getByTestId("command-change-stats").textContent).toBe("1 file");
    unmount();

    renderInAppCommandScope(
      <NativeMessage message={makeMessage([command({ additions: 0, deletions: 0, files: [] })])} />,
    );
    expect(screen.queryByTestId("command-change-stats") === null).toBe(true);
  });
});

describe("OpenCode error-row authentication recovery", () => {
  test.each([
    "Model request failed (HTTP 403): API key not valid. Please pass a valid API key.",
    "Missing credentials for provider",
  ])("shows sign-in for %s", (content) => {
    renderInAppCommandScope(
      <NativeMessage
        platform="opencode"
        message={makeMessage([], {
          id: `${ERROR_MESSAGE_PREFIX}openai-failure`,
          content,
          modelId: "openai/gpt-test",
        })}
      />,
    );
    expect(screen.getByRole("group", { name: "Sign-in needed" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in to openai again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true);
  });

  afterEach(cleanup);

  test.each([undefined, "container-1"])(
    "passes container %s through the recovery form",
    async (containerId) => {
      const invokeSpy = spyOn(nativeBackend, "invoke").mockImplementation((async (
        command: string,
      ) => {
        if (command === "list_opencode_provider_auth") return { providers: [] };
        if (command === "get_opencode_provider_login") return { state: "idle" };
        return undefined;
      }) as typeof nativeBackend.invoke);
      try {
        const content = "Model request failed (HTTP 401): Invalid API key";
        renderInAppCommandScope(
          <NativeMessage
            platform="opencode"
            containerId={containerId}
            message={makeMessage([], {
              id: `${ERROR_MESSAGE_PREFIX}openai-failure`,
              content,
              modelId: "openai/gpt-test",
            })}
          />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Sign in to openai again" }));
        fireEvent.change(await screen.findByLabelText("openai API key"), {
          target: { value: "replacement" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save key" }));
        expect(
          await screen.findByText(
            containerId
              ? /Resend once the container receives the login/
              : /Resend your message to continue/,
          ),
        ).toBeTruthy();
      } finally {
        invokeSpy.mockRestore();
      }
    },
  );

  test.each([
    {
      platform: "claude" as const,
      id: `${ERROR_MESSAGE_PREFIX}other-platform`,
      content: "Model request failed (HTTP 401): Invalid API key",
    },
    {
      platform: "opencode" as const,
      id: `${ERROR_MESSAGE_PREFIX}rate-limit`,
      content: "Model request failed (HTTP 429): API key rate limit",
    },
    {
      platform: "opencode" as const,
      id: "assistant-prose",
      content: "Model request failed (HTTP 401): Invalid API key",
    },
  ])("does not offer recovery for $id", ({ platform, id, content }) => {
    renderInAppCommandScope(
      <NativeMessage
        platform={platform}
        message={makeMessage([{ type: "text", content }], {
          id,
          content,
          modelId: "openai/gpt-test",
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: "Sign in to openai again" }) === null).toBe(true);
  });
});
