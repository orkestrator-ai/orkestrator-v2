import { beforeEach, describe, expect, mock, test } from "bun:test";
import { UNATTENDED_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import { omitBuildPipelineDetail } from "@orkestrator/protocol/build-pipeline-detail";
import { invoke } from "@/lib/native/backend";
import { extractBuildPipelineLive } from "@orkestrator/protocol/build-pipeline-live";
import {
  heldBuildPipelineControlFingerprintForTests,
  heldBuildPipelineDetailFingerprintForTests,
  hydrateBuildPipeline,
  isBuildPipelineKnownUnavailable,
  resetBuildPipelineUnavailableMarkersForTests,
} from "./build-pipeline-persistence";
import {
  BUILD_PIPELINE_VERSION,
  type BuildPipeline,
  buildPipelineFinishedAt,
  buildPipelineStore,
} from "@/stores/buildPipelineStore";
import type { PersistedBuildPipeline } from "@/types";
import { appCommandStore } from "@/test/app-command-store";

/**
 * The renderer half of the detail fingerprint (`@orkestrator/protocol/build-pipeline-detail`):
 * point reads name the detail they hold, merge it back into an answer that
 * left it out, and fall back to the whole record whenever they cannot.
 */

const invokeMock = invoke as ReturnType<typeof mock>;

function pipeline(id: string, overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    id,
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [
      {
        phase: "build",
        iteration: 0,
        sessionKey: "build",
        sdkSessionId: "sdk-build",
        status: "running",
        startedAt: "2026-11-14T00:00:00.000Z",
        label: "Build",
        messageRevision: 1,
        origin: "build-pipeline",
        interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
      },
      {
        phase: "verify",
        iteration: 0,
        sessionKey: "verify",
        sdkSessionId: "sdk-verify",
        status: "idle",
        startedAt: "2026-11-14T00:00:00.000Z",
        label: "Verify",
        verificationResult: "fail",
        verificationFeedback: "needs another pass",
      },
    ],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-11-14T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
      description: "d".repeat(500),
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 0,
    controller: "backend",
    ...overrides,
  };
}

/** A pipeline as a wire snapshot (`toSnapshot` replaces its backend revision). */
function wire(value: BuildPipeline): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function record(
  snapshot: Record<string, unknown>,
  id: string,
  revision: number,
): PersistedBuildPipeline<BuildPipeline> {
  return {
    version: BUILD_PIPELINE_VERSION,
    id,
    projectId: "project-1",
    environmentId: "env-1",
    snapshot: snapshot as unknown as BuildPipeline,
    revision,
    updatedAt: "2026-11-14T00:00:00.000Z",
  };
}

function answer(
  snapshot: Record<string, unknown>,
  id: string,
  revision: number,
  detail: { fingerprint?: string; omitted?: boolean } = {},
) {
  return {
    unchanged: false,
    record: record(detail.omitted ? omitBuildPipelineDetail(snapshot) : snapshot, id, revision),
    messagePatches: [],
    ...(detail.fingerprint ? { detailFingerprint: detail.fingerprint } : {}),
    ...(detail.omitted ? { detailOmitted: true } : {}),
  };
}

function stored(id: string) {
  return appCommandStore(buildPipelineStore).getState().pipelines.get(id);
}

function lastArgs(): Record<string, unknown> {
  return invokeMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
}

describe("build pipeline point reads and the held detail", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    resetBuildPipelineUnavailableMarkersForTests();
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
  });

  test("an unchanged heavy part is merged back into an identical, complete pipeline", async () => {
    const id = "detail-unchanged";
    invokeMock.mockResolvedValueOnce(answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    expect(lastArgs()).toEqual({
      pipelineId: id,
      knownDetailFingerprint: "",
      knownControlFingerprint: "",
    });
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-a");

    // A transcript-only change: the cursor moved, the detail did not.
    const next = pipeline(id, {
      sessions: [{ ...pipeline(id).sessions[0]!, messageRevision: 2 }, pipeline(id).sessions[1]!],
    });
    invokeMock.mockResolvedValueOnce(
      answer(wire(next), id, 2, { fingerprint: "d1-a", omitted: true }),
    );
    const restored = await hydrateBuildPipeline(id);
    expect(lastArgs()).toEqual({
      pipelineId: id,
      knownRevision: 1,
      knownDetailFingerprint: "d1-a",
      knownControlFingerprint: "",
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    const expected = { ...next, backendRevision: 2 };
    expect(restored).toEqual(expected);
    expect(stored(id)).toEqual(expected);
    expect(stored(id)?.taskSnapshot.description).toHaveLength(500);
  });

  test("a changed heavy part replaces the held detail", async () => {
    const id = "detail-changed";
    invokeMock.mockResolvedValueOnce(answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    const changed = pipeline(id, {
      taskSnapshot: { ...pipeline(id).taskSnapshot, title: "Renamed" },
    });
    invokeMock.mockResolvedValueOnce(answer(wire(changed), id, 2, { fingerprint: "d1-b" }));
    await hydrateBuildPipeline(id);
    expect(stored(id)?.taskSnapshot.title).toBe("Renamed");
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-b");

    // The next omitted answer merges the new detail, not the first one.
    invokeMock.mockResolvedValueOnce(
      answer(wire(changed), id, 3, { fingerprint: "d1-b", omitted: true }),
    );
    await hydrateBuildPipeline(id);
    expect(lastArgs().knownDetailFingerprint).toBe("d1-b");
    expect(stored(id)).toEqual({ ...changed, backendRevision: 3 });
  });

  test("an omitted answer for a fingerprint not held asks again for the whole record", async () => {
    const id = "detail-stale";
    invokeMock.mockResolvedValueOnce(answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    const changed = pipeline(id, {
      taskSnapshot: { ...pipeline(id).taskSnapshot, title: "Other" },
    });
    invokeMock
      .mockResolvedValueOnce(answer(wire(changed), id, 2, { fingerprint: "d1-z", omitted: true }))
      .mockResolvedValueOnce(answer(wire(changed), id, 2, { fingerprint: "d1-z" }));
    await hydrateBuildPipeline(id);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(lastArgs().knownDetailFingerprint).toBe("");
    expect(stored(id)).toEqual({ ...changed, backendRevision: 2 });
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-z");
  });

  test("a whole-record read that still leaves the detail out is refused", async () => {
    const id = "detail-refetch-fails";
    const first = pipeline(id);
    invokeMock.mockResolvedValueOnce(answer(wire(first), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    const next = pipeline(id, { taskTitle: "Not stored" });
    // The fingerprint is not the one held, and the follow-up naming none is
    // still answered without the detail: nothing can complete the record.
    invokeMock
      .mockResolvedValueOnce(answer(wire(next), id, 2, { fingerprint: "d1-z", omitted: true }))
      .mockResolvedValueOnce(answer(wire(next), id, 2, { fingerprint: "d1-z", omitted: true }));
    await expect(hydrateBuildPipeline(id)).rejects.toThrow("Invalid get_build_pipeline response");
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(lastArgs().knownDetailFingerprint).toBe("");
    // The store keeps the last complete pipeline rather than a partial one.
    expect(stored(id)).toEqual({ ...first, backendRevision: 1 });
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-a");
  });

  test("a patch that does not fit re-reads the whole record and keeps it complete", async () => {
    const id = "detail-invalid-patch";
    const transcripts = { transcripts: true, prioritySessionKey: "build" } as const;
    const m1 = { id: "m1", role: "assistant", content: "one" };
    const m2 = { id: "m2", role: "assistant", content: "two" };
    const atRevision = (revision: number, overrides: Partial<BuildPipeline> = {}) =>
      pipeline(id, {
        ...overrides,
        sessions: [
          { ...pipeline(id).sessions[0]!, messageRevision: revision },
          pipeline(id).sessions[1]!,
        ],
      });
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(atRevision(1)), id, 1, { fingerprint: "d1-a" }),
      messagePatches: [{ sessionKey: "build", startIndex: 0, revision: 1, messages: [m1] }],
    });
    await hydrateBuildPipeline(id, undefined, transcripts);
    expect(stored(id)?.sessions[0]?.messages).toEqual([m1]);
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-a");

    // The detail is left out, and the patch names a base this renderer does not hold.
    invokeMock
      .mockResolvedValueOnce({
        ...answer(wire(atRevision(2)), id, 2, { fingerprint: "d1-a", omitted: true }),
        messagePatches: [
          {
            sessionKey: "build",
            baseRevision: 99,
            baseCount: 1,
            startIndex: 1,
            revision: 2,
            messages: [m2],
          },
        ],
      })
      .mockResolvedValueOnce({
        ...answer(wire(atRevision(2, { taskTitle: "Changed" })), id, 2, { fingerprint: "d1-b" }),
        messagePatches: [{ sessionKey: "build", startIndex: 0, revision: 2, messages: [m1, m2] }],
      });
    await hydrateBuildPipeline(id, undefined, transcripts);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    // The re-read names no bodies and no detail.
    expect(lastArgs()).toEqual({
      pipelineId: id,
      knownSessions: {},
      prioritySessionKey: "build",
      knownDetailFingerprint: "",
    });
    expect(stored(id)).toMatchObject({
      ...atRevision(2, { taskTitle: "Changed" }),
      backendRevision: 2,
    });
    expect(stored(id)?.sessions[0]?.messages).toEqual([m1, m2]);
    expect(stored(id)?.taskSnapshot.description).toHaveLength(500);
    expect(stored(id)?.sessions[1]?.verificationFeedback).toBe("needs another pass");
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBe("d1-b");

    // A re-read that itself leaves the detail out cannot be completed: refused.
    invokeMock
      .mockResolvedValueOnce({
        ...answer(wire(atRevision(3)), id, 3, { fingerprint: "d1-b", omitted: true }),
        messagePatches: [
          {
            sessionKey: "build",
            baseRevision: 99,
            baseCount: 2,
            startIndex: 2,
            revision: 3,
            messages: [],
          },
        ],
      })
      .mockResolvedValueOnce(
        answer(wire(atRevision(3)), id, 3, { fingerprint: "d1-b", omitted: true }),
      );
    await expect(hydrateBuildPipeline(id, undefined, transcripts)).rejects.toThrow(
      "Invalid get_build_pipeline response",
    );
    expect(invokeMock).toHaveBeenCalledTimes(5);
    expect(stored(id)?.backendRevision).toBe(2);
    expect(stored(id)?.sessions[0]?.messages).toEqual([m1, m2]);
  });

  test("an older backend that ignores the fingerprint still fills the store", async () => {
    const id = "detail-older-backend";
    const full = pipeline(id);
    invokeMock.mockResolvedValueOnce(record(wire(full), id, 1));
    await hydrateBuildPipeline(id);
    expect(lastArgs()).toEqual({
      pipelineId: id,
      knownDetailFingerprint: "",
      knownControlFingerprint: "",
    });
    expect(stored(id)).toEqual({ ...full, backendRevision: 1 });
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBeUndefined();

    invokeMock.mockResolvedValueOnce(record(wire(full), id, 2));
    await hydrateBuildPipeline(id);
    expect(lastArgs().knownDetailFingerprint).toBe("");
    expect(stored(id)).toEqual({ ...full, backendRevision: 2 });

    // Transcript reads too.
    invokeMock.mockResolvedValueOnce({
      unchanged: false,
      record: record(wire(full), id, 3),
      messagePatches: [],
    });
    await hydrateBuildPipeline(id, undefined, { transcripts: true, prioritySessionKey: "build" });
    expect(lastArgs()).toMatchObject({ knownSessions: {}, knownDetailFingerprint: "" });
    expect(stored(id)).toEqual({ ...full, backendRevision: 3 });
  });

  test("a transcript read merges the held detail and applies its patches", async () => {
    const id = "detail-transcripts";
    invokeMock.mockResolvedValueOnce(answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    const next = pipeline(id, {
      sessions: [{ ...pipeline(id).sessions[0]!, messageRevision: 2 }, pipeline(id).sessions[1]!],
    });
    const body = [{ id: "m1", role: "assistant", content: "hi" }];
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(next), id, 2, { fingerprint: "d1-a", omitted: true }),
      messagePatches: [{ sessionKey: "build", startIndex: 0, revision: 2, messages: body }],
    });
    await hydrateBuildPipeline(id, undefined, { transcripts: true, prioritySessionKey: "build" });
    expect(lastArgs().knownDetailFingerprint).toBe("d1-a");
    expect(stored(id)).toMatchObject({ ...next, backendRevision: 2 });
    expect(stored(id)?.sessions[0]?.messages).toEqual(body);
    expect(stored(id)?.sessions[0]?.interactionPolicy).toEqual(UNATTENDED_AGENT_INTERACTION_POLICY);
    expect(stored(id)?.sessions[1]?.verificationFeedback).toBe("needs another pass");
  });

  test("a deleted pipeline is marked unavailable and its held detail dropped", async () => {
    const id = "detail-deleted";
    invokeMock.mockResolvedValueOnce(answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }));
    await hydrateBuildPipeline(id);
    invokeMock.mockResolvedValueOnce(null);
    expect(await hydrateBuildPipeline(id)).toBeNull();
    expect(lastArgs().knownDetailFingerprint).toBe("d1-a");
    expect(isBuildPipelineKnownUnavailable(id)).toBe(true);
    expect(heldBuildPipelineDetailFingerprintForTests(id)).toBeUndefined();
  });
});

describe("build pipeline control reads and live answers (network-bytes 2001)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    resetBuildPipelineUnavailableMarkersForTests();
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
  });

  /** A checkpoint: the build session's cursor, usage and activity moved. */
  function checkpoint(id: string): BuildPipeline {
    const base = pipeline(id);
    return {
      ...base,
      sessions: [{ ...base.sessions[0]!, messageRevision: 2, tokenCount: 900 }, base.sessions[1]!],
    };
  }

  async function holdControl(id: string) {
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(pipeline(id)), id, 1, { fingerprint: "d1-a" }),
      controlFingerprint: "cf1:a",
    });
    await hydrateBuildPipeline(id);
    expect(heldBuildPipelineControlFingerprintForTests(id)).toBe("cf1:a");
  }

  function liveAnswer(next: BuildPipeline, revision: number, fingerprint = "cf1:a") {
    return {
      unchanged: false,
      controlOmitted: true,
      revision,
      live: extractBuildPipelineLive({ ...wire(next), backendRevision: revision }),
      controlFingerprint: fingerprint,
      detailFingerprint: "d1-a",
      messagePatches: [],
    };
  }

  test("a checkpoint-only save is laid over the held pipeline", async () => {
    const id = "live-checkpoint";
    await holdControl(id);
    const next = checkpoint(id);
    invokeMock.mockResolvedValueOnce(liveAnswer(next, 2));

    const restored = await hydrateBuildPipeline(id);

    expect(lastArgs()).toEqual({
      pipelineId: id,
      knownRevision: 1,
      knownDetailFingerprint: "d1-a",
      knownControlFingerprint: "cf1:a",
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(restored).toMatchObject({ ...next, backendRevision: 2 });
    // The detail the live answer never carried is still held.
    expect(stored(id)?.taskSnapshot.description).toHaveLength(500);
    expect(heldBuildPipelineControlFingerprintForTests(id)).toBe("cf1:a");
  });

  test("a phase change still arrives whole and replaces the control fingerprint", async () => {
    const id = "live-phase";
    await holdControl(id);
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(pipeline(id, { phase: "reviewing" })), id, 2, {
        fingerprint: "d1-a",
        omitted: true,
      }),
      controlFingerprint: "cf1:b",
    });

    const restored = await hydrateBuildPipeline(id);

    expect(restored?.phase).toBe("reviewing");
    expect(heldBuildPipelineControlFingerprintForTests(id)).toBe("cf1:b");
  });

  test("a live answer that does not fit the held pipeline reads the control record", async () => {
    const id = "live-misfit";
    await holdControl(id);
    const misfit = liveAnswer(checkpoint(id), 2);
    misfit.live = { ...misfit.live!, sessions: [["other", {}]] };
    invokeMock.mockResolvedValueOnce(misfit);
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(checkpoint(id)), id, 2, { fingerprint: "d1-a", omitted: true }),
      controlFingerprint: "cf1:c",
    });

    const restored = await hydrateBuildPipeline(id);

    expect(lastArgs()).toMatchObject({ knownControlFingerprint: "" });
    expect(restored).toMatchObject({ ...checkpoint(id), backendRevision: 2 });
    expect(heldBuildPipelineControlFingerprintForTests(id)).toBe("cf1:c");
  });

  test("a record installed some other way is not named, so a missed change arrives whole", async () => {
    const id = "live-missed";
    await holdControl(id);
    // A resync after a missed event installs a newer revision directly.
    const store = appCommandStore(buildPipelineStore);
    store.getState().replacePipeline({ ...stored(id)!, backendRevision: 5 });
    invokeMock.mockResolvedValueOnce({ unchanged: true, revision: 5 });

    await hydrateBuildPipeline(id);

    expect(lastArgs()).toMatchObject({ knownRevision: 5, knownControlFingerprint: "" });
  });

  test("a completed build keeps its record's finish time across a live answer", async () => {
    const id = "live-finished";
    const complete = pipeline(id, { phase: "complete" });
    const finishedAt = "2026-11-14T01:00:00.000Z";
    // Held from a control action's answer, so without its finish time.
    appCommandStore(buildPipelineStore)
      .getState()
      .replacePipeline({ ...complete, backendRevision: 1 });
    // A reader that does not need the time still names the revision it holds.
    invokeMock.mockResolvedValueOnce({ unchanged: true, revision: 1 });
    await hydrateBuildPipeline(id);
    expect(lastArgs()).toMatchObject({ knownRevision: 1 });
    expect(buildPipelineFinishedAt(stored(id))).toBeUndefined();

    const whole = answer(wire(complete), id, 1, { fingerprint: "d1-a" });
    invokeMock.mockResolvedValueOnce({
      ...whole,
      record: { ...whole.record, activityEndedAt: finishedAt },
      controlFingerprint: "cf1:a",
    });
    await hydrateBuildPipeline(id, undefined, { finishTime: true });
    expect(lastArgs()).not.toHaveProperty("knownRevision");
    expect(buildPipelineFinishedAt(stored(id))).toBe(finishedAt);

    invokeMock.mockResolvedValueOnce(liveAnswer(complete, 2));
    await hydrateBuildPipeline(id);
    expect(lastArgs()).toMatchObject({ knownRevision: 1 });
    expect(stored(id)?.backendRevision).toBe(2);
    expect(buildPipelineFinishedAt(stored(id))).toBe(finishedAt);
  });

  test("a transcript read never names the control fingerprint", async () => {
    const id = "live-transcripts";
    await holdControl(id);
    invokeMock.mockResolvedValueOnce({
      ...answer(wire(checkpoint(id)), id, 2, { fingerprint: "d1-a", omitted: true }),
    });
    await hydrateBuildPipeline(id, undefined, { transcripts: true, prioritySessionKey: "build" });
    expect(lastArgs()).not.toHaveProperty("knownControlFingerprint");
  });
});
