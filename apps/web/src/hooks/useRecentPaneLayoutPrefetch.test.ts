import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import type { Environment } from "@/types";
import { act, cleanup, renderHook } from "@testing-library/react";
import { IDLE_TIMER_FALLBACK_MS } from "@/lib/idle-preload";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { environmentStore } from "@/stores/environmentStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../tests/helpers/controlled-timeout";
import {
  IDLE_PANE_LAYOUT_PREFETCH_COUNT,
  recentPaneLayoutPrefetchCandidates,
  useRecentPaneLayoutPrefetch,
} from "./useRecentPaneLayoutPrefetch";

function local(
  id: string,
  lastActivityAt: string,
  worktreePath: string | null = "/w",
): Environment {
  return {
    id,
    projectId: "project",
    name: id,
    branch: id,
    containerId: null,
    status: "running",
    createdAt: "2026-12-01T00:00:00.000Z",
    lastActivityAt,
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: worktreePath ?? undefined,
  } as Environment;
}

function container(
  id: string,
  status: Environment["status"],
  containerId: string | null,
): Environment {
  return {
    ...local(id, "2026-12-07T00:00:00.000Z"),
    environmentType: "containerized",
    worktreePath: undefined,
    containerId,
    status,
  } as Environment;
}

const key = (environmentId: string, backendId = "local") =>
  environmentKey({ backendId: backendId as BackendId, environmentId });

describe("recentPaneLayoutPrefetchCandidates", () => {
  test("takes this node's recents first, then the most recently active", () => {
    const environments = [
      local("old", "2026-12-01T00:00:00.000Z"),
      local("busy", "2026-12-07T00:00:00.000Z"),
      local("recent", "2026-11-01T00:00:00.000Z"),
      local("quiet", "2026-12-02T00:00:00.000Z"),
    ];
    expect(
      recentPaneLayoutPrefetchCandidates(
        environments,
        [key("recent"), key("busy", "other-node"), key("recent")],
        "local",
        null,
      ),
    ).toEqual(["recent", "busy", "quiet"]);
  });

  test("skips the selected environment and any whose panes would not hydrate", () => {
    const environments = [
      local("selected", "2026-12-07T00:00:00.000Z"),
      local("no-worktree", "2026-12-07T00:00:00.000Z", null),
      container("stopped", "stopped", "c1"),
      container("no-container", "running", null),
      container("running", "running", "c2"),
      local("ok", "2026-12-01T00:00:00.000Z"),
    ];
    expect(
      recentPaneLayoutPrefetchCandidates(
        environments,
        [key("selected"), key("stopped")],
        "local",
        "selected",
      ),
    ).toEqual(["running", "ok"]);
  });

  test("is bounded", () => {
    const environments = Array.from({ length: 10 }, (_, index) =>
      local(`env-${index}`, `2026-12-0${(index % 9) + 1}T00:00:00.000Z`),
    );
    expect(recentPaneLayoutPrefetchCandidates(environments, [], "local", null)).toHaveLength(
      IDLE_PANE_LAYOUT_PREFETCH_COUNT,
    );
    expect(recentPaneLayoutPrefetchCandidates(environments, [], "local", null, 0)).toEqual([]);
  });
});

describe("idle pane layout warm-up", () => {
  let windowScope: WindowScope;
  let idle: ControlledTimeout;
  let savedRecents: string[];
  let savedConnection: PropertyDescriptor | undefined;

  beforeEach(() => {
    windowScope = new WindowScope();
    idle = installControlledTimeout(IDLE_TIMER_FALLBACK_MS, { maxPending: 2 });
    savedRecents = useMachineViewStore.getState().recentKeys;
    savedConnection = Object.getOwnPropertyDescriptor(navigator, "connection");
  });

  afterEach(() => {
    cleanup();
    idle.restore();
    windowScope.dispose();
    useMachineViewStore.setState({ recentKeys: savedRecents });
    if (savedConnection) Object.defineProperty(navigator, "connection", savedConnection);
    else Reflect.deleteProperty(navigator, "connection");
  });

  function node(id: BackendId, role: "command" | "leaf") {
    const client = new FakeNodeClient({ nodeId: id, invoke: { get_pane_layout: null } });
    const scope = windowScope.open({ role, client });
    return {
      scope,
      readIds: () => client.calls("get_pane_layout").map(({ args }) => args.environmentId),
      seed: (environments: Environment[]) =>
        scope.store(environmentStore).setState({ environments }),
    };
  }

  test("waits for environments, then reads at most three only once per scoped workspace", () => {
    const command = node("bk_command" as BackendId, "command");
    const leaf = node("bk_leaf" as BackendId, "leaf");
    const make = (id: string) => local(id, "2026-12-01T00:00:00.000Z");
    useMachineViewStore.setState({
      recentKeys: [key("shared", "bk_command"), key("leaf-recent", "bk_leaf")],
    });
    const commandView = renderHook(() => useRecentPaneLayoutPrefetch(command.scope));
    renderHook(() => useRecentPaneLayoutPrefetch(leaf.scope));
    expect(idle.pendingCount()).toBe(0);
    act(() => {
      command.seed([make("x"), make("shared")]);
      leaf.seed([make("a"), make("b"), make("c"), make("shared"), make("leaf-recent")]);
    });
    expect(idle.pendingCount()).toBe(2);
    expect(leaf.readIds()).toEqual([]);
    act(() => idle.advance());
    expect(command.readIds()).toEqual(["shared", "x"]);
    expect(leaf.readIds()).toEqual(["leaf-recent", "a", "b"]);

    commandView.unmount();
    command.seed([make("new")]);
    renderHook(() => useRecentPaneLayoutPrefetch(command.scope));
    act(() => idle.advance());
    expect(command.readIds()).toEqual(["shared", "x"]);
  });

  test("reduced data use skips the idle pass", () => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    const workspace = node("bk_save" as BackendId, "leaf");
    workspace.seed([local("recent", "2026-12-01T00:00:00.000Z")]);
    renderHook(() => useRecentPaneLayoutPrefetch(workspace.scope));
    expect(idle.pendingCount()).toBe(0);
    expect(workspace.readIds()).toEqual([]);
  });

  test("unmount cancels the pending idle read, and remount can still perform it", () => {
    const workspace = node("bk_cancel" as BackendId, "leaf");
    workspace.seed([local("recent", "2026-12-01T00:00:00.000Z")]);
    const view = renderHook(() => useRecentPaneLayoutPrefetch(workspace.scope));
    expect(idle.pendingCount()).toBe(1);
    view.unmount();
    act(() => idle.advance());
    expect(workspace.readIds()).toEqual([]);
    renderHook(() => useRecentPaneLayoutPrefetch(workspace.scope));
    act(() => idle.advance());
    expect(workspace.readIds()).toEqual(["recent"]);
  });
});
