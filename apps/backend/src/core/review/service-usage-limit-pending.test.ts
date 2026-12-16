// A Multi Review step whose usage-limit decision was waiting when a sibling's
// resend replaced the shared bridge. The replacement reports idle without the
// old error, so the step has to finish that decision rather than read the
// silence as a missing result.
import { expect, test } from "bun:test";
import type { UsageLimitStopVerdict } from "@orkestrator/protocol/agent-account-auto-switch";
import { Provider, advanceUntil, cleanReport, withService } from "./service-test-support.js";

const LIMIT = "You've hit your usage limit.";

function harness(verdicts: UsageLimitStopVerdict[]) {
  const provider = new Provider(false);
  const calls: Array<{ requestId: string; resends: number; error?: string }> = [];
  const pending = new Set<string>();
  Object.assign(provider, {
    hasPendingLimitStop: (requestId: string) => pending.has(requestId),
    usageLimitStop: async (input: { requestId: string; resends: number; error?: string }) => {
      calls.push({ requestId: input.requestId, resends: input.resends, error: input.error });
      return verdicts.shift() ?? "stop";
    },
  });
  return { provider, calls, pending };
}

/** Runs to a sent consolidation step and returns its first request and session. */
async function consolidating(
  context: Parameters<Parameters<typeof withService>[2]>[0],
  environmentId: string,
) {
  const { service, start, snapshot, workflowResults } = context;
  const codex = { agent: "codex" as const, model: "default" };
  const started = await start([codex], codex);
  const reviewing = await advanceUntil(service, snapshot, started.id, (workflow) =>
    Boolean(workflow.reviewers[0]?.requestId),
  );
  await workflowResults!.submit(
    { environmentId, projectId: "project-1" },
    reviewing.reviewers[0]!.requestId!,
    cleanReport,
  );
  const workflow = await advanceUntil(
    service,
    snapshot,
    started.id,
    (current) =>
      current.activeRequest?.kind === "consolidate" && current.activeRequest.state === "sent",
  );
  return {
    workflowId: started.id,
    requestId: workflow.activeRequest!.requestId,
    sessionId: (workflow.reviewSession ?? workflow.addressFindingsSession)!.providerSessionId,
  };
}

test("a waiting step whose bridge a sibling replaced asks again and continues", async () => {
  const environmentId = "env-pending-limit-resend";
  const { provider, calls, pending } = harness(["wait", "resend"]);
  await withService(
    environmentId,
    provider,
    async (context) => {
      const { service, snapshot } = context;
      const step = await consolidating(context, environmentId);
      provider.sessionFailures.set(step.sessionId, LIMIT);
      await service.advanceNow(step.workflowId);
      expect((await snapshot(step.workflowId))?.activeRequest?.requestId).toBe(step.requestId);

      // The sibling's resend replaced the bridge: idle, no error, still pending.
      provider.sessionFailures.delete(step.sessionId);
      pending.add(step.requestId);
      await service.advanceNow(step.workflowId);
      const queued = (await snapshot(step.workflowId))!;
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ requestId: step.requestId, resends: 0 });
      expect(calls[1]?.error).toBeUndefined();
      expect(queued.phase).toBe("consolidating");
      expect(queued.activeRequest).toMatchObject({
        kind: "consolidate",
        state: "prepared",
        usageLimitResends: 1,
      });
      expect(queued.activeRequest?.requestId).not.toBe(step.requestId);
      expect(queued.activeRequest?.resultReminderSent).toBeUndefined();
    },
    { toolMode: true },
  );
});

test("a waiting step whose decision ends in stop keeps a result it submitted", async () => {
  const environmentId = "env-pending-limit-stop-kept";
  const { provider, calls, pending } = harness(["stop"]);
  await withService(
    environmentId,
    provider,
    async (context) => {
      const { service, snapshot, workflowResults } = context;
      const step = await consolidating(context, environmentId);
      pending.add(step.requestId);
      await workflowResults!.submit(
        { environmentId, projectId: "project-1" },
        step.requestId,
        cleanReport,
      );
      await service.advanceNow(step.workflowId);
      expect(calls).toEqual([{ requestId: step.requestId, resends: 0, error: undefined }]);
      expect((await snapshot(step.workflowId))?.phase).toBe("ready");
    },
    { toolMode: true },
  );
});

test("a waiting step whose decision ends in stop fails without a result", async () => {
  const environmentId = "env-pending-limit-stop-failed";
  const { provider, calls, pending } = harness(["stop"]);
  await withService(
    environmentId,
    provider,
    async (context) => {
      const { service, snapshot } = context;
      const step = await consolidating(context, environmentId);
      pending.add(step.requestId);
      await service.advanceNow(step.workflowId);
      expect(calls).toHaveLength(1);
      const failed = (await snapshot(step.workflowId))!;
      expect(failed.phase).toBe("failed");
      expect(failed.activeRequest?.resultReminderSent).toBeUndefined();
    },
    { toolMode: true },
  );
});
