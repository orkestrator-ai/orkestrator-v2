import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import { PIPELINE_LONG_CHECK_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-long-checks";
import { graphOutputToolNames } from "@orkestrator/protocol/graphs/output-slots";
import type { GraphTypeDefinition } from "@orkestrator/protocol/graphs/types";
import { STRUCTURED_REVIEW_REPORT_EXAMPLE } from "@orkestrator/protocol/structured-review-example";
import { SUBORK_RESULT_KIND } from "@orkestrator/protocol/suborks";
import { workflowResultInstruction } from "@orkestrator/protocol/workflow-results";
import {
  startOpenCode2Fixture,
  type OpenCode2Fixture,
} from "../../../../../scripts/opencode2-steer-probe.js";
import { AgentToolsServer } from "../agent-tools.js";
import {
  createCredentialHarness,
  fakeSpawner,
  TEST_SECRET,
} from "../credentials/service-test-support.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { stageToolsWorld } from "../build-pipeline/stage-tools-test-support.js";
import { createDiscoveryPrompt } from "../review/prompts.js";
import { StorageService } from "../storage/service.js";
import { graphOutputSlotInput } from "../workflows/result-graph-output.js";
import { WorkflowResultService } from "../workflows/result-service.js";
import { OpenCode2Client } from "./client.js";
import {
  OPENCODE2_RESULT_MCP_PREFIX,
  openCode2SessionMcpServer,
  openCode2TabMcpServer,
} from "./permissions.js";
import { OpenCode2Provider } from "./provider.js";

/**
 * Orkestrator's MCP connections, workflow results, structured output and
 * read-only turns against a real pinned 2.x server and a scripted local model
 * (no credentials, no remote calls). The MCP routes are experimental upstream;
 * this file is what guards them on every pin bump. Run with
 * RUN_LIVE_OPENCODE2=1 and OPENCODE2_CLI_PATH set to the 2.x binary.
 */
const binary = process.env.OPENCODE2_CLI_PATH?.trim();
const live = process.env.RUN_LIVE_OPENCODE2 === "1" && !!binary;
const liveTest = live ? test : test.skip;

type ToolCall = { token: string | null; name: string; args: Record<string, unknown> };

/** A minimal streamable-HTTP MCP server: one echo tool and one result tool. */
function startMcpServer() {
  const calls: ToolCall[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
      };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
      if (body.method === "initialize") {
        return reply({
          protocolVersion: body.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      }
      if (body.method === "tools/list") {
        const schema = { type: "object", properties: { value: { type: "string" } } };
        return reply({
          tools: [
            { name: "echo_value", description: "Echo a value", inputSchema: schema },
            { name: "submit_review_report", description: "Submit", inputSchema: schema },
            { name: "submit_address_findings_result", description: "Submit", inputSchema: schema },
          ],
        });
      }
      if (body.method === "tools/call") {
        const token = request.headers.get("authorization");
        calls.push({ token, name: body.params!.name!, args: body.params!.arguments ?? {} });
        return reply({ content: [{ type: "text", text: `accepted:${body.params!.name}` }] });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls, stop: () => server.stop(true) };
}

let fixture: OpenCode2Fixture | undefined;
let mcp: ReturnType<typeof startMcpServer> | undefined;
let provider: OpenCode2Provider | undefined;
let client: OpenCode2Client | undefined;

beforeAll(async () => {
  if (!live) return;
  mcp = startMcpServer();
  // A whole review prompt must fit.
  fixture = await startOpenCode2Fixture(binary!, { contextTokens: 200_000 });
  client = new OpenCode2Client({
    baseUrl: fixture.baseUrl,
    password: fixture.password,
    directory: fixture.directory,
  });
  provider = new OpenCode2Provider(client);
}, 60_000);

afterAll(async () => {
  await provider?.dispose();
  await fixture?.stop();
  mcp?.stop();
});

/** Wait for the request's run to end (its input is in history and an idle row follows it). */
async function settled(id: string, requestId: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (
    (await provider!.dispatchStatus(id, requestId)) !== "dispatched" ||
    (await provider!.activity(id)) !== "idle" ||
    !(await provider!.settleTurn(id, requestId))
  ) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(150);
  }
}

/** The tool result the model was handed after its call in this turn. */
function lastToolResult(): string {
  return fixture!.model.calls.findLast((call) => call.toolResult !== undefined)?.toolResult ?? "";
}

/** The real result server over its own data folder, stopped and removed after `run`. */
async function withResultServer(
  run: (results: WorkflowResultService, tools: AgentToolsServer) => Promise<void>,
) {
  const dataDir = await mkdtemp(join(tmpdir(), "opencode2-result-server-"));
  const results = new WorkflowResultService(dataDir);
  const storage = new StorageService(dataDir);
  const tools = new AgentToolsServer(storage, "127.0.0.1", results);
  try {
    await tools.start();
    await run(results, tools);
  } finally {
    await tools.stop();
    results.closeStorage();
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

const RESULT_SCOPE = { environmentId: "e1", projectId: "p1", provider: "opencode" } as const;

/** Every prompt and instruction the model was given since call `from`, as one text. */
function modelInput(from: number): string {
  return JSON.stringify(
    fixture!.model.calls
      .slice(from)
      .map(({ userTexts, systemTexts, lastUserContent }) => [
        userTexts,
        systemTexts,
        lastUserContent,
      ]),
  );
}

const POLICY = () =>
  resolveNativeAgentExecutionPolicy(
    { environmentType: "local", networkAccessMode: "full" },
    "automated-review",
  );

liveTest(
  "a tab's MCP server is callable by its own session only",
  async () => {
    const p = provider!;
    const a = await p.createSession("build", "tab a", { model: "fixture/fixture" });
    const b = await p.createSession("build", "tab b", { model: "fixture/fixture" });
    const toolA = `${openCode2TabMcpServer(a)}_echo_value`;
    const toolB = `${openCode2TabMcpServer(b)}_echo_value`;

    await p.send(a, `RUN_TOOL:${toolA} {"value":"from-a"}`, {
      requestId: "tab-a-1",
      agentMcp: { url: mcp!.url, token: "token-a" },
    });
    await settled(a, "tab-a-1");
    expect(mcp!.calls.at(-1)).toEqual({
      token: "Bearer token-a",
      name: "echo_value",
      args: { value: "from-a" },
    });
    expect(lastToolResult()).toContain("accepted:echo_value");

    // B has its own server; A's tools are neither offered to B nor callable by it.
    const before = mcp!.calls.length;
    await p.send(b, `RUN_TOOL:${toolA} {"value":"from-b"}`, {
      requestId: "tab-b-1",
      agentMcp: { url: mcp!.url, token: "token-b" },
    });
    await settled(b, "tab-b-1");
    const offered = fixture!.model.calls.findLast((call) => call.lastRole === "user")!.tools;
    expect(offered).toContain(toolB);
    expect(offered).not.toContain(toolA);
    expect(mcp!.calls.length).toBe(before);
    expect(lastToolResult()).toContain("No tool named");

    // Nor through a sub-agent: a child session inherits its parent's rules.
    const inner = `RUN_TOOL:${toolA} {"value":"child"}`;
    const subagent = JSON.stringify({ agent: "general", description: "probe", prompt: inner });
    await p.send(b, `RUN_TOOL:subagent ${subagent}`, {
      requestId: "tab-b-2",
      agentMcp: { url: mcp!.url, token: "token-b" },
    });
    await settled(b, "tab-b-2");
    const child = fixture!.model.calls.findLast(
      (call) => call.toolResult !== undefined && call.userTexts.at(-1)?.includes(inner),
    );
    expect(child?.toolResult).toContain("No tool named");
    expect(mcp!.calls.length).toBe(before);

    // Closing a tab removes its server from the 2.x server.
    await p.closeSession(a);
    expect((await client!.listMcpServers()).map((server) => server.name)).not.toContain(
      openCode2TabMcpServer(a),
    );
  },
  120_000,
);

liveTest(
  "a workflow-result turn submits through its own tool, which is gone after the turn",
  async () => {
    const p = provider!;
    const id = await p.createSession("review", "reviewer", {
      model: "fixture/fixture",
      policy: POLICY(),
      reviewerSession: true,
    });
    const attempt = { url: mcp!.url, token: "attempt-token", sessionBound: true as const };
    const server = openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, id);
    const tool = `${server}_submit_review_report`;
    await p.prepareDispatch(id, { agentMcp: attempt, workflowResultTool: "submit_review_report" });
    await p.send(id, `RUN_TOOL:${tool} {"value":"verdict"}`, {
      requestId: "wr-1",
      readOnly: true,
      agentMcp: attempt,
      workflowResultTool: "submit_review_report",
    });
    await settled(id, "wr-1");
    expect(mcp!.calls.at(-1)).toEqual({
      token: "Bearer attempt-token",
      name: "submit_review_report",
      args: { value: "verdict" },
    });
    // Another kind's tool was never offered on that turn.
    const offered = fixture!.model.calls.findLast((call) => call.lastRole === "user")!.tools;
    expect(offered).toContain(tool);
    expect(offered).not.toContain(`${server}_submit_address_findings_result`);

    // After the turn the grant is restored: the same call is refused.
    const before = mcp!.calls.length;
    await p.send(id, `RUN_TOOL:${tool} {"value":"late"}`, { requestId: "wr-2" });
    await settled(id, "wr-2");
    expect(mcp!.calls.length).toBe(before);
    expect(lastToolResult()).toContain("No tool named");
  },
  120_000,
);

liveTest(
  "the real result server takes a session's result without a key and refuses its sub-agent and other sessions",
  async () => {
    await withResultServer(async (results, tools) => {
      const p = provider!;
      const attempt = async () => {
        const resultKey = crypto.randomUUID();
        await results.prepare({
          resultKey,
          kind: SUBORK_RESULT_KIND,
          environmentId: "e1",
          projectId: "p1",
          provider: "opencode",
        });
        const agentMcp = tools.workflowResultConnection("e1", "p1", "host", resultKey, "opencode");
        return { resultKey, agentMcp, workflowResultTool: "submit_subork_answer" };
      };
      const submitTool = (session: string) =>
        `${openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, session)}_submit_subork_answer`;
      const submit = (session: string, answer: string) =>
        `RUN_TOOL:${submitTool(session)} ${JSON.stringify({ result: { answer } })}`;
      const a = await p.createSession("build", "owner", { model: "fixture/fixture" });
      const b = await p.createSession("build", "other", { model: "fixture/fixture" });
      const mine = await attempt();
      const other = await attempt();

      // Another session, on a result turn of its own, has no such tool.
      await p.send(b, submit(a, "other"), { requestId: "b-1", ...other });
      await settled(b, "b-1");
      expect(lastToolResult()).toContain("No tool named");

      // A sub-agent inherits the tool, and the server refuses it by its session.
      const inner = submit(a, "child");
      const subagent = JSON.stringify({ agent: "general", description: "probe", prompt: inner });
      await p.send(a, `RUN_TOOL:subagent ${subagent}`, { requestId: "a-1", ...mine });
      await settled(a, "a-1");
      const child = fixture!.model.calls.findLast(
        (call) => call.toolResult !== undefined && call.userTexts.at(-1)?.includes(inner),
      );
      expect(child?.toolResult).toContain("capability_denied");
      expect(await results.structured(mine.resultKey)).toBeNull();
      expect(await results.structured(other.resultKey)).toBeNull();

      await p.send(a, submit(a, "mine"), { requestId: "a-2", ...mine });
      await settled(a, "a-2");
      expect(await results.structured(mine.resultKey)).toMatchObject({
        ok: true,
        value: { answer: "mine" },
      });
      expect(await results.structured(other.resultKey)).toBeNull();
    });
  },
  120_000,
);

liveTest(
  "a read-only reviewer submits its report to the real result server, and its prompt holds no key or credential",
  async () => {
    await withResultServer(async (results, tools) => {
      const p = provider!;
      const resultKey = crypto.randomUUID();
      await results.prepare({ ...RESULT_SCOPE, resultKey, kind: "review-report" });
      // The Review of a build pipeline, whose other stages write to its record.
      const pipeline = stageToolsWorld({
        environmentId: "e1",
        projectId: "p1",
        phase: "reviewing",
        stage: "review",
        resultKey,
      });
      tools.setKeyInformationToolHost(pipeline.keyInformation);
      tools.setLongCheckToolHost(pipeline.longChecks);
      const agentMcp = tools.workflowResultConnection("e1", "p1", "host", resultKey, "opencode");
      const id = await p.createSession("review", "report", {
        model: "fixture/fixture",
        policy: POLICY(),
        reviewerSession: true,
      });
      const server = openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, id);
      const review = createDiscoveryPrompt({
        reviewPackage: {
          kind: "file",
          id: "package-1",
          round: 1,
          preparedAt: "2026-12-01T00:00:00.000Z",
          targetBranch: "main",
          baseRef: "a".repeat(40),
          headRef: "b".repeat(40),
          filePath: "package.json",
          sha256: "c".repeat(64),
          bytes: 2,
          changedFileCount: 1,
          limitations: [],
        },
      });
      // As a review dispatches it: a session-bound connection's instruction names no key.
      const prompt = `${review}\n\n${workflowResultInstruction("review-report", resultKey, {
        keyless: agentMcp.sessionBound,
        provisionalFindings: true,
      })}`;
      const from = fixture!.model.calls.length;
      const turn = { agentMcp, workflowResultTool: "submit_review_report" };
      const call = async (requestId: string, text: string, tool: string, args: object) => {
        await p.send(id, `${text}\nRUN_TOOL:${server}_${tool} ${JSON.stringify(args)}`, {
          requestId,
          readOnly: true,
          workflowResultKey: resultKey,
          ...turn,
        });
        await settled(id, requestId);
      };
      const send = (requestId: string, text: string, result: unknown) =>
        call(requestId, text, "submit_review_report", { result });
      await p.prepareDispatch(id, turn);

      // A wrong field comes back named, with what was expected and an example.
      const { reviewScope } = STRUCTURED_REVIEW_REPORT_EXAMPLE;
      await send("report-1", prompt, {
        ...STRUCTURED_REVIEW_REPORT_EXAMPLE,
        reviewScope: { ...reviewScope, commit: "b".repeat(40) },
      });
      expect(lastToolResult()).toContain("$.reviewScope.commit");
      expect(lastToolResult()).toContain("Example: ");
      expect(await results.structured(resultKey)).toBeNull();

      // The pipeline's own record and checks are out of a reviewer's reach.
      await call("record-1", "Record it.", "update_key_information", { notDone: ["Nothing"] });
      expect(lastToolResult()).toContain("No tool named");
      expect(pipeline.pipeline.keyInformation).toBeUndefined();

      await send("report-2", "Correct the report.", STRUCTURED_REVIEW_REPORT_EXAMPLE);
      expect(await results.structured(resultKey)).toMatchObject({
        ok: true,
        value: { reviewSummary: STRUCTURED_REVIEW_REPORT_EXAMPLE.reviewSummary },
      });

      const given = modelInput(from);
      expect(given).toContain("independent native code-review pass");
      expect(given).not.toContain(resultKey);
      for (const token of [agentMcp.token, agentMcp.sessionToken?.(id)])
        expect(given).not.toContain(token!);
      // Nor did the turn stop being read-only.
      const offered = fixture!.model.calls.findLast((call) => call.lastRole === "user")!.tools;
      expect(offered).not.toContain("write");
      expect(offered).not.toContain("edit");
      expect(offered).toContain(`${server}_submit_review_report`);
      for (const tool of [...KEY_INFORMATION_TOOL_NAMES, ...PIPELINE_LONG_CHECK_TOOL_NAMES])
        expect(offered).not.toContain(`${server}_${tool}`);
    });
  },
  120_000,
);

const LONG_OUTPUT = "database_migration_plan_for_the_review_".padEnd(48, "a");
const LONG_OUTPUT_TWIN = `${LONG_OUTPUT.slice(0, 47)}b`;
const NOTE_TYPE: GraphTypeDefinition = {
  ref: "note@1",
  name: "note",
  version: 1,
  family: "unknown",
  sources: [],
  builtIn: false,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["note"],
    properties: { note: { type: "string" } },
  },
  storage: "value",
  budgets: { maxBytes: 4_096 },
};

for (const ports of [[LONG_OUTPUT], [LONG_OUTPUT, LONG_OUTPUT_TWIN]])
  liveTest(
    `${ports.length === 1 ? "a 48-character graph output is" : "two 48-character graph outputs that start the same are"} validated and submitted by short tool names`,
    async () => {
      await withResultServer(async (results, tools) => {
        const p = provider!;
        const slots = ports.map((name) => {
          expect(name).toHaveLength(48);
          const resultKey = crypto.randomUUID();
          const slot = graphOutputSlotInput({ ...RESULT_SCOPE, resultKey }, { name }, NOTE_TYPE);
          return { name, resultKey, slot, tools: graphOutputToolNames(name, { short: true }) };
        });
        for (const { slot } of slots) await results.prepare(slot);
        const keys = slots.map(({ resultKey }) => resultKey);
        const agentMcp =
          keys.length === 1
            ? tools.workflowResultConnection("e1", "p1", "host", keys[0]!, "opencode")
            : tools.workflowResultActivationConnection("e1", "p1", "host", keys, "opencode");
        const turn = {
          agentMcp,
          workflowResultTool: slots[0]!.tools.submit,
          workflowResultSlots: slots.map(({ tools: names, resultKey }) => ({
            tool: names.submit,
            resultKey,
          })),
        };
        const id = await p.createSession("build", "graph step", { model: "fixture/fixture" });
        const server = openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, id);
        await p.prepareDispatch(id, turn);
        const call = async (requestId: string, tool: string, note: string) => {
          await p.send(id, `RUN_TOOL:${server}_${tool} ${JSON.stringify({ result: { note } })}`, {
            requestId,
            workflowResultKey: keys[0]!,
            ...turn,
          });
          await settled(id, requestId);
        };

        for (const [index, { name, resultKey, tools: names }] of slots.entries()) {
          await call(`validate-${index}`, names.validate, `for ${name}`);
          expect(lastToolResult()).toContain("validatedDigest");
          // A check accepts nothing.
          expect(await results.structured(resultKey)).toBeNull();
        }
        const offered = fixture!.model.calls.findLast((entry) => entry.lastRole === "user")!.tools;
        for (const { name, tools: names } of slots) {
          expect(offered).toContain(`${server}_${names.submit}`);
          expect(offered).toContain(`${server}_${names.validate}`);
          expect(offered).not.toContain(`${server}_${graphOutputToolNames(name).submit}`);
        }
        for (const tool of offered) expect(tool.length).toBeLessThanOrEqual(64);

        // Last output first, so a result that went to the wrong output shows.
        for (const [index, { name, resultKey, tools: names }] of [...slots.entries()].reverse()) {
          await call(`submit-${index}`, names.submit, `for ${name}`);
          expect(await results.structured(resultKey)).toMatchObject({
            ok: true,
            value: { note: `for ${name}` },
          });
          for (const earlier of slots.slice(0, index))
            expect(await results.structured(earlier.resultKey)).toBeNull();
        }
      });
    },
    120_000,
  );

liveTest(
  "a pipeline stage's result turn can use the key information and long check tools its prompt names",
  async () => {
    await withResultServer(async (results, tools) => {
      const p = provider!;
      const updates: unknown[] = [];
      const view = {
        pipelineId: "pipeline",
        taskTitle: "Fixture",
        phase: "verifying" as const,
        round: 1,
        maxRounds: 1,
        author: "verify" as const,
        keyInformation: null,
      };
      tools.setKeyInformationToolHost({
        offer: async () => "report",
        read: async () => view,
        update: async (_scope, patch) => {
          updates.push(patch);
          return view;
        },
      });
      let offer: "start" | false = "start";
      tools.setLongCheckToolHost({
        offer: async () => offer,
        list: async () => ({ pipelineId: "pipeline", checks: [] }),
        start: async () => {
          throw new Error("unexpected long check");
        },
      });
      const id = await p.createSession("verify", "stage", { model: "fixture/fixture" });
      const server = openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, id);
      const call = async (requestId: string, tool: string, args: object) => {
        const resultKey = crypto.randomUUID();
        await results.prepare({ ...RESULT_SCOPE, resultKey, kind: "verification-result" });
        const agentMcp = tools.workflowResultConnection("e1", "p1", "host", resultKey, "opencode");
        const turn = { agentMcp, workflowResultTool: "submit_verification_result" };
        await p.prepareDispatch(id, turn);
        await p.send(id, `RUN_TOOL:${server}_${tool} ${JSON.stringify(args)}`, {
          requestId,
          workflowResultKey: resultKey,
          ...turn,
        });
        await settled(id, requestId);
        return fixture!.model.calls.findLast((entry) => entry.lastRole === "user")!.tools;
      };

      const offered = await call("stage-1", "update_key_information", { notDone: ["Nothing"] });
      for (const tool of [...KEY_INFORMATION_TOOL_NAMES, ...PIPELINE_LONG_CHECK_TOOL_NAMES])
        expect(offered).toContain(`${server}_${tool}`);
      expect(updates).toHaveLength(1);
      await call("stage-2", "get_long_checks", {});
      expect(lastToolResult()).toContain('"checks":[]');

      // Where a long check cannot run, the turn is not offered one.
      offer = false;
      const local = await call("stage-3", "get_key_information", {});
      expect(local).toContain(`${server}_get_key_information`);
      for (const tool of PIPELINE_LONG_CHECK_TOOL_NAMES)
        expect(local).not.toContain(`${server}_${tool}`);
    });
  },
  120_000,
);

liveTest(
  "a structured-output turn returns its parsed result",
  async () => {
    const p = provider!;
    const id = await p.createSession("plan", "plan", { model: "fixture/fixture" });
    await p.send(id, 'Plan it.\nANSWER_JSON:{"steps":3,"ok":true}', {
      requestId: "so-1",
      schema: { type: "object" },
    });
    await settled(id, "so-1");
    const deadline = Date.now() + 30_000;
    let result = await p.structured(id, "so-1");
    while (!result && Date.now() < deadline) {
      await Bun.sleep(150);
      result = await p.structured(id, "so-1");
    }
    expect(result).toEqual({
      ok: true,
      provider: "opencode",
      requestId: "so-1",
      value: { steps: 3, ok: true },
    });
  },
  120_000,
);

liveTest(
  "a read-only turn is refused a write and a mutating command; the next turn may write",
  async () => {
    const p = provider!;
    const id = await p.createSession("review", "ro", { model: "fixture/fixture" });
    const written = join(fixture!.directory, "read-only-write.txt");
    const touched = join(fixture!.directory, "read-only-touch.txt");

    await p.send(id, `RUN_TOOL:write {"path":${JSON.stringify(written)},"content":"x"}`, {
      requestId: "ro-1",
      readOnly: true,
    });
    await settled(id, "ro-1");
    expect(existsSync(written)).toBe(false);
    expect(lastToolResult()).toContain("No tool named");

    await p.send(id, `RUN_BASH:touch ${touched}`, { requestId: "ro-2", readOnly: true });
    await settled(id, "ro-2");
    expect(existsSync(touched)).toBe(false);
    expect(lastToolResult()).toContain("No tool named");

    // The grant was restored: an ordinary turn writes.
    await p.send(id, `RUN_TOOL:write {"path":${JSON.stringify(written)},"content":"x"}`, {
      requestId: "rw-1",
    });
    await settled(id, "rw-1");
    expect(existsSync(written)).toBe(true);
  },
  120_000,
);

liveTest(
  "read-only 2.x turns cannot spend existing credential command or HTTP grants",
  async () => {
    const spawn = fakeSpawner();
    let httpRequests = 0;
    const h = await createCredentialHarness({
      spawnProcess: spawn.spawnProcess,
      fetch: async () => {
        httpRequests++;
        return new Response("fixture");
      },
    });
    const tools = new AgentToolsServer(h.storage, "127.0.0.1");
    try {
      await tools.start();
      tools.setCredentialToolHost(h.service);
      const p = provider!;
      const connection = tools.connection(
        h.caller.environmentId,
        h.caller.projectId,
        "host",
        h.caller.tabId,
      );
      const session = await p.createSession("build", "Credential fixture", {
        model: "fixture/fixture",
      });
      for (const [use, tool] of [
        ["command", "run_with_credential"],
        ["http", "http_request_with_credential"],
      ] as const) {
        const request = await h.service.requestAccess(h.caller, {
          label: "Fixture",
          purpose: "Exercise permission checks",
          use,
          bindingName: "TOKEN",
          hosts: ["api.example.com"],
        });
        const { grant } = await h.service.approve({
          requestId: request.id,
          revision: request.revision,
          source: { kind: "value", value: TEST_SECRET },
        });
        const toolName = `${openCode2TabMcpServer(session)}_${tool}`;
        const args =
          use === "command"
            ? { grantId: grant.id, command: "true" }
            : { grantId: grant.id, method: "POST", url: "https://api.example.com" };
        const requestId = `read-only-credential-${use}`;
        await p.send(session, `RUN_TOOL:${toolName} ${JSON.stringify(args)}`, {
          requestId,
          agentMcp: connection,
          readOnly: true,
        });
        await settled(session, requestId);
        expect(
          fixture!.model.calls.findLast((call) => call.lastRole === "user")?.tools,
        ).not.toContain(toolName);
        expect(lastToolResult()).toContain("No tool named");
      }
      expect(h.service.overview().operations).toEqual([]);
      expect(h.service.overview().grants.every((grant) => grant.uses === 0)).toBe(true);
      expect(spawn.spawned).toEqual([]);
      expect(httpRequests).toBe(0);
    } finally {
      await tools.stop();
      await h.close();
    }
  },
  45_000,
);
