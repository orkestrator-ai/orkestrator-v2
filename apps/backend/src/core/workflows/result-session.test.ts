/**
 * An OpenCode attempt's result connection belongs to one session: the agent
 * copies no key, a sub-agent cannot use it, and a wrong key is corrected a
 * bounded number of times.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { graphOutputToolNames } from "@orkestrator/protocol/graphs/output-slots";
import { WORKFLOW_RESULT_MAX_REJECTIONS } from "@orkestrator/protocol/workflow-results";
import { AgentToolsServer } from "../agent-tools.js";
import { StorageService } from "../storage/service.js";
import { missingWorkflowResultMessage, workflowResultRefusals } from "./result-missing.js";
import { WorkflowResultService } from "./result-service.js";
import { foreignSessionCall } from "./result-session.js";
import {
  OPENCODE_TEST_SESSION,
  openCodeRpc,
  type OpenCodeTestConnection,
} from "./result-session-test-support.js";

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

  /** A graph step's slots, one per output, and the connection over all of them. */
  async function step(ports: string[], provider: "opencode" | "codex" = "opencode") {
    const keys: Record<string, string> = {};
    for (const port of ports) {
      const resultKey = crypto.randomUUID();
      keys[port] = resultKey;
      await results.prepare(outputSlot(port, resultKey, provider));
    }
    const all = Object.values(keys);
    const connection =
      all.length === 1
        ? server.workflowResultConnection(
            scope.environmentId,
            scope.projectId,
            "host",
            all[0]!,
            provider,
          )
        : server.workflowResultActivationConnection(
            scope.environmentId,
            scope.projectId,
            "host",
            all,
            provider,
          );
    return { keys, connection };
  }

  const outputSlot = (
    port: string,
    resultKey: string,
    provider: "opencode" | "codex" = "opencode",
  ) => ({
    ...scope,
    resultKey,
    kind: "graph-output" as const,
    provider,
    schema: { type: "object", additionalProperties: false, required: [], properties: {} } as const,
    context: {
      type: "graph-output" as const,
      port,
      artifactType: `${port}@1`,
      storage: "value" as const,
      budgets: { maxBytes: 65_536 },
    },
  });

  const submit = (
    connection: OpenCodeTestConnection,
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

  test.each([
    ["one output", ["brief"]],
    ["several outputs", ["brief", "plan"]],
  ] as const)(
    "nothing in a request can move the owner of a credential for %s",
    async (_name, ports) => {
      const { keys, connection } = await step([...ports]);
      const thief = "ses_test_thief";
      // A's bearer, with every claim a request can make naming B.
      const claims = {
        bound: OPENCODE_TEST_SESSION,
        caller: thief,
        headers: { "x-orkestrator-agent-session": thief },
      };
      for (const params of [
        { name: "submit_brief", arguments: { result: {} } },
        { name: "validate_brief", arguments: { result: {} } },
        { name: "get_workflow_result_status", arguments: { resultKey: "brief" } },
      ]) {
        const refused = await openCodeRpc(connection, "tools/call", params, claims);
        expect(refused.result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "capability_denied", nextAction: "stop" } },
        });
        for (const key of Object.values(keys)) expect(refused.text).not.toContain(key);
      }
      expect(await results.status(scope, keys.brief!)).toMatchObject({
        lifecycle: "open",
        delivery: { validationCalls: 0, submissionCalls: 0 },
      });
      const own = await openCodeRpc(connection, "tools/call", {
        name: "submit_brief",
        arguments: { result: {} },
      });
      expect(own.result?.structuredContent).toMatchObject({ ok: true, lifecycle: "accepted" });
    },
  );

  test("the session in a credential cannot be rewritten", async () => {
    for (const ports of [["brief"], ["brief", "plan"]]) {
      const { connection } = await step(ports);
      const signed = connection.sessionToken!(OPENCODE_TEST_SESSION);
      const parts = signed.split(".");
      expect(parts.at(-2)).toBe(OPENCODE_TEST_SESSION);
      const unbound = connection.token.split(".");
      for (const token of [
        // Another owner, no owner, and an owner put on the unbound credential.
        [...parts.slice(0, -2), "ses_test_thief", parts.at(-1)].join("."),
        [...parts.slice(0, -2), parts.at(-1)].join("."),
        [...unbound.slice(0, -1), OPENCODE_TEST_SESSION, unbound.at(-1)].join("."),
        [...parts.slice(0, -2), "not a session", parts.at(-1)].join("."),
      ]) {
        const answer = await openCodeRpc({ url: connection.url, token }, "tools/list");
        expect(answer.status).toBe(401);
      }
      for (const id of ["", "a b", "a.b", "x".repeat(129)])
        expect(() => connection.sessionToken!(id)).toThrow("cannot be signed");
    }
  });

  test("an OpenCode attempt is refused on a credential signed for no session", async () => {
    const { resultKey, connection } = await attempt();
    expect(
      (await openCodeRpc(connection, "tools/list", {}, { bound: null })).result?.tools,
    ).toEqual([]);
    const refused = await submit(connection, {}, { bound: null });
    expect(refused.result?.structuredContent).toMatchObject({
      error: { code: "capability_denied", nextAction: "stop" },
    });
    expect(await results.structured(resultKey)).toBeNull();
  });

  test("a step with several outputs names them by output, never by key", async () => {
    const { keys, connection } = await step(["brief", "plan"]);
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
    expect(await results.structured(keys.brief!)).toBeNull();
  });

  test("a wrong name on the shared status tool counts against, and explains, every output", async () => {
    const { keys, connection } = await step(["brief", "plan"]);
    const wrong = "no-such-output";
    const status = (resultKey: string) =>
      openCodeRpc(connection, "tools/call", {
        name: "get_workflow_result_status",
        arguments: { resultKey },
      });
    for (let call = 0; call < WORKFLOW_RESULT_MAX_REJECTIONS; call += 1)
      expect((await status(wrong)).result?.structuredContent).toMatchObject({
        error: { nextAction: "correct" },
      });
    expect((await status(wrong)).result?.structuredContent).toMatchObject({
      error: { code: "correction_budget_exhausted", nextAction: "stop" },
    });
    for (const key of Object.values(keys)) {
      const message = missingMessage(key);
      expect(message).toContain("kept sending a resultKey that does not belong to this attempt");
      for (const secret of [wrong, ...Object.values(keys)]) expect(message).not.toContain(secret);
    }
    // A right call for either output gives the agent its corrections back.
    expect((await status("plan")).result?.isError).toBeFalsy();
    expect((await status(wrong)).result?.structuredContent).toMatchObject({
      error: { nextAction: "correct" },
    });
  });

  test("long output names are offered under short tools that reach the right output", async () => {
    const ports = [27, 28, 48].map((length) => `p${"a".repeat(length - 1)}`);
    const { keys, connection } = await step(ports);
    const offered = (await openCodeRpc(connection, "tools/list")).result?.tools?.map(
      ({ name }) => name,
    );
    for (const port of ports) {
      const tools = graphOutputToolNames(port, { short: true });
      expect(offered).toContain(tools.submit);
      expect(offered).toContain(tools.validate);
      const accepted = await openCodeRpc(connection, "tools/call", {
        name: tools.submit,
        arguments: { result: {} },
      });
      expect(accepted.result?.structuredContent).toMatchObject({
        ok: true,
        receipt: { resultKey: keys[port] },
      });
      const named = await openCodeRpc(connection, "tools/call", {
        name: "get_workflow_result_status",
        arguments: { resultKey: port },
      });
      expect(named.result?.structuredContent).toMatchObject({
        resultKey: keys[port],
        lifecycle: "accepted",
      });
    }
  });

  test("only OpenCode takes the short name, and a caller cannot name another tool", async () => {
    const port = `p${"a".repeat(40)}`;
    const { connection } = await step([port], "codex");
    expect(connection.sessionToken).toBeUndefined();
    const offered = (await openCodeRpc(connection, "tools/list")).result?.tools;
    expect(offered?.map(({ name }) => name)).toContain(`submit_${port}`);
    await expect(
      results.prepare({
        ...outputSlot(port, crypto.randomUUID()),
        toolName: `submit_${port}`,
      }),
    ).rejects.toThrow("must be submit_<port>");
  });

  test("a held result's status gives OpenCode the digest alone", async () => {
    for (const provider of ["opencode", "codex"] as const) {
      const { keys } = await step(["brief"], provider);
      await results.validate(scope, keys.brief!, {});
      const hint = (await results.status(scope, keys.brief!))?.delivery?.hint;
      expect(hint).toContain("submit_brief with ");
      expect(hint).toContain("validatedDigest");
      expect(hint?.includes("resultKey")).toBe(provider === "codex");
    }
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
    const signed = connection.sessionToken!(OPENCODE_TEST_SESSION);
    const signature = signed.split(".").at(-1)!;
    for (const token of [
      // Its first character: the last one's spare bits decode to the same bytes.
      `${signed.slice(0, -signature.length)}${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`,
      other.resultKey + signed.slice(resultKey.length),
    ]) {
      expect((await submit({ url: connection.url, token })).status).toBe(401);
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
});
