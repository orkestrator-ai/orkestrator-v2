import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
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

test.each(["text part", "content fallback"])(
  "a worker launch without presentation metadata hides the delegation but copies it (%s)",
  async (mode) => {
    const prompt = "Fix the gap between formations.";
    const { source } = createCoordinatorDelegatedPrompt(
      {
        projectId: "hidden-project",
        coordinatorId: "hidden-coordinator",
        conversationId: "hidden-conversation",
        instruction: COORDINATOR_JOB_DELEGATION_INSTRUCTION,
        turnOrigin: "mail",
      },
      prompt,
    );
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
    expect(container.querySelector("[data-agent-chat-search-content]")?.textContent).toBe(prompt);
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(source));
  },
);
