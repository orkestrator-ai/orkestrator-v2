import { beforeEach, describe, expect, test } from "bun:test";
import { appCommandStore } from "@/test/app-command-store";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { buildPipelineStore } from "./buildPipelineStore";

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
