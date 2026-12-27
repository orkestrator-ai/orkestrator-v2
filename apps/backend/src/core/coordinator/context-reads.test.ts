import { describe, expect, mock, spyOn, test } from "bun:test";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import {
  agentMessagingEnabled,
  coordinatorDelegationAvailable,
  readCoordinatorWaitingOn,
} from "./context-reads.js";

import * as providers from "./providers.js";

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
) {
  const getEnvironment = mock(async (id: string) =>
    names[id] ? ({ id, name: names[id] } as never) : null,
  );
  return {
    getEnvironment,
    loadConfig: async () => ({ global: {}, repositories: {} }) as never,
    getBuildPipeline: async () => null,
    getMultiReviewWorkflow: async () => null,
    scheduledJobStore: () => ({ list: () => [] }) as never,
    graphRuns: { getGraphRun: async () => null },
    coordinators: {
      readCoordinatorSnapshot: async () => ({
        revision: 1,
        workspaces: [],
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
const nothing = { pending: {}, stopped: {}, quiet: {}, readyPullRequests: 0 };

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
