import { describe, expect, test } from "bun:test";
import { GITHUB_ANY_REPOSITORY_WRITE_COMMANDS } from "@orkestrator/protocol/contract/domains/pull-requests";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

/** A coordinator's GitHub tools (`github-tools.ts`) over the real Control MCP server. */
describe("Control MCP GitHub tools", () => {
  const harness = useControlMcpServerHarness();
  const { invocations, overrides, coordinatorCredential } = harness;

  async function toolNames(capabilities: string[]): Promise<string[]> {
    const descriptor = coordinatorCredential(capabilities);
    const listed = await rpc(descriptor.url, descriptor.token, "tools/list");
    return listed.body.result?.tools?.map(({ name }) => name) ?? [];
  }

  async function call(name: string, args: Record<string, unknown>) {
    const descriptor = coordinatorCredential(coordinatorRoleCapabilities("main"));
    const answer = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name,
      arguments: args,
    });
    return answer.body.result as
      | {
          isError?: boolean;
          structuredContent?: Record<string, unknown>;
          content?: Array<{ text?: string }>;
        }
      | undefined;
  }

  const argsOf = (command: string) =>
    invocations.findLast((entry) => entry.command === command)?.args;

  test("the main coordinator is offered both tools; a side agent is not", async () => {
    const main = await toolNames(coordinatorRoleCapabilities("main"));
    expect(main).toContain("github_read");
    expect(main).toContain("github_write");
    const side = await toolNames(coordinatorRoleCapabilities("side"));
    expect(side).not.toContain("github_read");
    expect(side).not.toContain("github_write");
  });

  test("a read names the coordinator's project, and another repository when asked", async () => {
    overrides.set("list_github_repository_issues", () => ({
      repository: "acme/other",
      items: [],
      truncated: false,
    }));
    const result = await call("github_read", {
      kind: "issues",
      repository: "acme/other",
      state: "all",
      labels: ["bug"],
      query: "crash in:title",
    });
    expect(result?.isError).not.toBe(true);
    expect(result?.structuredContent).toMatchObject({ repository: "acme/other" });
    expect(argsOf("list_github_repository_issues")).toEqual({
      projectId: "project-1",
      repository: "acme/other",
      state: "all",
      labels: ["bug"],
      query: "crash in:title",
    });
  });

  test.each([{}, { query: "author:ada" }])(
    "pull request lists forward label filters with or without a query",
    async (search) => {
      overrides.set("list_github_repository_pull_requests", () => ({
        repository: "acme/web",
        items: [],
        truncated: false,
      }));
      const result = await call("github_read", {
        kind: "pulls",
        labels: ["needs review"],
        ...search,
      });
      expect(result?.isError).not.toBe(true);
      expect(argsOf("list_github_repository_pull_requests")).toEqual({
        projectId: "project-1",
        labels: ["needs review"],
        ...search,
      });
    },
  );

  test("a partial write sends its completed and failed steps in both result formats", async () => {
    const partial = {
      outcome: "partial",
      completed: [{ step: "remove review requests", values: ["ada"] }],
      failed: { step: "request reviews", values: ["bo"], message: "GitHub denied permission." },
    };
    overrides.set("request_github_project_reviewers", () => partial);
    const result = await call("github_write", {
      kind: "reviewers",
      number: 7,
      addReviewers: ["bo"],
      removeReviewers: ["ada"],
    });
    expect(result?.structuredContent).toEqual(partial);
    expect(result?.content?.[0]?.text).toBe(JSON.stringify(partial));
  });

  test("each read kind reaches its command, and a missing number or runId is refused first", async () => {
    const reads: Array<[string, string, Record<string, unknown>]> = [
      ["issue", "get_github_repository_issue", { number: 4 }],
      ["pulls", "list_github_repository_pull_requests", {}],
      ["pull", "get_github_repository_pull_request", { number: 7 }],
      ["runs", "list_github_workflow_runs", { branch: "main", status: "failure" }],
      ["run", "get_github_workflow_run", { actionsRun: 99, failedLogs: true }],
      ["api", "read_github_api", { path: "/repos/acme/web/releases" }],
    ];
    for (const [kind, command, extra] of reads) {
      overrides.set(command, () => ({ ok: true }));
      const result = await call("github_read", { kind, ...extra });
      expect(result?.isError).not.toBe(true);
      const { actionsRun, ...rest } = extra;
      expect(argsOf(command)).toEqual({
        projectId: "project-1",
        ...rest,
        ...(actionsRun === undefined ? {} : { runId: actionsRun }),
      });
    }
    for (const kind of ["issue", "pull", "run", "api"]) {
      const before = invocations.length;
      const refused = await call("github_read", { kind });
      expect(refused?.isError).toBe(true);
      expect(invocations.slice(before).some((entry) => entry.command.includes("github"))).toBe(
        false,
      );
    }
  });

  test("writes take no repository and always name the coordinator's project", async () => {
    overrides.set("add_github_project_comment", () => ({
      repository: "acme/web",
      number: 3,
      htmlUrl: "https://github.com/acme/web/issues/3#issuecomment-1",
    }));
    overrides.set("update_github_project_issue", () => ({
      repository: "acme/web",
      number: 3,
      htmlUrl: "https://github.com/acme/web/issues/3",
    }));
    overrides.set("request_github_project_reviewers", () => ({
      repository: "acme/web",
      number: 8,
      htmlUrl: "https://github.com/acme/web/pull/8",
    }));
    overrides.set("rerun_github_project_workflow_run", () => ({
      repository: "acme/web",
      runId: 5,
      failedJobsOnly: true,
    }));

    expect(
      (await call("github_write", { kind: "comment", number: 3, body: "Done" }))?.isError,
    ).not.toBe(true);
    expect(argsOf("add_github_project_comment")).toEqual({
      projectId: "project-1",
      number: 3,
      body: "Done",
    });

    await call("github_write", {
      kind: "update",
      number: 3,
      state: "closed",
      stateReason: "completed",
      addLabels: ["done"],
      removeAssignees: ["ada"],
    });
    expect(argsOf("update_github_project_issue")).toEqual({
      projectId: "project-1",
      number: 3,
      state: "closed",
      stateReason: "completed",
      addLabels: ["done"],
      removeAssignees: ["ada"],
    });

    await call("github_write", {
      kind: "reviewers",
      number: 8,
      addReviewers: ["ada", "acme/core"],
    });
    expect(argsOf("request_github_project_reviewers")).toEqual({
      projectId: "project-1",
      number: 8,
      add: ["ada", "acme/core"],
    });

    await call("github_write", { kind: "rerun", actionsRun: 5 });
    expect(argsOf("rerun_github_project_workflow_run")).toEqual({
      projectId: "project-1",
      runId: 5,
    });
  });

  test("github_write has no repository argument, and an extra one is refused", async () => {
    const descriptor = coordinatorCredential(coordinatorRoleCapabilities("main"));
    const listed = await rpc(descriptor.url, descriptor.token, "tools/list");
    const tool = listed.body.result?.tools?.find(({ name }) => name === "github_write") as
      { inputSchema?: { properties?: Record<string, unknown> } } | undefined;
    expect(Object.keys(tool?.inputSchema?.properties ?? {})).not.toContain("repository");
    expect(Object.keys(tool?.inputSchema?.properties ?? {})).not.toContain("projectId");
    const before = invocations.length;
    const answer = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "github_write",
      arguments: { kind: "comment", number: 3, body: "Hello", repository: "someone/else" },
    });
    expect(JSON.stringify(answer.body)).toContain("Not a field of this tool");
    expect(invocations.slice(before).filter(({ command }) => command.includes("github"))).toEqual(
      [],
    );
  });

  test("merge binds the PR number to the authenticated coordinator", async () => {
    overrides.set("merge_coordinator_pr", () => ({
      url: "https://github.com/acme/project/pull/3",
      method: "squash",
      sha: "a".repeat(40),
    }));
    const result = await call("github_write", { kind: "merge", number: 3 });
    expect(result?.isError).not.toBe(true);
    expect(argsOf("merge_coordinator_pr")).toEqual({
      scope: {
        projectId: "project-1",
        coordinatorId: "coordinator-1",
        conversationId: "conversation-1",
      },
      number: 3,
    });
  });
  test("cancel-merge takes a request back for the authenticated coordinator", async () => {
    overrides.set("cancel_coordinator_merge", () => ({
      url: "https://github.com/acme/project/pull/3",
      ended: true,
    }));
    const result = await call("github_write", { kind: "cancel-merge", number: 3 });
    expect(result?.isError).not.toBe(true);
    expect(argsOf("cancel_coordinator_merge")).toEqual({
      scope: {
        projectId: "project-1",
        coordinatorId: "coordinator-1",
        conversationId: "conversation-1",
      },
      number: 3,
    });
  });
  test("a scheduled action cannot merge, whatever turn set its schedule", async () => {
    overrides.set("merge_coordinator_pr", () => ({ url: "unexpected", method: "merge", sha: "x" }));
    for (const turnOrigin of ["user", "mail"] as const) {
      const descriptor = coordinatorCredential(coordinatorRoleCapabilities("main"), {
        turnOrigin,
      });
      const answer = await rpc(descriptor.url, descriptor.token, "tools/call", {
        name: "github_write",
        arguments: { kind: "merge", number: 3 },
      });
      const result = answer.body.result as
        { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
      expect(result?.isError).toBe(true);
      expect(result?.content?.[0]?.text).toContain("Scheduled actions cannot merge");
    }
    expect(argsOf("merge_coordinator_pr")).toBeUndefined();
  });
  test("a write missing its target is refused before any command runs", async () => {
    for (const args of [
      { kind: "comment", body: "x" },
      { kind: "comment", number: 1 },
      { kind: "update" },
      { kind: "rerun" },
    ]) {
      const before = invocations.length;
      expect((await call("github_write", args))?.isError).toBe(true);
      expect(invocations.slice(before).some((entry) => entry.command.includes("github"))).toBe(
        false,
      );
    }
  });

  test("the command boundary refuses the viewer's writes, which name any owner/repo", async () => {
    coordinatorCredential(coordinatorRoleCapabilities("main"));
    const guarded = harness.server as unknown as {
      coordinatorInvoker(
        scope: Record<string, unknown>,
      ): Promise<{ ok: boolean; invoke: ControlMcpInvoker }>;
    };
    const checked = await guarded.coordinatorInvoker({
      role: "coordinator",
      projectId: "project-1",
      coordinatorId: "coordinator-1",
      conversationId: "conversation-1",
      mailboxIncarnationId: "incarnation-1",
      capabilities: coordinatorRoleCapabilities("main"),
    });
    expect(GITHUB_ANY_REPOSITORY_WRITE_COMMANDS).toContain("add_github_pull_request_comment");
    expect(GITHUB_ANY_REPOSITORY_WRITE_COMMANDS).toContain("merge_github_pull_request");
    for (const command of GITHUB_ANY_REPOSITORY_WRITE_COMMANDS) {
      await expect(
        checked.invoke(command, { owner: "someone", repo: "else", number: 1, body: "x" }),
      ).rejects.toThrow("Coordinator capability denied");
    }
    expect(
      invocations.filter((entry) => GITHUB_ANY_REPOSITORY_WRITE_COMMANDS.includes(entry.command)),
    ).toEqual([]);
  });
});
