import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import { PIPELINE_LONG_CHECK_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-long-checks";
import { AgentToolsServer } from "../agent-tools.js";
import { StorageService } from "../storage/service.js";
import { WorkflowResultService } from "../workflows/result-service.js";
import {
  openCodeRpc,
  type OpenCodeTestConnection,
} from "../workflows/result-session-test-support.js";
import { stageToolsWorld } from "./stage-tools-test-support.js";

const SCOPE = { environmentId: "env-1", projectId: "project-1" };
const STAGE_TOOLS: string[] = [...KEY_INFORMATION_TOOL_NAMES, ...PIPELINE_LONG_CHECK_TOOL_NAMES];
const BUILD_FIELDS = ["continueReview", "stopKind", "stopReason", "summary"];

describe("the pipeline stage tools the agent tools server gives each caller", () => {
  let dataDir: string;
  let storage: StorageService;
  let results: WorkflowResultService;
  let server: AgentToolsServer;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "orkestrator-stage-tool-offers-"));
    storage = new StorageService(dataDir);
    results = new WorkflowResultService(dataDir);
    server = new AgentToolsServer(storage, "127.0.0.1", results);
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    results.closeStorage();
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  function open(input: Omit<Parameters<typeof stageToolsWorld>[0], keyof typeof SCOPE>) {
    const world = stageToolsWorld({ ...SCOPE, ...input });
    server.setKeyInformationToolHost(world.keyInformation);
    server.setLongCheckToolHost(world.longChecks);
    return world;
  }

  const listed = async (connection: OpenCodeTestConnection) => {
    const answer = await openCodeRpc(connection, "tools/list");
    expect(answer.status).toBe(200);
    return answer.result?.tools ?? [];
  };

  test("only the running Build's own worker is shown its fields and a long check", async () => {
    const world = open({ phase: "building", stage: "build" });
    const offered = async (tabId: string) => {
      const tools = await listed(server.connection("env-1", "project-1", "host", tabId));
      const update = tools.find(({ name }) => name === "update_key_information");
      const fields = Object.keys((update?.inputSchema?.properties ?? {}) as object);
      return {
        fields: BUILD_FIELDS.filter((field) => fields.includes(field)),
        startsChecks: tools.some(({ name }) => name === "start_long_check"),
      };
    };
    // Each twice: the second list comes from the cache, and keeps the two apart.
    for (const _pass of [1, 2]) {
      expect(await offered(world.workerTabId)).toEqual({
        fields: BUILD_FIELDS,
        startsChecks: true,
      });
      expect(await offered("ordinary-tab")).toEqual({ fields: [], startsChecks: false });
    }
  });

  for (const provider of ["opencode", "codex"] as const) {
    const resultTurn = async (kind: "review-report" | "verification-result", resultKey: string) => {
      await results.prepare({ ...SCOPE, resultKey, kind, provider });
      return server.workflowResultConnection("env-1", "project-1", "host", resultKey, provider);
    };
    const update = (connection: OpenCodeTestConnection) =>
      openCodeRpc(connection, "tools/call", {
        name: "update_key_information",
        arguments: { notDone: ["Written by this turn"] },
      });

    test(`${provider}: a review turn, or one outside the pipeline, has none of them`, async () => {
      const reviewKey = crypto.randomUUID();
      const world = open({ phase: "reviewing", stage: "review", resultKey: reviewKey });
      for (const resultKey of [reviewKey, crypto.randomUUID()]) {
        const connection = await resultTurn("review-report", resultKey);
        const names = (await listed(connection)).map(({ name }) => name);
        expect(names).toContain("submit_review_report");
        for (const tool of STAGE_TOOLS) expect(names).not.toContain(tool);
        const refused = await update(connection);
        expect(refused.error !== undefined || refused.result?.isError === true).toBe(true);
      }
      expect(world.pipeline.keyInformation).toBeUndefined();
      expect(world.pipeline.backendRevision).toBe(1);
    });

    test(`${provider}: a Verify result turn lists them and can call them`, async () => {
      const resultKey = crypto.randomUUID();
      const world = open({ phase: "verifying", stage: "verify", resultKey });
      const connection = await resultTurn("verification-result", resultKey);
      const names = (await listed(connection)).map(({ name }) => name);
      for (const tool of STAGE_TOOLS) expect(names).toContain(tool);
      expect((await update(connection)).result?.isError).not.toBe(true);
      expect(world.pipeline.keyInformation?.notDone).toEqual(["Written by this turn"]);
    });
  }
});
