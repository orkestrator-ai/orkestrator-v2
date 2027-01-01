import { describe, expect, mock, test } from "bun:test";
import {
  createToolchainProgressController,
  preparePinnedToolchains,
  runPeriodicToolchainFullCheck,
  trackToolchainSetInUse,
  withoutOmittedSupportTools,
} from "../electron/toolchain-startup";
import type {
  EnsurePinnedToolchainsOptions,
  PinnedToolchainResult,
  ToolchainProgress,
} from "@orkestrator/toolchain/manager";
import { pinnedArtifactsForPlatforms } from "@orkestrator/toolchain/manifest";

function progress(phase: ToolchainProgress["phase"]): ToolchainProgress {
  return { phase, completedTools: 0, totalTools: 3, overallFraction: 0, message: phase };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakeWindow() {
  let destroyed = false;
  let closedListener: (() => void) | undefined;
  return {
    close: mock(() => {
      destroyed = true;
      closedListener?.();
    }),
    isDestroyed: mock(() => destroyed),
    once: mock((_event: string, listener: () => void) => {
      closedListener = listener;
      return undefined as never;
    }),
    closeFromWindowManager() {
      destroyed = true;
      closedListener?.();
    },
  };
}

function progressControllerOptions(
  overrides: Partial<Parameters<typeof createToolchainProgressController>[0]> = {},
) {
  return {
    createWindow: mock(async () => fakeWindow()),
    reportProgress: mock(() => undefined),
    onUnexpectedClose: mock(() => undefined),
    logError: mock(() => undefined),
    ...overrides,
  };
}

describe("toolchain startup orchestration", () => {
  test("does not open a progress window for a verified cache", async () => {
    const createWindow = mock(async () => fakeWindow());
    const controller = createToolchainProgressController(
      progressControllerOptions({ createWindow }),
    );

    controller.report(progress("checking"));
    controller.report(progress("ready"));
    await controller.close();
    expect(createWindow).not.toHaveBeenCalled();
  });

  test("shares a pending window, forwards progress, and closes it even when creation resolves late", async () => {
    const pendingWindow = deferred<ReturnType<typeof fakeWindow>>();
    const reportProgress = mock(() => undefined);
    const controller = createToolchainProgressController(
      progressControllerOptions({
        createWindow: mock(() => pendingWindow.promise),
        reportProgress,
      }),
    );

    controller.report(progress("downloading"));
    controller.report(progress("verifying"));
    const closing = controller.close();
    const window = fakeWindow();
    pendingWindow.resolve(window);
    await closing;

    expect(window.close).toHaveBeenCalledTimes(1);
    expect(reportProgress).not.toHaveBeenCalled();
  });

  test("retries progress window creation after a load failure", async () => {
    const error = new Error("preload failed");
    const window = fakeWindow();
    const createWindow = mock().mockRejectedValueOnce(error).mockResolvedValueOnce(window);
    const logError = mock(() => undefined);
    const reportProgress = mock(() => undefined);
    const controller = createToolchainProgressController(
      progressControllerOptions({
        createWindow,
        reportProgress,
        logError,
      }),
    );

    controller.report(progress("downloading"));
    await Bun.sleep(0);
    controller.report(progress("downloading"));
    await Bun.sleep(0);

    expect(logError).toHaveBeenCalledWith(error);
    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(reportProgress).toHaveBeenCalledTimes(1);
    await controller.close();
  });

  test("quits after the user closes progress and never recreates the window", async () => {
    const window = fakeWindow();
    const createWindow = mock(async () => window);
    const onUnexpectedClose = mock(() => undefined);
    const reportProgress = mock(() => undefined);
    const controller = createToolchainProgressController(
      progressControllerOptions({ createWindow, onUnexpectedClose, reportProgress }),
    );

    controller.report(progress("downloading"));
    await Bun.sleep(0);
    window.closeFromWindowManager();
    controller.report(progress("verifying"));
    await Bun.sleep(0);

    expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(reportProgress).toHaveBeenCalledTimes(1);
    await controller.close();
    expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
  });

  test("retries tool preparation and returns the verified bin directory", async () => {
    const ensure = mock().mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce({
      rootDir: "/data/toolchains",
      binDir: "/data/toolchains/bin",
      executables: {},
    });
    const showMessageBox = mock(async (_options: { detail: string }) => ({ response: 0 }));
    const quit = mock(() => undefined);
    const logError = mock(() => undefined);

    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox,
        quit,
        logError,
      }),
    ).resolves.toBe("/data/toolchains/bin");

    // One pass per attempt: agents and support tools together.
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(showMessageBox.mock.calls[0]?.[0].detail).toContain("network down");
    expect(quit).not.toHaveBeenCalled();
  });

  test("leaves out only support tools, and only for an agent-test profile", () => {
    const artifacts = pinnedArtifactsForPlatforms(["claude"], "darwin", "arm64");
    const names = (flavor: "agent-test" | "development" | "production", omitted?: string) =>
      withoutOmittedSupportTools(
        artifacts,
        flavor,
        omitted === undefined ? {} : { ORKESTRATOR_AGENT_TEST_OMITTED_TOOLS: omitted },
      ).map((artifact) => artifact.name);
    expect(names("agent-test")).toEqual(["claude", "gh"]);
    expect(names("agent-test", "gh")).toEqual(["claude"]);
    // An agent tool has no way to start without its binary.
    expect(names("agent-test", "claude")).toEqual(["claude", "gh"]);
    expect(names("development", "gh")).toEqual(["claude", "gh"]);
    expect(names("production", "gh")).toEqual(["claude", "gh"]);
  });

  test("starts successfully when selected platforms require no managed artifacts", async () => {
    const ensure = mock(
      async (_options: EnsurePinnedToolchainsOptions): Promise<PinnedToolchainResult> => ({
        rootDir: "/data/toolchains",
        binDir: "/data/toolchains/bin/empty",
        // No artifacts were requested, so no executable is installed.
        executables: {} as PinnedToolchainResult["executables"],
      }),
    );

    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox: mock(async () => ({ response: 1 })),
        quit: mock(() => undefined),
        logError: mock(() => undefined),
        artifacts: [],
      }),
    ).resolves.toBe("/data/toolchains/bin/empty");

    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure.mock.calls[0]?.[0].artifacts).toEqual([]);
  });

  test.each([
    { platform: "claude", interactive: true },
    { platform: "claude", interactive: false },
    { platform: "cursor", interactive: true },
    { platform: "cursor", interactive: false },
  ])(
    "continues startup when optional gh preparation fails (%j)",
    async ({ platform, interactive }) => {
      const artifacts = pinnedArtifactsForPlatforms([platform], "darwin", "arm64");
      const error = new Error("gh checksum verification failed");
      // The manager leaves a failed optional artifact out of the activation
      // and reports it; it does not fail the call.
      const ensure = mock(async (options: EnsurePinnedToolchainsOptions) => {
        if (options.optionalArtifacts?.includes("gh")) options.onOptionalFailure?.("gh", error);
        else if (options.artifacts?.some((artifact) => artifact.name === "gh")) throw error;
        return {
          rootDir: "/data/toolchains",
          binDir: "/data/toolchains/bin/agents",
          executables: {} as PinnedToolchainResult["executables"],
          omitted: ["gh"],
        } satisfies PinnedToolchainResult;
      });
      const showMessageBox = mock(async () => ({ response: 1 }));
      const quit = mock(() => undefined);
      const logError = mock(() => undefined);
      await expect(
        preparePinnedToolchains({
          dataDir: "/data",
          ensure,
          artifacts,
          interactive,
          fetchImpl: mock(async () => new Response()),
          onProgress: mock(() => undefined),
          showMessageBox,
          quit,
          logError,
        }),
      ).resolves.toBe("/data/toolchains/bin/agents");
      expect(
        ensure.mock.calls.map(([options]) => options.artifacts?.map((artifact) => artifact.name)),
      ).toEqual(platform === "claude" ? [["claude", "gh"]] : [["gh"]]);
      expect(ensure.mock.calls[0]?.[0].optionalArtifacts).toEqual(["gh"]);
      expect(logError).toHaveBeenCalledWith(error);
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
    },
  );

  test("returns the combined activation directory when support tools succeed", async () => {
    const artifacts = pinnedArtifactsForPlatforms(["claude"], "darwin", "arm64");
    const ensure = mock(
      async (options: EnsurePinnedToolchainsOptions) =>
        ({
          rootDir: "/data/toolchains",
          binDir: options.artifacts?.some((artifact) => artifact.name === "gh")
            ? "/data/toolchains/bin/combined"
            : "/data/toolchains/bin/agents",
          executables: {},
        }) as PinnedToolchainResult,
    );
    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        artifacts,
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox: mock(async () => ({ response: 1 })),
        quit: mock(() => undefined),
        logError: mock(() => undefined),
      }),
    ).resolves.toBe("/data/toolchains/bin/combined");
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  test("defers the periodic full check out of launch and runs it later with full verification", async () => {
    const artifacts = pinnedArtifactsForPlatforms(["claude"], "darwin", "arm64");
    const ensure = mock(
      async (_options: EnsurePinnedToolchainsOptions): Promise<PinnedToolchainResult> => ({
        rootDir: "/data/toolchains",
        binDir: "/data/toolchains/bin/combined",
        executables: {} as PinnedToolchainResult["executables"],
        periodicFullCheckDeferred: true,
      }),
    );
    const onPeriodicFullCheckDeferred = mock(() => undefined);
    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        artifacts,
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox: mock(async () => ({ response: 1 })),
        quit: mock(() => undefined),
        logError: mock(() => undefined),
        onPeriodicFullCheckDeferred,
      }),
    ).resolves.toBe("/data/toolchains/bin/combined");
    expect(ensure.mock.calls[0]?.[0].deferPeriodicFullCheck).toBe(true);
    expect(ensure.mock.calls[0]?.[0].fullVerification).toBeUndefined();
    expect(onPeriodicFullCheckDeferred).toHaveBeenCalledTimes(1);

    await expect(
      runPeriodicToolchainFullCheck({
        dataDir: "/data",
        artifacts,
        ensure,
        binDir: "/data/toolchains/bin/combined",
        logError: mock(() => undefined),
      }),
    ).resolves.toBe(true);
    const later = ensure.mock.calls[1]?.[0];
    expect(later?.fullVerification).toBe(true);
    expect(later?.deferPeriodicFullCheck).toBeUndefined();
    expect(later?.artifacts?.map((artifact) => artifact.name)).toEqual(["claude", "gh"]);
    expect(later?.auditActivatedBinDir).toBe("/data/toolchains/bin/combined");
  });

  describe("the set the backend really uses", () => {
    const launched = Date.parse("2026-12-01T10:00:00.000Z");
    const startup = "a".repeat(64);
    const added = "b".repeat(64);
    const initial = {
      binDir: `/data/toolchains/bin/${startup}`,
      artifacts: pinnedArtifactsForPlatforms(["claude"]),
    };
    const snapshot = (repair: Record<string, unknown>) => ({
      revision: 1,
      version: "2.21.1",
      updater: { available: true },
      checkRequest: null,
      job: null,
      tasks: {
        "toolchain-repair": {
          id: "task",
          kind: "toolchain-repair",
          state: "succeeded",
          startedAt: "2026-12-01T10:05:00.000Z",
          result: {
            restartRequired: false,
            activeSet: added,
            versions: { claude: "1.0.0", grok: "1.0.0", gh: "1.0.0" },
          },
          ...repair,
        },
      },
    });

    test("follows an install the running backend switched to", async () => {
      const set = trackToolchainSetInUse(initial, { since: launched });
      set.handleEvent("host-maintenance-updated", snapshot({}));
      expect(set.current().binDir).toBe(`/data/toolchains/bin/${added}`);
      expect(
        set
          .current()
          .artifacts.map((artifact) => artifact.name)
          .sort(),
      ).toEqual(["claude", "gh", "grok"]);

      const ensure = mock(async (_options: EnsurePinnedToolchainsOptions) => ({
        rootDir: "/data/toolchains",
        binDir: set.current().binDir,
        executables: {} as PinnedToolchainResult["executables"],
      }));
      await runPeriodicToolchainFullCheck({
        dataDir: "/data",
        ...set.current(),
        ensure,
        logError: mock(() => undefined),
      });
      expect(ensure.mock.calls[0]?.[0].auditActivatedBinDir).toBe(`/data/toolchains/bin/${added}`);
    });

    test("keeps leaving out the support tool an agent-test profile omitted", async () => {
      const select = (artifacts: typeof initial.artifacts) =>
        withoutOmittedSupportTools(artifacts, "agent-test", {
          ORKESTRATOR_AGENT_TEST_OMITTED_TOOLS: "gh",
        });
      const set = trackToolchainSetInUse(
        { ...initial, artifacts: select(initial.artifacts) },
        { since: launched, select },
      );
      set.handleEvent("host-maintenance-updated", snapshot({}));
      const ensure = mock(async (_options: EnsurePinnedToolchainsOptions) => ({
        rootDir: "/data/toolchains",
        binDir: set.current().binDir,
        executables: {} as PinnedToolchainResult["executables"],
      }));
      await runPeriodicToolchainFullCheck({
        dataDir: "/data",
        ...set.current(),
        ensure,
        logError: mock(() => undefined),
      });
      const checked = ensure.mock.calls[0]?.[0];
      expect(checked?.auditActivatedBinDir).toBe(`/data/toolchains/bin/${added}`);
      expect(checked?.artifacts?.map((artifact) => artifact.name).sort()).toEqual([
        "claude",
        "grok",
      ]);
    });

    test.each([
      ["one from an earlier run", { startedAt: "2026-12-01T09:59:59.000Z" }],
      ["one still running", { state: "running", result: null }],
      ["one that failed", { state: "failed", result: null }],
      [
        "one the backend could not switch to",
        { result: { restartRequired: true, versions: { grok: "1.0.0" } } },
      ],
      [
        "a name that is not a set",
        { result: { activeSet: "../../elsewhere", versions: { grok: "1.0.0" } } },
      ],
    ])("keeps the start-up set after %s", (_case, repair) => {
      const set = trackToolchainSetInUse(initial, { since: launched });
      set.handleEvent("host-maintenance-updated", snapshot(repair));
      set.handleEvent("another-event", snapshot({}));
      expect(set.current()).toBe(initial);
    });
  });

  test("a failed later full check is logged, not thrown", async () => {
    const error = new Error("claude failed verification");
    const logError = mock(() => undefined);
    await expect(
      runPeriodicToolchainFullCheck({
        dataDir: "/data",
        artifacts: [],
        ensure: mock(async () => {
          throw error;
        }),
        binDir: "/data/toolchains/bin/combined",
        logError,
      }),
    ).resolves.toBe(false);
    expect(logError).toHaveBeenCalledWith(error);
  });

  test("an audit with a fenced tool does not report success", async () => {
    const ensure = mock(async () => ({
      rootDir: "/data/toolchains",
      binDir: "/data/toolchains/bin/combined",
      executables: {} as PinnedToolchainResult["executables"],
      omitted: ["gh"] as const,
    }));
    await expect(
      runPeriodicToolchainFullCheck({
        dataDir: "/data",
        binDir: "/data/toolchains/bin/combined",
        ensure,
        artifacts: [],
        logError: mock(() => {}),
      }),
    ).resolves.toBe(false);
  });

  test("quits after a rejected retry prompt and handles non-Error failures", async () => {
    const quit = mock(() => undefined);
    const showMessageBox = mock(async (_options: { detail: string }) => ({ response: 1 }));

    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure: mock(async () => {
          throw "offline";
        }),
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox,
        quit,
        logError: mock(() => undefined),
      }),
    ).resolves.toBeNull();

    expect(showMessageBox.mock.calls[0]?.[0].detail).toContain("offline");
    expect(quit).toHaveBeenCalledTimes(1);
  });

  test("fails an unattended profile instead of waiting on a retry prompt", async () => {
    const error = new Error("network down");
    const showMessageBox = mock(async (_options: { detail: string }) => ({ response: 0 }));
    const quit = mock(() => undefined);
    const logError = mock(() => undefined);
    const ensure = mock(async () => {
      throw error;
    });

    // Nobody answers a modal in an agent-driven `dev:test` run, so prompting
    // would hang the launcher: never ready, never exited, with the cause trapped
    // in a dialog instead of the log directory dev:status points at.
    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox,
        quit,
        logError,
        interactive: false,
      }),
    ).resolves.toBeNull();

    expect(showMessageBox).not.toHaveBeenCalled();
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(error);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  test("after a remote update it retries on its own before asking anyone", async () => {
    const ensure = mock()
      .mockRejectedValueOnce(new Error("network down"))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({
        rootDir: "/data/toolchains",
        binDir: "/data/toolchains/bin",
        executables: {},
      });
    const showMessageBox = mock(async (_options: { detail: string }) => ({ response: 1 }));
    const sleep = mock(async (_ms: number) => undefined);

    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox,
        quit: mock(() => undefined),
        logError: mock(() => undefined),
        unattendedRetries: { attempts: 3, delayMs: 30_000 },
        sleep,
      }),
    ).resolves.toBe("/data/toolchains/bin");
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([30_000, 30_000]);
  });

  test("falls back to the prompt once the automatic retries are spent", async () => {
    const ensure = mock(async () => {
      throw new Error("network down");
    });
    const showMessageBox = mock(async (_options: { detail: string }) => ({ response: 1 }));
    const quit = mock(() => undefined);

    await expect(
      preparePinnedToolchains({
        dataDir: "/data",
        ensure,
        fetchImpl: mock(async () => new Response()),
        onProgress: mock(() => undefined),
        showMessageBox,
        quit,
        logError: mock(() => undefined),
        unattendedRetries: { attempts: 2, delayMs: 1 },
        sleep: async () => undefined,
      }),
    ).resolves.toBeNull();
    expect(ensure).toHaveBeenCalledTimes(3);
    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
