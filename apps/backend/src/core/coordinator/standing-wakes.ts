/**
 * Wakes a main coordinator that went idle while the user's standing
 * instruction is active and nothing else will wake it
 * (docs/architecture/coordinator.md, "Waking an idle coordinator").
 *
 * The wake is a backend notice: it grants nothing, needs nobody's approval and
 * asks for one of three answers. Nothing here keeps a clock of its own. The
 * coordinator repair sweep calls {@link CoordinatorStandingWakes.sweep} every
 * minute, and the count, the waits and the stop are on the conversation
 * (`coordinator-standing-wake.ts`), so a restart carries them on.
 */
import { randomUUID } from "node:crypto";
import {
  AGENT_MAIL_HOURLY_LIMIT_REASON,
  AGENT_MAIL_LOOP_BUDGET_REASON,
  agentMailStatusBudgetKey,
  normalizeAgentMessagingSettings,
  type AgentMailMessageSummary,
  type MailboxPresence,
} from "@orkestrator/protocol/agent-mail";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  coordinatorConversationRunnable,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorConversation,
  type CoordinatorWorkflowAssociation,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import {
  inlineCoordinatorContextText,
  type CoordinatorOpenWorkItem,
  type CoordinatorWaitingOn,
} from "@orkestrator/protocol/coordinator-context";
import {
  activeStandingInstruction,
  STANDING_INSTRUCTION_TOOL,
  type CoordinatorStandingInstruction,
} from "@orkestrator/protocol/coordinator-standing-instruction";
import {
  parseStandingWake,
  standingWakeTurn,
  type CoordinatorStandingWake,
} from "@orkestrator/protocol/coordinator-standing-wake";
import { createLogger, logErrorKind } from "@orkestrator/protocol/logger";
import type { StorageService } from "../storage/index.js";
import {
  agentMessagingEnabled,
  listCoordinatorOpenWork,
  readCoordinatorWaitingOn,
} from "./context-reads.js";
import type { CoordinatorWorkReadings } from "./work-readings.js";

const log = createLogger("coordinator");

/**
 * How long the coordinator has to have been idle before each wake in a row,
 * and so how many there are.
 *
 * Two minutes lets work that just started register and lets a notice already
 * on its way arrive (they are held up to 20 s), and two sweeps see the same
 * state. A wake that started nothing was most likely answered by something
 * that needs time, such as a provider fault or a machine coming back, so the
 * next ones wait 10 and 30 minutes. A third wake that starts nothing is not
 * going to be helped by a fourth: the user then hears about it within the
 * hour rather than in the morning.
 */
export const STANDING_WAKE_WAITS_MS: readonly number[] = [2 * 60_000, 10 * 60_000, 30 * 60_000];
/**
 * After a wake whose turn could not run (usage limit, sign-in, no delivery)
 * and while nothing says it could run now: how long until the next try.
 */
export const STANDING_WAKE_BLOCKED_WAITS_MS: readonly number[] = [
  30 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000,
  4 * 60 * 60_000,
];
/** How often a used-up or signed-out account is asked about while a wake is due. */
export const STANDING_WAKE_CAPACITY_RECHECK_MS = 10 * 60_000;
/**
 * Work the session itself left running in the background (a shell, a
 * subagent) resumes it when it reports. A server or a watcher never does, so
 * it holds a wake no longer than this.
 */
export const STANDING_WAKE_BACKGROUND_HOLD_MS = 30 * 60_000;
/** How many open items a wake lists. */
export const STANDING_WAKE_OPEN_ITEMS = 10;
const WAKE_TEXT_CHARS = 1_000;

export interface StandingWakeSession {
  environmentId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
}

/** How the session's newest turn ended, and what it left running. */
export interface StandingWakeTurnEnd {
  /**
   * `usage-limit` and `signed-out`: the turn could not run. `interrupted`: the
   * user stopped it. `pending`: not known yet, ask again on the next sweep.
   */
  end: "ended" | "usage-limit" | "signed-out" | "interrupted" | "pending";
  backgroundWork: boolean;
  goalRunning: boolean;
}

/** Whether the session's next turn could run, when that can be read. */
export type StandingWakeCapacity =
  | { state: "ready" | "signed-out" | "unknown" }
  /** `resetsAt` (epoch ms) is absent when the provider named none. */
  | { state: "limited"; resetsAt?: number };

/** What the wakes ask about a live session and its account (`standing-wake-host.ts`). */
export interface StandingWakeHost {
  presence(session: StandingWakeSession): Promise<MailboxPresence>;
  turnEnd(session: StandingWakeSession): Promise<StandingWakeTurnEnd>;
  runningSuborks(session: StandingWakeSession): number;
  providerAllowed(platform: AgentPlatform, projectId: string): Promise<boolean>;
  capacity(session: StandingWakeSession): Promise<StandingWakeCapacity>;
}

export interface CoordinatorStandingWakesOptions {
  storage: StorageService;
  readings?: CoordinatorWorkReadings;
  host: StandingWakeHost;
  now?: () => number;
}

interface Target {
  workspace: CoordinatorWorkspace;
  main: CoordinatorConversation;
  instruction: CoordinatorStandingInstruction;
  turn: string;
  session: StandingWakeSession;
}

const after = (value: string | undefined, than: string): boolean =>
  Date.parse(value ?? "") > Date.parse(than);

/** When this record's work was last started, by its coordinator. */
function startedAt(association: CoordinatorWorkflowAssociation): Array<string | undefined> {
  if (association.pending || association.resourceId.startsWith("pending:")) return [];
  return [
    // A follow is made by the backend when a pull request appears.
    association.kind === "pull-request" ? undefined : association.createdAt,
    association.delegation?.requestedAt,
    association.addressingStartedAt,
    association.pullRequest?.resolve?.requestedAt,
    association.pullRequest?.publication?.requestedAt,
  ];
}

function startedWorkSince(
  workflows: readonly CoordinatorWorkflowAssociation[],
  coordinatorId: string,
  since: string,
): boolean {
  return workflows.some(
    (association) =>
      association.coordinatorId === coordinatorId &&
      startedAt(association).some((at) => after(at, since)),
  );
}

const any = (counts: CoordinatorWaitingOn["pending"]): boolean =>
  Object.values(counts ?? {}).some((value) => (value ?? 0) > 0);

/** Whether mail is on its way that starts a turn without anyone acting. */
function arriving(message: AgentMailMessageSummary): boolean {
  if (message.rideAlong && !message.userReleasedAt) return false;
  return (
    message.placement === "pending-inject" ||
    (message.placement === "inject-held" &&
      message.placementReason !== AGENT_MAIL_LOOP_BUDGET_REASON)
  );
}

/** The record with its count started again. What was said in this turn still stands. */
function restarted(wake: CoordinatorStandingWake): CoordinatorStandingWake {
  return {
    instructionId: wake.instructionId,
    attempts: 0,
    ...(wake.idle ? { idle: wake.idle } : {}),
    ...(wake.needsUser ? { needsUser: wake.needsUser } : {}),
  };
}

const KIND_NAMES: Partial<Record<CoordinatorWorkflowAssociation["kind"], string>> = {
  environment: "worker",
  "build-pipeline": "build pipeline",
  "multi-review": "Multi Review",
  "pull-request": "pull request",
  "graph-run": "graph run",
  "feature-plan": "feature plan",
};

const STANDING_TEXT: Record<CoordinatorOpenWorkItem["standing"], string> = {
  pending: "running",
  stopped: "stopped until someone acts",
  quiet: "running, but its updates are off in Settings",
  unsure: "may end without a report",
  ready: "waits only for the merge",
};

const quoted = (text: string, max: number): string => {
  const line = inlineCoordinatorContextText(text);
  return JSON.stringify(line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line);
};

/** What is open but waits for someone, one line each. */
export function standingWakeOpenLines(
  items: readonly CoordinatorOpenWorkItem[],
  workflows: readonly CoordinatorWorkflowAssociation[],
): string[] {
  const byId = new Map(workflows.map((association) => [association.id, association]));
  const lines = items.slice(0, STANDING_WAKE_OPEN_ITEMS).map((item) => {
    const association = byId.get(item.associationId);
    const what = (association && KIND_NAMES[association.kind]) ?? "work";
    const name = item.name ?? association?.pullRequest?.prUrl ?? association?.resourceId;
    return `- ${what}${name ? ` ${quoted(name, 120)}` : ""}: ${STANDING_TEXT[item.standing]}`;
  });
  const more = items.length - lines.length;
  return more > 0 ? [...lines, `- and ${more} more (list_workflows with openOnly)`] : lines;
}

export function renderStandingWake(
  instruction: CoordinatorStandingInstruction,
  openLines: readonly string[],
  attempt: number,
): string {
  const last = attempt >= STANDING_WAKE_WAITS_MS.length;
  return [
    "This is Orkestrator's automatic check, not a message from the user. Your last turn ended, the user's standing instruction is still active, and no running work or timer will wake you.",
    "",
    `The user's words: ${quoted(instruction.text, WAKE_TEXT_CHARS)}`,
    ...(instruction.endsWhen
      ? [`It ends when: ${quoted(instruction.endsWhen, WAKE_TEXT_CHARS)}`]
      : []),
    "",
    ...(openLines.length > 0
      ? ["Open, but waiting for someone:", ...openLines]
      : ["Nothing you started is open."]),
    "",
    "Do one of these now:",
    "1. Start the next piece of work.",
    `2. If the instruction is done, call ${STANDING_INSTRUCTION_TOOL} with action finish.`,
    `3. If everything left needs the user, call ${STANDING_INSTRUCTION_TOOL} with action needs_user and say in text what they must decide. You are then not woken again until something changes.`,
    "",
    "This grants no permission: every approval rule still applies." +
      (last
        ? " This is the last of these checks: if this turn starts no new work, the user is told that you stopped."
        : ""),
  ].join("\n");
}

export class CoordinatorStandingWakes {
  private readonly storage: StorageService;
  private readonly host: StandingWakeHost;
  private readonly now: () => number;
  private readonly startedAt: number;
  private running: Promise<void> | null = null;
  private stopping = false;
  /**
   * When an account that had no room is asked about again, by conversation. In
   * memory: a restart only asks once more.
   */
  private readonly capacityCheckAt = new Map<string, number>();

  constructor(private readonly options: CoordinatorStandingWakesOptions) {
    this.storage = options.storage;
    this.host = options.host;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** No wake is sent after this; a sweep in progress ends at its next step. */
  stop(): void {
    this.stopping = true;
  }

  /** One look at every coordinator with an active instruction. Joins a running one. */
  sweep(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    const snapshot = await this.storage.coordinators.readCoordinatorSnapshot();
    const now = this.now();
    const targets = snapshot.workspaces.flatMap((workspace) => this.target(workspace, now) ?? []);
    const live = new Set(targets.map(({ main }) => main.id));
    for (const id of this.capacityCheckAt.keys()) {
      if (!live.has(id)) this.capacityCheckAt.delete(id);
    }
    if (targets.length === 0 || !(await agentMessagingEnabled(this.storage))) return;
    const config = await this.storage.loadConfig();
    if (normalizeAgentMessagingSettings(config.global.agentMessaging).paused) return;
    for (const target of targets) {
      if (this.stopping) return;
      const scope = target.workspace.id;
      try {
        await this.advance(target, snapshot.workflows);
        log.recovered("standing-wake.failed", scope);
      } catch (error) {
        // One coordinator's fault must not hold the others; the next sweep retries.
        log.throttled("warn", "standing-wake.failed", {
          scope,
          error,
          fields: () => ({ coordinatorId: scope, kind: logErrorKind(error) }),
        });
      }
    }
  }

  /** The workspace's main conversation, when this feature is about it at all. */
  private target(workspace: CoordinatorWorkspace, now: number): Target | undefined {
    if (workspace.projectId === ORKESTRATOR_WORKSPACE_ID) return undefined;
    const main = coordinatorMainConversation(workspace);
    // Paused, still starting, failed to start, or without an agent: it waits.
    if (!main?.agent || !coordinatorConversationRunnable(workspace, main)) return undefined;
    const instruction = activeStandingInstruction(main.standingInstruction, now);
    const turn = standingWakeTurn(main);
    if (!instruction || !turn) return undefined;
    return {
      workspace,
      main,
      instruction,
      turn,
      session: {
        environmentId: coordinatorRuntimeId(workspace.id, main.id),
        agent: main.agent,
        logicalSessionKey: main.logicalSessionKey,
      },
    };
  }

  private async advance(
    target: Target,
    workflows: readonly CoordinatorWorkflowAssociation[],
  ): Promise<void> {
    const { workspace, main, instruction, turn, session } = target;
    let wake: CoordinatorStandingWake = parseStandingWake(main.standingWake, instruction.id) ?? {
      instructionId: instruction.id,
      attempts: 0,
    };
    const save = async (next: CoordinatorStandingWake): Promise<boolean> => {
      const saved = await this.save(target, next);
      if (saved) wake = next;
      return saved;
    };

    // New work or a user message starts the count again, also after the stop.
    const since = wake.lastWake?.at ?? wake.stopped?.at;
    if (
      since &&
      (after(main.lastUserTurnStartedAt, since) || startedWorkSince(workflows, workspace.id, since))
    ) {
      if (!(await save(restarted(wake)))) return;
    }
    // Said in the newest turn. Work started after it was said takes it back.
    if (wake.needsUser?.turn === turn) {
      if (!startedWorkSince(workflows, workspace.id, wake.needsUser.at)) return;
      const { needsUser: _needsUser, ...rest } = wake;
      if (!(await save(rest))) return;
    }

    const presence = await this.host.presence(session);
    // `unknown` is a session nobody has looked at lately, as after a restart.
    // Mail delivery asks the provider itself before it starts a turn there.
    if (presence !== "idle" && presence !== "unknown") {
      // A turn can resume by itself, and a status question is no change.
      if (presence !== "draft" && !main.statusTurn && wake.idle?.turn === turn) {
        const { idle: _idle, ...rest } = wake;
        await save(rest);
      }
      return;
    }

    const input = {
      coordinatorId: workspace.id,
      projectId: workspace.projectId,
      suborks: this.host.runningSuborks(session),
      readings: this.options.readings,
    };
    const waiting = await readCoordinatorWaitingOn(this.storage, input);
    // Unreadable is never "nothing pending".
    if (!waiting) return;
    const { timers = 0, ...work } = waiting.pending ?? {};
    const working = waiting.total > 0 || any(work);
    if (working || timers > 0) {
      // A timer alone is no new work: one set on every wake would never end.
      if (working && since && !wake.lastWake?.doubtful && (wake.attempts > 0 || wake.stopped)) {
        const { idle: _idle, ...rest } = restarted(wake);
        await save(rest);
      } else if (wake.idle) {
        const { idle: _idle, ...rest } = wake;
        await save(rest);
      }
      return;
    }
    if (wake.stopped) return;

    const now = this.now();
    if (wake.idle?.turn !== turn) {
      await save({ ...wake, idle: { turn, since: new Date(now).toISOString() } });
      return;
    }
    const idleFor = now - Date.parse(wake.idle.since);
    const limitReached = wake.attempts >= STANDING_WAKE_WAITS_MS.length;
    const wait = STANDING_WAKE_WAITS_MS[limitReached ? 0 : wake.attempts]!;
    // Just after a start the observers have not looked yet, and mail kept over
    // the restart is only now being delivered.
    if (idleFor < wait || now - this.startedAt < STANDING_WAKE_WAITS_MS[0]!) return;

    const mailbox = (
      await this.storage.getAgentMailMailboxes([
        { environmentId: session.environmentId, tabId: main.tabId },
      ])
    ).mailboxes[0];
    if (!mailbox) return;
    const messages = mailbox.messages.filter(
      (message) => message.toIncarnationId === mailbox.descriptor.incarnationId,
    );
    if (messages.some(arriving)) return;
    // The user muted this conversation or set its mail to Off: no wake reaches it.
    if (mailbox.descriptor.mutedInbound || mailbox.descriptor.injectOverride === "off") return;

    const ended = await this.host.turnEnd(session);
    if (ended.end === "pending" || ended.goalRunning) return;
    // The user stopped it. It goes on when they, or mail, next start a turn.
    if (ended.end === "interrupted") return;
    if (ended.backgroundWork && idleFor < STANDING_WAKE_BACKGROUND_HOLD_MS) return;

    const couldNotRun = ended.end === "usage-limit" || ended.end === "signed-out";
    const { lastWake } = wake;
    if (lastWake && !lastWake.uncounted) {
      const undelivered =
        lastWake.turn === turn &&
        messages.find(({ requestId }) => requestId === lastWake.requestId)?.placement !==
          "injected";
      if (undelivered || (couldNotRun && lastWake.turn !== turn)) {
        const next: CoordinatorStandingWake = {
          ...wake,
          attempts: Math.max(0, wake.attempts - 1),
          blocked: (wake.blocked ?? 0) + 1,
          lastWake: { ...lastWake, uncounted: true },
        };
        // The next sweep goes on from the corrected count.
        await save(next);
        return;
      }
    }
    if (limitReached) {
      await this.markStopped(target, wake, "no-new-work");
      return;
    }

    const capacity = await this.capacity(main.id, session, now);
    if (capacity === "held") return;
    // A wake that failed although there seemed to be room is spaced out too.
    const failedBefore = lastWake?.uncounted && (couldNotRun || lastWake.turn === turn);
    if (failedBefore || (couldNotRun && capacity !== "ready")) {
      const spacing =
        STANDING_WAKE_BLOCKED_WAITS_MS[
          Math.min(Math.max(0, (wake.blocked ?? 1) - 1), STANDING_WAKE_BLOCKED_WAITS_MS.length - 1)
        ]!;
      const from = Math.max(Date.parse(wake.idle.since), Date.parse(lastWake?.at ?? "") || 0);
      if (now - from < spacing) return;
    }
    if (!(await this.host.providerAllowed(session.agent, workspace.projectId))) return;
    await this.send(target, wake, waiting, input, workflows);
  }

  /** `held` while the account is known to have no room or no sign-in. */
  private async capacity(
    conversationId: string,
    session: StandingWakeSession,
    now: number,
  ): Promise<"held" | "ready" | "unknown"> {
    if (now < (this.capacityCheckAt.get(conversationId) ?? 0)) return "held";
    const read = await this.host.capacity(session);
    if (read.state === "ready" || read.state === "unknown") {
      this.capacityCheckAt.delete(conversationId);
      return read.state;
    }
    // Asked again well before a far reset: the user may switch accounts.
    const recheck = now + STANDING_WAKE_CAPACITY_RECHECK_MS;
    const resetsAt = read.state === "limited" ? read.resetsAt : undefined;
    this.capacityCheckAt.set(
      conversationId,
      resetsAt && resetsAt > now ? Math.min(recheck, resetsAt) : recheck,
    );
    return "held";
  }

  private async send(
    target: Target,
    wake: CoordinatorStandingWake,
    waiting: CoordinatorWaitingOn,
    input: Parameters<typeof listCoordinatorOpenWork>[1],
    workflows: readonly CoordinatorWorkflowAssociation[],
  ): Promise<void> {
    const { workspace, main, instruction, turn, session } = target;
    // Throws when it cannot be read, and then no wake is sent.
    const open = await listCoordinatorOpenWork(this.storage, input);
    const attempts = wake.attempts + 1;
    const requestId = `standing-wake-${randomUUID()}`;
    const { blocked, ...rest } = wake;
    // Recorded first: a crash in between loses one wake, and never sends two.
    const claimed: CoordinatorStandingWake = {
      ...rest,
      attempts,
      ...(blocked && wake.lastWake?.uncounted ? { blocked } : {}),
      lastWake: {
        at: new Date(this.now()).toISOString(),
        turn,
        requestId,
        ...(any(waiting.unsure) || any(waiting.quiet) ? { doubtful: true as const } : {}),
      },
    };
    if (this.stopping || !(await this.save(target, claimed))) return;
    let message: Pick<AgentMailMessageSummary, "placement" | "placementReason">;
    try {
      message = await this.storage.sendAgentMail(
        {
          kind: "system",
          projectId: workspace.projectId,
          source: "workflow",
          resourceId: main.id,
        },
        {
          requestId,
          toEnvironmentId: session.environmentId,
          toTabId: main.tabId,
          subject: "Nothing is running, and your standing instruction is still active",
          body: renderStandingWake(instruction, standingWakeOpenLines(open, workflows), attempts),
        },
        // One key per coordinator: these wakes share the limits every notice has.
        { statusBudgetKey: agentMailStatusBudgetKey("standing-instruction", workspace.id) },
      );
    } catch (error) {
      await this.save(target, wake);
      throw error;
    }
    if (message.placement === "pending-inject" || message.placement === "injected") {
      log.info("standing-wake.sent", {
        projectId: workspace.projectId,
        coordinatorId: workspace.id,
        attempt: attempts,
      });
      return;
    }
    if (message.placementReason === AGENT_MAIL_LOOP_BUDGET_REASON) {
      await this.markStopped(target, { ...claimed, attempts: wake.attempts }, "wake-budget");
      return;
    }
    // The hourly limit releases it by itself; anything else delivered nothing.
    if (message.placementReason !== AGENT_MAIL_HOURLY_LIMIT_REASON) await this.save(target, wake);
  }

  /** No more wakes until something changes. The alerts list reads it from here. */
  private async markStopped(
    target: Target,
    wake: CoordinatorStandingWake,
    reason: NonNullable<CoordinatorStandingWake["stopped"]>["reason"],
  ): Promise<void> {
    const stopped = {
      at: new Date(this.now()).toISOString(),
      reason,
      wakes: wake.attempts,
    };
    if (!(await this.save(target, { ...wake, stopped }))) return;
    log.info("standing-wake.stopped", {
      projectId: target.workspace.projectId,
      coordinatorId: target.workspace.id,
      reason,
    });
  }

  /**
   * Stores the record if the conversation still is what this sweep looked at:
   * the same instruction, still active, and no turn since. A user's clear, a
   * new instruction or a turn that began meanwhile wins.
   */
  private async save(target: Target, next: CoordinatorStandingWake): Promise<boolean> {
    let saved = false;
    await this.storage.coordinators.mutateCoordinatorWorkspace(
      target.workspace.projectId,
      (workspace) => {
        const main = workspace?.conversations.find(({ id }) => id === target.main.id);
        if (
          workspace?.id !== target.workspace.id ||
          !main ||
          main.closedAt ||
          standingWakeTurn(main) !== target.turn ||
          activeStandingInstruction(main.standingInstruction, this.now())?.id !==
            target.instruction.id
        )
          return workspace;
        // The coordinator's own answer may have been saved since the read.
        const said = (value: unknown) =>
          parseStandingWake(value, target.instruction.id)?.needsUser?.at;
        const stored = said(main.standingWake);
        if (stored && stored !== said(target.main.standingWake)) return workspace;
        saved = true;
        return {
          ...workspace,
          conversations: workspace.conversations.map((item) =>
            item.id === main.id ? { ...item, standingWake: next } : item,
          ),
        };
      },
    );
    return saved;
  }
}
