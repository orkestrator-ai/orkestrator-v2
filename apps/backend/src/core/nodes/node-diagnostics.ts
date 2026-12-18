import { statfs } from "node:fs/promises";
import { freemem } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { parseContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import {
  NODE_LOG_LIMITS,
  type NodeDiagnostics,
  type NodeDiagnosticsOptions,
} from "@orkestrator/protocol/contract/domains/nodes";
import {
  setupTerminalSessionId,
  type CommandContext,
  type CommandInvocation,
} from "../commands/index.js";
import { APP_VERSION, BUILD_COMMIT } from "../constants.js";
import { SETUP_FAILED_OSC_SEQUENCE } from "../containers/index.js";
import type { Environment } from "../models.js";
import { portableWorker } from "../portable-worker.js";
import { readNodeLog, scrubDiagnostic } from "./node-log.js";
import { portableDiagnostics } from "./portable-diagnostics.js";

// A small regular expression subset. Split .* into ordered fixed-width
// searches so a user expression can never cause exponential backtracking.
function matcher(filter: string, regex: boolean) {
  if (filter.length > NODE_LOG_LIMITS.filter || /[\r\n]/.test(filter))
    throw new Error("Invalid log filter.");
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
        throw new Error("Use literals, anchors, dots, .* and | in a log expression.");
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
    throw new Error("Expected 1–500 lines.");
  const after = since === undefined || since.length > 40 ? NaN : Date.parse(since);
  if (
    since !== undefined &&
    (since.length > 40 ||
      !Number.isFinite(after) ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(since))
  ) {
    throw new Error("Expected since to be an ISO timestamp with a time zone.");
  }
  const matches = matcher(filter, regex);
  return (tail: Awaited<ReturnType<typeof readNodeLog>>) => {
    const logs: string[] = [];
    let bytes = 0;
    let truncated = tail.truncated;
    for (const line of tail.lines) {
      if ((since !== undefined && !(Date.parse(line.slice(0, 24)) >= after)) || !matches(line))
        continue;
      bytes += Buffer.byteLength(line) + 1;
      if (logs.length >= lines || bytes > NODE_LOG_LIMITS.bytes) {
        truncated = true;
        break;
      }
      logs.push(line);
    }
    return { logs: logs.reverse(), truncated };
  };
}

type Scrub = (value: string) => string;
type Failure = NodeDiagnostics["failures"][number];

function setupOutput(context: CommandContext, env: Environment, scrub: Scrub) {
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
  const raw = terminals.readOutput(session.sessionId);
  const end = raw.indexOf(SETUP_FAILED_OSC_SEQUENCE);
  // Never include a shell prompt or commands entered after setup.
  if (
    end < 0 &&
    (terminals.hasProcess(session.sessionId) || terminals.isOutputTruncated(session.sessionId))
  )
    return [];
  const before = end < 0 ? raw : raw.slice(0, end);
  const tail = before.slice(-16384);
  const rows = stripVTControlCharacters(tail).split(/[\r\n]+/);
  if (tail.length !== before.length || terminals.isOutputTruncated(session.sessionId)) rows.shift();
  return rows
    .filter(Boolean)
    .slice(-6)
    .map((row) => scrub(row).slice(0, 320));
}

function recentFailures(
  context: CommandContext,
  envs: Environment[],
  logs: string[],
  scrub: Scrub,
): Failure[] {
  const newest: Array<{ env: Environment; failure: Failure }> = [];
  const add = (
    env: Environment,
    at: string,
    step: string,
    message: string,
    exitCode: number | null = null,
  ) => {
    if (newest.length >= 10 && at <= newest[9]!.failure.at) return;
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
    if (newest.length > 10) newest.pop();
  };
  // A setup failure and a start failure can be different attempts. Keep
  // their evidence separate, even when both belong to the same environment.
  const logged = new Map<string, string>();
  const setups = new Map<string, string>();
  for (const line of logs) {
    const match = /^\S+ \w+ \[(environment|terminal)\] (lifecycle|setup)\.failed /.exec(line);
    if (!match) continue;
    const id = / environmentId=([\w-]+)(?: |$)/.exec(line)?.[1];
    const bucket = match[2] === "setup" ? setups : logged;
    if (id && !bucket.has(id)) bucket.set(id, line);
  }
  function exitCode(line: string | undefined): number | null {
    const value = line && /[ .]exitCode=(-?\d{1,9})\b/.exec(line)?.[1];
    return value ? Number(value) : null;
  }
  for (const env of envs) {
    const fallback = env.lastActivityAt || env.createdAt;
    const setup = env.setupPhase === "failed";
    const setupLine = setups.get(env.id);
    if (setup || setupLine) {
      const current =
        setup && env.setupStartedAt && setupLine && setupLine.slice(0, 24) < env.setupStartedAt
          ? undefined
          : setupLine;
      add(
        env,
        (setup && env.setupCompletedAt) || current?.slice(0, 24) || fallback,
        setup && env.setupApprovalRequired ? "setup approval" : "setup",
        (setup && env.lifecycleError) || "Setup failed",
        exitCode(current),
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
    const line = logged.get(env.id);
    const lifecycleError = !setup && env.lifecycleError;
    if (line || lifecycleError) {
      const step = line && / operation=([\w-]+)/.exec(line)?.[1];
      add(
        env,
        line?.slice(0, 24) || env.lifecycleOperationStartedAt || fallback,
        step || env.lifecycleOperation || "lifecycle",
        lifecycleError || line || "Lifecycle failed",
        exitCode(line),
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
  return newest.map(({ env, failure: f }) => ({
    environmentId: scrub(f.environmentId).slice(0, 128),
    name: scrub(f.name).slice(0, 128),
    step: scrub(f.step).slice(0, 80),
    at: scrub(f.at).slice(0, 40),
    exitCode: f.exitCode,
    message: scrub(f.message).slice(0, 512),
    output:
      f.step === "setup" && env.setupPhase === "failed" ? setupOutput(context, env, scrub) : [],
  }));
}

export async function readNodeDiagnostics(
  options: NodeDiagnosticsOptions,
  context: CommandContext,
  invocation?: CommandInvocation,
): Promise<NodeDiagnostics> {
  const link = invocation?.diagnosticsLink;
  if (!link || !context.nodes?.admitsDiagnostics(link))
    throw new Error("Diagnostics require an attached command node.");
  const select = selectLogs(options);
  const scrub = (text: string) => scrubDiagnostic(link.redactGateway(text));
  const dataDir = context.storage.getDataDir();
  try {
    const [tail, envs, freeDiskBytes, probe] = await Promise.all([
      readNodeLog(dataDir, scrub),
      context.storage.readEnvironmentsSnapshot(),
      statfs(dataDir).then(
        (fs) => fs.bavail * fs.bsize,
        () => null,
      ),
      portableWorker() ? portableDiagnostics() : undefined,
    ]);
    if (!context.nodes.admitsDiagnostics(link)) throw new Error();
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
      capturedAt: new Date().toISOString(),
      version: label(APP_VERSION),
      buildCommit: BUILD_COMMIT && label(BUILD_COMMIT),
      uptimeSeconds: Math.floor(process.uptime()),
      freeDiskBytes,
      freeMemoryBytes: freemem(),
      ...select(tail),
      failures: recentFailures(context, envs, tail.lines, scrub),
      ...(portable ? { portable } : {}),
    };
  } catch {
    throw new Error("The node could not provide diagnostics.");
  }
}
