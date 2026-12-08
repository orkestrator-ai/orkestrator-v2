import { expect, mock, test } from "bun:test";

import { omitBuildPipelineListDetail } from "@orkestrator/protocol/build-pipeline-detail";
import { buildPipelineDetailFingerprint } from "../src/core/build-pipeline/detail-fingerprint";
import { toEnvironmentListRow, workflowListRow } from "../src/core/commands/terminal";
import { createCommandFixtures } from "./command-fixtures";

const { createCommandRegistry, createContext, createEnvironment } = await createCommandFixtures();

function pipelineRecord(projectId: string, environmentId: string) {
  return {
    version: 2,
    id: "pipeline-1",
    projectId,
    environmentId,
    revision: 4,
    updatedAt: new Date(0).toISOString(),
    snapshot: {
      id: "pipeline-1",
      phase: "reviewing",
      taskSnapshot: { title: "Task", description: "x".repeat(200) },
      structuredReview: { summary: "ok", issues: [{ id: "i1" }] },
      keyInformation: { summary: "brief" },
      sessions: [
        {
          sessionKey: "build",
          messageRevision: 2,
          interactionPolicy: { mode: "unattended" },
          addressFindingsResult: { summary: "fixed" },
        },
      ],
    },
  };
}

test("list_build_pipelines with omitDetail answers rows without detail and names the fingerprint", async () => {
  const environment = createEnvironment();
  const { context } = createContext(environment);
  const record = pipelineRecord(environment.projectId, environment.id);
  const fingerprint = buildPipelineDetailFingerprint(record.snapshot);
  expect(fingerprint).not.toBeNull();
  const listBuildPipelines = mock(async () => [structuredClone(record)]);
  const listBuildPipelineSummaries = mock(async () => [
    {
      record: {
        ...structuredClone(record),
        snapshot: omitBuildPipelineListDetail(record.snapshot),
      },
      detailFingerprint: fingerprint,
    },
  ]);
  context.storage.listBuildPipelines = listBuildPipelines as never;
  context.storage.listBuildPipelineSummaries = listBuildPipelineSummaries as never;
  const commands = createCommandRegistry();

  const summaries = (await commands.get("list_build_pipelines")?.(
    { projectId: environment.projectId, omitDetail: true },
    context,
  )) as Array<Record<string, unknown> & { snapshot: Record<string, unknown> }>;
  expect(listBuildPipelineSummaries).toHaveBeenCalledTimes(1);
  expect(listBuildPipelines).not.toHaveBeenCalled();
  expect(summaries).toHaveLength(1);
  expect(summaries[0]).toMatchObject({ id: "pipeline-1", detailOmitted: true });
  expect(summaries[0]!.detailFingerprint).toBe(fingerprint!);
  expect(summaries[0]!.snapshot.taskSnapshot).toEqual(record.snapshot.taskSnapshot);
  expect("structuredReview" in summaries[0]!.snapshot).toBe(false);
  expect("keyInformation" in summaries[0]!.snapshot).toBe(false);
  const session = (summaries[0]!.snapshot.sessions as Array<Record<string, unknown>>)[0]!;
  expect(session.interactionPolicy).toEqual({ mode: "unattended" });
  expect("addressFindingsResult" in session).toBe(false);

  // Without the argument the answer is the whole record, as before.
  const whole = (await commands.get("list_build_pipelines")?.(
    { projectId: environment.projectId },
    context,
  )) as Array<Record<string, unknown>>;
  expect(listBuildPipelines).toHaveBeenCalledTimes(1);
  expect(whole).toEqual([record]);
});

test("list_build_pipelines keeps the detail of a row whose detail cannot be split", async () => {
  const environment = createEnvironment();
  const { context } = createContext(environment);
  const record = pipelineRecord(environment.projectId, environment.id);
  context.storage.listBuildPipelineSummaries = mock(async () => [
    { record: structuredClone(record), detailFingerprint: null },
  ]) as never;
  const rows = (await createCommandRegistry().get("list_build_pipelines")?.(
    { projectId: environment.projectId, omitDetail: true },
    context,
  )) as Array<Record<string, unknown>>;
  expect(rows).toEqual([record]);
  expect("detailOmitted" in rows[0]!).toBe(false);
});

test("an environment row leaves out a settled initial prompt only when asked", () => {
  const settled = createEnvironment({
    initialPrompt: "Build the feature",
    setupScriptsComplete: true,
  });
  expect(toEnvironmentListRow(settled, false).initialPrompt).toBe("Build the feature");
  const row = toEnvironmentListRow(settled, true);
  expect("initialPrompt" in row).toBe(false);
  expect(row.hasInitialPrompt).toBe(true);

  // A launch may still read it: pending, starting, or setup not complete.
  for (const pending of [
    createEnvironment({
      initialPrompt: "Build the feature",
      setupScriptsComplete: true,
      pendingAgentLaunch: true,
    }),
    createEnvironment({ initialPrompt: "Build the feature" }),
  ]) {
    const kept = toEnvironmentListRow(pending, true);
    expect(kept.initialPrompt).toBe("Build the feature");
    expect(kept.hasInitialPrompt).toBeUndefined();
  }

  const none = toEnvironmentListRow(createEnvironment({ setupScriptsComplete: true }), true);
  expect(none.hasInitialPrompt).toBeUndefined();
});

test("get_environment_snapshot honours omitSettledInitialPrompt", async () => {
  const environment = createEnvironment({
    initialPrompt: "Build the feature",
    setupScriptsComplete: true,
  });
  const { context } = createContext(environment);
  context.storage.getEnvironment = mock(async () => environment) as never;
  const commands = createCommandRegistry();
  const light = (await commands.get("get_environment_snapshot")?.(
    { environmentId: environment.id, omitSettledInitialPrompt: true },
    context,
  )) as Record<string, unknown>;
  expect(light.initialPrompt).toBeUndefined();
  expect(light.hasInitialPrompt).toBe(true);
  const full = (await commands.get("get_environment_snapshot")?.(
    { environmentId: environment.id },
    context,
  )) as Record<string, unknown>;
  expect(full.initialPrompt).toBe("Build the feature");
  expect(full.hasInitialPrompt).toBeUndefined();
});

test("a Multi Review list row leaves out its detail only when asked", () => {
  const workflow = {
    version: 1,
    id: "workflow-1",
    environmentId: "env-local",
    projectId: "project-1",
    revision: 3,
    updatedAt: new Date(0).toISOString(),
    snapshot: {
      id: "workflow-1",
      reviewPackagePaths: ["a.ts"],
      reviewers: [{ id: "r1", status: "running", continuationPrompt: "Continue" }],
    },
  };
  const whole = workflowListRow(workflow as never, false) as unknown as Record<string, unknown>;
  expect(whole.detailOmitted).toBeUndefined();
  expect((whole.snapshot as Record<string, unknown>).reviewPackagePaths).toEqual(["a.ts"]);

  const row = workflowListRow(workflow as never, true) as unknown as Record<string, unknown> & {
    snapshot: Record<string, unknown> & { reviewers: Array<Record<string, unknown>> };
  };
  expect(row.detailOmitted).toBe(true);
  expect("reviewPackagePaths" in row.snapshot).toBe(false);
  expect("continuationPrompt" in row.snapshot.reviewers[0]!).toBe(false);
  expect(workflow.snapshot.reviewPackagePaths).toEqual(["a.ts"]);
});
