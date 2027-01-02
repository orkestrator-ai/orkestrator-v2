import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  InstallToolchainOptions,
  InstallToolchainResult,
} from "@orkestrator/toolchain/install";
import {
  ensurePinnedToolchains,
  leaseActivatedToolchainSet,
  type EnsurePinnedToolchainsOptions,
  type PinnedToolchainResult,
} from "@orkestrator/toolchain/manager";
import {
  PINNED_TOOLCHAIN_VERSIONS,
  PINNED_TOOL_VERSIONS,
  pinnedToolchainArtifacts,
  type ToolchainArtifact,
} from "@orkestrator/toolchain/manifest";
import {
  envWithManagedBinaries,
  resolveAgentBinary,
  resolveBunBinary,
} from "./commands/agent-support.js";
import type { CommandContext } from "./commands/context.js";
import { gitHubCli, GitHubCliSelection } from "./git/index.js";
import { HostMaintenanceError, HostMaintenanceService } from "./host-maintenance.js";
import {
  applyGhChannel,
  createProgressDescriber,
  ensureEnvironmentImage,
  fetchReleasePins,
  installedLatestGh,
  startGhUpdate,
  startImageUpdate,
  startToolchainRepair,
} from "./host-maintenance-tasks.js";
import {
  ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES,
  environmentLifecycleErrorMessage,
} from "./commands/error-text.js";
import { CommandFailedError, runCommand } from "./shell.js";

let dataDir: string;
let service: HostMaintenanceService;
let selection: GitHubCliSelection;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-host-tasks-"));
  service = new HostMaintenanceService({
    dataDir,
    updater: "none",
    version: "2.21.1",
    emit: () => undefined,
  });
  service.init();
  selection = new GitHubCliSelection();
  selection.pin("/managed/gh");
});

afterEach(async () => {
  service.close();
  await rm(dataDir, { recursive: true, force: true });
});

function context(): CommandContext {
  return {
    hostMaintenance: service,
    storage: {
      getDataDir: () => dataDir,
      loadConfig: async () => ({ global: { enabledAgentPlatforms: ["claude", "grok"] } }),
    },
    runtime: { gitHubCli: selection },
    resourceRoot: dataDir,
    appRoot: dataDir,
  } as unknown as CommandContext;
}

async function until(predicate: () => boolean): Promise<void> {
  // The wait is for the service to settle the task; the deadline is only a
  // hang watchdog (inside the default test budget), not a speed bound.
  const deadline = Date.now() + 50_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** A gh release archive for this platform holding a script that prints its version. */
async function ghRelease(version: string): Promise<{ name: string; bytes: Uint8Array }> {
  const target = `${process.platform === "darwin" ? "macOS" : "linux"}_${process.arch === "x64" ? "amd64" : "arm64"}`;
  const folder = `gh_${version}_${target}`;
  const work = path.join(dataDir, "fixture");
  await mkdir(path.join(work, folder, "bin"), { recursive: true });
  const executable = path.join(work, folder, "bin", "gh");
  await writeFile(executable, `#!/bin/sh\necho "gh version ${version} (2026-10-01)"\n`);
  await chmod(executable, 0o755);
  const zip = process.platform === "darwin";
  const name = `${folder}.${zip ? "zip" : "tar.gz"}`;
  if (zip) await runCommand("zip", ["-qr", name, folder], { cwd: work, timeoutMs: 30_000 });
  else await runCommand("tar", ["-czf", name, folder], { cwd: work, timeoutMs: 30_000 });
  return { name, bytes: new Uint8Array(await readFile(path.join(work, name))) };
}

function github(version: string, archive: { name: string; bytes: Uint8Array }, corrupt = false) {
  const digest = createHash("sha256").update(archive.bytes).digest("hex");
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/releases/latest")) return Response.json({ tag_name: `v${version}` });
    if (url.endsWith("_checksums.txt")) {
      return new Response(`${corrupt ? "0".repeat(64) : digest}  ${archive.name}\n`);
    }
    if (url.endsWith(archive.name)) return new Response(new Blob([archive.bytes as BlobPart]));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("gh channel", () => {
  test("installs the newest gh after checking GitHub's checksum and uses it", async () => {
    const archive = await ghRelease("2.200.0");
    const task = startGhUpdate(context(), "latest", { fetchImpl: github("2.200.0", archive) });
    await until(() => service.task(task.id)?.state !== "running");
    expect(service.task(task.id)).toMatchObject({
      state: "succeeded",
      result: { channel: "latest", version: "2.200.0" },
    });
    expect(service.ghChannel()).toBe("latest");
    expect(gitHubCli(selection)).toBe((await installedLatestGh(dataDir)) ?? "");
    expect(gitHubCli(selection)).toContain(path.join("gh-latest", "2.200.0", "gh"));
    expect(await installedLatestGh(dataDir)).not.toBeNull();
  });

  test("refuses an archive that does not match its checksum", async () => {
    const archive = await ghRelease("2.200.0");
    const task = startGhUpdate(context(), "latest", {
      fetchImpl: github("2.200.0", archive, true),
    });
    await until(() => service.task(task.id)?.state !== "running");
    expect(service.task(task.id)).toMatchObject({ state: "failed" });
    expect(service.task(task.id)?.error).toContain("checksum");
    expect(service.ghChannel()).toBe("pinned");
  });

  test("going back to the pin selects the managed gh again", async () => {
    service.setGhChannel("latest");
    selection.select("/elsewhere/gh");
    const task = startGhUpdate(context(), "pinned");
    await until(() => service.task(task.id)?.state !== "running");
    expect(service.ghChannel()).toBe("pinned");
    expect(gitHubCli(selection)).toBe("/managed/gh");
  });

  test("at startup, latest without an installed copy falls back to the pin", async () => {
    await applyGhChannel(context(), "latest");
    expect(gitHubCli(selection)).toBe("/managed/gh");
  });
});

describe("fetchReleasePins", () => {
  test("reads the release's toolchain-pins.json", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(
        "https://github.com/orkestrator-ai/orkestrator-v2/releases/download/v2.22.0/toolchain-pins.json",
      );
      return Response.json({ version: "2.22.0", tools: { claude: "2.1.310", gh: "2.105.0" } });
    }) as typeof fetch;
    expect(await fetchReleasePins("2.22.0", fetchImpl)).toEqual({
      version: "2.22.0",
      tools: { claude: "2.1.310", gh: "2.105.0" },
    });
  });

  test("an unpublished or malformed list is no pins", async () => {
    const missing = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await fetchReleasePins("2.22.0", missing)).toBeNull();
    const malformed = (async () => Response.json({ tools: [1, 2] })) as unknown as typeof fetch;
    expect(await fetchReleasePins("2.22.0", malformed)).toBeNull();
    expect(await fetchReleasePins("latest", missing)).toBeNull();
  });
});

test.each(["compatible", "incompatible", "pull-failure", "tag-failure"])(
  "image update records %s without recreating containers",
  async (mode) => {
    const calls: string[][] = [];
    const reset = mock(() => undefined);
    const dependencies: Parameters<typeof startImageUpdate>[1] = {
      run: async (_file, args = []) => {
        calls.push(args);
        if (mode === "pull-failure" && args[0] === "pull") throw new Error("pull failed");
        if (mode === "tag-failure" && args[0] === "tag") throw new Error("tag failed");
        return { stdout: "", stderr: "" };
      },
      status: async () => ({
        state: mode === "incompatible" ? "incompatible" : "compatible",
        imageRef: "release",
        imageId: "sha256:new",
        registryDigest: null,
        architecture: null,
        manifest: null,
        missingCapabilities: mode === "incompatible" ? ["workspace-prepare"] : [],
        remediation: null,
      }),
      read: async () => ({
        name: "target",
        present: true,
        compatible: true,
        reason: null,
        releaseReference: "release",
        outdatedEnvironments: [
          { id: "old-container", name: "Existing work", projectId: "project" },
        ],
      }),
      reset,
    };
    const task = startImageUpdate({ ...context(), dockerImage: "fixture:target" }, dependencies);
    await until(() => service.task(task.id)?.state !== "running");
    if (mode === "compatible") {
      expect(service.task(task.id)).toMatchObject({
        state: "succeeded",
        result: {
          imageId: "sha256:new",
          tag: "fixture:target",
          outdatedEnvironments: [{ id: "old-container" }],
        },
      });
      expect(calls.map((args) => args[0])).toEqual(["pull", "tag"]);
      expect(reset).toHaveBeenCalledTimes(1);
    } else {
      expect(service.task(task.id)?.state).toBe("failed");
      expect(reset).not.toHaveBeenCalled();
      if (mode === "incompatible") {
        expect(service.task(task.id)?.error).toContain("workspace-prepare");
        expect(calls.map((args) => args[0])).toEqual(["pull"]);
      }
    }
  },
);

describe("ensureEnvironmentImage", () => {
  const compatible = {
    state: "compatible" as const,
    imageRef: "release",
    imageId: "sha256:new",
    registryDigest: null,
    architecture: null,
    manifest: null,
    missingCapabilities: [],
    remediation: null,
  };

  /** An image update whose `docker pull` waits for `release()`. */
  function gatedDownload(failure?: Error) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[][] = [];
    const start = mock((target: CommandContext) =>
      startImageUpdate(target, {
        run: async (_file, args = []) => {
          calls.push(args);
          if (args[0] === "pull") {
            await gate;
            if (failure) throw failure;
          }
          return { stdout: "", stderr: "" };
        },
        status: async () => compatible,
        read: async () => null,
        reset: () => undefined,
      }),
    );
    return { start, calls, release };
  }

  test("downloads a missing default image once for concurrent creates", async () => {
    const { start, calls, release } = gatedDownload();
    const resolve = mock(async (imageRef: string) => ({ kind: "missing" as const, imageRef }));
    const first = ensureEnvironmentImage(context(), { resolve, start });
    const second = ensureEnvironmentImage(context(), { resolve, start });
    await until(() => calls.length === 1);
    release();
    await Promise.all([first, second]);

    expect(start).toHaveBeenCalledTimes(1);
    expect(calls.map((args) => args[0])).toEqual(["pull", "tag"]);
    expect(calls[1]?.[2]).toBe("orkestrator-v2:latest");
  });

  test("a failed download reports an automatic download failure", async () => {
    const { start, release } = gatedDownload(new Error("dial tcp: no route to host"));
    const pending = ensureEnvironmentImage(context(), {
      resolve: async (imageRef) => ({ kind: "missing", imageRef }),
      start,
    });
    release();
    const error = await pending.catch((error: unknown) => error);
    expect(error instanceof Error && error.message).toMatch(
      /^Environment image download failed:.*no route/,
    );
    expect(environmentLifecycleErrorMessage(error)).toBe(
      ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.imageDownloadFailed,
    );
  });

  test("joins a manually started image update", async () => {
    const { start, calls, release } = gatedDownload();
    start(context());
    const unexpectedStart = mock(start);
    const waiting = ensureEnvironmentImage(context(), {
      resolve: async (imageRef) => ({ kind: "missing", imageRef }),
      start: unexpectedStart,
    });
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Bun.sleep(10);
    expect(settled).toBe(false);
    release();
    await waiting;
    expect(unexpectedStart).not.toHaveBeenCalled();
    expect(calls.map((args) => args[0])).toEqual(["pull", "tag"]);
  });

  test("a failed update can be retried", async () => {
    const failed = gatedDownload(new Error("registry offline"));
    const first = ensureEnvironmentImage(context(), {
      resolve: async (imageRef) => ({ kind: "missing", imageRef }),
      start: failed.start,
    });
    failed.release();
    await expect(first).rejects.toThrow("registry offline");
    const retry = gatedDownload();
    const second = ensureEnvironmentImage(context(), {
      resolve: async (imageRef) => ({ kind: "missing", imageRef }),
      start: retry.start,
    });
    retry.release();
    await second;
    expect(retry.calls.map((args) => args[0])).toEqual(["pull", "tag"]);
  });

  test.each(["busy", "unsupported"] as const)(
    "a %s task without a local promise leaves create to report the image",
    async (code) => {
      const start = mock(() => {
        throw new HostMaintenanceError(code, "unavailable");
      });
      await ensureEnvironmentImage(context(), {
        resolve: async (imageRef) => ({ kind: "missing", imageRef }),
        start,
      });
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  test("propagates an unexpected failure starting the maintenance task", async () => {
    await expect(
      ensureEnvironmentImage(context(), {
        resolve: async (imageRef) => ({ kind: "missing", imageRef }),
        start: () => {
          throw new Error("unexpected failure");
        },
      }),
    ).rejects.toThrow("unexpected failure");
  });

  test("does not download without maintenance or when Docker cannot resolve the image", async () => {
    const { start } = gatedDownload();
    const resolve = mock(async (imageRef: string) => ({ kind: "unavailable" as const, imageRef }));
    await ensureEnvironmentImage({ ...context(), hostMaintenance: undefined }, { resolve, start });
    expect(resolve).not.toHaveBeenCalled();
    await ensureEnvironmentImage(context(), { resolve, start });
    expect(start).not.toHaveBeenCalled();
  });

  test.each([
    [new Error("no space left on device"), ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.diskFull],
    [
      new CommandFailedError("Command failed: docker pull", { timedOut: true }),
      ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.timedOut,
    ],
  ] as const)(
    "preserves an automatic pull cause for lifecycle classification: %s",
    async (failure, expected) => {
      const download = gatedDownload(failure);
      const pending = ensureEnvironmentImage(context(), {
        resolve: async (imageRef) => ({ kind: "missing", imageRef }),
        start: download.start,
      });
      download.release();
      const error = await pending.catch((error: unknown) => error);
      expect(environmentLifecycleErrorMessage(error)).toBe(expected);
      expect(error instanceof Error && error.cause === failure).toBe(true);
    },
  );

  test("leaves a present image and a custom image alone", async () => {
    const { start } = gatedDownload();
    await ensureEnvironmentImage(context(), {
      resolve: async (imageRef) => ({
        kind: "present",
        imageRef,
        imageId: "sha256:old",
        registryDigest: null,
        architecture: null,
      }),
      start,
    });
    const resolve = mock(async (imageRef: string) => ({ kind: "missing" as const, imageRef }));
    await ensureEnvironmentImage({ ...context(), dockerImage: "custom:dev" }, { resolve, start });

    expect(resolve).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

/** An activation directory holding `tools`, named as the real ones are. */
async function toolSet(id: string, tools: string[]): Promise<string> {
  const binDir = path.join(dataDir, "toolchains", "bin", id.repeat(64));
  await mkdir(binDir, { recursive: true });
  for (const tool of tools) await writeFile(path.join(binDir, tool), "");
  return binDir;
}

const unused = async (): Promise<never> => {
  throw new Error("unexpected toolchain call");
};

describe("toolchain repair", () => {
  function desktopService(): void {
    service.close();
    service = new HostMaintenanceService({
      dataDir,
      updater: "desktop",
      version: "2.21.1",
      emit: () => undefined,
    });
    service.init();
  }

  async function settled(task: { id: string }) {
    await until(() => service.task(task.id)?.state !== "running");
    return service.task(task.id);
  }

  const artifactsFor = (tools: string[]) =>
    pinnedToolchainArtifacts(process.platform, process.arch).filter((artifact) =>
      tools.includes(artifact.name),
    );

  /** A manager that activates `binDir`, whatever it was asked for. */
  function ensureOf(binDir: string) {
    return mock(async (_options: EnsurePinnedToolchainsOptions) => ({
      rootDir: path.join(dataDir, "toolchains"),
      binDir,
      executables: {} as PinnedToolchainResult["executables"],
    }));
  }

  function planOf(tools: string[]) {
    return mock(async (_options: { dataDir: string; keep?: readonly string[] }) => ({
      artifacts: artifactsFor(tools),
      tools: artifactsFor(tools).map((artifact) => artifact.name),
      source: "config" as const,
    }));
  }

  test("a desktop backend keeps its unchanged set and hashes every file", async () => {
    desktopService();
    const inUse = await toolSet("a", ["claude", "gh"]);
    const running = { ...context(), toolchainBinDir: inUse };
    const refreshModels = mock(() => undefined);
    const ensure = ensureOf(inUse);
    const task = startToolchainRepair(running, {
      plan: planOf(["claude", "gh"]),
      ensure,
      install: unused,
      refreshModels,
    });
    expect(await settled(task)).toMatchObject({
      state: "succeeded",
      result: {
        restartRequired: false,
        activeSet: "a".repeat(64),
        versions: Object.fromEntries(
          artifactsFor(["claude", "gh"]).map((artifact) => [artifact.name, artifact.version]),
        ),
      },
    });
    expect(running.toolchainBinDir).toBe(inUse);
    // A repair hashes every file rather than trusting verified stamps.
    expect(ensure.mock.calls[0]?.[0].fullVerification).toBe(true);
    expect(refreshModels).not.toHaveBeenCalled();
  });

  test("a running desktop backend uses a newly installed tool at once", async () => {
    desktopService();
    const before = await toolSet("a", ["claude", "gh"]);
    const after = await toolSet("b", ["claude", "gh", "grok"]);
    const invalidateInventory = mock(() => undefined);
    const running = {
      ...context(),
      toolchainBinDir: before,
      capabilities: { invalidateInventory },
    } as unknown as CommandContext;
    expect(() => resolveAgentBinary(running, "grok")).toThrow("Grok Build is not installed");
    const plan = planOf(["claude", "gh", "grok"]);
    const refreshModels = mock((_context: CommandContext, _platform: string) => undefined);
    const task = startToolchainRepair(running, {
      plan,
      ensure: ensureOf(after),
      install: unused,
      refreshModels,
    });
    expect(await settled(task)).toMatchObject({
      state: "succeeded",
      result: { restartRequired: false, activeSet: "b".repeat(64) },
    });
    // The next agent runs the new tool; the set older sessions run from stays.
    expect(resolveAgentBinary(running, "grok")).toBe(path.join(after, "grok"));
    expect(await readFile(path.join(before, "claude"), "utf8")).toBe("");
    // The running set's tools are asked for too, so none of them is dropped.
    expect([...(plan.mock.calls[0]?.[0].keep ?? [])].sort()).toEqual(["claude", "gh"]);
    // The settings in effect choose the rest, not only this machine's own file.
    expect(plan.mock.calls[0]?.[0]).toMatchObject({ platforms: ["claude", "grok"] });
    // Only the added platform's models are loaded.
    expect(refreshModels.mock.calls.map((call) => call[1])).toEqual(["grok"]);
    expect(invalidateInventory).toHaveBeenCalledTimes(1);
  });

  test("a standalone backend keeps its tools and switches through the installer", async () => {
    const before = await toolSet("a", ["pi"]);
    const after = await toolSet("b", ["codex", "pi"]);
    const running = { ...context(), toolchainBinDir: before };
    const install = mock(async (options: InstallToolchainOptions) => {
      expect(options).toMatchObject({ dataDir, fullVerification: true, keep: ["pi"] });
      expect(options.onProgress).toBeFunction();
      return { binDir: after, versions: { codex: "1.2.3" } } as InstallToolchainResult;
    });
    const task = startToolchainRepair(running, { plan: unused, ensure: unused, install });
    expect(await settled(task)).toMatchObject({
      state: "succeeded",
      result: { versions: { codex: "1.2.3" }, restartRequired: false },
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(running.toolchainBinDir).toBe(after);
  });

  test("a set that lacks a running tool is not switched to and asks for a restart", async () => {
    desktopService();
    const before = await toolSet("a", ["claude", "codex"]);
    const after = await toolSet("b", ["claude", "grok"]);
    const running = { ...context(), toolchainBinDir: before };
    const task = startToolchainRepair(running, {
      plan: planOf(["claude", "grok"]),
      ensure: ensureOf(after),
      install: unused,
    });
    const result = await settled(task);
    expect(result).toMatchObject({ state: "succeeded", result: { restartRequired: true } });
    expect(result?.result).not.toHaveProperty("activeSet");
    expect(running.toolchainBinDir).toBe(before);
  });

  test("a failed install leaves the running set alone and can be tried again", async () => {
    const before = await toolSet("a", ["claude"]);
    const after = await toolSet("b", ["claude", "grok"]);
    const running = { ...context(), toolchainBinDir: before };
    const failed = startToolchainRepair(running, {
      plan: unused,
      ensure: unused,
      install: async () => {
        throw new Error("digest mismatch");
      },
    });
    expect(await settled(failed)).toMatchObject({ state: "failed", error: "digest mismatch" });
    expect(running.toolchainBinDir).toBe(before);

    const retried = startToolchainRepair(running, {
      plan: unused,
      ensure: unused,
      install: async () => ({ binDir: after, versions: {} }) as unknown as InstallToolchainResult,
    });
    expect(await settled(retried)).toMatchObject({ state: "succeeded" });
    expect(running.toolchainBinDir).toBe(after);
  });

  test("a running directory that cannot be read fails before anything is installed", async () => {
    const loop = path.join(dataDir, "loop");
    await symlink(loop, loop);
    const running = { ...context(), toolchainBinDir: loop };
    const install = mock(unused);
    const task = startToolchainRepair(running, { plan: unused, ensure: unused, install });
    expect(await settled(task)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("ELOOP"),
    });
    expect(install).not.toHaveBeenCalled();
    expect(running.toolchainBinDir).toBe(loop);
  });

  test("a support tool that cannot be downloaded does not stop a provider's install", async () => {
    desktopService();
    const before = await toolSet("a", ["claude"]);
    const after = await toolSet("b", ["claude", "grok"]);
    const running = { ...context(), toolchainBinDir: before };
    const ensure = mock(async (options: EnsurePinnedToolchainsOptions) => {
      options.onOptionalFailure?.("gh", new Error("github.com is unreachable"));
      return { ...(await ensureOf(after)(options)), omitted: ["gh"] as const };
    });
    const task = startToolchainRepair(running, {
      plan: planOf(["claude", "gh", "grok"]),
      ensure,
      install: unused,
    });
    const result = await settled(task);
    expect(result).toMatchObject({
      state: "succeeded",
      result: { restartRequired: false, activeSet: "b".repeat(64) },
    });
    expect(Object.keys(result?.result?.versions as object).sort()).toEqual(["claude", "grok"]);
    expect(ensure.mock.calls[0]?.[0].optionalArtifacts).toEqual(["gh"]);
    expect(running.toolchainBinDir).toBe(after);
  });

  test.each(["desktop", "standalone"])(
    "a %s backend requires the support tool it already runs",
    async (kind) => {
      if (kind === "desktop") desktopService();
      const inUse = await toolSet("a", ["claude", "gh"]);
      const ensure = ensureOf(inUse);
      const install = mock(
        async (_options: InstallToolchainOptions) =>
          ({ binDir: inUse, versions: {} }) as unknown as InstallToolchainResult,
      );
      const task = startToolchainRepair(
        { ...context(), toolchainBinDir: inUse },
        { plan: planOf(["claude", "gh"]), ensure, install },
      );
      expect(await settled(task)).toMatchObject({ state: "succeeded" });
      const options = kind === "desktop" ? ensure.mock.calls[0]?.[0] : install.mock.calls[0]?.[0];
      expect(options?.optionalArtifacts).toEqual([]);
    },
  );

  test("keeps the Bun of an explicitly supplied directory across switches", async () => {
    const supplied = path.join(dataDir, "supplied-bin");
    await mkdir(supplied);
    for (const name of ["bun", "claude"]) await writeFile(path.join(supplied, name), "");
    const running: CommandContext = { ...context(), toolchainBinDir: supplied };
    const repairTo = async (binDir: string) =>
      settled(
        startToolchainRepair(running, {
          plan: unused,
          ensure: unused,
          install: async () => ({ binDir, versions: {} }) as unknown as InstallToolchainResult,
        }),
      );
    for (const binDir of [
      await toolSet("a", ["claude", "grok"]),
      await toolSet("b", ["claude", "codex", "grok"]),
    ]) {
      expect(await repairTo(binDir)).toMatchObject({ state: "succeeded" });
      // Bridges run on the supplied Bun; agents run the pinned set.
      expect(resolveBunBinary(running)).toBe(path.join(supplied, "bun"));
      expect(resolveAgentBinary(running, "claude")).toBe(path.join(binDir, "claude"));
      expect(envWithManagedBinaries(running, { PATH: "/usr/bin" }).PATH).toBe(
        [binDir, supplied, "/usr/bin"].join(path.delimiter),
      );
    }
  });

  test("the old and the new set both survive a later prune", async () => {
    desktopService();
    const script = Buffer.from("#!/bin/sh\n");
    const work = path.join(dataDir, "fixture");
    await mkdir(work);
    await writeFile(path.join(work, "tool"), script);
    await runCommand("tar", ["-czf", "tool.tar.gz", "tool"], { cwd: work, timeoutMs: 30_000 });
    const archive = new Uint8Array(await readFile(path.join(work, "tool.tar.gz")));
    const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const codex = (version: string) =>
      ({
        name: "codex",
        version,
        platform: process.platform,
        architecture: process.arch,
        archive: {
          format: "tar.gz",
          url: "https://downloads.example.test/codex.tar.gz",
          entryPath: "tool",
          size: archive.byteLength,
          sha256: sha256(archive),
          allowedHosts: ["downloads.example.test"],
        },
        executable: { fileName: "codex", size: script.byteLength, sha256: sha256(script) },
      }) as ToolchainArtifact;
    // The real manager, keeping no superseded version that nothing holds.
    const ensure = (options: EnsurePinnedToolchainsOptions) =>
      ensurePinnedToolchains({
        ...options,
        fetchImpl: async () =>
          new Response(new Blob([archive as BlobPart]), {
            headers: { "content-length": String(archive.byteLength) },
          }),
        skipExecutableProbeForTests: true,
        timingsForTests: { retainSupersededMs: 0 },
      });
    const versionDir = (version: string) => path.join(dataDir, "toolchains", "codex", version);
    const age = async (version: string) => {
      const past = new Date(Date.now() - 60_000);
      await utimes(versionDir(version), past, past);
    };
    /** As another process does: it holds nothing in this one. */
    const installElsewhere = (version: string) =>
      ensure({ dataDir, artifacts: [codex(version)], skipVersionLeaseForTests: true });

    // The app installs the first set, and the backend leases it as it starts.
    const first = await installElsewhere("1.0.0");
    await leaseActivatedToolchainSet(dataDir, first.binDir);
    const running = { ...context(), toolchainBinDir: first.binDir };
    const task = startToolchainRepair(running, {
      plan: async () => ({ artifacts: [codex("2.0.0")], tools: ["codex"], source: "config" }),
      ensure,
      install: unused,
    });
    expect(await settled(task)).toMatchObject({
      state: "succeeded",
      result: { restartRequired: false, versions: { codex: "2.0.0" } },
    });
    expect(running.toolchainBinDir).not.toBe(first.binDir);

    await installElsewhere("3.0.0");
    for (const version of ["1.0.0", "2.0.0", "3.0.0"]) await age(version);
    await installElsewhere("4.0.0");
    // The prune ran: the version nobody held is gone.
    await expect(stat(versionDir("3.0.0"))).rejects.toThrow("ENOENT");
    for (const binDir of [first.binDir, running.toolchainBinDir]) {
      const target = path.resolve(binDir, await readlink(path.join(binDir, "codex")));
      expect(await readFile(target, "utf8")).toBe("#!/bin/sh\n");
    }
  });

  test("a second install on the same machine is refused while one runs", async () => {
    const gate = Promise.withResolvers<InstallToolchainResult>();
    const install = mock(() => gate.promise);
    const inUse = await toolSet("a", ["claude"]);
    const running = { ...context(), toolchainBinDir: inUse };
    const dependencies = { plan: unused, ensure: unused, install };
    const task = startToolchainRepair(running, dependencies);
    expect(() => startToolchainRepair(running, dependencies)).toThrow(
      "A toolchain-repair is already running",
    );
    gate.resolve({ binDir: inUse, versions: {} } as unknown as InstallToolchainResult);
    expect(await settled(task)).toMatchObject({ state: "succeeded" });
    expect(install).toHaveBeenCalledTimes(1);
  });
});

test("the install's progress adds up the tools that download at the same time", () => {
  const { describe } = createProgressDescriber();
  const event = (
    phase: "downloading" | "verifying",
    tool: "codex" | "grok",
    bytesReceived?: number,
    bytesTotal?: number,
  ) =>
    describe({
      phase,
      tool,
      completedTools: 0,
      totalTools: 2,
      ...(bytesTotal ? { bytesReceived, bytesTotal } : {}),
      message: `${phase} ${tool}`,
    });
  const { codex, grok } = PINNED_TOOLCHAIN_VERSIONS;
  expect(event("downloading", "codex", 0, 30_000_000)).toBe(
    `Downloading codex ${codex}… 0% of 30 MB`,
  );
  const both = `Downloading codex ${codex}, grok ${grok}…`;
  expect(event("downloading", "grok", 0, 10_000_000)).toBe(`${both} 0% of 40 MB`);
  expect(event("downloading", "codex", 29_999_999, 30_000_000)).toBe(`${both} 74% of 40 MB`);
  // One tool that is done does not hide that the other still downloads.
  expect(event("downloading", "codex", 30_000_000, 30_000_000)).toBe(`${both} 75% of 40 MB`);
  expect(event("verifying", "codex")).toBe(`${both} 75% of 40 MB`);
  expect(event("downloading", "grok", 10_000_000, 10_000_000)).toBe(`${both} 100% of 40 MB`);
  expect(event("verifying", "grok")).toBe("verifying grok");
});

test("a tool that is left out no longer counts in the install's progress", () => {
  const progress = createProgressDescriber();
  const downloading = (tool: "gh" | "grok", bytesReceived: number, bytesTotal: number) =>
    progress.describe({
      phase: "downloading",
      tool,
      completedTools: 0,
      totalTools: 2,
      bytesReceived,
      bytesTotal,
      message: `downloading ${tool}`,
    });
  const { gh, grok } = PINNED_TOOL_VERSIONS;
  downloading("gh", 5_000_000, 20_000_000);
  expect(downloading("grok", 5_000_000, 10_000_000)).toContain("gh ");
  // Its download failed while the provider's goes on.
  expect(progress.omit("gh")).toBe(`Downloading grok ${grok}… 50% of 10 MB`);
  expect(downloading("grok", 10_000_000, 10_000_000)).toBe(
    `Downloading grok ${grok}… 100% of 10 MB`,
  );
  const after = (phase: "verifying" | "ready") =>
    progress.describe({ phase, completedTools: 1, totalTools: 2, message: phase });
  expect(after("verifying")).toBe("verifying");

  // It failed after everything else was here, or nobody said that it did.
  downloading("gh", 5_000_000, 20_000_000);
  expect(after("verifying")).toBe(`Downloading grok ${grok}, gh ${gh}… 50% of 30 MB`);
  expect(after("ready")).toBe("ready");
  expect(progress.omit("gh")).toBe("Checking the downloaded tools");
});

test("a toolchain repair failure becomes a durable failed task", async () => {
  const task = startToolchainRepair(context(), {
    plan: async () => {
      throw new Error("unexpected desktop branch");
    },
    ensure: async () => {
      throw new Error("unexpected desktop branch");
    },
    install: async () => {
      throw new Error("digest mismatch");
    },
  });
  await until(() => service.task(task.id)?.state !== "running");
  expect(service.task(task.id)).toMatchObject({ state: "failed", error: "digest mismatch" });
});
