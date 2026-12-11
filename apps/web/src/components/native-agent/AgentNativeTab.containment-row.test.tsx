/**
 * The containment row above a native transcript is drawn only when it has a
 * containment line to show. A Coordinator conversation's runtime is not an
 * environment the store knows, so the tag inside the row rendered nothing,
 * yet the row still drew an empty, bordered band under the Coordinator tab
 * strip.
 *
 * Setup is shared with the sibling suites through `AgentNativeTab.test-support`.
 */
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { environmentStore } from "@/stores/environmentStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  AgentNativeTab,
  identity,
  installAgentNativeTabFixture,
  sessionProjectionMock,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

async function settle() {
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
}

describe("AgentNativeTab containment row", () => {
  test("an environment's tab states its containment in the row", async () => {
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-environment" data={identity("codex")} isActive />,
    );
    await settle();
    const row = await screen.findByTestId("environment-containment-row");
    expect(within(row).getByTestId("environment-containment").textContent).toContain("worktree");
  });

  test("a Coordinator conversation, whose runtime is no environment, draws no empty row", async () => {
    appCommandStore(environmentStore).setState({ environments: [] });
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-coordinator"
        data={{ ...identity("codex"), isLocal: true }}
        executionPolicy="coordinator-read-only"
        isActive
      />,
    );
    await settle();
    expect(screen.queryByTestId("environment-containment-row") === null).toBe(true);
    expect(screen.queryByTestId("environment-containment") === null).toBe(true);
  });
});
