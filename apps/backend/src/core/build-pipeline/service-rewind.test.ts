import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { runCommand } from "../shell.js";
import { describe, expect, spyOn, test } from "bun:test";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import {
  isBuildPipeline,
  REVIEW_PACKAGE_SESSION_LABEL,
} from "@orkestrator/protocol/build-pipeline";
import { newReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import {
  applyAgentKeyInformationUpdate,
  recordReviewIssuesInKeyInformation,
} from "./key-information.js";
import { BuildPipelineService } from "./service.js";
import { BuildPipelineSupervisor } from "./service-supervisor.js";
import type { StorageService } from "../storage/service.js";
import { TEST_REVIEW_PREPARATION } from "./test-fixtures.js";
import {
  cleanReview,
  type FakeProvider,
  withService,
  pipeline,
  startInput,
  startBuilding,
  mutateStored,
} from "./service-test-support.js";

describe("rewinding to an earlier step", () => {
  /** Verification fails every time, naming the session that judged it. */
  const failEveryVerification = (provider: FakeProvider) => {
    provider.structured = async <T>(
      sessionId: string,
      requestId: string,
    ): Promise<StructuredOutputResult<T>> => ({
      ok: true,
      provider: "claude",
      requestId,
      value: (provider.phases.get(sessionId) === "review"
        ? cleanReview
        : ["build", "rework", "package-preparation"].includes(provider.phases.get(sessionId) ?? "")
          ? TEST_REVIEW_PREPARATION
          : { complete: false, rationale: `Still failing (${sessionId}).` }) as T,
    });
  };

  const advanceUntil = async (
    service: BuildPipelineService,
    storage: StorageService,
    id: string,
    done: (snapshot: BuildPipeline) => boolean,
  ): Promise<BuildPipeline> => {
    for (let pass = 0; pass < 60; pass += 1) {
      const snapshot = await pipeline(storage, id);
      if (done(snapshot)) return snapshot;
      await service.advanceNow(id);
    }
    const final = await pipeline(storage, id);
    throw new Error(
      `The pipeline did not reach the expected state: ${final.phase}, round ${final.iteration}, ${final.error ?? "no error"}`,
    );
  };

  const live = (snapshot: BuildPipeline) =>
    snapshot.sessions.filter((session) => session.supersededBy === undefined);
  const shape = (sessions: PipelineSession[]) =>
    sessions.map((session) => `${session.phase}:${session.iteration}`);

  test("restarting round 1's Verify after the last round failed rewinds and loops again", async () => {
    await withService(async (service, storage, provider) => {
      failEveryVerification(provider);
      const started = await service.start(startInput({ maxIterations: 3 }));
      const failed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      expect(failed).toMatchObject({
        iteration: 3,
        error: expect.stringContaining("failed after 3 iterations"),
      });
      const firstVerify = failed.sessions.find(
        (session) => session.phase === "verify" && session.iteration === 0,
      )!;
      const supersededKeys = failed.sessions
        .slice(failed.sessions.indexOf(firstVerify))
        .map((session) => session.sessionKey);
      expect(supersededKeys).toHaveLength(10);

      const restarted = await service.restartStep(started.id, firstVerify.sdkSessionId);

      expect(restarted).toMatchObject({ phase: "verifying", iteration: 0 });
      expect(restarted.error).toBeUndefined();
      expect(restarted.failureContext).toBeUndefined();
      expect(restarted.rewinds).toEqual([
        {
          id: expect.any(String),
          at: expect.any(String),
          fromPhase: "failed",
          fromIteration: 3,
          iteration: 0,
          step: { kind: "session", phase: "verify" },
          sessionKey: firstVerify.sessionKey,
          supersededSessions: 10,
        },
      ]);
      const rewindId = restarted.rewinds![0]!.id;
      for (const key of supersededKeys) {
        const session = restarted.sessions.find((candidate) => candidate.sessionKey === key)!;
        // Kept, transcript reference and all, but out of the live run.
        expect(session.supersededBy).toBe(rewindId);
        expect(session.supersededAt).toBeDefined();
      }
      expect(shape(live(restarted))).toEqual(["build:0", "review:0", "verify:0"]);
      expect(restarted.sessions.at(-1)).toMatchObject({
        phase: "verify",
        iteration: 0,
        status: "running",
      });

      // Verify 1 fails again, and the rounds after it are available again.
      const refailed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      expect(refailed.iteration).toBe(3);
      expect(shape(live(refailed))).toEqual([
        "build:0",
        "review:0",
        "verify:0",
        "rework:1",
        "review:1",
        "verify:1",
        "rework:2",
        "review:2",
        "verify:2",
        "rework:3",
        "review:3",
        "verify:3",
      ]);
      // Every later step ran again, none of them reused.
      expect(
        live(refailed)
          .slice(2)
          .every((session) => !supersededKeys.includes(session.sessionKey)),
      ).toBe(true);
      // The new Rework 2 answers the new Verify 1, not the superseded run's.
      const rerunVerify = live(refailed)[2]!;
      const rerunFix = live(refailed)[3]!;
      const reworkPrompt = provider.sent.find((sent) => sent.sessionId === rerunFix.sdkSessionId);
      expect(reworkPrompt?.prompt).toContain(`Still failing (${rerunVerify.sdkSessionId}).`);
      expect(rerunVerify.verificationFeedback).toBe(`Still failing (${rerunVerify.sdkSessionId}).`);
    });
  });

  test("restarting a fix rewinds to its round and hands it that round's verdict", async () => {
    await withService(async (service, storage, provider) => {
      failEveryVerification(provider);
      const started = await service.start(startInput({ maxIterations: 3 }));
      const failed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      const firstVerify = failed.sessions.find(
        (session) => session.phase === "verify" && session.iteration === 0,
      )!;
      const firstRework = failed.sessions.find((session) => session.phase === "rework")!;
      expect(firstRework.iteration).toBe(1);

      const restarted = await service.restartStep(started.id, firstRework.sessionKey);

      expect(restarted).toMatchObject({ phase: "reworking", iteration: 1 });
      expect(restarted.verificationFeedback).toBe(`Still failing (${firstVerify.sdkSessionId}).`);
      expect(shape(live(restarted))).toEqual(["build:0", "review:0", "verify:0", "rework:1"]);
      const replacement = restarted.sessions.at(-1)!;
      expect(replacement.sessionKey).not.toBe(firstRework.sessionKey);
      const sent = provider.sent.find((entry) => entry.sessionId === replacement.sdkSessionId);
      expect(sent?.prompt).toContain(`Still failing (${firstVerify.sdkSessionId}).`);
    });
  });

  test("restarting an earlier review rebuilds that round's evidence on the current code", async () => {
    await withService(async (service, storage, provider) => {
      failEveryVerification(provider);
      const started = await service.start(startInput({ maxIterations: 2 }));
      const failed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      const firstReview = failed.sessions.find((session) => session.phase === "review")!;

      const restarted = await service.restartStep(started.id, firstReview.sdkSessionId);

      // The package the last round prepared describes older code, so the
      // rewound round prepares a new one before its review runs again.
      expect(restarted.iteration).toBe(0);
      expect(restarted.reviewPackage).toBeUndefined();
      expect(restarted.structuredReview).toBeUndefined();
      expect(restarted.verificationResult).toBeUndefined();
      expect(restarted.verificationFeedback).toBeUndefined();
      expect(restarted.sessions.at(-1)).toMatchObject({
        label: REVIEW_PACKAGE_SESSION_LABEL,
        iteration: 0,
        status: "running",
      });
      expect(restarted.rewinds?.[0]).toMatchObject({
        iteration: 0,
        step: { kind: "review-package" },
        sessionKey: firstReview.sessionKey,
      });
      // The later rounds' retained report copy is discarded with them.
      expect(restarted.sessions.filter((session) => session.reviewReport)).toEqual([]);

      const refailed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      expect(shape(live(refailed))).toEqual([
        "build:0",
        "package-preparation:0",
        "review:0",
        "verify:0",
        "rework:1",
        "review:1",
        "verify:1",
        "rework:2",
        "review:2",
        "verify:2",
      ]);
    });
  });

  test("The PR stage points to the complete follow-ups when a later failed check overflows", async () => {
    await withService(async (service, storage, provider, _invocations, controls) => {
      const worktree = path.join(controls.dataDir, "ship-follow-ups");
      await mkdir(worktree);
      await runCommand("git", ["init", "-q", worktree]);
      const started = await service.start(startInput());
      await storage.updateEnvironment(started.environmentId, { worktreePath: worktree });
      const logPath = ".orkestrator/review-artifacts/last-check/validation-31.stdout.txt";
      await mutateStored(storage, started.id, (snapshot) => {
        applyAgentKeyInformationUpdate(snapshot, {
          tests: Array.from({ length: 31 }, (_, index) => ({
            name: `Check ${index + 1}`,
            result: "failed",
            details: index === 30 ? `See ${logPath}` : "Needs a rerun.",
          })),
        });
      });
      const completed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      const ship = completed.sessions.find((session) => session.phase === "pr")!;
      const prompt = provider.sent.find((entry) => entry.sessionId === ship.sdkSessionId)!.prompt;
      const relative = prompt.match(
        /\.orkestrator\/review-artifacts\/ship-follow-ups\/[a-f0-9]{64}\.json/,
      )?.[0];
      expect(relative).toBeDefined();
      expect(prompt).not.toContain(logPath);
      const evidence = JSON.parse(await readFile(path.join(worktree, relative!), "utf8")) as Array<{
        text: string;
        detail: string;
      }>;
      expect(evidence).toContainEqual(
        expect.objectContaining({ text: "Check 31", detail: `failed: See ${logPath}` }),
      );
      expect((await runCommand("git", ["-C", worktree, "status", "--porcelain"])).stdout).toBe("");
    });
  });

  test("restarting a step of a completed build reships into the same pull request", async () => {
    await withService(async (service, storage, provider, _invocations, controls) => {
      const started = await service.start(
        startInput({ source: { type: "kanban", taskId: "task-default" } }),
      );
      await mutateStored(storage, started.id, (snapshot) => {
        applyAgentKeyInformationUpdate(snapshot, {
          notDone: ["Check the cold-cache startup on a device"],
          tests: [{ name: "Device smoke", result: "not-run", details: "Needs a device." }],
        });
      });
      const completed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      const firstShip = provider.sent.find(
        (sent) =>
          sent.sessionId === completed.sessions.find((entry) => entry.phase === "pr")!.sdkSessionId,
      )!;
      expect(firstShip.prompt).toContain("`## Needs a look`");
      expect(firstShip.prompt).toContain("Check the cold-cache startup on a device");
      expect(firstShip.prompt).toContain("Device smoke");
      expect(firstShip.prompt).toContain("Needs a device.");
      expect(controls.kanbanTasks.get("task-default")?.status).toBe("review");
      const verify = completed.sessions.find((session) => session.phase === "verify")!;
      const ship = completed.sessions.find((session) => session.phase === "pr")!;

      const restarted = await service.restartStep(started.id, verify.sdkSessionId);

      expect(restarted.phase).toBe("verifying");
      expect(controls.kanbanTasks.get("task-default")?.status).toBe("in-progress");
      expect(
        restarted.sessions.find((session) => session.sessionKey === ship.sessionKey)?.supersededBy,
      ).toBe(restarted.rewinds?.[0]?.id);

      // A restart rebuilds the brief. The PR stage must use the newly recorded follow-ups.
      await mutateStored(storage, started.id, (snapshot) => {
        applyAgentKeyInformationUpdate(snapshot, {
          notDone: ["Recheck the cold-cache startup after the restart"],
          tests: [
            { name: "Restarted device smoke", result: "not-run", details: "Needs a device." },
          ],
        });
      });
      const recompleted = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      const ships = recompleted.sessions.filter((session) => session.phase === "pr");
      expect(ships).toHaveLength(2);
      const reship = provider.sent.find((sent) => sent.sessionId === ships[1]!.sdkSessionId);
      expect(reship?.prompt).toContain("https://github.com/acme/repo/pull/1");
      expect(reship?.prompt).toContain("`## Needs a look`");
      expect(reship?.prompt).toContain("Recheck the cold-cache startup after the restart");
      expect(reship?.prompt).toContain("Restarted device smoke");
      expect(reship?.prompt).toContain("Needs a device.");
      expect(reship?.prompt).toContain("Do not create another one");
      expect(reship?.prompt).not.toContain("gh pr create");
      expect(reship?.prompt).not.toContain("Check the cold-cache startup on a device");
      const task = controls.kanbanTasks.get("task-default")!;
      expect(task.status).toBe("review");
      expect(task.prUrl).toBe("https://github.com/acme/repo/pull/1");
      expect(
        task.comments.filter((comment) => comment.text.startsWith("🔗 PR raised")),
      ).toHaveLength(1);
    });
  });

  test("restarting the second PR session by key keeps the conflict handoff before it", async () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const git = { local: A, remote: null as string | null, conflicts: true };
    await withService(
      async (service, storage, _provider, _invocations, controls) => {
        controls.detection = null;
        const started = await service.start(startInput());
        await advanceUntil(service, storage, started.id, (p) => p.phase === "resolving-conflicts");
        // The resolver commits B locally; the second PR session then ends
        // without pushing it, which fails the stage.
        Object.assign(git, { local: B, conflicts: false });
        const failed = await advanceUntil(
          service,
          storage,
          started.id,
          (p) => p.phase === "failed",
        );
        expect(failed.error).toContain("without pushing");
        const delivery = failed.sessions.filter(
          (session) => session.phase === "pr" || session.phase === "resolve-conflicts",
        );
        expect(delivery.map((session) => session.phase)).toEqual(["pr", "resolve-conflicts", "pr"]);
        const [first, resolver, second] = delivery;
        await service.restartStep(started.id, second!.sessionKey);
        const reloaded = await pipeline(storage, started.id);
        const byKey = (key: string) => reloaded.sessions.find((s) => s.sessionKey === key)!;
        expect(byKey(first!.sessionKey).supersededBy).toBeUndefined();
        expect(byKey(first!.sessionKey).prPublication).toBe("conflict");
        expect(byKey(resolver!.sessionKey).supersededBy).toBeUndefined();
        expect(byKey(second!.sessionKey).supersededBy).toBeDefined();
        expect(
          live(reloaded)
            .filter((s) => s.phase === "pr" || s.phase === "resolve-conflicts")
            .map((s) => s.sessionKey)
            .slice(0, 2),
        ).toEqual([first!.sessionKey, resolver!.sessionKey]);
        // The replacement publishes; the handoff history stays in the live run.
        git.remote = B;
        controls.detection = {
          url: "https://github.com/acme/repo/pull/1",
          state: "open",
          hasMergeConflicts: false,
          baseBranch: "main",
          headSha: B,
        };
        const completed = await advanceUntil(
          service,
          storage,
          started.id,
          (p) => p.phase === "complete",
        );
        expect(
          live(completed)
            .filter((s) => s.phase === "pr" || s.phase === "resolve-conflicts")
            .map((s) => s.phase),
        ).toEqual(["pr", "resolve-conflicts", "pr"]);
      },
      {
        publicationState: async (_environmentId, _target, acceptedHead) => {
          const answer = (state: "pushed" | "conflict") => ({
            state,
            branch: "build",
            head: git.local,
            remoteHead: git.remote,
          });
          if (acceptedHead === git.local && git.remote === git.local) return answer("pushed");
          if (git.conflicts) return answer("conflict");
          if (git.local !== git.remote)
            throw new Error("The PR stage ended without pushing the workspace commit.");
          return answer("pushed");
        },
      },
    );
  });

  test.each([true, false])(
    "retrying publication of a closed PR only completes after confirmed reopen=%s",
    async (reopened) => {
      await withService(async (service, storage, provider, invocations, controls) => {
        const started = await service.start(
          startInput({ source: { type: "kanban", taskId: "task-default" } }),
        );
        const completed = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete",
        );
        const url = controls.detection!.url;
        const ship = completed.sessions.find((entry) => entry.phase === "pr")!;
        controls.detection = { url, state: "closed", hasMergeConflicts: false, baseBranch: "main" };
        await storage.updateRepositoryConfig("project-1", {
          defaultBranch: "main",
          prBaseBranch: "dev",
        });
        await storage.updateEnvironment("env-1", { prState: "closed" });
        provider.runningPhases.add("pr");
        const restarted = await service.restartStep(started.id, ship.sessionKey);
        expect(restarted.phase).toBe("creating-pr");
        expect(restarted.delivery?.targetBranch).toBe("dev");
        expect(controls.kanbanTasks.get("task-default")!.status).toBe("in-progress");
        const sent = provider.sent.at(-1)!;
        expect(sent.prompt).toContain(url);
        expect(sent.prompt).toContain("gh pr reopen");
        expect(sent.prompt).toContain("gh pr edit");
        expect(sent.prompt).not.toContain("gh pr create");
        // The provider boundary finishes its push/reopen/edit turn; the backend
        // must independently observe that it reopened on the selected base.
        await service.advanceNow(started.id);
        expect((await pipeline(storage, started.id)).phase).toBe("creating-pr");
        expect((await storage.getEnvironment("env-1"))!.prState).toBe("closed");
        provider.runningPhases.delete("pr");
        if (reopened) {
          controls.detection = { url, state: "open", hasMergeConflicts: false, baseBranch: "dev" };
        }
        const result = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete" || snapshot.phase === "failed",
        );
        expect(result.phase).toBe(reopened ? "complete" : "failed");
        if (!reopened) expect(result.error).toContain("still closed");
        expect((await storage.getEnvironment("env-1"))!.prUrl).toBe(url);
        expect((await storage.getEnvironment("env-1"))!.prState).toBe(reopened ? "open" : "closed");
        const task = controls.kanbanTasks.get("task-default")!;
        expect(task.status).toBe(reopened ? "review" : "backlog");
        expect(
          task.comments.filter((comment) => comment.text.startsWith("🔗 PR raised")),
        ).toHaveLength(1);
        expect(
          invocations.filter((call) => call.command === "detect_pr_local").length,
        ).toBeGreaterThanOrEqual(2);
      });
    },
  );

  test("a multi-reviewer cross-round rewind rebuilds its package and panel and fences the old generation", async () => {
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        const scope = { environmentId: "env-1", projectId: "project-1" };
        let rewound = false;
        const originalSend = provider.send.bind(provider);
        provider.send = async (sessionId, prompt, options) => {
          await originalSend(sessionId, prompt, options);
          const phase = provider.phases.get(sessionId)!;
          const records = await storage.listAllBuildPipelines();
          const current = records[0]!.snapshot as BuildPipeline;
          if (
            current.pendingPromptAttempt?.requestId === options.requestId &&
            current.pendingPromptAttempt.resultTransport !== "tool-v1"
          )
            return;
          // Leave the later round's reviewers in flight when rewinding.
          if (!rewound && current.iteration === 1 && phase === "review") return;
          if (phase === "address-findings" || phase === "pr" || phase === "resolve-conflicts")
            return;
          const result =
            phase === "review"
              ? cleanReview
              : phase === "verify"
                ? { complete: false, rationale: "A criterion still fails." }
                : {
                    headRef: controls.currentHead,
                    commands: [],
                    limitations: ["This fixture has no external validation commands."],
                  };
          expect(
            await controls.workflowResults!.submit(scope, options.requestId, result),
          ).toMatchObject({ ok: true });
        };
        const started = await service.start(
          startInput({
            maxIterations: 1,
            reviewers: [
              { agent: "claude", model: "opus" },
              { agent: "claude", model: "sonnet" },
            ],
          }),
        );
        const later = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) =>
            snapshot.iteration === 1 &&
            snapshot.reviewFanout?.reviewers.length === 2 &&
            snapshot.reviewFanout.reviewers.every(
              (reviewer) =>
                reviewer.status === "running" &&
                reviewer.providerSessionId &&
                snapshot.sessions.some((entry) => entry.sessionKey === reviewer.sessionKey),
            ),
        );
        const target = later.sessions.find(
          (entry) => entry.phase === "review" && entry.iteration === 0,
        )!;
        const oldPackage = later.reviewPackage!.id;
        const oldPanel = later.reviewFanout!.reviewers;
        const oldKeys = later.sessions
          .filter((entry) => entry.phase === "review")
          .map((entry) => entry.sessionKey);
        rewound = true;
        const restarted = await service.restartStep(started.id, target.sessionKey);
        expect(restarted.iteration).toBe(0);
        expect(restarted.reviewPackage).toBeUndefined();
        expect(restarted.reviewFanout).toBeUndefined();
        expect(restarted.sessions.at(-1)!.label).toBe(REVIEW_PACKAGE_SESSION_LABEL);
        expect(
          oldKeys.every(
            (key) => restarted.sessions.find((entry) => entry.sessionKey === key)?.supersededBy,
          ),
        ).toBe(true);
        for (const reviewer of oldPanel) {
          expect(provider.aborted).toContain(reviewer.providerSessionId!);
          expect(
            await controls.workflowResults!.submit(scope, reviewer.requestId!, cleanReview),
          ).toMatchObject({ ok: false, error: { code: "attempt_closed" } });
        }
        const verified = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "verifying" && snapshot.iteration === 0,
        );
        expect(verified.reviewPackage!.id).not.toBe(oldPackage);
        expect(verified.reviewPackage!.round).toBe(1);
        const replacements = live(verified).filter((entry) => entry.phase === "review");
        expect(replacements).toHaveLength(3);
        expect(replacements.filter((entry) => entry.label === "Consolidation")).toHaveLength(1);
        expect(
          replacements.every(
            (entry) =>
              entry.structuredResultStatus === "accepted" && !oldKeys.includes(entry.sessionKey),
          ),
        ).toBe(true);
        expect(new Set(replacements.map((entry) => entry.reviewPassId)).size).toBe(1);
        expect(verified.structuredReview?.verdict.ready).toBe("yes");
      },
      { toolMode: true, completeEmptyValidation: true },
    );
  });

  test("refuses to restart a build whose pull request has merged", async () => {
    await withService(async (service, storage) => {
      const started = await service.start(startInput());
      const completed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      await storage.updateEnvironment("env-1", { prState: "merged" });
      const verify = completed.sessions.find((session) => session.phase === "verify")!;

      await expect(service.restartStep(started.id, verify.sdkSessionId)).rejects.toThrow(
        "pull request has been merged",
      );
      const unchanged = await pipeline(storage, started.id);
      expect(unchanged.phase).toBe("complete");
      expect(unchanged.rewinds).toBeUndefined();
    });
  });

  test("a repeated restart is a no-op and a superseded step cannot be restarted", async () => {
    await withService(async (service, storage) => {
      const started = await service.start(startInput());
      const completed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      const review = completed.sessions.find((session) => session.phase === "review")!;
      const verify = completed.sessions.find((session) => session.phase === "verify")!;

      const first = await service.restartStep(started.id, review.sdkSessionId);
      const again = await service.restartStep(started.id, review.sdkSessionId);

      expect(first.rewinds).toHaveLength(1);
      // No second rewind and no second review: the pipeline only moved on.
      expect(again.rewinds).toEqual(first.rewinds);
      expect(live(again).filter((session) => session.phase === "review")).toHaveLength(1);
      await expect(service.restartStep(started.id, verify.sdkSessionId)).rejects.toThrow(
        "previous attempt",
      );
    });
  });

  test("restarting the current step supersedes only that step", async () => {
    await withService(async (service, storage, provider) => {
      provider.runningPhases.add("build");
      const { started, session } = await startBuilding(service, storage);

      const restarted = await service.restartCurrentStep(started.id);

      expect(restarted.iteration).toBe(0);
      expect(restarted.sessions).toHaveLength(2);
      expect(restarted.sessions[0]).toMatchObject({
        sessionKey: session.sessionKey,
        supersededBy: restarted.rewinds?.[0]?.id,
        status: "idle",
      });
      expect(restarted.sessions[1]?.supersededBy).toBeUndefined();
      expect(restarted.rewinds?.[0]).toMatchObject({
        fromPhase: "building",
        iteration: 0,
        step: { kind: "session", phase: "build" },
        supersededSessions: 1,
      });
    });
  });

  test("a tool submission from a superseded session is denied", async () => {
    await withService(
      async (service, storage, _provider, _invocations, controls) => {
        const { started, session } = await startBuilding(service, storage);
        const oldKey = session.structuredRequestId!;

        const restarted = await service.restartStep(started.id, session.sdkSessionId);

        expect(restarted.sessions[0]?.supersededBy).toBeDefined();
        expect(
          await controls.workflowResults!.status(
            { environmentId: "env-1", projectId: "project-1" },
            oldKey,
          ),
        ).toMatchObject({ lifecycle: "superseded", completion: "blocked" });
        expect(
          await controls.workflowResults!.submit(
            { environmentId: "env-1", projectId: "project-1" },
            oldKey,
            TEST_REVIEW_PREPARATION,
          ),
        ).toMatchObject({ ok: false });
        expect(restarted.sessions.at(-1)?.structuredRequestId).not.toBe(oldKey);
      },
      { toolMode: true },
    );
  });

  test("a legacy earlier Fix never receives the final round's rationale", async () => {
    await withService(async (service, storage, provider) => {
      failEveryVerification(provider);
      const started = await service.start(startInput({ maxIterations: 3 }));
      const failed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      const firstRework = failed.sessions.find((entry) => entry.phase === "rework")!;
      const latestFeedback = failed.verificationFeedback!;
      await mutateStored(storage, started.id, (snapshot) => {
        for (const entry of snapshot.sessions) {
          delete entry.verificationFeedback;
          delete entry.verificationResult;
        }
      });
      const restarted = await service.restartStep(started.id, firstRework.sessionKey);
      expect(restarted.verificationFeedback).toBeUndefined();
      const sent = provider.sent.find(
        (entry) => entry.sessionId === restarted.sessions.at(-1)!.sdkSessionId,
      )!;
      expect(sent.prompt).not.toContain(latestFeedback);
      expect(restarted.iteration).toBe(1);
    });
  });

  test.each(["complete", "failed"] as const)(
    "a %s restart retries Kanban reactivation without duplicate dispatch",
    async (terminal) => {
      await withService(async (service, storage, provider, _invocations, controls) => {
        const started = await service.start(
          startInput({ source: { type: "kanban", taskId: "task-default" } }),
        );
        const completed = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete",
        );
        const verify = completed.sessions.find((entry) => entry.phase === "verify")!;
        await mutateStored(storage, started.id, (snapshot) => {
          snapshot.phase = terminal;
        });
        controls.kanbanTasks.get("task-default")!.status =
          terminal === "failed" ? "backlog" : "review";
        controls.failCommandsOnce.set("update_kanban_task", 1);
        provider.runningPhases.add("verify");
        const restarted = await service.restartStep(started.id, verify.sessionKey);
        expect(restarted.pendingKanbanReactivation).toBe(true);
        expect(restarted.sessions.at(-1)!.phase).toBe("verify");
        const created = provider.created.length;
        // Reconstruct from storage: no in-memory retry state is required.
        const reloaded = new BuildPipelineService(
          storage,
          async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
            if (command === "get_kanban_tasks") return [...controls.kanbanTasks.values()] as T;
            if (command !== "update_kanban_task")
              throw new Error(`Unexpected retry command: ${command}`);
            controls.kanbanTasks.get(String(args.taskId))!.status = String(args.status);
            return controls.kanbanTasks.get(String(args.taskId)) as T;
          },
          { autoAdvance: false, provider: async () => provider },
        );
        try {
          // Reloads honor the durable retry deadline instead of hammering Kanban.
          await reloaded.advanceNow(started.id);
          expect((await pipeline(storage, started.id)).pendingKanbanReactivation).toBe(true);
          const clock = spyOn(Date, "now").mockReturnValue(
            Date.parse(restarted.kanbanReactivationRetryAt!) + 1,
          );
          try {
            await reloaded.advanceNow(started.id);
          } finally {
            clock.mockRestore();
          }
          expect(controls.kanbanTasks.get("task-default")!.status).toBe("in-progress");
          expect((await pipeline(storage, started.id)).pendingKanbanReactivation).toBeUndefined();
          expect(provider.created).toHaveLength(created);
        } finally {
          await reloaded.shutdown();
        }
      });
    },
  );

  test.each(["lookup-failure", "missing-task"] as const)(
    "persistent Kanban %s retries at most once per interval across reload",
    async (failure) => {
      await withService(async (service, storage, provider, invocations, controls) => {
        const started = await service.start(
          startInput({ source: { type: "kanban", taskId: "task-default" } }),
        );
        const completed = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete",
        );
        const verify = completed.sessions.find((entry) => entry.phase === "verify")!;
        if (failure === "lookup-failure") controls.failCommands.add("get_kanban_tasks");
        else controls.kanbanTasks.delete("task-default");
        provider.runningPhases.add("verify");
        invocations.length = 0;
        const restarted = await service.restartStep(started.id, verify.sessionKey);
        expect(restarted.pendingKanbanReactivation).toBe(true);
        expect(isBuildPipeline(restarted)).toBe(true);
        const deadline = restarted.kanbanReactivationRetryAt!;
        expect(Date.parse(deadline)).toBeGreaterThan(Date.now());
        // Settle the replacement's dispatch and transcript once, then prove a
        // burst of ordinary ticks does no reconciliation writes or lookups.
        await service.advanceNow(started.id);
        const saves = spyOn(storage, "saveBuildPipeline");
        try {
          for (let tick = 0; tick < 5; tick++) await service.advanceNow(started.id);
          expect(invocations.filter((call) => call.command === "get_kanban_tasks")).toHaveLength(1);
          expect(saves).not.toHaveBeenCalled();
        } finally {
          saves.mockRestore();
        }
        let lookups = 0;
        const reloaded = new BuildPipelineService(
          storage,
          async <T>(command: string): Promise<T> => {
            if (command === "get_kanban_tasks") lookups++;
            throw new Error("Kanban remains unavailable");
          },
          { autoAdvance: false, provider: async () => provider },
        );
        const created = provider.created.length;
        try {
          await reloaded.advanceNow(started.id);
          expect(lookups).toBe(0);
          const clock = spyOn(Date, "now").mockReturnValue(Date.parse(deadline) + 1);
          try {
            for (let tick = 0; tick < 5; tick++) await reloaded.advanceNow(started.id);
            expect(lookups).toBe(1);
            expect((await pipeline(storage, started.id)).kanbanReactivationRetryAt).not.toBe(
              deadline,
            );
          } finally {
            clock.mockRestore();
          }
          expect(provider.created).toHaveLength(created);
        } finally {
          await reloaded.shutdown();
        }
      });
    },
  );

  test("cross-round rewind retains later validation evidence", async () => {
    await withService(async (service, storage, provider) => {
      failEveryVerification(provider);
      const started = await service.start(startInput({ maxIterations: 2 }));
      const failed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "failed",
      );
      const run = newReviewValidationRun("later-validation", {
        headRef: "a".repeat(40),
        commands: [],
        limitations: ["No commands available"],
      });
      run.status = "completed";
      await mutateStored(storage, started.id, (snapshot) => {
        snapshot.validationRun = run;
      });
      const firstVerify = failed.sessions.find((entry) => entry.phase === "verify")!;
      const restarted = await service.restartStep(started.id, firstVerify.sessionKey);
      expect(restarted.validationRun).toBeUndefined();
      expect(restarted.rewinds?.at(-1)?.validationRun).toEqual(run);
      expect(isBuildPipeline(restarted)).toBe(true);
    });
  });

  test.each(["build", "review", "address-findings", "pr", "resolve-conflicts"] as const)(
    "an earlier %s restart restores its round and correct downstream boundary",
    async (phase) => {
      await withService(async (service, storage, provider) => {
        const started = await service.start(startInput());
        const completed = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete",
        );
        const old = completed.sessions.at(-1)!;
        await mutateStored(storage, started.id, (snapshot) => {
          recordReviewIssuesInKeyInformation(
            snapshot,
            { iteration: 0 },
            {
              issues: [{ title: "A", severity: "P1" }] as never,
            },
          );
          applyAgentKeyInformationUpdate(snapshot, {
            issues: [{ issue: "A", status: "resolved", resolution: "Fixed A" }],
          });
          // Build is the stage that writes the summary: record the brief as
          // it would have been while Build ran. Written as the completed
          // pipeline's PR stage, the summary would be refused.
          snapshot.phase = "building";
          applyAgentKeyInformationUpdate(snapshot, {
            summary: "Build summary",
            workDone: ["Build work"],
            tests: [{ name: "Build test", result: "passed" }],
          });
          expect(snapshot.keyInformation?.updates.at(-1)?.author).toBe("build");
          snapshot.phase = "complete";
          snapshot.iteration = 2;
          snapshot.sessions.push({
            ...old,
            phase,
            iteration: 0,
            sessionKey: "target",
            sdkSessionId: "target",
            label: "Earlier target",
          });
          snapshot.sessions.push({
            ...old,
            phase: "rework",
            iteration: 2,
            sessionKey: "later-fix",
            sdkSessionId: "later-fix",
          });
        });
        const restarted = await service.restartStep(started.id, "target");
        expect(restarted.iteration).toBe(0);
        expect(
          restarted.sessions.find((entry) => entry.sessionKey === "later-fix")?.supersededBy,
        ).toBeDefined();
        expect(
          restarted.sessions.find((entry) => entry.sessionKey === "target")?.supersededBy,
        ).toBeDefined();
        expect(
          restarted.sessions.find((entry) => entry.phase === "verify")?.supersededBy !== undefined,
        ).toBe(phase === "address-findings" || phase === "build" || phase === "review");
        expect(
          restarted.sessions.find((entry) => entry.sessionKey === old.sessionKey)?.supersededBy !==
            undefined,
        ).toBe(phase !== "resolve-conflicts");
        if (phase === "build" || phase === "review") {
          expect(restarted.keyInformation?.issues).toEqual([]);
          recordReviewIssuesInKeyInformation(
            restarted,
            { iteration: 0 },
            {
              issues: [{ title: "B", severity: "P2" }] as never,
            },
          );
          expect(restarted.keyInformation?.issues).toMatchObject([{ issue: "B", status: "open" }]);
        } else {
          expect(restarted.keyInformation?.issues).toMatchObject([
            { issue: "A", status: "resolved", resolution: "Fixed A" },
          ]);
        }
        // Only a Build rerun replaces the brief Build wrote; a later step's
        // restart keeps it.
        if (phase === "build") {
          expect(restarted.keyInformation?.summary).toBeUndefined();
          expect(restarted.keyInformation?.workDone).toEqual([]);
          expect(restarted.keyInformation?.tests).toEqual([]);
        } else {
          expect(restarted.keyInformation).toMatchObject({
            summary: "Build summary",
            workDone: ["Build work"],
            tests: [{ name: "Build test", result: "passed" }],
          });
        }
        // Round 0's accepted report was kept, so Address reruns alone on it.
        if (phase === "address-findings") expect(restarted.structuredReview).toEqual(cleanReview);
        else expect(restarted.structuredReview).toBeUndefined();
        expect(restarted.verificationResult).toBeUndefined();
        expect(restarted.verificationFeedback).toBeUndefined();
        expect(restarted.sessions.at(-1)?.phase).toBe(
          phase === "review" ? "package-preparation" : phase,
        );
        expect(provider.sent.at(-1)?.sessionId).toBe(restarted.sessions.at(-1)?.sdkSessionId);
        const finished = await advanceUntil(
          service,
          storage,
          started.id,
          (snapshot) => snapshot.phase === "complete",
        );
        expect(finished.iteration).toBe(0);
        expect(live(finished).every((entry) => entry.iteration === 0)).toBe(true);
        expect(isBuildPipeline(finished)).toBe(true);
      });
    },
  );

  test("all discarded tool slots reject late submissions and a stored restart dispatches once after reload", async () => {
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        const { started, session } = await startBuilding(service, storage);
        const scope = { environmentId: "env-1", projectId: "project-1" };
        const slots = [
          ["later-fix", "review-preparation"],
          ["later-reviewer", "review-report"],
          ["later-consolidation", "consolidated-review"],
          ["later-verify", "verification-result"],
          ["fanout-reviewer", "review-report"],
          ["fanout-consolidation", "consolidated-review"],
        ] as const;
        for (const [resultKey, kind] of slots)
          await controls.workflowResults!.prepare({
            ...scope,
            provider: "claude",
            resultKey,
            kind,
          });
        await mutateStored(storage, started.id, (snapshot) => {
          snapshot.iteration = 2;
          for (const [key, phase, label] of [
            ["later-fix", "rework", "Fix Session"],
            ["later-reviewer", "review", "Review 1"],
            ["later-consolidation", "review", "Consolidation"],
            ["later-verify", "verify", "Verification Session"],
          ] as const)
            snapshot.sessions.push({
              ...session,
              iteration: 2,
              sessionKey: key,
              sdkSessionId: key,
              phase,
              label,
              structuredRequestId: key,
              resultTransport: "tool-v1",
            });
          snapshot.reviewFanout = {
            reviewers: [
              {
                id: "r1",
                agent: "claude",
                model: "opus",
                status: "running",
                requestId: "fanout-reviewer",
                resultTransport: "tool-v1",
              },
            ],
            consolidation: {
              sessionKey: "later-consolidation",
              providerSessionId: "later-consolidation",
              requestId: "fanout-consolidation",
              resultTransport: "tool-v1",
              state: "sent",
              createdAt: new Date().toISOString(),
              agent: "claude",
            },
          };
        });
        const dispatch = spyOn(
          BuildPipelineSupervisor.prototype,
          "runLocked",
        ).mockResolvedValueOnce(undefined);
        try {
          await service.restartStep(started.id, session.sessionKey);
        } finally {
          dispatch.mockRestore();
        }
        const stored = await pipeline(storage, started.id);
        expect(stored.restartRequest).toEqual({ kind: "session", phase: "build" });
        expect(stored.sessions.every((entry) => entry.supersededBy)).toBe(true);
        for (const key of [session.structuredRequestId!, ...slots.map(([key]) => key)]) {
          expect(await controls.workflowResults!.status(scope, key)).toMatchObject({
            lifecycle: "superseded",
            completion: "blocked",
          });
          expect(await controls.workflowResults!.submit(scope, key, cleanReview)).toMatchObject({
            ok: false,
          });
        }
        const reloaded = new BuildPipelineService(storage, async <T>() => undefined as T, {
          autoAdvance: false,
          provider: async () => provider,
          workflowResults: controls.workflowResults,
          resolveAgentToolConnection: () => ({
            url: "http://127.0.0.1:1234/mcp",
            token: "test-token",
          }),
        });
        try {
          await reloaded.advanceNow(started.id);
          const dispatched = await pipeline(storage, started.id);
          expect(dispatched.restartRequest).toBeUndefined();
          expect(dispatched.iteration).toBe(0);
          expect(dispatched.sessions.filter((entry) => !entry.supersededBy)).toHaveLength(1);
          const count = provider.created.length;
          provider.runningPhases.add("build");
          await reloaded.advanceNow(started.id);
          expect(provider.created).toHaveLength(count);
        } finally {
          await reloaded.shutdown();
        }
      },
      { toolMode: true },
    );
  });

  test("a record written before rewinds existed restarts as before", async () => {
    await withService(async (service, storage) => {
      const started = await service.start(startInput());
      const completed = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      // Older records carry no rewind fields and no per-session verdicts.
      const legacy = await mutateStored(storage, started.id, (snapshot) => {
        delete snapshot.rewinds;
        for (const entry of snapshot.sessions) {
          delete entry.verificationResult;
          delete entry.verificationFeedback;
        }
      });
      expect(isBuildPipeline(legacy)).toBe(true);
      const verify = completed.sessions.find((session) => session.phase === "verify")!;

      const restarted = await service.restartStep(started.id, verify.sdkSessionId);

      expect(restarted.phase).toBe("verifying");
      expect(shape(live(restarted))).toEqual(["build:0", "review:0", "verify:0"]);
      expect(
        restarted.sessions.find((entry) => entry.sessionKey === verify.sessionKey),
      ).toMatchObject({
        supersededBy: restarted.rewinds![0]!.id,
        verificationResult: "pass",
        verificationFeedback: "All criteria pass.",
      });
      const recompleted = await advanceUntil(
        service,
        storage,
        started.id,
        (snapshot) => snapshot.phase === "complete",
      );
      expect(shape(live(recompleted))).toEqual(["build:0", "review:0", "verify:0", "pr:0"]);
    });
  });
});
