import { describe, expect, test } from "bun:test";
import type { CommandContext } from "../commands/context.js";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../prompt-attachments.js";
import { coordinatorBuildTicket } from "./launch.js";

const task = {
  id: "task-1",
  projectId: "project-1",
  title: "Ticket",
  description: "",
  acceptanceCriteria: "",
  comments: [],
};

function contextWithImages(count: number, readImage: (id: string) => Promise<string>) {
  return {
    storage: {
      kanban: {
        getKanbanTask: async () => ({
          ...task,
          images: Array.from({ length: count }, (_, index) => ({
            id: String(index),
            filename: `ticket-${index}.png`,
          })),
        }),
        getKanbanImageData: readImage,
      },
    },
  } as unknown as CommandContext;
}

describe("coordinator build image budget", () => {
  test("loads ticket images in order and stops reading when the count limit is reached", async () => {
    const reads: string[] = [];
    let inFlight = 0;
    let peakReads = 0;
    const context = contextWithImages(200, async (id) => {
      reads.push(id);
      peakReads = Math.max(peakReads, ++inFlight);
      await Promise.resolve();
      inFlight--;
      if (id === "0") throw new Error("unavailable");
      return "eA==";
    });
    const { taskSnapshot } = await coordinatorBuildTicket(context, task.projectId, {
      taskId: task.id,
      taskSnapshot: { ...task, images: [{ filename: "coordinator.png", data: "eQ==" }] },
    });
    expect(peakReads).toBe(1);
    expect(reads).toEqual(Array.from({ length: MAX_ATTACHMENT_COUNT + 1 }, (_, i) => String(i)));
    expect(taskSnapshot.images.map(({ filename }) => filename)).toEqual(
      Array.from({ length: MAX_ATTACHMENT_COUNT }, (_, i) => `ticket-${i + 1}.png`),
    );
  });

  test("stops reading at the byte limit even when image slots remain", async () => {
    const data = Buffer.alloc(MAX_ATTACHMENT_BYTES).toString("base64");
    const reads: string[] = [];
    const context = contextWithImages(20, async (id) => {
      reads.push(id);
      return data;
    });
    const { taskSnapshot } = await coordinatorBuildTicket(context, task.projectId, {
      taskId: task.id,
    });
    const fits = MAX_TOTAL_ATTACHMENT_BYTES / MAX_ATTACHMENT_BYTES;
    expect(reads).toHaveLength(fits);
    expect(taskSnapshot.images).toHaveLength(fits);
  });

  test("adds coordinator images after ticket images and skips only identical entries", async () => {
    const context = contextWithImages(1, async () => "eA==");
    const { taskSnapshot } = await coordinatorBuildTicket(context, task.projectId, {
      taskId: task.id,
      taskSnapshot: {
        ...task,
        images: [
          { filename: "ticket-0.png", data: "eA==" },
          { filename: "ticket-0.png", data: "eQ==" },
          { filename: "coordinator.png", data: "eg==" },
        ],
      },
    });
    expect(taskSnapshot.images).toEqual([
      { filename: "ticket-0.png", data: "eA==" },
      { filename: "ticket-0.png", data: "eQ==" },
      { filename: "coordinator.png", data: "eg==" },
    ]);
  });
});
