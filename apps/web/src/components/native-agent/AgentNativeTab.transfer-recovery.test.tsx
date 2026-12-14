/**
 * A queued prompt's transferred draft recovered by a client that did not
 * start the transfer (another window, or a reload) restores the settings the
 * prompt was queued with, so it is not sent with whatever the session holds
 * now. A failure to restore them is shown, never silently ignored.
 *
 * Setup is shared with the sibling suites through `AgentNativeTab.test-support`.
 */
import { describe, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import { composeDraftKey } from "@/lib/compose-draft-persistence";
import { createSessionKey } from "@/lib/utils";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import {
  AgentNativeTab,
  composeDraftRecords,
  defaultProjection,
  identity,
  installAgentNativeTabFixture,
  sessionProjectionMock,
  updateNativeAgentControlsMock,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

function seed(tabId: string, metadata: Record<string, unknown>) {
  const sessionKey = createSessionKey("env-1", tabId);
  const draftKey = composeDraftKey("codex", "env-1", sessionKey);
  composeDraftRecords.set(draftKey, {
    draftKey,
    ownerType: "environment",
    ownerId: "env-1",
    value: {
      operationId: "op-recovered",
      text: "Queued task",
      mentions: [],
      attachments: [],
      metadata: { platform: "codex", ...metadata },
    },
    updatedAt: "2026-12-13T00:00:00.000Z",
    revision: 4,
  });
  // The session's settings changed elsewhere after the prompt was queued.
  sessionProjectionMock.mockImplementation(async (input) => {
    const base = await defaultProjection(input);
    return {
      ...base,
      composer: {
        ...base.composer,
        fastModeEnabled: false,
        fastModeAvailable: false,
        selectedModeId: "build" as const,
        models: [
          { platform: "codex" as const, id: "model-a", label: "Model A" },
          { platform: "codex" as const, id: "model-b", label: "Model B" },
        ],
        selectedModelId: "model-b",
        modes: [
          { id: "build" as const, label: "Build" },
          { id: "plan" as const, label: "Plan" },
        ],
      },
    };
  });
}

describe("recovered queued-prompt transfer", () => {
  test("restores the settings the prompt was queued with", async () => {
    seed("tab-transfer-settings", { modelId: "model-a", mode: "plan" });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-transfer-settings" data={identity("codex")} isActive />,
    );
    const input = await screen.findByRole("textbox");
    await waitFor(() => expect(input.textContent).toBe("Queued task"));
    await waitFor(() => expect(updateNativeAgentControlsMock).toHaveBeenCalledTimes(1));
    expect(updateNativeAgentControlsMock.mock.calls[0]?.[0]).toMatchObject({
      update: { modelId: "model-a", mode: "plan" },
    });
  });

  test("asks for nothing when the session already matches", async () => {
    seed("tab-transfer-same", { modelId: "model-b", mode: "build" });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-transfer-same" data={identity("codex")} isActive />,
    );
    const input = await screen.findByRole("textbox");
    await waitFor(() => expect(input.textContent).toBe("Queued task"));
    expect(updateNativeAgentControlsMock).not.toHaveBeenCalled();
  });

  test("shows a conflict when the settings cannot be restored", async () => {
    seed("tab-transfer-refused", { modelId: "model-a" });
    updateNativeAgentControlsMock.mockRejectedValueOnce(new Error("Session is running"));
    mockToastError.mockClear();
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-transfer-refused" data={identity("codex")} isActive />,
    );
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "This prompt was queued with different settings",
        expect.objectContaining({
          description: "They could not be restored. Check the model and settings before sending.",
        }),
      ),
    );
  });
});
