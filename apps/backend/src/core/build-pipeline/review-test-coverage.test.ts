import { describe, expect, test } from "bun:test";
import { isBuildPipeline, type BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { LENIENT_TEST_COVERAGE_STEPS } from "@orkestrator/protocol/review-test-coverage";
import {
  advanceUntil,
  startInput,
  withPipeline,
  type FanoutProvider,
} from "./review-fanout-test-support.js";
import { LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE } from "../review/multi-review-prompts.js";

/** The test coverage mode a round's review starts with, and what keeps or renews it. */

const PANEL = [
  { agent: "claude" as const, model: "opus" },
  { agent: "claude" as const, model: "sonnet" },
];

const reviewerPrompts = (provider: FanoutProvider) =>
  provider.sent.filter((sent) => /^review-\d/.test(sent.sessionId)).map((sent) => sent.prompt);
const consolidationPrompts = (provider: FanoutProvider) =>
  provider.sent.filter((sent) => sent.sessionId.includes("consolidation")).map((s) => s.prompt);
const reviewModes = (pipeline: BuildPipeline) =>
  pipeline.sessions
    .filter((session) => session.phase === "review" && session.supersededBy === undefined)
    .map((session) => session.reviewTestCoverage);

describe("build pipeline review test coverage mode", () => {
  test("a panel finishes in the mode it started with and its sessions say so", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      await storage.patchRepositoryConfig("project-1", { reviewTestCoverage: "lenient" });
      const started = await service.start(startInput(PANEL));
      await advanceUntil(service, read, started.id, "reviewing");
      await storage.patchRepositoryConfig("project-1", { reviewTestCoverage: "strict" });

      const addressing = await advanceUntil(service, read, started.id, "addressing-findings", 30);

      expect(addressing.phase).toBe("addressing-findings");
      expect(isBuildPipeline(addressing)).toBe(true);
      expect(reviewModes(addressing)).toEqual(["lenient", "lenient", "lenient"]);
      expect(reviewerPrompts(provider).length).toBeGreaterThanOrEqual(2);
      for (const prompt of reviewerPrompts(provider)) {
        expect(prompt).toContain(LENIENT_TEST_COVERAGE_STEPS);
      }
      expect(consolidationPrompts(provider)[0]).toContain(LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE);

      // Merging the same reports again stays in the mode they were written in.
      provider.runningConsolidation = true;
      const consolidation = addressing.sessions.find((s) => s.label === "Consolidation")!;
      const restarted = await service.restartStep(started.id, consolidation.sessionKey);
      expect(restarted.reviewTestCoverage?.mode).toBe("lenient");
    });
  });

  test("a single reviewer follows the app setting", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      const started = await service.start(startInput([PANEL[0]!]));
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings", 30);
      expect(reviewModes(addressing)).toEqual(["lenient"]);
      expect(provider.sent.some((sent) => sent.prompt.includes(LENIENT_TEST_COVERAGE_STEPS))).toBe(
        true,
      );
    });
  });

  test("asking for the review again takes the setting in force then", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(startInput(PANEL));
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      expect((await read(started.id)).reviewTestCoverage?.mode).toBe("strict");

      await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      await service.retryReview(started.id);
      for (let pass = 0; pass < 8; pass += 1) {
        if ((await read(started.id)).reviewTestCoverage) break;
        await service.advanceNow(started.id);
      }
      expect((await read(started.id)).reviewTestCoverage?.mode).toBe("lenient");
    });
  });

  for (const from of ["review", "build"] as const) {
    test(`restarting from the ${from} stage in one round takes the setting in force then`, async () => {
      await withPipeline(async ({ service, storage, read, provider }) => {
        await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
        const started = await service.start(startInput([PANEL[0]!]));
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings", 30);
        expect(reviewModes(addressing)).toEqual(["lenient"]);
        const stage = addressing.sessions.find(
          (session) => session.phase === from && session.supersededBy === undefined,
        )!;
        await storage.patchGlobalConfig({ reviewTestCoverage: "strict" });
        const sent = provider.sent.length;

        const restarted = await service.restartStep(started.id, stage.sessionKey);
        expect(restarted.iteration).toBe(addressing.iteration);
        const again = await advanceUntil(service, read, started.id, "addressing-findings", 30);

        expect(again.phase).toBe("addressing-findings");
        expect(again.reviewTestCoverage).toEqual({
          iteration: addressing.iteration,
          mode: "strict",
        });
        expect(reviewModes(again)).toEqual(["strict"]);
        for (const { prompt } of provider.sent.slice(sent)) {
          expect(prompt).not.toContain(LENIENT_TEST_COVERAGE_STEPS);
        }
      });
    });
  }

  test("a build started for another machine's project keeps that project's mode", async () => {
    await withPipeline(async ({ service, storage, read }) => {
      await storage.patchGlobalConfig({ reviewTestCoverage: "strict" });
      const started = await service.start(
        startInput(PANEL),
        undefined,
        undefined,
        undefined,
        "lenient",
      );
      const reviewing = await advanceUntil(service, read, started.id, "reviewing");
      expect(reviewing.reviewTestCoverage?.mode).toBe("lenient");
    });
  });
});
