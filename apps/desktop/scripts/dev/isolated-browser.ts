import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  resolveRuntimeProfile,
  type RuntimeProcessStartTimes,
  type RuntimeToolDownload,
} from "../../electron/runtime-profile.js";
import { parseAgentTestArguments, parseDevArguments } from "./arguments.js";
import {
  processAwaitsReaping,
  processIdentity,
  processStartTime,
  sameProcessStart,
} from "./profile-io.js";
import { boundedCommandRunner } from "./profile-cleanup.js";
import { formatProfileEnvironmentScrub, scrubProfileEnvironment } from "./profile-environment.js";
import { ReadinessClock, TOOL_DOWNLOAD_LIMIT_MS } from "./tool-download.js";
import { AGENT_TEST_OWNER_ENV, profileOwner } from "./profile-ownership.js";
import { resetProfile, stopProfile } from "./lifecycle.js";

const repositoryRoot = path.resolve(import.meta.dir, "../../../..");
const MAX_STATUS_BYTES = 64 * 1024;

/** What must be running before the tests start; `dev:status` reports each one. */
const REQUIRED_PROCESSES = ["launcher", "vite", "electron", "backend"] as const;

/** The part of a profile's `dev:status --json` the runner reads. */
interface ProfileSnapshot {
  status?: string;
  profile?: string;
  error?: string;
  live?: Record<string, boolean>;
  pids?: Record<string, number>;
  processStartTimes?: RuntimeProcessStartTimes;
  toolDownload?: RuntimeToolDownload;
}

/** How a process is read; injectable so tests can state what it answers. */
interface ProcessReaders {
  startTimeOf: typeof processStartTime;
  identityOf: typeof processIdentity;
}

/**
 * What a check made now finds for a process the last status did not see as live.
 * It can differ from what that status found, so it states only what it sees.
 */
function processFinding(
  pid: number,
  recorded: { start: number; identity: string | undefined },
  read: ProcessReaders,
) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "is not running"
      : "runs, but this user may not signal it";
  }
  if (processAwaitsReaping(pid)) return "has exited, but its parent has not reaped it";
  const matches = "runs and matches its record now, although the last status did not see it";
  if (recorded.identity) {
    const identity = read.identityOf(pid);
    if (identity === null) return "runs, but its identity could not be read";
    return identity === recorded.identity
      ? matches
      : "now belongs to another process than the recorded one";
  }
  const started = read.startTimeOf(pid);
  if (started === null) return "runs, but its start time could not be read";
  return sameProcessStart(started, recorded.start)
    ? matches
    : `runs; its start time differs from the recorded one by ${Math.abs(started - recorded.start)} ms`;
}

/**
 * Why the runner stopped waiting: the profile's last status and each process it
 * did not see as live. A process is live when its PID runs and is the process
 * the status file recorded, so the reason tells an exited process from one that
 * could not be read or no longer matches its record.
 */
export function startupTimeoutMessage(
  name: string,
  last: ProfileSnapshot | undefined,
  read: ProcessReaders = { startTimeOf: processStartTime, identityOf: processIdentity },
): string {
  const message = `Isolated profile startup timed out: ${name}`;
  if (!last) return `${message} never reported a status`;
  const missing = REQUIRED_PROCESSES.filter((key) => !last.live?.[key]).map((key) => {
    const pid = last.pids?.[key];
    const start = last.processStartTimes?.[key];
    if (!pid || !start) return `${key} (not recorded)`;
    const identity = last.processStartTimes?.linuxIdentities?.[key];
    return `${key} (PID ${pid} ${processFinding(pid, { start, identity }, read)})`;
  });
  return `${message} last reported ${last.status ?? "no status"}; not seen as live: ${missing.join(", ") || "none"}`;
}

type Exit = { code: number; output: string; failure?: string };

function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    process.kill(-child.pid!, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

/**
 * How long a launcher may take to stop its profile before its group is killed.
 * It gives Electron `ELECTRON_STOP_GRACE_MS` of this and records the result.
 */
export const LAUNCHER_STOP_GRACE_MS = 6_000;

/** Every subprocess has an owner, a deadline, and an immediately owned result. */
function launch(
  command: string,
  args: string[],
  options: {
    root: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    capture?: boolean;
    signal?: AbortSignal;
    /**
     * A command that stops its own children. Only its top process is asked to
     * stop: `mise run` forwards the signal and waits for its task, but dies at
     * once when its group gets it, and the group is killed when it closes.
     */
    stopsItself?: boolean;
  },
) {
  const child = spawn(command, args, {
    cwd: options.root,
    env: options.env,
    detached: true,
    stdio: options.capture ? ["ignore", "pipe", "ignore"] : ["ignore", "inherit", "inherit"],
  });
  let finished = false;
  let failure: string | undefined;
  let output = Buffer.alloc(0);
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = (reason = "Command cancelled") => {
    if (finished || failure) return;
    failure = reason;
    if (options.stopsItself) child.kill("SIGTERM");
    else signalGroup(child, "SIGTERM");
    escalation = setTimeout(
      () => signalGroup(child, "SIGKILL"),
      options.stopsItself ? LAUNCHER_STOP_GRACE_MS : 1000,
    );
  };
  const abort = () => stop();
  const timer = setTimeout(() => stop("Command timed out"), options.timeoutMs);
  const done = new Promise<Exit>((resolve) => {
    child.on("error", () => {
      failure = "Command could not start";
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length + chunk.length > MAX_STATUS_BYTES) {
        stop("Status output exceeded its bound");
        return;
      }
      output = Buffer.concat([output, chunk]);
    });
    child.on("close", (code) => {
      finished = true;
      clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      options.signal?.removeEventListener("abort", abort);
      signalGroup(child, "SIGKILL");
      resolve({ code: failure ? 1 : (code ?? 1), output: output.toString("utf8"), failure });
    });
  });
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  return {
    done,
    stop,
    get finished() {
      return finished;
    },
  };
}

/** `dev:test` flags a caller may pass through; the runner owns the profile and fixture. */
const PROFILE_FLAGS = new Set([
  "--headless",
  "--no-agent-credentials",
  "--no-host-seed",
  "--host-seed",
  "--use-dev-worktree-folder",
  // A measurement of a bundled renderer (`timing:interactions --production-renderer`).
  "--production-renderer",
]);
/**
 * Keeps `dev:test`'s copy from the host installation for a credential-free
 * run. Forwarded, so it also clears an opt-out the profile recorded earlier.
 */
const HOST_SEED_FLAG = "--host-seed";
const PROFILE_OPTIONS = new Set([
  "--credential-source",
  "--agent-platforms",
  "--agent-tools-port",
  // A suite that needs the fixture's environments without the Docker
  // qualification run (`docker`), for example a container worker.
  "--fixture-environments",
]);

function unsupportedProfileOption(argument: string): Error {
  return new Error(
    `Unsupported isolated profile option ${argument}; accepted: ${[...PROFILE_OPTIONS, ...PROFILE_FLAGS].join(", ")}`,
  );
}

/**
 * The disposable profile's `dev:test` arguments: a credential-free Codex
 * fixture unless the caller chooses credential sources or platforms, for
 * example to provision a provider that a host's startup checks require.
 *
 * Always `--headless`, and `--no-headless` is refused: these runs drive the
 * gateway from their own browser, and the explicit flag beats whatever the
 * caller's terminal or environment says, so a sub-agent's run cannot open a
 * window on the host's desktop.
 *
 * A credential-free run also gets `--no-host-seed`, so it reads nothing from
 * the production data directory or the host's agent homes: it downloads its
 * toolchains and starts with no cached model metadata. Review preparation runs
 * these suites for tickets that forbid reading those directories (#2191's
 * pipeline did, and its seeded run broke that rule). The profile records the
 * choice, so a suite that restarts it keeps it. `--host-seed` keeps the
 * faster local copy; a run that names credential sources or
 * `--use-dev-worktree-folder` (a production `config.json` setting) already
 * reads the host and keeps it too.
 */
export function isolatedProfileArguments(input: readonly string[] = []): string[] {
  const extra = [...input];
  const hostSeed = extra.includes(HOST_SEED_FLAG);
  if (hostSeed && extra.includes("--no-host-seed")) {
    throw new Error("--host-seed cannot be combined with --no-host-seed");
  }
  for (let index = 0; index < extra.length; index += 1) {
    const argument = extra[index]!;
    if (PROFILE_OPTIONS.has(argument)) index += 1;
    else if (!PROFILE_FLAGS.has(argument)) throw unsupportedProfileOption(argument);
  }
  const credentials = extra.some(
    (argument) => argument === "--credential-source" || argument === "--no-agent-credentials",
  );
  const args = [
    "--fixture",
    "--headless",
    ...(credentials ? [] : ["--no-agent-credentials"]),
    ...(hostSeed ||
    extra.includes("--no-host-seed") ||
    extra.includes("--credential-source") ||
    extra.includes("--use-dev-worktree-folder")
      ? []
      : ["--no-host-seed"]),
    ...(extra.includes("--agent-platforms") ? [] : ["--agent-platforms", "codex"]),
    ...extra,
  ];
  parseAgentTestArguments(args);
  return args;
}

/**
 * Backend live tests run against the freshly built image, at the same time as
 * the fixture profiles start (both only read the image). Each needs no network
 * and only fake credentials. The M8 suite stages a fake host `~/.claude.json`
 * and proves interactive Claude still starts on its allowlist, so an image
 * change cannot pass review without that evidence.
 */
export const IMAGE_QUALIFICATION_TESTS = ["./tests/claude-config-filter-docker.test.ts"] as const;

const IMAGE_BUILD_TIMEOUT_MS = 1_800_000;
const IMAGE_SMOKE_TIMEOUT_MS = 180_000;
const IMAGE_QUALIFICATION_TIMEOUT_MS = 420_000;

/**
 * The `Docker fixture` spec files, split across disposable profiles that run
 * at the same time. Each profile is its own backend with its own fixture
 * container, so a shard runs exactly as the whole selection used to: one file
 * after another against a profile nothing else touches. Within one profile
 * the specs share that fixture and must stay serial.
 *
 * The split balances measured run time on the Linux host. #2189
 * (retired) took the fixed waits out of the Files panel, annotation evidence
 * and coordinator view specs (2026-11-11: shard 1 395 s, shard 2 240 s before
 * this split), so the rebuild cycle, draft attachments, design export and root
 * terminal specs (about 85 s together) moved to the second shard: 310 s and
 * 242 s after it. Rebalance once a shard drifts by more than a minute. A spec
 * that gains a `Docker fixture` test must be added to the browser config and
 * to one shard; `isolated-browser.test.ts` fails while one is in neither, in
 * no shard or in two. The two opt-in Multi Review canaries skip unless their
 * fake-review variable is set, and the real Cursor and Pi cells unless their
 * live switch or model is, so they cost the shard nothing by default.
 */
export const DOCKER_FIXTURE_SHARDS: readonly (readonly string[])[] = [
  [
    "e2e/agent-testing/container-files-wiring.spec.ts",
    "e2e/agent-testing/container-fake-engines.spec.ts",
    "e2e/agent-testing/container-real-engines-live.spec.ts",
    "e2e/agent-testing/container-settings.spec.ts",
    "e2e/agent-testing/container-bridge-logs.spec.ts",
    "e2e/agent-testing/grok-container-login.spec.ts",
    "e2e/agent-testing/container-terminal-close.spec.ts",
  ],
  [
    "e2e/agent-testing/container-app-wiring.spec.ts",
    "e2e/agent-testing/web-annotations-gateway.spec.ts",
    "e2e/agent-testing/browser-gateway.spec.ts",
    "e2e/agent-testing/container-rebuild-cycle.spec.ts",
    "e2e/agent-testing/native-draft-attachments.spec.ts",
    "e2e/agent-testing/design-container-export.spec.ts",
    "e2e/agent-testing/container-root-terminal.spec.ts",
    "e2e/agent-testing/container-multi-review-read-only.spec.ts",
    "e2e/agent-testing/container-multi-review-codex-read-only.spec.ts",
    "e2e/agent-testing/container-claude-terminal-signal.spec.ts",
    "e2e/agent-testing/container-claude-signed-out.spec.ts",
    "e2e/agent-testing/container-approval-stop.spec.ts",
    "e2e/agent-testing/mcp-overlay-terminal.spec.ts",
  ],
];

/**
 * The full browser suite, split across disposable profiles that run side by
 * side. One profile ran it file after file and reached the test limit after
 * 157 of 255 cases on a busy Mac, so the rest reported nothing. Each part is a
 * whole backend with its own fixture project, as for
 * {@link DOCKER_FIXTURE_SHARDS}, and has the whole test limit to itself.
 *
 * Only the heavy specs are listed; one more part runs every spec that is not,
 * so a new spec is always in exactly one. The split balances measured run time:
 * by the times of a passing run on a shared 16-core Linux host (2026-12-30), the
 * parts add up to 712 s, 754 s and 741 s for the rest; the split before it took
 * 921 s, 587 s and 701 s there. Playwright's own `--shard` divides by case
 * count, and most cases are opt-in ones that skip. Rebalance when a part nears
 * half of the limit.
 */
export const BROWSER_SUITE_PARTS: readonly (readonly string[])[] = [
  ["e2e/agent-testing/browser-gateway.spec.ts", "e2e/agent-testing/design-canvas.spec.ts"],
  [
    "e2e/agent-testing/native-draft-attachments.spec.ts",
    "e2e/agent-testing/renderer-error-ring-browser.spec.ts",
    "e2e/agent-testing/graph-designer.spec.ts",
    "e2e/agent-testing/graph-designer-editing.spec.ts",
    "e2e/agent-testing/graph-designer-mock.spec.ts",
    "e2e/agent-testing/graph-run-view.spec.ts",
    "e2e/agent-testing/agent-accounts.spec.ts",
    "e2e/agent-testing/file-save-conflicts.spec.ts",
  ],
];
const BROWSER_SUITE_CONFIG = "e2e/agent-testing/playwright.browser.config.ts";
const BROWSER_SPEC_DIRECTORY = "e2e/agent-testing";

/**
 * The specs the browser suite runs, by path from the repository root. Read from
 * the config's text: importing the config would move this process to the
 * suite's private temporary directory.
 */
export function browserSuiteSpecs(root = repositoryRoot): string[] {
  const source = readFileSync(path.join(root, BROWSER_SUITE_CONFIG), "utf8");
  const list = /testMatch: \[([^\]]*)\]/.exec(source)?.[1] ?? "";
  const specs = [...list.matchAll(/"([^"]+\.spec\.ts)"/g)].map(
    (match) => `${BROWSER_SPEC_DIRECTORY}/${match[1]}`,
  );
  if (specs.length === 0) throw new Error(`No specs found in ${BROWSER_SUITE_CONFIG}`);
  return specs;
}

/**
 * The specs `names` stand for, each once: a file name or its path, with or
 * without `.spec.ts`. Throws for a name the browser suite does not run, since
 * Playwright would only say "No tests found" once the profiles are up. Throws
 * too for a listed spec whose file is gone: Playwright would run the others
 * named with it and pass.
 */
export function resolveBrowserSpecs(names: readonly string[], root = repositoryRoot): string[] {
  if (names.length === 0) return [];
  const suite = new Set(browserSuiteSpecs(root));
  const resolved = new Set<string>();
  const problems: string[] = [];
  for (const name of names) {
    const file = name.endsWith(".spec.ts") ? name : `${name}.spec.ts`;
    const spec = path
      .relative(root, path.resolve(root, file.includes("/") ? "." : BROWSER_SPEC_DIRECTORY, file))
      .split(path.sep)
      .join("/");
    const isFile = statSync(path.join(root, spec), { throwIfNoEntry: false })?.isFile() === true;
    if (suite.has(spec)) {
      if (isFile) resolved.add(spec);
      else problems.push(`The browser suite lists ${name}, but there is no file ${spec}.`);
    } else if (isFile)
      problems.push(`${name} is not in the browser suite, so another task runs it.`);
    else problems.push(`There is no app spec ${name}.`);
  }
  if (problems.length > 0)
    throw new Error(
      `${problems.join("\n")}\nNo profile was started. ${BROWSER_SUITE_CONFIG} lists the specs you can name.`,
    );
  return [...resolved];
}

/**
 * Splits the command line into spec names, `--repeat-each <n>` and the profile's
 * `dev:test` flags. `--spec <name>` is a bare name written as a flag. Throws for
 * a flag the profile does not take, whose value would otherwise be read as a
 * spec name, and for a repeat with no spec named: the whole suite is too long
 * to repeat.
 */
export function splitSpecArguments(args: readonly string[]): {
  specs: string[];
  profileArgs: string[];
  repeatEach?: number;
} {
  const specs: string[] = [];
  const profileArgs: string[] = [];
  let repeatEach: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!argument.startsWith("-")) {
      specs.push(argument);
      continue;
    }
    if (argument === "--spec" || argument === "--repeat-each") {
      const value = args[++index] ?? "";
      if (argument === "--spec") {
        if (!value || value.startsWith("-")) throw new Error("--spec needs the name of a spec");
        specs.push(value);
      } else if (/^[1-9]\d{0,2}$/.test(value)) repeatEach = Number(value);
      else throw new Error(`--repeat-each needs a whole number from 1 to 999, got "${value}"`);
      continue;
    }
    const takesValue = PROFILE_OPTIONS.has(argument);
    if (!takesValue && !PROFILE_FLAGS.has(argument)) throw unsupportedProfileOption(argument);
    profileArgs.push(argument);
    if (takesValue && index + 1 < args.length) profileArgs.push(args[++index]!);
  }
  if (repeatEach !== undefined && specs.length === 0)
    throw new Error("--repeat-each needs the specs to repeat");
  return { specs, profileArgs, ...(repeatEach === undefined ? {} : { repeatEach }) };
}

/** The parts of {@link BROWSER_SUITE_PARTS} that hold `specs`, each with only those. */
function partsOf(specs: readonly string[]): string[][] {
  const listed = new Set(BROWSER_SUITE_PARTS.flat());
  return [
    ...BROWSER_SUITE_PARTS.map((part) => part.filter((spec) => specs.includes(spec))),
    specs.filter((spec) => !listed.has(spec)),
  ].filter((part) => part.length > 0);
}

/** Read by `playwright.browser.config.ts`: comma-separated spec names another part runs. */
export const BROWSER_SUITE_ELSEWHERE_ENV = "ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE";

/** The value of the last `--agent-tools-port` in `profileArgs`, if any. */
function agentToolsPortArgument(profileArgs: readonly string[]): string | undefined {
  const index = profileArgs.lastIndexOf("--agent-tools-port");
  return index === -1 ? undefined : profileArgs[index + 1];
}

/**
 * The shards this run uses. A fixed `--agent-tools-port <n>` is one port,
 * which only one backend can bind, so that run keeps every spec in one
 * profile. `--agent-tools-port auto` gives each shard profile its own port.
 */
export function dockerFixtureShards(
  profileArgs: readonly string[],
): readonly (readonly string[])[] {
  const port = agentToolsPortArgument(profileArgs);
  return port !== undefined && port !== "auto"
    ? [DOCKER_FIXTURE_SHARDS.flat()]
    : DOCKER_FIXTURE_SHARDS;
}

/**
 * A Docker run's profile arguments. Its containers must reach the profile's
 * agent tools port, so unless the caller chose one, each profile takes a free
 * port from the documented range (`--agent-tools-port auto`, #2129): one
 * host firewall rule then admits every concurrent run on the host, with no
 * coordination between the agents that started them.
 */
export function dockerProfileArguments(profileArgs: readonly string[]): string[] {
  return [
    ...profileArgs,
    // A caller's own fixture selection wins over the Docker default.
    ...(profileArgs.includes("--fixture-environments")
      ? []
      : ["--fixture-environments", "local,container"]),
    ...(agentToolsPortArgument(profileArgs) === undefined ? ["--agent-tools-port", "auto"] : []),
  ];
}

/**
 * How long each profile launcher may live. Profiles start one after another,
 * so the first launcher waits through every later startup before its tests
 * begin: its budget covers all of them, not just its own. Docker profiles
 * start while the image is smoked and qualified, so those steps' budgets are
 * a floor for the startup phase rather than an addition to it. A profile's
 * tool downloads are not startup time (`tool-download.ts`), so each startup
 * also gets the longest one they may take.
 */
export function isolatedLauncherTimeoutMs(input: {
  startupTimeoutMs: number;
  sequentialStartups: number;
  docker: boolean;
  testTimeoutMs: number;
}): number {
  const startupPhase = Math.max(
    input.startupTimeoutMs * input.sequentialStartups,
    input.docker ? IMAGE_SMOKE_TIMEOUT_MS + IMAGE_QUALIFICATION_TIMEOUT_MS : 0,
  );
  return startupPhase + TOOL_DOWNLOAD_LIMIT_MS * input.sequentialStartups + input.testTimeoutMs;
}

function imageQualificationArguments(): string[] {
  return [
    "test",
    "--cwd",
    "apps/backend",
    "--preload",
    "../../tests/setup-node.ts",
    ...IMAGE_QUALIFICATION_TESTS,
    "--parallel=1",
  ];
}

/**
 * Runs every step to completion. The first failure aborts the others, which
 * are still awaited so none outlives this call, and is the error thrown,
 * unless `parent` was aborted: then its reason is.
 */
async function allOrAbort(
  steps: Array<(signal: AbortSignal) => Promise<void>>,
  parent?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const forward = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", forward, { once: true });
  if (parent?.aborted) forward();
  let failure: { error: unknown } | undefined;
  try {
    await Promise.all(
      steps.map((step) =>
        step(controller.signal).catch((error: unknown) => {
          if (failure) return;
          failure = { error };
          controller.abort();
        }),
      ),
    );
  } finally {
    parent?.removeEventListener("abort", forward);
  }
  // A step stopped by the owner's cancel reports its own failure (a killed
  // smoke exits non-zero); the cancel is what happened.
  parent?.throwIfAborted();
  if (failure) throw failure.error;
}

/** A Playwright suite other than the browser agent suite, run in the same disposable profile. */
export interface IsolatedSuite {
  /** Names the suite in progress lines. */
  label: string;
  /** Playwright config, relative to the repository root. */
  config: string;
  /** Applied over the runner's defaults, for example the suite's own opt-in. */
  env?: Record<string, string>;
}

export interface IsolatedBrowserOptions {
  design?: boolean;
  /**
   * Build, smoke and qualify the image, then run the `Docker fixture` specs in
   * one disposable profile per {@link DOCKER_FIXTURE_SHARDS} entry.
   */
  docker?: boolean;
  /** Extra `dev:test` flags; see {@link isolatedProfileArguments}. */
  profileArgs?: readonly string[];
  /** Runs this suite instead of the browser agent suite. */
  suite?: IsolatedSuite;
  /**
   * Runs only these specs of the browser agent suite, named as for
   * {@link resolveBrowserSpecs}, in the parts that hold them. Empty runs all.
   */
  specs?: readonly string[];
  /** Runs each of `specs` this many times without retries, all in one profile. */
  repeatEach?: number;
  /**
   * The disposable profile's name; generated when absent. Further shard
   * profiles are named after it (`<profile>-2`, …).
   */
  profile?: string;
  /**
   * Further disposable profiles, started one after another with the same
   * flags once the main profile is ready, and stopped and reset with it. For
   * a suite that needs more than one node (the main profile stays
   * `ORKESTRATOR_AGENT_TEST_PROFILE`; the suite's own env names the others).
   */
  companionProfiles?: readonly string[];
  /**
   * The suite stops and starts its profiles itself (with `dev:stop` and a new
   * `dev:test` launcher), so a launcher exiting during the suite is not a
   * failure. Cleanup still stops and resets every profile by name, which
   * covers a launcher the suite started.
   */
  suiteRestartsProfiles?: boolean;
  signal?: AbortSignal;
  root?: string;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  testTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  /** Stops and resets one profile when the checkout no longer has the tasks that do it. */
  cleanWithoutCheckout?: (profile: string, timeoutMs: number) => Promise<boolean>;
  /** Pause between `dev:status` probes while a profile starts; defaults to 250 ms. */
  statusPollMs?: number;
}

/**
 * `dev:stop` and `dev:reset` in this process. An environment can be deleted
 * while its suite runs; a command cannot start in a folder that is gone, so the
 * tasks would leave the profile running with nobody to stop it. Nothing can kill
 * this process when Docker hangs, as the tasks' deadline does, so the reset's
 * commands get `timeoutMs`. Like the tasks, the reset runs also after a stop that
 * failed, and refuses a profile that is still running.
 */
export async function cleanWithoutCheckout(
  profile: string,
  timeoutMs: number,
  steps = { stop: stopProfile, reset: resetProfile },
): Promise<boolean> {
  // Git and Docker, which the reset runs, need a working directory that exists.
  process.chdir(path.parse(repositoryRoot).root);
  const args = parseDevArguments(["--profile", profile]);
  const failed = (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  };
  const stopped = await steps.stop(args).catch(failed);
  const reset = await steps.reset(args, { run: boundedCommandRunner(timeoutMs) }).catch(failed);
  return stopped === 0 && reset === 0;
}

/** A foreground launcher is started concurrently, never awaited as a setup command. */
export async function runIsolatedBrowser(options: IsolatedBrowserOptions = {}): Promise<number> {
  if (options.specs?.length && (options.docker || options.design || options.suite))
    throw new Error("Only the browser agent suite takes spec names");
  const root = options.root ?? repositoryRoot;
  const specs = resolveBrowserSpecs(options.specs ?? [], root);
  if (options.repeatEach && specs.length === 0) throw new Error("Only named specs are repeated");
  const isolatedArgs = isolatedProfileArguments(options.profileArgs);
  const profileArgs = options.docker ? dockerProfileArguments(isolatedArgs) : isolatedArgs;
  const profile = options.profile ?? `qa-browser-${randomUUID().slice(0, 12)}`;
  const companions = [...(options.companionProfiles ?? [])];
  if (new Set([profile, ...companions]).size !== companions.length + 1)
    throw new Error("Companion profiles must be distinct from each other and the main profile");
  if (options.docker && companions.length > 0)
    throw new Error("Docker qualification runs its own shard profiles, not companion profiles");
  // One Playwright run per entry, each in its own profile: the spec files it
  // selects. An entry with no files runs everything the config selects, less
  // what the other entries name. Named specs start only the parts they are in.
  // A fixed agent tools port can be bound by one backend only, so it keeps the
  // whole suite in one profile.
  const wholeSuite = !options.docker && !options.design && !options.suite && !options.repeatEach;
  const port = agentToolsPortArgument(profileArgs);
  const split = wholeSuite && companions.length === 0 && (port === undefined || port === "auto");
  const shards: ReadonlyArray<readonly string[]> = options.docker
    ? dockerFixtureShards(profileArgs)
    : split
      ? specs.length > 0
        ? partsOf(specs)
        : [...BROWSER_SUITE_PARTS, []]
      : [specs];
  const runProfiles = shards.map((_, index) => (index === 0 ? profile : `${profile}-${index + 1}`));
  // The runner is usually started by an agent inside the production app; its
  // launchers and Playwright runs must not inherit that app's addresses and
  // directories (`profile-environment.ts`). Each launcher scrubs again.
  const scrub = scrubProfileEnvironment(options.env ?? process.env);
  const scrubNotice = formatProfileEnvironmentScrub(scrub);
  if (scrubNotice) console.log(scrubNotice);
  // Which specs run elsewhere is this run's own decision: an inherited list
  // would drop them from every part and still pass.
  const { [BROWSER_SUITE_ELSEWHERE_ENV]: _inherited, ...inheritedEnv } = scrub.env;
  const baseEnv: NodeJS.ProcessEnv = {
    ...inheritedEnv,
    // These are ordinary local smoke tasks. Live-provider and Docker coverage
    // remain separate opt-in tasks with their own fixture/credential setup.
    ORKESTRATOR_AGENT_TEST_REVIEW: "0",
    // A launcher stops its profile when this process is gone, also one that a
    // spec starts again.
    [AGENT_TEST_OWNER_ENV]: JSON.stringify(profileOwner()),
    ORKESTRATOR_AGENT_TEST_DOCKER: options.docker ? "1" : "0",
    ORKESTRATOR_AGENT_TEST_LIVE_OPENCODE: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_CONTAINER_APPROVAL: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_CLAUDE_TERMINAL: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_GROK_LOGIN: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_MULTI_REVIEW: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_DESIGN: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_IDLE_OBSERVATION: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_REVISION_TOKENS: "0",
    ORKESTRATOR_AGENT_TEST_LIVE_TAB_REQUESTS: "0",
    ORKESTRATOR_TEST_HOST_WORKERS: "2",
    ORKESTRATOR_TEST_HOST_MEMORY_MIB: "2048",
    // The browser and design suites start no container. On a host whose firewall
    // drops Docker's traffic, the backend's boot check would open "Docker
    // containers can't reach Orkestrator" over whichever case is running (flake
    // 10605). Docker qualification needs the check, and another suite chooses
    // for itself.
    ...(options.docker || options.suite ? {} : { ORKESTRATOR_HOST_REACHABILITY_CHECK: "off" }),
    ...options.suite?.env,
    // Specs may restart dev:test without the initial command-line flag.
    ORKESTRATOR_AGENT_TEST_HEADLESS: "1",
  };
  if (options.docker) {
    const realDocker = Bun.which("docker", { PATH: baseEnv.PATH });
    // In Bun's own words for a missing program, which validation reads: a machine
    // without Docker is then no failure of the change (`docs/architecture/test-step.md`).
    if (!realDocker)
      throw new Error(
        'Docker qualification requires Docker: Executable not found in $PATH: "docker"',
      );
    Object.assign(baseEnv, {
      ORKESTRATOR_QUALIFICATION_DOCKER: realDocker,
      PATH: `${path.join(root, "apps/desktop/scripts/dev/docker-qualification-bin")}:${baseEnv.PATH}`,
    });
  }
  /** The environment of one run profile's launcher and Playwright run. */
  const envFor = (name: string): NodeJS.ProcessEnv => ({
    ...baseEnv,
    ORKESTRATOR_AGENT_TEST_PROFILE: name,
    ORKESTRATOR_AGENT_TEST_RUN_ID: name,
    // The browser suite deliberately fills a scheduler to test queueing. Keep
    // that simulated host inside the outer task's reservation, or its nested
    // weight-2 command would wait for the task that is waiting for it.
    ORKESTRATOR_TEST_SCHEDULER_DIR: path.join(
      resolveRuntimeProfile({ repositoryRoot: root, requestedId: name, flavor: "agent-test" })
        .profileRoot,
      "test-scheduler",
    ),
    ...options.suite?.env,
    ORKESTRATOR_AGENT_TEST_HEADLESS: "1",
  });
  const env = envFor(profile);
  const imageTag = resolveRuntimeProfile({
    repositoryRoot: root,
    requestedId: profile,
    flavor: "agent-test",
  }).dockerImage;
  const startupTimeout = options.startupTimeoutMs ?? (options.docker ? 300_000 : 120_000);
  // For each shard. A run cut off here reports no result for the cases it never
  // reached, so split a suite that nears it (`BROWSER_SUITE_PARTS`).
  // It ends a hung run, not a slow one: a part that takes 10 to 15 minutes took
  // more than twice as long with the host at a load average of 160 (flake 10725).
  // Repetitions share one profile and cannot be split, so they get an hour.
  const testTimeout = options.testTimeoutMs ?? (options.repeatEach ? 3_600_000 : 2_400_000);
  const cleanupTimeout = options.cleanupTimeoutMs ?? 45_000;
  const launcherTimeout = isolatedLauncherTimeoutMs({
    startupTimeoutMs: startupTimeout,
    sequentialStartups: runProfiles.length + companions.length,
    docker: options.docker === true,
    testTimeoutMs: testTimeout,
  });
  const launchTask = (
    task: string,
    args: string[],
    timeoutMs: number,
    capture = false,
    signal?: AbortSignal,
    name = profile,
  ) =>
    launch("mise", ["run", task, "--profile", name, ...args], {
      root,
      env: runProfiles.includes(name) ? envFor(name) : env,
      timeoutMs,
      capture,
      signal,
      stopsItself: task === "dev:test",
    });
  /**
   * Whether `dev:stop` and `dev:reset` can run. Not `checkoutIsGone`: that asks for
   * proof before it gives up a profile, but these are this run's own to remove, also
   * while a deletion has taken only `mise.toml` so far.
   */
  const hasTasks = () => existsSync(path.join(root, "mise.toml"));
  /** Stops and resets one profile, also when its checkout is deleted meanwhile. */
  const cleanProfile = async (name: string): Promise<boolean> => {
    if (hasTasks()) {
      const stopped = await launchTask("dev:stop", [], cleanupTimeout, false, undefined, name).done;
      const reset = await launchTask("dev:reset", [], cleanupTimeout, false, undefined, name).done;
      if (stopped.code === 0 && reset.code === 0) return true;
      if (hasTasks()) return false;
    }
    console.log(`The checkout has no tasks any more; cleaning ${name} without them`);
    return (options.cleanWithoutCheckout ?? cleanWithoutCheckout)(name, cleanupTimeout).catch(
      (error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        return false;
      },
    );
  };
  /**
   * Starts one profile's foreground launcher and waits for it to report
   * ready. `signal` cancels only the wait; the launcher is stopped in cleanup.
   */
  const startProfile = async (name: string, signal = options.signal) => {
    const started = launchTask(
      "dev:test",
      profileArgs,
      launcherTimeout,
      false,
      options.signal,
      name,
    );
    launchers.push({ name, handle: started });
    startedNames.add(name);
    const clock = new ReadinessClock(startupTimeout, (line) =>
      console.log(`Profile ${name}: ${line}`),
    );
    let last: ProfileSnapshot | undefined;
    while (true) {
      signal?.throwIfAborted();
      // Read before the probe: a launcher that has exited by now wrote its
      // last status, so the probe below reads the reason it gave.
      const exited = started.finished;
      if (clock.remainingMs() <= 0) throw new Error(startupTimeoutMessage(name, last));
      // A probe is cut short by the startup deadline when less than its own
      // bound is left. Then the deadline is what ended it, so report that and
      // not "Command timed out", whichever of the two a slow host reaches first.
      const probeBudget = clock.downloading
        ? 10_000
        : Math.min(10_000, Math.max(1, clock.remainingMs()));
      const status = await launchTask("dev:status", ["--json"], probeBudget, true, signal, name)
        .done;
      signal?.throwIfAborted();
      if (status.failure === "Command timed out" && probeBudget < 10_000)
        throw new Error(startupTimeoutMessage(name, last));
      if (status.failure) throw new Error(status.failure);
      let snapshot: ProfileSnapshot;
      try {
        snapshot = JSON.parse(status.output);
      } catch {
        throw new Error("Isolated profile returned invalid status JSON");
      }
      if (snapshot.profile !== name)
        throw new Error("Isolated profile status did not match its owner");
      last = snapshot;
      if (snapshot.status === "failed" || snapshot.status === "stopped")
        // The first line is the reason; output tails may follow it.
        throw new Error(
          ["Isolated profile startup failed", snapshot.error?.split("\n", 1)[0]]
            .filter(Boolean)
            .join(": "),
        );
      if (exited) throw new Error("Isolated profile exited before browser readiness");
      clock.observe(snapshot.status === "starting" ? snapshot.toolDownload : undefined);
      if (
        status.code === 0 &&
        snapshot.status === "ready" &&
        REQUIRED_PROCESSES.every((key) => snapshot.live?.[key])
      )
        return;
      await Bun.sleep(options.statusPollMs ?? 250);
    }
  };
  const launchers: Array<{ name: string; handle: ReturnType<typeof launch> }> = [];
  const startedNames = new Set<string>();
  const tests: Array<ReturnType<typeof launch>> = [];
  let result = 1;
  let failure: unknown;
  let cleanupFailure: Error | undefined;
  options.signal?.throwIfAborted();
  try {
    if (options.docker) {
      const built = await launchTask(
        "docker:build:dev",
        [],
        IMAGE_BUILD_TIMEOUT_MS,
        false,
        options.signal,
      ).done;
      if (built.code !== 0) throw new Error("Docker qualification image build failed");
      // The image exists now, so a starting profile finds it rather than
      // building its own. The smoke, the image qualification and the
      // profiles' startup only read it, so they run side by side. The
      // profiles start one after another, as companions do: each startup
      // compiles Electron and the bridges into this one checkout.
      console.log(
        `Image built; smoking and qualifying it while ${runProfiles.length} isolated profile(s) start in turn: ${runProfiles.join(", ")}`,
      );
      await allOrAbort(
        [
          async (signal) => {
            const smoke = await launch("bash", ["docker/tests/final-image-smoke.sh", imageTag], {
              root,
              env,
              timeoutMs: IMAGE_SMOKE_TIMEOUT_MS,
              signal,
            }).done;
            if (smoke.code !== 0) throw new Error("Docker qualification image smoke failed");
          },
          async (signal) => {
            const qualified = await launch("bun", imageQualificationArguments(), {
              root,
              env: {
                ...env,
                RUN_LIVE_DOCKER_TESTS: "1",
                ORKESTRATOR_QUALIFICATION_IMAGE: imageTag,
                ORKESTRATOR_QUALIFICATION_REQUIRED: "1",
              },
              timeoutMs: IMAGE_QUALIFICATION_TIMEOUT_MS,
              signal,
            }).done;
            if (qualified.code !== 0) throw new Error("Docker qualification image tests failed");
            console.log(`Image qualification passed: ${IMAGE_QUALIFICATION_TESTS.join(", ")}`);
          },
          async (signal) => {
            for (const name of runProfiles) await startProfile(name, signal);
          },
        ],
        options.signal,
      );
    } else {
      // One after another, as the Docker shards: each startup compiles Electron
      // and the bridges into this one checkout.
      for (const name of runProfiles) {
        console.log(`Starting isolated browser profile ${name}`);
        await startProfile(name);
      }
      for (const companion of companions) {
        console.log(`Starting companion profile ${companion}`);
        await startProfile(companion);
      }
    }
    options.signal?.throwIfAborted();
    if (launchers.some((started) => started.handle.finished))
      throw new Error("Isolated profile exited before browser tests");
    const label =
      options.suite?.label ??
      (options.docker ? "Docker fixture" : options.design ? "design canvas" : "browser agent");
    const runs = runProfiles.map((name, index) => {
      const files = shards[index]!;
      console.log(
        `Profile ${name} ready; running ${label} tests${
          shards.length > 1 ? ` (shard ${index + 1}/${shards.length})` : ""
        }`,
      );
      const handle = launch(
        "bunx",
        [
          "playwright",
          "test",
          "--config",
          options.suite?.config ?? BROWSER_SUITE_CONFIG,
          ...(options.design && !options.suite ? ["e2e/agent-testing/design-canvas.spec.ts"] : []),
          ...files,
          ...(options.docker ? ["--grep", "Docker fixture"] : []),
          ...(options.repeatEach ? [`--repeat-each=${options.repeatEach}`, "--retries=0"] : []),
          "--workers=1",
        ],
        {
          root,
          env: {
            ...envFor(name),
            ...(split && files.length === 0
              ? {
                  [BROWSER_SUITE_ELSEWHERE_ENV]: BROWSER_SUITE_PARTS.flat()
                    .map((file) => path.basename(file))
                    .join(","),
                }
              : {}),
          },
          timeoutMs: testTimeout,
          signal: options.signal,
        },
      );
      tests.push(handle);
      return { name, handle };
    });
    // A run fails when its own profile, or a companion it relies on, exits
    // while it is still running; another shard's profile is not its concern.
    const completed = await Promise.all(
      runs.map(({ name, handle }) =>
        Promise.race([
          handle.done,
          ...launchers
            .filter(
              (started) =>
                !options.suiteRestartsProfiles &&
                (started.name === name || companions.includes(started.name)),
            )
            .map((started) =>
              started.handle.done.then(() => {
                throw new Error("Isolated profile exited during browser tests");
              }),
            ),
        ]),
      ),
    );
    const timedOut = completed.find((run) => run.failure);
    if (timedOut) throw new Error(timedOut.failure);
    result = completed.find((run) => run.code !== 0)?.code ?? 0;
  } catch (error) {
    failure = error;
  } finally {
    // Reap the starters before reading/resetting their manifests: none may
    // write fresh profile state after cleanup has already finished.
    for (const run of tests) run.stop();
    await Promise.all(tests.map((run) => run.done));
    for (const started of launchers) started.handle.stop();
    await Promise.all(launchers.map((started) => started.handle.done));
    // The main profile is always cleaned, as before; any other only once
    // something started it. Profiles are independent, so they clean together.
    const cleaned = [
      profile,
      ...[...runProfiles.slice(1), ...companions].filter((name) => startedNames.has(name)),
    ];
    const outcomes = await Promise.all(
      cleaned.map(async (name) => {
        console.log(`Cleaning isolated browser profile ${name}`);
        return cleanProfile(name);
      }),
    );
    const failed = cleaned.filter((_, index) => !outcomes[index]);
    // dockerImage belongs to the checkout, not this disposable profile.
    // Leave it for the shared-image-aware profile prune workflow.
    if (failed.length > 0)
      cleanupFailure = new Error(
        `Isolated profile cleanup failed for ${failed.join(", ")}; inspect dev:status before retrying`,
      );
  }
  if (cleanupFailure)
    throw new AggregateError(
      failure ? [failure, cleanupFailure] : [cleanupFailure],
      cleanupFailure.message,
    );
  if (failure) throw failure;
  console.log(
    `Isolated browser validation ${result === 0 ? "passed" : "failed"}; ${
      startedNames.size > 1 ? "profiles" : "profile"
    } removed`,
  );
  return result;
}
