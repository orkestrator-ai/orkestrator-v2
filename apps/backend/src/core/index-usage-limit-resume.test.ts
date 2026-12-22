import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentAccountAutoSwitcherDeps } from "./agent-accounts/auto-switch.js";
import type { CommandContext } from "./commands/context.js";
import { OrkestratorBackend } from "./index.js";
import type { NativeAgentService } from "./native-agent/service.js";

test("the backend's account-switch notice has that provider's pending resumes looked at", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-resume-wiring-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
  });
  const { context, nativeAgents } = backend as unknown as {
    context: CommandContext;
    nativeAgents: NativeAgentService;
  };
  const moved = spyOn(nativeAgents.usageLimitResumes, "accountMoved");
  try {
    await context.storage.init();
    const { deps } = context.accountAutoSwitch as unknown as {
      deps: AgentAccountAutoSwitcherDeps;
    };
    expect(moved).not.toHaveBeenCalled();
    await deps.notify({
      platform: "codex",
      from: "Host login",
      to: "Other",
      reason: "limit",
      at: new Date().toISOString(),
    });
    expect(moved.mock.calls).toEqual([["codex"]]);
  } finally {
    moved.mockRestore();
    await backend.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
