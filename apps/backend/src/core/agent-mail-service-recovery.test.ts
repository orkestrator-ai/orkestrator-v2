import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { AgentMailService } from "./agent-mail-service.js";
import { fixture } from "./agent-mail-service-test-support.js";
import type { StorageService } from "./storage/service.js";

function mailService(storage: StorageService) {
  return new AgentMailService(
    storage,
    {
      reconcileMailInject: async () => "unknown",
      sessionActivitySnapshot: () => "idle",
      mailInjectPresence: async () => "idle",
      dispatchMailInject: async (input) => ({ outcome: "accepted", requestId: input.requestId }),
    },
    {
      mailInjectPresence: async () => "idle",
      dispatchMailInject: async () => ({ outcome: "accepted" }),
    },
  );
}

/**
 * Startup no longer waits for mail recovery, and pipeline workers can claim
 * mail before the backend's own init call. Every caller must join the one
 * recovery, and a completed one must never sweep live claims again.
 */
describe("agent mail startup recovery", () => {
  test("a worker claim that arrives first starts recovery and waits for it", async () => {
    const { storage, dataDir } = await fixture();
    const service = mailService(storage);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const interrupted = spyOn(storage, "listInterruptedAgentMailInjects").mockImplementation(
      async () => {
        entered.resolve();
        await gate.promise;
        return [];
      },
    );
    const listed = spyOn(storage, "listPendingAgentMailInjects");
    try {
      let claimed = false;
      const claim = service
        .claimPipelineWorkerMail("recipient", "agent", "request-1")
        .finally(() => (claimed = true));
      await entered.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(claimed).toBe(false);
      expect(listed).not.toHaveBeenCalled();
      // The backend's own startup call joins the same recovery.
      const startup = service.init();
      expect(service.refreshPresence()).toBe(startup);
      gate.resolve();
      await Promise.all([claim, startup]);
      expect(interrupted).toHaveBeenCalledTimes(1);
      // A later init, drain or claim never sweeps again.
      await service.init();
      await service.drainInjects();
      await service.claimPipelineWorkerMail("recipient", "agent", "request-2");
      expect(interrupted).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      listed.mockRestore();
      interrupted.mockRestore();
      await service.shutdown();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a failed recovery hands out no mail and is retried by the next drain", async () => {
    const { storage, dataDir } = await fixture();
    const service = mailService(storage);
    const realSync = storage.synchronizeAgentMailboxes.bind(storage);
    let failures = 1;
    const sync = spyOn(storage, "synchronizeAgentMailboxes").mockImplementation(async () => {
      if (failures-- > 0) throw new Error("storage unavailable");
      return realSync();
    });
    const interrupted = spyOn(storage, "listInterruptedAgentMailInjects");
    const listed = spyOn(storage, "listPendingAgentMailInjects");
    try {
      expect(await service.claimPipelineWorkerMail("recipient", "agent", "request-1")).toBeNull();
      expect(interrupted).not.toHaveBeenCalled();
      expect(listed).not.toHaveBeenCalled();
      await service.drainInjects();
      expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(interrupted).toHaveBeenCalledTimes(1);
    } finally {
      sync.mockRestore();
      listed.mockRestore();
      interrupted.mockRestore();
      await service.shutdown();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("shutdown waits for a recovery still running in the background", async () => {
    const { storage, dataDir } = await fixture();
    const service = mailService(storage);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const interrupted = spyOn(storage, "listInterruptedAgentMailInjects").mockImplementation(
      async () => {
        entered.resolve();
        await gate.promise;
        return [];
      },
    );
    const finish = spyOn(storage, "recoverInterruptedAgentMailInjects");
    try {
      void service.init();
      await entered.promise;
      let stopped = false;
      const shutdown = service.shutdown().then(() => (stopped = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      gate.resolve();
      await shutdown;
      expect(finish).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      finish.mockRestore();
      interrupted.mockRestore();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
