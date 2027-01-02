import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ORKESTRATOR_WORKSPACE_ID,
  HOME_CONTROL_TOOL_NAMES,
  HOME_PROJECT_TOOL_NAMES,
} from "@orkestrator/protocol/coordinator";
import { withTemporaryStorage } from "../storage/test-support.js";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

describe("Orkestrator home credential", () => {
  const harness = useControlMcpServerHarness();
  const scope = {
    role: "coordinator" as const,
    projectId: ORKESTRATOR_WORKSPACE_ID,
    coordinatorId: "home",
    conversationId: "chat",
    mailboxIncarnationId: "mailbox",
    capabilities: ["home"],
  };
  function open(role: string) {
    harness.overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        projectId: scope.projectId,
        lifecycleState: "ready",
        conversations: [{ id: "chat", role, mailboxIncarnationId: "mailbox" }],
      },
    }));
    return harness.server.issueCoordinatorCredential(scope);
  }
  test.each(["side", "main"])(
    "%s lists only the home tools and cannot use project or mutation tools",
    async (role) => {
      const { url, token } = open(role);
      const listed = (await rpc(url, token, "tools/list")).body.result!.tools!;
      expect(listed.map((t) => t.name).sort()).toEqual([...HOME_CONTROL_TOOL_NAMES].sort());
      // Only the copy a shown picture leaves in the conversation is a write.
      expect(listed.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name)).toEqual([
        "show_images",
      ]);
      for (const name of [
        "list_projects",
        "write_file",
        "move_file",
        "delete_file",
        "launch_environment",
        "invoke_on_node",
      ]) {
        expect((await rpc(url, token, "tools/call", { name, arguments: {} })).response.status).toBe(
          403,
        );
      }
      expect(() =>
        harness.server.issueCoordinatorCredential({ ...scope, capabilities: ["discovery"] }),
      ).toThrow();
      expect(() =>
        harness.server.issueCoordinatorCredential({
          ...scope,
          projectId: "project",
          capabilities: ["home"],
        }),
      ).toThrow();
      harness.overrides.set("get_node_status", () => ({ mode: "command", nodeId: "bk_self" }));
      harness.overrides.set("get_backend_profile", () => ({ revision: 1, displayName: "Mill" }));
      harness.overrides.set("list_nodes", () => ({
        nodes: [
          {
            nodeId: "bk_other",
            displayName: "Other",
            enabled: true,
            connection: { state: "connected" },
          },
        ],
      }));
      const machines = await rpc(url, token, "tools/call", {
        name: "list_home_machines",
        arguments: {},
      });
      expect(machines.body.result?.structuredContent).toEqual({
        localNodeId: "bk_self",
        localName: "Mill",
        connected: [{ nodeId: "bk_other", name: "Other" }],
      });
    },
  );
  test("an unreadable local name still lists the machines", async () => {
    const { url, token } = open("main");
    harness.overrides.set("get_node_status", () => ({ mode: "command", nodeId: "bk_self" }));
    harness.overrides.set("get_backend_profile", () => {
      throw new Error("unreadable profile");
    });
    harness.overrides.set("list_nodes", () => ({
      nodes: [
        {
          nodeId: "bk_other",
          displayName: "Other",
          enabled: true,
          connection: { state: "connected" },
        },
      ],
    }));
    const machines = await rpc(url, token, "tools/call", {
      name: "list_home_machines",
      arguments: {},
    });
    expect(machines.body.result?.isError).toBeFalsy();
    expect(machines.body.result?.structuredContent).toEqual({
      localNodeId: "bk_self",
      localName: null,
      connected: [{ nodeId: "bk_other", name: "Other" }],
    });
  });
  test("the main home credential lists home, directory and delegation tools from one server; a side cannot hold the directory or delegation", async () => {
    open("main");
    const main = harness.server.issueCoordinatorCredential({
      ...scope,
      capabilities: ["home", "home-projects", "home-delegation"],
    });
    expect(
      (await rpc(main.url, main.token, "tools/list")).body.result!.tools!.map((t) => t.name).sort(),
    ).toEqual([...HOME_CONTROL_TOOL_NAMES, ...HOME_PROJECT_TOOL_NAMES].sort());
    // The directory's backend reads are allowed, nothing project-scoped is.
    expect(
      (
        await rpc(main.url, main.token, "tools/call", {
          name: "list_projects",
          arguments: {},
        })
      ).response.status,
    ).toBe(403);
    open("side");
    for (const capabilities of [
      ["home", "home-projects"],
      ["home", "home-delegation"],
    ]) {
      const side = harness.server.issueCoordinatorCredential({ ...scope, capabilities });
      expect((await rpc(side.url, side.token, "tools/list")).response.status).toBe(401);
    }
  });
  test("a home read takes an unneeded request ID and refuses a misspelt field", async () => {
    const { url, token } = open("main");
    harness.overrides.set("read_orkestrator_home", () => ({ content: "test", nextOffset: null }));
    const read = async (args: Record<string, unknown>) =>
      (await rpc(url, token, "tools/call", { name: "read_home_file", arguments: args })).body;
    const plain = (await read({ path: "~/sample" })).result;
    expect(plain?.structuredContent?.content).toBe("test");
    expect((await read({ path: "~/sample", requestId: "read-1" })).result).toEqual(plain);
    const calls = () =>
      harness.invocations.filter(({ command }) => command === "read_orkestrator_home").length;
    const before = calls();
    const refused = await read({ path: "~/sample", ofset: 5 });
    expect(refused.result?.isError === true || refused.error !== undefined).toBe(true);
    expect(JSON.stringify(refused)).toContain("ofset");
    expect(JSON.stringify(refused)).toContain("Not a field of this tool. It takes");
    expect(calls()).toBe(before);
  });
  test("a single live conversation loses access on the very next call and regains it when enabled", async () => {
    const { url, token } = open("main");
    await withTemporaryStorage(async (storage) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "ork-home-mcp-"));
      const login = spyOn(os, "homedir").mockReturnValue(root);
      try {
        await writeFile(path.join(root, "sample"), "test");
        const command = createCommandRegistry().get("read_orkestrator_home")!;
        harness.overrides.set("read_orkestrator_home", (args) =>
          command(args, { storage } as CommandContext),
        );
        const call = async (name: string, args: Record<string, unknown> = {}) =>
          (await rpc(url, token, "tools/call", { name, arguments: args })).body.result;
        expect((await call("list_home_folder"))?.structuredContent?.entries).toEqual([
          { name: "sample", kind: "file" },
        ]);
        expect(
          (await call("read_home_file", { path: "~/sample" }))?.structuredContent?.content,
        ).toBe("test");
        await storage.patchGlobalConfig({ orkestratorHomeAccess: false });
        expect((await call("list_home_folder"))?.isError).toBe(true);
        expect((await call("read_home_file", { path: "~/sample" }))?.isError).toBe(true);
        await storage.patchGlobalConfig({ orkestratorHomeAccess: true });
        expect(
          (await call("read_home_file", { path: "~/sample" }))?.structuredContent?.content,
        ).toBe("test");
      } finally {
        login.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
