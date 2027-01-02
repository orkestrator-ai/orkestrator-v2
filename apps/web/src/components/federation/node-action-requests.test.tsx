import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { listen } from "@/lib/native/events";
import { invoke } from "@/lib/native/backend";
import { FederationProvider } from "./FederationProvider";
import { RootChangesApprovalDialog } from "./RootChangesApprovalDialog";
import type { NodeActionRequestView } from "@/lib/portal/portal-store";
import {
  mockToastError,
  mockToastLoading,
  mockToastSuccess,
} from "../../../../../tests/mocks/sonner";
import {
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
  NodeActionRequestsDialog,
} from "./NodeActionRequestsDialog";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const listenMock = listen as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  listenMock.mockReset();
  listenMock.mockImplementation(() => Promise.resolve(() => {}));
});

/** Tick the box, then press the main button: the two clicks of a deletion. */
function confirmDeletion() {
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: /^Delete \d+ environments?$/ }));
}

describe("an answered request does not hold the app while it runs", () => {
  const deletion = (requestId: string, environmentName: string) => ({
    requestId,
    kind: "delete-environment",
    targets: [
      { nodeId: "bk_self", nodeName: "this node", environmentId: requestId, environmentName },
    ],
    state: "pending",
  });

  test("the dialog closes on Delete; a toast follows the deletion to its end", async () => {
    let pending = [deletion("req-slow", "db-rationalization")];
    let finish: (value: unknown) => void = () => {};
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "list_node_action_requests") return pending;
      if (command === "resolve_node_action_request") {
        // The backend stops listing an approved request before it runs it.
        pending = [];
        return new Promise((resolve) => {
          finish = () => resolve({ ...args, state: "executed", result: { message: "Deleted." } });
        });
      }
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    await screen.findByTestId("deletion-requests");
    confirmDeletion();
    // Closed while the deletion is still running.
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
    expect(mockToastLoading.mock.calls[0]?.[0]).toBe("Deleting 1 environment…");
    expect(mockToastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(pending).toEqual([]));
    await act(async () => finish(undefined));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
    expect(mockToastSuccess.mock.calls[0]).toEqual([
      "Deleted 1 environment.",
      { id: "toast-id", description: undefined },
    ]);
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
  });

  test("an approval that could not execute replaces the progress toast with the reason", async () => {
    let pending = [deletion("req-warning", "busy-worker")];
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "list_node_action_requests") return pending;
      if (command === "resolve_node_action_request") {
        pending = [];
        return { state: "failed", result: { message: "Environment is busy." } };
      }
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    await screen.findByTestId("deletion-requests");
    confirmDeletion();
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(mockToastError.mock.calls[0]).toMatchObject([
      "Deleted 0 of 1 environment",
      { id: "toast-id", description: "“busy-worker” (this node): Environment is busy." },
    ]);
    expect(mockToastLoading).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  test("a request that could not be resolved comes back so the user can retry", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "list_node_action_requests") return [deletion("req-fail", "keep-me")];
      if (command === "resolve_node_action_request") throw new Error("backend unreachable");
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    await screen.findByTestId("deletion-requests");
    confirmDeletion();
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(mockToastError.mock.calls[0]?.[1]).toMatchObject({
      id: "toast-id",
      description: "“keep-me” (this node): not confirmed. backend unreachable",
    });
    expect((await screen.findByTestId("deletion-requests")).textContent).toContain("keep-me");
    expect(screen.getByRole("checkbox").getAttribute("data-state")).toBe("unchecked");
  });

  test("a late failure preserves file selections in the active approval and queues a retry", async () => {
    const firstDecision = Promise.withResolvers<unknown>();
    const resolved: unknown[] = [];
    let pending = [deletion("req-a", "first"), rootRequest];
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "list_node_action_requests") return pending;
      if (command === "list_project_root_changes") {
        return {
          files: [
            { path: "a.ts", status: "modified" },
            { path: "b.ts", status: "modified" },
          ],
        };
      }
      if (command === "resolve_node_action_request") {
        resolved.push(args);
        if (args.requestId === "req-a") return firstDecision.promise;
        pending = pending.filter((entry) => entry.requestId !== args.requestId);
        return { state: "executed" };
      }
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    await screen.findByTestId("deletion-requests");
    confirmDeletion();
    fireEvent.click(await screen.findByRole("checkbox", { name: "b.ts" }));
    await act(async () => firstDecision.reject(new Error("backend unreachable")));
    expect(screen.getByRole("checkbox", { name: "b.ts" }).getAttribute("data-state")).toBe(
      "checked",
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply 2 files" }));
    expect(resolved).toEqual([
      // A deletion is answered early and then followed; the other kinds are not.
      { requestId: "req-a", decision: "approve", detach: true },
      {
        requestId: rootRequest.requestId,
        decision: "approve",
        approval: { paths: ["a.ts", "b.ts"] },
      },
    ]);
    expect((await screen.findByTestId("deletion-requests")).textContent).toContain("first");
  });

  test("a lost decision reply keeps an accepted deletion hidden until its real outcome is read", async () => {
    const refreshRead = Promise.withResolvers<unknown>();
    const decision = Promise.withResolvers<unknown>();
    const firstPending = [deletion("req-accepted", "already-deleting")];
    let list = (_requestId?: unknown) => Promise.resolve<unknown>(firstPending);
    let decisions = 0;
    // The popup and the approval each listen for changes.
    const onChanged = new Set<(event: { payload: unknown }) => void>();
    listenMock.mockImplementation(
      async (event: string, handler: (event: { payload: unknown }) => void) => {
        if (event !== NODE_ACTION_REQUESTS_CHANGED_EVENT) return () => {};
        onChanged.add(handler);
        return () => onChanged.delete(handler);
      },
    );
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "list_node_action_requests") return list(args?.requestId);
      if (command === "resolve_node_action_request") {
        decisions++;
        return decision.promise;
      }
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    await screen.findByTestId("deletion-requests");
    confirmDeletion();
    let followed = 0;
    list = (requestId) => {
      if (requestId) followed++;
      return refreshRead.promise;
    };
    await act(async () => decision.reject(new Error("connection dropped")));
    await waitFor(() => expect(followed).toBeGreaterThan(0));
    // Nobody knows yet whether the approval arrived, so nothing is reported.
    expect(mockToastError).not.toHaveBeenCalled();
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
    await act(async () => refreshRead.reject(new Error("still disconnected")));
    expect(mockToastError).not.toHaveBeenCalled();
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);

    // It had arrived, and has ended: no longer pending, and recorded as executed.
    list = async (requestId) =>
      requestId ? firstPending.map((entry) => ({ ...entry, state: "executed" })) : [];
    await act(async () => {
      for (const handler of Array.from(onChanged)) handler({ payload: undefined });
    });
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
    expect(mockToastSuccess.mock.calls[0]?.[0]).toBe("Deleted 1 environment.");
    expect(mockToastError).not.toHaveBeenCalled();
    expect(decisions).toBe(1);
    expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
  });
});

test("pending coordinator approvals appear after stream resync without remount", async () => {
  const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
  listenMock.mockImplementation(
    async (event: string, handler: (event: { payload: unknown }) => void) => {
      const listeners = handlers.get(event) ?? new Set();
      listeners.add(handler);
      handlers.set(event, listeners);
      return () => listeners.delete(handler);
    },
  );
  let pending = false;
  invokeMock.mockImplementation(async (command: string) =>
    command === "list_node_action_requests"
      ? pending
        ? [
            {
              requestId: "late",
              kind: "delete-environment",
              targets: [{ nodeId: "bk_leaf", nodeName: "Leaf", environmentId: "e" }],
              state: "pending",
            },
          ]
        : []
      : undefined,
  );
  render(
    <FederationProvider>
      <NodeActionRequestsDialog />
    </FederationProvider>,
  );
  await waitFor(() => expect(handlers.has("native-event-stream-connected")).toBe(true));
  pending = true;
  await act(async () => {
    for (const handler of handlers.get("native-event-stream-connected") ?? [])
      handler({ payload: undefined });
  });
  expect((await screen.findByTestId("deletion-requests")).textContent).toContain("Leaf");
});

describe("the user picks which uncommitted changes a coordinator's worker gets", () => {
  test("lists the checkout's changes, pre-ticks the suggestion, and approves only the picked files", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    let pending = [
      {
        requestId: "req-changes",
        kind: "apply-root-changes",
        targets: [
          {
            nodeId: "bk_self",
            nodeName: "this machine",
            environmentId: "worker-1",
            environmentName: "auth-fix",
            projectId: "project-1",
            files: ["src/a.ts", "src/gone.ts"],
          },
        ],
        reason: "Start from my edits",
        requestedBy: { projectId: "project-1" },
        state: "pending",
      },
    ];
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "list_node_action_requests") return pending;
      if (command === "list_project_root_changes") {
        expect(args).toEqual({ projectId: "project-1" });
        return {
          files: [
            { path: "src/a.ts", status: "modified" },
            { path: "src/b.ts", status: "untracked" },
            { path: "old.ts", status: "deleted" },
          ],
          truncated: false,
          conflicts: 0,
          headCommit: "a".repeat(40),
        };
      }
      if (command === "resolve_node_action_request") {
        resolved.push(args);
        pending = [];
        return { ...args, state: "executed", result: { code: "applied", message: "Applied." } };
      }
      return undefined;
    });
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    const dialog = await screen.findByTestId("root-changes-request");
    expect(dialog.textContent).toContain("Apply uncommitted changes to “auth-fix”?");
    expect(dialog.textContent).toContain("Start from my edits");
    await screen.findByRole("checkbox", { name: "src/b.ts" });
    // The suggestion that is still changed starts ticked; the vanished one is ignored.
    expect(screen.getByRole("checkbox", { name: "src/a.ts" }).getAttribute("data-state")).toBe(
      "checked",
    );
    expect(screen.getByRole("checkbox", { name: "src/b.ts" }).getAttribute("data-state")).toBe(
      "unchecked",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "old.ts" }));
    });
    expect(resolved).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Apply 2 files" }));
    await waitFor(() =>
      expect(resolved).toEqual([
        {
          requestId: "req-changes",
          decision: "approve",
          approval: { paths: ["src/a.ts", "old.ts"] },
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByTestId("root-changes-request") === null).toBe(true));
  });

  test("a worker on another node is named with its node; the files are still this checkout's", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "list_project_root_changes") {
        // The picker lists this node's checkout, never the leaf's copy.
        expect(args).toEqual({ projectId: "project-1" });
        return {
          files: [{ path: "src/a.ts", status: "modified" }],
          truncated: false,
          conflicts: 0,
          headCommit: "a".repeat(40),
        };
      }
      if (command === "resolve_node_action_request") {
        resolved.push(args);
        return { ...args, state: "executed", result: { code: "applied", message: "Applied." } };
      }
      return undefined;
    });
    render(
      <RootChangesApprovalDialog
        request={
          {
            requestId: "req-remote",
            kind: "apply-root-changes",
            state: "pending",
            targets: [
              {
                nodeId: "bk_leaf",
                nodeName: "Build box",
                environmentId: "worker-9",
                environmentName: "auth-fix",
                projectId: "project-1",
                nodeProjectId: "leaf-project-1",
                files: ["src/a.ts"],
              },
            ],
            requestedBy: { projectId: "project-1" },
          } as NodeActionRequestView
        }
        onSettled={() => {}}
      />,
    );
    const dialog = await screen.findByTestId("root-changes-request");
    expect(dialog.textContent).toContain("Apply uncommitted changes to “auth-fix” on Build box?");
    expect(dialog.textContent).toContain("The worker is on Build box");
    expect(dialog.textContent).toContain("up to 16 MiB");
    await screen.findByRole("checkbox", { name: "src/a.ts" });
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 file" }));
    await waitFor(() =>
      expect(resolved).toEqual([
        { requestId: "req-remote", decision: "approve", approval: { paths: ["src/a.ts"] } },
      ]),
    );
  });
});

const rootRequest = {
  requestId: "root-approval",
  kind: "apply-root-changes",
  state: "pending",
  targets: [
    {
      nodeId: "self",
      nodeName: "Self",
      environmentId: "worker",
      projectId: "project",
      files: ["a.ts"],
    },
  ],
  requestedBy: {
    projectId: "project",
    coordinatorEnvironmentId: "coordinator:c:v",
    coordinatorTabId: "c",
  },
} as NodeActionRequestView;

// The over-limit case needs 501 rows, each a Radix checkbox, rendered three
// times (listing, Select all, Clear). That synchronous React and DOM work takes
// three to five seconds alone on a loaded host, against Bun's five-second
// default, so it carries its own budget (case 2402). Waiting for the last row
// by its aria-label rather than by role also matters: every `*ByRole` poll
// computes the accessible name and visibility of all 501 checkboxes (about
// 350 ms each), so `findByRole` there cost over two seconds on its own.
const OVER_LIMIT_BUDGET_MS = 30_000;

for (const state of ["listing-error", "empty", "conflicts", "over-limit"]) {
  const budget = state === "over-limit" ? OVER_LIMIT_BUDGET_MS : undefined;
  test(
    `root-change approval handles ${state} and still permits rejection`,
    async () => {
      const resolved: Array<Record<string, unknown>> = [];
      const settled = mock(() => {});
      invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === "list_project_root_changes") {
          if (state === "listing-error") throw new Error("Checkout is unavailable");
          return {
            files:
              state === "empty"
                ? []
                : state === "over-limit"
                  ? Array.from({ length: 501 }, (_, i) => ({
                      path: `file-${i}.ts`,
                      status: "modified",
                    }))
                  : [{ path: "a.ts", status: "modified" }],
            conflicts: state === "conflicts" ? 2 : 0,
            truncated: state === "conflicts",
            headCommit: "a".repeat(40),
          };
        }
        if (command === "resolve_node_action_request") {
          resolved.push(args);
          return { ...rootRequest, state: "rejected" };
        }
        return undefined;
      });
      render(<RootChangesApprovalDialog request={rootRequest} onSettled={settled} />);
      if (state === "listing-error") await screen.findByText("Checkout is unavailable");
      else if (state === "empty")
        await screen.findByText("The checkout has no uncommitted changes now.");
      else if (state === "conflicts") {
        await screen.findByText("2 conflicted files are left out.");
        expect(screen.getByText("Only the first 1 changed files are listed.")).toBeTruthy();
      } else {
        expect((await screen.findByLabelText("file-500.ts")).getAttribute("role")).toBe("checkbox");
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await screen.findByText("Pick at most 500 files.");
        expect(
          (screen.getByRole("button", { name: "Apply 501 files" }) as HTMLButtonElement).disabled,
        ).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(
          (screen.getByRole("button", { name: "Apply 0 files" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      }
      if (state === "listing-error" || state === "empty")
        expect(
          (screen.getByRole("button", { name: "Apply 0 files" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      expect(resolved).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Reject" }));
      await waitFor(() =>
        expect(resolved).toEqual([{ requestId: "root-approval", decision: "reject" }]),
      );
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    },
    budget,
  );
}

for (const outcome of ["rejected", "failed", "error"])
  test(`root-change approval handles ${outcome} resolution`, async () => {
    const settled = mock(() => {});
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "list_project_root_changes")
        return {
          files: [{ path: "a.ts", status: "modified" }],
          conflicts: 0,
          truncated: false,
          headCommit: "a".repeat(40),
        };
      if (command === "resolve_node_action_request") {
        if (outcome === "error") throw new Error("Connection lost");
        return { ...rootRequest, state: outcome, result: { message: "Not applied" } };
      }
    });
    render(<RootChangesApprovalDialog request={rootRequest} onSettled={settled} />);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Apply 1 file" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 file" }));
    await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(
      (screen.getByRole("button", { name: "Apply 1 file" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

test("an account switch names the machine, the provider and the account, and says what it bills", async () => {
  const resolved: Array<Record<string, unknown>> = [];
  let pending = [
    {
      requestId: "req-switch",
      kind: "switch-agent-account",
      targets: [
        {
          nodeId: "bk_self",
          nodeName: "this machine",
          platform: "claude",
          accountId: "acct-work",
          accountLabel: "Work (work@example.com)",
        },
      ],
      reason: "Switch to an account with usage left when the limit is hit.",
      state: "pending",
    },
  ];
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "list_node_action_requests") return pending;
    if (command === "resolve_node_action_request") {
      resolved.push(args);
      pending = [];
      return { ...args, state: "executed", result: { code: "switched", message: "Switched." } };
    }
    return undefined;
  });
  render(
    <FederationProvider>
      <NodeActionRequestsDialog />
    </FederationProvider>,
  );
  const dialog = await screen.findByTestId("node-action-request");
  expect(dialog.textContent).toContain(
    "Switch the active Claude account on this machine to “Work (work@example.com)”?",
  );
  expect(dialog.textContent).toContain("billed to");
  expect(dialog.textContent).toContain("Switch to an account with usage left");
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(resolved).toEqual([{ requestId: "req-switch", decision: "approve" }]));
});

test("an account switch past the standing permission's limit says why it asks", async () => {
  invokeMock.mockImplementation(async (command: string) =>
    command === "list_node_action_requests"
      ? [
          {
            requestId: "req-over",
            kind: "switch-agent-account",
            targets: [
              {
                nodeId: "bk_birch",
                nodeName: "birch",
                platform: "claude",
                accountId: "acct-work",
                accountLabel: "Work",
              },
            ],
            reason: "Limit soon.",
            askedBecause:
              "Coordinators already switched the active Claude account on birch 3 times in the last 60 minutes, the most Settings allows without asking.",
            state: "pending",
          },
        ]
      : undefined,
  );
  render(
    <FederationProvider>
      <NodeActionRequestsDialog />
    </FederationProvider>,
  );
  const dialog = await screen.findByTestId("node-action-request");
  expect(dialog.textContent).toContain(
    "You are asked because: Coordinators already switched the active Claude account on birch 3 times",
  );
});

describe("the user approves a coordinator's message to the project home", () => {
  const homeRequest = {
    requestId: "home-req",
    kind: "message-project-home",
    targets: [
      {
        nodeId: "bk_self",
        nodeName: "this machine",
        environmentId: "home",
        environmentName: "web",
      },
    ],
    reason: "The user asked for their own checkout to be rebased.",
    projectHomeMessage: {
      mailRequestId: "home-1",
      subject: "Rebase",
      body: "Rebase the checkout on origin/main.",
    },
    state: "pending",
  };

  for (const [button, decision] of [
    ["Approve and send", "approve"],
    ["Decline", "reject"],
  ] as const) {
    test(`shows the message and the reason; ${button} resolves ${decision}`, async () => {
      const resolved: Array<Record<string, unknown>> = [];
      invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === "list_node_action_requests") return resolved.length ? [] : [homeRequest];
        if (command === "resolve_node_action_request") {
          resolved.push(args);
          return {
            ...homeRequest,
            state: decision === "approve" ? "executed" : "rejected",
            result: { code: "sent", message: "Sent." },
          };
        }
        return undefined;
      });
      render(
        <FederationProvider>
          <NodeActionRequestsDialog />
        </FederationProvider>,
      );
      const dialog = await screen.findByTestId("project-home-message-request");
      expect(dialog.textContent).toContain("project home “web”");
      expect(screen.getByTestId("project-home-message-body").textContent).toBe(
        "Rebase the checkout on origin/main.",
      );
      expect(screen.getByTestId("project-home-reason").textContent).toBe(
        "The user asked for their own checkout to be rebased.",
      );
      expect(resolved).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(resolved).toEqual([{ requestId: "home-req", decision }]));
      await waitFor(() =>
        expect(screen.queryByTestId("project-home-message-request") === null).toBe(true),
      );
    });
  }
});

describe("the user confirms a restart that interrupts work", () => {
  const impact = {
    workingAgents: 2,
    waitingAgents: 0,
    activePipelines: 1,
    terminals: 0,
    hostServers: 1,
    measuredAt: "t",
  };
  const restart = {
    requestId: "restart-req",
    kind: "restart-machines",
    targets: [
      { nodeId: "bk_leaf", nodeName: "Build box" },
      { nodeId: "bk_self", nodeName: "Desk" },
    ],
    machineRestarts: {
      machines: [
        { nodeId: "bk_leaf", state: "waiting", now: true, impact },
        { nodeId: "bk_self", state: "waiting", now: true, impact: null },
      ],
    },
    state: "pending",
  };

  for (const [button, decision] of [
    ["Restart now", "approve"],
    ["Do not restart", "reject"],
  ] as const) {
    test(`names each machine and its work; ${button} resolves ${decision}`, async () => {
      const resolved: Array<Record<string, unknown>> = [];
      invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === "list_node_action_requests") return resolved.length ? [] : [restart];
        if (command === "resolve_node_action_request") {
          resolved.push(args);
          return { ...restart, state: decision === "approve" ? "approved" : "rejected" };
        }
        return undefined;
      });
      render(
        <FederationProvider>
          <NodeActionRequestsDialog />
        </FederationProvider>,
      );
      const dialog = await screen.findByTestId("machine-restart-request");
      expect(dialog.textContent).toContain("Restart Orkestrator now on 2 machines?");
      expect(dialog.textContent).toContain(
        "Build pipelines go on afterwards; other agents stay interrupted until you send them a message.",
      );
      expect(
        [...dialog.querySelectorAll("li")].map((item) =>
          [...item.querySelectorAll("p")].map((line) => line.textContent),
        ),
      ).toEqual([
        ["Build box", "2 agents working · 1 build pipeline · 1 host server (it restarts too)"],
        ["Desk", "What runs there could not be read. Work may be running."],
      ]);
      expect(resolved).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(resolved).toEqual([{ requestId: "restart-req", decision }]));
      await waitFor(() =>
        expect(screen.queryByTestId("machine-restart-request") === null).toBe(true),
      );
      // Under way is not a failure: the coordinator reports the outcome later.
      expect(mockToastSuccess).toHaveBeenCalledTimes(decision === "approve" ? 1 : 0);
    });
  }
});
