import { describe, expect, mock, spyOn, test } from "bun:test";
import type {
  CoordinatorWorkflowAssociation,
  CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import { buildCoordinatorContext } from "@orkestrator/protocol/coordinator-context";
import {
  agentMessagingEnabled,
  coordinatorDelegationAvailable,
  readCoordinatorWaitingOn,
} from "./context-reads.js";

import * as providers from "./providers.js";
import { MergeRequestActivity } from "../merge-requests.js";

const config = (agentMessaging?: { enabled: boolean }) => ({
  loadConfig: async () => ({ global: { agentMessaging } }) as never,
});

function open(id: string, overrides: Partial<CoordinatorWorkflowAssociation> = {}) {
  return {
    id,
    coordinatorId: "coordinator-1",
    projectId: "project-1",
    kind: "environment",
    resourceId: id,
    requestId: `request-${id}`,
    createdAt: new Date(0).toISOString(),
    delegation: {
      requestedAt: new Date(0).toISOString(),
      workerTabId: "tab-1",
      state: "running",
    },
    ...overrides,
  } as CoordinatorWorkflowAssociation;
}

function storageWith(
  associations: CoordinatorWorkflowAssociation[],
  names: Record<string, string> = {},
  { workspaces = [], config: stored = {} }: { workspaces?: unknown[]; config?: object } = {},
) {
  const getEnvironment = mock(async (id: string) =>
    names[id] ? ({ id, name: names[id] } as never) : null,
  );
  return {
    getEnvironment,
    loadConfig: async () => ({ global: {}, repositories: {}, ...stored }) as never,
    mergeRequestEpoch: async (): Promise<string | undefined> => undefined,
    getBuildPipeline: async () => null,
    getMultiReviewWorkflow: async () => null,
    scheduledJobStore: () => ({ list: () => [] }) as never,
    graphRuns: { getGraphRun: async () => null },
    kanban: { getFeaturePlan: async () => null },
    coordinators: {
      mergeActivity: new MergeRequestActivity(),
      readCoordinatorSnapshot: async () => ({
        revision: 1,
        workspaces: workspaces as CoordinatorWorkspace[],
        workflows: associations,
      }),
    },
  };
}

describe("agentMessagingEnabled", () => {
  test("only an explicit on counts, as for every other reader of the setting", async () => {
    expect(await agentMessagingEnabled(config({ enabled: true }))).toBe(true);
    expect(await agentMessagingEnabled(config({ enabled: false }))).toBe(false);
    expect(await agentMessagingEnabled(config())).toBe(false);
  });
});

describe("coordinatorDelegationAvailable", () => {
  const available = (running: boolean, enabled: boolean, platform: "codex" | "claude" = "codex") =>
    coordinatorDelegationAvailable(platform, {
      controlMcpRunning: () => running,
      storage: config({ enabled }),
    });

  test("needs Control MCP, a qualified platform and agent messaging", async () => {
    expect(await available(true, true)).toBe(true);
    expect(await available(false, true)).toBe(false);
    // With messaging off every delegation would wait for a wake that cannot arrive.
    expect(await available(true, false)).toBe(false);
  });

  test("an unqualified provider cannot delegate even with messaging and controls on", async () => {
    const qualification = spyOn(providers, "coordinatorProviderQualification").mockReturnValue({
      tier: "unavailable",
      available: false,
      delegation: false,
    });
    const loadConfig = mock(
      async () => ({ global: { agentMessaging: { enabled: true } } }) as never,
    );
    try {
      expect(
        await coordinatorDelegationAvailable("codex", {
          controlMcpRunning: () => true,
          storage: { loadConfig },
        }),
      ).toBe(false);
      expect(qualification).toHaveBeenCalledWith("codex");
      expect(loadConfig).not.toHaveBeenCalled();
    } finally {
      qualification.mockRestore();
    }
  });

  test("does not read the setting when Control MCP already answers", async () => {
    const loadConfig = mock(async () => ({ global: {} }) as never);
    await coordinatorDelegationAvailable("codex", {
      controlMcpRunning: () => false,
      storage: { loadConfig },
    });
    expect(loadConfig).not.toHaveBeenCalled();
  });
});

const coordinator = { coordinatorId: "coordinator-1", projectId: "project-1" };
const nothing = { pending: {}, stopped: {}, quiet: {}, unsure: {}, readyPullRequests: 0 };

describe("readCoordinatorWaitingOn", () => {
  test("says nothing is open when this coordinator has none", async () => {
    expect(await readCoordinatorWaitingOn(storageWith([]), coordinator)).toEqual({
      names: [],
      total: 0,
      ...nothing,
    });
    expect(
      await readCoordinatorWaitingOn(
        storageWith([open("a", { coordinatorId: "coordinator-2" })]),
        coordinator,
      ),
    ).toEqual({ names: [], total: 0, ...nothing });
  });

  test("a merge the user asked for is a sure wake while its request stands", async () => {
    const url = "https://github.com/acme/repo/pull/7";
    const follow = open("env-1", {
      kind: "pull-request",
      delegation: undefined,
      pullRequest: { source: "create-pr", prUrl: url },
    });
    const at = (authorizedMerge: string) =>
      storageWith(
        [follow],
        {},
        {
          config: {
            global: { agentMessaging: { enabled: true, coordinatorStatusWakes: "off" } },
            repositories: { "project-1": { authorizedMerge } },
          },
          workspaces: [
            {
              id: "coordinator-1",
              projectId: "project-1",
              conversations: [
                {
                  id: "main",
                  role: "main",
                  requestedMerges: [
                    {
                      url,
                      requestedAt: new Date().toISOString(),
                      headSha: "a".repeat(40),
                      baseBranch: "main",
                      waiting: true,
                    },
                  ],
                },
              ],
            },
          ],
        },
      );
    expect(await readCoordinatorWaitingOn(at("on-request"), coordinator)).toMatchObject({
      pending: { pullRequests: 1 },
      quiet: {},
    });
    const quiet = { pending: {}, quiet: { pullRequests: 1 } };
    expect(await readCoordinatorWaitingOn(at("off"), coordinator)).toMatchObject(quiet);
    // Made in an On request period that is over.
    const later = { ...at("on-request"), mergeRequestEpoch: async () => "second" };
    expect(await readCoordinatorWaitingOn(later, coordinator)).toMatchObject(quiet);
  });

  test("reads one environment per spelled-out name, however many are open", async () => {
    const storage = storageWith(
      ["a", "b", "c", "d", "e"].map((id) => open(id)),
      { a: "Alpha", b: "Beta", c: "Gamma", d: "Delta", e: "Epsilon" },
    );
    const waiting = await readCoordinatorWaitingOn(storage, coordinator);
    expect(waiting?.total).toBe(5);
    expect(waiting?.names).toHaveLength(3);
    expect(storage.getEnvironment).toHaveBeenCalledTimes(3);
  });

  test("names a worker from its environment, then its record, then its id", async () => {
    const storage = storageWith(
      [
        open("named", { delegation: { ...open("x").delegation!, requestedAt: "2026-01-03" } }),
        open("recorded", {
          delegation: { ...open("x").delegation!, requestedAt: "2026-01-02" },
          workerOutcome: { name: "Recorded" } as CoordinatorWorkflowAssociation["workerOutcome"],
        }),
        open("bare", { delegation: { ...open("x").delegation!, requestedAt: "2026-01-01" } }),
      ],
      { named: "Named" },
    );
    expect(await readCoordinatorWaitingOn(storage, coordinator)).toEqual({
      names: ["Named", "Recorded", "bare"],
      total: 3,
      ...nothing,
    });
  });

  test("a worker waiting on an answer already asked for is not a sure wake", async () => {
    const waiting = (id: string, wait: { since: string; notifiedAt?: string }, resourceId = id) =>
      open(id, { resourceId, delegation: { ...open("x").delegation!, waiting: wait } });
    const since = "2026-12-27T11:00:00.000Z";
    const reported = waiting("reported", { since, notifiedAt: "2026-12-27T11:01:00.000Z" });
    const blocked = { names: [], total: 0, workersNeedingAnswer: 1, ...nothing };
    const waitingOn = await readCoordinatorWaitingOn(storageWith([reported]), coordinator);
    expect(waitingOn).toEqual(blocked);
    const block = buildCoordinatorContext({
      project: { id: "project-1", name: "App", checkoutPath: "/app" },
      coordinatorId: "coordinator-1",
      repository: { contextRevision: 1, branch: "main", headCommit: "abc" },
      researchLine: "",
      nodeLine: "",
      checkoutUpdate: "",
      delegation: { kind: "main", baseBranch: "main", schedulingEnabled: true, waitingOn },
    });
    expect(block).toContain("Nothing pending is sure to wake this conversation.");
    expect(block).toContain("Not a sure wake: 1 worker waiting for an answer.");
    expect(block).not.toContain("Waiting on");

    // Its notice is still owed, unless status wakes are off and none ever comes.
    const owed = storageWith([waiting("owed", { since })]);
    expect(await readCoordinatorWaitingOn(owed, coordinator)).toMatchObject({ total: 1 });
    owed.loadConfig = async () =>
      ({
        global: { agentMessaging: { coordinatorStatusWakes: "off" } },
        repositories: {},
      }) as never;
    expect(await readCoordinatorWaitingOn(owed, coordinator)).toEqual(blocked);

    // Another of its tabs still runs, so the worker reports back.
    const both = storageWith([reported, open("running", { resourceId: "reported" })]);
    expect(await readCoordinatorWaitingOn(both, coordinator)).toEqual({
      names: ["reported"],
      total: 1,
      ...nothing,
    });
  });

  test("a worker on another node is not read here", async () => {
    const storage = storageWith([open("remote", { nodeId: "node-1" })], { remote: "Wrong" });
    expect(await readCoordinatorWaitingOn(storage, coordinator)).toEqual({
      names: ["remote"],
      total: 1,
      ...nothing,
    });
    expect(storage.getEnvironment).not.toHaveBeenCalled();
  });

  test("a failed read costs a name or the line, never the turn", async () => {
    const failingName = storageWith([open("a")]);
    failingName.getEnvironment.mockImplementation(async () => {
      throw new Error("unreadable");
    });
    expect(await readCoordinatorWaitingOn(failingName, coordinator)).toEqual({
      names: ["a"],
      total: 1,
      ...nothing,
    });
    // Unreadable is not the same as nothing pending.
    const unreadable = storageWith([open("a")]);
    unreadable.coordinators.readCoordinatorSnapshot = async () => {
      throw new Error("unreadable");
    };
    expect(await readCoordinatorWaitingOn(unreadable, coordinator)).toBeNull();
    const config = storageWith([]);
    config.loadConfig = async () => {
      throw new Error("unreadable");
    };
    expect(await readCoordinatorWaitingOn(config, coordinator)).toBeNull();
    const build = storageWith([
      open("b", { kind: "build-pipeline", resourceId: "pipe-1", delegation: undefined }),
    ]);
    build.getBuildPipeline = async () => {
      throw new Error("unreadable");
    };
    expect(await readCoordinatorWaitingOn(build, coordinator)).toBeNull();
  });
});
