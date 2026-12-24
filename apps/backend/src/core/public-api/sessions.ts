import { STARTUP_AGENT_TAB_ID } from "@orkestrator/protocol/tab-initial-prompt";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  coordinatorConversationRunnable,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import {
  nativeTabLogicalSessionKey,
  type PublicSessionActivity,
  type PublicSessionSummary,
} from "@orkestrator/protocol/public-api-resources";
import {
  coordinatorRuntimeEnvironment,
  openCoordinatorConversation,
} from "../coordinator/index.js";
import type { Environment, PersistedNativeAgentSession } from "../models.js";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { PublicActionError } from "./errors.js";
import { nativeTabsOfLayout, publicSessionSummary, type NativeTabInfo } from "./summaries.js";
import type { PublicActionContext } from "./types.js";

/**
 * Public session handles resolve to one native tab of one environment. The
 * backend resolves them from the persisted pane layout — never from whichever
 * tab a desktop happens to show — and a session whose tab no longer exists is
 * `not-found`, never silently replaced by a new conversation.
 *
 * Everything here is metadata-only: in-memory activity observations and the
 * last cached projection. Nothing hydrates a transcript, touches a bridge's
 * liveness routes, or re-attaches an idle provider session.
 */

export interface ResolvedSession {
  sessionId: string;
  environment: Environment;
  tab: NativeTabInfo;
  agent: AgentPlatform;
  logicalSessionKey: string;
  storageKey: string;
  record: PersistedNativeAgentSession | null;
  /** The steers being sent when `record` was read. */
  sendingSteerIds: readonly string[];
}

/**
 * A project Coordinator conversation is a session with no environment row and
 * no pane layout: it is the project's real checkout, never a disposable
 * workspace (docs/architecture/coordinator.md, "Ownership"). Its runtime id
 * resolves through the coordinator store to the synthetic environment the
 * native-agent service already uses, with its one conversation as its one tab.
 */
async function coordinatorSession(
  context: Pick<PublicActionContext, "command">,
  runtimeId: string,
): Promise<{ environment: Environment; tab: NativeTabInfo }> {
  const storage = context.command.storage;
  const open = await openCoordinatorConversation(storage, runtimeId);
  const project = open && (await storage.getProject(open.workspace.projectId));
  if (!open || !project) {
    throw new PublicActionError("not-found", "The Coordinator conversation no longer exists");
  }
  const { workspace, conversation } = open;
  if (!conversation.agent) {
    throw new PublicActionError(
      "not-ready",
      "This Coordinator conversation has no agent yet; choose one in the app first",
    );
  }
  return {
    // A paused Coordinator, or a conversation that failed to start, reads as
    // stopped, so prompting it is `not-ready`.
    environment: {
      ...coordinatorRuntimeEnvironment(runtimeId, { workspace, project }),
      status:
        coordinatorConversationRunnable(workspace, conversation) && project.localPath
          ? "running"
          : "stopped",
    },
    tab: {
      tabId: conversation.tabId,
      agent: conversation.agent,
      title: conversation.title.slice(0, 200),
      hasProviderSession: Boolean(conversation.providerSessionId),
    },
  };
}

export function isCoordinatorSession(session: Pick<ResolvedSession, "environment">): boolean {
  return coordinatorIdFromRuntimeId(session.environment.id) !== null;
}

async function environmentSessionTabs(
  context: Pick<PublicActionContext, "command">,
  environment: Environment | null,
): Promise<NativeTabInfo[]> {
  if (!environment) return [];
  const tabs = nativeTabsOfLayout(await context.command.storage.getPaneLayout(environment.id));
  const startup =
    environment.startupAgentSession ??
    (isAgentPlatform(environment.initialAgentPlatform)
      ? {
          tabId: STARTUP_AGENT_TAB_ID,
          agent: environment.initialAgentPlatform,
          style: "native",
          providerSessionId: undefined,
        }
      : undefined);
  if (
    environment.pendingAgentLaunch &&
    startup?.style === "native" &&
    isAgentPlatform(startup.agent) &&
    !tabs.some((tab) => tab.tabId === startup.tabId)
  ) {
    tabs.push({
      tabId: startup.tabId,
      agent: startup.agent,
      title: "Agent",
      hasProviderSession: Boolean(startup.providerSessionId),
    });
  }
  return tabs;
}

export async function resolveSession(
  context: Pick<PublicActionContext, "command">,
  target: { sessionId: string; environmentId: string; tabId: string },
): Promise<ResolvedSession> {
  const storage = context.command.storage;
  const coordinator = coordinatorIdFromRuntimeId(target.environmentId)
    ? await coordinatorSession(context, target.environmentId)
    : null;
  const environment =
    coordinator?.environment ?? (await storage.getEnvironment(target.environmentId));
  if (!environment)
    throw new PublicActionError("not-found", "The session's environment no longer exists");
  const tabs = coordinator ? [coordinator.tab] : await environmentSessionTabs(context, environment);
  const tab = tabs.find((candidate) => candidate.tabId === target.tabId);
  if (!tab)
    throw new PublicActionError("not-found", "The session no longer exists (its tab was closed)");
  const logicalSessionKey = nativeTabLogicalSessionKey(target.environmentId, target.tabId);
  const storageKey = nativeAgentSessionStorageKey(
    target.environmentId,
    tab.agent,
    logicalSessionKey,
  );
  const sendingSteerIds = sendingSteers(context, storageKey);
  const record = await storage.getNativeAgentSession(storageKey);
  return {
    sessionId: target.sessionId,
    environment,
    tab,
    agent: tab.agent,
    logicalSessionKey,
    storageKey,
    record: record && record.environmentId === target.environmentId ? record : null,
    sendingSteerIds,
  };
}

/** Read before the record they describe (`recoverableDispatchOf`). */
function sendingSteers(
  context: Pick<PublicActionContext, "command">,
  storageKey: string,
): readonly string[] {
  return context.command.nativeAgents?.sendingSteerIds?.(storageKey) ?? [];
}

/**
 * A session's activity. `runtime` (the default) is the turn state that
 * command admission and waits act on. `indicator` is what a person is shown:
 * `waiting` while an inline question is unanswered, even though the turn
 * keeps running or has ended.
 */
export function sessionActivity(
  context: Pick<PublicActionContext, "command">,
  session: {
    environmentId: string;
    agent: AgentPlatform;
    logicalSessionKey: string;
  },
  view: "runtime" | "indicator" = "runtime",
): PublicSessionActivity {
  const native = context.command.nativeAgents;
  if (!native) return "unknown";
  return native.sessionTurnActivitySnapshot(
    session.environmentId,
    session.agent,
    session.logicalSessionKey,
    view,
  );
}

/** Parked interactions plus unanswered inline questions; `null` when neither is known. */
function cachedInteractionCount(
  context: PublicActionContext,
  environmentId: string,
  agent: AgentPlatform,
  logicalSessionKey: string,
): number | null {
  const native = context.command.nativeAgents;
  const projection = native?.cachedProjectionSnapshot(environmentId, agent, logicalSessionKey);
  const inline =
    native?.sessionInlineQuestion?.(environmentId, agent, logicalSessionKey)?.count ?? 0;
  if (!projection) return inline > 0 ? inline : null;
  return (
    projection.interactions.filter(
      (interaction) => interaction.state === "pending" || interaction.state === "answering",
    ).length + inline
  );
}

export async function loadSessionSummary(
  context: PublicActionContext,
  target: { sessionId: string; environmentId: string; tabId: string },
): Promise<PublicSessionSummary> {
  const session = await resolveSession(context, target);
  return publicSessionSummary(
    session.environment.id,
    session.tab,
    session.record,
    sessionActivity(
      context,
      {
        environmentId: session.environment.id,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
      },
      "indicator",
    ),
    cachedInteractionCount(
      context,
      session.environment.id,
      session.agent,
      session.logicalSessionKey,
    ),
    session.sendingSteerIds,
  );
}

export async function listSessionSummaries(
  context: PublicActionContext,
  environmentId: string,
): Promise<PublicSessionSummary[]> {
  const storage = context.command.storage;
  const tabs = coordinatorIdFromRuntimeId(environmentId)
    ? [(await coordinatorSession(context, environmentId)).tab]
    : await environmentSessionTabs(context, await storage.getEnvironment(environmentId));
  const summaries: PublicSessionSummary[] = [];
  for (const tab of tabs) {
    const logicalSessionKey = nativeTabLogicalSessionKey(environmentId, tab.tabId);
    const storageKey = nativeAgentSessionStorageKey(environmentId, tab.agent, logicalSessionKey);
    const sendingSteerIds = sendingSteers(context, storageKey);
    const record = await storage.getNativeAgentSession(storageKey);
    summaries.push(
      publicSessionSummary(
        environmentId,
        tab,
        record && record.environmentId === environmentId ? record : null,
        sessionActivity(
          context,
          { environmentId, agent: tab.agent, logicalSessionKey },
          "indicator",
        ),
        cachedInteractionCount(context, environmentId, tab.agent, logicalSessionKey),
        sendingSteerIds,
      ),
    );
  }
  return summaries;
}
