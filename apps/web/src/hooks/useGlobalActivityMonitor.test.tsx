import { beforeEach, describe, expect, test } from "bun:test";
import { act } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { environmentStore } from "@/stores/environmentStore";
import { useGlobalActivityMonitor } from "./useGlobalActivityMonitor";
import { appCommandStore } from "@/test/app-command-store";

describe("backend-owned activity projection", () => {
  beforeEach(() => {
    appCommandStore(agentActivityStore).setState({
      tabStates: {},
      containerStates: {},
      containerStateUpdatedAt: {},
    });
    appCommandStore(environmentStore).setState({ environments: [] });
  });

  test("bulk replacement exactly projects the environment snapshot", () => {
    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-a",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-08-04T10:00:00.000Z",
        },
        {
          id: "env-b",
          agentActivityState: "waiting",
          agentActivityUpdatedAt: "2026-08-04T10:00:01.000Z",
        },
      ]);
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-a": "working",
      "env-b": "waiting",
    });

    appCommandStore(agentActivityStore)
      .getState()
      .replaceActivitySnapshot([
        {
          id: "env-a",
          agentActivityState: "idle",
          agentActivityUpdatedAt: "2026-08-04T10:00:02.000Z",
        },
      ]);
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-a": "idle",
    });
  });

  test("an equal snapshot keeps the store state's identity", () => {
    const store = appCommandStore(agentActivityStore);
    const snapshot = [
      {
        id: "env-a",
        agentActivityState: "working" as const,
        agentActivityUpdatedAt: "2026-08-04T10:00:00.000Z",
      },
      { id: "env-b", agentActivityState: undefined, agentActivityUpdatedAt: undefined },
    ];
    store.getState().replaceActivitySnapshot(snapshot);
    const before = store.getState();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    // Fresh objects with the same activity content, as an unrelated field change produces.
    store.getState().replaceActivitySnapshot(snapshot.map((environment) => ({ ...environment })));
    expect(store.getState()).toBe(before);
    expect(notifications).toBe(0);

    store.getState().replaceActivitySnapshot([
      {
        id: "env-a",
        agentActivityState: "working",
        agentActivityUpdatedAt: "2026-08-04T10:00:05.000Z",
      },
    ]);
    unsubscribe();
    expect(store.getState()).not.toBe(before);
    expect(store.getState().containerStateUpdatedAt).toEqual({
      "env-a": "2026-08-04T10:00:05.000Z",
    });
  });

  test("rehydrates the latest backend snapshot after the observer remounts", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-a",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-08-04T10:00:00.000Z",
        },
      ] as never,
    });
    const first = renderHookInAppCommandScope(() => useGlobalActivityMonitor());
    await act(async () => undefined);
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-a": "working",
    });

    first.unmount();
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-b",
          agentActivityState: "waiting",
          agentActivityUpdatedAt: "2026-08-04T10:01:00.000Z",
        },
      ] as never,
    });
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-a": "working",
    });

    const second = renderHookInAppCommandScope(() => useGlobalActivityMonitor());
    await act(async () => undefined);
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-b": "waiting",
    });
    second.unmount();
  });

  test("projects environment-store updates while the observer stays mounted", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-a",
          agentActivityState: "working",
          agentActivityUpdatedAt: "2026-08-04T10:00:00.000Z",
        },
      ] as never,
    });
    const observer = renderHookInAppCommandScope(() => useGlobalActivityMonitor());
    await act(async () => undefined);
    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-a": "working",
    });

    act(() => {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            id: "env-b",
            agentActivityState: "waiting",
            agentActivityUpdatedAt: "2026-08-04T10:01:00.000Z",
          },
        ] as never,
      });
    });

    expect(appCommandStore(agentActivityStore).getState().containerStates).toEqual({
      "env-b": "waiting",
    });
    observer.unmount();
  });
});
