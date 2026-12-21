import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { normalizeNativeMessages } from "@/lib/chat/native-message-adapters";
import type { NativeToolInvocationPart } from "@/lib/chat/native-message-types";
import { RichTranscriptScopeContext } from "@/lib/chat/rich-identity";
import { environmentStore } from "@/stores/environmentStore";
import { kanbanStore } from "@/stores/kanbanStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import { NativeMessage } from "./NativeMessage";

const ticket = { id: "uuid-1", ticketNumber: "open-317", title: "Animate wildlife" };
const call: NativeToolInvocationPart = {
  type: "tool-invocation",
  content: "create_ticket",
  toolName: "create_ticket",
  toolTitle: "orkestrator:create_ticket",
  toolState: "success",
  toolArgs: {},
};
function message(parts: NativeToolInvocationPart[]) {
  return {
    id: "row",
    role: "assistant" as const,
    createdAt: new Date(0).toISOString(),
    content: "",
    parts,
  };
}
afterEach(() => {
  cleanup();
  appCommandStore(kanbanStore).getState().clearOpenTicketRequest();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(uiStore).setState(appCommandStore(uiStore).getInitialState());
});

test("a deferred creation remains visible beside folded tools and opens its returned project and id", async () => {
  const other = { ...call, toolName: "list_tickets", toolTitle: "orkestrator:list_tickets" };
  const rows = normalizeNativeMessages([
    message([
      { ...other, toolUseId: "one" },
      { ...other, toolUseId: "two" },
      { ...call, detailRef: "created-ticket" },
    ]),
  ]);
  const toolOutput = JSON.stringify({
    content: [
      { type: "text", text: JSON.stringify({ ticket: { ...ticket, projectId: "project" } }) },
    ],
  });
  renderInAppCommandScope(
    <>
      {rows.map((row) => (
        <NativeMessage
          key={row.id}
          message={row}
          loadToolDetails={async (detailRef) => ({ detailRef, toolOutput })}
        />
      ))}
    </>,
  );
  expect(await screen.findByRole("link", { name: "open-317 — Animate wildlife" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Show 3 tool calls/ }));
  fireEvent.click(screen.getByRole("link", { name: "open-317 — Animate wildlife" }));
  expect(appCommandStore(kanbanStore).getState().openTicketRequest).toEqual({
    projectId: "project",
    ticketId: "uuid-1",
  });
  expect(appCommandStore(uiStore).getState()).toMatchObject({
    selectedProjectId: "project",
    projectBoardTab: "kanban",
  });
});

test("environment tools use the transcript's own project even when another is selected", () => {
  appCommandStore(environmentStore).setState({
    environments: [{ id: "env", projectId: "home" } as Environment],
  });
  appCommandStore(uiStore).setState({ selectedProjectId: "other" });
  renderInAppCommandScope(
    <RichTranscriptScopeContext.Provider
      value={{
        environmentId: "env",
        backendId: null,
        generation: "1",
        logicalSessionKey: "session",
      }}
    >
      <NativeMessage
        message={message([
          {
            ...call,
            toolName: "mcp__orkestrator__create_ticket",
            toolOutput: JSON.stringify({ ticket }),
          },
        ])}
      />
    </RichTranscriptScopeContext.Provider>,
  );
  fireEvent.click(screen.getByRole("link", { name: /open-317/ }));
  expect(appCommandStore(kanbanStore).getState().openTicketRequest).toEqual({
    projectId: "home",
    ticketId: "uuid-1",
  });
});

test("a folded group links each created ticket independently", () => {
  const created = (id: string) => ({
    ...call,
    toolUseId: id,
    toolArgs: { projectId: "board" },
    toolOutput: JSON.stringify({
      structuredContent: { ticket: { ...ticket, id, ticketNumber: "open-" + id } },
    }),
  });
  const rows = normalizeNativeMessages([
    { ...message([created("1"), created("2"), created("3")]), id: "many" },
  ]);
  renderInAppCommandScope(
    <>
      {rows.map((row) => (
        <NativeMessage key={row.id} message={row} />
      ))}
    </>,
  );
  expect(screen.getAllByRole("link")).toHaveLength(3);
  fireEvent.click(screen.getByRole("link", { name: /open-2/ }));
  expect(appCommandStore(kanbanStore).getState().openTicketRequest).toEqual({
    projectId: "board",
    ticketId: "2",
  });
});

test("unconfirmed, unrelated and malformed results do not link", () => {
  const success = {
    ...call,
    toolOutput: JSON.stringify({
      structuredContent: { ticket: { ...ticket, projectId: "project" } },
    }),
  };
  renderInAppCommandScope(
    <NativeMessage
      message={message([
        { ...success, toolState: "failure" },
        { ...success, toolDenied: {} },
        { ...success, toolState: "pending" },
        { ...success, toolError: "failed" },
        { ...success, toolTitle: "other:create_ticket" },
        { ...success, mcpServerName: "other" },
        { ...success, toolOutput: "invalid" },
        { ...success, toolOutput: JSON.stringify({ ticket }) },
      ])}
    />,
  );
  expect(screen.queryAllByRole("link")).toHaveLength(0);
});
