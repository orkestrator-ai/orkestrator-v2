import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { useUnreadEnvironmentSync } from "@/hooks/useUnreadEnvironmentSync";
import { environmentStore } from "@/stores/environmentStore";
import { uiStore } from "@/stores/uiStore";
import * as backend from "@/lib/backend";
import type { Environment } from "@/types";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { mockToast, resetSonnerMocks } from "../../mocks/sonner";

const setEnvironmentUnreadMock = mock<typeof backend.setEnvironmentUnread>(
  async (_environmentId: string, _unread: boolean, _expectedLastActivityAt?: string | null) =>
    ({}) as Environment,
);

mock.module("@/lib/backend", () => ({
  ...backend,
  setEnvironmentUnread: setEnvironmentUnreadMock,
}));

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "env",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    ...overrides,
  };
}

beforeEach(() => {
  setEnvironmentUnreadMock.mockClear();
  appCommandStore(environmentStore).setState({ environments: [], isLoading: false, error: null });
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
});

afterEach(() => {
  resetSonnerMocks();
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
});

describe("useUnreadEnvironmentSync", () => {
  // First in the file: the message's code has not been loaded yet.
  test("the first message loads its code and still tells what was unread on opening", async () => {
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true, unreadReason: "agent_finished" })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    renderHookInAppCommandScope(() => useUnreadEnvironmentSync());

    // Clearing the badge does not wait for the message.
    expect(setEnvironmentUnreadMock).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalled();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast.mock.calls[0]?.[0]).toBe("Agent finished");
  });

  test("clears the badge in the backend when the unread environment is opened", async () => {
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    expect(setEnvironmentUnreadMock).toHaveBeenCalledWith("env-1", false, null);
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.hasUnreadWork,
    ).toBe(false);
  });

  test("does nothing for an environment that is already read", async () => {
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: false })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    expect(setEnvironmentUnreadMock).not.toHaveBeenCalled();
  });

  test("does not clear an unread environment that is not the selected one", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        environment({ id: "env-1", hasUnreadWork: false }),
        environment({ id: "env-2", hasUnreadWork: true }),
      ],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    expect(setEnvironmentUnreadMock).not.toHaveBeenCalled();
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-2")?.hasUnreadWork,
    ).toBe(true);
  });

  test("clears again when the selection moves to another unread environment", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        environment({ id: "env-1", hasUnreadWork: true }),
        environment({ id: "env-2", hasUnreadWork: true }),
      ],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });
    await act(async () => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-2" });
    });

    expect(setEnvironmentUnreadMock.mock.calls.map(([id]) => id)).toEqual(["env-1", "env-2"]);
  });

  test("clears an environment that becomes unread while it is already open", async () => {
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: false })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });
    expect(setEnvironmentUnreadMock).not.toHaveBeenCalled();

    // Another client marked it unread; this one is looking at it, so it is read.
    await act(async () => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-1", { hasUnreadWork: true });
    });

    expect(setEnvironmentUnreadMock).toHaveBeenCalledWith("env-1", false, null);
  });

  test("does nothing when no environment is selected", async () => {
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true })],
    });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    expect(setEnvironmentUnreadMock).not.toHaveBeenCalled();
  });

  test("keeps the optimistic clear when the backend write fails", async () => {
    setEnvironmentUnreadMock.mockImplementationOnce(async () => {
      throw new Error("gateway is down");
    });
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
      await Promise.resolve();
    });

    // The badge must not flicker back on for the client that is looking at it.
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.hasUnreadWork,
    ).toBe(false);
  });

  test("guards the clear with the activity token observed before the write", async () => {
    const lastActivityAt = "2026-07-23T10:00:00.000Z";
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true, lastActivityAt })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    expect(setEnvironmentUnreadMock).toHaveBeenCalledWith("env-1", false, lastActivityAt);
  });

  test("does not let a delayed clear response overwrite a newer completion", async () => {
    const observedAt = "2026-07-23T10:00:00.000Z";
    const completedAt = "2026-07-23T10:00:01.000Z";
    let resolveClear!: (environment: Environment) => void;
    setEnvironmentUnreadMock.mockImplementationOnce(
      () =>
        new Promise<Environment>((resolve) => {
          resolveClear = resolve;
        }),
    );
    appCommandStore(environmentStore).setState({
      environments: [environment({ hasUnreadWork: true, lastActivityAt: observedAt })],
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });

    await act(async () => {
      renderHookInAppCommandScope(() => useUnreadEnvironmentSync());
    });

    // The user navigates away before newer work completes. The original clear
    // is still in flight and must not erase the new unread badge.
    await act(async () => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
      appCommandStore(environmentStore).getState().updateEnvironment("env-1", {
        hasUnreadWork: true,
        lastActivityAt: completedAt,
      });
      resolveClear(
        environment({
          hasUnreadWork: true,
          lastActivityAt: completedAt,
        }),
      );
      await Promise.resolve();
    });

    expect(appCommandStore(environmentStore).getState().getEnvironmentById("env-1")).toMatchObject({
      hasUnreadWork: true,
      lastActivityAt: completedAt,
    });
  });
});
