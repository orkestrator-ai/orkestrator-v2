/**
 * "Send and go to next" for a conversation's first message, where the send is
 * owned by the tab rather than its composer: through a failed layout save and
 * its retry, and through a coordinator's platform assignment. The plain case
 * is in `AgentNativeTab.test.tsx`, later messages in
 * `AgentNativeTab.send-next.test.tsx`.
 */
import { afterEach, expect, test } from "bun:test";
import { useState } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { cancelPendingAlertNavigation } from "@/lib/alert-navigation";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { AgentNativeTabProps } from "./adapter";
import {
  AgentNativeTab,
  dispatchNativeAgentIntentMock,
  flushPaneLayoutNowMock,
  identity,
  installAgentNativeTabFixture,
  PaneBackedAgentNativeTab,
  seedUnassignedDefaultCatalog,
  seedUnassignedPane,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

afterEach(() => {
  cancelPendingAlertNavigation();
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
});

const opened = () => appCommandStore(uiStore).getState().selectedEnvironmentId;
const waitingIn = (environmentId: string, since: number): AlertSource => ({
  nodeId: null,
  title: "Waiting",
  subtitle: environmentId,
  since,
  target: { kind: "question", projectId: "project-2", environmentId, tabId: "agent" },
});
const list = (...sources: AlertSource[]) =>
  act(() => useAlertsStore.getState().reconcile(() => true, sources));

async function sendFirstAndGoToNext(text: string) {
  const input = await screen.findByRole("textbox");
  fireEvent.input(input, { target: { textContent: text } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
}

test("Retry save after a failed save still goes to the tab chosen when it was sent", async () => {
  seedUnassignedDefaultCatalog();
  const tabId = "tab-first-next-retry";
  seedUnassignedPane(tabId);
  flushPaneLayoutNowMock.mockImplementationOnce(async () => {
    throw new Error("temporary save failure");
  });
  list(waitingIn("env-2", 5));
  renderInAppCommandScope(<PaneBackedAgentNativeTab tabId={tabId} />);
  await sendFirstAndGoToNext("Start here");
  const retry = await screen.findByRole("button", { name: "Retry save" });
  expect(opened()).not.toBe("env-2");
  // Raised since, and older: it would be first if the choice were made again.
  list(waitingIn("env-3", 1), waitingIn("env-2", 5));

  fireEvent.click(retry);
  await waitFor(() => expect(opened()).toBe("env-2"));
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
});

/** A coordinator conversation as its owner drives it: assigned by the backend, then sent. */
function CoordinatorTab({ onSettled }: { onSettled: (error?: string) => void }) {
  const [platform, setPlatform] = useState<AgentPlatform>();
  const [opening, setOpening] = useState<AgentNativeTabProps["coordinatorOpeningPrompt"]>();
  const [claims] = useState(() => new Set<string>());
  return (
    <AgentNativeTab
      tabId="tab-coordinator-next"
      data={platform ? identity(platform) : { environmentId: "env-1", isLocal: true }}
      isActive
      ownsGlobalShortcuts
      availablePlatforms={["claude", "codex"]}
      onAssignPlatform={async (chosen, text) => {
        setPlatform(chosen);
        setOpening({ requestId: "opening-1", text, createdAt: "2026-12-03T00:00:00.000Z" });
      }}
      coordinatorOpeningPrompt={opening}
      claimCoordinatorOpeningPrompt={(requestId) => {
        if (claims.has(requestId)) return false;
        claims.add(requestId);
        return true;
      }}
      onCoordinatorOpeningPromptSettled={(_requestId, error) => {
        setOpening(undefined);
        onSettled(error);
      }}
    />
  );
}

test.each(["accepted", "rejected"] as const)(
  "a coordinator's first message goes to the next tab only when it is accepted (%s)",
  async (outcome) => {
    seedUnassignedDefaultCatalog();
    const reply = Promise.withResolvers<void>();
    dispatchNativeAgentIntentMock.mockImplementationOnce(async (input) => {
      await reply.promise;
      return { outcome, requestId: input.requestId, error: "Refused" } as never;
    });
    list(waitingIn("env-2", 5));
    let settled = 0;
    renderInAppCommandScope(<CoordinatorTab onSettled={() => (settled += 1)} />);
    await sendFirstAndGoToNext("Plan the work");
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
    expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
      requestId: "opening-1",
      prompt: "Plan the work",
    });
    // Assigned and on its way, but not accepted yet.
    expect(opened()).not.toBe("env-2");
    list(waitingIn("env-3", 1), waitingIn("env-2", 5));

    await act(async () => reply.resolve());
    await waitFor(() => expect(settled).toBe(1));
    await act(async () => {});
    if (outcome === "accepted") expect(opened()).toBe("env-2");
    else expect(["env-2", "env-3"]).not.toContain(opened());
  },
);
