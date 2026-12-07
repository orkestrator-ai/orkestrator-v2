/**
 * ui-performance 1002: actions are acknowledged in the frame of the press.
 *
 * - Stop shows "Stopping…" before the backend answers (FB-3).
 * - The pickers show a choice at once and fall back on failure; Shift+Tab
 *   steps from the pending choice; a send waits for the change (FB-4).
 * - An approval card is released when its resolve returns, without waiting
 *   for the refresh that drops it (FB-10f).
 *
 * Setup is shared with the sibling suites through `AgentNativeTab.test-support`.
 */
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { NativeAgentSessionProjection } from "@orkestrator/protocol/native-agent";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import {
  AgentNativeTab,
  defaultProjection,
  dispatchNativeAgentIntentMock,
  fixtureState,
  identity,
  installAgentNativeTabFixture,
  pendingInteraction,
  resolveNativeAgentInteractionMock,
  sessionProjectionMock,
  stopNativeAgentSessionMock,
  updateNativeAgentControlsMock,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

type Projection = NativeAgentSessionProjection;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The session as the fake backend holds it; tests change it as the backend would. */
function seedSession(overrides: {
  phase?: Projection["turn"]["phase"];
  composer?: Partial<NonNullable<Projection["composer"]>>;
  composerCapabilities?: Partial<Projection["capabilities"]["composer"]>;
}) {
  const backend = {
    phase: overrides.phase ?? ("idle" as Projection["turn"]["phase"]),
    composer: {
      models: [
        { platform: "codex" as const, id: "model-a", label: "Model A" },
        { platform: "codex" as const, id: "model-b", label: "Model B" },
      ],
      selectedModelId: "model-a",
      fastModeEnabled: false,
      fastModeAvailable: false,
      selectedModeId: "build" as const,
      modes: [
        { id: "build" as const, label: "Build" },
        { id: "plan" as const, label: "Plan" },
      ],
      ...overrides.composer,
    } as NonNullable<Projection["composer"]>,
  };
  const projection = async (input: Parameters<typeof defaultProjection>[0]) => {
    const base = await defaultProjection(input);
    return {
      ...base,
      turn: { phase: backend.phase },
      messages: [
        {
          id: "assistant-1",
          role: "assistant" as const,
          content: "Working",
          parts: [],
          createdAt: "2026-12-07T10:00:00.000Z",
        },
      ],
      composer: { ...backend.composer },
      capabilities: {
        ...base.capabilities,
        composer: { ...base.capabilities.composer, ...overrides.composerCapabilities },
      },
    };
  };
  sessionProjectionMock.mockImplementation(projection);
  return { backend, projection };
}

describe("Stop (FB-3)", () => {
  test("shows Stopping… before the backend answers and clears it when the stop is rejected", async () => {
    seedSession({ phase: "running" });
    const answer = deferred<never>();
    stopNativeAgentSessionMock.mockImplementationOnce(() => answer.promise);
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-stop-ack" data={identity("claude")} isActive />,
    );

    const stop = await screen.findByTitle("Stop current query");
    expect(within(stop).queryByText("Stopping…") === null).toBe(true);
    fireEvent.click(stop);

    // Before `stop()` resolves: the button and the working indicator say so.
    expect(within(stop).getByText("Stopping…")).toBeTruthy();
    expect(stop.getAttribute("data-stopping")).toBe("true");
    expect(stopNativeAgentSessionMock).toHaveBeenCalledTimes(1);
    // The turn is still running: Stop is a label, not a status.
    expect(screen.getByTitle("Stop current query")).toBe(stop);

    await act(async () => {
      answer.reject(new Error("bridge refused the stop"));
      await answer.promise.catch(() => undefined);
    });
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("bridge refused the stop"));
    expect(within(stop).queryByText("Stopping…") === null).toBe(true);
    expect(stop.getAttribute("data-stopping")).toBeNull();
  });

  test("keeps Stopping… until the backend reports the turn over", async () => {
    const session = seedSession({ phase: "running" });
    const answer = deferred<Projection>();
    stopNativeAgentSessionMock.mockImplementationOnce(() => answer.promise as never);
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-stop-confirmed" data={identity("claude")} isActive />,
    );

    const stop = await screen.findByTitle("Stop current query");
    fireEvent.click(stop);
    expect(within(stop).getByText("Stopping…")).toBeTruthy();

    // The backend accepts the stop but the turn is still winding down.
    await act(async () => {
      answer.resolve(
        (await session.projection({ agent: "claude", environmentId: "env-1" })) as Projection,
      );
    });
    expect(within(screen.getByTitle("Stop current query")).getByText("Stopping…")).toBeTruthy();

    session.backend.phase = "idle";
    stopNativeAgentSessionMock.mockImplementationOnce(async () =>
      session.projection({ agent: "claude", environmentId: "env-1" }),
    );
    // A second press (Escape works the same) reads the stopped turn back.
    fireEvent.click(screen.getByTitle("Stop current query"));
    await waitFor(() => expect(screen.queryByTitle("Stop current query") === null).toBe(true));
  });
});

describe("pickers (FB-4)", () => {
  test("show the chosen mode at once and return to the backend's value when the change fails", async () => {
    seedSession({});
    const answer = deferred<never>();
    updateNativeAgentControlsMock.mockImplementationOnce(() => answer.promise);
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-picker-ack" data={identity("codex")} isActive />,
    );

    const input = await screen.findByRole("textbox");
    const picker = () => screen.getByTestId("native-mode-picker");
    expect(picker().getAttribute("aria-label")).toContain("Build");

    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    // Shown before `updateControls` resolves.
    expect(picker().getAttribute("aria-label")).toContain("Plan");
    await waitFor(() => expect(updateNativeAgentControlsMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      answer.reject(new Error("mode change refused"));
      await answer.promise.catch(() => undefined);
    });
    await waitFor(() => expect(picker().getAttribute("aria-label")).toContain("Build"));
    expect(mockToastError).toHaveBeenCalledWith("mode change refused");
  });

  test("two quick Shift+Tab presses advance two modes", async () => {
    const session = seedSession({
      composer: {
        modes: [],
        selectedModeId: undefined,
        fastModeEnabled: null,
        executionProfiles: [
          { id: "build", label: "build" },
          { id: "plan", label: "plan" },
          { id: "reviewer", label: "Reviewer" },
        ],
        selectedExecutionProfileId: "build",
      },
      composerCapabilities: { speed: false, mode: false, executionProfile: true },
    });
    const answers: Array<ReturnType<typeof deferred<Projection>>> = [];
    updateNativeAgentControlsMock.mockImplementation(async (input) => {
      const answer = deferred<Projection>();
      answers.push(answer);
      const profile = input.update.executionProfileId as string;
      const settled = await answer.promise;
      session.backend.composer = {
        ...session.backend.composer,
        selectedExecutionProfileId: profile,
      };
      return { ...settled, composer: { ...session.backend.composer } } as never;
    });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-picker-cycle" data={identity("opencode")} isActive />,
    );

    const input = await screen.findByRole("textbox");
    const picker = () => screen.getByTestId("native-execution-profile-picker");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    // Two steps shown before either answer.
    expect(picker().getAttribute("aria-label")).toContain("Reviewer");

    // The changes reach the backend in order, one after the other.
    await waitFor(() => expect(answers.length).toBe(1));
    expect(updateNativeAgentControlsMock.mock.calls[0]?.[0]).toMatchObject({
      update: { executionProfileId: "plan" },
    });
    const current = (await session.projection({
      agent: "opencode",
      environmentId: "env-1",
    })) as Projection;
    await act(async () => answers[0]!.resolve(current));
    await waitFor(() => expect(answers.length).toBe(2));
    expect(updateNativeAgentControlsMock.mock.calls[1]?.[0]).toMatchObject({
      update: { executionProfileId: "reviewer" },
    });
    expect(picker().getAttribute("aria-label")).toContain("Reviewer");
    await act(async () => answers[1]!.resolve(current));
    await waitFor(() =>
      expect(session.backend.composer.selectedExecutionProfileId).toBe("reviewer"),
    );
    expect(picker().getAttribute("aria-label")).toContain("Reviewer");
  });

  test("a prompt sent while a change is pending runs on the value the backend confirms", async () => {
    const session = seedSession({});
    const answer = deferred<void>();
    updateNativeAgentControlsMock.mockImplementationOnce(async (input) => {
      await answer.promise;
      session.backend.composer = {
        ...session.backend.composer,
        selectedModeId: input.update.mode as "plan",
      };
      return session.projection({ agent: "codex", environmentId: "env-1" }) as never;
    });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-picker-send" data={identity("codex")} isActive />,
    );

    const input = await screen.findByRole("textbox");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(updateNativeAgentControlsMock).toHaveBeenCalledTimes(1));
    fireEvent.input(input, { target: { textContent: "Plan the change" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Nothing goes out on the unconfirmed value: the send is parked on the
    // change, which only the answer below can release.
    await act(async () => {
      await Promise.resolve();
    });
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();

    await act(async () => answer.resolve());
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
    expect(dispatchNativeAgentIntentMock.mock.calls[0]?.[0]).toMatchObject({
      prompt: "Plan the change",
      mode: "plan",
    });
  });

  test("a prompt sent while a change is pending uses the backend's value when the change fails", async () => {
    seedSession({});
    const answer = deferred<never>();
    updateNativeAgentControlsMock.mockImplementationOnce(() => answer.promise);
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-picker-send-failed" data={identity("codex")} isActive />,
    );

    const input = await screen.findByRole("textbox");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(updateNativeAgentControlsMock).toHaveBeenCalledTimes(1));
    fireEvent.input(input, { target: { textContent: "Build it" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await act(async () => {
      answer.reject(new Error("mode change refused"));
      await answer.promise.catch(() => undefined);
    });
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
    expect(dispatchNativeAgentIntentMock.mock.calls[0]?.[0]).toMatchObject({
      prompt: "Build it",
      mode: "build",
    });
  });
});

describe("approval cards (FB-10f)", () => {
  test("release their buttons when the resolve returns, without waiting for the refresh", async () => {
    fixtureState.renderVirtualizedMessages = true;
    const withApproval = async (input: Parameters<typeof defaultProjection>[0]) => ({
      ...(await defaultProjection(input)),
      interactions: [pendingInteraction("command-approval", "approval-1")],
    });
    sessionProjectionMock.mockImplementation(withApproval);
    const resolved = deferred<void>();
    resolveNativeAgentInteractionMock.mockImplementationOnce(async (input) => {
      await resolved.promise;
      return {
        result: "applied",
        interactionId: input.interactionId,
        sessionId: "claude-session",
        revision: 2,
      };
    });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-approval-release" data={identity("claude")} isActive />,
    );

    const approve = (await screen.findByRole("button", { name: "Approve" })) as HTMLButtonElement;
    fireEvent.click(approve);
    await waitFor(() => expect(approve.disabled).toBe(true));
    expect(resolveNativeAgentInteractionMock).toHaveBeenCalledTimes(1);

    // The refresh after the resolve never answers.
    const refreshAnswer = deferred<never>();
    sessionProjectionMock.mockImplementation(() => refreshAnswer.promise);
    await act(async () => resolved.resolve());

    // Released at once; the card stays until the backend's refresh drops it.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.getByText("Approve command")).toBeTruthy();
  });
});
