import { describe, expect, test } from "bun:test";
import { AGENT_PLATFORMS } from "./agent-platforms.js";
import {
  AGENT_PLATFORM_SETTINGS_LABELS,
  AGENT_PLATFORM_TOOLS,
  missingAgentToolMessage,
  nextToolInstallAttempt,
  toolsWaitingForRestart,
} from "./agent-tools.js";
import type { HostTask, HostToolStatus } from "./host-maintenance.js";

describe("agent tools", () => {
  test("the missing-tool message names the platform and its Settings section", () => {
    expect(missingAgentToolMessage("grok")).toBe(
      "Grok Build is not installed on the machine this runs on. " +
        "To install it, open Settings → Grok, choose that machine and select Install.",
    );
  });

  test("every platform has a section name and a stated tool", () => {
    for (const platform of AGENT_PLATFORMS) {
      expect(AGENT_PLATFORM_SETTINGS_LABELS[platform]).toBeTruthy();
      expect(AGENT_PLATFORM_TOOLS[platform]).not.toBeUndefined();
    }
  });
});

test("a failed automatic install says when it is tried again, until then", () => {
  const now = Date.parse("2026-12-01T10:00:00.000Z");
  const failed: HostTask = {
    id: "repair",
    kind: "toolchain-repair",
    state: "failed",
    stage: null,
    error: "github.com is unreachable",
    result: { nextAttemptAt: "2026-12-01T10:05:00.000Z" },
    startedAt: "2026-12-01T09:59:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    completedAt: "2026-12-01T10:00:00.000Z",
  };
  expect(nextToolInstallAttempt(failed, now)).toBe(now + 300_000);
  expect(nextToolInstallAttempt(failed, now + 300_000)).toBeNull();
  for (const task of [
    null,
    { ...failed, result: null },
    { ...failed, result: { nextAttemptAt: "soon" } },
    { ...failed, state: "running" as const },
  ])
    expect(nextToolInstallAttempt(task, now)).toBeNull();
});

test("only a tool stated not to be in use waits for a restart", () => {
  const repair: HostTask = {
    id: "repair",
    kind: "toolchain-repair",
    state: "succeeded",
    stage: null,
    error: null,
    result: { restartRequired: true, versions: { claude: "2.0.0", codex: "1.0.0", grok: "1.0.0" } },
    startedAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    completedAt: "2026-12-01T10:00:00.000Z",
  };
  const tasks = { "toolchain-repair": repair };
  const tool = (name: string, source: HostToolStatus["source"]): HostToolStatus => ({
    name,
    source,
    pinnedVersion: "1.0.0",
    installedVersion: null,
  });
  // Codex is not in the reading, so nothing is claimed about it.
  const tools = [tool("claude", "managed"), tool("grok", "missing")];
  expect(toolsWaitingForRestart({ tasks, tools })).toEqual(["grok"]);
  expect(toolsWaitingForRestart({ tasks })).toEqual([]);
  expect(
    toolsWaitingForRestart({
      tasks: { "toolchain-repair": { ...repair, result: { restartRequired: false } } },
      tools,
    }),
  ).toEqual([]);
});
