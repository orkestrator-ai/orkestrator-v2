import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { lazy, Suspense, type ComponentType } from "react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { invoke } from "@/lib/native/backend";
import { mockToastError } from "../../../../tests/mocks/sonner";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import {
  loadNodeActionRequestsDialog,
  loadNodeSshPromptDialog,
  loadRemoteShellApprovalDialog,
} from "./window-view-loaders";

const api = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  api.mockReset();
  api.mockImplementation(() => Promise.resolve());
});

const moduleFailure = () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module"));

/** Each view in a Suspense of its own, as the App mounts the approval dialogs. */
function show(...loads: Array<() => Promise<{ default: ComponentType }>>) {
  const views = loads.map((load) => lazy(load));
  render(
    <FederationProvider>
      <p>Shell</p>
      {views.map((View, index) => (
        <Suspense key={index} fallback={null}>
          <View />
        </Suspense>
      ))}
    </FederationProvider>,
  );
}

test("an approval asked for before the dialogs loaded is shown once they have", async () => {
  api.mockImplementation(async (command: string) =>
    command === "list_node_action_requests"
      ? [
          {
            requestId: "early",
            kind: "switch-agent-account",
            targets: [
              {
                nodeId: "bk_self",
                nodeName: "this machine",
                platform: "claude",
                accountId: "work",
                accountLabel: "Work",
              },
            ],
            reason: "Limit soon.",
            state: "pending",
          },
        ]
      : undefined,
  );
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  show(async () => {
    await arrived;
    return loadNodeActionRequestsDialog();
  });
  // The shell is there meanwhile, with nothing in place of the dialogs.
  expect(screen.getByText("Shell")).toBeTruthy();
  expect(screen.queryByTestId("node-action-request") === null).toBe(true);
  arrive();
  expect((await screen.findByTestId("node-action-request")).textContent).toContain("“Work”");
});

test("an SSH prompt raised before its dialog loaded is shown once it has", async () => {
  api.mockImplementation(async (command: string) =>
    command === "list_node_ssh_prompts"
      ? [
          {
            promptId: "early",
            nodeId: "bk_other",
            kind: "password",
            message: "Password",
            state: "open",
          },
        ]
      : undefined,
  );
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  show(async () => {
    await arrived;
    return loadNodeSshPromptDialog();
  });
  expect(screen.getByText("Shell")).toBeTruthy();
  expect(screen.queryByText(/SSH needs your answer/) === null).toBe(true);
  arrive();
  expect(await screen.findByText(/SSH needs your answer.*bk_other/)).toBeTruthy();
});

test("approval dialogs that cannot load say so and leave the app usable", async () => {
  show(
    () => loadNodeActionRequestsDialog(moduleFailure),
    () => loadRemoteShellApprovalDialog(moduleFailure),
  );
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));
  // One toast on screen: both calls name the same id.
  for (const call of mockToastError.mock.calls)
    expect(call).toEqual([
      "Approval requests could not load",
      {
        id: "node-action-requests-unavailable",
        description: "Reload Orkestrator to review requests from coordinators.",
        duration: Infinity,
      },
    ]);
  expect(screen.getByText("Shell")).toBeTruthy();
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("a remote shell can still be answered when the action request dialog cannot load", async () => {
  const startedAt = Date.now();
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: sharedIdDataset("idle") },
    respondPortal: (command) =>
      command === "get_remote_access"
        ? {
            nodeId: "bk_self",
            mode: "ask",
            disabled: [],
            revision: 0,
            machines: [],
            changes: "allowed",
            unblock: false,
            auditFailed: false,
            sessions: [
              {
                id: "shell-1",
                state: "pending",
                source: "This computer",
                sourceId: "bk_self",
                target: "Machine A",
                targetId: "bk_a",
                agent: "Codex · tab 9",
                scope: "node",
                purpose: "Read the service log",
                startedAt,
                expiresAt: startedAt + 90_000,
              },
            ],
          }
        : undefined,
  });
  try {
    show(
      () => loadNodeActionRequestsDialog(moduleFailure),
      () => loadRemoteShellApprovalDialog(),
    );
    // Await its code itself: on a busy host it can outlast the query's timeout.
    await act(async () => {
      await import("@/components/layout/window-observers");
    });
    const prompt = await screen.findByRole("alertdialog", { name: "Allow one remote shell?" });
    expect(prompt.textContent).toContain("Read the service log");
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0]?.[0]).toBe("Approval requests could not load");
  } finally {
    cleanup();
    uninstallDesktopFake();
  }
});
