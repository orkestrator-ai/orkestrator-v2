import { afterEach, describe, expect, test, mock, spyOn, setDefaultTimeout } from "bun:test";
import { DEFAULT_TEST_TIMEOUT_MS } from "../../../../../tests/default-test-timeout.js";
import { promises as fs } from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { reconcileContainerDelegationBase } from "../commands/environment.js";
import { enableGitScanCaches, getLocalGitStatusDetailed } from "../commands/files.js";
import {
  SCRATCH_COMMIT_AUTHOR,
  SCRATCH_COMMIT_EMAIL,
  SCRATCH_COMMIT_SUBJECT,
  isResumableScratchRepository,
} from "../commands/projects.js";
import {
  GIT_FSMONITOR_DISABLED_ARGS,
  HARDENED_GIT_CONFIG,
  removeLegacyWorktreeFsmonitor,
  resetLegacyFsmonitorMigrationsForTests,
  LOCK_FREE_GIT_READ_ARGS,
  retryGitWithoutFsmonitorOnTimeout,
  runGitWithFsmonitorFallback,
  stopGitFsmonitorDaemon,
} from "./fsmonitor.js";
import { CommandFailedError, runCommand } from "../shell.js";
import * as shell from "../shell.js";
import { StorageService, createProject } from "../storage/service.js";
import { ProjectGitService } from "../project-git-service.js";
import { listRootChanges } from "../root-changes.js";
import { readWorktreeStatus } from "../workspace-code-rewind.js";

// Most cases build a repository with a linked worktree and scan it with real
// Git, and on macOS start or stop a real fsmonitor daemon. The commands carry
// their own 10–30 s deadlines; under Bun's generic five-second test budget a
// saturated macOS aggregate cut cases off mid-scan (flake case 1253), and the
// Git child then rejected between tests. On macOS the owner takes 8–18 s alone.
// The shared preload's hang watchdog (tests/default-test-timeout.ts, 60 s)
// bounds each case; no smaller per-file budget is set here.
// The file sets the same budget itself: in a run without `--parallel`/`--isolate`
// Bun applies a preload's setDefaultTimeout to the first test file only.
setDefaultTimeout(DEFAULT_TEST_TIMEOUT_MS);

const tempDirectories: string[] = [];

/**
 * Whether this git ships the builtin daemon. It is a build feature, not a
 * platform one: macOS and Windows have had it since 2.36, and Linux builds
 * have it too (git 2.56.0 on Linux reports it).
 */
const daemonSupported = (
  await runCommand("git", ["version", "--build-options"], { timeoutMs: 10_000 })
).stdout.includes("feature: fsmonitor--daemon");

afterEach(async () => {
  mock.restore();
  resetLegacyFsmonitorMigrationsForTests();
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function git(cwd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return (await runCommand("git", ["-C", cwd, ...args], { timeoutMs })).stdout.trim();
}

async function readConfig(file: string, key: string): Promise<string> {
  return runCommand("git", ["config", "--file", file, "--get", key], { timeoutMs: 10_000 }).then(
    (result) => result.stdout.trim(),
    () => "",
  );
}

/** Whether the checkout's fsmonitor daemon reports watching before `timeoutMs` passes. */
async function daemonWatchingWithin(cwd: string, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return false;
    const answer = await git(cwd, ["fsmonitor--daemon", "status"], remaining).catch(() => "");
    const afterProbe = Math.floor(deadline - performance.now());
    if (afterProbe <= 0) return false;
    if (answer.includes("is watching")) return true;
    await Bun.sleep(Math.min(100, afterProbe));
  }
}

/** A repository with one commit and one linked worktree. */
async function createRepositoryWithWorktree(): Promise<{ project: string; worktree: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fsmonitor-"));
  tempDirectories.push(root);
  const project = path.join(root, "project");
  const worktree = path.join(root, "worktree");
  await runCommand("git", ["init", "-q", "-b", "main", project]);
  await git(project, ["config", "user.name", "Orkestrator Test"]);
  await git(project, ["config", "user.email", "test@example.invalid"]);
  await git(project, ["commit", "-q", "--allow-empty", "-m", "initial"]);
  await git(project, ["worktree", "add", "-q", "-b", "feature", worktree]);
  return { project, worktree };
}

describe("git fsmonitor", () => {
  test("a final daemon probe receives only the time left in the poll", async () => {
    let now = 29_900;
    spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockImplementation(() => now);
    const command = spyOn(shell, "runCommand").mockImplementation(async () => {
      now = 30_000;
      throw new CommandFailedError("probe timed out", { timedOut: true });
    });
    expect(await daemonWatchingWithin("/fixture", 30_000)).toBe(false);
    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith("git", ["-C", "/fixture", "fsmonitor--daemon", "status"], {
      timeoutMs: 100,
    });
  });

  test("fixture repositories inherit fsmonitor off from the test preload", async () => {
    const { worktree } = await createRepositoryWithWorktree();

    await expect(git(worktree, ["config", "--get", "core.fsmonitor"])).resolves.toBe("false");
  });

  test("scan caches turn on the untracked cache and never fsmonitor", async () => {
    const { project, worktree } = await createRepositoryWithWorktree();

    await enableGitScanCaches(worktree);

    const worktreeConfig = await git(worktree, ["rev-parse", "--git-path", "config.worktree"]);
    const configFile = path.resolve(worktree, worktreeConfig);
    await expect(readConfig(configFile, "core.untrackedCache")).resolves.toBe("true");
    await expect(readConfig(configFile, "core.fsmonitor")).resolves.toBe("");
    await expect(readConfig(path.join(project, ".git", "config"), "core.fsmonitor")).resolves.toBe(
      "",
    );
  });

  test("removes the fsmonitor setting an older version wrote to a linked worktree", async () => {
    const { project, worktree } = await createRepositoryWithWorktree();
    await git(worktree, ["config", "extensions.worktreeConfig", "true"]);
    await git(worktree, ["config", "--worktree", "core.untrackedCache", "true"]);
    await git(worktree, ["config", "--worktree", "core.fsmonitor", "true"]);
    // The user's own shared setting is not ours to change.
    await git(project, ["config", "core.fsmonitor", "true"]);

    await removeLegacyWorktreeFsmonitor(worktree, true);

    const configFile = path.join(project, ".git", "worktrees", "worktree", "config.worktree");
    await expect(readConfig(configFile, "core.fsmonitor")).resolves.toBe("");
    await expect(readConfig(configFile, "core.untrackedCache")).resolves.toBe("true");
    await expect(readConfig(path.join(project, ".git", "config"), "core.fsmonitor")).resolves.toBe(
      "true",
    );
  });

  test("leaves a main checkout and a user's own value alone", async () => {
    const { project, worktree } = await createRepositoryWithWorktree();
    await git(project, ["config", "extensions.worktreeConfig", "true"]);
    await git(project, ["config", "--worktree", "core.fsmonitor", "true"]);
    await git(worktree, ["config", "--worktree", "core.fsmonitor", "false"]);

    await removeLegacyWorktreeFsmonitor(project, true);
    await removeLegacyWorktreeFsmonitor(worktree, true);

    await expect(
      readConfig(path.join(project, ".git", "config.worktree"), "core.fsmonitor"),
    ).resolves.toBe("true");
    await expect(
      readConfig(
        path.join(project, ".git", "worktrees", "worktree", "config.worktree"),
        "core.fsmonitor",
      ),
    ).resolves.toBe("false");
  });

  test("does not touch the shared config when per-worktree config is off", async () => {
    const { project, worktree } = await createRepositoryWithWorktree();
    await git(project, ["config", "core.fsmonitor", "true"]);

    await removeLegacyWorktreeFsmonitor(worktree, true);

    await expect(readConfig(path.join(project, ".git", "config"), "core.fsmonitor")).resolves.toBe(
      "true",
    );
  });

  test("a linked project-home scan preserves the user's setting and daemon", async () => {
    const { project, worktree } = await createRepositoryWithWorktree();
    await git(worktree, ["config", "extensions.worktreeConfig", "true"]);
    await git(worktree, ["config", "--worktree", "core.fsmonitor", "true"]);
    if (daemonSupported) await git(worktree, ["fsmonitor--daemon", "start"]);
    const original = shell.runCommand;
    const calls: string[][] = [];
    spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
      calls.push(args);
      return original(command, args, options);
    });
    try {
      await getLocalGitStatusDetailed(worktree, "main", true, {
        ensureFetched: async () => undefined,
      });
      await expect(
        readConfig(path.join(project, ".git/worktrees/worktree/config.worktree"), "core.fsmonitor"),
      ).resolves.toBe("true");
      expect(calls.some((args) => args.includes("stop"))).toBe(false);
      if (daemonSupported) {
        await expect(git(worktree, ["fsmonitor--daemon", "status"])).resolves.toContain(
          "is watching",
        );
      }
    } finally {
      await stopGitFsmonitorDaemon(worktree);
    }
  });

  test("migration stops the daemon and concurrent/later scans migrate only once", async () => {
    const { worktree } = await createRepositoryWithWorktree();
    await git(worktree, ["config", "extensions.worktreeConfig", "true"]);
    await git(worktree, ["config", "--worktree", "core.fsmonitor", "true"]);
    if (daemonSupported) await git(worktree, ["fsmonitor--daemon", "start"]);
    const original = shell.runCommand;
    const calls: string[][] = [];
    spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
      calls.push(args);
      return original(command, args, options);
    });
    try {
      const first = removeLegacyWorktreeFsmonitor(worktree, true);
      expect(removeLegacyWorktreeFsmonitor(worktree, true)).toBe(first);
      await first;
      await removeLegacyWorktreeFsmonitor(worktree, true);
      expect(calls.filter((args) => args.includes("rev-parse"))).toHaveLength(1);
      expect(calls.filter((args) => args.includes("stop"))).toHaveLength(1);
      if (daemonSupported) {
        await expect(git(worktree, ["fsmonitor--daemon", "status"])).rejects.toThrow();
      }
    } finally {
      await stopGitFsmonitorDaemon(worktree);
    }
  });

  for (const failingArgument of ["rev-parse", "--get", "--unset"]) {
    test(`a scan retries migration after a transient ${failingArgument} failure`, async () => {
      const { project, worktree } = await createRepositoryWithWorktree();
      await git(worktree, ["config", "extensions.worktreeConfig", "true"]);
      await git(worktree, ["config", "--worktree", "core.fsmonitor", "true"]);
      const original = shell.runCommand;
      let attempts = 0;
      spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
        if (
          args.includes(failingArgument) &&
          (failingArgument !== "rev-parse" || args.includes("--git-common-dir")) &&
          attempts++ === 0
        ) {
          throw new CommandFailedError("transient config failure", { exitCode: 128 });
        }
        return original(command, args, options);
      });
      const scan = () =>
        getLocalGitStatusDetailed(
          worktree,
          "main",
          true,
          {
            ensureFetched: async () => undefined,
          },
          true,
        );
      await scan();
      const config = path.join(project, ".git/worktrees/worktree/config.worktree");
      await expect(readConfig(config, "core.fsmonitor")).resolves.toBe("true");
      await scan();
      await expect(readConfig(config, "core.fsmonitor")).resolves.toBe("");
      expect(attempts).toBeGreaterThanOrEqual(2);
    });
  }

  test("local status scans never consult fsmonitor, so need no retry without it", async () => {
    const { worktree } = await createRepositoryWithWorktree();
    await fs.writeFile(path.join(worktree, "new.txt"), "new\n");
    const original = shell.runCommand;
    const reads: string[][] = [];
    spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
      if (args.includes("diff") || args.includes("status")) {
        reads.push(args);
        if (!args.includes("core.fsmonitor=false")) {
          throw new CommandFailedError("hung fsmonitor", { timedOut: true });
        }
      }
      return original(command, args, options);
    });
    const status = await getLocalGitStatusDetailed(worktree, "main", true, {
      ensureFetched: async () => undefined,
    });
    expect(status.changes).toMatchObject([{ path: "new.txt", status: "?" }]);
    expect(reads).toHaveLength(2);
    for (const args of reads) {
      expect(args.slice(0, HARDENED_GIT_CONFIG.length)).toEqual([...HARDENED_GIT_CONFIG]);
    }
  });

  test.skipIf(!daemonSupported)(
    "project-home status auto-starts and preserves the configured daemon",
    async () => {
      const { project } = await createRepositoryWithWorktree();
      const data = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fsmonitor-auto-"));
      tempDirectories.push(data);
      const storage = new StorageService(data);
      await storage.init();
      const record = await storage.addProject(createProject("remote", project));
      await git(project, ["config", "core.fsmonitor", "true"]);
      // Each working-tree status read the service makes, and how it ended.
      // Only a timeout on the first porcelain read triggers its fsmonitor-off
      // fallback; report that deadline if the daemon never watches (case 1253).
      const statusReads: Array<{ fsmonitorDisabled: boolean; timedOut: boolean }> = [];
      const original = shell.runCommand;
      let sawPorcelainRead = false;
      let porcelainTimeout: string | undefined;
      spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
        if (!args.includes("status") || args.includes("fsmonitor--daemon")) {
          return original(command, args, options);
        }
        const firstPorcelainRead =
          !sawPorcelainRead && command === "git" && args.includes("--porcelain=v2");
        if (firstPorcelainRead) sawPorcelainRead = true;
        const read = { fsmonitorDisabled: args.includes("core.fsmonitor=false"), timedOut: false };
        statusReads.push(read);
        try {
          return await original(command, args, options);
        } catch (error) {
          read.timedOut = error instanceof CommandFailedError && error.timedOut;
          if (
            firstPorcelainRead &&
            error instanceof CommandFailedError &&
            error.timedOut &&
            !error.outputCloseTimedOut
          ) {
            porcelainTimeout = `Initial porcelain status timed out after ${options?.timeoutMs} ms and retried with fsmonitor off`;
          }
          throw error;
        }
      });
      try {
        await expect(git(project, ["fsmonitor--daemon", "status"])).rejects.toThrow();
        const status = await new ProjectGitService(storage).status(record.id);
        expect(status.branch).toBe("main");
        // The user's checkout keeps its daemon: the first read consults it.
        expect(statusReads[0]).toMatchObject({ fsmonitorDisabled: false });
        const windowMs = 30_000;
        let enabledRead: Promise<string> | undefined;
        if (porcelainTimeout) {
          // The service's 10 s deadline can kill Git before the daemon it is
          // starting detaches, and on a loaded host every later enabled read
          // can lose it the same way (case 1253). The service's part is the
          // fallback (checked here) and restoring fsmonitor on the next read,
          // which the toolbar test below checks deterministically, through
          // two lost starts in a row. Whether Git itself starts the daemon
          // the preserved setting names is then checked without the service
          // deadline: one enabled read, bounded by this test's window.
          expect(statusReads[1]).toEqual({ fsmonitorDisabled: true, timedOut: false });
          enabledRead = runCommand("git", ["-C", project, "status", "--porcelain=v2"], {
            timeoutMs: windowMs,
          }).then(
            () => "; an enabled read without the service deadline then completed",
            (error: unknown) =>
              `; an enabled read without the service deadline then failed (${error instanceof CommandFailedError && error.timedOut ? "timed out" : "error"})`,
          );
        }
        // Git can start the daemon and then block waiting for a filesystem
        // event. Observe readiness during the read: if it takes the entire
        // window, a sequential check never even probes the daemon (1253).
        // Join both operations before cleanup, including on timeout.
        const [watching, readOutcome] = await Promise.all([
          daemonWatchingWithin(project, windowMs),
          enabledRead,
        ]);
        if (!watching) {
          throw new Error(
            `fsmonitor daemon did not report watching within 30 s of status; ${porcelainTimeout ?? "initial porcelain status read did not time out"}${readOutcome ?? ""}; status reads: ${JSON.stringify(statusReads)}`,
          );
        }
        await expect(
          readConfig(path.join(project, ".git", "config"), "core.fsmonitor"),
        ).resolves.toBe("true");
      } finally {
        await stopGitFsmonitorDaemon(project);
      }
    },
  );

  test("project-home toolbar status retries a timeout with fsmonitor disabled", async () => {
    const { project } = await createRepositoryWithWorktree();
    const data = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fsmonitor-data-"));
    tempDirectories.push(data);
    const storage = new StorageService(data);
    await storage.init();
    const record = await storage.addProject(createProject("remote", project));
    const original = shell.runCommand;
    const calls: string[][] = [];
    // The first two reads that consult fsmonitor time out, as two lost daemon
    // starts in a row on a loaded host would (case 1253); later ones succeed.
    let enabledTimeouts = 2;
    spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
      if (args.includes("status")) {
        calls.push(args);
        if (!args.includes("core.fsmonitor=false") && enabledTimeouts-- > 0) {
          throw new CommandFailedError("timeout", { timedOut: true });
        }
      }
      return original(command, args, options);
    });
    const service = new ProjectGitService(storage);
    const status = await service.status(record.id);
    expect(status.branch).toBe("main");
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("core.fsmonitor=false");
    expect(calls[1]).toEqual([...GIT_FSMONITOR_DISABLED_ARGS, ...calls[0]!]);

    // Disabling fsmonitor is scoped to the retry: the next refresh consults
    // it again, and a second lost start falls back again with fresh results.
    await fs.writeFile(path.join(project, "after-timeout.txt"), "new\n");
    const second = await service.status(record.id);
    expect(second).toMatchObject({ branch: "main", untrackedChanges: 1, lastError: null });
    expect(calls).toHaveLength(4);
    expect(calls[2]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[1]);

    // After repeated lost starts the following refresh still consults
    // fsmonitor, and now completes with it.
    await fs.writeFile(path.join(project, "after-second-timeout.txt"), "new\n");
    const third = await service.status(record.id);
    expect(third).toMatchObject({ branch: "main", untrackedChanges: 2, lastError: null });
    expect(calls).toHaveLength(5);
    expect(calls[4]).toEqual(calls[0]);
  });

  test("a failed second read is returned without another retry", async () => {
    const failure = new CommandFailedError("second timeout", { timedOut: true });
    let calls = 0;
    await expect(
      retryGitWithoutFsmonitorOnTimeout(["status"], async () => {
        calls++;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(calls).toBe(2);
  });

  test("cancellation does not start a fallback read", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const run = spyOn(shell, "runCommand").mockImplementation(async () => {
      controller.abort(reason);
      throw new CommandFailedError("cancelled", { timedOut: true });
    });
    await expect(
      runGitWithFsmonitorFallback(["status"], { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("stopping a daemon that is not running is a quiet no-op", async () => {
    const { worktree } = await createRepositoryWithWorktree();
    const calls: string[][] = [];

    await expect(
      stopGitFsmonitorDaemon(worktree, async (command, args, options) => {
        calls.push([command, ...args]);
        return runCommand(command, args, options);
      }),
    ).resolves.toBeUndefined();
    await expect(stopGitFsmonitorDaemon(path.join(worktree, "missing"))).resolves.toBeUndefined();

    // The stop request itself must not be able to start a daemon.
    expect(calls).toEqual([
      ["git", "-C", worktree, ...GIT_FSMONITOR_DISABLED_ARGS, "fsmonitor--daemon", "stop"],
    ]);
  });

  test.skipIf(!daemonSupported)("stops a running daemon", async () => {
    const { worktree } = await createRepositoryWithWorktree();
    await git(worktree, ["fsmonitor--daemon", "start"]);
    try {
      await expect(git(worktree, ["fsmonitor--daemon", "status"])).resolves.toContain(
        "is watching",
      );

      await stopGitFsmonitorDaemon(worktree);

      await expect(git(worktree, ["fsmonitor--daemon", "status"])).rejects.toThrow();
    } finally {
      await runCommand("git", ["-C", worktree, "fsmonitor--daemon", "stop"]).catch(() => undefined);
    }
  });

  // Case 10257: a daemon that is asked to quit and takes more than the 5 s, as
  // some did on macOS, still accepts connections, which is all "watching" means.
  for (const [end, taken] of [
    ["times out", true],
    ["fails for another reason", false],
  ] as const) {
    test(`a stop that ${end} ${taken ? "takes the daemon's socket away" : "leaves the socket alone"}`, async () => {
      const { worktree } = await createRepositoryWithWorktree();
      // A socket's path has a short limit, which the test's temporary folder can pass.
      const short = await fs.mkdtemp("/tmp/ork-fsm-");
      tempDirectories.push(short);
      const linked = path.join(short, "git");
      await fs.symlink(await git(worktree, ["rev-parse", "--absolute-git-dir"]), linked);
      const hung = createServer();
      const socket = path.join(linked, "fsmonitor--daemon.ipc");
      await new Promise<void>((resolve) => hung.listen(socket, resolve));
      try {
        await stopGitFsmonitorDaemon(worktree, async (command, args, options) => {
          if (args.includes("stop"))
            throw new CommandFailedError("stop", taken ? { timedOut: true } : { exitCode: 128 });
          return runCommand(command, args, options);
        });
        const left = await fs.lstat(socket).then(
          () => true,
          () => false,
        );
        expect(left).toBe(!taken);
        if (daemonSupported) {
          const status = git(worktree, ["fsmonitor--daemon", "status"]);
          if (taken) await expect(status).rejects.toThrow();
          else await expect(status).resolves.toContain("is watching");
        }
      } finally {
        await new Promise((resolve) => hung.close(resolve));
      }
    });
  }

  test("a stop that times out leaves the socket of the daemon that came after", async () => {
    const { worktree } = await createRepositoryWithWorktree();
    const short = await fs.mkdtemp("/tmp/ork-fsm-");
    tempDirectories.push(short);
    const linked = path.join(short, "git");
    await fs.symlink(await git(worktree, ["rev-parse", "--absolute-git-dir"]), linked);
    const socket = path.join(linked, "fsmonitor--daemon.ipc");
    const listen = async () => {
      const server = createServer((connection) => connection.end());
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      return server;
    };
    const servers = [await listen()];
    try {
      await stopGitFsmonitorDaemon(worktree, async () => {
        // Moved aside, not removed, so that the new socket cannot get its inode.
        await fs.rename(socket, path.join(linked, "old.ipc"));
        servers.push(await listen());
        throw new CommandFailedError("stop", { timedOut: true });
      });
      await new Promise<void>((resolve, reject) => {
        const client = connect(socket, () => {
          client.destroy();
          resolve();
        });
        client.on("error", reject);
      });
    } finally {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
  });

  test("retries a timed-out read once without fsmonitor", async () => {
    const calls: string[][] = [];
    const result = await retryGitWithoutFsmonitorOnTimeout(["status"], async (args) => {
      calls.push(args);
      if (calls.length === 1) throw new CommandFailedError("timed out", { timedOut: true });
      return "ok";
    });

    expect(result).toBe("ok");
    const read = [...LOCK_FREE_GIT_READ_ARGS, "status"];
    expect(calls).toEqual([read, [...GIT_FSMONITOR_DISABLED_ARGS, ...read]]);
  });

  test("does not retry a read that failed for another reason", async () => {
    const calls: string[][] = [];
    const failure = new CommandFailedError("fatal: not a git repository", { exitCode: 128 });

    await expect(
      retryGitWithoutFsmonitorOnTimeout(["status"], async (args) => {
        calls.push(args);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(calls).toHaveLength(1);
  });

  test("an aborted read is not retried, even when it reports a timeout", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const calls: string[][] = [];
    await expect(
      retryGitWithoutFsmonitorOnTimeout(
        ["status"],
        async (args) => {
          calls.push(args);
          controller.abort(reason);
          throw new CommandFailedError("cancelled", { timedOut: true });
        },
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(calls).toEqual([[...LOCK_FREE_GIT_READ_ARGS, "status"]]);
  });
});

describe("working-tree status reads retry without fsmonitor after a timeout", () => {
  const timeoutOnce = () => {
    let timedOut = false;
    return (args: readonly string[]) => {
      if (args.includes("status") && !args.includes("core.fsmonitor=false") && !timedOut) {
        timedOut = true;
        throw new CommandFailedError("hung fsmonitor", { timedOut: true });
      }
    };
  };

  test("code rewind's environment status read", async () => {
    const calls: string[][] = [];
    const failFirst = timeoutOnce();
    const status = await readWorktreeStatus(async (environmentId, args) => {
      expect(environmentId).toBe("env-1");
      calls.push(args);
      failFirst(args);
      return " M file.txt\n";
    }, "env-1");
    expect(status).toBe(" M file.txt\n");
    const read = [...LOCK_FREE_GIT_READ_ARGS, "status", "--porcelain", "--untracked-files=all"];
    expect(calls).toEqual([read, [...GIT_FSMONITOR_DISABLED_ARGS, ...read]]);
  });

  test("the project home's change list", async () => {
    const { project } = await createRepositoryWithWorktree();
    await fs.writeFile(path.join(project, "new.txt"), "new\n");
    const original = shell.runCommand;
    const failFirst = timeoutOnce();
    const reads: string[][] = [];
    spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
      if (args.includes("status")) reads.push(args);
      failFirst(args);
      return original(command, args, options);
    });
    const listing = await listRootChanges(project);
    expect(listing.files).toMatchObject([{ path: "new.txt" }]);
    expect(reads).toHaveLength(2);
    expect(reads[1]).toEqual([...GIT_FSMONITOR_DISABLED_ARGS, ...reads[0]!]);
  });

  test("the scratch-repository resume check", async () => {
    const calls: string[][] = [];
    const failFirst = timeoutOnce();
    const stdout: Record<string, string> = {
      "rev-list": "1",
      "symbolic-ref": "main",
      remote: "",
      status: "",
      log: [SCRATCH_COMMIT_AUTHOR, SCRATCH_COMMIT_EMAIL, SCRATCH_COMMIT_SUBJECT].join("\n"),
    };
    const resumable = await isResumableScratchRepository(
      "/scratch",
      async (_command, args = []) => {
        calls.push(args);
        failFirst(args);
        const key = Object.keys(stdout).find((name) => args.includes(name));
        return { stdout: key ? stdout[key]! : "", stderr: "" };
      },
    );
    expect(resumable).toBe(true);
    expect(calls).toContainEqual([
      "-C",
      "/scratch",
      ...GIT_FSMONITOR_DISABLED_ARGS,
      ...LOCK_FREE_GIT_READ_ARGS,
      "status",
      "--porcelain",
    ]);
  });

  test("the delegated container's cleanliness check", async () => {
    const calls: string[][] = [];
    const failFirst = timeoutOnce();
    await expect(
      reconcileContainerDelegationBase(
        { branch: "delegated", delegationBaseCommit: "abc123" },
        "container-1",
        async (_command, args) => {
          calls.push(args);
          failFirst(args);
          return { stdout: args.includes("status") ? " M file.txt" : "other", stderr: "" };
        },
      ),
    ).rejects.toThrow("worker checkout has changes");
    expect(calls.filter((args) => args.includes("status"))).toEqual([
      [
        "exec",
        "container-1",
        "git",
        "-C",
        "/workspace",
        ...LOCK_FREE_GIT_READ_ARGS,
        "status",
        "--porcelain",
      ],
      [
        "exec",
        "container-1",
        "git",
        "-C",
        "/workspace",
        ...GIT_FSMONITOR_DISABLED_ARGS,
        ...LOCK_FREE_GIT_READ_ARGS,
        "status",
        "--porcelain",
      ],
    ]);
  });
});

test("status and diff reads leave a stat-stale index alone, so a killed one leaves no lock", async () => {
  const { worktree } = await createRepositoryWithWorktree();
  const git = (args: string[]) => runCommand("git", args, { cwd: worktree });
  await fs.writeFile(path.join(worktree, "tracked.txt"), "same\n");
  await git(["add", "tracked.txt"]);
  const index = path.resolve(
    worktree,
    (await git(["rev-parse", "--git-path", "index"])).stdout.trim(),
  );
  // Same bytes, another mtime: what makes a plain read rewrite the index.
  const touch = (seconds: number) =>
    fs.utimes(path.join(worktree, "tracked.txt"), seconds, seconds);
  for (const [read, seconds] of [
    [["status", "--porcelain=v2"], 1_700_000_000],
    [["diff", "--raw"], 1_700_000_100],
  ] as const) {
    await touch(seconds);
    const before = await fs.readFile(index);
    await runGitWithFsmonitorFallback([...read], { cwd: worktree });
    expect((await fs.readFile(index)).equals(before)).toBe(true);
    // The control: the same read without the flags does rewrite it.
    await git([...read]);
    expect((await fs.readFile(index)).equals(before)).toBe(false);
  }
});

test("does not retry an output-close failure as a hung fsmonitor", async () => {
  const failure = new CommandFailedError("lost output", {
    timedOut: true,
    outputCloseTimedOut: true,
    exitCode: 0,
  });
  const run = mock(async (_args: string[]) => {
    throw failure;
  });
  await expect(retryGitWithoutFsmonitorOnTimeout(["status"], run)).rejects.toBe(failure);
  expect(run).toHaveBeenCalledTimes(1);
});
