import { InlineQuestionLocation } from "@/components/native-agent/NativeInteractionAnchor";
import { interactionFocusStore } from "@/lib/native-interaction-navigation";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { NativeAsyncQuestionPart } from "@/lib/chat/native-message-types";
import { AsyncQuestionResponseContext } from "./NativeMessage.shared";
import {
  asyncQuestionContentRepeatsQuestions,
  asyncQuestionCustomAnswerLabel,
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
  test("the sidebar target focuses the inline card when its tab becomes active", async () => {
    const focus = appCommandStore(interactionFocusStore);
    const target = {
      environmentId: "env",
      tabId: "tab",
      interactionId: "async-question:item-1",
      expiresAt: Date.now() + 30000,
    };
    focus.setState({ target });
    const card = (active: boolean) => (
      <InlineQuestionLocation.Provider value={{ environmentId: "env", tabId: "tab", active }}>
        <NativeAsyncQuestionCard part={part} />
      </InlineQuestionLocation.Provider>
    );
    const view = renderInAppCommandScope(card(false));
    const anchor = view.container.querySelector<HTMLElement>("[data-interaction-id]")!;
    expect(anchor.dataset.interactionId).toBe(target.interactionId);
    const scroll = mock(() => {});
    anchor.scrollIntoView = scroll;
    expect(focus.getState().target).toBe(target);
    view.rerender(card(true));
    await waitFor(() => expect(document.activeElement).toBe(anchor));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(focus.getState().target).toBeNull();
  });

  test.each(["pending", "sent", "dismissed"] as const)(
    "renders a %s question's command once with its original whitespace",
    async (state) => {
      const command = 'for host in one two; do\n  echo "$host"\ndone';
      const title = ["Run this in `Terminal 1`?", "", "```sh", command, "```"].join("\n");
      const questions = [{ id: "item-1:0", title, options: [] }];
      const { container } = await act(async () =>
        renderInAppCommandScope(
          <AsyncQuestionResponseContext.Provider
            value={{
              responses:
                state === "pending" ? [] : [{ itemId: "item-1", requestId: "request", state }],
            }}
          >
            <NativeAsyncQuestionCard
              part={{
                ...part,
                content: title,
                asyncQuestion: { ...part.asyncQuestion, questions },
              }}
            />
          </AsyncQuestionResponseContext.Provider>,
        ),
      );
      if (state === "dismissed") fireEvent.click(screen.getByText("Codex question dismissed"));
      expect(container.querySelectorAll("pre code")).toHaveLength(1);
      expect(container.querySelector("pre code")?.textContent).toBe(command);
      expect(screen.getByText("Terminal 1").tagName).toBe("CODE");
      expect(container.textContent).not.toContain("```");
      expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    },
  );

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
    expect(screen.queryByLabelText("Custom answer for Which target?") === null).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Write my own answer" }));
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
    expect(screen.getByRole("radio", { name: "Staging EU" })).toBeTruthy();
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
    expect(screen.getByText("Questions from Codex")).toBeTruthy();
    expect(screen.queryByText(/continuing to work/i) === null).toBe(true);
  });

  test("preselects the first option without submitting it", () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );

    expect((screen.getByRole("radio", { name: "Staging" }) as HTMLInputElement).checked).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  test("large batches show editable summaries and distinguish confirmed defaults", () => {
    const questions = Array.from({ length: 4 }, (_, index) => ({
      id: String(index),
      title: `Question ${index}`,
      options: ["First", "Second"],
    }));
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{ responses: [], respond: mock(async () => {}) }}
      >
        <NativeAsyncQuestionCard
          part={{ ...part, content: "", asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByText("4 defaults unreviewed")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "First" }));
    expect(screen.getByText("3 defaults unreviewed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Question 1" }));
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    fireEvent.click(screen.getAllByRole("radio", { name: "Second" })[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Collapse Question 1" }));
    expect(screen.getByRole("group", { name: "Question 1" }).textContent).toContain("Second");
    expect(screen.getByText("2 defaults unreviewed")).toBeTruthy();
  });

  test("confirming the checked default by clicking it marks it reviewed", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{ responses: [], respond: mock(async () => {}) }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    const staging = screen.getByRole("radio", { name: "Staging" }) as HTMLInputElement;
    const group = screen.getByRole("group", { name: "Which target?" });
    expect(staging.getAttribute("aria-describedby")).toBeTruthy();
    expect(within(group).getByText("Default")).toBeTruthy();
    expect(screen.getByText("1 default unreviewed")).toBeTruthy();

    // A checked radio fires click but no change.
    fireEvent.click(staging);

    expect(staging.checked).toBe(true);
    expect(staging.getAttribute("aria-describedby")).toBeNull();
    expect(within(group).queryByText("Default") === null).toBe(true);
    expect(screen.queryByText(/defaults? unreviewed/) === null).toBe(true);
  });

  test("Space on the checked default confirms it", () => {
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{ responses: [], respond: mock(async () => {}) }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    const staging = screen.getByRole("radio", { name: "Staging" }) as HTMLInputElement;
    // Chromium dispatches no click for Space on a checked radio, only the keys.
    fireEvent.keyDown(staging, { key: " " });
    fireEvent.keyUp(staging, { key: " " });

    expect(staging.checked).toBe(true);
    expect(staging.getAttribute("aria-describedby")).toBeNull();
    expect(screen.queryByText(/defaults? unreviewed/) === null).toBe(true);
  });

  test("keeps a provider option named like the custom-answer control distinct", async () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            content: "",
            asyncQuestion: {
              ...part.asyncQuestion,
              questions: [
                { id: "item-1:0", title: "How?", options: ["Use defaults", "Write my own answer"] },
              ],
            },
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(screen.getAllByRole("radio", { name: "Write my own answer" })).toHaveLength(1);
    expect(screen.queryByLabelText("Custom answer for How?") === null).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "Write a different answer" }));
    fireEvent.change(screen.getByLabelText("Custom answer for How?"), {
      target: { value: "Pair with me" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    });
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- How?: Pair with me",
      [null],
      expect.any(String),
    );
  });

  test("custom-answer label avoids every option it would duplicate", () => {
    expect(asyncQuestionCustomAnswerLabel(["Yes", "No"])).toBe("Write my own answer");
    expect(asyncQuestionCustomAnswerLabel(["  write MY own\nanswer "])).toBe(
      "Write a different answer",
    );
    expect(
      asyncQuestionCustomAnswerLabel([
        "Write my own answer",
        "Write a different answer",
        "Write my own answer (2)",
      ]),
    ).toBe("Write my own answer (3)");
  });

  test("a collapsed required free-text answer blocks sending until it is edited", async () => {
    const respond = mock(async () => {});
    const questions = [
      { id: "0", title: "Target", options: ["Staging", "Production"] },
      { id: "1", title: "Strategy", options: ["Rolling", "Blue/green"] },
      { id: "2", title: "Notes", options: [] },
      { id: "3", title: "Window", options: ["Now", "Tonight"] },
    ];
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard
          part={{ ...part, content: "", asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    const send = () => screen.getByRole("button", { name: "Send answers" }) as HTMLButtonElement;
    const notes = screen.getByRole("group", { name: "Notes" });
    expect(notes.textContent).toContain("Answer needed");
    expect(within(notes).queryByText("Default") === null).toBe(true);
    expect(screen.getByText("3 defaults unreviewed")).toBeTruthy();
    expect(send().disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Edit Notes" }));
    fireEvent.change(screen.getByLabelText("Custom answer for Notes"), {
      target: { value: "Ship Friday" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Collapse Notes" }));
    expect(screen.queryByLabelText("Custom answer for Notes") === null).toBe(true);
    expect(notes.textContent).toContain("Ship Friday");

    // A custom answer to a collapsed option question summarizes its own text.
    const strategy = screen.getByRole("group", { name: "Strategy" });
    fireEvent.click(screen.getByRole("button", { name: "Edit Strategy" }));
    fireEvent.click(within(strategy).getByRole("radio", { name: "Write my own answer" }));
    fireEvent.click(screen.getByRole("button", { name: "Collapse Strategy" }));
    expect(strategy.textContent).toContain("Answer needed");
    expect(send().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Edit Strategy" }));
    fireEvent.change(screen.getByLabelText("Custom answer for Strategy"), {
      target: { value: "Canary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Collapse Strategy" }));
    expect(strategy.textContent).toContain("Canary");
    expect(strategy.textContent).not.toContain("Default");
    expect(send().disabled).toBe(false);

    await act(async () => {
      fireEvent.click(send());
    });
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Target: Staging\n- Strategy: Canary\n- Notes: Ship Friday\n- Window: Now",
      [0, null, null, 0],
      expect.any(String),
    );
  });

  test("an answered large batch summarizes custom answers and expands read-only", () => {
    const questions = [
      { id: "0", title: "Target", options: ["Staging", "Production"] },
      { id: "1", title: "Strategy", options: ["Rolling", "Blue/green"] },
      { id: "2", title: "Notes", options: [] },
      { id: "3", title: "Window", options: ["Now", "Tonight"] },
    ];
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider
        value={{
          responses: [
            {
              itemId: "item-1",
              requestId: "async-question:item-1",
              state: "sent",
              selections: [1, null, null, 1],
            },
          ],
        }}
      >
        <NativeAsyncQuestionCard
          part={{ ...part, content: "", asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    const strategy = screen.getByRole("group", { name: "Strategy" });
    const notes = screen.getByRole("group", { name: "Notes" });
    expect(strategy.textContent).toContain("Custom answer");
    expect(notes.textContent).toContain("Custom answer");
    expect(screen.getByRole("group", { name: "Window" }).textContent).toContain("Tonight");
    // A sent answer is no longer a default awaiting review.
    expect(screen.queryByText("Default") === null).toBe(true);
    expect(screen.queryByRole("button", { name: /^Edit / }) === null).toBe(true);

    const expand = screen.getByRole("button", { name: "Expand Strategy" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    const collapse = screen.getByRole("button", { name: "Collapse Strategy" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(
      (within(strategy).getByRole("radio", { name: "Write my own answer" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    // Another window's typed text never appears here.
    expect(
      (within(strategy).getByLabelText("Custom answer for Strategy") as HTMLTextAreaElement).value,
    ).toBe("");
  });

  test("an unknown answer state summarizes collapsed questions as unavailable", () => {
    const questions = Array.from({ length: 4 }, (_, index) => ({
      id: String(index),
      title: `Question ${index}`,
      options: index === 2 ? [] : ["First", "Second"],
    }));
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], current: false }}>
        <NativeAsyncQuestionCard
          part={{ ...part, content: "", asyncQuestion: { ...part.asyncQuestion, questions } }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    for (const index of [1, 2, 3]) {
      const group = screen.getByRole("group", { name: `Question ${index}` });
      expect(group.textContent).toContain("Answer unavailable");
      expect(screen.getByRole("button", { name: `Expand Question ${index}` })).toBeTruthy();
    }
    expect(screen.queryByText("Default") === null).toBe(true);
    expect(screen.queryByText(/unreviewed/) === null).toBe(true);
  });

  test("retains a custom draft but sends only the active option", async () => {
    const respond = mock(async () => {});
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>,
    );
    const custom = screen.getByRole("radio", { name: "Write my own answer" });
    fireEvent.click(custom);
    const field = () =>
      screen.getByLabelText("Custom answer for Which target?") as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.click(custom);
    expect(field().value).toBe("Draft");
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.change(constraintsField(), { target: { value: "None" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    });
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Production\n- Any constraints?: None",
      [1, null],
      expect.any(String),
    );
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
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Staging\n- Any constraints?: No downtime",
      [0, null],
      expect.any(String),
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
      expect.any(String),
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
    const production = screen.getByRole("radio", { name: "Production" });
    fireEvent.click(production);
    fireEvent.keyDown(production, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(production, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond).toHaveBeenCalledWith(
      "item-1",
      "Answers to your questions:\n\n- Which target?: Production",
      [1],
      expect.any(String),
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

  type DeliveryState = "dismissed" | "queued" | "dispatching" | "sent" | "failed";
  type Respond = (
    itemId: string,
    response: string,
    selections: Array<number | null>,
    attempt: string,
  ) => Promise<void>;
  /** A respond callback whose promises the test settles one by one. */
  function deferredRespond() {
    const pending: Array<{ attempt: string; resolve: () => void; reject: (e: Error) => void }> = [];
    const respond = mock<Respond>(
      (_itemId, _response, _selections, attempt) =>
        new Promise<void>((resolve, reject) => pending.push({ attempt, resolve, reject })),
    );
    return { respond, pending };
  }
  function questionCard(options: {
    dismiss?: (itemId: string) => Promise<void>;
    respond?: Respond;
    current?: boolean;
    state?: DeliveryState;
    selections?: Array<number | null>;
    attempt?: string;
  }) {
    return (
      <AsyncQuestionResponseContext.Provider
        value={{
          draftScope: "env-env-1:tab-question",
          dismiss: options.dismiss,
          respond: options.respond,
          ...(options.current === undefined ? {} : { current: options.current }),
          responses: options.state
            ? [
                {
                  itemId: "item-1",
                  requestId: "async-question:item-1",
                  state: options.state,
                  ...(options.selections ? { selections: options.selections } : {}),
                  ...(options.attempt ? { attempt: options.attempt } : {}),
                },
              ]
            : [],
        }}
      >
        <NativeAsyncQuestionCard part={part} />
      </AsyncQuestionResponseContext.Provider>
    );
  }
  const checked = (name: string) =>
    (screen.getByRole("radio", { name }) as HTMLInputElement).checked;
  const targetDisabled = () =>
    (screen.getByRole("group", { name: "Which target?" }) as HTMLFieldSetElement).disabled;
  const constraintsField = () =>
    screen.getByLabelText("Custom answer for Any constraints?") as HTMLTextAreaElement;
  const drafts = () => appCommandStore(promptDraftStore).getState().drafts;

  test("dismissal waits for current state, preserves drafts on failure and never sends answers", async () => {
    const respond = mock<Respond>(async () => {});
    const dismiss = mock(async (_id: string) => {});
    dismiss.mockRejectedValueOnce(new Error("Could not dismiss"));
    const view = renderInAppCommandScope(questionCard({ dismiss, respond, current: false }));
    const button = () => screen.getByRole("button", { name: "Dismiss" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    view.rerender(questionCard({ dismiss, respond }));
    fireEvent.change(constraintsField(), { target: { value: "my draft" } });
    fireEvent.click(button());
    expect(targetDisabled()).toBe(true);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not dismiss");
    expect(constraintsField().value).toBe("my draft");
    fireEvent.click(button());
    expect(dismiss).toHaveBeenCalledWith("item-1");
    view.rerender(questionCard({ dismiss, respond, state: "dismissed" }));
    await waitFor(() => expect(drafts().size).toBe(0));
    expect(screen.getByText("Codex questions dismissed")).toBeTruthy();
    // The offered choices stay readable, but not as controls.
    expect(screen.getByText("Staging")).toBeTruthy();
    expect(screen.getByText("Production")).toBeTruthy();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Send answers" }) === null).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  test("keeps a submitted choice through draft cleanup and a fresh mount", async () => {
    const { respond, pending } = deferredRespond();
    const card = (
      state?: DeliveryState,
      selections: Array<number | null> = [1, null],
      attempt?: string,
    ) => questionCard({ respond, state, selections, attempt });
    const expectProduction = () => {
      expect(checked("Production")).toBe(true);
      expect(checked("Staging")).toBe(false);
    };
    const view = renderInAppCommandScope(card());
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.change(constraintsField(), { target: { value: "After 5pm" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    const attempt = pending[0]!.attempt;
    // The hook's enqueue resolves only after the read that follows it, so the
    // queued snapshot is on screen first. Seeing it clears the draft.
    view.rerender(card("queued", [1, null], attempt));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(drafts().size).toBe(0));
    expectProduction();
    for (const state of ["queued", "dispatching", "failed", "sent"] as const) {
      view.rerender(card(state, [1, null], attempt));
      expectProduction();
      expect(targetDisabled()).toBe(true);
      // This window's own accepted text.
      expect(constraintsField().value).toBe("After 5pm");
    }
    // A replacement typed in the queue no longer represents the original picks.
    view.rerender(card("queued", []));
    expect(checked("Production")).toBe(false);
    expect(constraintsField().value).toBe("");
    view.rerender(card());
    expect(checked("Staging")).toBe(true);
    expect(targetDisabled()).toBe(false);
    view.unmount();
    renderInAppCommandScope(card("sent", [1, null], attempt));
    expectProduction();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  test("an answered question stays answered while no current state read backs it", () => {
    const respond = mock<Respond>(async () => {});
    // A transcript that arrives before the first state read: nothing is known.
    const view = renderInAppCommandScope(questionCard({ respond, current: false }));
    expect(checked("Staging")).toBe(false);
    expect(checked("Production")).toBe(false);
    expect(targetDisabled()).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Send answers" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.keyDown(constraintsField(), { key: "Enter", metaKey: true });

    view.rerender(questionCard({ respond, state: "sent", selections: [1, null] }));
    expect(checked("Production")).toBe(true);
    // The next state read fails and a transcript delta carries no responses.
    view.rerender(questionCard({ respond, current: false }));
    expect(checked("Production")).toBe(true);
    expect(checked("Staging")).toBe(false);
    expect(targetDisabled()).toBe(true);
    expect(screen.queryByRole("button", { name: "Send answers" }) === null).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Your answer was sent to Codex.");

    // Only a current read without the response reopens the form.
    view.rerender(questionCard({ respond }));
    expect(targetDisabled()).toBe(false);
    expect(checked("Staging")).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  test("reopens when the answer is removed before this window ever saw it", async () => {
    const { respond, pending } = deferredRespond();
    const view = renderInAppCommandScope(questionCard({ respond }));
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.change(constraintsField(), { target: { value: "After 5pm" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    // Current snapshots without the answer, before the enqueue settles: the
    // enqueue may not have landed yet, so the card keeps waiting.
    view.rerender(questionCard({ respond }));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    expect(targetDisabled()).toBe(true);

    // The enqueue and its follow-up read settled; another window had already
    // removed the answer, so that read has none.
    await act(async () => pending[0]!.resolve());
    expect(
      (screen.getByRole("button", { name: "Send answers" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(targetDisabled()).toBe(false);
    // Nothing was delivered, so the user's own answer is still there to resend.
    expect(checked("Production")).toBe(true);
    expect(constraintsField().value).toBe("After 5pm");
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    expect(respond).toHaveBeenCalledTimes(2);
    expect(pending[1]!.attempt).not.toBe(pending[0]!.attempt);
  });

  test("a late completion of a removed answer keeps the replacement draft", async () => {
    const { respond, pending } = deferredRespond();
    const view = renderInAppCommandScope(questionCard({ respond }));
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.change(constraintsField(), { target: { value: "After 5pm" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    const first = pending[0]!;
    view.rerender(questionCard({ respond, state: "queued", selections: [1, null] }));
    // Removed from the queue while the first enqueue is still pending.
    view.rerender(questionCard({ respond }));
    expect(targetDisabled()).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "Staging" }));
    fireEvent.change(constraintsField(), { target: { value: "Weekends only" } });

    await act(async () => first.resolve());
    expect(checked("Staging")).toBe(true);
    expect(constraintsField().value).toBe("Weekends only");
    expect(drafts().size).toBe(1);
    expect(
      (screen.getByRole("button", { name: "Send answers" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    // A late failure of the old attempt must not show its error either.
    view.rerender(questionCard({ respond }));
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    view.rerender(questionCard({ respond, state: "queued", selections: [0, null] }));
    view.rerender(questionCard({ respond }));
    await act(async () => pending[1]!.reject(new Error("Stale failure")));
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(targetDisabled()).toBe(false);
  });

  test("never shows this window's typed text as another window's accepted answer", async () => {
    const { respond, pending } = deferredRespond();
    const view = renderInAppCommandScope(questionCard({ respond }));
    fireEvent.change(constraintsField(), { target: { value: "Mine, never sent" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));
    // The enqueue deduplicated on the shared request id: the other window's
    // answer (Production, custom text) is the accepted one.
    for (const state of ["queued", "sent"] as const) {
      view.rerender(
        questionCard({ respond, state, selections: [1, null], attempt: "other-window" }),
      );
      expect(checked("Production")).toBe(true);
      expect(checked("Staging")).toBe(false);
      expect(constraintsField().value).toBe("");
      expect(constraintsField().placeholder).toBe("Custom answer");
      expect(screen.getByRole("status").textContent).toMatch(/^The answer from another window /);
    }
    await act(async () => pending[0]!.resolve());
    expect(constraintsField().value).toBe("");
    // A response that cannot name its submission is not this window's either.
    view.rerender(questionCard({ respond, state: "sent", selections: [null, null] }));
    expect(constraintsField().value).toBe("");
    expect(constraintsField().placeholder).toBe("Custom answer");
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
    expect((screen.getByRole("radio", { name: "Staging" }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect(screen.queryByRole("button", { name: "Send answers" }) === null).toBe(true);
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
    fireEvent.click(screen.getByRole("radio", { name: "Production" }));
    fireEvent.change(screen.getByLabelText("Custom answer for Any constraints?"), {
      target: { value: "After 5pm" },
    });
    first.unmount();

    renderCard();
    expect((screen.getByRole("radio", { name: "Production" }) as HTMLInputElement).checked).toBe(
      true,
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
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Bridge unavailable");
    expect(
      (screen.getByRole("button", { name: "Send answers" }) as HTMLButtonElement).disabled,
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

  test("a submit shortcut inside the code viewer neither answers nor sends", async () => {
    const respond = mock(async () => {});
    const title = "Run this?\n```sh\ngit status\n```";
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [], respond }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            content: "",
            asyncQuestion: {
              ...part.asyncQuestion,
              questions: [{ id: "item-1:0", title, options: ["Yes", "No"] }],
            },
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open in viewer" }));
    });
    const viewer = within(screen.getByRole("dialog"));
    for (const shortcut of [{ ctrlKey: true }, { metaKey: true }]) {
      fireEvent.keyDown(viewer.getByRole("button", { name: "Copy code" }), {
        key: "Enter",
        ...shortcut,
      });
    }
    await act(async () => {});
    expect(respond).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    fireEvent.keyDown(screen.getByRole("radio", { name: "Yes" }), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
  });

  test("names a code-bearing question by its words, not its fence or toolbar", () => {
    const title = "Run in `Terminal 1`?\n```sh\nrm -rf build\n```";
    renderInAppCommandScope(
      <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
        <NativeAsyncQuestionCard
          part={{
            ...part,
            content: "",
            asyncQuestion: {
              ...part.asyncQuestion,
              questions: [
                { id: "item-1:0", title, options: [] },
                { id: "item-1:1", title: "```sh\npwd\n```", options: [] },
              ],
            },
          }}
        />
      </AsyncQuestionResponseContext.Provider>,
    );
    const group = screen.getByRole("group", { name: "Run in Terminal 1?" });
    expect(within(group).getByRole("textbox", { name: "Custom answer for Run in Terminal 1?" }));
    expect(screen.getByRole("button", { name: "Collapse Run in Terminal 1?" })).toBeTruthy();
    // A title that is only code falls back to its position.
    expect(screen.getByRole("group", { name: "Question 2" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Custom answer for Question 2" })).toBeTruthy();
    for (const element of document.querySelectorAll("[aria-label]")) {
      const name = element.getAttribute("aria-label")!;
      expect(name).not.toContain("`");
      expect(name).not.toContain("rm -rf");
    }
  });

  test("a code-bearing title adds no find root, so options in the row stay searchable", async () => {
    const { container } = await act(async () =>
      renderInAppCommandScope(
        <AsyncQuestionResponseContext.Provider value={{ responses: [] }}>
          <NativeAsyncQuestionCard
            part={{
              ...part,
              content: "Deploy `api`?\n- Staging\n- Production\n\nAny constraints?",
              asyncQuestion: {
                ...part.asyncQuestion,
                questions: [
                  { id: "item-1:0", title: "Deploy `api`?", options: ["Staging", "Production"] },
                  { id: "item-1:1", title: "Any constraints?", options: [] },
                ],
              },
            }}
          />
        </AsyncQuestionResponseContext.Provider>,
      ),
    );
    expect(screen.getByText("api").tagName).toBe("CODE");
    expect(screen.getAllByText("Staging")).toHaveLength(1);
    expect(container.querySelector("[data-agent-chat-search-content]") === null).toBe(true);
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
