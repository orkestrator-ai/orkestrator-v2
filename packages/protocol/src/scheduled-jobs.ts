/**
 * Scheduled jobs: durable, backend-timed actions. The app calls them
 * automations.
 *
 * A job says *when* (a one-shot time, a cron expression or an interval in an
 * explicit time zone, or an event: `automation-events.ts`) and *what* (an
 * internal action, a prompt to an existing agent tab, a new environment
 * launch, or telling someone). The backend owns the
 * timing; nothing depends on an agent session staying alive. Each fire runs
 * with the authority of the schedule's owner, through the same surface the
 * owner used to create it. See `docs/architecture/scheduled-jobs.md`.
 */

import {
  AUTOMATION_LIMITS,
  describeAutomationTrigger,
  type AutomationEventTrigger,
  type AutomationFireCause,
  type AutomationWatchState,
} from "./automation-events.js";
import type { GraphLaunchRequest } from "./graphs/launch.js";
import { decodePublicSessionId } from "./public-api-resources.js";
import {
  nextCronFire,
  parseCronExpression,
  resolveOneShotTime,
  ScheduleTimeError,
  isValidTimeZone,
} from "./schedule-time.js";

export const SCHEDULED_JOB_RECORD_VERSION = 1;

/**
 * The version of a record with an event trigger. A backend from before events
 * skips records of a version it does not know, so it never reads one of these
 * as a timed schedule; timed schedules stay at version 1 and keep running there.
 */
export const EVENT_JOB_RECORD_VERSION = 2;

export const SCHEDULED_JOB_LIMITS = Object.freeze({
  /**
   * Schedules in one data directory that can still fire: active, paused with a
   * time to come, or finished with a manual run waiting.
   */
  maxSchedules: 1_000,
  /** The same for one owner (an environment, a coordinator, a credential). */
  maxPerOwner: 50,
  /** Finished one-shots are removed this long after their last change. */
  finishedRetentionMs: 7 * 24 * 60 * 60_000,
  /** Finished one-shots kept for one owner, and in all; the oldest are removed first. */
  maxFinishedPerOwner: 50,
  maxFinished: 1_000,
  /**
   * Stored schedules of any state, for one owner and in all. Only those that
   * are never removed on their own (they failed, or are paused and their time
   * has passed) can add up to this.
   */
  maxStoredPerOwner: 300,
  maxStored: 3_000,
  /** Fires kept per schedule; pending and running fires are never dropped. */
  historyEntries: 20,
  nameMaxChars: 120,
  promptMaxChars: 100_000,
  /** Interval schedules fire at most once a minute. */
  minIntervalSeconds: 60,
  maxIntervalSeconds: 366 * 24 * 60 * 60,
  /** The catch-up window recorded per schedule, in minutes. */
  defaultCatchUpMinutes: 15,
  maxCatchUpMinutes: 7 * 24 * 60,
  /**
   * Lateness that always counts as on time, whatever the catch-up window:
   * timer slop, a busy event loop, a laptop lid closed for a few seconds.
   */
  onTimeToleranceMs: 60_000,
  /** One serialized action input, in bytes. */
  actionInputMaxBytes: 64 * 1024,
  /** A fire refused because its target was busy is retried for this long. */
  busyRetryWindowMs: 15 * 60_000,
  busyRetryDelayMs: 30_000,
  /** How often a one-off self-timer agent mail has no room for is tried again. */
  noRoomRetryDelayMs: 60_000,
  /** How long ago a one-off self-timer may have failed for lack of room and still be sent. */
  noRoomRecoveryMs: 7 * 24 * 60 * 60_000,
  /** A self-timer delivered later than this says when it was due. */
  overdueNoteMs: 10 * 60_000,
  /** A running fire whose heartbeat is older than this was abandoned by its backend. */
  fireStaleMs: 90_000,
  fireHeartbeatMs: 20_000,
  /** Stale-claim interruptions of one fire before it is failed as interrupted. */
  maxFireAttempts: 3,
  /** How far ahead a coordinator's one-shot self-timer may be set. */
  maxSelfTimerDelayMs: 7 * 24 * 60 * 60_000,
  /** Active self-timers one coordinator owner (main, or one side agent) may hold. */
  maxPendingSelfTimers: 20,
  /**
   * How long after a self-timer fires the account-switch permission it
   * carries can be used. Covers a coordinator that was busy when it fired and
   * read the reminder late.
   */
  selfTimerGrantWindowMs: 2 * 60 * 60_000,
  /** The user's instruction a self-timer carries, in characters. */
  userInstructionMaxChars: 500,
});

/**
 * Permission a coordinator's self-timer carries to switch the active account
 * of a provider without asking the user again, stored in the reminder's mail
 * input (`input.grant`). Only accepted at creation in a turn the user started
 * (`grantedIn: "user-turn"`), so mail, a workflow notice or another timer can
 * never mint one. It is good for {@link SCHEDULED_JOB_LIMITS.selfTimerGrantWindowMs}
 * after each fire of the timer that carries it.
 */
export interface ScheduleAccountSwitchGrant {
  kind: "switch-agent-account";
  platforms: Array<"claude" | "codex">;
  /** Machines the switch may act on; absent means the coordinator's own machine only. */
  nodeIds?: string[];
  /** What the user asked, in their words (bounded). */
  userInstruction: string;
  grantedIn: "user-turn";
  grantedAt: string;
}

/** The account-switch permission a schedule action carries, when it is well formed. */
export function scheduleAccountSwitchGrant(
  action: ScheduleAction,
): ScheduleAccountSwitchGrant | null {
  if (action.kind !== "action") return null;
  const grant = action.input.grant;
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) return null;
  const value = grant as Record<string, unknown>;
  if (
    value.kind !== "switch-agent-account" ||
    value.grantedIn !== "user-turn" ||
    typeof value.grantedAt !== "string" ||
    typeof value.userInstruction !== "string" ||
    !Array.isArray(value.platforms) ||
    value.platforms.length === 0 ||
    !value.platforms.every((platform) => platform === "claude" || platform === "codex") ||
    (value.nodeIds !== undefined &&
      (!Array.isArray(value.nodeIds) ||
        !value.nodeIds.every((nodeId) => typeof nodeId === "string" && nodeId.length > 0)))
  ) {
    return null;
  }
  return {
    kind: "switch-agent-account",
    platforms: [...new Set(value.platforms as Array<"claude" | "codex">)],
    ...(value.nodeIds ? { nodeIds: [...(value.nodeIds as string[])] } : {}),
    userInstruction: value.userInstruction.slice(0, SCHEDULED_JOB_LIMITS.userInstructionMaxChars),
    grantedIn: "user-turn",
    grantedAt: value.grantedAt,
  };
}

export type ScheduleTrigger =
  | { kind: "once"; at: string }
  | { kind: "cron"; expression: string }
  | { kind: "interval"; everySeconds: number; anchorAt: string }
  | AutomationEventTrigger;

/** The triggers a clock drives. */
export type TimedScheduleTrigger = Exclude<ScheduleTrigger, AutomationEventTrigger>;

/**
 * Who created a schedule. A fire runs as this owner, re-checked at fire time:
 *
 * - `operator`: the desktop or web UI, the `orkestrator` CLI.
 * - `control-mcp`: one Control MCP operator credential (`control-mcp:<id>`).
 * - `agent`: an agent in an environment, through the agent tools MCP. The
 *   tab is the mailbox the agent acted as when it created the schedule.
 * - `coordinator`: a project coordinator. `role: "main"` schedules belong to
 *   the project's main coordinator and run as whichever conversation is main
 *   at fire time; `side` schedules belong to that side conversation.
 */
export type ScheduleOwner =
  | { kind: "operator" }
  | { kind: "control-mcp"; credentialId: string; label?: string }
  | { kind: "agent"; projectId: string; environmentId: string; tabId: string }
  | {
      kind: "coordinator";
      projectId: string;
      coordinatorId: string;
      conversationId: string;
      role: "main" | "side";
      /**
       * What started the coordinator turn that created the schedule, made
       * `mail` by any later change from a turn the user did not start. Each
       * fire's mail and delegated prompts are framed from it rather than from
       * whichever turn the conversation ran last. Absent on schedules created
       * before it, which fall back to the newest turn. Not part of the owner's
       * identity (`scheduleOwnerKey`).
       */
      turnOrigin?: "user" | "mail";
    };

/**
 * What a fire does.
 *
 * - `action`: one call on the owner's own surface. For the operator and
 *   Control MCP credentials `action` is a public action name
 *   (`mail.send`, `ticket.comment`…); for agents and coordinators it is one
 *   of their MCP tools (`send_message`, `start_environment`…). `mail.send` is
 *   accepted everywhere and means "send agent mail as the owner".
 * - `prompt`: a prompt into an existing agent tab (`session.prompt` /
 *   `send_prompt_to_tab`).
 * - `launch`: a new environment with an agent and an initial prompt
 *   (`environment.launch` / `launch_environment`). Without `baseCommit` the
 *   base branch's newest commit is resolved when the schedule fires.
 * - `graph`: a saved graph template launched (item 214) through the graph
 *   launch service as `requestedBy: "schedule"`. The operator's only (the
 *   app, the CLI); a coordinator schedules its own `launch_graph` tool with
 *   `kind: "action"`. Never authoring.
 * - `tell`: a message about the event that fired it. Only with an event
 *   trigger, since who is told can depend on the event.
 */
export type ScheduleAction =
  | { kind: "action"; action: string; input: Record<string, unknown> }
  | {
      kind: "prompt";
      environmentId: string;
      tabId: string;
      prompt: string;
      mode?: "plan" | "build";
      nodeId?: string;
    }
  | {
      kind: "launch";
      projectId: string;
      prompt: string;
      agent: string;
      type?: "local" | "container";
      name?: string;
      model?: string;
      reasoning?: string;
      mode?: "plan" | "build";
      baseBranch?: string;
      baseCommit?: string;
      nodeId?: string;
    }
  | { kind: "graph"; request: ScheduleGraphLaunch }
  | ScheduleTellAction;

/**
 * Who a `tell` reaches:
 *
 * - `event`: a role the event type declares, worked out when it fires.
 * - `tab`: one agent tab.
 * - `owner`: whoever made the automation: the agent or coordinator's own
 *   inbox, or the alerts pane for a person.
 */
export type ScheduleTellTarget =
  | { kind: "event"; role: string }
  | { kind: "tab"; environmentId: string; tabId: string }
  | { kind: "owner" };

export interface ScheduleTellAction {
  kind: "tell";
  to: ScheduleTellTarget;
  message: string;
  /**
   * What to do when the target is gone: show the result in the alerts pane
   * (the default), or launch an environment with `launch`.
   */
  ifGone?: "alert" | "launch";
  launch?: Extract<ScheduleAction, { kind: "launch" }>;
}

/**
 * A scheduled graph launch: a launch request without its idempotency key
 * (each fire supplies `sched:<fireId>`) and without saving defaults.
 */
export type ScheduleGraphLaunch = Omit<GraphLaunchRequest, "requestId" | "saveDefaults">;

export type ScheduleState = "active" | "paused" | "completed";

/**
 * Why a schedule is paused: by a person, because what it targets was
 * deleted, because its owner's authority could not be re-established at
 * fire time (a revoked credential, a closed side conversation), because it
 * reached one of its limits, or because what it watches could not be read.
 */
export type SchedulePauseReason =
  "user" | "target-deleted" | "authority-lost" | "limit-reached" | "source-unreadable";

export type ScheduleFireState = "pending" | "running" | "succeeded" | "failed" | "skipped";

export type ScheduleFireKind = "scheduled" | "catch-up" | "manual" | "event";

export interface ScheduleFireOutcome {
  /** Public operation (`run get`) when the fire went through a public action. */
  operationId?: string;
  messageId?: string;
  environmentId?: string;
  sessionId?: string;
  runId?: string;
  /** The base a launch resolved at fire time. */
  baseBranch?: string;
  baseCommit?: string;
  /** A short, content-free description of what happened. */
  summary?: string;
}

export interface ScheduleFire {
  /** Stable: `<scheduleId>@<slot epoch ms>`, `@run-<n>` or `@event-<n>`. */
  fireId: string;
  kind: ScheduleFireKind;
  /** The slot this fire stands for (the request time for a manual run). */
  scheduledFor: string;
  state: ScheduleFireState;
  attempts: number;
  /** Stale claims observed; busy refusals do not consume the recovery budget. */
  interruptions?: number;
  /** Earlier slots coalesced into this fire, or skipped with it. */
  missed?: number;
  /** Opaque token of the backend process executing this fire. */
  claimedBy?: string;
  heartbeatAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** A pending fire waiting out a busy target. */
  retryAt?: string;
  error?: { code: string; message: string };
  outcome?: ScheduleFireOutcome;
  /** What an event automation fired for. */
  cause?: AutomationFireCause;
}

export interface ScheduledJob {
  version: typeof SCHEDULED_JOB_RECORD_VERSION | typeof EVENT_JOB_RECORD_VERSION;
  id: string;
  name: string;
  owner: ScheduleOwner;
  /** {@link scheduleOwnerKey} of `owner`: the indexed row owner. */
  ownerKey: string;
  /** Human label of the owner, as of creation. */
  ownerLabel: string;
  trigger: ScheduleTrigger;
  timeZone: string;
  action: ScheduleAction;
  /** Missed fires later than this are skipped instead of run late. */
  catchUpMinutes: number;
  state: ScheduleState;
  pausedReason?: SchedulePauseReason;
  pausedMessage?: string;
  /** The next slot, null when nothing is due again (completed or paused one-shot). */
  nextFireAt: string | null;
  /** Bounded, oldest first. */
  fires: ScheduleFire[];
  /** Fires ever started, manual runs included. */
  fireCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** sha256 of the creator's request key and intent; replays return the schedule. */
  createRequest?: { key: string; fingerprint: string };
  /** Progress of an event trigger; present exactly when `trigger` is one. */
  watch?: AutomationWatchState;
  /** The ready-made template it was made from. */
  template?: string;
}

/** The list projection: the schedule without its full history. */
export interface ScheduledJobSummary extends Omit<ScheduledJob, "fires" | "createRequest"> {
  lastFire: ScheduleFire | null;
  activeFire: ScheduleFire | null;
}

export function summarizeScheduledJob(job: ScheduledJob): ScheduledJobSummary {
  const { fires, createRequest: _createRequest, ...rest } = job;
  const settled = [...fires]
    .reverse()
    .find((fire) => fire.state !== "pending" && fire.state !== "running");
  const active = fires.find((fire) => fire.state === "pending" || fire.state === "running");
  return { ...rest, lastFire: settled ?? null, activeFire: active ?? null };
}

/**
 * Why this backend fires no schedules although scheduling is on. Only the
 * backend holding the data directory's registry writer lease fires; every
 * other one still lists and edits them.
 *
 * - `writer-lease-lost`: this backend held the lease and lost it, which lasts
 *   until it restarts.
 * - `another-backend`: another backend held the lease when this one started.
 * - `newer-data-directory`: a newer Orkestrator wrote the data directory, so
 *   this one never took the lease.
 */
export type SchedulerPausedReason =
  "writer-lease-lost" | "another-backend" | "newer-data-directory";

/**
 * Whether this backend fires schedules, as `list_scheduled_jobs` answers it
 * in `scheduler`. Added after the field it sits beside: a backend that
 * predates it sends nothing, which a reader treats as no known pause.
 */
export type SchedulerStatus = { firing: true } | { firing: false; reason: SchedulerPausedReason };

/** What to tell someone with schedules on a backend that does not fire them. */
export function schedulerPausedMessage(reason: SchedulerPausedReason): string {
  switch (reason) {
    case "writer-lease-lost":
      return "Automations have stopped firing on this backend. It lost control of its data directory, usually to another Orkestrator using the same directory. Close the other one and restart Orkestrator to resume them.";
    case "another-backend":
      return "Automations fire in another Orkestrator that is using this data directory, not in this one. They run while that one is running.";
    case "newer-data-directory":
      return "Automations do not fire on this backend because a newer Orkestrator wrote its data directory. Update Orkestrator to run them here.";
  }
}

/** Owner key: the indexed row owner, used to list and delete one owner's schedules. */
export function scheduleOwnerKey(owner: ScheduleOwner): string {
  switch (owner.kind) {
    case "operator":
      return "operator";
    case "control-mcp":
      return `control-mcp:${owner.credentialId}`;
    case "agent":
      return `env:${owner.environmentId}`;
    case "coordinator":
      return owner.role === "main"
        ? `coordinator:${owner.coordinatorId}`
        : `coordinator:${owner.coordinatorId}:${owner.conversationId}`;
  }
}

export function scheduleOwnerProjectId(owner: ScheduleOwner): string | undefined {
  return owner.kind === "agent" || owner.kind === "coordinator" ? owner.projectId : undefined;
}

/** Project a schedule's action targets, when it names one. */
export function scheduleActionProjectId(action: ScheduleAction): string | undefined {
  if (action.kind === "launch") return action.projectId;
  if (action.kind === "graph") return action.request.projectId;
  if (action.kind === "tell") return action.launch?.projectId;
  if (action.kind === "action" && typeof action.input.projectId === "string") {
    return action.input.projectId;
  }
  return undefined;
}

/** Environments a schedule's action targets, used to pause it when one is deleted. */
export function scheduleActionEnvironmentIds(action: ScheduleAction): string[] {
  if (action.kind === "prompt") return [action.environmentId];
  if (action.kind === "graph") {
    return action.request.environment.kind === "existing"
      ? [action.request.environment.environmentId]
      : [];
  }
  // A `tell` says what to do when its target is gone, so it is never paused for it.
  if (action.kind !== "action") return [];
  const ids: string[] = [];
  for (const key of ["environmentId", "toEnvironmentId"]) {
    const value = action.input[key];
    if (typeof value === "string" && value) ids.push(value);
  }
  const session = decodePublicSessionId(action.input.sessionId);
  if (session) ids.push(session.environmentId);
  return ids;
}

// ---------------------------------------------------------------------------
// Trigger input

export interface ScheduleTriggerInput {
  /** One-shot: `HH:MM`, `YYYY-MM-DDTHH:MM`, an ISO time with an offset, or `+15m`. */
  at?: string;
  /** Five-field cron expression or a macro such as `@daily`. */
  cron?: string;
  /** Fixed interval in seconds (at least 60). */
  everySeconds?: number;
  /** First interval slot; defaults to now + interval. Same forms as `at`. */
  startAt?: string;
}

export class ScheduleInputError extends Error {}

/** Normalizes a trigger, resolving one-shot and interval times against `nowMs`. */
export function normalizeScheduleTrigger(
  input: ScheduleTriggerInput,
  timeZone: string,
  nowMs: number,
): TimedScheduleTrigger {
  const given = [
    input.at !== undefined,
    input.cron !== undefined,
    input.everySeconds !== undefined,
  ];
  if (given.filter(Boolean).length !== 1) {
    throw new ScheduleInputError("Give exactly one of at, cron or everySeconds");
  }
  try {
    if (input.at !== undefined) {
      const at = resolveOneShotTime(input.at, timeZone, nowMs);
      if (at <= nowMs) throw new ScheduleInputError("at must be in the future");
      return { kind: "once", at: new Date(at).toISOString() };
    }
    if (input.cron !== undefined) {
      const cron = parseCronExpression(input.cron);
      if (nextCronFire(cron, timeZone, nowMs) === null) {
        throw new ScheduleInputError("That cron expression never fires");
      }
      return { kind: "cron", expression: cron.source };
    }
    const everySeconds = input.everySeconds!;
    if (
      !Number.isInteger(everySeconds) ||
      everySeconds < SCHEDULED_JOB_LIMITS.minIntervalSeconds ||
      everySeconds > SCHEDULED_JOB_LIMITS.maxIntervalSeconds
    ) {
      throw new ScheduleInputError(
        `everySeconds must be a whole number from ${SCHEDULED_JOB_LIMITS.minIntervalSeconds} to ${SCHEDULED_JOB_LIMITS.maxIntervalSeconds}`,
      );
    }
    const anchor =
      input.startAt !== undefined
        ? resolveOneShotTime(input.startAt, timeZone, nowMs)
        : nowMs + everySeconds * 1000;
    return { kind: "interval", everySeconds, anchorAt: new Date(anchor).toISOString() };
  } catch (error) {
    if (error instanceof ScheduleTimeError) throw new ScheduleInputError(error.message);
    throw error;
  }
}

export function normalizeTimeZone(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (!isValidTimeZone(value)) throw new ScheduleInputError(`Unknown time zone "${String(value)}"`);
  return value;
}

/** The first slot strictly after `afterMs`, or null when there is none. */
export function nextScheduleSlot(
  trigger: ScheduleTrigger,
  timeZone: string,
  afterMs: number,
): number | null {
  switch (trigger.kind) {
    case "once": {
      const at = Date.parse(trigger.at);
      return at > afterMs ? at : null;
    }
    case "cron":
      return nextCronFire(parseCronExpression(trigger.expression), timeZone, afterMs);
    case "interval": {
      const anchor = Date.parse(trigger.anchorAt);
      const every = trigger.everySeconds * 1000;
      if (anchor > afterMs) return anchor;
      const steps = Math.floor((afterMs - anchor) / every) + 1;
      return anchor + steps * every;
    }
    case "event":
      return null;
  }
}

/** Plain-language description of a trigger, for lists and tool results. */
export function describeScheduleTrigger(trigger: ScheduleTrigger, timeZone: string): string {
  switch (trigger.kind) {
    case "event":
      return describeAutomationTrigger(trigger);
    case "once":
      return `once at ${trigger.at}`;
    case "cron":
      return `cron "${trigger.expression}" (${timeZone})`;
    case "interval": {
      const seconds = trigger.everySeconds;
      const text =
        seconds % 86_400 === 0
          ? `${seconds / 86_400}d`
          : seconds % 3_600 === 0
            ? `${seconds / 3_600}h`
            : seconds % 60 === 0
              ? `${seconds / 60}m`
              : `${seconds}s`;
      return `every ${text}`;
    }
  }
}

export function isScheduleFireSettled(fire: ScheduleFire): boolean {
  return fire.state === "succeeded" || fire.state === "failed" || fire.state === "skipped";
}

/**
 * Validates a `tell` action's own shape. Who may be told, and whether the
 * role exists, is the executor's question.
 */
export function normalizeTellAction(
  action: Record<string, unknown>,
  launch: (raw: unknown) => ScheduleAction,
): ScheduleTellAction {
  const raw = action.to ?? { kind: "owner" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ScheduleInputError("action.to must say who to tell");
  }
  const target = raw as Record<string, unknown>;
  const text = (value: unknown, field: string, max = 200): string => {
    if (typeof value !== "string" || !value.trim() || value.length > max) {
      throw new ScheduleInputError(`${field} is required, at most ${max} characters`);
    }
    return value.trim();
  };
  let to: ScheduleTellTarget;
  if (target.kind === "event") {
    to = { kind: "event", role: text(target.role, "action.to.role") };
  } else if (target.kind === "tab") {
    to = {
      kind: "tab",
      environmentId: text(target.environmentId, "action.to.environmentId"),
      tabId: text(target.tabId, "action.to.tabId"),
    };
  } else if (target.kind === "owner") {
    to = { kind: "owner" };
  } else {
    throw new ScheduleInputError("action.to.kind must be event, tab or owner");
  }
  const ifGone = action.ifGone ?? "alert";
  if (ifGone !== "alert" && ifGone !== "launch") {
    throw new ScheduleInputError("action.ifGone must be alert or launch");
  }
  let fallback: Extract<ScheduleAction, { kind: "launch" }> | undefined;
  if (ifGone === "launch") {
    const normalized = launch({
      ...(typeof action.launch === "object" && action.launch !== null ? action.launch : {}),
      kind: "launch",
    });
    if (normalized.kind !== "launch") throw new ScheduleInputError("action.launch is not a launch");
    fallback = normalized;
  }
  return {
    kind: "tell",
    to,
    message: text(action.message, "action.message", AUTOMATION_LIMITS.tellMessageMaxChars),
    ...(ifGone === "launch" ? { ifGone } : {}),
    ...(fallback ? { launch: fallback } : {}),
  };
}
