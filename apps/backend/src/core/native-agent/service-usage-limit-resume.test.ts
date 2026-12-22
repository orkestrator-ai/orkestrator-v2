/** "Resume at reset" through the real service: its prompt path, Stop, Discard and shutdown. */
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { UsageLimitStopRecord } from "@orkestrator/protocol/usage-limit-resume";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import type { StorageService } from "../storage/service.js";
import { withTemporaryStorage } from "../storage/test-support.js";
import { PromptRejectedError } from "../agent-provider-contract.js";
import { NativeAgentPromptQueueDispatcher } from "./prompt-queue-dispatcher.js";
import type { NativeAgentRuntimeProvider, ProviderSendOptions } from "./provider.js";
import { NativeAgentService, nativeAgentSessionStorageKey } from "./service.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60_000;
const RESEND = "usage-limit-resend:1:request-1";
const identity = {
  environmentId: "env-1",
  agent: "claude" as const,
  logicalSessionKey: "env-env-1:tab-1",
};
const KEY = nativeAgentSessionStorageKey("env-1", "claude", identity.logicalSessionKey);

interface Context {
  storage: StorageService;
  service: NativeAgentService;
  send: ReturnType<typeof mock>;
  clock: { now: number };
  /** The command the tab calls, through the registry. */
  command(action: string): Promise<unknown>;
  settle(): Promise<void>;
}

async function withService(run: (context: Context) => Promise<void>): Promise<void> {
  await withTemporaryStorage(async (storage) => {
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: "/tmp/env-1",
      setupScriptsComplete: true,
    });
    await storage.getOrCreateNativeAgentSession(
      { key: KEY, ...identity, origin: "interactive-native" },
      async () => "provider-session",
    );
    await storage.dispatchNativeAgentPromptOnce(KEY, "request-1", async () => ({
      dispatched: true,
      mode: "plan",
    }));
    const clock = { now: NOW };
    const send = mock(async (_id: string, _prompt: string, _options: ProviderSendOptions) => {});
    const provider = {
      agent: "claude",
      createSession: async () => "provider-session",
      registerSession: () => undefined,
      send,
      status: async () => "idle",
      messages: async () => [],
      structured: async () => null,
      abort: async () => undefined,
      dispose: async () => undefined,
    } as unknown as NativeAgentRuntimeProvider;
    const service = new NativeAgentService(
      storage,
      async <T>(name: string): Promise<T> => {
        throw new Error(`Unexpected backend command: ${name}`);
      },
      {
        provider: async () => provider,
        now: () => clock.now,
        usageLimitStops: {
          automatic: async () => false,
          noteTurnEnded: () => undefined,
          handleLimitStop: async () => "stop",
          stoppedTurnLimit: async () => ({ status: "limited", resetsAt: NOW + HOUR }),
          nextTurnLimit: async () => ({ status: "room" }),
        },
      },
    );
    const stop: UsageLimitStopRecord = {
      requestId: "request-1",
      providerSessionId: "provider-session",
      state: "available",
      resetsAt: new Date(NOW + HOUR).toISOString(),
      stoppedAt: new Date(NOW).toISOString(),
    };
    await storage.updateNativeAgentUsageLimitStop(KEY, "request-1", () => stop);
    const handler = createCommandRegistry().get("set_native_agent_usage_limit_resume")!;
    try {
      await run({
        storage,
        service,
        send,
        clock,
        command: async (action) =>
          handler({ ...identity, requestId: "request-1", action }, {
            nativeAgents: service,
          } as unknown as CommandContext),
        settle: async () => {
          for (let round = 0; round < 10; round += 1) {
            const tasks = service.usageLimitResumes.pendingTasks();
            if (tasks.length === 0) return;
            await Promise.all(tasks);
          }
        },
      });
    } finally {
      await service.shutdown();
    }
  });
}

describe("Resume at reset in the native agent service", () => {
  test("continues once through the ordinary prompt path, in the stopped turn's mode", async () => {
    await withService(async ({ command, service, send, clock, settle, storage }) => {
      expect(await command("schedule")).toMatchObject({ stop: { state: "scheduled" } });
      clock.now = NOW + HOUR + 60_000;
      service.usageLimitResumes.runDue();
      await settle();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toBe("provider-session");
      expect(send.mock.calls[0]?.[1]).toContain("Do not repeat work");
      expect(send.mock.calls[0]?.[2]).toMatchObject({ mode: "plan", requestId: RESEND });
      const session = await storage.getNativeAgentSession(KEY);
      expect(session?.dispatchedRequestIds).toEqual(["request-1", RESEND]);
      expect(session?.usageLimitStop).toBeUndefined();
      service.usageLimitResumes.runDue();
      await settle();
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  test("the user's own message goes out and the resume never does", async () => {
    await withService(async ({ command, service, send, clock, settle }) => {
      await command("schedule");
      await service.dispatchIntent({ ...identity, prompt: "Something else", requestId: "mine" });
      clock.now = NOW + 2 * HOUR;
      service.usageLimitResumes.runDue();
      await settle();
      expect(send.mock.calls.map((call) => call[1])).toEqual(["Something else"]);
    });
  });

  test.each([
    ["refuses", () => new PromptRejectedError("Refused")],
    ["does not answer", () => new Error("socket closed")],
  ])("a queued message the agent %s has still cancelled it", async (_name, failure) => {
    await withService(async ({ command, service, send, clock, settle, storage }) => {
      await command("schedule");
      let stateAtSend: string | undefined;
      send.mockImplementationOnce(async () => {
        stateAtSend = (await storage.getNativeAgentSession(KEY))?.usageLimitStop?.state;
        throw failure();
      });
      await storage.savePromptQueue(`claude\u0000${identity.logicalSessionKey}`, "env-1", [
        { id: "queued-1", text: "Queued work" },
      ]);
      await service.drainPromptQueueForSession(identity);
      expect(send.mock.calls.map((call) => call[1])).toEqual(["Queued work"]);
      // Already gone by the time the agent sees the message.
      expect(stateAtSend).toBe("available");
      clock.now = NOW + 2 * HOUR;
      service.usageLimitResumes.runDue();
      await settle();
      expect(send.mock.calls.filter((call) => call[2].requestId === RESEND)).toEqual([]);
    });
  });

  test("Stop cancels it", async () => {
    await withService(async ({ command, service, send, clock, settle, storage }) => {
      await command("schedule");
      await service.stopProjectionSession(identity);
      expect((await storage.getNativeAgentSession(KEY))?.usageLimitStop).not.toMatchObject({
        state: "scheduled",
      });
      clock.now = NOW + 2 * HOUR;
      service.usageLimitResumes.runDue();
      await settle();
      expect(send).not.toHaveBeenCalled();
    });
  });

  test("a tab reads its stop from the session's own state", async () => {
    await withService(async ({ command, service }) => {
      const read = async () => (await service.getProjection(identity))?.usageLimitStop;
      expect(await read()).toEqual({
        requestId: "request-1",
        state: "available",
        resetsAt: new Date(NOW + HOUR).toISOString(),
        stoppedAt: new Date(NOW).toISOString(),
        revision: 1,
      });
      await command("schedule");
      expect(await read()).toMatchObject({ state: "scheduled", revision: 2 });
      await command("cancel");
      expect(await read()).toMatchObject({ state: "available", revision: 3 });
    });
  });

  test("the command refuses an unknown action and a reset that has not come", async () => {
    await withService(async ({ command, send }) => {
      await expect(command("later")).rejects.toThrow();
      await expect(command("now")).rejects.toThrow("has not reset yet");
      expect(send).not.toHaveBeenCalled();
    });
  });

  test("nothing is sent once the service has shut down", async () => {
    await withService(async ({ command, service, send, clock, storage }) => {
      await command("schedule");
      await service.shutdown();
      clock.now = NOW + 2 * HOUR;
      service.usageLimitResumes.runDue();
      expect(send).not.toHaveBeenCalled();
      expect((await storage.getNativeAgentSession(KEY))?.usageLimitStop).toMatchObject({
        state: "scheduled",
      });
    });
  });

  test("a shutdown while startup still reads the pending resumes starts no queue", async () => {
    await withService(async ({ service, storage }) => {
      const keyed = spyOn(NativeAgentPromptQueueDispatcher.prototype, "startKeyedScheduling");
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const start = service.usageLimitResumes.start.bind(service.usageLimitResumes);
      const held = spyOn(service.usageLimitResumes, "start").mockImplementation(async () => {
        reading.resolve();
        await release.promise;
        await start();
      });
      try {
        const starting = service.init();
        await reading.promise;
        const stopping = service.shutdown();
        release.resolve();
        await Promise.allSettled([starting, stopping]);
        expect(keyed).not.toHaveBeenCalled();
        expect(service.usageLimitResumes.pendingTasks()).toEqual([]);
        expect(await storage.getNativeAgentSession(KEY)).toBeTruthy();
      } finally {
        held.mockRestore();
        keyed.mockRestore();
      }
    });
  });
});
