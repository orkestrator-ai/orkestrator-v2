/**
 * Resuming a Multi Review that an older version paused in its structured
 * Address Findings step (then called Fix). Nothing starts that step any more.
 */
import { expect, test } from "bun:test";
import {
  isMultiReviewWorkflow,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { upgradeMultiReviewVocabulary } from "../storage/workflow-vocabulary-upgrade.js";
import type { StorageService } from "../storage/service.js";
import { dispatchMultiReviewAddressFindingsPrompt } from "./address-findings-dispatch.js";
import {
  advanceUntil,
  autoPrInvoker,
  completedAddressFindings,
  consolidatedReport,
  Provider,
  seedLegacyFixingWorkflow,
  withService,
} from "./service-test-support.js";

const SESSION = "session-legacy-fix";

/** The saved review as the older version left it, under that version's names, then upgraded. */
async function seedPausedInFix(
  storage: StorageService,
  environmentId: string,
  options: { autoPr?: boolean; agent?: "codex"; requestIds?: string[] } = {},
): Promise<string> {
  const id = await seedLegacyFixingWorkflow(storage, environmentId, options.autoPr);
  const stored = (await storage.getMultiReviewWorkflow(id))!;
  const {
    activeRequest: _stopped,
    addressFindingsModel,
    addressFindingsSession,
    ...rest
  } = stored.snapshot as MultiReviewWorkflow;
  const agent = options.agent ? { agent: options.agent, model: "default" } : {};
  const former = {
    ...rest,
    phase: "paused",
    pausedFromPhase: "fixing",
    pausedStep: "fix",
    fixModel: { ...addressFindingsModel, ...agent },
    fixSession: {
      ...addressFindingsSession!,
      ...(options.requestIds ? { requestIds: options.requestIds } : {}),
      ...agent,
      status: "idle",
      completedAt: new Date(1).toISOString(),
    },
  };
  const upgraded = upgradeMultiReviewVocabulary({ [id]: { ...stored, snapshot: former } }) as {
    [id: string]: { snapshot: MultiReviewWorkflow };
  };
  const snapshot = upgraded[id]!.snapshot;
  expect(snapshot).toMatchObject({ phase: "paused", pausedStep: "address-findings" });
  expect(isMultiReviewWorkflow(snapshot)).toBe(true);
  await storage.saveMultiReviewWorkflow(
    id,
    environmentId,
    stored.version,
    snapshot,
    stored.revision,
  );
  return id;
}

test("a review an older version paused in its Fix step goes on in the same session", async () => {
  const provider = new Provider();
  const pr = autoPrInvoker();
  const environmentId = "env-legacy-fix-resume";
  await withService(
    environmentId,
    provider,
    async ({ service, storage, snapshot }) => {
      const id = await seedPausedInFix(storage, environmentId, { autoPr: true });

      const resumed = await service.resumeStep(id, "address-findings");

      expect(resumed.phase).toBe("addressing-findings");
      // What is stored is what every reader checks: an invalid record is hidden for good.
      expect(isMultiReviewWorkflow(await snapshot(id))).toBe(true);
      expect(resumed.activeRequest?.kind).toBe("address-findings");
      const requestId = resumed.activeRequest!.requestId;
      expect(["consolidate-1", "fix-1"]).not.toContain(requestId);

      const completed = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.phase === "completed",
      );
      expect(completed.addressFindingsResult).toMatchObject({ complete: true });
      expect(completed.addressFindingsSession).toMatchObject({
        providerSessionId: SESSION,
        status: "idle",
      });
      expect(completed.consolidatedReport).toEqual(consolidatedReport);
      // One turn, writable, and no session of its own.
      expect(provider.addressFindingsSends).toBe(1);
      expect(provider.sends.get(requestId)?.options).toMatchObject({
        mode: "build",
        readOnly: false,
      });
      expect(provider.creates).toHaveLength(0);
      await service.advanceNow(id);
      expect(pr.launches).toHaveLength(1);
    },
    { invoke: pr.invoke },
  );
});

test("the resumed Fix step submits through the result tool where the provider has one", async () => {
  const provider = new Provider(false);
  provider.statusValue = "running";
  const environmentId = "env-legacy-fix-resume-tool";
  await withService(
    environmentId,
    provider,
    async ({ service, storage, snapshot, workflowResults }) => {
      const id = await seedPausedInFix(storage, environmentId, { agent: "codex" });
      await service.resumeStep(id, "address-findings");
      const sent = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.activeRequest?.state === "sent",
      );
      expect(sent.activeRequest?.resultTransport).toBe("tool-v1");
      await workflowResults!.submit(
        { environmentId, projectId: "project-1" },
        sent.activeRequest!.requestId,
        completedAddressFindings,
      );
      provider.statusValue = "idle";
      const completed = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.phase === "completed",
      );
      expect(completed.addressFindingsResult).toMatchObject({ complete: true });
    },
    { toolMode: true },
  );
});

test("a resumed Fix step whose session already lists the most requests stays readable", async () => {
  const provider = new Provider();
  // A correction adds one more request to the same full list.
  provider.invalidAddressFindingsResults = 1;
  const environmentId = "env-legacy-fix-full-history";
  const requestIds = Array.from({ length: 256 }, (_, index) => `request-${index}`);
  await withService(environmentId, provider, async ({ service, storage, snapshot }) => {
    const id = await seedPausedInFix(storage, environmentId, { requestIds });

    const resumed = await service.resumeStep(id, "address-findings");

    const requestId = resumed.activeRequest!.requestId;
    expect(isMultiReviewWorkflow(await snapshot(id))).toBe(true);
    expect(resumed.addressFindingsSession?.requestIds).toEqual([...requestIds.slice(1), requestId]);

    const completed = await advanceUntil(
      service,
      snapshot,
      id,
      (workflow) => workflow.phase === "completed",
    );
    expect(completed.addressFindingsResult).toMatchObject({ complete: true });
    expect(provider.sends.size).toBe(2);
    expect(completed.addressFindingsSession?.requestIds).toEqual([
      ...requestIds.slice(2),
      ...provider.sends.keys(),
    ]);
  });
});

test("the resumed Fix step can be paused and resumed again", async () => {
  const provider = new Provider(false);
  const environmentId = "env-legacy-fix-pause-again";
  await withService(environmentId, provider, async ({ service, storage, snapshot }) => {
    const id = await seedPausedInFix(storage, environmentId);
    const first = await service.resumeStep(id, "address-findings");
    await advanceUntil(
      service,
      snapshot,
      id,
      (workflow) => workflow.activeRequest?.state === "sent",
    );

    expect((await service.pauseStep(id, "address-findings")).phase).toBe("paused");
    const second = await service.resumeStep(id, "address-findings");

    expect(second.activeRequest?.requestId).not.toBe(first.activeRequest?.requestId);
    provider.returnStructured = true;
    await advanceUntil(service, snapshot, id, (workflow) => workflow.phase === "completed");
  });
});

test.each(["reported missing", "not on the record"])(
  "a paused Fix step whose session is %s ends at its report, which can be addressed",
  async (gone) => {
    const provider = new Provider();
    provider.statusOverrides.set(SESSION, "missing");
    const environmentId = `env-legacy-fix-gone-${gone.length}`;
    const prompts: string[] = [];
    const adopted: unknown[] = [];
    await withService(
      environmentId,
      provider,
      async ({ service, storage, snapshot }) => {
        const id = await seedPausedInFix(storage, environmentId);
        if (gone === "not on the record") {
          const stored = (await storage.getMultiReviewWorkflow(id))!;
          const { addressFindingsSession: _gone, ...snapshot } =
            stored.snapshot as MultiReviewWorkflow;
          await storage.saveMultiReviewWorkflow(id, environmentId, 1, snapshot, stored.revision);
        }

        const ended = await service.resumeStep(id, "address-findings");

        expect(ended.phase).toBe("ready");
        expect(ended.error).toContain("no longer exists");
        expect(ended.error).toContain("Choose Address Findings");
        expect(provider.sends.size).toBe(0);
        const opened = (await snapshot(id))!;
        expect(isMultiReviewWorkflow(opened)).toBe(true);
        expect(opened.consolidatedReport).toEqual(consolidatedReport);
        expect(await storage.getEnvironment(environmentId)).toMatchObject({
          agentActivityState: "idle",
        });

        await service.address(id);
        const addressed = await advanceUntil(
          service,
          snapshot,
          id,
          (workflow) => workflow.phase === "interactive" && !workflow.addressPromptPending,
        );
        expect(addressed.error).toBeUndefined();
        expect(addressed.addressFindingsSession?.providerSessionId).toBe("session-new");
        // The new session has not seen the review, so its prompt carries the findings.
        expect(adopted).toHaveLength(0);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(consolidatedReport.issues[0]!.title);
      },
      {
        serviceOptions: {
          dispatchAddressFindingsPrompt: (workflow) =>
            dispatchMultiReviewAddressFindingsPrompt(
              {
                adoptSession: async (input) => {
                  adopted.push(input);
                  return undefined as never;
                },
                ensureSession: async () => ({ providerSessionId: "session-new" }) as never,
                dispatchIntent: async (input) => {
                  prompts.push(input.prompt);
                  return { outcome: "accepted", requestId: input.requestId } as never;
                },
              },
              workflow,
            ),
        },
      },
    );
  },
);

test("Retry keeps the report of a review whose session was lost when Address Findings cannot start", async () => {
  const provider = new Provider();
  provider.statusOverrides.set(SESSION, "missing");
  const environmentId = "env-legacy-fix-gone-retry";
  let reachable = false;
  await withService(
    environmentId,
    provider,
    async ({ service, storage, snapshot }) => {
      const id = await seedPausedInFix(storage, environmentId);
      expect((await service.resumeStep(id, "address-findings")).phase).toBe("ready");
      await service.address(id);
      const failed = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.phase === "failed",
      );
      expect(failed.error).toBe("The bridge is unavailable");
      expect(failed.addressFindingsSession).toBeUndefined();

      const retried = await service.retry(id);

      expect(retried.phase).toBe("ready");
      expect(retried.error).toBeUndefined();
      expect(retried.consolidatedReport).toEqual(consolidatedReport);
      await service.advanceNow(id);
      expect(await snapshot(id)).toMatchObject({ phase: "ready", consolidatedReport });
      // Nothing was consolidated again.
      expect(provider.creates).toHaveLength(0);
      expect(provider.sends.size).toBe(0);

      reachable = true;
      await service.address(id);
      const addressed = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.phase === "interactive" && !workflow.addressPromptPending,
      );
      expect(addressed.addressFindingsSession?.providerSessionId).toBe("session-new");
    },
    {
      serviceOptions: {
        addressFindingsDispatchRetryMs: 0,
        maxAddressFindingsDispatchAttempts: 3,
        dispatchAddressFindingsPrompt: (workflow) =>
          dispatchMultiReviewAddressFindingsPrompt(
            {
              adoptSession: async () => undefined as never,
              ensureSession: async () => {
                if (!reachable) throw new Error("The bridge is unavailable");
                return { providerSessionId: "session-new" } as never;
              },
              dispatchIntent: async (input) =>
                ({ outcome: "accepted", requestId: input.requestId }) as never,
            },
            workflow,
          ),
      },
    },
  );
});

test("a provider that cannot be reached on resume fails the step and keeps its findings", async () => {
  const environmentId = "env-legacy-fix-unreachable";
  await withService(
    environmentId,
    new Provider(),
    async ({ service, storage, snapshot }) => {
      const id = await seedPausedInFix(storage, environmentId);
      await service.resumeStep(id, "address-findings");
      const failed = await advanceUntil(
        service,
        snapshot,
        id,
        (workflow) => workflow.phase === "failed",
      );
      expect(failed.error).toContain("The environment is stopped");
      expect(failed.consolidatedReport).toEqual(consolidatedReport);

      const retried = await service.retry(id);
      expect(retried.phase).toBe("ready");
      expect(retried.consolidatedReport).toEqual(consolidatedReport);
    },
    {
      createProvider: async () => {
        throw new Error("The environment is stopped");
      },
    },
  );
});
