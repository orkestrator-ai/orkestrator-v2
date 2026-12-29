import {
  ProviderUnreachableError,
  type ProviderSessionObservation,
} from "../agent-provider-contract.js";
import { describe, expect, spyOn, test } from "bun:test";
import { RecordingEfficiencyObserver } from "../review/efficiency.js";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import { newReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import {
  MAX_BUILD_PIPELINE_REVIEWERS,
  REVIEW_PACKAGE_SESSION_LABEL,
  pipelineIndependentReviewLabel,
} from "@orkestrator/protocol/build-pipeline";
import { REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS } from "@orkestrator/protocol/review-fanout";
import type { ReviewerRecord } from "@orkestrator/protocol/review-fanout";
import { promptCarrierJson } from "@orkestrator/protocol/review-evidence-frames";
import {
  STRUCTURED_REVIEW_MAX_TEXT_BYTES,
  STRUCTURED_REVIEW_REPORT_JSON_SCHEMA,
  type StructuredReviewReport,
} from "@orkestrator/protocol/structured-review";
import { workflowResultProviderSchema } from "../workflows/result-registry.js";
import {
  REVIEW_RESULT_COMMIT_NUDGE_MS,
  deriveConsolidatedProvenance,
  parseStructuredReportResult,
} from "../review/fanout.js";
import {
  HEAD,
  advanceUntil,
  fourReviewers,
  reportFor,
  reviewerSessionCreates,
  rewritePipeline,
  startInput,
  withPipeline,
} from "./review-fanout-test-support.js";

test("consolidation accepts more than 100 distinct source findings without a drop repair", () => {
  const source = reportFor("source", "Finding").issues[0]!;
  const issues = Array.from({ length: 101 }, (_, index) => ({
    ...source,
    title: `Finding ${index + 1}`,
  }));
  const reviewers: ReviewerRecord[] = [issues.slice(0, 51), issues.slice(51)].map(
    (sourceIssues, index) => ({
      id: `reviewer-${index + 1}`,
      agent: "claude",
      model: "opus",
      status: "completed",
      report: { ...reportFor("source"), issues: sourceIssues },
    }),
  );
  const consolidated = {
    ...reportFor("consolidated"),
    issues: issues.map((issue, index) => ({
      ...issue,
      reviewSourceIds: [
        index < 51 ? `reviewer-1/issue-${index + 1}` : `reviewer-2/issue-${index - 50}`,
      ],
    })),
  };
  const result = parseStructuredReportResult(
    { ok: true, provider: "claude", requestId: "consolidate", value: consolidated },
    reviewers,
  );
  expect(result.success).toBe(true);
  if (result.success) {
    expect(deriveConsolidatedProvenance(result.data, reviewers).issues).toEqual([]);
  }
  const overflow = parseStructuredReportResult(
    {
      ok: true,
      provider: "claude",
      requestId: "overflow",
      value: { ...consolidated, issues: [...consolidated.issues, consolidated.issues[0]!] },
    },
    reviewers,
  );
  expect(overflow.success).toBe(false);
  if (!overflow.success) expect(overflow.error.message).not.toContain("drop");
});

describe("build pipeline multi-model review", () => {
  test("reads the shared model catalogue once for the whole reviewer panel", async () => {
    await withPipeline(async ({ service, storage, read, commands }) => {
      const config = await storage.loadConfig();
      config.global.agentSettings = {
        platforms: { claude: { fastMode: true } },
      };
      await storage.saveConfig(config);
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );

      const reviewing = await advanceUntil(service, read, started.id, "reviewing");
      expect(reviewing.reviewFanout?.reviewers.map((reviewer) => reviewer.fastMode)).toEqual([
        true,
        true,
      ]);

      // Every reviewer resolves against the same environment, and the command
      // behind this can wait on live bridge catalogue fetches. One read for the
      // panel, not one per reviewer.
      expect(commands.filter((command) => command === "get_native_agent_model_catalog")).toEqual([
        "get_native_agent_model_catalog",
      ]);
    });
  });

  test("applies each reviewer's Fast or Normal platform default", async () => {
    await withPipeline(async ({ service, storage, read, provider, providers }) => {
      const config = await storage.loadConfig();
      config.global.agentSettings = {
        platforms: {
          claude: { fastMode: true },
          codex: { fastMode: false },
        },
      };
      await storage.saveConfig(config);
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "codex", model: "gpt-5.4" },
        ]),
      );

      const reviewing = await advanceUntil(service, read, started.id, "reviewing");
      expect(reviewing.reviewFanout?.reviewers.map((reviewer) => reviewer.fastMode)).toEqual([
        true,
        false,
      ]);
      await service.advanceNow(started.id);

      expect(provider.created.find((entry) => entry.label === "Review 1")?.options?.fastMode).toBe(
        true,
      );
      expect(providers.get("codex")?.created[0]?.options?.fastMode).toBe(false);
      expect(provider.sent.find((entry) => entry.sessionId.includes("review-1"))?.fastMode).toBe(
        true,
      );
      expect(providers.get("codex")?.sent[0]?.fastMode).toBe(false);
    });
  });

  test.each([true, false])(
    "reviewer and consolidation restarts forward explicit speed %s",
    async (fastMode) => {
      await withPipeline(async ({ service, storage, read, provider }) => {
        const config = await storage.loadConfig();
        config.global.agentSettings = { platforms: { claude: { fastMode: !fastMode } } };
        await storage.saveConfig(config);
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        let current = await advanceUntil(service, read, started.id, "addressing-findings");
        const reviewer = current.sessions.find((session) => session.label === "Review 1")!;
        await service.restartStep(started.id, reviewer.sdkSessionId, {
          agent: "claude",
          model: "opus",
          reasoningEffort: "high",
          fastMode,
        });
        current = await advanceUntil(service, read, started.id, "addressing-findings");
        expect(
          provider.created.filter((entry) => entry.label === "Review 1").at(-1)?.options,
        ).toMatchObject({ model: "opus", effort: "high", fastMode });
        const consolidation = current.sessions
          .filter((session) => session.label === "Consolidation" && !session.supersededBy)
          .at(-1)!;
        await service.restartStep(started.id, consolidation.sdkSessionId, {
          agent: "claude",
          model: "opus",
          reasoningEffort: "high",
          fastMode,
        });
        await advanceUntil(service, read, started.id, "addressing-findings");
        expect(
          provider.created.filter((entry) => entry.label === "Review · Consolidation").at(-1)
            ?.options,
        ).toMatchObject({ model: "opus", effort: "high", fastMode });
      });
    },
  );

  test("a single reviewer keeps the classic one-session review stage", async () => {
    await withPipeline(async ({ service, read, providers }) => {
      const started = await service.start(startInput([{ agent: "claude", model: "opus" }]));
      const stored = await read(started.id);
      // Normalised away on the way in: a one-entry panel is the stage the
      // pipeline has always run, and storing it would open a consolidation turn
      // that merges one report into itself.
      expect(stored.reviewers).toBeUndefined();
      expect(stored.reviewPreparation).toBeUndefined();

      await advanceUntil(service, read, started.id, "reviewing");
      expect(
        [...providers.values()].flatMap((provider) =>
          provider.created.filter((entry) => entry.label === REVIEW_PACKAGE_SESSION_LABEL),
        ),
      ).toEqual([]);
    });
  });

  test("uses a configured preparation model before a single-reviewer stage", async () => {
    await withPipeline(async ({ service, read, providers }) => {
      const started = await service.start({
        ...startInput([{ agent: "claude", model: "opus" }]),
        reviewPreparation: {
          agent: "codex",
          model: "review-coordinator",
          reasoningEffort: "medium",
        },
      });

      const reviewing = await advanceUntil(service, read, started.id, "reviewing");

      expect(reviewing.phase).toBe("reviewing");
      expect(reviewing.reviewers).toBeUndefined();
      expect(providers.get("codex")!.created).toContainEqual(
        expect.objectContaining({
          phase: "package-preparation",
          label: REVIEW_PACKAGE_SESSION_LABEL,
          options: expect.objectContaining({
            model: "review-coordinator",
            effort: "medium",
          }),
        }),
      );
      expect(providers.get("claude")!.created).toContainEqual(
        expect.objectContaining({ phase: "review" }),
      );
    });
  });

  test("fans out to every reviewer, consolidates, then addresses the merged report", async () => {
    await withPipeline(async ({ service, read, provider, packageGeneration }) => {
      provider.usageFromMessages = () => ({
        usedTokens: 12_345,
        sessionTokens: 12_345,
        cacheReadTokens: 9_000,
      });
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const reviewing = await advanceUntil(service, read, started.id, "reviewing");
      expect(reviewing.phase).toBe("reviewing");
      expect(reviewing.reviewFanout?.reviewers).toHaveLength(2);
      expect(reviewing.reviewFanout?.snapshot).toBeUndefined();
      expect(reviewing.reviewPackage?.headRef).toBe(HEAD);

      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
      // Both reviewers ran, and each is visible as its own pipeline session so
      // a user watching the build can read them.
      const reviewLabels = provider.created
        .filter((entry) => entry.phase === "review")
        .map((entry) => entry.label);
      expect(reviewLabels).toContain("Review 1");
      expect(reviewLabels).toContain("Review 2");
      expect(reviewLabels).toContain("Review · Consolidation");
      const reviewCreates = provider.created.filter((entry) => entry.phase === "review");
      expect(reviewCreates).not.toHaveLength(0);
      for (const created of reviewCreates) {
        expect(created.options?.policy).toMatchObject({
          id: "pipeline",
          sandbox: "none",
          networkAccess: "full",
        });
      }
      expect(
        reviewCreates.find((entry) => entry.label === "Review · Consolidation")?.options?.policy,
      ).toMatchObject({ id: "pipeline" });
      // Reviewers read the immutable package, so they are read-only like
      // Multi Review's: plan mode and the mutation boundary on the session and
      // on every turn. Consolidation only writes a report, so it is too.
      for (const created of reviewCreates) {
        expect(created.options).toMatchObject({ mode: "plan", readOnly: true });
      }
      for (const sent of provider.sent.filter((entry) => entry.sessionId.startsWith("review-"))) {
        expect(sent).toMatchObject({ mode: "plan", readOnly: true });
      }
      // The panel's read-only guard baseline was taken before any reviewer ran.
      expect(reviewing.reviewFanout?.workspaceBaseline).toMatchObject({ head: HEAD, paths: [] });
      const reviewerPrompts = provider.sent.filter(
        (entry) =>
          entry.sessionId.includes("review-") && !entry.sessionId.includes("consolidation"),
      );
      expect(reviewerPrompts).toHaveLength(2);
      expect(reviewerPrompts.every((entry) => entry.prompt.includes("review-package-"))).toBe(true);
      // One check admits the reviewer wave, and address rechecks the evidence;
      // admission is still not repeated inside each reviewer's prompt.
      expect(packageGeneration.verificationCount).toBe(2);
      expect(
        reviewerPrompts.every((entry) =>
          entry.prompt.includes("Do not modify, create, or delete files"),
        ),
      ).toBe(true);
      expect(
        addressing.sessions.filter((session) => session.label.startsWith("Review")).length,
      ).toBeGreaterThanOrEqual(2);
      // Settled reviewers must not still read as running in the build tab.
      const reviewSessions = addressing.sessions.filter((session) =>
        /^Review \d+$/.test(session.label),
      );
      expect(reviewSessions).toHaveLength(2);
      expect(reviewSessions.every((session) => session.status === "idle")).toBe(true);
      expect(reviewSessions.every((session) => session.reviewReport !== undefined)).toBe(true);
      // Reviewers run concurrently and each session is mirrored when its
      // reviewer is first observed, so array order is admission order. The
      // panel slot lives in the label, which is what binds a model to it.
      expect(
        Object.fromEntries(reviewSessions.map((session) => [session.label, session.model])),
      ).toEqual({ "Review 1": "opus", "Review 2": "sonnet" });
      expect(reviewSessions.every((session) => session.completedAt !== undefined)).toBe(true);
      expect(reviewSessions.map((session) => session.tokenCount)).toEqual([12_345, 12_345]);
      expect(reviewSessions.map((session) => session.cacheReadTokens)).toEqual([9_000, 9_000]);
      expect(reviewSessions.every((session) => session.structuredResultStatus === "accepted")).toBe(
        true,
      );
      const consolidationSession = addressing.sessions.find(
        (session) => session.label === "Consolidation",
      );
      expect(consolidationSession?.reviewReport?.reviewSummary).toBe("Merged review.");
      // Overlap is counted from the cited source IDs before they are replaced
      // by model labels, and kept on the session the fan-out record outlives.
      expect(consolidationSession?.reviewOverlap).toMatchObject({ version: 1, reviewers: 2 });
      expect(consolidationSession?.reviewOverlap?.positions.map((entry) => entry.position)).toEqual(
        [1, 2],
      );
      expect(consolidationSession?.structuredResultStatus).toBe("accepted");
      // Consolidation and the stages before it meter like the reviewers do.
      expect(consolidationSession?.tokenCount).toBe(12_345);
      expect(
        addressing.sessions
          .filter((session) => session.phase === "build")
          .map((session) => session.tokenCount),
      ).toEqual([12_345]);
      expect(addressing.structuredReviewRequestId).toBe(consolidationSession?.structuredRequestId);
      // Everything downstream reads one report, and the fan-out record is gone.
      expect(addressing.structuredReview?.reviewSummary).toBe("Merged review.");
      expect(addressing.reviewFanout).toBeUndefined();
      // Provenance is derived by the backend from the cited source IDs, never
      // taken from what the consolidation model claimed.
      expect(addressing.structuredReview?.issues[0]?.reviewModels).toEqual(["claude/opus"]);
      const verifying = await advanceUntil(service, read, started.id, "verifying");
      expect(verifying.error ?? verifying.phase).toBe("verifying");
      expect(packageGeneration.verificationCount).toBe(3);
    });
  });

  test("a clean consolidated report skips Address and goes straight to Verify", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.consolidationFindings = "clean";
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const verifying = await advanceUntil(service, read, started.id, "verifying");
      expect(verifying.error ?? verifying.phase).toBe("verifying");
      expect(verifying.structuredReview).toMatchObject({
        reviewSummary: "Merged review.",
        issues: [],
        testCoverageGaps: [],
      });
      // The single-review path's rule: nothing to address, so no Address turn.
      expect(verifying.sessions.some((session) => session.phase === "address-findings")).toBe(
        false,
      );
      expect(provider.created.some((entry) => entry.phase === "address-findings")).toBe(false);
      expect(verifying.sessions[verifying.currentSessionIndex]?.phase).toBe("verify");
      // The next stage opened before the fan-out record was dropped, as on the
      // Address route.
      expect(verifying.reviewFanout).toBeUndefined();
    });
  });

  test("a consolidated report with only coverage gaps goes to Address", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.consolidationFindings = "coverage-gap";
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
      expect(addressing.structuredReview?.issues).toEqual([]);
      expect(addressing.structuredReview?.testCoverageGaps).toHaveLength(1);
      expect(addressing.structuredReview?.testCoverageGaps[0]?.reviewModels).toEqual([
        "claude/opus",
      ]);
      expect(addressing.sessions[addressing.currentSessionIndex]?.phase).toBe("address-findings");
      expect(addressing.reviewFanout).toBeUndefined();
    });
  });

  test("uses the review preparation model for package creation and consolidation, not fixing", async () => {
    await withPipeline(async ({ service, read, providers }) => {
      const started = await service.start({
        ...startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
        reviewPreparation: {
          agent: "codex",
          model: "review-coordinator",
          reasoningEffort: "medium",
        },
        steps: {
          "address-findings": {
            agent: "opencode",
            model: "fixer",
            reasoningEffort: "high",
          },
        },
      });

      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
      for (
        let attempt = 0;
        attempt < 3 && providers.get("opencode")!.created.length === 0;
        attempt += 1
      ) {
        await service.advanceNow(started.id);
      }

      const coordinator = providers.get("codex")!;
      expect(coordinator.created).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "package-preparation",
            label: REVIEW_PACKAGE_SESSION_LABEL,
            options: expect.objectContaining({
              model: "review-coordinator",
              effort: "medium",
            }),
          }),
          expect.objectContaining({
            phase: "review",
            label: "Review · Consolidation",
            options: expect.objectContaining({
              model: "review-coordinator",
              effort: "medium",
            }),
          }),
        ]),
      );
      expect(
        coordinator.sent
          .filter(
            (entry) =>
              entry.prompt.includes("review package") ||
              entry.prompt.includes("<multi-review-reports-json>"),
          )
          .every((entry) => entry.model === "review-coordinator"),
      ).toBe(true);

      const fixer = providers.get("opencode")!;
      expect(fixer.created).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "address-findings",
            options: expect.objectContaining({
              model: "fixer",
              effort: "high",
            }),
          }),
        ]),
      );
      expect(fixer.created.some((entry) => entry.label.includes("Preparation"))).toBe(false);
      expect(fixer.created.some((entry) => entry.label.includes("Consolidation"))).toBe(false);
    });
  });

  test("a failed reviewer does not stop the panel", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      // Armed before the fan-out opens its sessions: a reviewer is one
      // independent input, so losing it must not lose the review.
      provider.failingModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
      // The surviving reviewer's report is what got consolidated.
      expect(addressing.structuredReview?.reviewSummary).toBe("Merged review.");
      const failedSession = addressing.sessions.find(
        (session) => session.label === pipelineIndependentReviewLabel(1),
      );
      expect(failedSession?.status).toBe("idle");
      expect(failedSession?.completedAt).toBeDefined();
      expect(failedSession?.model).toBe("sonnet");
    });
  });

  test("a reviewer that fails before mirroring does not shift the surviving Review N label", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.failingCreateLabels.add(pipelineIndependentReviewLabel(0));
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await service.advanceNow(started.id);
        const current = await read(started.id);
        if (
          current.sessions.some((session) => session.label === pipelineIndependentReviewLabel(1))
        ) {
          break;
        }
      }
      const reviewing = await read(started.id);
      expect(reviewing.reviewFanout?.reviewers[0]?.status).toBe("failed");
      expect(reviewing.reviewFanout?.reviewers[0]?.sessionKey).toBeUndefined();
      const reviewSessions = reviewing.sessions.filter((session) =>
        /^Review \d+$/.test(session.label),
      );
      expect(reviewSessions.map((session) => session.label)).toEqual([
        pipelineIndependentReviewLabel(1),
      ]);
      expect(reviewSessions[0]?.model).toBe("sonnet");
    });
  });

  test("settlement tolerates a missing mirror and does not overwrite an accepted session report", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);

      let missingSessionKey = "";
      let retainedSessionKey = "";
      await rewritePipeline(storage, started.id, (pipeline) => {
        const [missing, retained] = pipeline.reviewFanout!.reviewers;
        if (!missing?.sessionKey || !retained?.sessionKey) {
          throw new Error("Reviewer mirrors were not created");
        }
        missingSessionKey = missing.sessionKey;
        retainedSessionKey = retained.sessionKey;
        missing.status = "completed";
        missing.report = reportFor("The missing mirror still contributed evidence.");
        missing.completedAt = new Date().toISOString();
        retained.status = "completed";
        retained.report = reportFor("A later settlement result that must not replace the session.");
        retained.completedAt = new Date().toISOString();
        pipeline.sessions = pipeline.sessions.filter(
          (session) => session.sessionKey !== missingSessionKey,
        );
        const retainedSession = pipeline.sessions.find(
          (session) => session.sessionKey === retainedSessionKey,
        );
        if (!retainedSession) throw new Error("Retained reviewer mirror disappeared");
        retainedSession.reviewReport = reportFor("Already accepted on the session.");
        retainedSession.structuredResultStatus = "accepted";
      });

      await service.advanceNow(started.id);
      const settled = await read(started.id);

      expect(settled.sessions.some((session) => session.sessionKey === missingSessionKey)).toBe(
        false,
      );
      expect(
        settled.sessions.find((session) => session.sessionKey === retainedSessionKey)?.reviewReport
          ?.reviewSummary,
      ).toBe("Already accepted on the session.");
    });
  });

  test("fails the stage when no reviewer produced a report", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.failingModels.add("opus");
      provider.failingModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const failed = await advanceUntil(service, read, started.id, "failed");
      expect(failed.phase).toBe("failed");
      expect(failed.error).toContain("No reviewer produced a valid report");
    });
  });

  test("cancel stops every live reviewer and settles every mirrored session", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const liveIds = (await read(started.id)).reviewFanout!.reviewers.map(
        (reviewer) => reviewer.providerSessionId!,
      );

      const cancelled = await service.cancel(started.id);

      expect(provider.aborted).toEqual(expect.arrayContaining(liveIds));
      expect(cancelled.sessions.every((session) => session.status !== "running")).toBe(true);
      const cancelledReviews = cancelled.sessions.filter((session) =>
        /^Review \d+$/.test(session.label),
      );
      expect(cancelledReviews.every((session) => session.completedAt !== undefined)).toBe(true);
      expect(cancelledReviews.map((session) => session.model).sort()).toEqual(["opus", "sonnet"]);
      expect(
        cancelled.reviewFanout?.reviewers.every((reviewer) => reviewer.status === "cancelled"),
      ).toBe(true);
    });
  });

  test("review retry abandons the old panel before opening a new one", async () => {
    await withPipeline(async ({ service, storage, read, provider, packageGeneration }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const firstPanel = (await read(started.id)).reviewFanout!.reviewers.map(
        (reviewer) => reviewer.providerSessionId!,
      );
      let retainedSnapshotBytes = 0;
      await rewritePipeline(storage, started.id, (pipeline) => {
        pipeline.structuredReview = reportFor("Previous review");
        pipeline.structuredReviewRequestId = "previous-review-request";
        pipeline.verificationResult = "fail";
        pipeline.verificationFeedback = "Previous verification";
        const largeReport = reportFor("x".repeat(16 * 1024));
        for (let iteration = 0; iteration < 2; iteration += 1) {
          for (let reviewer = 0; reviewer < MAX_BUILD_PIPELINE_REVIEWERS; reviewer += 1) {
            pipeline.sessions.push({
              phase: "review",
              iteration,
              sessionKey: `historical-review-${iteration}-${reviewer}`,
              sdkSessionId: `historical-session-${iteration}-${reviewer}`,
              status: "idle",
              startedAt: new Date().toISOString(),
              label: `Historical Review ${iteration + 1}.${reviewer + 1}`,
              reviewReport: largeReport,
            });
          }
        }
        retainedSnapshotBytes = Buffer.byteLength(JSON.stringify(pipeline), "utf8");
      });

      await service.retryReview(started.id);
      await service.advanceNow(started.id);
      const retried = await read(started.id);

      expect(provider.aborted).toEqual(expect.arrayContaining(firstPanel));
      expect(retried.reviewRetryRequested).toBeUndefined();
      expect(retried.structuredReview).toBeUndefined();
      expect(retried.structuredReviewRequestId).toBeUndefined();
      expect(retried.sessions.filter((session) => session.reviewReport).length).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(retried), "utf8")).toBeLessThan(
        retainedSnapshotBytes,
      );
      expect(Buffer.byteLength(JSON.stringify(retried), "utf8")).toBeLessThan(32 * 1024 * 1024);
      expect(retried.verificationResult).toBeUndefined();
      expect(retried.verificationFeedback).toBeUndefined();
      expect(packageGeneration.count).toBe(2);
      expect(retried.reviewPackage?.headRef).toBe("2".repeat(40));
      expect(
        retried.reviewFanout?.reviewers.map((reviewer) => reviewer.providerSessionId),
      ).not.toEqual(firstPanel);
    });
  });

  test("review retry opens distinct sessions that do not inherit the previous runtime", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const firstKeys = (await read(started.id)).reviewFanout!.reviewers.map(
        (reviewer) => reviewer.sessionKey,
      );
      expect(firstKeys.every((key) => typeof key === "string")).toBe(true);
      await rewritePipeline(storage, started.id, (pipeline) => {
        for (const session of pipeline.sessions) {
          if (!session.label.startsWith("Review ")) continue;
          session.completedAt = "2026-07-29T00:01:00.000Z";
          session.tokenCount = 9_001;
        }
      });

      await service.retryReview(started.id);
      let retried = await read(started.id);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const liveKeys = (retried.reviewFanout?.reviewers ?? [])
          .map((reviewer) => reviewer.sessionKey)
          .filter((key): key is string => typeof key === "string");
        if (liveKeys.length === 2 && liveKeys.every((key) => !firstKeys.includes(key))) break;
        await service.advanceNow(started.id);
        retried = await read(started.id);
      }
      const liveKeys = (retried.reviewFanout?.reviewers ?? [])
        .map((reviewer) => reviewer.sessionKey)
        .filter((key): key is string => typeof key === "string");
      expect(liveKeys).toHaveLength(2);
      expect(liveKeys.every((key) => !firstKeys.includes(key))).toBe(true);
      const liveSessions = retried.sessions.filter((session) =>
        liveKeys.includes(session.sessionKey),
      );
      expect(liveSessions).toHaveLength(2);
      expect(liveSessions.every((session) => session.completedAt === undefined)).toBe(true);
      expect(liveSessions.every((session) => session.tokenCount === undefined)).toBe(true);
      expect(
        firstKeys.every((key) => retried.sessions.some((session) => session.sessionKey === key)),
      ).toBe(true);
    });
  });

  test("rejects user messages while fan-out owns the review phase", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");

      await expect(service.sendMessage(started.id, "send this later")).rejects.toThrow(
        "multi-model review",
      );
      expect((await read(started.id)).pendingUserMessages).toBeUndefined();

      await service.advanceNow(started.id);
      await service.pause(started.id);
      await expect(service.sendMessage(started.id, "send this after resume")).rejects.toThrow(
        "multi-model review",
      );
      expect((await read(started.id)).pendingUserMessages).toBeUndefined();
    });
  });

  test("preserves Claude default while omitting placeholder defaults for other agents", async () => {
    await withPipeline(async ({ service, read, provider, providers }) => {
      const started = await service.start(
        startInput([
          { agent: "claude", model: "default" },
          { agent: "codex", model: "default" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);

      const codex = providers.get("codex")!;
      expect(provider.created.find((entry) => entry.label === "Review 1")?.options?.model).toBe(
        "default",
      );
      expect(provider.sent.find((entry) => entry.sessionId.includes("review-1"))?.model).toBe(
        "default",
      );
      expect(
        codex.created.find((entry) => entry.label === "Review 2")?.options?.model,
      ).toBeUndefined();
      expect(codex.sent[0]?.model).toBeUndefined();
    });
  });

  test("a reviewer that pinned no model dispatches without one, on every harness", async () => {
    await withPipeline(async ({ service, read, provider, providers }) => {
      const started = await service.start(startInput([{ agent: "claude" }, { agent: "codex" }]));
      const stored = await read(started.id);
      // The placeholder is a label, not a selection. Claude's `"default"` is a
      // real catalog id, so the record has to say which of the two it is.
      expect(stored.reviewers).toEqual([{ agent: "claude" }, { agent: "codex" }]);

      const reviewing = await advanceUntil(service, read, started.id, "reviewing");
      expect(reviewing.reviewFanout?.reviewers.map((entry) => entry.modelUnpinned)).toEqual([
        true,
        true,
      ]);
      await service.advanceNow(started.id);

      const codex = providers.get("codex")!;
      expect(
        provider.created.find((entry) => entry.label === "Review 1")?.options?.model,
      ).toBeUndefined();
      expect(
        provider.sent.find((entry) => entry.sessionId.includes("review-1"))?.model,
      ).toBeUndefined();
      expect(
        codex.created.find((entry) => entry.label === "Review 2")?.options?.model,
      ).toBeUndefined();
      expect(codex.sent[0]?.model).toBeUndefined();
    });
  });

  test("emits the same content-free fan-out measurements as standalone Multi Review", async () => {
    const efficiency = new RecordingEfficiencyObserver();
    await withPipeline(
      async ({ service, read, packageGeneration }) => {
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
            { agent: "claude", model: "haiku" },
          ]),
        );
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
        // One check for the whole three-reviewer wave, plus address's check.
        expect(packageGeneration.verificationCount).toBe(2);
      },
      { efficiency },
    );
    const events = efficiency.events.filter((event) => event.owner === "build-pipeline");
    expect(efficiency.count("reviewer.send", { owner: "build-pipeline", outcome: "success" })).toBe(
      3,
    );
    expect(efficiency.count("evidence.verify", { owner: "build-pipeline" })).toBe(1);
    expect(efficiency.count("consolidation.input", { owner: "build-pipeline" })).toBe(1);
    expect(efficiency.count("launch.duplicate_reviewers", { owner: "build-pipeline" })).toBe(1);
    // Content-free by construction: nothing but enums and numbers.
    for (const event of events) {
      for (const value of Object.values(event)) {
        expect(["string", "number"]).toContain(typeof value);
        if (typeof value === "string") expect(value.length).toBeLessThan(40);
      }
    }
  });

  test("throttles token-count-only reviewer persistence", async () => {
    await withPipeline(
      async ({ service, storage, read, provider }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        let tokens = 1_000;
        provider.usageFromMessages = () => {
          tokens += 250;
          return { usedTokens: 10, sessionTokens: tokens };
        };
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        await service.advanceNow(started.id);
        const before = (await storage.getBuildPipeline(started.id))!.revision;
        const tokensAtPersist = tokens;

        await service.advanceNow(started.id);
        const after = (await storage.getBuildPipeline(started.id))!.revision;

        expect(after).toBe(before);
        // Inside the progress-probe and transcript-persist intervals a running
        // reviewer's transcript is not read at all, so the message-derived
        // meter is not consulted either.
        expect(tokens).toBe(tokensAtPersist);
      },
      { transcriptPersistIntervalMs: 60_000 },
    );
  });

  test("defers completion while a provider still reports usagePending", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.usagePending = true;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await service.advanceNow(started.id);
      }
      const pending = await read(started.id);
      expect(pending.phase).toBe("reviewing");
      expect(
        pending.reviewFanout?.reviewers.every((reviewer) => reviewer.status === "running"),
      ).toBe(true);
      expect(
        pending.reviewFanout?.reviewers.some(
          (reviewer) => (reviewer.usageFinalizationPolls ?? 0) > 0,
        ),
      ).toBe(true);

      provider.usagePending = false;
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
    });
  });

  test.each([false, true])(
    "samples consolidation status again only after an interaction is answered (%s)",
    async (pending) => {
      await withPipeline(async ({ service, provider, read }) => {
        provider.runningConsolidation = true;
        const originalObserve = provider.observeSession.bind(provider);
        const events: string[] = [];
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let attempt = 0; attempt < 20; attempt++) {
          if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
          await service.advanceNow(started.id);
        }
        const consolidation = (await read(started.id)).reviewFanout?.consolidation;
        expect(consolidation?.state).toBe("sent");
        const id = consolidation!.providerSessionId;
        const held = Promise.withResolvers<Awaited<ReturnType<typeof originalObserve>>>();
        Object.assign(provider, { canJoinInteractionObservation: () => true });
        provider.observeSession = async (sessionId, options?: { fresh?: boolean }) => {
          if (sessionId !== id) return originalObserve(sessionId);
          events.push(options?.fresh ? "fresh status" : "status");
          if (pending && !options?.fresh) return held.promise;
          return originalObserve(sessionId);
        };
        Object.assign(provider, {
          interactions: {
            listPendingInteractions: async (sessionId: string) => {
              if (sessionId !== id) return { requests: [] };
              events.push("interactions");
              return { requests: pending ? [{ id: "approval", kind: "command-approval" }] : [] };
            },
            resolveInteraction: async (sessionId: string, interactionId: string) => {
              expect(sessionId).toBe(id);
              expect(interactionId).toBe("approval");
              events.push("answer");
            },
          },
        });
        try {
          await service.advanceNow(started.id);
          expect(events).toEqual(
            pending
              ? ["status", "interactions", "answer", "fresh status"]
              : ["status", "interactions"],
          );
        } finally {
          held.resolve({ status: "running" });
        }
      });
    },
  );

  test.each([false, true])(
    "bounds delayed consolidation usage (never finalizes: %s)",
    async (neverFinalizes) => {
      await withPipeline(async ({ service, read, provider }) => {
        const originalObserve = provider.observeSession.bind(provider);
        let pending = true;
        let polls = 0;
        provider.observeSession = async (sessionId) => {
          const observation = await originalObserve(sessionId);
          if (!sessionId.includes("consolidation")) return observation;
          polls++;
          return {
            ...observation,
            usagePending: pending,
            ...(!pending ? { contextUsage: { usedTokens: 20, sessionTokens: 8_000 } } : {}),
          };
        };
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let attempt = 0; polls === 0 && attempt < 20; attempt++)
          await service.advanceNow(started.id);
        const waiting = await read(started.id);
        expect(waiting.phase).toBe("reviewing");
        const session = waiting.sessions.find((entry) => entry.label === "Consolidation")!;
        expect(session.usageFinalizationPolls).toBe(1);
        expect(session.completedAt).toBeDefined();
        if (neverFinalizes) {
          for (let poll = 2; poll <= REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS; poll++) {
            await service.advanceNow(started.id);
            expect((await read(started.id)).phase).toBe("reviewing");
          }
        } else {
          pending = false;
        }
        await service.advanceNow(started.id);
        const addressed = await read(started.id);
        expect(addressed.phase).toBe("addressing-findings");
        const settled = addressed.sessions.find(
          (entry) => entry.sessionKey === session.sessionKey,
        )!;
        expect(settled.completedAt).toBe(session.completedAt);
        expect(settled.tokenCount).toBe(neverFinalizes ? undefined : 8_000);
        expect(polls).toBe(neverFinalizes ? REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS + 1 : 2);
      });
    },
  );

  test("throttles pure streaming transcript persistence", async () => {
    await withPipeline(
      async ({ service, storage, read, provider }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        provider.changingMessages = true;
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        await service.advanceNow(started.id);
        const before = (await storage.getBuildPipeline(started.id))!.revision;

        await service.advanceNow(started.id);
        const after = (await storage.getBuildPipeline(started.id))!.revision;

        expect(after).toBe(before);
      },
      { transcriptPersistIntervalMs: 60_000 },
    );
  });

  test("persists consolidation waits and transitions, throttling output until the transcript boundary", async () => {
    await withPipeline(
      async ({ service, storage, read, provider }) => {
        provider.runningConsolidation = true;
        const observe = provider.observeSession.bind(provider);
        let activity: ProviderSessionObservation = {
          status: "running",
          activity: { turn: { compacting: true } },
        };
        Object.assign(provider, {
          observeSession: async (id: string) =>
            id.includes("consolidation") ? activity : observe(id),
        });
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await service.advanceNow(started.id);
          if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
        }
        const stage = (snapshot: BuildPipeline) =>
          snapshot.sessions.find((session) => session.label === "Consolidation")!;
        const consolidation = async () => stage(await read(started.id));
        const running = await consolidation();
        expect(running.turnStartedAt).toBeDefined();
        expect(running.activity?.turn).toEqual({ compacting: true });

        const task = { id: "compare", status: "running" as const, outputTail: "Started" };
        activity = {
          status: "idle",
          backgroundWorkLive: true,
          activity: { backgroundTasks: [task] },
        };
        await service.advanceNow(started.id);
        const waiting = await consolidation();
        expect(waiting).toMatchObject({
          status: "running",
          awaitingBackgroundWork: true,
          activity: { backgroundTasks: [task] },
        });
        expect(waiting.activity?.turn).toBeUndefined();

        activity.activity = { backgroundTasks: [{ ...task, outputTail: "Partial output" }] };
        await service.advanceNow(started.id);
        expect((await consolidation()).activity?.backgroundTasks).toEqual([task]);

        const completed = { ...task, status: "completed" as const };
        activity.activity = { backgroundTasks: [completed, { id: "next", status: "running" }] };
        await service.advanceNow(started.id);
        const settled = await consolidation();
        expect(settled.activity?.backgroundTasks).toContainEqual(completed);
        expect(settled.messagesPersistedAt).toBe(waiting.messagesPersistedAt);

        await rewritePipeline(storage, started.id, (snapshot) => {
          stage(snapshot).messagesPersistedAt = new Date(Date.now() - 120_000).toISOString();
        });
        activity.activity.backgroundTasks![1]!.outputTail = "At the boundary";
        await service.advanceNow(started.id);
        expect((await consolidation()).activity?.backgroundTasks?.[1]?.outputTail).toBe(
          "At the boundary",
        );

        activity = { status: "running" };
        await service.advanceNow(started.id);
        expect((await consolidation()).awaitingBackgroundWork).toBeUndefined();

        // A follow-up reuses the session but must start a new elapsed clock.
        const old = "2026-12-06T00:00:00.000Z";
        await rewritePipeline(storage, started.id, (snapshot) => {
          stage(snapshot).turnStartedAt = old;
          const dispatch = snapshot.reviewFanout!.consolidation!;
          dispatch.state = "prepared";
          dispatch.continuationPrompt = "Finish the review";
        });
        await service.advanceNow(started.id);
        expect(Date.parse((await consolidation()).turnStartedAt!)).toBeGreaterThan(Date.parse(old));
      },
      { transcriptPersistIntervalMs: 60_000 },
    );
  });

  test("throttles pure consolidation transcript persistence", async () => {
    await withPipeline(
      async ({ service, storage, read, provider }) => {
        provider.runningConsolidation = true;
        provider.changingMessages = true;
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await service.advanceNow(started.id);
          if ((await read(started.id)).reviewFanout?.consolidation) break;
        }
        const before = (await storage.getBuildPipeline(started.id))!.revision;
        const readsBefore = provider.messageReads.filter(
          (entry) => entry.sessionId.includes("consolidation") && entry.limit === undefined,
        ).length;

        await service.advanceNow(started.id);
        const after = (await storage.getBuildPipeline(started.id))!.revision;
        const readsAfter = provider.messageReads.filter(
          (entry) => entry.sessionId.includes("consolidation") && entry.limit === undefined,
        ).length;

        expect(after).toBe(before);
        expect(readsAfter).toBe(readsBefore);
      },
      { transcriptPersistIntervalMs: 60_000 },
    );
  });

  test("persists a reviewer's final transcript even inside the persist interval", async () => {
    await withPipeline(
      async ({ service, read, provider, storage }) => {
        const transcriptOf = async (pipelineId: string, session: PipelineSession) => {
          const stored = await storage.readBuildPipelineTranscript(pipelineId, session);
          return stored.status === "found" ? JSON.stringify(stored.messages) : stored.status;
        };
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        provider.changingMessages = true;
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        await service.advanceNow(started.id);
        const before = await read(started.id);
        const reviewer = before.reviewFanout!.reviewers[0]!;
        const sessionBefore = before.sessions.find(
          (entry) => entry.sessionKey === reviewer.sessionKey,
        )!;
        const priorMessages = await transcriptOf(started.id, sessionBefore);
        provider.runningModels.delete("opus");
        await service.advanceNow(started.id);
        const after = await read(started.id);
        const sessionAfter = after.sessions.find(
          (entry) => entry.sessionKey === reviewer.sessionKey,
        )!;
        expect(after.reviewFanout!.reviewers[0]!.status).toBe("completed");
        expect(sessionAfter.status).toBe("idle");
        // The body lives in the transcript store; the control record only references it.
        expect(sessionAfter.messages).toBeUndefined();
        expect(sessionAfter.transcript?.revision).toBe(sessionAfter.messageRevision);
        expect(await transcriptOf(started.id, sessionAfter)).not.toBe(priorMessages);
      },
      { transcriptPersistIntervalMs: 60_000 },
    );
  });

  test("keeps consolidation open for background work and resumes the idle bound afterward", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      provider.missingConsolidationResult = true;
      provider.backgroundWorkLive = true;
      for (let attempt = 0; attempt < 16; attempt++) await service.advanceNow(started.id);
      expect((await read(started.id)).reviewFanout?.consolidation?.idleResultPolls).toBeUndefined();
      provider.backgroundWorkLive = false;
      for (let attempt = 0; attempt < 6; attempt++) await service.advanceNow(started.id);
      expect((await read(started.id)).phase).toBe("failed");
    });
  });

  test("keeps consolidation on the provider that created its durable session", async () => {
    await withPipeline(async ({ service, storage, read, provider, providers }) => {
      provider.runningConsolidation = true;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await service.advanceNow(started.id);
        if ((await read(started.id)).reviewFanout?.consolidation) break;
      }
      const consolidation = (await read(started.id)).reviewFanout!.consolidation!;
      const readsBefore = provider.statusReads.length;
      await rewritePipeline(storage, started.id, (pipeline) => {
        pipeline.agentType = "codex";
      });

      await service.advanceNow(started.id);

      expect(provider.statusReads.slice(readsBefore)).toContain(consolidation.providerSessionId);
      expect(providers.get("codex")!.statusReads).not.toContain(consolidation.providerSessionId);
    });
  });

  test("repairs invalid consolidation output and unknown provenance", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.invalidConsolidationResults = 1;
      provider.unknownSourceConsolidationResults = 1;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );

      const addressed = await advanceUntil(service, read, started.id, "addressing-findings", 40);

      expect(addressed.phase).toBe("addressing-findings");
      expect(
        provider.sent.filter((entry) => entry.sessionId.includes("consolidation")),
      ).toHaveLength(3);
      const repair = provider.sent.find((entry) => entry.prompt.includes("repair attempt 1 of 3"));
      expect(repair?.prompt).toContain(promptCarrierJson(STRUCTURED_REVIEW_REPORT_JSON_SCHEMA));
    });
  });

  test("repairs a budget-rejected tool consolidation with the new slot's scope schema", async () => {
    await withPipeline(
      async ({ service, read, provider, workflowResults }) => {
        provider.runningConsolidation = true;
        const started = await service.start(startInput(fourReviewers().slice(0, 2)));
        await advanceUntil(service, read, started.id, "reviewing");
        for (let pass = 0; pass < 10; pass += 1) {
          if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
          await service.advanceNow(started.id);
        }
        const first = (await read(started.id)).reviewFanout!.consolidation!;
        expect(first.resultTransport).toBe("tool-v1");
        const candidate = await provider.structured<StructuredReviewReport>(
          first.providerSessionId,
          first.requestId,
        );
        if (!candidate?.ok) throw new Error("expected a consolidated report");
        const report = {
          ...candidate.value,
          issues: candidate.value.issues.map((issue) => ({ ...issue, alternativeFixes: [] })),
        };
        const scope = { environmentId: "env-1", projectId: "project-1" };
        expect(
          await workflowResults!.submit(scope, first.requestId, {
            ...report,
            reviewSummary: "a".repeat(STRUCTURED_REVIEW_MAX_TEXT_BYTES + 1),
          }),
        ).toMatchObject({ ok: true });
        provider.runningConsolidation = false;
        await service.advanceNow(started.id);
        const replacement = (await read(started.id)).reviewFanout!.consolidation!;
        expect(replacement.requestId).not.toBe(first.requestId);
        await service.advanceNow(started.id);
        const binding = await workflowResults!.binding(scope, replacement.requestId);
        expect(binding?.slot?.context).toHaveProperty("scope");
        const schema = workflowResultProviderSchema("consolidated-review", binding?.slot);
        const repair = provider.sent.find((entry) => entry.requestId === replacement.requestId);
        expect(repair?.workflowResultTool).toBe("submit_consolidated_review");
        expect(repair?.prompt).toContain(promptCarrierJson(schema));
        expect(repair?.prompt).toContain("$.reviewSummary");
        expect(await workflowResults!.submit(scope, replacement.requestId, report)).toMatchObject({
          ok: true,
        });
        await advanceUntil(service, read, started.id, "addressing-findings", 5);
      },
      { toolMode: true },
    );
  });

  test.each(["corrected", "exhausted"] as const)(
    "tool-v1 Build Pipeline consolidation with disputes is %s",
    async (outcome) => {
      await withPipeline(
        async ({ service, read, provider, workflowResults }) => {
          provider.runningModels.add("opus");
          provider.runningModels.add("sonnet");
          provider.runningConsolidation = true;
          const started = await service.start(startInput(fourReviewers().slice(0, 2)));
          await advanceUntil(service, read, started.id, "reviewing");
          for (let pass = 0; pass < 10; pass++) {
            if (
              (await read(started.id)).reviewFanout?.reviewers.every(
                (reviewer) => reviewer.dispatchState === "sent",
              )
            )
              break;
            await service.advanceNow(started.id);
          }
          const scope = { environmentId: "env-1", projectId: "project-1" };
          const command = "mise run test";
          const withOutcome = (result: "passed" | "failed", summary: string) => {
            const report = reportFor("Reviewed the pinned package.");
            report.reviewScope.commandsRun.push({ command, result, summary });
            return report;
          };
          const reviewers = (await read(started.id)).reviewFanout!.reviewers;
          for (const [index, reviewer] of reviewers.entries()) {
            expect(reviewer.resultTransport).toBe("tool-v1");
            expect(
              await workflowResults!.submit(
                scope,
                reviewer.requestId!,
                withOutcome(index === 0 ? "passed" : "failed", "Reviewer outcome."),
              ),
            ).toMatchObject({ ok: true });
          }
          provider.runningModels.clear();
          for (let pass = 0; pass < 10; pass++) {
            if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
            await service.advanceNow(started.id);
          }
          const current = (await read(started.id)).reviewFanout!.consolidation!;
          expect(current.resultTransport).toBe("tool-v1");
          const disputed = withOutcome("failed", "Claimed outcome from consolidation.");
          const refusal = await workflowResults!.submit(scope, current.requestId, disputed);
          expect(refusal).toMatchObject({
            ok: false,
            error: {
              nextAction: "correct",
              issues: [expect.objectContaining({ path: "$.reviewScope.commandsRun[0]" })],
            },
          });
          if (outcome === "corrected") {
            expect(
              await workflowResults!.submit(scope, current.requestId, reportFor("Merged review.")),
            ).toMatchObject({ ok: true });
            provider.runningConsolidation = false;
            const verified = await advanceUntil(service, read, started.id, "verifying", 10);
            expect(verified.structuredReview?.reviewScope.commandsNotRun).toEqual([
              expect.objectContaining({
                command,
                reason: expect.stringContaining("Review reports disagree."),
              }),
            ]);
          } else {
            for (let attempt = 2; attempt <= 4; attempt++) {
              disputed.reviewScope.commandsRun[0]!.summary = `Invalid attempt ${attempt}.`;
              const submission = await workflowResults!.submit(scope, current.requestId, disputed);
              expect(submission).toMatchObject({
                ok: false,
                error: { nextAction: attempt === 4 ? "stop" : "correct" },
              });
            }
            provider.runningConsolidation = false;
            const failed = await advanceUntil(service, read, started.id, "failed", 25);
            expect(failed.structuredReview).toBeUndefined();
          }
        },
        { toolMode: true, toolKinds: ["review-report", "consolidated-review"] },
      );
    },
  );

  test("a disputed planned check is re-run on the reviewed commit and recorded", async () => {
    await withPipeline(
      async ({ service, read, provider, storage, workflowResults, disputeReruns }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        provider.runningConsolidation = true;
        disputeReruns.outcome = "failed";
        const started = await service.start(startInput(fourReviewers().slice(0, 2)));
        await advanceUntil(service, read, started.id, "reviewing");
        for (let pass = 0; pass < 10; pass++) {
          if (
            (await read(started.id)).reviewFanout?.reviewers.every(
              (reviewer) => reviewer.dispatchState === "sent",
            )
          )
            break;
          await service.advanceNow(started.id);
        }
        // The sealed validation plan the package came from, at its commit.
        const record = (await storage.getBuildPipeline(started.id))!;
        const snapshot = record.snapshot as BuildPipeline;
        const headRef = (snapshot.reviewPackage as { headRef: string }).headRef;
        snapshot.validationRun = {
          ...newReviewValidationRun("review-validation-sealed", {
            headRef,
            commands: [
              {
                id: "test",
                command: "mise run test",
                cwd: ".",
                dependsOn: [],
                resources: [],
                weight: 1,
                timeoutMs: 60_000,
              },
            ],
            limitations: [],
          }),
          status: "completed",
        };
        snapshot.validationRun.results[0]!.status = "passed";
        snapshot.validationRun.results[0]!.exitCode = 0;
        await storage.saveBuildPipeline(
          started.id,
          started.projectId,
          started.environmentId,
          record.version,
          snapshot,
          record.revision,
        );
        const scope = { environmentId: "env-1", projectId: "project-1" };
        const command = "cd '.' && mise run test";
        const reviewers = (await read(started.id)).reviewFanout!.reviewers;
        for (const [index, reviewer] of reviewers.entries()) {
          const report = reportFor("Reviewed the pinned package.");
          report.reviewScope.commandsRun.push({
            command,
            result: index === 0 ? "passed" : "failed",
            summary: "Reviewer outcome.",
          });
          expect(await workflowResults!.submit(scope, reviewer.requestId!, report)).toMatchObject({
            ok: true,
          });
        }
        provider.runningModels.clear();
        for (let pass = 0; pass < 10; pass++) {
          if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
          await service.advanceNow(started.id);
        }
        const current = (await read(started.id)).reviewFanout!.consolidation!;
        expect(
          await workflowResults!.submit(scope, current.requestId, reportFor("Merged review.")),
        ).toMatchObject({ ok: true });
        provider.runningConsolidation = false;
        const next = await advanceUntil(service, read, started.id, "addressing-findings", 10);

        expect(disputeReruns.runs.length).toBeGreaterThan(0);
        expect(disputeReruns.runs[0]!.plan).toMatchObject({
          headRef,
          commands: [{ id: "test", command: "mise run test", dependsOn: [] }],
        });
        expect(next.structuredReview?.reviewScope.commandsRun).toContainEqual({
          command,
          result: "failed",
          summary: expect.stringContaining(`on the reviewed commit ${headRef}: failed (exit 1)`),
        });
        expect(next.structuredReview?.reviewScope.commandsNotRun).toEqual([]);
      },
      { toolMode: true, toolKinds: ["review-report", "consolidated-review"] },
    );
  });

  test("fails after the consolidation repair budget is exhausted", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.invalidConsolidationResults = 10;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );

      const failed = await advanceUntil(service, read, started.id, "failed", 50);

      expect(failed.error).toContain("3 repair attempts");
    });
  });

  test("retries only consolidation after consolidation fails", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.invalidConsolidationResults = 10;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
          { agent: "claude", model: "haiku" },
          { agent: "claude", model: "compact" },
        ]),
      );

      const failed = await advanceUntil(service, read, started.id, "failed", 60);
      const firstReviewerSessions = failed.reviewFanout!.reviewers.map(
        (reviewer) => reviewer.providerSessionId,
      );
      const firstReviewerReports = failed.reviewFanout!.reviewers.map(
        (reviewer) => reviewer.report,
      );
      const firstConsolidation = failed.reviewFanout!.consolidation!;

      provider.invalidConsolidationResults = 0;
      provider.runningConsolidation = true;
      const retried = await service.retryStage(started.id);

      expect(retried.phase).toBe("reviewing");
      expect(retried.error).toBeUndefined();
      expect(retried.failureContext).toBeUndefined();
      expect(retried.stageRetryRequested).toBeUndefined();
      expect(retried.reviewFanout?.reviewers.map((reviewer) => reviewer.providerSessionId)).toEqual(
        firstReviewerSessions,
      );
      expect(retried.reviewFanout?.reviewers.map((reviewer) => reviewer.report)).toEqual(
        firstReviewerReports,
      );
      expect(retried.reviewFanout?.consolidation?.providerSessionId).not.toBe(
        firstConsolidation.providerSessionId,
      );
      expect(
        provider.created.filter(
          (entry) => entry.label.startsWith("Review ") && entry.label !== "Review · Consolidation",
        ),
      ).toHaveLength(4);
      expect(
        provider.created.filter((entry) => entry.label === "Review · Consolidation"),
      ).toHaveLength(2);
      expect(provider.aborted).toContain(firstConsolidation.providerSessionId);

      provider.runningConsolidation = false;
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings", 10);
      expect(addressing.phase).toBe("addressing-findings");
    });
  });

  test("retry keeps the reports a mid-review snapshot error left and reruns the interrupted", async () => {
    await withPipeline(async ({ service, storage, read, provider, packageGeneration }) => {
      provider.runningModels.add("haiku");
      provider.runningModels.add("compact");
      const started = await service.start(startInput(fourReviewers()));

      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const midPanel = await read(started.id);
      expect(midPanel.reviewFanout?.reviewers.map((reviewer) => reviewer.status)).toEqual([
        "completed",
        "completed",
        "running",
        "running",
      ]);
      expect(reviewerSessionCreates(provider)).toHaveLength(4);
      expect(midPanel.reviewFanout?.consolidation).toBeUndefined();

      await rewritePipeline(storage, started.id, (pipeline) => {
        for (const reviewer of pipeline.reviewFanout!.reviewers) {
          if (reviewer.status === "running") reviewer.dispatchState = "prepared";
        }
      });
      packageGeneration.failVerification = true;
      const failed = await advanceUntil(service, read, started.id, "failed", 10);

      expect(failed.reviewFanout?.consolidation).toBeUndefined();
      expect(failed.reviewFanout?.reviewers.map((reviewer) => reviewer.status)).toEqual([
        "completed",
        "completed",
        "cancelled",
        "cancelled",
      ]);
      expect(failed.failureContext?.phase).toBe("reviewing");

      packageGeneration.failVerification = false;
      provider.runningModels.clear();
      const retried = await service.retryStage(started.id);

      // Only the two the failure interrupted run again, and the review moves on.
      expect(reviewerSessionCreates(provider)).toHaveLength(6);
      expect(retried.phase).toBe("addressing-findings");
      expect(retried.error).toBeUndefined();
    });
  });

  test("an unexpected admission failure fails the pass and stops existing reviewers", async () => {
    await withPipeline(async ({ service, storage, read, provider, packageGeneration }) => {
      provider.runningModels.add("haiku");
      provider.runningModels.add("compact");
      const started = await service.start(startInput(fourReviewers()));
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const midPanel = await read(started.id);
      const running = midPanel.reviewFanout!.reviewers.filter(
        (reviewer) => reviewer.status === "running",
      );
      expect(running).toHaveLength(2);
      await rewritePipeline(storage, started.id, (pipeline) => {
        for (const reviewer of pipeline.reviewFanout!.reviewers) {
          if (reviewer.status === "running") reviewer.dispatchState = "prepared";
        }
      });
      packageGeneration.failUnexpectedly = true;
      const failed = await advanceUntil(service, read, started.id, "failed", 10);
      expect(failed.failureContext?.phase).toBe("reviewing");
      expect(
        failed.reviewFanout!.reviewers.filter((reviewer) => reviewer.status === "cancelled"),
      ).toHaveLength(2);
      for (const reviewer of running) {
        expect(provider.aborted).toContain(reviewer.providerSessionId!);
      }
    });
  });

  test("retry keeps every report when consolidation createSession fails before a record exists", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.failingCreateLabels.add("Review · Consolidation");
      const started = await service.start(startInput(fourReviewers()));

      const failed = await advanceUntil(service, read, started.id, "failed", 20);
      expect(
        failed.reviewFanout?.reviewers.every((reviewer) => reviewer.status === "completed"),
      ).toBe(true);
      expect(failed.reviewFanout?.consolidation).toBeUndefined();
      expect(reviewerSessionCreates(provider)).toHaveLength(4);

      provider.failingCreateLabels.clear();
      const retried = await service.retryStage(started.id);

      // No reviewer runs again: only consolidation does, and the review moves on.
      expect(reviewerSessionCreates(provider)).toHaveLength(4);
      expect(provider.created.filter((c) => c.label === "Review · Consolidation")).toHaveLength(1);
      expect(retried.phase).toBe("addressing-findings");
    });
  });

  test("retries every reviewer when none produced a usable report", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      for (const model of ["opus", "sonnet", "haiku", "compact"]) {
        provider.failingModels.add(model);
      }
      const started = await service.start(startInput(fourReviewers()));

      const failed = await advanceUntil(service, read, started.id, "failed", 20);
      expect(failed.reviewFanout?.reviewers.every((reviewer) => reviewer.status === "failed")).toBe(
        true,
      );
      expect(failed.reviewFanout?.consolidation).toBeUndefined();
      expect(reviewerSessionCreates(provider)).toHaveLength(4);

      provider.failingModels.clear();
      await service.retryStage(started.id);

      expect(reviewerSessionCreates(provider)).toHaveLength(8);
    });
  });

  test("closes the failed tool-v1 consolidation slot and retries with a new requestId", async () => {
    await withPipeline(
      async ({ service, read, provider, workflowResults }) => {
        provider.failingConsolidation = true;
        const started = await service.start(startInput(fourReviewers()));

        const failed = await advanceUntil(service, read, started.id, "failed", 20);
        const firstConsolidation = failed.reviewFanout!.consolidation!;
        expect(firstConsolidation.resultTransport).toBe("tool-v1");
        expect(reviewerSessionCreates(provider)).toHaveLength(4);

        provider.failingConsolidation = false;
        provider.runningConsolidation = true;
        const retried = await service.retryStage(started.id);

        expect(
          retried.reviewFanout?.reviewers.map((reviewer) => reviewer.providerSessionId),
        ).toEqual(failed.reviewFanout!.reviewers.map((reviewer) => reviewer.providerSessionId));
        expect(retried.reviewFanout?.consolidation?.providerSessionId).not.toBe(
          firstConsolidation.providerSessionId,
        );
        expect(retried.reviewFanout?.consolidation?.requestId).not.toBe(
          firstConsolidation.requestId,
        );
        expect(retried.reviewFanout?.consolidation?.resultTransport).toBe("tool-v1");
        expect(
          await workflowResults!.status(
            { environmentId: "env-1", projectId: "project-1" },
            firstConsolidation.requestId,
          ),
        ).toMatchObject({ lifecycle: "superseded", completion: "blocked" });
        expect(reviewerSessionCreates(provider)).toHaveLength(4);
        expect(
          provider.created.filter((entry) => entry.label === "Review · Consolidation"),
        ).toHaveLength(2);
      },
      { toolMode: true },
    );
  });

  test("a tool-v1 consolidation that never submits says which call was missing", async () => {
    await withPipeline(
      async ({ service, read }) => {
        const started = await service.start(startInput(fourReviewers()));
        const failed = await advanceUntil(service, read, started.id, "failed", 30);
        expect(failed.reviewFanout?.consolidation?.resultTransport).toBe("tool-v1");
        expect(failed.error).toContain(
          "The consolidation session finished without calling submit_consolidated_review to submit its consolidated report",
        );
      },
      { toolMode: true },
    );
  });

  test("a container reviewer whose agent tools are unreachable fails instead of dispatching", async () => {
    const unreachable = "The container can't reach the agent tools server.";
    const preflights: Array<{ environmentId: string; stage: string }> = [];
    await withPipeline(
      async ({ service, read, provider }) => {
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        const failed = await advanceUntil(service, read, started.id, "failed");
        expect(failed.phase).toBe("failed");
        expect(failed.error).toContain(unreachable);
        expect(
          failed.reviewFanout?.reviewers.map((reviewer) => [reviewer.status, reviewer.error]),
        ).toEqual([
          ["failed", unreachable],
          ["failed", unreachable],
        ]);
        // Reviewer sessions were opened but no reviewer prompt was ever sent.
        expect(reviewerSessionCreates(provider)).toHaveLength(2);
        expect(provider.sent.filter((entry) => /^review-\d+-/.test(entry.sessionId))).toEqual([]);
        expect(preflights.filter((entry) => entry.stage === "build pipeline reviewer")).toEqual([
          { environmentId: "env-1", stage: "build pipeline reviewer" },
          { environmentId: "env-1", stage: "build pipeline reviewer" },
        ]);
        expect(preflights.every((entry) => entry.stage === "build pipeline reviewer")).toBe(true);
      },
      {
        toolMode: true,
        toolKinds: ["review-report"],
        environmentType: "containerized",
        assertAgentToolsReachable: async (environmentId, stage) => {
          preflights.push({ environmentId, stage });
          throw new Error(unreachable);
        },
      },
    );
  });

  test("a container consolidation whose agent tools are unreachable fails before dispatch", async () => {
    const unreachable = "The container can't reach the agent tools server.";
    const preflights: Array<{ environmentId: string; stage: string }> = [];
    await withPipeline(
      async ({ service, read, provider }) => {
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        const failed = await advanceUntil(service, read, started.id, "failed");
        expect(failed.phase).toBe("failed");
        expect(failed.error).toContain(unreachable);
        // Both reviewers ran on structured output; only consolidation needed tools.
        expect(
          provider.sent.filter(
            (entry) =>
              entry.sessionId.includes("review-") && !entry.sessionId.includes("consolidation"),
          ),
        ).toHaveLength(2);
        expect(provider.sent.filter((entry) => entry.sessionId.includes("consolidation"))).toEqual(
          [],
        );
        expect(failed.reviewFanout?.consolidation?.resultTransport).toBe("tool-v1");
        expect(preflights).toEqual([
          { environmentId: "env-1", stage: "build pipeline consolidation step" },
        ]);
      },
      {
        toolMode: true,
        environmentType: "containerized",
        assertAgentToolsReachable: async (environmentId, stage) => {
          preflights.push({ environmentId, stage });
          throw new Error(unreachable);
        },
      },
    );
  });

  test("nudges a real held tool report once across pipeline supervisor passes", async () => {
    await withPipeline(
      async ({ service, read, provider, workflowResults }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let pass = 0; pass < 10; pass += 1) {
          if (
            (await read(started.id)).reviewFanout?.reviewers.every(
              (reviewer) => reviewer.dispatchState === "sent",
            )
          )
            break;
          await service.advanceNow(started.id);
        }
        const reviewer = (await read(started.id)).reviewFanout!.reviewers[0]!;
        expect(reviewer.resultTransport).toBe("tool-v1");
        expect(reviewer.dispatchState).toBe("sent");
        const validation = await workflowResults!.validate(
          { environmentId: "env-1", projectId: "project-1" },
          reviewer.requestId!,
          reportFor("Final report"),
        );
        if (!validation.ok) throw new Error("report validation failed");
        await service.advanceNow(started.id);
        expect(provider.steers).toHaveLength(0);
        const realNow = Date.now;
        const now = spyOn(Date, "now").mockImplementation(
          () => realNow() + REVIEW_RESULT_COMMIT_NUDGE_MS,
        );
        try {
          await service.advanceNow(started.id);
          await service.advanceNow(started.id);
          await service.advanceNow(started.id);
        } finally {
          now.mockRestore();
        }
        expect(provider.steers).toHaveLength(1);
        expect(provider.steers[0]).toMatchObject({
          sessionId: reviewer.providerSessionId,
          action: { kind: "steer", expectedRunId: `${reviewer.providerSessionId}-run` },
        });
        expect(JSON.stringify(provider.steers[0])).toContain(validation.validatedDigest!);
        expect((await read(started.id)).reviewFanout!.reviewers[0]!.status).toBe("running");
        expect(workflowResults!.heldValidation(reviewer.requestId!)).toBeDefined();
      },
      { toolMode: true, toolKinds: ["review-report"] },
    );
  });

  test("a local review panel never runs the agent tools preflight", async () => {
    let preflights = 0;
    await withPipeline(
      async ({ service, read, provider }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        const reviewerPrompts = () =>
          provider.sent.filter((entry) => /^review-\d+-/.test(entry.sessionId));
        for (let pass = 0; pass < 10 && reviewerPrompts().length < 2; pass += 1) {
          await service.advanceNow(started.id);
        }
        const reviewing = await read(started.id);
        expect(reviewing.error ?? reviewing.phase).toBe("reviewing");
        // Both tool-mode reviewers were dispatched with their agent tools.
        expect(reviewerPrompts()).toHaveLength(2);
        expect(
          reviewing.reviewFanout?.reviewers.map((reviewer) => reviewer.resultTransport),
        ).toEqual(["tool-v1", "tool-v1"]);
        expect(preflights).toBe(0);
      },
      {
        toolMode: true,
        toolKinds: ["review-report"],
        assertAgentToolsReachable: async () => {
          preflights += 1;
        },
      },
    );
  });

  test("a reviewer that moved the worktree HEAD marks the review stale and stops nothing", async () => {
    await withPipeline(async ({ service, read, provider, worktree }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let pass = 0; pass < 5; pass += 1) await service.advanceNow(started.id);
      expect(
        (await read(started.id)).reviewFanout?.reviewers.every((r) => r.status === "running"),
      ).toBe(true);
      // One reviewer commits; nothing is checked while no report has arrived.
      worktree.head = "2".repeat(40);
      await service.advanceNow(started.id);
      expect((await read(started.id)).reviewFanout?.snapshotStale).toBeUndefined();

      // Its report arrives: the pass is marked stale, and carries on.
      provider.runningModels.delete("opus");
      await service.advanceNow(started.id);
      const stale = await read(started.id);
      expect(stale.phase).toBe("reviewing");
      expect(stale.error).toBeUndefined();
      expect(stale.reviewFanout?.snapshotStale).toBe(true);

      // The warning outlives the pass, on the session that filed the report.
      provider.runningModels.clear();
      const after = await advanceUntil(service, read, started.id, "addressing-findings", 10);
      expect(after.phase).toBe("addressing-findings");
      expect(after.structuredReview?.reviewSummary).toBe("Merged review.");
      expect(after.sessions.find((s) => s.label === "Consolidation")?.reviewWorktreeChanged).toBe(
        true,
      );
    });
  });

  test("a worktree that cannot be observed as reports arrive stops nothing", async () => {
    await withPipeline(async ({ service, read, provider, worktree }) => {
      provider.ambiguousModels.add("opus");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      worktree.fail = true;

      await service.advanceNow(started.id);
      const advanced = await read(started.id);

      expect(advanced.phase).not.toBe("failed");
      expect(advanced.error).toBeUndefined();
      expect(advanced.reviewFanout?.snapshotStale).toBeUndefined();
    });
  });

  test("fails before any reviewer is dispatched when the baseline cannot be taken", async () => {
    await withPipeline(async ({ service, read, provider, worktree }) => {
      worktree.failAfterPackage = true;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const failed = await advanceUntil(service, read, started.id, "failed");

      expect(failed.error).toBe(
        "Review cannot start because the backend could not establish the environment Git state: probe failed (Error)",
      );
      expect(reviewerSessionCreates(provider)).toHaveLength(0);
      expect(failed.reviewFanout).toBeUndefined();
    });
  });

  test("consolidation that moved the worktree HEAD marks the review stale and its report stands", async () => {
    await withPipeline(async ({ service, read, provider, worktree }) => {
      provider.runningConsolidation = true;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let pass = 0; pass < 10; pass += 1) {
        if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
        await service.advanceNow(started.id);
      }
      expect((await read(started.id)).reviewFanout?.consolidation?.state).toBe("sent");
      worktree.head = "2".repeat(40);
      provider.runningConsolidation = false;

      const after = await advanceUntil(service, read, started.id, "addressing-findings", 5);

      expect(after.phase).toBe("addressing-findings");
      expect(after.structuredReview?.reviewSummary).toBe("Merged review.");
      expect(after.sessions.find((s) => s.label === "Consolidation")?.reviewWorktreeChanged).toBe(
        true,
      );
    });
  });

  test("accepts a consolidator's report whatever the worktree looks like at submit time", async () => {
    await withPipeline(
      async ({ service, read, provider, worktree, workflowResults }) => {
        provider.runningConsolidation = true;
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let pass = 0; pass < 10; pass += 1) {
          if ((await read(started.id)).reviewFanout?.consolidation?.state === "sent") break;
          await service.advanceNow(started.id);
        }
        const consolidation = (await read(started.id)).reviewFanout!.consolidation!;
        expect(consolidation.resultTransport).toBe("tool-v1");
        const report = await provider.structured<unknown>(
          consolidation.providerSessionId,
          consolidation.requestId,
        );
        if (!report?.ok) throw new Error("expected a consolidated report");
        const merged = report.value as StructuredReviewReport;
        // The tool contract requires every issue to state its alternatives.
        const submission = {
          ...merged,
          issues: merged.issues.map((issue) => ({ ...issue, alternativeFixes: [] })),
        };
        const scope = { environmentId: "env-1", projectId: "project-1" };

        worktree.paths = ["scratch.md"];
        expect(
          await workflowResults!.submit(scope, consolidation.requestId, submission),
        ).toMatchObject({ ok: true });
        provider.runningConsolidation = false;
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings", 5);
        expect(addressing.error ?? addressing.phase).toBe("addressing-findings");
        expect(
          addressing.sessions.find((s) => s.label === "Consolidation")?.reviewWorktreeChanged,
        ).toBe(true);
      },
      { toolMode: true },
    );
  });

  test("accepts a reviewer's report whatever the worktree looks like at submit time", async () => {
    await withPipeline(
      async ({ service, read, provider, worktree, workflowResults }) => {
        provider.runningModels.add("opus");
        provider.runningModels.add("sonnet");
        const started = await service.start(
          startInput([
            { agent: "claude", model: "opus" },
            { agent: "claude", model: "sonnet" },
          ]),
        );
        await advanceUntil(service, read, started.id, "reviewing");
        for (let pass = 0; pass < 10; pass += 1) {
          if (
            (await read(started.id)).reviewFanout?.reviewers.every(
              (reviewer) => reviewer.dispatchState === "sent",
            )
          )
            break;
          await service.advanceNow(started.id);
        }
        const reviewer = (await read(started.id)).reviewFanout!.reviewers[0]!;
        expect(reviewer.resultTransport).toBe("tool-v1");
        const scope = { environmentId: "env-1", projectId: "project-1" };

        // The reviewer commits, then submits.
        worktree.head = "2".repeat(40);
        expect(
          await workflowResults!.submit(scope, reviewer.requestId!, reportFor("Final report")),
        ).toMatchObject({ ok: true });
        provider.runningModels.delete("opus");
        await service.advanceNow(started.id);
        const after = await read(started.id);
        expect(after.phase).toBe("reviewing");
        expect(after.reviewFanout?.snapshotStale).toBe(true);
        expect(
          after.reviewFanout?.reviewers.find((candidate) => candidate.id === reviewer.id)?.status,
        ).toBe("completed");
      },
      { toolMode: true, toolKinds: ["review-report"] },
    );
  });

  test("bounds blocked reviewer polling and aborts the parked sessions", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.blockedModels.add("opus");
      provider.blockedModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      const failed = await advanceUntil(service, read, started.id, "failed", 20);

      expect(failed.error).toContain("stayed blocked");
      expect(provider.aborted).toHaveLength(2);
    });
  });

  test("abandons running reviewers whose durable progress clock is stale", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      await rewritePipeline(storage, started.id, (pipeline) => {
        for (const reviewer of pipeline.reviewFanout!.reviewers) {
          const warningAge = new Date(Date.now() - 11 * 60_000).toISOString();
          reviewer.progressAt = warningAge;
          reviewer.startedAt = warningAge;
        }
      });
      await service.advanceNow(started.id);
      expect(
        (await read(started.id)).reviewFanout?.reviewers.every(
          (reviewer) => reviewer.stalledSince !== undefined,
        ),
      ).toBe(true);
      expect(provider.aborted).toHaveLength(0);
      await rewritePipeline(storage, started.id, (pipeline) => {
        for (const reviewer of pipeline.reviewFanout!.reviewers) {
          reviewer.progressAt = new Date(0).toISOString();
          reviewer.startedAt = new Date(0).toISOString();
        }
      });

      const failed = await advanceUntil(service, read, started.id, "failed", 10);

      expect(failed.error).toContain("produced no activity");
      expect(provider.aborted).toHaveLength(2);
    });
  });

  test("cancel also stops a live consolidation session", async () => {
    await withPipeline(async ({ service, read, provider }) => {
      provider.runningConsolidation = true;
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await service.advanceNow(started.id);
        if ((await read(started.id)).reviewFanout?.consolidation) break;
      }
      const consolidationId = (await read(started.id)).reviewFanout!.consolidation!
        .providerSessionId;

      const cancelled = await service.cancel(started.id);

      expect(provider.aborted).toContain(consolidationId);
      expect(cancelled.sessions.every((session) => session.status !== "running")).toBe(true);
    });
  });

  test("removal stops every reviewer before deleting the pipeline", async () => {
    await withPipeline(async ({ service, storage, read, provider }) => {
      provider.runningModels.add("opus");
      provider.runningModels.add("sonnet");
      const started = await service.start(
        startInput([
          { agent: "claude", model: "opus" },
          { agent: "claude", model: "sonnet" },
        ]),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await service.advanceNow(started.id);
      const liveIds = (await read(started.id)).reviewFanout!.reviewers.map(
        (reviewer) => reviewer.providerSessionId!,
      );

      await service.remove(started.id);

      expect(provider.aborted).toEqual(expect.arrayContaining(liveIds));
      expect(await storage.getBuildPipeline(started.id)).toBeNull();
    });
  });
});

test("pipeline fan-out evicts an unreachable generation and completes on reconnection", async () => {
  await withPipeline(async ({ service, read, provider, providers }) => {
    provider.runningModels.add("opus");
    provider.runningModels.add("sonnet");
    const started = await service.start(
      startInput([
        { agent: "claude", model: "opus" },
        { agent: "claude", model: "sonnet" },
      ]),
    );
    const running = await advanceUntil(service, read, started.id, "reviewing");
    await service.advanceNow(started.id);
    const before = (await read(started.id)).reviewFanout!.reviewers;
    expect(before.every((reviewer) => reviewer.dispatchState === "sent")).toBe(true);
    const dead = providers.get("claude")!;
    const cache = (service as unknown as { providers: Map<string, unknown> }).providers;
    const cached = cache.get("env-1:claude");
    expect(cached).toBeDefined();
    // A fresh wrapper around the same fixture state models a reconnected
    // transport with the original session/report journal intact.
    const status = dead.status.bind(dead);
    const failure = spyOn(dead, "status").mockImplementation(async () => {
      throw new ProviderUnreachableError("Connection refused");
    });
    let disposals = 0;
    Object.assign(dead, {
      dispose: async () => {
        disposals += 1;
      },
    });
    await service.advanceNow(started.id);
    const interrupted = await read(started.id);
    expect(interrupted.phase).toBe("reviewing");
    expect(
      interrupted.reviewFanout!.reviewers.every((reviewer) => reviewer.status === "running"),
    ).toBe(true);
    expect(disposals).toBe(1);
    expect(cache.has("env-1:claude")).toBe(false);
    failure.mockRestore();
    const replacement = new Proxy(dead, {
      get(target, key) {
        return key === "status" ? status : Reflect.get(target, key);
      },
    });
    providers.set("claude", replacement);
    dead.runningModels.clear();
    dead.runningConsolidation = true;
    await service.advanceNow(started.id);
    const recovered = await read(started.id);
    expect(cache.get("env-1:claude")).toBeDefined();
    expect(cache.get("env-1:claude")).not.toBe(cached);
    expect(
      recovered.reviewFanout!.reviewers.every((reviewer) => reviewer.status === "completed"),
    ).toBe(true);
    expect(
      recovered.reviewFanout!.reviewers.map((reviewer) => [
        reviewer.providerSessionId,
        reviewer.requestId,
      ]),
    ).toEqual(before.map((reviewer) => [reviewer.providerSessionId, reviewer.requestId]));
    dead.runningConsolidation = false;
    const finished = await advanceUntil(service, read, started.id, "addressing-findings");
    expect(finished.phase).toBe("addressing-findings");
    expect(dead.aborted).toEqual([]);
    expect(
      dead.sent.filter((sent) => before.some((reviewer) => reviewer.requestId === sent.requestId)),
    ).toHaveLength(2);
    expect(running.reviewFanout).toBeDefined();
  });
});

test("reviewers and consolidation consume their own queued mail before accepting results", async () => {
  await withPipeline(async ({ service, read, providers }) => {
    const queue = new Map<string, string>();
    const settled: string[] = [];
    service.setWorkerMailbox({
      claim: async (_env, tab) => {
        const text = queue.get(tab);
        queue.delete(tab);
        return text ? { text, messageIds: [tab] } : null;
      },
      settle: async (_env, tab, _ids, outcome) => {
        if (outcome === "accepted") settled.push(tab);
      },
    });
    const provider = providers.get("claude")!;
    const send = spyOn(provider, "send");
    provider.runningModels.add("opus");
    provider.runningModels.add("sonnet");
    provider.runningConsolidation = true;
    const started = await service.start(startInput(fourReviewers().slice(0, 2)));
    provider.runningModels.clear();
    let state = await advanceUntil(service, read, started.id, "reviewing");
    provider.runningModels.add("opus");
    provider.runningModels.add("sonnet");
    for (
      let i = 0;
      i < 15 && !state.reviewFanout?.reviewers.every((r) => r.providerSessionId);
      i++
    ) {
      await service.advanceNow(started.id);
      state = await read(started.id);
    }
    const reviewers = state.reviewFanout!.reviewers;
    for (const reviewer of reviewers)
      queue.set("pipeline-worker:" + reviewer.sessionKey, "mail-" + reviewer.id);
    provider.runningModels.clear();
    for (let i = 0; i < 20 && !state.reviewFanout?.consolidation; i++) {
      await service.advanceNow(started.id);
      state = await read(started.id);
    }
    for (const reviewer of reviewers) {
      const sends = [...providers.values()]
        .flatMap((p) => p.sent)
        .filter((s) => s.sessionId === reviewer.providerSessionId);
      expect(sends.some((s) => s.prompt.includes("mail-" + reviewer.id))).toBe(true);
      expect(new Set(sends.map((s) => s.requestId)).size).toBeGreaterThan(1);
    }
    const consolidation = state.reviewFanout!.consolidation!;
    queue.set("pipeline-worker:" + consolidation.sessionKey, "consolidation-mail");
    provider.runningConsolidation = false;
    for (let i = 0; i < 15 && !settled.includes("pipeline-worker:" + consolidation.sessionKey); i++)
      await service.advanceNow(started.id);
    expect(settled).toHaveLength(3);
    // Reviewers and consolidation alike follow the notes of the pipeline's project.
    expect(new Set(send.mock.calls.map(([, , options]) => options.notesProjectId))).toEqual(
      new Set([started.projectId]),
    );
  });
});
