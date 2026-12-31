import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  MAX_LIFECYCLE_RECORD_BYTES,
  MAX_RECENT_OPERATION_OUTCOMES,
  createOperationId,
  parseContainerLifecycle,
  parseContainerMutationIdentity,
} from "@orkestrator/protocol/container-lifecycle";
import {
  advanceContainerOperation,
  beginContainerOperation,
  completeContainerOperation,
  reconcileContainerOperation,
  reconcileContainerOperations,
  resetContainerOwnershipCache,
  resolveContainerOwnership,
  resolveNeedsAttentionOperation,
  runContainerOperation,
} from "../src/core/containers/lifecycle-service";
import { dockerContainerRuntimeName, dockerOwnerNamespace } from "../src/core/containers/ownership";
import { recreateEnvironmentOnce, startEnvironmentOnce } from "../src/core/commands/environment";
import { deleteEnvironmentTask } from "../src/core/commands/servers";
import {
  BlockedRegistryWriter,
  REGISTRY_SCHEMA_MARKER_FILE,
  REGISTRY_WRITER_LEASE_FILE,
  ReclaimingRegistryWriter,
  RegistrySchemaBlockedError,
  RegistryWriterLease,
  checkRegistrySchemaMarker,
  openRegistryWriter,
} from "../src/core/registry-writer-lease";
import {
  currentRuntimeIdentity,
  nextRuntimeGeneration,
} from "../src/core/containers/lifecycle-service";
import {
  lifecycleEnvironment,
  memoryLifecycleContext,
  tempDir,
  withDockerScript,
} from "./container-lifecycle-fixtures";
import { shellWord, waitForFileScript } from "../../../tests/helpers/fake-script-wait";

const cleanup: string[] = [];
afterEach(async () => {
  resetContainerOwnershipCache();
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function dataDir(): Promise<string> {
  const dir = await tempDir("ork-lifecycle-data-");
  cleanup.push(dir);
  return dir;
}

function record(environment: { containerLifecycle?: unknown }) {
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  if (!parsed.supported) throw new Error("unsupported");
  return parsed.record;
}

describe("container lifecycle operations", () => {
  test("interrupted discard clears clone and setup state before a new runtime starts", async () => {
    const dir = await dataDir();
    const owner = dockerOwnerNamespace(dir);
    const operationId = createOperationId();
    const environment = lifecycleEnvironment({
      containerId: "discarded-container",
      createdFromCommit: "abc123",
      diffBaseOverride: { ref: "refs/heads/main", commit: "a".repeat(40) },
      setupScriptsComplete: true,
      containerLifecycle: {
        schemaVersion: 1,
        revision: 2,
        lastRuntimeGeneration: 1,
        runtime: { containerId: "discarded-container", runtimeGeneration: 1, owner },
        storage: { format: "legacy-layer", workspaceGeneration: 1 },
        operation: {
          operationId,
          kind: "discard",
          status: "running",
          phase: "removing",
          source: { containerId: "discarded-container", runtimeGeneration: 1, owner },
          startedAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
        outcomes: [],
      },
    });
    const { context, environments } = memoryLifecycleContext([environment], dir);
    await withDockerScript("#!/bin/sh\necho 'No such object' >&2\nexit 1\n", async () => {
      expect(await reconcileContainerOperation(context, environment)).toBe("settled");
    });
    const stored = environments.get(environment.id)!;
    expect(stored.containerId).toBeNull();
    expect(stored.createdFromCommit).toBeUndefined();
    expect(stored.diffBaseOverride).toBeNull();
    expect(stored.setupScriptsComplete).toBe(false);
    expect(record(stored).storage.workspaceGeneration).toBe(2);
  });
  test("a successful start replay leaves running status unchanged", async () => {
    const dir = await dataDir();
    const owner = dockerOwnerNamespace(dir);
    const operationId = createOperationId();
    const environment = lifecycleEnvironment({
      containerId: "runtime-1",
      status: "running",
      containerLifecycle: {
        schemaVersion: 1,
        revision: 2,
        lastRuntimeGeneration: 1,
        runtime: { containerId: "runtime-1", runtimeGeneration: 1, owner },
        storage: { format: "legacy-layer", workspaceGeneration: 1 },
        outcomes: [
          {
            operationId,
            kind: "start",
            status: "succeeded",
            completedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const { context, environments } = memoryLifecycleContext([environment], dir);
    await withDockerScript(
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"\n',
      async (log) => {
        const result = await startEnvironmentOnce(environment.id, context, () => undefined, {
          operationId,
        });
        expect(result.environment.status).toBe("running");
        expect(await log.read()).toBe("");
      },
    );
    expect(environments.get(environment.id)?.status).toBe("running");
  });

  test("a failed rebuild replay does not reset setup or start the original", async () => {
    const dir = await dataDir();
    const owner = dockerOwnerNamespace(dir);
    const operationId = createOperationId();
    const environment = lifecycleEnvironment({
      containerId: "runtime-1",
      status: "running",
      setupScriptsComplete: true,
      containerLifecycle: {
        schemaVersion: 1,
        revision: 2,
        lastRuntimeGeneration: 1,
        runtime: { containerId: "runtime-1", runtimeGeneration: 1, owner },
        storage: { format: "legacy-layer", workspaceGeneration: 1 },
        outcomes: [
          {
            operationId,
            kind: "migrate",
            status: "failed",
            failureCode: "resource-exhausted",
            completedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const { context, environments } = memoryLifecycleContext([environment], dir);
    await withDockerScript(
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"\n',
      async (log) => {
        await expect(
          recreateEnvironmentOnce(
            {
              environmentId: environment.id,
              intent: "preserve",
              expectedContainerId: "runtime-1",
              operationId,
            },
            context,
            () => undefined,
            () => undefined,
          ),
        ).rejects.toThrow("resource-exhausted");
        expect(await log.read()).toBe("");
      },
    );
    expect(environments.get(environment.id)?.setupScriptsComplete).toBe(true);
  });
  test("a blocked writer cannot reconcile and remove another writer's candidate", async () => {
    const dir = await dataDir();
    const owner = dockerOwnerNamespace(dir);
    const environment = lifecycleEnvironment({
      containerId: "source-container",
      containerLifecycle: {
        schemaVersion: 1,
        revision: 2,
        lastRuntimeGeneration: 1,
        runtime: { containerId: "source-container", runtimeGeneration: 1, owner },
        storage: { format: "legacy-layer", workspaceGeneration: 1 },
        operation: {
          operationId: createOperationId(),
          kind: "migrate",
          status: "running",
          phase: "candidate-prepared",
          startedAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
        outcomes: [],
      },
    });
    const { context } = memoryLifecycleContext([environment], dir);
    const holder = await openRegistryWriter(dir);
    context.registryWriterLease = await openRegistryWriter(dir);
    await withDockerScript(
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"\n',
      async (log) => {
        await expect(beginContainerOperation(context, environment.id, "stop")).rejects.toThrow(
          "operation-in-progress",
        );
        expect(await log.read()).toBe("");
      },
    );
    await holder.release();
  });
  test("persists intent before effects and deduplicates a repeated request", async () => {
    const { context, environments, events } = memoryLifecycleContext(
      [lifecycleEnvironment()],
      await dataDir(),
    );
    const operationId = createOperationId();
    let effects = 0;
    const first = await runContainerOperation(
      context,
      "env-lifecycle",
      "stop",
      { operationId },
      async (operation) => {
        // Intent is durable before the effect runs.
        expect(record(environments.get("env-lifecycle")!).operation?.operationId).toBe(
          operation.operationId,
        );
        effects += 1;
        return "done";
      },
    );
    expect(first).toEqual({ result: "done" });
    const second = await runContainerOperation(
      context,
      "env-lifecycle",
      "stop",
      { operationId },
      async () => {
        effects += 1;
        return "again";
      },
    );
    expect(second).toEqual({
      replayed: expect.objectContaining({ operationId, status: "succeeded", kind: "stop" }),
    });
    expect(effects).toBe(1);
    const stored = record(environments.get("env-lifecycle")!);
    expect(stored.operation).toBeUndefined();
    expect(stored.revision).toBe(2);
    // Progress is published only after it is durable, with its revision.
    expect(
      events.map(
        (event) => (event.payload as { snapshot: { revision: number } }).snapshot.revision,
      ),
    ).toEqual([1, 2]);
  });

  test("bounds outcomes and refuses a request older than the retained horizon", async () => {
    const { context, environments } = memoryLifecycleContext(
      [lifecycleEnvironment()],
      await dataDir(),
    );
    const base = Date.now() - 1_000_000;
    const ids: string[] = [];
    for (let index = 0; index < MAX_RECENT_OPERATION_OUTCOMES + 3; index += 1) {
      const operationId = createOperationId(base + index * 1_000);
      ids.push(operationId);
      await runContainerOperation(context, "env-lifecycle", "stop", { operationId }, async () => 1);
    }
    const stored = record(environments.get("env-lifecycle")!);
    expect(stored.outcomes).toHaveLength(MAX_RECENT_OPERATION_OUTCOMES);
    expect(JSON.stringify(stored).length).toBeLessThan(MAX_LIFECYCLE_RECORD_BYTES);
    // The evicted request cannot be matched to its result, so it is refused
    // rather than silently run again.
    await expect(
      runContainerOperation(
        context,
        "env-lifecycle",
        "stop",
        { operationId: ids[0] },
        async () => 1,
      ),
    ).rejects.toThrow("ContainerLifecycleError:operation-unknown");
    // A retained one still replays.
    await expect(
      runContainerOperation(
        context,
        "env-lifecycle",
        "stop",
        { operationId: ids.at(-1) },
        async () => 1,
      ),
    ).resolves.toEqual({ replayed: expect.objectContaining({ operationId: ids.at(-1) }) });
  });

  test("conflicts on a stale revision and on a concurrent operation", async () => {
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], await dataDir());
    await expect(
      beginContainerOperation(context, "env-lifecycle", "stop", { expectedRevision: 5 }),
    ).rejects.toThrow("ContainerLifecycleError:revision-conflict");
    const admission = await beginContainerOperation(context, "env-lifecycle", "stop", {
      expectedRevision: 0,
    });
    expect(admission.kind).toBe("begun");
    await expect(beginContainerOperation(context, "env-lifecycle", "start")).rejects.toThrow(
      "ContainerLifecycleError:operation-in-progress",
    );
  });

  test("refuses to mutate a record written by a newer schema", async () => {
    const { context, writes } = memoryLifecycleContext(
      [
        lifecycleEnvironment({
          containerLifecycle: { schemaVersion: 99, revision: 7 } as never,
        }),
      ],
      await dataDir(),
    );
    await expect(beginContainerOperation(context, "env-lifecycle", "stop")).rejects.toThrow(
      "ContainerLifecycleError:unsupported-format",
    );
    expect(writes).toHaveLength(0);
  });

  test("a read-only backend refuses to delete a container environment", async () => {
    // Found live by scripts/qualify-backend-upgrade-rollback.ts: under a
    // newer writer's marker the delete removed the container and volumes
    // while every lifecycle operation was refused.
    const { context, writes } = memoryLifecycleContext(
      [lifecycleEnvironment({ containerId: "container-1", allowedDomains: ["one.example"] })],
      await dataDir(),
    );
    context.registryWriterLease = new BlockedRegistryWriter(
      new RegistrySchemaBlockedError(),
      "schema-incompatible",
    );
    await withDockerScript(
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"\n',
      async (log) => {
        await expect(deleteEnvironmentTask("env-lifecycle", context)).rejects.toThrow(
          "ContainerLifecycleError:unsupported-format",
        );
        expect(writes).toHaveLength(0);
        expect(await log.read()).not.toMatch(/\brm\b|volume|network rm/);
      },
    );
    expect(context.registryWriterLease.isHeld()).toBe(false);
  });

  test("validates operation identities", () => {
    expect(() => parseContainerMutationIdentity({ operationId: "not-a-uuid" })).toThrow(
      "invalid-request",
    );
    expect(() =>
      parseContainerMutationIdentity({ operationId: createOperationId(Date.now() + 3_600_000) }),
    ).toThrow("from the future");
    expect(() => parseContainerMutationIdentity({ expectedRevision: -1 })).toThrow(
      "invalid-request",
    );
    expect(parseContainerMutationIdentity({ expectedRevision: 3 })).toEqual({
      expectedRevision: 3,
    });
  });
});

describe("restart recovery table", () => {
  async function interruptedCreate(
    dockerScript: string,
    overrides: Parameters<typeof lifecycleEnvironment>[0] = {},
  ) {
    const dir = await dataDir();
    const { context, environments } = memoryLifecycleContext(
      [lifecycleEnvironment(overrides)],
      dir,
    );
    // A previous process persisted "creating" and then died.
    const admission = await beginContainerOperation(context, "env-lifecycle", "create");
    if (admission.kind !== "begun") throw new Error("expected begin");
    const { operationId } = admission.operation;
    await advanceContainerOperation(context, "env-lifecycle", operationId, {
      phase: "creating",
      details: { generation: 1 },
    });
    // Simulate the process exit: the next process has no active operation.
    const { releaseActiveContainerOperation } =
      await import("../src/core/containers/lifecycle-service");
    releaseActiveContainerOperation(context, operationId);
    let results: Awaited<ReturnType<typeof reconcileContainerOperations>> = [];
    await withDockerScript(dockerScript.replaceAll("{{OP}}", operationId), async () => {
      results = await reconcileContainerOperations(context);
    });
    return { environments, results, operationId, context, owner: dockerOwnerNamespace(dir) };
  }

  test("intent with no matching resource settles without creating anything", async () => {
    const { environments, results } = await interruptedCreate(`#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
[ "$1" = "ps" ] && exit 0
exit 1
`);
    expect(results).toEqual([{ environmentId: "env-lifecycle", result: "settled" }]);
    const stored = record(environments.get("env-lifecycle")!);
    expect(stored.operation).toBeUndefined();
    expect(stored.outcomes.at(-1)).toMatchObject({ status: "interrupted" });
    expect(environments.get("env-lifecycle")!.containerId).toBeNull();
  });

  test("a create that succeeded before the crash is adopted, not repeated", async () => {
    const { environments, results } = await interruptedCreate(`#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$*" in
  *"orkestrator-operation-id={{OP}}"*) printf 'created-before-crash\\t1\\n' ;;
esac
exit 0
`);
    expect(results).toEqual([{ environmentId: "env-lifecycle", result: "adopted" }]);
    const environment = environments.get("env-lifecycle")!;
    expect(environment.containerId).toBe("created-before-crash");
    expect(record(environment).runtime).toMatchObject({
      containerId: "created-before-crash",
      runtimeGeneration: 1,
    });
  });

  test("several candidates need attention and block new writers", async () => {
    const { environments, results, context, operationId, owner } =
      await interruptedCreate(`#!/bin/sh
case "$*" in
  *"orkestrator-operation-id={{OP}}"*) printf 'candidate-a\\t1\\ncandidate-b\\t1\\n' ;;
esac
exit 0
`);
    expect(results).toEqual([{ environmentId: "env-lifecycle", result: "needs-attention" }]);
    expect(environments.get("env-lifecycle")!.containerId).toBeNull();
    await expect(beginContainerOperation(context, "env-lifecycle", "start")).rejects.toThrow(
      "ContainerLifecycleError:needs-attention",
    );
    // The user picks one; the other stays untouched for review.
    await withDockerScript(
      `#!/bin/sh
case "$*" in
  *"inspect"*) printf '%s\\trunning\\torkestrator-v2\\tcandidate-b\\n' '${owner}' ;;
  *"orkestrator-operation-id=${operationId}"*) printf 'candidate-a\\t1\\ncandidate-b\\t1\\n' ;;
esac
exit 0
`,
      async (log) => {
        await resolveNeedsAttentionOperation(context, "env-lifecycle", operationId, {
          kind: "adopt",
          containerId: "candidate-b",
        });
        expect(await log.read()).not.toContain("rm");
      },
    );
    expect(environments.get("env-lifecycle")!.containerId).toBe("candidate-b");
    expect(record(environments.get("env-lifecycle")!).operation).toBeUndefined();
  });

  test("an unreachable daemon keeps the operation for the next attempt", async () => {
    const { environments, results } = await interruptedCreate(`#!/bin/sh
printf 'Cannot connect to the Docker daemon\\n' >&2
exit 1
`);
    expect(results).toEqual([{ environmentId: "env-lifecycle", result: "unreachable" }]);
    expect(record(environments.get("env-lifecycle")!).operation).toMatchObject({
      status: "running",
      phase: "creating",
    });
  });

  test("a deletion tombstone owns the environment's resources", async () => {
    const { results } = await interruptedCreate(
      `#!/bin/sh
printf 'docker must not be called\\n' >&2
exit 1
`,
      { deletionRequestedAt: new Date().toISOString() },
    );
    expect(results).toEqual([{ environmentId: "env-lifecycle", result: "deletion-owned" }]);
  });

  test("a crash after the pointer was persisted keeps exactly one runtime", async () => {
    const dir = await dataDir();
    const { context, environments } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    const admission = await beginContainerOperation(context, "env-lifecycle", "create");
    if (admission.kind !== "begun") throw new Error("expected begin");
    const { operationId } = admission.operation;
    await advanceContainerOperation(context, "env-lifecycle", operationId, {
      phase: "created",
      runtime: {
        containerId: "committed-runtime",
        runtimeGeneration: 1,
        owner: dockerOwnerNamespace(dir),
      },
      environment: { containerId: "committed-runtime" },
    });
    const { releaseActiveContainerOperation } =
      await import("../src/core/containers/lifecycle-service");
    releaseActiveContainerOperation(context, operationId);
    await withDockerScript("#!/bin/sh\nexit 0\n", async () => {
      await reconcileContainerOperations(context);
    });
    const environment = environments.get("env-lifecycle")!;
    expect(environment.containerId).toBe("committed-runtime");
    expect(record(environment).runtime?.containerId).toBe("committed-runtime");
    expect(record(environment).operation).toBeUndefined();
  });
});

describe("container ownership", () => {
  test("labels decide ownership for an unassociated id in every profile", async () => {
    const dir = await dataDir();
    const owner = dockerOwnerNamespace(dir);
    const { context } = memoryLifecycleContext(
      [lifecycleEnvironment({ containerId: "legacy-assigned" })],
      dir,
    );
    await withDockerScript(
      `#!/bin/sh
case "$4" in
  mine) printf '%s\\trunning\\torkestrator-v2\\tmine-full\\n' '${owner}' ;;
  theirs) printf 'other-owner\\trunning\\torkestrator-v2\\ttheirs\\n' ;;
  legacy-assigned) printf '<no value>\\trunning\\torkestrator-v2\\tlegacy-assigned\\n' ;;
  legacy-stray) printf '<no value>\\trunning\\torkestrator-v2\\tlegacy-stray\\n' ;;
  alien) printf '<no value>\\trunning\\t<no value>\\talien\\n' ;;
  gone) printf 'Error: No such object: gone\\n' >&2; exit 1 ;;
  *) printf 'Cannot connect to the Docker daemon\\n' >&2; exit 1 ;;
esac
`,
      async () => {
        expect(await resolveContainerOwnership("mine", context)).toEqual({
          verdict: "owned",
          labelled: true,
        });
        expect(await resolveContainerOwnership("theirs", context)).toMatchObject({
          verdict: "foreign",
        });
        expect(await resolveContainerOwnership("legacy-assigned", context)).toEqual({
          verdict: "owned",
          labelled: false,
        });
        expect(await resolveContainerOwnership("legacy-stray", context)).toMatchObject({
          verdict: "foreign",
          reason: "unlabelled-unassigned",
        });
        expect(await resolveContainerOwnership("alien", context)).toMatchObject({
          verdict: "foreign",
          reason: "not-orkestrator",
        });
        expect(await resolveContainerOwnership("gone", context)).toEqual({ verdict: "missing" });
        expect(await resolveContainerOwnership("unreachable", context)).toMatchObject({
          verdict: "unknown",
        });
        // Strict profiles never adopt a pre-label container.
        context.strictDockerOwner = true;
        expect(await resolveContainerOwnership("legacy-assigned", context)).toMatchObject({
          verdict: "foreign",
        });
      },
    );
  });
});

describe("registry writer lease", () => {
  test("only one concurrent contender takes over a stale lease", async () => {
    const dir = await dataDir();
    const leasePath = path.join(dir, REGISTRY_WRITER_LEASE_FILE);
    await fs.writeFile(
      leasePath,
      JSON.stringify({ token: "dead", pid: 1, acquiredAt: "2020-01-01T00:00:00Z" }),
    );
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(leasePath, old, old);
    const results = await Promise.allSettled([
      RegistryWriterLease.acquire(dir),
      RegistryWriterLease.acquire(dir),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    if (winners[0]?.status === "fulfilled") await winners[0].value.release();
  });
  test("admits exactly one writer per data directory", async () => {
    const dir = await dataDir();
    const first = await openRegistryWriter(dir);
    const second = await openRegistryWriter(dir);
    expect(first.isHeld()).toBe(true);
    expect(second.isHeld()).toBe(false);
    expect(() => second.assertHeld()).toThrow("ContainerLifecycleError:operation-in-progress");
    // A different data directory is independently writable.
    const other = await openRegistryWriter(await dataDir());
    expect(other.isHeld()).toBe(true);
    await first.release();
    const third = await openRegistryWriter(dir);
    expect(third.isHeld()).toBe(true);
    await third.release();
    await other.release();
  });

  test("reclaims a lease whose holder stopped heartbeating", async () => {
    const dir = await dataDir();
    await fs.writeFile(
      path.join(dir, REGISTRY_WRITER_LEASE_FILE),
      JSON.stringify({ token: "dead", pid: 1, acquiredAt: "2020-01-01T00:00:00.000Z" }),
    );
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(path.join(dir, REGISTRY_WRITER_LEASE_FILE), old, old);
    const lease = await RegistryWriterLease.acquire(dir, { staleMs: 30_000 });
    expect(lease.isHeld()).toBe(true);
    await lease.release();
  });

  test("a newer schema marker makes an older writer read-only", async () => {
    const dir = await dataDir();
    await fs.writeFile(
      path.join(dir, REGISTRY_SCHEMA_MARKER_FILE),
      JSON.stringify({ schemaVersion: 5, minimumWriterVersion: 5, updatedAt: "" }),
    );
    expect((await checkRegistrySchemaMarker(dir)).compatible).toBe(false);
    const writer = await openRegistryWriter(dir);
    expect(writer.isHeld()).toBe(false);
    expect(() => writer.assertHeld()).toThrow("ContainerLifecycleError:unsupported-format");
    // A corrupt marker is not permission to write either.
    await fs.writeFile(path.join(dir, REGISTRY_SCHEMA_MARKER_FILE), "{not json");
    expect((await checkRegistrySchemaMarker(dir)).compatible).toBe(false);
  });

  test("a lease won late admits no mutation until its recovery has settled", async () => {
    const dir = await dataDir();
    const { context, environments } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    // The crashed holder persisted "creating", then died without releasing.
    const admission = await beginContainerOperation(context, "env-lifecycle", "create");
    if (admission.kind !== "begun") throw new Error("expected begin");
    const { operationId } = admission.operation;
    await advanceContainerOperation(context, "env-lifecycle", operationId, {
      phase: "creating",
      details: { generation: 1 },
    });
    const { releaseActiveContainerOperation } =
      await import("../src/core/containers/lifecycle-service");
    releaseActiveContainerOperation(context, operationId);
    const leasePath = path.join(dir, REGISTRY_WRITER_LEASE_FILE);
    await fs.writeFile(
      leasePath,
      JSON.stringify({ token: "crashed", pid: 1, acquiredAt: "2026-11-14T00:00:00.000Z" }),
    );

    const events: string[] = [];
    // Mirrors the backend's wiring: recovery writes with the won lease while
    // the context's writer (what schedules and commands read) is not held.
    let monotonicMs = 0;
    const writer = await openRegistryWriter(dir, {
      staleMs: 30_000,
      retryMs: 60_000,
      monotonicNow: () => monotonicMs,
      recoverLate: async (lease) => {
        events.push("recovery-started");
        await reconcileContainerOperations({ ...context, registryWriterLease: lease });
        events.push("recovery-settled");
      },
      onAcquired: () => events.push("acquired"),
    });
    context.registryWriterLease = writer;
    expect(writer).toBeInstanceOf(ReclaimingRegistryWriter);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(leasePath, old, old);
    // A takeover needs this backend to have watched the lease stay silent for
    // staleMs itself: the first look, then 10 s steps.
    for (let step = 0; step < 3; step += 1) {
      expect(await (writer as ReclaimingRegistryWriter).tryAcquire()).toBe(false);
      monotonicMs += 10_000;
    }

    const gate = path.join(await dataDir(), "release-probe");
    try {
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
${waitForFileScript(shellWord(gate))}
[ "$1" = "ps" ] && exit 0
exit 1
`,
        async (log) => {
          const won = (writer as ReclaimingRegistryWriter).tryAcquire();
          for (let wait = 0; wait < 500 && !(await log.read()).includes("ps"); wait += 1) {
            await Bun.sleep(10);
          }
          // Recovery is mid-probe. The scheduler's gate reads not-held, and a
          // concurrent start is refused by the lease rather than racing the
          // reconcile or reading the crashed holder's operation as running.
          expect(events).toEqual(["recovery-started"]);
          expect(writer.isHeld()).toBe(false);
          expect(writer.state()).toBe("busy");
          await expect(beginContainerOperation(context, "env-lifecycle", "start")).rejects.toThrow(
            "Another Orkestrator backend",
          );
          expect(record(environments.get("env-lifecycle")!).operation).toMatchObject({
            operationId,
            phase: "creating",
          });

          await fs.writeFile(gate, "");
          expect(await won).toBe(true);
          expect(events).toEqual(["recovery-started", "recovery-settled", "acquired"]);
          expect(writer.isHeld()).toBe(true);
          const settled = record(environments.get("env-lifecycle")!);
          expect(settled.operation).toBeUndefined();
          expect(settled.outcomes.at(-1)).toMatchObject({ operationId, status: "interrupted" });
          // Now a mutation is admitted cleanly.
          const start = await beginContainerOperation(context, "env-lifecycle", "start");
          expect(start.kind).toBe("begun");
          if (start.kind === "begun")
            releaseActiveContainerOperation(context, start.operation.operationId);
        },
      );
    } finally {
      await writer.release();
    }
  });

  test("lifecycle writes require the lease when one is configured", async () => {
    const dir = await dataDir();
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    const holder = await openRegistryWriter(dir);
    context.registryWriterLease = await openRegistryWriter(dir);
    await expect(beginContainerOperation(context, "env-lifecycle", "stop")).rejects.toThrow(
      "operation-in-progress",
    );
    await holder.release();
    await expect(
      completeContainerOperation(context, "env-lifecycle", "missing-op", "failed"),
    ).rejects.toThrow();
  });
});

describe("runtime generation binding", () => {
  test("a pre-upgrade runtime reserves generation one and its historical name", async () => {
    const { context } = memoryLifecycleContext([], await dataDir());
    const environment = lifecycleEnvironment({ containerId: "legacy-container" });
    expect(currentRuntimeIdentity(environment, context)?.runtimeGeneration).toBe(1);
    expect(nextRuntimeGeneration(environment)).toBe(2);
    const owner = dockerOwnerNamespace(context.storage.getDataDir());
    const previousName = dockerContainerRuntimeName(owner, environment.id);
    const replacementName = dockerContainerRuntimeName(
      owner,
      environment.id,
      nextRuntimeGeneration(environment),
    );
    expect(replacementName).toBe(`${previousName}-g2`);
  });
  test("a handle for a replaced runtime conflicts instead of connecting", async () => {
    const dir = await dataDir();
    const { assertRuntimeGeneration } = await import("../src/core/containers/lifecycle-service");
    const { context } = memoryLifecycleContext(
      [
        lifecycleEnvironment({
          containerId: "runtime-2",
          containerLifecycle: {
            schemaVersion: 1,
            revision: 4,
            lastRuntimeGeneration: 2,
            runtime: { containerId: "runtime-2", runtimeGeneration: 2, owner: "x" },
            storage: { format: "legacy-layer", workspaceGeneration: 1 },
            outcomes: [],
          },
        }),
      ],
      dir,
    );
    await expect(
      assertRuntimeGeneration(
        { environmentId: "env-lifecycle", expectedRuntimeGeneration: 2 },
        context,
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertRuntimeGeneration({ containerId: "runtime-2", expectedRuntimeGeneration: 1 }, context),
    ).rejects.toThrow("ContainerLifecycleError:runtime-changed");
    await expect(
      assertRuntimeGeneration(
        { environmentId: "env-lifecycle", expectedRuntimeGeneration: "2" },
        context,
      ),
    ).rejects.toThrow("invalid-request");
  });
});

describe("operation phase timing", () => {
  test("a completed operation records its monotonic duration and per-phase times", async () => {
    const { context, environments } = memoryLifecycleContext(
      [lifecycleEnvironment()],
      await dataDir(),
    );
    const admission = await beginContainerOperation(context, "env-lifecycle", "start");
    if (admission.kind !== "begun") throw new Error("not admitted");
    const { operationId } = admission.operation;
    await Bun.sleep(15);
    await advanceContainerOperation(context, "env-lifecycle", operationId, { phase: "creating" });
    await Bun.sleep(15);
    await advanceContainerOperation(context, "env-lifecycle", operationId, { phase: "starting" });
    await completeContainerOperation(context, "env-lifecycle", operationId, "succeeded");
    const outcome = record(environments.get("env-lifecycle")!).outcomes.at(-1)!;
    expect(outcome.durationMs).toBeGreaterThanOrEqual(25);
    expect(outcome.phases?.map((entry) => entry.phase)).toEqual([
      "requested",
      "creating",
      "starting",
    ]);
    expect(outcome.phases?.[0]?.ms).toBeGreaterThanOrEqual(10);
    // Durations only: nothing about the work itself.
    expect(Object.keys(outcome).sort()).toEqual(
      ["completedAt", "durationMs", "kind", "operationId", "phases", "status"].sort(),
    );
  });
});
