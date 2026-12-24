import { describe, expect, test } from "bun:test";
import type { WorkRecord } from "@orkestrator/protocol/work-history";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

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

  test("refuses a kind and a page it does not have", async () => {
    expect((await call("main", { kind: "graph" })).isError).toBe(true);
    expect((await call("main", { limit: 500 })).isError).toBe(true);
  });
});
