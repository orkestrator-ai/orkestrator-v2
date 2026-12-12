import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrkestratorBackend } from "./index.js";

test("a coordinator turn edge invalidates the self summary; a worker edge does not", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-coordinator-summary-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
  });
  const internal = backend as unknown as {
    nativeAgents: { options: { onActivityTransition: (event: Record<string, unknown>) => void } };
    wakeWorkflows: (environmentId: string, reason: string) => void;
  };
  const invalidate = spyOn(backend.nodePortal.readModel, "invalidateSelf");
  const wake = spyOn(internal, "wakeWorkflows").mockImplementation(() => undefined);
  try {
    const transition = internal.nativeAgents.options.onActivityTransition;
    transition({
      environmentId: "coordinator:coord-1:chat",
      owner: "coordinator",
      previousState: "idle",
      state: "working",
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();

    transition({
      environmentId: "env-1",
      logicalSessionKey: "env-env-1:tab-1",
      owner: "environment",
      previousState: "idle",
      state: "working",
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls).toEqual([["env-1", "provider-transition"]]);
  } finally {
    invalidate.mockRestore();
    wake.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
});
