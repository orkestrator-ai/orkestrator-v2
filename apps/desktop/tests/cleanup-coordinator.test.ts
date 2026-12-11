import { expect, test } from "bun:test";
import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import type { BackendId } from "@orkestrator/protocol/federation";
import { findCleanupCoordinator } from "../electron/cleanup-coordinator.js";

const preferred = "bk_preferred" as BackendId;
const fallback = "bk_fallback" as BackendId;
const hint = "github.com/acme/app";

function fixture(mode: NodeStatus["mode"] = "leaf") {
  const calls: Array<[string, string]> = [];
  const deps = {
    currentConnectionId: "leaf",
    connectionIdOf: (nodeId: BackendId) =>
      nodeId === preferred ? "preferred" : nodeId === fallback ? "fallback" : null,
    async invokeOn<T>(connectionId: string, command: string): Promise<T> {
      calls.push([connectionId, command]);
      if (command === "get_node_status" && connectionId === "leaf") {
        return {
          mode,
          mostRecentControllerId: preferred,
          controllers: [{ controllerId: fallback }, { controllerId: preferred }],
        } as T;
      }
      if (command === "get_projects" && connectionId === "fallback") {
        return [
          { id: "same-name", gitUrl: "https://github.com/acme/other.git" },
          { id: "controller-project", gitUrl: "git@github.com:acme/app.git" },
        ] as T;
      }
      throw new Error("Connection unavailable");
    },
  };
  return { calls, deps };
}

test("looks up the matching repository on a reachable attached controller", async () => {
  const { calls, deps } = fixture();
  expect(await findCleanupCoordinator(deps, hint)).toEqual({
    connectionId: "fallback",
    projectId: "controller-project",
  });
  expect(calls).toEqual([
    ["leaf", "get_node_status"],
    ["preferred", "get_projects"],
    ["fallback", "get_projects"],
  ]);
});

test("does not look outside an attached leaf's verified controller connections", async () => {
  const standalone = fixture("standalone");
  expect(await findCleanupCoordinator(standalone.deps, hint)).toBeNull();
  expect(standalone.calls).toEqual([["leaf", "get_node_status"]]);

  const unsaved = fixture();
  expect(
    await findCleanupCoordinator({ ...unsaved.deps, connectionIdOf: () => null }, hint),
  ).toBeNull();
  expect(unsaved.calls).toEqual([["leaf", "get_node_status"]]);
});
