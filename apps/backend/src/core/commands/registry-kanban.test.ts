import { normalizeKanbanTask } from "../storage/kanban-board.js";
import { registrarFrom } from "./registry-contracts.js";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandHandler } from "./context.js";
import type { RegistryDependencies } from "./registry-types.js";
import { registerKanbanCommands } from "./registry-kanban.js";
import { withTemporaryStorage } from "../storage/test-support.js";
import { StorageService } from "../storage/service.js";

const commands = new Map<string, CommandHandler>();
registerKanbanCommands(
  registrarFrom((name, handler) => commands.set(name, handler)),
  {} as RegistryDependencies,
);
const check = {
  status: "passed",
  evidence: "Checked",
  checkedAt: "2026-10-28T00:00:00Z",
  source: "verify",
} as const;
const entry = { id: "ac-1", text: "Criterion", check };

describe("Kanban content commands", () => {
  test("priority defaults to Medium and survives unrelated changes without rewriting the body", async () => {
    await withTemporaryStorage(async (storage) => {
      const context = { storage } as never;
      const create = commands.get("add_kanban_task")!;
      const update = commands.get("update_kanban_task")!;
      const input = {
        projectId: "project-1",
        title: "Report",
        description: "Keep this",
        requestId: "priority",
      };
      const task = (await create(input, context)) as Awaited<
        ReturnType<typeof storage.kanban.addKanbanTask>
      >;
      expect(task.priority).toBe("medium");
      const { priority: _priority, ...legacy } = task;
      expect(normalizeKanbanTask(legacy).priority).toBe("medium");
      await expect(
        Promise.resolve().then(() => create({ ...input, priority: "high" }, context)),
      ).rejects.toThrow("different arguments");
      const { id: taskId } = task;
      for (const priority of ["critical", "very-high", "high", "medium", "low", "very-low"]) {
        expect(await update({ taskId, priority }, context)).toMatchObject({
          priority,
          sections: task.sections,
          order: task.order,
        });
      }
      expect(await update({ taskId, title: "Revised" }, context)).toMatchObject({
        priority: "very-low",
      });
      for (const priority of [null, "urgent", 1, ""]) {
        await expect(
          Promise.resolve().then(() => update({ taskId, priority }, context)),
        ).rejects.toThrow();
      }
      expect(await storage.kanban.getKanbanTask(taskId)).toMatchObject({
        priority: "very-low",
        description: "Keep this",
      });
      expect(
        await create({ ...input, requestId: "another", priority: "critical" }, context),
      ).toMatchObject({ priority: "critical" });
    });
  });

  test.each([
    ["oversized array", { taskId: "task", checks: Array(101).fill(entry) }],
    ["missing array", { taskId: "task" }],
    ["null item", { taskId: "task", checks: [null] }],
    ["unknown item field", { taskId: "task", checks: [{ ...entry, extra: true }] }],
    [
      "unknown check field",
      { taskId: "task", checks: [{ ...entry, check: { ...check, extra: true } }] },
    ],
    ["blank id", { taskId: "task", checks: [{ ...entry, id: " " }] }],
    ["invalid text", { taskId: "task", checks: [{ ...entry, text: 1 }] }],
    [
      "invalid status",
      { taskId: "task", checks: [{ ...entry, check: { ...check, status: "maybe" } }] },
    ],
    ["missing evidence", { taskId: "task", checks: [{ ...entry, check: { status: "passed" } }] }],
    [
      "malformed commit",
      { taskId: "task", checks: [{ ...entry, check: { ...check, commit: "abc1234" } }] },
    ],
    [
      "non-boolean uncommittedChanges",
      { taskId: "task", checks: [{ ...entry, check: { ...check, uncommittedChanges: "yes" } }] },
    ],
    [
      "oversized evidence",
      { taskId: "task", checks: [{ ...entry, check: { ...check, evidence: "x".repeat(2001) } }] },
    ],
  ])("rejects %s before writing storage", async (_name, args) => {
    await expect(
      Promise.resolve().then(() =>
        commands.get("record_kanban_criteria_checks")!(args, {} as never),
      ),
    ).rejects.toThrow();
  });

  test("markdown-only create persists content, and a valid check writes back", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kanban-command-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    try {
      const task = (await commands.get("add_kanban_task")!(
        {
          projectId: "project-1",
          title: "T",
          markdown: "Summary\n\n## Acceptance criteria\n\n- Criterion",
        },
        { storage } as never,
      )) as Awaited<ReturnType<typeof storage.kanban.addKanbanTask>>;
      expect(task.description).toBe("Summary");
      expect(task.acceptanceCriteria).toBe("- Criterion");
      expect(task.sections).toEqual({
        summary: "Summary",
        acceptanceCriteria: [{ id: "ac-1", text: "Criterion" }],
      });
      // A defined command drops an unknown argument key (plan item 7008) instead of refusing it.
      await commands.get("record_kanban_criteria_checks")!(
        { taskId: task.id, checks: [entry], extra: true },
        { storage } as never,
      );
      expect(
        (await storage.kanban.getKanbanTask(task.id))?.sections?.acceptanceCriteria?.[0]?.check,
      ).toEqual(check);
      // The commit Verify judged, and a dirty worktree, are stored with it.
      const judged = { ...check, commit: "a".repeat(40), uncommittedChanges: true };
      await commands.get("record_kanban_criteria_checks")!(
        { taskId: task.id, checks: [{ ...entry, check: judged }] },
        { storage } as never,
      );
      expect(
        (await storage.kanban.getKanbanTask(task.id))?.sections?.acceptanceCriteria?.[0]?.check,
      ).toEqual(judged);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("keeps the handlers' wording for a missing or mistyped argument", () => {
    expect(() => commands.get("get_kanban_tasks")!({}, {} as never)).toThrow(
      "Expected projectId to be a string",
    );
    expect(() => commands.get("delete_kanban_task")!({ taskId: 7 }, {} as never)).toThrow(
      "Expected taskId to be a string",
    );
    expect(() =>
      commands.get("start_feature_planning")!({ featureId: "f", kind: "feature" }, {} as never),
    ).toThrow("Expected userMessage to be a string");
  });
});

test("terminal status updates preserve done under storage's lease, while users can reopen", async () => {
  await withTemporaryStorage(async (storage) => {
    const task = await storage.kanban.addKanbanTask("project-1", "Done", "");
    const prUrl = "https://github.com/acme/repo/pull/1";
    await storage.kanban.closeKanbanTasksForMergedPullRequests([{ taskId: task.id, prUrl }]);
    const update = commands.get("update_kanban_task")!;
    await update({ taskId: task.id, status: "backlog", preserveDoneStatus: true }, {
      storage,
    } as never);
    expect(await storage.kanban.getKanbanTask(task.id)).toMatchObject({
      status: "done",
      prMergeDoneUrl: prUrl,
    });
    await update({ taskId: task.id, status: "backlog" }, { storage } as never);
    expect(await storage.kanban.getKanbanTask(task.id)).toMatchObject({
      status: "backlog",
      prMergeDoneUrl: prUrl,
    });
  });
});

test("a workspace update cannot claim lifecycle authority from its arguments", async () => {
  await withTemporaryStorage(async (storage) => {
    const task = await storage.kanban.addKanbanTask("project-1", "Ticket", "");
    const snapshot = { phase: "building", source: { type: "kanban", taskId: task.id } };
    await storage.saveBuildPipeline("pipeline", "project-1", "", 1, snapshot);
    const update = commands.get("update_kanban_task")!;
    const args = { taskId: task.id, status: "review", preserveDoneStatus: true };
    expect(await update(args, { storage } as never)).toMatchObject({ status: "backlog" });
    expect(await update(args, { storage, buildKanbanWrite: {} } as never)).toMatchObject({
      status: "review",
      lifecycleStatus: "review",
    });

    await storage.saveBuildPipeline("pipeline", "project-1", "", 1, {
      ...snapshot,
      phase: "failed",
    });
    expect(
      await update({ ...args, status: "in-progress" }, {
        storage,
        buildKanbanWrite: { admissionPipelineId: "pipeline" },
      } as never),
    ).toMatchObject({ status: "review" });
  });
});

describe("Kanban label command validation", () => {
  test.each([
    ["get_kanban_labels", {}, "projectId"],
    ["get_kanban_labels", { projectId: " " }, "projectId"],
    ["create_kanban_label", { name: "bug" }, "projectId"],
    ["create_kanban_label", { projectId: "p", name: " " }, "empty"],
    ["create_kanban_label", { projectId: "p", name: "bug", color: "red" }, "#rrggbb"],
    ["create_kanban_label", { projectId: "p", name: "bug", description: 1 }, "description"],
    ["set_kanban_task_label", { taskId: "t", name: "bug", present: "false" }, "boolean"],
    ["set_kanban_task_label", { taskId: "t", name: "bug", present: null }, "boolean"],
    ["set_kanban_task_label", { name: "bug" }, "taskId"],
    ["set_kanban_task_label", { taskId: "t", name: "" }, "name"],
    ["set_kanban_task_label", { taskId: "t", name: "bug", projectId: "" }, "projectId"],
  ] as const)("refuses invalid %s input before storage: %j", async (name, input, message) => {
    await expect(
      Promise.resolve().then(() =>
        commands.get(name)!(input, { storage: { kanban: {} } } as never),
      ),
    ).rejects.toThrow(message);
  });

  // Defined commands decode tolerantly (plan item 7008): an unknown key is
  // dropped before the handler, never refused.
  test("label commands drop unknown keys before storage", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const kanban = {
      getKanbanLabels: async (...args: unknown[]) => {
        calls.push(["get", args]);
        return [];
      },
      createKanbanLabel: async (...args: unknown[]) => {
        calls.push(["create", args]);
        return { label: { name: "bug", createdAt: "2026-11-07T00:00:00Z" }, created: true };
      },
      setKanbanTaskLabel: async (...args: unknown[]) => {
        calls.push(["set", args]);
        return { id: "t", labels: ["bug"] };
      },
    };
    const context = { storage: { kanban } } as never;
    await commands.get("get_kanban_labels")!({ projectId: "p", extra: true }, context);
    await commands.get("create_kanban_label")!(
      { projectId: "p", name: "bug", extra: true },
      context,
    );
    await commands.get("set_kanban_task_label")!(
      { taskId: "t", name: "bug", extra: true },
      context,
    );
    expect(calls).toEqual([
      ["get", ["p"]],
      ["create", ["p", { name: "bug" }]],
      ["set", ["t", "bug", true, undefined]],
    ]);
  });

  test("label commands persist metadata and default present to true, while false removes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kanban-label-command-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    const context = { storage } as never;
    try {
      const task = await storage.kanban.addKanbanTask("p", "Ticket", "");
      expect(
        await commands.get("create_kanban_label")!(
          { projectId: "p", name: " Needs  design ", color: "#AABBCC", description: "Details" },
          context,
        ),
      ).toMatchObject({ created: true, label: { name: "Needs design", color: "#aabbcc" } });
      expect(
        await commands.get("set_kanban_task_label")!(
          { taskId: task.id, name: "needs design", projectId: "p" },
          context,
        ),
      ).toMatchObject({ labels: ["Needs design"] });
      expect(await commands.get("get_kanban_labels")!({ projectId: "p" }, context)).toMatchObject([
        { name: "Needs design", description: "Details", ticketCount: 1 },
      ]);
      await commands.get("set_kanban_task_label")!(
        { taskId: task.id, name: "NEEDS DESIGN", present: false, projectId: "p" },
        context,
      );
      expect((await storage.kanban.getKanbanTask(task.id))?.labels).toBeUndefined();
      await expect(
        Promise.resolve().then(() =>
          commands.get("set_kanban_task_label")!(
            { taskId: task.id, name: "bug", projectId: "other" },
            context,
          ),
        ),
      ).rejects.toThrow("not found");
    } finally {
      storage.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

test("a single-ticket mutation names its ticket, and get_kanban_task reads it as a board row (PL-3)", async () => {
  await withTemporaryStorage(async (storage) => {
    const changes: Array<{ resource: string; id: string; recordId?: string }> = [];
    storage.addResourceChangeListener((change) => {
      if (change.resource === "kanban") changes.push(change);
    });
    const context = { storage } as never;
    const created = (await commands.get("add_kanban_task")!(
      { projectId: "project-1", title: "One", description: "" },
      context,
    )) as Awaited<ReturnType<typeof storage.kanban.addKanbanTask>>;
    const other = await storage.kanban.addKanbanTask("project-1", "Two", "");
    await commands.get("update_kanban_task")!({ taskId: created.id, status: "review" }, context);
    await commands.get("add_kanban_comment")!({ taskId: created.id, text: "Noted" }, context);
    expect(changes.map(({ id, recordId }) => ({ id, recordId }))).toEqual([
      { id: "project-1", recordId: created.id },
      { id: "project-1", recordId: other.id },
      { id: "project-1", recordId: created.id },
      { id: "project-1", recordId: created.id },
    ]);

    const read = commands.get("get_kanban_task")!;
    // The board read's handler is `storage.kanban.getKanbanTasks` behind the conditional wrapper.
    const board = await storage.kanban.getKanbanTasks("project-1");
    expect(await read({ projectId: "project-1", taskId: created.id }, context)).toEqual(
      board.find((task) => task.id === created.id),
    );
    // Another project's ticket with this id, or a deleted ticket, reads as null.
    expect(await read({ projectId: "project-2", taskId: created.id }, context)).toBeNull();
    changes.length = 0;
    await commands.get("delete_kanban_task")!({ taskId: created.id }, context);
    expect(changes).toMatchObject([{ id: "project-1", recordId: created.id }]);
    expect(await read({ projectId: "project-1", taskId: created.id }, context)).toBeNull();
    expect(() => read({ projectId: "project-1" }, context)).toThrow(
      "Expected taskId to be a string",
    );

    // A pass that closes several tickets of one board names none of them.
    const prUrl = "https://github.com/acme/repo/pull/2";
    const third = await storage.kanban.addKanbanTask("project-1", "Three", "");
    changes.length = 0;
    await storage.kanban.closeKanbanTasksForMergedPullRequests([
      { taskId: other.id, prUrl },
      { taskId: third.id, prUrl },
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.recordId).toBeUndefined();
  });
});

describe("Feature planning commands", () => {
  test("list_feature_agents returns each eligible agent with its coordinator tier", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kanban-command-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    try {
      const config = await storage.loadConfig();
      await storage.saveConfig({
        ...config,
        global: { ...config.global, enabledAgentPlatforms: ["claude", "codex"] },
      });
      const agents = (await commands.get("list_feature_agents")!({}, {
        storage,
      } as never)) as Array<{
        agent: string;
        tier: string;
        reason?: string;
      }>;
      expect(agents.map((entry) => entry.agent).sort()).toEqual(["claude", "codex"]);
      for (const entry of agents) {
        expect(["enforced", "provider-configured", "advisory"]).toContain(entry.tier);
        // Anything weaker than an enforced boundary says why.
        if (entry.tier !== "enforced") expect(entry.reason).toBeString();
      }

      await storage.saveConfig({
        ...config,
        global: { ...config.global, enabledAgentPlatforms: ["claude"] },
      });
      const claudeOnly = (await commands.get("list_feature_agents")!({}, {
        storage,
      } as never)) as Array<{
        agent: string;
      }>;
      expect(claudeOnly.map((entry) => entry.agent)).toEqual(["claude"]);
    } finally {
      storage.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("convert_feature_stories links each saved story to one backlog ticket", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kanban-command-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    try {
      const plan = await storage.kanban.createFeaturePlan("project-1");
      await storage.kanban.updateFeaturePlan(plan.id, {
        stories: ["CSV", "PDF"].map((title) => ({
          id: title.toLowerCase(),
          title,
          description: `Export ${title}`,
          acceptanceCriteria: ["Downloads"],
          messages: [],
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        })),
      });
      const convert = () =>
        commands.get("convert_feature_stories")!({ featureId: plan.id }, {
          storage,
        } as never) as Promise<Awaited<ReturnType<typeof storage.kanban.linkStoryTickets>>>;
      const converted = await convert();
      const again = await convert();
      const tickets = await storage.kanban.getKanbanTasks("project-1");
      expect(tickets).toHaveLength(2);
      expect(converted.stories.map((story) => story.ticketId)).toEqual(
        again.stories.map((story) => story.ticketId),
      );
      expect(tickets.map((ticket) => ticket.status)).toEqual(["backlog", "backlog"]);
    } finally {
      storage.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
