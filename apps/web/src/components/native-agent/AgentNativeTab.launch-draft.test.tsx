/**
 * Which composer draft a launch prompt may claim and clear.
 *
 * A tab's opening prompt is sent from its own text, not from the composer.
 * A different message typed while it waited is the user's, and must still be
 * in the composer after the opening prompt is accepted. A draft that is the
 * launch's own (nothing typed, or the very text the launch was built from)
 * is still cleared.
 */
import { expect, test } from "bun:test";
import { act, screen, waitFor } from "@testing-library/react";
import type { NativeAgentDispatchOutcome } from "@orkestrator/protocol/native-agent";
import { createSessionKey } from "@/lib/utils";
import { tabInitialPromptRequestId } from "@/lib/tab-initial-prompt";
import {
  nativeComposeDraft,
  nativeComposeStore,
  type NativeComposeDraft,
} from "@/stores/nativeComposeStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  AgentNativeTab,
  defaultProjection,
  dispatchNativeAgentIntentMock,
  identity,
  installAgentNativeTabFixture,
  PaneBackedAgentNativeTab,
  seedAssignedPane,
  sessionProjectionMock,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

const LAUNCH_PROMPT = "Add a dark mode toggle";
const image = {
  id: "opening-image",
  type: "image" as const,
  path: ".orkestrator/opening.png",
  name: "opening.png",
};

const draftOf = (sessionKey: string) =>
  nativeComposeDraft(appCommandStore(nativeComposeStore).getState(), sessionKey);

function acceptImages() {
  sessionProjectionMock.mockImplementation(async (input) => {
    const projection = await defaultProjection(input);
    return {
      ...projection,
      capabilities: {
        ...projection.capabilities,
        attachments: { images: true, files: true },
      },
    };
  });
}

/** Mounts a tab with an opening prompt over `draft`; holds its dispatch until `accept`. */
async function dispatchOpeningPromptOver(tabId: string, draft: Partial<NativeComposeDraft>) {
  const sessionKey = createSessionKey("env-1", tabId);
  const requestId = tabInitialPromptRequestId("env-1", tabId);
  seedAssignedPane(tabId, { initialPrompt: LAUNCH_PROMPT });
  appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, draft);
  let finish!: (outcome: NativeAgentDispatchOutcome) => void;
  dispatchNativeAgentIntentMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  renderInAppCommandScope(<PaneBackedAgentNativeTab tabId={tabId} />);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
    requestId,
    prompt: LAUNCH_PROMPT,
  });
  return {
    sessionKey,
    requestId,
    accept: () => act(async () => finish({ outcome: "accepted", requestId })),
  };
}

test("a message typed before the opening prompt is sent stays in the composer once it is accepted", async () => {
  const typed = "Also check the settings page";
  const { sessionKey, accept } = await dispatchOpeningPromptOver("tab-launch-typed", {
    text: typed,
  });
  // The launch does not claim a draft that is not its own.
  expect(draftOf(sessionKey).requestId).toBeUndefined();
  expect(draftOf(sessionKey).pendingTranscriptConfirmation).toBeUndefined();

  await accept();
  await act(async () => {});

  expect(draftOf(sessionKey).text).toBe(typed);
  await waitFor(() => expect(screen.getByRole("textbox").textContent).toBe(typed));
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
});

test("an accepted opening prompt takes the images it carried, and leaves the typed message", async () => {
  acceptImages();
  const typed = "Also check the settings page";
  const { sessionKey, accept } = await dispatchOpeningPromptOver("tab-launch-typed-image", {
    text: typed,
    attachments: [image],
  });
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0].attachments).toEqual([
    { type: "image", path: image.path, filename: image.name },
  ]);

  await accept();

  await waitFor(() => expect(draftOf(sessionKey).attachments).toEqual([]));
  expect(draftOf(sessionKey).text).toBe(typed);
});

test("an opening prompt over nothing typed clears the images the launch seeded", async () => {
  acceptImages();
  const { sessionKey, requestId, accept } = await dispatchOpeningPromptOver(
    "tab-launch-seeded-image",
    { attachments: [image] },
  );
  expect(draftOf(sessionKey).requestId).toBe(requestId);

  await accept();

  await waitFor(() =>
    expect(appCommandStore(nativeComposeStore).getState().drafts.has(sessionKey)).toBe(false),
  );
});

test("an opening prompt that is the text typed for it clears the composer once accepted", async () => {
  // A bug report: the user wrote the first message, and the launch carries it.
  const { sessionKey, requestId, accept } = await dispatchOpeningPromptOver("tab-launch-own-text", {
    text: LAUNCH_PROMPT,
  });
  expect(draftOf(sessionKey).requestId).toBe(requestId);

  await accept();

  await waitFor(() =>
    expect(appCommandStore(nativeComposeStore).getState().drafts.has(sessionKey)).toBe(false),
  );
});

test("a coordinator's first prompt from its own composer clears the composer once accepted", async () => {
  const tabId = "tab-coordinator-opening";
  const sessionKey = createSessionKey("env-1", tabId);
  const opening = {
    requestId: "coordinator-opening-1",
    text: LAUNCH_PROMPT,
    createdAt: "2026-12-03T00:00:00.000Z",
  };
  appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, { text: LAUNCH_PROMPT });
  let finish!: (outcome: NativeAgentDispatchOutcome) => void;
  dispatchNativeAgentIntentMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let claimed = false;
  renderInAppCommandScope(
    <AgentNativeTab
      tabId={tabId}
      data={identity("claude")}
      isActive
      coordinatorOpeningPrompt={opening}
      claimCoordinatorOpeningPrompt={() => {
        if (claimed) return false;
        claimed = true;
        return true;
      }}
      onCoordinatorOpeningPromptSettled={() => {}}
    />,
  );
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
    requestId: opening.requestId,
    prompt: LAUNCH_PROMPT,
  });
  expect(draftOf(sessionKey).requestId).toBe(opening.requestId);

  await act(async () => finish({ outcome: "accepted", requestId: opening.requestId }));

  await waitFor(() =>
    expect(appCommandStore(nativeComposeStore).getState().drafts.has(sessionKey)).toBe(false),
  );
});
