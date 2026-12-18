/**
 * Local file upload from the first-prompt (unassigned) composer.
 *
 * The plus menu uploads into the conversation's workspace before an agent is
 * running, holds the Start button while the write is in flight, and is not
 * offered for a bug report, whose synthetic runtime has no workspace the
 * upload command can resolve.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { bugReportRuntimeId } from "@orkestrator/protocol/bug-report";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realBackend from "@/lib/backend";
import { createSessionKey } from "@/lib/utils";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { appCommandStore } from "@/test/app-command-store";

const realBackendSnapshot = { ...realBackend };
const saved = {
  name: "notes.md",
  relativePath: ".orkestrator/prompt-attachments/batch/notes.md",
  path: "/work/.orkestrator/prompt-attachments/batch/notes.md",
};
const uploadPromptFile = mock(async (..._args: unknown[]): Promise<typeof saved> => saved);
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  uploadPromptFile,
  getComposeDraft: async () => null,
  saveComposeDraft: async (
    draftKey: string,
    ownerType: string,
    ownerId: string,
    value: unknown,
  ) => ({ draftKey, ownerType, ownerId, value, updatedAt: "", revision: 1 }),
  deleteComposeDraft: async () => {},
  getNativeAgentModelCatalog: async () => [],
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
}));

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const { UnassignedNativeAgentComposer } = await import("./AgentNativeTab.helpers");

const environmentId = "env-upload";

beforeEach(() => {
  appCommandStore(configStore)
    .getState()
    .updateGlobalConfig({
      enabledAgentPlatforms: ["claude"],
      agentSettings: { defaultAgent: "claude" },
    } as never);
  appCommandStore(environmentStore)
    .getState()
    .setEnvironments([
      {
        id: environmentId,
        projectId: "project-1",
        name: "Upload",
        environmentType: "local",
        worktreePath: "/work",
        status: "running",
      } as never,
    ]);
});

afterEach(() => {
  cleanup();
  uploadPromptFile.mockClear();
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(environmentStore).getState().setEnvironments([]);
});

function renderComposer(runtimeId: string, tabId: string) {
  const onSend = mock((..._args: unknown[]) => undefined);
  renderInAppCommandScope(
    <UnassignedNativeAgentComposer
      tabId={tabId}
      environmentId={runtimeId}
      disabled={false}
      onSend={onSend}
      workspacePath="/work"
    />,
  );
  return onSend;
}

test("the first prompt waits for an upload, then starts with the saved workspace file", async () => {
  const tabId = "first-upload";
  const onSend = renderComposer(environmentId, tabId);
  const gate = Promise.withResolvers<typeof saved>();
  uploadPromptFile.mockImplementationOnce(() => gate.promise);
  fireEvent.input(await screen.findByRole("textbox"), { target: { textContent: "Read this" } });
  fireEvent.change(await screen.findByLabelText("Choose local file"), {
    target: { files: [new File(["# Notes"], "notes.md")] },
  });
  await waitFor(() => expect(uploadPromptFile).toHaveBeenCalledTimes(1));
  expect(uploadPromptFile.mock.calls[0]?.slice(0, 2)).toEqual([environmentId, "notes.md"]);
  // Start and the plus menu wait for the write.
  const start = screen.getByTitle("Start agent");
  expect(start.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Uploading file" })).toBeTruthy();
  fireEvent.click(start);
  expect(onSend).not.toHaveBeenCalled();

  await act(async () => gate.resolve(saved));
  const sessionKey = createSessionKey(environmentId, tabId);
  await waitFor(() =>
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.attachments,
    ).toEqual([expect.objectContaining({ type: "file", name: saved.name, path: saved.path })]),
  );
  await waitFor(() =>
    expect(screen.getByTitle("Start agent").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(screen.getByTitle("Start agent"));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend.mock.calls[0]?.[1]).toContain(saved.path);
});

test("a bug report's first prompt does not offer a local upload", async () => {
  renderComposer(bugReportRuntimeId("report-1"), "report-upload");
  await screen.findByRole("textbox");
  expect(screen.queryByLabelText("Choose local file") === null).toBe(true);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Add attachment" }));
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: "Upload local file" }) === null).toBe(true);
});
