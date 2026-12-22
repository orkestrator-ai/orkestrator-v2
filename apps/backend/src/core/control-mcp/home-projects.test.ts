import { describe, test, expect } from "bun:test";
import {
  ORKESTRATOR_WORKSPACE_ID,
  HOME_PROJECT_TOOL_NAMES,
} from "@orkestrator/protocol/coordinator";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { toNodeProjectSummary, type SummaryFreshness } from "@orkestrator/protocol/node-summaries";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ControlMcpInvoker, InvokeOptions } from "../control-shared-actions.js";
import { createProjectStatusReader } from "./home-status.js";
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
        projectId: ORKESTRATOR_WORKSPACE_ID,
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
  test("home lists only its directory, status and delegation tools, groups hints, separates unrelated names and prefers the command main", async () => {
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
  test("only the home delegation capability can follow, acknowledge and answer work in its own conversation", async () => {
    const { call } = setup();
    for (const [name, command, args] of [
      ["list_delegated_work", "list_home_project_work", { offset: 0 }],
      ["ack_project_update", "ack_home_project_update", { messageId: "question-1" }],
      [
        "answer_project_question",
        "answer_home_project_question",
        { questionId: "question-1", body: "Use CSV" },
      ],
    ] as const) {
      harness.overrides.set(command, () => ({ ok: true }));
      expect(await call(name, args)).toEqual({ ok: true });
      expect(harness.invocations.at(-1)).toEqual({
        command,
        args: {
          ...args,
          coordinatorId: "home",
          conversationId: "main",
          mailboxIncarnationId: "box",
        },
      });
    }
    const { url, token } = setup(["home-projects"]);
    for (const name of [
      "list_delegated_work",
      "ack_project_update",
      "answer_project_question",
      "report_project_work",
    ])
      expect((await rpc(url, token, "tools/call", { name, arguments: {} })).response.status).toBe(
        403,
      );
  });
  test("status questions go out under the main credential's identity, and an unconfirmed one is never reported as sent", async () => {
    const { call } = setup();
    const { overrides, invocations } = harness;
    const identity = { coordinatorId: "home", conversationId: "main", mailboxIncarnationId: "box" };
    const ask = { requestId: "s1", question: "Anything blocked?", scope: "named", keys: [key] };
    overrides.set("ask_home_project_status", () => ({ requestId: "s1", asked: 1 }));
    expect(await call("ask_project_status", ask)).toEqual({ requestId: "s1", asked: 1 });
    expect(invocations.at(-1)).toEqual({
      command: "ask_home_project_status",
      args: { ...identity, ...ask },
    });
    overrides.set("ask_home_project_status", () => {
      throw new Error("connection lost with secret detail");
    });
    const lost = await call("ask_project_status", ask);
    expect(lost).toMatchObject({ requestId: "s1", status: "unconfirmed" });
    expect(JSON.stringify(lost)).not.toContain("secret detail");
    overrides.set("get_home_status_update", () => ({ requestId: "s1", replies: [] }));
    expect(await call("get_status_update")).toEqual({ requestId: "s1", replies: [] });
    expect(invocations.at(-1)).toEqual({
      command: "get_home_status_update",
      args: { ...identity, offset: 0 },
    });
    // Reading the directory alone gives neither.
    const { url, token } = setup(["home-projects"]);
    for (const name of ["ask_project_status", "get_status_update"])
      expect((await rpc(url, token, "tools/call", { name, arguments: {} })).response.status).toBe(
        403,
      );
  });
  test("the waiting list reads every machine, links environments and keeps an offline one as unknown", async () => {
    const { call, nodes } = setup();
    const { overrides, invocations } = harness;
    nodes[1]!.available = false;
    const list = (projectIds: unknown, item: Record<string, unknown>) => ({
      items: [{ id: "1", kind: "question", title: "Which region?", ...item }],
      total: 1,
      projects: (projectIds as string[]).map((projectId) => ({
        projectId,
        found: true,
        repositoryHint: projectId === "other" ? null : key,
        count: projectId === item.projectId ? 1 : 0,
        unreadable: [],
      })),
    });
    overrides.set("list_waiting_on_user", ({ projectIds }) =>
      list(projectIds, { projectId: "self", since: "2026-12-01T09:05:00.000Z" }),
    );
    overrides.set("invoke_on_node", ({ args }) => ({
      outcome: "ok",
      result: list((args as { projectIds: string[] }).projectIds, {
        projectId: "copy",
        environmentId: "env-9",
        environmentName: "Importer",
        since: "2026-12-01T09:01:00.000Z",
      }),
    }));
    overrides.set("list_home_project_work", () => ({
      tasks: [
        { requestId: "r1", project: "App", machine: "Command", status: "question" },
        { requestId: "r2", project: "App", machine: "Command", status: "delivered" },
      ],
      nextOffset: null,
    }));
    const answer = await call("list_waiting_on_user");
    expect(answer).toMatchObject({
      total: 2,
      items: [
        {
          project: "group/team/app",
          machine: "bk_first",
          environment: "Importer",
          environmentLink: "orkestrator-environment://bk_first/env-9",
        },
        { project: "group/team/app", machine: "Command" },
      ],
      nextCursor: null,
      delegatedQuestions: [{ requestId: "r1", project: "App", machine: "Command" }],
    });
    expect(answer!.unknown).toEqual(
      expect.arrayContaining([expect.objectContaining({ machine: "bk_second" })]),
    );
    const routed = invocations.filter(({ command }) => command === "invoke_on_node");
    expect(routed.map(({ args }) => [args.nodeId, args.command])).toEqual([
      ["bk_first", "list_waiting_on_user"],
    ]);
    // Unreadable is null, never an empty list.
    overrides.set("list_home_project_work", () => {
      throw new Error("locked");
    });
    expect(await call("list_waiting_on_user")).toMatchObject({ delegatedQuestions: null });
  });
  test("a former main cannot keep using the directory after conversion", async () => {
    const { url, token } = setup();
    harness.overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        projectId: ORKESTRATOR_WORKSPACE_ID,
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

  test("combines live local and routed progress by key and machine without starting work", async () => {
    const { call, nodes, filter, self } = setup();
    const remote = nodes[0]!.projects[1]!.key;
    filter.push("bk_self", "bk_first");
    const { overrides, invocations } = harness;
    overrides.set("get_environment_snapshots", ({ projectId }) => [
      {
        id: "same",
        name: "Local work",
        projectId,
        status: "running",
        agentActivityState: "working",
        prUrl: "https://github.com/team/app/pull/45",
        prState: "open",
        prMonitorConfirmed: true,
        prCheckSummary: { passed: 2, pending: 1, total: 3 },
        initialPrompt: "private",
      },
    ]);
    overrides.set("list_build_pipelines", ({ projectId }) => [
      {
        projectId,
        environmentId: "same",
        snapshot: { taskTitle: "Ship", phase: "reviewing", prompt: "private" },
      },
    ]);
    overrides.set("get_kanban_tasks", () => []);
    let phase = "in-progress";
    overrides.set("invoke_on_node", ({ command, args }) => {
      const { projectId } = args as { projectId: string };
      const result =
        command === "get_projects"
          ? [
              { id: "copy", gitUrl: "https://" + key, coordinatorActivity: "working" },
              { id: "other" },
            ]
          : command === "get_environment_snapshots"
            ? [
                {
                  id: "same",
                  projectId,
                  name: "Remote " + projectId,
                  status: "running",
                  agentActivityState: "waiting",
                },
              ]
            : command === "get_kanban_tasks"
              ? [
                  {
                    id: "t",
                    projectId,
                    title: "Ticket " + projectId,
                    ticketNumber: "ork-1",
                    status: phase,
                    sections: {
                      acceptanceCriteria: [
                        { check: { status: "passed", evidence: "private" } },
                        {},
                      ],
                    },
                    description: "private",
                  },
                ]
              : [];
      return { outcome: "ok", result };
    });
    const read = () => call("get_project_status", { keys: [key, remote, "missing"] });
    const answer = await read();
    expect(answer).toMatchObject({
      projects: [
        {
          key,
          status: "available",
          copies: [
            {
              machine: "Command",
              projectId: "self",
              environments: {
                active: 1,
                items: [
                  {
                    name: "Local work",
                    environmentLink: "orkestrator-environment://bk_self/same",
                    activity: "working",
                    pr: { state: "open", number: 45, confirmed: true, checks: { pending: 1 } },
                  },
                ],
              },
              pipelines: {
                items: [
                  {
                    title: "Ship",
                    phase: "reviewing",
                    environmentLink: "orkestrator-environment://bk_self/same",
                  },
                ],
              },
            },
            {
              machine: "bk_first",
              projectId: "copy",
              coordinatorActivity: "working",
              // The same environment ID on another machine links to that machine.
              environments: {
                items: [
                  {
                    activity: "waiting",
                    environmentLink: "orkestrator-environment://bk_first/same",
                  },
                ],
              },
              tickets: {
                items: [
                  {
                    title: "Ticket copy",
                    status: "in-progress",
                    lastCriteriaChecks: { passed: 1, unchecked: 1 },
                  },
                ],
              },
            },
          ],
        },
        {
          key: remote,
          label: "App",
          status: "available",
          copies: [
            {
              nodeId: "bk_first",
              projectId: "other",
              tickets: { items: [{ title: "Ticket other" }] },
            },
          ],
        },
        { key: "missing", status: "unavailable" },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("private");
    const routed = invocations.filter((i) => i.command === "invoke_on_node");
    expect(routed.every((i) => i.args.nodeId === "bk_first")).toBe(true);
    expect(routed.map((i) => i.args.command).sort()).toEqual(
      [
        "get_projects",
        ...Array(2)
          .fill(["get_environment_snapshots", "get_kanban_tasks", "list_build_pipelines"])
          .flat(),
      ].sort(),
    );
    expect([...new Set(invocations.map((i) => i.command))].sort()).toEqual([
      "get_backend_profile",
      "get_environment_snapshots",
      "get_kanban_tasks",
      "get_node_status",
      "get_node_summaries",
      "get_portal_layout",
      "get_project_coordinator",
      "get_projects",
      "invoke_on_node",
      "list_build_pipelines",
    ]);
    phase = "review";
    expect(JSON.stringify(await read())).toContain('"status":"review"');
    filter.pop();
    expect(
      await call("get_project_status", { keys: [remote, self.projects[1]!.key] }),
    ).toMatchObject({
      projects: [{ key: remote, status: "unavailable" }, { status: "available" }],
    });
    expect(invocations.filter((i) => i.command === "invoke_on_node")).toHaveLength(
      2 * routed.length,
    );
  });

  test("isolates a lost leaf, a repointed copy and unreadable sections", async () => {
    const { call, nodes } = setup();
    const remote = nodes[0]!.projects[1]!.key;
    harness.overrides.set("invoke_on_node", ({ nodeId }) => {
      if (nodeId === "bk_first") throw new Error("private failure");
      return {
        outcome: "ok",
        result: [{ id: "copy", gitUrl: "https://github.com/unrelated/repo" }],
      };
    });
    harness.overrides.set("get_environment_snapshots", () => []);
    harness.overrides.set("list_build_pipelines", () => null);
    harness.overrides.set("get_kanban_tasks", () => [
      { projectId: "other", title: "private", status: "review" },
    ]);
    const answer = await call("get_project_status", { keys: [remote, key] });
    expect(answer).toMatchObject({
      projects: [
        {
          key: remote,
          status: "unavailable",
          copies: [{ machine: "bk_first", status: "unavailable" }],
        },
        {
          key,
          status: "partial",
          copies: [
            { status: "partial", environments: { total: 0 }, pipelines: null, tickets: null },
            { status: "unavailable" },
            { status: "unavailable" },
          ],
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("private");
    // The lost leaf is asked once more without activity; the answering one once.
    expect(
      harness.invocations.filter((i) => i.command === "invoke_on_node").map((i) => i.args),
    ).toEqual([
      expect.objectContaining({ nodeId: "bk_first", command: "get_projects" }),
      expect.objectContaining({ nodeId: "bk_second", command: "get_projects" }),
      expect.objectContaining({
        nodeId: "bk_first",
        command: "get_projects",
        args: { summaryIcons: true },
      }),
    ]);
  });

  test("a coordinator activity failure keeps every project and marks only the activity unknown", async () => {
    const { call, nodes, filter } = setup();
    const remote = nodes[0]!.projects[1]!.key;
    filter.push("bk_self", "bk_first");
    const { overrides, invocations } = harness;
    const local = overrides.get("get_projects")!;
    overrides.set("get_projects", (args) => {
      if (args.includeCoordinatorPromptTime) throw new Error("coordinator workspaces unreadable");
      return local(args);
    });
    overrides.set("get_environment_snapshots", () => []);
    overrides.set("list_build_pipelines", () => []);
    overrides.set("get_kanban_tasks", () => []);
    overrides.set("invoke_on_node", ({ command, args }) => {
      const { includeCoordinatorPromptTime } = args as Record<string, unknown>;
      if (command === "get_projects") {
        if (includeCoordinatorPromptTime) return { outcome: "failed" };
        return {
          outcome: "ok",
          result: [
            { id: "copy", gitUrl: "https://" + key, coordinatorActivity: "working" },
            { id: "other" },
          ],
        };
      }
      return { outcome: "ok", result: [] };
    });
    expect(await call("get_project_status", { keys: [key, remote] })).toEqual({
      projects: [
        expect.objectContaining({
          key,
          status: "available",
          copyCount: 2,
          copies: [
            expect.objectContaining({
              machine: "Command",
              status: "available",
              coordinatorActivity: null,
            }),
            expect.objectContaining({
              machine: "bk_first",
              status: "available",
              coordinatorActivity: null,
            }),
          ],
        }),
        expect.objectContaining({
          key: remote,
          status: "available",
          copies: [expect.objectContaining({ projectId: "other", coordinatorActivity: null })],
        }),
      ],
    });
    // One enriched and one plain inventory per leaf, shared by both keys.
    expect(
      invocations
        .filter((i) => i.command === "invoke_on_node" && i.args.command === "get_projects")
        .map((i) => i.args.args),
    ).toEqual([{ summaryIcons: true, includeCoordinatorPromptTime: true }, { summaryIcons: true }]);
    // With activity readable, an idle coordinator is reported as idle, not unknown.
    overrides.set("get_projects", local);
    expect(await call("get_project_status", { keys: [key] })).toMatchObject({
      projects: [{ copies: [{ machine: "Command", coordinatorActivity: "idle" }, {}] }],
    });
  });

  test("a leaf that times out on its inventory is not asked a second time", async () => {
    const { self } = setup();
    const remote = {
      ...self.projects[0]!,
      ref: { ...self.projects[0]!.ref, backendId: "bk_first" },
    };
    const asked: unknown[] = [];
    const read = createProjectStatusReader(
      (async <T>(command: string, args?: Record<string, unknown>, options?: InvokeOptions) => {
        asked.push(args?.args);
        if (command !== "invoke_on_node") return [] as T;
        return new Promise<T>((_, reject) =>
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      }) as ControlMcpInvoker,
      20,
    );
    expect(
      await read({
        local: false,
        machine: "bk_first",
        project: remote as (typeof self.projects)[0],
      }),
    ).toMatchObject({ status: "unavailable" });
    expect(asked).toEqual([{ summaryIcons: true, includeCoordinatorPromptTime: true }]);
  });

  test("an unreadable directory is reported as such rather than as missing projects", async () => {
    const { call } = setup();
    harness.overrides.set("get_node_summaries", () => {
      throw new Error("private failure");
    });
    const answer = await call("get_project_status", { keys: [key, "other", key] });
    expect(answer).toEqual({
      projects: [
        { key, status: "unavailable" },
        { key: "other", status: "unavailable" },
      ],
      error: "Project directory unavailable.",
    });
    expect(JSON.stringify(answer)).not.toContain("private");
    expect(harness.invocations.some((i) => i.command === "invoke_on_node")).toBe(false);
  });

  test("stalled and setting-up builds stay ahead of newer finished ones", async () => {
    const { call, filter } = setup();
    filter.push("bk_self");
    harness.overrides.set("get_environment_snapshots", () => []);
    harness.overrides.set("get_kanban_tasks", () => []);
    harness.overrides.set("list_build_pipelines", ({ projectId }) => [
      ...Array.from({ length: 6 }, (_, i) => ({
        projectId,
        updatedAt: `2026-12-0${i + 2}T00:00:00.000Z`,
        snapshot: { taskTitle: "Done " + i, phase: "complete" },
      })),
      {
        projectId,
        updatedAt: "2026-11-01T00:00:00.000Z",
        snapshot: {
          taskTitle: "Stalled",
          phase: "reviewing",
          stallWarning: { sessionId: "s", detectedAt: "2026-11-01T00:00:00.000Z" },
        },
      },
      {
        projectId,
        updatedAt: "2026-11-02T00:00:00.000Z",
        snapshot: { taskTitle: "Setting up", phase: "waiting-for-setup" },
      },
      {
        projectId,
        updatedAt: "2026-11-03T00:00:00.000Z",
        snapshot: { taskTitle: "Paused", phase: "paused" },
      },
    ]);
    const answer = await call("get_project_status", { keys: [key] });
    expect(answer).toMatchObject({
      projects: [
        {
          copies: [
            {
              pipelines: {
                total: 9,
                active: 2,
                items: [
                  {
                    title: "Setting up",
                    phase: "waiting-for-setup",
                    working: false,
                    stalled: false,
                  },
                  { title: "Stalled", phase: "reviewing", working: false, stalled: true },
                  { title: "Done 5" },
                  {},
                  {},
                  {},
                ],
              },
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("Paused");
  });

  for (const awaitingBackgroundWork of [true, false]) {
    test(`a warned build reports working only while its session waits on background work (${awaitingBackgroundWork})`, async () => {
      const { call, filter } = setup();
      filter.push("bk_self");
      harness.overrides.set("get_environment_snapshots", () => []);
      harness.overrides.set("get_kanban_tasks", () => []);
      harness.overrides.set("list_build_pipelines", ({ projectId }) => [
        {
          projectId,
          updatedAt: "2026-11-01T00:00:00.000Z",
          snapshot: {
            taskTitle: "Waiting",
            phase: "addressing-findings",
            stallWarning: { sessionId: "s", detectedAt: "2026-11-01T00:00:00.000Z" },
            sessions: [
              {
                phase: "address-findings",
                iteration: 0,
                sessionKey: "address-1",
                sdkSessionId: "s",
                status: "running",
                label: "Address Findings",
                startedAt: "2026-11-01T00:00:00.000Z",
                awaitingBackgroundWork,
              },
            ],
          },
        },
      ]);
      expect(await call("get_project_status", { keys: [key] })).toMatchObject({
        projects: [
          {
            copies: [
              {
                pipelines: {
                  active: 1,
                  items: [
                    {
                      title: "Waiting",
                      phase: "addressing-findings",
                      working: awaitingBackgroundWork,
                      stalled: true,
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
    });
  }

  test("an offset past one key's copies returns none for it without calling it unavailable", async () => {
    const { call, self, filter } = setup();
    filter.push("bk_self");
    self.projects.push(
      ...Array.from({ length: 3 }, (_, index) =>
        toNodeProjectSummary(
          "bk_self" as BackendId,
          { id: "extra-" + index, gitUrl: "https://" + key },
          index + 2,
        )!,
      ),
    );
    const single = self.projects[1]!.key;
    harness.overrides.set("get_environment_snapshots", () => []);
    harness.overrides.set("list_build_pipelines", () => []);
    harness.overrides.set("get_kanban_tasks", () => []);
    expect(await call("get_project_status", { keys: [key, single], copyOffset: 3 })).toMatchObject({
      projects: [
        {
          key,
          status: "available",
          copyCount: 4,
          copies: [{ projectId: "extra-2" }],
          nextCopyOffset: null,
        },
        { key: single, status: "available", copyCount: 1, copies: [], nextCopyOffset: null },
      ],
    });
    for (const copyOffset of [1, 4, 9]) {
      const answer = await call("get_project_status", { keys: [single], copyOffset });
      expect(answer).toMatchObject({
        projects: [{ key: single, status: "available", copies: [], nextCopyOffset: null }],
      });
    }
  });

  test("the home credential reads other projects only through the status commands", async () => {
    setup();
    const guarded = harness.server as unknown as {
      coordinatorInvoker(
        scope: Record<string, unknown>,
      ): Promise<{ ok: boolean; invoke: ControlMcpInvoker }>;
    };
    const scope = {
      role: "coordinator",
      projectId: ORKESTRATOR_WORKSPACE_ID,
      coordinatorId: "home",
      conversationId: "main",
      mailboxIncarnationId: "box",
      capabilities: ["home-projects"],
    };
    for (const command of ["get_environment_snapshots", "list_build_pipelines", "get_kanban_tasks"])
      harness.overrides.set(command, () => []);
    const home = await guarded.coordinatorInvoker(scope);
    expect(home.ok).toBe(true);
    for (const command of ["get_environment_snapshots", "list_build_pipelines", "get_kanban_tasks"])
      await home.invoke(command, { projectId: "foreign" });
    for (const command of ["create_kanban_task", "list_environments", "get_project"]) {
      await expect(home.invoke(command, { projectId: "foreign" })).rejects.toThrow(
        "Coordinator credential cannot access another project",
      );
    }
    // A connected node is asked only for the status tool's own reads.
    await expect(
      home.invoke("invoke_on_node", {
        nodeId: "bk_first",
        command: "create_kanban_task",
        args: { projectId: "foreign" },
      }),
    ).rejects.toThrow("Coordinator capability denied");
    // Without the directory capability the status reads are refused too.
    const bare = await guarded.coordinatorInvoker({ ...scope, capabilities: [] });
    expect(bare.ok).toBe(true);
    await expect(bare.invoke("get_kanban_tasks", { projectId: "foreign" })).rejects.toThrow(
      "Coordinator credential cannot access another project",
    );
    expect(
      harness.invocations
        .filter((i) => i.args.projectId === "foreign")
        .map((i) => i.command)
        .sort(),
    ).toEqual(["get_environment_snapshots", "get_kanban_tasks", "list_build_pipelines"]);
  });

  test("pages copies, bounds details and prioritizes ongoing work", async () => {
    const { call, self } = setup();
    for (let index = 0; index < 3; index++) {
      self.projects.push(
        toNodeProjectSummary(
          "bk_self" as BackendId,
          { id: "extra-" + index, gitUrl: "https://" + key },
          index + 2,
        )!,
      );
    }
    harness.overrides.set("get_environment_snapshots", () => []);
    harness.overrides.set("list_build_pipelines", () => []);
    harness.overrides.set("get_kanban_tasks", ({ projectId }) =>
      Array.from({ length: 10 }, (_, i) => ({
        projectId,
        title: "Card " + i,
        status: i === 9 ? "in-progress" : "done",
      })),
    );
    const first = await call("get_project_status", { keys: [key] });
    expect(first).toMatchObject({ projects: [{ nextCopyOffset: 3, status: "available" }] });
    expect(harness.invocations.some((i) => i.command === "invoke_on_node")).toBe(false);
    const second = await call("get_project_status", { keys: [key], copyOffset: 3 });
    expect(second).toMatchObject({
      projects: [
        {
          nextCopyOffset: null,
          status: "partial",
          copies: [
            {
              projectId: "extra-2",
              tickets: { total: 10, active: 1, items: [{ title: "Card 9" }, {}, {}, {}, {}, {}] },
            },
            { status: "unavailable" },
            { status: "unavailable" },
          ],
        },
      ],
    });
    expect(JSON.stringify(second)).not.toContain("Card 8");
  });

  test("refuses status for ordinary coordinators and never routes stale or forged keys", async () => {
    const { call, nodes, filter } = setup();
    filter.push("bk_first");
    nodes[0]!.freshness = "stale";
    expect(await call("get_project_status", { keys: [key, "copy"] })).toEqual({
      projects: [
        { key, status: "unavailable" },
        { key: "copy", status: "unavailable" },
      ],
    });
    // A project credential cannot even be issued with the home capability.
    expect(() =>
      harness.coordinatorCredential(["discovery", "environments", "home-projects"]),
    ).toThrow("Coordinator capabilities are invalid");
    const ordinary = harness.coordinatorCredential(["discovery", "environments"]);
    expect(
      (
        await rpc(ordinary.url, ordinary.token, "tools/call", {
          name: "get_project_status",
          arguments: { keys: [key] },
        })
      ).response.status,
    ).toBe(403);
    expect(harness.invocations.some((i) => i.command === "invoke_on_node")).toBe(false);
  });

  test("a slow section is aborted and the others survive", async () => {
    const { self } = setup();
    let aborted = false;
    const read = createProjectStatusReader(
      async <T>(command: string, _args?: Record<string, unknown>, options?: InvokeOptions) => {
        if (command === "get_kanban_tasks")
          return new Promise<T>((_, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        return [] as T;
      },
      50,
    );
    expect(
      await read({ local: true, machine: "Command", project: self.projects[0]! }),
    ).toMatchObject({
      status: "partial",
      tickets: null,
      pipelines: { total: 0 },
      environments: { total: 0 },
    });
    expect(aborted).toBe(true);
  });
});
