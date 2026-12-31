import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as shell from "../shell.js";
import { createPreviewHarness, type PreviewHarness } from "./test-support.js";

let harness: PreviewHarness | undefined;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

describe("PreviewRuntime.init", () => {
  test("a failed init is retried by the next call instead of poisoning the runtime", async () => {
    harness = await createPreviewHarness();
    const load = spyOn(harness.storage.previewServices, "loadPreviewSettings");
    try {
      load.mockImplementationOnce(async () => {
        throw new Error("settings unavailable");
      });
      const first = harness.runtime.init();
      // Concurrent callers share the one failing attempt.
      expect(harness.runtime.init()).toBe(first);
      await expect(first).rejects.toThrow("settings unavailable");
      expect(load).toHaveBeenCalledTimes(1);

      await harness.runtime.init();
      expect(load).toHaveBeenCalledTimes(2);
      // A successful init is kept.
      await harness.runtime.init();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      load.mockRestore();
    }
  });

  test("concurrent callers share one successful attempt", async () => {
    harness = await createPreviewHarness();
    const load = spyOn(harness.storage.previewServices, "loadPreviewSettings");
    try {
      const calls = [harness.runtime.init(), harness.runtime.init(), harness.runtime.init()];
      expect(new Set(calls).size).toBe(1);
      await Promise.all(calls);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
  });
});

describe("PreviewRuntime's listener check", () => {
  test.each([
    ["the given limit", 12_345, 12_345],
    ["2 s when none is given", undefined, 2_000],
  ])("gives each command %s", async (_name, listenerCheckTimeoutMs, timeoutMs) => {
    harness = await createPreviewHarness();
    // Before the runtime exists: the check keeps the runner it was built with.
    const run = spyOn(shell, "runCommand").mockImplementation(async (command) => ({
      stdout: command === "lsof" ? "p4242\nf3\ntIPv4\nn127.0.0.1:3000\n" : "",
      stderr: "",
    }));
    try {
      await harness.addLocalEnvironment("a", { entryPort: 3000 });
      const runtime = harness.newRuntime({
        managedProcessRoots: () => [],
        listenerCheckTimeoutMs,
        registry: { probeBackoffMs: [] },
      });
      await runtime.init();
      await runtime.registry.settle();
      const limits = (name: string) =>
        run.mock.calls.filter(([command]) => command === name).map(([, , options]) => options);
      for (const name of ["lsof", "ps"]) {
        expect(limits(name).length).toBeGreaterThan(0);
        for (const options of limits(name)) expect(options).toEqual({ timeoutMs });
      }
    } finally {
      run.mockRestore();
    }
  });
});
