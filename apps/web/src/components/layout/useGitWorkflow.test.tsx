/**
 * The toolbar's backend-started Git workflows on a node scope: an older node
 * without the workflow commands, another client's reservation, exact-key
 * recovery after a lost reply, and the snapshot poll's lifetime.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { useGitWorkflow } from "./useGitWorkflow";

const ENV = "env-1";

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    canStart: true,
    busy: false,
    installationId: "install-1",
    namespace: "ns-1",
    operation: null,
    ...overrides,
  };
}

function operation(overrides: Record<string, unknown> = {}) {
  return {
    operationId: "op-1",
    revision: 1,
    stage: "executing",
    state: "running",
    tabId: "agent-job-1",
    dispatch: "accepted",
    execution: null,
    failure: null,
    queued: false,
    completionActionArmed: null,
    actions: ["refresh", "inspect"],
    ...overrides,
  };
}

let client: FakeNodeClient;
let windowScope: WindowScope;
let scope: NodeScope;
const settled = mock((_tabId?: string) => undefined);
const failed = mock(() => undefined);
const begin = () => ({ settled, failed });

function reads() {
  return client.invocations.filter((call) => call.command === "get_git_workflow");
}

function render() {
  return renderHook(() => useGitWorkflow(scope, ENV, begin));
}

describe("useGitWorkflow", () => {
  beforeEach(() => {
    client = new FakeNodeClient({ nodeId: "bk_git-workflow-node" as BackendId });
    windowScope = new WindowScope();
    scope = windowScope.open({ role: "leaf", client });
    settled.mockClear();
    failed.mockClear();
  });
  afterEach(() => {
    cleanup();
    windowScope.dispose();
  });

  test("a node without the workflow commands says it needs an update", async () => {
    for (const command of ["get_git_workflow", "start_git_workflow"]) {
      client.respond(command, async () => {
        throw new Error(unknownBackendCommandMessage(command));
      });
    }
    const { result } = render();
    await waitFor(() => expect(result.current.gitWorkflowsUnsupported).toBe(true));
    let error: unknown;
    await act(async () => {
      error = await result.current.launchGitWorkflow("pr.push", "Push").catch((e) => e);
    });
    expect(String(error)).toContain("Update the node");
    expect(failed).toHaveBeenCalledTimes(1);
    expect(client.invocations.some((call) => call.command === "start_git_workflow")).toBe(false);
  });

  test("another client's Create PR reservation keeps Create PR pending", async () => {
    client.respond("get_git_workflow", snapshot({ canStart: false, busy: true }));
    const { result } = render();
    await waitFor(() => expect(result.current.createPrLaunchPending).toBe(true));
    // An own run whose turn ended is not polled and does not hold it.
    client.respond(
      "get_git_workflow",
      snapshot({ operation: operation({ state: "unknown", actions: ["start", "inspect"] }) }),
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.createPrLaunchPending).toBe(false));
  });

  test("focus and reconnect re-read while mounted; nothing reads after unmount", async () => {
    client.respond("get_git_workflow", snapshot());
    const { unmount } = render();
    await waitFor(() => expect(reads().length).toBe(1));
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(reads().length).toBe(2));
    const removed = spyOn(window, "removeEventListener");
    try {
      unmount();
      // Unmounting stops the poll's own listeners (and its timer with them).
      const events = removed.mock.calls.map(([event]) => event);
      expect(events).toContain("focus");
      expect(events).toContain("online");
    } finally {
      removed.mockRestore();
    }
  });

  test("a lost start reply recovers only its own request", async () => {
    client.respond("get_git_workflow", (args: Readonly<Record<string, unknown>>) =>
      args.requestId ? snapshot({ operation: operation() }) : snapshot(),
    );
    client.respond("start_git_workflow", async () => {
      throw new Error("Gateway disconnected");
    });
    const { result } = render();
    let job: unknown;
    await act(async () => {
      job = await result.current.launchGitWorkflow("pr.push", "Push");
    });
    expect(job).toMatchObject({ operationId: "op-1" });
    expect(settled).toHaveBeenCalledWith("agent-job-1");
    const starts = client.invocations.filter((call) => call.command === "start_git_workflow");
    expect(starts).toHaveLength(1);
    const exact = reads().find((call) => call.args.requestId);
    expect(exact?.args.requestId).toBe(starts[0]!.args.requestId);
  });

  test.each([
    ["missing", null],
    ["from another installation", snapshot({ installationId: "other", operation: operation() })],
    ["failed", snapshot({ operation: operation({ state: "failed", dispatch: "rejected" }) })],
  ])("a lost start reply whose own request is %s reports the failure", async (_name, exact) => {
    client.respond("get_git_workflow", (args: Readonly<Record<string, unknown>>) =>
      args.requestId ? (exact ?? snapshot()) : snapshot(),
    );
    client.respond("start_git_workflow", async () => {
      throw new Error("Gateway disconnected");
    });
    const { result } = render();
    let error: unknown;
    await act(async () => {
      error = await result.current.launchGitWorkflow("pr.push", "Push").catch((e) => e);
    });
    expect(String(error)).toContain("Gateway disconnected");
    expect(failed).toHaveBeenCalledTimes(1);
    expect(client.invocations.filter((call) => call.command === "start_git_workflow")).toHaveLength(
      1,
    );
  });

  test("a node that disconnects mid-launch starts nothing", async () => {
    let release!: () => void;
    client.respond("get_git_workflow", (args: Readonly<Record<string, unknown>>) =>
      args.workflow === "pr.push"
        ? new Promise((resolve) => {
            release = () => resolve(snapshot());
          })
        : snapshot(),
    );
    client.respond("start_git_workflow", snapshot({ operation: operation() }));
    const { result } = render();
    let launch!: Promise<unknown>;
    act(() => {
      launch = result.current.launchGitWorkflow("pr.push", "Push").catch((e) => e);
    });
    await waitFor(() => expect(release).toBeDefined());
    windowScope.dispose();
    release();
    expect(String(await launch)).toContain("disconnected");
    expect(client.invocations.some((call) => call.command === "start_git_workflow")).toBe(false);
  });
});
