import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { agentsMdRequestKey } from "../agents-md-pr.js";
import { MailWorld } from "../agent-mail-world-test-support.js";
import {
  AGENTS_MD_CHECKS_WAIT_MS,
  AGENTS_MD_UNANSWERED_WAIT_MS,
  executeAgentsMdUpdate,
} from "./agents-md-update.js";
import { NodeOutcomeUnknownError, NodeUnavailableError } from "./node-link.js";
import {
  NodeActionRequests,
  parseNodeActionApproval,
  type NodeActionRequest,
} from "./node-action-requests.js";
import { NodeOutcomeLedger, routeToNode } from "./node-routing.js";
import { stopTestNodeNetworks, TestNodeNetwork, settle } from "./node-network-test-support.js";

afterEach(stopTestNodeNetworks);
import type { NodePortal } from "./node-portal.js";
import { NodeCoordination } from "./node-coordination.js";

/**
 * The `update-agents-md` approval: the user's edited entries reach the node
 * owning the project copy, the outcome and the pull request URL are mailed
 * to the coordinator, and an approval interrupted by a restart resumes once.
 */

const worlds: MailWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

type Call = { command: string; args: Record<string, unknown> };

async function setup(options: {
  invoke?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  invokeOnNode?: (args: Record<string, unknown>) => Promise<unknown>;
  portal?: NodePortal;
  routed?: boolean;
}) {
  const world = await MailWorld.create();
  worlds.push(world);
  const main = await world.main();
  const calls: Call[] = [];
  const outcomes = new NodeOutcomeLedger();
  const instance = new NodeCoordination({
    storage: world.storage,
    nodes: {
      listControllers: () => [],
      mostRecentControllerId: () => undefined,
      selfIdentity: async () => "bk_self",
      link: () => null,
      getNode: async () => ({ displayName: "node" }),
      subscribe: () => () => undefined,
      listNodes: async () => ({ nodes: [] }),
      mode: () => "command",
    } as never,
    portal:
      options.portal ??
      ({
        outcomes,
        readModel: { onNodeEvent: () => () => undefined },
        invokeOnNode: async (args: Record<string, unknown>) => {
          calls.push({ command: `node:${String(args.command)}`, args });
          if (options.routed)
            return routeToNode({
              nodeId: args.nodeId as never,
              command: String(args.command),
              args: args.args as Record<string, unknown>,
              requestKey: String(args.requestKey),
              outcomes,
              link: {
                connected: true,
                invoke: async <T>() => (await options.invokeOnNode?.(args)) as T,
              },
            });
          return options.invokeOnNode?.(args) ?? { outcome: "ok", result: {} };
        },
      } as never),
    invoke: (async (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      return options.invoke?.(command, args);
    }) as never,
    emit: () => undefined,
  });
  const input = (nodeId = "bk_self") => ({
    requestId: `agents-md-${nodeId}`,
    kind: "update-agents-md",
    targets: [
      { nodeId, nodeName: nodeId === "bk_self" ? "this machine" : "Build box", projectId: "p1" },
    ],
    requestedBy: {
      coordinatorEnvironmentId: main.environmentId,
      coordinatorTabId: main.tabId,
      projectId: world.projectId,
    },
    reason: "Agreed in chat",
    agentsMd: { changes: [{ action: "add", text: "Use bun." }] },
  });
  return { world, main, calls, instance, input, outcomes };
}

const opened = {
  status: "opened",
  url: "https://github.com/acme/widgets/pull/9",
  branch: "orkestrator/agents-md-x",
  baseBranch: "main",
  outcomes: [],
};

describe("update-agents-md approval", () => {
  test("approval with the user's edits opens the PR on this node and mails the URL", async () => {
    const { world, main, calls, instance, input } = await setup({ invoke: async () => opened });
    const notice = spyOn(world.storage, "sendAgentMail");
    const request = await instance.createActionRequest(input());
    expect((await instance.createActionRequest(input())).requestId).toBe(request.requestId);
    const resolved = await instance.actions.resolve(
      request.requestId,
      "approve",
      parseNodeActionApproval({ changes: [{ action: "add", text: "Use bun, never npm." }] }),
    );
    expect(resolved).toMatchObject({
      state: "executed",
      result: { code: "pr-opened", url: opened.url },
    });
    expect(calls).toEqual([
      {
        command: "open_project_agents_md_pr",
        args: {
          projectId: "p1",
          requestKey: agentsMdRequestKey(request.requestId),
          changes: [{ action: "add", text: "Use bun, never npm." }],
          reason: "Agreed in chat",
          nodeName: "this machine",
        },
      },
    ]);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice.mock.calls[0]![1]).toMatchObject({
      toEnvironmentId: main.environmentId,
      toTabId: main.tabId,
    });
    expect(notice.mock.calls[0]![1].body).toContain(opened.url);
    instance.collector.dispose();
  });

  test("an approved occurrence and its reviewed digest reach the pull request command", async () => {
    const { calls, instance, input } = await setup({ invoke: async () => opened });
    const proposed = { action: "remove", text: "Use bun.", occurrence: 2 };
    const request = await instance.createActionRequest({
      ...input(),
      agentsMd: { changes: [proposed] },
    });
    expect(request.agentsMd?.changes).toEqual([proposed] as never);
    const approved = { ...proposed, matchDigest: "0123456789abcdef" };
    await instance.actions.resolve(
      request.requestId,
      "approve",
      parseNodeActionApproval({ changes: [approved] }),
    );
    expect(calls.map((call) => call.args.changes)).toEqual([[approved]]);
    instance.collector.dispose();
  });

  test("a decline never runs anything and tells the coordinator", async () => {
    const { world, calls, instance, input } = await setup({ invoke: async () => opened });
    const notice = spyOn(world.storage, "sendAgentMail");
    const request = await instance.createActionRequest(input());
    expect((await instance.actions.resolve(request.requestId, "reject")).state).toBe("rejected");
    expect(calls).toEqual([]);
    expect(notice.mock.calls[0]![1].subject).toContain("Request rejected");
    // The coordinator is told not to ask again in this conversation.
    expect(notice.mock.calls[0]![1].body).toContain("Do not propose these AGENTS.md entries again");
    instance.collector.dispose();
  });

  test("a failure (no gh sign-in) is reported with its code and what to do", async () => {
    const { instance, input } = await setup({
      invoke: async () => {
        throw Object.assign(
          new Error("The GitHub CLI is not signed in on this machine. Run `gh auth login` there."),
          {
            code: "gh-auth",
          },
        );
      },
    });
    const request = await instance.createActionRequest(input());
    const resolved = await instance.actions.resolve(request.requestId, "approve");
    expect(resolved.state).toBe("failed");
    expect(resolved.result).toMatchObject({ code: "gh-auth" });
    expect(resolved.result?.message).toContain("gh auth login");
    instance.collector.dispose();
  });

  test("a copy on another node runs there; a lost answer re-joins the same run", async () => {
    let attempts = 0;
    const { calls, instance, input } = await setup({
      invokeOnNode: async () => {
        attempts += 1;
        if (attempts === 1) throw new NodeOutcomeUnknownError("lost");
        if (attempts === 2) return { outcome: "unknown", outcomeId: "x" };
        return { outcome: "ok", result: { ...opened, status: "existing" } };
      },
    });
    const request = await instance.createActionRequest(input("bk_leaf"));
    const resolved = await instance.actions.resolve(request.requestId, "approve");
    expect(resolved).toMatchObject({ state: "executed", result: { code: "pr-existing" } });
    expect(calls.map((call) => call.command)).toEqual([
      "node:open_project_agents_md_pr",
      "node:open_project_agents_md_pr",
      "node:open_project_agents_md_pr",
    ]);
    expect(calls.map((call) => (call.args as { nodeId: string }).nodeId)).toEqual([
      "bk_leaf",
      "bk_leaf",
      "bk_leaf",
    ]);
    // Every attempt joins the same remote run and outcome record.
    expect(new Set(calls.map((call) => call.args.requestKey)).size).toBe(1);
    instance.collector.dispose();
  });

  test("the review preview reads the section on the owning node", async () => {
    const { calls, instance, input } = await setup({
      invokeOnNode: async () => ({
        outcome: "ok",
        result: { baseBranch: "main", section: { exists: true, entries: ["a"] } },
      }),
    });
    const request = await instance.createActionRequest(input("bk_leaf"));
    expect(await instance.previewAgentsMd(request.requestId)).toMatchObject({
      baseBranch: "main",
      nodeName: "Build box",
    });
    expect(calls[0]).toMatchObject({
      command: "node:read_project_agents_md_section",
      args: { nodeId: "bk_leaf", args: { projectId: "p1" } },
    });
    instance.collector.dispose();
  });

  test("injected entries are refused when the request is created or approved", async () => {
    const { instance, input } = await setup({});
    await expect(
      instance.createActionRequest({
        ...input(),
        agentsMd: { changes: [{ action: "add", text: "x\n## Escape" }] },
      }),
    ).rejects.toThrow("single line");
    expect(() =>
      parseNodeActionApproval({ changes: [{ action: "add", text: "## Escape" }] }),
    ).toThrow();
    expect(() => parseNodeActionApproval({ changes: [] })).toThrow();
    instance.collector.dispose();
  });
});

describe("an approval that covers merging", () => {
  const headSha = "a".repeat(40);
  const pull = { ...opened, headSha };
  const approval = {
    changes: [{ action: "add" as const, text: "Use bun, never npm." }],
    merge: true,
  };

  test("opens, then merges exactly that pull request, and one mail says so", async () => {
    const { world, calls, instance, input } = await setup({
      invoke: async (command) =>
        command === "open_project_agents_md_pr" ? pull : { status: "merged", mergeSha: headSha },
    });
    const notice = spyOn(world.storage, "sendAgentMail");
    try {
      const request = await instance.createActionRequest(input());
      const resolved = await instance.actions.resolve(request.requestId, "approve", approval);
      expect(resolved).toMatchObject({
        state: "executed",
        result: { code: "pr-merged", url: opened.url },
      });
      const requestKey = agentsMdRequestKey(request.requestId);
      expect(calls).toEqual([
        {
          command: "open_project_agents_md_pr",
          args: expect.objectContaining({ requestKey, changes: approval.changes, merge: true }),
        },
        {
          command: "merge_project_agents_md_pr",
          args: {
            projectId: "p1",
            requestKey,
            url: opened.url,
            changes: approval.changes,
            headSha,
            baseBranch: "main",
          },
        },
      ]);
      expect(notice).toHaveBeenCalledTimes(1);
      const body = notice.mock.calls[0]![1].body;
      expect(body).toContain(`is merged: ${opened.url}`);
      expect(body).toContain("Nothing is left to do");
      expect(
        await instance.actions.approvedAgentsMdPullRequest(world.projectId, opened.url),
      ).toEqual({ covers: "merging", headSha, baseBranch: "main" });
    } finally {
      instance.dispose();
    }
  });

  test("without it the pull request only opens, and the coordinator may not merge it by itself", async () => {
    for (const choice of [{ changes: approval.changes }, { ...approval, merge: false }]) {
      const { world, calls, instance, input } = await setup({ invoke: async () => pull });
      const notice = spyOn(world.storage, "sendAgentMail");
      try {
        const request = await instance.createActionRequest(input());
        const resolved = await instance.actions.resolve(request.requestId, "approve", choice);
        expect(resolved.result).toMatchObject({ code: "pr-opened" });
        expect(resolved.result?.message).toContain("It was not merged");
        expect(calls.map((call) => call.command)).toEqual(["open_project_agents_md_pr"]);
        expect(calls[0]!.args).not.toHaveProperty("merge");
        expect(notice.mock.calls[0]![1].body).toContain(
          "Do not merge it on your own, under Autonomous merge either",
        );
        expect(
          await instance.actions.approvedAgentsMdPullRequest(world.projectId, opened.url),
        ).toEqual({ covers: "opening" });
      } finally {
        instance.dispose();
      }
    }
  });

  test("GitHub's refusal leaves it open: one mail with the reason and the link", async () => {
    const { world, instance, input } = await setup({
      invoke: async (command) =>
        command === "open_project_agents_md_pr"
          ? pull
          : { status: "refused", reason: "A review is required.", pullRequest: "open" },
    });
    const notice = spyOn(world.storage, "sendAgentMail");
    try {
      const request = await instance.createActionRequest(input());
      const resolved = await instance.actions.resolve(request.requestId, "approve", approval);
      expect(resolved).toMatchObject({ state: "executed", result: { code: "pr-not-merged" } });
      expect(resolved.result?.message).toContain("is open, not merged");
      expect(resolved.result?.message).toContain("A review is required.");
      expect(resolved.result?.message).toContain(opened.url);
      await instance.actions.resumeInterrupted();
      expect(notice).toHaveBeenCalledTimes(1);
      expect(notice.mock.calls[0]![1].body).toContain("Tell the user the reason once");
    } finally {
      instance.dispose();
    }
  });

  for (const [state, code, says, advice] of [
    ["closed", "pr-closed", "was closed, so nothing was saved", "Do not reopen or merge it"],
    [
      "merged",
      "pr-merged-other",
      "was merged, but not as you approved it",
      "Do not say the decision was saved",
    ],
    [undefined, "pr-not-merged", "was not merged", "Tell the user the reason once"],
  ] as const)
    test(`a pull request ${state ? `somebody ${state}` : "in an unknown state"} is never called open`, async () => {
      const { world, instance, input } = await setup({
        invoke: async (command) =>
          command === "open_project_agents_md_pr"
            ? // Found by a replay: only the merge step can say what merged.
              { ...pull, status: "existing" }
            : { status: "refused", reason: "Why.", ...(state ? { pullRequest: state } : {}) },
      });
      const notice = spyOn(world.storage, "sendAgentMail");
      try {
        const request = await instance.createActionRequest(input());
        const { result } = await instance.actions.resolve(request.requestId, "approve", approval);
        expect(result).toMatchObject({ code, url: opened.url });
        expect(result?.message).toContain(says);
        expect(notice).toHaveBeenCalledTimes(1);
        const body = notice.mock.calls[0]![1].body;
        expect(body).toContain(advice);
        expect(body).not.toContain("is open");
        if (state) expect(body).not.toContain("the user merges it");
      } finally {
        instance.dispose();
      }
    });

  test("an older machine still opens it; the message says it was not merged and why", async () => {
    const network = new TestNodeNetwork();
    const command = await network.add("command", { forceRegistration: true });
    const leaf = await network.add("leaf");
    let sent: Record<string, unknown> | undefined;
    leaf.commands.set("open_project_agents_md_pr", (args) => {
      sent = args as Record<string, unknown>;
      return opened;
    });
    leaf.commands.set("merge_project_agents_md_pr", () => {
      throw Object.assign(new Error("Unknown backend command: merge_project_agents_md_pr"), {
        code: "unknown-command",
      });
    });
    let instance: NodeCoordination | undefined;
    try {
      await command.service.addNode({
        routes: [{ id: "primary" as never, kind: "https", enabled: true, origin: leaf.origin }],
        token: leaf.token,
      });
      await settle(40);
      const made = await setup({ portal: command.portal });
      instance = made.instance;
      const notice = spyOn(made.world.storage, "sendAgentMail");
      const request = await instance.createActionRequest(made.input("bk_leaf"));
      const resolved = await instance.actions.resolve(request.requestId, "approve", approval);
      expect(sent).toMatchObject({ projectId: "p1" });
      expect(resolved).toMatchObject({
        state: "executed",
        result: { code: "pr-not-merged", url: opened.url },
      });
      expect(resolved.result?.message).toContain("Build box runs an older Orkestrator");
      expect(notice).toHaveBeenCalledTimes(1);
    } finally {
      instance?.dispose();
      for (const node of network.nodes.values()) {
        node.portal.stop();
        await node.service.stop();
      }
    }
  });

  test("a connection lost after opening goes on with the same pull request, without a failure", async () => {
    let online = true;
    const { world, calls, instance, input } = await setup({
      invokeOnNode: async (args) => {
        if (!online) throw new NodeUnavailableError("offline");
        if (args.command === "open_project_agents_md_pr") {
          online = false;
          return { outcome: "ok", result: pull };
        }
        return { outcome: "ok", result: { status: "merged" } };
      },
    });
    const notice = spyOn(world.storage, "sendAgentMail");
    try {
      const request = await instance.createActionRequest(input("bk_leaf"));
      const resolved = await instance.actions.resolve(request.requestId, "approve", approval);
      expect(resolved).toMatchObject({
        state: "approved",
        pullRequest: { url: opened.url, headSha },
      });
      expect(notice).not.toHaveBeenCalled();
      online = true;
      await instance.actions.resumeInterrupted();
      await instance.actions.resumeInterrupted();
      expect(await instance.actions.get(request.requestId)).toMatchObject({
        state: "executed",
        result: { code: "pr-merged" },
      });
      expect(
        calls.filter((call) => call.command === "node:open_project_agents_md_pr"),
      ).toHaveLength(1);
      expect(notice).toHaveBeenCalledTimes(1);
    } finally {
      instance.dispose();
    }
  });

  test("waits for checks and unanswered questions only so long, and keeps the reason", async () => {
    const start = Date.parse("2026-01-01T00:00:00Z");
    let now = start;
    let answer: Record<string, unknown> = {
      status: "waiting",
      waitingFor: "checks",
      reason: "Checks still run: “build”.",
      headSha,
    };
    const request = {
      requestId: "r",
      kind: "update-agents-md",
      state: "approved",
      targets: [{ nodeId: "bk_self", nodeName: "this machine", projectId: "p1" }],
      agentsMd: { changes: approval.changes },
      pullRequest: {
        url: opened.url,
        baseBranch: "main",
        openedAt: new Date(start).toISOString(),
      },
    } as unknown as NodeActionRequest;
    const commands: string[] = [];
    const run = () =>
      executeAgentsMdUpdate(
        request,
        approval,
        {
          pullRequest: async (value) => {
            request.pullRequest = value;
          },
        },
        {
          now: () => now,
          onTargetNode: async (_node, command) => {
            commands.push(command);
            return { outcome: "ok", result: answer as never };
          },
        },
      );
    expect(await run()).toMatchObject({ code: "pr-waiting", retryAfterMs: 0 });
    // The commit the first answer named is the only one that may merge later.
    expect(request.pullRequest).toMatchObject({ headSha, baseBranch: "main" });
    now = start + 11 * 60_000;
    expect(await run()).toMatchObject({ code: "pr-waiting", retryAfterMs: 120_000 });
    now = start + AGENTS_MD_CHECKS_WAIT_MS;
    const late = await run();
    expect(late.code).toBe("pr-not-merged");
    expect(late.message).toContain("“build”");
    expect(late.message).toContain("after 24 hours");

    // GitHub gives no answer: counted from the first silence, not from the opening.
    now = start + 2 * 60 * 60_000;
    answer = { status: "waiting", waitingFor: "github", reason: "GitHub did not answer." };
    expect((await run()).code).toBe("pr-waiting");
    now += AGENTS_MD_UNANSWERED_WAIT_MS - 1;
    expect((await run()).code).toBe("pr-waiting");
    now += 1;
    expect((await run()).message).toContain("after an hour");
    expect(new Set(commands)).toEqual(new Set(["merge_project_agents_md_pr"]));
  });
});

test("the merge names the approved base branch, and a request that stored none names none", async () => {
  const changes = [{ action: "add" as const, text: "Use bun." }];
  for (const baseBranch of ["main", undefined]) {
    const sent: Record<string, unknown>[] = [];
    await executeAgentsMdUpdate(
      {
        requestId: "r",
        targets: [{ nodeId: "bk_self", nodeName: "this machine", projectId: "p1" }],
        agentsMd: { changes },
        pullRequest: { url: opened.url, openedAt: new Date().toISOString(), baseBranch },
      } as unknown as NodeActionRequest,
      { merge: true, changes },
      { pullRequest: async () => undefined },
      {
        onTargetNode: async (_node, _command, args) => {
          sent.push(args);
          return { outcome: "ok", result: { status: "merged" } as never };
        },
      },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.baseBranch).toBe(baseBranch);
    expect("baseBranch" in sent[0]!).toBe(baseBranch !== undefined);
  }
});

describe("restart mid-approval", () => {
  test("an approved request a restart interrupted runs once more with the user's edits", async () => {
    let saved: NodeActionRequest[] = [];
    const store = {
      load: async () => structuredClone(saved),
      save: async (requests: NodeActionRequest[]) => {
        saved = structuredClone(requests);
      },
      emit: () => undefined,
    };
    const first = new NodeActionRequests({
      ...store,
      executors: {
        // The process dies while the pull request is being opened.
        "update-agents-md": () => new Promise(() => undefined),
      },
    });
    const request = await first.create({
      requestId: "r1",
      kind: "update-agents-md",
      targets: [{ nodeId: "bk_self", nodeName: "this machine", projectId: "p1" }],
      requestedBy: { coordinatorEnvironmentId: "c", coordinatorTabId: "t", projectId: "p1" },
      reason: "why",
      agentsMd: { changes: [{ action: "add", text: "Original." }] },
    });
    void first.resolve(request.requestId, "approve", {
      changes: [{ action: "add", text: "Edited." }],
    });
    await Bun.sleep(10);
    expect(saved[0]).toMatchObject({
      state: "approved",
      approval: { changes: [{ action: "add", text: "Edited." }] },
    });

    const runs: unknown[] = [];
    const notified: string[] = [];
    const second = new NodeActionRequests({
      ...store,
      executors: {
        "update-agents-md": async (_request, approval) => {
          runs.push(approval.changes);
          return { code: "pr-existing", message: "already open", url: "https://x/pull/1" };
        },
      },
      notify: async (entry) => {
        notified.push(entry.state);
      },
    });
    await second.resumeInterrupted();
    await second.resumeInterrupted();
    expect(runs).toEqual([[{ action: "add", text: "Edited." }]]);
    expect(notified).toEqual(["executed"]);
    expect(await second.get("r1")).toMatchObject({
      state: "executed",
      result: { url: "https://x/pull/1" },
    });
  });

  test("a pending request survives a restart and can still be approved once", async () => {
    let saved: NodeActionRequest[] = [];
    const store = {
      load: async () => structuredClone(saved),
      save: async (requests: NodeActionRequest[]) => {
        saved = structuredClone(requests);
      },
      emit: () => undefined,
    };
    let runs = 0;
    const executors = {
      "update-agents-md": async () => {
        runs += 1;
        return { code: "pr-opened", message: "ok" };
      },
    };
    const before = new NodeActionRequests({ ...store, executors });
    await before.create({
      requestId: "r2",
      kind: "update-agents-md",
      targets: [{ nodeId: "bk_self", nodeName: "this machine", projectId: "p1" }],
      requestedBy: { coordinatorEnvironmentId: "c", coordinatorTabId: "t", projectId: "p1" },
      agentsMd: { changes: [{ action: "add", text: "A." }] },
    });
    const after = new NodeActionRequests({ ...store, executors });
    await after.resumeInterrupted();
    expect(runs).toBe(0);
    expect((await after.resolve("r2", "approve")).state).toBe("executed");
    await expect(after.resolve("r2", "approve")).rejects.toThrow("already executed");
    expect(runs).toBe(1);
  });
});

describe("routed AGENTS.md outcomes", () => {
  for (const succeeds of [true, false]) {
    test(`lost replies ${succeeds ? "are settled by success" : "leave one durable notice"}`, async () => {
      let attempts = 0;
      const { instance, input, outcomes, world, main } = await setup({
        routed: true,
        invokeOnNode: async () => {
          if (++attempts === 1 || !succeeds) throw new NodeOutcomeUnknownError("timeout");
          return opened;
        },
      });
      const notice = spyOn(world.storage, "sendAgentMail");
      try {
        const request = await instance.createActionRequest(input("bk_leaf"));
        // Also settle records written by the former attempt-specific keys.
        if (succeeds)
          await outcomes.record({
            nodeId: "bk_leaf" as never,
            command: "open_project_agents_md_pr",
            requestKey: `agents-md:${request.requestId}:0`,
          });
        const result = await instance.actions.resolve(request.requestId, "approve");
        expect(result.state).toBe(succeeds ? "executed" : "outcome-unknown");
        expect(attempts).toBe(succeeds ? 2 : 5);
        expect(outcomes.list()).toHaveLength(succeeds ? 0 : 1);
        expect(notice).toHaveBeenCalledTimes(1);
        expect(notice.mock.calls[0]![1].toTabId).toBe(main.tabId);
      } finally {
        instance.dispose();
      }
    });
  }
  test("offline approved requests stay retryable until reconciliation succeeds", async () => {
    let online = false;
    const { instance, input, world } = await setup({
      invokeOnNode: async () => {
        if (!online) throw new NodeUnavailableError("offline");
        return { outcome: "ok", result: opened };
      },
    });
    const notice = spyOn(world.storage, "sendAgentMail");
    try {
      const request = await instance.createActionRequest(input("bk_leaf"));
      const approval = { changes: [{ action: "add" as const, text: "Edited." }] };
      expect(await instance.actions.resolve(request.requestId, "approve", approval)).toMatchObject({
        state: "approved",
        approval,
        result: { code: "node-unavailable" },
      });
      expect(notice).not.toHaveBeenCalled();
      online = true;
      instance.start();
      for (
        let attempt = 0;
        attempt < 100 && (await instance.actions.get(request.requestId))?.state !== "executed";
        attempt++
      )
        await Bun.sleep(10);
      expect((await instance.actions.get(request.requestId))?.state).toBe("executed");
      expect(notice).toHaveBeenCalledTimes(1);
    } finally {
      instance.dispose();
    }
  });
  test("a remote command failure preserves its code and message through the node link", async () => {
    const network = new TestNodeNetwork();
    const command = await network.add("command", { forceRegistration: true });
    const leaf = await network.add("leaf");
    leaf.commands.set("open_project_agents_md_pr", () => {
      throw Object.assign(new Error("Sign in with gh on Build box."), { code: "gh-auth" });
    });
    let instance: NodeCoordination | undefined;
    try {
      await command.service.addNode({
        routes: [{ id: "primary" as never, kind: "https", enabled: true, origin: leaf.origin }],
        token: leaf.token,
      });
      await settle(40);
      const setupResult = await setup({ portal: command.portal });
      instance = setupResult.instance;
      const notice = spyOn(setupResult.world.storage, "sendAgentMail");
      const request = await instance.createActionRequest(setupResult.input("bk_leaf"));
      expect(await instance.actions.resolve(request.requestId, "approve")).toMatchObject({
        state: "failed",
        result: { code: "gh-auth", message: "Sign in with gh on Build box." },
      });
      expect(
        leaf.received.filter((call) => call.command === "open_project_agents_md_pr"),
      ).toHaveLength(1);
      expect(notice.mock.calls[0]![1].body).toContain("Sign in with gh on Build box.");
    } finally {
      instance?.dispose();
      for (const node of network.nodes.values()) {
        node.portal.stop();
        await node.service.stop();
      }
    }
  });
});
