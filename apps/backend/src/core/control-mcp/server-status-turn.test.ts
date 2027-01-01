import { describe, expect, test } from "bun:test";
import { COORDINATOR_STATUS_TURN_REFUSAL } from "@orkestrator/protocol/coordinator";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

type Shape = {
  type?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Shape[];
  items?: Shape;
  minimum?: number;
  required?: string[];
  properties?: Record<string, Shape>;
};

/** The smallest value a tool's published input schema asks for. */
function sample(shape: Shape): unknown {
  if (shape.enum) return shape.enum[0];
  if (shape.const !== undefined) return shape.const;
  if (shape.anyOf) return sample(shape.anyOf[0]!);
  if (shape.type === "array") return shape.items ? [sample(shape.items)] : [];
  if (shape.type === "integer" || shape.type === "number") return shape.minimum ?? 1;
  if (shape.type === "boolean") return true;
  if (shape.type === "string") return "x";
  return Object.fromEntries(
    (shape.required ?? []).map((name) => [name, sample(shape.properties?.[name] ?? {})]),
  );
}

/**
 * While a project coordinator's newest turn answers Orkestrator's status
 * question, its tools only read, reply and acknowledge.
 */
describe("a status question's turn in a project coordinator", () => {
  const harness = useControlMcpServerHarness();

  function setup(
    statusTurn: object | undefined,
    extra: { turnOrigin?: "user" | "mail" } = {},
    conversation: object = {},
  ) {
    const credential = harness.coordinatorCredential(
      Array.from(coordinatorRoleCapabilities("main")),
      extra,
    );
    harness.overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "coordinator-1",
        lifecycleState: "ready",
        conversations: [
          {
            id: "conversation-1",
            role: "main",
            tabId: "coordinator-tab",
            mailboxIncarnationId: "incarnation-1",
            ...(statusTurn ? { statusTurn } : {}),
            ...conversation,
          },
        ],
      },
    }));
    const served = new Set<string>();
    const serve = async () => {
      const before = harness.invocations.length;
      const { body } = await rpc(credential.url, credential.token, "tools/list");
      for (const { command } of harness.invocations.slice(before)) served.add(command);
      return body.result!.tools!;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const before = harness.invocations.length;
      const { response, body } = await rpc(credential.url, credential.token, "tools/call", {
        name,
        arguments: args,
      });
      return {
        response,
        body,
        text: JSON.stringify(body),
        // Everything the call ran besides what serving any request reads.
        ran: harness.invocations
          .slice(before)
          .map((invocation) => invocation.command)
          .filter((command) => !served.has(command)),
      };
    };
    return { serve, call };
  }

  const launch = { requestId: "r1", environmentId: "env-1", command: "bun test" };
  const ticket = { projectId: "project-1", requestId: "r2", title: "New work" };

  test("work tools are refused before they run anything", async () => {
    const { serve, call } = setup({ previousTurnStartedAt: "2026-12-01T00:00:00.000Z" });
    await serve();
    harness.overrides.set("launch_coordinator_terminal", () => ({ status: "started" }));
    harness.overrides.set("create_kanban_task", () => ({ id: "ticket" }));
    for (const [name, args] of [
      ["launch_terminal", launch],
      ["create_ticket", ticket],
    ] as const) {
      const refused = await call(name, args);
      expect(refused.text).toContain(COORDINATOR_STATUS_TURN_REFUSAL);
      expect(refused.body.result?.isError).toBe(true);
      expect(refused.ran).toEqual([]);
    }
  });

  test("every tool that does not declare itself read-only is refused, except the reply and the acknowledgement", async () => {
    const { serve, call } = setup({});
    const tools = await serve();
    const writes = tools.filter((tool) => tool.annotations?.readOnlyHint !== true);
    // The sweep means nothing if the list is short or nothing is read-only.
    expect(writes.length).toBeGreaterThan(20);
    expect(tools.length).toBeGreaterThan(writes.length);
    const refused: string[] = [];
    const others: string[] = [];
    for (const { name, inputSchema } of writes) {
      const answer = await call(name, sample(inputSchema as Shape) as Record<string, unknown>);
      if (answer.text.includes(COORDINATOR_STATUS_TURN_REFUSAL)) {
        refused.push(name);
        expect(answer.ran).toEqual([]);
      } else if (!answer.text.includes("Input validation error")) others.push(name);
    }
    expect(others.toSorted()).toEqual(["ack_message", "answer_status_question"]);
    // Only a tool whose input the sample cannot satisfy is missing here.
    expect(refused.length).toBeGreaterThan(writes.length / 2);

    harness.overrides.set("answer_home_status_question", () => ({ status: "received" }));
    const reply = await call("answer_status_question", {
      messageId: "question-1",
      body: "Two builds are running.",
    });
    expect(reply.body.result?.isError).not.toBe(true);
    expect(harness.invocations.at(-1)).toEqual({
      command: "answer_home_status_question",
      args: {
        messageId: "question-1",
        body: "Two builds are running.",
        projectId: "project-1",
        coordinatorId: "coordinator-1",
        conversationId: "conversation-1",
        mailboxIncarnationId: "incarnation-1",
      },
    });
    const acknowledged = await call("ack_message", { messageId: "question-1" });
    expect(acknowledged.text).not.toContain(COORDINATOR_STATUS_TURN_REFUSAL);
    // Reads work as in any other turn.
    const read = await call("list_projects");
    expect(read.body.result?.isError).not.toBe(true);
  });

  test("a merge the user steered into it reaches the merge's own check, and nothing else does", async () => {
    const startedAt = "2026-12-01T00:00:00.000Z";
    const steered = (turnStartedAt: string) => ({
      lastTurnStartedAt: startedAt,
      sentMerges: [{ requestIds: ["steer"], turn: { startedAt: turnStartedAt } }],
    });
    const merge = ["merge_coordinator_pr", "cancel_coordinator_merge"];
    harness.overrides.set(merge[0]!, () => ({ sha: "a".repeat(40) }));
    harness.overrides.set(merge[1]!, () => ({ ended: true }));
    const calls = async (conversation: object) => {
      const { serve, call } = setup({}, {}, conversation);
      await serve();
      const ran: string[] = [];
      for (const kind of ["merge", "cancel-merge"])
        ran.push(...(await call("github_write", { kind, number: 7 })).ran);
      for (const [name, args] of [
        ["github_write", { kind: "comment", number: 7, body: "Hello" }],
        ["launch_terminal", launch],
        ["create_ticket", ticket],
      ] as const)
        expect((await call(name, args)).text).toContain(COORDINATOR_STATUS_TURN_REFUSAL);
      return ran;
    };
    const before = harness.invocations.length;
    expect(await calls(steered(startedAt))).toEqual(merge);
    // The command is told, and checks which pull requests that message permits.
    expect(
      harness.invocations
        .slice(before)
        .filter(({ command }) => merge.includes(command))
        .map(({ args }) => (args as { scope: { statusTurn?: unknown } }).scope.statusTurn),
    ).toEqual([true, true]);
    // One sent into an earlier turn, or none, opens nothing.
    expect(await calls(steered("2026-11-30T00:00:00.000Z"))).toEqual([]);
    expect(await calls({ lastTurnStartedAt: startedAt })).toEqual([]);
  });

  test("the next turn, and a scheduled fire of an earlier one, keep their tools", async () => {
    harness.overrides.set("launch_coordinator_terminal", () => ({
      environmentId: "env-1",
      tabId: "terminal-1",
      tabType: "plain",
      status: "started",
    }));
    for (const start of [() => setup(undefined), () => setup({}, { turnOrigin: "user" })]) {
      const { serve, call } = start();
      await serve();
      const launched = await call("launch_terminal", launch);
      expect(launched.text).not.toContain(COORDINATOR_STATUS_TURN_REFUSAL);
      expect(launched.ran).toContain("launch_coordinator_terminal");
    }
  });

  test("a project coordinator has none of the top-level status tools", async () => {
    const { serve, call } = setup(undefined);
    const names = (await serve()).map(({ name }) => name);
    expect(names).toContain("answer_status_question");
    for (const name of ["ask_project_status", "get_status_update", "list_waiting_on_user"]) {
      expect(names).not.toContain(name);
      expect((await call(name)).response.status).toBe(403);
    }
  });
});
