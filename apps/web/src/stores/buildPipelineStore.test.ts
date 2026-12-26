import { beforeEach, describe, expect, test } from "bun:test";
import { appCommandStore } from "@/test/app-command-store";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import {
  buildPipelineFinishedAt,
  buildPipelineStore,
  withBuildPipelineFinishedAt,
  type BuildPipeline,
} from "./buildPipelineStore";

describe("buildPipelineStore derived environment-id Sets", () => {
  beforeEach(() => {
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
      activeBuildEnvironmentIds: new Set(),
      viewedSessionIds: new Map(),
    });
  });

  test("a write that keeps membership keeps both Sets' identity", () => {
    const store = appCommandStore(buildPipelineStore);
    store.getState().replacePipeline(buildPipelineFixture({ backendRevision: 1 }));
    const { buildEnvironmentIds, activeBuildEnvironmentIds, pipelines } = store.getState();
    expect([...buildEnvironmentIds]).toEqual(["env-1"]);
    expect([...activeBuildEnvironmentIds]).toEqual(["env-1"]);

    // A progress write on the same running pipeline.
    store.getState().replacePipeline(buildPipelineFixture({ backendRevision: 2, iteration: 1 }));
    const next = store.getState();
    expect(next.pipelines).not.toBe(pipelines);
    expect(next.buildEnvironmentIds).toBe(buildEnvironmentIds);
    expect(next.activeBuildEnvironmentIds).toBe(activeBuildEnvironmentIds);
  });

  test("a membership change replaces only the Set that changed", () => {
    const store = appCommandStore(buildPipelineStore);
    store.getState().replacePipeline(buildPipelineFixture({ backendRevision: 1 }));
    const { buildEnvironmentIds, activeBuildEnvironmentIds } = store.getState();

    // The pipeline finishes: still a build environment, no longer active.
    store
      .getState()
      .replacePipeline(buildPipelineFixture({ backendRevision: 2, phase: "complete" }));
    const next = store.getState();
    expect(next.buildEnvironmentIds).toBe(buildEnvironmentIds);
    expect(next.activeBuildEnvironmentIds).not.toBe(activeBuildEnvironmentIds);
    expect(next.activeBuildEnvironmentIds.size).toBe(0);

    store.getState().removePipeline("pipeline-1");
    expect(store.getState().buildEnvironmentIds).not.toBe(buildEnvironmentIds);
    expect(store.getState().buildEnvironmentIds.size).toBe(0);
  });
});

describe("a completed build's finish time", () => {
  const FINISHED_AT = "2026-12-26T10:00:00.000Z";
  const complete = { phase: "complete", completionRevision: 3 } as const;

  test.each<[string, Partial<BuildPipeline>, string | undefined]>([
    ["kept by a later write of the same completion", { ...complete }, FINISHED_AT],
    ["dropped by a new completion", { ...complete, completionRevision: 4 }, undefined],
    ["dropped when the build runs again", { phase: "building" }, undefined],
  ])("is %s", (_name, next, expected) => {
    const store = appCommandStore(buildPipelineStore);
    store.setState({ pipelines: new Map() });
    store
      .getState()
      .replacePipeline(
        withBuildPipelineFinishedAt(
          buildPipelineFixture({ ...complete, backendRevision: 3 }),
          FINISHED_AT,
        ),
      );
    // A control action answers with the snapshot alone.
    store.getState().replacePipeline(buildPipelineFixture({ ...next, backendRevision: 5 }));
    expect(buildPipelineFinishedAt(store.getState().pipelines.get("pipeline-1"))).toBe(expected);
  });
});
