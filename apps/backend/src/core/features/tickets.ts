import { createHash } from "node:crypto";
import type { FeaturePlan, StorageService } from "../storage/index.js";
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

/** Materialize a batch after its story ids have been committed. A restart or
 * simultaneous conversion finds the original tickets, even after board edits. */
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
  for (const story of plan.stories) {
    if (story.ticketId || (operationId && !story.pendingTicket)) continue;
    const requestId = requestKey(featureId, story.id);
    const task =
      (await board.findKanbanTaskByRequestId(plan.projectId, requestId)) ??
      (await board.addKanbanTask(plan.projectId, story.title, story.description, {
        requestId,
        acceptanceCriteria: criteria(story),
      }));
    links.set(story.id, task.id);
  }
  return links.size ? board.linkStoryTickets(featureId, links, operationId) : plan;
}

function criteria(story: Story) {
  return story.acceptanceCriteria.map((text) => "- " + text).join("\n");
}

export async function readStoryTicket(storage: StorageService, projectId: string, story: Story) {
  if (!story.ticketId) return;
  const task = await storage.kanban.getKanbanTask(story.ticketId, projectId);
  if (!task) throw new Error("This story’s Kanban ticket was removed.");
  story.title = task.title;
  story.description = task.description;
  story.acceptanceCriteria = task.sections?.acceptanceCriteria?.map((item) => item.text) ?? [];
  return task.updatedAt ?? task.createdAt;
}

export async function writeStoryTicket(
  storage: StorageService,
  plan: FeaturePlan,
  story: Story,
  expected?: string,
) {
  if (!story.ticketId) return;
  await storage.kanban.updateKanbanTask(
    story.ticketId,
    { title: story.title, description: story.description, acceptanceCriteria: criteria(story) },
    plan.projectId,
    { expectedStoryVersion: expected },
  );
}
