import { AGENT_PLATFORM_LABELS, AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import type { AutomationEventType } from "@orkestrator/protocol/automation-events";
import { goalIsRunning } from "@orkestrator/protocol/native-agent-goal";
import {
  nativeAgentSessionBackendTitle,
  type Environment,
  type PersistedNativeAgentSession,
  type PersistedPromptQueue,
} from "../../models.js";
import { nativePromptQueueKey } from "../../public-api/index.js";
import type { EventReading, EventSource, ReadContext, ReadingEvent } from "../types.js";
import {
  environmentField,
  environmentsOf,
  offered,
  onChange,
  places,
  projectField,
  projectNames,
  shortName,
  type ChangesHost,
  type PlacesHost,
} from "./shared.js";

/**
 * Agent turns: an agent stopped working, or waits for the user.
 *
 * The state is durable (the session's dispatched requests and their recorded
 * outcomes), so a turn that ended while nobody looked is found later. What a
 * live agent is doing right now can only hold an event back.
 */

export interface TurnsHost {
  storage: PlacesHost &
    ChangesHost & {
      listNativeAgentSessions(): Promise<PersistedNativeAgentSession[]>;
      getPromptQueue(key: string): Promise<PersistedPromptQueue | null>;
    };
  /** What the agent is observed doing now. */
  activity(session: PersistedNativeAgentSession): AgentActivityState | "unknown";
  onActivity(listener: () => void): () => void;
  now?: () => number;
}

/** A wait shorter than this was answered by a rule or by someone looking at it. */
const WAITING_SETTLE_MS = 15_000;
/** How long a finished turn's outcome may take to be recorded before it is reported without. */
const OUTCOME_GRACE_MS = 90_000;

const sessionField = {
  name: "session",
  label: "Agent",
  description: "One agent tab, as <environment id>/<tab id>",
  lookup: true,
  identifies: true,
} as const;
const agentField = {
  name: "agent",
  label: "Agent type",
  description: "Which kind of agent it is",
  choices: AGENT_PLATFORMS.map((value) => ({ value, label: AGENT_PLATFORM_LABELS[value] })),
};
const shared = {
  area: "agents",
  areaLabel: "Agents",
  about: "agent",
  targets: [
    { role: "session", label: "The agent itself", description: "The tab the event is about" },
  ],
  timing:
    "Agents running in a terminal (tmux) tab are not covered. Only agent tabs report their turns.",
};

const ENDED: AutomationEventType = {
  ...shared,
  name: "turn.ended",
  label: "Agent finished",
  description: "An agent stopped working and has nothing more queued",
  signal: "neutral",
  fields: [
    sessionField,
    environmentField,
    projectField,
    agentField,
    {
      name: "outcome",
      label: "Outcome",
      description: "How its turn ended",
      choices: [
        { value: "completed", label: "Completed" },
        { value: "failed", label: "Failed" },
        { value: "stopped", label: "Stopped by someone" },
        { value: "unknown", label: "Not known" },
      ],
    },
  ],
  check:
    "Its last turn has ended, and it is not working, waiting, running a goal or holding queued prompts",
};
const WAITING: AutomationEventType = {
  ...shared,
  name: "turn.waiting",
  label: "Agent waits for you",
  description: "An agent has waited at least 15 seconds for an answer, an approval or a secret",
  signal: "neutral",
  fields: [sessionField, environmentField, projectField, agentField],
  check: "It is waiting for an answer now",
};

export interface AgentTab {
  environmentId: string;
  tabId: string;
}

const sessionValue = (tab: AgentTab) => `${tab.environmentId}/${tab.tabId}`;

export function parseSessionValue(value: string): AgentTab | null {
  const at = value.indexOf("/");
  return at > 0 && at < value.length - 1
    ? { environmentId: value.slice(0, at), tabId: value.slice(at + 1) }
    : null;
}

/** The tab a session belongs to; null for a workflow's or a coordinator's session. */
function tabOf(session: PersistedNativeAgentSession): AgentTab | null {
  if (session.owner?.kind === "coordinator") return null;
  const prefix = `env-${session.environmentId}:`;
  return session.logicalSessionKey.startsWith(prefix)
    ? {
        environmentId: session.environmentId,
        tabId: session.logicalSessionKey.slice(prefix.length),
      }
    : null;
}

export class TurnsSource implements EventSource {
  readonly id = "turns";
  readonly types = [ENDED, WAITING];
  private readonly now: () => number;
  /** When the last read of this process began: an outcome recorded since is fresh. */
  private readAt: number | null = null;
  private changed: (() => void) | null = null;
  private recheck: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: TurnsHost) {
    this.now = host.now ?? Date.now;
  }

  watch(changed: () => void): () => void {
    this.changed = changed;
    const stops = [
      this.host.onActivity(changed),
      onChange(this.host.storage, ["prompt-queue", "environment"], changed),
    ];
    return () => {
      for (const stop of stops) stop();
      this.changed = null;
      if (this.recheck) clearTimeout(this.recheck);
      this.recheck = null;
    };
  }

  async read(context: ReadContext) {
    const startedAt = this.now();
    const [sessions, environments] = await Promise.all([
      this.host.storage.listNativeAgentSessions(),
      this.host.storage.loadEnvironments(),
    ]);
    const byId = new Map(environments.map((item) => [item.id, item]));
    const readings: EventReading[] = [];
    for (const session of sessions) {
      const tab = tabOf(session);
      const environment = tab && byId.get(tab.environmentId);
      if (tab && environment) {
        readings.push(await this.readSession(session, tab, environment, context));
      }
    }
    this.readAt = startedAt;
    return { readings };
  }

  private async readSession(
    session: PersistedNativeAgentSession,
    tab: AgentTab,
    environment: Environment,
    context: ReadContext,
  ): Promise<EventReading> {
    const subject = sessionValue(tab);
    const previous = context.previous(subject);
    const activity = this.host.activity(session);
    const request = session.dispatchedRequestIds?.at(-1);
    const turn = session.lastDispatchedTurn;
    const requests = [
      ...(request ? [request] : []),
      // A steer has its own id but belongs to the turn it was sent into.
      ...(turn?.modelRequestId && turn.requestId === request ? [turn.modelRequestId] : []),
    ];
    const causes = requests.map((id) => `request:${id}`);
    const who = `${AGENT_PLATFORM_LABELS[session.agent]} in “${shortName(environment.name)}”`;
    const reading = (
      state: string,
      events: ReadingEvent[],
      memory: Record<string, string> = {},
    ): EventReading => ({
      subject,
      projectId: environment.projectId,
      environmentId: environment.id,
      facts: {
        session: subject,
        environment: environment.id,
        project: environment.projectId,
        agent: session.agent,
      },
      state: `${request ?? "new"}:${state}`,
      events,
      memory,
    });

    // The turn reported last, for as long as the agent is not idle: it is not
    // finished now, but the same turn is not reported a second time either.
    const told = previous?.keys[ENDED.name];
    const kept: ReadingEvent[] =
      told === undefined
        ? []
        : [{ type: ENDED.name, key: told, summary: `${who} finished before`, kept: true }];

    const asked = environment.pendingUserRequests?.find((item) => item.tabId === tab.tabId);
    if (activity === "waiting" || asked) {
      const wait = asked?.id ?? `turn:${request ?? ""}`;
      const known = previous?.memory.wait === wait ? previous.memory.waitSince : undefined;
      const since = known ?? new Date(this.now()).toISOString();
      const left = Date.parse(since) + WAITING_SETTLE_MS - this.now();
      if (left > 0) this.lookAgain(left);
      return reading(
        "waiting",
        left > 0
          ? kept
          : [
              ...kept,
              {
                type: WAITING.name,
                key: `${wait}@${since}`,
                summary: `${who} is waiting for an answer`,
                causes,
                ...(asked && Number.isFinite(Date.parse(asked.since))
                  ? {
                      occurredAt: new Date(
                        Date.parse(asked.since) + WAITING_SETTLE_MS,
                      ).toISOString(),
                    }
                  : {}),
              },
            ],
        { wait, waitSince: since },
      );
    }

    const outcome = turnOutcome(session, requests, this.now());
    if (outcome === null) {
      const stopped = environment.environmentType !== "local" && environment.status !== "running";
      return {
        ...reading("working", kept),
        ...(request && stopped && activity === "unknown"
          ? { unreadable: "Its environment is not running, so whether it finished is not known" }
          : {}),
        // Not observed since the backend started; an earlier wait may go on.
        ...(activity === "unknown" && previous?.keys[WAITING.name] ? { deferred: true } : {}),
      };
    }
    if (activity === "working" || (await this.busy(session))) return reading("working", kept);
    const observedAt = Date.parse(recordedOutcome(session, requests)?.observedAt ?? "");
    return reading(`ended:${outcome}`, [
      {
        type: ENDED.name,
        key: request ?? "",
        facts: { outcome },
        summary: `${who} ${OUTCOME_TEXT[outcome]}`,
        causes,
        // After a restart an old end is recorded as if it were new.
        ...(this.readAt !== null && observedAt >= this.readAt
          ? { occurredAt: new Date(observedAt).toISOString() }
          : {}),
      },
    ]);
  }

  /** Whether more work follows the turn that ended. */
  private async busy(session: PersistedNativeAgentSession): Promise<boolean> {
    if (session.pendingDispatch || session.pendingSteer || session.waitingSteers?.length) {
      return true;
    }
    if (session.goal && goalIsRunning(session.goal.status)) return true;
    const queue = await this.host.storage.getPromptQueue(
      nativePromptQueueKey(session.agent, session.logicalSessionKey),
    );
    return (queue?.messages.length ?? 0) > 0 || Boolean(queue?.inFlight);
  }

  private lookAgain(ms: number): void {
    if (!this.changed || this.recheck) return;
    this.recheck = setTimeout(() => {
      this.recheck = null;
      this.changed?.();
    }, ms);
    (this.recheck as { unref?: () => void }).unref?.();
  }

  async choices(field: string, filter: { projectId?: string }) {
    if (field !== sessionField.name) {
      return (await places.choices(this.host.storage, field, filter)) ?? [];
    }
    const [environments, sessions, projects] = await Promise.all([
      environmentsOf(this.host.storage, filter),
      this.host.storage.listNativeAgentSessions(),
      projectNames(this.host.storage),
    ]);
    const byId = new Map(environments.map((item) => [item.id, item]));
    return offered(
      sessions
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .flatMap((session) => {
          const tab = tabOf(session);
          const environment = tab && byId.get(tab.environmentId);
          if (!tab || !environment) return [];
          const title = nativeAgentSessionBackendTitle(session)?.title;
          return [
            {
              value: sessionValue(tab),
              label: `${shortName(environment.name)} · ${AGENT_PLATFORM_LABELS[session.agent]}`,
              detail: title ?? projects.get(environment.projectId) ?? "",
            },
          ];
        }),
    );
  }

  async label(
    field: string,
    value: string,
    filter: { projectId?: string } = {},
  ): Promise<string | null> {
    if (field !== sessionField.name) return places.label(this.host.storage, field, value, filter);
    const found = await this.find(value, filter);
    return found
      ? `${shortName(found.environment.name)} · ${AGENT_PLATFORM_LABELS[found.session.agent]}`
      : null;
  }

  async exists(
    field: string,
    value: string,
    filter: { projectId?: string } = {},
  ): Promise<boolean | null> {
    if (field !== sessionField.name) return places.exists(this.host.storage, field, value, filter);
    return (await this.find(value, filter)) !== null;
  }

  async resolveTarget(event: { facts: Record<string, string> }) {
    return parseSessionValue(event.facts.session ?? "");
  }

  private async find(value: string, filter: { projectId?: string }) {
    const environments = await environmentsOf(this.host.storage, filter);
    for (const session of await this.host.storage.listNativeAgentSessions()) {
      const tab = tabOf(session);
      if (!tab || sessionValue(tab) !== value) continue;
      const environment = environments.find((item) => item.id === tab.environmentId);
      if (environment) return { session, environment };
    }
    return null;
  }
}

type Outcome = "completed" | "failed" | "stopped" | "unknown";

const OUTCOME_TEXT: Record<Outcome, string> = {
  completed: "finished",
  failed: "stopped on an error",
  stopped: "was stopped",
  unknown: "is no longer working",
};

const recordedOutcome = (session: PersistedNativeAgentSession, requests: readonly string[]) =>
  session.turnOutcomes?.findLast((item) => requests.includes(item.requestId));

/** How the newest turn ended, or null while that is not settled. */
function turnOutcome(
  session: PersistedNativeAgentSession,
  requests: readonly string[],
  nowMs: number,
): Outcome | null {
  if (requests.length === 0) return null;
  if (requests.some((id) => session.interruptedRequestIds?.includes(id))) return "stopped";
  const recorded = recordedOutcome(session, requests);
  if (recorded) return recorded.outcome;
  const { activityTurn } = session;
  const settled =
    activityTurn?.state === "settled" &&
    activityTurn.providerSessionId === session.providerSessionId &&
    activityTurn.requestId !== undefined &&
    requests.includes(activityTurn.requestId);
  return settled && nowMs - Date.parse(session.updatedAt) > OUTCOME_GRACE_MS ? "unknown" : null;
}
