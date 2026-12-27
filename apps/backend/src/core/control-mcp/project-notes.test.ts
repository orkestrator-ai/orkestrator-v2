import { describe, expect, test } from "bun:test";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

describe("project notes tools", () => {
  const harness = useControlMcpServerHarness();
  const request = async (
    role: "main" | "side",
    method: string,
    params: Record<string, unknown>,
  ) => {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities(role));
    return (await rpc(url, token, method, params)).body.result!;
  };
  const call = (role: "main" | "side", name: string, args: Record<string, unknown>) =>
    request(role, "tools/call", { name, arguments: args });

  test("every conversation reads, in parts when the notes are long", async () => {
    const content = "x".repeat(PROJECT_NOTES_LIMITS.maxToolChars) + "tail";
    harness.overrides.set("get_project_notes", () => ({
      projectId: "project-1",
      content,
      revision: 4,
      updatedAt: "2026-12-27T00:00:00.000Z",
    }));
    const first = (await call("side", "get_project_notes", {})).structuredContent as Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({
      revision: 4,
      offset: 0,
      length: content.length,
      nextOffset: PROJECT_NOTES_LIMITS.maxToolChars,
    });
    const rest = await call("main", "get_project_notes", { offset: first.nextOffset });
    expect(rest.structuredContent).toEqual({
      revision: 4,
      savedAt: "2026-12-27T00:00:00.000Z",
      length: content.length,
      content: "tail",
      offset: PROJECT_NOTES_LIMITS.maxToolChars,
    });
  });

  test("a side agent is not offered the save", async () => {
    const { tools } = (await request("side", "tools/list", {})) as unknown as {
      tools: Array<{ name: string }>;
    };
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("get_project_notes");
    expect(names).not.toContain("save_project_notes");
  });

  test("the save passes the revision read, and a stale one returns the current text", async () => {
    harness.overrides.set("save_coordinator_project_notes", () => ({
      conflict: false,
      note: { projectId: "project-1", content: "new", revision: 5 },
    }));
    const saved = await call("main", "save_project_notes", { content: "new", expectedRevision: 4 });
    expect(saved.structuredContent).toEqual({ saved: true, revision: 5, length: 3 });
    const sent = harness.invocations.findLast(
      ({ command }) => command === "save_coordinator_project_notes",
    )!;
    expect(sent.args).toMatchObject({
      content: "new",
      expectedRevision: 4,
      scope: { projectId: "project-1", coordinatorId: "coordinator-1" },
    });

    harness.overrides.set("save_coordinator_project_notes", () => ({
      conflict: true,
      note: { projectId: "project-1", content: "someone else's", revision: 6 },
    }));
    const stale = await call("main", "save_project_notes", { content: "new", expectedRevision: 4 });
    expect(stale.isError).toBe(true);
    expect(stale.structuredContent).toMatchObject({
      saved: false,
      revision: 6,
      content: "someone else's",
    });
  });
});
