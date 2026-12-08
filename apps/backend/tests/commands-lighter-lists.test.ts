import { expect, mock, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createOwnedTempDir } from "../../../tests/temp-sweep";
import { StorageService } from "../src/core/storage/service";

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

test("first visits and warm pipeline edits return the list envelopes used by the reload model", async () => {
  const environment = createEnvironment();
  const { context } = createContext(environment);
  const directory = createOwnedTempDir("orkestrator-lighter-list-shapes-");
  const storage = new StorageService(directory);
  try {
    const commands = createCommandRegistry();
    const actual = { ...context, storage };
    const original = pipelineRecord(environment.projectId, environment.id);
    const otherEnvironment = createEnvironment({ id: "env-other", projectId: "project-2" });
    await storage.addEnvironment(environment);
    await storage.addEnvironment(otherEnvironment);
    const save = (id: string, target: typeof environment, phase: string) =>
      storage.saveBuildPipeline(id, target.projectId, target.id, original.version, {
        ...original.snapshot,
        id,
        phase,
      });
    const first = await save(original.id, environment, "building");
    const other = await save("pipeline-2", otherEnvironment, "building");
    const cold = {
      knownManifestGeneration: "0".repeat(32),
      knownResourceRevision: "0".repeat(32),
    };
    await expect(commands.get("get_projects")?.(cold, actual)).resolves.toMatchObject({
      status: "changed",
      generation: storage.getResourceGeneration(),
      snapshot: [],
    });
    const list = (projectId: string, knownRevisions: Record<string, number>, known = cold) =>
      commands.get("list_build_pipelines")?.(
        { projectId, knownRevisions, omitDetail: true, ...known },
        actual,
      );
    const revision = await storage.getResourceSnapshotRevision("build-pipeline");
    await expect(list(first.projectId, {})).resolves.toMatchObject({
      status: "changed",
      generation: storage.getResourceGeneration(),
      revision,
      snapshot: { ids: [first.id], records: [{ id: first.id, detailOmitted: true }] },
    });

    const warm = {
      knownManifestGeneration: storage.getResourceGeneration(),
      knownResourceRevision: revision,
    };
    await expect(list(first.projectId, { [first.id]: first.revision }, warm)).resolves.toEqual({
      status: "unchanged",
      generation: warm.knownManifestGeneration,
      revision,
    });
    const edited = await save(first.id, environment, "reviewing");
    await expect(
      list(first.projectId, { [first.id]: first.revision }, warm),
    ).resolves.toMatchObject({
      status: "changed",
      snapshot: {
        ids: [first.id],
        records: [{ id: first.id, revision: edited.revision, detailOmitted: true }],
      },
    });
    await expect(
      list(other.projectId, { [other.id]: other.revision }, warm),
    ).resolves.toMatchObject({
      status: "changed",
      snapshot: { ids: [other.id], records: [] },
    });
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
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

test("get_environments with a known revision reconciles first, then answers conditionally", async () => {
  const environment = createEnvironment({ environmentType: "local", setupScriptsComplete: true });
  const { context } = createContext(environment);
  const generation = "c".repeat(32);
  const revision = "d".repeat(32);
  const order: string[] = [];
  const getEnvironmentsByProject = context.storage.getEnvironmentsByProject;
  context.storage.getEnvironmentsByProject = mock(async (projectId: string) => {
    order.push("read");
    return getEnvironmentsByProject(projectId);
  }) as never;
  let answer: "changed" | "unchanged" = "unchanged";
  context.storage.readConditionalResourceSnapshot = mock(
    async (_resource: string, _generation: string, _revision: string, load: () => unknown) => {
      order.push("revision");
      return answer === "unchanged"
        ? { status: "unchanged" as const, generation, revision }
        : { status: "changed" as const, generation, revision, snapshot: await load() };
    },
  ) as never;
  const commands = createCommandRegistry();
  const args = {
    projectId: environment.projectId,
    omitSettledInitialPrompt: true,
    knownManifestGeneration: generation,
    knownResourceRevision: revision,
  };

  await expect(commands.get("get_environments")?.(args, context)).resolves.toEqual({
    status: "unchanged",
    generation,
    revision,
  });
  // The reconciling read happens before the revision is taken.
  expect(order).toEqual(["read", "revision"]);
  expect(context.storage.readConditionalResourceSnapshot).toHaveBeenCalledWith(
    "environment",
    generation,
    revision,
    expect.any(Function),
  );

  answer = "changed";
  order.length = 0;
  const changed = (await commands.get("get_environments")?.(args, context)) as {
    status: string;
    snapshot: unknown[];
  };
  expect(changed.status).toBe("changed");
  expect(changed.snapshot).toEqual([toEnvironmentListRow(environment, true)]);
  // The rows a changed answer carries are read after the revision.
  expect(order).toEqual(["read", "revision", "read"]);

  // Without the known revision the answer is the row list, as before.
  const plain = await commands.get("get_environments")?.(
    { projectId: environment.projectId },
    context,
  );
  expect(plain).toEqual([toEnvironmentListRow(environment, false)]);
});

test("get_list_cache_key answers one random key for the life of the backend", async () => {
  const environment = createEnvironment();
  const { context } = createContext(environment);
  const commands = createCommandRegistry();
  const first = (await commands.get("get_list_cache_key")?.({}, context)) as { key: string };
  const again = (await commands.get("get_list_cache_key")?.({}, context)) as { key: string };
  expect(first.key).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(Buffer.from(first.key, "base64url")).toHaveLength(32);
  expect(again.key).toBe(first.key);
  // Another backend (registry) holds another key.
  const other = (await createCommandRegistry().get("get_list_cache_key")?.({}, context)) as {
    key: string;
  };
  expect(other.key).not.toBe(first.key);
});
