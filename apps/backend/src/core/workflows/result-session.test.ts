/**
 * An OpenCode attempt's result connection belongs to one session: the agent
 * copies no key, a sub-agent cannot use it, and a wrong key is corrected a
 * bounded number of times.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKFLOW_RESULT_MAX_REJECTIONS } from "@orkestrator/protocol/workflow-results";
import { AgentToolsServer } from "../agent-tools.js";
import { StorageService } from "../storage/service.js";
import { missingWorkflowResultMessage, workflowResultRefusals } from "./result-missing.js";
import { WorkflowResultService } from "./result-service.js";
import { foreignSessionCall, workflowResultBoundSession } from "./result-session.js";
import { OPENCODE_TEST_SESSION, openCodeRpc } from "./result-session-test-support.js";

const scope = { environmentId: "env-1", projectId: "project-1" };
const KIND = "feature-plan-state";
const SUBMIT = "submit_feature_plan_state";
const plan = { phase: "collecting", title: "Tools", summary: "Collecting." };

describe("an OpenCode session's result connection", () => {
  let dataDir: string;
  let results: WorkflowResultService;
  let server: AgentToolsServer;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "ork-result-session-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    results = new WorkflowResultService(dataDir);
    server = new AgentToolsServer(storage, "127.0.0.1", results);
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    results.closeStorage();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function attempt() {
    const resultKey = crypto.randomUUID();
    await results.prepare({ ...scope, resultKey, kind: KIND, provider: "opencode" });
    const connection = server.workflowResultConnection(
      scope.environmentId,
      scope.projectId,
      "host",
      resultKey,
      "opencode",
    );
    return { resultKey, connection };
  }

  const submit = (
    connection: { url: string; token: string },
    args: Record<string, unknown> = {},
    session?: Parameters<typeof openCodeRpc>[3],
  ) =>
    openCodeRpc(
      connection,
      "tools/call",
      { name: SUBMIT, arguments: { result: plan, ...args } },
      session,
    );

  const missingMessage = (resultKey: string) =>
    missingWorkflowResultMessage({
      subject: "The planner",
      resultLabel: "plan",
      toolName: SUBMIT,
      submission: "preparing",
      refusals: workflowResultRefusals(results, resultKey),
    });

  test("the agent submits without any key", async () => {
    const { resultKey, connection } = await attempt();
    expect(connection.sessionBound).toBe(true);
    const listed = await openCodeRpc(connection, "tools/list");
    const tool = listed.result?.tools?.find(({ name }) => name === SUBMIT);
    expect(tool?.inputSchema?.required ?? []).not.toContain("resultKey");
    expect(JSON.stringify(listed.result)).not.toContain("capability");
    expect(listed.result?.tools?.map(({ name }) => name)).toEqual([
      "validate_workflow_result",
      SUBMIT,
      "get_workflow_result_status",
    ]);

    const checked = await openCodeRpc(connection, "tools/call", {
      name: "validate_workflow_result",
      arguments: { result: plan },
    });
    const validatedDigest = checked.result?.structuredContent?.validatedDigest;
    expect(validatedDigest).toMatch(/^[a-f0-9]{64}$/);
    const accepted = await openCodeRpc(connection, "tools/call", {
      name: SUBMIT,
      arguments: { validatedDigest },
    });
    expect(accepted.result?.structuredContent).toMatchObject({ ok: true, lifecycle: "accepted" });
    const status = await openCodeRpc(connection, "tools/call", {
      name: "get_workflow_result_status",
      arguments: {},
    });
    expect(status.result?.structuredContent).toMatchObject({ resultKey, lifecycle: "accepted" });
  });

  test("a wrongly copied key is corrected and the result can still be submitted", async () => {
    const { resultKey, connection } = await attempt();
    for (const wrong of ["not-a-key", `${resultKey}.copied-too-much`, resultKey.slice(1)]) {
      const refused = await submit(connection, { resultKey: wrong });
      expect(refused.result).toMatchObject({
        isError: true,
        structuredContent: {
          ok: false,
          error: {
            code: "invalid_result",
            nextAction: "correct",
            message: expect.stringContaining("Repeat the same call without `resultKey`"),
          },
        },
      });
      expect(refused.text).not.toContain(resultKey);
    }
    expect(await results.structured(resultKey)).toBeNull();
    expect((await submit(connection, { resultKey })).result?.structuredContent).toMatchObject({
      ok: true,
      lifecycle: "accepted",
    });
  });

  test("an agent that keeps sending a wrong key is told to stop, and the user reads why", async () => {
    const { resultKey, connection } = await attempt();
    const wrong = crypto.randomUUID();
    for (let call = 0; call < WORKFLOW_RESULT_MAX_REJECTIONS; call += 1) {
      const refused = await submit(connection, { resultKey: wrong });
      expect(refused.result?.structuredContent).toMatchObject({ error: { nextAction: "correct" } });
    }
    for (let call = 0; call < 2; call += 1) {
      const stopped = await submit(connection, { resultKey: wrong });
      expect(stopped.result?.structuredContent).toMatchObject({
        ok: false,
        error: { code: "correction_budget_exhausted", nextAction: "stop" },
      });
      expect(stopped.text).not.toContain(wrong);
      expect(stopped.text).not.toContain(resultKey);
    }
    const message = missingMessage(resultKey);
    expect(message).toContain("kept sending a resultKey that does not belong to this attempt");
    expect(message).not.toContain(wrong);
    expect(message).not.toContain(resultKey);
    expect(await results.structured(resultKey)).toBeNull();

    // Finished work is never lost to the limit: the right call still counts.
    expect((await submit(connection)).result?.structuredContent).toMatchObject({ ok: true });
  });

  test("a right key in between starts the count again", async () => {
    const { connection } = await attempt();
    const wrong = crypto.randomUUID();
    for (let round = 0; round < 2; round += 1) {
      for (let call = 0; call < WORKFLOW_RESULT_MAX_REJECTIONS; call += 1) {
        const refused = await submit(connection, { resultKey: wrong });
        expect(refused.result?.structuredContent).toMatchObject({
          error: { nextAction: "correct" },
        });
      }
      await openCodeRpc(connection, "tools/call", {
        name: "get_workflow_result_status",
        arguments: {},
      });
    }
  });

  test.each([
    ["a sub-agent or another session", "ses_test_child"],
    ["a call that names no session", null],
  ])("%s is refused and nothing is stored", async (_name, caller) => {
    const { resultKey, connection } = await attempt();
    for (const name of [SUBMIT, "validate_workflow_result", "get_workflow_result_status"]) {
      const refused = await openCodeRpc(
        connection,
        "tools/call",
        { name, arguments: name === "get_workflow_result_status" ? {} : { result: plan } },
        { caller },
      );
      expect(refused.result).toMatchObject({
        isError: true,
        structuredContent: {
          ok: false,
          error: { code: "capability_denied", nextAction: "stop" },
        },
      });
      for (const secret of [resultKey, connection.token, OPENCODE_TEST_SESSION])
        expect(refused.text).not.toContain(secret);
    }
    expect(await results.status(scope, resultKey)).toMatchObject({
      lifecycle: "open",
      delivery: { validationCalls: 0, submissionCalls: 0 },
    });
    expect(await results.structured(resultKey)).toBeNull();
    // Two of the three were attempts to deliver; the user is told what stopped them.
    expect(missingMessage(resultKey)).toContain(
      caller ? "came from another session" : "did not say which session made it",
    );
    // The owning session is not affected.
    expect((await submit(connection)).result?.structuredContent).toMatchObject({ ok: true });
  });

  test("an OpenCode attempt is refused on a connection that names no session", async () => {
    const { resultKey, connection } = await attempt();
    expect(
      (await openCodeRpc(connection, "tools/list", {}, { bound: null })).result?.tools,
    ).toEqual([]);
    const refused = await submit(connection, {}, { bound: null });
    expect(refused.result?.structuredContent).toMatchObject({
      error: { code: "capability_denied", nextAction: "stop" },
    });
    expect((await submit(connection, {}, { bound: "not a session" })).status).toBe(401);
    expect(await results.structured(resultKey)).toBeNull();
  });

  test("a step with several outputs names them by output, never by key", async () => {
    const keys = { brief: crypto.randomUUID(), plan: crypto.randomUUID() };
    const schema = {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {},
    } as const;
    for (const [port, resultKey] of Object.entries(keys)) {
      await results.prepare({
        ...scope,
        resultKey,
        kind: "graph-output",
        provider: "opencode",
        toolName: `submit_${port}`,
        schema,
        context: {
          type: "graph-output",
          port,
          artifactType: `${port}@1`,
          storage: "value",
          budgets: { maxBytes: 65_536 },
        },
      });
    }
    const connection = server.workflowResultActivationConnection(
      scope.environmentId,
      scope.projectId,
      "host",
      Object.values(keys),
      "opencode",
    );
    expect(connection.sessionBound).toBe(true);
    const call = (name: string, args: Record<string, unknown>, caller?: string) =>
      openCodeRpc(connection, "tools/call", { name, arguments: args }, { caller });
    expect((await call("submit_plan", { result: {} }, "ses_child")).result?.isError).toBe(true);
    expect((await call("submit_plan", { result: {} })).result?.structuredContent).toMatchObject({
      ok: true,
    });
    const named = await call("get_workflow_result_status", { resultKey: "plan" });
    expect(named.result?.structuredContent).toMatchObject({
      resultKey: keys.plan,
      lifecycle: "accepted",
    });
    // An output's own tool refuses another output's name, and the shared one needs a name.
    for (const [name, args] of [
      ["submit_brief", { resultKey: "plan", result: {} }],
      ["get_workflow_result_status", {}],
    ] as const) {
      const refused = await call(name, args);
      expect(refused.result?.structuredContent).toMatchObject({ error: { nextAction: "correct" } });
      for (const key of Object.values(keys)) expect(refused.text).not.toContain(key);
    }
    expect(await results.structured(keys.brief)).toBeNull();
  });

  test("another attempt's key never reaches that attempt", async () => {
    const own = await attempt();
    const other = await attempt();
    const refused = await submit(own.connection, { resultKey: other.resultKey });
    expect(refused.result?.structuredContent).toMatchObject({
      error: { code: "invalid_result", nextAction: "correct" },
    });
    expect(refused.text).not.toContain(other.resultKey);
    const read = await openCodeRpc(own.connection, "tools/call", {
      name: "get_workflow_result_status",
      arguments: { resultKey: other.resultKey },
    });
    expect(read.result?.isError).toBe(true);
    expect(await results.structured(own.resultKey)).toBeNull();
    expect(await results.structured(other.resultKey)).toBeNull();
    expect(await results.status(scope, other.resultKey)).toMatchObject({
      lifecycle: "open",
      delivery: { submissionCalls: 0 },
    });
  });

  test("an expired attempt is refused and stays without a result", async () => {
    const { resultKey, connection } = await attempt();
    await results.close(resultKey, "superseded");
    expect((await submit(connection)).result?.structuredContent).toMatchObject({
      ok: false,
      error: { code: "attempt_closed", nextAction: "stop" },
    });
    expect(await results.structured(resultKey)).toBeNull();
  });

  test("a tampered credential opens nothing", async () => {
    const { resultKey, connection } = await attempt();
    const other = await attempt();
    const final = connection.token.at(-1);
    for (const token of [
      `${connection.token.slice(0, -1)}${final === "A" ? "B" : "A"}`,
      other.resultKey + connection.token.slice(resultKey.length),
    ]) {
      expect((await submit({ ...connection, token })).status).toBe(401);
    }
    expect(await results.structured(resultKey)).toBeNull();
    expect(await results.structured(other.resultKey)).toBeNull();
  });
});

describe("the calling session of a request", () => {
  const call = (sessionID?: unknown, name: unknown = "submit_x") => ({
    method: "tools/call",
    params: {
      name,
      ...(sessionID === undefined ? {} : { _meta: { "ai.opencode/sessionID": sessionID } }),
    },
  });

  test("one foreign call makes a whole batch foreign", () => {
    expect(foreignSessionCall(call("a"), "a")).toBeUndefined();
    expect(foreignSessionCall([call("a"), call("a")], "a")).toBeUndefined();
    expect(foreignSessionCall([call("a"), call("b", "submit_y")], "a")).toEqual({
      tool: "submit_y",
      named: true,
    });
    expect(foreignSessionCall(call(), "a")).toEqual({ tool: "submit_x", named: false });
    expect(foreignSessionCall(call(["a"], 7), "a")).toEqual({ named: false });
  });

  test("only tool calls name a session", () => {
    for (const body of [{ method: "tools/list" }, { method: "initialize" }, null, "x", []])
      expect(foreignSessionCall(body, "a")).toBeUndefined();
  });

  test("the header takes one plain session id", () => {
    expect(workflowResultBoundSession(undefined)).toBeUndefined();
    expect(workflowResultBoundSession("ses_0A-b")).toBe("ses_0A-b");
    for (const header of ["", "a b", "a,b", "x".repeat(129), ["a", "b"]])
      expect(workflowResultBoundSession(header)).toBeNull();
  });
});
