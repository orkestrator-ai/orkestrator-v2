import { describe, test, expect } from "bun:test";
import {
  ORKESTRATOR_WORKSPACE_ID,
  HOME_PROJECT_TOOL_NAMES,
} from "@orkestrator/protocol/coordinator";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { toNodeProjectSummary, type SummaryFreshness } from "@orkestrator/protocol/node-summaries";
import type { BackendId } from "@orkestrator/protocol/federation";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

describe("Orkestrator's project directory", () => {
  const harness = useControlMcpServerHarness();
  const key = "github.com/group/team/app";
  function setup(capabilities = ["home-projects", "home-delegation"]) {
    const project = (node: string, id: string, repo = true) =>
      toNodeProjectSummary(
        node as BackendId,
        { id, name: "App", gitUrl: repo ? "https://" + key + ".git" : undefined },
        0,
      )!;
    const selfId = "bk_self";
    const self = {
      nodeId: selfId,
      displayName: "Command",
      projects: [project(selfId, "self"), project(selfId, "other", false)],
    };
    const nodes = ["bk_first", "bk_second"].map((nodeId) => ({
      nodeId,
      view: { displayName: nodeId },
      loadedAt: 1 as number | null,
      freshness: "current" as SummaryFreshness,
      available: true,
      projects: [project(nodeId, "copy"), project(nodeId, "other", false)],
    }));
    const layout = emptyPortalLayout();
    const filter: string[] = [];
    const { overrides, server } = harness;
    overrides.set("get_node_status", () => ({ mode: "command" }));
    overrides.set("get_node_summaries", () => ({ selfId, nodes }));
    overrides.set("get_projects", () =>
      self.projects.map((p) => ({
        id: p.ref.projectId,
        name: p.name,
        gitUrl: p.repositoryHint ? "https://" + p.repositoryHint : undefined,
      })),
    );
    overrides.set("get_backend_profile", () => ({ displayName: self.displayName }));
    overrides.set("get_portal_layout", () => layout);
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        lifecycleState: "ready",
        conversations: [
          { id: "main", role: "main", mailboxIncarnationId: "box", homeMachineFilter: filter },
        ],
      },
    }));
    const { url, token } = server.issueCoordinatorCredential({
      role: "coordinator",
      projectId: ORKESTRATOR_WORKSPACE_ID,
      coordinatorId: "home",
      conversationId: "main",
      mailboxIncarnationId: "box",
      capabilities,
    });
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await rpc(url, token, "tools/call", { name, arguments: args })).body.result
        ?.structuredContent;
    return {
      url,
      token,
      self,
      nodes,
      layout,
      filter,
      call,
      resolve: () => call("resolve_project_coordinator", { key }),
    };
  }
  test("home lists only its directory and delegation tools, groups hints, separates unrelated names and prefers the command main", async () => {
    const { url, token, call, layout, nodes, self, resolve } = setup();
    layout.repositoryOrder = [nodes[1]!.projects[0]!.key, self.projects[0]!.key];
    expect(
      (await rpc(url, token, "tools/list")).body.result?.tools?.map((t) => t.name).sort(),
    ).toEqual([...HOME_PROJECT_TOOL_NAMES].sort());
    expect(
      (await rpc(url, token, "tools/call", { name: "list_projects", arguments: {} })).response
        .status,
    ).toBe(403);
    const list = await call("list_visible_projects");
    expect(list?.projects).toHaveLength(4);
    expect(list?.projects).toContainEqual({
      key,
      label: "group/team/app",
      coordinator: { nodeId: "bk_self", machine: "Command", projectId: "self", role: "main" },
    });
    expect(await resolve()).toMatchObject({
      status: "available",
      coordinator: { nodeId: "bk_self", role: "main" },
    });
    const ordinary = harness.coordinatorCredential(["discovery"]);
    expect(
      (
        await rpc(ordinary.url, ordinary.token, "tools/call", {
          name: "list_visible_projects",
          arguments: {},
        })
      ).response.status,
    ).toBe(403);
  });
  test("delegation uses only the main credential identity and the requested task", async () => {
    const { call } = setup();
    const task = { key, requestId: "req-1", instructions: "Build the importer" };
    harness.overrides.set("delegate_home_project_work", (args) => ({
      key: args.key,
      status: "delivered",
    }));
    expect(await call("delegate_project_work", task)).toEqual({ key, status: "delivered" });
    expect(harness.invocations.at(-1)).toEqual({
      command: "delegate_home_project_work",
      args: {
        coordinatorId: "home",
        conversationId: "main",
        mailboxIncarnationId: "box",
        ...task,
      },
    });
    for (const credential of [
      () => setup(["home-projects"]),
      () => harness.coordinatorCredential(["mail", "discovery"]),
    ]) {
      const { url, token } = credential();
      expect(
        (await rpc(url, token, "tools/call", { name: "delegate_project_work", arguments: task }))
          .response.status,
      ).toBe(403);
    }
  });
  test("a former main cannot keep using the directory after conversion", async () => {
    const { url, token } = setup();
    harness.overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        lifecycleState: "ready",
        conversations: [{ id: "main", role: "side", mailboxIncarnationId: "box" }],
      },
    }));
    expect((await rpc(url, token, "tools/list")).response.status).toBe(401);
  });

  test("a missing key cannot fall back to a different copy with the same label", async () => {
    const { resolve, filter, call, self } = setup();
    const standalone = self.projects[1]!.key;
    filter.push("bk_first");
    expect(await call("resolve_project_coordinator", { key: standalone })).toMatchObject({
      status: "unavailable",
    });
    expect(await resolve()).toMatchObject({ status: "available" });
    expect(await call("resolve_project_coordinator", { key: "App" })).toMatchObject({
      status: "unavailable",
    });
  });

  test("a remote summary that is not from its latest read never resolves a copy", async () => {
    const { resolve, filter, nodes } = setup();
    filter.push("bk_first", "bk_second");
    expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_first" } });
    // A failed refresh keeps the old list while still connected; the next
    // current copy in order is chosen instead, never the possibly removed one.
    for (const freshness of ["stale", "catching-up", "initializing"] as const) {
      nodes[0]!.freshness = freshness;
      expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_second" } });
    }
    nodes[0]!.freshness = "degraded";
    expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_first" } });
    nodes[0]!.freshness = "stale";
    nodes[1]!.freshness = "stale";
    expect(await resolve()).toMatchObject({ status: "unavailable" });
    expect(harness.invocations.some((i) => i.command === "invoke_on_node")).toBe(false);
  });

  test("pages past 50 visible groups and ends with nextOffset null", async () => {
    const { self, call } = setup();
    for (let index = 0; index < 51; index += 1) {
      self.projects.push(
        toNodeProjectSummary(
          "bk_self" as BackendId,
          { id: `solo-${index}`, name: `Solo ${index}` },
          index + 2,
        )!,
      );
    }
    const first = await call("list_visible_projects");
    expect(first?.projects).toHaveLength(50);
    expect(first?.nextOffset).toBe(50);
    const second = await call("list_visible_projects", { offset: 50 });
    // 55 groups: the 51 added, the shared repository and three unrelated "App"s.
    expect(second?.projects).toHaveLength(5);
    expect(second?.nextOffset).toBeNull();
    const keys = [first, second].flatMap((page) =>
      (page!.projects as Array<{ key: string }>).map((project) => project.key),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("rechecks filters, saved order, connectivity, loading and removal without a single routed request", async () => {
    const { resolve, filter, nodes, layout, self } = setup();
    filter.push("bk_first", "bk_second");
    expect(await resolve()).toMatchObject({
      coordinator: { nodeId: "bk_first", projectId: "copy", role: "main" },
    });
    layout.machineOrder = ["bk_second", "bk_first"];
    expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_second" } });
    layout.repositoryOrder = [nodes[0]!.projects[0]!.key, nodes[1]!.projects[0]!.key];
    expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_first" } });
    nodes[0]!.available = false;
    expect(await resolve()).toMatchObject({ coordinator: { nodeId: "bk_second" } });
    nodes[1]!.loadedAt = null;
    expect(await resolve()).toMatchObject({ status: "unavailable" });
    nodes[1]!.loadedAt = 2;
    filter.pop();
    expect(await resolve()).toMatchObject({ status: "unavailable" });
    filter.length = 0;
    self.projects.length = 0;
    nodes[1]!.projects.length = 0;
    expect(await resolve()).toMatchObject({ status: "unavailable" });
    expect([...new Set(harness.invocations.map((i) => i.command))].sort()).toEqual([
      "get_backend_profile",
      "get_node_status",
      "get_node_summaries",
      "get_portal_layout",
      "get_project_coordinator",
      "get_projects",
    ]);
  });
});
