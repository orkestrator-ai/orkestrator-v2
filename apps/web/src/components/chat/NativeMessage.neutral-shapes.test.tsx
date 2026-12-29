/**
 * The provider-neutral turn shapes (agent-engines.md, "Provider-neutral turn
 * shapes"): every assertion renders a synthetic part, because none of these
 * rows may learn which provider produced it. Absent fields must render exactly
 * as before.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MODERATION_HELPLINE_TEXT } from "@orkestrator/protocol/native-agent";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { NativeMessage as MessageRow } from "@/lib/chat/native-message-types";
import { rowlessBackgroundTaskMessages } from "@/lib/chat/native-message-adapters";
import { ModerationNotice, StatusPart } from "./NativeMessage.notice-parts";
import { BackgroundTaskCard } from "./NativeMessage.agent-parts";
import { NativeMessage } from "./NativeMessage";
import { ProviderFailureAlert } from "./ProviderFailureAlert";

afterEach(cleanup);

describe("interruption row", () => {
  test("shows the shared wording for who stopped it, and the route", () => {
    const { container } = render(
      <StatusPart
        part={{
          type: "status",
          severity: "info",
          content: "Interrupted by user",
          interruption: { source: "user", reason: "stop", via: "terminal" },
        }}
      />,
    );
    expect(screen.getByText("Interrupted by user")).toBeTruthy();
    expect(screen.getByText("via terminal")).toBeTruthy();
    expect(container.querySelector("[data-interruption-source='user']")).toBeTruthy();
  });

  test("names a session stop and its reason whatever the row's content says", () => {
    render(
      <StatusPart
        part={{
          type: "status",
          content: "provider specific words",
          interruption: { source: "session", reason: "rewind" },
        }}
      />,
    );
    expect(screen.getByText("Stopped by the session (rewind)")).toBeTruthy();
    expect(screen.queryByText("provider specific words") === null).toBe(true);
  });

  // Pi and Cursor write the row this way: the same words in `content` and in
  // its only part, on an assistant row.
  test("a stopped turn's own row says so once", () => {
    const content = "Interrupted by user";
    const row: MessageRow = {
      id: "stop",
      role: "assistant",
      content,
      createdAt: "2026-12-29T10:00:00.000Z",
      parts: [{ type: "status", severity: "info", content, interruption: { source: "user" } }],
    };
    const { container } = renderInAppCommandScope(<NativeMessage message={row} />);
    expect(screen.getAllByText(content)).toHaveLength(1);
    expect(container.querySelector("[data-interruption-source='user']")).toBeTruthy();
    expect(container.querySelector("[data-provider-failure]") === null).toBe(true);
  });

  test("content a row's status line does not say is still shown", () => {
    const row: MessageRow = {
      id: "partial",
      role: "assistant",
      content: "Half an answer",
      createdAt: "2026-12-29T10:00:00.000Z",
      parts: [{ type: "status", content: "Interrupted by user", interruption: { source: "user" } }],
    };
    renderInAppCommandScope(<NativeMessage message={row} />);
    expect(screen.getByText("Half an answer")).toBeTruthy();
    expect(screen.getAllByText("Interrupted by user")).toHaveLength(1);
  });

  test("a status row without the field reads as before", () => {
    render(<StatusPart part={{ type: "status", content: "Interrupted by user" }} />);
    expect(screen.getByText("Interrupted by user")).toBeTruthy();
  });
});

describe("moderation notice", () => {
  test("a hidden reply shows the notice and the helpline text, never the content", () => {
    const row: MessageRow = {
      id: "m1",
      role: "assistant",
      content: "",
      createdAt: "2026-12-03T10:00:00.000Z",
      parts: [
        {
          type: "text",
          content: "moderated words",
          moderation: { mode: "hide", replacement: "wellbeingPromptHelpline" },
        },
      ],
    };
    const { container } = renderInAppCommandScope(<NativeMessage message={row} />);
    expect(screen.getByText("This reply was hidden by the provider.")).toBeTruthy();
    expect(screen.getByText(MODERATION_HELPLINE_TEXT)).toBeTruthy();
    expect(container.textContent).not.toContain("moderated words");
    expect(container.querySelector("[data-moderation-mode='hide']")).toBeTruthy();
  });

  test("a blocked reply names the provider's reason", () => {
    const { container } = render(
      <ModerationNotice moderation={{ mode: "block", reason: "cyber" }} />,
    );
    expect(screen.getByText("This reply was blocked by the provider.")).toBeTruthy();
    expect(screen.getByText("cyber")).toBeTruthy();
    expect(container.querySelector("[data-moderation-mode='block']")).toBeTruthy();
  });
});

describe("background task card", () => {
  const stop = async () => true;

  test("shows a media task's kind and its reported duration", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "media-1",
          status: "completed",
          kind: "media",
          description: "Render the walkthrough video",
          startedAt: "2026-12-03T10:00:00.000Z",
          settledAt: "2026-12-03T10:00:05.000Z",
          durationMs: 95_000,
        }}
        open={false}
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getByText("Media")).toBeTruthy();
    expect(screen.getByText("1m 35s")).toBeTruthy();
  });

  test("offers a stop control when the task is cancellable or does not say", () => {
    for (const cancellable of [true, undefined]) {
      renderInAppCommandScope(
        <BackgroundTaskCard
          task={{
            id: "t",
            status: "running",
            kind: "shell",
            description: "dev server",
            cancellable,
          }}
          open={false}
          onOpenChange={() => {}}
          onStop={stop}
        />,
      );
      expect(screen.getByRole("button", { name: "Stop dev server" })).toBeTruthy();
      cleanup();
    }
  });

  test("hides the stop control for a task that cannot be stopped", () => {
    renderInAppCommandScope(
      <BackgroundTaskCard
        task={{
          id: "t",
          status: "running",
          kind: "shell",
          description: "dev server",
          cancellable: false,
        }}
        open={false}
        onOpenChange={() => {}}
        onStop={stop}
      />,
    );
    expect(screen.queryByRole("button", { name: "Stop dev server" }) === null).toBe(true);
  });
});

describe("background task snapshot fields reach the card", () => {
  test("cancellable: false and durationMs survive the adapter", () => {
    const rows = rowlessBackgroundTaskMessages(
      [
        {
          id: "locked",
          status: "running",
          kind: "shell",
          description: "locked task",
          cancellable: false,
        },
        {
          id: "open",
          status: "running",
          kind: "shell",
          description: "open task",
        },
        {
          id: "done",
          status: "paused",
          kind: "media",
          description: "rendered clip",
          // Falsy values are still facts the adapter must carry.
          durationMs: 0,
          cancellable: true,
        },
      ],
      [],
    );
    for (const row of rows) {
      renderInAppCommandScope(
        <NativeMessage message={row} stopBackgroundTask={async () => true} />,
      );
    }
    expect(screen.queryByRole("button", { name: "Stop locked task" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Stop open task" })).toBeTruthy();
    const done = rows
      .flatMap((row) => row.parts)
      .flatMap((part) => (part.type === "task-group" ? [part.task.backgroundTask] : []))
      .find((task) => task?.id === "done");
    expect(done?.durationMs).toBe(0);
    expect(done?.cancellable).toBe(true);
  });
});

describe("failure row retry-after", () => {
  test("shows how long the provider asked to wait", () => {
    const { container } = render(
      <ProviderFailureAlert
        text="Too many requests"
        platform="claude"
        failure={{ reason: "rate-limit", retryAfterMs: 45_000 }}
      />,
    );
    expect(screen.getByText(/asked to wait 45 s before retrying\./)).toBeTruthy();
    expect(container.querySelector("[data-retry-after-ms='45000']")).toBeTruthy();
  });

  test("says nothing about a wait the provider did not report", () => {
    render(<ProviderFailureAlert text="Too many requests" failure={{ reason: "rate-limit" }} />);
    expect(screen.queryByText(/asked to wait/) === null).toBe(true);
  });
});

describe("todo card from a normalised snapshot", () => {
  test("any provider's todo tool renders the backend's list", async () => {
    const row: MessageRow = {
      id: "m2",
      role: "assistant",
      content: "",
      createdAt: "2026-12-03T10:00:00.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "update_plan",
          toolUseId: "plan-1",
          toolState: "success",
          todoSnapshot: {
            planId: "p-7",
            items: [
              { content: "Inspect the parser", status: "completed" },
              { id: "2", content: "Patch the parser", status: "in_progress" },
              { content: "Drop the old path", status: "cancelled" },
            ],
          },
        },
      ],
    };
    renderInAppCommandScope(<NativeMessage message={row} />);
    expect(screen.getByText("Update Plan")).toBeTruthy();
    expect(screen.getByText(/1\/3 complete/)).toBeTruthy();
    fireEvent.click(screen.getByText("Update Plan"));
    await waitFor(() => expect(screen.getByText("Patch the parser")).toBeTruthy());
    expect(screen.getByText("#2")).toBeTruthy();
    expect(screen.getByText("plan p-7")).toBeTruthy();
  });
});
