/**
 * Runs a command in a network namespace of its own whose only interface is
 * loopback, so host interface changes cannot reach it:
 *
 *   bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts
 *
 * On Linux, Chromium aborts in-flight requests, loopback included, with
 * `net::ERR_NETWORK_CHANGED` whenever a host interface appears or disappears,
 * which other builds' Docker networks do all the time (flake 2340). Under
 * Docker network churn the component browser suite lost 850 of the first
 * 1,024 cases that way; inside the namespace, under the same churn, it lost
 * none (to-do 7020, retired; docs/development/agent-testing.md, "Loopback
 * namespace qualification").
 *
 * Only for suites that need nothing beyond loopback. The namespace is an
 * unprivileged user namespace, so the command runs as uid 0 inside it and
 * changes nothing on the host. Elsewhere (macOS, a kernel that refuses
 * unprivileged user namespaces, a host without `ip`), or with
 * `ORKESTRATOR_E2E_HOST_NETWORK=1`, the command runs on the host network.
 *
 * `--free-port NAME` (repeatable, before `--`) gives a review validation run
 * on the host network its own port: when `ORKESTRATOR_REVIEW_VALIDATION=1` and
 * `NAME` is unset, it sets `NAME` to a port the kernel just handed out. A
 * suite's fixed default port (1422 for the component suite) is otherwise taken
 * by whatever else on the host listens there: a person's dev server, another
 * checkout's fixture server, and the run fails before a test starts. Inside
 * the namespace every port is free, so nothing is set there; a person's own
 * run keeps the default so it can reuse a server they left running.
 *
 * `--caller-user` (before `--`) runs the command as the caller's own uid and
 * gid instead of uid 0, in a second user namespace inside the first. Electron
 * needs it: Chromium refuses to start its sandbox as root.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";

export const HOST_NETWORK_ENV = "ORKESTRATOR_E2E_HOST_NETWORK";

/** `unshare` and `sh` exec in place, so the process is the command itself. */
const NAMESPACE_ARGS = ["--user", "--map-root-user", "--net"];
const RAISE_LOOPBACK = 'ip link set lo up && exec "$@"';

export interface CallerUser {
  uid: number;
  gid: number;
}

/** Only uid 0 may raise loopback, so the caller's ids come back one namespace further in. */
const callerUserArgs = ({ uid, gid }: CallerUser) => [
  "unshare",
  "--user",
  `--map-user=${uid}`,
  `--map-group=${gid}`,
];

export interface LoopbackPlan {
  command: string;
  args: string[];
  /** Whether the command gets its own loopback-only network. */
  isolated: boolean;
  /** Why it runs on the host network, when there is something worth saying. */
  reason?: string;
}

export type IsolationProbe = { ok: true } | { ok: false; reason: string };

const PROBE_TIMEOUT_MS = 5_000;
const MAX_REASON_DETAIL = 160;

/**
 * Names why the namespace probe failed, so the fallback notice in a review
 * validation log on another host says which prerequisite is missing (to-do
 * 7020 task 2, retired): `unshare`, `ip`, or the kernel's permission.
 */
export function classifyIsolationProbe(result: {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error & { code?: string };
  stderr?: string | null;
}): IsolationProbe {
  if (result.error?.code === "ENOENT") return { ok: false, reason: "`unshare` is not installed" };
  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason: `the namespace probe did not finish within ${PROBE_TIMEOUT_MS / 1000} s`,
    };
  }
  if (result.error) {
    const detail = (result.error.code || result.error.name).slice(0, MAX_REASON_DETAIL);
    return { ok: false, reason: `the namespace probe failed (${detail})` };
  }
  if (result.signal) {
    return { ok: false, reason: `the namespace probe was terminated by ${result.signal}` };
  }
  if (result.status === 0) return { ok: true };
  const detail = (result.stderr ?? "").trim().split("\n")[0]!.trim().slice(0, MAX_REASON_DETAIL);
  if (result.status === 127 && /failed to execute ip\b/.test(detail)) {
    return { ok: false, reason: "`ip` (iproute2) is not installed" };
  }
  return {
    ok: false,
    reason: `this host refused an unprivileged user and network namespace (${detail || `exit ${result.status}`})`,
  };
}

/** Whether this host can create an unprivileged network namespace and raise its loopback, and if not why. */
export function probeNetworkIsolation(user?: CallerUser): IsolationProbe {
  const raise = ["ip", "link", "set", "lo", "up"];
  const args = user ? ["sh", "-c", RAISE_LOOPBACK, "sh", ...callerUserArgs(user), "true"] : raise;
  return classifyIsolationProbe(
    spawnSync("unshare", [...NAMESPACE_ARGS, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
      timeout: PROBE_TIMEOUT_MS,
    }),
  );
}

export function canIsolateNetwork(): boolean {
  return probeNetworkIsolation().ok;
}

export function loopbackNamespacePlan(
  command: readonly string[],
  options: {
    platform: NodeJS.Platform;
    env: Record<string, string | undefined>;
    probe: () => IsolationProbe;
    /** Run the command as this user rather than uid 0. */
    user?: CallerUser;
  },
): LoopbackPlan {
  const [program, ...rest] = command;
  if (!program) throw new Error("Usage: bun scripts/loopback-network.ts -- <command> [args...]");
  const host = (reason?: string): LoopbackPlan => ({
    command: program,
    args: rest,
    isolated: false,
    ...(reason ? { reason } : {}),
  });
  if (options.env[HOST_NETWORK_ENV] === "1") return host(`${HOST_NETWORK_ENV}=1`);
  // Docker Desktop keeps its bridges inside its VM, so other platforms see no churn.
  if (options.platform !== "linux") return host();
  const probe = options.probe();
  if (!probe.ok) return host(probe.reason);
  return {
    command: "unshare",
    args: [
      ...NAMESPACE_ARGS,
      "sh",
      "-c",
      RAISE_LOOPBACK,
      "sh",
      ...(options.user ? callerUserArgs(options.user) : []),
      program,
      ...rest,
    ],
    isolated: true,
  };
}

export const REVIEW_VALIDATION_ENV = "ORKESTRATOR_REVIEW_VALIDATION";

/** Splits `[--caller-user] [--free-port NAME ...] -- command...` into its options and the command. */
export function parseLoopbackArgs(argv: readonly string[]): {
  freePorts: string[];
  callerUser: boolean;
  command: string[];
} {
  const freePorts: string[] = [];
  let callerUser = false;
  let index = 0;
  while (index < argv.length && argv[index] !== "--") {
    const option = argv[index]!;
    if (option === "--caller-user") {
      callerUser = true;
      index += 1;
      continue;
    }
    if (option !== "--free-port") break;
    const name = argv[index + 1];
    if (!name || !/^[A-Z_][A-Z0-9_]*$/.test(name))
      throw new Error("--free-port needs an environment variable name");
    freePorts.push(name);
    index += 2;
  }
  if (argv[index] === "--") index += 1;
  return { freePorts, callerUser, command: argv.slice(index) };
}

/**
 * The `--free-port` variables this run must set: only for review validation
 * on the host network, and never one the caller already chose.
 */
export function portsToAssign(
  names: readonly string[],
  options: { isolated: boolean; env: Record<string, string | undefined> },
): string[] {
  if (options.isolated || options.env[REVIEW_VALIDATION_ENV] !== "1") return [];
  return [...new Set(names)].filter((name) => !options.env[name]);
}

/** Probe a candidate port; launch retries handle a competing bind after this socket closes. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no port was assigned"))));
    });
  });
}

if (import.meta.main) {
  const { freePorts, callerUser, command } = parseLoopbackArgs(process.argv.slice(2));
  const user = callerUser ? { uid: process.getuid!(), gid: process.getgid!() } : undefined;
  const plan = loopbackNamespacePlan(command, {
    platform: process.platform,
    env: process.env,
    probe: () => probeNetworkIsolation(user),
    ...(user ? { user } : {}),
  });
  if (plan.isolated)
    console.error("[loopback-network] running in a private loopback-only network namespace");
  else if (plan.reason)
    console.error(
      `[loopback-network] running on the host network (${plan.reason}); host interface changes can abort browser requests (flake 2340)`,
    );
  const env = { ...process.env };
  const assigned = portsToAssign(freePorts, { isolated: plan.isolated, env });
  for (const name of assigned) {
    env[name] = String(await freeLoopbackPort());
    console.error(`[loopback-network] review validation: ${name}=${env[name]} for this run`);
  }
  // Forwarding handlers exist before the command does (AGENTS.md invariant 16):
  // the command can announce readiness as soon as it starts, and a signal that
  // reached this script before its handlers would kill it with the default
  // action and orphan the command (flake 9943).
  let child: ReturnType<typeof spawn> | undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => child?.kill(signal));
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      stopping = true;
    });
  const launch = (attempt: number) => {
    let collision = false;
    let spawnFailed = false;
    let tail = "";
    child = spawn(plan.command, plan.args, { stdio: ["inherit", "pipe", "pipe"], env });
    const observe = (chunk: Buffer, output: NodeJS.WriteStream) => {
      if (!output.write(chunk)) {
        child?.stdout?.pause();
        child?.stderr?.pause();
        output.once("drain", () => {
          child?.stdout?.resume();
          child?.stderr?.resume();
        });
      }
      tail = (tail + chunk.toString()).slice(-8192);
      // Retry only an explicit collision on a port this wrapper chose: Vite's
      // and Node's wording, or Playwright's for a `webServer` it may not reuse.
      collision ||= assigned.some((name) =>
        new RegExp(
          "(?:Port " +
            env[name] +
            " is already in use|EADDRINUSE[^\\n]*:" +
            env[name] +
            "\\b|:" +
            env[name] +
            " is already used, make sure that nothing is running)",
          "i",
        ).test(tail),
      );
    };
    child.stdout!.on("data", (chunk) => observe(chunk, process.stdout));
    child.stderr!.on("data", (chunk) => observe(chunk, process.stderr));
    child.on("error", (error) => {
      spawnFailed = true;
      console.error(`[loopback-network] ${error.message}`);
      process.exitCode = 127;
    });
    child.on("close", async (code, signal) => {
      if (spawnFailed) return;
      if (!stopping && !signal && code !== 0 && collision && attempt < 3) {
        try {
          for (const name of assigned) env[name] = String(await freeLoopbackPort());
        } catch {
          console.error("[loopback-network] could not allocate replacement ports");
          process.exitCode = 1;
          return;
        }
        if (stopping) {
          process.exitCode = 1;
          return;
        }
        console.error("[loopback-network] chosen port was taken; retrying with fresh ports");
        launch(attempt + 1);
        return;
      }
      if (!signal) {
        process.exitCode = code ?? 1;
        return;
      }
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  };
  launch(1);
}
