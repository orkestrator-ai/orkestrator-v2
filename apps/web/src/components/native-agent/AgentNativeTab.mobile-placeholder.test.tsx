/**
 * The short mobile composer hint names only what that composer accepts.
 *
 * An environment chat with an agent runs `!` commands, so it says so. A tab
 * with no agent yet refuses a `!` command in its first message
 * (`FIRST_MESSAGE_COMMAND_RULE`), and a bug report has no environment for a
 * command to run in at all, so neither may offer one.
 *
 * Setup is shared with the sibling suites through `AgentNativeTab.test-support`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  MOBILE_CHAT_PLACEHOLDER,
  MOBILE_FIRST_MESSAGE_PLACEHOLDER,
} from "@/components/chat/NativeComposeBar";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { environmentStore } from "@/stores/environmentStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FIRST_MESSAGE_COMMAND_RULE } from "./AgentNativeTab.helpers";
import {
  AgentNativeTab,
  identity,
  installAgentNativeTabFixture,
  seedUnassignedDefaultCatalog,
} from "./AgentNativeTab.test-support";

await installAgentNativeTabFixture();

const realMatchMedia = window.matchMedia;

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: query === MOBILE_SHELL_MEDIA_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  window.matchMedia = realMatchMedia;
});

async function composerInput(testId: string): Promise<HTMLElement> {
  const bar = await screen.findByTestId(testId);
  const input = bar.querySelector<HTMLElement>(".native-compose-input");
  expect(input).not.toBeNull();
  return input!;
}

describe("AgentNativeTab mobile composer hint", () => {
  test("an environment tab with no agent omits the command hint the first message refuses", async () => {
    seedUnassignedDefaultCatalog();
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-unassigned-mobile" data={{ environmentId: "env-1" }} isActive />,
    );
    const input = await composerInput("unassigned-native-compose-bar");
    expect(input.getAttribute("aria-placeholder")).toBe(MOBILE_FIRST_MESSAGE_PLACEHOLDER);
    expect(input.getAttribute("aria-placeholder")).not.toContain("!");

    // The refusal the hint must not contradict.
    fireEvent.input(input, { target: { textContent: "!ls" } });
    await waitFor(() => expect(input.textContent).toBe("!ls"));
    fireEvent.keyDown(input, { key: "Enter" });
    const rule = await screen.findByRole("alert");
    expect(rule.textContent).toBe(FIRST_MESSAGE_COMMAND_RULE);
  });

  test("an environment tab with an agent offers the command hint", async () => {
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-assigned-mobile" data={identity("codex")} isActive />,
    );
    const input = await composerInput("shared-native-compose-bar");
    await waitFor(() =>
      expect(input.getAttribute("aria-placeholder")).toBe(MOBILE_CHAT_PLACEHOLDER),
    );
  });

  test("a held send keeps its reason instead of the command hint", async () => {
    appCommandStore(nativeAgentProjectionStore).setState({ restarting: new Map([["env-1", 1]]) });
    try {
      renderInAppCommandScope(
        <AgentNativeTab tabId="tab-held-mobile" data={identity("codex")} isActive />,
      );
      const input = await composerInput("shared-native-compose-bar");
      await waitFor(() =>
        expect(input.getAttribute("aria-placeholder")).toBe("Restarting the backend…"),
      );
    } finally {
      appCommandStore(nativeAgentProjectionStore).setState({ restarting: new Map() });
    }
  });

  for (const assigned of [false, true]) {
    test(`an ${assigned ? "assigned" : "unassigned"} bug report keeps its prompt instead of the command hint`, async () => {
      seedUnassignedDefaultCatalog();
      appCommandStore(environmentStore).setState({ environments: [] });
      renderInAppCommandScope(
        <AgentNativeTab
          tabId={`bug-report-mobile-${assigned}`}
          data={{
            environmentId: "bug-report:report-1",
            isLocal: true,
            ...(assigned ? { platform: "claude" as const } : {}),
          }}
          isActive
          coordinatorWorkspacePath="/tmp/orkestrator-bug-report-report-1"
          onAssignPlatform={async () => undefined}
          availablePlatforms={["claude", "codex"]}
        />,
      );
      const input = await composerInput(
        assigned ? "shared-native-compose-bar" : "unassigned-native-compose-bar",
      );
      await waitFor(() => {
        const hint = input.getAttribute("aria-placeholder");
        expect(hint).toBeTruthy();
        expect(hint).not.toBe(MOBILE_CHAT_PLACEHOLDER);
        expect(hint).not.toBe(MOBILE_FIRST_MESSAGE_PLACEHOLDER);
        // The visible prompt is the composer's ordinary instruction.
        expect(hint).toBe(input.getAttribute("aria-label"));
      });
    });
  }
});
