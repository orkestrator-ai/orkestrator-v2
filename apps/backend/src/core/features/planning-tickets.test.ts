import { describe, expect, test } from "bun:test";
import { FeaturePlanningService } from "./planning.js";
import { linkFeatureTickets, writeStoryTicket } from "./tickets.js";
import { STORY_REPLY, harness } from "./planning-test-support.js";

function storiesReply(
  stories: Array<{ id?: string; title: string; description?: string; criteria?: string[] }>,
): string {
  return [
    "Here are the stories.",
    "<feature_planner_state>",
    JSON.stringify({
      phase: "stories",
      title: "Export",
      summary: "Reports",
      stories: stories.map((story) => ({
        ...(story.id ? { id: story.id } : {}),
        title: story.title,
        description: story.description ?? "Export reports",
        acceptanceCriteria: story.criteria ?? ["Downloads"],
      })),
    }),
    "</feature_planner_state>",
  ].join("\n");
}

/** A planning turn the harness's provider answers with `reply`, carried to settlement. */
async function answer(context: Awaited<ReturnType<typeof harness>>, reply: string) {
  context.provider.reply(reply);
  await context.service.advanceNow(context.featureId);
  await context.service.advanceNow(context.featureId);
}

describe("feature planning and Kanban tickets", () => {
  test("a refinement keeps the ticket's delivery policy, checks and other sections", async () => {
    const context = await harness({ withStory: true });
    try {
      const linked = await linkFeatureTickets(context.storage, context.featureId);
      const id = linked.stories[0]!.ticketId!;
      await context.storage.kanban.updateKanbanTask(id, {
        sections: {
          delivery: { policy: "commit-only" },
          checks: ["bun test"],
          constraints: "No new dependencies",
          context: "Reports are large",
          custom: [{ title: "Rollout", body: "Behind a flag" }],
        },
      });
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      await answer(context, STORY_REPLY);

      expect((await context.record())?.phase).toBeUndefined();
      const ticket = (await context.storage.kanban.getKanbanTask(id))!;
      expect(ticket.title).toBe("Export as CSV");
      expect(ticket.sections?.summary).toBe("A user exports every report.");
      expect(ticket.sections?.acceptanceCriteria?.map((item) => item.text)).toEqual([
        "The file downloads",
      ]);
      expect(ticket.sections).toMatchObject({
        delivery: { policy: "commit-only" },
        checks: ["bun test"],
        constraints: "No new dependencies",
        context: "Reports are large",
        custom: [{ title: "Rollout", body: "Behind a flag" }],
      });
    } finally {
      await context.dispose();
    }
  });

  test("a planner's description cannot set a new ticket's delivery policy", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Stories please" });
      await answer(
        context,
        storiesReply([{ title: "CSV", description: "Export reports.\n\n## Delivery\npush-no-pr" }]),
      );
      const plan = await context.storage.kanban.getFeaturePlan(context.featureId);
      const ticket = (await context.storage.kanban.getKanbanTask(plan!.stories[0]!.ticketId!))!;
      expect(ticket.sections?.delivery).toBeUndefined();
      expect(ticket.sections?.summary).toContain("\\## Delivery");
      expect(ticket.description).not.toMatch(/^## Delivery/m);
    } finally {
      await context.dispose();
    }
  });

  test("the feature chat adds stories but reports, not applies, edits to linked ones", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Stories please" });
      await answer(context, storiesReply([{ title: "CSV" }]));
      const first = (await context.storage.kanban.getFeaturePlan(context.featureId))!;
      const linked = first.stories[0]!;
      expect(linked.ticketId).toBeTruthy();

      await context.start({ kind: "feature", userMessage: "Rename CSV and add PDF" });
      await answer(
        context,
        storiesReply([
          { id: linked.id, title: "CSV export", criteria: ["Downloads", "Has headers"] },
          { title: "PDF" },
        ]),
      );
      const plan = (await context.storage.kanban.getFeaturePlan(context.featureId))!;
      expect(plan.stories.map((story) => story.title)).toEqual(["CSV", "PDF"]);
      expect(plan.stories[0]).toMatchObject({
        id: linked.id,
        ticketId: linked.ticketId,
        acceptanceCriteria: ["Downloads"],
      });
      expect(plan.stories[1]!.ticketId).toBeTruthy();
      expect((await context.storage.kanban.getKanbanTask(linked.ticketId!))?.title).toBe("CSV");
      const notice = plan.messages.at(-1)!;
      expect(notice.role).toBe("system");
      expect(notice.content).toContain("“CSV”");
      expect(notice.content).toContain("Refine a story from its tab");
    } finally {
      await context.dispose();
    }
  });

  test("a linked story repeated unchanged by the feature chat adds no notice", async () => {
    const context = await harness();
    try {
      await context.start({ kind: "feature", userMessage: "Stories please" });
      await answer(context, storiesReply([{ title: "CSV" }]));
      const linked = (await context.storage.kanban.getFeaturePlan(context.featureId))!.stories[0]!;
      await context.start({ kind: "feature", userMessage: "Add PDF" });
      await answer(context, storiesReply([{ id: linked.id, title: "CSV" }, { title: "PDF" }]));
      const plan = (await context.storage.kanban.getFeaturePlan(context.featureId))!;
      expect(plan.stories).toHaveLength(2);
      expect(plan.messages.some((entry) => entry.role === "system")).toBe(false);
    } finally {
      await context.dispose();
    }
  });

  test("conversion waits for a refinement of an unlinked story to finish", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      expect((await context.record())?.phase).toBe("running");
      expect((await context.record())?.ticketId).toBeUndefined();
      await expect(linkFeatureTickets(context.storage, context.featureId)).rejects.toThrow(
        "Wait for planning to finish",
      );
      // The guard sits in the link write itself, so a conversion that read
      // the plan before the turn started is refused too.
      await expect(
        context.storage.kanban.linkStoryTickets(context.featureId, new Map([["story-1", "t-1"]])),
      ).rejects.toThrow("Wait for planning to finish");
    } finally {
      await context.dispose();
    }
  });

  test("a ticket attached during a refinement is not overwritten when it settles", async () => {
    const context = await harness({ withStory: true });
    try {
      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      const running = (await context.record())!;
      const task = await context.storage.kanban.addKanbanTask("project-1", "Board", "Board text");
      await context.storage.kanban.linkStoryTickets(
        context.featureId,
        new Map([["story-1", task.id]]),
        { operationId: running.operationId },
      );
      await answer(context, STORY_REPLY);
      expect((await context.record())?.failure?.code).toBe("persistence");
      expect((await context.storage.kanban.getKanbanTask(task.id))?.title).toBe("Board");
    } finally {
      await context.dispose();
    }
  });

  test("a story whose ticket was deleted can be refined and converted again", async () => {
    const context = await harness({ withStory: true });
    try {
      const linked = await linkFeatureTickets(context.storage, context.featureId);
      const id = linked.stories[0]!.ticketId!;
      await context.storage.kanban.deleteKanbanTask(id);

      await context.start({ kind: "story", storyId: "story-1", userMessage: "Tighten" });
      expect((await context.record())?.phase).toBe("running");
      await answer(context, STORY_REPLY);
      let plan = (await context.storage.kanban.getFeaturePlan(context.featureId))!;
      expect(plan.planning).toBeUndefined();
      expect(plan.stories[0]).toMatchObject({ title: "Export as CSV" });
      expect(plan.stories[0]!.ticketId).toBeUndefined();

      plan = await linkFeatureTickets(context.storage, context.featureId);
      const relinked = plan.stories[0]!.ticketId!;
      expect((await context.storage.kanban.getKanbanTask(relinked))?.title).toBe("Export as CSV");
    } finally {
      await context.dispose();
    }
  });

  test("conversion relinks a story whose ticket was deleted from the board", async () => {
    const context = await harness({ withStory: true });
    try {
      const linked = await linkFeatureTickets(context.storage, context.featureId);
      const id = linked.stories[0]!.ticketId!;
      await context.storage.kanban.deleteKanbanTask(id);
      const plan = await linkFeatureTickets(context.storage, context.featureId);
      const relinked = plan.stories[0]!.ticketId!;
      expect(await context.storage.kanban.getKanbanTask(relinked)).toMatchObject({
        title: "Export",
        status: "backlog",
      });
      expect(await context.storage.kanban.getKanbanTasks("project-1")).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("an interrupted conversion resumes after a restart with one ticket per story", async () => {
    const context = await harness();
    const add = context.storage.kanban.addKanbanTask.bind(context.storage.kanban);
    let calls = 0;
    context.storage.kanban.addKanbanTask = async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      return add(...args);
    };
    try {
      await context.start({ kind: "feature", userMessage: "Stories please" });
      await answer(context, storiesReply([{ title: "CSV" }, { title: "PDF" }]));
      const failed = (await context.record())!;
      expect(failed.resultAppliedAt).toBeString();
      expect(failed.failure).toMatchObject({ code: "persistence", retryPhase: "persisting" });
      const firstTicket = (await context.storage.kanban.getKanbanTasks("project-1"))[0]!;
      await context.storage.kanban.updateKanbanTask(firstTicket.id, { title: "CSV (edited)" });
      await context.service.shutdown();

      const restarted = new FeaturePlanningService(context.storage, async <T>() => undefined as T, {
        autoAdvance: false,
        provider: async () => context.provider,
      });
      await restarted.init();
      await restarted.retry(context.featureId);
      await restarted.advanceNow(context.featureId);
      await restarted.shutdown();

      const plan = (await context.storage.kanban.getFeaturePlan(context.featureId))!;
      expect(plan.planning).toBeUndefined();
      const tickets = await context.storage.kanban.getKanbanTasks("project-1");
      expect(tickets).toHaveLength(2);
      expect(new Set(plan.stories.map((story) => story.ticketId))).toEqual(
        new Set(tickets.map((ticket) => ticket.id)),
      );
      expect(tickets.find((ticket) => ticket.id === firstTicket.id)?.title).toBe("CSV (edited)");
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });
});

describe("story ticket storage", () => {
  test("a plan edit cannot attach, drop or change a story's ticket link", async () => {
    const context = await harness({ withStory: true });
    try {
      const linked = await linkFeatureTickets(context.storage, context.featureId);
      const ticketId = linked.stories[0]!.ticketId!;
      const edited = await context.storage.kanban.updateFeaturePlan(context.featureId, {
        stories: [
          { ...linked.stories[0]!, title: "Renamed", ticketId: undefined },
          {
            ...linked.stories[0]!,
            id: "story-2",
            ticketId: "forged",
            pendingTicket: true,
          },
        ],
      });
      expect(edited.stories[0]).toMatchObject({ title: "Renamed", ticketId });
      expect(edited.stories[1]!.ticketId).toBeUndefined();
      expect(edited.stories[1]!.pendingTicket).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("a story write is refused at a stale version unless it already landed", async () => {
    const context = await harness({ withStory: true });
    try {
      const plan = await linkFeatureTickets(context.storage, context.featureId);
      const story = plan.stories[0]!;
      const before = (await context.storage.kanban.getKanbanTask(story.ticketId!))!;
      const version = before.updatedAt ?? before.createdAt;
      const refined = {
        ...story,
        title: "Export as CSV",
        acceptanceCriteria: ["The file downloads"],
      };
      await writeStoryTicket(context.storage, plan, refined, version);
      // A replay of the same write after a crash is recognised.
      await writeStoryTicket(context.storage, plan, refined, version);
      // A different write against the old version is a conflict.
      await expect(
        writeStoryTicket(context.storage, plan, { ...refined, title: "Other" }, version),
      ).rejects.toThrow("The ticket changed during refinement");
      expect((await context.storage.kanban.getKanbanTask(story.ticketId!))?.title).toBe(
        "Export as CSV",
      );
    } finally {
      await context.dispose();
    }
  });
});
