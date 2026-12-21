import { describe, expect, test } from "bun:test";
import type { NativeToolInvocationPart } from "./native-message-types";
import { createdTicket, isTicketCreation } from "./ticket-creation";

function call(toolName: string, extra: Partial<NativeToolInvocationPart> = {}) {
  return {
    type: "tool-invocation",
    content: toolName,
    toolName,
    toolState: "success",
    toolArgs: {},
    ...extra,
  } as NativeToolInvocationPart;
}

const ticket = {
  id: "uuid-1",
  projectId: "project",
  ticketNumber: "open-317",
  title: "Animate wildlife",
};

/** Pi forwards an MCP result's text and keeps only its first 50,000 characters. */
function piTruncated(value: unknown): string {
  return JSON.stringify(value).slice(0, 50_000);
}

describe("isTicketCreation", () => {
  test("accepts each provider's spelling of Orkestrator's create_ticket", () => {
    // Claude and Cursor, Grok, OpenCode, then Codex's titled and Pi's bare name.
    for (const name of [
      "mcp__orkestrator__create_ticket",
      "orkestrator__create_ticket",
      "orkestrator_create_ticket",
    ]) {
      expect(isTicketCreation(call(name))).toBe(true);
    }
    expect(
      isTicketCreation(call("create_ticket", { toolTitle: "orkestrator:create_ticket" })),
    ).toBe(true);
    expect(isTicketCreation(call("create_ticket"))).toBe(true);
    expect(isTicketCreation(call("create_ticket", { mcpServerName: "orkestrator" }))).toBe(true);
  });

  test("rejects names another server's tool can have", () => {
    // Pi spells a user server's tool `mcp_<server>_<tool>`: these are servers
    // named `orkestrator_` and `orkestrator_create`.
    expect(isTicketCreation(call("mcp_orkestrator__create_ticket"))).toBe(false);
    expect(isTicketCreation(call("mcp_orkestrator_create_ticket"))).toBe(false);
    expect(isTicketCreation(call("create_ticket", { toolTitle: "linear:create_ticket" }))).toBe(
      false,
    );
    expect(isTicketCreation(call("create_ticket", { mcpServerName: "linear" }))).toBe(false);
    expect(
      isTicketCreation(call("create_ticket", { mcpServerName: "orkestrator-artifacts" })),
    ).toBe(false);
    expect(isTicketCreation(call("mcp__linear__create_ticket"))).toBe(false);
    expect(isTicketCreation(call("mcp__orkestrator__get_ticket"))).toBe(false);
  });

  test("rejects calls that did not succeed", () => {
    const name = "mcp__orkestrator__create_ticket";
    expect(isTicketCreation(call(name, { toolState: "pending" }))).toBe(false);
    expect(isTicketCreation(call(name, { toolState: "failure" }))).toBe(false);
    expect(isTicketCreation(call(name, { toolError: "failed" }))).toBe(false);
    expect(isTicketCreation(call(name, { toolDenied: {} }))).toBe(false);
  });
});

describe("createdTicket", () => {
  test("reads the ticket from plain, wrapped and structured results", () => {
    expect(createdTicket(JSON.stringify({ ticket }))).toEqual(ticket);
    expect(
      createdTicket(JSON.stringify([{ type: "text", text: JSON.stringify({ ticket }) }])),
    ).toEqual(ticket);
    expect(createdTicket(JSON.stringify({ structuredContent: { ticket } }))).toEqual(ticket);
  });

  test("recovers the leading identity of a result a provider cut short", () => {
    const output = piTruncated({
      ticket: {
        ...ticket,
        status: "backlog",
        order: 3,
        labels: [{ id: "l", name: "a}b" }],
        runsOn: { nodeId: "n", node: "Node [1]" },
        priority: "medium",
        description: "x".repeat(60_000),
      },
    });
    expect(() => JSON.parse(output)).toThrow();
    expect(createdTicket(output)).toEqual(ticket);
  });

  test("never takes a value the cut landed in", () => {
    const whole = JSON.stringify({ ticket });
    const cut = whole.slice(0, whole.indexOf("Animate") + 4);
    expect(createdTicket(cut)).toEqual({
      id: "uuid-1",
      projectId: "project",
      ticketNumber: "open-317",
    });
    const midNumber = whole.slice(0, whole.indexOf("open-317") + 4);
    expect(createdTicket(midNumber)).toEqual({ id: "uuid-1", projectId: "project" });
  });

  test("returns null for errors, other shapes and text that is not a ticket", () => {
    expect(createdTicket(undefined)).toBe(null);
    expect(createdTicket("invalid")).toBe(null);
    expect(createdTicket(JSON.stringify({ ticket: { title: "No id" } }))).toBe(null);
    expect(createdTicket(JSON.stringify({ isError: true, structuredContent: { ticket } }))).toBe(
      null,
    );
    expect(createdTicket(piTruncated({ tickets: [ticket], note: "x".repeat(60_000) }))).toBe(null);
    expect(createdTicket('Error: {"ticket":{"id":"uuid-1",')).toBe(null);
  });
});
