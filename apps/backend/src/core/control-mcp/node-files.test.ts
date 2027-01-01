import { describe, expect, test } from "bun:test";

import type { NodeStatus } from "@orkestrator/protocol/command-nodes";

import { NODE_FILE_TOOL_CAPABILITIES, registerNodeFileTools } from "./node-files.js";

type Handler = (
  input: Record<string, unknown>,
) => Promise<{ structuredContent: Record<string, unknown> }>;

const commandStatus: NodeStatus = {
  nodeId: "bk_self" as never,
  mode: "command",
  registrationEnabled: true,
  controllers: [],
  detachedControllers: [],
  suspendedSubordinateCount: 0,
};

function harness(status: NodeStatus = commandStatus, leafHasProject = true) {
  const tools = new Map<string, Handler>();
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  /** Answers that replace the ones below; an error is thrown. */
  const answers = new Map<string, unknown>();
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    calls.push({ command, args });
    if (answers.has(command)) {
      const answer = answers.get(command);
      if (answer instanceof Error) throw answer;
      return answer as T;
    }
    switch (command) {
      case "get_node_status":
        return status as T;
      case "get_projects":
        return [{ id: "p-self", name: "Site", gitUrl: "git@github.com:acme/site.git" }] as T;
      case "get_environment":
        return {
          id: args.environmentId,
          projectId: args.environmentId === "other" ? "other" : "p-self",
          projectHome: args.environmentId === "home",
        } as T;
      case "get_project_coordinator":
        return { workspace: { conversations: [{ id: "conv-1", tabId: "coord-tab" }] } } as T;
      case "get_node_summaries":
        return {
          selfId: "bk_self",
          nodes: [
            {
              nodeId: "bk_leaf",
              view: { displayName: "Build box" },
              available: true,
              environments: [
                { ref: { environmentId: "e-leaf" }, projectId: "p-leaf" },
                { ref: { environmentId: "other" }, projectId: "p-other" },
                { ref: { environmentId: "home" }, projectId: "p-leaf", isProjectHome: true },
              ],
              projects: leafHasProject
                ? [
                    {
                      ref: { backendId: "bk_leaf", projectId: "p-leaf" },
                      repositoryHint: "github.com/acme/site",
                    },
                  ]
                : [],
            },
          ],
        } as T;
      case "transfer_node_files":
        return { transferId: "t1", status: "completed", bytes: 10, files: [] } as T;
      case "transfer_coordinator_attachments":
        return {
          transferId: "t2",
          status: "completed",
          bytes: 12,
          files: [{ path: "shot.png", destination: "/w/shot.png", bytes: 12, sha256: "ab" }],
        } as T;
      case "compare_project_files":
        return { files: [".env"], nodes: [] } as T;
      case "create_node_action_request":
        return { requestId: "req-1" } as T;
      default:
        return undefined as T;
    }
  };
  registerNodeFileTools(
    {
      registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler),
    } as never,
    invoke,
    { projectId: "p-self", coordinatorId: "c1", conversationId: "conv-1" },
  );
  const call = async (name: string, input: Record<string, unknown>) =>
    (await tools.get(name)!(input)).structuredContent;
  return { tools, calls, call, answers };
}

describe("transfers in the background", () => {
  const input = {
    from: { nodeId: "bk_self", environmentId: "e-self" },
    to: { nodeId: "bk_leaf", environmentId: "e-leaf" },
    files: ["models"],
  };

  test("a longer transfer answers with its ID and names the conversation to wake", async () => {
    const { call, calls, answers } = harness();
    answers.set("transfer_node_files", { transferId: "t9", status: "running", files: [] });
    const output = await call("transfer_files", input);
    expect(output).toMatchObject({ receipt: { transferId: "t9", status: "running" } });
    expect(output.note).toContain("do not wait or poll");
    expect(calls.find((entry) => entry.command === "transfer_node_files")!.args).toMatchObject({
      waitMs: 5_000,
      notify: {
        projectId: "p-self",
        coordinatorTabId: "coord-tab",
        coordinatorEnvironmentId: expect.any(String),
      },
    });
  });

  test("no message is promised when the conversation's mailbox was not found", async () => {
    const { call, calls, answers } = harness();
    answers.set("get_project_coordinator", new Error("The store is busy."));
    answers.set("transfer_node_files", { transferId: "t9", status: "running", files: [] });
    const { note } = await call("transfer_files", input);
    expect(note).toContain("no message arrives");
    expect(note).toContain("manage_file_transfer");
    expect(note).not.toContain("do not wait or poll");
    expect(calls.find(({ command }) => command === "transfer_node_files")!.args).not.toHaveProperty(
      "notify",
    );
  });

  test("a coordinator sees, stops and continues its own transfers only", async () => {
    const { call, calls, answers } = harness();
    const manage = (action: string, transferId?: string) =>
      call("manage_file_transfer", { action, ...(transferId ? { transferId } : {}) });
    const ran = (name: string) => calls.filter(({ command }) => command === name);
    const mine = { transferId: "t1", status: "running", actor: "coordinator c1" };
    const other = { transferId: "t2", status: "running", actor: "coordinator c2" };
    answers.set("list_file_transfers", { transfers: [mine, other] });
    expect(await manage("show")).toEqual({ transfers: [mine] });
    expect(await manage("show", "t1")).toEqual({ transfers: [mine] });
    answers.set("cancel_file_transfer", { ...mine, status: "cancelled" });
    expect(await manage("cancel", "t1")).toMatchObject({ transfer: { status: "cancelled" } });
    answers.set("retry_file_transfer", mine);
    expect(await manage("continue", "t1")).toEqual({ transfer: mine });
    for (const action of ["cancel", "continue"])
      await expect(manage(action)).rejects.toThrow(`Name the transferId to ${action}.`);

    answers.set("list_file_transfers", { transfers: [other] });
    for (const action of ["show", "cancel", "continue"])
      await expect(manage(action, "t2")).rejects.toThrow("this coordinator started");
    for (const command of ["cancel_file_transfer", "retry_file_transfer"])
      expect(ran(command).map(({ args }) => args)).toEqual([{ transferId: "t1" }]);
  });
});

describe("CO-07/FL-01 transfer_files", () => {
  test("resolves each side's project root by repository and returns only a receipt", async () => {
    const { call, calls } = harness();
    const output = await call("transfer_files", {
      from: { nodeId: "bk_self", projectRoot: true },
      to: { nodeId: "bk_leaf", environmentId: "e-leaf" },
      files: ["fixtures/data.json"],
      overwrite: false,
    });
    expect(output).toEqual({
      receipt: { transferId: "t1", status: "completed", bytes: 10, files: [] },
    });
    expect(calls.find((entry) => entry.command === "transfer_node_files")!.args).toMatchObject({
      from: { nodeId: "bk_self", scope: { projectId: "p-self" } },
      to: { nodeId: "bk_leaf", scope: { environmentId: "e-leaf" } },
      files: ["fixtures/data.json"],
      overwrite: false,
    });
  });

  test("takes this conversation's attachments as a source, naming its own scope", async () => {
    const { call, calls } = harness();
    const output = await call("transfer_files", {
      from: { nodeId: "bk_self", attachments: true },
      to: { nodeId: "bk_leaf", environmentId: "e-leaf" },
      files: ["/data/coordinator-attachments/c1/conv-1/shot.png"],
      overwrite: false,
    });
    expect(output.receipt).toMatchObject({
      status: "completed",
      files: [{ path: "shot.png", bytes: 12, sha256: "ab" }],
    });
    expect(
      calls.find((entry) => entry.command === "transfer_coordinator_attachments")!.args,
    ).toEqual({
      scope: { projectId: "p-self", coordinatorId: "c1", conversationId: "conv-1" },
      to: { nodeId: "bk_leaf", scope: { environmentId: "e-leaf" } },
      files: ["/data/coordinator-attachments/c1/conv-1/shot.png"],
    });
    expect(calls.some((entry) => entry.command === "transfer_node_files")).toBe(false);
  });

  test("an attachment source stays on this node and out of the tracked tree", async () => {
    const { call, calls } = harness();
    const base = {
      from: { nodeId: "bk_self", attachments: true },
      to: { nodeId: "bk_leaf", environmentId: "e-leaf" },
      files: ["shot.png"],
      overwrite: false,
    };
    await expect(
      call("transfer_files", { ...base, from: { nodeId: "bk_leaf", attachments: true } }),
    ).rejects.toThrow(/on this node/);
    await expect(call("transfer_files", { ...base, toDirectory: "assets" })).rejects.toThrow(
      /Git-excluded/,
    );
    await expect(
      call("transfer_files", { ...base, to: { nodeId: "bk_leaf", attachments: true } }),
    ).rejects.toThrow(/Name an environmentId/);
    await expect(
      call("transfer_files", { ...base, to: { nodeId: "bk_leaf", projectRoot: true } }),
    ).rejects.toThrow(/approval/);
    expect(calls.some((entry) => entry.command === "transfer_coordinator_attachments")).toBe(false);
  });

  test("every file tool refuses in leaf mode", async () => {
    const { tools } = harness({
      ...commandStatus,
      mode: "leaf",
      controllers: [
        {
          controllerId: "bk_top" as never,
          displayName: "Office desktop",
          attachedAt: "",
          lastContactAt: "",
        },
      ],
    });
    expect([...tools.keys()].sort()).toEqual(
      NODE_FILE_TOOL_CAPABILITIES.map(([name]) => name).sort(),
    );
    for (const handler of tools.values()) {
      await expect(
        handler({
          from: { nodeId: "bk_self", projectRoot: true },
          to: { nodeId: "bk_leaf", projectRoot: true },
          files: ["a"],
          nodeIds: ["bk_leaf"],
          nodeId: "bk_leaf",
          file: ".env",
          keys: ["A"],
          location: "/srv/site",
          reason: "asked",
        }),
      ).rejects.toThrow(/leaf mode/);
    }
  });
});

describe("FL-02/FL-07/FL-08 file requests wait for the user", () => {
  test("creating a project on a node is a request naming the node, remote and location", async () => {
    const { call, calls } = harness(commandStatus, false);
    await call("request_project_on_node", {
      nodeId: "bk_leaf",
      location: "/srv/site",
      reason: "The user asked.",
    });
    expect(
      calls.find((entry) => entry.command === "create_node_action_request")!.args,
    ).toMatchObject({
      kind: "create-project",
      targets: [
        {
          nodeId: "bk_leaf",
          nodeName: "Build box",
          gitRemote: "git@github.com:acme/site.git",
          location: "/srv/site",
        },
      ],
    });
    await expect(
      call("request_project_on_node", {
        nodeId: "bk_leaf",
        location: "relative/path",
        reason: "x",
      }),
    ).rejects.toThrow("absolute path");
  });

  test("a copy request may leave the location to the node and suggest files", async () => {
    const { call, calls } = harness(commandStatus, false);
    await call("request_project_on_node", {
      nodeId: "bk_leaf",
      files: [".env", "config/"],
      reason: "The user asked.",
    });
    const target = (
      calls.find((entry) => entry.command === "create_node_action_request")!.args as {
        targets: Array<Record<string, unknown>>;
      }
    ).targets[0];
    expect(target).toMatchObject({ nodeId: "bk_leaf", files: [".env", "config/"] });
    expect(target).not.toHaveProperty("location");
    await expect(
      call("request_project_on_node", { nodeId: "bk_leaf", files: ["../x"], reason: "x" }),
    ).rejects.toThrow("inside this project");
  });

  test("updates and reveals are requests; nothing is written or read until approved", async () => {
    const { call, calls } = harness();
    await call("request_project_file_update", {
      nodeIds: ["bk_leaf"],
      files: [".env"],
      keys: ["API_KEY"],
      reason: "Rotate the key everywhere.",
    });
    await call("request_env_value_reveal", {
      nodeId: "bk_leaf",
      file: ".env",
      keys: ["API_KEY"],
      reason: "The user asked to see it.",
    });
    const requests = calls.filter((entry) => entry.command === "create_node_action_request");
    expect(requests.map((entry) => entry.args.kind)).toEqual([
      "update-project-files",
      "reveal-env-value",
    ]);
    expect(requests[0]!.args.targets).toEqual([
      {
        nodeId: "bk_leaf",
        nodeName: "Build box",
        projectId: "p-leaf",
        files: [".env"],
        keys: ["API_KEY"],
      },
    ]);
    expect(
      calls.some((entry) =>
        ["apply_env_keys", "read_env_values", "invoke_on_node"].includes(entry.command),
      ),
    ).toBe(false);
  });
});

test("nested transfer scopes refuse cross-project and home endpoints before transfer admission", async () => {
  for (const side of ["from", "to"])
    for (const nodeId of ["bk_self", "bk_leaf"])
      for (const environmentId of ["other", "home"]) {
        const { call, calls } = harness();
        await expect(
          call("transfer_files", {
            from: { nodeId: "bk_self", environmentId: "e-self" },
            to: { nodeId: "bk_leaf", environmentId: "e-leaf" },
            [side]: { nodeId, environmentId },
            files: ["x"],
          }),
        ).rejects.toThrow(environmentId === "home" ? /cannot access/ : /may have been deleted/);
        expect(calls.some((entry) => entry.command === "transfer_node_files")).toBe(false);
      }
  const { call, calls } = harness();
  await expect(
    call("transfer_files", {
      from: { nodeId: "bk_self", projectRoot: true },
      to: { nodeId: "bk_leaf", projectRoot: true },
      files: ["x"],
    }),
  ).rejects.toThrow(/approval/);
  expect(calls.some((entry) => entry.command === "transfer_node_files")).toBe(false);
});
