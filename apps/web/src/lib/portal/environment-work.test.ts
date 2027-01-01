import { afterEach, expect, test } from "bun:test";
import type {
  EnvironmentsApi,
  EnvironmentWork,
} from "@orkestrator/protocol/contract/domains/environments";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import {
  arrangeOnOwner,
  forgetUncertainLaunches,
  launchOnOwner,
  LaunchFailedError,
  LaunchOutcomeUnknownError,
  runOnOwner,
  runSingle,
} from "./environment-work";
import { observeEnvironmentWork, resetObservedEnvironmentWork } from "./environment-work-observer";
import { useEnvironmentCreateStore } from "@/stores/environmentCreateStore";
import type { Environment } from "@/types";

afterEach(() => {
  forgetUncertainLaunches();
  resetObservedEnvironmentWork();
  useEnvironmentCreateStore.setState({ notices: new Map() });
});

function work(overrides: Partial<EnvironmentWork> = {}): EnvironmentWork {
  return {
    operationId: "op",
    revision: 1,
    stage: "setup",
    state: "running",
    kind: "fork",
    targetId: "source",
    environmentId: "child",
    actions: ["refresh"],
    ...overrides,
  };
}

type Lookup = (requestId: string, targetId: string) => unknown;

/** An owner whose mutation replies are always lost; `lookup` answers the exact-key read. */
function lostReply(
  lookup: Lookup = (_id, targetId) =>
    work({ environmentId: targetId === "source" ? "child" : targetId }),
) {
  const writes: string[] = [];
  const reads: string[] = [];
  let installationId = "original";
  async function submit({ requestId }: { requestId: string }) {
    writes.push(requestId);
    throw new Error("lost reply");
  }
  const api = {
    launchEnvironment: submit,
    runEnvironmentLifecycle: submit,
    async getEnvironmentWork({ requestId, targetId }: { requestId?: string; targetId: string }) {
      if (!requestId) return { installationId: "original", namespace: "one", operation: null };
      reads.push(requestId);
      const operation = lookup(requestId, targetId);
      if (operation instanceof Error) throw operation;
      return { installationId, namespace: "one", operation };
    },
    async getEnvironment({ environmentId }: { environmentId: string }) {
      return environmentId === "unsaved" ? null : { id: environmentId };
    },
  } as unknown as EnvironmentsApi;
  return {
    api,
    writes,
    reads,
    replace: () => {
      installationId = "another";
    },
  };
}

const fork = { kind: "fork" as const, environmentId: "source" };

test("a lost fork reply recovers only the original owner's exact request, with the selection guard", async () => {
  const { api, writes, reads } = lostReply();
  expect(await launchOnOwner(api, "local", fork)).toMatchObject({
    id: "child",
    ownerManagedLaunch: true,
  });
  expect(writes).toHaveLength(1);
  expect(reads).toEqual(writes);
  const replaced = lostReply();
  replaced.replace();
  await expect(launchOnOwner(replaced.api, "local", fork)).rejects.toBeInstanceOf(
    LaunchOutcomeUnknownError,
  );
  expect(replaced.writes).toHaveLength(1);
});

test("an unconfirmed launch keeps its key, and the same submission replays it instead of creating another", async () => {
  let outage = true;
  const owner = lostReply((_id, targetId) =>
    outage ? new Error("offline") : work({ environmentId: `${targetId}-child` }),
  );
  await expect(launchOnOwner(owner.api, "local", fork)).rejects.toBeInstanceOf(
    LaunchOutcomeUnknownError,
  );
  outage = false;
  expect(await launchOnOwner(owner.api, "local", fork)).toMatchObject({ id: "source-child" });
  // One request, sent twice under the same key, read back under that key.
  expect(new Set(owner.writes)).toEqual(new Set([owner.writes[0]!]));
  expect(owner.writes).toHaveLength(2);
  // Once confirmed, the next submission is new work with a fresh key.
  await launchOnOwner(owner.api, "local", fork);
  expect(owner.writes[2]).not.toBe(owner.writes[0]);
});

test("a different submission never reuses an unconfirmed key", async () => {
  const owner = lostReply(() => new Error("offline"));
  await expect(launchOnOwner(owner.api, "local", fork)).rejects.toBeInstanceOf(
    LaunchOutcomeUnknownError,
  );
  await expect(launchOnOwner(owner.api, "containerized", fork)).rejects.toBeInstanceOf(
    LaunchOutcomeUnknownError,
  );
  expect(owner.writes[1]).not.toBe(owner.writes[0]);
});

test("a reserved ID that is not saved yet, or an operation with no ID, stays unconfirmed", async () => {
  const reserved = lostReply(() => work({ environmentId: "unsaved" }));
  await expect(launchOnOwner(reserved.api, "local", fork)).rejects.toBeInstanceOf(
    LaunchOutcomeUnknownError,
  );
  const preparing = lostReply(() => work({ environmentId: null, stage: "creating" }));
  await expect(launchOnOwner(preparing.api, "local", fork)).rejects.toThrow("still preparing");
});

test("a recorded failure or interruption is reported at its stage, with the environment it created", async () => {
  for (const state of ["failed", "interrupted"] as const) {
    const owner = lostReply(() =>
      work({ state, stage: "starting", actions: ["review"], failure: "Startup failed." }),
    );
    const error = await launchOnOwner(owner.api, "local", fork).catch((caught) => caught);
    expect(error).toBeInstanceOf(LaunchFailedError);
    expect((error as LaunchFailedError).stage).toBe("starting");
    expect((error as Error).message).toContain("Startup failed.");
    expect((error as LaunchFailedError).environment).toMatchObject({ id: "child" });
  }
  // A failure before anything was saved names no environment.
  const early = lostReply(() =>
    work({ state: "failed", stage: "creating", environmentId: null, actions: ["review"] }),
  );
  const error = await launchOnOwner(early.api, "local", fork).catch((caught) => caught);
  expect((error as LaunchFailedError).environment).toBeNull();
});

test("an owner with no record of the request reports the original rejection", async () => {
  const owner = lostReply(() => null);
  await expect(launchOnOwner(owner.api, "local", fork)).rejects.toThrow("lost reply");
});

test("a lost batch reply looks up every target without repeating the restart", async () => {
  const { api, writes, reads } = lostReply((_id, targetId) =>
    work({ kind: "restart", targetId, environmentId: targetId }),
  );
  const result = await runOnOwner(api, "restart", ["a", "b"]);
  expect(result.map((row) => row.operation?.environmentId)).toEqual(["a", "b"]);
  expect(writes).toHaveLength(1);
  expect(reads).toEqual([writes[0]!, writes[0]!]);
});

test("after a lost batch reply, an owner that does not answer is not asked about every target", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const silent = lostReply(() => new Error("offline"));
  await expect(runOnOwner(silent.api, "delete", ids)).rejects.toThrow("lost reply");
  expect(silent.reads.length).toBeLessThanOrEqual(2);
  // The caller's connection limit covers each of these reads.
  const owner = lostReply((_id, targetId) =>
    work({ kind: "delete", targetId, environmentId: targetId }),
  );
  let turns = 0;
  const rows = await runOnOwner(owner.api, "delete", ids, false, (read) => {
    turns += 1;
    return read();
  });
  expect(rows.map((row) => row.operation?.environmentId)).toEqual(ids);
  expect(turns).toBe(ids.length);
  expect(owner.writes).toHaveLength(1);
});

test("request keys are minted without crypto.randomUUID on a plain HTTP origin", async () => {
  const original = globalThis.crypto.randomUUID;
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    const sent: string[] = [];
    const api = {
      async getEnvironmentWork() {
        return { installationId: "i", namespace: "n", operation: null };
      },
      async runEnvironmentLifecycle({
        requestId,
        environmentIds,
      }: {
        requestId: string;
        environmentIds: string[];
      }) {
        sent.push(requestId);
        return environmentIds.map((environmentId) => ({
          environmentId,
          operation: work({ kind: "stop", state: "succeeded", stage: "completed", actions: [] }),
        }));
      },
      async launchEnvironment({ requestId }: { requestId: string }) {
        sent.push(requestId);
        return { id: "child" };
      },
    } as unknown as EnvironmentsApi;
    await runSingle(api, "stop", "env");
    await launchOnOwner(api, "local", fork);
    expect(sent).toHaveLength(2);
    for (const id of sent) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/);
    expect(sent[0]).not.toBe(sent[1]);
  } finally {
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: original, configurable: true });
  }
});

function olderOwner() {
  const calls: Array<[string, unknown]> = [];
  const unknown = (command: string) => async () => {
    calls.push([command, null]);
    throw new Error(unknownBackendCommandMessage(command));
  };
  const legacy =
    (command: string, answer: unknown = undefined) =>
    async (args: unknown) => {
      calls.push([command, args]);
      return answer;
    };
  const api = {
    getEnvironmentWork: unknown("get_environment_work"),
    listEnvironmentWork: unknown("list_environment_work"),
    launchEnvironment: unknown("launch_environment"),
    runEnvironmentLifecycle: unknown("run_environment_lifecycle"),
    arrangeEnvironment: unknown("arrange_environment"),
    startEnvironment: legacy("start_environment"),
    startEnvironmentBackground: legacy("start_environment_background"),
    stopEnvironment: legacy("stop_environment"),
    deleteEnvironment: legacy("delete_environment"),
    forkEnvironment: legacy("fork_environment", { id: "fork-1" }),
    reorderEnvironments: legacy("reorder_environments", []),
  } as unknown as EnvironmentsApi;
  return { api, sent: () => calls.map(([command]) => command), calls };
}

test("an owner on the previous release is answered with its legacy commands", async () => {
  const peer = olderOwner();
  await runSingle(peer.api, "start", "env", true);
  await runSingle(peer.api, "stop", "env");
  await runSingle(peer.api, "restart", "env");
  await runSingle(peer.api, "delete", "env");
  expect(await launchOnOwner(peer.api, "local", fork)).toMatchObject({ id: "fork-1" });
  await arrangeOnOwner(peer.api, "p", { activeId: "a", overId: "b", side: "before" }, ["a", "b"]);
  expect(peer.sent().filter((command) => !command.endsWith("_work"))).toEqual([
    "start_environment_background",
    "stop_environment",
    "stop_environment",
    "start_environment_background",
    "delete_environment",
    "fork_environment",
    "start_environment_background",
    "arrange_environment",
    "reorder_environments",
  ]);
  expect(peer.calls.at(-1)![1]).toEqual({ projectId: "p", environmentIds: ["a", "b"] });
  const batch = await runOnOwner(peer.api, "stop", ["x", "y"]);
  expect(batch.map((row) => row.operation?.state)).toEqual(["succeeded", "succeeded"]);
});

test("an older owner cannot receive a split create, and says so before anything is sent", async () => {
  const peer = olderOwner();
  const create = {
    kind: "create" as const,
    projectId: "p",
    networkAccessMode: "restricted" as const,
    portMappings: [],
    initialPrompt: "",
    initialPromptAttachments: [],
    agentSettings: {
      defaultAgent: "codex" as const,
      platforms: { codex: { mode: "native" as const } },
    },
    interactionMode: "task" as const,
    pendingAgentLaunch: false,
  };
  await expect(launchOnOwner(peer.api, "local", create)).rejects.toThrow("Update it");
  expect(peer.sent()).toEqual(["get_environment_work"]);
});

test("a reload shows the owner's recorded failure on the environment without sending a mutation", async () => {
  const reads: string[][] = [];
  const api = {
    async listEnvironmentWork(ids: readonly string[]) {
      reads.push([...ids]);
      return [
        work({
          kind: "create",
          environmentId: "stuck",
          state: "interrupted",
          stage: "starting",
          actions: ["review"],
          failure: "Review the stopped environment before starting it.",
        }),
      ];
    },
  };
  const environments = [
    { id: "stuck", status: "stopped", ownerManagedLaunch: true },
    { id: "healthy", status: "running", ownerManagedLaunch: true },
    { id: "legacy", status: "stopped" },
  ] as unknown as Environment[];
  await observeEnvironmentWork(api, environments);
  expect(reads).toEqual([["stuck"]]);
  expect(useEnvironmentCreateStore.getState().notices.get("stuck")).toEqual({
    title: "Startup failed",
    description: "Stopped during starting. Review the stopped environment before starting it.",
  });
  // An unchanged environment is not read again on the next list.
  await observeEnvironmentWork(api, environments);
  expect(reads).toHaveLength(1);
  // An owner that predates the read is skipped silently.
  await observeEnvironmentWork({ listEnvironmentWork: async () => null }, [
    { id: "other", status: "error" } as unknown as Environment,
  ]);
});
