import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PINNED_TOOL_VERSIONS } from "@orkestrator/toolchain/manifest";
import { isHostIdle } from "@orkestrator/protocol/host-maintenance";
import { BackendRuntime } from "./backend-runtime.js";
import type { CommandContext } from "./commands/context.js";
import type { PtyProcess } from "./pty.js";
import { GitHubCliSelection } from "./git/index.js";
import {
  describeImageStatus,
  imageOlderThanBackend,
  readRestartImpact,
  readToolStatus,
} from "./host-maintenance-readers.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-host-readers-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("restart impact counts working and waiting agents and unfinished pipelines", async () => {
  const context = {
    runtime: new BackendRuntime({ emit: () => undefined }),
    agentRegistry: {
      snapshot: async () => ({
        entries: [
          { state: "working" },
          { state: "working" },
          { state: "waiting" },
          { state: "idle" },
        ],
      }),
    },
    storage: {
      listAllBuildPipelines: async () => [
        { snapshot: { phase: "building" } },
        { snapshot: { phase: "complete" } },
        { snapshot: { phase: "failed" } },
        { snapshot: { phase: "paused" } },
      ],
    },
  } as unknown as CommandContext;
  expect(await readRestartImpact(context)).toMatchObject({
    workingAgents: 2,
    waitingAgents: 1,
    activePipelines: 1,
  });
});

test("restart impact counts container terminals apart from host terminals", async () => {
  const runtime = new BackendRuntime({ emit: () => undefined });
  const pty = { pid: fakePid(0) } as unknown as PtyProcess;
  runtime.terminals.rememberSession("local-1", {
    kind: "local",
    environmentId: "env-local",
    cols: 80,
    rows: 24,
  });
  runtime.terminals.registerProcess("local-1", pty);
  for (const id of ["box-1", "box-2"]) {
    runtime.terminals.rememberSession(id, {
      kind: "container",
      containerId: "c0ffee",
      cols: 80,
      rows: 24,
    });
    runtime.terminals.registerProcess(id, pty);
  }
  // A session remembered but not running is no terminal yet.
  runtime.terminals.rememberSession("box-3", {
    kind: "container",
    containerId: "c0ffee",
    cols: 80,
    rows: 24,
  });
  const context = {
    runtime,
    agentRegistry: { snapshot: async () => ({ entries: [] }) },
    storage: { listAllBuildPipelines: async () => [] },
  } as unknown as CommandContext;
  expect(await readRestartImpact(context)).toMatchObject({
    terminals: 3,
    containerTerminals: 2,
  });
});

test("tools report the managed version from their versioned directory", async () => {
  const pinned = PINNED_TOOL_VERSIONS.claude;
  const versionDir = path.join(root, "toolchains", "claude", pinned, "darwin-arm64");
  await mkdir(versionDir, { recursive: true });
  const executable = path.join(versionDir, "claude");
  await writeFile(executable, "#!/bin/sh\n");
  await chmod(executable, 0o755);
  const binDir = path.join(root, "toolchains", "bin", "set");
  await mkdir(binDir, { recursive: true });
  await symlink(executable, path.join(binDir, "claude"));
  const context = {
    toolchainBinDir: binDir,
    resourceRoot: path.join(root, "resources"),
    appRoot: path.join(root, "app"),
    runtime: { gitHubCli: new GitHubCliSelection() },
  } as unknown as CommandContext;
  const tools = await readToolStatus(context, "latest");
  expect(tools.find((tool) => tool.name === "claude")).toEqual({
    name: "claude",
    pinnedVersion: pinned,
    source: "managed",
    installedVersion: pinned,
  });
  const gh = tools.find((tool) => tool.name === "gh");
  expect(gh?.channel).toBe("latest");
  expect(gh?.source).not.toBe("managed");
});

test("a grok on PATH is missing: the backend never runs it from PATH", async () => {
  const bin = path.join(root, "path-bin");
  await mkdir(bin, { recursive: true });
  for (const name of ["grok", "codex"]) {
    await writeFile(path.join(bin, name), "#!/bin/sh\n");
    await chmod(path.join(bin, name), 0o755);
  }
  // Bun.which can retain the startup PATH inside a parallel test worker.
  // Use real executable lookup with an explicit search directory.
  const which = Bun.which;
  expect(which("grok", { PATH: bin })).toBe(path.join(bin, "grok"));
  const lookup = spyOn(Bun, "which").mockImplementation((name) => which(name, { PATH: bin }));
  try {
    const context = {
      resourceRoot: path.join(root, "resources"),
      appRoot: path.join(root, "app"),
      runtime: { gitHubCli: new GitHubCliSelection() },
    } as unknown as CommandContext;
    const tools = await readToolStatus(context, "pinned");
    expect(tools.find((tool) => tool.name === "grok")?.source).toBe("missing");
    expect(tools.find((tool) => tool.name === "codex")?.source).toBe("path");
  } finally {
    lookup.mockRestore();
  }
});

for (const reader of ["agents", "pipelines"] as const) {
  test(`restart impact is unavailable when ${reader} cannot be read`, async () => {
    const context = {
      agentRegistry: {
        snapshot: async () => {
          if (reader === "agents") throw new Error("unavailable");
          return { entries: [{ state: "working" }] };
        },
      },
      storage: {
        listAllBuildPipelines: async () => {
          if (reader === "pipelines") throw new Error("unavailable");
          return [{ snapshot: { phase: "building" } }];
        },
      },
    } as unknown as CommandContext;
    await expect(readRestartImpact(context)).rejects.toThrow("unavailable");
  });
}

test("unknown terminal activity in an inactive environment stays busy; paused pipelines are idle", async () => {
  let entries = [{ kind: "terminal", state: "unknown", environmentId: "inactive" }];
  const context = {
    runtime: new BackendRuntime({ emit: () => undefined }),
    agentRegistry: { snapshot: async () => ({ entries }) },
    storage: { listAllBuildPipelines: async () => [{ snapshot: { phase: "paused" } }] },
  } as unknown as CommandContext;
  const impact = await readRestartImpact(context);
  expect(impact).toMatchObject({ unknownAgents: 1, activePipelines: 0 });
  expect(isHostIdle(impact)).toBe(false);
  entries = [{ kind: "terminal", state: "stopped", environmentId: "inactive" }];
  expect(isHostIdle(await readRestartImpact(context))).toBe(true);
});

test("gh-latest reports its actual installed version, and unknown layouts never report the pin", async () => {
  const executable = path.join(root, "toolchains", "gh-latest", "2.200.0", "gh");
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, "#!/bin/sh\n");
  const gitHubCli = new GitHubCliSelection();
  gitHubCli.select(executable);
  const context = {
    resourceRoot: root,
    appRoot: root,
    runtime: { gitHubCli },
  } as unknown as CommandContext;
  expect(
    (await readToolStatus(context, "latest")).find((tool) => tool.name === "gh")?.installedVersion,
  ).toBe("2.200.0");
  const unknown = path.join(root, "gh");
  await writeFile(unknown, "#!/bin/sh\n");
  gitHubCli.select(unknown);
  expect(
    (await readToolStatus(context, "latest")).find((tool) => tool.name === "gh")?.installedVersion,
  ).toBeNull();
});

test("an image built from an older release is older than the backend", () => {
  expect(imageOlderThanBackend("2.34.4-beta", "2.37.6-beta")).toBe(true);
  expect(imageOlderThanBackend("2.37.6-beta", "2.37.6")).toBe(true);
  expect(imageOlderThanBackend("2.37.6-beta", "2.37.6-beta")).toBe(false);
  expect(imageOlderThanBackend("2.38.0-beta", "2.37.6-beta")).toBe(false);
});

test("an image whose version is unknown is never called older", () => {
  expect(imageOlderThanBackend(null, "2.37.6-beta")).toBe(false);
  expect(imageOlderThanBackend("unknown", "2.37.6-beta")).toBe(false);
  expect(imageOlderThanBackend("2.34.4-beta", "dev")).toBe(false);
});

function manifest(appVersion: string) {
  return { appVersion, sourceRevision: null, capabilities: {}, agents: {}, runtimes: {} };
}

test("a compatible image from an older release says what built it and how to update", () => {
  const described = describeImageStatus(
    { state: "compatible", manifest: manifest("2.34.4-beta"), remediation: null },
    "2.37.6-beta",
  );
  expect(described).toEqual({
    present: true,
    compatible: true,
    builtForVersion: "2.34.4-beta",
    olderThanBackend: true,
    reason:
      "Built for Orkestrator 2.34.4-beta; this is 2.37.6-beta. New containers miss the setup and container fixes since then; pull the release image to update it.",
  });
});

test("a compatible image from this release needs no attention", () => {
  expect(
    describeImageStatus(
      { state: "compatible", manifest: manifest("2.37.6-beta"), remediation: null },
      "2.37.6-beta",
    ),
  ).toEqual({
    present: true,
    compatible: true,
    builtForVersion: "2.37.6-beta",
    olderThanBackend: false,
    reason: null,
  });
});

test("an incompatible older image keeps its remediation and is not called older", () => {
  const described = describeImageStatus(
    {
      state: "incompatible",
      manifest: manifest("2.10.0"),
      remediation: "Rebuild or pull the image.",
    },
    "2.37.6-beta",
  );
  expect(described).toEqual({
    present: true,
    compatible: false,
    builtForVersion: "2.10.0",
    olderThanBackend: false,
    reason: "Rebuild or pull the image.",
  });
});

test("a missing or legacy image keeps its remediation and has no version", () => {
  expect(
    describeImageStatus(
      { state: "missing", manifest: null, remediation: "The image is missing." },
      "2.37.6-beta",
    ),
  ).toEqual({
    present: false,
    compatible: null,
    builtForVersion: null,
    olderThanBackend: false,
    reason: "The image is missing.",
  });
  expect(
    describeImageStatus(
      { state: "legacy", manifest: null, remediation: "The image has no manifest." },
      "2.37.6-beta",
    ),
  ).toEqual({
    present: true,
    compatible: false,
    builtForVersion: null,
    olderThanBackend: false,
    reason: "The image has no manifest.",
  });
});

test("a compatible image whose version is not a release is never called older", () => {
  expect(
    describeImageStatus(
      { state: "compatible", manifest: manifest("unknown"), remediation: null },
      "2.37.6-beta",
    ),
  ).toEqual({
    present: true,
    compatible: true,
    builtForVersion: "unknown",
    olderThanBackend: false,
    reason: null,
  });
});

test("a remediation always wins over the older-release reason", () => {
  expect(
    describeImageStatus(
      { state: "compatible", manifest: manifest("2.34.4-beta"), remediation: "Fixed text." },
      "2.37.6-beta",
    ).reason,
  ).toBe("Fixed text.");
});
