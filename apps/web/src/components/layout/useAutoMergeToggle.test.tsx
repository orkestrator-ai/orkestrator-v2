import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { afterEach, beforeEach, expect, type Mock, test } from "bun:test";
import { invoke } from "@/lib/native/backend";
import { environmentStore, useEnvironmentStore } from "@/stores";
import type { Environment } from "@/types";
import { useAutoMergeToggle } from "./useAutoMergeToggle";
import { appCommandStore } from "@/test/app-command-store";
// Loaded up front, so no save waits for a starved host to import it (below).
import "@orkestrator/protocol/contract/domains/pull-requests";

const invokeMock = invoke as unknown as Mock<(...args: unknown[]) => Promise<unknown>>;

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "feature",
    branch: "feature",
    containerId: null,
    status: "running",
    prUrl: "https://github.com/acme/repo/pull/7",
    prState: "open",
    hasMergeConflicts: false,
    createdAt: "2026-10-31T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    ...overrides,
  };
}

function Harness() {
  const selected = useEnvironmentStore((state) => state.environments[0] ?? null);
  const { enabled, saving, toggle } = useAutoMergeToggle(selected);
  return (
    <button type="button" aria-pressed={enabled} disabled={saving} onClick={() => void toggle()}>
      Auto-merge
    </button>
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  appCommandStore(environmentStore).getState().setEnvironments([environment()]);
});

afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  appCommandStore(environmentStore).getState().setEnvironments([]);
});

/**
 * Clicks the switch and waits until its save has settled. The first call of the
 * `pull-requests` domain in a process imports the domain's contract before it
 * sends the command (`lazy-domain-api.ts`), which takes longer than the ticks
 * an `act` waits for. The switch is disabled from the click until the backend
 * has answered or failed, so that is the signal to wait for.
 */
async function clickAndSettle(button: HTMLElement): Promise<void> {
  fireEvent.click(button);
  expect(button.hasAttribute("disabled")).toBe(true);
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
}

test("turning auto-merge on persists it and mirrors the backend's answer", async () => {
  invokeMock.mockImplementation(async (command, args) =>
    command === "set_environment_auto_merge"
      ? environment({ autoMerge: (args as { enabled: boolean }).enabled })
      : undefined,
  );
  renderInAppCommandScope(<Harness />);
  const button = screen.getByRole("button", { name: "Auto-merge" });
  expect(button.getAttribute("aria-pressed")).toBe("false");

  await clickAndSettle(button);

  expect(invokeMock).toHaveBeenCalledWith("set_environment_auto_merge", {
    environmentId: "env-1",
    enabled: true,
  });
  expect(appCommandStore(environmentStore).getState().environments[0]?.autoMerge).toBe(true);
  expect(button.getAttribute("aria-pressed")).toBe("true");

  await clickAndSettle(button);
  expect(invokeMock).toHaveBeenLastCalledWith("set_environment_auto_merge", {
    environmentId: "env-1",
    enabled: false,
  });
  expect(button.getAttribute("aria-pressed")).toBe("false");
});

test("a failed save leaves the switch where it was", async () => {
  invokeMock.mockImplementation(async () => {
    throw new Error("backend offline");
  });
  renderInAppCommandScope(<Harness />);
  const button = screen.getByRole("button", { name: "Auto-merge" });

  await clickAndSettle(button);

  expect(invokeMock).toHaveBeenCalledTimes(1);
  expect(appCommandStore(environmentStore).getState().environments[0]?.autoMerge).toBeUndefined();
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(button.hasAttribute("disabled")).toBe(false);
});
