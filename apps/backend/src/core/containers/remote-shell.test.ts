import { expect, test } from "bun:test";
import { CommandFailedError } from "../command-capture.js";
import { withEnvironmentDraining } from "./readiness.js";
import { containerRemoteShellArgs, stopContainerRemoteShell } from "./remote-shell.js";
import { CONTAINER_REMOTE_SHELL_PROGRAM } from "./remote-shell-supervisor.js";
import { CONTAINER_ROOT_USER_ARGS } from "./scripts.js";
import { newContainerTerminalToken } from "./terminal-shell.js";

// What the supervisor does with real processes needs root in a container:
// tests/container-remote-shell-docker.test.ts.
const shell = { containerId: "container-1", token: newContainerTerminalToken() };
const failing =
  (message: string, exitCode: number | null = 1) =>
  async () => {
    throw new CommandFailedError(message, { exitCode });
  };

test("the supervisor runs as root with root's PATH, and the shell as node", () => {
  const args = containerRemoteShellArgs(shell);
  expect(args.slice(0, 2)).toEqual(["exec", "-it"]);
  expect(args.slice(2, 6)).toEqual([...CONTAINER_ROOT_USER_ARGS]);
  expect(args.slice(args.indexOf("run"), -1)).toEqual(["run", shell.token, "1000"]);
});

test("a stop counts only proof as success", async () => {
  const runs: string[][] = [];
  const ok = await stopContainerRemoteShell(shell, true, async (_command, args = []) => {
    runs.push(args);
    return { stdout: "", stderr: "" };
  });
  expect(ok).toBe(true);
  expect(runs).toEqual([
    [
      "exec",
      ...CONTAINER_ROOT_USER_ARGS,
      "--workdir",
      "/",
      "container-1",
      "/usr/bin/perl",
      "-e",
      CONTAINER_REMOTE_SHELL_PROGRAM,
      "stop",
      shell.token,
      "1000",
    ],
  ]);
  const stop = (execute: ReturnType<typeof failing>, started = true) =>
    stopContainerRemoteShell(shell, started, execute);
  // Something survived, the supervisor was lost, or the daemon could not say.
  expect(await stop(failing("Command failed", 1))).toBe(false);
  expect(await stop(failing("Command failed", 4))).toBe(false);
  expect(await stop(failing("Cannot connect to the Docker daemon"))).toBe(false);
  expect(await stop(failing("Error response from daemon: Container container-1 is paused"))).toBe(
    false,
  );
  // No Perl to stop it with, so none to start it with either.
  expect(await stop(failing("Command failed", 127), false)).toBe(true);
  expect(await stop(failing("Command failed", 127), true)).toBe(false);
  // The container is gone, and its processes with it.
  expect(await stop(failing("Error response from daemon: No such container: container-1"))).toBe(
    true,
  );
  expect(await stop(failing("Error response from daemon: container 0a1b2c is not running"))).toBe(
    true,
  );
});

test("a container being stopped gets no new exec and is not yet proof", async () => {
  let runs = 0;
  const stopped = await withEnvironmentDraining(
    { beginDrain: () => () => undefined },
    "env-1",
    shell.containerId,
    () =>
      stopContainerRemoteShell(shell, true, async () => {
        runs++;
        return { stdout: "", stderr: "" };
      }),
  );
  expect({ stopped, runs }).toEqual({ stopped: false, runs: 0 });
});

test("the supervisor program parses", async () => {
  const check = Bun.spawn(["perl", "-c", "-e", CONTAINER_REMOTE_SHELL_PROGRAM], {
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await new Response(check.stderr).text()).toContain("syntax OK");
  expect(await check.exited).toBe(0);
});
