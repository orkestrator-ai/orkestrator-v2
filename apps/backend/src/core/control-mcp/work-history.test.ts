import { describe, expect, test } from "bun:test";
import type { WorkRecord } from "@orkestrator/protocol/work-history";
import { build, minute, testRun } from "../work-history/test-support.js";
import { summarizeBuild } from "../work-history/index.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";
import { registerWorkHistoryTool } from "./work-history.js";

const work = [{ kind: "build", id: "pipeline-1", environmentId: "gone" } as unknown as WorkRecord];

describe("list_recent_work", () => {
  const harness = useControlMcpServerHarness();
  const call = async (role: "main" | "side", args: Record<string, unknown>) => {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities(role));
    const { body } = await rpc(url, token, "tools/call", {
      name: "list_recent_work",
      arguments: args,
    });
    return body.result!;
  };

  test("reads the coordinator's own project in one call, for the main and side agents", async () => {
    harness.overrides.set("list_recent_work", () => ({ work, retentionDays: 90 }));
    for (const role of ["main", "side"] as const) {
      const result = await call(role, { kind: "build", limit: 20 });
      // No link: the environment is gone.
      expect(result.structuredContent).toEqual({ work, retentionDays: 90 });
    }
    expect(harness.invocations.filter(({ command }) => command === "list_recent_work")).toEqual(
      Array.from({ length: 2 }, () => ({
        command: "list_recent_work",
        args: { projectId: "project-1", kind: "build", limit: 20 },
      })),
    );
  });

  test("says unknown for the machine wait another machine's older version did not record", async () => {
    const record = summarizeBuild(
      { id: "pipeline-1", projectId: "project-2", environmentId: "environment-1" },
      build({
        validationRun: testRun("run-1", 15, 25, [
          { command: "mise run test", durationMs: 300_000, queuedMs: 240_000 },
        ]),
      }),
      { now: new Date(minute(60)), endedAt: minute(60), environment: null },
    );
    const older = JSON.parse(
      JSON.stringify(record, (key, value) => (key === "machineWaitMs" ? undefined : value)),
    ) as WorkRecord;
    type Handler = (args: { nodeId: string }) => Promise<{ structuredContent: unknown }>;
    let handler: Handler | undefined;
    const context = {
      projectId: "project-1",
      invoke: () => Promise.reject(new Error("not this machine's history")),
      onNode: () =>
        Promise.resolve({
          projectId: "project-2",
          call: () => Promise.resolve({ work: [older], retentionDays: 90 }),
        }),
      onNodeResult: () => ({}),
    } as unknown as Parameters<typeof registerWorkHistoryTool>[1];
    registerWorkHistoryTool(
      {
        registerTool: (_name: string, _config: unknown, tool: Handler) => (handler = tool),
      } as unknown as Parameters<typeof registerWorkHistoryTool>[0],
      context,
    );
    const { structuredContent } = await handler!({ nodeId: "bk_older" });
    expect(structuredContent).toMatchObject({
      work: [
        {
          waitedMs: 240_000,
          machineWaitMs: "unknown",
          tests: {
            runs: [
              {
                machineWaitMs: "unknown",
                commands: [{ waitedMs: 240_000, machineWaitMs: "unknown" }],
              },
            ],
          },
        },
      ],
    });
  });

  test("refuses a kind and a page it does not have", async () => {
    expect((await call("main", { kind: "graph" })).isError).toBe(true);
    expect((await call("main", { limit: 500 })).isError).toBe(true);
  });
});
