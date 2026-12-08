import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  AgentInteractionRequest,
  AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import { isValidMcpFormContent } from "@orkestrator/protocol/mcp-elicitation-form";
import {
  ANTIGRAVITY_QUESTION_FORM_SCHEMA,
  antigravityQuestionFormInteraction,
} from "@orkestrator/protocol/testing/antigravity-question-form";
import { NativeAgentInteractionCard } from "./NativeAgentInteractionCard";
import { promptDraftStore } from "@/stores/promptDraftStore";
import { appCommandStore } from "@/test/app-command-store";

afterEach(() => {
  cleanup();
  appCommandStore(promptDraftStore).getState().reset();
});

function render(request: AgentInteractionRequest = antigravityQuestionFormInteraction()) {
  const onResolve = mock(async (_resolution: AgentInteractionResolution) => ({
    result: "applied" as const,
    interactionId: request.id,
    sessionId: request.sessionId,
    revision: 2,
  }));
  renderInAppCommandScope(
    <NativeAgentInteractionCard interaction={request} onResolve={onResolve} />,
  );
  return onResolve;
}

function submittedContent(onResolve: ReturnType<typeof render>): unknown {
  const resolution = onResolve.mock.calls[0]![0] as AgentInteractionResolution;
  expect(resolution.action).toBe("answer");
  return JSON.parse(resolution.answer?.answers[0]?.freeText ?? "null");
}

const choice = (field: string) =>
  screen
    .getAllByTestId("mcp-form-choice")
    .find((element) => element.getAttribute("data-field") === field)!;

describe("NativeAgentInteractionCard MCP choice forms (Antigravity ask_question)", () => {
  test("shows q2 before q10, each with its options and its own Other field", () => {
    render();
    const fields = screen.getAllByTestId("mcp-form-choice");
    expect(fields.map((field) => field.getAttribute("data-field"))).toEqual(["q2", "q10"]);
    // The Other fields belong to their question; none is shown on its own.
    expect(screen.getAllByRole("textbox").map((box) => box.getAttribute("aria-label"))).toEqual([
      "Which database should the service use?: Other",
      "Which checks should run before merging?: Other",
    ]);
    expect(
      within(choice("q2"))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["PostgreSQL", "SQLite"]);
    expect(within(choice("q10")).getByText("Choose any that apply")).toBeTruthy();
    // Both questions are laid out together in one card, side by side when wide.
    expect(screen.getByTestId("mcp-form-fields").className).toContain("grid");
  });

  test("sends native field and option ids, with the Other text as its own value", async () => {
    const onResolve = render();
    const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    // q2 is required, so nothing can be sent before it is answered.
    fireEvent.click(within(choice("q10")).getByRole("button", { name: "Browser tests" }));
    fireEvent.click(within(choice("q10")).getByRole("button", { name: "Type checking" }));
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(choice("q2")).getByRole("button", { name: "SQLite" }));
    expect(
      within(choice("q2")).getByRole("button", { name: "SQLite" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.change(screen.getByLabelText("Which checks should run before merging?: Other"), {
      target: { value: "Only the smoke suite" },
    });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    const content = submittedContent(onResolve);
    // Options keep the schema's order, and the untouched optional q2_other is omitted.
    expect(content).toEqual({
      q2: "db-2",
      q10: ["chk-1", "chk-3"],
      q10_other: "Only the smoke suite",
    });
    expect(isValidMcpFormContent(ANTIGRAVITY_QUESTION_FORM_SCHEMA, content)).toBe(true);
  });

  test("a deselected choice and a cleared Other are left out of the answer", async () => {
    const onResolve = render();
    const q10 = within(choice("q10"));
    fireEvent.click(q10.getByRole("button", { name: "Unit tests" }));
    fireEvent.click(q10.getByRole("button", { name: "Unit tests" }));
    const other = screen.getByLabelText("Which database should the service use?: Other");
    fireEvent.change(other, { target: { value: "x" } });
    fireEvent.change(other, { target: { value: "" } });
    fireEvent.click(within(choice("q2")).getByRole("button", { name: "PostgreSQL" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(submittedContent(onResolve)).toEqual({ q2: "db-1" });
  });

  test("picking a single choice again clears it and blocks a required answer", () => {
    render();
    const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    const sqlite = within(choice("q2")).getByRole("button", { name: "SQLite" });
    fireEvent.click(sqlite);
    expect(submit.disabled).toBe(false);
    fireEvent.click(within(choice("q2")).getByRole("button", { name: "PostgreSQL" }));
    expect(sqlite.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(within(choice("q2")).getByRole("button", { name: "PostgreSQL" }));
    expect(submit.disabled).toBe(true);
  });

  test("a form with no choices keeps its stacked layout and declared order", () => {
    const request = antigravityQuestionFormInteraction();
    request.presentation.questions[0]!.description = JSON.stringify({
      type: "object",
      properties: {
        zeta: { type: "string", title: "Zeta" },
        mode: { type: "string", enum: ["safe", "fast"], title: "Mode" },
      },
    });
    render(request);
    expect(screen.queryAllByTestId("mcp-form-choice")).toEqual([]);
    expect(screen.getByTestId("mcp-form-fields").className).toContain("space-y-3");
    expect(screen.getByLabelText("Mode").tagName).toBe("SELECT");
    const labels = screen.getAllByText(/^(Zeta|Mode)$/).map((element) => element.textContent);
    expect(labels).toEqual(["Zeta", "Mode"]);
  });
});
