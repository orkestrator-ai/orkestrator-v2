import { test, afterEach, expect, spyOn } from "bun:test";
import type { SettingsSaveSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { createProject, createEnvironment } from "../storage/index.js";
import { createPublicApiHarness, type PublicApiHarness } from "./test-support.js";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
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
