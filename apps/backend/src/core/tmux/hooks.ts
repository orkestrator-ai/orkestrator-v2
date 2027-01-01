import * as shared from "./shared.js";
import {
  AGENT_INTERACTION_HOLD_CEILING_MS,
  type AgentInteractionHold,
} from "@orkestrator/protocol/agent-interactions";
import { isPeerMailCarrierContent } from "@orkestrator/protocol/agent-mail";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";
import { stripSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { stripTranscriptAnnotations } from "@orkestrator/protocol/transcript-annotations";
import {
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
  BACKUP_SENTINEL_NO_ORIGINAL,
  CLAUDE_SETTINGS_LOCAL_GIT_EXCLUDE_PATTERN,
  HOOK_COMMAND_TIMEOUT_SECS,
  HOOK_HOLD_CEILING_SECS,
  HOOK_HOLD_PROTOCOL,
  HOOK_LIMIT_MARGIN_SECS,
  HOOK_TIMEOUT_SECS,
  MAX_PREVIOUS_SESSIONS,
  THINKING_DISPLAY_FLAG,
  THINKING_DISPLAY_PROBE_TIMEOUT_MS,
  THINKING_DISPLAY_PROBE_VALUE,
  THINKING_MODE_ARGS,
  TranscriptTaskTracker,
  isBlockingHook,
  isDirectJsonlChild,
  os,
  parseEventFilename,
  parseFreshJsonlFindOutput,
  path,
  responseFilename,
  shellArg,
  shellDq,
} from "./shared.js";
import { TmuxBackend } from "./backend.js";
import {
  NO_NOTES_GIVEN,
  PROJECT_NOTES_HOOK_FILES,
  PROJECT_NOTES_HOOK_PARTS,
} from "./project-notes.js";
import {
  ENTER_PLAN_MODE_HOOK_KIND,
  ENTER_PLAN_MODE_REFUSAL,
  PLAN_MODE_GUARD_FILES,
} from "./plan-mode.js";
import { claudeProjectSlug } from "../claude-project-slug.js";
import { crossesMount } from "../path-safety.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

const log = createLogger("tmux");

/** The hook script's own event: one part of the project notes after a compaction. */
export const PROJECT_NOTES_HOOK_KIND = "ProjectNotes";
/** And the one before it, that fixes which text the parts come from. */
export const PROJECT_NOTES_PIN_HOOK_KIND = "ProjectNotesPin";
type CommandContext = shared.CommandContext;
type AgentToolConnection = shared.AgentToolConnection;
type Environment = shared.Environment;
type JsonRecord = shared.JsonRecord;
type TaskListSnapshot = shared.TaskListSnapshot;
type TmuxAgentObservation = shared.TmuxAgentObservation;
type CommandHandler = shared.CommandHandler;
type RegisterCommand = shared.RegisterCommand;
type ExecOutput = shared.ExecOutput;
type BackendKind = shared.BackendKind;
type RawExecOutput = shared.RawExecOutput;
type TmuxPollSnapshot = shared.TmuxPollSnapshot;
type SessionHookPaths = shared.SessionHookPaths;
export type HooksTmuxLayerTypes = [
  CommandContext,
  AgentToolConnection,
  Environment,
  JsonRecord,
  TaskListSnapshot,
  TmuxAgentObservation,
  TranscriptTaskTracker,
  CommandHandler,
  RegisterCommand,
  ExecOutput,
  BackendKind,
  RawExecOutput,
  TmuxPollSnapshot,
  SessionHookPaths,
  TmuxBackend,
];
export type WorkspaceHookPaths = {
  root: string;
  sessionsDir: string;
  script: string;
  claudeSettings: string;
  claudeSettingsBackup: string;
};

/**
 * Whether a tmux prompt's countdown can be paused. The hook script owns the
 * deadline, so this is derived from the timing it writes. `hook-outdated` is a
 * prompt raised by a script, or a Claude Code process, that predates pausing.
 */
export type TmuxHookHold = AgentInteractionHold | { available: false; reason: "hook-outdated" };

export type PendingHookEvent = {
  id: string;
  kind: string;
  payload: unknown;
  requestedAt?: number;
  expiresAt?: number;
  hold?: TmuxHookHold;
};

/** What a pausable hook's timing sidecar adds to the two timestamps. */
export type BlockingHookPause = {
  /** When the current countdown window started: the request, or the last resume. */
  startedAt: number;
  /** When the script stops waiting whatever happens: Claude Code's hook timeout. */
  limitAt: number;
  /** Present while paused. */
  heldAt?: number;
};

export type BlockingHookTiming = {
  requestedAt: number;
  expiresAt: number;
  /** Absent for a hook that cannot be paused. */
  pause?: BlockingHookPause;
};

/**
 * Upper bound on one hook payload file. Generous enough that a real tool-use
 * payload parses as JSON, small enough that a pathological or hostile hook file
 * cannot be held in memory and fanned out to every SSE subscriber.
 */
export const TMUX_HOOK_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024;
/** The timing sidecar is a handful of integers. */
export const TMUX_HOOK_TIMING_MAX_BYTES = 4 * 1024;

export function blockingHookTiming(id: string): BlockingHookTiming | null {
  const timestamp = id.split("-", 1)[0] ?? "";
  if (!/^\d+$/.test(timestamp)) return null;
  const seconds = Number.parseInt(timestamp, 10);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const requestedAt = seconds * 1_000;
  const expiresAt = requestedAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(requestedAt) || !Number.isSafeInteger(expiresAt)) return null;
  return {
    requestedAt,
    expiresAt,
  };
}

function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Parse the timing sidecar the hook script writes.
 *
 * The original shape is `{requestedAt, expiresAt}` with exactly the default
 * window between them; it cannot be paused. A pausable script writes
 * `version: 2` with the window's start and the hook's limit, plus `heldAt`
 * while paused, and its deadline moves: a pause sets it to the hold ceiling
 * (or the limit, if sooner) and a resume to a fresh window. Anything that does
 * not add up is ignored, and the prompt keeps the id-derived fallback.
 */
export function parseBlockingHookTiming(content: string | undefined): BlockingHookTiming | null {
  if (content === undefined) return null;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null) return null;
    const { requestedAt, expiresAt } = parsed;
    if (!isEpochMs(requestedAt) || !isEpochMs(expiresAt)) return null;
    if (parsed.version === undefined) {
      if (expiresAt - requestedAt !== AGENT_INTERACTION_DEFAULT_TIMEOUT_MS) return null;
      return { requestedAt, expiresAt };
    }
    if (parsed.version !== 2) return null;
    const { startedAt, limitAt, heldAt } = parsed;
    if (!isEpochMs(startedAt) || !isEpochMs(limitAt)) return null;
    if (startedAt < requestedAt || limitAt <= requestedAt || expiresAt > limitAt) return null;
    if (heldAt === undefined) {
      if (expiresAt !== Math.min(startedAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS, limitAt)) {
        return null;
      }
      return { requestedAt, expiresAt, pause: { startedAt, limitAt } };
    }
    if (!isEpochMs(heldAt) || heldAt < startedAt || heldAt >= expiresAt) return null;
    if (expiresAt !== Math.min(heldAt + AGENT_INTERACTION_HOLD_CEILING_MS, limitAt)) return null;
    return { requestedAt, expiresAt, pause: { startedAt, limitAt, heldAt } };
  } catch {
    return null;
  }
}

/**
 * The hold a prompt publishes, mirroring `InteractionDeadline.hold()`: the
 * hook's own limit is the provider limit, and an MCP server behind an
 * elicitation may stop waiting on its own.
 */
export function blockingHookHold(
  kind: string,
  timing: BlockingHookTiming,
  now: number = Date.now(),
): TmuxHookHold {
  const pause = timing.pause;
  if (!pause) return { available: false, reason: "hook-outdated" };
  const reasonAt = (at: number): AgentInteractionHold["reason"] =>
    pause.limitAt < at + AGENT_INTERACTION_HOLD_CEILING_MS
      ? "provider-limit"
      : kind === "Elicitation"
        ? "upstream-may-expire"
        : undefined;
  if (pause.heldAt !== undefined) {
    const reason = reasonAt(pause.heldAt);
    return { available: true, heldAt: pause.heldAt, ...(reason ? { reason } : {}) };
  }
  if (pause.limitAt <= timing.expiresAt) return { available: false, reason: "no-extension" };
  const reason = reasonAt(now);
  return { available: true, ...(reason ? { reason } : {}) };
}

function blockingTimingFields(
  kind: string,
  timing: BlockingHookTiming | null,
): Pick<PendingHookEvent, "requestedAt" | "expiresAt" | "hold"> {
  if (!timing) return {};
  return {
    requestedAt: timing.requestedAt,
    expiresAt: timing.expiresAt,
    hold: blockingHookHold(kind, timing),
  };
}

export async function readBlockingHookTiming(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  filename: string,
  id: string,
): Promise<BlockingHookTiming | null> {
  const authoritative = parseBlockingHookTiming(
    (await backend.readBoundedFile(`${paths.timingDir}/${filename}`, TMUX_HOOK_TIMING_MAX_BYTES))
      ?.content,
  );
  // Hooks installed by an older backend do not have a timing sidecar. Keep
  // their pending prompts displayable until the workspace hook is reinstalled.
  return authoritative ?? blockingHookTiming(id);
}

export function workspaceHookPaths(runtimeRoot: string, workspace: string): WorkspaceHookPaths {
  return {
    root: runtimeRoot,
    sessionsDir: `${runtimeRoot}/sessions`,
    script: `${runtimeRoot}/hook.sh`,
    claudeSettings: `${workspace}/.claude/settings.local.json`,
    claudeSettingsBackup: `${runtimeRoot}/settings.local.json.orkestrator-v2-backup`,
  };
}

export function sessionHookPaths(
  workspace: WorkspaceHookPaths,
  sessionId: string,
): SessionHookPaths {
  const sessionDir = `${workspace.sessionsDir}/${sessionId}`;
  return {
    sessionDir,
    pendingDir: `${sessionDir}/pending`,
    responseDir: `${sessionDir}/response`,
    timeoutDir: `${sessionDir}/timeout`,
    timingDir: `${sessionDir}/timing`,
    holdDir: `${sessionDir}/hold`,
  };
}

/** The image's doorbell script; `hook` rings the tmux hook credential only. */
export const TMUX_HOOK_DOORBELL_COMMAND = "/usr/local/bin/orkestrator-state-signal";

/**
 * The array slot of `session-closed` this backend owns on a container's tmux
 * server. Setting the same slot again replaces it, so arming is idempotent
 * and never disturbs a hook anyone else put in another slot.
 */
export const TMUX_LIFECYCLE_HOOK_INDEX = 4711;

/**
 * One tmux invocation that makes a container's tmux server ring the hook
 * doorbell whenever one of its sessions closes, however it closed (the pane
 * exited, `kill-session`, a detached `exit`), so a tab's poll loop reads its
 * liveness when it changes instead of every 2.5 s (efficiency plan 3003, L-2).
 *
 * - The hook is global: tmux runs a session's own `session-closed` hook only
 *   while another session keeps the server alive, while a global one also
 *   fires for the last session (tmux 3.3 and 3.8, checked 2026-12-06).
 * - `exit-empty off` keeps the server up when its last session closes, which
 *   is what lets that last `run-shell` start. An empty server costs nothing.
 * - The ring carries nothing and never fails: without the doorbell config,
 *   or on an image without the script, it is a no-op, and the loop's safety
 *   read still finds the session gone.
 *
 * Containers only: on the host a tab shares the user's own tmux server,
 * whose options and global hooks are not this backend's to change. A tmux
 * older than 3.0 has no hook arrays and refuses this; the tab then keeps the
 * 2.5 s read.
 */
export function tmuxLifecycleRingArgs(tmuxCommand: string): string[] {
  const ring = `if [ -x ${TMUX_HOOK_DOORBELL_COMMAND} ]; then ${TMUX_HOOK_DOORBELL_COMMAND} hook </dev/null >/dev/null 2>&1; fi; true`;
  return [
    tmuxCommand,
    "set-option",
    "-s",
    "exit-empty",
    "off",
    ";",
    "set-hook",
    "-g",
    `session-closed[${TMUX_LIFECYCLE_HOOK_INDEX}]`,
    `run-shell -b '${ring}'`,
  ];
}

/**
 * `doorbell` (container hooks) rings the backend after each hook file is
 * written (`hook-signal.ts`). An image without the `hook` mode, or a
 * container with no doorbell config, makes the ring a no-op; the backend then
 * keeps polling, so the hook is never delayed by it.
 */
export function hookScript(
  workspace: WorkspaceHookPaths,
  options: { doorbell?: boolean } = {},
): string {
  const ring = options.doorbell
    ? `if [ -x ${TMUX_HOOK_DOORBELL_COMMAND} ]; then ${TMUX_HOOK_DOORBELL_COMMAND} hook </dev/null >/dev/null 2>&1 || true; fi`
    : ":";
  return `#!/usr/bin/env bash
# orkestrator-v2 claude-tmux hook
set -u
EVENT_KIND="\${1:-Unknown}"
HOLD_PROTOCOL="\${2:-}"
SESSIONS_DIR=${shellDq(workspace.sessionsDir)}
TIMEOUT_SECS=${HOOK_TIMEOUT_SECS}
HOLD_CEILING_SECS=${HOOK_HOLD_CEILING_SECS}
HOOK_LIMIT_SECS=${HOOK_COMMAND_TIMEOUT_SECS - HOOK_LIMIT_MARGIN_SECS}

# Tells the backend a hook file was written; never blocks or fails the hook.
ring_doorbell() {
  ${ring}
}

PAYLOAD="$(cat)"

SESSION_ID=""
if command -v python3 >/dev/null 2>&1; then
  SESSION_ID="$(printf '%s' "$PAYLOAD" | python3 -c 'import sys, json
try:
    d = json.loads(sys.stdin.read())
    v = d.get("session_id", "") if isinstance(d, dict) else ""
    if isinstance(v, str):
        print(v)
except Exception:
    pass' 2>/dev/null)"
fi
if [ -z "$SESSION_ID" ]; then
  SESSION_ID="$(printf '%s' "$PAYLOAD" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([0-9a-fA-F-]\\{8,\\}\\)".*/\\1/p' | head -1)"
fi
if [ -z "$SESSION_ID" ]; then
  SESSION_ID="unknown"
fi
SESSION_ID="$(printf '%s' "$SESSION_ID" | tr -cd 'A-Za-z0-9._-')"
if [ -z "$SESSION_ID" ]; then
  SESSION_ID="unknown"
fi

SESSION_DIR="$SESSIONS_DIR/$SESSION_ID"
PLAN_GUARD_ARMED="$SESSION_DIR/${PLAN_MODE_GUARD_FILES.armed}"
PLAN_GUARD_ACTIVE="$SESSION_DIR/${PLAN_MODE_GUARD_FILES.active}"

# Claude asks to enter plan mode (plan-mode.ts). Answered here, at once: nobody
# is asked, so it leaves no pending file.
if [ "$EVENT_KIND" = "${ENTER_PLAN_MODE_HOOK_KIND}" ]; then
  if [ -f "$PLAN_GUARD_ACTIVE" ] || [ -f "$PLAN_GUARD_ARMED" ]; then
    printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"${ENTER_PLAN_MODE_REFUSAL}"}}'
  else
    printf '{}\\n'
  fi
  exit 0
fi

# A prompt starts: the automated one that was armed takes the guard, any other
# ends it. A background task's own notice belongs to the turn before it.
if [ "$EVENT_KIND" = "UserPromptSubmit" ]; then
  if ! mv -f "$PLAN_GUARD_ARMED" "$PLAN_GUARD_ACTIVE" 2>/dev/null; then
    case "$PAYLOAD" in
      *'"prompt":"<task-notification>'*) ;;
      *) rm -f "$PLAN_GUARD_ACTIVE" 2>/dev/null ;;
    esac
  fi
fi

# The project notes a compaction gives back (project-notes.ts). Claude waits for
# these, nobody else does, so they leave no pending file. A sub-agent's own
# compaction is not the conversation's.
if [ "$EVENT_KIND" = "${PROJECT_NOTES_PIN_HOOK_KIND}" ] || [ "$EVENT_KIND" = "${PROJECT_NOTES_HOOK_KIND}" ]; then
  case "$PAYLOAD" in *'"agent_id"'*) printf '{}\n'; exit 0 ;; esac
  NOTES_FILE="$SESSION_DIR/${PROJECT_NOTES_HOOK_FILES.staged}"
  PINNED_FILE="$SESSION_DIR/${PROJECT_NOTES_HOOK_FILES.pinned}"
  DONE_FILE="$SESSION_DIR/${PROJECT_NOTES_HOOK_FILES.done}"
  GIVEN_FILE="$SESSION_DIR/${PROJECT_NOTES_HOOK_FILES.given}"
  COMPACTION="$(date +%s)-$$-\${RANDOM}-\${RANDOM}"
  # A reader sees the whole of an earlier receipt or the whole of this one.
  write_given() {
    printf '%s %s\n' "$1" "$2" > "$GIVEN_FILE.$$" 2>/dev/null && mv -f "$GIVEN_FILE.$$" "$GIVEN_FILE"
  }
fi

# Before the compaction: one copy for all of its parts. The staged file is only
# ever replaced whole, so one read of it is one revision.
if [ "$EVENT_KIND" = "${PROJECT_NOTES_PIN_HOOK_KIND}" ]; then
  rm -f "$PINNED_FILE" "$DONE_FILE" 2>/dev/null
  if [ -f "$NOTES_FILE" ]; then
    sed "1s/^/$COMPACTION /" "$NOTES_FILE" > "$PINNED_FILE.$$" 2>/dev/null &&
      mv -f "$PINNED_FILE.$$" "$PINNED_FILE"
  fi
  printf '{}\n'
  exit 0
fi

# After it: one part each, all at the same time.
if [ "$EVENT_KIND" = "${PROJECT_NOTES_HOOK_KIND}" ]; then
  PART="$(printf '%s' "\${2:-1}" | tr -cd '0-9')"
  PART="\${PART:-1}"
  REVISION=""
  read -r PINNED REVISION 2>/dev/null < "$PINNED_FILE" && COMPACTION="$PINNED"
  ANSWER="$(sed -n "$((PART + 1))p" "$PINNED_FILE" 2>/dev/null)"
  if [ "$PART" = "1" ]; then
    mkdir -p "$SESSION_DIR" 2>/dev/null || true
    write_given "$COMPACTION" "${NO_NOTES_GIVEN}"
  fi
  if [ -z "$ANSWER" ]; then
    printf '{}\n'
    exit 0
  fi
  # Counted only once Claude has it. Whichever part is last finds them all
  # there and writes the receipt; the first one's "none" came before its count.
  printf '%s\n' "$ANSWER" && printf '%s %s\n' "$COMPACTION" "$PART" >> "$DONE_FILE" 2>/dev/null
  PARTS="$(($(wc -l < "$PINNED_FILE") - 1))"
  GIVEN="$(($(grep -F "$COMPACTION " "$DONE_FILE" 2>/dev/null | sort -u | wc -l)))"
  if [ -n "$REVISION" ] && [ "$GIVEN" -eq "$PARTS" ]; then write_given "$COMPACTION" "$REVISION"; fi
  exit 0
fi

PENDING_DIR="$SESSION_DIR/pending"
RESPONSE_DIR="$SESSION_DIR/response"
TIMEOUT_DIR="$SESSION_DIR/timeout"
TIMING_DIR="$SESSION_DIR/timing"
HOLD_DIR="$SESSION_DIR/hold"
mkdir -p "$PENDING_DIR" "$RESPONSE_DIR" "$TIMEOUT_DIR" "$TIMING_DIR" "$HOLD_DIR" 2>/dev/null || true

# Sortable occurrence time, independent of event kind. Nanoseconds distinguish
# fast prompt/error hooks within a single polling tick.
if command -v python3 >/dev/null 2>&1; then
  OCCURRED="$(python3 -c 'import time; print(time.time_ns())')"
else
  OCCURRED="$(date +%s)000000000"
fi
ID="\${OCCURRED}-$$-\${RANDOM}-\${RANDOM}"
PENDING_FILE="$PENDING_DIR/\${EVENT_KIND}-\${ID}.json"
RESPONSE_FILE="$RESPONSE_DIR/\${EVENT_KIND}-\${ID}.json"
TIMEOUT_FILE="$TIMEOUT_DIR/\${EVENT_KIND}-\${ID}.json"
TIMING_FILE="$TIMING_DIR/\${EVENT_KIND}-\${ID}.json"
TIMING_TMP="$TIMING_DIR/.\${EVENT_KIND}-\${ID}.tmp"
HOLD_FILE="$HOLD_DIR/\${EVENT_KIND}-\${ID}.json"

epoch_millis() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import time; print(time.time_ns() // 1000000)'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(String(Date.now()))'
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

# The pausable sidecar. Written to a temporary name and renamed, so a reader
# never sees half of it.
write_timing() {
  HELD_FIELD=""
  if [ -n "$HELD_AT_MS" ]; then HELD_FIELD=",\\"heldAt\\":$HELD_AT_MS"; fi
  printf '{"version":2,"requestedAt":%s,"startedAt":%s,"expiresAt":%s,"limitAt":%s%s}' \\
    "$REQUESTED_AT_MS" "$STARTED_AT_MS" "$EXPIRES_AT_MS" "$LIMIT_AT_MS" "$HELD_FIELD" > "$TIMING_TMP" &&
    mv -f "$TIMING_TMP" "$TIMING_FILE"
}

# A single sleeper owns the deadline. Counting quarter-second polling
# iterations would add the loop's process and filesystem overhead to the
# advertised window, so the published deadline and the actual acceptance
# window would drift apart under load. A pause or resume replaces the sleeper.
arm_deadline() {
  if [ -n "$TIMEOUT_PID" ]; then
    kill "$TIMEOUT_PID" 2>/dev/null || true
    wait "$TIMEOUT_PID" 2>/dev/null || true
  fi
  sleep "$1" &
  TIMEOUT_PID=$!
}

seconds_until() {
  REMAINING_MS=$(($1 - $(epoch_millis)))
  if [ "$REMAINING_MS" -le 0 ]; then echo 0; else echo $(((REMAINING_MS + 999) / 1000)); fi
}

min_ms() {
  if [ "$1" -lt "$2" ]; then echo "$1"; else echo "$2"; fi
}

# Applies one pause ("hold") or resume request from the backend. A request
# that changes nothing (already paused, or no room left before the hook's
# limit) is consumed and ignored; the backend reads the sidecar to tell.
apply_hold_request() {
  HOLD_REQUEST="$(cat "$HOLD_FILE" 2>/dev/null || true)"
  # Remote writers create the file before streaming its contents. Leave an
  # incomplete request for the next poll rather than losing it.
  case "$HOLD_REQUEST" in
    hold|resume) ;;
    *) return 1 ;;
  esac
  rm -f "$HOLD_FILE"
  NOW_MS="$(epoch_millis)"
  case "$HOLD_REQUEST" in
    hold)
      if [ -z "$HELD_AT_MS" ]; then
        NEXT_MS="$(min_ms $((NOW_MS + HOLD_CEILING_SECS * 1000)) "$LIMIT_AT_MS")"
        if [ "$NEXT_MS" -gt "$EXPIRES_AT_MS" ]; then
          HELD_AT_MS="$NOW_MS"
          EXPIRES_AT_MS="$NEXT_MS"
          write_timing
          arm_deadline "$(seconds_until "$EXPIRES_AT_MS")"
        fi
      fi
      ;;
    resume)
      if [ -n "$HELD_AT_MS" ]; then
        HELD_AT_MS=""
        STARTED_AT_MS="$NOW_MS"
        EXPIRES_AT_MS="$(min_ms $((NOW_MS + TIMEOUT_SECS * 1000)) "$LIMIT_AT_MS")"
        write_timing
        arm_deadline "$(seconds_until "$EXPIRES_AT_MS")"
      fi
      ;;
  esac
}

case "$EVENT_KIND" in
  PreToolUse|PermissionRequest|Elicitation)
    REQUESTED_AT_MS="$(epoch_millis)"
    STARTED_AT_MS="$REQUESTED_AT_MS"
    EXPIRES_AT_MS=$((REQUESTED_AT_MS + TIMEOUT_SECS * 1000))
    HELD_AT_MS=""
    LIMIT_AT_MS=""
    TIMEOUT_PID=""
    if [ "$HOLD_PROTOCOL" = "${HOOK_HOLD_PROTOCOL}" ]; then
      # Only a hook whose command carries the protocol was started by a
      # Claude Code that also took the matching hook timeout; anything else
      # keeps the original, unpausable sidecar.
      LIMIT_AT_MS=$((REQUESTED_AT_MS + HOOK_LIMIT_SECS * 1000))
      write_timing
    else
      printf '{"requestedAt":%s,"expiresAt":%s}' "$REQUESTED_AT_MS" "$EXPIRES_AT_MS" > "$TIMING_FILE"
    fi
    printf '%s' "$PAYLOAD" > "$PENDING_FILE"
    ring_doorbell
    arm_deadline "$TIMEOUT_SECS"
    while kill -0 "$TIMEOUT_PID" 2>/dev/null; do
      if [ -f "$RESPONSE_FILE" ]; then
        kill "$TIMEOUT_PID" 2>/dev/null || true
        wait "$TIMEOUT_PID" 2>/dev/null || true
        cat "$RESPONSE_FILE"
        rm -f "$RESPONSE_FILE" "$PENDING_FILE" "$TIMING_FILE" "$TIMING_TMP" "$HOLD_FILE"
        exit 0
      fi
      if [ -n "$LIMIT_AT_MS" ] && [ -f "$HOLD_FILE" ]; then
        if apply_hold_request; then
          continue
        fi
      fi
      sleep 0.25
    done
    wait "$TIMEOUT_PID" 2>/dev/null || true
    printf '{"timed_out":true}' > "$TIMEOUT_FILE"
    rm -f "$PENDING_FILE" "$TIMING_FILE" "$TIMING_TMP" "$HOLD_FILE"
    ring_doorbell
    case "$EVENT_KIND" in
      PreToolUse)
        echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Approval timed out without a user response."}}'
        ;;
      PermissionRequest)
        echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Permission request timed out without a user response."}}}'
        ;;
      Elicitation)
        echo '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"cancel"}}'
        ;;
    esac
    ;;
  *)
    printf '%s' "$PAYLOAD" > "$PENDING_FILE"
    ring_doorbell
    echo '{}'
    ;;
esac
`;
}

export function hooksBlock(hookScriptPath: string): unknown {
  const commandPrefix = `bash ${shellDq(hookScriptPath)} `;
  const command = (kind: string) => `${commandPrefix}${kind}`;
  // The blocking hooks carry the hold protocol and a timeout above the hold
  // ceiling, so a paused prompt is not killed at Claude Code's 600 s default.
  const blocking = (kind: string) => ({
    type: "command",
    command: `${command(kind)} ${HOOK_HOLD_PROTOCOL}`,
    timeout: HOOK_COMMAND_TIMEOUT_SECS,
  });
  const matcherHook = (kind: string) => ({
    matcher: "*",
    hooks: [{ type: "command", command: command(kind) }],
  });
  const hook = (kind: string) => ({
    hooks: [{ type: "command", command: command(kind) }],
  });

  return {
    PreToolUse: [
      {
        matcher: "AskUserQuestion",
        hooks: [blocking("PreToolUse")],
      },
      {
        matcher: "ExitPlanMode",
        hooks: [blocking("PreToolUse")],
      },
      {
        matcher: "EnterPlanMode",
        hooks: [{ type: "command", command: command(ENTER_PLAN_MODE_HOOK_KIND) }],
      },
    ],
    PermissionRequest: [{ matcher: "*", hooks: [blocking("PermissionRequest")] }],
    Elicitation: [{ hooks: [blocking("Elicitation")] }],
    ElicitationResult: [hook("ElicitationResult")],
    UserPromptExpansion: [hook("UserPromptExpansion")],
    PostToolUse: [matcherHook("PostToolUse")],
    UserPromptSubmit: [hook("UserPromptSubmit")],
    Stop: [hook("Stop")],
    // Runs instead of Stop when the turn ends on an API error.
    StopFailure: [hook("StopFailure")],
    SubagentStop: [hook("SubagentStop")],
    Notification: [hook("Notification")],
    // The text the notes hooks below give, held still for one compaction.
    PreCompact: [hook(PROJECT_NOTES_PIN_HOOK_KIND)],
    SessionStart: [
      hook("SessionStart"),
      // The project notes, back in the context a compaction just rewrote.
      {
        matcher: "compact",
        hooks: PROJECT_NOTES_HOOK_PARTS.map((part) => ({
          type: "command",
          command: `${command(PROJECT_NOTES_HOOK_KIND)} ${part}`,
        })),
      },
    ],
  };
}

export function mergeSettingsJson(existing: string | undefined, hookScriptPath: string): string {
  let root: Record<string, unknown> = {};
  if (existing?.trim()) {
    try {
      const parsed = JSON.parse(existing) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      root = {};
    }
  }
  root.hooks = hooksBlock(hookScriptPath);
  return `${JSON.stringify(root, null, 2)}\n`;
}

export function gitExcludeSetupScript(pattern: string): string {
  return `set -e
pattern=${shellArg(pattern)}

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  exit 0
fi

git_dir_raw="$(git rev-parse --git-dir)"
common_dir_raw="$(git rev-parse --git-common-dir 2>/dev/null || printf '%s' "$git_dir_raw")"

git_dir="$(cd "$git_dir_raw" 2>/dev/null && pwd -P || printf '%s' "$git_dir_raw")"
common_dir="$(cd "$common_dir_raw" 2>/dev/null && pwd -P || printf '%s' "$common_dir_raw")"

if [ "$git_dir" != "$common_dir" ]; then
  git config extensions.worktreeConfig true
  exclude_file="$(git config --worktree --get core.excludesFile 2>/dev/null || true)"
  if [ -z "$exclude_file" ]; then
    exclude_file="$git_dir/info/exclude"
    git config --worktree core.excludesFile "$exclude_file"
  fi
else
  exclude_file="$git_dir/info/exclude"
fi

case "$exclude_file" in
  "~/"*) exclude_file="$HOME/\${exclude_file#~/}" ;;
esac

mkdir -p "$(dirname "$exclude_file")"
touch "$exclude_file"

append_exclude_pattern() {
  exclude_file="$1"
  pattern="$2"
  if [ -s "$exclude_file" ] && [ "$(tail -c 1 "$exclude_file" 2>/dev/null)" != "" ]; then
    printf '\\n' >> "$exclude_file"
  fi
  printf '%s\\n' "$pattern" >> "$exclude_file"
}

if ! grep -qxF "$pattern" "$exclude_file"; then
  append_exclude_pattern "$exclude_file" "$pattern"
fi
`;
}

export async function ensureClaudeSettingsGitIgnored(backend: TmuxBackend): Promise<void> {
  await backend
    .exec(
      ["bash", "-lc", gitExcludeSetupScript(CLAUDE_SETTINGS_LOCAL_GIT_EXCLUDE_PATTERN)],
      undefined,
      undefined,
      // Login profiles may launch redirected long-lived helpers. Setup only
      // needs the shell to finish; those helpers do not belong to this capture.
      { waitForDescendants: false },
    )
    .catch((error) =>
      log.warn("hooks.git-exclude-failed", {
        ...classifyCommandFailure(error, { tools: ["docker", "git"] }),
        error: formatLogError(error),
      }),
    );
}

export async function installWorkspaceHooks(
  backend: TmuxBackend,
  paths: WorkspaceHookPaths,
): Promise<void> {
  await backend.ensureDir(paths.root);
  await backend.ensureDir(paths.sessionsDir);
  await ensureClaudeSettingsGitIgnored(backend);

  await backend.writeFile(
    paths.script,
    hookScript(paths, { doorbell: backend.kind === "container" }),
  );
  const chmod = await backend.exec(["chmod", "+x", paths.script]);
  if (chmod.status !== 0) throw new Error(chmod.stderr || "failed to chmod hook script");

  const existingBackup = await backend.readFile(paths.claudeSettingsBackup);
  const existingSettings = await backend.readFile(paths.claudeSettings);
  if (existingBackup === undefined) {
    await backend.writeFile(
      paths.claudeSettingsBackup,
      existingSettings === undefined ? BACKUP_SENTINEL_NO_ORIGINAL : existingSettings,
    );
  }

  await backend.writeFile(paths.claudeSettings, mergeSettingsJson(existingSettings, paths.script));
}

/**
 * Restores the user's Claude settings and removes the runtime root. Rejects
 * when the settings could not be restored; resolves `false` when they were
 * but the backup or the runtime root is still there, so a caller that stops
 * retrying once cleanup is done (the orphan sweep's quiet record) retries.
 */
export async function uninstallWorkspaceHooks(
  backend: TmuxBackend,
  paths: WorkspaceHookPaths,
): Promise<boolean> {
  await restoreWorkspaceHooks(backend, paths);
  const backupRemoved = await backend.tryRemoveFile(paths.claudeSettingsBackup);
  const rootRemoved = await backend.tryRemoveDir(paths.root);
  return backupRemoved && rootRemoved;
}

/**
 * Whether the workspace settings are on a volume mounted there since the hooks were
 * installed, and so are not the ones the backup was made from. Hooks installed with
 * the volume already there left exactly the merge of that backup.
 */
async function settingsAreAnotherVolumes(
  backend: TmuxBackend,
  paths: WorkspaceHookPaths,
  original: string | undefined,
): Promise<boolean> {
  if (backend.kind !== "local") return false;
  const workspace = path.dirname(path.dirname(paths.claudeSettings));
  if (!(await crossesMount(workspace, path.relative(workspace, paths.claudeSettings))))
    return false;
  return (
    (await backend.readFile(paths.claudeSettings)) !== mergeSettingsJson(original, paths.script)
  );
}

/** Rejects, and leaves the settings and the backup as they are, when it cannot restore them. */
export async function restoreWorkspaceHooks(
  backend: TmuxBackend,
  paths: WorkspaceHookPaths,
): Promise<void> {
  const backup = await backend.readFile(paths.claudeSettingsBackup);
  if (backup === undefined) return;
  const original = backup === BACKUP_SENTINEL_NO_ORIGINAL ? undefined : backup;
  if (await settingsAreAnotherVolumes(backend, paths, original))
    throw new Error("the Claude settings are on a volume mounted in the workspace");
  if (original === undefined) {
    if (!(await backend.tryRemoveFile(paths.claudeSettings)))
      throw new Error("failed to remove the managed Claude settings");
  } else {
    await backend.writeFile(paths.claudeSettings, original);
  }
}

export async function ensureSessionDirs(
  backend: TmuxBackend,
  paths: SessionHookPaths,
): Promise<void> {
  await backend.ensureDir(paths.sessionDir);
  await backend.ensureDir(paths.pendingDir);
  await backend.ensureDir(paths.responseDir);
  await backend.ensureDir(paths.timeoutDir);
  await backend.ensureDir(paths.timingDir);
  await backend.ensureDir(paths.holdDir);
}

/** `names` comes from the tick's {@link TmuxPollSnapshot}, not a fresh listing. */
export async function drainTimeouts(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  names: string[],
): Promise<Array<{ kind: string; id: string }>> {
  const out: Array<{ kind: string; id: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const parsed = parseEventFilename(name);
    await backend.removeFile(`${paths.timeoutDir}/${name}`).catch(() => undefined);
    await backend.removeFile(`${paths.timingDir}/${name}`).catch(() => undefined);
    await backend.removeFile(`${paths.holdDir}/${name}`).catch(() => undefined);
    out.push(parsed);
  }
  return out;
}

/** `pendingNames` comes from the tick's {@link TmuxPollSnapshot}, not a fresh listing. */
export async function drainPending(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  pendingNames: string[],
  alreadyEmitted: Set<string>,
): Promise<PendingHookEvent[]> {
  const names = pendingNames
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => {
      const left = parseEventFilename(a);
      const right = parseEventFilename(b);
      // Older installations used seconds. Normalize both formats before comparing.
      const time = (id: string) => /^(\d{10,19})-/.exec(id)?.[1]?.padEnd(19, "0") ?? "";
      const order = time(left.id).localeCompare(time(right.id));
      if (order) return order;
      // Legacy files can share a second (or have no timestamp). Start the turn
      // before applying its terminal event, never alphabetically by hook kind.
      const phase = (kind: string) =>
        kind === "UserPromptSubmit" ? 0 : kind === "Stop" || kind === "StopFailure" ? 2 : 1;
      return phase(left.kind) - phase(right.kind) || left.id.localeCompare(right.id);
    });
  const stillPresent = new Set(names.map((name) => parseEventFilename(name).id));
  for (const id of Array.from(alreadyEmitted)) {
    if (!stillPresent.has(id)) alreadyEmitted.delete(id);
  }

  const events: PendingHookEvent[] = [];
  for (const name of names) {
    const full = `${paths.pendingDir}/${name}`;
    const { kind, id } = parseEventFilename(name);
    const blocking = isBlockingHook(kind);
    if (blocking && alreadyEmitted.has(id)) continue;

    const read = await backend.readBoundedFile(full, TMUX_HOOK_PAYLOAD_MAX_BYTES);
    if (blocking && read?.truncated) {
      // A blocking payload that cannot be safely read must still receive an
      // answer. Leaving it pending would park the agent for five minutes;
      // truncating it could present a materially different approval request.
      await replyToHook(
        backend,
        paths,
        kind,
        id,
        failClosedHookResponse(kind, "Approval payload exceeded the safe size limit."),
      );
      alreadyEmitted.delete(id);
      continue;
    }

    const content = read?.content;
    if (content === undefined) continue;

    let payload: unknown = content;
    try {
      payload = JSON.parse(content);
    } catch {
      payload = content;
    }

    if (blocking) {
      alreadyEmitted.add(id);
    } else {
      await backend.removeFile(full).catch(() => undefined);
    }
    events.push({
      id,
      kind,
      payload,
      ...(blocking
        ? blockingTimingFields(kind, await readBlockingHookTiming(backend, paths, name, id))
        : {}),
    });
  }
  return events;
}

export async function listPendingBlocking(
  backend: TmuxBackend,
  paths: SessionHookPaths,
): Promise<PendingHookEvent[]> {
  const names = (await backend.listDir(paths.pendingDir))
    .filter((name) => name.endsWith(".json"))
    .sort();
  const events: PendingHookEvent[] = [];
  for (const name of names) {
    const { kind, id } = parseEventFilename(name);
    if (!isBlockingHook(kind)) continue;
    if ((await backend.readFile(`${paths.responseDir}/${name}`)) !== undefined) continue;

    const pendingPath = `${paths.pendingDir}/${name}`;
    const read = await backend.readBoundedFile(pendingPath, TMUX_HOOK_PAYLOAD_MAX_BYTES);
    if (read?.truncated) {
      await replyToHook(
        backend,
        paths,
        kind,
        id,
        failClosedHookResponse(kind, "Approval payload exceeded the safe size limit."),
      );
      continue;
    }

    const content = read?.content;
    if (content === undefined) continue;
    let payload: unknown = content;
    try {
      payload = JSON.parse(content);
    } catch {
      payload = content;
    }
    events.push({
      id,
      kind,
      payload,
      ...blockingTimingFields(kind, await readBlockingHookTiming(backend, paths, name, id)),
    });
  }
  return events;
}

export async function replyToHook(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  kind: string,
  id: string,
  response: unknown,
): Promise<void> {
  const filename = responseFilename(kind, id);
  await backend.writeFile(`${paths.responseDir}/${filename}`, JSON.stringify(response ?? {}));
  await backend.removeFile(`${paths.pendingDir}/${filename}`).catch(() => undefined);
  await backend.removeFile(`${paths.timingDir}/${filename}`).catch(() => undefined);
  await backend.removeFile(`${paths.holdDir}/${filename}`).catch(() => undefined);
}

export type HookHoldResult = "applied" | "unchanged" | "unavailable" | "settled";

/** How long the backend waits for the hook script to take a pause or resume. */
export const TMUX_HOOK_HOLD_ACK_TIMEOUT_MS = 5_000;
const TMUX_HOOK_HOLD_POLL_MS = 100;

async function readWaitingBlockingHook(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  filename: string,
  kind: string,
  id: string,
): Promise<{ event: PendingHookEvent; timing: BlockingHookTiming | null } | undefined> {
  if ((await backend.readFile(`${paths.responseDir}/${filename}`)) !== undefined) return undefined;
  const read = await backend.readBoundedFile(
    `${paths.pendingDir}/${filename}`,
    TMUX_HOOK_PAYLOAD_MAX_BYTES,
  );
  // A truncated payload is answered fail-closed by the poll loop; it is not
  // something to pause.
  if (read === undefined || read.truncated) return undefined;
  let payload: unknown = read.content;
  try {
    payload = JSON.parse(read.content);
  } catch {
    payload = read.content;
  }
  const timing = await readBlockingHookTiming(backend, paths, filename, id);
  return { event: { id, kind, payload, ...blockingTimingFields(kind, timing) }, timing };
}

/**
 * Pause (`held`) or resume one blocking hook's countdown.
 *
 * The hook script owns the deadline, so this only drops a request into the
 * hold directory and waits for the script to rewrite the timing sidecar. The
 * script's wait loop consumes the request, moves the deadline (to the hold
 * ceiling, or a fresh window on resume) and re-arms its sleeper. A request it
 * does not take in time is withdrawn and reported as an error: the prompt then
 * still runs on the deadline it had, which is the fail-closed outcome.
 */
export async function requestHookHold(
  backend: TmuxBackend,
  paths: SessionHookPaths,
  kind: string,
  id: string,
  held: boolean,
  options: {
    ackTimeoutMs?: number;
    pollMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<{ result: HookHoldResult; hook?: PendingHookEvent }> {
  if (!isBlockingHook(kind)) throw new Error(`hook event kind cannot be paused: ${kind}`);
  const filename = responseFilename(kind, id);
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const before = await readWaitingBlockingHook(backend, paths, filename, kind, id);
  if (!before) return { result: "settled" };
  const pause = before.timing?.pause;
  if (!before.timing || !pause) return { result: "unavailable", hook: before.event };
  if (held === (pause.heldAt !== undefined)) return { result: "unchanged", hook: before.event };
  if (held) {
    const ceiling = Math.min(now() + AGENT_INTERACTION_HOLD_CEILING_MS, pause.limitAt);
    if (ceiling <= before.timing.expiresAt) return { result: "unavailable", hook: before.event };
  }

  await backend.writeFile(`${paths.holdDir}/${filename}`, held ? "hold" : "resume");
  const changed = (timing: BlockingHookTiming | null | undefined) =>
    timing?.expiresAt !== before.timing?.expiresAt ||
    timing?.pause?.heldAt !== before.timing?.pause?.heldAt;
  const deadline = now() + (options.ackTimeoutMs ?? TMUX_HOOK_HOLD_ACK_TIMEOUT_MS);
  for (;;) {
    await sleep(options.pollMs ?? TMUX_HOOK_HOLD_POLL_MS);
    const current = await readWaitingBlockingHook(backend, paths, filename, kind, id);
    if (!current) return { result: "settled" };
    if (changed(current.timing)) {
      const nowHeld = current.timing?.pause?.heldAt !== undefined;
      return { result: nowHeld === held ? "applied" : "unavailable", hook: current.event };
    }
    if (now() >= deadline) break;
  }
  await backend.removeFile(`${paths.holdDir}/${filename}`).catch(() => undefined);
  // The script may have taken the request between the last read and the
  // withdrawal; the sidecar is the truth either way.
  const last = await readWaitingBlockingHook(backend, paths, filename, kind, id);
  if (!last) return { result: "settled" };
  if (changed(last.timing)) {
    const nowHeld = last.timing?.pause?.heldAt !== undefined;
    return { result: nowHeld === held ? "applied" : "unavailable", hook: last.event };
  }
  throw new Error("The terminal hook did not take the pause in time. Try again.");
}

export function preToolUseResponse(decision: string, reason?: string): unknown {
  const permissionDecision =
    decision === "approve" || decision === "allow"
      ? "allow"
      : decision === "block" || decision === "deny"
        ? "deny"
        : decision;
  const hookSpecificOutput: Record<string, string> = {
    hookEventName: "PreToolUse",
    permissionDecision,
  };
  if (reason) hookSpecificOutput.permissionDecisionReason = reason;
  return { hookSpecificOutput };
}

export function failClosedHookResponse(kind: string, reason: string): unknown {
  if (kind === "PreToolUse") return preToolUseResponse("deny", reason);
  if (kind === "PermissionRequest") {
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: reason },
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "Elicitation",
      action: "cancel",
    },
  };
}

/** The folder under `<claudeHome>/projects` holding `cwd`'s transcripts, as Claude names it. */
export function encodeCwd(cwd: string): string {
  return claudeProjectSlug(cwd.replace(/\/+$/, ""));
}

export function localClaudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export async function findTranscriptPath(
  backend: TmuxBackend,
  claudeHome: string,
  cwd: string,
  sessionId: string,
  minMtimeUnix?: number,
  options: { skipExact?: boolean; rejected?: Map<string, number> } = {},
): Promise<string | undefined> {
  const projectDir = `${claudeHome}/projects/${encodeCwd(cwd)}`;
  const exact = `${projectDir}/${sessionId}.jsonl`;
  if (
    !options.skipExact &&
    ((await backend.fileSize(exact)) > 0 || (await backend.readFile(exact)) !== undefined)
  ) {
    return exact;
  }
  if (minMtimeUnix !== undefined) {
    return newestJsonlInDir(backend, projectDir, minMtimeUnix, sessionId, options.rejected);
  }
  return undefined;
}

/**
 * Builds the shell command that lists fresh `.jsonl` files in `dirPath` newest-first,
 * emitting NUL-terminated `<mtime> <path>` records. Relies on GNU `find`
 * (`-printf`/`-newermt`) and GNU `sort -z`, which are
 * available inside the Linux container backend.
 */
export function newestJsonlFindCommand(dirPath: string, minMtimeUnix: number): string {
  return `find ${shellArg(dirPath)}/ -mindepth 1 -maxdepth 1 -type f -name '*.jsonl' -newermt @${minMtimeUnix} -printf '%T@ %p\\0' 2>/dev/null | sort -z -rn`;
}

/**
 * Parses NUL-terminated `find -printf '%T@ %p\0'` output into records.
 *
 * An unterminated final record is ignored. Treating newlines as ordinary
 * filename bytes is essential: splitting on them would let one filename forge
 * another path record.
 */
/** How many rejected discovery candidates one session remembers. */
export const TRANSCRIPT_REJECTED_MEMO_LIMIT = 256;

/**
 * Finds the fresh (`mtime >= minMtimeUnix`) `.jsonl` in `dirPath` whose content is owned by
 * `sessionId`. Only resolves when exactly one file claims the session, so a newly started tab
 * never binds to another tab's transcript. Returns undefined when zero or multiple files match.
 *
 * Ownership is read from a bounded head and, when needed, a bounded suffix
 * ({@link TRANSCRIPT_HEAD_BYTES} each). Resumes and forks can append ownership
 * after the opening records. `rejected` remembers candidates by mtime,
 * so unchanged sibling transcripts are read once
 * rather than on every search.
 */
export async function newestJsonlInDir(
  backend: TmuxBackend,
  dirPath: string,
  minMtimeUnix: number,
  sessionId: string,
  rejected?: Map<string, number>,
): Promise<string | undefined> {
  let candidates: Array<{ path: string; mtime: number }>;
  if (backend.kind === "container") {
    const out = await backend.exec(["sh", "-c", newestJsonlFindCommand(dirPath, minMtimeUnix)]);
    candidates = parseFreshJsonlFindOutput(out.stdout).filter((candidate) =>
      isDirectJsonlChild(dirPath, candidate.path),
    );
  } else {
    const names = await backend.listDir(dirPath);
    candidates = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const fullPath = path.join(dirPath, name);
      if (!isDirectJsonlChild(dirPath, fullPath)) continue;
      const mtime = await backend.fileMtimeUnix(fullPath);
      if (mtime < minMtimeUnix) continue;
      candidates.push({ path: fullPath, mtime });
    }
  }

  const matches: Array<{ path: string; mtime: number }> = [];
  for (const candidate of candidates) {
    const memo = rejected?.get(candidate.path);
    if (memo !== undefined && memo === candidate.mtime) continue;
    const head = await backend.readHead(candidate.path, TRANSCRIPT_HEAD_BYTES);
    const suffix =
      head !== undefined &&
      Buffer.byteLength(head) >= TRANSCRIPT_HEAD_BYTES &&
      !transcriptHeadClaimsSession(head, sessionId)
        ? await backend.readTail(candidate.path, TRANSCRIPT_HEAD_BYTES)
        : undefined;
    if (
      head !== undefined &&
      (transcriptHeadClaimsSession(head, sessionId) ||
        (suffix !== undefined && transcriptHeadClaimsSession(suffix, sessionId)))
    ) {
      matches.push(candidate);
    } else if (head !== undefined && rejected) {
      rejected.delete(candidate.path);
      rejected.set(candidate.path, candidate.mtime);
      while (rejected.size > TRANSCRIPT_REJECTED_MEMO_LIMIT) {
        const oldest = rejected.keys().next().value;
        if (oldest === undefined) break;
        rejected.delete(oldest);
      }
    }
  }
  return matches.length === 1 ? matches[0]?.path : undefined;
}

/**
 * Whether the head of a transcript names `sessionId` as its owner: any
 * complete record (the same test as {@link transcriptContainsSessionId}), or
 * the raw `"sessionId":"<id>"` key on a record cut by the head bound, which an
 * opening prompt larger than the head produces.
 */
export function transcriptHeadClaimsSession(head: string, sessionId: string): boolean {
  if (!head || !sessionId) return false;
  const complete = head.lastIndexOf("\n");
  if (complete >= 0 && transcriptContainsSessionId(head.slice(0, complete), sessionId)) {
    return true;
  }
  const quoted = JSON.stringify(sessionId);
  return head.includes(`"sessionId":${quoted}`) || head.includes(`"session_id":${quoted}`);
}

export function transcriptContainsSessionId(content: string, sessionId: string): boolean {
  if (!content || !sessionId) return false;
  // One parse per line, not two. Claude writes the owning session id at the top
  // level of every record and the deep walk tests exactly that key before it
  // recurses, so a separate shallow pass can only ever win on a match — on a
  // miss it re-parsed the whole file for nothing. Discovery re-reads every
  // candidate in this environment's project dir on each 250ms poll tick until a
  // transcript binds, so the miss is the common case.
  for (const raw of content.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (jsonContainsSessionId(value, sessionId)) return true;
  }
  return false;
}

export function jsonContainsSessionId(value: unknown, sessionId: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => jsonContainsSessionId(item, sessionId));
  }

  const record = value as Record<string, unknown>;
  if (record.sessionId === sessionId || record.session_id === sessionId) {
    return true;
  }
  return Object.values(record).some((item) => jsonContainsSessionId(item, sessionId));
}

/**
 * How much of a transcript the listing reads. The title is the first user
 * message, which is within the first few lines of every real transcript; a
 * session whose opening prompt somehow exceeds this is listed untitled rather
 * than costing a multi-megabyte read.
 */
export const TRANSCRIPT_HEAD_BYTES = 64 * 1024;

export async function listPreviousSessions(
  backend: TmuxBackend,
  claudeHome: string,
  cwd: string,
): Promise<
  Array<{
    session_id: string;
    title: string | null;
    last_activity_unix: number;
    message_count: number;
    transcript_path: string;
  }>
> {
  const projectDir = `${claudeHome}/projects/${encodeCwd(cwd)}`;
  const candidates = (await backend.listJsonlByMtime(projectDir)).slice(0, MAX_PREVIOUS_SESSIONS);

  const out = [];
  for (const candidate of candidates) {
    const { head, lineCount } = await backend.transcriptHead(candidate.path, TRANSCRIPT_HEAD_BYTES);
    const name = candidate.path.slice(candidate.path.lastIndexOf("/") + 1);
    out.push({
      session_id: name.endsWith(".jsonl") ? name.slice(0, -6) : name,
      title: titleFromTranscriptHead(head, head.length >= TRANSCRIPT_HEAD_BYTES),
      last_activity_unix: Math.floor(candidate.mtime),
      message_count: lineCount,
      transcript_path: candidate.path,
    });
  }
  return out;
}

/**
 * The first user message in the head of a transcript that a person wrote.
 *
 * When the head was truncated its final line is a fragment — possibly cut mid
 * multi-byte character — so it is dropped rather than parsed.
 */
export function titleFromTranscriptHead(head: string, truncated: boolean): string | null {
  const lines = head.split("\n");
  if (truncated) lines.pop();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const message =
      record.message && typeof record.message === "object"
        ? (record.message as Record<string, unknown>)
        : undefined;
    const role =
      typeof message?.role === "string"
        ? message.role
        : typeof record.type === "string"
          ? record.type
          : undefined;
    if (role !== "user") continue;
    const contentField = message?.content ?? record.content;
    // Title the session after the user's own words, not the inert reference
    // material an Orkestrator prompt quotes after them.
    const text = stripSystemInstructions(
      stripTranscriptAnnotations(extractTextContent(contentField) ?? ""),
    ).trim();
    // Mail can reach a tab before anyone types. It is not the user's words, and
    // its subject is the sender's choice, so it never names their session.
    if (isPeerMailCarrierContent(text, { requirePayloadFrame: true })) continue;
    // Folded before the cut, which would leave a partial reference behind.
    if (text) return truncateTitle(foldMentionReferences(text), 80);
  }
  return null;
}

export function extractTextContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") return record.text;
  }
  return undefined;
}

export function truncateTitle(value: string, maxChars: number): string {
  const singleLine = value.replaceAll("\n", " ");
  return Array.from(singleLine).length <= maxChars
    ? singleLine
    : `${Array.from(singleLine).slice(0, maxChars).join("")}...`;
}

export class TranscriptTail {
  private offset = 0;
  /**
   * The bytes after the last newline of the previous read: an unterminated
   * line, which may also stop mid multi-byte character. Held as bytes, not as
   * a string, so a character split across two reads is decoded once from the
   * rejoined halves instead of twice as two U+FFFD replacements.
   */
  private partial: Buffer = Buffer.alloc(0);

  constructor(readonly filePath: string) {}

  /** How far into the file this tail has read. */
  get bytesRead(): number {
    return this.offset;
  }

  /**
   * Parses whatever has been appended since the last call.
   *
   * `knownSize` lets a caller that already stat'd the file (the poll loop gets
   * it in its snapshot) skip a second stat. Only the appended bytes are read:
   * transcripts reach many megabytes and this runs every 250ms.
   */
  async readNew(backend: TmuxBackend, knownSize?: number): Promise<unknown[]> {
    const size = knownSize ?? (await backend.fileSize(this.filePath));
    // A transcript path may be truncated or replaced when Claude resumes or
    // rotates its writer. The previous byte offset is meaningless for the new
    // shorter file, and carrying its partial line would corrupt the first new
    // record.
    if (size < this.offset) {
      this.offset = 0;
      this.partial = Buffer.alloc(0);
    }
    if (size <= this.offset) return [];

    const chunk = await backend.readFileBytesFrom(this.filePath, this.offset);
    if (chunk.length === 0) return [];
    this.offset += chunk.length;

    const combined = this.partial.length === 0 ? chunk : Buffer.concat([this.partial, chunk]);
    const lastNewline = combined.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      // Copied, not a view: a subarray would pin the whole read buffer.
      this.partial = Buffer.from(combined);
      return [];
    }
    this.partial = Buffer.from(combined.subarray(lastNewline + 1));

    const lines: unknown[] = [];
    // A newline byte never appears inside a UTF-8 multi-byte sequence, so
    // everything up to the last one is a complete, decodable run of lines.
    for (const raw of combined.subarray(0, lastNewline).toString("utf8").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      try {
        lines.push(JSON.parse(line));
      } catch {
        // Ignore malformed JSONL fragments.
      }
    }
    return lines;
  }
}

export type TmuxStatus = {
  tab_id: string;
  environment_id: string;
  session_id: string | null;
  tmux_session: string;
  running: boolean;
  transcript_path: string | null;
  resumed: boolean;
  busy: boolean;
  busy_started_at: number | null;
  permission_mode: string;
  fast_mode: boolean | null;
  observation: TmuxAgentObservation;
  info_events: Array<{
    id: string;
    kind: string;
    message: string;
    receivedAt: string;
  }>;
};

export const TMUX_INFO_EVENT_LIMIT = 20;
export const TMUX_INFO_EVENT_MESSAGE_MAX_UNITS = 2_000;

/**
 * Truncates an untrusted hook message to at most
 * {@link TMUX_INFO_EVENT_MESSAGE_MAX_UNITS} UTF-16 units without splitting a
 * surrogate pair.
 *
 * The bound is in UTF-16 units, not code points, so worst-case retained size is
 * the 4KB the previous `.slice(0, 2000)` gave rather than double it. Iteration
 * stops at the bound: `Array.from(message)` would first allocate one entry per
 * code point of the whole payload before slicing it back down.
 */
export function boundedInfoEventMessage(message: string): string {
  if (message.length <= TMUX_INFO_EVENT_MESSAGE_MAX_UNITS) return message;
  const retained: string[] = [];
  let units = 0;
  for (const codePoint of message) {
    if (units + codePoint.length > TMUX_INFO_EVENT_MESSAGE_MAX_UNITS) break;
    retained.push(codePoint);
    units += codePoint.length;
  }
  return retained.join("");
}

export function permissionModeFromTranscriptLine(line: unknown): string | undefined {
  if (!line || typeof line !== "object") return undefined;
  const record = line as Record<string, unknown>;
  return record.type === "permission-mode" && typeof record.permissionMode === "string"
    ? record.permissionMode
    : undefined;
}

export function permissionModeFromPane(snapshot: string): string | undefined {
  const normalized = snapshot.toLowerCase().split("\n").slice(-6).join("\n");
  if (normalized.includes("plan mode on")) return "plan";
  if (normalized.includes("bypass permissions on")) return "bypassPermissions";
  if (normalized.includes("accept edits on") || normalized.includes("edit automatically on"))
    return "acceptEdits";
  if (normalized.includes("auto mode on")) return "auto";
  if (normalized.includes("ask before edits on") || normalized.includes("manual mode on"))
    return "default";
  if (normalized.includes("don't ask on") || normalized.includes("dont ask on")) return "dontAsk";
  return undefined;
}

/** The `exec` surface the thinking-display probe needs, so it can be tested without a backend. */
export type ProbeExec = (args: string[], stdin?: string, timeoutMs?: number) => Promise<ExecOutput>;

/**
 * The argv used to detect thinking-flag support.
 *
 * It carries the *real* `--thinking adaptive` alongside a deliberately invalid
 * `--thinking-display` value, so one probe validates both flags the launch
 * command will pass. `--version` keeps it off the API path.
 */
export function thinkingDisplayProbeArgs(claudeCommand: string): string[] {
  return [
    claudeCommand,
    ...THINKING_MODE_ARGS,
    THINKING_DISPLAY_FLAG,
    THINKING_DISPLAY_PROBE_VALUE,
    "--version",
  ];
}

/**
 * Whether a probe result means the CLI understands both thinking flags.
 *
 * Unlike `--effort`, the thinking flags are hidden from `--help`, so the
 * helpText check used elsewhere would report "unsupported" on every CLI.
 * Commander validates a *known* option's argument before doing anything else
 * and exits non-zero naming the flag, so an argument-validation failure that
 * names `--thinking-display` is the signal that both flags parsed. A CLI that
 * has never heard of either option reports `unknown option` (and would name
 * `--thinking` first), and one that ignores unknown options on the `--version`
 * path exits 0; both are read as unsupported.
 */
export function thinkingDisplayProbeIndicatesSupport(probe: ExecOutput): boolean {
  const output = `${probe.stdout}\n${probe.stderr}`;
  return (
    probe.status !== 0 &&
    output.includes(THINKING_DISPLAY_FLAG) &&
    // A future CLI that rejects an unknown option here would also name the
    // flag; only an argument-validation failure means it is supported.
    !output.toLowerCase().includes("unknown option")
  );
}

/**
 * Run the probe, failing closed. Any spawn-level failure, timeout or
 * unrecognised output launches Claude the way it was launched before the
 * thinking flags existed, which is always safe.
 */
export async function probeThinkingDisplaySupport(
  exec: ProbeExec,
  claudeCommand: string,
): Promise<boolean> {
  try {
    const probe = await exec(
      thinkingDisplayProbeArgs(claudeCommand),
      undefined,
      THINKING_DISPLAY_PROBE_TIMEOUT_MS,
    );
    return thinkingDisplayProbeIndicatesSupport(probe);
  } catch (error) {
    log.warn("cli.thinking-display-probe-failed", { error: formatLogError(error) });
    return false;
  }
}
