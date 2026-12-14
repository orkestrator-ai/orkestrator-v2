/**
 * The Build button's launch: a ticket and only the choices the user made.
 *
 * The renderer's build launchers used to merge the saved Build defaults
 * themselves and send a complete `start_build_pipeline` request, while the
 * coordinator, the public `build.launch` action and the CLI had the backend
 * merge them (`buildPipelineInputWithDefaults`). The two merges drifted. Now
 * every launcher sends only its explicit overrides and this one path fills
 * the rest from the saved settings, so a build started from any client runs
 * the same workflow.
 *
 * Semantics (shared with the coordinator and `build.launch`):
 * - An explicit step replaces the saved one; a step that names no agent
 *   carries only instructions and keeps the saved selection.
 * - The build step's agent, when named, is the pipeline agent; otherwise
 *   `agentType`; otherwise the first enabled default agent.
 * - Explicit reviewers replace the saved Multi Review rows; otherwise the saved
 *   rows run, with an explicit review step replacing the first. The review
 *   step is always the first reviewer, so a one-reviewer pipeline cannot run
 *   a different model from the one the launcher showed.
 * - Preparation/consolidation is the explicit one, else the saved one when the
 *   pipeline fans out to more than one reviewer.
 * - A "When verified" choice (`deliveryPolicy`) is saved to a Kanban ticket here,
 *   because the ticket is what Build reads when Verify passes. A Linear or GitHub
 *   ticket has nowhere to hold one, so it stays on the pipeline.
 */
import {
  isStartBuildPipelineInput,
  type BuildPipeline,
  type StartBuildPipelineInput,
  type TaskSnapshot,
  type TaskSnapshotImage,
} from "@orkestrator/protocol/build-pipeline";
import {
  kanbanTaskBuildTicket,
  type BuildPipelineTicket,
} from "@orkestrator/protocol/build-pipeline-tickets";
import {
  normalizeTicketContent,
  TICKET_SECTION_LIMITS,
  type DeliveryPolicy,
} from "@orkestrator/protocol/ticket-sections";
import type { CommandContext } from "../commands/index.js";
import type { KanbanTask } from "../storage/index.js";
import { buildPipelineInputWithDefaults, savedLaunchSettings } from "../coordinator/index.js";
import {
  assertValidPromptImages,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  base64ByteLength,
} from "../prompt-attachments.js";
import { readKanbanImageData } from "../ticket-sync-images.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The start request with every omitted choice filled from the saved Build defaults. */
export async function buildPipelineStartWithSavedDefaults(
  args: unknown,
  context: Pick<CommandContext, "storage">,
): Promise<StartBuildPipelineInput> {
  if (!isRecord(args) || typeof args.projectId !== "string" || !args.projectId.trim()) {
    throw new Error("Invalid build pipeline start request");
  }
  const projectId = args.projectId;
  const input = buildPipelineInputWithDefaults(
    args,
    savedLaunchSettings(await context.storage.loadConfig(), projectId),
  );
  if (!isStartBuildPipelineInput(input) || input.projectId !== projectId) {
    throw new Error("Invalid build pipeline start request");
  }
  return input;
}

/**
 * What a build the coordinator starts on `taskId` quotes and links: the
 * ticket itself, as the Build button snapshots it.
 *
 * A pipeline updates its ticket (Verify's criterion results, status, PR URL and
 * state, the delivery policy's "too late" comment) only through
 * `source: { type: "kanban" }`, so a coordinator build carries one, exactly like
 * a Build button launch. A `taskId` that is not a ticket in the project is
 * refused rather than started unlinked: nothing could ever report back to it.
 *
 * The snapshot every stage quotes, Verify's criteria list included, is taken
 * from the stored ticket, never from the `taskSnapshot` the coordinator wrote.
 * A coordinator's copy was often a brief that only pointed at the ticket ("see
 * the ticket for the criteria"), which left Verify with no criteria to judge.
 * Additional coordinator guidance is kept alongside the ticket for context.
 */
export async function coordinatorBuildTicket(
  context: Pick<CommandContext, "storage" | "nodeCoordination" | "nodes">,
  projectId: string,
  input: {
    taskId: unknown;
    taskSnapshot?: TaskSnapshot;
    expectedRevision?: string;
    includeComments?: boolean;
  },
): Promise<
  Pick<BuildPipelineTicket, "source" | "taskSnapshot" | "namingPrompt"> & {
    taskTitle: string;
    deliveryPolicy?: DeliveryPolicy;
  }
> {
  const ticketId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  const task = ticketId ? await context.storage.kanban.getKanbanTask(ticketId) : null;
  if (!task || task.projectId !== projectId) {
    throw Object.assign(
      new Error(
        `taskId ${JSON.stringify(ticketId)} is not a ticket in this project. Create the ticket with create_ticket first, then call start_build_pipeline with its id.`,
      ),
      { code: "coordinator-build-ticket-required" },
    );
  }
  if (
    input.expectedRevision !== undefined &&
    input.expectedRevision !== (task.updatedAt ?? task.createdAt)
  )
    throw new Error("Ticket changed. Reload before building.");
  return freezeKanbanTicket(context, task, {
    ...input,
    coordinator: true,
    // A launch bound to a revision selected that ticket's images too.
    requireAllImages: input.expectedRevision !== undefined,
  });
}

export async function freezeKanbanTicket(
  context: Pick<CommandContext, "storage" | "nodeCoordination" | "nodes">,
  task: KanbanTask,
  input: {
    taskSnapshot?: TaskSnapshot;
    includeComments?: boolean;
    coordinator?: boolean;
    requireAllImages?: boolean;
  } = {},
) {
  const strict = !input.coordinator || input.requireAllImages === true;
  const build = kanbanTaskBuildTicket(task);
  if (input.includeComments === false) build.taskSnapshot.comments = [];
  const snapshot = build.taskSnapshot;
  snapshot.sourceRevision = task.updatedAt ?? task.createdAt;
  const content = normalizeTicketContent(task, { now: task.createdAt });
  snapshot.kind = content.kind;
  const criteria = content.sections.acceptanceCriteria ?? [];
  if (criteria.length > TICKET_SECTION_LIMITS.maxAcceptanceCriteria)
    throw new Error("Too many acceptance criteria to include in one build");
  snapshot.acceptanceCriteriaItems = criteria.map(({ id, text }) => ({ id, text }));

  const coordinator = input.coordinator ? input.taskSnapshot : undefined;
  if (coordinator) {
    const known = new Set(snapshot.comments.map((comment) => comment.text.trim()));
    for (const comment of coordinator.comments) {
      const text = comment.text.trim();
      if (!text || known.has(text)) continue;
      known.add(text);
      snapshot.comments.push({ text: comment.text });
    }
    const brief = coordinatorBrief(coordinator, snapshot);
    if (brief) snapshot.coordinatorBrief = brief;
  }

  let imageBytes = 0;
  const hasImageCapacity = () =>
    snapshot.images.length < MAX_ATTACHMENT_COUNT && imageBytes < MAX_TOTAL_ATTACHMENT_BYTES;
  const addImage = (image: TaskSnapshotImage): "added" | "duplicate" | "rejected" => {
    const size = base64ByteLength(image.data);
    if (
      size === 0 ||
      size > MAX_ATTACHMENT_BYTES ||
      imageBytes + size > MAX_TOTAL_ATTACHMENT_BYTES
    ) {
      return "rejected";
    }
    if (
      input.coordinator &&
      snapshot.images.some(
        ({ filename, data }) => filename === image.filename && data === image.data,
      )
    ) {
      return "duplicate";
    }
    snapshot.images.push(image);
    imageBytes += size;
    return "added";
  };
  // Read one image at a time. A synced image can require a node transfer.
  // An unbound coordinator launch keeps its bounded context by taking the
  // available images in order, and records each one it left out so no stage
  // mistakes the snapshot for the whole ticket. A direct launch, or a
  // coordinator launch bound to a revision, requires every image.
  const omitted: string[] = [];
  for (const { filename, id } of task.images ?? []) {
    let added: ReturnType<typeof addImage> = "rejected";
    if (hasImageCapacity()) {
      try {
        added = addImage({ filename, data: await readKanbanImageData(context, id) });
      } catch {
        if (strict)
          throw new Error("A ticket image is unavailable. Restore or remove it before building.");
        omitted.push(`${filename} (unavailable)`);
        continue;
      }
    }
    if (added === "rejected") {
      if (strict) throw new Error("Ticket exceeds the build image budget");
      omitted.push(`${filename} (over the build image budget)`);
    }
  }
  if (strict) assertValidPromptImages(snapshot.images);
  if (omitted.length) {
    const note = `Ticket images not included in this build: ${omitted.slice(0, 20).join(", ")}${omitted.length > 20 ? `, and ${omitted.length - 20} more` : ""}.`;
    snapshot.coordinatorBrief = snapshot.coordinatorBrief
      ? `${snapshot.coordinatorBrief}\n\n${note}`
      : note;
  }
  for (const image of coordinator?.images ?? []) {
    if (!hasImageCapacity()) break;
    addImage(image);
  }
  return {
    source: build.source,
    ...(task.sections?.delivery?.policy ? { deliveryPolicy: task.sections.delivery.policy } : {}),
    taskTitle: build.title,
    taskSnapshot: snapshot,
    namingPrompt: build.namingPrompt,
  };
}

// Bound each input independently so both can contribute. Even at JSON's worst
// case of six bytes per UTF-16 code unit, the brief fits the review byte budget.
const MAX_BRIEF_PART_LENGTH = 16_000;

/**
 * The coordinator's own description and criteria text, when they add to the
 * ticket's. Labelled so no stage mistakes it for the requirements: the ticket's
 * criteria are what Verify judges.
 */
function coordinatorBrief(coordinator: TaskSnapshot, ticket: TaskSnapshot): string {
  const ticketText = `${ticket.description}\n${ticket.acceptanceCriteria}`;
  const parts = [coordinator.description, coordinator.acceptanceCriteria]
    .map((part) => part.trim())
    .filter((part) => part && !ticketText.includes(part));
  if (parts.length === 0) return "";
  return [
    "Coordinator brief, written when this build was started. The ticket's description and acceptance criteria above are the requirements; this adds context only:",
    ...parts.map((part) => {
      if (part.length <= MAX_BRIEF_PART_LENGTH) return part;
      // A Unicode character may straddle the cut.
      return `${part.slice(0, MAX_BRIEF_PART_LENGTH).replace(/[\uD800-\uDBFF]$/u, "")}\n[Coordinator text truncated]`;
    }),
  ].join("\n\n");
}

/**
 * Saves a launch's delivery policy on its ticket, keeping the delivery note,
 * and returns the ticket as it now reads. Unchanged if it already has it, so a
 * launch never rewrites a ticket's text for a choice the user did not change.
 */
export async function saveTicketDeliveryPolicy(
  storage: CommandContext["storage"],
  task: KanbanTask,
  policy: DeliveryPolicy,
): Promise<KanbanTask> {
  const delivery = task.sections?.delivery;
  if (delivery?.policy === policy) return task;
  return storage.kanban.updateKanbanTask(
    task.id,
    {
      sections: { delivery: { ...delivery, policy } },
    },
    task.projectId,
    { notifyDeliveryPolicyChange: false, expectedRevision: task.updatedAt ?? task.createdAt },
  );
}

/**
 * A Kanban launch's start request with its policy saved on the ticket first.
 * The snapshot follows the ticket's new text, so the run's Ticket node does not
 * read as edited since launch by the launch itself.
 */
async function withTicketDeliveryPolicy(
  input: StartBuildPipelineInput,
  storage: CommandContext["storage"],
): Promise<StartBuildPipelineInput> {
  if (!input.deliveryPolicy || input.source?.type !== "kanban") return input;
  const task = await storage.kanban.getKanbanTask(input.source.taskId);
  if (!task || task.projectId !== input.projectId) return input;
  const saved = await saveTicketDeliveryPolicy(storage, task, input.deliveryPolicy);
  const snapshot = input.taskSnapshot;
  return {
    ...input,
    taskSnapshot: {
      ...snapshot,
      ...(snapshot.description === task.description ? { description: saved.description } : {}),
      ...(snapshot.acceptanceCriteria === task.acceptanceCriteria
        ? { acceptanceCriteria: saved.acceptanceCriteria }
        : {}),
    },
  };
}

/** `launch_build_pipeline`: fill the saved defaults, then start (idempotent by admission key). */
export async function launchBuildPipeline(
  args: unknown,
  context: Pick<CommandContext, "storage" | "buildPipelines">,
  ticketOperationId?: string,
): Promise<BuildPipeline> {
  if (!context.buildPipelines) throw new Error("Build pipeline supervisor is unavailable");
  const input = await buildPipelineStartWithSavedDefaults(args, context);
  const prepared = await withTicketDeliveryPolicy(input, context.storage);
  return ticketOperationId
    ? context.buildPipelines.start(prepared, undefined, ticketOperationId)
    : context.buildPipelines.start(prepared);
}
