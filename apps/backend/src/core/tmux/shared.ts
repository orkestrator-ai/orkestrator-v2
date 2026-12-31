import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { CommandContext } from "../commands/index.js";
import { ORKESTRATOR_AGENT_MCP_SERVER_NAME, type AgentToolConnection } from "../agent-tools.js";
import type { Environment } from "../models.js";
import type { JsonRecord } from "../storage/index.js";
import { CommandFailedError, runCommand, runCommandBuffer } from "../shell.js";
import { TranscriptTaskTracker } from "../claude-transcript-tasks.js";
import { noProcessServesTmuxSocket, tmuxSocketPathFromMessage } from "./socket-owner.js";
import type { TaskListSnapshot } from "@orkestrator/protocol/task-list";
import {
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
  AGENT_INTERACTION_HOLD_CEILING_MS,
} from "@orkestrator/protocol/agent-interactions";
import {
  parseTmuxAgentObservation,
  parseTmuxSelectionPrompt,
  tmuxSelectionPromptFingerprint,
  type TmuxAgentObservation,
} from "@orkestrator/protocol/tmux-observation";

export type CommandHandler = (
  args: JsonRecord,
  context: CommandContext,
) => Promise<unknown> | unknown;
export type RegisterCommand = (name: string, handler: CommandHandler) => void;

export type ExecOutput = {
  status: number;
  stdout: string;
  stderr: string;
};

export type BackendKind = "local" | "container";

export const CLAUDE_TMUX_EVENT = "claude-tmux:event";
export const POLL_INTERVAL_MS = 250;
/** Hidden tabs still need selection prompts, but pane capture is comparatively expensive. */
export const TMUX_OBSERVATION_INTERVAL_MS = 3_000;
export const TMUX_BUSY_OBSERVATION_INTERVAL_MS = 500;
/**
 * How many poll ticks pass between `tmux has-session` checks. Hooks and
 * transcript appends still arrive every tick; only the liveness probe — which
 * costs its own process spawn and can only ever report a session that has
 * already stopped — runs on this slower cadence.
 */
export const LIVENESS_CHECK_EVERY_TICKS = 8;
/**
 * A tab with nothing happening polls slower, after this many quiet ticks. A hook
 * can still take one idle interval to be seen, which stays inside the 2 s budget
 * for showing an approval; once one arrives the loop is back on the fast cadence.
 */
export const TMUX_IDLE_AFTER_QUIET_TICKS = 8;
export const TMUX_IDLE_POLL_INTERVAL_MS = 1_000;
/** Idle ticks are longer, so liveness keeps its roughly 2 s detection time. */
export const TMUX_IDLE_LIVENESS_CHECK_EVERY_TICKS = 2;
/**
 * A tab binds its transcript only after its first prompt, and each search costs
 * several process spawns plus reading every recent transcript, so an unbound tab
 * searches on this backoff. Any hook activity searches again at once.
 */
export const TMUX_DISCOVERY_MIN_INTERVAL_MS = 2_000;
/**
 * The safety read of an idle tab whose container's hook doorbell works
 * (`hook-signal.ts`). Hooks are read when they ring; this read catches a
 * lost ring and carries liveness and the pane, so it stays under the 3 s pane
 * observation cadence and the 3 s liveness age mail presence accepts.
 */
export const TMUX_SIGNALLED_IDLE_INTERVAL_MS = 2_500;
/**
 * The safety read of a signalled idle tab once the container's tmux server
 * also rings the doorbell when a session closes (`tmuxLifecycleRingArgs`),
 * and the tab is past its first prompt. Hooks and a session's end are then
 * both read when they ring, so this read only catches a lost ring: the same
 * 30 s as the Claude state poll's safety read. Mail presence accepts the
 * loop's last liveness answer in this state (`TmuxSession.recentLiveness`).
 */
export const TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS = 30_000;
export const TMUX_DISCOVERY_MAX_INTERVAL_MS = 10_000;
// The hook process owns the shared five-minute timeout. Renderers receive the
// resulting absolute timestamps and only display them.
if (
  !Number.isSafeInteger(AGENT_INTERACTION_DEFAULT_TIMEOUT_MS) ||
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS <= 0 ||
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS % 1_000 !== 0
) {
  throw new Error("Agent interaction timeout must be a positive whole number of seconds");
}
export const HOOK_TIMEOUT_SECS = Math.trunc(AGENT_INTERACTION_DEFAULT_TIMEOUT_MS / 1_000);
/** How long a paused prompt waits from the moment it was paused. */
export const HOOK_HOLD_CEILING_SECS = Math.trunc(AGENT_INTERACTION_HOLD_CEILING_MS / 1_000);
/**
 * The `timeout` the blocking hooks are installed with. Claude Code kills a
 * command hook after its own timeout (600 s when none is set), which would cut
 * a paused prompt short. Two hold ceilings lets a first pause always run its
 * full day; later pauses end at the hook's limit, published as such.
 */
export const HOOK_COMMAND_TIMEOUT_SECS = 2 * HOOK_HOLD_CEILING_SECS;
/**
 * The script stops waiting this long before Claude Code would kill it, so an
 * expiry is still the deny the script writes rather than a killed hook.
 */
export const HOOK_LIMIT_MARGIN_SECS = 60;
/**
 * Second argument of a blocking hook's command. Claude Code snapshots its hook
 * settings when it starts, so the argument proves the running CLI also took the
 * matching `timeout`: a hook without it (an older install, or a CLI started
 * before the reinstall) cannot be paused.
 */
export const HOOK_HOLD_PROTOCOL = "hold-v1";
export const COMMAND_IDLE_TIMEOUT_MS = 8_000;
export const COMMAND_NO_HOOK_SETTLE_MS = 2_000;
export const COMMAND_AFTER_IDLE_SETTLE_MS = 400;
export const PERMISSION_MODE_SWITCH_TIMEOUT_MS = 1_500;
export const PERMISSION_MODE_POLL_MS = 100;
export const FAST_MODE_SWITCH_TIMEOUT_MS = 2_500;
export const FAST_MODE_POLL_MS = 100;
export const FAST_MODE_TMUX_OPTION = "@orkestrator_fast_mode";
export const BACKUP_SENTINEL_NO_ORIGINAL = "__orkestrator_no_original__";
export const CLAUDE_SETTINGS_LOCAL_GIT_EXCLUDE_PATTERN = ".claude/settings.local.json";
/**
 * Machine-level base for namespaced, per-environment tmux runtime state.
 * Production paths add a data-directory hash before the environment id.
 * Exported so tests can derive the fallback path used by lightweight contexts:
 * stopping a session removes the whole environment directory, so a test that
 * guesses the path wrong cleans up nothing.
 */
export const RUNTIME_ROOT_PREFIX = "/tmp/orkestrator-v2-claude-tmux";

/**
 * Scope runtime state to one backend data directory.
 *
 * Multiple workspaces can run independent backends on the same machine. Their
 * environment registries are intentionally isolated, so a startup sweep must
 * never enumerate another instance's roots and classify them against the wrong
 * registry.
 */
export function claudeTmuxRuntimeRootPrefix(dataDir: string): string {
  const namespace = createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16);
  return path.join(RUNTIME_ROOT_PREFIX, namespace);
}

export function agentMcpConfigJson(connection: AgentToolConnection): string {
  return JSON.stringify({
    mcpServers: {
      [ORKESTRATOR_AGENT_MCP_SERVER_NAME]: {
        type: "http",
        url: connection.url,
        headers: {
          Authorization: `Bearer ${connection.token}`,
        },
      },
    },
  });
}

export function agentToolConnectionTarget(kind: BackendKind): "host" | "container" {
  return kind === "container" ? "container" : "host";
}

export function runtimeRootPrefixForContext(context: CommandContext): string {
  const getDataDir = (context.storage as { getDataDir?: () => string }).getDataDir;
  return typeof getDataDir === "function"
    ? claudeTmuxRuntimeRootPrefix(getDataDir.call(context.storage))
    : RUNTIME_ROOT_PREFIX;
}

/**
 * Recognizes an unavailable tmux server, not proof that its sessions exited.
 *
 * tmux prints `no server running on <socket>` when a socket file is left over
 * from a server that exited, and `error connecting to <socket> (No such file
 * or directory)` when no server has used the socket since `/tmp` was last
 * cleared, as after a reboot. The second also appears when a live server's
 * socket file was deleted. Destructive callers must confirm process absence
 * with `confirmTmuxSessionGone` before discarding attribution. Any other connection error, a timeout or a
 * missing tmux executable says nothing about a detached server and must not
 * match.
 */
export function isTmuxNoServerMessage(value: unknown): boolean {
  const message = String(value);
  return (
    /no server running/i.test(message) ||
    /failed to connect to server/i.test(message) ||
    /error connecting to \S.* \((?:no such file or directory|connection refused)\)/i.test(
      message,
    ) ||
    /no sessions/i.test(message)
  );
}

/**
 * True when tmux found its socket file but nobody listening on it, which is
 * what a server leaves behind when it exits. A live server whose socket file
 * was deleted gives `(No such file or directory)` instead, so this answer
 * needs no process census to show that a session ended.
 */
export function isTmuxServerExitedMessage(value: unknown): boolean {
  return /no server running on \S|error connecting to \S.* \(connection refused\)/i.test(
    String(value),
  );
}

/**
 * True when Docker answered that the container is stopped or gone, and every
 * process in it with it. A paused or restarting container and an unreachable
 * daemon do not match: none of them says that a session ended.
 */
export function isTmuxContainerGoneMessage(value: unknown): boolean {
  return /container \S+ is not running|no such container/i.test(String(value));
}

/**
 * True when a running tmux server confirms that a target session is gone.
 *
 * A server that still has other sessions says `can't find session: <name>`. One
 * with none left, kept up by `exit-empty off` (`tmuxLifecycleRingArgs` sets it
 * in containers), says `no current target` to `has-session` and `kill-session`
 * alike. Only a server that answered prints either, so neither needs a process
 * census.
 */
export function isMissingTmuxSessionError(value: unknown): boolean {
  return /can't find session|no sessions|no current target/i.test(String(value));
}

/**
 * An unreachable socket cannot distinguish reboot from unlinking a live
 * server's socket. Without a saved server identity, any tmux process in the
 * backend's process namespace that might serve the socket makes absence
 * ambiguous. Never signal it: the shared server may host unrelated work. Keep
 * the runtime roots for a retry after the socket is restored or the server
 * exits.
 *
 * `comm` excludes command arguments (which may contain user content). Both
 * macOS and Linux expose tmux servers as `tmux: server` or a tmux executable
 * path. A failed, empty or malformed census is not evidence of absence. On
 * Linux, `noProcessServesTmuxSocket` rules out tmux processes that provably
 * serve a different socket (another worktree's private server, a container's
 * tmux), which otherwise failed every local move while one ran (to-do 7020, retired;
 * docs/architecture/environment-deletion.md).
 */
export async function confirmTmuxSessionGone(
  value: unknown,
  exec: (args: string[]) => Promise<ExecOutput>,
): Promise<boolean> {
  if (isMissingTmuxSessionError(value)) return true;
  if (!isTmuxNoServerMessage(value)) return false;
  const tmuxPids: string[] = [];
  try {
    const result = await exec(["ps", "-A", "-o", "pid=,comm="]);
    if (result.status !== 0 || !result.stdout.trim()) return false;
    for (const line of result.stdout.trim().split("\n")) {
      const match = /^\s*(\d+)\s+(\S.*)$/.exec(line);
      if (!match) return false;
      if (/(?:^|\/)tmux(?:$|[\s:])/.test(match[2]!)) tmuxPids.push(match[1]!);
    }
  } catch {
    return false;
  }
  if (tmuxPids.length === 0) return true;
  const socketPath = tmuxSocketPathFromMessage(value);
  if (!socketPath) return false;
  return noProcessServesTmuxSocket(socketPath, tmuxPids, exec);
}

/**
 * The thinking flags the launcher asks for. The probe below is built from these
 * same constants so the pair it validates can never drift from the pair the
 * launch command passes.
 */
export const THINKING_MODE_ARGS = ["--thinking", "adaptive"] as const;
export const THINKING_DISPLAY_FLAG = "--thinking-display";
export const THINKING_DISPLAY_VALUE = "summarized";
/** Never a valid `--thinking-display` choice, so the CLI has to reject it. */
export const THINKING_DISPLAY_PROBE_VALUE = "__orkestrator_probe__";
/** A capability probe that has not answered by now is not going to. */
export const THINKING_DISPLAY_PROBE_TIMEOUT_MS = 10_000;

export const HOOK_EVENT_KINDS = new Set([
  "PreToolUse",
  "PermissionRequest",
  "Elicitation",
  "ElicitationResult",
  "UserPromptExpansion",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "SubagentStop",
  "Notification",
  "SessionStart",
]);

/**
 * `docker exec` argv for running `args` inside a container. Every container-mode
 * command — including the launch-time capability probes — goes through here, so
 * the argv must survive the wrapper unmodified.
 */
export function containerExecArgs(
  containerId: string,
  args: string[],
  withStdin: boolean,
): string[] {
  const dockerArgs = ["exec", "-u", "node", "-w", "/workspace"];
  if (withStdin) dockerArgs.push("-i");
  dockerArgs.push(containerId, ...args);
  return dockerArgs;
}

export function asString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`Expected ${name} to be a string`);
  return value;
}

export function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Expected ${name} to be a boolean`);
  return value;
}

export function asPositiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Expected ${name} to be a positive number`);
  }
  return Math.floor(value);
}

export function asNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected ${name} to be a non-negative integer`);
  }
  return value;
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function shellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function shellDq(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
}

export function readableIdPrefix(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "id";
}

export function tmuxSessionName(environmentId: string, tabId: string): string {
  const identityHash = createHash("sha256")
    .update(environmentId)
    .update("\0")
    .update(tabId)
    .digest("hex")
    .slice(0, 16);
  return `orkestrator-${readableIdPrefix(environmentId)}-${readableIdPrefix(tabId)}-${identityHash}`;
}

/**
 * The prefix every tmux session belonging to `environmentId` shares.
 *
 * A session name also carries the tab id and an identity hash, and a sweep
 * knows neither, so this prefix is the only handle a teardown has on "the
 * sessions of this environment". It is deliberately derived from
 * `tmuxSessionName` rather than duplicated: a change to the naming scheme must
 * not silently orphan the cleanup.
 */
export function tmuxSessionNamePrefix(environmentId: string): string {
  return `orkestrator-${readableIdPrefix(environmentId)}-`;
}

/** One session name per line, as `tmux list-sessions -F '#{session_name}'` prints them. */
export function parseTmuxSessionNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * The tmux sessions that may be killed on behalf of `environmentId`.
 *
 * `readableIdPrefix` truncates to 16 characters, so a prefix match alone could
 * in principle reach a *different* environment whose id starts the same way.
 * When any surviving environment claims the same prefix, nothing is selected:
 * a leaked tmux session is recovered on the next sweep, whereas killing a live
 * environment's agent session destroys work that cannot be recovered at all.
 */
export function selectReapableTmuxSessions(options: {
  names: readonly string[];
  environmentId: string;
  survivingEnvironmentIds: readonly string[];
}): string[] {
  const prefix = tmuxSessionNamePrefix(options.environmentId);
  const contested = options.survivingEnvironmentIds.some(
    (id) => id !== options.environmentId && tmuxSessionNamePrefix(id) === prefix,
  );
  if (contested) return [];
  return options.names.filter((name) => name.startsWith(prefix));
}

export function isBlockingHook(kind: string): boolean {
  return kind === "PreToolUse" || kind === "PermissionRequest" || kind === "Elicitation";
}

export function parseEventFilename(name: string): { kind: string; id: string } {
  const stem = name.endsWith(".json") ? name.slice(0, -5) : name;
  const dash = stem.indexOf("-");
  if (dash < 0) return { kind: stem, id: "" };
  return { kind: stem.slice(0, dash), id: stem.slice(dash + 1) };
}

export function responseFilename(kind: string, id: string): string {
  if (!HOOK_EVENT_KINDS.has(kind)) throw new Error(`unsupported hook event kind: ${kind}`);
  if (
    id.length === 0 ||
    id.includes("..") ||
    !Array.from(id).every((char) => /[A-Za-z0-9._-]/.test(char))
  ) {
    throw new Error("invalid hook event id");
  }
  return `${kind}-${id}.json`;
}

export function pathDirname(kind: BackendKind, filePath: string): string {
  return kind === "container" ? path.posix.dirname(filePath) : path.dirname(filePath);
}

export function bytesPayload(text: string, full = false): { text: string; full: boolean } {
  return { text, full };
}

export function countNewlines(buffer: Buffer): number {
  let count = 0;
  let index = buffer.indexOf(0x0a);
  while (index >= 0) {
    count += 1;
    index = buffer.indexOf(0x0a, index + 1);
  }
  return count;
}

/**
 * Above `runCommand`'s default because the first container read of a transcript
 * tail starts at offset 0, and a long session's transcript can pass that default.
 */
const TMUX_EXEC_MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

/** Like {@link ExecOutput}, but with stdout still in bytes. */
export type RawExecOutput = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

export async function execWithOutput(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs?: number;
    waitForDescendants?: boolean;
  } = {},
): Promise<ExecOutput> {
  const raw = await execWithRawOutput(command, args, options);
  return { status: raw.status, stdout: raw.stdout.toString(), stderr: raw.stderr };
}

/**
 * The spawn primitive, keeping stdout as bytes.
 *
 * Callers that read a *slice* of a file need the raw bytes: decoding a chunk
 * that starts or ends mid multi-byte character would replace the split
 * character with U+FFFD before the caller ever gets to rejoin the halves.
 */
export async function execWithRawOutput(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    waitForDescendants?: boolean;
  } = {},
): Promise<RawExecOutput> {
  try {
    const { stdout, stderr } = await runCommandBuffer(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin,
      // Arbitrary launchers can leave helpers writing after their leader exits.
      // Bound group waiting by default rather than returning incomplete success.
      timeoutMs: options.timeoutMs ?? 60_000,
      waitForDescendants: options.waitForDescendants ?? true,
      maxOutputBytes: options.maxOutputBytes ?? TMUX_EXEC_MAX_OUTPUT_BYTES,
    });
    return { status: 0, stdout, stderr: stderr.toString() };
  } catch (error) {
    // Only a command that ran has a status. A status over truncated output would
    // let a reader that ignores it, such as the transcript tail, skip bytes.
    if (
      !(error instanceof CommandFailedError) ||
      error.executableMissing ||
      error.outputLimitExceeded
    ) {
      throw error;
    }
    return {
      status: error.timedOut ? -1 : (error.exitCode ?? -1),
      stdout: error.stdoutBytes,
      stderr: error.timedOut ? `${error.stderr}\nCommand timed out`.trim() : error.stderr,
    };
  }
}

/** Everything one poll tick needs from the filesystem, gathered in one round trip. */
export type TmuxPollSnapshot = {
  /** Filenames in the session's pending-hook directory. */
  pending: string[];
  /** Filenames in the session's timed-out-hook directory. */
  timeouts: string[];
  /** Size of the transcript in bytes, or 0 when it has not been discovered yet. */
  transcriptSize: number;
  /**
   * Size of the transcript the session id names, for a tab not yet bound;
   * null when that file does not exist. Absent when it was not asked for.
   */
  candidateSize?: number | null;
  /** `tmux has-session`, when it was asked for. */
  alive?: boolean;
  /** `tmux capture-pane -p -J`, when asked for; null when the capture failed. */
  pane?: string | null;
};

/** What a poll tick asks for beyond the hook directories and transcript size. */
export type PollSnapshotExtras = {
  /** The transcript an unbound tab expects (`<session id>.jsonl`). */
  candidatePath?: string;
  /** The tab's tmux session, for liveness and pane capture. */
  tmux?: { command: string; session: string; liveness: boolean; pane: boolean };
  /**
   * Per-call secret framing the pane, which is the one section container
   * output can fill with arbitrary text. Required with `tmux.pane`.
   */
  nonce?: string;
};

/**
 * Section markers for the combined poll script. Hook files are always named
 * `<EventKind>-<id>.json`, so no listing entry can collide with one of these.
 */
export const POLL_SNAPSHOT_PENDING_MARKER = "__ork_pending__";
export const POLL_SNAPSHOT_TIMEOUT_MARKER = "__ork_timeout__";
export const POLL_SNAPSHOT_SIZE_MARKER = "__ork_size__";
export const POLL_SNAPSHOT_CANDIDATE_MARKER = "__ork_candidate__";
export const POLL_SNAPSHOT_ALIVE_MARKER = "__ork_alive__";

function paneMarkers(nonce: string): { start: string; end: string } {
  if (!/^[A-Za-z0-9]{16,64}$/.test(nonce)) throw new Error("Invalid tmux poll snapshot nonce");
  return { start: `__ork_pane_${nonce}__`, end: `__ork_pane_end_${nonce}__` };
}

/**
 * One shell script that answers a whole poll tick: both hook directories, the
 * transcript size and, when asked, the expected transcript, tmux liveness and
 * the pane.
 *
 * Container mode pays a `docker exec` per backend operation, so the separate
 * calls this replaces (listings, size, `has-session`, `capture-pane`) cost a
 * process spawn each every 250ms per open tab, even with Claude idle.
 */
export function pollSnapshotScript(
  pendingDir: string,
  timeoutDir: string,
  transcriptPath: string | undefined,
  extras: PollSnapshotExtras = {},
): string {
  const size = transcriptPath
    ? `stat -c %s ${shellArg(transcriptPath)} 2>/dev/null || echo 0`
    : "echo 0";
  const parts = [
    `echo ${POLL_SNAPSHOT_PENDING_MARKER}`,
    `ls -1 ${shellArg(pendingDir)} 2>/dev/null || true`,
    `echo ${POLL_SNAPSHOT_TIMEOUT_MARKER}`,
    `ls -1 ${shellArg(timeoutDir)} 2>/dev/null || true`,
    `echo ${POLL_SNAPSHOT_SIZE_MARKER}`,
    size,
  ];
  if (extras.candidatePath) {
    parts.push(
      `echo ${POLL_SNAPSHOT_CANDIDATE_MARKER}`,
      `stat -c %s ${shellArg(extras.candidatePath)} 2>/dev/null || echo missing`,
    );
  }
  const tmux = extras.tmux;
  if (tmux?.liveness) {
    parts.push(
      `echo ${POLL_SNAPSHOT_ALIVE_MARKER}`,
      `if ${shellArg(tmux.command)} has-session -t ${shellArg(tmux.session)} >/dev/null 2>&1; then echo 1; else echo 0; fi`,
    );
  }
  if (tmux?.pane) {
    // Last, because its content is arbitrary: everything up to the final
    // end marker is pane text, and only this call knows the nonce.
    const markers = paneMarkers(extras.nonce ?? "");
    parts.push(
      `echo ${markers.start}`,
      `${shellArg(tmux.command)} capture-pane -t ${shellArg(tmux.session)} -p -J 2>/dev/null`,
      `printf '\\n%s %s\\n' ${markers.end} "$?"`,
    );
  }
  return parts.join("; ");
}

/** Parses {@link pollSnapshotScript} output back into a snapshot. */
export function parsePollSnapshotOutput(stdout: string, nonce?: string): TmuxPollSnapshot {
  let head = stdout;
  let pane: string | null | undefined;
  if (nonce !== undefined) {
    const markers = paneMarkers(nonce);
    const start = stdout.indexOf(`${markers.start}\n`);
    const endMatch = new RegExp(`\\n${markers.end} (\\d+)\\n?$`).exec(stdout);
    if (start < 0 || !endMatch || endMatch.index < start) {
      throw new Error("Incomplete tmux poll snapshot pane");
    }
    head = stdout.slice(0, start);
    pane =
      endMatch[1] === "0" ? stdout.slice(start + markers.start.length + 1, endMatch.index) : null;
  }
  const snapshot: TmuxPollSnapshot = { pending: [], timeouts: [], transcriptSize: 0 };
  let section: "none" | "pending" | "timeouts" | "size" | "candidate" | "alive" = "none";
  let sawPending = false;
  let sawTimeouts = false;
  let sawSize = false;
  let parsedSize = false;
  for (const raw of head.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line === POLL_SNAPSHOT_PENDING_MARKER) {
      sawPending = true;
      section = "pending";
      continue;
    }
    if (line === POLL_SNAPSHOT_TIMEOUT_MARKER) {
      sawTimeouts = true;
      section = "timeouts";
      continue;
    }
    if (line === POLL_SNAPSHOT_SIZE_MARKER) {
      sawSize = true;
      section = "size";
      continue;
    }
    if (line === POLL_SNAPSHOT_CANDIDATE_MARKER) {
      section = "candidate";
      continue;
    }
    if (line === POLL_SNAPSHOT_ALIVE_MARKER) {
      section = "alive";
      continue;
    }
    if (section === "pending") snapshot.pending.push(line);
    else if (section === "timeouts") snapshot.timeouts.push(line);
    else if (section === "size") {
      const size = Number(line);
      if (!Number.isSafeInteger(size) || size < 0 || parsedSize) {
        throw new Error("Malformed tmux poll snapshot transcript size");
      }
      snapshot.transcriptSize = size;
      parsedSize = true;
    } else if (section === "candidate") {
      const size = line === "missing" ? null : Number(line);
      if (
        snapshot.candidateSize !== undefined ||
        (size !== null && (!Number.isSafeInteger(size) || size < 0))
      ) {
        throw new Error("Malformed tmux poll snapshot transcript candidate");
      }
      snapshot.candidateSize = size;
    } else if (section === "alive") {
      if (snapshot.alive !== undefined || (line !== "0" && line !== "1")) {
        throw new Error("Malformed tmux poll snapshot liveness");
      }
      snapshot.alive = line === "1";
    }
  }
  if (!sawPending || !sawTimeouts || !sawSize || !parsedSize) {
    throw new Error("Incomplete tmux poll snapshot");
  }
  if (pane !== undefined) snapshot.pane = pane;
  return snapshot;
}

export function parsePollSnapshotExecOutput(output: ExecOutput, nonce?: string): TmuxPollSnapshot {
  if (output.status !== 0) {
    throw new Error(output.stderr || "tmux poll snapshot command failed");
  }
  return parsePollSnapshotOutput(output.stdout, nonce);
}

/**
 * Reads `filePath` from `offset` to EOF. `tail -c +N` is 1-based, so the first
 * unread byte is `offset + 1`.
 */
export function tailFromOffsetCommand(filePath: string, offset: number): string {
  return `tail -c +${Math.max(0, Math.floor(offset)) + 1} ${shellArg(filePath)} 2>/dev/null || true`;
}

export class AsyncMutex {
  private chain = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prior = this.chain;
    let release: () => void = () => undefined;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** A slice of a transcript and the file's size, read together. */
export type TranscriptWindow = { size: number; start: number; bytes: Buffer };

/** {@link transcriptWindowCommand}'s status when the file does not exist. */
export const TRANSCRIPT_WINDOW_MISSING_STATUS = 3;

/**
 * Prints `<size> <start>` and then up to `maxBytes` ending at `end` (the end of
 * the file when undefined), in one `docker exec`. `wc -c` on a regular file
 * takes the size from `fstat`, and `tail -c +N` seeks, so neither reads what the
 * window leaves out.
 */
export function transcriptWindowCommand(
  filePath: string,
  end: number | undefined,
  maxBytes: number,
): string {
  const quoted = shellArg(filePath);
  const limit = Math.max(1, Math.floor(maxBytes));
  return [
    `[ -f ${quoted} ] || exit ${TRANSCRIPT_WINDOW_MISSING_STATUS}`,
    `size=$(wc -c < ${quoted})`,
    "size=$((size))",
    `end=${end === undefined ? "$size" : Math.max(0, Math.floor(end))}`,
    'if [ "$end" -gt "$size" ]; then echo "$size 0"; exit 0; fi',
    `start=$(( end > ${limit} ? end - ${limit} : 0 ))`,
    'echo "$size $start"',
    `[ "$end" -gt "$start" ] || exit 0`,
    `tail -c +$((start + 1)) ${quoted} | head -c $((end - start))`,
  ].join("\n");
}

/** Parses {@link transcriptWindowCommand} output, keeping the slice as bytes. */
export function parseTranscriptWindowOutput(stdout: Buffer): TranscriptWindow {
  const headerEnd = stdout.indexOf(0x0a);
  const [size, start] = stdout
    .subarray(0, Math.max(0, headerEnd))
    .toString("utf8")
    .split(" ")
    .map(Number);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(start)) {
    throw new Error("unreadable transcript window");
  }
  return { size: size!, start: start!, bytes: stdout.subarray(headerEnd + 1) };
}

/** Separates the line count from the head bytes in {@link transcriptHeadCommand} output. */
export const TRANSCRIPT_HEAD_MARKER = "__ork_head__";

/**
 * Line count plus the first `maxBytes` of a transcript, in one round trip.
 *
 * Session listings only need a title (from the first user message) and a count.
 * Reading whole rollout files to derive metadata is the anti-pattern
 * bridges/codex-bridge/AGENTS.md calls out; these files reach many megabytes
 * and there are up to fifty of them.
 */
export function transcriptHeadCommand(filePath: string, maxBytes: number): string {
  const quoted = shellArg(filePath);
  return `wc -l < ${quoted} 2>/dev/null || echo 0; echo ${TRANSCRIPT_HEAD_MARKER}; head -c ${Math.floor(maxBytes)} ${quoted} 2>/dev/null || true`;
}

/** Parses {@link transcriptHeadCommand} output. */
export function parseTranscriptHeadOutput(stdout: string): { head: string; lineCount: number } {
  const marker = `${TRANSCRIPT_HEAD_MARKER}\n`;
  const index = stdout.indexOf(marker);
  if (index < 0) return { head: "", lineCount: 0 };
  return {
    lineCount: Number.parseInt(stdout.slice(0, index).trim(), 10) || 0,
    head: stdout.slice(index + marker.length),
  };
}

/** How many sessions the resume dialog offers. */
export const MAX_PREVIOUS_SESSIONS = 50;
/** Maximum local `stat` calls used while ranking transcript candidates. */
export const PREVIOUS_SESSION_STAT_CONCURRENCY = 8;

/** Lists every `.jsonl` in `dirPath` newest-first as NUL-terminated `<mtime> <path>` records. */
export function jsonlByMtimeFindCommand(dirPath: string): string {
  return `find ${shellArg(dirPath)}/ -mindepth 1 -maxdepth 1 -type f -name '*.jsonl' -printf '%T@ %p\\0' 2>/dev/null | sort -z -rn`;
}

/**
 * Whether a discovered path is a direct `.jsonl` child of `dirPath`.
 *
 * Container discovery output crosses a shell/process boundary. NUL framing
 * prevents filenames containing newlines from creating additional records,
 * while this independent check ensures even malformed output can never turn
 * into an out-of-directory read.
 */
export function isDirectJsonlChild(dirPath: string, candidatePath: string): boolean {
  if (!candidatePath || candidatePath.includes("\0")) return false;
  const normalizedDir = path.posix.normalize(dirPath);
  const normalizedCandidate = path.posix.normalize(candidatePath);
  return (
    path.posix.isAbsolute(normalizedCandidate) === path.posix.isAbsolute(normalizedDir) &&
    path.posix.dirname(normalizedCandidate) === normalizedDir &&
    normalizedCandidate === candidatePath &&
    path.posix.basename(normalizedCandidate).endsWith(".jsonl")
  );
}

/**
 * Rank local transcript names with bounded filesystem concurrency.
 *
 * All names still need metadata to identify the newest files, but a directory
 * containing thousands of rollouts must not issue thousands of simultaneous
 * `stat` calls. Only the rows the resume dialog can consume are retained.
 */
export async function listLocalJsonlByMtime(
  dirPath: string,
  names: readonly string[],
  fileMtimeUnix: (filePath: string) => Promise<number>,
  limit = MAX_PREVIOUS_SESSIONS,
  concurrency = PREVIOUS_SESSION_STAT_CONCURRENCY,
): Promise<Array<{ path: string; mtime: number }>> {
  const candidates = names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dirPath, name))
    .filter((candidatePath) => isDirectJsonlChild(dirPath, candidatePath));
  const entries: Array<{ path: string; mtime: number }> = [];
  let nextIndex = 0;
  const workerCount = Math.min(candidates.length, Math.max(1, Math.floor(concurrency)));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < candidates.length) {
        const candidatePath = candidates[nextIndex++]!;
        entries.push({
          path: candidatePath,
          mtime: await fileMtimeUnix(candidatePath),
        });
      }
    }),
  );
  return entries.sort((a, b) => b.mtime - a.mtime).slice(0, Math.max(0, Math.floor(limit)));
}

export type SessionHookPaths = {
  sessionDir: string;
  pendingDir: string;
  responseDir: string;
  timeoutDir: string;
  timingDir: string;
  /** Pause and resume requests the hook script's wait loop consumes. */
  holdDir: string;
};

export function parseFreshJsonlFindOutput(
  findOutput: string,
): Array<{ path: string; mtime: number }> {
  if (!findOutput.endsWith("\0")) return [];
  return findOutput
    .split("\0")
    .slice(0, -1)
    .flatMap((record) => {
      const firstSpace = record.indexOf(" ");
      if (firstSpace < 0) return [];
      const mtime = Number.parseFloat(record.slice(0, firstSpace));
      const candidatePath = record.slice(firstSpace + 1);
      if (!Number.isFinite(mtime) || candidatePath.length === 0) return [];
      return [{ path: candidatePath, mtime }];
    });
}

export const INTERACTIVE_KEY_SEQUENCES: ReadonlyArray<readonly [string, string[]]> = [
  ["\x1b[A", ["Up"]],
  ["\x1b[B", ["Down"]],
  ["\x1b[C", ["Right"]],
  ["\x1b[D", ["Left"]],
  ["\x1b[3~", ["Delete"]],
  ["\x1b[H", ["Home"]],
  ["\x1b[1~", ["Home"]],
  ["\x1b[F", ["End"]],
  ["\x1b[4~", ["End"]],
];

export async function sendInteractiveData(
  data: string,
  sendLiteral: (literal: string) => Promise<void>,
  sendKeys: (keys: string[]) => Promise<void>,
): Promise<void> {
  let index = 0;
  let literal = "";

  const flushLiteral = async () => {
    if (!literal) return;
    await sendLiteral(literal);
    literal = "";
  };

  while (index < data.length) {
    const matched = INTERACTIVE_KEY_SEQUENCES.find(([sequence]) =>
      data.startsWith(sequence, index),
    );
    if (matched) {
      await flushLiteral();
      await sendKeys(matched[1]);
      index += matched[0].length;
      continue;
    }

    const char = data[index]!;
    switch (char) {
      case "\r":
        await flushLiteral();
        await sendKeys(["Enter"]);
        break;
      case "\n":
        await flushLiteral();
        await sendKeys(["C-j"]);
        break;
      case "\x7f":
      case "\b":
        await flushLiteral();
        await sendKeys(["BSpace"]);
        break;
      case "\t":
        await flushLiteral();
        await sendKeys(["Tab"]);
        break;
      case "\x03":
        await flushLiteral();
        await sendKeys(["C-c"]);
        break;
      case "\x04":
        await flushLiteral();
        await sendKeys(["C-d"]);
        break;
      case "\x1b":
        await flushLiteral();
        await sendKeys(["Escape"]);
        break;
      default:
        literal += char;
        break;
    }
    index += 1;
  }
  await flushLiteral();
}

export {
  existsSync,
  fs,
  path,
  os,
  createHash,
  randomBytes,
  randomUUID,
  delay,
  ORKESTRATOR_AGENT_MCP_SERVER_NAME,
  runCommand,
  TranscriptTaskTracker,
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
  parseTmuxAgentObservation,
  parseTmuxSelectionPrompt,
  tmuxSelectionPromptFingerprint,
};

export type {
  CommandContext,
  AgentToolConnection,
  Environment,
  JsonRecord,
  TaskListSnapshot,
  TmuxAgentObservation,
};
