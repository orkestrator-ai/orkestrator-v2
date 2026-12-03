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
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { NativeAgentDispatchOutcome } from "@orkestrator/protocol/native-agent";
import { createSessionKey } from "@/lib/utils";
import { buildInitialPromptWithAttachmentReferences } from "@/lib/initial-prompt-attachments";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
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

function acceptImages(files = true) {
  sessionProjectionMock.mockImplementation(async (input) => {
    const projection = await defaultProjection(input);
    return {
      ...projection,
      capabilities: {
        ...projection.capabilities,
        attachments: { images: true, files },
      },
    };
  });
}

/** Mounts a tab with an opening prompt over `draft`; holds its dispatch until `accept`. */
async function dispatchOpeningPromptOver(
  tabId: string,
  draft: Partial<NativeComposeDraft>,
  initialPromptAttachments?: NativeComposeDraft["attachments"],
) {
  const sessionKey = createSessionKey("env-1", tabId);
  const requestId = tabInitialPromptRequestId("env-1", tabId);
  seedAssignedPane(tabId, { initialPrompt: LAUNCH_PROMPT, initialPromptAttachments });
  appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, draft);
  let finish!: (outcome: NativeAgentDispatchOutcome) => void;
  let reject!: (error: Error) => void;
  dispatchNativeAgentIntentMock.mockImplementationOnce(
    () =>
      new Promise((resolve, fail) => {
        finish = resolve;
        reject = fail;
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
    fail: (outcome: NativeAgentDispatchOutcome | Error) =>
      act(async () => (outcome instanceof Error ? reject(outcome) : finish(outcome))),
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

test("opening dispatch sends only the seeded image and retains supported and unsupported follow-up files", async () => {
  acceptImages(false);
  const followUpImage = { ...image, id: "follow-up-image", path: ".orkestrator/follow-up.png" };
  const followUpFile = {
    id: "follow-up-file",
    type: "file" as const,
    path: ".orkestrator/follow-up.txt",
    name: "follow-up.txt",
  };
  // An attachment-only follow-up is still a separate draft.
  const { sessionKey, accept } = await dispatchOpeningPromptOver(
    "tab-launch-attachments",
    { attachments: [image, followUpImage, followUpFile] },
    [image],
  );
  expect(draftOf(sessionKey).requestId).toBeUndefined();
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0].attachments).toEqual([
    { type: "image", path: image.path, filename: image.name },
  ]);

  await accept();

  expect(draftOf(sessionKey).attachments).toEqual([followUpImage, followUpFile]);
});

test("an opening prompt over nothing typed clears the images the launch seeded", async () => {
  acceptImages();
  const { sessionKey, requestId, accept } = await dispatchOpeningPromptOver(
    "tab-launch-seeded-image",
    { attachments: [image] },
    [image],
  );
  expect(draftOf(sessionKey).requestId).toBe(requestId);

  await accept();

  await waitFor(() =>
    expect(appCommandStore(nativeComposeStore).getState().drafts.has(sessionKey)).toBe(false),
  );
});

test("typing into an empty draft during launch preserves the edit on acceptance", async () => {
  const { sessionKey, requestId, accept } = await dispatchOpeningPromptOver(
    "tab-launch-edited",
    {},
  );
  expect(draftOf(sessionKey).requestId).toBe(requestId);
  const typed = "Keep this follow-up.";
  fireEvent.input(screen.getByRole("textbox"), { target: { textContent: typed } });
  expect(draftOf(sessionKey).text).toBe(typed);
  expect(draftOf(sessionKey).requestId).toBeUndefined();

  await accept();

  expect(draftOf(sessionKey).text).toBe(typed);
  expect(screen.getByRole("textbox").textContent).toBe(typed);
});

test.each(["rejected", "unknown", "thrown"] as const)(
  "a %s opening dispatch and its accepted retry preserve the separate draft",
  async (outcome) => {
    const text = "Keep this separate follow-up.";
    const tabId = `tab-launch-${outcome}`;
    const { sessionKey, requestId, fail } = await dispatchOpeningPromptOver(tabId, { text });
    const draft = draftOf(sessionKey);
    let acceptRetry!: (outcome: NativeAgentDispatchOutcome) => void;
    dispatchNativeAgentIntentMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acceptRetry = resolve;
        }),
    );

    await fail(
      outcome === "thrown"
        ? new Error("Connection closed")
        : outcome === "rejected"
          ? { outcome, error: "Provider refused the opening prompt" }
          : { outcome, requestId },
    );
    expect(draftOf(sessionKey)).toEqual(draft);
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(2));
    expect(dispatchNativeAgentIntentMock.mock.calls[1]![0]).toMatchObject({
      requestId,
      prompt: LAUNCH_PROMPT,
    });

    await act(async () => acceptRetry({ outcome: "accepted", requestId }));
    expect(draftOf(sessionKey)).toEqual(draft);
    expect(screen.getByRole("textbox").textContent).toBe(text);
  },
);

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

test("an unknown coordinator launch and its transcript echo leave the follow-up intact", async () => {
  acceptImages();
  const tabId = "tab-coordinator-unknown";
  const sessionKey = createSessionKey("env-1", tabId);
  const opening = {
    requestId: "coordinator-opening-unknown",
    text: buildInitialPromptWithAttachmentReferences(LAUNCH_PROMPT, [image]),
    createdAt: "2026-12-03T00:00:00.000Z",
  };
  const followUp = { ...image, id: "coordinator-follow-up", path: ".orkestrator/follow-up.png" };
  const text = "Check the settings page next.";
  appCommandStore(nativeComposeStore)
    .getState()
    .updateDraft(sessionKey, {
      text,
      attachments: [image, followUp],
    });
  dispatchNativeAgentIntentMock.mockResolvedValueOnce({
    outcome: "unknown",
    requestId: opening.requestId,
  });
  let claimed = false;
  let settled = false;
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
      onCoordinatorOpeningPromptSettled={() => {
        settled = true;
      }}
    />,
  );
  const expectedDraft = { text };
  await waitFor(() => expect(settled).toBe(true));
  expect(draftOf(sessionKey)).toMatchObject({ ...expectedDraft, attachments: [image, followUp] });
  expect(draftOf(sessionKey).requestId).toBeUndefined();
  expect(draftOf(sessionKey).pendingTranscriptConfirmation).toBeUndefined();
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0].attachments).toEqual([
    { type: "image", path: image.path, filename: image.name },
  ]);

  const store = appCommandStore(nativeAgentProjectionStore).getState();
  const current = store.projections.get(sessionKey)!;
  act(() =>
    store.setProjection(sessionKey, {
      ...current,
      revision: current.revision + 1,
      messages: [
        {
          id: "coordinator-opening-echo",
          role: "user",
          content: opening.text,
          parts: [{ type: "text", content: opening.text }],
          createdAt: opening.createdAt,
        },
      ],
    }),
  );

  await waitFor(() =>
    expect(draftOf(sessionKey)).toMatchObject({ ...expectedDraft, attachments: [followUp] }),
  );
  expect(draftOf(sessionKey).requestId).toBeUndefined();
  expect(draftOf(sessionKey).pendingTranscriptConfirmation).toBeUndefined();
  expect(screen.getByRole("textbox").textContent).toBe(text);
});
