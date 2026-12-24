import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
} from "@orkestrator/protocol/coordinator";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkUpstreamBeforeMessage,
  syncBeforeCoordinatorMessage,
} from "./coordinator/message-upstream.js";
import { ProjectGitService } from "./project-git-service.js";
import { runCommand } from "./shell.js";
import { createProject, StorageService } from "./storage/service.js";

// Real repositories and a fetch held open on purpose: slow tier by name.
setDefaultTimeout(30_000);

describe("fast-forwarding to the upstream already fetched", () => {
  let root: string;
  let checkout: string;
  let storage: StorageService;
  let projectId: string;
  let tip: string;
  let release: string;
  let publisher: string;

  const git = (args: string[], cwd = checkout) =>
    runCommand("git", args, { cwd, timeoutMs: 20_000 }).then((result) => result.stdout.trim());

  async function commit(cwd: string, file: string): Promise<void> {
    await fs.writeFile(path.join(cwd, file), `${file}\n`);
    await git(["add", file], cwd);
    await git(["commit", "-q", "-m", file], cwd);
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fetched-ff-"));
    checkout = path.join(root, "checkout");
    const remote = path.join(root, "remote.git");
    publisher = path.join(root, "publisher");
    await fs.mkdir(checkout);
    await git(["init", "-q", "-b", "main"]);
    for (const cwd of [checkout]) {
      await git(["config", "user.email", "test@example.invalid"], cwd);
      await git(["config", "user.name", "Test"], cwd);
    }
    await commit(checkout, "README.md");
    await git(["clone", "-q", "--bare", checkout, remote], root);
    await git(["remote", "add", "origin", remote]);
    await git(["fetch", "-q", "origin"]);
    await git(["branch", "-q", "--set-upstream-to", "origin/main", "main"]);
    // Two commits land upstream and are fetched, as in the incident: the
    // checkout is behind refs it already has.
    await git(["clone", "-q", remote, publisher], root);
    await git(["config", "user.email", "publisher@example.invalid"], publisher);
    await git(["config", "user.name", "Publisher"], publisher);
    await commit(publisher, "one.txt");
    await commit(publisher, "two.txt");
    await git(["push", "-q"], publisher);
    await git(["fetch", "-q", "origin"]);
    tip = await git(["rev-parse", "origin/main"]);
    // From here the remote hangs until the test releases it: a stand-in for an
    // SSH login that takes tens of seconds.
    release = path.join(root, "release");
    const ssh = path.join(root, "slow-ssh.sh");
    await fs.writeFile(
      ssh,
      `#!/bin/sh\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\nif [ "$(cat '${release}')" = success ]; then exec git-upload-pack '${remote}'; fi\nexit 1\n`,
      { mode: 0o755 },
    );
    await git(["config", "core.sshCommand", ssh]);
    await git(["config", "ssh.variant", "simple"]);
    await git(["remote", "set-url", "origin", "ssh://git@slow.invalid/repo.git"]);

    storage = new StorageService(path.join(root, "data"));
    await storage.init();
    projectId = (await storage.addProject(createProject(remote, checkout))).id;
    const now = new Date().toISOString();
    await storage.coordinators.mutateCoordinatorWorkspace(projectId, () => ({
      version: COORDINATOR_WORKSPACE_VERSION,
      id: "coordinator-1",
      projectId,
      executionPolicy: COORDINATOR_EXECUTION_POLICY,
      lifecycleState: "ready",
      conversations: [],
      selectedConversationId: null,
      repositoryContextRevision: 0,
      createdAt: now,
      updatedAt: now,
    }));
  });

  afterEach(async () => {
    await fs.writeFile(release, "");
    storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  test.each(["failure", "success"])(
    "a late fetch %s preserves the merged snapshot",
    async (mode) => {
      const service = new ProjectGitService(storage);
      const before = await git(["rev-parse", "HEAD"]);
      // The slow fetch stays in flight while the checkout is merged locally.
      const late = service.fetch(projectId, true);
      let lateSettled = false;
      void late.finally(() => {
        lateSettled = true;
      });
      const check = await checkUpstreamBeforeMessage(service, projectId, { timeoutMs: 50 });
      // Answered past the bound, not by a fetch that failed fast.
      expect(lateSettled).toBe(false);
      expect(check).toMatchObject({
        offer: false,
        reason: "fast-forwarded",
        status: { headCommit: tip, behind: 0, ahead: 0 },
      });
      expect(await git(["rev-parse", "HEAD"])).toBe(tip);

      expect((await service.fastForwardToFetchedUpstream(projectId)).outcome).toBe("not-behind");
      const merged = (await storage.coordinators.getCoordinatorWorkspace(projectId))!;
      expect(merged.repositoryStatus).toMatchObject({
        headCommit: tip,
        behind: 0,
        operationState: "fetching",
      });
      expect(merged.repositoryContextEvents).toHaveLength(1);
      expect(merged.repositoryContextEvents![0]).toMatchObject({
        previousHeadCommit: before,
        headCommit: tip,
        source: "upstream",
      });
      // The late fetch publishes metadata without reversing the merged context.
      await fs.writeFile(release, mode);
      expect((await late).remoteState).toBe(mode === "success" ? "fresh" : "stale");
      const settled = (await storage.coordinators.getCoordinatorWorkspace(projectId))!;
      expect(settled.repositoryStatus).toMatchObject({
        headCommit: tip,
        behind: 0,
        operationState: "idle",
      });
      expect(settled.repositoryStatus!.revision).toBeGreaterThan(merged.repositoryStatus!.revision);
      expect(settled.repositoryStatus!.lastError?.operation ?? null).toBe(
        mode === "failure" ? "fetch" : null,
      );
      expect(settled.repositoryContextRevision).toBe(merged.repositoryContextRevision);
      expect(settled.repositoryContextEvents).toEqual(merged.repositoryContextEvents);
      expect(await git(["rev-parse", "HEAD"])).toBe(tip);
      expect(await git(["rev-list", "--count", `${before}..HEAD`])).toBe("2");
      expect((await git(["reflog", "--format=%gs", "-n", "5"])).split("\n")[0]).toMatch(
        /^merge [0-9a-f]+: Fast-forward$/,
      );
    },
  );

  test("a message sync past the bound moves HEAD once; a turn started during the late fetch keeps it", async () => {
    const service = new ProjectGitService(storage);
    const before = await git(["rev-parse", "HEAD"]);
    const sync = await syncBeforeCoordinatorMessage(service, projectId, 50);
    expect(sync).toMatchObject({ outcome: "fast-forwarded", fetch: "timed-out" });
    expect(await git(["rev-parse", "HEAD"])).toBe(tip);
    // The message's turn starts while the fetch is still held open, and a
    // further commit lands upstream for that fetch to bring in.
    const admitted = await service.beginTurnAfterMergeSync(projectId);
    await commit(publisher, "three.txt");
    await git(["push", "-q"], publisher);
    const newest = await git(["rev-parse", "HEAD"], publisher);
    await fs.writeFile(release, "success");
    const deadline = Date.now() + 20_000;
    for (;;) {
      const status = (await storage.coordinators.getCoordinatorWorkspace(projectId))!
        .repositoryStatus!;
      if (status.operationState === "idle" && status.upstreamCommit === newest) break;
      if (Date.now() > deadline) throw new Error("The late fetch never settled");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // The late result is metadata only: under the turn nothing moves HEAD.
    expect(await git(["rev-parse", "HEAD"])).toBe(tip);
    expect(await git(["rev-parse", "origin/main"])).toBe(newest);
    expect(await git(["rev-list", "--count", `${before}..HEAD`])).toBe("2");
    admitted();
  });

  test("turn admission waits for the local fast-forward", async () => {
    const service = new ProjectGitService(storage);
    const merging = service.fastForwardToFetchedUpstream(projectId);
    expect(await service.fastForwardToFetchedUpstream(projectId)).toEqual({
      outcome: "busy",
      status: null,
    });
    const admitted = await service.beginTurnAfterMergeSync(projectId);
    expect(await git(["rev-parse", "HEAD"])).toBe(tip);
    admitted();
    expect((await merging).outcome).toBe("fast-forwarded");
  });

  test("a failed fast-forward persists its error and releases the mutation claim", async () => {
    const service = new ProjectGitService(storage);
    const head = await git(["rev-parse", "HEAD"]);
    const lock = path.join(checkout, ".git", "index.lock");
    await fs.writeFile(lock, "");
    await expect(service.fastForwardToFetchedUpstream(projectId)).rejects.toThrow();
    const workspace = (await storage.coordinators.getCoordinatorWorkspace(projectId))!;
    expect(workspace.repositoryStatus).toMatchObject({
      headCommit: head,
      behind: 2,
      operationState: "idle",
      lastError: { operation: "sync" },
    });
    await fs.unlink(lock);
    expect((await service.fastForwardToFetchedUpstream(projectId)).outcome).toBe("fast-forwarded");
    expect(
      (await storage.coordinators.getCoordinatorWorkspace(projectId))!.repositoryStatus!.lastError,
    ).toBeNull();
  });

  test("a failed update stays explained through later fetches until the checkout catches up", async () => {
    const service = new ProjectGitService(storage);
    const lock = path.join(checkout, ".git", "index.lock");
    await fs.writeFile(lock, "");
    const left = Date.parse("2026-12-22T12:47:35Z") / 1000;
    await fs.utimes(lock, left, left);
    await fs.writeFile(release, "success");

    const failure = await service.sync(projectId).then(
      () => null,
      (error: Error) => error.message,
    );
    expect(failure).toContain("left since 2026-12-22 12:47 UTC");
    expect(failure).toContain("index.lock");
    // The success this used to hide behind: the fetch works, the update does not.
    for (const intent of ["background", "manual"] as const) {
      expect(await service.fetch(projectId, true, intent)).toMatchObject({
        remoteState: "fresh",
        behind: 2,
        lastError: { operation: "sync", message: failure, stderr: failure },
      });
    }

    // Caught up outside Orkestrator: a plain status read drops the old failure.
    await fs.unlink(lock);
    await git(["merge", "-q", "--ff-only", "origin/main"]);
    expect(await service.status(projectId)).toMatchObject({ behind: 0, lastError: null });
  });

  test("leaves an uncommitted, diverged or busy checkout alone", async () => {
    const service = new ProjectGitService(storage);
    const head = await git(["rev-parse", "HEAD"]);

    await fs.writeFile(path.join(checkout, "notes.txt"), "draft\n");
    expect(await checkUpstreamBeforeMessage(service, projectId, { timeoutMs: 50 })).toMatchObject({
      offer: false,
      reason: "blocked",
    });
    expect(await git(["rev-parse", "HEAD"])).toBe(head);
    expect(
      (await storage.coordinators.getCoordinatorWorkspace(projectId))!.repositoryStatus!
        .operationState,
    ).toBe("fetching");
    // Let the check's late fetch end before the checkout changes under it.
    await fs.writeFile(release, "");
    await service.fetch(projectId);

    await git(["add", "notes.txt"]);
    await git(["commit", "-q", "-m", "local"]);
    const local = await git(["rev-parse", "HEAD"]);
    expect((await service.fastForwardToFetchedUpstream(projectId)).outcome).toBe("blocked");
    expect(await git(["rev-parse", "HEAD"])).toBe(local);

    await git(["reset", "-q", "--hard", head]);
    const running = new ProjectGitService(storage, async () => true);
    expect(await running.fastForwardToFetchedUpstream(projectId)).toEqual({
      outcome: "busy",
      status: null,
    });
    expect(await checkUpstreamBeforeMessage(running, projectId, { timeoutMs: 50 })).toEqual({
      offer: false,
      reason: "turn-running",
      status: null,
    });
    expect(await git(["rev-parse", "HEAD"])).toBe(head);
  });
});
