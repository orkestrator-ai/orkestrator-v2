import { describe, expect, spyOn, test } from "bun:test";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { StorageService } from "../storage/service.js";
import * as fanout from "./review-fanout-test-support.js";
import { pipeline, startInput, withService } from "./service-test-support.js";
import { commit, FakeRepository, testList, withNewOrderBuild } from "./test-step-test-support.js";

/**
 * A build goes all the way while no read of the project notes works: its
 * prompts, its review packages, its reviewers' shared context and its Test
 * step each read them (docs/architecture/backend-operations.md, "When the
 * notes cannot be read").
 */
async function withoutReadableNotes(storage: StorageService, run: () => Promise<void>) {
  const logs = captureLogs();
  const notes = spyOn(storage.kanban, "getProjectNotes");
  notes.mockRejectedValue(new Error("disk I/O error"));
  try {
    await run();
    expect(notes).toHaveBeenCalled();
    expect(logs.records().map(({ event }) => event)).toContain("project-notes.read-failed");
  } finally {
    notes.mockRestore();
    logs.restore();
  }
}

describe("a build whose project notes cannot be read", () => {
  test("is packaged, reviewed, asked for its test list, tested and completed", async () => {
    const repo = new FakeRepository();
    // Build names no test, so Fix is asked for the list.
    repo.handovers = [
      { list: testList([]), commit: commit("a") },
      { list: testList(["src/app.test.ts"]) },
    ];
    await withNewOrderBuild(repo, async (build) => {
      await withoutReadableNotes(build.storage, async () => {
        await build.until((value) => value.phase === "complete");
        expect(build.phases).toContain("addressing-findings");
        expect(repo.ran.map(({ command }) => command)).toContain("bun test src/app.test.ts");
      });
    });
  });

  test.each(["preparation", "validation plan"] as const)(
    "is packaged from its %s when it validates before the review",
    async (handover) => {
      await withService(
        async (service, storage, provider, invocations, controls) => {
          const structured = provider.structured.bind(provider);
          provider.structured = async <T>(sessionId: string, requestId: string) =>
            handover === "validation plan" && provider.phases.get(sessionId) === "build"
              ? ({
                  ok: true,
                  provider: "claude",
                  requestId,
                  value: { headRef: controls.currentHead, commands: [], limitations: ["None."] },
                } as StructuredOutputResult<T>)
              : structured<T>(sessionId, requestId);
          await withoutReadableNotes(storage, async () => {
            const started = await service.start(startInput());
            let current = await pipeline(storage, started.id);
            for (let pass = 0; pass < 12 && current.phase !== "verifying"; pass += 1) {
              await service.advanceNow(started.id);
              current = await pipeline(storage, started.id);
            }
            expect(current.error).toBeUndefined();
            expect(current.phase).toBe("verifying");
          });
          const packaged = invocations.filter((call) => call.command === "generate_review_package");
          expect(packaged).toHaveLength(1);
          // Each hand-over is packaged in a place of its own.
          expect("validationPlan" in packaged[0]!.args).toBe(handover === "validation plan");
        },
        { completeEmptyValidation: true },
      );
    },
  );

  test("gives every reviewer of its panel a prompt", async () => {
    await fanout.withPipeline(async ({ service, storage, read, provider }) => {
      await withoutReadableNotes(storage, async () => {
        const started = await service.start(fanout.startInput(fanout.fourReviewers()));
        const verifying = await fanout.advanceUntil(service, read, started.id, "verifying");
        expect(verifying.phase).toBe("verifying");
        const reviewers = provider.sent.filter(({ sessionId }) => /review-\d/.test(sessionId));
        expect(reviewers.length).toBeGreaterThanOrEqual(4);
      });
    });
  });
});
