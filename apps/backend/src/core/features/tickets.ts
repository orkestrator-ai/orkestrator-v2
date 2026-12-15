import { createHash } from "node:crypto";
import type { FeaturePlan, StorageService } from "../storage/index.js";
import type { TicketSectionsPatch } from "@orkestrator/protocol/ticket-sections";
import { isActiveFeaturePlanningPhase } from "@orkestrator/protocol/feature-planning";

type Story = FeaturePlan["stories"][number];

function requestKey(featureId: string, storyId: string) {
  return (
    "story-" +
    createHash("sha256")
      .update(JSON.stringify([featureId, storyId]))
      .digest("hex")
  );
}

/**
 * The ticket sections a story owns: its summary and its acceptance criteria.
 *
 * A story is written as structured sections, never as ticket text, so neither
 * the model's description nor a refinement can set a delivery policy, checks
 * or any other section by writing a heading. Patching only these two keys
 * also leaves every section a person added on the board as it is.
 */
function storySections(story: Story): TicketSectionsPatch {
  // A `## Heading` line would start a new section when the ticket is next
  // parsed (`ticket-sections.ts`), so model text could still reach the
  // delivery section that way. Escaped, it renders as the same text.
  const summary = story.description.replace(/^##(?!#)(?=[ \t])/gm, "\\##");
  return {
    summary: summary.trim() ? summary : null,
    acceptanceCriteria: story.acceptanceCriteria.length ? story.acceptanceCriteria : null,
  };
}

/**
 * Materialize a batch after its story ids have been committed. A restart or
 * simultaneous conversion finds the original tickets, even after board edits.
 *
 * A manual conversion (no `operationId`) also relinks a story whose ticket was
 * deleted from the board: the stable request key recreates it.
 */
export async function linkFeatureTickets(
  storage: StorageService,
  featureId: string,
  operationId?: string,
) {
  const board = storage.kanban;
  const plan = await board.getFeaturePlan(featureId);
  if (!plan) throw new Error("Feature no longer exists");
  if (!operationId && plan.planning && isActiveFeaturePlanningPhase(plan.planning.phase))
    throw new Error("Wait for planning to finish before converting stories");
  const links = new Map<string, string>();
  const replacing = new Set<string>();
  for (const story of plan.stories) {
    if (operationId) {
      if (story.ticketId || !story.pendingTicket) continue;
    } else if (story.ticketId) {
      if (await board.getKanbanTask(story.ticketId, plan.projectId)) continue;
      replacing.add(story.ticketId);
    }
    const requestId = requestKey(featureId, story.id);
    const task =
      (await board.findKanbanTaskByRequestId(plan.projectId, requestId)) ??
      (await board.addKanbanTask(plan.projectId, story.title, undefined, {
        requestId,
        sections: storySections(story),
      }));
    links.set(story.id, task.id);
  }
  return links.size ? board.linkStoryTickets(featureId, links, { operationId, replacing }) : plan;
}

/**
 * Reads a story's linked ticket into `story` (title, summary, criteria) and
 * returns its version, or `"missing"` when the ticket was removed from the
 * board. Only the summary is the story's description: the ticket's other
 * sections belong to the ticket and are never written back from a story.
 */
export async function readStoryTicket(
  storage: StorageService,
  projectId: string,
  story: Story,
): Promise<string | "missing" | undefined> {
  if (!story.ticketId) return undefined;
  const task = await storage.kanban.getKanbanTask(story.ticketId, projectId);
  if (!task) return "missing";
  story.title = task.title;
  story.description = task.sections?.summary ?? "";
  story.acceptanceCriteria = task.sections?.acceptanceCriteria?.map((item) => item.text) ?? [];
  return task.updatedAt ?? task.createdAt;
}

/**
 * Writes a refined story back to its ticket, if the ticket is still at
 * `expected` (the version the refinement was dispatched against). Only the
 * title, summary and criteria change.
 */
export async function writeStoryTicket(
  storage: StorageService,
  plan: FeaturePlan,
  story: Story,
  expected: string,
) {
  if (!story.ticketId) return;
  await storage.kanban.updateKanbanTask(
    story.ticketId,
    { title: story.title, sections: storySections(story) },
    plan.projectId,
    { expectedStoryVersion: expected },
  );
}
