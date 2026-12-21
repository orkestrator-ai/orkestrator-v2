import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  isAgentInteractionResolution,
  type AgentInteractionApplyOutcome,
  type AgentInteractionQuestion,
  type AgentInteractionRequest,
  type AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import { NativeAgentQuestionCard } from "./NativeAgentQuestionCard";
import { nativeAgentInteractionDraftKey, promptDraftStore } from "@/stores/promptDraftStore";
import { appCommandStore } from "@/test/app-command-store";

afterEach(() => {
  cleanup();
  appCommandStore(promptDraftStore).getState().reset();
});

function question(
  overrides: Partial<AgentInteractionQuestion> & { id: string },
): AgentInteractionQuestion {
  return {
    prompt: "Which approach?",
    required: true,
    multiple: false,
    secret: false,
    allowFreeText: true,
    options: [],
    ...overrides,
  };
}

function request(questions: AgentInteractionQuestion[]): AgentInteractionRequest {
  return {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    id: "interaction-1",
    provider: "claude",
    kind: "question",
    origin: "interactive-native",
    sessionId: "session-1",
    state: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    presentation: { title: "Claude needs input", questions },
  };
}

function applied(): AgentInteractionApplyOutcome {
  return {
    result: "applied",
    interactionId: "interaction-1",
    sessionId: "session-1",
    revision: 2,
  };
}

const TWO_OPTIONS = [
  { id: "o0", label: "TypeScript", providerValue: "TypeScript" },
  { id: "o1", label: "Rust", providerValue: "Rust" },
];

describe("NativeAgentQuestionCard", () => {
  test("shows an option's preview verbatim as monospace text", () => {
    const preview = "<b>not html</b>\n  ├─ src/\n  └─ **not markdown**";
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({
            id: "q0",
            options: [{ ...TWO_OPTIONS[0]!, preview }, TWO_OPTIONS[1]!],
          }),
        ])}
        onResolve={async () => applied()}
      />,
    );

    const previews = screen.getAllByTestId("question-option-preview");
    expect(previews).toHaveLength(1);
    expect(previews[0]!.textContent).toBe(preview);
    expect(previews[0]!.querySelector("b") === null).toBe(true);
  });

  test("hides the free-text field until the user picks Something else", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
        onResolve={async () => applied()}
      />,
    );

    expect(screen.queryByLabelText("Which approach? response") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Something else" }));

    expect(screen.getByLabelText("Which approach? response")).toBeTruthy();
  });

  test("shows the free-text field immediately when there are no options", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0" })])}
        onResolve={async () => applied()}
      />,
    );

    expect(screen.getByLabelText("Which approach? response")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Something else" }) === null).toBe(true);
  });

  test("keeps a single-choice option and a custom answer mutually exclusive", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
        onResolve={onResolve}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    fireEvent.click(screen.getByRole("button", { name: "Something else" }));
    fireEvent.change(screen.getByLabelText("Which approach? response"), {
      target: { value: "Zig" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].answer?.answers).toEqual([
      { questionId: "q0", freeText: "Zig" },
    ]);
  });

  test("closing Something else discards the text it was holding", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
        onResolve={async () => applied()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Something else" }));
    fireEvent.change(screen.getByLabelText("Which approach? response"), {
      target: { value: "Zig" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Something else" }));
    fireEvent.click(screen.getByRole("button", { name: "Something else" }));

    expect((screen.getByLabelText("Which approach? response") as HTMLTextAreaElement).value).toBe(
      "",
    );
  });

  test("keeps a custom answer alongside options in a multi-select question", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", multiple: true, options: TWO_OPTIONS })])}
        onResolve={onResolve}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    fireEvent.click(screen.getByRole("button", { name: "Rust" }));
    fireEvent.click(screen.getByRole("button", { name: "Something else" }));
    fireEvent.change(screen.getByLabelText("Which approach? response"), {
      target: { value: "Zig" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].answer?.answers).toEqual([
      { questionId: "q0", optionIds: ["o0", "o1"], freeText: "Zig" },
    ]);
  });

  test("shows one question at a time and navigates with the tab strip", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({
            id: "q0",
            prompt: "Which language?",
            description: "Language",
            options: TWO_OPTIONS,
          }),
          question({
            id: "q1",
            prompt: "Which runtime?",
            description: "Runtime",
            options: [{ id: "o0", label: "Bun", providerValue: "Bun" }],
          }),
        ])}
        onResolve={onResolve}
      />,
    );

    expect(screen.getByText("Which language?")).toBeTruthy();
    expect(screen.queryByText("Which runtime?") === null).toBe(true);
    // The last question owns Submit, so an unseen question cannot be skipped.
    expect(screen.queryByRole("button", { name: "Submit" }) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    fireEvent.click(screen.getByRole("tab", { name: /Runtime/ }));

    expect(screen.getByText("Which runtime?")).toBeTruthy();
    expect(screen.queryByText("Which language?") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Bun" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].answer?.answers).toEqual([
      { questionId: "q0", optionIds: ["o0"] },
      { questionId: "q1", optionIds: ["o0"] },
    ]);
  });

  test("⌘↵ moves to the next question, then submits on the last", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", prompt: "Which language?", options: TWO_OPTIONS }),
          question({ id: "q1", prompt: "Which runtime?" }),
        ])}
        onResolve={onResolve}
      />,
    );

    const typescript = screen.getByRole("button", { name: "TypeScript" });
    typescript.focus();
    fireEvent.click(typescript);
    fireEvent.keyDown(typescript, { key: "Enter", metaKey: true });
    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByText("Which runtime?")).toBeTruthy();

    const field = screen.getByLabelText("Which runtime? response");
    expect(document.activeElement).toBe(field);
    fireEvent.change(document.activeElement!, { target: { value: "Bun" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onResolve).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].answer?.answers).toEqual([
      { questionId: "q0", optionIds: ["o0"] },
      { questionId: "q1", freeText: "Bun" },
    ]);
  });

  test.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])(
    "IME confirmation does not advance or submit: %j",
    (ime) => {
      const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
      renderInAppCommandScope(
        <NativeAgentQuestionCard
          interaction={request([
            question({ id: "q0", options: TWO_OPTIONS }),
            question({ id: "q1", prompt: "Which runtime?" }),
          ])}
          onResolve={onResolve}
        />,
      );
      const option = screen.getByRole("button", { name: "TypeScript" });
      fireEvent.click(option);
      expect(fireEvent.keyDown(option, { key: "Enter", metaKey: true, ...ime })).toBe(true);
      expect(screen.queryByText("Which runtime?") === null).toBe(true);
      fireEvent.keyDown(option, { key: "Enter", metaKey: true });
      const field = screen.getByLabelText("Which runtime? response");
      fireEvent.change(field, { target: { value: "Bun" } });
      expect(fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, ...ime })).toBe(true);
      expect(onResolve).not.toHaveBeenCalled();
    },
  );

  test("advancement focuses the answer field past a command's toolbar", async () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", options: TWO_OPTIONS }),
          question({ id: "q1", prompt: "What does this print?\n```sh\npwd\n```" }),
        ])}
        onResolve={async () => applied()}
      />,
    );
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "TypeScript" }), {
        key: "Enter",
        ctrlKey: true,
      });
    });
    expect(screen.getByText("pwd").closest("pre")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
  });

  test("advancement focuses the first option past a command's toolbar", async () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", options: TWO_OPTIONS }),
          question({
            id: "q1",
            prompt: "Which prints the path?\n```sh\npwd\n```",
            allowFreeText: false,
            options: [
              { id: "a", label: "This one", providerValue: "This one" },
              { id: "b", label: "Neither", providerValue: "Neither" },
            ],
          }),
        ])}
        onResolve={async () => applied()}
      />,
    );
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "TypeScript" }), {
        key: "Enter",
        ctrlKey: true,
      });
    });
    expect(screen.getByText("pwd").closest("pre")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "This one" }));
  });

  test("a fenced prompt's answer field is named by its words only", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", prompt: "What does `pwd` print?\n```sh\npwd\n```" }),
        ])}
        onResolve={async () => applied()}
      />,
    );
    expect(screen.getByRole("textbox").getAttribute("aria-label")).toBe(
      "What does pwd print? response",
    );
  });

  test("a submit shortcut inside the code viewer does not advance or resolve", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", prompt: "Run this?\n```sh\ngit status\n```", options: TWO_OPTIONS }),
          question({ id: "q1", prompt: "Anything else?" }),
        ])}
        onResolve={onResolve}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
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
    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByText("Run this?")).toBeTruthy();
    expect(screen.queryByText("Anything else?") === null).toBe(true);

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    fireEvent.keyDown(screen.getByRole("button", { name: "TypeScript" }), {
      key: "Enter",
      ctrlKey: true,
    });
    expect(screen.getByText("Anything else?")).toBeTruthy();
  });

  test.each([false, true])("advancement focuses the next option or panel (empty: %s)", (empty) => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", options: TWO_OPTIONS }),
          question({ id: "q1", allowFreeText: false, options: empty ? [] : TWO_OPTIONS }),
        ])}
        onResolve={async () => applied()}
      />,
    );
    const option = screen.getByRole("button", { name: "TypeScript" });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter", ctrlKey: true });
    expect(document.activeElement).toBe(
      empty ? screen.getByRole("tabpanel") : screen.getByRole("button", { name: "TypeScript" }),
    );
  });

  /**
   * Holds back the first write of one draft field that `accept` matches, so
   * a commit can happen after the card asked to move focus but before the
   * change it waits for is shown. That is the order flaky case 10131 hit in
   * the browser: a snapshot refresh's deferred effects ran ahead of the
   * advancement's render. Returns the held value's release.
   */
  function holdFirstDraftWrite(field: string, accept: (value: unknown) => boolean) {
    const store = appCommandStore(promptDraftStore);
    const key = nativeAgentInteractionDraftKey("session-1", "interaction-1");
    const before = store.getState().drafts.get(key)?.[field];
    let held: { value: unknown } | undefined;
    const unsubscribe = store.subscribe((state) => {
      const value = state.drafts.get(key)?.[field];
      if (held || !accept(value)) return;
      held = { value };
      unsubscribe();
      state.setDraftValue(key, field, before);
    });
    return () => {
      expect(held).toBeDefined();
      act(() => store.getState().setDraftValue(key, field, held!.value));
    };
  }

  test("advancement keeps its focus request through a commit that still shows the old question", () => {
    const interaction = request([
      question({ id: "q0", prompt: "Which language?", options: TWO_OPTIONS }),
      question({ id: "q1", prompt: "Which runtime?" }),
    ]);
    const { rerender } = renderInAppCommandScope(
      <NativeAgentQuestionCard interaction={interaction} onResolve={async () => applied()} />,
    );
    const option = screen.getByRole("button", { name: "TypeScript" });
    option.focus();
    fireEvent.click(option);
    const release = holdFirstDraftWrite("questionIndex", (value) => value === 1);
    fireEvent.keyDown(option, { key: "Enter", metaKey: true });
    // A refresh re-renders the card while it still shows the first question.
    rerender(
      <NativeAgentQuestionCard
        interaction={{ ...interaction }}
        onResolve={async () => applied()}
      />,
    );
    expect(screen.queryByText("Which runtime?") === null).toBe(true);
    expect(document.activeElement).toBe(option);

    release();
    expect(document.activeElement).toBe(screen.getByLabelText("Which runtime? response"));
  });

  test("visiting a third question cancels a pending advancement focus request", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", prompt: "Which language?", options: TWO_OPTIONS }),
          question({ id: "q1", prompt: "Which runtime?" }),
          question({ id: "q2", prompt: "Any notes?" }),
        ])}
        onResolve={async () => applied()}
      />,
    );
    const release = holdFirstDraftWrite("questionIndex", (value) => value === 1);
    const option = screen.getByRole("button", { name: "TypeScript" });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter", metaKey: true });
    expect(screen.getByRole("tab", { selected: true, name: "Question 1" })).toBeTruthy();

    const thirdTab = screen.getByRole("tab", { name: "Question 3" });
    thirdTab.focus();
    fireEvent.click(thirdTab);
    expect(screen.getByLabelText("Any notes? response")).toBeTruthy();

    const destinationTab = screen.getByRole("tab", { name: "Question 2" });
    destinationTab.focus();
    release();
    expect(screen.getByLabelText("Which runtime? response")).toBeTruthy();
    expect(document.activeElement).toBe(destinationTab);
  });

  test("Something else keeps its focus request until the field it opens exists", () => {
    const interaction = request([question({ id: "q0", options: TWO_OPTIONS })]);
    const { rerender } = renderInAppCommandScope(
      <NativeAgentQuestionCard interaction={interaction} onResolve={async () => applied()} />,
    );
    const release = holdFirstDraftWrite(
      "customOpen",
      (value) => (value as Record<string, boolean> | undefined)?.q0 === true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Something else" }));
    rerender(
      <NativeAgentQuestionCard
        interaction={{ ...interaction }}
        onResolve={async () => applied()}
      />,
    );
    expect(screen.queryByLabelText("Which approach? response") === null).toBe(true);

    release();
    expect(document.activeElement).toBe(screen.getByLabelText("Which approach? response"));
  });

  test("closing Something else cancels its pending focus request", () => {
    const responseLabel = "Which approach? response";
    let closedDuringCommit = false;
    let responseReceivedFocus = false;
    renderInAppCommandScope(
      <Profiler
        id="question-card"
        onRender={() => {
          // Close after the field mounts and before the card's passive focus effect runs.
          const toggle = screen.queryByRole("button", { name: "Something else", expanded: true });
          if (!toggle) return;
          closedDuringCommit = true;
          fireEvent.click(toggle);
        }}
      >
        <div
          onFocus={(event) => {
            if (event.target.getAttribute("aria-label") === responseLabel) {
              responseReceivedFocus = true;
            }
          }}
        >
          <NativeAgentQuestionCard
            interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
            onResolve={async () => applied()}
          />
        </div>
      </Profiler>,
    );
    const toggle = screen.getByRole("button", { name: "Something else", expanded: false });
    toggle.focus();
    fireEvent.click(toggle);

    expect(closedDuringCommit).toBe(true);
    expect(screen.queryByLabelText(responseLabel) === null).toBe(true);
    expect(responseReceivedFocus).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  test("⌘↵ does not submit while a required question is unanswered", () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0" })])}
        onResolve={onResolve}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText("Which approach? response"), {
      key: "Enter",
      metaKey: true,
    });
    expect(onResolve).not.toHaveBeenCalled();
  });

  test("refuses to submit while a required question is unanswered", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([
          question({ id: "q0", options: TWO_OPTIONS }),
          question({ id: "q1", prompt: "Which runtime?", options: TWO_OPTIONS }),
        ])}
        onResolve={async () => applied()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    const submit = screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    // Answering the visible question is not enough; the first one is still open.
    expect((screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous question" }));
    fireEvent.click(screen.getByRole("button", { name: "Rust" }));
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    expect((screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("keeps a secret answer live-only and discards it across unmount", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    const interaction = request([question({ id: "q0", prompt: "Access token", secret: true })]);
    const view = renderInAppCommandScope(
      <NativeAgentQuestionCard interaction={interaction} onResolve={onResolve} />,
    );

    const input = screen.getByLabelText("Access token response") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.autocomplete).toBe("off");
    expect(screen.getByText(/discarded when you leave this tab/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "discard-me" } });
    expect(appCommandStore(promptDraftStore).getState().drafts.size).toBe(0);

    view.unmount();
    renderInAppCommandScope(
      <NativeAgentQuestionCard interaction={interaction} onResolve={onResolve} />,
    );
    expect((screen.getByLabelText("Access token response") as HTMLInputElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("Access token response"), {
      target: { value: "send-live" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].answer?.answers).toEqual([
      { questionId: "q0", freeText: "send-live" },
    ]);
    expect(appCommandStore(promptDraftStore).getState().drafts.size).toBe(0);
  });

  test("omits an unanswered optional question from the resolution", async () => {
    const interaction = request([
      question({ id: "q0", prompt: "Which language?", options: TWO_OPTIONS }),
      question({ id: "q1", prompt: "Any notes?", required: false }),
    ]);
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard interaction={interaction} onResolve={onResolve} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    const resolution = onResolve.mock.calls[0]?.[0];
    expect(resolution?.answer?.answers).toEqual([{ questionId: "q0", optionIds: ["o0"] }]);
    expect(isAgentInteractionResolution(resolution, interaction)).toBe(true);
  });

  test("keeps the card retryable when the provider is unavailable", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => ({
      result: "provider-unavailable" as const,
      interactionId: "interaction-1",
      sessionId: "session-1",
      revision: 1,
    }));
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
        onResolve={onResolve}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "TypeScript" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("safe to retry");
    // The selection survives, so the same answer can simply be sent again.
    expect(screen.getByRole("button", { name: "TypeScript" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  test("restores the answer and the open question from the draft store", () => {
    const questions = [
      question({ id: "q0", description: "Language", options: TWO_OPTIONS }),
      question({
        id: "q1",
        prompt: "Which runtime?",
        description: "Runtime",
        options: TWO_OPTIONS,
      }),
    ];
    const { unmount } = renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request(questions)}
        onResolve={async () => applied()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Runtime/ }));
    fireEvent.click(screen.getByRole("button", { name: "Rust" }));
    unmount();

    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request(questions)}
        onResolve={async () => applied()}
      />,
    );

    expect(screen.getByText("Which runtime?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rust" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("declines the question through the dismiss action", async () => {
    const onResolve = mock(async (_resolution: AgentInteractionResolution) => applied());
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={request([question({ id: "q0", options: TWO_OPTIONS })])}
        onResolve={onResolve}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));
    expect(onResolve.mock.calls[0]?.[0].action).toBe("deny");
    expect(onResolve.mock.calls[0]?.[0].answer).toBeUndefined();
  });
});

describe("NativeAgentQuestionCard countdown pause", () => {
  const CEILING = 24 * 60 * 60_000;

  function timed(hold: AgentInteractionRequest["hold"], expiresAt = Date.now() + 4 * 60_000) {
    return {
      ...request([question({ id: "q0", options: TWO_OPTIONS })]),
      expiresAt,
      hold,
    };
  }

  function outcome(result: AgentInteractionApplyOutcome["result"]): AgentInteractionApplyOutcome {
    return { ...applied(), result };
  }

  test("a paused question shows Paused when it mounts, as it does after a reload", () => {
    const heldAt = Date.now();
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={timed({ available: true, heldAt }, heldAt + CEILING)}
        onResolve={async () => applied()}
        onHold={async () => applied()}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Resume countdown" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.textContent).toBe("Paused");
  });

  test("clicking the countdown asks the agent to pause, then shows the paused state", async () => {
    let finish!: (value: AgentInteractionApplyOutcome) => void;
    const onHold = mock(
      (_held: boolean) =>
        new Promise<AgentInteractionApplyOutcome>((resolve) => {
          finish = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={timed({ available: true })}
        onResolve={async () => applied()}
        onHold={onHold}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Pause countdown, \d:\d\d left$/ }));
    expect(onHold).toHaveBeenCalledWith(true);
    // Shown as paused while the request is on its way, but not clickable twice.
    const pending = screen.getByRole("button", { name: "Resume countdown" }) as HTMLButtonElement;
    expect(pending.disabled).toBe(true);

    const heldAt = Date.now();
    rerender(
      <NativeAgentQuestionCard
        interaction={timed({ available: true, heldAt }, heldAt + CEILING)}
        onResolve={async () => applied()}
        onHold={onHold}
      />,
    );
    finish(applied());
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Resume countdown" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    fireEvent.click(screen.getByRole("button", { name: "Resume countdown" }));
    expect(onHold).toHaveBeenLastCalledWith(false);
  });

  test("a refused pause says so and leaves the countdown running", async () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={timed({ available: true })}
        onResolve={async () => applied()}
        onHold={async () => outcome("rejected")}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Pause countdown/ }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This countdown can't be paused right now.",
    );
    expect(screen.getByRole("button", { name: /^Pause countdown/ })).toBeTruthy();
  });

  test("a request that went away meanwhile is not reported as an error", async () => {
    const onHold = mock(async () => outcome("stale"));
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={timed({ available: true })}
        onResolve={async () => applied()}
        onHold={onHold}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Pause countdown/ }));
    await waitFor(() => expect(onHold).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
  });

  test("a countdown from an older bridge cannot be clicked, and says why", () => {
    renderInAppCommandScope(
      <NativeAgentQuestionCard
        interaction={timed({ available: false, reason: "bridge-outdated" })}
        onResolve={async () => applied()}
        onHold={async () => applied()}
      />,
    );
    expect(screen.queryByRole("button", { name: /countdown/ }) === null).toBe(true);
    expect(screen.getByText(/Restart this environment to update it\./)).toBeTruthy();
  });
});
