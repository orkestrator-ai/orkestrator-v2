/**
 * A build the coordinator starts reports back to its ticket the way a Build
 * button launch does: the start command links it (`source: kanban`), so Verify's
 * per-criterion results, the status and PR moves and the delivery policy's
 * "too late" comment all reach the ticket.
 */
import { registrarFrom } from "../commands/registry-contracts.js";
import { describe, expect, test } from "bun:test";
import type { BuildPipeline, TaskSnapshot } from "@orkestrator/protocol/build-pipeline";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import { ticketContentFromSections } from "@orkestrator/protocol/ticket-sections";
import { REVIEW_MAX_CONTEXT_LIST_ENTRIES } from "@orkestrator/protocol/review-workflow";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { verificationCriteriaSection } from "./prompts.js";
import type { BuildPipelineService } from "./service.js";
import {
  cleanReview,
  pipeline,
  startInput,
  withService,
  type FakeProvider,
} from "./service-test-support.js";
import { TEST_REVIEW_PREPARATION } from "./test-fixtures.js";
import type { CommandContext, CommandHandler } from "../commands/context.js";
import { registerControllerWorkflowCommands } from "../commands/registry-controller-workflows.js";
import type { StorageService } from "../storage/service.js";

const HEAD = "a".repeat(40);
const TICKET = {
  id: "task-default",
  title: "Move the runner",
  status: "backlog",
  comments: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  ...ticketContentFromSections("work-brief", {
    summary: "Move the runner",
    acceptanceCriteria: [
      { id: "ac-4", text: "No renderer orchestration" },
      { id: "ac-5", text: "Ticks show on the ticket" },
    ],
    delivery: { policy: "open-pr" },
  }),
};

type Controls = Parameters<Parameters<typeof withService>[0]>[4];

/** Verify passes both criteria; every other stage answers as usual. */
function verdicts(provider: FakeProvider): void {
  provider.structured = async <T>(
    sessionId: string,
    requestId: string,
  ): Promise<StructuredOutputResult<T>> => {
    const phase = provider.phases.get(sessionId);
    return {
      ok: true,
      provider: "claude",
      requestId,
      value: (phase === "review"
        ? cleanReview
        : phase === "build" || phase === "rework" || phase === "package-preparation"
          ? TEST_REVIEW_PREPARATION
          : {
              complete: true,
              rationale: "Done.",
              acceptanceCriteria: [
                { id: "ac-4", status: "passed", evidence: "runner.test.ts passes" },
                { id: "ac-5", status: "passed", evidence: "The board shows both ticks." },
              ],
            }) as T,
    };
  };
}

/**
 * Starts a build the way a coordinator does on a node: through
 * `start_controller_build_pipeline`, which checks the ticket and links it.
 */
async function startAsCoordinator(
  service: BuildPipelineService,
  storage: StorageService,
  controls: Controls,
  taskSnapshot: TaskSnapshot = {
    title: "Backend pipeline",
    description: TICKET.description,
    acceptanceCriteria: TICKET.acceptanceCriteria,
    comments: [],
    images: [],
  },
  liveTicket?: { id: string; beforeAdmission: () => Promise<unknown> },
): Promise<BuildPipeline> {
  await storage.updateEnvironment("env-1", { createdFromCommit: HEAD });
  const registered = new Map<string, CommandHandler>();
  registerControllerWorkflowCommands(
    registrarFrom((name, handler) => registered.set(name, handler)),
    {
      commands: new Map(),
    } as never,
  );
  const context = {
    storage: {
      getProject: async (id: string) => (id === "project-1" ? { id } : null),
      loadConfig: () => storage.loadConfig(),
      getEnvironment: async (id: string) => {
        await liveTicket?.beforeAdmission();
        return storage.getEnvironment(id);
      },
      kanban: {
        getKanbanTask: async (id: string) => {
          if (liveTicket) return storage.kanban.getKanbanTask(id);
          const task = controls.kanbanTasks.get(id);
          return task ? { ...task, projectId: "project-1" } : null;
        },
      },
    },
    buildPipelines: service,
  } as unknown as CommandContext;
  // What the coordinator's tool sends: a taskId and a snapshot, never a source.
  const { source: _source, ...input } = startInput({
    taskId: liveTicket?.id ?? TICKET.id,
    taskSnapshot,
    delegationBaseBranch: "main",
    delegationBaseCommit: HEAD,
  });
  return (await registered.get("start_controller_build_pipeline")!(
    { input },
    context,
  )) as BuildPipeline;
}

async function advanceUntil(
  service: BuildPipelineService,
  storage: StorageService,
  id: string,
  done: (snapshot: BuildPipeline) => boolean,
): Promise<BuildPipeline> {
  for (let pass = 0; pass < 30; pass += 1) {
    const snapshot = await pipeline(storage, id);
    if (done(snapshot)) return snapshot;
    await service.advanceNow(id);
  }
  throw new Error(`Pipeline stuck in ${(await pipeline(storage, id)).phase}`);
}

const finished = (snapshot: BuildPipeline) =>
  snapshot.phase === "complete" || snapshot.phase === "failed";

describe("a coordinator-started build and its ticket", () => {
  test("records Verify's results and moves the ticket's status and pull request", async () => {
    await withService(async (service, storage, provider, invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET) as never);
      verdicts(provider);
      const started = await startAsCoordinator(service, storage, controls);
      expect(started.source).toEqual({ type: "kanban", taskId: TICKET.id });

      const completed = await advanceUntil(service, storage, started.id, finished);

      expect(completed.phase).toBe("complete");
      expect(invocations).toContainEqual({
        command: "update_kanban_task",
        args: { taskId: TICKET.id, environmentId: "env-1", buildPipelineId: started.id },
      });
      const task = controls.kanbanTasks.get(TICKET.id) as unknown as {
        status: string;
        prUrl?: string;
        prState?: string;
        criteriaChecks?: unknown;
      };
      expect(task.criteriaChecks).toMatchObject([
        {
          id: "ac-4",
          text: "No renderer orchestration",
          check: {
            status: "passed",
            evidence: "runner.test.ts passes",
            source: "verify",
            pipelineId: started.id,
          },
        },
        {
          id: "ac-5",
          text: "Ticks show on the ticket",
          check: {
            status: "passed",
            evidence: "The board shows both ticks.",
            source: "verify",
            pipelineId: started.id,
          },
        },
      ]);
      expect(task.status).toBe("review");
      expect(task.prUrl).toBe("https://github.com/acme/repo/pull/1");
      expect(task.prState).toBe("open");
    });
  });

  test("Verify judges the ticket's criteria even when the coordinator's snapshot only points at the ticket", async () => {
    await withService(async (service, storage, _provider, _invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET) as never);
      const started = await startAsCoordinator(service, storage, controls, {
        title: "Do the ticket",
        description: "Implement the ticket; its acceptance criteria are on the ticket.",
        acceptanceCriteria: "",
        comments: [{ text: "Keep the change small." }],
        images: [],
      });

      expect(started.taskSnapshot.title).toBe(TICKET.title);
      expect(started.taskSnapshot.description).toBe(TICKET.description);
      expect(started.taskSnapshot.acceptanceCriteria).toBe(TICKET.acceptanceCriteria);
      expect(started.taskSnapshot.acceptanceCriteriaItems).toEqual([
        { id: "ac-4", text: "No renderer orchestration" },
        { id: "ac-5", text: "Ticks show on the ticket" },
      ]);
      const section = verificationCriteriaSection(started.taskSnapshot);
      expect(section).toContain("No renderer orchestration");
      expect(section).not.toContain("the ticket lists none");
      // The coordinator's own words still reach every stage, labelled as context.
      const comments = started.taskSnapshot.comments.map(({ text }) => text);
      expect(comments).toContain("Keep the change small.");
      expect(started.taskSnapshot.coordinatorBrief).toContain(
        "its acceptance criteria are on the ticket",
      );
    });
  });

  test("a coordinator snapshot that copies the ticket adds no brief", async () => {
    await withService(async (service, storage, _provider, _invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET) as never);
      const started = await startAsCoordinator(service, storage, controls);
      expect(started.taskSnapshot.comments).toEqual([]);
      expect(started.taskSnapshot.coordinatorBrief).toBeUndefined();
      expect(started.taskSnapshot.acceptanceCriteriaItems?.map(({ id }) => id)).toEqual([
        "ac-4",
        "ac-5",
      ]);
    });
  });

  test("deduplicates trimmed comments and keeps coordinator criteria as context on a ticket with none", async () => {
    await withService(async (service, storage, provider, _invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, {
        ...TICKET,
        ...ticketContentFromSections("work-brief", { summary: "Move the runner" }),
        comments: [{ text: "Existing comment." }],
      });
      const started = await startAsCoordinator(service, storage, controls, {
        title: TICKET.title,
        description: "",
        acceptanceCriteria: "Consider logging.",
        comments: [
          { text: " Existing comment. " },
          { text: "Additional comment." },
          { text: "Additional comment.\n" },
        ],
        images: [],
      });
      expect(started.taskSnapshot.comments).toEqual([
        { text: "Existing comment." },
        { text: "Additional comment." },
      ]);
      expect(started.taskSnapshot.acceptanceCriteriaItems).toEqual([]);
      expect(verificationCriteriaSection(started.taskSnapshot)).toContain("the ticket lists none");
      await advanceUntil(service, storage, started.id, (value) =>
        value.sessions.some((session) => session.phase === "build"),
      );
      expect(
        provider.sent.find(({ sessionId }) => provider.phases.get(sessionId) === "build")?.prompt,
      ).toContain("Consider logging.");
    });
  });

  test("writes back the unchanged criterion when another changes before admission", async () => {
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        const live = await storage.kanban.addKanbanTask("project-1", TICKET.title, undefined, {
          kind: TICKET.kind,
          sections: {
            ...TICKET.sections,
            acceptanceCriteria: [
              { text: "Removed criterion one" },
              { text: "Removed criterion two" },
              { text: "Removed criterion three" },
              ...TICKET.sections.acceptanceCriteria!,
            ],
          },
        });
        await storage.kanban.updateKanbanTask(live.id, {
          sections: { acceptanceCriteria: TICKET.sections.acceptanceCriteria },
        });
        verdicts(provider);
        const started = await startAsCoordinator(service, storage, controls, undefined, {
          id: live.id,
          beforeAdmission: () =>
            storage.kanban.updateKanbanTask(live.id, {
              sections: {
                acceptanceCriteria: [
                  { id: "ac-4", text: "No renderer orchestration" },
                  { id: "ac-5", text: "Check the ticket activity panel" },
                ],
              },
            }),
        });
        expect(started.taskSnapshot.kind).toBe(TICKET.kind);
        expect(started.taskSnapshot.acceptanceCriteriaItems).toEqual([
          { id: "ac-4", text: "No renderer orchestration" },
          { id: "ac-5", text: "Ticks show on the ticket" },
        ]);
        expect((await advanceUntil(service, storage, started.id, finished)).phase).toBe("complete");
        expect((await storage.kanban.getKanbanTask(live.id))?.sections?.acceptanceCriteria).toEqual(
          [
            {
              id: "ac-4",
              text: "No renderer orchestration",
              check: expect.objectContaining({ status: "passed", pipelineId: started.id }),
            },
            { id: "ac-6", text: "Check the ticket activity panel" },
          ],
        );
      },
      { realKanban: true },
    );
  });

  for (const long of [false, true]) {
    test(`the reviewer sees the ${long ? "bounded long" : "short"} brief with a full comment list`, async () => {
      await withService(async (service, storage, provider, _invocations, controls) => {
        controls.kanbanTasks.set(TICKET.id, {
          ...TICKET,
          comments: Array.from({ length: REVIEW_MAX_CONTEXT_LIST_ENTRIES }, (_, index) => ({
            text: `Ticket comment ${index}${long ? "x".repeat(8_000) : ""}`,
          })),
        });
        const started = await startAsCoordinator(service, storage, controls, {
          title: TICKET.title,
          description: "Description guidance." + (long ? "x".repeat(99_900) : ""),
          acceptanceCriteria: "Criteria guidance." + (long ? "y".repeat(99_900) : ""),
          comments: [],
          images: [],
        });
        await advanceUntil(service, storage, started.id, (value) =>
          value.sessions.some((session) => session.phase === "review"),
        );
        const prompt = provider.sent.find(
          ({ sessionId }) => provider.phases.get(sessionId) === "review",
        )?.prompt;
        expect(prompt).toContain("Coordinator brief");
        expect(prompt).toContain("Description guidance.");
        expect(prompt).toContain("Criteria guidance.");
        expect(prompt?.includes("[Coordinator text truncated]")).toBe(long);
      });
    });
  }

  test("warns when a legacy launch omits criteria that its ticket has", async () => {
    const logs = captureLogs();
    try {
      await withService(async (service, storage, _provider, _invocations, controls) => {
        controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET));
        await startAsCoordinator(service, storage, controls);
      });
      const warnings = () =>
        logs.records().filter(({ event }) => event === "criteria.snapshot-missing");
      expect(warnings()).toEqual([]);
      await withService(async (service, _storage, _provider, _invocations, controls) => {
        controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET));
        await service.start(
          startInput({
            source: { type: "kanban", taskId: TICKET.id },
            taskSnapshot: {
              title: TICKET.title,
              description: "",
              acceptanceCriteria: "",
              comments: [],
              images: [],
            },
          }),
        );
      });
      expect(warnings()).toEqual([
        expect.objectContaining({
          area: "build-pipeline",
          level: "warn",
          fields: expect.objectContaining({ projectId: "project-1", ticketCriteria: 2 }),
        }),
      ]);
    } finally {
      logs.restore();
    }
  });

  test("a delivery change after the PR stage started comments that it came too late", async () => {
    await withService(async (service, storage, provider, _invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET) as never);
      verdicts(provider);
      provider.runningPhases.add("pr");
      const started = await startAsCoordinator(service, storage, controls);
      await advanceUntil(service, storage, started.id, (snapshot) =>
        snapshot.sessions.some((session) => session.phase === "pr"),
      );

      controls.kanbanTasks.get(TICKET.id)!.sections = { delivery: { policy: "push-no-pr" } };
      await service.noteTicketDeliveryChange(TICKET.id, "project-1", "push-no-pr");

      const comments = controls.kanbanTasks.get(TICKET.id)!.comments.map(({ text }) => text);
      const tooLate = comments.filter((text) => text.includes("Too late"));
      expect(tooLate).toHaveLength(1);
      expect(tooLate[0]).toContain("Push, no PR");
    });
  });

  test("an unlinked build, as coordinators started before, reaches none of this", async () => {
    await withService(async (service, storage, provider, invocations, controls) => {
      controls.kanbanTasks.set(TICKET.id, structuredClone(TICKET) as never);
      verdicts(provider);
      const started = await service.start(startInput());

      await advanceUntil(service, storage, started.id, finished);

      const commands = invocations.map(({ command }) => command);
      expect(commands).not.toContain("record_kanban_criteria_checks");
      expect(commands).not.toContain("update_kanban_task");
    });
  });
});
