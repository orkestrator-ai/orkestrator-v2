/**
 * A tab whose saved provider session no longer matches the backend's mapping
 * for it (`orkestrator session resume` rebound it while it was not mounted)
 * follows the mapping instead of failing on "provider collision" at every
 * Retry and reload (docs/architecture/native-agent-service.md, "Resume and the
 * tab that holds a conversation").
 *
 * Setup is shared with the sibling suites through `AgentNativeTab.test-support`.
 */
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { createSessionKey } from "@/lib/utils";
import {
  AgentNativeTab,
  adoptNativeAgentSessionMock,
  defaultProjection,
  ensureNativeAgentSessionMock,
  identity,
  installAgentNativeTabFixture,
  sessionProjectionMock,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

const COLLISION = "Native agent session provider collision";

describe("AgentNativeTab after a resume made elsewhere", () => {
  test("follows the backend's mapping when its saved session collides", async () => {
    adoptNativeAgentSessionMock.mockImplementation(async () => {
      throw new Error(COLLISION);
    });
    sessionProjectionMock.mockImplementation(async (input) => ({
      ...(await defaultProjection(input)),
      sessionId: "codex-resumed-elsewhere",
    }));
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-collision" data={identity("codex")} isActive />,
    );

    await waitFor(() => expect(ensureNativeAgentSessionMock).toHaveBeenCalled());
    expect(ensureNativeAgentSessionMock.mock.calls[0]![0]).toMatchObject({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: createSessionKey("env-1", "tab-collision"),
    });
    await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("Connection failed") === null).toBe(true);
    expect(screen.queryByText(COLLISION) === null).toBe(true);
  });

  test("a tab that must resume one exact conversation still reports the collision", async () => {
    adoptNativeAgentSessionMock.mockImplementation(async () => {
      throw new Error(COLLISION);
    });
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-exact"
        data={{ ...identity("codex"), requireExistingResumeSession: true }}
        isActive
      />,
    );

    await waitFor(() => expect(screen.getByText("Connection failed")).toBeTruthy());
    expect(ensureNativeAgentSessionMock).not.toHaveBeenCalled();
    // Retry repeats the same refusal rather than replacing the conversation.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(adoptNativeAgentSessionMock.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByText("Connection failed")).toBeTruthy());
    expect(ensureNativeAgentSessionMock).not.toHaveBeenCalled();
  });
});
