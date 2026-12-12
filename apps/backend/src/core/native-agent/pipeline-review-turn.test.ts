import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { pipelineReviewTurn, pipelineSessionTabTarget } from "./pipeline-review-turn.js";
import {
  PACKAGED_REVIEWER as reviewer,
  PIPELINE_ID,
  PIPELINE_VERIFIER as verifier,
  packagedReviewPipelineRecord,
  pipelineSessionTabKey,
} from "./pipeline-review-turn-test-support.js";

function record(overrides: Partial<BuildPipeline> = {}) {
  return packagedReviewPipelineRecord("env-1", overrides);
}

function tabSession(sessionKey: string, providerSessionId: string, environmentId = "env-1") {
  return {
    environmentId,
    logicalSessionKey: pipelineSessionTabKey(environmentId, sessionKey),
    providerSessionId,
  };
}

describe("pipelineSessionTabTarget", () => {
  test("reads the pipeline id and the whole session key", () => {
    expect(
      pipelineSessionTabTarget(
        `env-env-1:build-pipeline-session:${PIPELINE_ID}:${reviewer.sessionKey}`,
        "env-1",
      ),
    ).toEqual({ pipelineId: PIPELINE_ID, sessionKey: reviewer.sessionKey });
  });

  test("ignores other tabs and other environments", () => {
    expect(pipelineSessionTabTarget("env-env-1:agent-tab", "env-1")).toBeNull();
    expect(
      pipelineSessionTabTarget(`env-env-2:build-pipeline-session:${PIPELINE_ID}:key`, "env-1"),
    ).toBeNull();
    expect(
      pipelineSessionTabTarget("env-env-1:build-pipeline-session:only-id", "env-1"),
    ).toBeNull();
  });
});

describe("pipelineReviewTurn", () => {
  test("a verified packaged reviewer's tab sends read-only plan turns", async () => {
    expect(
      await pipelineReviewTurn(tabSession(reviewer.sessionKey, reviewer.sdkSessionId), async () =>
        record(),
      ),
    ).toEqual({ providerSessionId: reviewer.sdkSessionId, mode: "plan", readOnly: true });
  });

  test("OpenCode reviewers keep their constrained reviewer shell", async () => {
    const policy = { projectResources: false } as never;
    const turn = await pipelineReviewTurn(
      { ...tabSession(reviewer.sessionKey, reviewer.sdkSessionId), policy },
      async () =>
        record({ sessions: [{ ...reviewer, agent: "opencode" }, verifier], agentType: "opencode" }),
    );
    expect(turn).toMatchObject({ readOnly: true, reviewShellPolicy: policy });
  });

  test("leaves every session the record does not confirm as a packaged reviewer", async () => {
    const reads: string[] = [];
    const read = async (id: string) => {
      reads.push(id);
      return record();
    };
    // A writable stage.
    expect(
      await pipelineReviewTurn(tabSession(verifier.sessionKey, verifier.sdkSessionId), read),
    ).toBeUndefined();
    // A tab id naming the reviewer over another provider session.
    expect(
      await pipelineReviewTurn(tabSession(reviewer.sessionKey, "other-provider-session"), read),
    ).toBeUndefined();
    // A different environment's pipeline.
    expect(
      await pipelineReviewTurn(
        tabSession(reviewer.sessionKey, reviewer.sdkSessionId, "env-2"),
        read,
      ),
    ).toBeUndefined();
    // A review without a sealed package runs writable in the pipeline too.
    expect(
      await pipelineReviewTurn(tabSession(reviewer.sessionKey, reviewer.sdkSessionId), async () =>
        record({ reviewPackage: undefined }),
      ),
    ).toBeUndefined();
    // A missing pipeline.
    expect(
      await pipelineReviewTurn(
        tabSession(reviewer.sessionKey, reviewer.sdkSessionId),
        async () => null,
      ),
    ).toBeUndefined();
    // An ordinary tab never reads the pipeline store.
    const before = reads.length;
    expect(
      await pipelineReviewTurn(
        { environmentId: "env-1", logicalSessionKey: "env-env-1:agent-1", providerSessionId: "p" },
        read,
      ),
    ).toBeUndefined();
    expect(reads.length).toBe(before);
  });
});
