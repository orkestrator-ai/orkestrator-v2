import { describe, expect, test } from "bun:test";
import { mapHttpBridgeSessionState } from "./progressive.js";
import { acpCapabilityLimitsField, bridgeBackgroundTasks } from "./acp-session-state.js";

const connection = (agent: "grok" | "antigravity" | "pi") => ({
  agent,
  baseUrl: "http://127.0.0.1:1",
  authToken: "token",
});

const status = (extra: Record<string, unknown>) => ({
  status: "idle",
  revision: 1,
  composer: { models: [], modes: [] },
  ...extra,
});

const subagents = {
  "acp-subagent:a": {
    status: "running",
    taskType: "local_agent",
    toolUseId: "acp-subagent:a",
    description: "Reviewer",
    startedAt: 1_700_000_000_000,
    cancellable: true,
  },
  "acp-subagent:b": { status: "running", taskType: "local_agent", startedAt: 1_700_000_000_000 },
  "acp-subagent:c": {
    status: "completed",
    taskType: "local_agent",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_002_000,
    durationMs: 2_000,
    cancellable: true,
  },
};

describe("ACP session state", () => {
  test("an ACP sub-agent is stoppable only where its bridge says so, and only while live", () => {
    const tasks = bridgeBackgroundTasks("antigravity", subagents)!;
    expect(tasks.find((task) => task.id === "acp-subagent:a")).toMatchObject({
      kind: "agent",
      status: "running",
      description: "Reviewer",
      cancellable: true,
    });
    expect(tasks.find((task) => task.id === "acp-subagent:b")?.cancellable).toBe(false);
    expect(tasks.find((task) => task.id === "acp-subagent:c")).toMatchObject({
      cancellable: false,
      durationMs: 2_000,
    });
  });

  test("fork support narrows only on an explicit false from an ACP bridge", () => {
    expect(acpCapabilityLimitsField("antigravity", { capabilities: { fork: false } })).toEqual({
      capabilityLimits: { withoutFork: true },
    });
    expect(acpCapabilityLimitsField("antigravity", { capabilities: { fork: true } })).toEqual({});
    // An older bridge omits it.
    expect(acpCapabilityLimitsField("antigravity", {})).toEqual({});
    expect(acpCapabilityLimitsField("pi", { capabilities: { fork: false } })).toEqual({});
  });

  test("the session-state read carries both", () => {
    const snapshot = mapHttpBridgeSessionState(
      { agent: "antigravity", connection: connection("antigravity") },
      { payload: status({ capabilities: { fork: false }, backgroundTasks: subagents }) },
    );
    expect(snapshot.capabilityLimits).toEqual({ withoutFork: true });
    expect(snapshot.backgroundTasks?.map((task) => [task.id, task.cancellable])).toEqual([
      ["acp-subagent:a", true],
      ["acp-subagent:b", false],
      ["acp-subagent:c", false],
    ]);
    const grok = mapHttpBridgeSessionState(
      { agent: "grok", connection: connection("grok") },
      { payload: status({ capabilities: { fork: true } }) },
    );
    expect(grok.capabilityLimits).toBeUndefined();
  });
});
