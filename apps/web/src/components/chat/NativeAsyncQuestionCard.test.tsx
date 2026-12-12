import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { NativeAsyncQuestionPart } from "@/lib/chat/native-message-types";
import { AsyncQuestionResponseContext } from "./NativeMessage.shared";
import {
  asyncQuestionContentRepeatsQuestions,
  NativeAsyncQuestionCard,
  serializeAsyncQuestionAnswers,
} from "./NativeAsyncQuestionCard";
import { promptDraftStore } from "@/stores/promptDraftStore";
import { appCommandStore } from "@/test/app-command-store";

afterEach(() => {
  cleanup();
  appCommandStore(promptDraftStore).getState().reset();
});

const part: NativeAsyncQuestionPart = {
  type: "async-question",
  content: "Which target?",
  asyncQuestion: {
    itemId: "item-1",
    questions: [
      { id: "item-1:0", title: "Which target?", options: ["Staging", "Production"] },
      { id: "item-1:1", title: "Any constraints?", options: [] },
    ],
  },
};

describe("NativeAsyncQuestionCard", () => {
  test("normalizes the question title before suppressing repeated accompanying text", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            content: "Which target?",
            asyncQuestion: {
              ...part.asyncQuestion,
              questions: [{ id: "item-1:0", title: "  Which\n   target?  ", options: ["Staging"] }],
            },
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getAllByText("Which target?")).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Which target?" })).toBeTruthy();
    expect(screen.getByLabelText("Custom answer for Which target?")).toBeTruthy();
  });

  test("suppresses accompanying text that repeats a later question title", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard part={{ ...part, content: "  Any\n constraints?  " }} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getAllByText("Any constraints?")).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Any constraints?" })).toBeTruthy();
  });

  test.each(["-", "*", "•"])("suppresses Codex's plain-text fallback with %s bullets", (bullet) => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            content: `Which target?\n${bullet} Staging\n${bullet} Production\n\nAny constraints?`,
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getAllByText("Which target?")).toHaveLength(1);
    expect(screen.getAllByText("Staging")).toHaveLength(1);
    expect(screen.getAllByText("Any constraints?")).toHaveLength(1);
  });

  const prefixFallbacks = [
    "Which target? Any constraints?",
    "Which target?\n- Staging\n- Staging EU\n\nWhich target? Any constraints?\n- Europe",
  ];

  test.each(prefixFallbacks)("suppresses prefix-sharing titles and options in %s", (content) => {
    const questions = [
      { id: "item-1:0", title: "Which target?", options: ["Staging", "Staging EU"] },
      { id: "item-1:1", title: "Which target? Any constraints?", options: ["Europe"] },
    ];
    expect(asyncQuestionContentRepeatsQuestions(content, questions)).toBe(true);
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{ ...part, content, asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );

    for (const title of ["Which target?", "Which target? Any constraints?"]) {
      expect(screen.getAllByText(title)).toHaveLength(1);
      expect(screen.getByRole("group", { name: title })).toBeTruthy();
    }
    expect(screen.getAllByText("Staging EU")).toHaveLength(1);
    expect(screen.getAllByText("Europe")).toHaveLength(1);
  });

  test.each(prefixFallbacks)("keeps added context after prefix-sharing fallback %s", (fallback) => {
    const content = `${fallback}\n\nStaging is currently broken.`;
    const questions = [
      { id: "item-1:0", title: "Which target?", options: ["Staging", "Staging EU"] },
      { id: "item-1:1", title: "Which target? Any constraints?", options: ["Europe"] },
    ];
    expect(asyncQuestionContentRepeatsQuestions(content, questions)).toBe(false);
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{ ...part, content, asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByText("Staging is currently broken.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Staging EU" })).toBeTruthy();
  });

  test("suppresses accompanying text that only combines question titles", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard part={{ ...part, content: "Which target? Any constraints?" }} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.queryByText("Which target? Any constraints?") === null).toBe(true);
  });

  test("renders a restated question that adds context after its options", () => {
    const content = "Which target?\n- Staging\n- Production\n\nStaging is currently broken.";
    expect(asyncQuestionContentRepeatsQuestions(content, part.asyncQuestion.questions)).toBe(false);
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard part={{ ...part, content }} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByText("Staging is currently broken.")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Which target?" })).toBeTruthy();
  });

  test("does not treat a partial option match as a restatement", () => {
    expect(
      asyncQuestionContentRepeatsQuestions(
        "Which target?\n- Staging2",
        part.asyncQuestion.questions,
      ),
    ).toBe(false);
  });

  test("renders accompanying text that starts with a question title and adds context", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{ ...part, content: "Which target? I need this before deployment." }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByText("Which target? I need this before deployment.")).toBeTruthy();
  });

  test("renders the agent's accompanying text with activity-neutral copy", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard part={{ ...part, content: "I need this before deployment." }} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByText("I need this before deployment.")).toBeTruthy();
    expect(screen.getByText("Codex has a question")).toBeTruthy();
    expect(screen.queryByText(/continuing to work/i) === null).toBe(true);
  });

  test("preselects the first option without submitting it", () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByRole("button", { name: "Staging" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(respond).not.toHaveBeenCalled();
  });

  test("queues one labelled ordinary user response", async () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText("Custom answer for Any constraints?"), {
      target: { value: "No downtime" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Staging\n- Any constraints?: No downtime",
      [0, null],
    );
  });

  test("⌘↵ or Ctrl+Enter in the text field sends the answer", async () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    const field = screen.getByLabelText("Custom answer for Any constraints?");
    fireEvent.change(field, { target: { value: "No downtime" } });
    // Plain and Shift+Enter keep inserting new lines.
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(respond).not.toHaveBeenCalled();

    fireEvent.keyDown(field, { key: "Enter", metaKey: true });

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Staging\n- Any constraints?: No downtime",
      [0, null],
    );
  });

  test("Ctrl+Enter on a picked option sends the answer once", async () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            asyncQuestion: { ...part.asyncQuestion, questions: [part.asyncQuestion.questions[0]!] },
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    const production = screen.getByRole("button", { name: "Production" });
    fireEvent.click(production);
    fireEvent.keyDown(production, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(production, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Production",
      [1],
    );
  });

  test("⌘↵ does nothing while an answer is still missing", () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    fireEvent.keyDown(screen.getByLabelText("Custom answer for Any constraints?"), {
      key: "Enter",
      metaKey: true,
    });
    expect(respond).not.toHaveBeenCalled();
  });

  test("keeps a submitted choice through draft cleanup and a fresh mount", async () => {
    const respond = mock(async () => {});
    const card = (
      state?: "queued" | "dispatching" | "sent" | "failed",
      selections: Array<number | null> = [1, null],
    ) => (
      <AsyncQuestionResponseContext.Provider
        value={{
          draftScope: "env-env-1:tab-question",
          respond,
          responses: state
            ? [
                {
                  itemId: "item-1",
                  requestId: "async-question:item-1",
                  state,
                  selections,
                },
              ]
            : [],
        }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>
    );
    const expectProduction = () => {
      expect(screen.getByRole("button", { name: "Production" }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(screen.getByRole("button", { name: "Staging" }).getAttribute("aria-pressed")).toBe(
        "false",
      );
    };
    const view = renderInAppCommandScope(card());
    fireEvent.click(screen.getByRole("button", { name: "Production" }));
    fireEvent.change(screen.getByLabelText("Custom answer for Any constraints?"), {
      target: { value: "After 5pm" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(appCommandStore(promptDraftStore).getState().drafts.size).toBe(0));
    expectProduction();
    for (const state of ["queued", "dispatching", "failed", "sent"] as const) {
      view.rerender(card(state));
      expectProduction();
      expect(
        (screen.getByRole("group", { name: "Which target?" }) as HTMLFieldSetElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByLabelText("Custom answer for Any constraints?") as HTMLTextAreaElement).value,
      ).toBe("After 5pm");
    }
    // A replacement typed in the queue no longer represents the original picks.
    view.rerender(card("queued", []));
    expect(screen.getByRole("button", { name: "Production" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    view.rerender(card());
    expect(screen.getByRole("button", { name: "Staging" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (screen.getByRole("group", { name: "Which target?" }) as HTMLFieldSetElement).disabled,
    ).toBe(false);
    view.unmount();
    renderInAppCommandScope(card("sent"));
    expectProduction();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  test("rehydrates a sent response as a read-only card", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{
          responses: [
            {
              itemId: "item-1",
              requestId: "async-question:item-1",
              state: "sent",
            },
          ],
        }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByText("Your answer was sent to Codex.")).toBeTruthy();
    // Older delivery records carry no choice. Never imply the default was sent.
    expect(screen.getByRole("button", { name: "Staging" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.queryByRole("button", { name: "Send answer" }) === null).toBe(true);
  });

  test("keeps unfinished answers across an unmount", () => {
    const renderCard = () =>
      renderInAppCommandScope(
        <AsyncQuestionResponseContext.Provider
          value={{ responses: [], draftScope: "env-env-1:tab-question" }}
        >
          <NativeAsyncQuestionCard part={part} />
        </AsyncQuestionResponseContext.Provider>,
      );
    const first = renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Production" }));
    fireEvent.change(screen.getByLabelText("Custom answer for Any constraints?"), {
      target: { value: "After 5pm" },
    });
    first.unmount();

    renderCard();
    expect(screen.getByRole("button", { name: "Production" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (screen.getByLabelText("Custom answer for Any constraints?") as HTMLTextAreaElement).value,
    ).toBe("After 5pm");
  });

  test("shows a submission error and allows retry", async () => {
    const respond = mock(async () => {
      throw new Error("Bridge unavailable");
    });
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText("Custom answer for Any constraints?"), {
      target: { value: "No downtime" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Bridge unavailable");
    expect(
      (screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("renders a failed durable response with recovery guidance", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{
          responses: [{ itemId: "item-1", requestId: "async-question:item-1", state: "failed" }],
        }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect(screen.getByRole("status").textContent).toContain("could not be sent");
  });
});

describe("serializeAsyncQuestionAnswers", () => {
  test("keeps titles attached to answers", () => {
    expect(
      serializeAsyncQuestionAnswers(part.asyncQuestion.questions, {
        "item-1:0": { optionIndex: 1, freeText: "" },
        "item-1:1": { optionIndex: null, freeText: "After 5pm" },
      }),
    ).toContain("- Any constraints?: After 5pm");
  });
});
