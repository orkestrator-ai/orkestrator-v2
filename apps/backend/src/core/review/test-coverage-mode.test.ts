import { describe, expect, test } from "bun:test";
import { isMultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  LENIENT_TEST_COVERAGE_STEPS,
  type ReviewTestCoverageMode,
} from "@orkestrator/protocol/review-test-coverage";
import { multiReviewGraphRunId } from "./graph-engine.js";
import {
  multiReviewInterleavingWorld,
  REAL_AGENT_NODE,
} from "./graph-interleaving-test-support.js";
import { advanceUntil, consolidatedReport, Provider, withService } from "./service-test-support.js";
import { LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE } from "./multi-review-prompts.js";

/** The mode a Multi Review takes at its start, and keeps on both engines. */

const isConsolidation = (prompt: string) => prompt.includes("<multi-review-reports-json>");

describe("Multi Review test coverage mode", () => {
  test.each([
    { app: "strict", project: "lenient", expected: "lenient" },
    { app: "lenient", project: "strict", expected: "strict" },
    { app: "lenient", project: undefined, expected: "lenient" },
    { app: undefined, project: undefined, expected: "strict" },
  ] as const)(
    "app $app, project $project: every step is $expected although the settings change",
    async ({ app, project, expected }) => {
      const provider = new Provider();
      provider.reviewerReport = consolidatedReport;
      await withService(
        "env-coverage-mode",
        provider,
        async ({ service, storage, start, snapshot }) => {
          if (app) await storage.patchGlobalConfig({ reviewTestCoverage: app });
          if (project)
            await storage.patchRepositoryConfig("project-1", { reviewTestCoverage: project });
          // Another project's choice never applies here.
          await storage.patchRepositoryConfig("project-2", {
            reviewTestCoverage: expected === "lenient" ? "strict" : "lenient",
          });
          const { id } = await start();
          const flipped: ReviewTestCoverageMode = expected === "lenient" ? "strict" : "lenient";
          await storage.patchGlobalConfig({ reviewTestCoverage: flipped });
          await storage.patchRepositoryConfig("project-1", { reviewTestCoverage: flipped });

          const ready = await advanceUntil(
            service,
            snapshot,
            id,
            (current) => current.phase === "ready",
          );

          // Strict is written as an absent field, which older readers accept.
          expect(ready.reviewTestCoverage).toBe(expected === "lenient" ? "lenient" : undefined);
          expect(isMultiReviewWorkflow(ready)).toBe(true);
          const prompts = [...provider.sends.values()].map((sent) => sent.prompt);
          const consolidations = prompts.filter(isConsolidation);
          const reviewers = prompts.filter(
            (prompt) => !isConsolidation(prompt) && prompt.includes("reviewer 1 of"),
          );
          expect(consolidations).toHaveLength(1);
          expect(reviewers.length).toBeGreaterThan(0);
          const lenient = expected === "lenient";
          for (const prompt of reviewers) {
            expect(prompt.includes(LENIENT_TEST_COVERAGE_STEPS)).toBe(lenient);
          }
          expect(consolidations[0]!.includes(LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE)).toBe(
            lenient,
          );
        },
        { packageFlow: true },
      );
    },
  );

  test("a mode sent with the start wins over this node's settings", async () => {
    await withService("env-coverage-sent", new Provider(), async ({ service, storage }) => {
      await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      const model = { agent: "claude" as const, model: "opus" };
      const sent = await service.start(
        {
          environmentId: "env-coverage-sent",
          projectId: "project-1",
          targetBranch: "main",
          reviewers: [model],
          addressFindingsModel: model,
        },
        undefined,
        "strict",
      );
      expect(sent.reviewTestCoverage).toBeUndefined();
    });
  });

  test("the graph engine keeps the recorded mode and its reviewers are asked for it", async () => {
    const world = await multiReviewInterleavingWorld({ realAgentNodes: [REAL_AGENT_NODE] });
    try {
      await world.storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      const process = world.start();
      await process.ready;
      const started = await world.startReview();
      await world.storage.patchGlobalConfig({ reviewTestCoverage: "strict" });
      const runId = multiReviewGraphRunId(started.id);
      for (let pass = 0; pass < 40 && world.provider.turns().length === 0; pass += 1) {
        await process.service.advanceNow(started.id);
        if (await world.run(runId)) await process.graphRuns.advanceNow(runId);
        await world.provider.settle();
      }
      expect(started.reviewTestCoverage).toBe("lenient");
      expect((await world.run(runId))?.launch?.reviewTestCoverage).toBe("lenient");
      expect(world.provider.turns()[0]?.prompt).toContain(LENIENT_TEST_COVERAGE_STEPS);
    } finally {
      await world.cleanup();
    }
  }, 30_000);
});
