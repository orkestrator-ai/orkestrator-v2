import { statfs } from "node:fs/promises";
import { freemem } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { parseContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import {
  NODE_LOG_LIMITS,
  type NodeDiagnostics,
  type NodeDiagnosticsOptions,
} from "@orkestrator/protocol/contract/domains/nodes";
import { isHeartbeatLine } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import {
  setupTerminalSessionId,
  type CommandContext,
  type CommandInvocation,
} from "../commands/index.js";
import { APP_VERSION, BUILD_COMMIT } from "../constants.js";
import {
  SETUP_DONE_OSC_SEQUENCE,
  SETUP_FAILED_OSC_SEQUENCE,
  SETUP_INTRO_END_OSC_SEQUENCE,
} from "../containers/index.js";
import { runWithTimeout } from "../abortable-timing.js";
import type { Environment } from "../models.js";
import { portableWorker } from "../portable-worker.js";
import { readNodeLog, redactIdentity, scrubDiagnostic } from "./node-log.js";
import { composeNodeSetup } from "./node-setup-facts.js";
import { portableDiagnostics } from "./portable-diagnostics.js";

/** A read this leaf refused. The code says why, without the leaf's own words. */
class DiagnosticsRefusedError extends Error {
  constructor(
    readonly code: "node-diagnostics-filters" | "node-diagnostics-link",
    message: string,
  ) {
    super(message);
    this.name = "DiagnosticsRefusedError";
  }
}
const badFilter = (message: string) =>
  new DiagnosticsRefusedError("node-diagnostics-filters", message);

// A small regular expression subset. Split .* into ordered fixed-width
// searches so a user expression can never cause exponential backtracking.
function matcher(filter: string, regex: boolean) {
  if (filter.length > NODE_LOG_LIMITS.filter || /[\r\n]/.test(filter))
    throw badFilter("Invalid log filter.");
  if (!regex) {
    const needle = filter.toLowerCase();
    return (line: string) => line.toLowerCase().includes(needle);
  }
  const alternatives = filter.split("|").map((term) => {
    const parts = term.split(".*");
    return parts.map((part, i) => {
      if (
        !/^(?:\^)?(?:[\w .:/=_@-]|\\[.[\]()+?^$-])*(?:\$)?$/.test(part) ||
        (i > 0 && part.startsWith("^")) ||
        (i < parts.length - 1 && part.endsWith("$"))
      ) {
        throw badFilter("Use literals, anchors, dots, .* and | in a log expression.");
      }
      return new RegExp(part, "i");
    });
  });
  return (line: string) =>
    alternatives.some((parts) => {
      let offset = 0;
      return parts.every((part) => {
        const match = part.exec(line.slice(offset));
        if (!match) return false;
        offset += match.index + match[0].length;
        return true;
      });
    });
}

function selectLogs(options: NodeDiagnosticsOptions) {
  const { lines = NODE_LOG_LIMITS.defaultLines, filter = "", since, regex = false } = options;
  if (!Number.isInteger(lines) || lines < 1 || lines > NODE_LOG_LIMITS.lines)
    throw badFilter("Expected 1–500 lines.");
  const after = since === undefined || since.length > 40 ? NaN : Date.parse(since);
  if (
    since !== undefined &&
    (since.length > 40 ||
      !Number.isFinite(after) ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(since))
  ) {
    throw badFilter("Expected since to be an ISO timestamp with a time zone.");
  }
  const matches = matcher(filter, regex);
  const inRange = (at: string) => since === undefined || Date.parse(at) >= after;
  // `heartbeats`: the times of the heartbeat lines the scan passed over.
  return (tail: Awaited<ReturnType<typeof readNodeLog>>, heartbeats?: string[]) => {
    const logs: string[] = [];
    let bytes = 0;
    let truncated = tail.truncated;
    // Once the answer is full, only heartbeats newer than its first line were
    // left out of it. Their text is never matched: it is not scrubbed.
    let oldest = "";
    for (const line of tail.lines) {
      if (!inRange(line.slice(0, 24)) || !matches(line)) continue;
      bytes += Buffer.byteLength(line) + 1;
      if (logs.length >= lines || bytes > NODE_LOG_LIMITS.bytes) {
        truncated = true;
        oldest = logs.at(-1)?.slice(0, 24) ?? "";
        break;
      }
      logs.push(line);
    }
    return {
      logs: logs.reverse(),
      truncated,
      ...(heartbeats
        ? { heartbeatsOmitted: heartbeats.filter((at) => at >= oldest && inRange(at)).length }
        : {}),
    };
  };
}

type Scrub = (value: string) => string;
/** `formatSetupTerminalIntro`'s header for the quoted command list. */
const SETUP_INTRO_COMMAND_HEADER = "[orkestrator] Command:";
/** `formatSetupPreparationIntro`'s first line; it quotes no command. */
const SETUP_PREPARATION_HEADER = "[orkestrator] Preparing workspace";
type Failure = NodeDiagnostics["failures"][number];

const SETUP_TAIL_CHARS = 16384;

/**
 * The output of the latest failed setup attempt, without its intro and without
 * anything after the attempt ended.
 *
 * The intro quotes every setup command, which can carry a credential, so
 * output is read only after the backend's intro-end marker. A buffer that
 * shows an intro without that marker (an older backend, or a buffer cut
 * through the intro) has no safe boundary and gives nothing. Output stops at
 * the attempt's first completion marker, done or failed: either is followed by
 * the interactive shell. Without a marker it is used only once the process has
 * exited, because a running or replaced process may already be in that shell.
 * The tail is scrubbed whole before it is split, so a label and its value on
 * different lines are caught, and when the tail was cut its leading rows up to
 * the first non-blank one are dropped, since their label may lie before the cut.
 */
export function setupOutput(raw: string, exited: boolean, truncated: boolean, scrub: Scrub) {
  const intro = raw.lastIndexOf(SETUP_INTRO_END_OSC_SEQUENCE);
  if (intro < 0 && (truncated || raw.includes(SETUP_INTRO_COMMAND_HEADER))) return [];
  // A later attempt that failed while preparing has no intro of its own; its
  // output starts at its preparation header, after the previous attempt.
  const preparing = raw.lastIndexOf(SETUP_PREPARATION_HEADER);
  const start =
    preparing > intro ? preparing : intro < 0 ? 0 : intro + SETUP_INTRO_END_OSC_SEQUENCE.length;
  const ends = [SETUP_FAILED_OSC_SEQUENCE, SETUP_DONE_OSC_SEQUENCE]
    .map((marker) => raw.indexOf(marker, start))
    .filter((index) => index >= 0);
  const end = ends.length ? Math.min(...ends) : -1;
  if (end < 0 && !exited) return [];
  const before = raw.slice(start, end < 0 ? undefined : end);
  const cut = before.length > SETUP_TAIL_CHARS;
  const tail = before.slice(-SETUP_TAIL_CHARS);
  const rows = scrub(stripVTControlCharacters(tail)).split(/\r\n|\r|\n/);
  if (cut) {
    rows.shift();
    while (rows.length && !rows[0]!.trim()) rows.shift();
    rows.shift();
  }
  return rows
    .filter((row) => row.trim())
    .slice(-6)
    .map((row) => row.slice(0, 320));
}

function failedSetupOutput(context: CommandContext, env: Environment, scrub: Scrub) {
  const session = context.runtime.environments.setupSession(env.id);
  if (
    !session ||
    session.running ||
    session.success !== false ||
    session.sessionId !== setupTerminalSessionId(env.id) ||
    (env.setupStartedAt && session.startedAt < env.setupStartedAt)
  )
    return [];
  const terminals = context.runtime.terminals;
  return setupOutput(
    terminals.readOutput(session.sessionId),
    !terminals.hasProcess(session.sessionId),
    terminals.isOutputTruncated(session.sessionId),
    scrub,
  );
}

interface LogEvent {
  at: string;
  tag: string;
  event: string;
  fields: Map<string, string>;
}

const LOG_HEADER = /^(\S+) \w+ \[([\w-]+)\] ([\w.-]+)/;

/**
 * One rendered node log line: `<ts> <level> [<tag>] <event> name=value …`.
 * A value with a space is a JSON string (`operation="background start"`).
 * Parsing stops at the first field that does not decode, such as one a
 * scrubbed credential cut short.
 */
export function parseLogEvent(line: string): LogEvent | undefined {
  const header = LOG_HEADER.exec(line);
  if (!header) return;
  const fields = new Map<string, string>();
  const field = /\s+([A-Za-z_][\w.]*)=("(?:[^"\\]|\\.)*"|[^\s"]*)(?=\s|$)/y;
  field.lastIndex = header[0].length;
  for (let match = field.exec(line); match; match = field.exec(line)) {
    let value = match[2]!;
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        break;
      }
    }
    if (!fields.has(match[1]!)) fields.set(match[1]!, value);
  }
  return { at: header[1]!.slice(0, 24), tag: header[2]!, event: header[3]!, fields };
}

function exitCodeOf(event: LogEvent): number | null {
  for (const [name, value] of event.fields) {
    if ((name === "exitCode" || name.endsWith(".exitCode")) && /^-?\d{1,9}$/.test(value))
      return Number(value);
  }
  return null;
}

/** How long a background notice may follow the failure it reports. */
const BACKGROUND_NOTICE_MS = 10 * 60_000;

/**
 * Newest first. A background start logs its own notice after the start it
 * wraps has already logged the cause; the original carries the step and,
 * often, the only exit code.
 */
function originalLifecycleEvent(events: LogEvent[]): LogEvent {
  const newest = events[0]!;
  const operation = newest.fields.get("operation") ?? "";
  if (!operation.startsWith("background ")) return newest;
  const wrapped = operation.slice("background ".length);
  const after = Date.parse(newest.at);
  return (
    events.find(
      (event) =>
        event !== newest &&
        event.fields.get("operation") === wrapped &&
        event.at <= newest.at &&
        after - Date.parse(event.at) <= BACKGROUND_NOTICE_MS,
    ) ?? newest
  );
}

const SETUP_ATTEMPT_EVENTS = new Set([
  "setup.preparing",
  "setup.session-creating",
  "setup.pty-exited",
  "setup.completed",
  "setup.failed",
]);

/**
 * A setup terminal that exits before reporting completion rejects with a
 * plain error, so its code is only on the terminal's exit event. Accept that
 * exit only between the failure and the start of the same attempt, on the same
 * session, and never one that followed a completed setup.
 */
function setupExitCode(failure: LogEvent, terminal: LogEvent[]): number | null {
  const own = exitCodeOf(failure);
  if (own !== null) return own;
  const session = failure.fields.get("sessionId");
  const from = terminal.indexOf(failure);
  if (!session || from < 0) return null;
  let exit: LogEvent | undefined;
  for (const event of terminal.slice(from + 1)) {
    if (event.fields.get("sessionId") !== session) continue;
    if (event.event === "setup.pty-exited") {
      exit ??= event;
      continue;
    }
    if (event.event === "setup.completed" || event.event === "setup.failed") return null;
    // The attempt's start: an exit seen since then is this attempt's.
    return exit ? exitCodeOf(exit) : null;
  }
  // The attempt's start is no longer in the scanned tail.
  return null;
}

function recentFailures(
  context: CommandContext,
  envs: Environment[],
  logs: string[],
  scrub: Scrub,
): Pick<NodeDiagnostics, "failures" | "failuresTruncated"> {
  let dropped = false;
  const newest: Array<{ env: Environment; failure: Failure }> = [];
  const add = (
    env: Environment,
    at: string,
    step: string,
    message: string,
    exitCode: number | null = null,
  ) => {
    if (newest.length >= 10 && at <= newest[9]!.failure.at) {
      dropped = true;
      return;
    }
    const failure = {
      at,
      environmentId: env.id,
      name: env.name,
      step,
      message,
      exitCode,
      output: [],
    };
    newest.push({ env, failure });
    newest.sort((a, b) => b.failure.at.localeCompare(a.failure.at));
    if (newest.length > 10) {
      newest.pop();
      dropped = true;
    }
  };
  // A setup failure and a start failure can be different attempts. Keep
  // their evidence separate, even when both belong to the same environment.
  const lifecycle = new Map<string, LogEvent[]>();
  const setups = new Map<string, LogEvent>();
  // Setup terminal events, newest first, to find the exit of a failed attempt.
  const terminal: LogEvent[] = [];
  for (const line of logs) {
    const event = parseLogEvent(line);
    if (!event || (event.tag !== "environment" && event.tag !== "terminal")) continue;
    const id = event.fields.get("environmentId");
    if (event.event === "lifecycle.failed" && id) {
      const list = lifecycle.get(id) ?? [];
      list.push(event);
      lifecycle.set(id, list);
    } else if (event.event === "setup.failed" && id && !setups.has(id)) {
      setups.set(id, event);
    }
    if (SETUP_ATTEMPT_EVENTS.has(event.event) && event.fields.get("sessionId"))
      terminal.push(event);
  }
  for (const env of envs) {
    const fallback = env.lastActivityAt || env.createdAt;
    const setup = env.setupPhase === "failed";
    const setupEvent = setups.get(env.id);
    if (setup || setupEvent) {
      const current =
        setup && env.setupStartedAt && setupEvent && setupEvent.at < env.setupStartedAt
          ? undefined
          : setupEvent;
      add(
        env,
        (setup && env.setupCompletedAt) || current?.at || fallback,
        setup && env.setupApprovalRequired ? "setup approval" : "setup",
        (setup && env.lifecycleError) || "Setup failed",
        current ? setupExitCode(current, terminal) : null,
      );
    }
    if (env.deletionError) {
      add(
        env,
        env.deletionRequestedAt || fallback,
        env.deletionStep ?? "delete",
        env.deletionError,
      );
    }
    const events = lifecycle.get(env.id);
    const event = events && originalLifecycleEvent(events);
    const stored = !setup && env.lifecycleError;
    const summary = event?.fields.get("summary");
    // The stored error describes the logged failure only when the log says so.
    // Otherwise each keeps its own time, step and code.
    const same = Boolean(event && stored && summary === stored);
    if (event) {
      add(
        env,
        event.at,
        event.fields.get("operation") || "lifecycle",
        (same && stored) || summary || "Lifecycle failed",
        exitCodeOf(event) ?? (events![0] !== event ? exitCodeOf(events![0]!) : null),
      );
    }
    if (stored && !same) {
      add(
        env,
        env.lifecycleOperationStartedAt || fallback,
        env.lifecycleOperation || "lifecycle",
        stored,
      );
    }
    if (!env.containerLifecycle) continue;
    const parsed = parseContainerLifecycle(env.containerLifecycle);
    if (!parsed.supported) continue;
    const { operation, outcomes, boot } = parsed.record;
    if (operation?.status === "needs-attention" || operation?.status === "failed") {
      add(env, operation.updatedAt, operation.phase, operation.failureCode ?? operation.status);
    }
    if (boot?.phase === "failed")
      add(env, boot.observedAt, "boot", boot.failureCode ?? "Boot failed");
    for (const outcome of outcomes) {
      if (outcome.status === "failed" || outcome.status === "needs-attention") {
        add(env, outcome.completedAt, outcome.kind, outcome.failureCode ?? outcome.status);
      }
    }
  }
  const failures = newest.map(({ env, failure: f }) => ({
    environmentId: scrub(f.environmentId).slice(0, 128),
    name: scrub(f.name).slice(0, 128),
    step: scrub(f.step).slice(0, 80),
    at: scrub(f.at).slice(0, 40),
    exitCode: f.exitCode,
    message: scrub(f.message).slice(0, 512),
    output:
      f.step === "setup" && env.setupPhase === "failed"
        ? failedSetupOutput(context, env, scrub)
        : [],
  }));
  return { failures, ...(dropped ? { failuresTruncated: true } : {}) };
}

/** The log scan and the probes next to it; longer than any of them should take. */
const DETAILS_TIMEOUT_MS = 12_000;

const unreadable = () => new Error("The node could not provide diagnostics.");

/** The parts that always need the link proof: the log, the failures, the disk and Docker. */
async function readDetails(
  options: NodeDiagnosticsOptions,
  context: CommandContext,
  select: ReturnType<typeof selectLogs>,
  redactGateway: Scrub,
) {
  const scrub = (text: string) => scrubDiagnostic(redactGateway(text));
  const dataDir = context.storage.getDataDir();
  const heartbeats: string[] | undefined = options.omitHeartbeats ? [] : undefined;
  const omit =
    heartbeats &&
    ((line: string) => {
      if (!isHeartbeatLine(line)) return false;
      heartbeats.push(line.slice(0, 24));
      return true;
    });
  const [tail, envs, freeDiskBytes, probe] = await Promise.all([
    readNodeLog(dataDir, scrub, omit),
    context.storage.readEnvironmentsSnapshot(),
    statfs(dataDir).then(
      (fs) => fs.bavail * fs.bsize,
      () => null,
    ),
    portableWorker() ? portableDiagnostics() : undefined,
  ]);
  const label = (s: string) => scrub(s).slice(0, 128);
  const portable = probe && {
    docker: probe.docker && {
      ...probe.docker,
      version: label(probe.docker.version),
      driver: label(probe.docker.driver),
    },
    containers:
      probe.containers?.map((c) => ({
        id: label(c.id),
        name: label(c.name),
        state: label(c.state),
      })) ?? null,
    tailscale: {
      name: probe.tailscale.name && label(probe.tailscale.name),
      state: probe.tailscale.state && label(probe.tailscale.state),
      serve: probe.tailscale.serve,
    },
  };
  return {
    freeDiskBytes,
    ...select(tail, heartbeats),
    ...recentFailures(context, envs, tail.lines, scrub),
    ...(portable ? { portable } : {}),
  };
}

/**
 * This machine's diagnostics. Logs, failures, the busiest processes and the
 * other details are for an attached command node that proves its link, or for
 * this machine's own coordinator. How Orkestrator is set up and what the
 * machine can run are not: so with `setup` or `machine` a caller without the
 * proof still gets those parts, and the answer names what it withholds.
 */
export async function readNodeDiagnostics(
  options: NodeDiagnosticsOptions,
  context: CommandContext,
  invocation?: CommandInvocation,
  detailsTimeoutMs = DETAILS_TIMEOUT_MS,
): Promise<NodeDiagnostics> {
  const { diagnosticsLink: link, ownDiagnostics: own } = invocation ?? {};
  const admits = () => Boolean(own || (link && context.nodes?.admitsDiagnostics(link)));
  const redactGateway = admits() ? (own ?? link)?.redactGateway : undefined;
  const condition = options.machine ? context.machineCondition : undefined;
  if (!redactGateway && !options.setup && !condition)
    throw new DiagnosticsRefusedError(
      "node-diagnostics-link",
      "Diagnostics require an attached command node.",
    );
  const select = selectLogs(options);
  const only = Boolean(condition && options.machineOnly);
  const timeLimit = { timeoutMs: detailsTimeoutMs };
  const [collected, listed, setup, machine] = await Promise.all([
    redactGateway && !only
      ? runWithTimeout(() => readDetails(options, context, select, redactGateway), timeLimit).catch(
          () => undefined,
        )
      : undefined,
    redactGateway && condition && !only
      ? runWithTimeout(() => condition.processes(), timeLimit).catch(() => null)
      : undefined,
    options.setup ? (context.readSetup?.() ?? composeNodeSetup({ signIns: {} })) : undefined,
    condition &&
      runWithTimeout(() => condition.read(options.lookFor), timeLimit).catch(() => undefined),
  ]);
  // The link may have been dropped or replaced during either read, so this is
  // asked last, with nothing awaited between it and the answer.
  const admitted = admits();
  const read = admitted ? collected : undefined;
  if (!read && !setup && !machine) throw unreadable();
  const label = (text: string) =>
    redactIdentity(scrubDiagnostic(redactGateway ? redactGateway(text) : text)).slice(0, 128);
  const processes =
    admitted && listed !== undefined
      ? (listed?.map((entry) => ({
          ...entry,
          name: label(entry.name),
          belongsTo: entry.belongsTo.map((owner) => ({
            ...owner,
            id: owner.id && label(owner.id),
            name: owner.name && label(owner.name),
          })),
        })) ?? null)
      : undefined;
  const dataDisk = machine?.disks.find(({ holds }) => holds.includes("data"));
  return {
    capturedAt: new Date().toISOString(),
    version: scrubDiagnostic(APP_VERSION).slice(0, 128),
    buildCommit: BUILD_COMMIT && scrubDiagnostic(BUILD_COMMIT).slice(0, 128),
    uptimeSeconds: Math.floor(process.uptime()),
    freeMemoryBytes: freemem(),
    ...(read ?? {
      freeDiskBytes: dataDisk?.freeBytes ?? null,
      logs: [],
      truncated: false,
      failures: [],
      withheld: {
        reason: only ? "not-asked" : admitted ? "unreadable" : "link",
        parts: [
          "logs",
          "failures",
          ...(dataDisk ? [] : ["free disk"]),
          // With the proof their own null says that they could not be read.
          ...(condition && processes === undefined ? ["busiest processes"] : []),
          ...(portableWorker() ? ["worker status"] : []),
        ],
      },
    }),
    ...(setup ? { setup } : {}),
    ...(machine ? { machine } : {}),
    ...(processes === undefined ? {} : { processes }),
  };
}
