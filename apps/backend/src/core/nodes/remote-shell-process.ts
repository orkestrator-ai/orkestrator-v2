import { userInfo } from "node:os";
import type { StorageService } from "../storage/index.js";
import { spawnPty, type PtyExitEvent, type PtyProcess } from "../pty.js";
import {
  assertContainerNotDraining,
  CONTAINER_REMOTE_SHELL_COMMAND,
  CONTAINER_TERMINAL_SESSION_ENV,
  containerRemoteShellReadyLine,
  newContainerTerminalToken,
  stopContainerRemoteShell,
} from "../containers/index.js";
import { portableWorker } from "../portable-worker.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/index.js";

const READY_TIMEOUT_MS = 8_000;
/** Startup text kept while waiting for the ready line; more means it is not coming. */
const MAX_STARTUP_OUTPUT = 64 * 1024;

export interface ShellProcess {
  /** Resolves once the shell itself runs; rejects when it never started. */
  ready: Promise<void>;
  onData(callback: (data: string) => void): void;
  onExit(callback: (event: PtyExitEvent) => void): void;
  write(data: string): void;
  /** True only when the shell is known to have stopped. Safe to call again. */
  stop(): Promise<boolean>;
}
export interface ShellDestination {
  scope: string;
  containerId?: string;
  launch: () => ShellProcess;
}
/** What the destination reads from the host. Tests replace it. */
export const shellHost = {
  spawnPty,
  stopContainerRemoteShell,
  portableWorker: (): boolean => !!portableWorker(),
  user: (): { uid: number; username: string; homedir: string } => userInfo(),
  geteuid: (): number | undefined => process.geteuid?.(),
  readyTimeoutMs: READY_TIMEOUT_MS,
};
export type ShellHost = typeof shellHost;

/**
 * Ends the local process tree. Once the root has gone its PID may belong to
 * someone else, so a finished process is never signalled again, and a stop
 * that could not be confirmed while it lived stays unconfirmed.
 */
function ptyStop(pty: PtyProcess) {
  let exited = false;
  let failed = false;
  pty.onExit(() => (exited = true));
  return async () => {
    if (!exited) failed = !(await pty.terminate());
    return !failed;
  };
}

function containerProcess(host: ShellHost, containerId: string): ShellProcess {
  assertContainerNotDraining(containerId);
  const token = newContainerTerminalToken();
  const shell = { containerId, user: "1000", token };
  const pty = host.spawnPty(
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
      CONTAINER_REMOTE_SHELL_COMMAND,
    ],
    { cols: 100, rows: 30 },
  );
  const line = containerRemoteShellReadyLine(token);
  const stopClient = ptyStop(pty);
  let started = false;
  let held = "";
  let listener: ((data: string) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      reject(new Error("The container shell did not start."));
    };
    const timer = setTimeout(fail, host.readyTimeoutMs);
    pty.onExit(fail);
    pty.onData((data) => {
      if (started && listener) return listener(data);
      held += data;
      if (started) return;
      // Docker's own errors never reach the agent: only text after the line does.
      const at = held.indexOf(line);
      const end = at < 0 ? -1 : held.indexOf("\n", at);
      if (end < 0) {
        if (held.length > MAX_STARTUP_OUTPUT) {
          held = "";
          fail();
        }
        return;
      }
      held = held.slice(end + 1);
      started = true;
      clearTimeout(timer);
      resolve();
    });
  });
  // The caller always awaits it, but a synchronous failure can come first.
  ready.catch(() => undefined);
  return {
    ready,
    onData(callback) {
      listener = callback;
      if (started && held) callback(held);
      held = "";
    },
    onExit: (callback) => void pty.onExit(callback),
    write: (data) => pty.write(data),
    async stop() {
      // The client's exit says nothing about the shell inside the container.
      const [client, inside] = await Promise.all([
        stopClient(),
        host.stopContainerRemoteShell(shell, started),
      ]);
      return client && inside;
    },
  };
}

// Do not enter the terminal registry, transcript history, or the event feed.
// No login files, inherited backend environment or interactive command history.
export async function destination(
  storage: StorageService,
  environmentId?: string,
  host: ShellHost = shellHost,
): Promise<ShellDestination> {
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
      launch: () => containerProcess(host, containerId),
    };
  }
  const user = host.user();
  if (user.uid <= 0 || host.geteuid() !== user.uid)
    throw new Error("A non-root account is required.");
  const worker = host.portableWorker();
  if (worker && user.username !== "bun") throw new Error("Unknown portable worker account.");
  return {
    scope: `${user.username} (uid ${user.uid}) · ${worker ? "portable worker" : "host"}`,
    launch() {
      const pty = host.spawnPty("/bin/sh", ["-i"], {
        cols: 100,
        rows: 30,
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
        // A failed spawn throws, so a returned process has started.
        ready: Promise.resolve(),
        onData: (callback) => void pty.onData(callback),
        onExit: (callback) => void pty.onExit(callback),
        write: (data) => pty.write(data),
        stop: ptyStop(pty),
      };
    },
  };
}
