import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { describe, expect, spyOn, test } from "bun:test";
import path from "node:path";
import type { Environment } from "../src/core/models";
import { tmuxSessionName } from "../src/core/tmux/shared";
import { killEnvironmentTmuxSessions } from "../src/core/tmux/session-manager";
import { cleanupEnvironmentTmux } from "../src/core/tmux/commands";
import { BackendRuntime } from "../src/core/backend-runtime";
import { QUIET_ENVIRONMENT_RECHECK_MS } from "../src/core/tmux/runtime";
import { TmuxBackend } from "../src/core/tmux/backend";
import type { TmuxSession } from "../src/core/tmux/session-manager";
import * as pathSafety from "../src/core/path-safety";
import { existsSync, promises as fs } from "node:fs";
import {
  readHostTmuxSessions,
  reapOrphanedClaudeTmuxRuntimes,
} from "../src/core/local-server-reaper.js";
import { realTmux, withPrivateTmux } from "./tmux-lifecycle-fixture.js";

import {
  createHandlers,
  deferred,
  harnessContext,
  harnessRuntime,
  invoke,
  waitFor,
  withFakeContainerTmuxRuntime,
  withFakeTmuxRuntime,
} from "./tmux-test-harness.js";

describe("Electron tmux environment teardown", () => {
  test.skipIf(!realTmux)(
    "an unlinked live socket retains session attribution, cleanup and startup retry state",
    async () => {
      const handlers = createHandlers();
      await withFakeTmuxRuntime(async ({ environment, worktree, runtimeRoot }) => {
        await withPrivateTmux(async (fixture) => {
          const context = {
            storage: {
              getEnvironment: async () => environment,
              loadEnvironments: async () => [environment],
              loadPaneLayoutsForReconciliation: async () => ({ available: true, layouts: {} }),
            },
            emit: () => undefined,
            appRoot: "",
            resourceRoot: "",
          };
          const tabId = "tab-unlinked-socket";
          const started = (await invoke(
            handlers,
            "claude_tmux_start",
            { tabId, environmentId: environment.id },
            context,
          )) as { tmux_session: string; session_id: string };
          const sessions = harnessRuntime().tmux.sessions;
          const session = sessions.get(environment.id, tabId)!;
          const sessionDir = path.join(runtimeRoot, "sessions", started.session_id);
          await fixture.start(started.tmux_session, worktree);
          await fs.unlink(fixture.socket);
          const unreachable = await fixture.exec(["tmux", "list-sessions"]);
          expect(unreachable.stderr).toContain("No such file or directory");
          expect(fixture.alive()).toBe(true);

          const exec = TmuxBackend.prototype.exec;
          const spy = spyOn(TmuxBackend.prototype, "exec").mockImplementation(function (
            this: TmuxBackend,
            ...args
          ) {
            return args[0][0] === "tmux" || args[0][0] === "ps"
              ? fixture.exec(args[0])
              : exec.apply(this, args);
          });
          // A restarted backend: no in-memory sessions and no recent sweep.
          const restartedRuntimes: BackendRuntime[] = [];
          const restarted = () => {
            const runtime = new BackendRuntime({ emit: () => undefined });
            restartedRuntimes.push(runtime);
            return { ...context, runtime };
          };
          const run = async (command: string, args: string[] = []) => {
            const result = await fixture.exec([command, ...args]);
            if (result.status !== 0) throw new Error(result.stderr);
            return result;
          };
          const reap = () =>
            reapOrphanedClaudeTmuxRuntimes({
              storage: { loadEnvironments: async () => [] },
              runtimeRootPrefix: path.dirname(runtimeRoot),
              listRuntimeRoots: async () => [environment.id],
              listTmuxSessions: () => readHostTmuxSessions(run),
            });
          try {
            expect(await session.stop()).toBe(false);
            await expect(
              invoke(
                handlers,
                "claude_tmux_stop",
                { tabId, environmentId: environment.id },
                context,
              ),
            ).rejects.toThrow("stop incomplete");
            await expect(
              cleanupEnvironmentTmux(environment.id, harnessContext(context), {
                requireStopped: true,
              }),
            ).rejects.toThrow("cleanup incomplete");
            expect(sessions.get(environment.id, tabId)).toBe(session);
            expect(existsSync(sessionDir)).toBe(true);
            expect((await reap())[0]?.outcome).toBe("retry-pending");
            expect(existsSync(runtimeRoot)).toBe(true);

            // A restarted backend has no in-memory sessions. Reconciliation must
            // still keep the durable hooks and attribution on socket ENOENT.
            await invoke(handlers, "claude_tmux_reconcile_orphans", {}, restarted());
            expect(existsSync(sessionDir)).toBe(true);
            expect(fixture.alive()).toBe(true);

            await fixture.terminate();
            // Exercise the same kill-session ENOENT through TmuxSession.stop:
            // it is successful only now that process absence can be established.
            expect(await session.stop()).toBe(true);
            expect(existsSync(sessionDir)).toBe(false);
            await invoke(handlers, "claude_tmux_reconcile_orphans", {}, restarted());
            expect(existsSync(runtimeRoot)).toBe(false);
            await fs.mkdir(runtimeRoot, { recursive: true });
            expect((await reap())[0]?.outcome).toBe("reaped");
            expect(existsSync(runtimeRoot)).toBe(false);
          } finally {
            sessions.removeEnvironment(environment.id);
            for (const runtime of restartedRuntimes) runtime.shutdown();
            spy.mockRestore();
          }
        });
      });
    },
  );

  test.skipIf(!realTmux)(
    "cleanup succeeds with an isolated socket whose server never started",
    async () => {
      await withFakeTmuxRuntime(async ({ environment, runtimeRoot }) => {
        await withPrivateTmux(async (fixture) => {
          await fs.mkdir(runtimeRoot, { recursive: true });
          const exec = TmuxBackend.prototype.exec;
          const spy = spyOn(TmuxBackend.prototype, "exec").mockImplementation(function (
            this: TmuxBackend,
            ...args
          ) {
            return args[0][0] === "tmux" || args[0][0] === "ps"
              ? fixture.exec(args[0])
              : exec.apply(this, args);
          });
          try {
            const context = {
              storage: {
                getEnvironment: async () => environment,
                loadEnvironments: async () => [environment],
              },
            };
            await cleanupEnvironmentTmux(environment.id, harnessContext(context), {
              requireStopped: true,
            });
            expect(existsSync(runtimeRoot)).toBe(false);
          } finally {
            spy.mockRestore();
          }
        });
      });
    },
  );

  test("a socket lost between listing and killing is incomplete while any tmux process remains", async () => {
    const backend = TmuxBackend.local("/unused-fixture");
    const exec = spyOn(backend, "exec");
    try {
      for (const [stdout, complete] of [
        ["3 tmux: server\n", false],
        ["1 /sbin/init\n", true],
      ] as const) {
        exec.mockImplementation(async (args) =>
          args[1] === "list-sessions"
            ? { status: 0, stdout: tmuxSessionName("fixture", "orphan"), stderr: "" }
            : args[0] === "ps"
              ? { status: 0, stdout, stderr: "" }
              : {
                  status: 1,
                  stdout: "",
                  stderr: "error connecting to /tmp/socket (No such file or directory)",
                },
        );
        expect(await killEnvironmentTmuxSessions(backend, "fixture", [])).toEqual({
          killed: [],
          complete,
          ...(!complete ? { failure: expect.stringContaining("kill-session") } : {}),
        });
      }
    } finally {
      exec.mockRestore();
    }
  });

  test("session reaping accepts an absent server but refuses other connection failures", async () => {
    const backend = TmuxBackend.local("/unused-fixture");
    const exec = spyOn(backend, "exec");
    for (const [stderr, complete] of [
      // No server has used this socket since /tmp was last cleared.
      ["error connecting to /private/tmp/tmux-501/default (No such file or directory)", true],
      ["error connecting to /tmp/tmux-501/default (Connection refused)", true],
      ["no server running on /tmp/tmux-501/default", true],
      ["no sessions", true],
      ["error connecting to /tmp/tmux-501/default (Permission denied)", false],
      ["tmux: No such file or directory", false],
    ] as const) {
      exec.mockImplementation(async (args) =>
        args[0] === "ps"
          ? { status: 0, stdout: "1 /sbin/init\n", stderr: "" }
          : { status: 1, stdout: "", stderr },
      );
      expect(await killEnvironmentTmuxSessions(backend, "fixture", [])).toEqual({
        killed: [],
        complete,
        ...(!complete ? { failure: expect.stringContaining("list-sessions") } : {}),
      });
      expect(exec).toHaveBeenCalledWith(["tmux", "list-sessions", "-F", "#{session_name}"]);
    }
    exec.mockRejectedValue(new Error("cannot spawn tmux"));
    expect(await killEnvironmentTmuxSessions(backend, "fixture", [])).toEqual({
      killed: [],
      complete: false,
      failure: expect.stringContaining("tmux is installed"),
    });
    exec.mockRestore();
  });

  test("a failed session listing says which of its causes applies", async () => {
    const backend = TmuxBackend.local("/unused-fixture");
    const exec = spyOn(backend, "exec");
    try {
      for (const [stderr, failure] of [
        // A tmux process is alive, so a missing socket cannot prove no server.
        [
          "error connecting to /tmp/tmux-501/default (No such file or directory)",
          "The tmux socket is unreachable and a live server could not be ruled out. Check the tmux server and restore its socket before retrying.",
        ],
        [
          "Error response from daemon: container 4f2a is not running",
          "The container is unavailable. Check its state before retrying tmux cleanup.",
        ],
        [
          "Error response from daemon: No such container: 4f2a",
          "The container is unavailable. Check its state before retrying tmux cleanup.",
        ],
        [
          "error connecting to /tmp/tmux-501/default (Permission denied)",
          "tmux list-sessions failed (status 1). Check workspace and tmux socket permissions.",
        ],
      ] as const) {
        exec.mockImplementation(async (args) =>
          args[0] === "ps"
            ? { status: 0, stdout: "7 tmux: server\n", stderr: "" }
            : args[0] === "lsof" || args[0] === "fuser"
              ? { status: 1, stdout: "", stderr: "unavailable" }
              : { status: 1, stdout: "", stderr },
        );
        expect(await killEnvironmentTmuxSessions(backend, "fixture", [])).toEqual({
          killed: [],
          complete: false,
          failure,
        });
      }
    } finally {
      exec.mockRestore();
    }
  });

  test("environment teardown kills live sessions, restores settings and removes the runtime root", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, worktree, alive, log, runtimeRoot }) => {
      const settingsPath = path.join(worktree, ".claude", "settings.local.json");
      const original = JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }, null, 2);
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, original);

      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };

      const started = (await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-teardown", environmentId: environment.id },
        context,
      )) as { tmux_session: string; running: boolean };

      expect(started.running).toBe(true);
      // tmux mode has taken the settings file over by now.
      expect(await fs.readFile(settingsPath, "utf8")).not.toBe(original);

      // Deleting the environment goes through this, not `claude_tmux_stop`.
      await cleanupEnvironmentTmux(environment.id, harnessContext(context));

      expect(await fs.readFile(settingsPath, "utf8")).toBe(original);
      await expect(fs.stat(runtimeRoot)).rejects.toThrow();
      // The fake tmux drops the alive marker on kill-session.
      expect(existsSync(path.join(alive, started.tmux_session))).toBe(false);
      expect(await fs.readFile(log, "utf8")).toContain(`kill-session -t ${started.tmux_session}`);

      // The session is forgotten too, so a later command cannot drive a dead tab.
      await expect(
        invoke(
          handlers,
          "claude_tmux_status",
          {
            tabId: "tab-teardown",
            environmentId: environment.id,
          },
          context,
        ),
      ).resolves.toBeNull();
    });
  });

  test("environment teardown survives a backend it cannot reach", async () => {
    await withFakeTmuxRuntime(async ({ environment }) => {
      // A container environment whose container id is already gone: there is
      // nothing to exec into, and deletion must not be blocked by that.
      const unreachable = {
        ...environment,
        environmentType: "container" as const,
        containerId: null,
      };
      const context = {
        storage: {
          getEnvironment: async () => unreachable,
          loadEnvironments: async () => [unreachable],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };

      await expect(
        cleanupEnvironmentTmux(unreachable.id, harnessContext(context)),
      ).resolves.toBeUndefined();
    });
  });

  test("environment teardown fails closed when a surviving environment contests the tmux prefix", async () => {
    await withFakeTmuxRuntime(async ({ environment, alive, log }) => {
      const orphanName = tmuxSessionName(environment.id, "orphan-contested");
      await fs.mkdir(alive, { recursive: true });
      await fs.writeFile(path.join(alive, orphanName), "");
      const collidingEnvironment = {
        ...environment,
        id: `${environment.id.slice(0, 16)}-survivor`,
      };
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment, collidingEnvironment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };

      await cleanupEnvironmentTmux(environment.id, harnessContext(context));

      expect(existsSync(path.join(alive, orphanName))).toBe(true);
      expect(await fs.readFile(log, "utf8")).not.toContain(`kill-session -t ${orphanName}`);
      await fs.rm(path.join(alive, orphanName), { force: true });
    });
  });

  test("environment teardown accepts a session disappearing after list-sessions", async () => {
    await withFakeTmuxRuntime(async ({ environment, alive, runtimeRoot }) => {
      const orphanName = tmuxSessionName(environment.id, "orphan-race");
      await fs.mkdir(alive, { recursive: true });
      await fs.mkdir(runtimeRoot, { recursive: true });
      await fs.writeFile(path.join(alive, orphanName), "");
      process.env.FAKE_TMUX_MISSING_ON_KILL = orphanName;
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };

      await expect(
        cleanupEnvironmentTmux(environment.id, harnessContext(context)),
      ).resolves.toBeUndefined();
      expect(existsSync(path.join(alive, orphanName))).toBe(false);
      await expect(fs.stat(runtimeRoot)).rejects.toThrow();
    });
  });

  test("orphan reconciliation retains failed managed stops and cleans hooks when tmux has no server", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, worktree, runtimeRoot }) => {
      const settingsPath = path.join(worktree, ".claude", "settings.local.json");
      const backupPath = path.join(runtimeRoot, "settings.local.json.orkestrator-v2-backup");
      const hookPath = path.join(runtimeRoot, "hook.sh");
      const originalSettings = JSON.stringify(
        { permissions: { allow: ["Bash(git status)"] } },
        null,
        2,
      );
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, originalSettings);
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
          loadPaneLayoutsForReconciliation: async () => ({ available: true, layouts: {} }),
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      const tabId = "tab-orphan-stop-failure";
      const status = (await invoke(
        handlers,
        "claude_tmux_start",
        {
          tabId,
          environmentId: environment.id,
        },
        context,
      )) as { session_id: string };
      const installedSettings = await fs.readFile(settingsPath, "utf8");
      const installedHook = await fs.readFile(hookPath, "utf8");
      const installedBackup = await fs.readFile(backupPath, "utf8");
      const sessionDir = path.join(runtimeRoot, "sessions", status.session_id);
      const nowSpy = spyOn(Date, "now");
      const originalFailKill = process.env.FAKE_TMUX_FAIL_KILL;
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      try {
        await invoke(handlers, "claude_tmux_reconcile_orphans", {}, context);
        process.env.FAKE_TMUX_FAIL_KILL = "1";
        now += 60 * 60 * 1_000 + 60_001;
        await expect(
          invoke(handlers, "claude_tmux_reconcile_orphans", {}, context),
        ).resolves.toEqual({ reaped: 0, skipped: false });
        await expect(
          invoke(
            handlers,
            "claude_tmux_status",
            {
              tabId,
              environmentId: environment.id,
            },
            context,
          ),
        ).resolves.not.toBeNull();
        expect(existsSync(sessionDir)).toBe(true);

        delete process.env.FAKE_TMUX_FAIL_KILL;
        now += 60_001;
        await expect(
          invoke(handlers, "claude_tmux_reconcile_orphans", {}, context),
        ).resolves.toEqual({ reaped: 1, skipped: false });
        await expect(
          invoke(
            handlers,
            "claude_tmux_status",
            {
              tabId,
              environmentId: environment.id,
            },
            context,
          ),
        ).resolves.toBeNull();

        // Recreate only the persisted managed hook state. With no tmux server
        // and no in-memory sessions, reconciliation must still restore it. The
        // sweep that reaped the last session left the environment quiet, so
        // only the quiet recheck finds hook state this backend did not write.
        await fs.mkdir(runtimeRoot, { recursive: true });
        await fs.writeFile(hookPath, installedHook);
        await fs.writeFile(backupPath, installedBackup);
        await fs.writeFile(settingsPath, installedSettings);
        now += 60_001;
        await expect(
          invoke(handlers, "claude_tmux_reconcile_orphans", {}, context),
        ).resolves.toEqual({ reaped: 0, skipped: false });
        await expect(fs.readFile(settingsPath, "utf8")).resolves.toBe(installedSettings);
        now += QUIET_ENVIRONMENT_RECHECK_MS;
        await expect(
          invoke(handlers, "claude_tmux_reconcile_orphans", {}, context),
        ).resolves.toEqual({ reaped: 0, skipped: false });
        await expect(fs.readFile(settingsPath, "utf8")).resolves.toBe(originalSettings);
        await expect(fs.stat(runtimeRoot)).rejects.toThrow();
      } finally {
        nowSpy.mockRestore();
        if (originalFailKill === undefined) delete process.env.FAKE_TMUX_FAIL_KILL;
        else process.env.FAKE_TMUX_FAIL_KILL = originalFailKill;
      }
    });
  }, 20_000);

  test("a start queued behind environment teardown rejects the deletion tombstone", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, log }) => {
      let storedEnvironment: Environment = environment;
      const loadGate = deferred<Environment[]>();
      let loadStarted = false;
      const context = {
        storage: {
          getEnvironment: async () => storedEnvironment,
          loadEnvironments: async () => {
            loadStarted = true;
            return loadGate.promise;
          },
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };

      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-delete-race", environmentId: environment.id },
        context,
      );

      const cleanup = cleanupEnvironmentTmux(environment.id, harnessContext(context));
      await waitFor(() => loadStarted);

      storedEnvironment = {
        ...environment,
        deletionRequestedAt: new Date().toISOString(),
      };
      const queuedStart = invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-after-delete", environmentId: environment.id },
        context,
      );
      const queuedStartOutcome = queuedStart.then(
        () => ({ error: null as Error | null }),
        (error: unknown) => ({
          error: error instanceof Error ? error : new Error(String(error)),
        }),
      );
      loadGate.resolve([storedEnvironment]);

      await expect(cleanup).resolves.toBeUndefined();
      expect((await queuedStartOutcome).error?.message).toContain("is being deleted");
      expect(await fs.readFile(log, "utf8")).not.toContain(
        tmuxSessionName(environment.id, "tab-after-delete"),
      );
    });
  });

  test("a queued prompt submit rejects a deletion tombstone before typing", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, log }) => {
      let storedEnvironment: Environment = environment;
      const context = {
        storage: {
          getEnvironment: async () => storedEnvironment,
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-delete-submit", environmentId: environment.id },
        context,
      );

      storedEnvironment = {
        ...environment,
        deletionRequestedAt: new Date().toISOString(),
      };
      await expect(
        invoke(
          handlers,
          "claude_tmux_submit_queued",
          {
            tabId: "tab-delete-submit",
            environmentId: environment.id,
            text: "must not be typed",
          },
          context,
        ),
      ).rejects.toThrow("is being deleted");
      expect(await fs.readFile(log, "utf8")).not.toContain("must not be typed");
      await invoke(
        handlers,
        "claude_tmux_stop",
        { tabId: "tab-delete-submit", environmentId: environment.id },
        context,
      );
    });
  });

  test("environment teardown detaches active interactive terminal polling", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment }) => {
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-interactive-cleanup", environmentId: environment.id },
        context,
      );
      const terminalSessionId = (await invoke(
        handlers,
        "claude_tmux_create_interactive_terminal",
        {
          tabId: "tab-interactive-cleanup",
          environmentId: environment.id,
          cols: 120,
          rows: 40,
        },
        context,
      )) as string;
      await invoke(
        handlers,
        "claude_tmux_start_interactive_terminal",
        { terminalSessionId },
        context,
      );

      await cleanupEnvironmentTmux(environment.id, harnessContext(context));

      await expect(
        invoke(
          handlers,
          "claude_tmux_write_interactive_terminal",
          { terminalSessionId, data: "after-delete" },
          context,
        ),
      ).rejects.toThrow("interactive terminal session not found");
    });
  });

  test("incomplete orphan killing warns and still rejects cleanup", async () => {
    await withFakeTmuxRuntime(async ({ environment, runtimeRoot, alive }) => {
      // No resident session: exercise the backend sweep's incomplete result.
      await fs.mkdir(alive, { recursive: true });
      await fs.mkdir(runtimeRoot, { recursive: true });
      const orphan = path.join(alive, tmuxSessionName(environment.id, "orphan"));
      await fs.writeFile(orphan, "");
      const context = harnessContext({
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      });
      const originalFailKill = process.env.FAKE_TMUX_FAIL_KILL;
      const logs = captureLogs();
      process.env.FAKE_TMUX_FAIL_KILL = "1";
      try {
        await expect(cleanupEnvironmentTmux(environment.id, context)).rejects.toThrow(
          "tmux kill-session could not confirm shutdown",
        );
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            area: "tmux",
            level: "warn",
            event: "cleanup.kill-incomplete",
            fields: { killed: 0 },
          }),
        );
        expect(existsSync(orphan)).toBe(true);
        expect(existsSync(runtimeRoot)).toBe(true);
      } finally {
        logs.restore();
        if (originalFailKill === undefined) delete process.env.FAKE_TMUX_FAIL_KILL;
        else process.env.FAKE_TMUX_FAIL_KILL = originalFailKill;
      }
    });
  });

  test("environment teardown preserves its runtime root when tmux killing fails", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, runtimeRoot }) => {
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-kill-retry", environmentId: environment.id },
        context,
      );

      const originalFailKill = process.env.FAKE_TMUX_FAIL_KILL;
      process.env.FAKE_TMUX_FAIL_KILL = "1";
      try {
        await expect(
          cleanupEnvironmentTmux(environment.id, harnessContext(context)),
        ).rejects.toThrow("cleanup incomplete");
        expect((await fs.stat(runtimeRoot)).isDirectory()).toBe(true);
      } finally {
        if (originalFailKill === undefined) delete process.env.FAKE_TMUX_FAIL_KILL;
        else process.env.FAKE_TMUX_FAIL_KILL = originalFailKill;
      }
    });
  });

  test("environment teardown preserves retry state when environment loading fails", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, runtimeRoot }) => {
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => {
            throw new Error("environment store unavailable");
          },
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-load-failure", environmentId: environment.id },
        context,
      );

      await expect(cleanupEnvironmentTmux(environment.id, harnessContext(context))).rejects.toThrow(
        "cleanup incomplete",
      );
      expect((await fs.stat(runtimeRoot)).isDirectory()).toBe(true);
    });
  });

  test("environment teardown retains the backup when restoring Claude settings fails", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, runtimeRoot, worktree }) => {
      const settingsPath = path.join(worktree, ".claude", "settings.local.json");
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, JSON.stringify({ original: true }));
      const context = {
        storage: {
          getEnvironment: async () => environment,
          loadEnvironments: async () => [environment],
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      await invoke(
        handlers,
        "claude_tmux_start",
        { tabId: "tab-settings-failure", environmentId: environment.id },
        context,
      );

      await fs.rm(settingsPath);
      await fs.mkdir(settingsPath);

      await expect(cleanupEnvironmentTmux(environment.id, harnessContext(context))).rejects.toThrow(
        "cleanup incomplete",
      );
      expect(
        await fs.readFile(
          path.join(runtimeRoot, "settings.local.json.orkestrator-v2-backup"),
          "utf8",
        ),
      ).toContain("original");
    });
  });
});

describe("Claude settings on a volume mounted in the workspace", () => {
  for (const [what, original] of [
    ["the workspace had settings", JSON.stringify({ original: true })],
    ["the workspace had none", undefined],
  ] as const) {
    test(`are not replaced or removed when a session stops or its environment goes, and ${what}`, async () => {
      const handlers = createHandlers();
      await withFakeTmuxRuntime(async ({ environment, runtimeRoot, worktree }) => {
        const settingsPath = path.join(worktree, ".claude", "settings.local.json");
        const backupPath = path.join(runtimeRoot, "settings.local.json.orkestrator-v2-backup");
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        if (original !== undefined) await fs.writeFile(settingsPath, original);
        const context = {
          storage: {
            getEnvironment: async () => environment,
            loadEnvironments: async () => [environment],
          },
          emit: () => undefined,
          appRoot: "",
          resourceRoot: "",
        };
        const tab = { tabId: "tab-volume", environmentId: environment.id };
        await invoke(handlers, "claude_tmux_start", tab, context);
        const installed = await fs.readFile(settingsPath, "utf8");
        const backup = await fs.readFile(backupPath, "utf8");

        // A volume mounted at `.claude` since then brings settings of its own.
        const onVolume = JSON.stringify({ volume: "its own" });
        await fs.writeFile(settingsPath, onVolume);
        const mount = spyOn(pathSafety, "crossesMount").mockResolvedValue(true);
        try {
          await invoke(handlers, "claude_tmux_stop", tab, context);
          expect(await fs.readFile(settingsPath, "utf8")).toBe(onVolume);
          await expect(
            cleanupEnvironmentTmux(environment.id, harnessContext(context)),
          ).rejects.toThrow("cleanup incomplete");
          expect(await fs.readFile(settingsPath, "utf8")).toBe(onVolume);
          expect(await fs.readFile(backupPath, "utf8")).toBe(backup);

          // With the volume there from the start, the hooks on it are ours to take back.
          await fs.writeFile(settingsPath, installed);
          await cleanupEnvironmentTmux(environment.id, harnessContext(context));
        } finally {
          mount.mockRestore();
        }
        if (original === undefined) expect(existsSync(settingsPath)).toBe(false);
        else expect(await fs.readFile(settingsPath, "utf8")).toBe(original);
        expect(existsSync(backupPath)).toBe(false);
      });
    });
  }
});

// To-do 7531 (retired): an idle environment with no tmux sessions cost five
// `docker exec` a minute (list-sessions, the process census, and the hook
// removal's test and two rm) for nothing.
describe("orphan sweep of quiet environments", () => {
  const sweepContext = (environment: Environment) => ({
    storage: {
      getEnvironment: async () => environment,
      loadEnvironments: async () => [environment],
      loadPaneLayoutsForReconciliation: async () => ({ available: true, layouts: {} }),
      updateEnvironment: async () => environment,
    },
    emit: () => undefined,
    appRoot: "",
    resourceRoot: "",
  });

  test("skips a quiet local environment until a session starts or the recheck is due", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, log }) => {
      const context = sweepContext(environment);
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      const sweepLists = async (): Promise<boolean> => {
        await fs.writeFile(log, "");
        now += 60_001;
        await expect(
          invoke(handlers, "claude_tmux_reconcile_orphans", {}, context),
        ).resolves.toEqual({ reaped: 0, skipped: false });
        return (await fs.readFile(log, "utf8")).includes("list-sessions");
      };
      try {
        expect(await sweepLists()).toBe(true);
        expect(await sweepLists()).toBe(false);
        expect(await sweepLists()).toBe(false);

        // A session this backend starts makes the quiet record stale, even
        // after it stops again.
        const tabId = "tab-quiet-sweep";
        await invoke(
          handlers,
          "claude_tmux_start",
          { tabId, environmentId: environment.id },
          context,
        );
        await invoke(
          handlers,
          "claude_tmux_stop",
          { tabId, environmentId: environment.id },
          context,
        );
        expect(await sweepLists()).toBe(true);
        expect(await sweepLists()).toBe(false);

        // Something this backend did not start is still found, on the recheck.
        now += QUIET_ENVIRONMENT_RECHECK_MS;
        expect(await sweepLists()).toBe(true);
        expect(await sweepLists()).toBe(false);

        // A fresh backend does not trust another process's quiet record.
        const restarted = new BackendRuntime({ emit: () => undefined });
        try {
          await fs.writeFile(log, "");
          now += 60_001;
          await invoke(
            handlers,
            "claude_tmux_reconcile_orphans",
            {},
            {
              ...context,
              runtime: restarted,
            },
          );
          expect(await fs.readFile(log, "utf8")).toContain("list-sessions");
        } finally {
          restarted.shutdown();
        }
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  test("a session waiting out its grace keeps the environment swept every minute", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, alive, log }) => {
      const orphanName = tmuxSessionName(environment.id, "orphan-in-grace");
      await fs.mkdir(alive, { recursive: true });
      await fs.writeFile(path.join(alive, orphanName), "");
      const context = sweepContext(environment);
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      try {
        for (let sweep = 0; sweep < 3; sweep += 1) {
          await fs.writeFile(log, "");
          now += 60_001;
          await invoke(handlers, "claude_tmux_reconcile_orphans", {}, context);
          expect(await fs.readFile(log, "utf8")).toContain("list-sessions");
        }
        expect(existsSync(path.join(alive, orphanName))).toBe(true);
      } finally {
        nowSpy.mockRestore();
        await fs.rm(path.join(alive, orphanName), { force: true });
      }
    });
  });

  // Sweeps one minute later and reports whether it listed tmux sessions.
  const sweepListing = async (
    handlers: ReturnType<typeof createHandlers>,
    context: Record<string, unknown>,
    log: string,
    advance: () => void,
  ): Promise<boolean> => {
    await fs.writeFile(log, "");
    advance();
    await expect(invoke(handlers, "claude_tmux_reconcile_orphans", {}, context)).resolves.toEqual({
      reaped: 0,
      skipped: false,
    });
    return (await fs.readFile(log, "utf8")).includes("list-sessions");
  };

  test("a hook cleanup that did not finish is retried next minute, not cached as quiet", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, log }) => {
      const context = sweepContext(environment);
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      const removeDir = spyOn(TmuxBackend.prototype, "tryRemoveDir");
      const removeFile = spyOn(TmuxBackend.prototype, "tryRemoveFile");
      const sweep = () => sweepListing(handlers, context, log, () => (now += 60_001));
      try {
        // The runtime root is still there: retried next minute.
        removeDir.mockResolvedValueOnce(false);
        expect(await sweep()).toBe(true);
        expect(removeDir).toHaveBeenCalledTimes(1);

        // The settings backup is still there: retried again.
        removeFile.mockResolvedValueOnce(false);
        expect(await sweep()).toBe(true);
        expect(removeDir).toHaveBeenCalledTimes(2);

        // A removal that throws is not a finished cleanup either.
        removeFile.mockRejectedValueOnce(new Error("rm failed"));
        expect(await sweep()).toBe(true);

        // A cleanup that finishes ends the retries.
        expect(await sweep()).toBe(true);
        const removalsAfterSuccess = removeDir.mock.calls.length;
        expect(await sweep()).toBe(false);
        expect(removeDir).toHaveBeenCalledTimes(removalsAfterSuccess);
      } finally {
        removeDir.mockRestore();
        removeFile.mockRestore();
        nowSpy.mockRestore();
      }
    });
  });

  test("a session registered while the sweep runs makes the quiet record it writes stale", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, log }) => {
      const context = sweepContext(environment);
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      const sessions = harnessRuntime().tmux.sessions;
      const exec = TmuxBackend.prototype.exec;
      let raced = false;
      const spy = spyOn(TmuxBackend.prototype, "exec").mockImplementation(function (
        this: TmuxBackend,
        ...args: Parameters<TmuxBackend["exec"]>
      ) {
        if (!raced && args[0][0] === "tmux" && args[0][1] === "list-sessions") {
          // A start registers (and here also drops) a session after the sweep
          // read the generation but before it decides the environment is quiet.
          raced = true;
          const stub = { environmentId: environment.id } as unknown as TmuxSession;
          sessions.insert(environment.id, "tab-mid-sweep", stub);
          sessions.remove(environment.id, "tab-mid-sweep");
        }
        return exec.apply(this, args);
      });
      const sweep = () => sweepListing(handlers, context, log, () => (now += 60_001));
      try {
        expect(await sweep()).toBe(true);
        expect(raced).toBe(true);
        // The record that sweep wrote predates the insert, so it is not trusted.
        expect(await sweep()).toBe(true);
        expect(await sweep()).toBe(false);
      } finally {
        spy.mockRestore();
        nowSpy.mockRestore();
      }
    });
  });

  test("a deleted environment's quiet record is pruned", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, log }) => {
      const context = sweepContext(environment);
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      const advance = () => (now += 60_001);
      try {
        expect(await sweepListing(handlers, context, log, advance)).toBe(true);
        expect(await sweepListing(handlers, context, log, advance)).toBe(false);

        // The environment is gone for one sweep. If it comes back under the
        // same id it is a new environment and must be swept again.
        const deleted = {
          ...context,
          storage: { ...context.storage, loadEnvironments: async () => [] },
        };
        expect(await sweepListing(handlers, deleted, log, advance)).toBe(false);
        expect(await sweepListing(handlers, context, log, advance)).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  test("a session a pane layout still references keeps the environment swept", async () => {
    const handlers = createHandlers();
    await withFakeTmuxRuntime(async ({ environment, alive, log }) => {
      const tabId = "tab-referenced";
      const referencedName = tmuxSessionName(environment.id, tabId);
      await fs.mkdir(alive, { recursive: true });
      await fs.writeFile(path.join(alive, referencedName), "");
      const base = sweepContext(environment);
      const context = {
        ...base,
        storage: {
          ...base.storage,
          loadPaneLayoutsForReconciliation: async () => ({
            available: true,
            layouts: {
              [environment.id]: {
                root: { kind: "leaf", tabs: [{ type: "claude-tmux", id: tabId }] },
              },
            },
          }),
        },
      };
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      try {
        for (let sweep = 0; sweep < 3; sweep += 1) {
          expect(
            await sweepListing(handlers, context, log, () => (now += 60 * 60 * 1_000 + 60_001)),
          ).toBe(true);
        }
        expect(existsSync(path.join(alive, referencedName))).toBe(true);
      } finally {
        nowSpy.mockRestore();
        await fs.rm(path.join(alive, referencedName), { force: true });
      }
    });
  });

  test("an idle container costs one sweep, then none; a stopped one costs none", async () => {
    const handlers = createHandlers();
    await withFakeContainerTmuxRuntime(async ({ environment, log }) => {
      const nowSpy = spyOn(Date, "now");
      let now = Date.now() + 1_000_000_000;
      nowSpy.mockImplementation(() => now);
      const sweepExecs = async (
        target: Environment,
        runtime: BackendRuntime = harnessRuntime(),
      ): Promise<string[]> => {
        await fs.writeFile(log, "");
        now += 60_001;
        await invoke(
          handlers,
          "claude_tmux_reconcile_orphans",
          {},
          {
            ...sweepContext(target),
            runtime,
          },
        );
        return (await fs.readFile(log, "utf8"))
          .split("\n")
          .filter((line) => line.startsWith("exec "));
      };
      try {
        const first = await sweepExecs(environment);
        expect(first.some((line) => line.includes("tmux list-sessions"))).toBe(true);
        expect(first.some((line) => / rm /.test(line))).toBe(true);
        expect(await sweepExecs(environment)).toEqual([]);

        // A new container is a different backend: it is swept once again.
        expect(
          (await sweepExecs({ ...environment, containerId: "container-replaced" })).length,
        ).toBeGreaterThan(0);

        const restarted = new BackendRuntime({ emit: () => undefined });
        try {
          expect(await sweepExecs({ ...environment, status: "stopped" }, restarted)).toEqual([]);
        } finally {
          restarted.shutdown();
        }
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
