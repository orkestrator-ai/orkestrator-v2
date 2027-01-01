import path from "node:path";
import type { BrowserWindow } from "electron";
import {
  HOST_MAINTENANCE_EVENT,
  isHostMaintenanceSnapshot,
} from "@orkestrator/protocol/host-maintenance";
import { PRODUCT_NAME } from "./app-constants.js";
import { AGENT_TEST_OMITTED_TOOLS_ENV, type RuntimeFlavor } from "./runtime-profile.js";
import type {
  EnsurePinnedToolchainsOptions,
  PinnedToolchainResult,
  ToolchainProgress,
} from "@orkestrator/toolchain/manager";
import {
  isSupportToolName,
  pinnedToolchainArtifacts,
  type ToolchainArtifact,
} from "@orkestrator/toolchain/manifest";

type ProgressWindow = Pick<BrowserWindow, "close" | "isDestroyed" | "once">;

export function createToolchainProgressController(options: {
  createWindow(): Promise<ProgressWindow>;
  reportProgress(window: ProgressWindow, progress: ToolchainProgress): void;
  onUnexpectedClose(): void;
  logError(error: unknown): void;
}) {
  let progressWindow: ProgressWindow | null = null;
  let progressWindowPromise: Promise<ProgressWindow | null> | null = null;
  let closed = false;

  const closeWindow = (window: ProgressWindow | null) => {
    if (window && !window.isDestroyed()) window.close();
  };

  const ensureWindow = (): Promise<ProgressWindow | null> => {
    if (progressWindowPromise) return progressWindowPromise;
    const creation = options.createWindow();
    const tracked = creation
      .then((window) => {
        if (closed) {
          closeWindow(window);
          return null;
        }
        progressWindow = window;
        window.once("closed", () => {
          if (progressWindow === window) progressWindow = null;
          if (progressWindowPromise === tracked) progressWindowPromise = null;
          if (!closed) {
            // The controller closes its own window only after setting `closed`.
            // Any other close is the user's request to abort first-run setup.
            // Make the controller terminal before notifying the application so
            // a late progress event cannot recreate an invisible/rejected UI.
            closed = true;
            options.onUnexpectedClose();
          }
        });
        return window;
      })
      .catch((error: unknown) => {
        options.logError(error);
        if (progressWindowPromise === tracked) progressWindowPromise = null;
        return null;
      });
    progressWindowPromise = tracked;
    return tracked;
  };

  return {
    report(progress: ToolchainProgress): void {
      if (closed || progress.phase === "checking") return;
      if (progress.phase === "ready" && !progressWindowPromise) return;
      void ensureWindow().then((window) => {
        if (window && !closed && !window.isDestroyed()) options.reportProgress(window, progress);
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const pendingWindow = progressWindowPromise;
      closeWindow(progressWindow);
      const resolvedWindow = await pendingWindow?.catch(() => null);
      closeWindow(resolvedWindow ?? null);
      progressWindow = null;
      progressWindowPromise = null;
    },
  };
}

function supportToolNames(artifacts: readonly ToolchainArtifact[]): ToolchainArtifact["name"][] {
  return artifacts
    .filter((artifact) => isSupportToolName(artifact.name))
    .map((artifact) => artifact.name);
}

/**
 * The artifacts startup prepares, less the support tools an agent-test
 * profile's launcher already failed to download. Only an agent-test profile
 * honours the variable, and an agent tool can never be left out this way.
 */
export function withoutOmittedSupportTools(
  artifacts: readonly ToolchainArtifact[],
  flavor: RuntimeFlavor,
  env: NodeJS.ProcessEnv = process.env,
): readonly ToolchainArtifact[] {
  if (flavor !== "agent-test") return artifacts;
  const omitted = new Set((env[AGENT_TEST_OMITTED_TOOLS_ENV] ?? "").split(","));
  return artifacts.filter(
    (artifact) => !(isSupportToolName(artifact.name) && omitted.has(artifact.name)),
  );
}

/** One activated set of tools: its directory and the pins it holds. */
export interface ToolchainSetInUse {
  binDir: string;
  artifacts: readonly ToolchainArtifact[];
}

/**
 * Which set the Local backend uses. It starts on the one this launch prepared,
 * and its own install or repair can move it to another while it runs
 * (`host-maintenance-tasks.ts`). Feed it every backend event; the later full
 * check then covers the set that is really in use.
 *
 * The backend keeps its last repair across restarts, so one that started before
 * `since` belongs to an earlier run and says nothing about this backend.
 * `select` narrows what the later check covers, as start-up narrowed its own
 * artifacts ({@link withoutOmittedSupportTools}).
 */
export function trackToolchainSetInUse(
  initial: ToolchainSetInUse,
  {
    since = Date.now(),
    select = (artifacts) => artifacts,
  }: {
    since?: number;
    select?: (artifacts: readonly ToolchainArtifact[]) => readonly ToolchainArtifact[];
  } = {},
): {
  current(): ToolchainSetInUse;
  handleEvent(event: string, payload: unknown): void;
} {
  let current = initial;
  return {
    current: () => current,
    handleEvent(event, payload) {
      if (event !== HOST_MAINTENANCE_EVENT || !isHostMaintenanceSnapshot(payload)) return;
      const repair = payload.tasks?.["toolchain-repair"];
      if (repair?.state !== "succeeded" || !(Date.parse(repair.startedAt) >= since)) return;
      const { activeSet, versions } = repair.result ?? {};
      // A digest, never a path: the directory is always beside the first one.
      if (typeof activeSet !== "string" || !/^[0-9a-f]{64}$/.test(activeSet)) return;
      if (activeSet === path.basename(current.binDir)) return;
      if (typeof versions !== "object" || versions === null) return;
      const names = new Set(Object.keys(versions));
      current = {
        binDir: path.join(path.dirname(initial.binDir), activeSet),
        artifacts: select(
          pinnedToolchainArtifacts().filter((artifact) => names.has(artifact.name)),
        ),
      };
    },
  };
}

/** Verify the live activation and leave failed versions for startup repair. */
export async function runPeriodicToolchainFullCheck(options: {
  dataDir: string;
  binDir: string;
  ensure(options: EnsurePinnedToolchainsOptions): Promise<PinnedToolchainResult>;
  artifacts?: readonly ToolchainArtifact[];
  signal?: AbortSignal;
  logError(error: unknown): void;
}): Promise<boolean> {
  try {
    const result = await options.ensure({
      dataDir: options.dataDir,
      artifacts: options.artifacts ?? pinnedToolchainArtifacts(),
      auditActivatedBinDir: options.binDir,
      fullVerification: true,
      onOptionalFailure: (_name, error) => options.logError(error),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return !result.omitted?.length;
  } catch (error) {
    if (!options.signal?.aborted) options.logError(error);
    return false;
  }
}

/** Own the deferred audit from startup window creation through quit. */
export function schedulePeriodicToolchainFullCheck(options: {
  onQuit(callback: () => void): () => void;
  check(signal: AbortSignal): Promise<boolean>;
  report(outcome: "ready" | "failed" | "aborted", durationMs: number): void;
}) {
  const abort = new AbortController();
  let started = false;
  const dispose = () => {
    abort.abort();
    unsubscribe();
  };
  const unsubscribe = options.onQuit(dispose);
  return {
    dispose,
    async windowReady(): Promise<void> {
      if (started || abort.signal.aborted) return;
      started = true;
      const startedAt = performance.now();
      let ok = false;
      try {
        ok = await options.check(abort.signal).catch(() => false);
      } finally {
        unsubscribe();
        options.report(
          abort.signal.aborted ? "aborted" : ok ? "ready" : "failed",
          Math.round(performance.now() - startedAt),
        );
      }
    },
  };
}

export async function preparePinnedToolchains(options: {
  dataDir: string;
  ensure(options: EnsurePinnedToolchainsOptions): Promise<PinnedToolchainResult>;
  fetchImpl: NonNullable<EnsurePinnedToolchainsOptions["fetchImpl"]>;
  onProgress(progress: ToolchainProgress): void;
  showMessageBox(options: {
    type: "error";
    title: string;
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
  }): Promise<{ response: number }>;
  quit(): void;
  logError(error: unknown): void;
  artifacts?: readonly ToolchainArtifact[];
  /**
   * Whether a human is present to answer a retry prompt.
   *
   * An unattended profile (`dev:test`) must fail rather than wait: a modal there
   * is never answered, so the launcher would neither become ready nor exit, and
   * the reason would live in a dialog instead of the log file its status
   * manifest points at.
   */
  interactive?: boolean;
  /**
   * Retries before the first dialog. Set after a remote-requested update,
   * when the relaunched app may have nobody in front of it: a transient
   * network failure should not leave the remote client waiting on a modal.
   */
  unattendedRetries?: { attempts: number; delayMs: number };
  /** Test seam for the retry delay. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called when the periodic full check was due and was left out of this
   * launch check; the caller runs {@link runPeriodicToolchainFullCheck} once
   * its first window is up (plan item 3001, D-9).
   */
  onPeriodicFullCheckDeferred?: () => void;
}): Promise<string | null> {
  let automaticRetries = options.unattendedRetries?.attempts ?? 0;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const artifacts = options.artifacts ?? pinnedToolchainArtifacts();
  while (true) {
    try {
      // One pass over agents and support tools, so they share one bin
      // directory. A support tool (gh) is optional: when it fails it is left
      // out and logged, and the app uses PATH or the in-app setup offers
      // recovery, as when it had a pass of its own.
      const result = await options.ensure({
        dataDir: options.dataDir,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
        artifacts,
        optionalArtifacts: supportToolNames(artifacts),
        onOptionalFailure: (_name, error) => options.logError(error),
        deferPeriodicFullCheck: true,
      });
      if (result.periodicFullCheckDeferred) options.onPeriodicFullCheckDeferred?.();
      return result.binDir;
    } catch (error) {
      options.logError(error);
      if (automaticRetries > 0) {
        automaticRetries -= 1;
        await sleep(options.unattendedRetries!.delayMs);
        continue;
      }
      if (options.interactive === false) {
        options.quit();
        return null;
      }
      const message = error instanceof Error ? error.message : String(error);
      const { response } = await options.showMessageBox({
        type: "error",
        title: `${PRODUCT_NAME} tool setup failed`,
        message: "Orkestrator could not prepare its pinned command-line tools.",
        detail: `${message}\n\nCheck your network connection and ensure the Orkestrator data directory permits executable files, then try again.`,
        buttons: ["Retry", "Quit"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) continue;
      options.quit();
      return null;
    }
  }
}
