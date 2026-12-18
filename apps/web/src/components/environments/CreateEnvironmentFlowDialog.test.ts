import { describe, expect, test } from "bun:test";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import type { AppConfig } from "@/types";
import { isPortableWorkerNode, type ClaudeOptions } from "./CreateEnvironmentDialog";
import {
  githubCredentialWarning,
  resolveEnvironmentAgentLaunchSettings,
  resolveEnvironmentCreateRequest,
  usesNativeStartupAgentTab,
} from "./CreateEnvironmentFlowDialog";

test("the portable notice points to the worker's GitHub access on the command node", () => {
  const warning = githubCredentialWarning(null, "Studio");
  expect(warning.title).toBe("GitHub access is unavailable for this container");
  expect(warning.description).toContain("Settings → Machines → Studio → GitHub access");
  expect(warning.description).toContain("Share with containers");
});

test("both create dialogs read the portable role safely from partial node summaries", () => {
  expect(isPortableWorkerNode({ view: { portableWorker: true } })).toBe(true);
  expect(isPortableWorkerNode({ view: {} })).toBe(false);
  // A summary with no view, as a loading node or a partial fixture supplies.
  expect(isPortableWorkerNode({} as never)).toBe(false);
  expect(isPortableWorkerNode(null)).toBe(false);
  expect(isPortableWorkerNode(undefined)).toBe(false);
});

const config = {
  global: { agentSettings: {} },
  repositories: {},
} as Pick<AppConfig, "global" | "repositories">;

function settings(
  defaultAgent: AgentSettingsTier["defaultAgent"],
  mode: "native" | "terminal",
  claudeNativeBackend?: "sdk" | "tmux",
): AgentSettingsTier {
  return {
    defaultAgent,
    platforms: {
      [defaultAgent!]: { mode, claudeNativeBackend },
    },
  };
}

describe("usesNativeStartupAgentTab", () => {
  test("includes native Codex and Claude SDK launches", () => {
    expect(usesNativeStartupAgentTab(config, "project-1", settings("codex", "native"))).toBe(true);
    expect(
      usesNativeStartupAgentTab(config, "project-1", settings("claude", "native", "sdk")),
    ).toBe(true);
  });

  test("excludes terminal launches and Claude native tmux while tmux mode is on", () => {
    const tmuxOn = { ...config, global: { ...config.global, experimentalTmux: true } };
    expect(usesNativeStartupAgentTab(tmuxOn, "project-1", settings("claude", "terminal"))).toBe(
      false,
    );
    expect(
      usesNativeStartupAgentTab(tmuxOn, "project-1", settings("claude", "native", "tmux")),
    ).toBe(false);
  });

  test("treats a stored Claude tmux backend as the Agent SDK while tmux mode is off", () => {
    expect(
      usesNativeStartupAgentTab(config, "project-1", settings("claude", "native", "tmux")),
    ).toBe(true);
  });
});

function launchOptions(overrides: Partial<ClaudeOptions>): ClaudeOptions {
  return {
    agentType: "claude",
    launchAgent: true,
    model: "sonnet",
    reasoningEffort: "high",
    initialPrompt: "",
    initialPromptAttachments: [],
    ...overrides,
  } as ClaudeOptions;
}

describe("resolveEnvironmentAgentLaunchSettings", () => {
  test("carries the dialog's Fast choice alongside the model and reasoning level", () => {
    // These three travel together: the backend applies each as a one-shot
    // override for this launch, so dropping speed here would leave the run on
    // the platform tier's setting while honouring the other two.
    expect(resolveEnvironmentAgentLaunchSettings(launchOptions({ fastMode: true }))).toMatchObject({
      pendingAgentLaunch: true,
      initialAgentModel: "sonnet",
      initialReasoningEffort: "high",
      initialFastMode: true,
    });
  });

  test("keeps an explicit Normal rather than collapsing it to unset", () => {
    expect(
      resolveEnvironmentAgentLaunchSettings(launchOptions({ fastMode: false })).initialFastMode,
    ).toBe(false);
  });

  test("leaves speed unset when the dialog offered no choice", () => {
    expect(
      resolveEnvironmentAgentLaunchSettings(launchOptions({})).initialFastMode,
    ).toBeUndefined();
  });

  test("drops the one-shot speed when nothing is being launched", () => {
    // Without a launch there is no run to pin, and a stale value would apply to
    // whatever the user opens next.
    expect(
      resolveEnvironmentAgentLaunchSettings(launchOptions({ launchAgent: false, fastMode: true }))
        .initialFastMode,
    ).toBeUndefined();
  });
});

describe("resolveEnvironmentCreateRequest", () => {
  const options = (overrides: Partial<ClaudeOptions>) =>
    launchOptions({ environmentName: "", portMappings: [], ...overrides });

  test("sends a chosen worktree folder for a local environment", () => {
    expect(
      resolveEnvironmentCreateRequest(
        options({ environmentType: "local", worktreeBaseDir: "/trees" }),
      ).worktreeBaseDir,
    ).toBe("/trees");
  });

  test("never sends a worktree folder for a container", () => {
    expect(
      resolveEnvironmentCreateRequest(
        options({ environmentType: "containerized", worktreeBaseDir: "/trees" }),
      ).worktreeBaseDir,
    ).toBeUndefined();
  });

  test("pins a local worktree to the base resolved in the dialog, never a container", () => {
    const launchBase = { branch: "main", commit: "a".repeat(40) };
    expect(
      resolveEnvironmentCreateRequest(options({ environmentType: "local", launchBase })).launchBase,
    ).toEqual(launchBase);
    // A container clones from the remote; its base is resolved inside it.
    expect(
      resolveEnvironmentCreateRequest(options({ environmentType: "containerized", launchBase }))
        .launchBase,
    ).toBeUndefined();
  });
});
