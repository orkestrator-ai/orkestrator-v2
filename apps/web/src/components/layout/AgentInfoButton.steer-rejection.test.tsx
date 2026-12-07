/**
 * Steer refusals, steer-history saturation and the runtime generation in the
 * agent-information panel.
 *
 * Kept apart from `AgentInfoButton.test.tsx`, which is far past the file-size
 * guideline. A definitive refusal means the bridge proved the instruction was
 * not sent, so the panel reports actionable text and keeps the draft; a full
 * steer history is shown as a content-free runtime card with no control.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  nativeAgentCapabilities,
  nativeAgentSteerRejectionMessage,
  type NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import type { TabInfo } from "@/types/paneLayout";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { createSessionKey } from "@/lib/utils";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { mockToastError, mockToastSuccess } from "../../../../../tests/mocks/sonner";
import { AgentInfoButton, preloadAgentInfoPopover } from "./AgentInfoButton";
import { AgentRuntimePanel } from "./AgentInfoButton.panels";
import { appCommandStore } from "@/test/app-command-store";

// The popover loads on first use; once its code is here a first open renders at once.
await preloadAgentInfoPopover();

const ENVIRONMENT_ID = "env-steer";
const TAB_ID = "tab-steer";
const SESSION_KEY = createSessionKey(ENVIRONMENT_ID, TAB_ID);
const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

const codexTab = {
  id: TAB_ID,
  type: "agent-native",
  nativeAgentData: {
    platform: "codex",
    environmentId: ENVIRONMENT_ID,
    containerId: "container-1",
    isLocal: false,
  },
} as TabInfo;

function seedRunningCodex() {
  appCommandStore(nativeAgentProjectionStore)
    .getState()
    .setProjection(SESSION_KEY, {
      platform: "codex",
      environmentId: ENVIRONMENT_ID,
      sessionId: "codex-steer",
      connection: "connected",
      turn: { phase: "running" },
      messages: [],
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      revision: 1,
      generation: "codex-generation",
    });
}

function steerOutcome(outcome: NativeAgentSessionActionOutcome) {
  nativeInvokeMock.mockImplementation((command: string) =>
    command === "perform_native_agent_session_action"
      ? Promise.resolve(outcome)
      : Promise.resolve(),
  );
}

async function sendSteer(text: string): Promise<HTMLInputElement> {
  renderInAppCommandScope(<AgentInfoButton activeTab={codexTab} />);
  fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));
  const input = screen.getByPlaceholderText("Correct or redirect Codex") as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send now" }));
  return input;
}

beforeEach(() => {
  appCommandStore(nativeAgentProjectionStore).getState().reset();
  nativeInvokeMock.mockClear();
  mockToastError.mockClear();
  mockToastSuccess.mockClear();
});

afterEach(() => {
  cleanup();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
  nativeInvokeMock.mockImplementation(() => Promise.resolve());
});

describe("AgentInfoButton definitive steer refusal", () => {
  test("reports the bridge's bounded message and keeps the text", async () => {
    seedRunningCodex();
    steerOutcome({
      outcome: "rejected",
      reason: "steer-capacity-exceeded",
      requestId: "steer-refused",
      message: "Wait for this turn to finish, then send again.",
    });
    const input = await sendSteer("wait");

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Wait for this turn to finish, then send again."),
    );
    expect(input.value).toBe("wait");
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  test("falls back to the reason's text when the bridge sent none", async () => {
    seedRunningCodex();
    steerOutcome({ outcome: "rejected", reason: "steer-not-recorded", requestId: "steer-lost" });
    const input = await sendSteer("retry me");

    const expected = nativeAgentSteerRejectionMessage({ reason: "steer-not-recorded" });
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(expected));
    expect(input.value).toBe("retry me");
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });
});

describe("AgentRuntimePanel steer history", () => {
  const steer = {
    entries: 256,
    limitEntries: 256,
    bytes: 300 * 1024,
    limitBytes: 512 * 1024,
    fencedRuns: 1,
    saturated: true,
  };

  test("shows a saturated history as counts and limits, with no control", () => {
    renderInAppCommandScope(<AgentRuntimePanel runtime={{ steer }} providerLabel="Cursor" />);

    const card = screen.getByTestId("agent-runtime-steer-saturated");
    expect(card.textContent).toContain("Steering is full for this turn");
    expect(card.textContent).toContain("the turn keeps running");
    const capacity = screen.getByText("256 of 256 records, 300 KiB of 512 KiB.");
    expect(capacity.classList.contains("font-medium")).toBe(true);
    expect(card.querySelector("button") === null).toBe(true);
    expect(screen.queryByText("Cursor does not report runtime details.") === null).toBe(true);
  });

  test("an unsaturated history stays out of the panel", () => {
    renderInAppCommandScope(
      <AgentRuntimePanel
        runtime={{ steer: { ...steer, entries: 3, saturated: false } }}
        providerLabel="Cursor"
      />,
    );

    expect(screen.queryByTestId("agent-runtime-steer-saturated") === null).toBe(true);
    expect(screen.getByText("Cursor does not report runtime details.")).toBeTruthy();
  });
});

// 0005 task 8: the warm Claude CLI's generation, shown beside its state.
describe("AgentRuntimePanel runtime generation", () => {
  test("shows which process the bridge runs beside the state", () => {
    renderInAppCommandScope(
      <AgentRuntimePanel
        runtime={{ state: "attached", runtimeGeneration: 3 }}
        providerLabel="Claude"
        includeMetrics={false}
      />,
    );

    expect(screen.getByTestId("agent-runtime-generation").textContent).toBe(" · process 3");
    expect(screen.getByText("attached", { exact: false })).toBeTruthy();
  });

  test("shows nothing for a session that has not launched a process", () => {
    renderInAppCommandScope(
      <AgentRuntimePanel runtime={{ state: "detached" }} providerLabel="Claude" />,
    );

    expect(screen.queryByTestId("agent-runtime-generation") === null).toBe(true);
  });
});
