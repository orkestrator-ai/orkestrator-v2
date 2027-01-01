import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { lazy, Suspense, type ComponentType } from "react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { invoke } from "@/lib/native/backend";
import { mockToastError } from "../../../../tests/mocks/sonner";
import { loadApprovalDialogs, loadNodeSshPromptDialog } from "./window-view-loaders";

const api = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  api.mockReset();
  api.mockImplementation(() => Promise.resolve());
});

function show(load: () => Promise<{ default: ComponentType }>) {
  const Dialogs = lazy(() => load());
  render(
    <FederationProvider>
      <p>Shell</p>
      <Suspense fallback={null}>
        <Dialogs />
      </Suspense>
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
    return loadApprovalDialogs();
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
  show(() =>
    loadApprovalDialogs(() =>
      Promise.reject(new Error("Failed to fetch dynamically imported module")),
    ),
  );
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
  expect(mockToastError.mock.calls[0]).toEqual([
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
