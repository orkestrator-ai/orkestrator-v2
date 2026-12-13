import { expect, test } from "bun:test";
import type { EnvironmentsApi } from "@orkestrator/protocol/contract/domains/environments";
import { launchOnOwner, runOnOwner } from "./environment-work";

function lostReply(replacement = false) {
  const writes: string[] = [];
  const reads: string[] = [];
  async function submit({ requestId }: { requestId: string }) {
    writes.push(requestId);
    throw new Error("lost reply");
  }
  const api = {
    launchEnvironment: submit,
    runEnvironmentLifecycle: submit,
    async getEnvironmentWork({ requestId, targetId }: { requestId?: string; targetId: string }) {
      if (requestId) reads.push(requestId);
      return {
        installationId: requestId && replacement ? "another" : "original",
        namespace: "one",
        operation: requestId
          ? { environmentId: targetId === "source" ? "child" : targetId, state: "running" }
          : null,
      };
    },
    async getEnvironment({ environmentId }: { environmentId: string }) {
      return { id: environmentId };
    },
  } as unknown as EnvironmentsApi;
  return { api, writes, reads };
}

test("a lost fork reply recovers only the original owner's exact request", async () => {
  const { api, writes, reads } = lostReply();
  const source = { kind: "fork" as const, environmentId: "source" };
  expect(await launchOnOwner(api, "local", source)).toMatchObject({ id: "child" });
  expect(writes).toHaveLength(1);
  expect(reads).toEqual(writes);
  const replaced = lostReply(true);
  await expect(launchOnOwner(replaced.api, "local", source)).rejects.toThrow("lost reply");
  expect(replaced.writes).toHaveLength(1);
});

test("a lost batch reply looks up every target without repeating the restart", async () => {
  const { api, writes, reads } = lostReply();
  const result = await runOnOwner(api, "restart", ["a", "b"]);
  expect(result.map((row) => row.operation?.environmentId)).toEqual(["a", "b"]);
  expect(writes).toHaveLength(1);
  expect(reads).toEqual([writes[0]!, writes[0]!]);
});
