import { prepareIsolatedBackendEnvironment } from "./provider-homes.js";
import { prepareProviderRuntime } from "./provider-runtime.js";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, readSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseBackendInstanceDescriptor,
  type BackendInstanceDescriptor,
} from "@orkestrator/protocol/backend-instance";
import { openCaptureFile } from "@orkestrator/protocol/node/command-capture";
import { isPublicActionResponse, type PublicEnvelope } from "@orkestrator/protocol/public-api";
import { childEnvironment } from "../../../tests/helpers/child-environment";
import { runtimeTimeoutTimers, type TimeoutTimers } from "@orkestrator/protocol/timers";
import { OBSERVING_RECORD_TYPE } from "../src/client/output.js";

/**
 * Targeted CLI scenarios against a real, isolated backend.
 *
 * The harness owns everything it creates: a disposable data directory,
 * worktree root and fixture repositories, the backend process it started, and
 * a private run manifest. Scenarios drive the *packaged* executable
 * (`bin/orkestrator.js` over `dist/`) with argv only — never through a shell —
 * and assert on the JSON envelope and on authoritative state (files, Git,
 * processes), not on prose. Cleanup always runs and records its own errors
 * separately from the scenario's.
 */

export const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const BIN = path.join(PACKAGE_ROOT, "bin", "orkestrator.js");
const READY_TIMEOUT_MS = 60_000;
const TOOLCHAIN_INSTALL_TIMEOUT_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 10 * 60_000;
/** How long a killed command's pipes and exit may take to settle. */
const UNSETTLED_GRACE_MS = 5_000;
/** How long a stopped backend gets before SIGKILL. */
const BACKEND_STOP_ESCALATION_MS = 20_000;
const HELPER_TIMEOUT_MS = 60_000;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

export interface CliResult {
  argv: string[];
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Parsed single JSON envelope when the command ran in JSON mode. */
  envelope?: PublicEnvelope;
}

export interface ManifestEntry {
  at: string;
  scenario: string;
  stage: string;
  argv: string[];
  code: number | null;
  durationMs: number;
  errorCode?: string;
  operationId?: string;
  ids?: Record<string, string>;
  /**
   * The provider model behind a live turn: what the scenario pinned (null for
   * the provider's default) and what the session reported in force afterwards.
   */
  model?: {
    requested: string | null;
    resolved: string | null;
    readError?: string;
  };
  /**
   * Turns the scenario backend's usage report counted straight after this
   * stage, before any other read of the session could record them.
   */
  settledUsage?: { turns: number; readError?: string };
}

/** Private, bounded record of what a run did (IDs and codes only). */
export class RunManifest {
  readonly entries: ManifestEntry[] = [];
  readonly cleanupErrors: string[] = [];
  constructor(readonly file: string | null) {}

  async record(entry: ManifestEntry): Promise<void> {
    this.entries.push(entry);
    if (this.entries.length > 2_000) this.entries.shift();
    await this.flush();
  }

  /** Adds fields to the latest entry for `scenario` and `stage`, if any. */
  async annotate(
    scenario: string,
    stage: string,
    fields: Pick<ManifestEntry, "model" | "ids" | "settledUsage">,
  ): Promise<boolean> {
    const entry = this.entries.findLast(
      (candidate) => candidate.scenario === scenario && candidate.stage === stage,
    );
    if (!entry) return false;
    Object.assign(entry, fields);
    await this.flush();
    return true;
  }

  async flush(extra: Record<string, unknown> = {}): Promise<void> {
    if (!this.file) return;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(
      this.file,
      `${JSON.stringify({ version: 1, entries: this.entries, cleanupErrors: this.cleanupErrors, ...extra }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
}

export interface IsolatedBackend {
  root: string;
  dataDir: string;
  worktreeDir: string;
  descriptor: BackendInstanceDescriptor;
  process: Bun.Subprocess;
  stop(): Promise<number | null>;
}

export { isolateProviderHomes } from "./provider-homes.js";

function spawnBackend(
  argv: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string },
) {
  return Bun.spawn(argv, {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: Bun.file(options.logFile),
    env: options.env,
  });
}

/** Start an isolated backend through the packaged launcher (`serve`). */
export async function startIsolatedBackend(
  options: {
    root: string;
    /** Packaged distribution under test; defaults to this worktree. */
    packageRoot?: string;
    hostEnv?: NodeJS.ProcessEnv;
    hostHome?: string;
    env?: Record<string, string>;
    extraArgs?: string[];
    /** The explicitly authorized live provider (see `isolateProviderHomes`). */
    credentialSource?: string;
    /** A provider whose pinned binaries are installed without its credentials. */
    toolchainProvider?: string;
  },
  {
    spawn = spawnBackend,
    timers = runtimeTimeoutTimers,
    now = Date.now,
  }: { spawn?: typeof spawnBackend; timers?: TimeoutTimers; now?: () => number } = {},
): Promise<IsolatedBackend> {
  if (
    options.extraArgs?.some(
      (arg) => arg === "--credential-source" || arg.startsWith("--credential-source="),
    )
  ) {
    throw new Error("Select live credentials through credentialSource, not extraArgs");
  }
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const launcher = path.join(packageRoot, "bin", "orkestrator.js");
  const dataDir = path.join(options.root, "data");
  const worktreeDir = path.join(options.root, "worktrees");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const env = await prepareIsolatedBackendEnvironment(options);
  // The provider's pinned binary; Pi, Cursor and Grok also get their bridge
  // and platform selection.
  const runtime = await prepareProviderRuntime({
    root: options.root,
    dataDir,
    packageRoot,
    ...(options.credentialSource || options.toolchainProvider
      ? { provider: (options.credentialSource ?? options.toolchainProvider)! }
      : {}),
  });
  if (runtime.toolchainTools.length > 0) {
    const install = await runCommand(
      [
        process.execPath,
        launcher,
        "toolchain",
        "install",
        "--json",
        "--data-dir",
        dataDir,
        ...runtime.toolchainTools.flatMap((tool) => ["--tool", tool]),
      ],
      { cwd: options.root, env, timeoutMs: TOOLCHAIN_INSTALL_TIMEOUT_MS },
    );
    if (install.code !== 0)
      throw new Error(
        `toolchain install ${runtime.toolchainTools.join(",")} failed (exit ${install.code})`,
      );
  }
  const logFile = path.join(options.root, "backend.log");
  const child = spawn(
    [
      process.execPath,
      launcher,
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--allow-non-tailscale-bind",
      "--data-dir",
      dataDir,
      "--worktree-dir",
      worktreeDir,
      "--runtime-flavor",
      "agent-test",
      ...runtime.serveArgs,
      ...(options.extraArgs ?? []),
      ...(options.credentialSource ? ["--credential-source", options.credentialSource] : []),
    ],
    { cwd: options.root, env, logFile },
  );
  const expiry = timers.setTimeout(() => child.kill("SIGTERM"), READY_TIMEOUT_MS);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let ready = false;
  const readyDeadline = now() + READY_TIMEOUT_MS + UNSETTLED_GRACE_MS;
  try {
    while (!ready) {
      // Bounded on its own: a SIGTERM cannot close a pipe Bun never saw
      // close, and that hang would otherwise surface only as the caller's
      // test timeout, naming no step (flaky case 10092).
      const { done, value } = await settleWithin(
        reader.read(),
        readyDeadline - now(),
        () =>
          `Isolated backend pid ${child.pid} neither became ready nor closed stdout (exitCode ${child.exitCode}, signal ${child.signalCode})`,
        timers,
      );
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      ready = lines.some((line) => line.includes('"orkestrator-backend-ready"'));
    }
  } catch (error) {
    // Never leak the process this harness started.
    child.kill("SIGKILL");
    throw error;
  } finally {
    timers.clearTimeout(expiry);
    try {
      reader.releaseLock();
    } catch {
      // A read the deadline abandoned may still hold the lock.
    }
  }
  // Keep draining stdout so the backend never blocks on a full pipe.
  const drain = child.stdout.getReader();
  void (async () => {
    try {
      for (;;) if ((await drain.read()).done) break;
    } catch {
      // The process exited.
    }
  })();
  if (!ready) {
    child.kill("SIGKILL");
    const log = await readFile(logFile, "utf8").catch(() => "");
    throw new Error(`Isolated backend did not become ready:\n${log.slice(-4_000)}`);
  }
  let descriptor: BackendInstanceDescriptor;
  try {
    descriptor = parseBackendInstanceDescriptor(
      JSON.parse(await readFile(path.join(dataDir, "backend-instance.json"), "utf8")),
    );
  } catch (error) {
    // Never leak the process this harness started.
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
  return {
    root: options.root,
    dataDir,
    worktreeDir,
    descriptor,
    process: child,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
      child.kill("SIGTERM");
      const escalation = timers.setTimeout(() => child.kill("SIGKILL"), BACKEND_STOP_ESCALATION_MS);
      try {
        // A process Bun never saw exit leaves `exited` unsettled even after
        // SIGKILL; name it instead of running into the test's timeout.
        return await settleWithin(
          child.exited,
          BACKEND_STOP_ESCALATION_MS + UNSETTLED_GRACE_MS,
          () =>
            `Isolated backend pid ${child.pid} did not report an exit after SIGTERM and SIGKILL (exitCode ${child.exitCode}, signal ${child.signalCode})`,
          timers,
        );
      } finally {
        timers.clearTimeout(escalation);
      }
    },
  };
}

/** `promise`, or a {@link ScenarioFailure} with `message()` once `ms` has passed. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
  message: () => string,
  timers: TimeoutTimers,
): Promise<T> {
  let timer: unknown;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = timers.setTimeout(() => reject(new ScenarioFailure(message())), Math.max(0, ms));
      }),
    ]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/**
 * A Git repository with a local bare origin; no network, no GitHub. The
 * origin sits at `<root>/fixtures/origin.git`, beside the backend's `data`
 * directory: the agent-test runtime mounts exactly that verified remote into
 * containers, so container environments can clone it too. One fixture per
 * scenario root.
 */
export async function createFixtureRepository(
  root: string,
  name: string,
  files: Record<string, string> = { "README.md": `# ${name}\n` },
  runFixtureGit: typeof runGit = runGit,
): Promise<{ projectPath: string; originPath: string; head: string }> {
  const projectPath = path.join(root, "fixtures", name);
  const originPath = path.join(root, "fixtures", "origin.git");
  await mkdir(projectPath, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Orkestrator Scenario",
    GIT_AUTHOR_EMAIL: "scenario@example.invalid",
    GIT_COMMITTER_NAME: "Orkestrator Scenario",
    GIT_COMMITTER_EMAIL: "scenario@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const git = (args: string[], cwd?: string) => runFixtureGit(args, { cwd, env });
  await git(["init", "--bare", "-b", "main", originPath]);
  await git(["init", "-b", "main"], projectPath);
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(projectPath, file)), {
      recursive: true,
    });
    await writeFile(path.join(projectPath, file), contents);
  }
  await git(["add", "."], projectPath);
  await git(["commit", "-m", "Initial scenario fixture"], projectPath);
  await git(["remote", "add", "origin", originPath], projectPath);
  await git(["push", "-u", "origin", "main"], projectPath);
  return {
    projectPath,
    originPath,
    head: await git(["rev-parse", "HEAD"], projectPath),
  };
}

/**
 * One output stream of a child the harness waits on, captured in a private,
 * already unlinked file rather than a pipe. Bun 1.4.4 can drop a pipe's
 * end-of-stream when an awaited `expect(...).resolves` or `.rejects` elsewhere
 * in the same process runs a nested event-loop tick, and that child's output
 * then never settles although it has exited (flake 1001 on CI:
 * `did not settle (stdout, stderr open; exitCode 0)`; the runtime fault is
 * flake 1537 and to-do 6900). A file is read once, after the exit.
 */
class OutputCapture {
  readonly fd = openCaptureFile();

  /** The last {@link MAX_CAPTURE_BYTES} bytes written, as UTF-8. */
  text(): string {
    const size = fstatSync(this.fd).size;
    const start = Math.max(0, size - MAX_CAPTURE_BYTES);
    const buffer = Buffer.allocUnsafe(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(this.fd, buffer, offset, buffer.length - offset, start + offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  }

  close(): void {
    try {
      closeSync(this.fd);
    } catch {
      // Already closed.
    }
  }
}

interface HelperCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Report a timeout as a named scenario failure instead of returning its exit code. */
  stage?: string;
}

/**
 * Runs a short helper command without blocking the event loop.
 *
 * Scenarios run concurrently in one test process (`cli-client.test.ts` uses
 * `test.concurrent`), so helpers must not call `spawnSync`. With Bun 1.4.4,
 * while one scenario ran `git` through `spawnSync`, another scenario's
 * `Bun.spawn` CLI child sometimes exited without Bun noticing: it stayed a
 * zombie, its `exited` and both pipes never settled, and the test hung until
 * its 120 s timeout (on CI, and locally in about half of the file's runs).
 * With every helper spawn asynchronous the hang no longer appeared. It was
 * not reproduced outside the test runner, so it is recorded as observed
 * behaviour, not as a confirmed Bun defect (flaky case 1001).
 */
export async function runCommand(
  argv: string[],
  options: HelperCommandOptions = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new OutputCapture();
  let stderr: OutputCapture | undefined;
  try {
    stderr = new OutputCapture();
    const child = Bun.spawn(argv, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env ?? process.env,
      stdin: "ignore",
      stdout: stdout.fd,
      stderr: stderr.fd,
    });
    const limitMs = options.timeoutMs ?? HELPER_TIMEOUT_MS;
    const stage = options.stage ?? argv[0];
    let killed = false;
    const deadline = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      killed = true;
    }, limitMs);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([
        child.exited,
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(
            () =>
              reject(
                new ScenarioFailure(`[${stage}] did not settle after its ${limitMs} ms limit`),
              ),
            limitMs + UNSETTLED_GRACE_MS,
          );
        }),
      ]);
      if (killed && options.stage) {
        throw new ScenarioFailure(`[${stage}] killed at its ${limitMs} ms limit (exit ${code})`);
      }
      return { code, stdout: stdout.text(), stderr: stderr.text() };
    } finally {
      clearTimeout(deadline);
      clearTimeout(watchdog);
    }
  } finally {
    stdout.close();
    stderr?.close();
  }
}

/** Runs `git` through {@link runCommand} and returns its trimmed stdout. */
export async function runGit(args: string[], options: HelperCommandOptions = {}): Promise<string> {
  const result = await runCommand(["git", ...args], { stage: `git ${args[0]}`, ...options });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

export class ScenarioFailure extends Error {}

export function expectThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ScenarioFailure(message);
}

/**
 * Reads a client's stderr to the end, calling `onObserving` once when its
 * `observing` record (written by `submitForWait` once it holds the receipt)
 * arrives. Keeps at most {@link MAX_CAPTURE_BYTES} of the tail, and scans each
 * line only for the record's `type`, so a long diagnostic line costs one
 * bounded parse attempt.
 */
export async function captureUntilObserving(
  stream: ReadableStream<Uint8Array>,
  onObserving: () => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let captured = "";
  let pending = "";
  let observed = false;
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    captured = (captured + text).slice(-MAX_CAPTURE_BYTES);
    if (observed) continue;
    pending = (pending + text).slice(-MAX_CAPTURE_BYTES);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    if (lines.some(isObservingRecord)) {
      observed = true;
      onObserving();
    }
  }
  return (captured + decoder.decode()).slice(-MAX_CAPTURE_BYTES);
}

function isObservingRecord(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(line) as { type?: unknown };
    return parsed.type === OBSERVING_RECORD_TYPE;
  } catch {
    return false;
  }
}

/**
 * Drives the packaged CLI. Every invocation gets the scenario's private
 * config directory, a deadline, and bounded capture; nothing is interpolated
 * into a shell.
 */
export class CliDriver {
  constructor(
    readonly scenario: string,
    readonly env: Record<string, string>,
    readonly manifest: RunManifest,
    /** How long one command may take when the call names no limit of its own. */
    private readonly commandTimeoutMs = COMMAND_TIMEOUT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Absolute time after which no command starts, and by which a running one is killed. */
  private stopAt: number | undefined;

  /**
   * Bounds every later command by an absolute deadline as well as its own
   * limit, so a caller with a fixed budget (a test timeout that must still
   * leave room for cleanup) sees a stalled stage fail by name instead of
   * running into that timeout (flake 1001). `undefined` removes the bound.
   */
  stopCommandsAt(at: number | undefined): void {
    this.stopAt = at;
  }

  /** This command's limit: its own, cut to whatever the deadline leaves. */
  private limitFor(stage: string, timeoutMs: number | undefined): number {
    const own = timeoutMs ?? this.commandTimeoutMs;
    if (this.stopAt === undefined) return own;
    const remaining = this.stopAt - this.now();
    if (remaining <= 0) {
      throw new ScenarioFailure(`[${stage}] not started: the scenario's command budget is spent`);
    }
    return Math.min(own, remaining);
  }

  runFixtureGit(args: string[], options: HelperCommandOptions = {}): Promise<string> {
    const stage = `fixture git ${args[0]}`;
    return runGit(args, {
      ...options,
      env: {
        ...process.env,
        ...options.env,
        PATH: this.env.PATH ?? options.env?.PATH ?? process.env.PATH,
      },
      stage,
      timeoutMs: this.limitFor(stage, HELPER_TIMEOUT_MS),
    });
  }

  async run(
    argv: string[],
    options: {
      stage: string;
      expectCode?: number;
      stdin?: string;
      timeoutMs?: number;
      /**
       * Sends this signal once the client writes its `observing` record on
       * stderr (`--json`/`--jsonl` with `--wait`), the point from which an
       * interruption stops only observation. Never on a timer: a loaded host
       * can take any time to answer the submission (flake 9869).
       */
      signalWhenObserving?: "SIGINT" | "SIGTERM";
    },
  ): Promise<CliResult> {
    const limitMs = this.limitFor(options.stage, options.timeoutMs);
    const signal = options.signalWhenObserving;
    // Files, not pipes (see OutputCapture). Only a run that must notice the
    // `observing` record while the client is still running reads stderr live.
    const stdoutCapture = new OutputCapture();
    let stderrCapture: OutputCapture | undefined;
    try {
      stderrCapture = signal ? undefined : new OutputCapture();
      return await this.capture(argv, options, limitMs, stdoutCapture, stderrCapture);
    } finally {
      stdoutCapture.close();
      stderrCapture?.close();
    }
  }

  private async capture(
    argv: string[],
    options: Parameters<CliDriver["run"]>[1],
    limitMs: number,
    stdoutCapture: OutputCapture,
    stderrCapture: OutputCapture | undefined,
  ): Promise<CliResult> {
    const signal = options.signalWhenObserving;
    const started = Date.now();
    const child = Bun.spawn([process.execPath, BIN, ...argv], {
      cwd: this.env.ORKESTRATOR_SCENARIO_CWD ?? PACKAGE_ROOT,
      env: childEnvironment(this.env),
      stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
      stdout: stdoutCapture.fd,
      stderr: stderrCapture?.fd ?? "pipe",
    });
    let killed = false;
    const killIfRunning = () => {
      if (killed || child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      killed = true;
    };
    const deadline = setTimeout(killIfRunning, limitMs);
    // Which of the child's ends has settled, for the failure below. Captured
    // files are read after the exit, so only a piped stderr can be open.
    const pending = new Set(stderrCapture ? ["exit"] : ["stderr", "exit"]);
    const settling = <T>(end: string, promise: Promise<T>) =>
      promise.finally(() => pending.delete(end));
    // A killed child whose ends still do not settle (flake 1001: Bun never saw
    // it exit) names its stage here, instead of hanging to the test's timeout.
    let unsettled: ReturnType<typeof setTimeout> | undefined;
    const watchdog = new Promise<never>((_, reject) => {
      unsettled = setTimeout(
        () =>
          reject(
            new ScenarioFailure(
              `[${options.stage}] pid ${child.pid} did not settle (${Array.from(pending).join(", ")} open; exitCode ${child.exitCode}, signal ${child.signalCode})`,
            ),
          ),
        limitMs + UNSETTLED_GRACE_MS,
      );
    });
    const ends = [
      stderrCapture
        ? Promise.resolve("")
        : settling(
            "stderr",
            captureUntilObserving(child.stderr as ReadableStream<Uint8Array>, () => {
              if (!killed && child.exitCode === null && child.signalCode === null)
                child.kill(signal);
            }),
          ),
      settling("exit", child.exited),
    ] as const;
    const [pipedStderr, code] = await Promise.race([Promise.all(ends), watchdog])
      .catch(async (error: unknown) => {
        if (!killed) {
          let drain: ReturnType<typeof setTimeout> | undefined;
          try {
            killIfRunning();
            await Promise.race([
              Promise.allSettled(ends),
              new Promise<void>((resolve) => {
                drain = setTimeout(resolve, UNSETTLED_GRACE_MS);
              }),
            ]);
          } finally {
            clearTimeout(drain);
          }
        }
        throw error;
      })
      .finally(() => {
        clearTimeout(deadline);
        clearTimeout(unsettled);
      });
    const stdout = stdoutCapture.text();
    const stderr = stderrCapture ? stderrCapture.text() : pipedStderr;
    const result: CliResult = {
      argv,
      code,
      // Bun reports an unnamed (e.g. real-time) signal by its number.
      signal: child.signalCode === null ? null : String(child.signalCode),
      stdout,
      stderr,
      durationMs: Date.now() - started,
    };
    // A killed JSON command may have written nothing. Record its exit without parsing.
    if (!killed && argv.includes("--json")) {
      const lines = stdout.trim().split("\n").filter(Boolean);
      expectThat(
        lines.length === 1,
        `[${options.stage}] JSON mode printed ${lines.length} lines on stdout (exit ${code}, signal ${result.signal})`,
      );
      const parsed = JSON.parse(lines[0]!) as unknown;
      expectThat(
        isPublicActionResponse(parsed),
        `[${options.stage}] stdout is not a public envelope`,
      );
      result.envelope = parsed as PublicEnvelope;
    }
    await this.manifest.record({
      at: new Date().toISOString(),
      scenario: this.scenario,
      stage: options.stage,
      argv: argv.map((arg) => (arg.length > 200 ? `${arg.slice(0, 200)}…` : arg)),
      code,
      durationMs: result.durationMs,
      ...(result.envelope && !result.envelope.ok ? { errorCode: result.envelope.error.code } : {}),
      ...(result.envelope?.receipt ? { operationId: result.envelope.receipt.operationId } : {}),
    });
    if (killed) {
      throw new ScenarioFailure(
        `[${options.stage}] killed at its ${limitMs} ms limit (exit ${code}, signal ${result.signal})\n${stderr.slice(-2_000)}`,
      );
    }
    if (options.expectCode !== undefined && code !== options.expectCode) {
      throw new ScenarioFailure(
        `[${options.stage}] expected exit ${options.expectCode}, got ${code}${
          result.envelope && !result.envelope.ok
            ? ` (${result.envelope.error.code}: ${result.envelope.error.message})`
            : ""
        }\n${stderr.slice(-2_000)}`,
      );
    }
    return result;
  }

  /** Run in JSON mode, require success, and return the result payload. */
  async ok<T = Record<string, unknown>>(
    argv: string[],
    stage: string,
    options: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ result: T; envelope: PublicEnvelope }> {
    const run = await this.run(["--json", ...argv], {
      stage,
      expectCode: 0,
      ...options,
    });
    const envelope = run.envelope!;
    expectThat(envelope.ok, `[${stage}] envelope not ok`);
    return { result: (envelope as { result: T }).result, envelope };
  }
}

/**
 * A scenario's own directories, known before its backend starts: what
 * `startIsolatedBackend` makes of `root` (`data`, and the disposable home's
 * XDG configuration from `isolateProviderHomes`).
 */
export interface ScenarioPaths {
  root: string;
  dataDir: string;
  xdgConfigHome: string;
}

export function scenarioPaths(root: string): ScenarioPaths {
  return {
    root,
    dataDir: path.join(root, "data"),
    xdgConfigHome: path.join(root, "provider-homes", "xdg-config"),
  };
}

export interface ScenarioContext {
  name: string;
  root: string;
  backend: IsolatedBackend;
  cli: CliDriver;
  manifest: RunManifest;
  /** Resources to clean even if the scenario fails. */
  cleanup: Array<{ label: string; run: () => Promise<void> }>;
  provider?: string;
  environmentType: "local" | "container";
  /** The worktree-owned image container runs use (`--docker-image`). */
  dockerImage?: string;
}

export async function newScenarioRoot(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `ork-cli-${prefix}-`));
}

export async function configureConnection(
  context: Pick<ScenarioContext, "cli" | "backend">,
): Promise<void> {
  await context.cli.ok(
    ["connection", "add", "scenario", "--data-dir", context.backend.dataDir, "--default"],
    "connection add",
  );
}

export async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

export async function writePrivate(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
  await chmod(file, 0o600);
}

export async function removeTree(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

export function runId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
}
