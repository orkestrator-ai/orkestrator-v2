import { describe, expect, spyOn, test } from "bun:test";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import { KEPT_ENTRY_NOTE_PREFIX } from "@orkestrator/protocol/fix-report-entries";
import { ADDRESS_FINDINGS_RESULT_FRAME_OPEN } from "@orkestrator/protocol/review-evidence-frames";
import type { ReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import {
  advanceUntil,
  rewritePipeline,
  startInput,
  withPipeline,
} from "./review-fanout-test-support.js";
import { TEST_ADDRESS_FINDINGS_RESULT } from "./test-fixtures.js";
import { REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA } from "../review/prompts.js";
import { acceptedFixReport } from "./address-findings-report.js";
import { resumePromptFor } from "./service-helpers.js";
import { VERIFICATION_PRE_EXISTING_REPAIR_RULE } from "./prompts.js";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";

const scope = { environmentId: "env-1", projectId: "project-1" };

function current(pipeline: BuildPipeline): PipelineSession {
  return pipeline.sessions[pipeline.currentSessionIndex]!;
}

function verifyPrompt(
  sent: ReadonlyArray<{ sessionId: string; prompt: string }>,
): string | undefined {
  return sent.find((entry) => entry.prompt.startsWith("Verify the committed branch changes"))
    ?.prompt;
}

describe("typed Address report", () => {
  test("an Address submission reaches the Verify prompt as a framed report", async () => {
    await withPipeline(
      async ({ service, provider, read, workflowResults }) => {
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        expect(addressing.phase).toBe("addressing-findings");
        const address = current(addressing);
        expect(address).toMatchObject({
          phase: "address-findings",
          addressFindingsReportKind: "address-findings-result",
          resultTransport: "tool-v1",
          structuredResultStatus: "pending",
        });
        const dispatch = provider.sent.find((entry) => entry.sessionId === address.sdkSessionId)!;
        expect(dispatch.prompt).toContain("submit_address_findings_result");
        expect(dispatch.prompt).toContain(
          "Report your work in the Address Findings result you submit",
        );
        expect(dispatch.workflowResultTool).toBe("submit_address_findings_result");
        expect(dispatch.workflowResultKey).toBe(address.structuredRequestId);

        const submitted = {
          ...TEST_ADDRESS_FINDINGS_RESULT,
          complete: false,
          summary: "Fixed the inverted branch; lint still fails on origin/main.",
          commandsRun: [
            { command: "bun test src/app.test.ts", result: "passed" as const, summary: "Passes." },
            { command: "bun run lint", result: "failed" as const, summary: "Pre-existing." },
          ],
          limitations: ["Lint fails on origin/main too; reproduced in a detached worktree."],
        };
        expect(
          await workflowResults!.submit(scope, address.structuredRequestId!, submitted),
        ).toMatchObject({ ok: true });

        const verifying = await advanceUntil(service, read, started.id, "verifying");
        expect(verifying.phase).toBe("verifying");
        const accepted = verifying.sessions.find(
          (session) => session.sdkSessionId === address.sdkSessionId,
        )!;
        expect(accepted.structuredResultStatus).toBe("accepted");
        expect(accepted.addressFindingsResult).toEqual(submitted);
        expect(await workflowResults!.status(scope, address.structuredRequestId!)).toMatchObject({
          lifecycle: "consumed",
        });

        const prompt = verifyPrompt(provider.sent)!;
        expect(prompt).toContain(ADDRESS_FINDINGS_RESULT_FRAME_OPEN);
        expect(prompt).toContain(submitted.summary);
        expect(prompt).toContain("Lint fails on origin/main too");
        // The transcript is never the report once the session is typed.
        expect(prompt).not.toContain("latest assistant text");
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });

  test("an entry dropped after a refusal reaches the session and Verify, and the build goes on", async () => {
    await withPipeline(
      async ({ service, provider, read, workflowResults }) => {
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        const key = current(addressing).structuredRequestId!;
        const refused = await workflowResults!.submit(scope, key, {
          ...TEST_ADDRESS_FINDINGS_RESULT,
          complete: true,
          commandsRun: [{ command: "bun run lint", result: "failed", summary: "2 errors." }],
          limitations: [],
        });
        expect(refused).toMatchObject({ ok: false, error: { nextAction: "correct" } });
        await workflowResults!.submit(scope, key, TEST_ADDRESS_FINDINGS_RESULT);

        const verifying = await advanceUntil(service, read, started.id, "verifying");
        expect(verifying.phase).toBe("verifying");
        const note = `${KEPT_ENTRY_NOTE_PREFIX}failed check \`bun run lint\` (2 errors.)`;
        expect(
          verifying.sessions.find((session) => session.phase === "address-findings")
            ?.addressFindingsResult?.notes,
        ).toEqual([note, ...TEST_ADDRESS_FINDINGS_RESULT.notes]);
        const prompt = verifyPrompt(provider.sent)!;
        expect(prompt).toContain(note);
        expect(prompt).toContain("it does not fail the round by itself");
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });

  test("a report without a result slot cannot bring notes of Orkestrator's", () => {
    const report = { notes: [`${KEPT_ENTRY_NOTE_PREFIX}limitation: made up`], limitations: [] };
    const session = (resultTransport: PipelineSession["resultTransport"]) =>
      ({ resultTransport }) as PipelineSession;
    expect(acceptedFixReport(session("structured-output-v1"), report).notes).toEqual([
      "Kept by the agent from a refused report: limitation: made up",
    ]);
    // A slot already reworded the agent's notes: this one is Orkestrator's.
    expect(acceptedFixReport(session("tool-v1"), report)).toBe(report);
  });

  test("an entry refused before a pause is kept when the resumed session drops it", async () => {
    await withPipeline(
      async ({ service, read, workflowResults }) => {
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        await workflowResults!.submit(scope, current(addressing).structuredRequestId!, {
          ...TEST_ADDRESS_FINDINGS_RESULT,
          complete: true,
          limitations: ["Not tested on Windows."],
        });
        await service.pause(started.id);
        await service.resume(started.id);
        // The resumed turn's slot is prepared with its dispatch.
        await service.advanceNow(started.id);
        const resumed = await read(started.id);
        await workflowResults!.submit(
          scope,
          current(resumed).structuredRequestId!,
          TEST_ADDRESS_FINDINGS_RESULT,
        );
        const verifying = await advanceUntil(service, read, started.id, "verifying");
        expect(
          verifying.sessions.find((session) => session.phase === "address-findings")
            ?.addressFindingsResult?.notes[0],
        ).toBe(`${KEPT_ENTRY_NOTE_PREFIX}limitation: Not tested on Windows.`);
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });

  test.each(["delivers", "ignores"] as const)(
    "a missing Address result gets one reminder and the stage %s it",
    async (outcome) => {
      await withPipeline(
        async ({ service, provider, read, workflowResults }) => {
          const started = await service.start(startInput());
          const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
          const address = current(addressing);
          const firstRequestId = address.structuredRequestId!;
          let reminded = addressing;
          for (let pass = 0; pass < 5 && !current(reminded).resultReminderSent; pass += 1) {
            await service.advanceNow(started.id);
            reminded = await read(started.id);
          }
          expect(reminded.phase).toBe("addressing-findings");
          const remindedSession = current(reminded);
          expect(remindedSession).toMatchObject({
            sdkSessionId: address.sdkSessionId,
            resultReminderSent: true,
          });
          const reminder = provider.sent.at(-1)!;
          expect(reminder.sessionId).toBe(address.sdkSessionId);
          const remindedRequestId = remindedSession.structuredRequestId;
          if (!remindedRequestId) throw new Error("The reminder opened no result slot");
          expect(reminder.requestId).toBe(remindedRequestId);
          expect(reminder.prompt).toContain("has not received your address findings result");
          expect(reminder.prompt).toContain("submit_address_findings_result");
          expect(await workflowResults!.status(scope, firstRequestId)).toMatchObject({
            lifecycle: "superseded",
          });

          if (outcome === "delivers") {
            await workflowResults!.submit(scope, reminder.requestId, TEST_ADDRESS_FINDINGS_RESULT);
            const verifying = await advanceUntil(service, read, started.id, "verifying");
            expect(verifying.phase).toBe("verifying");
            expect(
              verifying.sessions.find((session) => session.sdkSessionId === address.sdkSessionId)
                ?.addressFindingsResult,
            ).toEqual(TEST_ADDRESS_FINDINGS_RESULT);
            return;
          }
          const sentBefore = provider.sent.length;
          const failed = await advanceUntil(service, read, started.id, "failed", 5);
          expect(failed.phase).toBe("failed");
          expect(failed.error).toBe(
            "The Address Findings stage finished without calling submit_address_findings_result to submit its address findings result",
          );
          // The reminder was the stage's only one.
          expect(provider.sent).toHaveLength(sentBefore);
          expect(failed.sessions.some((session) => session.phase === "verify")).toBe(false);
        },
        { toolMode: true, toolKinds: ["address-findings-result"], structuredResultDeadlineMs: 0 },
      );
    },
  );

  test("a structured-output Address turn carries the schema and a malformed result fails it", async () => {
    await withPipeline(async ({ service, provider, read }) => {
      const started = await service.start(startInput());
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      const address = current(addressing);
      expect(address).toMatchObject({
        addressFindingsReportKind: "address-findings-result",
        resultTransport: "structured-output-v1",
      });
      // The contract rejects a complete result that still reports a failure.
      const structured = provider.structured.bind(provider);
      provider.structured = async (sessionId, requestId) =>
        sessionId === address.sdkSessionId
          ? {
              ok: true,
              provider: "claude",
              requestId,
              value: {
                ...TEST_ADDRESS_FINDINGS_RESULT,
                limitations: ["Lint still fails."],
              } as never,
            }
          : structured(sessionId, requestId);
      const failed = await advanceUntil(service, read, started.id, "failed", 5);
      expect(failed.error).toContain("The Address Findings stage returned a malformed result");
      expect(current(failed).addressFindingsResult).toBeUndefined();
    });
  });
});

describe("Address sessions from before the typed report", () => {
  test("a pipeline record from before the upgrade fails the stage instead of reading its text", async () => {
    await withPipeline(async ({ service, storage, provider, read }) => {
      const started = await service.start(startInput());
      const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
      const address = current(addressing);
      // A pre-upgrade Address session: no marker and no result slot.
      await rewritePipeline(storage, started.id, (pipeline) => {
        const session = current(pipeline);
        delete session.addressFindingsReportKind;
        delete session.structuredRequestId;
        delete session.resultTransport;
        delete session.resultSubmission;
        delete session.structuredResultStatus;
      });
      provider.transcriptOverrides.set(address.sdkSessionId, [
        {
          id: "address-final",
          role: "assistant",
          parts: [{ type: "text", content: "LEGACY ADDRESS REPORT: fixed the branch." }],
        },
      ]);

      const failed = await advanceUntil(service, read, started.id, "failed", 5);
      expect(failed.error).toContain("started before typed fix results");
      expect(verifyPrompt(provider.sent)).toBeUndefined();
    });
  });

  test("a clean review goes to Verify with no Address report", async () => {
    await withPipeline(async ({ service, provider, read }) => {
      provider.consolidationFindings = "clean";
      const structured = provider.structured.bind(provider);
      provider.structured = async <T>(
        sessionId: string,
        requestId: string,
      ): Promise<StructuredOutputResult<T> | null> => {
        const result = await structured<T>(sessionId, requestId);
        if (!result?.ok || !sessionId.includes("review")) return result;
        // Only an object report reaches here; the copy keeps its shape.
        return { ...result, value: { ...(result.value as object), issues: [] } as T };
      };
      const started = await service.start(startInput());
      const verifying = await advanceUntil(service, read, started.id, "verifying");
      expect(verifying.phase).toBe("verifying");
      expect(verifying.sessions.some((session) => session.phase === "address-findings")).toBe(
        false,
      );
      expect(verifyPrompt(provider.sent)).toContain("**Address Findings report**: none.");
    });
  });

  test("resume asks for the fix result only from a typed Address session", () => {
    const typed = resumePromptFor("addressing-findings", { addressFindingsResult: true })!;
    const legacy = resumePromptFor("addressing-findings")!;
    expect(typed).toContain("finish with the required fix result");
    expect(legacy).not.toContain("fix result");
    expect(legacy).toContain("Resume addressing the review findings");
  });

  test("dispatch recovery re-prepares an Address slot with the address-findings-result schema", async () => {
    await withPipeline(
      async ({ service, read, workflowResults }) => {
        const prepare = spyOn(workflowResults!, "prepare");
        try {
          const started = await service.start(startInput());
          await advanceUntil(service, read, started.id, "addressing-findings");
          const call = prepare.mock.calls.find(
            ([input]) => input.kind === "address-findings-result",
          );
          expect(call?.[0].schema).toEqual(REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA);
        } finally {
          prepare.mockRestore();
        }
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });
});

describe("pre-existing failure repair setting", () => {
  /** Runs a build whose review is clean but whose recorded validation failed. */
  async function cleanReviewWithFailedValidation(
    setting: boolean | undefined,
    panel = false,
  ): Promise<BuildPipeline> {
    let reached: BuildPipeline | undefined;
    await withPipeline(async ({ service, provider, read, storage }) => {
      if (setting !== undefined) {
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: setting });
      }
      provider.consolidationFindings = "clean";
      const structured = provider.structured.bind(provider);
      provider.structured = async <T>(
        sessionId: string,
        requestId: string,
      ): Promise<StructuredOutputResult<T> | null> => {
        const result = await structured<T>(sessionId, requestId);
        if (!result?.ok || !sessionId.includes("review")) return result;
        return { ...result, value: { ...(result.value as object), issues: [] } as T };
      };
      const started = await service.start(
        startInput(
          panel
            ? [
                { agent: "claude", model: "opus" },
                { agent: "claude", model: "sonnet" },
              ]
            : undefined,
        ),
      );
      await advanceUntil(service, read, started.id, "reviewing");
      await rewritePipeline(storage, started.id, (pipeline) => {
        const reference = pipeline.reviewPackage as ReviewPackageReference;
        reference.failureSummary = {
          mergeBase: "0".repeat(40),
          ids: ["0123456789abcdef"],
          relatedIds: [],
          baseIds: ["0123456789abcdef"],
          related: 0,
          unrelated: 1,
          undetermined: 0,
          unattributedCommands: 0,
        };
        if (pipeline.validationRun?.id === reference.id) {
          pipeline.validationRun.results = pipeline.validationRun.results.map((result) => ({
            ...result,
            status: "failed",
          }));
        }
      });
      reached = await read(started.id);
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (reached.phase === "addressing-findings" || reached.phase === "verifying") break;
        await service.advanceNow(started.id);
        reached = await read(started.id);
      }
    });
    return reached!;
  }

  test("a clean review with failed validation goes to Address Findings to repair it", async () => {
    for (const setting of [undefined, true]) {
      const pipeline = await cleanReviewWithFailedValidation(setting);
      expect(pipeline.phase).toBe("addressing-findings");
      expect(current(pipeline).addressFindingsPreExistingFailures).toBe("repair");
    }
  });

  test("a clean reviewer panel routes to Address Findings and retires the panel", async () => {
    const pipeline = await cleanReviewWithFailedValidation(undefined, true);
    expect(pipeline.phase).toBe("addressing-findings");
    expect(current(pipeline).addressFindingsPreExistingFailures).toBe("repair");
    expect(pipeline.structuredReview).toMatchObject({
      reviewSummary: "Merged review.",
      issues: [],
      testCoverageGaps: [],
    });
    expect(pipeline.reviewFanout).toBeUndefined();
  });

  test("with the setting off, a clean review with failed validation goes straight to Verify", async () => {
    const pipeline = await cleanReviewWithFailedValidation(false);
    expect(pipeline.phase).toBe("verifying");
    expect(pipeline.sessions.some((session) => session.phase === "address-findings")).toBe(false);
  });

  test("a config that never changed the setting repairs", async () => {
    await withPipeline(
      async ({ service, read }) => {
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        expect(current(addressing).addressFindingsPreExistingFailures).toBe("repair");
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });

  test("Address records the setting in force when it opens, and Verify of that round reads it", async () => {
    await withPipeline(
      async ({ service, provider, read, storage, workflowResults }) => {
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: true });
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        const address = current(addressing);
        expect(address.addressFindingsPreExistingFailures).toBe("repair");
        const dispatch = provider.sent.find((entry) => entry.sessionId === address.sdkSessionId)!;
        expect(dispatch.prompt).toContain("**Pre-existing failures**");
        expect(dispatch.prompt).toContain("Commit each pre-existing repair on its own");

        // Switching the setting off mid-round does not change the running round.
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: false });
        await workflowResults!.submit(
          scope,
          address.structuredRequestId!,
          TEST_ADDRESS_FINDINGS_RESULT,
        );
        await advanceUntil(service, read, started.id, "verifying");
        expect(verifyPrompt(provider.sent)).toContain(VERIFICATION_PRE_EXISTING_REPAIR_RULE);
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });

  test("with the setting off, Address records excuse and Address and Verify get today's prompts", async () => {
    await withPipeline(
      async ({ service, provider, read, storage, workflowResults }) => {
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: false });
        const started = await service.start(startInput());
        const addressing = await advanceUntil(service, read, started.id, "addressing-findings");
        const address = current(addressing);
        expect(address.addressFindingsPreExistingFailures).toBe("excuse");
        const dispatch = provider.sent.find((entry) => entry.sessionId === address.sdkSessionId)!;
        expect(dispatch.prompt).not.toContain("**Pre-existing failures**");
        await workflowResults!.submit(
          scope,
          address.structuredRequestId!,
          TEST_ADDRESS_FINDINGS_RESULT,
        );
        await advanceUntil(service, read, started.id, "verifying");
        expect(verifyPrompt(provider.sent)).not.toContain(VERIFICATION_PRE_EXISTING_REPAIR_RULE);
      },
      { toolMode: true, toolKinds: ["address-findings-result"] },
    );
  });
});
