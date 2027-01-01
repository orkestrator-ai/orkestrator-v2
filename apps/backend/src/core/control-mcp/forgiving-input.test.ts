import { describe, expect, test } from "bun:test";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { READ_LIMIT_FIELD } from "./forgiving-input.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

/** What a coordinator's tools accept, lower and refuse (`forgiving-input.ts`). */
describe("slightly wrong arguments of a coordinator's tools", () => {
  const harness = useControlMcpServerHarness();
  const { overrides } = harness;

  async function call(name: string, args: Record<string, unknown>) {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
    const { body } = await rpc(url, token, "tools/call", { name, arguments: args });
    const content = (body.result as { content?: Array<{ text?: string }> } | undefined)?.content;
    return {
      isError: body.result?.isError === true,
      value: body.result?.structuredContent,
      text: content?.[0]?.text ?? "",
      error: body.error?.message ?? "",
    };
  }
  const ran = (command: string) =>
    harness.invocations.filter((entry) => entry.command === command).map((entry) => entry.args);

  test("a read takes a request ID it has no use for", async () => {
    overrides.set("get_coordinator_worker_changes", () => ({ files: [] }));
    const plain = await call("get_worker_changes", { environmentId: "env-1" });
    const withId = await call("get_worker_changes", {
      environmentId: "env-1",
      requestId: "read-changes-1",
    });
    expect(plain.isError).toBe(false);
    expect(withId).toEqual(plain);
  });

  test("a limit above the maximum is lowered, and the answer says so", async () => {
    overrides.set("get_coordinator_worker_changes", () => ({ files: [] }));
    const read = await call("get_worker_changes", {
      environmentId: "env-1",
      maxDiffBytes: 9_000_000,
      maxFiles: 10,
    });
    expect(read.isError).toBe(false);
    const note = "maxDiffBytes was lowered from 9000000 to 262144, the most this tool allows.";
    expect(read.value?.inputNotes).toEqual([note]);
    // A client that reads only the text is told as well.
    expect(read.text).toContain(note);
    expect(JSON.stringify(ran("get_coordinator_worker_changes"))).toContain(
      '"maxDiffBytes":262144',
    );
  });

  test("a limit of the wrong kind or below the minimum is still refused", async () => {
    for (const maxDiffBytes of ["9000000", -1, 9_000_000.5]) {
      const read = await call("get_worker_changes", { environmentId: "env-1", maxDiffBytes });
      expect(read.isError || read.error !== "").toBe(true);
      expect(read.text + read.error).toContain("maxDiffBytes");
    }
    expect(ran("get_coordinator_worker_changes")).toEqual([]);
  });

  test("a misspelt field is refused by name, with the fields there are", async () => {
    const read = await call("get_worker_changes", {
      environmentId: "env-1",
      requestId: "read-changes-1",
      maxDifBytes: 10,
    });
    const said = read.text + read.error;
    expect(read.isError || read.error !== "").toBe(true);
    expect(said).toContain("maxDifBytes");
    expect(said).toContain("Not a field of this tool. It takes");
    expect(said).toContain("maxDiffBytes");
    expect(said).not.toContain("requestId");
    expect(ran("get_coordinator_worker_changes")).toEqual([]);
  });

  test("a misspelt filter is refused by name, also by a read whose schema would drop it", async () => {
    const pulls = { kind: "pulls", state: "open" };
    overrides.set("list_github_repository_pull_requests", () => ({ pullRequests: [] }));
    overrides.set("read_github_api", () => ({ status: 200, data: {}, truncated: false }));
    for (const [args, field] of [
      [{ ...pulls, brnch: "main", requestId: "read-1" }, "brnch"],
      [{ kind: "api", pth: "/user" }, "pth"],
    ] as const) {
      const read = await call("github_read", args);
      const said = read.text + read.error;
      expect(read.isError || read.error !== "").toBe(true);
      expect(said).toContain(field);
      expect(said).toMatch(/Not a field of this tool\. It takes .*\bbranch\b.*\bpath\b/);
      expect(said).not.toContain("requestId");
    }
    expect(ran("list_github_repository_pull_requests")).toEqual([]);
    expect(ran("read_github_api")).toEqual([]);
    // The same read without the mistake runs, its unneeded request ID included.
    expect((await call("github_read", { ...pulls, requestId: "read-1" })).isError).toBe(false);
    expect(ran("list_github_repository_pull_requests")).toHaveLength(1);
  });

  test("a misspelt option of a change is refused, and nothing is changed", async () => {
    const rerun = "rerun_github_project_workflow_run";
    overrides.set(rerun, () => ({ runId: 5, failedJobsOnly: false }));
    const args = { kind: "rerun", actionsRun: 5 };
    const wrong = await call("github_write", { ...args, failedJobOnly: false });
    expect(wrong.isError || wrong.error !== "").toBe(true);
    expect(wrong.text + wrong.error).toContain("failedJobOnly");
    expect(wrong.text + wrong.error).toContain("failedJobsOnly");
    expect(ran(rerun)).toEqual([]);
    // Coordinators are told to send a request ID with every change, and a
    // scheduled action always does, so this tool still runs with one.
    const right = await call("github_write", {
      ...args,
      failedJobsOnly: false,
      requestId: "rerun-1",
    });
    expect(right.isError).toBe(false);
    expect(ran(rerun)).toEqual([{ projectId: "project-1", runId: 5, failedJobsOnly: false }]);
  });

  test("every bounded number of a reading tool is a limit, an offset or an id", async () => {
    type Tool = {
      name: string;
      annotations?: Record<string, boolean>;
      inputSchema?: Record<string, unknown> & {
        properties?: Record<string, { maximum?: number }>;
      };
    };
    const list = async ({ url, token }: { url: string; token: string }) =>
      ((await rpc(url, token, "tools/list", {})).body.result?.tools ?? []) as Tool[];
    const project = await list(harness.coordinatorCredential(coordinatorRoleCapabilities("main")));
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        projectId: ORKESTRATOR_WORKSPACE_ID,
        lifecycleState: "ready",
        conversations: [{ id: "chat", role: "main", mailboxIncarnationId: "mailbox" }],
      },
    }));
    const home = await list(
      harness.server.issueCoordinatorCredential({
        role: "coordinator",
        projectId: ORKESTRATOR_WORKSPACE_ID,
        coordinatorId: "home",
        conversationId: "chat",
        mailboxIncarnationId: "mailbox",
        capabilities: ["home", "home-projects", "home-delegation"],
      }),
    );
    expect(project.map((tool) => tool.name)).toContain("github_read");
    expect(home.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["read_home_file", "get_project_status"]),
    );
    const limits = new Set<string>();
    const others = new Set<string>();
    for (const tool of [...project, ...home]) {
      // Unknown fields are told from the top-level properties, so those must be all there is.
      expect(tool.inputSchema?.type).toBe("object");
      for (const keyword of ["anyOf", "oneOf", "allOf"])
        expect(tool.inputSchema).not.toHaveProperty(keyword);
      if (!tool.annotations?.readOnlyHint) continue;
      for (const [field, property] of Object.entries(tool.inputSchema?.properties ?? {})) {
        if (typeof property.maximum !== "number") continue;
        (READ_LIMIT_FIELD.test(field) ? limits : others).add(field);
      }
    }
    // A new limit under another name must be added to READ_LIMIT_FIELD.
    expect([...others].sort()).toEqual(["actionsRun", "copyOffset", "number", "offset"]);
    expect(limits).toContain("limit");
    expect(limits).toContain("maxDiffBytes");
  });
});
