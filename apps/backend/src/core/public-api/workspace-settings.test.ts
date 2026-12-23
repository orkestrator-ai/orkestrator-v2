import { test, afterEach, expect, spyOn } from "bun:test";
import type { SettingsSaveSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { createProject, createEnvironment } from "../storage/index.js";
import { createPublicApiHarness, type PublicApiHarness } from "./test-support.js";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { errorCode } from "@orkestrator/protocol/contract/ipc-error";
import { enqueueEnvironmentLifecycleOperation } from "../commands/environment.js";
import type { PublicOperationRecord } from "./operation-ledger.js";
const owners: PublicApiHarness[] = [];
afterEach(async () => {
  for (const h of owners.splice(0).reverse()) await h.cleanup();
});
async function fixture() {
  const h = await createPublicApiHarness();
  owners.push(h);
  const project = await h.storage.addProject(createProject(h.root + "/offline.git"));
  const second = await createPublicApiHarness({ dataDir: h.dataDir });
  owners.push(second);
  return { h, second, project };
}
function client(h: PublicApiHarness, kind: "environment" | "project", targetId: string) {
  const invoke = (name: string, args: Record<string, unknown>) =>
    h.commands.get(name)!({ kind, targetId, ...args }, h.context) as Promise<SettingsSaveSnapshot>;
  const read = (requestId?: string) => invoke("get_settings_save", requestId ? { requestId } : {});
  return {
    read,
    async save(requestId: string, changes: unknown[], retryNetwork?: string, retryBranch?: string) {
      const { installationId, namespace } = await read();
      return invoke("save_workspace_settings", {
        requestId,
        installationId,
        namespace,
        changes,
        ...(retryNetwork ? { retryNetwork } : {}),
        ...(retryBranch ? { retryBranch } : {}),
      });
    },
  };
}
const change = (field: string, before: unknown, after: unknown) => ({ field, before, after });

test("a project's test coverage mode is saved, cleared to the app default, and validated", async () => {
  const { h, project } = await fixture();
  const form = client(h, "project", project.id);
  const mode = async () => (await h.storage.getRepositoryConfig(project.id)).reviewTestCoverage;
  await expect(
    form.save("invalid", [change("reviewTestCoverage", null, "none")]),
  ).rejects.toThrow();
  await form.save("set", [change("reviewTestCoverage", null, "lenient")]);
  expect(await mode()).toBe("lenient");
  await form.save("clear", [change("reviewTestCoverage", "lenient", null)]);
  expect(await mode()).toBeUndefined();
});

test("a project's pipeline test order is saved, cleared to the default, and validated", async () => {
  const { h, project } = await fixture();
  const form = client(h, "project", project.id);
  const order = async () => (await h.storage.getRepositoryConfig(project.id)).pipelineTestOrder;
  await expect(form.save("bad", [change("pipelineTestOrder", null, "never")])).rejects.toThrow();
  await form.save("set", [change("pipelineTestOrder", null, "before-review")]);
  expect(await order()).toBe("before-review");
  await form.save("clear", [change("pipelineTestOrder", "before-review", null)]);
  expect(await order()).toBeUndefined();
});

test("authorized merge stays local to the project and only accepts known modes", async () => {
  const { h, project } = await fixture();
  const other = await h.storage.addProject(createProject(h.root + "/other.git"));
  const form = client(h, "project", project.id);
  const mode = async (id = project.id) => (await h.storage.getRepositoryConfig(id)).authorizedMerge;
  expect(await mode()).toBeUndefined();
  await expect(form.save("invalid", [change("authorizedMerge", null, "yes")])).rejects.toThrow();
  for (const [before, after] of [
    [null, "on-request"],
    ["on-request", "autonomous"],
    ["autonomous", null],
  ] as const) {
    expect(
      (await form.save("save-" + after, [change("authorizedMerge", before, after)])).operation
        ?.state,
    ).toBe("succeeded");
    expect(await mode()).toBe(after ?? undefined);
    expect(await mode(other.id)).toBeUndefined();
  }
});

test("two notes editors race, a lost acknowledgement and a stale draft cannot overwrite committed notes", async () => {
  const { h, second, project } = await fixture();
  const results = (await Promise.all(
    [h, second].map((c, i) =>
      c.commands.get("commit_project_notes")!(
        { projectId: project.id, content: String(i), expectedRevision: 0 },
        c.context,
      ),
    ),
  )) as { conflict: boolean; note: { content: string; revision?: number } }[];
  expect(results.filter((r) => r.conflict)).toHaveLength(1);
  const saved = await second.storage.kanban.getProjectNotes(project.id);
  expect(saved.revision).toBe(1);
  expect(results.find((r) => r.conflict)?.note).toEqual(saved);
  expect(h.storage.kanban.commitNotes(project.id, saved.content, 0)).toEqual({
    conflict: false,
    note: saved,
  });
  expect(second.storage.kanban.commitNotes(project.id, "", 1).note.revision).toBe(2);
  await expect(h.storage.kanban.saveProjectNotes(project.id, "legacy", 0)).rejects.toThrow();
});

test("repository metadata and settings validate together and preserve unrelated edits across clients", async () => {
  const { h, second, project } = await fixture();
  const a = client(h, "project", project.id),
    b = client(second, "project", project.id);
  const name = change("name", project.name, "new name");
  await expect(a.save("invalid", [name, change("entryPort", null, 65536)])).rejects.toThrow();
  expect((await h.storage.getProject(project.id))?.name).toBe(project.name);
  const branch = change("defaultBranch", "main", "dev");
  expect((await a.save("a", [branch])).operation?.state).toBe("succeeded");
  expect(
    (await b.save("b", [name, change("defaultBranch", "main", "stale")])).operation?.stage,
  ).toBe("conflict");
  expect((await h.storage.getProject(project.id))?.name).toBe(project.name);
  const result = await b.save("c", [name, change("entryPort", null, 8080)]);
  expect(result.operation?.state).toBe("succeeded");
  expect((await h.storage.loadConfig()).repositories[project.id]).toMatchObject({
    defaultBranch: "dev",
    entryPort: 8080,
  });
  expect((await h.storage.getProject(project.id))?.name).toBe("new name");
  expect((await a.save("a", [branch])).operation).toEqual((await b.read("a")).operation);
  await expect(a.save("a", [name])).rejects.toThrow();
  const parallel = await Promise.all([
    a.save("d", [change("name", "new name", "parallel")]),
    b.save("e", [change("entryPort", 8080, 9000)]),
  ]);
  expect(parallel.map((s) => s.operation?.state)).toEqual(["succeeded", "succeeded"]);
  expect((await h.storage.getProject(project.id))?.name).toBe("parallel");
  expect((await second.storage.getRepositoryConfig(project.id)).entryPort).toBe(9000);
  expect((await a.save("stale", [name, change("entryPort", 9000, 8000)])).operation?.stage).toBe(
    "conflict",
  );
  expect((await second.storage.getRepositoryConfig(project.id)).entryPort).toBe(9000);
});

test("network failure outlives the initiating client, retry probes saved state without repeating the edit", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id, { name: "before" }));
  const a = client(h, "environment", env.id),
    b = client(second, "environment", env.id);
  const changes = [
    change("name", env.name, "after"),
    change("allowedDomains", null, ["example.org"]),
    change("portMappings", null, [{ containerPort: 80, hostPort: 8181, protocol: "tcp" }]),
    change("agentSettings", null, { defaultAgent: "codex" }),
  ];
  await expect(
    a.save("bad", [
      ...changes.slice(0, 3),
      change("agentSettings", null, { defaultAgent: "invalid" }),
    ]),
  ).rejects.toThrow();
  expect((await h.storage.getEnvironment(env.id))?.name).toBe(env.name);
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const apply = spyOn(
    h.context.runtime.environments,
    "enqueueAllowedDomainsApply",
  ).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    throw new Error("offline");
  });
  const inFlight = a.save("lost", changes);
  try {
    await Promise.race([started.promise, inFlight]);
    expect((await b.read()).operation?.stage).toBe("applying-network");
    expect(await second.storage.getEnvironment(env.id)).toMatchObject({
      name: "after",
      allowedDomains: ["example.org"],
      agentSettings: { defaultAgent: "codex" },
      portMappings: [{ hostPort: 8181 }],
    });
  } finally {
    finish.resolve();
  }
  await inFlight;
  const restarted = await h.restart();
  owners.push(restarted);
  const c = client(restarted, "environment", env.id);
  const { operation } = await c.read();
  expect(operation).toMatchObject({ state: "partial", network: "failed", ports: "next-start" });
  expect(operation?.actions).toContain("retry-network");
  expect((await c.save("lost", changes)).operation).toEqual(operation);
  expect(apply).toHaveBeenCalledTimes(1);
  apply.mockRestore();
  const other = await c.save("agent-only", [
    change("agentSettings", { defaultAgent: "codex" }, null),
  ]);
  expect(other.operation).toMatchObject({
    state: "partial",
    network: "failed",
    ports: "next-start",
  });
  expect(other.operation?.actions).toContain("retry-network");
  const retried = await c.save("retry", [], other.operation!.operationId);
  expect(retried.operation?.state).toBe("succeeded");
  await expect(c.save("stale-retry", [], operation!.operationId)).rejects.toThrow();
  expect(JSON.stringify(operation)).not.toContain("example.org");
  expect((await b.read("lost")).operation).toEqual(operation);
});

test("dead owner is interrupted without replaying a rename", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id));
  const a = client(h, "environment", env.id);
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const apply = spyOn(
    h.context.runtime.environments,
    "enqueueAllowedDomainsApply",
  ).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    throw new Error();
  });
  const pending = a.save("crashed", [change("allowedDomains", null, ["example.net"])]);
  try {
    await Promise.race([started.promise, pending]);
    const op = (await a.read()).operation!;
    await h.storage.publicOperations.updatePublicOperation(op.operationId, (r) => ({
      ...r,
      generation: "dead",
      resolved: { ...r.resolved, ownerPid: fakePid(1) },
      stage: "renaming",
      result: {},
    }));
    const b = client(second, "environment", env.id);
    expect((await b.read()).operation).toMatchObject({ state: "interrupted", actions: ["review"] });
  } finally {
    finish.resolve();
    await pending;
    apply.mockRestore();
  }
});

test("branch retry after reload verifies the original checkout and refuses a missing ref", async () => {
  const { h, second, project } = await fixture();
  const env = createEnvironment(project.id, { name: "before", environmentType: "local" });
  env.worktreePath = h.root + "/missing";
  await h.storage.addEnvironment(env);
  const a = client(h, "environment", env.id);
  const saved = await a.save("rename", [change("name", "before", "after")]);
  expect(saved.operation).toMatchObject({ state: "partial", branch: "unconfirmed" });
  const b = client(second, "environment", env.id);
  const last = (await b.read()).operation!;
  expect(last.actions).toContain("retry-branch");
  const verified = await b.save("verify", [], undefined, last.operationId);
  expect(verified.operation).toMatchObject({
    state: "partial",
    branch: "review",
    actions: ["review"],
  });
  expect(await second.storage.getEnvironment(env.id)).toMatchObject({
    name: "after",
    branch: env.branch,
  });
});

/** Rejected before admission: typed, and no record exists for the request. */
async function expectRejected(pending: Promise<unknown>, reason: string) {
  const error = await pending.then(
    () => null,
    (e: unknown) => e as { details?: { reason?: string } },
  );
  expect(errorCode(error)).toBe("settings-save-rejected");
  expect(error?.details?.reason).toBe(reason);
}

/** Fail the next `count` ledger updates whose produced record matches `when`. */
function failLedgerUpdates(
  h: PublicApiHarness,
  count: number,
  when: (next: PublicOperationRecord | null) => boolean = () => true,
) {
  const ledger = h.storage.publicOperations;
  const original = ledger.updatePublicOperation.bind(ledger);
  let remaining = count;
  return spyOn(ledger, "updatePublicOperation").mockImplementation((id, update) =>
    original(id, (record) => {
      const next = update(record);
      if (remaining > 0 && when(next)) {
        remaining--;
        throw new Error("ledger unavailable");
      }
      return next;
    }),
  );
}

async function failedNetwork(h: PublicApiHarness, envId: string, requestId: string) {
  const apply = spyOn(
    h.context.runtime.environments,
    "enqueueAllowedDomainsApply",
  ).mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  try {
    return (
      await client(h, "environment", envId).save(requestId, [
        change("allowedDomains", null, ["example.org"]),
      ])
    ).operation!;
  } finally {
    apply.mockRestore();
  }
}

test("a runtime replaced while a network retry waits in the lifecycle queue is refused before any apply", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id));
  const failed = await failedNetwork(h, env.id, "net");
  expect(failed.actions).toContain("retry-network");
  const ledger = h.storage.publicOperations;
  const admit = ledger.admitPublicOperation.bind(ledger);
  const admitted = Promise.withResolvers<void>();
  const admission = spyOn(ledger, "admitPublicOperation").mockImplementationOnce(async (input) => {
    const result = await admit(input);
    admitted.resolve();
    return result;
  });
  const rebuild = Promise.withResolvers<void>();
  const held = enqueueEnvironmentLifecycleOperation(env.id, h.context, () => rebuild.promise);
  const apply = spyOn(h.context.runtime.environments, "enqueueAllowedDomainsApply");
  try {
    const retry = client(h, "environment", env.id).save("retry", [], failed.operationId);
    await admitted.promise;
    // A rebuild ahead of the retry replaces the container.
    await h.storage.updateEnvironment(env.id, { containerId: "replacement" });
    rebuild.resolve();
    await held;
    const result = (await retry).operation!;
    expect(result).toMatchObject({ state: "failed", stage: "runtime-changed" });
    expect(result.error?.code).toBe("target-mismatch");
    expect(apply).not.toHaveBeenCalled();
    // The historical receipt cannot speak for the replacement's ports or firewall.
    const latest = (await client(second, "environment", env.id).read()).operation!;
    expect(latest.stage).toBe("runtime-changed");
    expect(latest).not.toHaveProperty("network");
    expect(latest).not.toHaveProperty("ports");
    expect(latest.actions).not.toContain("retry-network");
  } finally {
    rebuild.resolve();
    admission.mockRestore();
    apply.mockRestore();
  }
});

test("a save admitted after another finished carries that save's outstanding retry", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id));
  const ledger = h.storage.publicOperations;
  const admit = ledger.admitPublicOperation.bind(ledger);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const admission = spyOn(ledger, "admitPublicOperation").mockImplementationOnce(async (input) => {
    entered.resolve();
    await release.promise;
    return admit(input);
  });
  try {
    // Read, then paused before admission.
    const agentOnly = client(h, "environment", env.id).save("agent-only", [
      change("agentSettings", null, { defaultAgent: "codex" }),
    ]);
    await entered.promise;
    const failed = await failedNetwork(second, env.id, "net");
    expect(failed.actions).toContain("retry-network");
    release.resolve();
    const latest = (await agentOnly).operation!;
    expect(latest).toMatchObject({ state: "partial", network: "failed" });
    expect(latest.actions).toContain("retry-network");
  } finally {
    release.resolve();
    admission.mockRestore();
  }
});

test("environment saves refuse stale fields, a busy environment and a concurrent save with typed rejections", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id, { name: "before" }));
  const a = client(h, "environment", env.id),
    b = client(second, "environment", env.id);
  const stale = await a.save("stale", [change("name", "other", "after")]);
  expect(stale.operation).toMatchObject({ state: "failed", stage: "conflict" });
  expect(stale.operation?.error?.code).toBe("revision-conflict");
  await expectRejected(a.save("bad", [change("name", "before", "")]), "invalid");
  expect((await a.read("bad")).operation).toBeNull();
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const apply = spyOn(
    h.context.runtime.environments,
    "enqueueAllowedDomainsApply",
  ).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return { kind: "applied" } as never;
  });
  const running = a.save("running", [change("allowedDomains", null, ["example.org"])]);
  try {
    await Promise.race([started.promise, running]);
    await expectRejected(
      b.save("concurrent", [change("agentSettings", null, { defaultAgent: "codex" })]),
      "busy",
    );
    expect((await b.read("concurrent")).operation).toBeNull();
  } finally {
    finish.resolve();
    await running;
    apply.mockRestore();
  }
  await h.storage.updateEnvironment(env.id, { status: "creating" });
  await expectRejected(
    b.save("creating", [change("agentSettings", null, { defaultAgent: "codex" })]),
    "environment-busy",
  );
  const local = createEnvironment(project.id, { environmentType: "local" });
  await h.storage.addEnvironment(local);
  await expectRejected(
    client(h, "environment", local.id).save("local", [
      change("allowedDomains", null, ["example.org"]),
    ]),
    "local-environment",
  );
});

test("a ledger failure after the repository settings persist is reported as partial, not rejected", async () => {
  const { h, second, project } = await fixture();
  const fail = failLedgerUpdates(h, 1, (next) => next?.stage === "repository-saved");
  let saved: SettingsSaveSnapshot;
  try {
    saved = await client(h, "project", project.id).save("partial", [
      change("name", project.name, "renamed"),
      change("entryPort", null, 8080),
    ]);
  } finally {
    fail.mockRestore();
  }
  expect(saved.operation).toMatchObject({ state: "partial", stage: "repository-saved" });
  expect((await second.storage.getRepositoryConfig(project.id)).entryPort).toBe(8080);
  expect((await second.storage.getProject(project.id))?.name).toBe(project.name);
  const restarted = await h.restart();
  owners.push(restarted);
  const reopened = client(restarted, "project", project.id);
  expect((await reopened.read()).operation).toMatchObject({
    state: "partial",
    stage: "repository-saved",
  });
  // A reopened client resubmitting the stale base is told, not silently applied.
  expect((await reopened.save("stale", [change("entryPort", null, 9000)])).operation?.stage).toBe(
    "conflict",
  );
});

test("a failed first progress write never leaves the target busy", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id));
  const settings = change("agentSettings", null, { defaultAgent: "codex" });
  let fail = failLedgerUpdates(h, 1, (next) => next?.state === "running");
  try {
    const once = await client(h, "environment", env.id).save("once", [settings]);
    expect(once.operation).toMatchObject({ state: "failed", stage: "rejected" });
  } finally {
    fail.mockRestore();
  }
  // The progress write and its settlement both fail: the request is abandoned
  // by its live owner, and the next reader settles it.
  fail = failLedgerUpdates(h, 2);
  try {
    await expect(client(h, "environment", env.id).save("twice", [settings])).rejects.toThrow();
  } finally {
    fail.mockRestore();
  }
  const b = client(second, "environment", env.id);
  expect((await b.read()).operation).toMatchObject({ state: "failed", stage: "rejected" });
  expect((await b.save("after", [settings])).operation?.state).toBe("succeeded");
  expect((await second.storage.getEnvironment(env.id))?.agentSettings).toEqual({
    defaultAgent: "codex",
  });
});

test("an interrupted branch rename keeps its review warning across an unrelated save", async () => {
  const { h, second, project } = await fixture();
  const env = await h.storage.addEnvironment(createEnvironment(project.id));
  const a = client(h, "environment", env.id);
  const first = await a.save("first", [change("agentSettings", null, { defaultAgent: "codex" })]);
  // The owner died between the Git rename and the record, and a reader
  // settled it as interrupted.
  await h.storage.publicOperations.updatePublicOperation(first.operation!.operationId, (r) => ({
    ...r,
    state: "interrupted",
    generation: "dead",
    resolved: { ...r.resolved, ownerPid: fakePid(2) },
    stage: "renaming",
    result: {},
  }));
  const b = client(second, "environment", env.id);
  expect((await b.read()).operation).toMatchObject({ state: "interrupted", stage: "renaming" });
  const next = await b.save("agent-only", [
    change("agentSettings", { defaultAgent: "codex" }, null),
  ]);
  expect(next.operation).toMatchObject({ state: "partial", branch: "review" });
  const restarted = await h.restart();
  owners.push(restarted);
  expect((await client(restarted, "environment", env.id).read()).operation).toMatchObject({
    branch: "review",
  });
});

test("a branch retry renames the live branch once the original ref exists", async () => {
  const { h, second, project } = await fixture();
  const env = createEnvironment(project.id, { name: "before", environmentType: "local" });
  env.worktreePath = h.root + "/checkout";
  await h.storage.addEnvironment(env);
  const a = client(h, "environment", env.id);
  const saved = await a.save("rename", [change("name", "before", "after")]);
  expect(saved.operation).toMatchObject({ state: "partial", branch: "unconfirmed" });
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: h.root,
    });
  expect(git("init", "-q", "-b", env.branch, "checkout").exitCode).toBe(0);
  expect(git("-C", "checkout", "commit", "-q", "--allow-empty", "-m", "init").exitCode).toBe(0);
  const retried = await client(second, "environment", env.id).save(
    "retry",
    [],
    undefined,
    saved.operation!.operationId,
  );
  expect(retried.operation).toMatchObject({ state: "succeeded", branch: "applied" });
  const stored = (await second.storage.getEnvironment(env.id))!;
  expect(stored.name).toBe("after");
  expect(stored.branch).not.toBe(env.branch);
  expect(stored.branchRevision).toBe((env.branchRevision ?? 0) + 1);
  const head = git("-C", "checkout", "branch", "--show-current").stdout.toString().trim();
  expect(head).toBe(stored.branch);
  expect(retried.operation?.actions).not.toContain("retry-branch");
});

test("a stalled rename does not hold the environments lease", async () => {
  const { h, second, project } = await fixture();
  const env = createEnvironment(project.id, { name: "before", environmentType: "local" });
  env.worktreePath = h.root + "/missing";
  await h.storage.addEnvironment(env);
  const other = await h.storage.addEnvironment(createEnvironment(project.id, { name: "other" }));
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const siblings = h.storage.getEnvironmentsByProject.bind(h.storage);
  const stall = spyOn(h.storage, "getEnvironmentsByProject").mockImplementationOnce(async (id) => {
    entered.resolve();
    await release.promise;
    return siblings(id);
  });
  const rename = client(h, "environment", env.id).save("rename", [
    change("name", "before", "after"),
  ]);
  try {
    await entered.promise;
    // Another environment's write completes while the rename is stalled.
    expect((await second.storage.updateEnvironment(other.id, { name: "renamed" })).name).toBe(
      "renamed",
    );
  } finally {
    release.resolve();
    stall.mockRestore();
  }
  expect((await rename).operation?.branch).toBe("unconfirmed");
  expect((await second.storage.getEnvironment(env.id))?.name).toBe("after");
});
