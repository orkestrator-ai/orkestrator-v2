import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import {
  COORDINATOR_ACTIVITY_COMMAND,
  type CoordinatorActivitySnapshot,
  type CoordinatorActivityState,
} from "@orkestrator/protocol/coordinator-activity";
import type { CommandContext, CommandHandler } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { nativeAsyncQuestionRequestId } from "@orkestrator/protocol/native-agent";
import { SESSION_ACTIVITY_BATCH_LIMITS } from "@orkestrator/protocol/session-activity-batch";
import { NativeAgentService, nativeAgentSessionStorageKey } from "../native-agent/service.js";
import {
  createProviderStub,
  refusingInvoke,
} from "../native-agent/service-projection-test-support.js";
import { CoordinatorService } from "./service.js";
import { runCommand } from "../shell.js";
import { StorageService, createProject } from "../storage/service.js";

let root: string;
let storage: StorageService;
let coordinator: CoordinatorService;
let commands: Map<string, CommandHandler>;
let observed: Map<string, AgentActivityState>;
type ActivityRead = Parameters<
  NonNullable<CommandContext["nativeAgents"]>["sessionActivitySnapshot"]
>;
let reads: ActivityRead[];

async function addProject(name: string, agent: "claude" | "codex" = "claude") {
  const checkout = path.join(root, name);
  await mkdir(checkout);
  await runCommand("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  const project = await storage.addProject(createProject(name, checkout));
  const snapshot = await coordinator.ensure(project.id);
  const conversation = snapshot.workspace.conversations[0]!;
  await coordinator.assignConversationAgent(project.id, conversation.id, agent);
  return {
    projectId: project.id,
    conversationId: conversation.id,
    agent,
    logicalSessionKey: conversation.logicalSessionKey,
    runtimeId: coordinatorRuntimeId(snapshot.workspace.id, conversation.id),
  };
}

const list = (context: Partial<CommandContext>) =>
  commands.get(COORDINATOR_ACTIVITY_COMMAND)!({}, {
    storage,
    ...context,
  } as CommandContext) as Promise<CoordinatorActivitySnapshot>;

const nativeAgents = () => ({
  sessionActivitySnapshot: (...args: ActivityRead) => {
    const [environmentId] = args;
    reads.push(args);
    return observed.get(environmentId) ?? "unknown";
  },
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-coordinator-activity-"));
  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  coordinator = new CoordinatorService(storage, () => ({
    enabled: true,
    running: true,
    error: null,
  }));
  commands = createCommandRegistry();
  observed = new Map();
  reads = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe(COORDINATOR_ACTIVITY_COMMAND, () => {
  test("reports each project's coordinator from the activity observer", async () => {
    const working = await addProject("working");
    const waiting = await addProject("waiting", "codex");
    const idle = await addProject("idle");
    observed.set(working.runtimeId, "working");
    observed.set(waiting.runtimeId, "waiting");
    observed.set(idle.runtimeId, "idle");
    const lastPrompt = "2026-12-01T12:00:00.000Z";
    await storage.coordinators.mutateCoordinatorWorkspace(idle.projectId, (workspace) => ({
      ...workspace!,
      conversations: workspace!.conversations.map((conversation) => ({
        ...conversation,
        lastUserTurnStartedAt: lastPrompt,
      })),
    }));

    expect(await list({ nativeAgents: nativeAgents() as never })).toEqual({
      projects: { [working.projectId]: "working", [waiting.projectId]: "waiting" },
      lastUserPromptAt: { [idle.projectId]: lastPrompt },
    });
    expect(reads).toHaveLength(3);
    for (const project of [working, waiting, idle]) {
      expect(reads).toContainEqual([
        project.runtimeId,
        project.agent,
        project.logicalSessionKey,
        "indicator",
      ]);
    }
  });

  test("an inactive coordinator waits until the last inline question is answered or marked done, including after restart", async () => {
    const { projectId, conversationId, runtimeId, agent, logicalSessionKey } = await addProject(
      "inline",
      "codex",
    );
    const key = nativeAgentSessionStorageKey(runtimeId, agent, logicalSessionKey);
    await storage.adoptNativeAgentSession({
      key,
      environmentId: runtimeId,
      agent,
      logicalSessionKey,
      providerSessionId: "provider",
    });
    const { provider } = createProviderStub("codex");
    let state: AgentActivityState = "idle";
    const create = () =>
      new NativeAgentService(storage, refusingInvoke, {
        provider: async () => ({
          ...provider,
          observeActivity: async () => ({ state, asyncQuestionItemIds: ["one", "two"] }),
        }),
      });
    let service = create();
    const read = async () => {
      await service.reconcileAgentActivity();
      return (await list({ nativeAgents: service })).projects;
    };
    const mark = (done: boolean) =>
      storage.clientState.setCoordinatorActionMark(projectId, conversationId, "two", done);
    try {
      const waiting: Record<string, CoordinatorActivityState> = { [projectId]: "waiting" };
      expect(await read()).toEqual(waiting);
      await storage.dispatchNativeAgentPromptOnce(
        key,
        nativeAsyncQuestionRequestId("one"),
        async () => {},
      );
      expect(await read()).toEqual(waiting);
      mark(true);
      expect(await read()).toEqual({});
      await service.shutdown();
      service = create();
      expect(await read()).toEqual({});
      mark(false);
      expect(await read()).toEqual(waiting);
      await storage.dispatchNativeAgentPromptOnce(
        key,
        nativeAsyncQuestionRequestId("two"),
        async () => {},
      );
      expect(await read()).toEqual({});
      state = "waiting";
      expect(await read()).toEqual(waiting);
      state = "idle";
      expect(await read()).toEqual({});
    } finally {
      await service.shutdown();
    }
  });

  describe("a full bridge question list", () => {
    const FULL = SESSION_ACTIVITY_BATCH_LIMITS.maxAsyncQuestionItemIds;
    const range = (prefix: string, from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

    async function fullList() {
      const { projectId, conversationId, runtimeId, agent, logicalSessionKey } = await addProject(
        "full",
        "codex",
      );
      await storage.adoptNativeAgentSession({
        key: nativeAgentSessionStorageKey(runtimeId, agent, logicalSessionKey),
        environmentId: runtimeId,
        agent,
        logicalSessionKey,
        providerSessionId: "provider",
      });
      const { provider } = createProviderStub("codex");
      const report: { ids: string[]; epoch?: string } = { ids: [] };
      const service = new NativeAgentService(storage, refusingInvoke, {
        provider: async () => ({
          ...provider,
          observeActivity: async () => ({
            state: "idle" as const,
            asyncQuestionItemIds: [...report.ids],
            ...(report.epoch ? { asyncQuestionEpoch: report.epoch } : {}),
          }),
        }),
      });
      const read = async () => {
        await service.reconcileAgentActivity();
        return (await list({ nativeAgents: service })).projects;
      };
      const mark = (ids: readonly string[], done: boolean) => {
        for (const id of ids) {
          storage.clientState.setCoordinatorActionMark(projectId, conversationId, id, done);
        }
      };
      const waiting: Record<string, CoordinatorActivityState> = { [projectId]: "waiting" };
      return { service, read, mark, report, waiting };
    }

    test("clearing Done brings back a card the bridge list no longer names", async () => {
      const { service, read, mark, report, waiting } = await fullList();
      try {
        report.ids = range("q", 1, FULL);
        expect(await read()).toEqual(waiting);
        // A newer card pushes the oldest out of the bridge's bounded list.
        report.ids = range("q", 2, FULL + 1);
        mark(range("q", 1, FULL + 1), true);
        expect(await read()).toEqual({});
        expect(await read()).toEqual({});
        mark(["q1"], false);
        expect(await read()).toEqual(waiting);
      } finally {
        await service.shutdown();
      }
    });

    test("a changed question epoch withdraws a card a full list no longer names", async () => {
      const { service, read, mark, report, waiting } = await fullList();
      try {
        report.epoch = "process:0";
        report.ids = range("o", 1, FULL);
        mark(report.ids, true);
        expect(await read()).toEqual({});
        report.ids = [...range("o", 2, FULL), "new"];
        expect(await read()).toEqual(waiting);
        // The rewind restores the older cards. Under the same epoch the
        // missing card may only have been pushed out, so it stays.
        report.ids = range("o", 1, FULL);
        expect(await read()).toEqual(waiting);
        // The bridge says it was withdrawn: nothing keeps it any longer.
        report.epoch = "process:1";
        expect(await read()).toEqual({});
        expect(await read()).toEqual({});
      } finally {
        await service.shutdown();
      }
    });
  });

  test("a coordinator never observed reads as idle", async () => {
    await addProject("fresh");
    expect(await list({ nativeAgents: nativeAgents() as never })).toEqual({
      projects: {},
      lastUserPromptAt: {},
    });
  });

  test("answers no activity without a native agent service", async () => {
    const project = await addProject("headless");
    observed.set(project.runtimeId, "working");
    expect(await list({})).toEqual({ projects: {} });
  });
});
