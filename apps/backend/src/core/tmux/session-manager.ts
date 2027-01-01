import {
  PLAN_MODE_GUARD_FILES,
  TmuxSubmitHeldByPlanModeError,
  tmuxTabPreventsPlanMode,
} from "./plan-mode.js";
import { CLAUDE_NO_PLAN_MODE_ARG } from "@orkestrator/protocol/terminal-agent-launch";
import { createHash } from "node:crypto";
import { reviewTailLine } from "./review-tail.js";
import {
  localEnvironmentIsolationEnv,
  environmentIsolationShellPrefix,
} from "../environments/index.js";
import {
  claudeTmuxEvent,
  tmuxAgentUsageEvent,
  tmuxPromptClearedEvent,
  tmuxPromptDetectedEvent,
} from "@orkestrator/protocol/contract/domains/events";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { CLAUDE_PINNED_RUNTIME_ENV } from "@orkestrator/protocol/terminal-agent-launch";
import * as shared from "./shared.js";
import { claudeCliReasoningSelection } from "@orkestrator/protocol/claude-model-catalog";
import { assertAgentToolPresent } from "../agent-tool-missing.js";
import { readClaudeDefaultModel } from "../claude-default-model.js";
import { storedCompactionNotes } from "../native-agent/index.js";
import { withNotesFrame, type NotesStorage } from "../terminal-project-notes.js";
import { LOW_PRIORITY_SHELL_PREFIX } from "../process-priority.js";
import * as hooks from "./hooks.js";
import { TmuxProjectNotes } from "./project-notes.js";
import { stopFailureCause } from "./stop-failure.js";
import {
  AsyncMutex,
  COMMAND_AFTER_IDLE_SETTLE_MS,
  COMMAND_IDLE_TIMEOUT_MS,
  COMMAND_NO_HOOK_SETTLE_MS,
  FAST_MODE_POLL_MS,
  FAST_MODE_SWITCH_TIMEOUT_MS,
  FAST_MODE_TMUX_OPTION,
  LIVENESS_CHECK_EVERY_TICKS,
  TMUX_DISCOVERY_MAX_INTERVAL_MS,
  TMUX_DISCOVERY_MIN_INTERVAL_MS,
  TMUX_IDLE_AFTER_QUIET_TICKS,
  TMUX_IDLE_LIVENESS_CHECK_EVERY_TICKS,
  TMUX_IDLE_POLL_INTERVAL_MS,
  TMUX_SIGNALLED_IDLE_INTERVAL_MS,
  TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS,
  PERMISSION_MODE_POLL_MS,
  PERMISSION_MODE_SWITCH_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  THINKING_DISPLAY_FLAG,
  THINKING_DISPLAY_VALUE,
  THINKING_MODE_ARGS,
  TMUX_BUSY_OBSERVATION_INTERVAL_MS,
  TMUX_OBSERVATION_INTERVAL_MS,
  TranscriptTaskTracker,
  agentMcpConfigJson,
  agentToolConnectionTarget,
  delay,
  existsSync,
  confirmTmuxSessionGone,
  isTmuxContainerGoneMessage,
  isTmuxServerExitedMessage,
  parseTmuxAgentObservation,
  parseTmuxSelectionPrompt,
  parseTmuxSessionNames,
  path,
  randomBytes,
  randomUUID,
  runtimeRootPrefixForContext,
  selectReapableTmuxSessions,
  sendInteractiveData,
  shellArg,
  tmuxSelectionPromptFingerprint,
  tmuxSessionName,
} from "./shared.js";
import { recurringWorkMetrics, type RecurringWorkMetrics } from "../recurring/index.js";
import { TmuxBackend } from "./backend.js";
import { TmuxSubmitHeldByDraftError } from "./draft-hold.js";
import { TmuxTranscriptReader, type TmuxTranscriptPage } from "./transcript-reader.js";
import type { TerminalRuntime } from "../terminals/index.js";
import {
  TMUX_INFO_EVENT_LIMIT,
  TranscriptTail,
  boundedInfoEventMessage,
  drainPending,
  drainTimeouts,
  encodeCwd,
  ensureSessionDirs,
  findTranscriptPath,
  listPendingBlocking,
  localClaudeHome,
  permissionModeFromPane,
  permissionModeFromTranscriptLine,
  preToolUseResponse,
  probeThinkingDisplaySupport,
  replyToHook,
  requestHookHold,
  sessionHookPaths,
  uninstallWorkspaceHooks,
  workspaceHookPaths,
} from "./hooks.js";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
type CommandContext = shared.CommandContext;

export function localClaudeAccountPrefix(accountDirectory: string | undefined): string {
  return accountDirectory
    ? `unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY; export CLAUDE_CONFIG_DIR=${shellArg(accountDirectory)}; `
    : "";
}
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
type WorkspaceHookPaths = hooks.WorkspaceHookPaths;
type PendingHookEvent = hooks.PendingHookEvent;
type TmuxStatus = hooks.TmuxStatus;
type ProbeExec = hooks.ProbeExec;
export type SessionManagerTmuxLayerTypes = [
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
  WorkspaceHookPaths,
  PendingHookEvent,
  TmuxStatus,
  ProbeExec,
  TranscriptTail,
];
/**
 * Timing seams for one session. Production waits on the real clock; tests
 * inject them to step poll ticks or to reach a command deadline without
 * sleeping through it.
 */
export type TmuxSessionTimingOptions = {
  /** Waits until the poll loop's next tick is due. */
  pollTick?: (intervalMs: number) => Promise<void>;
  /** Clock read by startup readiness and slash-command deadlines. */
  now?: () => number;
  /** Pause before startup readiness and between deadline checks. */
  sleep?: (delayMs: number) => Promise<void>;
  /** Recorder the poll loop's ticks report into; tests isolate one. */
  metrics?: RecurringWorkMetrics;
};

const log = createLogger("tmux");

/** Claude's commands that start an empty conversation in the same pane. */
const CLEARING_COMMAND = /^\/(?:clear|new|reset)(?:\s|$)/;

/** Upper bound on stop() waiting for input already in flight. */
const INPUT_DRAIN_TIMEOUT_MS = 10_000;

export class TmuxSession {
  private readonly pollLogScope: string;
  readonly sessionId: string;
  readonly tmuxSession: string;
  readonly workspaceHookPaths: WorkspaceHookPaths;
  readonly sessionHookPaths: SessionHookPaths;
  readonly claudeHome: string;
  readonly workspace: string;
  readonly resumed: boolean;
  private firstPromptClaimed: boolean;
  /** What this conversation holds of the project's notes. */
  private readonly projectNotes: TmuxProjectNotes;
  private readonly tmuxCommand = "tmux";
  private claudeCommand: string;
  private readonly startedAtUnix: number;
  private pollLoopRunning = false;
  private stopRequested = false;
  private transcriptPath: string | undefined;
  /**
   * The transcript's tail, pages and the task list derived from it. The backend
   * owns the list so the renderer never re-derives it, and so a tab that was not
   * mounted while tasks changed can rehydrate rather than replay.
   */
  private readonly transcript: TmuxTranscriptReader;
  private busy = false;
  private busyStartedAt: number | null = null;
  private readonly infoEvents: TmuxStatus["info_events"] = [];
  /**
   * A Stop hook is a turn boundary even when this backend did not observe the
   * matching UserPromptSubmit (for example, after a backend restart). The
   * durable PR-recheck arm in storage decides whether that boundary matters;
   * this process-local flag only deduplicates duplicate Stop hook files until
   * another prompt starts.
   */
  private stopCompletionObserved = false;
  private completionGeneration = 0;
  private permissionMode = "bypassPermissions";
  private fastMode: boolean | null = null;
  private readonly observationGeneration = randomUUID();
  private observation: TmuxAgentObservation = {
    generation: this.observationGeneration,
    revision: 0,
    observedAt: new Date(0).toISOString(),
    usage: [],
    prompt: null,
  };
  /** When the prompt in {@link observation} appeared; cleared with it. */
  private promptSince: string | undefined;
  private nextObservationAt = 0;
  /** Force the next scheduled capture to re-emit even if the pane is unchanged. */
  private forceNextObservation = false;
  private observationInFlight: Promise<void> | undefined;
  private readonly inputMutex = new AsyncMutex();
  /**
   * Set when this object stops owning its tab's tmux session. The tmux name is
   * derived from environment and tab only, so a replacement session reuses it;
   * every input path checks this flag so a retired object cannot type into
   * the replacement.
   */
  private retired = false;
  /** stop() is in progress; cleared again when the kill fails. */
  private stopping = false;
  /**
   * The backend's terminal runtime that recorded this session's account home
   * at launch. `stop()` has no command context, so the session keeps the owner
   * it recorded with to forget the home again.
   */
  private accountHomeOwner: TerminalRuntime | null = null;
  private readonly pollTick: (intervalMs: number) => Promise<void>;
  /** Ends the poll loop's current wait; set only while it waits. */
  private wakeLoop: (() => void) | undefined;
  /** A wake that arrived while the loop was not waiting. */
  private wakeRequested = false;
  /** The next read checks liveness whatever the cadence (the container stopped). */
  private livenessDueNow = false;
  private lastSnapshotStartedAt = Number.NEGATIVE_INFINITY;
  /** Fallback-discovery candidates whose head proved them another session's. */
  private readonly rejectedTranscripts = new Map<string, number>();
  /** The latest `has-session` answer and when it arrived; see {@link recentLiveness}. */
  private lastLiveness: { alive: boolean; at: number } | undefined;
  /**
   * The poll loop is in the hooked idle state: the container's doorbell is
   * confirmed and its tmux server rings it when a session closes, so a change
   * of liveness is read when it rings rather than on a timer. Cleared by every
   * ring and wake until the next read, and whenever the loop leaves the state.
   */
  private livenessWatched = false;
  private livenessEpoch = 0;
  private readonly now: () => number;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly metrics: RecurringWorkMetrics;

  constructor(
    readonly environmentId: string,
    readonly tabId: string,
    readonly backend: TmuxBackend,
    runtimeRootPrefix: string,
    resumeSessionId?: string,
    claudeCommand?: string,
    timing: TmuxSessionTimingOptions = {},
  ) {
    this.pollTick = timing.pollTick ?? ((intervalMs) => delay(intervalMs));
    this.now = timing.now ?? (() => Date.now());
    this.sleep = timing.sleep ?? ((delayMs) => delay(delayMs));
    this.metrics = timing.metrics ?? recurringWorkMetrics;
    this.resumed = resumeSessionId !== undefined;
    // A resumed provider session already has authoritative conversation state,
    // even if its transcript has not been discovered by this backend yet.
    this.firstPromptClaimed = this.resumed;
    this.sessionId = resumeSessionId ?? randomUUID();
    this.transcript = new TmuxTranscriptReader(backend, this.sessionId);
    this.tmuxSession = tmuxSessionName(environmentId, tabId);
    this.pollLogScope = `${randomUUID()}:${this.tmuxSession}`;
    this.workspace = backend.kind === "local" ? (backend.cwd ?? process.cwd()) : "/workspace";
    this.claudeHome = backend.kind === "local" ? localClaudeHome() : "/home/node/.claude";
    this.workspaceHookPaths = workspaceHookPaths(
      path.join(runtimeRootPrefix, environmentId),
      this.workspace,
    );
    this.sessionHookPaths = sessionHookPaths(this.workspaceHookPaths, this.sessionId);
    this.projectNotes = new TmuxProjectNotes(
      backend,
      this.sessionHookPaths.sessionDir,
      environmentId,
    );
    this.claudeCommand = claudeCommand ?? "claude";
    this.startedAtUnix = Math.max(0, Math.floor(Date.now() / 1000) - 5);
  }

  /** The `claude` the next launch runs: one installed since this tab was opened counts. */
  setClaudeCommand(claudeCommand: string): void {
    this.claudeCommand = claudeCommand;
  }

  status(running: boolean): TmuxStatus {
    return {
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      tmux_session: this.tmuxSession,
      running,
      transcript_path: this.transcriptPath ?? null,
      resumed: this.resumed,
      busy: this.busy,
      busy_started_at: this.busyStartedAt,
      permission_mode: this.permissionMode,
      fast_mode: this.fastMode,
      observation: this.observation,
      info_events: [...this.infoEvents],
    };
  }

  activityState(): "idle" | "working" | "waiting" {
    if (this.busy) return "working";
    return this.observation.prompt ? "waiting" : "idle";
  }

  /**
   * This tab's prompt while it waits on the user, and when that prompt first
   * appeared: a replaced prompt is a new request even on the same tab.
   */
  waitingPrompt(): { tabId: string; since: string } | undefined {
    if (this.activityState() !== "waiting" || !this.promptSince) return undefined;
    return { tabId: this.tabId, since: this.promptSince };
  }

  /** Atomically reserves this fresh session's first user prompt for naming. */
  claimFirstPromptForNaming(): boolean {
    if (this.firstPromptClaimed) return false;
    this.firstPromptClaimed = true;
    return true;
  }

  /**
   * `submit` for a prompt: it carries the project's notes when this
   * conversation does not hold the current ones. A slash command parses its
   * whole text, so it goes as it is and the next prompt carries them.
   *
   * `preventPlanMode`: no person sent it, so Claude may not enter plan mode on
   * the turn it starts (`plan-mode.ts`).
   */
  async submitWithProjectNotes(
    storage: NotesStorage,
    text: string,
    stillEligible?: () => boolean,
    options: { preventPlanMode?: boolean } = {},
  ): Promise<void> {
    // One lock over the question, the read and the send: a prompt sent
    // meanwhile waits its turn and finds the notes delivered.
    await this.inputMutex.runExclusive(async () => {
      const prompt = text.trim();
      const send = (framed: string) =>
        options.preventPlanMode
          ? this.submitGuardedUnlocked(framed, stillEligible)
          : this.submitTurnUnlocked(framed, stillEligible);
      if (!prompt || prompt.startsWith("/")) {
        await send(text);
        if (CLEARING_COMMAND.test(prompt)) await this.projectNotes.cleared();
        return;
      }
      const notes = await this.projectNotes.plan(storage);
      await send(notes.section ? withNotesFrame(text, notes.section) : text);
      await notes.sent();
    });
  }

  private async submitGuardedUnlocked(text: string, stillEligible?: () => boolean): Promise<void> {
    // The pane is the truth. One that cannot be read falls back to the mode
    // last seen in it or in the transcript.
    const pane = await this.capturePane().catch(() => "");
    if ((permissionModeFromPane(pane) ?? this.permissionMode) === "plan") {
      throw new TmuxSubmitHeldByPlanModeError();
    }
    if (stillEligible?.() === false) throw new TmuxSubmitHeldByDraftError();
    const armed = `${this.sessionHookPaths.sessionDir}/${PLAN_MODE_GUARD_FILES.armed}`;
    await this.backend.writePrivateFile(armed, "");
    try {
      await this.submitTurnUnlocked(text, stillEligible);
    } catch (error) {
      // Only a draft's refusal proves nothing was typed. After any other
      // failure the prompt may still start, and then it needs its guard.
      if (error instanceof TmuxSubmitHeldByDraftError) await this.backend.removeFile(armed);
      throw error;
    }
  }

  /**
   * `exactChecked`: the caller's snapshot already looked for the expected
   * file, so only the fallback search of fresh transcripts runs.
   */
  async discoverTranscriptPath(
    options: { exactChecked?: boolean } = {},
  ): Promise<string | undefined> {
    if (this.transcriptPath) return this.transcriptPath;
    const found = await findTranscriptPath(
      this.backend,
      this.claudeHome,
      this.workspace,
      this.sessionId,
      this.startedAtUnix,
      { skipExact: options.exactChecked === true, rejected: this.rejectedTranscripts },
    );
    if (found) this.transcriptPath = found;
    return found;
  }

  /** A bounded page of the transcript: its tail, or what comes before `before`. */
  async transcriptPage(context: CommandContext, before?: string): Promise<TmuxTranscriptPage> {
    const transcriptPath = await this.discoverTranscriptPath();
    if (!transcriptPath) {
      return before === undefined
        ? { lines: [], earlierCursor: null, permissionMode: this.permissionMode }
        : { lines: [], earlierCursor: null, expired: true };
    }
    const page = await this.transcript.readPage(transcriptPath, before, (line, stamped) =>
      this.publishTranscriptLine(context, line, stamped),
    );
    return { ...page, permissionMode: this.permissionMode };
  }

  /** The session's task list, for callers that want it without the transcript. */
  taskList(): TaskListSnapshot {
    return this.transcript.taskList();
  }

  private publishTranscriptLine(context: CommandContext, line: unknown, stamped: unknown): void {
    const permissionMode = permissionModeFromTranscriptLine(line);
    if (permissionMode) this.setPermissionMode(permissionMode, context);
    context.emit(claudeTmuxEvent, {
      kind: "transcript-line",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      line: stamped,
    });
  }

  pendingHooks(): Promise<PendingHookEvent[]> {
    return listPendingBlocking(this.backend, this.sessionHookPaths);
  }

  private openingPrompt?: Promise<boolean>;

  private openingDigest?: string;
  async openingPromptSubmitted(prompt: string): Promise<boolean> {
    if (this.openingDigest !== createHash("sha256").update(prompt).digest("hex")) return false;
    return (await this.openingPrompt) === true;
  }

  async startAfterHooksInstalled(
    context: CommandContext,
    initialPrompt: string | undefined,
    model: string | undefined,
    effort: string | undefined,
    fastMode: boolean | undefined,
  ): Promise<void> {
    // Opening-prompt evidence belongs to one start. A later start on this
    // object that does not launch tmux must not inherit an earlier delivery.
    this.openingDigest = undefined;
    this.openingPrompt = undefined;
    await ensureSessionDirs(this.backend, this.sessionHookPaths);

    const tmuxProbe = await this.backend.exec(["which", this.tmuxCommand]);
    if (tmuxProbe.status !== 0 || !tmuxProbe.stdout.trim()) {
      throw new Error(
        "tmux is not installed in this environment. For containers, rebuild the base image; for local, install tmux on the host.",
      );
    }

    const claudeCommand = await this.resolveClaudeCommand();
    // A container's `claude` comes with its image, so Settings has no button for it.
    if (this.backend.kind === "local") await assertAgentToolPresent("claude", claudeCommand);
    const claudeProbe = await this.backend.exec([claudeCommand, "--version"]);
    if (claudeProbe.status !== 0) throw new Error("claude CLI not found in this environment.");

    const help = await this.backend.exec([claudeCommand, "--help"]);
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (!helpText.includes("--session-id")) {
      throw new Error(
        "Installed claude CLI does not support --session-id. Upgrade to a newer Claude Code version, or switch to terminal/native mode.",
      );
    }
    if (this.resumed && !helpText.includes("--resume")) {
      throw new Error(
        "Installed claude CLI does not support --resume. Upgrade to a newer Claude Code version to use the resume-session feature.",
      );
    }

    const alive = await this.tmuxAlive();
    const launchedNew = !alive;
    const preserveResumedFastMode = this.resumed && fastMode === undefined;
    const requestedFastMode = fastMode ?? false;
    const launchFastMode = requestedFastMode && helpText.includes("--settings");
    if (launchedNew && requestedFastMode && !launchFastMode) {
      log.warn("cli.fast-mode-unsupported");
    }
    if (launchedNew) {
      let agentMcpConfigPath: string | undefined;
      try {
        if (context.agentTools && helpText.includes("--mcp-config")) {
          const environment = await context.storage.getEnvironment(this.environmentId);
          if (environment) {
            const connection = context.agentTools.connection(
              environment.id,
              environment.projectId,
              agentToolConnectionTarget(this.backend.kind),
              this.tabId,
              { credentialsDisabled: true },
            );
            agentMcpConfigPath = `${this.workspaceHookPaths.root}/agent-mcp.json`;
            await this.backend.writePrivateFile(agentMcpConfigPath, agentMcpConfigJson(connection));
          }
        }
        const thinkingDisplay = await probeThinkingDisplaySupport(
          (args, stdin, timeoutMs) => this.backend.exec(args, stdin, timeoutMs),
          claudeCommand,
        );
        // "Default" names the model the picker describes (`claudeLaunchModel`).
        // A resumed session given no model keeps the one it was running.
        const selected = model?.trim();
        const launchModel =
          selected === "default" || (!selected && !this.resumed)
            ? ((await readClaudeDefaultModel(context.storage, this.environmentId)) ?? model)
            : model;
        const claudeCmd = this.claudeLaunchCommand(
          claudeCommand,
          helpText,
          launchModel,
          effort,
          launchFastMode,
          thinkingDisplay,
          agentMcpConfigPath,
          await tmuxTabPreventsPlanMode(context.storage, this.environmentId, this.tabId),
        );
        const runtimePrefix =
          this.backend.kind === "container"
            ? ". /usr/local/bin/orkestrator-runtime-env.sh 2>/dev/null || true; " +
              "orkestrator_source_runtime_env 2>/dev/null || true; "
            : "";
        // A local tmux server keeps the environment it was first started
        // with, so the active Claude account is exported per session instead.
        const accountDirectory =
          this.backend.kind === "local"
            ? await context.runtime.tmux.localClaudeConfigDirectory(context)
            : undefined;
        const accountPrefix = localClaudeAccountPrefix(accountDirectory);
        const environment =
          this.backend.kind === "local"
            ? await context.storage.getEnvironment(this.environmentId)
            : undefined;
        const isolationPrefix = environmentIsolationShellPrefix(
          environment ? await localEnvironmentIsolationEnv(environment, context.storage) : {},
        );
        // The managed binary stays on its pin; see CLAUDE_PINNED_RUNTIME_ENV.
        const pinnedPrefix =
          this.backend.kind === "local" && claudeCommand.includes("/")
            ? `export ${Object.entries(CLAUDE_PINNED_RUNTIME_ENV)
                .map(([name, value]) => `${name}=${value}`)
                .join(" ")}; `
            : "";
        // Only this pane is lowered: the tmux server stays at normal priority, so
        // it keeps relaying input and output to every session.
        const priorityPrefix = this.backend.kind === "local" ? LOW_PRIORITY_SHELL_PREFIX : "";
        const wrapped = `${priorityPrefix}${runtimePrefix}${pinnedPrefix}${accountPrefix}${isolationPrefix}${claudeCmd}; echo '[claude exited]'; exec bash`;
        const out = await this.backend.exec([
          this.tmuxCommand,
          "new-session",
          "-d",
          "-s",
          this.tmuxSession,
          "-x",
          "200",
          "-y",
          "50",
          "sh",
          "-c",
          wrapped,
        ]);
        if (out.status !== 0) throw new Error(`tmux new-session failed: ${out.stderr}`);
        if (accountDirectory) {
          this.accountHomeOwner = context.runtime.terminals;
          this.accountHomeOwner.recordAccountHome(this.accountHomeKey(), accountDirectory);
        }
      } catch (error) {
        if (agentMcpConfigPath) {
          await this.backend.removeFile(agentMcpConfigPath).catch(() => undefined);
        }
        throw error;
      }
      await this.inputMutex.runExclusive(async () => {
        if (preserveResumedFastMode) {
          // A resume with no explicit one-shot choice must let Claude restore
          // the conversation's own speed instead of labelling it Normal before
          // the resumed process can report its state.
          this.fastMode = null;
          return;
        }
        this.fastMode = launchFastMode;
        await this.persistFastModeOptionWithRetry(launchFastMode).catch((error) => {
          log.warn("fast-mode.persist-failed", { error: formatLogError(error) });
        });
      });
    } else {
      await this.inputMutex.runExclusive(async () => {
        const persisted = await this.readFastModeOption();
        if (persisted !== null) {
          this.fastMode = persisted;
          return;
        }
        const snapshot = await this.capturePane().catch(() => "");
        const recovered = fastModeFromPane(snapshot);
        if (recovered !== undefined) this.fastMode = recovered;
        // If this process launched the session but the original metadata write
        // failed, its in-memory value is still authoritative enough to repair
        // the missing tmux option on a later attach. A fresh backend process
        // starts at null and therefore never invents a value here.
        if (this.fastMode !== null) {
          await this.persistFastModeOptionWithRetry(this.fastMode).catch((error) => {
            log.warn("fast-mode.repair-failed", { error: formatLogError(error) });
          });
        }
      });
    }

    this.spawnPollLoop(context);
    // Claude kept running without this backend: the notes may have changed.
    if (!launchedNew) void this.projectNotes.stage(context.storage);
    context.emit(claudeTmuxEvent, {
      kind: "started",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      observation_generation: this.observationGeneration,
      resumed: this.resumed,
      fast_mode: this.fastMode,
    });

    // A second client attaching to this stable tab must not submit the
    // bootstrap again. The backend call that actually launched tmux owns it.
    if (launchedNew && initialPrompt?.trim()) {
      this.openingDigest = createHash("sha256").update(initialPrompt).digest("hex");
      this.openingPrompt = this.sendInitialPromptWhenReady(
        initialPrompt,
        launchedNew,
        context.storage,
      )
        .then(() => {
          context.emit(claudeTmuxEvent, {
            kind: "initial-prompt-sent",
            tab_id: this.tabId,
            environment_id: this.environmentId,
            session_id: this.sessionId,
          });
          return true;
        })
        .catch((error) => {
          context.emit(claudeTmuxEvent, {
            kind: "warning",
            tab_id: this.tabId,
            environment_id: this.environmentId,
            message: `Failed to send initial prompt: ${error instanceof Error ? error.message : String(error)}`,
          });
          return false;
        });
    }
  }

  private async resolveClaudeCommand(): Promise<string> {
    if (this.claudeCommand.includes("/")) {
      const probe = await this.backend.exec(["test", "-x", this.claudeCommand]);
      if (probe.status === 0) return this.claudeCommand;
    }
    const which = await this.backend.exec(["which", "claude"]);
    const resolved = which.stdout.trim().split("\n")[0];
    return which.status === 0 && resolved ? resolved : this.claudeCommand;
  }

  private claudeLaunchCommand(
    claudeCommand: string,
    helpText: string,
    model: string | undefined,
    effort: string | undefined,
    fastMode: boolean,
    supportsThinkingDisplay: boolean,
    agentMcpConfigPath?: string,
    preventPlanMode = false,
  ): string {
    let command = shellArg(claudeCommand);
    const claudeReasoning = claudeCliReasoningSelection(effort?.trim());
    if (model?.trim()) command += ` --model ${shellArg(model)}`;
    if (claudeReasoning.effort) {
      if (helpText.includes("--effort")) {
        command += ` --effort ${shellArg(claudeReasoning.effort)}`;
      } else {
        log.warn("cli.effort-unsupported");
      }
    }
    if (fastMode || claudeReasoning.ultracode) {
      if (!helpText.includes("--settings")) {
        throw new Error("Installed claude CLI does not support --settings for Ultracode");
      }
      command += ` --settings ${shellArg(
        JSON.stringify({
          ...(fastMode ? { fastMode: true } : {}),
          ...(claudeReasoning.ultracode ? { ultracode: true } : {}),
        }),
      )}`;
    }
    // Opus 4.7 and newer default adaptive thinking display to "omitted", which
    // writes thinking blocks to the transcript with an empty `thinking` string
    // (signature only). Native Mode opts back into "summarized" through the
    // Agent SDK; do the same here so the tmux chat tab renders reasoning too.
    if (supportsThinkingDisplay) {
      command += ` ${THINKING_MODE_ARGS.join(" ")} ${THINKING_DISPLAY_FLAG} ${THINKING_DISPLAY_VALUE}`;
    }
    if (agentMcpConfigPath) {
      command += ` --mcp-config ${shellArg(agentMcpConfigPath)}`;
    }
    if (preventPlanMode) command += ` ${CLAUDE_NO_PLAN_MODE_ARG}`;
    command += " --dangerously-skip-permissions";
    command += this.resumed ? ` --resume ${this.sessionId}` : ` --session-id ${this.sessionId}`;
    return command;
  }

  private async sendInitialPromptWhenReady(
    prompt: string,
    launchedNew: boolean,
    storage: NotesStorage,
  ): Promise<void> {
    if (launchedNew) await this.sleep(800);
    await this.waitForTuiInputReady();
    // Sending refuses once this object is retired, so a session replaced
    // while Claude was starting never receives the old opening prompt.
    await this.submitWithProjectNotes(storage, prompt);
    // Hooks fire asynchronously; set busy immediately so status() is accurate before the hook lands.
    this.setBusyState(true);
  }

  private setBusyState(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.busyStartedAt = busy ? Date.now() : null;
  }

  private async waitForTuiInputReady(): Promise<void> {
    const deadline = this.now() + 10 * 60 * 1000;
    while (this.now() < deadline) {
      if (!(await this.tmuxAlive().catch(() => false))) {
        throw new Error("tmux session stopped before Claude was ready");
      }
      let snapshot: string;
      try {
        snapshot = await this.capturePane();
      } catch {
        await this.sleep(500);
        continue;
      }
      if (paneHasClaudeExited(snapshot))
        throw new Error("Claude exited before the initial prompt was sent");
      if (!paneHasSelectionPrompt(snapshot)) {
        if (!(await this.tmuxAlive().catch(() => false))) {
          throw new Error("tmux session stopped before Claude was ready");
        }
        return;
      }
      await this.sleep(500);
    }
    throw new Error("timed out waiting for Claude to leave its startup prompt");
  }

  private warnPollFailed(event: Parameters<typeof log.throttled>[1], error: unknown): void {
    log.throttled("warn", event, {
      scope: this.pollLogScope,
      error,
      fields: () => ({ error: formatLogError(error) }),
    });
  }

  /**
   * Ends the poll loop's current wait early: a hook doorbell rang, input wants
   * a pane read, or the container just stopped (`liveness`). The loop still
   * keeps its minimum gap between reads, so this can never poll faster than
   * the fast cadence.
   */
  wakePollLoop(options: { liveness?: boolean } = {}): void {
    if (options.liveness) {
      this.livenessDueNow = true;
      this.livenessEpoch++;
      this.lastLiveness = undefined;
    }
    // Whatever woke the loop may have changed liveness (a session-closed
    // ring, a stopped container): stop vouching for the last answer.
    this.livenessWatched = false;
    const wake = this.wakeLoop;
    if (wake) wake();
    else this.wakeRequested = true;
  }

  /** Waits for the tick or a wake, then keeps the minimum gap after a wake. */
  private async nextPollTick(
    intervalMs: number,
    minimumWakeMs = POLL_INTERVAL_MS,
  ): Promise<"timer" | "wake"> {
    let reason: "timer" | "wake" = "wake";
    if (this.wakeRequested) {
      this.wakeRequested = false;
    } else {
      reason = await new Promise<"timer" | "wake">((resolve) => {
        let settled = false;
        const finish = (why: "timer" | "wake") => {
          if (settled) return;
          settled = true;
          this.wakeLoop = undefined;
          resolve(why);
        };
        this.wakeLoop = () => finish("wake");
        this.pollTick(intervalMs).then(
          () => finish("timer"),
          () => finish("timer"),
        );
      });
    }
    if (reason === "wake" && !this.stopRequested) {
      const since = Date.now() - this.lastSnapshotStartedAt;
      if (since >= 0 && since < minimumWakeMs) await this.pollTick(minimumWakeMs - since);
    }
    return reason;
  }

  /** The transcript Claude writes for this session id; bound as soon as it exists. */
  expectedTranscriptPath(): string {
    return `${this.claudeHome}/projects/${encodeCwd(this.workspace)}/${this.sessionId}.jsonl`;
  }

  private spawnPollLoop(context: CommandContext): void {
    if (this.pollLoopRunning) return;
    this.pollLoopRunning = true;
    this.stopRequested = false;
    const emittedBlockingIds = new Set<string>();

    let tick = 0;
    let quietTicks = 0;
    let nextDiscoveryAt = 0;
    let discoveryInterval = TMUX_DISCOVERY_MIN_INTERVAL_MS;
    // The hook doorbell of this tab's container (`hook-signal.ts`).
    const containerId = this.backend.kind === "container" ? this.backend.containerId : undefined;
    const doorbell = containerId
      ? context.runtime?.tmux?.hookSignals?.attach(containerId, context, () =>
          this.wakePollLoop({ liveness: true }),
        )
      : undefined;
    /**
     * The container's tmux server rings the doorbell when a session closes
     * (`tmuxLifecycleRingArgs`). Until that is in place, or when it cannot be
     * (an old tmux, a failed exec), a signalled idle tab keeps the 2.5 s read
     * that also checks liveness. Armed once per loop, on the first signalled
     * tick (so inside a `tmux-tab-loop` attempt, and never for a doorbell
     * that is not confirmed); it is idempotent on the server.
     */
    // Widened: runTick sets it, which narrowing at the loop cannot see.
    let lifecycleRing = "unarmed" as "unarmed" | "armed" | "refused";
    let knownHookFiles = new Set<string>();
    // A running turn may be compacted at any time, so its hooks are kept the
    // newest notes. The turn itself is left alone.
    const stageNotes = () => void this.projectNotes.stage(context.storage);
    const stopFollowingNotes = storedCompactionNotes(context.storage)?.onChange(stageNotes);
    /** Rings counted when a safety read found a hook file no ring had announced. */
    let unannouncedAtRings: number | undefined;

    /**
     * One tick of the loop after its wait. `next` keeps the loop going;
     * `stop` ends it (the session stopped or was replaced).
     */
    const runTick = async ({
      idle,
      signalled,
      ringsBeforeWait,
      woke,
    }: {
      idle: boolean;
      signalled: boolean;
      ringsBeforeWait: number;
      woke: "timer" | "wake";
    }): Promise<"next" | "stop"> => {
      tick += 1;
      quietTicks += 1;

      // Liveness and the pane ride in the same round trip as the hook
      // listing: in a container each was its own `docker exec`.
      const livenessEvery = idle
        ? TMUX_IDLE_LIVENESS_CHECK_EVERY_TICKS
        : LIVENESS_CHECK_EVERY_TICKS;
      const livenessDue = signalled || this.livenessDueNow || tick % livenessEvery === 0;
      this.livenessDueNow = false;
      const observationDue =
        !this.observationInFlight && (signalled || Date.now() >= this.nextObservationAt);
      const forceEmit = observationDue && this.forceNextObservation;
      if (observationDue) {
        this.nextObservationAt =
          Date.now() +
          (this.busy ? TMUX_BUSY_OBSERVATION_INTERVAL_MS : TMUX_OBSERVATION_INTERVAL_MS);
        this.forceNextObservation = false;
      }
      const nonce = observationDue ? randomBytes(12).toString("hex") : undefined;

      if (signalled && lifecycleRing === "unarmed") {
        lifecycleRing = "refused";
        try {
          const out = await this.backend.exec(
            hooks.tmuxLifecycleRingArgs(this.tmuxCommand),
            undefined,
            10_000,
          );
          if (out.status === 0) lifecycleRing = "armed";
        } catch {
          // Refused: this loop keeps the 2.5 s read.
        }
      }

      const livenessEpoch = this.livenessEpoch;
      let snapshot: TmuxPollSnapshot | undefined;
      this.lastSnapshotStartedAt = Date.now();
      const tailEpoch = this.transcript.tailEpoch;
      const tailPath = this.transcript.tailFilePath;
      try {
        snapshot = await this.backend.pollSnapshot(this.sessionHookPaths, tailPath, {
          ...(tailPath ? {} : { candidatePath: this.expectedTranscriptPath() }),
          tmux: {
            command: this.tmuxCommand,
            session: this.tmuxSession,
            liveness: livenessDue,
            pane: observationDue,
          },
          ...(nonce ? { nonce } : {}),
        });
        log.recovered("poll.snapshot-failed", this.pollLogScope);
      } catch (error) {
        this.warnPollFailed("poll.snapshot-failed", error);
      }

      if (snapshot && !this.transcript.tailFilePath && typeof snapshot.candidateSize === "number") {
        this.transcriptPath ??= this.expectedTranscriptPath();
        this.transcript.bindTail(this.transcriptPath);
        if (this.transcriptPath === this.expectedTranscriptPath()) {
          snapshot.transcriptSize = snapshot.candidateSize;
        }
      }

      // The fallback search for a transcript Claude did not name after this
      // session id, on its backoff. The expected file is in every snapshot,
      // so a tab it binds never searches. A transcript found here is
      // tailed from the next tick.
      if (!this.transcript.tailFilePath && Date.now() >= nextDiscoveryAt) {
        try {
          const transcriptPath = await this.discoverTranscriptPath({ exactChecked: true });
          if (transcriptPath) this.transcript.bindTail(transcriptPath);
          log.recovered("poll.discovery-failed", this.pollLogScope);
        } catch (error) {
          this.warnPollFailed("poll.discovery-failed", error);
        }
        nextDiscoveryAt = Date.now() + discoveryInterval;
        discoveryInterval = Math.min(discoveryInterval * 2, TMUX_DISCOVERY_MAX_INTERVAL_MS);
      }

      if (snapshot) {
        const names = [...snapshot.pending, ...snapshot.timeouts];
        const fresh = names.some((name) => !knownHookFiles.has(name));
        knownHookFiles = new Set(names);
        if (doorbell) {
          // Judged a read later, so a ring still in flight is not a miss.
          if (unannouncedAtRings !== undefined && doorbell.rings() === unannouncedAtRings) {
            doorbell.missed();
          }
          unannouncedAtRings =
            fresh && signalled && woke === "timer" && doorbell.rings() === ringsBeforeWait
              ? doorbell.rings()
              : undefined;
        }
        if (names.length > 0) {
          quietTicks = 0;
          nextDiscoveryAt = 0;
          discoveryInterval = TMUX_DISCOVERY_MIN_INTERVAL_MS;
        }
        try {
          const events = await drainPending(
            this.backend,
            this.sessionHookPaths,
            snapshot.pending,
            emittedBlockingIds,
          );
          for (const event of events) this.emitHook(context, event);
          log.recovered("poll.drain-pending-failed", this.pollLogScope);
        } catch (error) {
          this.warnPollFailed("poll.drain-pending-failed", error);
        }

        try {
          const timeouts = await drainTimeouts(
            this.backend,
            this.sessionHookPaths,
            snapshot.timeouts,
          );
          for (const timeout of timeouts) {
            emittedBlockingIds.delete(timeout.id);
            context.emit(claudeTmuxEvent, {
              kind: "hook-timed-out",
              tab_id: this.tabId,
              environment_id: this.environmentId,
              session_id: this.sessionId,
              event_kind: timeout.kind,
              event_id: timeout.id,
            });
          }
          log.recovered("poll.drain-timeouts-failed", this.pollLogScope);
        } catch (error) {
          this.warnPollFailed("poll.drain-timeouts-failed", error);
        }

        if (this.transcript.tailFilePath) {
          try {
            const lines = await this.transcript.drainTail(
              (line, stamped) => this.publishTranscriptLine(context, line, stamped),
              snapshot.transcriptSize,
              tailEpoch,
            );
            if (lines > 0) quietTicks = 0;
            log.recovered("poll.tail-failed", this.pollLogScope);
          } catch (error) {
            this.warnPollFailed("poll.tail-failed", error);
          }
        }
      }

      if (observationDue) {
        // A snapshot that did not carry the pane (it failed) costs the
        // separate capture it always did.
        this.startObservation(context, forceEmit, snapshot?.pane);
      }

      if (!livenessDue) return "next";
      // A ring withdraws cached presence. A negative observation can still
      // trigger a fresh, session-specific confirmation under the install lock.
      const alive = snapshot?.alive ?? (await this.tmuxAlive().catch(() => false));
      if (snapshot?.alive !== undefined && livenessEpoch === this.livenessEpoch) {
        this.lastLiveness = { alive, at: this.now() };
      }
      if (!alive) {
        let removed = false;
        const sessions = context.runtime.tmux.sessions;
        await sessions.installLock(this.environmentId).runExclusive(async () => {
          if (this.stopRequested || sessions.get(this.environmentId, this.tabId) !== this) return;
          // A probe that could not run says nothing about the session: keep it,
          // and ask again on the next liveness read.
          if (!(await this.confirmedGone().catch(() => false))) return;
          if (this.stopRequested) return;
          removed = sessions.removeIfSame(this.environmentId, this.tabId, this);
          if (!removed) return;
          this.accountHomeOwner?.forgetAccountHome(this.accountHomeKey());
          this.setBusyState(false);
          await this.backend.removeDir(this.sessionHookPaths.sessionDir).catch(() => undefined);
          if (sessions.sessionsInEnvironment(this.environmentId) === 0) {
            await uninstallWorkspaceHooks(this.backend, this.workspaceHookPaths).catch((error) => {
              log.warn("hooks.uninstall-failed", { error: formatLogError(error) });
            });
          }
        });
        if (!removed) {
          return this.stopRequested || sessions.get(this.environmentId, this.tabId) !== this
            ? "stop"
            : "next";
        }
        context.emit(claudeTmuxEvent, {
          kind: "stopped",
          tab_id: this.tabId,
          environment_id: this.environmentId,
        });
        await context.runtime.tmux.persistEnvironmentActivity(context, this.environmentId);
        return "stop";
      }
      return "next";
    };

    void (async () => {
      try {
        while (!this.stopRequested) {
          const idle = !this.busy && quietTicks >= TMUX_IDLE_AFTER_QUIET_TICKS;
          // With a working doorbell an idle tab reads only when a hook rings,
          // and otherwise on the slow safety read below.
          const signalled = idle && doorbell?.confirmed() === true;
          // Past the first prompt (the transcript is bound) a closing session
          // and every hook ring, so the read is only the safety read (L-2).
          // Before it, a startup prompt can appear with no hook to announce it.
          const hooked =
            signalled &&
            lifecycleRing === "armed" &&
            !!this.transcript.tailFilePath &&
            this.lastLiveness?.alive === true &&
            !this.livenessDueNow;
          // Mail presence takes the last answer in this state; any ring or wake
          // during the wait clears it again (`wakePollLoop`).
          this.livenessWatched = hooked && this.lastLiveness?.alive === true;
          const ringsBeforeWait = doorbell?.rings() ?? 0;
          const woke = await this.nextPollTick(
            hooked
              ? TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS
              : signalled
                ? TMUX_SIGNALLED_IDLE_INTERVAL_MS
                : idle
                  ? TMUX_IDLE_POLL_INTERVAL_MS
                  : POLL_INTERVAL_MS,
            idle ? TMUX_IDLE_POLL_INTERVAL_MS : POLL_INTERVAL_MS,
          );
          this.livenessWatched = false;
          if (this.stopRequested) break;
          // One tick of this tab's loop is one `tmux-tab-loop` attempt: the
          // snapshot's `docker exec` or tmux spawn, the transcript search, the
          // hook drains and the pane observation it starts are charged to it
          // (#2131).
          const next = await this.metrics.observe("tmux-tab-loop", async (span) => {
            const outcome = await runTick({ idle, signalled, ringsBeforeWait, woke });
            // A tick that found hook files or transcript lines changed something.
            if (quietTicks === 0) span.changed();
            else span.unchanged();
            return outcome;
          });
          if (next === "stop") break;
        }
      } finally {
        this.pollLoopRunning = false;
        this.wakeLoop = undefined;
        this.livenessWatched = false;
        doorbell?.release();
        stopFollowingNotes?.();
      }
    })();
  }

  /**
   * One pane observation, off the loop. `pane` is a capture the snapshot
   * already took (null when it failed); undefined captures here.
   */
  private startObservation(
    context: CommandContext,
    forceEmit: boolean,
    pane?: string | null,
  ): void {
    const observation = (
      pane === null
        ? Promise.reject(new Error("tmux capture-pane failed"))
        : this.refreshObservation(context, forceEmit, pane)
    )
      .catch((error) => {
        if (forceEmit) {
          this.forceNextObservation = true;
          this.nextObservationAt = 0;
        }
        // Pane contents are sensitive. Report only the error class.
        log.warn("pane.observe-failed", {
          error: formatLogError(error, { message: false }),
        });
      })
      .finally(() => {
        if (this.observationInFlight === observation) {
          this.observationInFlight = undefined;
        }
      });
    this.observationInFlight = observation;
  }

  private async refreshObservation(
    context: CommandContext,
    forceEmit = false,
    captured?: string,
  ): Promise<void> {
    const pane = captured ?? (await this.capturePane());
    const next = {
      ...parseTmuxAgentObservation(pane, this.observation.revision + 1, new Date().toISOString()),
      generation: this.observationGeneration,
    };
    const promptChanged = JSON.stringify(next.prompt) !== JSON.stringify(this.observation.prompt);
    const usageChanged = JSON.stringify(next.usage) !== JSON.stringify(this.observation.usage);
    if (!forceEmit && !promptChanged && !usageChanged) return;

    const previousPrompt = this.observation.prompt;
    this.observation = next;
    if (promptChanged) this.promptSince = next.prompt ? next.observedAt : undefined;
    context.emit(claudeTmuxEvent, {
      kind: "observation",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      observation: next,
    });
    if (usageChanged) {
      context.emit(tmuxAgentUsageEvent, {
        tab_id: this.tabId,
        environment_id: this.environmentId,
        session_id: this.sessionId,
        revision: next.revision,
        observed_at: next.observedAt,
        usage: next.usage,
      });
    }
    if (promptChanged) {
      const observed = {
        tab_id: this.tabId,
        environment_id: this.environmentId,
        session_id: this.sessionId,
        revision: next.revision,
        observed_at: next.observedAt,
      };
      if (next.prompt) context.emit(tmuxPromptDetectedEvent, { ...observed, prompt: next.prompt });
      else context.emit(tmuxPromptClearedEvent, { ...observed, previous_prompt: previousPrompt });
    }
    await context.runtime.tmux.persistEnvironmentActivity(context, this.environmentId);
  }

  private emitHook(context: CommandContext, event: PendingHookEvent): void {
    this.updateBusyFromHookKind(event, context);
    if (event.kind === "Stop" || event.kind === "StopFailure") {
      this.scheduleCompletionNotification(context);
    }
    let emittedPayload = event.payload;
    if (event.kind === "Notification" || event.kind === "Stop" || event.kind === "StopFailure") {
      const payload =
        event.payload && typeof event.payload === "object"
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const rawMessage =
        typeof payload?.message === "string"
          ? payload.message
          : event.kind === "StopFailure"
            ? typeof payload?.last_assistant_message === "string"
              ? payload.last_assistant_message
              : "Claude's turn failed with an error"
            : event.kind === "Stop"
              ? "Claude finished responding"
              : "Claude sent a notification";
      const message = boundedInfoEventMessage(rawMessage);
      // Bound the message the subscribers get too. Retaining a trimmed copy
      // while broadcasting the original would move the cost rather than remove
      // it: the payload is fanned out to every SSE listener.
      if (payload && event.kind === "StopFailure") {
        emittedPayload = { ...payload, message, last_assistant_message: message };
      } else if (payload && typeof payload.message === "string") {
        emittedPayload = { ...payload, message };
      }
      const duplicateIndex = this.infoEvents.findIndex(
        (entry) => entry.id === event.id && entry.kind === event.kind,
      );
      if (duplicateIndex >= 0) this.infoEvents.splice(duplicateIndex, 1);
      this.infoEvents.push({
        id: event.id,
        kind: event.kind,
        message,
        receivedAt: new Date(event.requestedAt ?? Date.now()).toISOString(),
      });
      if (this.infoEvents.length > TMUX_INFO_EVENT_LIMIT) {
        this.infoEvents.splice(0, this.infoEvents.length - TMUX_INFO_EVENT_LIMIT);
      }
    }
    this.emitHookFrame(context, event, emittedPayload);
  }

  private emitHookFrame(context: CommandContext, event: PendingHookEvent, payload: unknown): void {
    context.emit(claudeTmuxEvent, {
      kind: "hook",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      event_id: event.id,
      event_kind: event.kind,
      payload,
      requested_at: event.requestedAt,
      expires_at: event.expiresAt,
      ...(event.hold ? { hold: event.hold } : {}),
    });
  }

  private updateBusyFromHookKind(event: PendingHookEvent, context: CommandContext): void {
    const { kind } = event;
    const previous = this.busy;
    if (kind === "UserPromptSubmit") {
      this.setBusyState(true);
      this.completionGeneration += 1;
      this.stopCompletionObserved = false;
    }
    if (kind === "Stop" || kind === "StopFailure") this.setBusyState(false);
    // Do not make the stdout/hook loop wait for storage; the next observation
    // also reconciles this source if the write fails.
    const tmux = context.runtime.tmux;
    if (kind === "Stop") {
      void tmux.noteTurnFinished(context, this.environmentId, this.tabId);
    } else if (kind === "StopFailure") {
      void tmux
        .noteTurnFailed(
          context,
          this.environmentId,
          `claude-tmux:${this.sessionId}:${event.id}`,
          this.tabId,
          stopFailureCause(event.payload),
        )
        .catch((error: unknown) => {
          log.warn("turn.failure-record-failed", {
            environmentId: this.environmentId,
            error: formatLogError(error, { message: false }),
          });
        });
    } else if (previous !== this.busy) {
      void tmux.persistEnvironmentActivity(context, this.environmentId);
    }
  }

  private scheduleCompletionNotification(context: CommandContext): void {
    if (this.stopCompletionObserved) return;
    this.stopCompletionObserved = true;
    const generation = this.completionGeneration;

    const notification = (async () => {
      // Storage is authoritative. In particular, a Stop seen immediately after
      // re-attaching to an existing tmux session is a completion only when the
      // durable Resolve-conflicts intent is still armed. Conversely an
      // unarmed startup Stop must not manufacture work for the PR monitor.
      const environment = await context.storage.getEnvironment(this.environmentId);
      if (!environment?.prRecheckAfterAgentCompletionArmedAt) return;
      await context.notifyAgentTurnCompleted?.(this.environmentId);
    })();
    void notification.catch((error) => {
      // Keep the durable arm intact and permit a later Stop to retry delivery.
      // The hook has already been emitted to the renderer, so this failure is
      // deliberately confined to the reconciliation side effect.
      if (this.completionGeneration === generation) {
        this.stopCompletionObserved = false;
      }
      log.warn("pr-refresh.schedule-failed", {
        environmentId: this.environmentId,
        error: formatLogError(error),
      });
    });
  }

  private async probeTmuxAlive(): Promise<boolean> {
    const out = await this.backend.exec([this.tmuxCommand, "has-session", "-t", this.tmuxSession]);
    return out.status === 0;
  }

  /**
   * Whether the session is shown to have ended, which the poll loop needs
   * before it drops the hooks and the session's attribution. The server
   * saying the session is missing (`can't find session`, or `no current
   * target` when it was the last one and `exit-empty off` kept the server up),
   * a server that exited and a container that stopped are each proof. A
   * missing socket file is not: a live server whose file was deleted gives the
   * same error, so that answer takes the process census of every other cleanup
   * ({@link confirmTmuxSessionGone}). A timeout or any other failure proves
   * nothing.
   */
  private async confirmedGone(): Promise<boolean> {
    const out = await this.backend.exec([this.tmuxCommand, "has-session", "-t", this.tmuxSession]);
    if (out.status === 0) return false;
    if (isTmuxServerExitedMessage(out.stderr)) return true;
    if (this.backend.kind === "container" && isTmuxContainerGoneMessage(out.stderr)) return true;
    return confirmTmuxSessionGone(out.stderr, (args) => this.backend.exec(args));
  }

  async tmuxAlive(): Promise<boolean> {
    let alive = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = this.livenessEpoch;
      alive = await this.probeTmuxAlive();
      if (epoch !== this.livenessEpoch) continue;
      this.lastLiveness = { alive, at: this.now() };
      return alive;
    }
    // A ring can belong to any tab. Return the direct observation, but leave
    // presence uncached and let the poll loop reconcile the overlapping wake.
    return alive;
  }

  /**
   * The latest liveness answer, usually the poll loop's own check, when it is
   * no older than `maxAgeMs`; otherwise `undefined` and the caller probes. A
   * failed probe records nothing, so it never stands in for an answer.
   *
   * While the loop sleeps in the hooked idle state its last `alive` answer
   * stands at any age: a session that closes rings the doorbell, which wakes
   * the loop and withdraws it ({@link wakePollLoop}), and a stopped container
   * wakes it the same way (`containerEnded`).
   */
  recentLiveness(maxAgeMs: number): boolean | undefined {
    const last = this.lastLiveness;
    if (!last) return undefined;
    if (this.now() - last.at <= maxAgeMs) return last.alive;
    return this.livenessWatched && last.alive ? true : undefined;
  }

  /**
   * `stillEligible`, when given, is asked again after the buffer has loaded
   * and immediately before the paste: loading awaits a tmux process, and a
   * person can return to the tab's draft in that time. A refusal deletes the
   * loaded buffer and throws {@link TmuxSubmitHeldByDraftError} before any
   * key reaches the pane.
   */
  private async sendTextUnlocked(text: string, stillEligible?: () => boolean): Promise<void> {
    if (!text) return;
    this.assertOwner();
    const bufferName = `claude-tmux-input-${this.tmuxSession}`;
    const load = await this.backend.exec(
      [this.tmuxCommand, "load-buffer", "-b", bufferName, "-"],
      text,
    );
    if (load.status !== 0) throw new Error(load.stderr || "tmux load-buffer failed");
    if (stillEligible?.() === false) {
      // Best effort: a buffer left behind is overwritten by the next load
      // under the same name and never pasted on its own.
      await this.backend
        .exec([this.tmuxCommand, "delete-buffer", "-b", bufferName])
        .catch(() => undefined);
      throw new TmuxSubmitHeldByDraftError();
    }
    const paste = await this.backend.exec([
      this.tmuxCommand,
      "paste-buffer",
      "-p",
      "-d",
      "-b",
      bufferName,
      "-t",
      this.tmuxSession,
    ]);
    if (paste.status !== 0) throw new Error(paste.stderr || "tmux paste-buffer failed");
  }

  async sendText(text: string): Promise<void> {
    await this.inputMutex.runExclusive(() => this.sendTextUnlocked(text));
  }

  /**
   * Schedule an authoritative pane read immediately after input. The renderer
   * may hide an answered prompt optimistically, but this forced emission makes
   * the backend restore it if Claude did not actually accept the keys.
   */
  async sendKeysAndRefresh(keys: string[]): Promise<void> {
    await this.sendKeys(keys);
    this.forceNextObservation = true;
    this.nextObservationAt = 0;
    this.wakePollLoop();
  }

  private async sendLiteralUnlocked(text: string): Promise<void> {
    this.assertOwner();
    if (!text) return;
    const out = await this.backend.exec([
      this.tmuxCommand,
      "send-keys",
      "-t",
      this.tmuxSession,
      "-l",
      text,
    ]);
    if (out.status !== 0) throw new Error(out.stderr || "tmux send-keys failed");
  }

  async sendLiteral(text: string): Promise<void> {
    await this.inputMutex.runExclusive(() => this.sendLiteralUnlocked(text));
  }

  private async sendKeysUnlocked(keys: string[]): Promise<void> {
    this.assertOwner();
    const out = await this.backend.exec([
      this.tmuxCommand,
      "send-keys",
      "-t",
      this.tmuxSession,
      "--",
      ...keys,
    ]);
    if (out.status !== 0) throw new Error(out.stderr || "tmux send-keys failed");
  }

  async sendKeys(keys: string[]): Promise<void> {
    await this.inputMutex.runExclusive(() => this.sendKeysUnlocked(keys));
  }

  async answerSelectionPrompt(input: {
    expectedGeneration: string;
    expectedRevision: number;
    expectedPromptFingerprint: string;
    optionIndex: number;
  }): Promise<void> {
    await this.inputMutex.runExclusive(async () => {
      const markPromptForRefresh = (): void => {
        this.forceNextObservation = true;
        this.nextObservationAt = 0;
      };
      const observedPrompt = this.observation.prompt;
      if (
        input.expectedGeneration !== this.observationGeneration ||
        input.expectedRevision !== this.observation.revision ||
        !observedPrompt ||
        tmuxSelectionPromptFingerprint(observedPrompt) !== input.expectedPromptFingerprint
      ) {
        markPromptForRefresh();
        throw new Error("Selection prompt is no longer current");
      }

      // The observation can become stale between its SSE emission and this
      // command. Re-read the pane while holding the same mutex as every input
      // path so validation and key delivery form one serialized operation.
      const currentPrompt = parseTmuxSelectionPrompt(await this.capturePane());
      if (
        !currentPrompt ||
        tmuxSelectionPromptFingerprint(currentPrompt) !== input.expectedPromptFingerprint
      ) {
        markPromptForRefresh();
        throw new Error("Selection prompt is no longer current");
      }
      const option = currentPrompt.options[input.optionIndex];
      if (!option) {
        markPromptForRefresh();
        throw new Error("Selection prompt is no longer current");
      }

      let keys: string[];
      if (currentPrompt.inputMode === "number") {
        keys = option.number.toString().split("");
      } else if (currentPrompt.selectedOptionIndex === null) {
        keys = [
          ...Array.from({ length: currentPrompt.options.length }, () => "Up"),
          ...Array.from({ length: input.optionIndex }, () => "Down"),
          "Enter",
        ];
      } else {
        const delta = input.optionIndex - currentPrompt.selectedOptionIndex;
        const navKey = delta > 0 ? "Down" : "Up";
        keys = [...Array.from({ length: Math.abs(delta) }, () => navKey), "Enter"];
      }
      await this.sendKeysUnlocked(keys);
      this.forceNextObservation = true;
      this.nextObservationAt = 0;
      this.wakePollLoop();
    });
  }

  private async submitUnlocked(text: string, stillEligible?: () => boolean): Promise<void> {
    if (text) {
      await this.sendTextUnlocked(text, stillEligible);
      await delay(250);
    }
    await this.sendKeysUnlocked(["Enter"]);
  }

  /**
   * `stillEligible` lets a background submission (agent mail, a queued
   * prompt) yield to a person who returned to the tab's draft while it waited
   * for this input lock. It is asked under the lock before anything is typed,
   * and again after the paste buffer has loaded, just before the paste;
   * false throws {@link TmuxSubmitHeldByDraftError} with the pane untouched.
   */
  async submit(text: string, stillEligible?: () => boolean): Promise<void> {
    await this.inputMutex.runExclusive(() => this.submitTurnUnlocked(text, stillEligible));
  }

  private async submitTurnUnlocked(text: string, stillEligible?: () => boolean): Promise<void> {
    if (stillEligible?.() === false) throw new TmuxSubmitHeldByDraftError();
    await this.submitUnlocked(text, stillEligible);
    if (text.trim()) {
      // Hooks arrive asynchronously. Mark a submitted user turn busy before
      // releasing the input lock so a queued mode switch cannot run in the
      // gap between Enter and the UserPromptSubmit hook.
      this.setBusyState(true);
    }
  }

  async switchModel(model: string): Promise<void> {
    const trimmed = model.trim();
    if (!trimmed) throw new Error("model id cannot be empty");
    await this.inputMutex.runExclusive(async () => {
      await this.submitUnlocked(`/model ${trimmed}`);
      await this.waitForCommandIdle();
    });
  }

  async switchEffort(effort: string): Promise<void> {
    const trimmed = effort.trim();
    if (!trimmed) throw new Error("effort level cannot be empty");
    if (claudeCliReasoningSelection(trimmed).ultracode) {
      throw new Error("Ultracode can only be selected when starting a Claude terminal session");
    }
    await this.inputMutex.runExclusive(async () => {
      await this.submitUnlocked(`/effort ${trimmed}`);
      await this.waitForCommandIdle();
    });
  }

  async switchFastMode(fastMode: boolean, context: CommandContext): Promise<void> {
    await this.inputMutex.runExclusive(async () => {
      if (this.busy) throw new Error("Cannot switch Claude fast mode while a turn is running");
      const before = await this.capturePane();
      if (paneHasClaudeExited(before)) {
        throw new Error("Claude exited before fast mode could be changed");
      }
      if (paneHasSelectionPrompt(before)) {
        throw new Error("Finish the active Claude prompt before changing fast mode");
      }
      const recovered = fastModeFromPane(before);
      if (recovered !== undefined) {
        const recoveredChanged = this.fastMode !== recovered;
        this.fastMode = recovered;
        if (recoveredChanged) this.emitFastModeChanged(recovered, context);
        await this.persistFastModeOption(recovered);
        if (recovered === fastMode) return;
      }
      const command = `/fast ${fastMode ? "on" : "off"}`;
      await this.submitUnlocked(command);
      await this.waitForPaneFastMode(fastMode, before, command);
      this.fastMode = fastMode;
      this.emitFastModeChanged(fastMode, context);
      try {
        await this.persistFastModeOption(fastMode);
      } catch (error) {
        throw new Error(
          `Fast mode changed but its restart metadata could not be saved: ${String(error)}`,
        );
      }
    });
  }

  private emitFastModeChanged(fastMode: boolean, context: CommandContext): void {
    context.emit(claudeTmuxEvent, {
      kind: "fast-mode-changed",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      fast_mode: fastMode,
    });
  }

  private async readFastModeOption(): Promise<boolean | null> {
    const result = await this.backend.exec([
      this.tmuxCommand,
      "show-options",
      "-qv",
      "-t",
      this.tmuxSession,
      FAST_MODE_TMUX_OPTION,
    ]);
    if (result.status !== 0) return null;
    const value = result.stdout.trim();
    if (value === "1") return true;
    if (value === "0") return false;
    return null;
  }

  private async persistFastModeOption(fastMode: boolean): Promise<void> {
    const result = await this.backend.exec([
      this.tmuxCommand,
      "set-option",
      "-t",
      this.tmuxSession,
      FAST_MODE_TMUX_OPTION,
      fastMode ? "1" : "0",
    ]);
    if (result.status !== 0) {
      throw new Error(result.stderr || "tmux fast-mode metadata write failed");
    }
  }

  private async persistFastModeOptionWithRetry(fastMode: boolean): Promise<void> {
    try {
      await this.persistFastModeOption(fastMode);
    } catch {
      await delay(FAST_MODE_POLL_MS);
      await this.persistFastModeOption(fastMode);
    }
  }

  private async waitForPaneFastMode(
    target: boolean,
    initialSnapshot: string,
    command: string,
  ): Promise<void> {
    const deadline = this.now() + FAST_MODE_SWITCH_TIMEOUT_MS;
    while (this.now() < deadline) {
      const snapshot = await this.capturePane();
      if (snapshot === initialSnapshot) {
        await this.sleep(FAST_MODE_POLL_MS);
        continue;
      }
      if (paneHasClaudeExited(snapshot)) {
        throw new Error("Claude exited before fast mode could be changed");
      }
      if (paneHasSelectionPrompt(snapshot)) {
        throw new Error("Finish the active Claude prompt before changing fast mode");
      }
      const response = paneOutputAfterCommand(initialSnapshot, snapshot, command);
      const rejection = fastModeRejectionFromPane(response);
      if (rejection) throw new Error(rejection);
      const observed = fastModeFromPane(response);
      if (observed === target) return;
      await this.sleep(FAST_MODE_POLL_MS);
    }
    throw new Error(`Claude did not confirm fast mode ${target ? "on" : "off"}`);
  }

  async switchPlanMode(planMode: boolean, context: CommandContext): Promise<string> {
    return this.inputMutex.runExclusive(() => this.switchPlanModeUnlocked(planMode, context));
  }

  async submitReviewed(
    context: CommandContext,
    messageId: string,
    prompt: string,
    beforeSend: () => Promise<void>,
  ) {
    const reviewedSession = this.sessionId;
    return this.inputMutex.runExclusive(async () => {
      const check = async () => {
        const page = await this.transcriptPage(context);
        // The renderer hides slash-command and tool-result-only user lines, so
        // the tail the user reviewed skips them here too.
        const last = reviewTailLine(page.lines);
        if (
          this.retired ||
          this.stopping ||
          last?.type !== "assistant" ||
          last.id !== messageId ||
          (await this.pendingHooks()).length > 0 ||
          this.sessionId !== reviewedSession ||
          this.busy ||
          this.observation.prompt ||
          context.runtime.tmux.sessions.get(this.environmentId, this.tabId) !== this
        )
          throw new Error("The review changed");
      };
      await check();
      const mode = await this.capturePanePermissionMode();
      if (mode === "plan") await this.switchPlanModeUnlocked(false, context);
      else if (mode !== "bypassPermissions") throw new Error("Cannot confirm Claude mode");
      const notes = await this.projectNotes.plan(context.storage);
      await check();
      if ((await this.capturePanePermissionMode()) !== "bypassPermissions")
        throw new Error("Claude mode changed");
      await beforeSend();
      // The ledger write above awaited storage. A stop or replacement in that
      // window retires this object; the send paths refuse it as well.
      if (
        this.retired ||
        this.stopping ||
        this.sessionId !== reviewedSession ||
        context.runtime.tmux.sessions.get(this.environmentId, this.tabId) !== this
      )
        throw new Error("The review changed");
      await this.submitUnlocked(notes.section ? withNotesFrame(prompt, notes.section) : prompt);
      this.setBusyState(true);
      await notes.sent();
    });
  }

  private async switchPlanModeUnlocked(
    planMode: boolean,
    context: CommandContext,
  ): Promise<string> {
    if (this.busy) throw new Error("Cannot switch Claude mode while a turn is running");
    const targetMode = planMode ? "plan" : "bypassPermissions";
    let observedMode = await this.capturePanePermissionMode();
    if (observedMode) this.setPermissionMode(observedMode, context);
    if (observedMode === targetMode) return targetMode;

    // `/plan` enters Plan Mode directly. This avoids cycling forward from
    // bypassPermissions into Auto Mode, which can open a first-use opt-in
    // prompt and leave the backend unable to complete the transition.
    if (observedMode !== "plan") {
      await this.submitUnlocked("/plan");
      observedMode = await this.waitForPanePermissionMode("plan");
      this.setPermissionMode(observedMode, context);
    }

    if (targetMode === "plan") return targetMode;

    // Bypass is the first optional mode after Plan in Claude's documented
    // Shift+Tab cycle because tmux sessions launch with bypass enabled.
    await this.sendKeysUnlocked(["BTab"]);
    observedMode = await this.waitForPanePermissionMode("bypassPermissions");
    this.setPermissionMode(observedMode, context);
    return targetMode;
  }

  private async capturePanePermissionMode(): Promise<string | undefined> {
    const snapshot = await this.capturePane();
    if (paneHasClaudeExited(snapshot))
      throw new Error("Claude exited before its mode could be changed");
    if (paneHasSelectionPrompt(snapshot)) {
      throw new Error("Finish the active Claude prompt before changing modes");
    }
    return permissionModeFromPane(snapshot);
  }

  private async waitForPanePermissionMode(targetMode: string): Promise<string> {
    const deadline = this.now() + PERMISSION_MODE_SWITCH_TIMEOUT_MS;
    let lastObservedMode: string | undefined;
    while (this.now() < deadline) {
      this.assertOwner();
      const observedMode = await this.capturePanePermissionMode();
      if (observedMode) {
        lastObservedMode = observedMode;
        if (observedMode === targetMode) return observedMode;
      }
      await this.sleep(PERMISSION_MODE_POLL_MS);
    }
    const observed = lastObservedMode ? `; observed ${lastObservedMode}` : "";
    throw new Error(`Claude did not enter ${targetMode}${observed}`);
  }

  private setPermissionMode(permissionMode: string, context: CommandContext): void {
    if (permissionMode === this.permissionMode) return;
    this.permissionMode = permissionMode;
    context.emit(claudeTmuxEvent, {
      kind: "permission-mode-changed",
      tab_id: this.tabId,
      environment_id: this.environmentId,
      session_id: this.sessionId,
      permission_mode: permissionMode,
    });
  }

  private async waitForCommandIdle(): Promise<void> {
    const started = this.now();
    const deadline = started + COMMAND_IDLE_TIMEOUT_MS;
    const noHookDeadline = started + COMMAND_NO_HOOK_SETTLE_MS;
    let sawBusy = this.busy;
    while (this.now() < deadline) {
      if (this.busy) {
        sawBusy = true;
      } else if (sawBusy) {
        await this.sleep(COMMAND_AFTER_IDLE_SETTLE_MS);
        return;
      } else if (this.now() >= noHookDeadline) {
        return;
      }
      await this.sleep(50);
    }
    log.warn("slash-command.settle-timeout", { session: this.tmuxSession });
  }

  async interrupt(): Promise<void> {
    await this.inputMutex.runExclusive(async () => {
      await this.sendKeysUnlocked(["Escape"]);
      this.setBusyState(false);
    });
  }

  async writeInteractive(data: string): Promise<void> {
    await this.inputMutex.runExclusive(() =>
      sendInteractiveData(
        data,
        (literal) => this.sendLiteralUnlocked(literal),
        (keys) => this.sendKeysUnlocked(keys),
      ),
    );
  }

  async capturePane(options: { ansi?: boolean; joinWrapped?: boolean } = {}): Promise<string> {
    const args = [this.tmuxCommand, "capture-pane", "-t", this.tmuxSession, "-p"];
    if (options.ansi) args.push("-e");
    if (options.joinWrapped ?? true) args.push("-J");
    const out = await this.backend.exec(args);
    if (out.status !== 0) throw new Error(out.stderr || "tmux capture-pane failed");
    return out.stdout;
  }

  async resize(cols: number, rows: number): Promise<void> {
    const out = await this.backend.exec([
      this.tmuxCommand,
      "resize-window",
      "-t",
      this.tmuxSession,
      "-x",
      String(cols),
      "-y",
      String(rows),
    ]);
    if (out.status !== 0) throw new Error(out.stderr || "tmux resize-window failed");
  }

  async replyHook(kind: string, id: string, response: unknown): Promise<void> {
    await replyToHook(this.backend, this.sessionHookPaths, kind, id, response);
  }

  /**
   * Pause or resume a blocking hook's countdown. A moved deadline is
   * re-emitted as the same hook event, so every listener updates the card it
   * already shows; blocking hooks are otherwise emitted once.
   */
  async holdHook(
    kind: string,
    id: string,
    held: boolean,
    context: CommandContext,
  ): Promise<Awaited<ReturnType<typeof requestHookHold>>> {
    const outcome = await requestHookHold(this.backend, this.sessionHookPaths, kind, id, held);
    if (outcome.result === "applied" && outcome.hook) {
      this.emitHookFrame(context, outcome.hook, outcome.hook.payload);
    }
    return outcome;
  }

  async answerPreToolUse(id: string, decision: string, reason?: string): Promise<void> {
    await this.replyHook("PreToolUse", id, preToolUseResponse(decision, reason));
  }

  private accountHomeKey(): string {
    return `tmux:${this.environmentId}:${this.tabId}`;
  }

  private assertOwner(): void {
    if (this.retired || this.stopping)
      throw new Error("This Claude tmux session was stopped or replaced");
  }

  /** This object no longer owns its tab: a replacement is being installed. */
  retire(): void {
    this.retired = true;
  }

  async stop(): Promise<boolean> {
    // Refuse new input first, synchronously. Then wait below for input already
    // in flight, so a replacement created after stop() resolves can never
    // receive this object's keystrokes.
    this.stopping = true;
    const result = await this.backend
      .exec([this.tmuxCommand, "kill-session", "-t", this.tmuxSession])
      .catch(() => null);
    const stopped = Boolean(
      result &&
      (result.status === 0 ||
        (await confirmTmuxSessionGone(result.stderr, (args) => this.backend.exec(args)))),
    );
    if (!stopped) {
      // The session is still alive and may stay registered; give input back
      // unless the caller has retired this object for a replacement.
      this.stopping = false;
      return false;
    }
    this.retired = true;
    this.accountHomeOwner?.forgetAccountHome(this.accountHomeKey());
    this.stopRequested = true;
    this.wakePollLoop();
    await this.drainInput();
    await this.backend.removeDir(this.sessionHookPaths.sessionDir).catch(() => undefined);
    return true;
  }

  /**
   * Wait for the input holder, if any, to finish. Every send it attempts now
   * fails, and the tmux session is gone, so it ends promptly; the bound only
   * keeps a wedged exec from holding stop() forever.
   */
  private async drainInput(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.inputMutex.runExclusive(async () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, INPUT_DRAIN_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

/** Limit acknowledgement parsing to rows produced after this command. */
export function paneOutputAfterCommand(
  initialSnapshot: string,
  snapshot: string,
  command: string,
): string {
  const before = stripAnsi(initialSnapshot);
  const current = stripAnsi(snapshot);
  const commandIndex = current.lastIndexOf(command);
  const beforeCommandCount = before.split(command).length - 1;
  const currentCommandCount = current.split(command).length - 1;
  if (commandIndex >= 0 && currentCommandCount > beforeCommandCount) {
    return current.slice(commandIndex + command.length);
  }

  const beforeLines = before.split("\n");
  const currentLines = current.split("\n");
  const maxOverlap = Math.min(beforeLines.length, currentLines.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matches = true;
    for (let index = 0; index < overlap; index += 1) {
      if (beforeLines[beforeLines.length - overlap + index] !== currentLines[index]) {
        matches = false;
        break;
      }
    }
    if (matches) return currentLines.slice(overlap).join("\n");
  }
  return current;
}

/** Return the newest explicit fast-mode acknowledgement visible in the pane. */
export function fastModeFromPane(snapshot: string): boolean | undefined {
  const lines = stripAnsi(snapshot).split("\n").reverse();
  for (const line of lines) {
    const match = line.match(/\bFast mode\s+(ON|OFF)\b/i);
    if (match) return match[1]!.toUpperCase() === "ON";
  }
  return undefined;
}

/** Return an actionable error for a visible `/fast` rejection. */
export function fastModeRejectionFromPane(snapshot: string): string | undefined {
  const plain = stripAnsi(snapshot);
  const rejection = plain
    .split("\n")
    .reverse()
    .find(
      (line) =>
        /fast mode(?: is)?.*(?:not available|unavailable|not supported)/i.test(line) ||
        /fast mode requires (?:an? )?(?:eligible|supported|paid|subscription|plan|account|model|Claude Code)/i.test(
          line,
        ) ||
        /unknown (?:command|argument).*\/fast/i.test(line) ||
        /\/fast.*requires Claude Code/i.test(line),
    );
  return rejection?.trim() || undefined;
}

export function paneHasSelectionPrompt(snapshot: string): boolean {
  const plain = stripAnsi(snapshot);
  const lower = plain.toLowerCase();
  if (!lower.includes("esc to cancel") || !lower.includes("enter to")) return false;
  return plain.split("\n").some((line) => {
    const trimmed = line.trimStart().replace(/^[>›❯▸➜→]\s*/, "");
    const match = /^(\d+)\. /.exec(trimmed);
    return match !== null;
  });
}

export function paneHasClaudeExited(snapshot: string): boolean {
  return stripAnsi(snapshot).includes("[claude exited]");
}

export { AsyncMutex };

export class TmuxSessionManager {
  private readonly sessions = new Map<string, TmuxSession>();
  private readonly installLocks = new Map<string, AsyncMutex>();
  /** Bumped by every insert, so a sweep can tell a session started since it last looked. */
  private readonly insertGenerations = new Map<string, number>();

  private key(environmentId: string, tabId: string): string {
    return `${environmentId}\u001f${tabId}`;
  }

  get(environmentId: string, tabId: string): TmuxSession | undefined {
    return this.sessions.get(this.key(environmentId, tabId));
  }

  insert(environmentId: string, tabId: string, session: TmuxSession): void {
    this.sessions.set(this.key(environmentId, tabId), session);
    this.insertGenerations.set(environmentId, this.insertGeneration(environmentId) + 1);
  }

  /**
   * How many sessions this backend has registered in the environment. It
   * never decreases, so an unchanged value means nothing was started there.
   */
  insertGeneration(environmentId: string): number {
    return this.insertGenerations.get(environmentId) ?? 0;
  }

  remove(environmentId: string, tabId: string): TmuxSession | undefined {
    const key = this.key(environmentId, tabId);
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    return session;
  }

  removeIfSame(environmentId: string, tabId: string, expected: TmuxSession): boolean {
    const key = this.key(environmentId, tabId);
    if (this.sessions.get(key) !== expected) return false;
    this.sessions.delete(key);
    return true;
  }

  /** Drops and returns every session of an environment. Used by teardown. */
  removeEnvironment(environmentId: string): TmuxSession[] {
    const removed: TmuxSession[] = [];
    for (const [key, session] of this.sessions) {
      if (session.environmentId !== environmentId) continue;
      this.sessions.delete(key);
      removed.push(session);
    }
    // The install lock is deliberately kept. Teardown runs *inside* it, so
    // dropping it here would hand a concurrent start a fresh, uncontended lock
    // and let it reinstall hooks under a directory being removed.
    return removed;
  }

  sessionsInEnvironment(environmentId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.environmentId === environmentId) count += 1;
    }
    return count;
  }

  /** Snapshot for teardown: failed stops must remain registered for retry. */
  environmentSessions(environmentId: string): TmuxSession[] {
    return Array.from(this.sessions.values()).filter(
      (session) => session.environmentId === environmentId,
    );
  }

  /**
   * The container stopped, died or was removed (`docker events`): every tab
   * in it checks liveness on its next read, now, instead of at its cadence. A
   * dead tab then retires through the loop's own stopped path.
   */
  containerEnded(containerId: string): number {
    let woken = 0;
    for (const session of this.sessions.values()) {
      const id = session.backend.containerId;
      if (!id || !(id.startsWith(containerId) || containerId.startsWith(id))) continue;
      session.wakePollLoop({ liveness: true });
      woken += 1;
    }
    return woken;
  }

  findByTmuxName(environmentId: string, name: string): TmuxSession | undefined {
    for (const session of this.sessions.values()) {
      if (
        session.environmentId === environmentId &&
        tmuxSessionName(session.environmentId, session.tabId) === name
      )
        return session;
    }
    return undefined;
  }

  /** The environment's tabs waiting on the user, whatever its siblings are doing. */
  waitingTabs(environmentId: string): { tabId: string; since: string }[] {
    const tabs: { tabId: string; since: string }[] = [];
    for (const session of this.sessions.values()) {
      if (session.environmentId !== environmentId) continue;
      const waiting = session.waitingPrompt();
      if (waiting) tabs.push(waiting);
    }
    return tabs.sort((a, b) => (a.tabId < b.tabId ? -1 : a.tabId > b.tabId ? 1 : 0)).slice(0, 32);
  }

  activityState(environmentId: string): "idle" | "working" | "waiting" {
    let aggregate: "idle" | "working" | "waiting" = "idle";
    for (const session of this.sessions.values()) {
      if (session.environmentId !== environmentId) continue;
      const state = session.activityState();
      if (state === "working") return state;
      if (state === "waiting") aggregate = state;
    }
    return aggregate;
  }

  installLock(environmentId: string): AsyncMutex {
    let mutex = this.installLocks.get(environmentId);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.installLocks.set(environmentId, mutex);
    }
    return mutex;
  }
}

export function workspaceAndClaudeHome(backend: TmuxBackend): {
  workspace: string;
  claudeHome: string;
} {
  return {
    workspace: backend.kind === "local" ? (backend.cwd ?? process.cwd()) : "/workspace",
    claudeHome: backend.kind === "local" ? localClaudeHome() : "/home/node/.claude",
  };
}

export async function resolveBackend(
  environmentId: string,
  context: CommandContext,
): Promise<TmuxBackend> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`environment ${environmentId} not found`);
  if (environment.environmentType === "local") {
    if (!environment.worktreePath) throw new Error("local environment has no worktree path");
    return TmuxBackend.local(environment.worktreePath);
  }
  if (!environment.containerId) throw new Error("container environment has no container id");
  return TmuxBackend.container(environment.containerId);
}

export function resolveBundledClaudePath(context: CommandContext): string | undefined {
  const candidates = [
    ...(context.toolchainBinDir ? [path.join(context.toolchainBinDir, "claude")] : []),
    path.join(context.resourceRoot, "bin", "claude"),
    path.join(context.appRoot, "binaries", "claude"),
    path.join(context.appRoot, "bin", "claude"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export function resolvePinnedClaudeCommand(
  context: CommandContext,
  backend: TmuxBackend,
): string | undefined {
  return backend.kind === "container" ? undefined : resolveBundledClaudePath(context);
}

export async function getOrCreateSession(
  context: CommandContext,
  environmentId: string,
  tabId: string,
  resumeSessionId: string | undefined,
  timing?: TmuxSessionTimingOptions,
): Promise<TmuxSession> {
  const sessions = context.runtime.tmux.sessions;
  const existing = sessions.get(environmentId, tabId);
  if (existing) {
    const pinned = resolvePinnedClaudeCommand(context, existing.backend);
    if (pinned) existing.setClaudeCommand(pinned);
    return existing;
  }

  const backend = await resolveBackend(environmentId, context);
  const session = new TmuxSession(
    environmentId,
    tabId,
    backend,
    runtimeRootPrefixForContext(context),
    resumeSessionId,
    resolvePinnedClaudeCommand(context, backend),
    timing,
  );
  sessions.insert(environmentId, tabId, session);
  return session;
}

export async function killOrphanSession(
  context: CommandContext,
  environmentId: string,
  tabId: string,
): Promise<void> {
  try {
    const backend = await resolveBackend(environmentId, context);
    await backend
      .exec(["tmux", "kill-session", "-t", tmuxSessionName(environmentId, tabId)])
      .catch(() => undefined);
  } catch (error) {
    log.debug("orphan.kill-skipped", () => ({
      ...classifyCommandFailure(error, { tools: ["tmux"] }),
      error: formatLogError(error, { stack: false }),
    }));
  }
}

/**
 * Kills every tmux session that belongs to `environmentId`, including ones this
 * process never registered — a backend restart empties `runtime.tmux.sessions` while the
 * tmux server keeps running the sessions it started.
 *
 * A tmux server with no sessions exits non-zero from `list-sessions`, which is
 * the ordinary "nothing to do" case rather than a failure.
 */
export async function killEnvironmentTmuxSessions(
  backend: TmuxBackend,
  environmentId: string,
  survivingEnvironmentIds: readonly string[],
): Promise<{ killed: string[]; complete: boolean; failure?: string }> {
  const listed = await backend
    .exec(["tmux", "list-sessions", "-F", "#{session_name}"])
    .catch(() => null);
  if (!listed)
    return {
      killed: [],
      complete: false,
      failure:
        "Could not run tmux list-sessions. Check that the workspace exists and tmux is installed.",
    };
  if (listed.status !== 0) {
    if (await confirmTmuxSessionGone(listed.stderr, (args) => backend.exec(args))) {
      return { killed: [], complete: true };
    }
    const failure = shared.isTmuxNoServerMessage(listed.stderr)
      ? "The tmux socket is unreachable and a live server could not be ruled out. Check the tmux server and restore its socket before retrying."
      : isTmuxContainerGoneMessage(listed.stderr)
        ? "The container is unavailable. Check its state before retrying tmux cleanup."
        : `tmux list-sessions failed (status ${listed.status}). Check workspace and tmux socket permissions.`;
    return { killed: [], complete: false, failure };
  }
  const targets = selectReapableTmuxSessions({
    names: parseTmuxSessionNames(listed.stdout),
    environmentId,
    survivingEnvironmentIds,
  });
  const killed: string[] = [];
  let complete = true;
  for (const name of targets) {
    const result = await backend
      .exec(["tmux", "kill-session", "-t", name])
      .catch((error: unknown) => ({ status: 1, stdout: "", stderr: String(error) }));
    if (result?.status === 0) {
      killed.push(name);
    } else if (await confirmTmuxSessionGone(result.stderr, (args) => backend.exec(args))) {
      // The one-time session listing raced a normal exit. The desired state is
      // already reached, so retaining the runtime root would create a
      // permanent retry loop.
      continue;
    } else {
      complete = false;
    }
  }
  return complete
    ? { killed, complete }
    : {
        killed,
        complete,
        failure:
          "tmux kill-session could not confirm shutdown. Check the remaining sessions and socket access before retrying.",
      };
}

/**
 * Tears down every claude-tmux artefact an environment owns, for the deletion
 * path.
 *
 * Deleting an environment used to leave three things behind: the tmux sessions
 * themselves (a tmux server outlives the backend, so they ran forever), the
 * runtime root under `RUNTIME_ROOT_PREFIX`, and — worst — the user's own
 * `.claude/settings.local.json`, which tmux mode overwrites and only restores
 * from its backup on `claude_tmux_stop`. Deleting an environment while a tmux
 * tab was open therefore left the hook block installed in a settings file that
 * outlives the worktree (the local `.claude` directory of a repo checkout).
 *
 * Every step is best-effort and independent: this runs inside a deletion that
 * must complete, so a missing container or an unreachable tmux server must not
 * abort the removal of anything else.
 *
 * Ordering matters at the call site — this needs the container to still exist
 * and the worktree to still be on disk, so it runs before either is removed.
 */
