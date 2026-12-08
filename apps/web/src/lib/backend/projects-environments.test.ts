import { describe, expect, mock, test } from "bun:test";
import type { BackendClient } from "./client";
import { createProjectsEnvironmentsApi } from "./projects-environments";

function sentArgs(invokeRaw: ReturnType<typeof mock>): string {
  return JSON.stringify(invokeRaw.mock.calls.map((call) => call.slice(0, 2)));
}

describe("createEnvironment", () => {
  test("sends a pinned launch base as the create request's base branch and commit", async () => {
    const invokeRaw = mock(() => Promise.resolve({ id: "env-1" } as never));
    const api = createProjectsEnvironmentsApi({ invokeRaw } as BackendClient);
    const commit = "0123456789abcdef0123456789abcdef01234567";

    await api
      .createEnvironment(
        "project-1",
        undefined,
        undefined,
        undefined,
        undefined,
        "local",
        undefined,
        undefined,
        undefined,
        { branch: "main", commit },
      )
      .catch(() => undefined);

    const sent = sentArgs(invokeRaw);
    expect(sent).toContain('"worktreeBaseBranch":"main"');
    expect(sent).toContain(`"worktreeBaseCommit":"${commit}"`);
    expect(sent).not.toContain("delegationBase");
  });

  test("an unpinned create sends no base, so the start resolves it", async () => {
    const invokeRaw = mock(() => Promise.resolve({ id: "env-1" } as never));
    const api = createProjectsEnvironmentsApi({ invokeRaw } as BackendClient);

    await api.createEnvironment("project-1").catch(() => undefined);

    expect(invokeRaw).toHaveBeenCalled();
    expect(sentArgs(invokeRaw)).not.toContain("worktreeBase");
  });

  test("the agent settings and launch go with the create (ui-performance 2006, FB-6)", async () => {
    const invokeRaw = mock(() => Promise.resolve({ id: "env-1" } as never));
    const api = createProjectsEnvironmentsApi({ invokeRaw } as BackendClient);

    await api
      .createEnvironment(
        "project-1",
        undefined,
        undefined,
        undefined,
        undefined,
        "local",
        undefined,
        undefined,
        undefined,
        undefined,
        {
          agentSettings: { defaultAgent: "codex" },
          pendingAgentLaunch: true,
          initialAgentModel: "gpt-6-luna",
          initialReasoningEffort: "high",
          initialFastMode: false,
        },
      )
      .catch(() => undefined);

    const sent = sentArgs(invokeRaw);
    expect(sent).toContain('"agentSettings":{"defaultAgent":"codex"}');
    expect(sent).toContain('"pendingAgentLaunch":true');
    expect(sent).toContain('"initialAgentModel":"gpt-6-luna"');
    expect(sent).toContain('"initialReasoningEffort":"high"');
    // An explicit Normal is a choice, so false is sent.
    expect(sent).toContain('"initialFastMode":false');
  });

  test("a create with the agent off sends no one-shot launch choices", async () => {
    const invokeRaw = mock(() => Promise.resolve({ id: "env-1" } as never));
    const api = createProjectsEnvironmentsApi({ invokeRaw } as BackendClient);

    await api
      .createEnvironment(
        "project-1",
        undefined,
        undefined,
        undefined,
        undefined,
        "local",
        undefined,
        undefined,
        undefined,
        undefined,
        { pendingAgentLaunch: false, initialAgentModel: "gpt-6-luna", initialFastMode: true },
      )
      .catch(() => undefined);

    const sent = sentArgs(invokeRaw);
    expect(sent).toContain('"pendingAgentLaunch":false');
    expect(sent).not.toContain("initialAgentModel");
    expect(sent).not.toContain("initialFastMode");
  });
});
