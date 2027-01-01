import { createHash } from "node:crypto";
import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import {
  HOST_TEST_QUEUE_BROKEN,
  HOST_TEST_QUEUE_STUCK_MS,
  HOST_TEST_SCHEDULER_SOURCE,
  TEST_SCHEDULING_POLICY_SOURCE,
  hasValidationRunNowRequest,
  hostTestQueueRetryReason,
  VALIDATION_RUN_NOW_MS,
  VALIDATION_RUN_NOW_STARTUP_MS,
  VALIDATION_RUN_NOW_SUFFIX,
} from "@orkestrator/protocol/node/host-test-scheduler";
import { isHostTestQueueWait } from "@orkestrator/protocol/host-test-queue";
import {
  type ReviewValidationRun,
  REVIEW_VALIDATION_ENVIRONMENT_CHANGE_PATH_MAX,
  REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX,
  REVIEW_VALIDATION_WORKER_LOST,
  REVIEW_VALIDATION_WORKER_SILENT_MS,
} from "@orkestrator/protocol/review-workflow";
import { LOW_PRIORITY_SHELL_PREFIX } from "../process-priority.js";
import { FAILURE_WAIT_MS } from "../test-selection/run-id.js";
import { createCapacityBudget } from "./capacity-budget.js";
import {
  endSilentWorker,
  listProcesses,
  lostWorkerNote,
  OLD_RUNNER_WAIT_MS,
  oldRunnerLeftOut,
  processIsAlive,
  processStartedAt,
  reportsFailedGroup,
  reportsTimedOutGroup,
  stoppedAtItsLimit,
  workerIdentity,
  workerIsGone,
  workerLeftNothing,
} from "./validation-worker-ends.js";
import {
  BEFORE_INSTALL_REF,
  createPackageInstaller,
  describeDuration,
  INSTALLED_PACKAGES_FILE,
  isLockFile,
  isPackageManifest,
  KEPT_INSTALL_CHANGES_REFS,
  PACKAGES_NOT_INSTALLED,
  type PackageInstallInput,
} from "./package-install.js";
import { STATE_LOCK_WAIT_MS, withStateLock } from "./state-lock.js";
import {
  VALIDATION_IDENTITY_CHANGED,
  VALIDATION_STATE_MISSING,
  ValidationRunEndedError,
} from "./validation-status.js";
import { namedAsMissing } from "./validation-missing-tools.js";
import { createStoppedByScanner } from "./validation-stopped-by.js";
import { createWorkerRecords } from "./validation-worker-record.js";
import { createWorkspaceLock, WORKSPACE_LOCK_LOOKS } from "./workspace-lock.js";
import {
  changedScopeTestCountFailure,
  createValidationTestCountScanner,
} from "./validation-test-counts.js";
import {
  createDockerUnavailableScanner,
  createOutputReader,
  MAX_CAPACITY_WAIT_MS,
  MISSED_GROUPS_LIMITATION,
  missingToolLimitation,
  NO_TESTS_LIMITATION,
} from "../test-selection/index.js";
import {
  REVIEW_VALIDATION_REPORT_SNAPSHOT,
  REVIEW_VALIDATION_TEST_COLLECTOR,
} from "./validation-test-collector.js";

/**
 * How long a control waits for a worker to obey a stop before it ends one that
 * wrote nothing in all that time.
 */
const VALIDATION_STOP_WAIT_MS = 10_000;
/**
 * The longest a stop can take: that wait, the end of the worker and its commands
 * and a second try, on a machine that is slow because it is busy.
 */
export const VALIDATION_STOP_TIMEOUT_MS = 60_000;

/**
 * What the worker and its control both know about a worker and the workspace's
 * lock. `root` is the workspace, which each of them defines.
 */
const WORKER_LIFETIME = String.raw`
const workerIdentity = (${workerIdentity.toString()});
const processStartedAt = (${processStartedAt.toString()});
const processIsAlive = (${processIsAlive.toString()});
const workerIsGone = (${workerIsGone.toString()});
const WORKSPACE_LOCK_LOOKS = ${JSON.stringify(WORKSPACE_LOCK_LOOKS)};
const createWorkspaceLock = (${createWorkspaceLock.toString()});
const listProcesses = (${listProcesses.toString()});
const endSilentWorker = (${endSilentWorker.toString()});
const workerLeftNothing = (${workerLeftNothing.toString()});
const workerRecords = (${createWorkerRecords.toString()})(require);
const createScheduler = (${HOST_TEST_SCHEDULER_SOURCE});
const queueRetryReason = (${hostTestQueueRetryReason.toString()});
const fencePath = directory => require("node:path").join(directory, "fenced");
// Tells a worker and its commands that their work was given away.
const fence = directory => require("node:fs").writeFileSync(fencePath(directory), "", { mode: 0o600, flag: "a" });
const processes = {
  self: process.pid,
  alive: pid => processIsAlive(require, pid),
  identity: pid => workerIdentity(require, pid),
  startedAt: pid => processStartedAt(require, pid),
  list: () => listProcesses(require),
  signal: (pid, signal) => process.kill(pid, signal),
  wait: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
};
// The worker's own record names it, when there is one. The state in the
// workspace only does so for a look at a process, never for a signal.
const isGone = (record, directory) => {
  const kept = workerRecords.read(directory);
  return workerIsGone(kept ? { heartbeat: record.heartbeat, pid: kept.pid, identity: kept.identity } : record, processes);
};
// Whether the commands of a worker that is gone or marked have ended. Without a
// record, as from an older version, only their watchdog's time says so.
const commandsEnded = directory => {
  const kept = workerRecords.read(directory);
  return !kept || workerRecords.isFromEarlierBoot(kept) || workerLeftNothing(kept, processes);
};
const leftNothing = directory => { fence(directory); return commandsEnded(directory); };
// A worker that stays frozen would keep its places in the machine's test queue.
const releaseQueue = pid => {
  let queue;
  try {
    queue = createScheduler({ openWaitMs: 1000 });
    queue.releaseWorker(queue.owner(root), pid);
    return true;
  } catch (error) {
    // A busy queue is asked again. A broken one must not hold the workspace.
    return queueRetryReason(error) === undefined;
  } finally { queue?.close(); }
};
// Ends a silent worker that still has a process. The mark comes first: whatever
// cannot be ended by a signal finds it before it starts or records anything.
const endSilent = (record, directory) => {
  fence(directory);
  const kept = workerRecords.read(directory);
  const pid = kept?.pid ?? record.pid;
  const ended = endSilentWorker({ pid, identity: kept?.identity ?? null, fenced: record.fenced }, {
    ...processes,
    remember: left => workerRecords.write(directory, { ...kept, groups: [...kept.groups, ...left.groups], processes: left.processes }),
  });
  if (!ended) return false;
  for (let look = 0; !commandsEnded(directory); look++) {
    if (look === 10) return false;
    processes.wait(200);
  }
  return releaseQueue(pid);
};
`;

/**
 * Starts every command's shell, which gets the worker's process id as `$2` and
 * the path of the mark that ends the worker's say as `$4`. Its watchdog ends the
 * command once the worker is gone or marked, and the command does not start
 * when that happened while the login scripts ran. `kill -0` also finds a worker
 * that has ended but was not collected, so its state is read as well: from
 * Linux's own record, and from `ps` where there is none, as on macOS. The
 * watchdog is disowned, because it is a background job of the command's own
 * shell: a command that ends in a bare `wait` waited for it until its time limit.
 */
export const COMMAND_GUARD =
  '__orkestrator_abandoned() { [ ! -e "$2" ] || return 0; kill -0 "$1" 2>/dev/null || return 0; ' +
  'local stat=""; if [ -r "/proc/$1/stat" ]; then { read -r stat < "/proc/$1/stat"; } 2>/dev/null; ' +
  'case "$stat" in *") Z "*|*") X "*) return 0;; esac; ' +
  'else case "$(ps -o stat= -p "$1" 2>/dev/null)" in Z*|X*) return 0;; esac; fi; return 1; }; ' +
  '( until __orkestrator_abandoned "$2" "$4"; do sleep 1; done; kill -KILL -- -$$ ) ' +
  "</dev/null >/dev/null 2>&1 & __orkestrator_validation_watchdog=$!; " +
  'disown "$__orkestrator_validation_watchdog" 2>/dev/null || true; ';

/**
 * Environment-side worker, launched with the application's Bun runtime from a
 * neutral cwd. It survives backend/renderer restarts. No repository dependency
 * or language runtime is required to supervise the project's own commands.
 * Keep this self-contained: the same source executes inside Docker.
 */
export const REVIEW_VALIDATION_WORKER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { root, directory, run } = input;
${WORKER_LIFETIME}
const statePath = path.join(directory, "state.json");
const cancelPath = path.join(directory, "cancel");
// Per-command tombstones written by the "stop-command" control action. Plan IDs
// are restricted to [A-Za-z0-9_-], so they are safe file-name suffixes.
const commandCancelPath = id => path.join(directory, "cancel-command-" + id);
const STOPPED_BY_USER = "Stopped by the user before it completed; validation is incomplete";
const STOPPED_BEFORE_START = "Stopped by the user before it started; validation is incomplete";
// Commands the user stopped individually. The rest of the run continues.
const stoppedCommands = new Set();
const isQueueWait = (${isHostTestQueueWait.toString()});
const hasRunNowRequest = (${hasValidationRunNowRequest.toString()});
const runNowPath = index => path.join(directory, "scheduler-" + index + ".json${VALIDATION_RUN_NOW_SUFFIX}");
// Control-only metadata travels in the same atomic snapshot as the results.
// Epoch zero is for this worker. A cooperative child advertises its own epoch.
const admission = run.results.map(() => ({ epoch: 0 }));
// The process id alone would name whatever process gets the id next.
let identity = workerIdentity(require, process.pid);
const stoppedAtItsLimit = (${stoppedAtItsLimit.toString()});
const oldRunnerLeftOut = (${oldRunnerLeftOut.toString()});
const reportsFailedGroup = (${reportsFailedGroup.toString()});
const reportsTimedOutGroup = (${reportsTimedOutGroup.toString()});
const MISSED_GROUPS = ${JSON.stringify(MISSED_GROUPS_LIMITATION)};
const workspaceLock = createWorkspaceLock(require, { artifacts: path.dirname(directory), runId: run.id, ...WORKSPACE_LOCK_LOOKS, isGone, leftNothing, endSilent: (record, directory) => Date.now() - record.heartbeat > ${REVIEW_VALIDATION_WORKER_SILENT_MS} && endSilent(record, directory) });
const active = new Map();
const COMMAND_GUARD = ${JSON.stringify(COMMAND_GUARD)};
const FAILURE_WAIT_MS = Math.min(${FAILURE_WAIT_MS}, Number(process.env.ORKESTRATOR_TEST_FAILURE_WAIT_MS) || ${FAILURE_WAIT_MS});
const HOST_TEST_QUEUE_BROKEN = ${JSON.stringify(HOST_TEST_QUEUE_BROKEN)};
const QUEUE_STUCK_MS = ${HOST_TEST_QUEUE_STUCK_MS};
// Opening the queue blocks this process, which has a heartbeat to write.
const QUEUE_OPEN_WAIT_MS = 1000;
let scheduler;
let policy = { cooperativeCommands: [], profiles: {} };
// Set when the repository's scheduling config was unusable. It is reported on
// the run but is not itself a run failure: every command still executes.
let schedulingLimitation;
const parseSchedulingPolicy = (${TEST_SCHEDULING_POLICY_SOURCE});
// Reads the test counts a command printed; a changed-scope command that ran
// none fails (validation-test-counts.ts).
const createTestCountScanner = (${createValidationTestCountScanner.toString()});
const changedScopeTestCountFailure = (${changedScopeTestCountFailure.toString()});
const missingToolLimitation = (${missingToolLimitation.toString()});
const createDockerUnavailableScanner = (${createDockerUnavailableScanner.toString()});
const createStoppedByScanner = (${createStoppedByScanner.toString()});
const createOutputReader = (${createOutputReader.toString()});
const namedAsMissing = (${namedAsMissing.toString()});
const NO_TESTS_LIMITATION = ${JSON.stringify(NO_TESTS_LIMITATION)};
const collectorSource = ${JSON.stringify(REVIEW_VALIDATION_TEST_COLLECTOR)};
const snapshotSource = ${JSON.stringify(REVIEW_VALIDATION_REPORT_SNAPSHOT)};
const collectors = new Set();
const children = new Set();
// Their process groups, as this worker's record outside the workspace names them.
const groups = new Map();
const collectionTasks = new Set();
let collectionTail = Promise.resolve();
const tickets = new Set();
// A busy machine makes a command wait, not fail: it gives up only after hours.
const QUEUE_TIMEOUT_MS = Math.max(1000, Math.min(86400000, Number(process.env.ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS) || ${MAX_CAPACITY_WAIT_MS}));
// Once one command waited that long without starting, the rest of this run shares
// one more minute. The limit would otherwise apply to each in turn.
const capacityBudget = (${createCapacityBudget.toString()})({ limitMs: QUEUE_TIMEOUT_MS });
// How long a command ran before its CPU use says something, by how it ended.
const LEARN_AFTER_MS = 1000;
const LEARN_STOPPED_AFTER_MS = 30000;
// What people call this environment, for whoever waits behind its commands.
const label = typeof input.label === "string" && input.label ? input.label : undefined;
let project;
let projectRead = false;
function hostProject() {
  if (!projectRead) { projectRead = true; project = scheduler.project(root); }
  return project;
}
// A cooperative child does real setup before its first publish (shell profile,
// mise/toolchain resolution, transpilation). That is not a stalled runner, so it
// gets a generous window; only its last successful read is treated as stale.
const COOPERATIVE_STARTUP_MS = Math.max(1000, Math.min(600000, Number(process.env.ORKESTRATOR_COOPERATIVE_STARTUP_MS) || 60000));
const COOPERATIVE_STALE_MS = Math.max(1000, Math.min(600000, Number(process.env.ORKESTRATOR_COOPERATIVE_STALE_MS) || 10000));
const LOCAL_WEIGHT_BUDGET = 4;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
let totalBytes = 0;
let ownsLock = false;
let stopping = false;
let stateWrites = 0;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Another worker may do this run's work now. Nothing this one still starts or
// writes would count, so it ends together with whatever it has running.
function endIfFenced() {
  if (!fs.existsSync(fencePath(directory))) return;
  for (const child of children) killTree(child, "SIGKILL");
  for (const child of collectors) child.kill("SIGKILL");
  process.exit(1);
}
function persist() {
  endIfFenced();
  const temp = statePath + "." + process.pid + "." + (++stateWrites);
  fs.writeFileSync(temp, JSON.stringify({ run, heartbeat: Date.now(), pid: process.pid, identity, fenced: 1, runNowVersion: 2, admission }), { mode: 0o600, flag: "wx" });
  // This process can be held anywhere here, for as long as it takes to settle its
  // run. Whoever does that marks the run and then removes every file like this
  // one. One written later meets the mark in this look, and one written earlier
  // is gone, so an old state never replaces the settled one.
  endIfFenced();
  fs.renameSync(temp, statePath);
}
function recordWorker() {
  // Without a record this worker gets no signal when it hangs, only the mark.
  try { workerRecords.write(directory, { pid: process.pid, identity, groups: [...groups.values()], processes: [] }); } catch {}
}
function killTree(child, signal) {
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}
function stop(reason) {
  stopping = true;
  for (const job of active.values()) job.stop(reason);
  for (const child of collectors) child.kill("SIGKILL");
}
function runEvidenceProcess(source, options, maxBytes, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ["--no-env-file", "-e", source, JSON.stringify(options)], {
      cwd: "/", stdio: ["ignore", "pipe", "ignore"],
    });
    collectors.add(child);
    const deadline = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    let output = "";
    child.stdout.on("data", chunk => {
      if (output.length + chunk.length <= maxBytes) output += chunk.toString();
      else child.kill("SIGKILL");
    });
    child.on("error", () => {});
    child.on("close", code => {
      clearTimeout(deadline);
      collectors.delete(child);
      try { resolve(code === 0 && output ? JSON.parse(output) : null); }
      catch { resolve(null); }
    });
  }).catch(() => null);
}
function collectEvidence(options, result) {
  // Serialize collectors so a burst of completed commands cannot spawn a
  // competing pool of heavyweight parsers.
  const task = collectionTail.then(async () => {
    if (stopping) return;
    const summary = await runEvidenceProcess(collectorSource, options, 16384, 20000);
    try {
      if (summary) {
        result.testSummary = summary;
        persist();
      }
      fs.rmSync(options.temp, { force: true });
    } catch {}
  }).catch(() => {});
  collectionTail = task;
  collectionTasks.add(task);
  void task.then(() => collectionTasks.delete(task));
}
function stopRequestedCommands() {
  for (const result of run.results) {
    if (stoppedCommands.has(result.id) || !fs.existsSync(commandCancelPath(result.id))) continue;
    stoppedCommands.add(result.id);
    // A queued command has no process yet; its admission loop observes the set.
    active.get(result.id)?.stop(STOPPED_BY_USER);
  }
}
// Use the shared guard; evidence stores the failure without leaking the rejected
// value (which could contain command output) into application diagnostics.
(${installFatalRejectionGuard.toString()})({
  label: "[review-validation]",
  warn: () => { run.error = "Validation worker encountered an unhandled rejection"; stop(run.error); }
});
process.on("SIGTERM", () => { stop("Validation was cancelled"); });
process.on("SIGINT", () => { stop("Validation was cancelled"); });

// Optional locks off: a drift check must not take index.lock while the
// validation command it brackets (an install, a test run) works in the checkout.
function gitOptions() {
  return { cwd: root, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
}
function headMatches() {
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], gitOptions());
  return head.status === 0 && head.stdout.trim() === run.plan.headRef;
}
function worktreeStatus() {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  const status = spawnSync("git", args, gitOptions());
  // A hung fsmonitor daemon blocks status until the timeout. Waiting longer does
  // not help; asking once more without the daemon does.
  if (status.error && status.error.code === "ETIMEDOUT") {
    return spawnSync("git", ["-c", "core.fsmonitor=false", ...args], gitOptions());
  }
  return status;
}
function worktreePaths() {
  const status = worktreeStatus();
  if (status.status !== 0) return null;
  const fields = status.stdout.split("\0");
  if (fields[fields.length - 1] === "") fields.pop();
  const files = [];
  for (let index = 0; index < fields.length;) {
    const entry = fields[index++];
    if (!entry || entry.length < 4 || entry[2] !== " ") return null;
    const statusCode = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (statusCode.includes("R") || statusCode.includes("C")) {
      const destination = fields[index++];
      if (!destination) return null;
      files.push(destination);
    }
  }
  return files;
}
const seenDriftPaths = new Set();
function recordEnvironmentChanges(files) {
  if (!files || files.length === 0) return;
  const recorded = Array.isArray(run.environmentChanges) ? run.environmentChanges.slice() : [];
  for (const file of recorded) seenDriftPaths.add(file);
  let omitted = Number.isSafeInteger(run.environmentChangesOmitted) ? run.environmentChangesOmitted : 0;
  for (const file of files) {
    if (typeof file !== "string" || file.length === 0) continue;
    if (seenDriftPaths.has(file)) continue;
    seenDriftPaths.add(file);
    if (file.length <= ${REVIEW_VALIDATION_ENVIRONMENT_CHANGE_PATH_MAX} && recorded.length < ${REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX}) recorded.push(file);
    else omitted++;
  }
  recorded.sort();
  run.environmentChanges = recorded;
  if (omitted > 0) run.environmentChangesOmitted = omitted;
  else delete run.environmentChangesOmitted;
}
// Usage history is shared by every worktree of one repository, so a command
// measured in one review sizes the same command in the next.
let usageScope;
function usageKey(cmd) {
  if (usageScope === undefined) {
    const common = spawnSync("git", ["rev-parse", "--git-common-dir"], gitOptions());
    usageScope = common.status === 0 && common.stdout.trim() ? path.resolve(root, common.stdout.trim()) : root;
    try { usageScope = fs.realpathSync(usageScope); } catch {}
  }
  return createHash("sha256").update(usageScope + "\0" + cmd.cwd + "\0" + cmd.command).digest("hex");
}
// What this command used before. Without an answer it is sized by its declaration.
function estimateWorkers(cmd) {
  try { return scheduler.estimateWorkers(usageKey(cmd)); } catch { return undefined; }
}
// The command shell writes bash's "times" on exit: its second line is the CPU
// time of every descendant it reaped. Absent or unparseable means unmeasured.
function childCpuMs(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) return undefined;
    const line = fs.readFileSync(file, "utf8").trim().split("\n")[1] ?? "";
    const match = /^(\d+)m([\d.,]+)s\s+(\d+)m([\d.,]+)s$/.exec(line.trim());
    if (!match) return undefined;
    const seconds = Number(match[1]) * 60 + Number(match[2].replace(",", ".")) + Number(match[3]) * 60 + Number(match[4].replace(",", "."));
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
  } catch {
    return undefined;
  } finally {
    try { fs.unlinkSync(file); } catch {}
  }
}
function runnerReport(stdoutFile) {
  // Bounded: the worker itself wrote this file, up to its output limit.
  try { return fs.readFileSync(stdoutFile, "utf8"); } catch { return ""; }
}
function noteWorktreeDrift() {
  const files = worktreePaths();
  if (files === null) throw new Error("Git status could not be read; rediscover validation against the current snapshot");
  recordEnvironmentChanges(files);
}

// Installs packages again when the branch took in commits that changed them
// (package-install.ts). It has its own time limit and holds no test slots, like
// the setup at an environment's creation.
const INSTALL_TIMEOUT_MS = Math.max(1000, Math.min(7200000, Number(process.env.ORKESTRATOR_PACKAGE_INSTALL_TIMEOUT_MS) || 1800000));
const MAX_INSTALL_LOG_BYTES = 8 * 1024 * 1024;
const isLockFile = (${isLockFile.toString()});
const isPackageManifest = (${isPackageManifest.toString()});
const describeDuration = (${describeDuration.toString()});
// Opens the install's output and the file its steps report to. Neither may exist
// yet: opening an existing one would follow a link to anywhere. The second has no
// name from here on, so nothing can put another file in its place.
function openInstallFiles(log) {
  const fd = fs.openSync(log, "wx", 0o600);
  try {
    const progress = log + ".step";
    const progressFd = fs.openSync(progress, "wx+", 0o600);
    fs.unlinkSync(progress);
    return { fd, progressFd };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
// The end of what the steps reported. What a trap of theirs wrote may follow it.
function readProgress(progressFd) {
  try {
    const { size } = fs.fstatSync(progressFd);
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    const read = fs.readSync(progressFd, tail, 0, tail.length, size - tail.length);
    return tail.toString("utf8", 0, read);
  } catch { return undefined; }
}
function executeInstall(argv, env, log) {
  let files;
  try { files = openInstallFiles(log); }
  catch { return Promise.resolve({ code: null, stopped: "did not start, because its output file could not be created" }); }
  const { fd, progressFd } = files;
  return new Promise(resolve => {
    endIfFenced();
    const child = spawn("bash", ["-c", "${LOW_PRIORITY_SHELL_PREFIX}" + COMMAND_GUARD + "if __orkestrator_abandoned \"$2\" \"$4\"; then exit 75; fi; unset -f __orkestrator_abandoned; shift 4; \"$@\"", "package-install", "", String(process.pid), "", fencePath(directory), ...argv], { cwd: root, env, detached: true, stdio: [progressFd, "pipe", "pipe"] });
    children.add(child);
    if (child.pid) {
      groups.set(child.pid, { pid: child.pid, identity: workerIdentity(require, child.pid) });
      recordWorker();
    }
    let stopped, forceKill, drain, bytes = 0;
    const end = reason => {
      if (stopped) return;
      stopped = reason;
      killTree(child, "SIGTERM");
      forceKill = setTimeout(() => killTree(child, "SIGKILL"), 1000);
    };
    // The run's stop ends every active job, and this is one.
    active.set("\0package-install", { cmd: {}, stop: () => end("was stopped"), weight: 0 });
    const timeout = setTimeout(() => end("did not finish within " + describeDuration(INSTALL_TIMEOUT_MS)), INSTALL_TIMEOUT_MS);
    for (const source of [child.stdout, child.stderr]) source.on("data", chunk => {
      const kept = chunk.subarray(0, Math.max(0, MAX_INSTALL_LOG_BYTES - bytes));
      bytes += kept.length;
      try { if (kept.length) fs.writeSync(fd, kept); } catch {}
    });
    let settled = false;
    const settle = code => {
      if (settled) return;
      settled = true;
      for (const timer of [timeout, forceKill, drain]) clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const progress = readProgress(progressFd);
      for (const open of [fd, progressFd]) try { fs.closeSync(open); } catch {}
      active.delete("\0package-install");
      children.delete(child);
      if (groups.delete(child.pid)) recordWorker();
      resolve({ code, stopped, progress });
    };
    child.on("error", () => { stopped ??= "could not start"; settle(null); });
    child.on("exit", code => {
      killTree(child, "SIGKILL");
      // Something it left running elsewhere may hold the output open.
      drain = setTimeout(() => settle(code), 1000);
      child.once("close", () => settle(code));
    });
  });
}
// Returns why no command can run, or undefined.
async function installChangedPackages() {
  if (!input.install || input.longCheck) return undefined;
  const failed = await (${createPackageInstaller.toString()})(require, {
    root, directory, headRef: run.plan.headRef, targetRef: input.targetRef, install: input.install, isLockFile,
    isPackageFile: file => isLockFile(file) || isPackageManifest(file),
    // No hook of the project runs here, and a hung fsmonitor holds nothing up.
    git: (args, index) => {
      const options = gitOptions();
      if (index) options.env.GIT_INDEX_FILE = index;
      const result = spawnSync("git", ["-c", "core.quotepath=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.safecrlf=false", ...args], { ...options, timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
      return result.status === 0 ? result.stdout : null;
    },
    announce: reason => { run.queueReason = reason; persist(); },
    note: text => { run.limitations = [...(run.limitations ?? []), text.slice(0, 1024)].slice(0, 8); },
    execute: executeInstall,
  }, { notInstalled: ${JSON.stringify(PACKAGES_NOT_INSTALLED)}, markerFile: ${JSON.stringify(INSTALLED_PACKAGES_FILE)}, beforeRef: ${JSON.stringify(BEFORE_INSTALL_REF)}, keptRefs: ${JSON.stringify(KEPT_INSTALL_CHANGES_REFS)} }).ensure();
  delete run.queueReason;
  return stopping ? undefined : failed;
}

// readyAt is when the command's prerequisites settled. Time spent after that
// waiting for this review's own budget or resources is queue time too.
async function execute(cmd, index, readyAt) {
  const result = run.results[index];
  let ticket;
  let streams = [];
  let grantedWorkers;
  const queuedAt = readyAt ?? Date.now();
  result.status = "queued";
  // From here an ordinary command waits only for the machine. What it waited
  // before was its own run's: the command budget, a resource, earlier commands.
  const machineSince = Date.now();
  const noteWait = () => {
    const now = Date.now();
    result.machineWaitMs = now - machineSince;
    result.queuedMs = now - queuedAt;
  };
  noteWait();
  const cooperative = cmd.cwd === "." && policy.cooperativeCommands.includes(cmd.command);
  const profile = cmd.cwd === "." ? policy.profiles[cmd.command] ?? {} : {};
  // Occupy this command's local slot even while it waits on the host. Otherwise
  // later commands could leapfrog its dependency/resource reservation. A
  // cooperative command admits itself inside its child, so it does not consume
  // this worker's weight budget until that admission reports it running; a
  // weight-2 cooperative child would otherwise stall unrelated local work for
  // the whole host wait.
  active.set(cmd.id, { cmd, stop: () => {}, weight: cooperative ? 0 : cmd.weight });
  const channel = path.join(directory, "scheduler-" + index + ".json");
  const cpuPath = path.join(directory, "cpu-" + index + ".txt");
  const giveUp = since => {
    capacityBudget.expire();
    result.capacityWaitMs = Date.now() - since;
    throw new Error("Host capacity wait expired; command did not run");
  };
  // Whether a process of this command's own was started. Until then nothing ran.
  let spawned = false;
  try {
    // Every try opens the queue anew, so the limits of this wait are kept here.
    let capacity;
    let openingSince;
    while (!capacity) {
      try {
        scheduler ??= createScheduler({ openWaitMs: QUEUE_OPEN_WAIT_MS });
        capacity = scheduler.capacity();
      } catch (error) {
        const reason = queueRetryReason(error);
        if (reason === undefined) throw error;
        result.queueReason = reason;
        noteWait();
        result.capacityWaitMs = Date.now() - (openingSince ??= Date.now());
        persist();
        if (stopping) throw new Error("Validation was cancelled while queued");
        if (stoppedCommands.has(cmd.id)) throw new Error(STOPPED_BEFORE_START);
        if (capacityBudget.isOver(queuedAt)) giveUp(queuedAt);
        if (Date.now() - openingSince >= QUEUE_STUCK_MS) throw new Error(HOST_TEST_QUEUE_BROKEN + " " + Math.round(QUEUE_STUCK_MS / 60000) + " minutes, so this did not run");
        await delay(1000);
      }
    }
    const owner = scheduler.owner(root);
    const resources = scheduler.resources(owner, cmd.resources);
    if (!cooperative) {
      // Prefer the repository's declaration, then this command's measured CPU
      // use, then discovery's coarse weight. A profile declares what the command
      // wants, not what this host has. Clamp every estimate into the frozen
      // budget: enqueue rejects an over-budget request outright, which would
      // make the command permanently incomplete on a small host.
      const wanted = Math.max(1, Math.min(capacity.workers, profile.workers ?? estimateWorkers(cmd) ?? (cmd.weight === 2 ? 8 : 4)));
      // Slots are estimates, so a busy host starts the command with a partial
      // grant instead of idling until the whole estimate is free.
      const minWorkers = Math.max(1, Math.min(wanted, profile.minWorkers ?? Math.ceil(wanted / 4)));
      // A declaration is a range, from that floor up to what it wants. Inside
      // the range the reservation follows what the command really used.
      const workers = profile.workers === undefined ? wanted : Math.max(minWorkers, Math.min(wanted, estimateWorkers(cmd) ?? wanted));
      // A contention-tolerant command (the repository's profile says so) starts
      // without waiting for free CPU slots; see the host scheduler's admit().
      const memoryMiB = Math.max(1, Math.min(capacity.memoryMiB, profile.memoryMiB ?? wanted * 1024));
      // Fewer workers need less memory, which lets a small part start by itself.
      const minMemoryMiB = Math.max(1, Math.ceil(memoryMiB * minWorkers / wanted));
      const request = { owner, workers, minWorkers, memoryMiB, minMemoryMiB, resources, tolerant: profile.contention === "tolerant", project: hostProject(), label };
      const hostQueuedAt = Date.now();
      // A full or busy queue is one more reason to wait, not a failed command.
      const askAgain = async error => {
        const reason = queueRetryReason(error);
        if (reason === undefined) throw error;
        result.queueReason = reason;
        delete result.queueWait;
        noteWait();
        result.capacityWaitMs = Date.now() - hostQueuedAt;
        persist();
        if (stopping) throw new Error("Validation was cancelled while queued");
        if (stoppedCommands.has(cmd.id)) throw new Error(STOPPED_BEFORE_START);
        if (capacityBudget.isOver(hostQueuedAt)) giveUp(hostQueuedAt);
        await delay(1000);
      };
      let published = false;
      while (true) {
        if (!ticket) {
          try {
            ticket = scheduler.enqueue(request);
            tickets.add(ticket);
          } catch (error) {
            await askAgain(error);
            continue;
          }
        }
        let status;
        try {
          if (!stopping && !stoppedCommands.has(cmd.id) &&
              // A click made before the first look counts even when no time is left.
              (!published || !capacityBudget.isOver(hostQueuedAt)) &&
              hasRunNowRequest(fs, runNowPath(index), 0)) scheduler.forceAdmit(ticket);
          status = scheduler.poll(ticket);
        } catch (error) {
          await askAgain(error);
          continue;
        }
        result.queueReason = status.queueReason;
        result.queueWait = status.queueWait;
        // Publish the queued state together with its reason, never before it.
        if (!published) {
          published = true;
          persist();
        }
        if (status.state === "running") {
          delete result.capacityWaitMs;
          result.reservedWorkers = status.workers;
          // A suite that mostly waits reserves less than the workers it runs. It
          // still runs all of them, unless the machine had only a part to give.
          // One that started early got its smallest size, because the machine had
          // room for just that.
          grantedWorkers = status.selfStarted ? status.workers : Math.max(status.workers, Math.floor(wanted * status.workers / workers));
          break;
        }
        noteWait();
        result.capacityWaitMs = Date.now() - hostQueuedAt;
        if (stopping) throw new Error("Validation was cancelled while queued");
        if (stoppedCommands.has(cmd.id)) throw new Error(STOPPED_BEFORE_START);
        if (capacityBudget.isOver(hostQueuedAt)) giveUp(hostQueuedAt);
        await delay(100);
      }
    }
    noteWait();
    // A cooperative runner reports only its own host wait; keep the local wait
    // and what opening the queue took.
    const localQueuedMs = result.queuedMs;
    const openingWaitMs = result.machineWaitMs;
    if (stopping) throw new Error("Validation was cancelled before execution");
    if (stoppedCommands.has(cmd.id)) throw new Error(STOPPED_BEFORE_START);
  let cwd;
  try { cwd = fs.realpathSync(path.resolve(root, cmd.cwd)); }
  catch (error) {
    // The command names it, so running again would not help.
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    throw new Error("Validation working directory does not exist in the workspace");
  }
  if (cwd !== root && !cwd.startsWith(root + path.sep)) throw new Error("Validation working directory escapes the workspace");
  const defaultReportSnapshot = await runEvidenceProcess(snapshotSource, { root, cwd }, 10000, 2000);
  if (stopping) throw new Error("Validation was cancelled before execution");
  if (stoppedCommands.has(cmd.id)) throw new Error(STOPPED_BEFORE_START);
  if (!headMatches()) {
    run.error = "Repository HEAD changed while validation was queued";
    stop(run.error);
    throw new Error(run.error);
  }
  noteWorktreeDrift();
  const ordinal = String(index + 1).padStart(2, "0");
  // Open both artifacts before recording either path. A one-sided pair is
  // rejected by the preparation contract, so failing the second open must not
  // leave a path a reviewer would be told to read.
  try {
    for (const name of ["stdout", "stderr"]) {
      const file = path.join(directory, "validation-" + ordinal + "." + name + ".txt");
      const fd = fs.openSync(file, "wx", 0o600);
      streams.push({ name, file, fd, hash: createHash("sha256"), bytes: 0 });
    }
  } catch (error) {
    for (const stream of streams) { try { fs.closeSync(stream.fd); } catch {} try { fs.unlinkSync(stream.file); } catch {} }
    streams.length = 0;
    throw error;
  }
  for (const stream of streams) result[stream.name + "Path"] = path.relative(root, stream.file).split(path.sep).join("/");
  if (cmd.command !== result.command) result.executedCommand = cmd.command;
  if (cmd.resources.join("\n") !== run.plan.commands[index].resources.join("\n")) result.resources = cmd.resources;
  result.status = "running";
  delete result.queueReason;
  delete result.queueWait;
  delete result.capacityWaitMs;
  result.startedAt = new Date().toISOString();
  const started = performance.now();
  let testCounts;
  try { testCounts = createTestCountScanner(cmd.command, cwd); } catch {}
  let dockerOutput = createDockerUnavailableScanner(createOutputReader);
  let stoppedOutput = createStoppedByScanner(createOutputReader, namedAsMissing, missingToolLimitation);
  // The end of the output, where a shell says which program it could not find.
  let outputTail = Buffer.alloc(0);
  // Each command gets its own folder for JUnit reports (ORKESTRATOR_TEST_REPORT_DIR).
  const reportDir = path.join(directory, "validation-" + ordinal + ".reports");
  try { fs.mkdirSync(reportDir, { mode: 0o700 }); } catch {}
  persist();
  await new Promise(resolve => {
    // Login scripts and renice can take longer than a short silence budget.
    // Create the per-command timing file just before eval. The EXIT trap
    // fills it and childCpuMs removes it. This keeps the signal out of both
    // output streams. The absolute deadline still covers a hung login script.
    // Neither redirection targets a special builtin directly: in POSIX mode
    // (POSIXLY_CORRECT) a redirection error on ':' or 'times' exits the shell
    // with status 1, before "|| exit 75" runs or replacing that status in the
    // trap, and a missing timing file would be reported as a failed command.
    const watchOutput = !cooperative && profile.noProgressTimeoutMs !== undefined;
    const signalStart = watchOutput ? "printf '' >> \"$3\" || exit 75; " : "";
    // Only the command is lowered: this supervisor's heartbeat must stay prompt.
    const shell = "${LOW_PRIORITY_SHELL_PREFIX}" + COMMAND_GUARD + "trap 'kill \"$__orkestrator_validation_watchdog\" 2>/dev/null || true; { times; } 2>/dev/null >\"$3\" || true' EXIT; if __orkestrator_abandoned \"$2\" \"$4\"; then exit 75; fi; unset -f __orkestrator_abandoned; " + signalStart + "eval \"$1\"";
    // Do not leak an outer command's cooperative channel into unrelated nested
    // runners. A declared cooperative command owns this private channel only.
    const env = { ...process.env };
    delete env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE;
    delete env.ORKESTRATOR_VALIDATION_HEAD_REF;
    delete env.ORKESTRATOR_TEST_PARENT_RESERVATION;
    delete env.ORKESTRATOR_VALIDATION_RESOURCES;
    delete env.ORKESTRATOR_VALIDATION_GRANTED_WORKERS;
    delete env.ORKESTRATOR_VALIDATION_DEADLINE_MS;
    // Lets a suite tell review validation from a person's run of it.
    env.ORKESTRATOR_REVIEW_VALIDATION = "1";
    // Where a runner writes JUnit XML for the Tests table's per-test list.
    env.ORKESTRATOR_TEST_REPORT_DIR = reportDir;
    // The wall-clock instant (epoch ms) this command is killed, so a suite can
    // stop itself first and report what was still running (Playwright's
    // globalTimeout). A cooperative command's budget is execution time, not
    // wall time, so it has no fixed deadline to pass.
    if (!cooperative) env.ORKESTRATOR_VALIDATION_DEADLINE_MS = String(Date.now() + cmd.timeoutMs);
    // Consumers such as Playwright explicitly opt in to the host grant. Do not
    // overwrite ORKESTRATOR_TEST_WORKERS: package runners use it independently,
    // and bridge suites must retain their serial default.
    if (!cooperative && grantedWorkers) env.ORKESTRATOR_VALIDATION_GRANTED_WORKERS = String(grantedWorkers);
    if (!cooperative) env.ORKESTRATOR_TEST_PARENT_RESERVATION = run.id;
    if (cooperative) env.ORKESTRATOR_VALIDATION_RESOURCES = JSON.stringify(resources);
    delete env.ORKESTRATOR_VALIDATION_LABEL;
    const cooperativeQueueLimitMs = capacityBudget.remainingMs();
    if (cooperative) {
      env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE = channel;
      env.ORKESTRATOR_VALIDATION_HEAD_REF = run.plan.headRef;
      env.ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS = String(cooperativeQueueLimitMs);
      if (label) env.ORKESTRATOR_VALIDATION_LABEL = label;
    }
    endIfFenced();
    const child = spawn("bash", ["-lc", shell, "review-validation", cmd.command, String(process.pid), cpuPath, fencePath(directory)], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    spawned = child.pid !== undefined;
    // Its runner measures the rest. Until it reports, nobody knows that wait.
    if (cooperative && spawned) delete result.machineWaitMs;
    children.add(child);
    if (child.pid) {
      groups.set(child.pid, { pid: child.pid, identity: workerIdentity(require, child.pid) });
      recordWorker();
      // Its shell took the watchdog along, so the record has to name what is left.
      child.once("exit", recordWorker);
    }
    let failure;
    let forceKill;
    let waitingSince;
    // It was stopped while none of its groups ran, so the rest never got room.
    let cutWaiting = false;
    // CPU use up to a stop. The shell cannot report it: it is killed too.
    let cutOff;
    const stopJob = reason => {
      if (failure) return;
      failure = reason;
      cutWaiting = waitingSince !== undefined;
      if (!cooperative && child.pid) {
        const ms = scheduler.treeCpuMs(child.pid);
        if (ms !== undefined) cutOff = { ms: Math.round(ms), wallMs: performance.now() - started };
      }
      killTree(child, "SIGTERM");
      forceKill = setTimeout(() => killTree(child, "SIGKILL"), 1000);
    };
    active.set(cmd.id, { cmd, stop: stopJob, weight: cooperative ? 0 : cmd.weight });
    try { if (ticket && child.pid) scheduler.registerChild(ticket, child.pid); }
    catch { stopJob("Validation reservation could not record its child; evidence is incomplete"); }
    let projection;
    let endedForFailure = false;
    let legacyAt = performance.now(), legacyExecutionMs = 0, legacyQueuedMs = 0;
    // Measure staleness from the last successful read, not from spawn. Before
    // the first publish the channel does not exist, so every read fails; a cold
    // startup must not be mistaken for a dead runner.
    let lastProgressAt = started;
    const updateClock = () => {
      if (!cooperative) return;
      try {
        const stat = fs.lstatSync(channel);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error();
        const value = JSON.parse(fs.readFileSync(channel, "utf8"));
        if (value.version !== 1 || !["queued", "running", "completed", "incomplete"].includes(value.state) ||
            !Number.isSafeInteger(value.executionMs) || value.executionMs < 0 || !Number.isSafeInteger(value.queuedMs) || value.queuedMs < 0 ||
            !Number.isFinite(value.heartbeat) || Date.now() - value.heartbeat > COOPERATIVE_STALE_MS) throw new Error();
        const readAt = performance.now();
        if (value.version === 1 && value.timing !== "wall") {
          // Old worktrees report summed group times. Integrate their state
          // locally instead of treating those totals as elapsed deadlines.
          if (projection?.state === "running") legacyExecutionMs += readAt - legacyAt;
          else if (projection?.state === "queued") legacyQueuedMs += readAt - legacyAt;
          value.executionMs = Math.floor(legacyExecutionMs);
          value.queuedMs = Math.floor(legacyQueuedMs);
        }
        legacyAt = readAt;
        projection = value;
        lastProgressAt = readAt;
        admission[index] = {
          epoch: Number.isSafeInteger(value.runNowEpoch) && value.runNowEpoch > 0 ? value.runNowEpoch : -1,
          acceptedEpoch: Number.isSafeInteger(value.runNowAcceptedEpoch) ? value.runNowAcceptedEpoch : undefined,
        };
        result.status = value.state === "queued" ? "queued" : "running";
        result.durationMs = value.executionMs;
        result.queuedMs = localQueuedMs + value.queuedMs;
        result.machineWaitMs = openingWaitMs + value.queuedMs;
        result.executionUpdatedAt = new Date(value.heartbeat).toISOString();
        result.queueReason = typeof value.queueReason === "string" && value.queueReason.length > 0 && value.queueReason.length <= 1024 ? value.queueReason : undefined;
        result.queueWait = value.state === "queued" && isQueueWait(value.queueWait) ? value.queueWait : undefined;
        if (value.state === "queued") result.capacityWaitMs = value.queuedMs;
        else delete result.capacityWaitMs;
        const job = active.get(cmd.id);
        if (job) job.weight = value.state === "running" ? cmd.weight : 0;
        // Its own limit ends one group's wait. This one ends the whole command's,
        // also when another command used up the time after this one started.
        waitingSince = value.state === "queued" ? waitingSince ?? Date.now() : undefined;
        if (capacityBudget.isCooperativeOver(waitingSince, value.queuedMs)) stopJob("Host capacity wait expired; validation is incomplete");
        // A group that failed is work for Fix, which the wait of the others would hold back.
        else if (cmd.endsForFailure === true && value.groupFailed === true && waitingSince !== undefined && Date.now() - waitingSince >= FAILURE_WAIT_MS) {
          endedForFailure = true;
          stopJob("Host capacity wait expired; validation is incomplete");
        }
        if (value.executionMs >= cmd.timeoutMs) stopJob("Validation command timed out");
      } catch {
        if (performance.now() - lastProgressAt > (projection ? COOPERATIVE_STALE_MS : COOPERATIVE_STARTUP_MS)) stopJob("Cooperative test runner stopped reporting scheduling progress; validation is incomplete");
      }
    };
    const timeout = cooperative ? setInterval(updateClock, 100) : setTimeout(() => stopJob("Validation command timed out"), cmd.timeoutMs);
    // Silence is ambiguous for compilers and integration tests, so only exact
    // repository profiles that require output as a lifecycle signal opt into
    // this watchdog. The environment can tune an opted-in profile for a run,
    // but cannot silently add the policy to an arbitrary discovered command.
    const profileNoProgressMs = profile.noProgressTimeoutMs;
    const noProgressMs = profileNoProgressMs === undefined ? undefined : Math.max(1000, Math.min(7200000, Number(process.env.ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS) || profileNoProgressMs));
    let lastOutputAt;
    let silencePending = false;
    const noProgress = !watchOutput ? undefined : setInterval(() => {
      if (lastOutputAt === undefined) {
        if (fs.existsSync(cpuPath)) lastOutputAt = performance.now();
        return;
      }
      if (performance.now() - lastOutputAt >= noProgressMs) {
        // A delayed timer can run before data already waiting in the pipes.
        // Allow a poll cycle and require silence again on the next tick.
        if (!silencePending) {
          silencePending = true;
          return;
        }
        stopJob("Validation command produced no output for " + noProgressMs + "ms; command may be stuck in a foreground service; validation is incomplete");
      }
    }, Math.min(1000, noProgressMs / 4));
    child.on("error", () => stopJob("Validation command could not start"));
    [child.stdout, child.stderr].forEach((source, i) => source.on("data", chunk => {
      if (failure) return;
      // Counting is evidence only; it must never stop the command.
      try { testCounts?.push(i, chunk); } catch { testCounts = undefined; }
      try { dockerOutput?.push(i, chunk); } catch { dockerOutput = undefined; }
      try { stoppedOutput?.push(i, chunk); } catch { stoppedOutput = undefined; }
      outputTail = Buffer.concat([outputTail, chunk.subarray(-8192)]).subarray(-8192);
      if (chunk.length > 0) {
        silencePending = false;
        if (lastOutputAt !== undefined) lastOutputAt = performance.now();
        result.lastOutputAt = new Date().toISOString();
      }
      const stream = streams[i];
      const remaining = Math.max(0, Math.min(MAX_STREAM_BYTES - stream.bytes, MAX_TOTAL_BYTES - totalBytes));
      const bytes = chunk.subarray(0, remaining);
      try {
        // Synchronous bounded writes backpressure only this dedicated worker.
        let offset = 0;
        while (offset < bytes.length) offset += fs.writeSync(stream.fd, bytes, offset, bytes.length - offset);
        stream.hash.update(bytes);
        stream.bytes += bytes.length;
        totalBytes += bytes.length;
      } catch { stopJob("Validation artifact could not be written; evidence is incomplete"); }
      if (chunk.length > remaining) stopJob("Validation output limit exceeded; captured output is incomplete");
    }));
    child.on("close", code => {
      const finishedAtMs = Date.now();
      const wallMs = performance.now() - started;
      clearTimeout(timeout);
      if (noProgress) clearInterval(noProgress);
      updateClock();
      delete result.capacityWaitMs;
      // Clean up descendants even if their parent exited without waiting for them.
      killTree(child, "SIGKILL");
      children.delete(child);
      if (groups.delete(child.pid)) recordWorker();
      if (forceKill) clearTimeout(forceKill);
      result.exitCode = typeof code === "number" ? code : null;
      // Review Playwright reporters preserve timeout output and use the CLI's
      // interrupted exit status, which wrappers pass through unchanged.
      const atLimit = !cooperative && stoppedAtItsLimit({ exitCode: code, stopped: failure !== undefined, elapsedMs: wallMs, timeoutMs: cmd.timeoutMs });
      const interrupted = atLimit ? "Validation command timed out: it stopped itself just before its limit (exit 130); inspect captured output"
        : code === 130 ? "Validation command was interrupted (exit 130); inspect captured output" : null;
      // A machine without a process to spare: this command never ran.
      if (!spawned) delete result.startedAt;
      // A runner that gave up waiting for the machine says so on its channel.
      const expired = !failure && projection?.queueExpired === true ? "Host capacity wait expired; validation is incomplete" : null;
      const queueBroken = !failure && projection?.queueBroken === true ? HOST_TEST_QUEUE_BROKEN + " several minutes, so one or more groups did not run; inspect captured output" : null;
      const report = cooperative && code !== 0 ? runnerReport(streams[0].file) : "";
      const leftOut = !failure && !expired && !queueBroken && cooperative ? oldRunnerLeftOut({ exitCode: code, state: projection?.state, output: report }) : undefined;
      const gaveUp = !leftOut ? null : leftOut === "expired" ? "Host capacity wait expired; validation is incomplete" : "Test capacity queue is " + leftOut + "; command did not run";
      // A group that failed is a result, whatever kept the others from running.
      const groupFailed = projection?.groupFailed === true || reportsFailedGroup(report);
      const waitEnded = failure?.startsWith("Host capacity wait expired") === true ||
        cutWaiting && groupFailed && failure === "Validation was cancelled";
      // One that its time limit ended is none, but it did not lack room either.
      const besides = [groupFailed && "another one failed", (projection?.groupTimedOut === true || reportsTimedOutGroup(report)) && "another one reached its time limit"].filter(Boolean);
      const leftGroups = (expired || queueBroken || gaveUp || waitEnded) && besides.length
        ? MISSED_GROUPS + ", because " + (queueBroken || leftOut === "busy" ? "this machine's test queue did not answer" : "the machine had no room for them") + ", and " + besides.join(", and ") + "; inspect captured output" : null;
      const missedGroups = groupFailed ? leftGroups : null;
      if (gaveUp) {
        // Only one that gave up waited for its own, shorter limit. It ends no
        // other command's wait, so the others keep theirs.
        result.capacityWaitMs = Math.max(projection?.queuedMs ?? 0, leftOut === "expired" ? Math.min(${OLD_RUNNER_WAIT_MS}, cooperativeQueueLimitMs) : 0);
      } else if (expired || waitEnded) {
        // Without room for a minute, not for the whole limit: the others go on waiting.
        if (!endedForFailure && !stopping) capacityBudget.expire();
        // A group that gave up waited for the whole limit, even while others ran.
        result.capacityWaitMs = Math.max(projection?.queuedMs ?? 0, expired ? cooperativeQueueLimitMs : 0);
      }
      const unavailable = missedGroups ? null : leftGroups ?? failure ?? expired ?? queueBroken ?? gaveUp ?? interrupted ?? (code === null ? "Validation command ended without an exit code" : code === 75 ? "Validation reported infrastructure unavailability (exit 75); inspect captured output" : cooperative && (!projection || !["completed", "incomplete"].includes(projection.state)) ? "Cooperative runner did not seal its scheduling result" : projection?.state === "incomplete" ? "One or more groups could not complete; inspect captured output" : null);
      let counted;
      try { counted = testCounts?.finish(); } catch {}
      if (counted && counted.testsRun !== undefined) result.testsRun = counted.testsRun;
      // A command scoped to the change's own tests that ran none fails, even
      // when its runner exited 0: it says nothing about those tests.
      const ranNoTests = !unavailable && counted ? changedScopeTestCountFailure(cmd.scope, counted) : null;
      result.status = unavailable ? "incomplete" : code === 0 && !ranNoTests && !missedGroups ? "passed" : "failed";
      // The runner was stopped while the rest waited; its failed group stands for it.
      if (missedGroups && !result.exitCode) result.exitCode = 1;
      delete result.queueReason;
      delete result.queueWait;
      // A replaced on-demand suite keeps saying what ran in its place.
      // The shell above calls itself "review-validation", and macOS's bash 3.2
      // adds no "line N", so its message would not read as a shell's.
      const shellTail = outputTail.toString("utf8").replace(/^review-validation: (?=[^\s:]+: command not found)/gm, "bash: ");
      const missingTool = unavailable ? null : missingToolLimitation(code, cmd.command, shellTail);
      // Whether Docker kept it from running. A group that failed is a result of its own.
      let noDocker = null;
      try { if (!unavailable && !missedGroups && !missingTool && code !== 0) noDocker = dockerOutput?.finish() ?? null; } catch {}
      // Only what the output says. The per-test reader looks it up before anything counts on it.
      delete result.stoppedBy;
      try {
        const names = !unavailable && !missedGroups && !noDocker && code !== 0 ? stoppedOutput?.finish(code) : null;
        if (names) result.stoppedBy = names;
      } catch {}
      // Other commands may have no tests to run, so only the record says so,
      // and an empty package of a longer run says nothing about the rest.
      const saidNoTests = !unavailable && !ranNoTests && counted?.testsRun === undefined && counted?.emptyRun ? NO_TESTS_LIMITATION : null;
      result.limitation = [unavailable, missedGroups, missingTool, noDocker, ranNoTests, saidNoTests, cmd.onDemandNote].filter(Boolean).join(". ").slice(0, 1024) || null;
      result.durationMs = cooperative && projection ? projection.executionMs : Math.round(wallMs);
      const shellCpuMs = childCpuMs(cpuPath);
      const cpuMs = failure ? cutOff?.ms : shellCpuMs;
      if (cpuMs !== undefined) result.cpuMs = cpuMs;
      // What an ordinary command used sizes its next reservation, also when its
      // time limit or a stop ended it: otherwise a command that always reaches
      // its limit would reserve the same guess every time. A cooperative runner
      // reserves and measures its own groups. Short runs are too noisy to learn from, and a
      // stopped one longer, since it may not have left its setup.
      const measuredMs = failure ? cutOff?.wallMs ?? 0 : wallMs;
      const learnAfterMs = failure && failure !== "Validation command timed out" ? LEARN_STOPPED_AFTER_MS : LEARN_AFTER_MS;
      if (cpuMs !== undefined && !cooperative && (failure || atLimit || !unavailable) && measuredMs >= learnAfterMs) {
        try { scheduler.recordUsage(usageKey(cmd), cpuMs / measuredMs); } catch {}
      }
      try {
        for (const stream of streams) {
          fs.closeSync(stream.fd);
          fs.chmodSync(stream.file, 0o400);
          result[stream.name + "Bytes"] = stream.bytes;
          result[stream.name + "Sha256"] = stream.hash.digest("hex");
        }
        persist();
        const file = path.join(directory, "validation-" + ordinal + ".tests.json");
        collectEvidence({
          root, cwd, reportDir, defaultReportSnapshot, finishedAtMs, file,
          temp: file + "." + process.pid + ".tmp",
          maxStreamBytes: MAX_STREAM_BYTES,
          streams: streams.map(stream => stream.file),
          emptyRun: counted?.emptyRun, mayBePartial: counted?.mayBePartial,
        }, result);
      } catch {
        run.error = "Validation artifacts or completion could not be persisted";
        stop(run.error);
      } finally {
        active.delete(cmd.id);
        resolve();
      }
    });
  });
  } catch (error) {
    result.status = "incomplete";
    // Without a start time it is known never to have run, so it can wait.
    if (!spawned) delete result.startedAt;
    result.limitation = [error.message || "Validation infrastructure was unavailable", cmd.onDemandNote].filter(Boolean).join(". ").slice(0, 1024);
    result.queuedMs = Date.now() - queuedAt;
    // A command that expired or was cancelled while queued never reaches the
    // close handler, so clear its last scheduler explanation here too.
    delete result.queueReason;
    delete result.queueWait;
    // Never leave one artifact path without the other: preparation rejects a
    // one-sided pair, which would turn this failure into an unparseable result.
    result.stdoutPath = null;
    result.stderrPath = null;
    for (const stream of streams) { try { fs.closeSync(stream.fd); } catch {} try { fs.unlinkSync(stream.file); } catch {} }
    streams.length = 0;
    persist();
  } finally {
    active.delete(cmd.id);
    if (ticket) { scheduler.release(ticket); tickets.delete(ticket); }
  }
}

async function main() {
  run.status = "running";
  if (fs.existsSync(cancelPath)) stopping = true;
  workerRecords.forgetOld();
  recordWorker();
  persist();
  let identityAt = Date.now();
  const heartbeat = setInterval(() => {
    try {
      // Without it a worker that hangs cannot be proven to be this one.
      if (identity === null && Date.now() - identityAt >= 10000) {
        identityAt = Date.now();
        identity = workerIdentity(require, process.pid);
        if (identity !== null) recordWorker();
      }
      if (fs.existsSync(cancelPath)) stop("Validation was cancelled");
      stopRequestedCommands();
      persist();
    } catch { stop("Validation state could not be persisted"); }
  }, 500);
  const tasks = new Set();
  try {
    const queuedAt = Date.now();
    while (!ownsLock && !stopping) {
      ownsLock = workspaceLock.acquire();
      if (!ownsLock) {
        run.queueReason = "Waiting for another validation in this workspace";
        if (Date.now() - queuedAt > QUEUE_TIMEOUT_MS) {
          for (const result of run.results) Object.assign(result, { status: "incomplete", queuedMs: Date.now() - queuedAt, machineWaitMs: 0, capacityWaitMs: Date.now() - queuedAt, limitation: "Workspace capacity wait expired; command did not run" });
          run.status = "completed";
          return;
        }
        await delay(100);
      }
    }
    delete run.queueReason;
    if (!stopping) {
      if (!headMatches()) throw new Error("Repository HEAD changed after discovery; rediscover validation against the current snapshot");
      noteWorktreeDrift();
      const startedAt = new Date().toISOString();
      const notInstalled = await installChangedPackages();
      if (notInstalled) {
        // The install was the first part of each command, so each one started:
        // a command that never started would wait for the machine instead.
        for (const result of run.results) Object.assign(result, { status: "incomplete", startedAt, limitation: notInstalled.slice(0, 1024) });
        noteWorktreeDrift();
        run.status = "completed";
        return;
      }
    }
    const configPath = path.join(root, ".orkestrator-test-scheduler.json");
    try {
      const stat = fs.lstatSync(configPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error("it is not a regular file of at most 16384 bytes");
      policy = parseSchedulingPolicy(JSON.parse(fs.readFileSync(configPath, "utf8")));
    } catch (error) {
      // A broken repository config degrades scheduling; it must not destroy
      // every command's evidence. Fall back to no cooperative commands and no
      // profiles, and name the file on the run so the cause is visible.
      if (error.code !== "ENOENT") {
        policy = { cooperativeCommands: [], profiles: {} };
        schedulingLimitation = (".orkestrator-test-scheduler.json was ignored: " + (error.message || "it could not be read") + ". Cooperative scheduling and command profiles are unavailable for this run.").slice(0, 1024);
        run.error = schedulingLimitation;
      }
    }
    // A repository-declared on-demand suite (commandProfiles[...].onDemand)
    // runs only when the change touches one of its trigger paths. Otherwise
    // its declared replacement runs in its place, or it is skipped. The plan
    // and each result keep the planned command line. Execution records a
    // replacement separately. A moving branch can use the full plan when its
    // paths are unavailable; a sealed comparison must be readable.
    const onDemandSkipped = new Map();
    const onDemandReplacements = new Map();
    const onDemandRules = run.plan.commands.map(cmd => cmd.cwd === "." && !cmd.always ? policy.profiles[cmd.command]?.onDemand : undefined);
    if (!input.longCheck && onDemandRules.some(Boolean) && typeof input.targetRef === "string") {
      const diff = spawnSync("git", ["diff", "--name-only", "-z", input.targetRef + "...HEAD"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 20000 });
      const changed = diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null;
      if (!changed && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.targetRef)) {
        throw new Error("The sealed validation comparison could not be read");
      }
      const globToRegExp = pattern => new RegExp("^" + pattern.split("**").map(part => part.split("*").map(piece => piece.replace(/[.+?^$(){}|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*") + "$");
      if (changed) {
        for (const [index, rule] of onDemandRules.entries()) {
          if (!rule) continue;
          const triggers = rule.when.map(globToRegExp);
          if (changed.some(file => triggers.some(trigger => trigger.test(file)))) continue;
          const planned = run.plan.commands[index].command;
          const reason = ".orkestrator-test-scheduler.json runs " + planned + " only when the change touches " + (rule.when.length ? rule.when.join(", ") : "nothing automatically") + ", and this change does not";
          if (rule.instead) {
            onDemandReplacements.set(index, { command: rule.instead, note: "Ran " + rule.instead + " in its place: " + reason });
          } else {
            onDemandSkipped.set(index, ("On demand, not run: " + reason).slice(0, 1024));
          }
        }
      }
    }
    // Execution metadata is separate from the immutable discovered plan, whose
    // identity is checked on every reconnect by the controller.
    const commands = run.plan.commands.map((planned, index) => {
      const replacement = onDemandReplacements.get(index);
      const cmd = replacement ? { ...planned, command: replacement.command, onDemandNote: replacement.note } : planned;
      const profile = cmd.cwd === "." ? policy.profiles[cmd.command] ?? {} : {};
      return { ...cmd, resources: profile.resources ?? cmd.resources, weight: profile.workers === 1 ? 1 : cmd.weight };
    });
    const coveredBy = new Map();
    const dependsOn = (index, target, seen = new Set()) => {
      if (seen.has(index)) return false;
      seen.add(index);
      if (coveredBy.has(index)) {
        const covering = coveredBy.get(index);
        return covering === target || dependsOn(covering, target, seen);
      }
      return commands[index].dependsOn.some(id => {
        const dependency = commands.findIndex(cmd => cmd.id === id);
        return dependency === target || dependsOn(dependency, target, seen);
      });
    };
    const candidates = commands.map((cmd, index) => ({ index, covers: cmd.cwd === "." ? policy.profiles[cmd.command]?.covers ?? [] : [] }))
      .sort((a, b) => b.covers.length - a.covers.length || a.index - b.index);
    for (const candidate of input.longCheck ? [] : candidates) {
      // A skipped on-demand suite runs nothing, so it covers nothing.
      if (coveredBy.has(candidate.index) || onDemandSkipped.has(candidate.index)) continue;
      for (const [index, cmd] of commands.entries()) {
        // A command that was asked for by name runs itself.
        if (cmd.always) continue;
        if (!(cmd.scope === "changed" && commands[candidate.index].scope !== "changed") && index !== candidate.index && cmd.cwd === "." && !coveredBy.has(index) && !Array.from(coveredBy.values()).includes(index) && candidate.covers.includes(cmd.command) && !dependsOn(candidate.index, index) && cmd.dependsOn.every(id => dependsOn(candidate.index, commands.findIndex(dependency => dependency.id === id)))) coveredBy.set(index, candidate.index);
      }
    }
    // A repeated identical command (same command line and directory) adds no
    // evidence, only its cost again. A changed-scope copy needs its own result
    // when the earlier copy is general. Otherwise the first copy covers it, unless the copy
    // waits on setup the first does not, which may make the rerun meaningful.
    const repeats = new Set();
    for (const [index, cmd] of input.longCheck ? [] : commands.entries()) {
      if (coveredBy.has(index) || onDemandSkipped.has(index)) continue;
      const first = commands.findIndex((other, otherIndex) => !onDemandSkipped.has(otherIndex) && !(cmd.scope === "changed" && other.scope !== "changed") && other.command === cmd.command && other.cwd === cmd.cwd);
      if (first === index) continue;
      // The first copy is left to a wider suite, which cannot stand for one that has to run itself.
      if (cmd.always && coveredBy.has(first)) continue;
      const prerequisites = cmd.dependsOn.map(id => commands.findIndex(dependency => dependency.id === id));
      if (!prerequisites.every(dependency => dependency === first || dependsOn(first, dependency))) continue;
      coveredBy.set(index, coveredBy.get(first) ?? first);
      repeats.add(index);
    }
    // The change's own tests (scope "changed") are admitted ahead of the rest,
    // so their result exists even when an unrelated suite later stalls or the
    // host runs out of capacity. Otherwise plan order.
    const pending = new Set(commands.map((_, i) => i).sort((a, b) => (commands[b].scope === "changed") - (commands[a].scope === "changed") || a - b));
    const readyAt = new Map();
    const exclusive = resources => resources.some(resource => ["*", "workspace:*", "host:*"].includes(resource));
    const conflicts = (a, b) => exclusive(a.resources) || exclusive(b.resources) || a.resources.some(resource => b.resources.includes(resource));
    while ((pending.size || tasks.size) && !stopping) {
      const pendingBefore = pending.size;
      for (const index of Array.from(pending)) {
        const cmd = commands[index];
        if (input.longCheck) {
          // Wait for a full settlement, including cooperative commands waiting for host
          // admission. Continue in plan order even if a previous command did not pass.
          if (tasks.size) break;
        }
        if (onDemandSkipped.has(index)) {
          Object.assign(run.results[index], { status: "skipped", limitation: onDemandSkipped.get(index) });
          pending.delete(index);
          persist();
          continue;
        }
        if (stoppedCommands.has(cmd.id)) {
          // Dependents observe a prerequisite that did not pass and are skipped.
          Object.assign(run.results[index], { status: "incomplete", limitation: STOPPED_BEFORE_START });
          pending.delete(index);
          persist();
          continue;
        }
        const coveringIndex = coveredBy.get(index);
        if (coveringIndex !== undefined) {
          const covering = run.results[coveringIndex];
          if (["pending", "queued", "running"].includes(covering.status)) continue;
          Object.assign(run.results[index], { status: covering.status === "passed" ? "skipped" : "incomplete", limitation: covering.status === "passed" ? "Covered by " + covering.id + (repeats.has(index) ? " (identical command)" : " (repository-declared coverage)") : "Covering validation " + covering.id + " did not pass" });
          pending.delete(index);
          persist();
          continue;
        }
        const dependencies = cmd.dependsOn.map(id => {
          const dependency = commands.findIndex(cmd => cmd.id === id);
          return run.results[coveredBy.get(dependency) ?? dependency];
        });
        if (dependencies.some(result => ["pending", "queued", "running"].includes(result.status))) continue;
        if (dependencies.some(result => result.status !== "passed")) {
          Object.assign(run.results[index], { status: "skipped", limitation: "A prerequisite did not pass" });
          pending.delete(index);
          persist();
          continue;
        }
        const jobs = Array.from(active.values());
        if (!readyAt.has(index)) readyAt.set(index, Date.now());
        // Host admission governs load; this bound only keeps one review from
        // flooding the host queue. Two heavy or four light commands at once.
        const overBudget = jobs.reduce((sum, job) => sum + job.weight, 0) + cmd.weight > LOCAL_WEIGHT_BUDGET;
        const blockers = jobs.filter(job => conflicts(cmd, job.cmd)).map(job => job.cmd.id);
        if ((blockers.length || overBudget) && !hasRunNowRequest(fs, runNowPath(index), 0)) {
          const result = run.results[index];
          result.status = "queued";
          result.queuedMs = Date.now() - readyAt.get(index);
          result.machineWaitMs = 0;
          result.queueReason = blockers.length
            ? "Waiting for " + blockers.join(", ") + " to release a shared workspace resource"
            : "Waiting for this review's local command budget";
          continue;
        }
        pending.delete(index);
        const task = execute(cmd, index, readyAt.get(index)).catch(() => {
          run.error = "Validation execution or artifact capture failed";
          stop(run.error);
        }).finally(() => tasks.delete(task));
        tasks.add(task);
      }
      if (tasks.size) await Promise.race([...tasks, delay(100)]);
      // Changed-scope commands are visited first, so a pass can settle a
      // prerequisite (skipped, stopped or covered) after visiting its dependent.
      // Only a pass that settles nothing is a real deadlock.
      else if (pending.size && pending.size === pendingBefore && !stopping) throw new Error("Validation dependencies could not be scheduled");
    }
    if (stopping) stop("Validation was cancelled");
    await Promise.all(tasks);
    await Promise.all(collectionTasks);
    if (stopping) {
      for (const i of pending) Object.assign(run.results[i], { status: "incomplete", limitation: "Validation was cancelled before this command started" });
      run.status = run.error && run.error !== schedulingLimitation ? "failed" : "cancelled";
    } else if (!headMatches()) {
      run.status = "failed";
      run.error = "Repository HEAD changed during validation; results cannot certify the discovered snapshot";
    } else {
      noteWorktreeDrift();
      run.status = "completed";
    }
  } catch (error) {
    stop("Validation worker stopped");
    await Promise.all(tasks);
    await Promise.all(collectionTasks);
    run.status = "failed";
    run.error = error.message;
  } finally {
    clearInterval(heartbeat);
    delete run.queueReason;
    for (const ticket of tickets) scheduler?.release(ticket);
    scheduler?.close();
    run.completedAt = new Date().toISOString();
    try { persist(); }
    finally {
      if (ownsLock) workspaceLock.release();
      workerRecords.forget(directory);
    }
  }
}
main().catch(() => { stop("Validation worker failed"); process.exitCode = 1; });
`;

// Both Bun processes receive one complete JSON document on stdin. The digest
// comes separately from the parent, so even a syntactically valid edit or
// truncation cannot reach the embedded program. Never print parser errors:
// they can include the request. The plan itself is capped at 24,000 bytes.
export const MAX_LAUNCH_BYTES = 1024 * 1024;
const VALIDATION_LAUNCHER = String.raw`
async function launch() {
  const bytes = Buffer.allocUnsafe(${MAX_LAUNCH_BYTES});
  let size = 0;
  for await (const chunk of process.stdin) {
    if (size + chunk.length > bytes.length) throw new Error();
    bytes.set(chunk, size);
    size += chunk.length;
  }
  const body = bytes.subarray(0, size);
  if (require("node:crypto").createHash("sha256").update(body).digest("hex") !== process.argv[1]) throw new Error();
  const { source, input, workerSource } = JSON.parse(body.toString("utf8"));
  if (typeof source !== "string" || !source || !input || typeof input !== "object") throw new Error();
  return { program: new Function("require", "input", "workerSource", source), input, workerSource };
}
// Only a request that could not be read, verified or compiled is invalid. An
// error the verified program throws is the program's own failure, not damage
// in transit, so it gets a separate fixed message.
launch().then(
  ({ program, input, workerSource }) => Promise.resolve()
    .then(() => program(require, input, workerSource))
    .catch(() => { process.stderr.write("Validation program failed before it could report a result"); process.exitCode = 1; }),
  () => { process.stderr.write("Invalid validation launch request"); process.exitCode = 1; },
);
`;

export type ReviewValidationControlAction =
  "start" | "status" | "cancel" | "stop-command" | "run-now";

export function validationControlRequest(
  input: {
    root: string;
    run: ReviewValidationRun;
    action: ReviewValidationControlAction;
    resultId?: string;
    targetRef?: string;
    longCheck?: boolean;
    /** What people call the environment; others waiting for the machine see it. */
    label?: string;
    /** How changed packages are installed before the first command. */
    install?: PackageInstallInput;
  },
  workerSource = REVIEW_VALIDATION_WORKER,
) {
  const stdin = JSON.stringify({
    source: REVIEW_VALIDATION_CONTROL,
    input,
    workerSource: input.action === "start" ? workerSource : undefined,
  });
  if (Buffer.byteLength(stdin) > MAX_LAUNCH_BYTES)
    throw new ValidationRunEndedError("Validation launch request is too large");
  const digest = createHash("sha256").update(stdin).digest("hex");
  return {
    args: ["-e", VALIDATION_LAUNCHER, digest],
    stdin,
    redactValues: [stdin, digest, VALIDATION_LAUNCHER, REVIEW_VALIDATION_CONTROL, workerSource],
  };
}

/** Small synchronous control requests. They never transport command output. */
const REVIEW_VALIDATION_CONTROL = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
// A start without a worker is a malformed request, reported like one before
// anything touches the workspace.
if (input.action === "start" && (typeof workerSource !== "string" || !workerSource)) {
  process.stderr.write("Invalid validation launch request");
  process.exitCode = 1;
  return;
}
// Resolved in main() so a missing or unreadable workspace reaches the
// control's own failure message rather than the launcher's.
let root;
let directory;
let statePath;
function confinedDirectory(target) {
  const relative = path.relative(root, target);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!fs.lstatSync(current).isDirectory() || fs.realpathSync(current) !== current) throw new Error("Validation artifact directory is not confined");
  }
}
// Opened without following a link and without blocking, then checked on the
// open descriptor: a state file replaced by a FIFO, a link or something
// oversized is refused before it is read, so no reader can hang on it.
function readStateText() {
  const fd = fs.openSync(statePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid validation state file");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
// The state of this run and plan, never another's.
function readOwnState(text) {
  const state = JSON.parse(text);
  if (!state || !state.run || state.run.id !== input.run.id || JSON.stringify(state.run.plan) !== JSON.stringify(input.run.plan)) throw new Error(IDENTITY_CHANGED);
  return state;
}
function readRecord() {
  const state = readOwnState(readStateText());
  // Cancelling and stopping a command deal with a silent worker themselves.
  if (UNFINISHED.includes(state.run.status) && Date.now() - state.heartbeat > 30000 && !["cancel", "stop-command"].includes(input.action)) {
    throw new Error(WORKER_LOST + lostWorkerNote(state.heartbeat, isGone(state, directory)));
  }
  return state;
}
const read = () => readRecord().run;
function refuseRunNow(message) { process.stderr.write(message); process.exitCode = 1; }
const UNSETTLED = ["pending", "queued", "running"];
const UNFINISHED = ["planned", "running"];
${WORKER_LIFETIME}
const withStateLock = (${withStateLock.toString()});
// Every control that replaces the state looks at it and moves its own into
// place in here, so none replaces what another one settled in between.
const settling = settle => withStateLock(require, directory, ${STATE_LOCK_WAIT_MS}, settle);
const WORKER_LOST = ${JSON.stringify(REVIEW_VALIDATION_WORKER_LOST)};
const IDENTITY_CHANGED = ${JSON.stringify(VALIDATION_IDENTITY_CHANGED)};
const STATE_MISSING = ${JSON.stringify(VALIDATION_STATE_MISSING)};
const lostWorkerNote = (${lostWorkerNote.toString()});
// How long a worker gets to obey a stop. One that wrote nothing in all that time
// is ended, whatever it was silent for before.
const STOP_WAIT_MS = Math.min(${VALIDATION_STOP_WAIT_MS}, Number(process.env.ORKESTRATOR_VALIDATION_STOP_WAIT_MS) || ${VALIDATION_STOP_WAIT_MS});
// A detached worker that dies before its first snapshot never ran a command.
// Wait (bounded) for that snapshot or the child's exit, so a launch that was
// rejected settles the claim instead of leaving it planned until it goes stale.
const WORKER_STARTUP_ACK_MS = 10000;
const WORKER_NOT_STARTED = "Validation worker could not start; no command ran";
// Startup probes use the guarded reader: an invalid or foreign state file
// fails the control promptly instead of being waited on or rewritten.
function workerStarted() {
  const record = readOwnState(readStateText());
  return record.pid !== undefined || record.run.status !== "planned";
}
function recordWorkerNotStarted(claim) {
  const record = readOwnState(claim);
  const run = {
    ...record.run,
    status: "failed",
    error: WORKER_NOT_STARTED,
    completedAt: new Date().toISOString(),
    results: record.run.results.map(result => ({
      ...result,
      status: "incomplete",
      limitation: "The validation worker did not start, so this command never ran",
    })),
  };
  const temp = statePath + ".not-started-" + process.pid;
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...record, run }), { flag: "wx", mode: 0o600 });
    // Only the exact claim this control wrote is replaced: anything else (the
    // worker's snapshot, a cancellation, another run) already settled it. The
    // look comes after the slow write, so a claim that arrived meanwhile is seen.
    settling(() => { if (readStateText() === claim) fs.renameSync(temp, statePath); });
  } finally { fs.rmSync(temp, { force: true }); }
}
async function launchWorker(body, claim) {
  const digest = require("node:crypto").createHash("sha256").update(body).digest("hex");
  let exited = false;
  let child;
  // The request reaches the child as a private file on its stdin, never a
  // pipe the control writes into: a pipe write to a child that stops reading
  // a request larger than the pipe never finishes, and Bun keeps a pending
  // write (and with it the control) alive until the child exits. The file is
  // unlinked once the child holds it, so nothing is left behind.
  const request = path.join(directory, "worker-request-" + require("node:crypto").randomUUID());
  let fd;
  try {
    fs.writeFileSync(request, body, { flag: "wx", mode: 0o600 });
    fd = fs.openSync(request, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    child = spawn(process.execPath, ["-e", ${JSON.stringify(VALIDATION_LAUNCHER)}, digest], {
      cwd: "/", detached: true, stdio: [fd, "ignore", "ignore"], env: process.env,
    });
  } catch {
    // Nothing was spawned, so nothing ran.
    recordWorkerNotStarted(claim);
    return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(request, { force: true });
  }
  child.once("exit", () => { exited = true; });
  // A spawn failure emits error and no exit: no process ran.
  child.once("error", () => { exited = true; });
  try {
    // A launcher that cannot read or verify the whole request runs nothing;
    // its exit settles the claim below.
    const deadline = Date.now() + WORKER_STARTUP_ACK_MS;
    while (!exited && Date.now() < deadline && !workerStarted()) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    // Checked after the exit was seen: a worker persists before it can exit.
    if (exited && !workerStarted()) recordWorkerNotStarted(claim);
    // Otherwise the worker started, or its launch is still uncertain and the
    // heartbeat check reports it later; it is never launched a second time.
  } finally { child.unref(); }
}
// Watches a worker that was told to stop. It is over with one that is gone, or
// that was ended here after it wrote nothing for the whole wait.
function watchSilence() {
  let seen, since, looks = 0, goneSince, attempts = 0;
  return {
    look(record) {
      if (record.heartbeat !== seen) { seen = record.heartbeat; since = Date.now(); looks = 0; }
      looks++;
    },
    /** Whether there is a reason to go on watching past the ordinary wait. */
    unbroken: () => since !== undefined && (goneSince !== undefined
      // Its commands may take a moment to end. The next stop asks again.
      ? Date.now() - goneSince < STOP_WAIT_MS + 5000
      : attempts < 2 && looks > 1 && Date.now() - seen >= 3000),
    isOver(record) {
      // A later process may have got the worker's id. While that is unsure it
      // counts as the worker, because a second one could run a command twice.
      if (isGone(record, directory)) {
        // One that was held and then killed ended just now, however old its last
        // sign of life is, and its commands' watchdog needs a moment to see it.
        const leftRunning = record.pid && record.run.results.some(result => result.startedAt !== undefined && ["queued", "running"].includes(result.status));
        goneSince ??= Date.now();
        return leftNothing(directory) && (!leftRunning || Date.now() - goneSince >= 3000);
      }
      goneSince = undefined;
      // The number of looks tells silence from a machine that slept meanwhile.
      if (since === undefined || looks < 10 || Date.now() - since < STOP_WAIT_MS) return false;
      attempts++;
      return endSilent(record, directory);
    },
  };
}
// Settles the run of a worker that is certainly gone. Returns the run as it is
// then, which another control may have settled first.
function endRun(error, stoppedId) {
  // The old worker can be held between its last look for the mark and the write of
  // its state. That write moves a file into place, which is gone from here on.
  fence(directory);
  for (const name of fs.readdirSync(directory)) {
    if (/^state\.json\.\d+\.\d+$/.test(name)) fs.rmSync(path.join(directory, name), { force: true });
  }
  const run = settling(() => {
    const record = readOwnState(readStateText());
    const run = record.run;
    if (!UNFINISHED.includes(run.status)) return run;
    run.status = "cancelled";
    run.completedAt = new Date().toISOString();
    run.error = error;
    const stopped = run.results.find(result => result.id === stoppedId);
    if (stopped && UNSETTLED.includes(stopped.status)) Object.assign(stopped, { status: "incomplete", limitation: "Stopped by the user before it completed; validation is incomplete" });
    const temp = statePath + ".cancel-" + process.pid;
    try {
      fs.writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, statePath);
    } finally { fs.rmSync(temp, { force: true }); }
    return run;
  });
  createWorkspaceLock(require, { artifacts: path.dirname(directory), runId: run.id, ...WORKSPACE_LOCK_LOOKS, isGone }).abandon();
  workerRecords.forget(directory);
  return run;
}
async function main() {
  root = fs.realpathSync(input.root);
  directory = path.join(root, ".orkestrator", "review-artifacts", input.run.id);
  statePath = path.join(directory, "state.json");
  confinedDirectory(directory);
  if (input.action === "stop-command") {
    // Stops one command and lets the rest of the run continue. The tombstone is
    // environment-owned, so the request survives backend restarts; the worker
    // records the command as incomplete with its partial output.
    const id = input.resultId;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !input.run.plan.commands.some(cmd => cmd.id === id)) throw new Error("Validation command is unavailable");
    if (!fs.existsSync(statePath)) throw new Error("Validation state is missing");
    const settled = run => !UNFINISHED.includes(run.status) || !UNSETTLED.includes(run.results.find(result => result.id === id)?.status);
    let current = readRecord();
    if (!settled(current.run)) {
      fs.writeFileSync(path.join(directory, "cancel-command-" + id), "", { mode: 0o600, flag: "a" });
      const watch = watchSilence();
      const deadline = Date.now() + 5000;
      // A worker that writes nothing gets the longer wait, and is then ended.
      while (!settled(current.run) && (Date.now() < deadline || watch.unbroken())) {
        if (watch.isOver(current)) {
          current.run = endRun("The validation worker did not answer and was ended", id);
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
        current = readRecord();
        watch.look(current);
      }
      if (!settled(current.run) && Date.now() - current.heartbeat > 30000) throw new Error(WORKER_LOST + lostWorkerNote(current.heartbeat, isGone(current, directory)));
    }
    process.stdout.write(JSON.stringify(current.run));
    return;
  }
  if (input.action === "run-now") {
    const id = input.resultId;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !input.run.plan.commands.some(cmd => cmd.id === id)) throw new Error("Validation command is unavailable");
    if (!fs.existsSync(statePath)) throw new Error("Validation state is missing");
    let current = readRecord();
    const index = current.run.results.findIndex(result => result.id === id);
    const status = () => current.run.results[index]?.status;
    const active = () => UNFINISHED.includes(current.run.status);
    const admission = () => current.admission?.[index];
    if (active() && status() === "pending") {
      return refuseRunNow("Run is available once the command is waiting for capacity.");
    }
    if (active() && status() === "queued") {
      if (current.runNowVersion !== 2 || !Number.isSafeInteger(admission()?.epoch) || admission().epoch < 0) {
        return refuseRunNow("This validation runner does not support Run. The command is still queued.");
      }
      const epoch = admission().epoch;
      const confirmBy = Date.now() + ${VALIDATION_RUN_NOW_MS};
      // A startup request (epoch zero) outlives the confirmation: the worker
      // starts the command at once, but a cooperative suite reaches its first
      // host admission only after its own setup. Readers see a complete
      // request or none. A request cannot apply to a later cooperative group:
      // epoch zero covers only the first, and positive epochs one queue wait.
      const expiresAt = epoch === 0 ? Date.now() + ${VALIDATION_RUN_NOW_STARTUP_MS} : confirmBy;
      const request = path.join(directory, "scheduler-" + index + ".json${VALIDATION_RUN_NOW_SUFFIX}");
      const temp = request + "." + process.pid;
      fs.writeFileSync(temp, epoch + ":" + expiresAt, { mode: 0o600, flag: "wx" });
      try { fs.renameSync(temp, request); }
      finally { fs.rmSync(temp, { force: true }); }
      const waiting = () => active() && status() === "queued" &&
        !(epoch > 0 && admission()?.acceptedEpoch === epoch);
      while (waiting() && Date.now() < confirmBy + 750) {
        await new Promise(resolve => setTimeout(resolve, 100));
        current = readRecord();
      }
      if (waiting()) {
        // A refused Run must not start the command later on its own.
        fs.rmSync(request, { force: true });
        return refuseRunNow("Run could not confirm admission. The command is still queued.");
      }
    }
    process.stdout.write(JSON.stringify(current.run));
    return;
  }
  if (input.action === "cancel") {
    // Persistent tombstone also prevents a delayed launcher from starting work.
    fs.writeFileSync(path.join(directory, "cancel"), "", { mode: 0o600, flag: "a" });
    const watch = watchSilence();
    const deadline = Date.now() + STOP_WAIT_MS;
    while (fs.existsSync(statePath)) {
      // One validated read. A settled run (a completed run, or a launch that
      // was confirmed failed) is returned unchanged: stale recovery below is
      // only for runs that may still be executing.
      const record = readRecord();
      const run = record.run;
      if (!UNFINISHED.includes(run.status)) { process.stdout.write(JSON.stringify(run)); return; }
      watch.look(record);
      if (watch.isOver(record)) { process.stdout.write(JSON.stringify(endRun("Validation worker stopped; unfinished command results are uncertain"))); return; }
      if (Date.now() >= deadline && !watch.unbroken()) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (fs.existsSync(statePath)) throw new Error("Validation cancellation has not settled");
    process.stdout.write(JSON.stringify({ ...input.run, status: "cancelled", completedAt: new Date().toISOString() }));
    return;
  }
  if (!fs.existsSync(statePath)) {
    if (input.longCheck && fs.existsSync(path.join(directory, "cancel"))) {
      process.stdout.write(JSON.stringify({ ...input.run, status: "cancelled", completedAt: new Date().toISOString() }));
      return;
    }
    if (input.action !== "start") throw new Error(STATE_MISSING);
    // Built and bounded before the claim, so a request that cannot launch
    // never leaves a claimed run behind.
    const body = Buffer.from(JSON.stringify({
      source: workerSource,
      input: { root, directory, run: input.run, longCheck: input.longCheck === true, targetRef: input.targetRef, label: input.label, install: input.install },
    }));
    if (body.length > ${MAX_LAUNCH_BYTES}) throw new Error("Validation worker request is too large");
    // Exactly one control process can claim the job, even across backend restarts.
    const claim = JSON.stringify({ run: input.run, heartbeat: Date.now() });
    let claimed = false;
    try {
      fs.writeFileSync(statePath, claim, { flag: "wx", mode: 0o600 });
      claimed = true;
    } catch (error) { if (error.code !== "EEXIST") throw error; }
    // Waits for the worker's first snapshot, never for the validation to finish.
    if (claimed) await launchWorker(body, claim);
  }
  process.stdout.write(JSON.stringify(read()));
}
return main().catch(error => {
  // Fixed texts only: the caller tells a lost worker, and a run that is not there
  // any more, from every other failure by them. Those others are asked about again.
  const message = String(error && error.message);
  if (message.startsWith(WORKER_LOST) || [IDENTITY_CHANGED, STATE_MISSING].includes(message)) process.stderr.write(message + ". ");
  process.stderr.write("Validation control failed; check that the workspace and runner are available and retry or cancel the review");
  process.exitCode = 1;
});
`;
