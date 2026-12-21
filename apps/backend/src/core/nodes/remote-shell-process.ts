import { userInfo } from "node:os";
import type { StorageService } from "../storage/index.js";
import { spawnPty, type PtyProcess } from "../pty.js";
import {
  assertContainerNotDraining,
  closeContainerTerminalShell,
  newContainerTerminalToken,
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  CONTAINER_TERMINAL_SESSION_ENV,
} from "../containers/index.js";
import { portableWorker } from "../portable-worker.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/index.js";

export interface ShellProcess {
  pty: PtyProcess;
  stop: () => Promise<void>;
}
export interface ShellDestination {
  scope: string;
  containerId?: string;
  launch: () => ShellProcess;
}

// Do not enter the terminal registry, transcript history, or the event feed.
// No login files, inherited backend environment or interactive command history.
export async function destination(
  storage: StorageService,
  environmentId?: string,
): Promise<ShellDestination> {
  const size = { cols: 100, rows: 30 };
  if (environmentId !== undefined) {
    const env = await storage.getEnvironment(environmentId);
    if (
      !env ||
      env.environmentType !== "containerized" ||
      env.status !== "running" ||
      !env.containerId ||
      !/^[a-f0-9]{12,64}$/.test(env.containerId)
    )
      throw new Error("A running container is required.");
    const policy = resolveNativeAgentExecutionPolicy(
      env,
      "interactive-native",
      env.agentSettings?.executionPolicy,
    );
    if (
      policy.sandbox !== "container" ||
      policy.approvals !== "auto-approve" ||
      policy.toolPolicy ||
      policy.capabilityPolicy
    )
      throw new Error("This environment restricts shell access.");
    const containerId = env.containerId;
    return {
      scope: `node (uid 1000) · container ${environmentId} · /workspace`,
      containerId,
      launch() {
        assertContainerNotDraining(containerId);
        const token = newContainerTerminalToken();
        const shell = { containerId, user: "1000", token };
        const pty = spawnPty(
          "docker",
          [
            "exec",
            "-it",
            "--user",
            shell.user,
            "--workdir",
            "/workspace",
            "--env",
            `${CONTAINER_TERMINAL_SESSION_ENV}=${token}`,
            "--env",
            "HISTFILE=/dev/null",
            containerId,
            "/bin/bash",
            "--noprofile",
            "--norc",
            "-c",
            CONTAINER_TERMINAL_PID_RECORD_COMMAND + "\nexec /bin/bash --noprofile --norc -i",
          ],
          size,
        );
        return {
          pty,
          async stop() {
            await Promise.all([
              closeContainerTerminalShell(shell, new AbortController().signal),
              pty.terminate(),
            ]);
          },
        };
      },
    };
  }
  const user = userInfo();
  if (user.uid <= 0 || process.geteuid?.() !== user.uid)
    throw new Error("A non-root account is required.");
  if (portableWorker() && user.username !== "bun")
    throw new Error("Unknown portable worker account.");
  return {
    scope: `${user.username} (uid ${user.uid}) · ${portableWorker() ? "portable worker" : "host"}`,
    launch() {
      const pty = spawnPty("/bin/sh", ["-i"], {
        ...size,
        cwd: user.homedir,
        env: {
          HOME: user.homedir,
          USER: user.username,
          LOGNAME: user.username,
          PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
          HISTFILE: "/dev/null",
          TERM: "xterm-256color",
          LANG: "en_US.UTF-8",
        },
      });
      return {
        pty,
        async stop() {
          await pty.terminate();
        },
      };
    },
  };
}
