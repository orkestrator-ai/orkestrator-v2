import type { CommandContext } from "../commands/index.js";
import { recurringDiagnosticsRegistry } from "../recurring/index.js";
import {
  InteractiveTmuxTerminalManager,
  type InteractiveTmuxTerminalManagerOptions,
} from "./interactive.js";
import { ClaudeStatePollManager, type ClaudeStatePollManagerOptions } from "./poll.js";
import { TmuxSessionManager } from "./session-manager.js";
import { TmuxHookSignalManager, type TmuxHookSignalInstaller } from "./hook-signal.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("tmux");

/** How often the orphaned-session sweep may run. */
const ORPHAN_SWEEP_INTERVAL_MS = 60_000;

/**
 * How long the sweep leaves a quiet environment alone (see
 * `orphanSweepMaySkip`). A quiet environment can gain an orphan only from a
 * tmux session this backend did not start, so this bounds how much later than
 * the hour's grace such a session is reaped.
 */
export const QUIET_ENVIRONMENT_RECHECK_MS = 30 * 60_000;

export type TmuxRuntimeOptions = {
  /**
   * The Claude configuration directory a local tmux launch exports. The
   * backend passes the active account's (`tmuxLocalClaudeConfigDirectory` in
   * `commands/servers.ts`): tmux cannot import the account modules, whose
   * imports lead back here. Without one, a launch uses Claude's default.
   */
  localClaudeConfigDirectory?: (context: CommandContext) => Promise<string | undefined>;
  /**
   * Claude state polling. The backend passes the Docker-backed doorbell
   * (`signal`) outside tests; tests inject a reader and timers.
   */
  claudeStatePolls?: ClaudeStatePollManagerOptions;
  /**
   * The claude-tmux hook doorbell installer. The backend passes the
   * Docker-backed one outside tests; without it every tab polls per tick.
   */
  hookSignal?: TmuxHookSignalInstaller | null;
  interactiveTerminals?: InteractiveTmuxTerminalManagerOptions;
};

/**
 * The claude-tmux state of one backend: its tmux sessions and their install
 * locks (`sessions`), interactive pane terminals, Claude state polls, the
 * serialised activity writes, and the orphaned-session sweep's bookkeeping.
 * Owned by `BackendRuntime` as `tmux` and reached through `context.runtime`
 * at call time; a session's poll loop reaches it through the context it was
 * started with.
 *
 * The tmux server outlives the backend, so `shutdown()` stops this backend's
 * timers (state polls, pane snapshots) but never stops a tmux session.
 */
export class TmuxRuntime {
  readonly sessions = new TmuxSessionManager();
  readonly interactiveTerminals: InteractiveTmuxTerminalManager;
  readonly claudeStatePolls: ClaudeStatePollManager;
  /** Per-container claude-tmux hook doorbells (`hook-signal.ts`). */
  readonly hookSignals: TmuxHookSignalManager;
  private readonly activityWrites = new Map<string, Promise<void>>();
  /** Environments with a Stop hook whose activity write has not landed yet. */
  private readonly finishedTurns = new Set<string>();
  /** Environments that went idle from `working` with no hook to say how the turn ended. */
  private readonly unexplainedEnds = new Set<string>();
  /** First time each orphaned tmux session was seen without a managed tab. */
  private readonly orphanMissingSince = new Map<string, number>();
  private lastOrphanSweepAt = 0;
  /** Environments the sweep last found quiet, with the session generation it saw. */
  private readonly quietEnvironments = new Map<
    string,
    { backend: string; generation: number; since: number }
  >();
  private readonly configDirectory: (context: CommandContext) => Promise<string | undefined>;
  private readonly removeSignalDiagnostics: () => void;

  constructor(options: TmuxRuntimeOptions = {}) {
    this.configDirectory = options.localClaudeConfigDirectory ?? (async () => undefined);
    this.interactiveTerminals = new InteractiveTmuxTerminalManager(options.interactiveTerminals);
    this.claudeStatePolls = new ClaudeStatePollManager(options.claudeStatePolls);
    this.hookSignals = new TmuxHookSignalManager({ installer: options.hookSignal });
    const removeStateDiagnostics = recurringDiagnosticsRegistry.addSignalSource(
      "claude-state-signal",
      this.claudeStatePolls,
    );
    const removeHookDiagnostics = recurringDiagnosticsRegistry.addSignalSource(
      "tmux-hook-signal",
      this.hookSignals,
    );
    this.removeSignalDiagnostics = () => {
      removeStateDiagnostics();
      removeHookDiagnostics();
    };
  }

  localClaudeConfigDirectory(context: CommandContext): Promise<string | undefined> {
    return this.configDirectory(context);
  }

  /**
   * A Stop hook: the only proof a turn finished, so the only thing that rings
   * "completed". Every other idle edge (a stopped or dead tab, an interrupt, a
   * session re-attached after a restart) says nothing about how the turn ended.
   */
  noteTurnFinished(context: CommandContext, environmentId: string): Promise<void> {
    this.finishedTurns.add(environmentId);
    return this.persistEnvironmentActivity(context, environmentId);
  }

  /**
   * A StopFailure hook. It rings from the event rather than from an activity
   * edge, because a hook file outlives a backend restart and the re-attached
   * session starts with no edge to read.
   */
  async noteTurnFailed(
    context: CommandContext,
    environmentId: string,
    completionKey: string,
    tabId?: string,
  ): Promise<void> {
    const storage = context.storage as unknown as {
      recordEnvironmentSessionCompletion?: CommandContext["storage"]["recordEnvironmentSessionCompletion"];
    };
    // Attributed to the tab's logical session, so the failure names the tab
    // that failed and viewing that tab acknowledges it.
    await storage.recordEnvironmentSessionCompletion?.(
      environmentId,
      new Date().toISOString(),
      "agent_failed",
      completionKey,
      tabId ? `env-${environmentId}:${tabId}` : undefined,
    );
    await this.persistEnvironmentActivity(context, environmentId);
    this.unexplainedEnds.delete(environmentId);
  }

  /** Serialize aggregate writes so an older pane observation cannot land last. */
  persistEnvironmentActivity(context: CommandContext, environmentId: string): Promise<void> {
    const storage = context.storage as unknown as {
      getEnvironment?: CommandContext["storage"]["getEnvironment"];
      setEnvironmentAgentActivity?: CommandContext["storage"]["setEnvironmentAgentActivity"];
      setEnvironmentWaitingTmuxTabs?: CommandContext["storage"]["setEnvironmentWaitingTmuxTabs"];
      recordEnvironmentSessionCompletion?: CommandContext["storage"]["recordEnvironmentSessionCompletion"];
    };
    // Several command-unit harnesses intentionally provide only the storage
    // methods exercised by that test. Activity persistence is orthogonal there.
    if (!storage.getEnvironment || !storage.setEnvironmentAgentActivity) {
      return Promise.resolve();
    }
    const previous = this.activityWrites.get(environmentId) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        const state = this.sessions.activityState(environmentId);
        const environment = await storage.getEnvironment!(environmentId);
        // Which tabs wait is kept apart from the aggregate: a sibling's work,
        // or a second prompt beside the first, leaves the aggregate unchanged.
        const waitingTabs = this.sessions.waitingTabs(environmentId);
        if (
          environment &&
          storage.setEnvironmentWaitingTmuxTabs &&
          JSON.stringify(environment.waitingTmuxTabs ?? []) !== JSON.stringify(waitingTabs)
        ) {
          await storage.setEnvironmentWaitingTmuxTabs(environmentId, waitingTabs);
        }
        const persisted = environment?.agentActivitySources?.["claude-tmux"];
        const finished = this.finishedTurns.delete(environmentId);
        // Another tab can keep this source working after a proven Stop. Its
        // eventual quiet end must not swallow this tab's successful turn.
        if (finished && state === "working") {
          await storage.recordEnvironmentSessionCompletion?.(
            environmentId,
            new Date().toISOString(),
          );
        }
        if (persisted?.state === state) {
          // The Stop of a turn that ended while the backend was away, drained
          // after the re-attach already wrote idle: there is no edge left.
          if (finished && state !== "working" && this.unexplainedEnds.delete(environmentId)) {
            await storage.recordEnvironmentSessionCompletion?.(
              environmentId,
              new Date().toISOString(),
            );
          }
          return;
        }
        if (state === "working") this.unexplainedEnds.delete(environmentId);
        else if (persisted?.state === "working" && !finished) {
          this.unexplainedEnds.add(environmentId);
        }
        try {
          await storage.setEnvironmentAgentActivity!(
            environmentId,
            state,
            new Date().toISOString(),
            "claude-tmux",
            undefined,
            false,
            { completionOutcome: finished ? undefined : "none" },
          );
        } catch (error) {
          // The next observation reconciles this source; it must still ring.
          if (finished) this.finishedTurns.add(environmentId);
          throw error;
        }
      });
    const settled = operation
      .catch((error) => {
        log.warn("activity.persist-failed", { environmentId, error: formatLogError(error) });
      })
      .finally(() => {
        if (this.activityWrites.get(environmentId) === settled) {
          this.activityWrites.delete(environmentId);
        }
      });
    this.activityWrites.set(environmentId, settled);
    return settled;
  }

  /** True, and records the sweep, when the previous one is at least a minute old. */
  beginOrphanSweep(now: number): boolean {
    if (now - this.lastOrphanSweepAt < ORPHAN_SWEEP_INTERVAL_MS) return false;
    this.lastOrphanSweepAt = now;
    return true;
  }

  /** When the orphaned session `key` was first seen, recording `now` the first time. */
  orphanFirstSeen(key: string, now: number): number {
    const missingSince = this.orphanMissingSince.get(key);
    if (missingSince !== undefined) return missingSince;
    this.orphanMissingSince.set(key, now);
    return now;
  }

  /**
   * True when the sweep may skip the environment without asking tmux: its
   * last pass found no tmux session to reap or wait on and removed the
   * workspace hooks, this backend has started no session there since, the
   * environment still runs on the same backend (`backend`: a container id or
   * a worktree), and the recheck is not due. Only this backend starts
   * Orkestrator tmux sessions, so a quiet environment stays quiet; skipping it
   * saves the listing, the process census behind an unreachable socket and
   * the hook removal, five commands a minute in a container (to-do 7531, retired).
   */
  orphanSweepMaySkip(environmentId: string, backend: string, now: number): boolean {
    const quiet = this.quietEnvironments.get(environmentId);
    if (!quiet) return false;
    if (
      quiet.backend !== backend ||
      quiet.generation !== this.sessions.insertGeneration(environmentId) ||
      now - quiet.since >= QUIET_ENVIRONMENT_RECHECK_MS
    ) {
      this.quietEnvironments.delete(environmentId);
      return false;
    }
    return true;
  }

  /**
   * Records a quiet sweep of the environment. `generation` is the value read
   * before the sweep listed tmux, so a session started while it ran makes the
   * record stale rather than hiding the session.
   */
  markOrphanSweepQuiet(
    environmentId: string,
    backend: string,
    generation: number,
    now: number,
  ): void {
    this.quietEnvironments.set(environmentId, { backend, generation, since: now });
  }

  /** Drops quiet records of environments that no longer exist. */
  retainQuietEnvironments(environmentIds: ReadonlySet<string>): void {
    for (const environmentId of Array.from(this.quietEnvironments.keys())) {
      if (!environmentIds.has(environmentId)) this.quietEnvironments.delete(environmentId);
    }
  }

  forgetOrphan(key: string): void {
    this.orphanMissingSince.delete(key);
  }

  shutdown(): void {
    this.claudeStatePolls.shutdownAll();
    this.hookSignals.shutdownAll();
    this.interactiveTerminals.detachAll();
    this.removeSignalDiagnostics();
  }
}
