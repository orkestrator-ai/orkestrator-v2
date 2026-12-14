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
  createdAt: "2026-12-01T00:00:00.000Z",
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
    // Nothing is left out silently: the snapshot names what the build lacks.
    expect(taskSnapshot.coordinatorBrief).toContain("ticket-0.png (unavailable)");
    expect(taskSnapshot.coordinatorBrief).toContain(
      `ticket-${MAX_ATTACHMENT_COUNT + 1}.png (over the build image budget)`,
    );
  });

  test("a launch bound to a revision refuses an unavailable ticket image", async () => {
    const context = contextWithImages(2, async (id) => {
      if (id === "1") throw new Error("unavailable");
      return "eA==";
    });
    await expect(
      coordinatorBuildTicket(context, task.projectId, {
        taskId: task.id,
        expectedRevision: task.createdAt,
      }),
    ).rejects.toThrow("A ticket image is unavailable");
  });

  test("a launch bound to a revision refuses ticket images over the build budget", async () => {
    const context = contextWithImages(MAX_ATTACHMENT_COUNT + 1, async () => "eA==");
    await expect(
      coordinatorBuildTicket(context, task.projectId, {
        taskId: task.id,
        expectedRevision: task.createdAt,
      }),
    ).rejects.toThrow("Ticket exceeds the build image budget");
  });

  test("a launch bound to a revision takes every ticket image", async () => {
    const context = contextWithImages(2, async () => "eA==");
    const { taskSnapshot } = await coordinatorBuildTicket(context, task.projectId, {
      taskId: task.id,
      expectedRevision: task.createdAt,
    });
    expect(taskSnapshot.images).toHaveLength(2);
    expect(taskSnapshot.coordinatorBrief ?? "").not.toContain("not included");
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
