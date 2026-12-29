/**
 * Where a coordinator may take a picture from on this machine, and how that
 * file is opened (docs/architecture/coordinator.md, "Showing pictures").
 *
 * - A workspace: an environment (worktree or container) or a project's
 *   checkout. Links inside it are followed only while they stay inside it, and
 *   a worktree whose own folder became a link is refused.
 * - Another folder in the user's home, under the rules of {@link readHomePicture}.
 *
 * On the host a path is resolved once, checked, and then opened by walking the
 * resolved path without following any link, so a file or folder swapped after
 * the check is refused rather than read. The bytes come from that one handle
 * and are dropped when the file changed while it was read.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CommandFailedError } from "@orkestrator/protocol/node/command-capture";
import {
  defaultRuntimeProfileRoots,
  RUNTIME_APP_SLUG,
} from "@orkestrator/protocol/node/runtime-profile-status";
import { assertWorktreePathUnlinked } from "@orkestrator/protocol/node/worktree-paths";
import type { CommandContext } from "./commands/index.js";
import { CONTAINER_SAFE_BASE64_READER } from "./containers/index.js";
import { HOME_CREDENTIAL_PATHS } from "./home-credential-paths.js";
import type { Environment } from "./models.js";
import { assertUnlinkedBelow, readReadableHostFile } from "./path-safety.js";
import {
  MAX_PICTURE_SOURCE_BYTES,
  PictureRefusedError,
  pictureSourceTooLarge,
} from "./picture-read.js";
import { isProjectHomeEnvironment } from "./project-home-environment.js";
import { runCommand } from "./shell.js";
import { resolveEnvironmentWorktreeRoot } from "./worktrees/index.js";

const NOT_FOUND = "There is no file at that path.";
const PROTECTED =
  "That location is not open to pictures: Orkestrator's own data, hidden files and folders, and places for keys and logins are refused.";
const OUTSIDE_HOME =
  "Pictures come from this project's environments and checkout, or another folder in the user's home. Copy the picture into one of them first.";
const UNREADABLE =
  "The file could not be read safely: it has to be a regular file with one name that nothing replaces meanwhile.";
const CHANGED = "The file changed while it was being read; try again.";
const ROOT_REPLACED =
  "That workspace's own folder was replaced by a link, so nothing is read through it.";
const LINK_LEAVES = "A link on that path leads outside the folder it was named in.";

export function insidePath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

/** Case and Unicode form do not tell two names apart on every file system. */
const folded = (value: string) => value.normalize("NFC").toLowerCase();
const insideFolded = (root: string, target: string) => insidePath(folded(root), folded(target));

async function resolved(target: string): Promise<string | null> {
  return fs.realpath(target).catch(() => null);
}

function checkedText(input: string): void {
  // oxlint-disable-next-line no-control-regex -- control characters are what is refused
  if (!input.trim() || input.length > 4096 || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new PictureRefusedError("Give the path of one picture file.");
  }
}

async function withResolved(locations: readonly string[]): Promise<string[]> {
  const real = await Promise.all(locations.map(resolved));
  return Array.from(new Set([...locations, ...real.flatMap((entry) => (entry ? [entry] : []))]));
}

/**
 * Orkestrator's data, the known places for keys and logins, and the worktrees
 * of projects this caller does not work with. Refused in every source, except
 * where the source itself lies inside one (a worktree under a profile's data).
 */
async function protectedLocations(
  context: CommandContext,
  projectIds: ReadonlySet<string>,
): Promise<string[]> {
  const home = os.homedir();
  const locations = [
    context.storage.getDataDir(),
    ...HOME_CREDENTIAL_PATHS.map((entry) => path.join(home, entry)),
  ];
  try {
    const roots = defaultRuntimeProfileRoots();
    locations.push(roots.productionDataDir, roots.developmentRoot);
  } catch {
    // This platform has no conventional data directory.
  }
  for (const environment of await context.storage.loadEnvironments()) {
    if (!projectIds.has(environment.projectId) && environment.worktreePath)
      locations.push(environment.worktreePath);
  }
  return withResolved(locations);
}

/**
 * A source's folder as it was registered: only macOS's own aliases are
 * resolved, so a link put in its place cannot make a protected location its own.
 */
function registeredRoot(root: string): string {
  const alias = process.platform === "darwin" && /^\/(?:var|tmp)(?=\/|$)/.test(root);
  return alias ? `/private${root}` : root;
}

function assertNotProtected(protectedRoots: readonly string[], root: string, target: string): void {
  for (const location of protectedRoots) {
    if (insideFolded(location, target) && !insideFolded(location, root))
      throw new PictureRefusedError(PROTECTED);
  }
}

/** Opens an already resolved path without following a link anywhere on it. */
async function readResolved(root: string, target: string): Promise<Buffer> {
  const stats = await fs.lstat(target).catch(() => null);
  if (!stats) throw new PictureRefusedError(NOT_FOUND);
  if (stats.isDirectory())
    throw new PictureRefusedError("That is a folder; name one picture file in it.");
  if (stats.size > MAX_PICTURE_SOURCE_BYTES) throw pictureSourceTooLarge();
  try {
    return await readReadableHostFile(
      target,
      [{ path: root, trustedParent: path.parse(root).root }],
      { maxBytes: MAX_PICTURE_SOURCE_BYTES },
    );
  } catch (error) {
    throw new PictureRefusedError(
      error instanceof Error && error.message.startsWith("File changed") ? CHANGED : UNREADABLE,
    );
  }
}

async function readBelow(
  root: string,
  input: string,
  protectedRoots: readonly string[],
  /** Throws when `root` is no longer the folder that was registered. */
  assertRoot?: () => void | Promise<void>,
): Promise<Buffer> {
  const checkRoot = async () => {
    try {
      await assertRoot?.();
    } catch {
      throw new PictureRefusedError(ROOT_REPLACED);
    }
  };
  // Again once it is resolved, so what was resolved is what was checked. A link
  // put there later is refused by the open, which follows none.
  await checkRoot();
  const realRoot = await resolved(root);
  await checkRoot();
  if (!realRoot) throw new PictureRefusedError("That workspace is not on this machine any more.");
  const named = path.resolve(root, input);
  if (!insidePath(root, named) && !insidePath(realRoot, named))
    throw new PictureRefusedError("That path is outside the workspace it was named in.");
  const registered = registeredRoot(root);
  assertNotProtected(protectedRoots, registered, named);
  const target = await resolved(named);
  if (!target) throw new PictureRefusedError(NOT_FOUND);
  if (!insidePath(realRoot, target)) throw new PictureRefusedError(LINK_LEAVES);
  if (
    path
      .relative(realRoot, target)
      .split(path.sep)
      .some((part) => folded(part) === ".git")
  )
    throw new PictureRefusedError("Git's own folder holds no pictures to show.");
  assertNotProtected(protectedRoots, registered, target);
  return readResolved(realRoot, target);
}

const CONTAINER_REFUSALS: ReadonlyArray<readonly [string, string]> = [
  [
    "Symbolic-link attachments are not allowed",
    "Links are not followed in a container; name the picture file itself.",
  ],
  ["File is outside the container workspace", "Only files under /workspace can be shown."],
  ["File changed while it was being read", CHANGED],
  ["File has more than one name", UNREADABLE],
];

async function readContainerPicture(
  environment: Environment,
  input: string,
  run: typeof runCommand,
): Promise<Buffer> {
  const { containerId, name, status } = environment;
  if (!containerId || status !== "running") {
    throw new PictureRefusedError(
      `${name} is not running, so its files cannot be read; start it, then try again.`,
    );
  }
  const target = path.posix.resolve("/workspace", input);
  if (!target.startsWith("/workspace/"))
    throw new PictureRefusedError("Only files under /workspace can be shown.");
  if (target.split("/").some((part) => folded(part) === ".git"))
    throw new PictureRefusedError("Git's own folder holds no pictures to show.");
  try {
    const { stdout } = await run(
      "docker",
      [
        "exec",
        containerId,
        "node",
        "-e",
        CONTAINER_SAFE_BASE64_READER,
        "--",
        "/workspace",
        target,
        String(MAX_PICTURE_SOURCE_BYTES),
        "single-name",
      ],
      { timeoutMs: 30_000, maxOutputBytes: Math.ceil(MAX_PICTURE_SOURCE_BYTES * 1.4) },
    );
    return Buffer.from(stdout.trim(), "base64");
  } catch (error) {
    const stderr = error instanceof CommandFailedError ? error.stderr : "";
    if (stderr.includes("exceeds the attachment size limit")) throw pictureSourceTooLarge();
    const known = CONTAINER_REFUSALS.find(([said]) => stderr.includes(said));
    throw new PictureRefusedError(
      known?.[1] ?? "There is no picture file that can be read at that path in the container.",
    );
  }
}

/** What a caller names on this machine: an environment of a project, or its checkout. */
export interface WorkspacePictureSource {
  projectId: string;
  environmentId?: string;
  path: string;
}

/** Reads a file of one environment, or of the project's checkout, on this machine. */
export async function readWorkspacePicture(
  context: CommandContext,
  source: WorkspacePictureSource,
  /** Runs `docker` for a container environment. */
  run: typeof runCommand = runCommand,
): Promise<Buffer> {
  checkedText(source.path);
  if (source.environmentId === undefined) {
    const project = await context.storage.getProject(source.projectId);
    if (!project?.localPath)
      throw new PictureRefusedError("This project has no checkout on that machine.");
    return readBelow(
      project.localPath,
      source.path,
      await protectedLocations(context, new Set([source.projectId])),
    );
  }
  const environment = await context.storage.getEnvironment(source.environmentId);
  if (!environment || environment.projectId !== source.projectId)
    throw new PictureRefusedError(
      "That environment does not exist or belongs to another project; check its ID, and name nodeId when it is on another machine.",
    );
  if (isProjectHomeEnvironment(environment))
    return readWorkspacePicture(context, { projectId: source.projectId, path: source.path });
  if (environment.environmentType !== "local")
    return readContainerPicture(environment, source.path, run);
  const { worktreePath } = environment;
  if (!worktreePath)
    throw new PictureRefusedError(`${environment.name} has no workspace yet; start it first.`);
  return readBelow(
    worktreePath,
    source.path,
    await protectedLocations(context, new Set([source.projectId])),
    () => assertWorktreePathUnlinked(worktreePath),
  );
}

/** The folders of ~/Library that hold the user's own synced files. */
const MAC_LIBRARY_DOCUMENTS = [
  "Library/Mobile Documents/com~apple~CloudDocs",
  "Library/CloudStorage",
];

/**
 * Reads a file elsewhere in the user's home on this machine.
 *
 * Refused, for the path as named and again once links are resolved: anything
 * outside the home; hidden files and folders; Orkestrator's data and the
 * folders its worktrees live in; the known places for keys and logins; and
 * application data (`~/Library` on macOS, except cloud drives, and `~/snap`).
 * The named path is refused before the disk is touched, so a refusal says
 * nothing about whether a protected file exists.
 */
async function readHomePicture(
  context: CommandContext,
  named: string,
  projectIds: ReadonlySet<string>,
): Promise<Buffer> {
  const home = os.homedir();
  const root = await fs.realpath(home);
  const protectedRoots = [
    ...(await protectedLocations(context, projectIds)),
    ...(await withResolved([
      path.join(home, RUNTIME_APP_SLUG),
      await resolveEnvironmentWorktreeRoot(context),
    ])),
  ];
  const check = (target: string) => {
    const base = [root, home].find((entry) => insidePath(entry, target));
    if (!base || root === path.parse(root).root) throw new PictureRefusedError(OUTSIDE_HOME);
    const relative = path.relative(base, target);
    const hidden = relative.split(path.sep).some((part) => part.startsWith("."));
    const appData =
      insideFolded("snap", relative) ||
      (process.platform === "darwin" &&
        insideFolded("Library", relative) &&
        !MAC_LIBRARY_DOCUMENTS.some((folder) => insideFolded(folder, relative)));
    if (hidden || appData) throw new PictureRefusedError(PROTECTED);
    assertNotProtected(protectedRoots, root, target);
  };
  check(named);
  const target = await resolved(named);
  if (!target) throw new PictureRefusedError(NOT_FOUND);
  check(target);
  return readResolved(root, target);
}

/** What one conversation may read on its own machine. */
export interface OwnMachinePictureAccess {
  /** Projects whose environments and checkouts it works with, by local id. */
  projectIds: ReadonlySet<string>;
  /** Why those projects are not known right now; a worktree is then refused with it. */
  projectsUnknown?: string;
  /** The project a relative path belongs to. */
  defaultProjectId?: string;
  /** Its own attachment directory. */
  attachments: string;
  /** Whether other folders in the home may be read, or why not; asked before each read. */
  home(): Promise<true | string>;
}

/**
 * Reads a file on the coordinator's own machine named by its path alone.
 *
 * The folder the path is written in decides its rules, the deepest one first:
 * the conversation's own attachments, a worktree, a checkout, then the rest of
 * the home. A path written inside a workspace whose link leaves it is refused
 * there and never tried again under the home's rules.
 */
export async function readOwnMachinePicture(
  context: CommandContext,
  access: OwnMachinePictureAccess,
  input: string,
): Promise<Buffer> {
  checkedText(input);
  if (/^~(?!\/|$)/.test(input)) throw new PictureRefusedError(OUTSIDE_HOME);
  const expanded = input.replace(/^~(?=\/|$)/, () => os.homedir());
  if (!path.isAbsolute(expanded)) {
    if (!access.defaultProjectId)
      throw new PictureRefusedError(
        "Give a path under ~, or name the project or environment the path belongs to.",
      );
    return readWorkspacePicture(context, { projectId: access.defaultProjectId, path: expanded });
  }
  const named = path.resolve(expanded);
  const sources: Array<{ root: string; read: () => Promise<Buffer> }> = [
    {
      root: access.attachments,
      read: () =>
        readBelow(access.attachments, named, [], () =>
          assertUnlinkedBelow(context.storage.getDataDir(), access.attachments),
        ),
    },
  ];
  for (const environment of await context.storage.loadEnvironments()) {
    if (!environment.worktreePath) continue;
    if (!access.projectIds.has(environment.projectId)) {
      if (access.projectsUnknown && insidePath(environment.worktreePath, named))
        throw new PictureRefusedError(access.projectsUnknown);
      continue;
    }
    sources.push({
      root: environment.worktreePath,
      read: () =>
        readWorkspacePicture(context, {
          projectId: environment.projectId,
          environmentId: environment.id,
          path: named,
        }),
    });
  }
  for (const projectId of access.projectIds) {
    const project = await context.storage.getProject(projectId);
    if (!project?.localPath) continue;
    sources.push({
      root: project.localPath,
      read: () => readWorkspacePicture(context, { projectId, path: named }),
    });
  }
  const deepest = (target: string, real: boolean) =>
    Promise.all(
      sources.map(async (source) => ({
        ...source,
        at: real ? await resolved(source.root) : source.root,
      })),
    ).then((entries) =>
      entries
        .filter((entry) => entry.at && insidePath(entry.at, target))
        .sort((a, b) => b.at!.length - a.at!.length)
        .at(0),
    );
  const source = (await deepest(named, false)) ?? (await deepest(named, true));
  if (source) return source.read();
  if (insidePath("/workspace", named) && !insidePath("/workspace", os.homedir()))
    throw new PictureRefusedError(
      "/workspace is inside a container; name its environmentId as well.",
    );
  const home = await access.home();
  if (home !== true) throw new PictureRefusedError(home);
  return readHomePicture(context, named, access.projectIds);
}
