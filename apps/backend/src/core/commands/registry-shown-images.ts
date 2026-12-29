import type { ResultOf } from "@orkestrator/protocol/contract/command";
import { showCoordinatorImagesCommand } from "@orkestrator/protocol/contract/domains/coordinator";
import { readNodeImageCommand } from "@orkestrator/protocol/contract/domains/node-files";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  coordinatorMainConversation,
  ORKESTRATOR_WORKSPACE_ID,
  readCoordinatorMachineFilter,
} from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import path from "node:path";
import { coordinatorCaller, homeDirectory, type CoordinatorCaller } from "../coordinator/index.js";
import {
  MAX_SHOWN_PICTURE_BYTES,
  PictureRefusedError,
  preparePicture,
  withPictureSlot,
  type ShownPicture,
} from "../picture-read.js";
import {
  readOwnMachinePicture,
  readWorkspacePicture,
  type OwnMachinePictureAccess,
  type WorkspacePictureSource,
} from "../picture-sources.js";
import {
  MAX_SHOWN_PICTURES_PER_CALL,
  saveShownPicture,
  shownPictureMarkdown,
} from "../shown-pictures.js";
import type { CommandContext } from "./context.js";
import { coordinatorNodeTarget } from "./registry-coordinator-nodes.js";
import type { CommandRegistrar, RegistryDependencies } from "./registry-types.js";

/**
 * Pictures a coordinator puts into its reply
 * (docs/architecture/coordinator.md, "Showing pictures").
 *
 * `show_coordinator_images` runs beside the conversation: it finds out where
 * each named file is, has it read there, and keeps a copy with the conversation.
 * `read_node_image` is the reading end on another machine, so the check that it
 * is a picture, and the reduction of a large one, happen before anything
 * crosses the link.
 */

const log = createLogger("coordinator");

const COULD_NOT_READ = "The picture could not be read or saved; try again.";
/** Files read at once, and how long one call keeps starting new ones. */
const PARALLEL = 3;
const START_WITHIN_MS = 30_000;
const MAX_FIELD_CHARS = 4096;

type ShownImageDependencies = Pick<RegistryDependencies, "runContainerFileCopyCommand">;
type NodeImage = ResultOf<typeof readNodeImageCommand>;
type Shown = ResultOf<typeof showCoordinatorImagesCommand>;

/** One entry of a call: what it asks for, or why that cannot be asked. */
interface AskedImage {
  /** What the answer calls it. */
  path: string;
  request: ImageRequest | PictureRefusedError;
}

interface ImageRequest {
  path: string;
  environmentId?: string;
  nodeId?: string;
  /** Orkestrator only: a project key from `list_visible_projects`. */
  project?: string;
  alt?: string;
}

/** A machine other than this one, already resolved to its copy of a project. */
interface RemoteMachine {
  name: string;
  projectId: string;
  read(args: { projectId: string; environmentId?: string; path: string }): Promise<unknown>;
}

/** What one conversation may name, and where that is. */
interface ImageAccess {
  own(): Promise<OwnMachinePictureAccess>;
  /** The other machine a request names, or `null` when it is on this one. */
  remote(request: ImageRequest): Promise<RemoteMachine | null>;
  /** This machine's id of the project a request belongs to. */
  localProject(request: ImageRequest): Promise<string>;
}

/** Only the count refuses the whole call; an entry that is wrong is refused by itself. */
function imageRequests(value: unknown): AskedImage[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SHOWN_PICTURES_PER_CALL)
    throw new Error(`Name 1 to ${MAX_SHOWN_PICTURES_PER_CALL} pictures.`);
  return value.map((entry: unknown) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const file = typeof record.path === "string" ? record.path.slice(0, MAX_FIELD_CHARS) : "";
    const refused = (reason: string): AskedImage => ({
      path: file,
      request: new PictureRefusedError(reason),
    });
    if (record.path === undefined) return refused("Each picture needs a path.");
    const request: ImageRequest = { path: file };
    for (const name of ["path", "environmentId", "nodeId", "project", "alt"] as const) {
      const field = record[name];
      if (field === undefined) continue;
      const blank = typeof field === "string" && !field.trim();
      // A picture without a description is named after its file.
      if (blank && name === "alt") continue;
      if (typeof field !== "string" || blank || field.length > MAX_FIELD_CHARS)
        return refused(`Expected ${name} to be a non-empty text.`);
      request[name] = field;
    }
    return { path: file, request };
  });
}

/** Answers the same promise for a key, a rejected one included. */
function once<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (key) => {
    let value = known.get(key);
    if (!value) known.set(key, (value = load(key)));
    return value;
  };
}

function refusedBy(error: unknown): PictureRefusedError {
  return error instanceof PictureRefusedError
    ? error
    : new PictureRefusedError(error instanceof Error ? error.message : COULD_NOT_READ);
}

/** The user's switch for this machine's home folder, read anew for every picture. */
async function homeAccess({ storage }: CommandContext): Promise<true | string> {
  return (
    (await storage.orkestratorHomeAccessAllowed()) ||
    "Home folder access is disabled on this machine in Coordinator settings."
  );
}

async function selfNodeId(context: CommandContext): Promise<string | null> {
  return context.nodes ? (await context.nodes.status()).nodeId : null;
}

function projectAccess(context: CommandContext, caller: CoordinatorCaller): ImageAccess {
  // A machine that cannot be reached is asked once per call, not once per file.
  const target = once((nodeId) =>
    coordinatorNodeTarget(context, caller, nodeId).catch((error: unknown) => {
      throw refusedBy(error);
    }),
  );
  return {
    own: async () => ({
      projectIds: new Set([caller.projectId]),
      defaultProjectId: caller.projectId,
      attachments: attachmentsOf(context, caller),
      home: () => homeAccess(context),
    }),
    localProject: async () => caller.projectId,
    remote: async ({ nodeId }) => {
      if (nodeId === undefined || nodeId === (await selfNodeId(context))) return null;
      const node = await target(nodeId);
      return {
        name: node.nodeName,
        projectId: node.projectId,
        read: (args) => node.call(readNodeImageCommand.name, args),
      };
    },
  };
}

function attachmentsOf(context: CommandContext, caller: CoordinatorCaller): string {
  return context.storage.coordinators.coordinatorAttachmentDirectory(
    caller.coordinatorId,
    caller.conversationId,
  );
}

const HOME_SIDE =
  "This side conversation sees only the home folder; ask in Orkestrator's main conversation for a project's pictures.";
const NOT_VISIBLE =
  "That is not in a project of the current project list; check list_visible_projects.";
const PROJECTS_UNKNOWN =
  "The project list could not be read, so no project's pictures can be shown now; try again.";

/**
 * Orkestrator: the projects its main conversation lists, as its machine filter
 * shows them, and the home folder of its own machine while the user allows it.
 */
async function orkestratorAccess(
  context: CommandContext,
  caller: CoordinatorCaller,
): Promise<ImageAccess> {
  const { storage, nodePortal } = context;
  const workspace = await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
  const main = workspace && coordinatorMainConversation(workspace);
  const isMain = main?.id === caller.conversationId;
  // Read once per call. A failure refuses projects' pictures one by one; an
  // ordinary home picture is still shown.
  const loadProjects = once(async () => {
    try {
      const summaries = isMain && nodePortal ? await nodePortal.summaries() : null;
      const directory =
        summaries && main
          ? homeDirectory(
              await storage.nodes.getPortalLayout(),
              summaries,
              await storage.loadProjects(),
              await storage.previewServices.getBackendProfile(),
              readCoordinatorMachineFilter(main.homeMachineFilter),
            )
          : [];
      const copies = directory.flatMap((entry) =>
        entry.copies.map(({ project }) => ({ key: entry.project.key, ...project.ref })),
      );
      return { summaries, directory, copies, selfId: summaries?.selfId };
    } catch (error) {
      log.warn("shown-image.projects-unknown", { error: formatLogError(error) });
      throw new PictureRefusedError(PROJECTS_UNKNOWN);
    }
  });
  const visibleProjects = () => loadProjects("");
  /** The visible copy a request names, by its environment or its project key. */
  const copyOf = async (request: ImageRequest) => {
    if (!isMain) throw new PictureRefusedError(HOME_SIDE);
    const { summaries, directory, copies, selfId } = await visibleProjects();
    const nodeId = request.nodeId ?? (request.environmentId ? selfId : undefined);
    const visible = copies.filter(
      (copy) =>
        (nodeId === undefined || copy.backendId === nodeId) &&
        (request.project === undefined || copy.key === request.project),
    );
    if (request.environmentId === undefined) {
      if (request.project === undefined)
        throw new PictureRefusedError(
          "Another machine's home folder is not a source for pictures; name a project or environment there.",
        );
      const chosen = directory.find((entry) => entry.project.key === request.project)?.project
        .coordinator;
      const copy =
        visible.find((entry) => entry.backendId === selfId) ??
        visible.find((entry) => entry.projectId === chosen?.projectId) ??
        visible[0];
      if (!copy) throw new PictureRefusedError(NOT_VISIBLE);
      return copy;
    }
    const owner =
      nodeId === selfId
        ? (await storage.getEnvironment(request.environmentId))?.projectId
        : summaries?.nodes
            .find((node) => node.nodeId === nodeId)
            ?.environments.find((entry) => entry.ref.environmentId === request.environmentId)
            ?.projectId;
    // A summary can miss an environment: one made just now, one past the
    // summary's limit, or any after a failed refresh. With the project named,
    // the machine itself checks that the environment belongs to it.
    const unlisted =
      owner === undefined && nodeId !== selfId && request.project !== undefined ? visible : [];
    const copy =
      visible.find((entry) => entry.projectId === owner) ??
      (unlisted.length === 1 ? unlisted[0] : undefined);
    if (!copy)
      throw new PictureRefusedError(
        `${NOT_VISIBLE} An environment on another machine needs its nodeId, and its project key too when it is new.`,
      );
    return copy;
  };
  return {
    own: async () => {
      const known = await visibleProjects().catch(() => null);
      return {
        projectIds: new Set(
          known?.copies
            .filter((copy) => copy.backendId === known.selfId)
            .map((copy) => copy.projectId),
        ),
        ...(known ? {} : { projectsUnknown: PROJECTS_UNKNOWN }),
        attachments: attachmentsOf(context, caller),
        home: async () =>
          context.nodes?.mode() === "leaf"
            ? "Use Orkestrator on the command node."
            : homeAccess(context),
      };
    },
    localProject: async (request) => (await copyOf(request)).projectId,
    remote: async (request) => {
      if (request.environmentId === undefined && request.project === undefined) {
        if (request.nodeId === undefined || request.nodeId === (await selfNodeId(context)))
          return null;
      }
      const copy = await copyOf(request);
      const { summaries, selfId } = await visibleProjects();
      if (copy.backendId === selfId || !nodePortal) return null;
      const name =
        summaries?.nodes.find((node) => node.nodeId === copy.backendId)?.view.displayName ??
        "That machine";
      return {
        name,
        projectId: copy.projectId,
        read: async (args) => {
          const routed = await nodePortal.invokeOnNode({
            nodeId: copy.backendId,
            command: readNodeImageCommand.name,
            args,
          });
          if (routed.outcome !== "ok")
            throw Object.assign(new Error("lost"), { code: "outcome-unknown" });
          return routed.result;
        },
      };
    },
  };
}

/** Has another machine read a file, and checks what it answers like any other file. */
async function readRemotePicture(
  remote: RemoteMachine,
  request: ImageRequest,
): Promise<ShownPicture> {
  let answer: NodeImage;
  try {
    answer = (await remote.read({
      projectId: remote.projectId,
      ...(request.environmentId === undefined ? {} : { environmentId: request.environmentId }),
      path: request.path,
    })) as NodeImage;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (
      code === "unknown-command" ||
      incompatibility(error, readNodeImageCommand.name)?.code === "unknown-command"
    )
      throw new PictureRefusedError(
        `Orkestrator on ${remote.name} is too old to show pictures from there; it must be updated first.`,
      );
    if (code === "outcome-unknown")
      throw new PictureRefusedError(
        `${remote.name} did not answer; try again when it is connected.`,
      );
    if (code === "node-unavailable")
      throw new PictureRefusedError(`${remote.name} is not connected; try again when it is.`);
    // Not a refusal: its text may name anything on that machine, so the caller
    // logs it and the coordinator gets the general sentence.
    throw error;
  }
  if (answer?.status === "refused" && typeof answer.reason === "string")
    throw new PictureRefusedError(answer.reason.slice(0, 500));
  if (
    answer?.status !== "ok" ||
    typeof answer.contentBase64 !== "string" ||
    answer.contentBase64.length > MAX_SHOWN_PICTURE_BYTES * 2
  )
    throw new PictureRefusedError(`${remote.name} sent an answer that cannot be used.`);
  const { contentBase64, note } = answer;
  const picture = await withPictureSlot(() => preparePicture(Buffer.from(contentBase64, "base64")));
  return typeof note === "string" ? { ...picture, note: note.slice(0, 500) } : picture;
}

async function readRequested(
  context: CommandContext,
  access: ImageAccess,
  request: ImageRequest,
  dependencies: ShownImageDependencies,
): Promise<ShownPicture> {
  const remote = await access.remote(request);
  if (remote) return readRemotePicture(remote, request);
  const inWorkspace = request.environmentId !== undefined || request.project !== undefined;
  const source: WorkspacePictureSource | null = inWorkspace
    ? {
        projectId: await access.localProject(request),
        ...(request.environmentId === undefined ? {} : { environmentId: request.environmentId }),
        path: request.path,
      }
    : null;
  if (source)
    return withPictureSlot(async () =>
      preparePicture(
        await readWorkspacePicture(context, source, dependencies.runContainerFileCopyCommand),
      ),
    );
  const own = await access.own();
  return withPictureSlot(async () =>
    preparePicture(await readOwnMachinePicture(context, own, request.path)),
  );
}

async function showImages(
  context: CommandContext,
  caller: CoordinatorCaller,
  asked: readonly AskedImage[],
  dependencies: ShownImageDependencies,
): Promise<Shown> {
  const access =
    caller.projectId === ORKESTRATOR_WORKSPACE_ID
      ? await orkestratorAccess(context, caller)
      : projectAccess(context, caller);
  const started = Date.now();
  const results: Array<Shown["images"][number] | Shown["refused"][number]> = [];
  const show = async (index: number, { path: named, request }: AskedImage) => {
    try {
      if (request instanceof PictureRefusedError) throw request;
      if (Date.now() - started > START_WITHIN_MS)
        throw new PictureRefusedError("The call ran out of time before this one; name it again.");
      const picture = await readRequested(context, access, request, dependencies);
      const file = await saveShownPicture(context.storage.coordinators, caller, picture);
      results[index] = {
        index,
        path: named,
        markdown: shownPictureMarkdown(file, request.alt ?? path.basename(request.path)),
        file,
        width: picture.width,
        height: picture.height,
        ...(picture.note === undefined ? {} : { note: picture.note }),
      };
    } catch (error) {
      if (!(error instanceof PictureRefusedError))
        log.warn("shown-image.failed", { error: formatLogError(error) });
      results[index] = {
        index,
        path: named,
        reason: error instanceof PictureRefusedError ? error.message : COULD_NOT_READ,
      };
    }
  };
  const queue = Array.from(asked.entries());
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await show(next[0], next[1]);
    }),
  );
  return {
    images: results.filter((entry) => "markdown" in entry),
    refused: results.filter((entry) => "reason" in entry),
  };
}

export function registerShownImageCommands(
  register: CommandRegistrar,
  dependencies: ShownImageDependencies,
): void {
  register(showCoordinatorImagesCommand, async (args, context) =>
    showImages(
      context,
      await coordinatorCaller(args.scope, context),
      imageRequests(args.images),
      dependencies,
    ),
  );

  register(readNodeImageCommand, async (args, context) => {
    try {
      const picture = await withPictureSlot(async () =>
        preparePicture(
          await readWorkspacePicture(context, args, dependencies.runContainerFileCopyCommand),
        ),
      );
      return {
        status: "ok" as const,
        contentBase64: picture.bytes.toString("base64"),
        ...(picture.note === undefined ? {} : { note: picture.note }),
      };
    } catch (error) {
      if (!(error instanceof PictureRefusedError)) throw error;
      return { status: "refused" as const, reason: error.message };
    }
  });
}
