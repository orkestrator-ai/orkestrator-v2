/**
 * Shared fixture harness for the `acp-*.test.ts` suites,
 * split out of `index.test.ts` on 2026-08-16.
 *
 * All 9 suites in the group need this same preamble. Duplicating it per file
 * left 9 copies to keep in sync, which is what CLAUDE.md > "Bun
 * `mock.module()` Rules" warns against, so it lives here and the suites import
 * what they use.
 *
 * Importing this module also registers the group's shared hooks, so it must be
 * imported before anything that depends on them. It is named `.ts`, not
 * `.test.ts`, so the runner does not collect it as a suite.
 *
 * That name also keeps it inside `tsconfig.json`, which excludes `*.test.ts`.
 * It is the only file in this package that uses `bun:test` and the `Bun`
 * global, which is why the package's `types` includes `bun` alongside `node`.
 * Dropping that would fail `bun run typecheck` on this file alone.
 *
 * This assumes `bun test --parallel` (which implies `--isolate`), the mode
 * the testing guide mandates: each test file gets a fresh module registry, so this
 * module is evaluated once per file exactly as the duplicated preambles were.
 */
import { parseLogRecordLine } from "@orkestrator/protocol/logger";
import { PARENT_PID_ENV } from "@orkestrator/protocol/parent-watchdog";
import { afterAll, afterEach, beforeAll, expect, jest } from "bun:test";

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { createServer } from "node:net";
import { createInterface } from "node:readline";

import { promises as fs } from "node:fs";

import os from "node:os";

import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
import {
  BRIDGE_LOG_RELAY_ENV,
  LOG_FORMAT_ENV,
  LOG_LEVEL_ENV,
} from "@orkestrator/protocol/node/logger-environment";

/** The default agent: no vendor quirks, unlike a fixture that asks for `grok`. */
const FIXTURE_PROVIDER_ID = "acp-fixture";

export const here = dirname(fileURLToPath(import.meta.url));

type NativeWebPlatform = {
  fetch: typeof fetch;
  AbortController: typeof AbortController;
};

// The repository-wide test preload installs Happy DOM's browser-like fetch and
// abort classes. Keep Bun's matching native pair for loopback integration
// requests: Bun 1.4 rejects Happy DOM's AbortSignal at the native fetch boundary.
//
// The key is spelled out here rather than imported from `tests/register-dom.ts`:
// importing that module from a bridge package evaluates it a second time, and
// `GlobalRegistrator.register()` throws once Happy DOM is already registered.
// Duplication means the two spellings can drift, so a miss is reported rather
// than absorbed — silently falling back to Happy DOM's constructor puts these
// tests straight back to aborting requests that were never sent, which surfaces
// as an unattributable five-second `waitFor` timeout instead of a failure that
// names its own cause.
const NATIVE_WEB_PLATFORM_KEY = Symbol.for("orkestrator.tests.native-web-platform");

const nativeWebPlatform = (
  globalThis as typeof globalThis & {
    [key: symbol]: NativeWebPlatform | undefined;
  }
)[NATIVE_WEB_PLATFORM_KEY];

// `happyDOM` is the registrator's own marker global, so it answers "was the
// preload applied?" without depending on which classes it chose to replace.
// Identity checks cannot: `globalThis.fetch` is never `Bun.fetch` even in a
// plain Bun process.
if (!nativeWebPlatform && "happyDOM" in globalThis) {
  throw new Error(
    `Happy DOM is registered but ${String(NATIVE_WEB_PLATFORM_KEY)} is missing. ` +
      "tests/register-dom.ts must publish Bun's pre-registration fetch and abort " +
      "constructors under that key, or every aborting request here is rejected " +
      "before it is sent.",
  );
}

/**
 * A Grok bridge's activity answer carries `contentRevision`
 * (`<process generation>:<session revision>`) so the backend can tell new
 * content from a repeated read; other ACP providers omit it.
 */
export const GROK_CONTENT_REVISION = expect.stringMatching(/^[0-9a-f-]{36}:\d+$/);

export const nativeFetch = nativeWebPlatform?.fetch ?? Bun.fetch;

/**
 * The body of a `GET /session/:id/activity` answer without its
 * `changeEvidence` spool position (2033), which is checked here for shape so
 * the tests can compare only the activity they are about.
 */
export async function activityBody(response: Response): Promise<any> {
  const { changeEvidence, ...rest } = (await response.json()) as Record<string, unknown>;
  expect(changeEvidence).toMatchObject({ epoch: expect.any(String), cursor: expect.any(Number) });
  return rest;
}
export const NativeAbortController = nativeWebPlatform?.AbortController ?? AbortController;

export const children = new Set<ChildProcessWithoutNullStreams>();

export const temporaryDirectories = new Set<string>();

/**
 * A hang watchdog for tests that drive real bridge children, not a performance
 * assertion. `spawnBridge` waits for the child's own `server.listening` line
 * and nearly every body then polls real product state with further `waitFor`
 * calls; each of those waits ends on its signal, never on this number. Under
 * aggregate-suite spawn contention (or a core shared with busy loops) a cold
 * `bun index.ts` has been observed taking longer than the former 5 s test and
 * 15 s startup budgets while making progress, which is the flake family in
 * `docs/tests/flaky-tests/agent-bridges/`. The budget therefore sits above the
 * sum of the waits it contains (a wait must stay below it so its bounded
 * diagnostic prints instead of Bun's generic "test timed out"), and only a
 * wait that never gets its signal reaches it.
 */
export const BRIDGE_TEST_TIMEOUT_MS = 180_000;

jest.setTimeout(BRIDGE_TEST_TIMEOUT_MS);

/** Smallest valid PNG, so attachment tests exercise real image bytes. */
export const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export async function cleanupTrackedResources(): Promise<void> {
  // A signal is only a request. Await every exit before deleting its state
  // directory or allowing the next test to start another bridge; otherwise
  // bridge-heavy files accumulate shutting-down children under parallel load.
  await Promise.all(Array.from(children, (child) => stopChild(child)));
  await Promise.all(
    Array.from(temporaryDirectories, (directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
}

afterEach(cleanupTrackedResources);

export async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(resolve(os.tmpdir(), "acp-bridge-test-"));
  // Keep child CWDs and fixture paths in the same namespace on macOS, where
  // tmpdir() may use /var while spawned processes report /private/var.
  const canonical = await fs.realpath(directory);
  temporaryDirectories.add(canonical);
  return canonical;
}

export async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to reserve test port");
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return address.port;
}

export const MAX_WAIT_DIAGNOSTIC_BYTES = 4 * 1024;

/**
 * Bounds the timeout diagnostic. Several suites deliberately drive a transcript
 * to the megabyte-scale `ACP_MAX_TRANSCRIPT_BYTES` floor, and serializing the
 * whole snapshot into a failure message writes that much agent text and tool
 * arguments into the saved test log for every timeout.
 */
export function describeWaitValue(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    return "<unserializable>";
  }
  return serialized.length <= MAX_WAIT_DIAGNOSTIC_BYTES
    ? serialized
    : `${serialized.slice(0, MAX_WAIT_DIAGNOSTIC_BYTES)}… (${serialized.length} chars, truncated)`;
}

export function isRetryableWaitError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ConnectionRefused" || error.code === "ECONNREFUSED";
}

/**
 * A hang watchdog on a wait for real product state, not a latency bound.
 * Deliberately below {@link BRIDGE_TEST_TIMEOUT_MS}. A wait that could outlast
 * the per-test budget loses the race to Bun's generic "test timed out", and the
 * bounded diagnostic below — the whole reason this helper exists — never prints.
 */
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000;

/**
 * Starting a fresh bridge is a process-readiness boundary, not an ordinary
 * state poll. It ends on the child's own `server.listening` line and a
 * successful auth check; this is only the watchdog for a child that never
 * announces. With six busy loops sharing the test's core, bridge-restart tests
 * failed at the former 5 s / 15 s / 30 s budgets and passed with these.
 */
export const BRIDGE_STARTUP_TIMEOUT_MS = 90_000;

export async function waitFor<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let latest: T | undefined;
  let lastRetryableCode: string | undefined;
  while (Date.now() < deadline) {
    try {
      latest = await read();
      if (accept(latest)) return latest;
    } catch (error) {
      // The bridge child can still be binding, or Bun may already have killed it
      // after a test timeout. Retry until the deadline so a refused connection
      // becomes a bounded wait diagnostic instead of an unhandled rejection.
      if (!isRetryableWaitError(error)) throw error;
      lastRetryableCode = String((error as { code: unknown }).code);
    }
    await Bun.sleep(20);
  }
  // Report the swallowed code as well. When every read was refused `latest` was
  // never assigned, so without this the message is a bare `undefined` — which is
  // exactly the case where the retried error is the only useful evidence.
  const cause = lastRetryableCode ? ` (last error: ${lastRetryableCode})` : "";
  throw new Error(`Timed out waiting for ACP state: ${describeWaitValue(latest)}${cause}`);
}

export function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export async function spawnBridge(
  options: {
    port?: number;
    token?: string;
    stateDirectory?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
  startup: {
    reservePort?: () => Promise<number>;
    spawnChild?: (env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;
    timeoutMs?: number;
  } = {},
): Promise<{
  child: ChildProcessWithoutNullStreams;
  base: string;
  headers: Record<string, string>;
}> {
  const token = options.token ?? "integration-test-token";
  // A live Orkestrator process exports ACP_STATE_DIR. Inheriting it would
  // restore that environment's sessions into this test bridge, so a
  // MAX_SESSIONS=1 rollback test 429s before it can fail closed, and
  // /global/models merges the fixture catalogue with whatever was persisted.
  const stateDirectory = options.stateDirectory ?? (await temporaryDirectory());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Readiness below recognizes the info-level text announcement. Agent tools
    // can run this harness under a parent configured for JSON or error-only logs.
    [LOG_FORMAT_ENV]: "text",
    [LOG_LEVEL_ENV]: "info",
    ACP_PROVIDER: FIXTURE_PROVIDER_ID,
    ACP_AGENT_PATH: resolve(here, "testing/fake-agent.ts"),
    ACP_BRIDGE_TOKEN: token,
    HOSTNAME: "127.0.0.1",
    ACP_STATE_DIR: stateDirectory,
    // The bridge fingerprints Grok's MCP configuration at every child spawn;
    // point it at a scratch home rather than the developer's own.
    GROK_HOME: join(stateDirectory, "grok-home"),
    // The bridge runs in this repository, so measuring shell fixtures would
    // snapshot the suite's own checkout on every command. A test that wants
    // measurement passes `ACP_MEASURE_COMMAND_CHANGES: undefined` and a `CWD`.
    ACP_MEASURE_COMMAND_CHANGES: "0",
  };
  delete env[BRIDGE_LOG_RELAY_ENV];
  delete env.ACP_MAX_SESSIONS;
  // A suite run from inside an Orkestrator agent inherits that environment's
  // control variables. The agent MCP credential changes what the fake agent is
  // handed (it then never starts, so a `start:` wait never resolves), and the
  // backend's parent PID would make every test bridge shut itself down the
  // moment the real backend restarts. Watch this test process instead, which is
  // the bridge's actual owner. A test that needs any of them passes it in
  // `options.env`, applied below.
  delete env.ORKESTRATOR_AGENT_MCP_URL;
  delete env.ORKESTRATOR_AGENT_MCP_TOKEN;
  env[PARENT_PID_ENV] = String(process.pid);
  // Grok fixtures run signed in. Without a login the bridge never starts Grok
  // (its `authenticate` would wait on an interactive sign-in), so a test that
  // means "signed out" points `GROK_AUTH_FILE` at a missing file instead.
  if (!options.env || !("GROK_HOME" in options.env || "GROK_AUTH_FILE" in options.env)) {
    await fs.mkdir(env.GROK_HOME!, { recursive: true });
    await fs.writeFile(join(env.GROK_HOME!, "auth.json"), "{}");
  }
  Object.assign(env, options.env);
  // The child inherits this process's environment, so a test that pins a
  // fail-closed default has to prove the variable is genuinely absent rather
  // than merely unmentioned. An explicit `undefined` in `options.env` deletes
  // it instead of leaking whatever the developer's or CI shell exported.
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
  }
  if (!("ACP_PROVIDER_CONFIG" in (options.env ?? {}))) delete env.ACP_PROVIDER_CONFIG;
  if (env.ACP_PROVIDER === FIXTURE_PROVIDER_ID && options.env?.ACP_PROVIDER_CONFIG === undefined) {
    env.ACP_PROVIDER_CONFIG = JSON.stringify({
      id: FIXTURE_PROVIDER_ID,
      name: "ACP test fixture",
      executable: env.ACP_AGENT_PATH,
      argv: [],
      env: {},
      requiresAuthenticate: false,
      modeMap: { agent: "build", plan: "plan" },
      extensionPrefixes: ["cursor/"],
      acknowledgedExtensionMethods: ["cursor/task", "cursor/update_todos"],
      modelUpdateMethods: ["cursor/models/update"],
      sessionUpdateMethods: ["cursor/session/update"],
    });
  }
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  // The released reservation can be claimed by another worker, even one with
  // the same token. Require this child's post-bind announcement before probing
  // authentication. A child that loses the bind is retried on a fresh port.
  const launch =
    startup.spawnChild ??
    ((childEnv: NodeJS.ProcessEnv) =>
      spawn(process.execPath, [resolve(here, "index.ts")], {
        cwd: resolve(here, "../../.."),
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      }));
  for (let attempt = 1; ; attempt += 1) {
    const port = options.port ?? (await (startup.reservePort ?? unusedPort)());
    const child = launch({ ...env, PORT: String(port) });
    children.add(child);
    const base = `http://127.0.0.1:${port}`;
    let listening = false;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line.startsWith("[bridge.acp] server.listening") && line.includes(` port=${port}`)) {
        listening = true;
      }
      // A bridge relaying to the backend writes the same line as a record.
      const record = parseLogRecordLine(line);
      if (record?.event === "server.listening" && record.fields?.port === port) listening = true;
    });
    let ready: "ready" | "exited" | "starting";
    try {
      ready = await waitFor(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) return "exited" as const;
          if (!listening) return "starting" as const;
          const response = await nativeFetch(`${base}/global/auth-check`, { headers }).catch(
            () => undefined,
          );
          return response?.ok === true ? ("ready" as const) : ("starting" as const);
        },
        (state) => state !== "starting",
        startup.timeoutMs ?? BRIDGE_STARTUP_TIMEOUT_MS,
      );
    } catch (error) {
      await stopChild(child);
      throw error;
    } finally {
      lines.close();
      // readline pauses its input on close. Keep draining child logs, including
      // diagnostics listeners that a test attaches after startup.
      child.stdout.resume();
    }
    if (ready === "ready" && child.exitCode === null && child.signalCode === null) {
      return { child, base, headers };
    }
    await stopChild(child);
    if (options.port !== undefined || attempt === MAX_BRIDGE_START_ATTEMPTS) {
      throw new Error(`ACP bridge exited while starting on port ${port} (attempt ${attempt})`);
    }
  }
}

export type SpawnedBridge = Awaited<ReturnType<typeof spawnBridge>>;

export type SharedBridge = SpawnedBridge & {
  /**
   * Fake-agent switches (`FAKE_ACP_*`) for the agents this test starts. Call it
   * before creating the session; the next test starts with none.
   */
  agentEnv(env: Record<string, string>): Promise<void>;
  /** A session this test opened, closed once the test ends. */
  track(sessionId: string): void;
};

const AGENT_ENV_FILE = "agent-env.json";

/**
 * One bridge process for every test in the enclosing `describe`, for tests that
 * need a bridge but not a fresh process: each test opens its own session, and
 * the bridge's own environment (`env`) is the same for all of them.
 *
 * Starting a bridge is a cold `bun index.ts` plus a readiness poll, most of a
 * small test's time. Between tests the helper closes every session the test
 * tracked (so its agent stops and its `clientSessionKey` is free again) and
 * clears the per-test agent switches. Tests that restart the bridge, read its
 * state directory, or set a bridge-level variable keep `spawnBridge`.
 */
export function sharedBridge(env: NodeJS.ProcessEnv = {}): SharedBridge {
  let spawned: SpawnedBridge | undefined;
  let stateDirectory: string | undefined;
  const sessionIds = new Set<string>();
  const current = (): SpawnedBridge => {
    if (!spawned) throw new Error("sharedBridge() is only usable inside its describe's tests");
    return spawned;
  };

  beforeAll(async () => {
    // Not `temporaryDirectory()`: the per-test cleanup would delete it.
    stateDirectory = await fs.realpath(
      await fs.mkdtemp(resolve(os.tmpdir(), "acp-bridge-shared-test-")),
    );
    const workspace = join(stateDirectory, "workspace");
    await fs.mkdir(workspace);
    spawned = await spawnBridge({
      stateDirectory,
      env: {
        CWD: workspace,
        ...env,
        FAKE_ACP_ENV_FILE: join(stateDirectory, AGENT_ENV_FILE),
      },
    });
    // The per-test cleanup stops every child it tracks; this one lives until afterAll.
    children.delete(spawned.child);
  });

  afterEach(async () => {
    const bridge = spawned;
    if (!bridge) return;
    const ids = Array.from(sessionIds);
    sessionIds.clear();
    const failures: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const response = await nativeFetch(`${bridge.base}/session/${id}/close`, {
          method: "POST",
          headers: bridge.headers,
        });
        const body = (await response.json().catch(() => ({}))) as { closed?: unknown };
        if (body.closed !== true) failures.push(`${id} (${response.status})`);
      }),
    );
    await fs.rm(join(stateDirectory!, AGENT_ENV_FILE), { force: true });
    if (failures.length > 0) {
      throw new Error(`Shared ACP bridge did not close sessions: ${failures.join(", ")}`);
    }
  });

  afterAll(async () => {
    if (spawned) await stopChild(spawned.child);
    spawned = undefined;
    if (stateDirectory) await fs.rm(stateDirectory, { recursive: true, force: true });
  });

  return {
    get child() {
      return current().child;
    },
    get base() {
      return current().base;
    },
    get headers() {
      return current().headers;
    },
    async agentEnv(agentEnv) {
      await fs.writeFile(join(stateDirectory!, AGENT_ENV_FILE), JSON.stringify(agentEnv));
    },
    track(sessionId) {
      sessionIds.add(sessionId);
    },
  };
}

/** Fresh-port attempts before a bridge that keeps exiting at startup fails. */
const MAX_BRIDGE_START_ATTEMPTS = 3;

export async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  try {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolvePromise) =>
      child.once("exit", () => resolvePromise()),
    );
    child.kill("SIGTERM");
    await exited;
  } finally {
    // Explicit test cleanup also calls stopChild. Deregister settled children
    // on every path so the shared afterEach never retains dead processes.
    children.delete(child);
  }
}

export async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}
