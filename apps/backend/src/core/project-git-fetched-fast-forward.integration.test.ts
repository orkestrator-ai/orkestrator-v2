import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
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
import * as shell from "./shell.js";
import { createProject, StorageService } from "./storage/service.js";
import { shellWord, waitForFileScript } from "../../../../tests/helpers/fake-script-wait.js";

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
    shell
      .runCommand("git", args, { cwd, timeoutMs: 20_000 })
      .then((result) => result.stdout.trim());

  const indexLock = () => path.join(checkout, ".git", "index.lock");
  const lockedSince = async (at: number) => {
    await fs.writeFile(indexLock(), "");
    await fs.utimes(indexLock(), at / 1000, at / 1000);
  };
  const failureOf = (operation: Promise<unknown>) =>
    operation.then(
      () => null,
      (error: Error) => error.message,
    );

  /** Runs `action` while Git calls that `matches` accepts fail. */
  async function whileGitFails<T>(
    matches: (args: string[]) => boolean,
    action: () => Promise<T>,
  ): Promise<T> {
    const original = shell.runCommand;
    const command = spyOn(shell, "runCommand").mockImplementation(
      async (executable, args = [], options) => {
        if (matches(args)) throw new shell.CommandFailedError("injected failure");
        return original(executable, args, options);
      },
    );
    try {
      return await action();
    } finally {
      command.mockRestore();
    }
  }

  async function commit(cwd: string, file: string): Promise<void> {
    await fs.writeFile(path.join(cwd, file), `${file}\n`);
    await git(["add", file], cwd);
    await git(["commit", "-q", "-m", file], cwd);
  }

  /** Ends the wait of the slow remote, which reads the file as soon as it is there. */
  async function releaseWith(mode: string) {
    await fs.writeFile(`${release}.tmp`, mode);
    await fs.rename(`${release}.tmp`, release);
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
      `#!/bin/sh\n${waitForFileScript(shellWord(release))}\nif [ "$(cat ${shellWord(release)})" = success ]; then exec git-upload-pack ${shellWord(remote)}; fi\nexit 1\n`,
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
      await releaseWith(mode);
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
    await releaseWith("success");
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
    await lockedSince(Date.parse("2026-12-22T12:47:35Z"));
    await releaseWith("success");

    const failure = await failureOf(service.sync(projectId));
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
    await fs.unlink(indexLock());
    await git(["merge", "-q", "--ff-only", "origin/main"]);
    expect(await service.status(projectId)).toMatchObject({ behind: 0, lastError: null });
  });

  test("an unknown behind count keeps a failed update's reason", async () => {
    const service = new ProjectGitService(storage);
    await lockedSince(Date.now());
    const failure = await failureOf(service.fastForwardToFetchedUpstream(projectId));
    const retained = { operation: "sync", message: failure };

    const unread = await whileGitFails(
      (args) => args.includes("--symbolic-full-name"),
      () => service.status(projectId),
    );
    expect(unread).toMatchObject({ behind: null, lastError: retained });
    await git(["branch", "-q", "--unset-upstream"]);
    expect(await service.status(projectId)).toMatchObject({ behind: null, lastError: retained });
    await git(["branch", "-q", "--set-upstream-to", "origin/main"]);
    expect(await service.status(projectId)).toMatchObject({ behind: 2, lastError: retained });
  });

  test("a failure recorded with an unknown count clears at a confirmed zero", async () => {
    const service = new ProjectGitService(storage);
    await git(["branch", "-q", "--unset-upstream"]);
    await expect(service.sync(projectId)).rejects.toThrow("tracking branch");
    expect(await service.status(projectId)).toMatchObject({
      behind: null,
      lastError: { operation: "sync" },
    });
    await git(["merge", "-q", "--ff-only", "origin/main"]);
    await git(["branch", "-q", "--set-upstream-to", "origin/main"]);
    expect(await service.status(projectId)).toMatchObject({ behind: 0, lastError: null });
  });

  test("a zero that predates the failure clears it only after a fetch confirms it", async () => {
    const service = new ProjectGitService(storage);
    await git(["merge", "-q", "--ff-only", "origin/main"]);
    await fs.writeFile(release, "failure");
    await expect(service.sync(projectId)).rejects.toThrow();
    // The remote was never reached, so "0 behind" is only the last known count.
    expect(await service.status(projectId)).toMatchObject({
      behind: 0,
      lastError: { operation: "sync" },
    });
    await releaseWith("success");
    expect(await service.fetch(projectId, true)).toMatchObject({ behind: 0, lastError: null });
  });

  test("a failed fetch hides a failed update's reason only until a fetch succeeds", async () => {
    const service = new ProjectGitService(storage);
    await lockedSince(Date.now());
    const failure = await failureOf(service.fastForwardToFetchedUpstream(projectId));
    await fs.writeFile(release, "failure");
    expect(await service.fetch(projectId, true)).toMatchObject({
      remoteState: "stale",
      lastError: { operation: "fetch" },
    });
    expect((await service.status(projectId)).lastError?.operation).toBe("fetch");
    await releaseWith("success");
    expect(await service.fetch(projectId, true)).toMatchObject({
      behind: 2,
      lastError: { operation: "sync", message: failure },
    });
  });

  test("an update that fails during a fetch stays explained when that fetch succeeds", async () => {
    const service = new ProjectGitService(storage);
    const fetching = service.fetch(projectId, true);
    // The status published before the network I/O: the fetch now waits for the remote.
    while (
      (await storage.coordinators.getCoordinatorWorkspace(projectId))!.repositoryStatus
        ?.operationState !== "fetching"
    )
      await new Promise<void>((resolve) => setImmediate(resolve));
    await lockedSince(Date.now());
    const failure = await failureOf(service.fastForwardToFetchedUpstream(projectId));
    expect(failure).toContain("index.lock");
    await releaseWith("success");
    expect(await fetching).toMatchObject({
      remoteState: "fresh",
      behind: 2,
      lastError: { operation: "sync", message: failure },
    });
  });

  test("a failed update does not follow the checkout to another branch that is behind", async () => {
    const service = new ProjectGitService(storage);
    await lockedSince(Date.now());
    await failureOf(service.fastForwardToFetchedUpstream(projectId));
    await fs.unlink(indexLock());
    await git(["switch", "-q", "-c", "second"]);
    await git(["branch", "-q", "--set-upstream-to", "origin/main"]);
    expect(await service.status(projectId)).toMatchObject({
      branch: "second",
      behind: 2,
      lastError: null,
    });
  });

  test("a retained lock's advice follows the lock as it ages and goes", async () => {
    const service = new ProjectGitService(storage);
    await lockedSince(Date.now());
    expect(await failureOf(service.fastForwardToFetchedUpstream(projectId))).toContain(
      "Another Git process is using this checkout",
    );
    await releaseWith("success");
    await lockedSince(Date.now() - 11 * 60_000);
    for (const read of [() => service.status(projectId), () => service.fetch(projectId, true)]) {
      const { lastError } = await read();
      expect(lastError?.message).toContain("delete the file and try again");
      expect(lastError?.stderr).toBe(lastError!.message);
    }
    await fs.unlink(indexLock());
    for (const read of [() => service.status(projectId), () => service.fetch(projectId, true)]) {
      const { behind, lastError } = await read();
      expect(behind).toBe(2);
      expect(lastError?.message).toContain("is gone now");
      expect(lastError?.message).not.toContain("delete");
    }
  });

  test("a locked checkout is explained the same way for every operation and locale", async () => {
    const service = new ProjectGitService(storage);
    await git(["branch", "other", "origin/main"]);
    await lockedSince(Date.now() - 11 * 60_000);
    await releaseWith("success");
    const locale = { LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
    Object.assign(process.env, { LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" });
    const original = shell.runCommand;
    const environments = new Map<string, NodeJS.ProcessEnv | undefined>();
    const command = spyOn(shell, "runCommand").mockImplementation(
      async (executable, args = [], options) => {
        const changing = ["merge", "switch", "pull"].find((name) => args.includes(name));
        if (changing) environments.set(changing, options?.env);
        return original(executable, args, options);
      },
    );
    try {
      for (const operation of [
        () => service.fastForwardToFetchedUpstream(projectId),
        () => service.switchBranch(projectId, "refs/heads/other"),
        () => service.sync(projectId),
      ]) {
        const failure = await failureOf(operation());
        expect(failure).toContain("delete the file and try again");
        expect(failure).not.toContain("sync");
      }
    } finally {
      command.mockRestore();
      for (const [name, value] of Object.entries(locale)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect([...environments.keys()].sort()).toEqual(["merge", "pull", "switch"]);
    for (const env of environments.values()) {
      expect(env).toMatchObject({ LC_ALL: "C.UTF-8", LANGUAGE: "" });
    }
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
