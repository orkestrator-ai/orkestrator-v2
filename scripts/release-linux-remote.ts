#!/usr/bin/env bun
/**
 * Run the Linux half of a desktop release on a Linux builder, from the Mac.
 * `--help` prints the machines, their order and the commands (`releaseLinuxHelp`).
 *
 * Which machine: a file on this computer lists them, never this repository, and
 * `release-linux-builders.ts` reads it and holds the choice.
 * Every machine is asked with a connection that never prompts, so a search
 * puts no Tailscale link in front of anyone; when an approval is the only way
 * on, one machine is connected to normally and shows its one link. The machine
 * a version's build was started on is remembered (`release-linux-record.ts`),
 * and a retry and `attach` go back to it. `--host` or
 * `ORKESTRATOR_RELEASE_LINUX_HOST` names a machine instead: then no other is
 * used, and it is refused while the version's build may be running elsewhere.
 * Between computers, the claim each builder takes on origin before it builds
 * (`release-linux-remote.sh`) keeps a version to one build at a time.
 *
 * `build` checks out this checkout's HEAD on the builder and starts
 * `release-desktop.ts build` there under `nohup`, so a dropped SSH connection
 * does not stop it; `attach` follows its log again. The builder's Git talks
 * to GitHub over HTTPS through its signed-in `gh`, because an SSH session from
 * here carries no GitHub key. That setting lives only in the build's
 * environment; the builder's Git config is not changed.
 *
 * A Tailscale SSH check printed while connecting raises a desktop notification
 * (`release-approval.ts`), as npm's sign-in link does.
 *
 * The full procedure is in docs/development/releasing.md ("Linux build from the Mac").
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { hostUpdateChannelOfVersion } from "../packages/protocol/src/host-maintenance.js";
import {
  alertApproval,
  ApprovalWatcher,
  findApprovalLinks,
  teeStream,
  type ApprovalLink,
} from "./release-approval.js";
import {
  allLinuxBuilders,
  builderWithBuild,
  DEFAULT_LINUX_BUILDER_CHECKOUT,
  describeBuilder,
  isSshHost,
  LINUX_BUILDERS_EXAMPLE,
  LINUX_BUILDERS_FILE,
  notReadyReasons,
  parseBuilderState,
  pickLinuxBuilder,
  readBuilderReport,
  readLinuxBuilders,
  type BuilderReport,
  type LinuxBuilders,
} from "./release-linux-builders.js";
import { BuilderRecords, type BuilderRecord } from "./release-linux-record.js";

const root = path.resolve(import.meta.dir, "..");

export type RemoteMode = "check" | "build" | "attach";

export type RemoteReleaseOptions = {
  mode: RemoteMode;
  /** The machine the user named; without one the script chooses. */
  host?: string;
  checkout?: string;
  publish: boolean;
  unattended?: boolean;
};

const USAGE =
  "usage: release-linux-remote.ts check | build [--no-publish] | attach [--unattended] [--host <ssh-host>] [--checkout <dir>] (--help explains them)";

/** The order in one sentence. The skill and the release guide carry it word for word. */
export const LINUX_BUILDER_ORDER =
  "Of the preferred Linux builders that pass the check, " +
  "the one with the lowest load for its number of cores is used. " +
  "The last resort is used only when no preferred one can build.";

export function releaseLinuxHelp(): string {
  return `Build the Linux half of a desktop release on a Linux builder, over SSH.

  mise run release:linux -- check              # which machine would build, and is it ready?
  mise run release:linux -- build              # build and upload, following the log
  mise run release:linux -- build --no-publish # rehearse without the tag or GitHub
  mise run release:linux -- attach             # follow this version's build again

${LINUX_BUILDER_ORDER}
The machines are named in ${LINUX_BUILDERS_FILE}
on this computer, never in the repository:
  ${LINUX_BUILDERS_EXAMPLE}
A version stays on the machine its build was started on: a retry and attach go
back to it.

  --host <ssh-host>   use this machine and no other (or ORKESTRATOR_RELEASE_LINUX_HOST)
  --checkout <dir>    the checkout there (or ORKESTRATOR_RELEASE_LINUX_CHECKOUT);
                      default ${DEFAULT_LINUX_BUILDER_CHECKOUT}, made when missing
  --unattended        stop instead of waiting when SSH asks for an approval

check installs nothing: it names each missing package and exits with an error.`;
}

export function parseRemoteReleaseArgs(
  args: string[],
  env: NodeJS.ProcessEnv,
): RemoteReleaseOptions {
  const [mode, ...rest] = args;
  if (mode !== "check" && mode !== "build" && mode !== "attach") throw new Error(USAGE);
  const options: RemoteReleaseOptions = {
    mode,
    host: env.ORKESTRATOR_RELEASE_LINUX_HOST || undefined,
    checkout: env.ORKESTRATOR_RELEASE_LINUX_CHECKOUT || undefined,
    publish: true,
  };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (flag === "--no-publish" && mode === "build") {
      options.publish = false;
    } else if (flag === "--unattended") {
      options.unattended = true;
    } else if ((flag === "--host" || flag === "--checkout") && rest[index + 1]) {
      options[flag === "--host" ? "host" : "checkout"] = rest[++index]!;
    } else {
      throw new Error(USAGE);
    }
  }
  if (options.host && !isSshHost(options.host)) {
    throw new Error(`invalid SSH host: ${options.host}`);
  }
  return options;
}

/** Quotes one word for a POSIX shell. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The script the builder runs with `bash -s`, taking its inputs as positional
 * arguments: mode, checkout, commit, version, and `release-desktop.ts build`'s
 * flags.
 */
export const REMOTE_SCRIPT_PATH = path.join(import.meta.dir, "release-linux-remote.sh");

export function sshCommand(host: string, remoteArgs: string[], unattended = false): string[] {
  return [
    "ssh",
    ...(unattended ? ["-o", "BatchMode=yes", "-o", "ControlPath=none"] : []),
    "-o",
    "ConnectTimeout=20",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=6",
    host,
    ["bash", "-s", "--", ...remoteArgs.map(shellQuote)].join(" "),
  ];
}

/** One machine and the checkout to use there. */
export type BuilderTarget = { host: string; checkout: string };

export function remoteArgs(
  options: Pick<RemoteReleaseOptions, "mode" | "publish">,
  checkout: string,
  commit: string,
  version: string,
): string[] {
  const flags = options.mode === "build" && !options.publish ? ["--no-publish"] : [];
  return [options.mode, checkout, commit, version, ...flags];
}

export type RemoteRuntime = {
  version: () => string;
  head: () => string;
  /**
   * Runs `command` with `script` on stdin and returns its exit code. Output is
   * passed through, or only handed to `onOutput` when `quiet`.
   */
  run: (
    command: string[],
    script: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
    quiet?: boolean,
  ) => Promise<number>;
  onApproval: (link: ApprovalLink) => void;
  log: (line: string) => void;
  /** Where the machine used for each version is remembered. */
  records: BuilderRecords;
  /** The machines to choose from; throws when none are configured. */
  builders: () => LinuxBuilders;
};

function capture(command: string[]): string {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`\`${command.join(" ")}\` failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

const defaultRuntime: RemoteRuntime = {
  version: () =>
    (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string })
      .version,
  head: () => capture(["git", "rev-parse", "HEAD"]),
  run: async (command, script, onOutput, signal, quiet) => {
    const child = Bun.spawn(command, {
      cwd: root,
      stdin: new Blob([script]),
      stdout: "pipe",
      stderr: "pipe",
      signal,
    });
    const discard = { write: () => true };
    await Promise.all([
      teeStream(child.stdout, quiet ? discard : process.stdout, onOutput),
      teeStream(child.stderr, quiet ? discard : process.stderr, onOutput),
    ]);
    return await child.exited;
  },
  onApproval: (link) => alertApproval(link),
  log: (line) => console.log(line),
  records: new BuilderRecords(
    path.join(
      process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
      "orkestrator-release",
      "linux-builder",
    ),
  ),
  builders: () =>
    readLinuxBuilders(
      path.join(
        process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"),
        "orkestrator-release",
        "linux-builders.json",
      ),
    ),
};

type ReleaseRun = {
  options: RemoteReleaseOptions;
  runtime: RemoteRuntime;
  script: string;
  version: string;
  commit: string;
  /** Marks the records this run writes. */
  id: string;
  /** A Tailscale link was shown to the user; no second one may follow. */
  linkShown: boolean;
  /** Lets other runs on this computer start or move the version's build again. */
  endStart: () => void;
};

type Connection = {
  exitCode: number;
  /** The start of the output, where the builder's check reports. */
  output: string;
  /** The script ran there; false means the builder did nothing at all. */
  reached: boolean;
  /** The detached build is running. */
  started: boolean;
  /** Tailscale wanted an approval that this run may not ask for, so it was ended. */
  approvalRefused: boolean;
};

/** Kept of each connection's output; the check's report is a few KB at its start. */
const OUTPUT_LIMIT = 64 * 1024;
/** A check may download the packaging tools, which takes seconds to a minute or two. */
const ASK_TIMEOUT_MS = 5 * 60_000;

/** What `release-linux-remote.sh` exits with before any build has started. */
export const EXIT_NOT_READY = 3;
export const EXIT_BUSY = 4;
export const EXIT_CLAIMED = 5;

/**
 * Passes text on in whole lines, so that a link is recognised before any part
 * of it is shown.
 */
class LineRelay {
  private held = "";

  constructor(private readonly show: (line: string) => void) {}

  push(text: string): void {
    this.held += text;
    const end = this.held.lastIndexOf("\n");
    if (end >= 0) this.show(this.held.slice(0, end));
    this.held = this.held.slice(end + 1);
    if (this.held.length > OUTPUT_LIMIT) this.end();
  }

  end(): void {
    if (this.held && findApprovalLinks(`${this.held}\n`).length === 0) this.show(this.held);
    this.held = "";
  }
}

/**
 * Connects to one machine for `options.mode`, showing its output and any link.
 * Once this run has shown a link, a further one ends the connection unseen.
 */
async function connect(
  run: ReleaseRun,
  target: BuilderTarget,
  onStarted: () => void = () => {},
): Promise<Connection> {
  const { options, runtime, version, commit } = run;
  const { host } = target;
  const command = sshCommand(
    host,
    remoteArgs(options, target.checkout, commit, version),
    options.unattended || run.linkShown,
  );
  runtime.log(
    `\n${options.mode === "check" ? "Checking" : options.mode === "build" ? "Building" : "Following"} the Linux release of v${version} on ${host}` +
      (options.mode === "build" ? ` at ${commit.slice(0, 8)}` : "") +
      ".",
  );
  runtime.log(`$ ${command.slice(0, -1).join(" ")} 'bash -s -- …'`);
  const relay = run.linkShown && !options.unattended ? new LineRelay(runtime.log) : undefined;
  const connection = options.unattended || relay ? new AbortController() : undefined;
  let output = "";
  const watcher = new ApprovalWatcher((link) => {
    if (!connection) {
      if (link.kind === "tailscale") run.linkShown = true;
      runtime.onApproval(link);
    } else if (link.kind === "tailscale" && !output.includes(BUILDER_CONNECTED_MARKER)) {
      // Later than that, it is only text in a build's log.
      connection.abort();
    }
  });
  // The tail is enough to spot the start marker even when it straddles chunks.
  let tail = "";
  let started = false;
  const exitCode = await runtime.run(
    command,
    run.script,
    (text) => {
      watcher.push(text);
      if (!connection?.signal.aborted) relay?.push(text);
      if (output.length < OUTPUT_LIMIT) output = (output + text).slice(0, OUTPUT_LIMIT);
      tail = (tail + text).slice(-MARKER_CARRY_BYTES);
      if (!started && tail.includes(BUILD_STARTED_MARKER)) {
        started = true;
        onStarted();
      }
    },
    connection?.signal,
    relay !== undefined,
  );
  if (!connection?.signal.aborted) relay?.end();
  const reached = started || output.includes(BUILDER_CONNECTED_MARKER);
  if (connection?.signal.aborted) {
    runtime.log(
      relay
        ? `${host} wants a Tailscale approval too, and one was already asked for in this run.`
        : "The builder requires a Tailscale SSH approval. Have the maintainer configure an unattended route before resuming the agent release.",
    );
    return { exitCode: 1, output, reached, started, approvalRefused: !reached };
  }
  for (const line of remoteReleaseAdvice({ ...options, host }, exitCode, started)) {
    runtime.log(line);
  }
  return { exitCode, output, reached, started, approvalRefused: false };
}

/**
 * Runs `check` on one machine without showing anything. The connection never
 * prompts, and ends as soon as Tailscale asks for an approval, so its link
 * reaches nobody.
 */
async function ask(run: ReleaseRun, target: BuilderTarget): Promise<BuilderReport> {
  const connection = new AbortController();
  let stopped: "approval" | "timeout" | undefined;
  const stop = (reason: "approval" | "timeout") => {
    stopped ??= reason;
    connection.abort();
  };
  const timer = setTimeout(() => stop("timeout"), ASK_TIMEOUT_MS);
  const watcher = new ApprovalWatcher((link) => {
    if (link.kind === "tailscale") stop("approval");
  });
  let output = "";
  try {
    const args = remoteArgs(
      { mode: "check", publish: true },
      target.checkout,
      run.commit,
      run.version,
    );
    const exitCode = await run.runtime.run(
      sshCommand(target.host, args, true),
      run.script,
      (text) => {
        watcher.push(text);
        if (output.length < OUTPUT_LIMIT) output = (output + text).slice(0, OUTPUT_LIMIT);
      },
      connection.signal,
      true,
    );
    return readBuilderReport(target.host, { output, exitCode, stopped });
  } finally {
    clearTimeout(timer);
  }
}

/** The machines that were asked, and what each said. */
type Answers = { builders: LinuxBuilders; reports: BuilderReport[] };

/** Asks every builder at once and says what each answered. */
async function askAll(run: ReleaseRun): Promise<Answers> {
  const builders = run.runtime.builders();
  const hosts = allLinuxBuilders(builders);
  run.runtime.log(`\nAsking ${hosts.join(", ")} whether they can build v${run.version}.`);
  const reports = await Promise.all(
    hosts.map((host) => ask(run, { host, checkout: chosenCheckout(run) })),
  );
  for (const report of reports) run.runtime.log(`- ${describeBuilder(report)}`);
  return { builders, reports };
}

function chosenCheckout(run: ReleaseRun): string {
  return run.options.checkout ?? DEFAULT_LINUX_BUILDER_CHECKOUT;
}

/**
 * The same account on the same machine, and the same checkout. Another account
 * has its own home, checkout and lock, so it counts as another place to build.
 */
function sameTarget(a: BuilderTarget, b: BuilderTarget): boolean {
  return a.host === b.host && a.checkout === b.checkout;
}

/** The named machine, else the one this version's build was started on, else null: choose. */
function settledTarget(run: ReleaseRun, record: BuilderRecord | null): BuilderTarget | null {
  const { host, checkout } = run.options;
  if (host) {
    const recorded = record?.host === host ? record.checkout : undefined;
    return { host, checkout: checkout ?? recorded ?? DEFAULT_LINUX_BUILDER_CHECKOUT };
  }
  return record && { host: record.host, checkout: checkout ?? record.checkout };
}

/** Goes over the machines in order until `use` settles on one; its exit code, or 1 when none can build. */
async function chooseAndUse(
  run: ReleaseRun,
  answers: Answers,
  use: (target: BuilderTarget, answer: BuilderReport) => Promise<Connection>,
): Promise<number> {
  const { runtime } = run;
  let reports = answers.reports;
  for (;;) {
    // One link for one machine: whatever that one says, no second link follows.
    const mayAskForApproval = !run.options.unattended && !run.linkShown;
    const pick = pickLinuxBuilder(reports, answers.builders, { mayAskForApproval });
    if (!pick) {
      runtime.log("\nNo Linux builder can build this release:");
      for (const report of reports) runtime.log(`- ${describeBuilder(report)}`);
      if (reports.some((report) => report.status === "approval")) {
        runtime.log(
          run.options.unattended
            ? "Have the maintainer configure an unattended route, or run again without --unattended."
            : "One approval was already asked for in this run; run again to ask for the next machine.",
        );
      }
      return 1;
    }
    runtime.log(`\nChose ${pick.host}: ${pick.why}.`);
    const answer = reports.find((report) => report.host === pick.host)!;
    const connection = await use({ host: pick.host, checkout: chosenCheckout(run) }, answer);
    const unfit =
      connection.reached &&
      !connection.started &&
      (connection.exitCode === EXIT_NOT_READY ||
        (run.options.mode === "check" && connection.exitCode === 1));
    if (!unfit && !connection.approvalRefused) return connection.exitCode;
    const reasons = notReadyReasons(connection.output);
    const report: BuilderReport = connection.approvalRefused
      ? {
          host: pick.host,
          status: "approval",
          reasons: ["it wants a Tailscale approval"],
          state: null,
        }
      : {
          host: pick.host,
          status: "unfit",
          reasons: reasons.length > 0 ? reasons : ["its check failed"],
          state: parseBuilderState(connection.output),
        };
    reports = reports.map((other) => (other.host === pick.host ? report : other));
  }
}

/** Replaces what `before` was read as, unless another run changed it or is starting a build. */
function updateRecord(run: ReleaseRun, before: BuilderRecord | null, next: BuilderRecord): void {
  const { records } = run.runtime;
  const unlock = records.lock(run.version);
  if (!unlock) return;
  try {
    if (records.read(run.version)?.owner === before?.owner) records.save(run.version, next);
  } finally {
    unlock();
  }
}

async function check(run: ReleaseRun): Promise<number> {
  const { options, runtime, version } = run;
  const record = runtime.records.read(version);
  if (options.host) {
    return (await connect(run, settledTarget(run, record)!)).exitCode;
  }
  if (record && !record.finished) {
    runtime.log(`\nThe Linux build of v${version} was started on ${record.host} and stays there.`);
    const connection = await connect(run, settledTarget(run, record)!);
    const build = parseBuilderState(connection.output)?.build;
    if (build === "succeeded") {
      // That build is done, so this check is for a release still to come.
      updateRecord(run, record, { ...record, started: true, finished: true });
    } else if (build === "failed" || build === "none") {
      runtime.log(
        `\nThat build is not running any more. Building v${version} again goes back to ${record.host}; for another release, every builder is asked.`,
      );
    } else {
      return connection.exitCode;
    }
  }
  return await chooseAndUse(run, await askAll(run), async (target, answer) => {
    if (answer.status !== "ready") return await connect(run, target);
    runtime.log(`${target.host} is ready to build.`);
    return { exitCode: 0, output: "", reached: true, started: false, approvalRefused: false };
  });
}

/**
 * Starts the build on one machine. The caller holds the version's start lock,
 * which is given up once the build runs; from then on the record alone says
 * where it is.
 */
async function startOn(run: ReleaseRun, target: BuilderTarget): Promise<Connection> {
  const { runtime, version } = run;
  const { records } = runtime;
  const before = records.read(version);
  const known = before !== null && sameTarget(before, target) && before.started;
  const record: BuilderRecord = { ...target, owner: run.id, started: known, finished: false };
  records.save(version, record);
  const settle = (next: BuilderRecord | null) => {
    // Somebody else's record is never touched, whatever this run knows.
    if (records.read(version)?.owner !== run.id) return;
    if (next) records.save(version, next);
    else records.remove(version);
  };
  const running: BuilderRecord = { ...record, started: true };
  const connection = await connect(run, target, () => {
    settle(running);
    run.endStart();
  });
  if (connection.started) {
    if (connection.exitCode === 0) updateRecord(run, running, { ...running, finished: true });
    return connection;
  }
  if (parseBuilderState(connection.output)?.build === "running") {
    // It stays the record of the run that started it, when that is known here.
    settle(before && sameTarget(before, target) ? { ...before, started: true } : running);
    return connection;
  }
  // A connection lost after the script began may have started a build.
  if (connection.reached && connection.exitCode === 255) return connection;
  // Nothing was started, so what was known before holds again. An unconfirmed
  // start is forgotten once the machine itself has said that nothing runs.
  const answered = connection.reached && connection.exitCode !== EXIT_BUSY;
  settle(before && (before.started || !answered) ? before : null);
  return connection;
}

/** Why the version's build may not move off the machine it was started on, or null when it may. */
async function heldElsewhere(run: ReleaseRun, record: BuilderRecord): Promise<string | null> {
  if (record.finished) return null;
  const { version } = run;
  const report = await ask(run, record);
  const build = report.state?.build;
  if (
    report.status !== "unreachable" &&
    (build === "none" || build === "failed" || build === "succeeded")
  ) {
    return null;
  }
  if (build === "running") {
    return `The Linux build of v${version} is running on ${record.host}; follow it with ${ATTACH}. No second one is started.`;
  }
  return (
    `The Linux build of v${version} was started on ${record.host}, and it is not certain that it has ended ` +
    `(${report.reasons.join("; ") || "its checkout is busy"}). No second one is started. ` +
    `Once you know nothing is running there, delete ${run.runtime.records.file(version)} and run this again.`
  );
}

async function build(run: ReleaseRun): Promise<number> {
  const { runtime, version } = run;
  // Held until the build runs or this command ends, so that no other run on
  // this computer chooses, or moves the build, while a connection is pending.
  const unlock = runtime.records.lock(version);
  if (!unlock) {
    runtime.log(
      `\nAnother run on this computer is starting the Linux build of v${version}. No second one is started; once that one runs, follow it with ${ATTACH}.`,
    );
    return 1;
  }
  run.endStart = unlock;
  try {
    return await chooseAndBuild(run);
  } finally {
    unlock();
  }
}

async function chooseAndBuild(run: ReleaseRun): Promise<number> {
  const { options, runtime, version } = run;
  const { records } = runtime;
  const record = records.read(version);
  const target = settledTarget(run, record);
  if (target) {
    if (record && !sameTarget(record, target)) {
      const held = await heldElsewhere(run, record);
      if (held) {
        runtime.log(`\n${held}`);
        return 1;
      }
    } else if (record && !options.host) {
      runtime.log(
        `\nThe Linux build of v${version} was started on ${record.host} and stays there.`,
      );
    }
    const connection = await startOn(run, target);
    // A start that never came to anything leaves the choice open again.
    const free = !options.host && !connection.started && !records.read(version);
    if (!free || connection.exitCode !== EXIT_NOT_READY) return connection.exitCode;
  }
  const answers = await askAll(run);
  const existing = builderWithBuild(answers.reports);
  if (existing) {
    runtime.log(
      `\n${existing.host} already has a Linux build of v${version}, so it is used again.`,
    );
    const found = { host: existing.host, checkout: chosenCheckout(run) };
    records.save(version, { ...found, owner: run.id, started: true, finished: false });
    return (await startOn(run, found)).exitCode;
  }
  return await chooseAndUse(run, answers, (chosen) => startOn(run, chosen));
}

async function attach(run: ReleaseRun): Promise<number> {
  const { options, runtime, version } = run;
  const { records } = runtime;
  const record = records.read(version);
  let target = settledTarget(run, record);
  if (!target) {
    const { reports } = await askAll(run);
    const host =
      builderWithBuild(reports)?.host ??
      (options.unattended
        ? undefined
        : reports.find((report) => report.status === "approval")?.host);
    if (!host) {
      runtime.log(
        `\nNo Linux builder that answered has a build of v${version}; start one with build.`,
      );
      return 1;
    }
    target = { host, checkout: chosenCheckout(run) };
  }
  const connection = await connect(run, target);
  const state = parseBuilderState(connection.output)?.build;
  const known = state === "running" || state === "succeeded" || state === "failed";
  if (known && (!record || sameTarget(record, target))) {
    const owner = record?.owner ?? run.id;
    const finished = connection.exitCode === 0;
    updateRecord(run, record, { ...target, owner, started: true, finished });
  }
  return connection.exitCode;
}

export async function runRemoteRelease(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  runtime: RemoteRuntime = defaultRuntime,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    runtime.log(releaseLinuxHelp());
    return 0;
  }
  const options = parseRemoteReleaseArgs(args, env);
  const version = runtime.version();
  if (!hostUpdateChannelOfVersion(version)) {
    throw new Error(`${version} has a suffix no update channel ships.`);
  }
  const run: ReleaseRun = {
    options,
    runtime,
    script: readFileSync(REMOTE_SCRIPT_PATH, "utf8"),
    version,
    commit: runtime.head(),
    id: crypto.randomUUID(),
    linkShown: false,
    endStart: () => {},
  };
  if (options.mode === "check") return await check(run);
  return options.mode === "build" ? await build(run) : await attach(run);
}

/** The first thing the builder prints: the script runs there. */
export const BUILDER_CONNECTED_MARKER = "connected to the release builder";
/** What the builder prints once the detached build is running. */
export const BUILD_STARTED_MARKER = "started the Linux release build";
const MARKER_CARRY_BYTES = 4096;
const ATTACH = "`mise run release:linux -- attach`";

/**
 * What to tell the operator after the remote command ended. ssh exits 255
 * both when it cannot connect and when an established session dies, so 255
 * alone does not say whether a build is running; the start marker does.
 */
export function remoteReleaseAdvice(
  options: Pick<RemoteReleaseOptions, "mode" | "unattended"> & { host: string },
  exitCode: number,
  started: boolean,
): string[] {
  if (exitCode === 0) return [];
  const attach = options.unattended ? "`mise run release:linux -- attach --unattended`" : ATTACH;
  const following = started || options.mode === "attach";
  if (exitCode === 255) {
    if (following) {
      return [
        `\nThe ssh connection to ${options.host} dropped (exit 255). The build carries on there; follow it again with ${attach}.`,
      ];
    }
    const lines = [
      `\nssh could not reach ${options.host}, or lost the connection (exit 255). ` +
        (options.unattended
          ? "Check the maintainer-approved unattended SSH route, Tailscale, and ORKESTRATOR_RELEASE_LINUX_HOST."
          : `Check \`ssh ${options.host} true\`, Tailscale, and ORKESTRATOR_RELEASE_LINUX_HOST.`),
    ];
    if (options.mode === "build") {
      lines.push(`If the build had already started it carries on; ${attach} shows it.`);
    }
    return lines;
  }
  if (options.mode === "build" && exitCode === EXIT_BUSY && !started) {
    return [
      `\n${options.host} is busy with a release build, so this one was not started; see its message above. If it is this version's, follow it with ${attach}.`,
    ];
  }
  if (options.mode === "build" && exitCode === EXIT_CLAIMED && !started) {
    return [
      `\nAnother computer or account started this version's build, so ${options.host} did not; see its message above.`,
    ];
  }
  if (options.mode === "build" && !started) {
    return [
      `\nThe builder did not start the build (exit ${exitCode}); see its message above. Nothing is running there.`,
    ];
  }
  if (following) {
    return [`\n${attach} replays the build's log and result.`];
  }
  return [];
}

if (import.meta.main) {
  try {
    process.exitCode = await runRemoteRelease(process.argv.slice(2));
  } catch (error) {
    console.error(
      `release-linux-remote: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
