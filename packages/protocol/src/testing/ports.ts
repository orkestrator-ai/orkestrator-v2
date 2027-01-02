/**
 * Port helpers for tests on a shared host.
 *
 * "Find a free port, release it, then bind it" races every other process on
 * the machine: production Orkestrator, other worktrees' suites and this
 * suite's own parallel workers all allocate ephemeral ports. Three ways out:
 *
 * - When the code under test can take an already-bound server, or binds port 0
 *   itself and reports what it got, nothing needs releasing: use
 *   `listenEphemeral` (or `Bun.serve({ port: 0 })`) and keep the server bound
 *   for the whole test. This is also how to hold a port taken on purpose.
 * - When the code under test must be given a fixed port number to bind later
 *   (a configured listener, a child process's flag), take it from
 *   `freeLoopbackPort`: the OS hands those numbers to no other program, and
 *   no other caller on the machine gets one while it is claimed.
 * - When such a port must come from the OS's own range, the gap cannot be
 *   closed. Pick the port inside `start` and wrap the whole start in
 *   `retryOnAddressInUse`, so a port lost to another process costs a retry
 *   with a fresh port instead of a failed test.
 */
import { createSocket } from "node:dgram";
import { connect, createServer, type Server, type Socket } from "node:net";

const ADDRESS_IN_USE_MESSAGES = [
  /\bEADDRINUSE\b/,
  /address already in use/i,
  // Bun.serve: "Failed to start server. Is port 4321 in use?"
  /\bIs port \d+ in use\?/i,
];

/**
 * Whether `error` reports a port already taken: `code === "EADDRINUSE"` (Node
 * `net`/`http`, `Bun.serve`, `Bun.listen`) or one of the message forms Bun and
 * Node use when a wrapper has dropped the code.
 */
export function isAddressInUseError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === "EADDRINUSE") return true;
  if (typeof message !== "string") return false;
  return ADDRESS_IN_USE_MESSAGES.some((pattern) => pattern.test(message));
}

export type RetryOnAddressInUseOptions = {
  /** Total calls to `start`, including the first. Default 5. */
  attempts?: number;
};

/**
 * Calls `start` until it resolves, retrying only when it rejects because a
 * port was already in use. Any other rejection is rethrown at once, and the
 * last EADDRINUSE is rethrown once `attempts` calls have failed.
 *
 * `start` must choose its port afresh on every call (it receives the 1-based
 * attempt number) and must release anything it bound before rejecting;
 * retrying the same lost port only fails again.
 */
export async function retryOnAddressInUse<T>(
  start: (attempt: number) => Promise<T>,
  { attempts = 5 }: RetryOnAddressInUseOptions = {},
): Promise<T> {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError(`retryOnAddressInUse needs at least one attempt, got ${attempts}`);
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await start(attempt);
    } catch (error) {
      if (!isAddressInUseError(error) || attempt >= attempts) throw error;
    }
  }
}

export type EphemeralListener<S extends Server> = {
  server: S;
  port: number;
  /** Stops listening; resolves once the server has closed. */
  close: () => Promise<void>;
};

/**
 * Binds `server` (a new `net` server by default; an `http` server works too)
 * to port 0 on `host` and resolves with the port the OS chose. The server stays
 * bound until `close` is called, so no other process can take the port.
 */
export async function listenEphemeral<S extends Server = Server>(
  server: S = createServer() as S,
  host = "127.0.0.1",
): Promise<EphemeralListener<S>> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null || !address.port) {
    server.close();
    throw new Error("listenEphemeral: the server reported no bound port");
  }
  return {
    server,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** The production gateway and Control MCP ports, and the host session's MCP port. */
export const FORBIDDEN_PORTS: ReadonlySet<number> = new Set([34121, 34122, 45507]);

/**
 * Below the default ranges the OS assigns ports from (Linux 32768–60999, macOS
 * 49152–65535), so no program that asks for "any port" is given one of these.
 * Above 20000–31999, whose blocks Orkestrator reserves for environments
 * (`ENVIRONMENT_PORT_RANGE_START` in the backend's `environments/isolation.ts`).
 */
export const LOOPBACK_PORT_RANGE = { first: 32_000, last: 32_767 } as const;

/** Releases a claimed port for other callers. */
type ReleaseClaim = () => Promise<void>;

/**
 * Where {@link freeLoopbackPorts} finds its candidates: a port number to try,
 * and a claim on exactly that port, or null when it is taken or claimed.
 */
export interface LoopbackPortProbe {
  candidate(): number;
  claim(port: number): Promise<ReleaseClaim | null>;
}

/**
 * Holds the UDP port of the same number. TCP and UDP ports are separate, so the
 * server the port is meant for can still bind it, while a second claim is
 * refused by the OS, from any process. The OS drops the claim when this
 * process ends, however it ends, so no lock file is ever left behind.
 */
function claimUdpPort(port: number): Promise<ReleaseClaim | null> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.close();
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(error);
    });
    socket.bind({ port, address: "127.0.0.1", exclusive: true }, () => {
      // A claim must not keep its process alive.
      socket.unref();
      resolve(() => new Promise<void>((done) => socket.close(() => done())));
    });
  });
}

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/**
 * macOS lets 127.0.0.1 be bound beside a listener on every address, so a bind
 * alone misses one. Only a refused connection shows that nothing listens; any
 * other error says nothing about the port, so it rejects.
 */
function answers(port: number, open: LoopbackPortChecks["connect"]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = open(port);
    const settle = (answered: boolean) => {
      socket.destroy();
      resolve(answered);
    };
    socket.once("connect", () => settle(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") return settle(false);
      socket.destroy();
      reject(error);
    });
    // Neither accepted nor refused: something holds the port.
    socket.setTimeout(1_000, () => settle(true));
  });
}

/** The system calls behind a claim. A test replaces one to act out another platform or a failure. */
export interface LoopbackPortChecks {
  claimUdp(port: number): Promise<ReleaseClaim | null>;
  canBind(port: number): Promise<boolean>;
  connect(port: number): Socket;
}

/**
 * Claims `port` when nothing holds it, else resolves null. A check that fails
 * for any other reason rejects, and leaves no claim behind.
 */
export async function claimLoopbackPort(
  port: number,
  checks: Partial<LoopbackPortChecks> = {},
): Promise<ReleaseClaim | null> {
  const release = await (checks.claimUdp ?? claimUdpPort)(port);
  if (!release) return null;
  const open = checks.connect ?? ((target) => connect({ port: target, host: "127.0.0.1" }));
  try {
    if ((await (checks.canBind ?? canBind)(port)) && !(await answers(port, open))) return release;
  } catch (error) {
    await release();
    throw error;
  }
  await release();
  return null;
}

export const loopbackPortProbe: LoopbackPortProbe = {
  candidate: () =>
    LOOPBACK_PORT_RANGE.first +
    Math.floor(Math.random() * (LOOPBACK_PORT_RANGE.last - LOOPBACK_PORT_RANGE.first + 1)),
  claim: (port) => claimLoopbackPort(port),
};

const claims = new Map<number, ReleaseClaim>();

/**
 * `count` distinct loopback ports nothing listens on, for a server that must be
 * told its port before it starts. Each stays claimed until
 * {@link releaseLoopbackPorts} or the end of this process, and until then no
 * other caller of this function on the machine gets it. The caller keeps the
 * process that asked alive while the port is in use.
 *
 * {@link FORBIDDEN_PORTS} are refused before anything binds them: the
 * production ports are never bound, not even for a moment.
 */
export async function freeLoopbackPorts(
  count: number,
  probe: LoopbackPortProbe = loopbackPortProbe,
  attempts = 200,
): Promise<number[]> {
  const chosen = new Map<number, ReleaseClaim>();
  try {
    for (let attempt = 0; attempt < attempts && chosen.size < count; attempt++) {
      const port = probe.candidate();
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      if (FORBIDDEN_PORTS.has(port) || chosen.has(port) || claims.has(port)) continue;
      const release = await probe.claim(port);
      if (release) chosen.set(port, release);
    }
    if (chosen.size < count) throw new Error("No free loopback ports outside the production ports");
  } catch (error) {
    await Promise.all([...chosen.values()].map((release) => release()));
    throw error;
  }
  for (const [port, release] of chosen) claims.set(port, release);
  return [...chosen.keys()];
}

/** One port from {@link freeLoopbackPorts}. */
export async function freeLoopbackPort(): Promise<number> {
  const [port] = await freeLoopbackPorts(1);
  return port!;
}

/**
 * Ends this process's claims on `ports`, or on every port it claimed. Call it
 * once the server using them has stopped: from `afterEach`, or from whatever
 * stops that server. A port this process does not hold is ignored.
 */
export async function releaseLoopbackPorts(
  ports: readonly number[] = [...claims.keys()],
): Promise<void> {
  const releases: ReleaseClaim[] = [];
  for (const port of ports) {
    const release = claims.get(port);
    if (!release) continue;
    // Taken out at once, so a port named twice is not released twice.
    claims.delete(port);
    releases.push(release);
  }
  await Promise.all(releases.map((release) => release()));
}
