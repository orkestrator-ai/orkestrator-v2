import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  COORDINATOR_DELEGATION_OMISSION_TEXT,
  COORDINATOR_JOB_DELEGATION_INSTRUCTION,
  createCoordinatorDelegatedPrompt,
} from "@orkestrator/protocol/review-evidence-frames";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { NativeMessage } from "./NativeMessage";

afterEach(() => {
  cleanup();
  mockWriteText.mockClear();
});

function delegated(prompt: string, projectId = "hidden-project"): string {
  return createCoordinatorDelegatedPrompt(
    {
      projectId,
      coordinatorId: "hidden-coordinator",
      conversationId: "hidden-conversation",
      instruction: COORDINATOR_JOB_DELEGATION_INSTRUCTION,
      turnOrigin: "mail",
    },
    prompt,
  ).source;
}

test.each(["text part", "content fallback"])(
  "a worker launch without presentation metadata hides the delegation but copies it (%s)",
  async (mode) => {
    const prompt = "Fix the gap between formations.";
    const source = delegated(prompt);
    const { container } = renderInAppCommandScope(
      <NativeMessage
        message={{
          id: "delegated",
          role: "user",
          content: source,
          createdAt: "2026-12-16T12:00:00Z",
          parts: mode === "text part" ? [{ type: "text", content: source }] : [],
        }}
      />,
    );
    const shown = container.querySelector("[data-agent-chat-search-content]")?.textContent;
    // The hidden frame is announced, never silently dropped.
    expect(shown).toContain(COORDINATOR_DELEGATION_OMISSION_TEXT);
    expect(shown).toContain(prompt);
    expect(shown).not.toContain("hidden-project");
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(source));
  },
);

test("a delegation quoted in a later text part stays visible", () => {
  const leading = delegated("Leading request.", "leading-project");
  const quoted = delegated("Quoted request.", "quoted-project");
  const { container } = renderInAppCommandScope(
    <NativeMessage
      message={{
        id: "quoted",
        role: "user",
        content: "",
        createdAt: "2026-12-16T12:00:00Z",
        parts: [
          { type: "text", content: leading },
          { type: "text", content: "Explain this example:" },
          { type: "file", content: "/workspace/example.txt" },
          { type: "text", content: quoted },
        ],
      }}
    />,
  );
  const shown = Array.from(container.querySelectorAll("[data-agent-chat-search-content]"))
    .map((node) => node.textContent ?? "")
    .join("\n");
  // The genuinely leading launch frame is still hidden...
  expect(shown).toContain("Leading request.");
  expect(shown).not.toContain("leading-project");
  // ...while the example after the user's prose is shown as written.
  expect(shown).toContain("Explain this example:");
  expect(shown).toContain("quoted-project");
  expect(shown).toContain("Quoted request.");
});
