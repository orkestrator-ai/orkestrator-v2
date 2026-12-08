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
import { nativeAgentInteractionDraftKey, promptDraftStore } from "@/stores/promptDraftStore";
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

function requestWithSchema(schema: object): AgentInteractionRequest {
  const request = antigravityQuestionFormInteraction();
  request.presentation.questions[0]!.description = JSON.stringify(schema);
  return request;
}

const continueButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Continue" });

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
    const request = requestWithSchema({
      type: "object",
      properties: {
        q10: { type: "string", enum: ["safe", "fast"], title: "Mode" },
        zeta: { type: "string", title: "Zeta" },
        q2: { type: "string", enum: ["red", "blue"], title: "Colour" },
      },
    });
    request.provider = "grok";
    render(request);
    expect(screen.queryAllByTestId("mcp-form-choice")).toEqual([]);
    expect(screen.getByTestId("mcp-form-fields").className).toContain("space-y-3");
    expect(screen.getByLabelText("Mode").tagName).toBe("SELECT");
    const labels = screen
      .getAllByText(/^(Zeta|Mode|Colour)$/)
      .map((element) => element.textContent);
    expect(labels).toEqual(["Mode", "Zeta", "Colour"]);
  });

  test("a required array can send an empty selection and maxItems zero disables choices", async () => {
    const schema = {
      type: "object",
      properties: { q1: { ...ANTIGRAVITY_QUESTION_FORM_SCHEMA.properties.q10, maxItems: 0 } },
      required: ["q1"],
    };
    const onResolve = render(requestWithSchema(schema));
    expect(
      within(choice("q1")).getByRole<HTMLButtonElement>("button", { name: "Unit tests" }).disabled,
    ).toBe(true);
    expect(continueButton().disabled).toBe(false);
    fireEvent.click(continueButton());
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    const content = submittedContent(onResolve);
    expect(content).toEqual({ q1: [] });
    expect(isValidMcpFormContent(schema, content)).toBe(true);
  });

  test.each([
    ["", " "],
    [" ", ""],
  ])(
    "preserves blank native IDs in required and optional fields (%j, %j)",
    async (requiredId, optionalId) => {
      const field = {
        type: "string",
        oneOf: [
          { const: "", title: "Empty ID" },
          { const: " ", title: "Space ID" },
        ],
      };
      const schema = { type: "object", properties: { q1: field, q2: field }, required: ["q1"] };
      const onResolve = render(requestWithSchema(schema));
      const clickChoice = (key: string, id: string) =>
        fireEvent.click(
          within(choice(key)).getByRole("button", { name: id === "" ? "Empty ID" : "Space ID" }),
        );
      expect(continueButton().disabled).toBe(true);
      clickChoice("q1", requiredId);
      clickChoice("q2", optionalId);
      expect(continueButton().disabled).toBe(false);
      fireEvent.click(continueButton());
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      const content = submittedContent(onResolve);
      expect(content).toEqual({ q1: requiredId, q2: optionalId });
      expect(isValidMcpFormContent(schema, content)).toBe(true);
    },
  );

  test.each([true, false])(
    "enforces multi-select count bounds with required=%s",
    async (required) => {
      const field = ANTIGRAVITY_QUESTION_FORM_SCHEMA.properties.q10;
      const schema = {
        type: "object",
        properties: { q1: { ...field, minItems: 2, maxItems: 2 } },
        required: required ? ["q1"] : [],
      };
      const onResolve = render(requestWithSchema(schema));
      const select = within(choice("q1"));
      const first = select.getByRole("button", { name: "Browser tests" });
      const second = select.getByRole("button", { name: "Type checking" });
      const third = select.getByRole<HTMLButtonElement>("button", { name: "Unit tests" });
      expect(
        select.getByText(required ? "Choose exactly 2" : "Choose exactly 2, or leave blank"),
      ).toBeTruthy();
      expect(continueButton().disabled).toBe(required);
      fireEvent.click(first);
      expect(continueButton().disabled).toBe(true);
      fireEvent.click(second);
      expect(continueButton().disabled).toBe(false);
      expect(third.disabled).toBe(true);
      fireEvent.click(first);
      expect(third.disabled).toBe(false);
      expect(continueButton().disabled).toBe(true);
      fireEvent.click(third);
      fireEvent.click(continueButton());
      await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
      const content = submittedContent(onResolve);
      expect(content).toEqual({ q1: ["chk-1", "chk-2"] });
      expect(isValidMcpFormContent(schema, content)).toBe(true);
    },
  );

  test("marks only the required Other input and blocks whitespace-only text", async () => {
    const schema = { ...ANTIGRAVITY_QUESTION_FORM_SCHEMA, required: ["q2_other"] };
    const onResolve = render(requestWithSchema(schema));
    const required = within(choice("q2")).getByRole<HTMLTextAreaElement>("textbox");
    const optional = within(choice("q10")).getByRole<HTMLTextAreaElement>("textbox");
    expect(required.required).toBe(true);
    expect(optional.required).toBe(false);
    expect(within(choice("q2")).getByText("Other *")).toBeTruthy();
    expect(within(choice("q10")).getByText("Other", { exact: true })).toBeTruthy();
    fireEvent.change(required, { target: { value: "   " } });
    expect(continueButton().disabled).toBe(true);
    fireEvent.change(required, { target: { value: "  Use backups  " } });
    expect(continueButton().disabled).toBe(false);
    fireEvent.click(continueButton());
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    const content = submittedContent(onResolve);
    expect(content).toEqual({ q2_other: "  Use backups  " });
    expect(isValidMcpFormContent(schema, content)).toBe(true);
  });

  test("a writeOnly Other input is masked and discarded on unmount", () => {
    const { q2, q2_other } = ANTIGRAVITY_QUESTION_FORM_SCHEMA.properties;
    const request = requestWithSchema({
      type: "object",
      properties: { q2, q2_other: { ...q2_other, writeOnly: true, title: "Private Other" } },
      required: ["q2_other"],
    });
    render(request);
    const input = screen.getByLabelText<HTMLInputElement>("Private Other");
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: "fixture-only" } });
    expect(continueButton().disabled).toBe(false);
    const drafts = appCommandStore(promptDraftStore);
    const draftKey = nativeAgentInteractionDraftKey(request.sessionId, request.id);
    expect(drafts.getState().drafts.get(draftKey)?.form).toBeUndefined();
    cleanup();
    render(request);
    expect(screen.getByLabelText<HTMLInputElement>("Private Other").value).toBe("");
    expect(drafts.getState().drafts.get(draftKey)?.form).toBeUndefined();
    expect(continueButton().disabled).toBe(true);
  });
});
