import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailedError } from "../command-capture.js";
import { withEnvironmentDraining } from "./readiness.js";
import {
  CONTAINER_REMOTE_SHELL_COMMAND,
  CONTAINER_REMOTE_SHELL_STOP_SCRIPT,
  stopContainerRemoteShell,
} from "./remote-shell.js";
import { CONTAINER_TERMINAL_PID_DIR_PREFIX } from "./scripts.js";
import { newContainerTerminalToken } from "./terminal-shell.js";

// The script cases start real `sleep` and `bash` processes.
setDefaultTimeout(30_000);

const spawned: Bun.Subprocess[] = [];
const directories: string[] = [];
afterEach(async () => {
  // Only the processes this file started, through their own handles.
  for (const child of spawned.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const shell = { containerId: "container-1", user: "1000", token: newContainerTerminalToken() };
const failing =
  (message: string, exitCode: number | null = 1) =>
  async () => {
    throw new CommandFailedError(message, { exitCode });
  };

test("a stop runs as the shell's own user and counts only proof as success", async () => {
  const runs: string[][] = [];
  const ok = await stopContainerRemoteShell(shell, true, async (_command, args = []) => {
    runs.push(args);
    return { stdout: "", stderr: "" };
  });
  expect(ok).toBe(true);
  expect(runs).toEqual([
    [
      "exec",
      "--user",
      "1000",
      "container-1",
      "sh",
      "-c",
      CONTAINER_REMOTE_SHELL_STOP_SCRIPT,
      "orkestrator-remote-shell-stop",
      shell.token,
    ],
  ]);
  const stop = (execute: ReturnType<typeof failing>, started = true) =>
    stopContainerRemoteShell(shell, started, execute);
  // Something survived, or the daemon could not say.
  expect(await stop(failing("Command failed", 1))).toBe(false);
  expect(await stop(failing("Cannot connect to the Docker daemon"))).toBe(false);
  expect(await stop(failing("Error response from daemon: Container container-1 is paused"))).toBe(
    false,
  );
  // No fence: nothing is running now, but a shell still starting would be missed.
  expect(await stop(failing("Command failed", 3), true)).toBe(true);
  expect(await stop(failing("Command failed", 3), false)).toBe(false);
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

test("the scripts hold no single quotes and parse", async () => {
  for (const script of [CONTAINER_REMOTE_SHELL_COMMAND, CONTAINER_REMOTE_SHELL_STOP_SCRIPT]) {
    expect(script).not.toContain("'");
    const check = Bun.spawn(["bash", "-n", "-c", script], { stdout: "ignore", stderr: "pipe" });
    expect(await new Response(check.stderr).text()).toBe("");
    expect(await check.exited).toBe(0);
  }
});

function scripts() {
  const root = mkdtempSync(join(tmpdir(), "remote-shell-test-"));
  directories.push(root);
  const local = (script: string) =>
    script.replaceAll(CONTAINER_TERMINAL_PID_DIR_PREFIX, join(root, "records-"));
  return {
    start: local(CONTAINER_REMOTE_SHELL_COMMAND),
    stop: local(CONTAINER_REMOTE_SHELL_STOP_SCRIPT),
  };
}
// The stop script reads /proc, so these run only where there is one. They
// signal nothing but processes carrying this test's random token.
const linux = test.skipIf(!existsSync("/proc/self/environ"));
function start(command: string[], token: string, detached = false) {
  const child = Bun.spawn(command, {
    env: { ...process.env, ORKESTRATOR_TERMINAL_SESSION: token },
    stdio: ["ignore", "pipe", "ignore"],
    detached,
  });
  spawned.push(child);
  return child;
}
async function stopScript(script: string, token: string) {
  const child = Bun.spawn(["sh", "-c", script, "test", token], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return child.exited;
}

linux("a stop ends detached and HUP-proof processes of the shell, and no others", async () => {
  const token = newContainerTerminalToken();
  const job = start(["sleep", "300"], token);
  const detached = start(["sleep", "300"], token, true);
  const stubborn = start(["bash", "-c", "trap '' HUP; echo up; sleep 300 & wait"], token);
  const other = start(["sleep", "300"], newContainerTerminalToken());
  const reader = stubborn.stdout.getReader();
  await reader.read();
  expect(await stopScript(scripts().stop, token)).toBe(0);
  await Promise.all([job.exited, detached.exited, stubborn.exited]);
  expect(stubborn.signalCode).toBe("SIGKILL");
  expect(other.exitCode).toBeNull();
});

linux("a shell that starts after its stop finds the fence and exits", async () => {
  const token = newContainerTerminalToken();
  const { start: launch, stop } = scripts();
  expect(await stopScript(stop, token)).toBe(0);
  const late = start(["bash", "--noprofile", "--norc", "-c", launch], token);
  expect(await new Response(late.stdout).text()).toBe("");
  expect(await late.exited).toBe(1);
});
