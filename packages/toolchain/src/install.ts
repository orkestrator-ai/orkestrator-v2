/**
 * Headless install of the pinned agent toolchain.
 *
 * The desktop app installs its toolchain through `ensurePinnedToolchains` while
 * it starts. A backend that runs without the desktop (`orkestrator serve`, a
 * server, a container) has no such step, so nothing ever fetched the pinned
 * binaries for it: it used whatever `claude`/`codex`/… happened to be on `PATH`.
 * This module is that step for everything that is not Electron, and it drives
 * the same manager, so a headless install has exactly the desktop's guarantees:
 * HTTPS and host allowlists, size and digest checks, an install lock, an
 * executable probe, and an activation directory that is only switched once the
 * whole set verified.
 *
 * Which tools are installed follows the data directory's own configuration —
 * the same `enabledAgentPlatforms` the desktop reads — so a host that enabled
 * two platforms does not download five.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readlink, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  ensurePinnedToolchains,
  type EnsurePinnedToolchainsOptions,
  type PinnedToolchainResult,
  type ToolchainProgress,
} from "./manager.js";
import {
  PINNED_TOOL_VERSIONS,
  agentPlatformForToolchain,
  isSupportToolName,
  isToolchainName,
  pinnedToolchainArtifacts,
  type ToolchainArtifact,
  type ToolchainName,
} from "./manifest.js";
import { CURRENT_TOOLCHAIN_LINK, currentToolchainBinDir } from "./layout.js";
import { loadAgentPlatformSelection } from "./platform-selection.js";

export { CURRENT_TOOLCHAIN_LINK, currentToolchainBinDir };

export type ToolchainSelectionSource =
  /** The caller named the tools. */
  | "explicit"
  /** The data directory's `enabledAgentPlatforms` chose them. */
  | "config"
  /** Nothing has been chosen yet, so every pinned tool is installed. */
  | "all";

export interface ToolchainSelection {
  tools: ToolchainName[];
  source: ToolchainSelectionSource;
}

export { isToolchainName };

/**
 * Decide what to install.
 *
 * An explicit list wins. Otherwise the data directory's configuration decides;
 * platform ids that have no pinned binary (Cursor is SDK-only) simply drop out.
 * A directory nobody has configured yet gets every pinned tool: a fresh server
 * has no first-run dialog to choose in, and installing too much is recoverable
 * where a missing binary at the first turn is not.
 *
 * Support tools such as `gh` join every selection, as they do for the desktop
 * app, whichever agents are chosen.
 *
 * An explicit list names tools; a configuration names platforms, and a
 * platform brings every tool `agentPlatformForToolchain` assigns it, so an
 * enabled `opencode` installs `opencode2`.
 *
 * `platforms` stands in for the configuration's list: a running backend passes
 * the one it works with, which can hold settings its own file does not.
 *
 * `keep` adds tools to whatever was chosen: a running backend that moves to the
 * new set passes the ones it has, so the move never takes one away.
 */
export async function resolveToolchainSelection(options: {
  dataDir: string;
  tools?: readonly string[];
  platforms?: readonly AgentPlatform[];
  keep?: readonly ToolchainName[];
}): Promise<ToolchainSelection> {
  const known = Object.keys(PINNED_TOOL_VERSIONS) as ToolchainName[];
  const keep = new Set(options.keep);
  const withSupportTools = (chosen: (name: ToolchainName) => boolean) =>
    known.filter((name) => chosen(name) || keep.has(name) || isSupportToolName(name));
  if (options.tools !== undefined) {
    if (options.tools.length === 0) throw new Error("At least one tool must be selected");
    const unknown = options.tools.filter((tool) => !isToolchainName(tool));
    if (unknown.length > 0) {
      throw new Error(`Unknown tool: ${unknown.join(", ")}. Expected: ${known.join(", ")}`);
    }
    const tools = new Set(options.tools);
    return { tools: withSupportTools((name) => tools.has(name)), source: "explicit" };
  }
  let enabled = options.platforms;
  if (!enabled) {
    const selection = await loadAgentPlatformSelection(options.dataDir);
    if (selection.needsFirstRunChoice) return { tools: known, source: "all" };
    enabled = selection.enabled;
  }
  const platforms = new Set<string>(enabled);
  return {
    tools: withSupportTools((name) => platforms.has(agentPlatformForToolchain(name))),
    source: "config",
  };
}

export interface InstallToolchainOptions {
  dataDir: string;
  /** Overrides the configuration; names from `PINNED_TOOL_VERSIONS`. */
  tools?: readonly string[];
  /** Used instead of the data directory's enabled platforms; see {@link resolveToolchainSelection}. */
  platforms?: readonly AgentPlatform[];
  /** Installed as well, whatever was selected: the tools a running backend already has. */
  keep?: readonly ToolchainName[];
  platform?: NodeJS.Platform;
  architecture?: string;
  fetchImpl?: EnsurePinnedToolchainsOptions["fetchImpl"];
  onProgress?: (progress: ToolchainProgress) => void;
  /** Hash every installed file, ignoring verified stamps (an explicit repair). */
  fullVerification?: boolean;
  /**
   * Tools that may fail without failing the install; see
   * `EnsurePinnedToolchainsOptions.optionalArtifacts`. One that fails is left
   * out of the set and of the result's `tools` and `versions`.
   */
  optionalArtifacts?: EnsurePinnedToolchainsOptions["optionalArtifacts"];
  onOptionalFailure?: EnsurePinnedToolchainsOptions["onOptionalFailure"];
  /** Cancels the install; see `EnsurePinnedToolchainsOptions.signal`. */
  signal?: AbortSignal;
  /** Substituted by tests; production always uses the real manager. */
  ensure?: (options: EnsurePinnedToolchainsOptions) => Promise<PinnedToolchainResult>;
}

export interface InstallToolchainResult extends ToolchainSelection {
  dataDir: string;
  rootDir: string;
  /** This set's own activation directory. Stable for exactly these pins. */
  binDir: string;
  /** The pointer to hand to a backend. */
  currentBinDir: string;
  executables: PinnedToolchainResult["executables"];
  versions: Partial<Record<ToolchainName, string>>;
  /**
   * Tools the previous `current` set had that this one does not. A narrower
   * selection (an explicit `--tool` list, or fewer enabled platforms) replaces
   * the set rather than adding to it, and a backend restarted afterwards would
   * silently stop finding these.
   */
  dropped: ToolchainName[];
}

/** What `installPinnedToolchains` would fetch, without touching the network or disk. */
export async function planToolchainInstall(
  options: Pick<
    InstallToolchainOptions,
    "dataDir" | "tools" | "platforms" | "keep" | "platform" | "architecture"
  >,
): Promise<ToolchainSelection & { artifacts: readonly ToolchainArtifact[] }> {
  const selection = await resolveToolchainSelection(options);
  const chosen = new Set<string>(selection.tools);
  const artifacts = pinnedToolchainArtifacts(options.platform, options.architecture).filter(
    (artifact) => chosen.has(artifact.name),
  );
  return { ...selection, artifacts };
}

/**
 * Install the pinned toolchain for the selected tools and point `bin/current` at
 * it. Safe to run repeatedly and while a backend is running: verified installs
 * are reused, and this never changes what another process uses. A backend that
 * runs it itself (the host toolchain repair) moves to the returned `binDir`.
 */
export async function installPinnedToolchains(
  options: InstallToolchainOptions,
): Promise<InstallToolchainResult> {
  const plan = await planToolchainInstall(options);
  const ensure = options.ensure ?? ensurePinnedToolchains;
  let dropped: ToolchainName[] | undefined;
  let currentBinDir: string | undefined;
  const installed = await ensure({
    dataDir: options.dataDir,
    artifacts: plan.artifacts,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.architecture ? { architecture: options.architecture } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.fullVerification ? { fullVerification: true } : {}),
    ...(options.optionalArtifacts ? { optionalArtifacts: options.optionalArtifacts } : {}),
    ...(options.onOptionalFailure ? { onOptionalFailure: options.onOptionalFailure } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onActivated: async (result) => {
      const before = await toolsInCurrent(result.rootDir);
      currentBinDir = await pointCurrentAt(result.rootDir, result.binDir);
      const chosen = new Set<string>(plan.tools.filter((tool) => !result.omitted?.includes(tool)));
      dropped = before.filter((tool) => !chosen.has(tool));
    },
  });
  if (currentBinDir === undefined || dropped === undefined) {
    throw new Error("Toolchain manager did not publish the activation");
  }
  const omitted = new Set<ToolchainName>(installed.omitted);
  return {
    dropped,
    tools: plan.tools.filter((tool) => !omitted.has(tool)),
    source: plan.source,
    dataDir: options.dataDir,
    rootDir: installed.rootDir,
    binDir: installed.binDir,
    currentBinDir,
    executables: installed.executables,
    versions: Object.fromEntries(
      plan.artifacts
        .filter((artifact) => !omitted.has(artifact.name))
        .map((artifact) => [artifact.name, artifact.version]),
    ),
  };
}

/**
 * The pinned tools the set `bin/current` points at provides right now. None
 * when it cannot be looked into: nothing could run from it, so replacing it
 * loses nothing and repairs it.
 */
async function toolsInCurrent(rootDir: string): Promise<ToolchainName[]> {
  return toolsInBinDir(path.join(rootDir, "bin", CURRENT_TOOLCHAIN_LINK)).catch(() => []);
}

/**
 * The pinned tools `binDir` has an entry for; none when it does not exist.
 *
 * Each is looked up by name, as a launch does, because a directory may allow
 * that and refuse to be listed. Any other failure is thrown: callers keep the
 * tools named here, so "cannot tell" must not read as "has none".
 */
export async function toolsInBinDir(binDir: string): Promise<ToolchainName[]> {
  const names = Object.keys(PINNED_TOOL_VERSIONS) as ToolchainName[];
  const present = await Promise.all(
    names.map((name) =>
      lstat(path.join(binDir, name)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
          throw error;
        },
      ),
    ),
  );
  return names.filter((_name, index) => present[index]);
}

/**
 * Atomically repoint `bin/current` at a verified activation directory.
 *
 * The link is relative, so moving the data directory keeps it valid, and it is
 * replaced by renaming a fresh link over it, so a process resolving a binary
 * mid-update sees the old set or the new one and never a missing path. It only
 * ever replaces a symlink: anything else at that name is not ours to remove.
 */
async function pointCurrentAt(rootDir: string, binDir: string): Promise<string> {
  const binRoot = path.join(rootDir, "bin");
  // A wrong `binDir` must not point the link somewhere outside the toolchain tree.
  if (path.dirname(binDir) !== binRoot) {
    throw new Error(`Activation directory ${binDir} is not directly inside ${binRoot}`);
  }
  const link = path.join(binRoot, CURRENT_TOOLCHAIN_LINK);
  const target = path.basename(binDir);
  await mkdir(binRoot, { recursive: true, mode: 0o700 });
  const existing = await lstat(link).catch(() => null);
  if (existing && !existing.isSymbolicLink()) {
    throw new Error(`Refusing to replace ${link}: it is not a symbolic link`);
  }
  if (existing && (await readlink(link)) === target) return link;
  const temporary = path.join(binRoot, `.${CURRENT_TOOLCHAIN_LINK}-${randomUUID()}.tmp`);
  await symlink(target, temporary, "dir");
  try {
    await rename(temporary, link);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return link;
}

/**
 * Print each phase of each tool once, not every byte.
 *
 * The manager reports download progress continuously and downloads several
 * tools at once, so their reports interleave; remembering only the previous
 * line would repeat "Downloading codex" every time another tool spoke.
 */
export function createProgressLogger(
  log: (message: string) => void,
): (progress: ToolchainProgress) => void {
  const seen = new Set<string>();
  return (progress) => {
    const key = `${progress.phase}:${progress.tool ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    log(progress.message);
  };
}
