import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createFileMention, serializeMentionsForLLM } from "@/hooks/useFileMentions";
import type { NativeMessage as NativeMessageType } from "@/lib/chat/native-message-types";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { NativeMessage } from "./NativeMessage";

afterEach(() => {
  cleanup();
  mockWriteText.mockClear();
});

const MACHINES = ["Laptop", "Studio", "Build box", "CI 1", "CI 2", "CI 3", "Mini", "Spare"];

/** What sending a project mention from the top-level conversation produces. */
function sentProjectMention(name: string, typed: (token: string) => string) {
  const mention = createFileMention({
    filename: name,
    relativePath: "",
    project: {
      key: "github.com/orkestrator-ai/orkestrator-v2",
      name,
      machines: MACHINES.map((machine, index) => ({ nodeId: `bk_node_${index}`, name: machine })),
    },
  });
  const token = `@${name}`;
  const text = typed(token);
  return {
    typed: text,
    sent: serializeMentionsForLLM(text, [{ ...mention, start: text.indexOf(token) }]),
  };
}

function userMessage(sent: string): NativeMessageType {
  return {
    id: "user-mention",
    role: "user",
    content: sent,
    createdAt: "2026-12-22T12:00:00Z",
    parts: [
      { type: "text", content: sent },
      {
        type: "image",
        content: "clipboard.png",
        filename: "clipboard.png",
        imageSource: "attachment",
        detailRef: "detail-image-1",
      },
    ],
  };
}

function bubbleText(container: HTMLElement): string {
  return Array.from(container.querySelectorAll("[data-agent-chat-search-content]"))
    .map((node) => node.textContent ?? "")
    .join("\n");
}

test("a sent project mention reads as typed in the bubble, after a reload too, and copies clean", async () => {
  const { typed, sent } = sentProjectMention(
    "orkestrator-ai/orkestrator-v2",
    (token) => `Can you ask ${token} to add the ability to rename tabs?`,
  );
  // The agent still receives the full reference.
  expect(sent).toContain('"identity":{"projectKey":"github.com/orkestrator-ai/orkestrator-v2"');
  expect(sent).toContain("bk_node_7");

  const loadToolDetails = mock(async (detailRef: string) => ({
    detailRef,
    fileDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  }));
  const render = (message: NativeMessageType) =>
    renderInAppCommandScope(<NativeMessage message={message} loadToolDetails={loadToolDetails} />);

  const first = render(userMessage(sent));
  expect(bubbleText(first.container)).toBe(typed);
  for (const hidden of ["identity", "bk_node_", "Orkestrator project reference", "Studio"])
    expect(bubbleText(first.container)).not.toContain(hidden);
  // The image beside it still shows.
  expect(await screen.findByAltText("Thumbnail: clipboard.png")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
  await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(typed));

  // A reload rebuilds the row from the stored transcript, not from the composer.
  cleanup();
  const reloaded = render(JSON.parse(JSON.stringify(userMessage(sent))) as NativeMessageType);
  expect(bubbleText(reloaded.container)).toBe(typed);
});

test("a name with Markdown or reference-shaped text has no other effect on the bubble", () => {
  const name = '[evil](https://example.com) **x** "q") (Orkestrator';
  const { typed, sent } = sentProjectMention(name, (token) => `Ask ${token} now.`);
  const { container } = renderInAppCommandScope(<NativeMessage message={userMessage(sent)} />);
  // An invisible word joiner keeps the URL in the name from becoming a link.
  expect(bubbleText(container).replaceAll("\u2060", "")).toBe(typed);
  const bubble = container.querySelector("[data-agent-chat-search-content]")!;
  expect(bubble.querySelector("a") === null).toBe(true);
  expect(bubble.querySelector("strong") === null).toBe(true);
});

test("a reference the user quoted in a code block stays in full", () => {
  const { sent } = sentProjectMention("org/app", (token) => "```\n" + token + "\n```");
  const { container } = renderInAppCommandScope(<NativeMessage message={userMessage(sent)} />);
  expect(bubbleText(container)).toContain("Orkestrator project reference");
});

test("a local name with a link and an @ of its own renders as literal text", () => {
  const name = "[link](https://example.com)@dev";
  const mention = createFileMention({
    filename: name,
    relativePath: "",
    environment: { id: "env-1", name },
  });
  const typed = `Ask @${name} now`;
  const sent = serializeMentionsForLLM(typed, [{ ...mention, start: 4 }]);
  expect(sent).toContain("environment id: env-1");
  const { container } = renderInAppCommandScope(<NativeMessage message={userMessage(sent)} />);
  expect(bubbleText(container).replaceAll("\u2060", "")).toBe(typed);
  expect(container.querySelector("[data-agent-chat-search-content] a") === null).toBe(true);
});

test("a quoted excerpt and its comment show and copy the mention only", async () => {
  const { sent } = sentProjectMention("org/app", (token) => `Ask ${token} first`);
  const { container } = renderInAppCommandScope(
    <NativeMessage
      message={{
        id: "user-quote",
        role: "user",
        content: "",
        createdAt: "2026-12-22T12:00:00Z",
        parts: [{ type: "transcript-reference", content: sent, reference: 1, comment: sent }],
      }}
    />,
  );
  expect(bubbleText(container)).toBe("Ask @org/app first\nAsk @org/app first");
  fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
  await waitFor(() =>
    expect(mockWriteText).toHaveBeenCalledWith(
      "Reference 1\nAsk @org/app first\nYour comment\nAsk @org/app first",
    ),
  );
});
