import type { AgentInteractionKind } from "@orkestrator/protocol/agent-interactions";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  environmentAttentionItems,
  failureSource,
  newestFailuresFirst,
  type UnreadFailure,
} from "@orkestrator/protocol/attention-list";
import { failureWords } from "@orkestrator/protocol/environment-attention";
import { summarizePendingInteractions } from "@orkestrator/protocol/agent-registry";
import {
  isBuildPipeline,
  isCancelledBuildPipeline,
  type BuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import type { listWaitingOnUserCommand } from "@orkestrator/protocol/contract/domains/node-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorRuntimeId,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import {
  standingWakeNotice,
  standingWakeStopText,
} from "@orkestrator/protocol/coordinator-standing-wake";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  environmentDeletionFailure,
  environmentHasDeletionTombstone,
  repositoryHint,
  toNodeEnvironmentSummary,
} from "@orkestrator/protocol/node-summaries";
import { runWithTimeout } from "../abortable-timing.js";
import type { Environment } from "../models.js";
import { buildFailureReason } from "../workflow-failure-reason.js";
import { unreadEnvironmentFailures } from "../storage/index.js";
import { nativeTabsOfLayout } from "../public-api/index.js";
import {
  listUnfinishedDeletions,
  openAgentCards,
  pendingCredentialRequests,
} from "../environments/index.js";
import type { CommandContext } from "./context.js";
import { toClientEnvironment } from "./terminal.js";

/**
 * `list_waiting_on_user`: every question, approval and error on this machine
 * that waits on the user, for the projects asked about.
 *
 * It reads what the backend already holds plus the same bounded, cached
 * pending-interactions read `attention.list` uses. It starts nothing, wakes no
 * agent and hydrates no transcript. A read that fails is never dropped: an
 * agent known to be waiting is listed with a generic title, and anything else
 * is named under its project's `unreadable`.
 *
 * What counts as a failure is decided by `attention-list`, which the window's
 * alerts and the app icon's badge read too.
 *
 * It cannot see a question an agent only wrote in its reply: nothing marks
 * one, except that a coordinator with a standing instruction can say that
 * everything left needs the user. `docs/architecture/coordinator.md`
 * ("What waits on the user") lists the rest.
 */

type Result = ResultOf<typeof listWaitingOnUserCommand>;
type Item = Result["items"][number];
type Position = { since: string; id: string };

export const WAITING_PAGE_DEFAULT = 50;
export const WAITING_PAGE_MAX = 100;
const MAX_TITLE = 200;
const READ_TIMEOUT_MS = 2_000;
const READ_CONCURRENCY = 8;
const MAX_UNREADABLE = 10;

/** Sorts after every real time, so an item with no recorded time comes last. */
export const WAITING_SINCE_UNKNOWN = "~";

export function waitingSortKey(item: { since: string | null }): string {
  return item.since ?? WAITING_SINCE_UNKNOWN;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const QUESTION_KINDS: ReadonlySet<AgentInteractionKind> = new Set([
  "question",
  "elicitation",
  "mcp-form",
  "mcp-url",
  "terminal-selection",
]);

/** Fixed wording: a shell prompt's own text can carry a sign-in link or a one-time code. */
const SHELL_PROMPT_TITLES: Record<string, string> = {
  "sign-in": "A command is waiting for you to sign in",
  "device-code": "A command is waiting for you to enter a device code",
  "press-enter": "A command is waiting for a key press",
  secret: "A command is waiting for a password",
  "host-key": "A command is waiting for you to confirm an SSH host key",
};

const ACTION_REQUEST_TITLES: Record<string, string> = {
  "delete-environment": "Approve deleting an environment",
  "delete-environments": "Approve deleting environments",
  "create-project": "Approve copying this project to another machine",
  "update-project-files": "Approve updating project files on other machines",
  "reveal-env-value": "Approve revealing a .env value",
  "apply-root-changes": "Approve applying your uncommitted changes to a worker",
  "update-agents-md": "Approve an AGENTS.md update",
  "switch-agent-account": "Approve switching the active agent account",
  "answer-worker-question": "Approve an answer to a worker's question",
  "message-project-home": "Approve a message to the project home",
  "restart-machines": "Approve restarting Orkestrator while work is running",
};

function bounded(text: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ");
  const chars = Array.from(line.trim());
  return chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join("")}…` : chars.join("");
}

function time(value: unknown): string | null {
  const at =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(at)) return null;
  try {
    return new Date(at).toISOString();
  } catch {
    return null;
  }
}

/** One agent session: a tab of an environment, or a coordinator conversation. */
interface Session {
  projectId: string;
  /** The environment, or a conversation's runtime ID. */
  environmentId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
  /** It has talked to its provider, so an unobserved state is a gap, not a fresh tab. */
  started: boolean;
  where: Partial<Item>;
}

/** A failure no tab owns: one per environment. */
const failedTurnId = (environmentId: string) => `failed:${environmentId}`;

/** The summary every window reads, from the record as a client gets it. */
const summaryOf = (environment: Environment) =>
  toNodeEnvironmentSummary(
    "" as BackendId,
    toClientEnvironment(environment) as unknown as Record<string, unknown>,
  );

/** The unread failures that still need the user, as the window's alerts list them. */
function failuresOf(summary: ReturnType<typeof summaryOf>): UnreadFailure[] {
  const attention = summary && environmentAttentionItems(summary);
  return !attention || attention.failedTurnsSettled ? [] : attention.failedTurns;
}

/** The record without the failures its builds recorded. */
function withoutBuildFailures(environment: Environment): Environment {
  const failures = unreadEnvironmentFailures(environment);
  const others = failures.filter(({ source }) => source !== "build-pipeline");
  if (others.length === failures.length) return environment;
  const [newest] = newestFailuresFirst(others);
  return {
    ...environment,
    unreadEnvironmentFailures: others,
    unreadEnvironmentFailureSource: undefined,
    unreadEnvironmentFailureAt: newest?.at,
    ...(newest ? {} : { unreadEnvironmentReason: undefined, unreadReason: undefined }),
  };
}

class Collector {
  items: Item[] = [];
  readonly unreadable = new Map<string, Set<string>>();

  constructor(private readonly context: CommandContext) {}

  add(item: Omit<Item, "title"> & { title: string }): void {
    this.items.push({ ...item, title: bounded(item.title) || "Waiting for you" });
  }

  unread(projectId: string, what: string): void {
    let names = this.unreadable.get(projectId);
    if (!names) this.unreadable.set(projectId, (names = new Set()));
    names.add(bounded(what));
  }

  /** Runs one project's section; a failure is named, never read as "nothing waiting". */
  async section(projectId: string, what: string, read: () => Promise<void> | void): Promise<void> {
    try {
      await read();
    } catch {
      this.unread(projectId, what);
    }
  }

  async session(session: Session): Promise<void> {
    const { projectId, environmentId, agent, logicalSessionKey, where } = session;
    const native = this.context.nativeAgents;
    const label = where.coordinator
      ? `the coordinator conversation "${where.coordinator}"`
      : `an agent in ${where.environmentName ?? "an environment"}`;
    if (!native) return this.unread(projectId, label);
    const base = { projectId, ...where };
    const id = `${environmentId}:${logicalSessionKey}`;
    // Unanswered inline questions never park the turn. Their text stays in the tab.
    for (const question of native.sessionInlineQuestions?.(
      environmentId,
      agent,
      logicalSessionKey,
    ) ?? [])
      this.add({
        ...base,
        id: `inline:${id}:${question.id}`,
        kind: "question",
        title: question.label,
        since: time(question.since),
        blocking: false,
      });
    const cached = native
      .cachedProjectionSnapshot?.(environmentId, agent, logicalSessionKey)
      ?.interactions?.some(
        (request) => request.state === "pending" || request.state === "answering",
      );
    const activity = native.sessionTurnActivitySnapshot(environmentId, agent, logicalSessionKey);
    if (!cached && activity !== "waiting") {
      if (activity === "unknown" && session.started) this.unread(projectId, label);
      return;
    }
    const requests = await runWithTimeout(
      () => native.sessionPendingInteractions({ environmentId, agent, logicalSessionKey }),
      { timeoutMs: READ_TIMEOUT_MS },
    ).catch(() => null);
    const pending = (requests ?? []).flatMap((request) => {
      const summary = summarizePendingInteractions([request]);
      return summary ? [{ request, summary }] : [];
    });
    for (const { request, summary } of pending)
      this.add({
        ...base,
        id: `request:${id}:${summary.interactionId}`,
        kind: QUESTION_KINDS.has(request.kind) ? "question" : "approval",
        title: [summary.label, summary.detail].filter(Boolean).join(": "),
        since: time(request.createdAt),
        blocking: request.blocking !== false,
      });
    // It held a request when last seen, and nothing says that one is settled.
    if (!requests && activity !== "waiting") this.unread(projectId, label);
    // Seen waiting, but what it waits for is unreadable: still an item.
    if (!pending.length && activity === "waiting")
      this.add({
        ...base,
        id: `waiting:${id}`,
        kind: "waiting",
        title: "Waiting for you. What it asks could not be read.",
        since: null,
        blocking: true,
      });
  }

  /** One unread failure, in the words the environment's row uses. */
  failure(
    base: Pick<Item, "projectId" | "environmentName"> & { environmentId: string },
    failure: UnreadFailure,
  ): void {
    const { tabId, at, reason } = failure;
    const id = failedTurnId(base.environmentId);
    this.add({
      ...base,
      id: tabId ? `${id}:${tabId}` : id,
      ...(tabId ? { tabId } : {}),
      kind: "error",
      title: failureWords(failureSource(failure), reason),
      since: time(at),
    });
  }

  /** Cards and credential requests an agent raised, for one environment or conversation. */
  raised(projectId: string, environmentId: string, where: Partial<Item>): void {
    const now = Date.now();
    for (const request of pendingCredentialRequests(this.context, environmentId, now))
      this.add({
        projectId,
        ...where,
        id: `credential:${request.id}`,
        kind: "approval",
        title: `Credential request: ${request.label}`,
        since: time(request.createdAt),
        blocking: true,
      });
    for (const { request } of openAgentCards(this.context, environmentId, now))
      this.add({
        projectId,
        ...where,
        id: `card:${request.interactionId}`,
        kind: "question",
        title: request.title,
        since: time(request.createdAt),
        blocking: false,
      });
  }

  async environment(environment: Environment, sessions: Session[]): Promise<void> {
    const { id: environmentId, projectId } = environment;
    const where = { environmentId, environmentName: bounded(environment.name) || "Environment" };
    const base = { projectId, ...where };
    // Titles say what kind of failure it is. The stored text can hold paths
    // and command output, which the environment itself shows.
    if (environmentHasDeletionTombstone(environment)) {
      if (environmentDeletionFailure(environment))
        this.add({
          ...base,
          id: `deletion:${environmentId}`,
          kind: "error",
          title: "Deleting this environment failed",
          since: time(environment.lifecycleOperationStartedAt),
        });
      return;
    }
    if (environment.setupApprovalRequired)
      this.add({
        ...base,
        id: `setup:${environmentId}`,
        kind: "approval",
        title: "Setup commands need your approval",
        since: time(environment.setupCompletedAt),
      });
    else if (environment.status === "error" || environment.lifecycleError)
      this.add({
        ...base,
        id: `environment:${environmentId}`,
        kind: "error",
        title:
          environment.setupPhase === "failed"
            ? "Environment setup failed"
            : "The environment failed to start or stop",
        since: time(
          environment.unreadEnvironmentFailureAt ??
            (environment.setupPhase === "failed" ? environment.setupCompletedAt : undefined),
        ),
      });
    const summary = summaryOf(environment);
    for (const failure of failuresOf(summary)) this.failure(base, failure);
    this.raised(projectId, environmentId, where);
    if (environment.status !== "running") return;
    for (const tab of summary?.waitingTmuxTabs ?? [])
      this.add({
        ...base,
        id: `tmux:${environmentId}:${tab.tabId}`,
        tabId: tab.tabId,
        kind: "waiting",
        title: "A terminal agent is waiting for you",
        since: time(tab.since),
        blocking: true,
      });
    for (const prompt of this.context.humanPrompts?.list({ environmentIds: [environmentId] }) ?? [])
      this.add({
        ...base,
        id: `shell:${environmentId}:${prompt.id}`,
        tabId: prompt.tabId,
        kind: "question",
        title: SHELL_PROMPT_TITLES[prompt.prompt.kind] ?? "A command is waiting for you",
        since: time(prompt.since),
        blocking: true,
      });
    for (const tab of nativeTabsOfLayout(await this.context.storage.getPaneLayout(environmentId)))
      sessions.push({
        projectId,
        environmentId,
        agent: tab.agent,
        logicalSessionKey: `env-${environmentId}:${tab.tabId}`,
        started: tab.hasProviderSession && isEnvironmentReadyForAgents(environment),
        where: { ...where, tabId: tab.tabId },
      });
  }

  coordinator(workspace: CoordinatorWorkspace, sessions: Session[]): void {
    const { projectId } = workspace;
    if (workspace.lifecycleState === "error")
      this.add({
        id: `coordinator:${workspace.id}`,
        projectId,
        coordinator: "Project coordinator",
        kind: "error",
        title: "The project coordinator failed",
        since: null,
      });
    for (const conversation of workspace.conversations) {
      if (conversation.closedAt) continue;
      const environmentId = coordinatorRuntimeId(workspace.id, conversation.id);
      const where = {
        coordinator: bounded(conversation.title) || "Project coordinator",
        tabId: conversation.tabId,
      };
      if (conversation.startupError)
        this.add({
          id: `startup:${environmentId}`,
          projectId,
          ...where,
          kind: "error",
          title: "This coordinator conversation could not start",
          since: null,
        });
      this.raised(projectId, environmentId, where);
      const standing = standingWakeNotice(conversation, Date.now());
      if (standing && conversation.role !== "side") {
        const { notice } = standing;
        this.add({
          id: `standing:${environmentId}`,
          projectId,
          ...where,
          kind: "waiting",
          title:
            notice.kind === "needs-user"
              ? `Everything left needs you: ${notice.text}`
              : `The coordinator stopped. ${standingWakeStopText(notice.reason, notice.wakes)}`,
          since: time(notice.at),
          blocking: true,
        });
      }
      if (!conversation.agent || !coordinatorConversationRunnable(workspace, conversation))
        continue;
      sessions.push({
        projectId,
        environmentId,
        agent: conversation.agent,
        logicalSessionKey: conversation.logicalSessionKey,
        started: Boolean(conversation.providerSessionId ?? conversation.lastTurnStartedAt),
        where,
      });
    }
  }

  /** The newest build of each environment, when it stopped and only the user can carry it on. */
  async pipelines(projectId: string, environments: ReadonlyMap<string, Environment>) {
    const newest = new Map<
      string,
      Awaited<ReturnType<CommandContext["storage"]["listBuildPipelineSummaries"]>>[number]["record"]
    >();
    for (const { record } of await this.context.storage.listBuildPipelineSummaries(projectId))
      newest.set(record.environmentId, record);
    for (const record of newest.values()) {
      const environment = environments.get(record.environmentId);
      const snapshot = record.snapshot as BuildPipeline;
      if (typeof snapshot?.phase !== "string") throw new Error("Unreadable pipeline");
      if (
        !environment ||
        environmentHasDeletionTombstone(environment) ||
        environment.prState === "merged" ||
        environment.prState === "closed" ||
        isCancelledBuildPipeline(snapshot)
      )
        continue;
      const paused = snapshot.phase === "paused" && snapshot.pauseCause === "supervisor";
      if (!paused && snapshot.phase !== "failed") continue;
      // One failure, one item: the build says what failed. Its own workers' turns
      // go, and the environment's marker when a build recorded it, for the
      // newest failure without a tab that no build did. A pause records none,
      // so whatever marker it finds is another agent's failure.
      const same = new Set<string>();
      for (const { sessionKey } of snapshot.sessions ?? []) {
        same.add(`${failedTurnId(environment.id)}:${sessionKey}`);
        same.add(`${failedTurnId(environment.id)}:${pipelineWorkerTabId(sessionKey)}`);
      }
      if (!paused) same.add(failedTurnId(environment.id));
      this.items = this.items.filter((item) => !same.has(item.id));
      const environmentName = bounded(environment.name);
      const other = paused
        ? undefined
        : failuresOf(summaryOf(withoutBuildFailures(environment))).find(({ tabId }) => !tabId);
      if (other) this.failure({ projectId, environmentId: environment.id, environmentName }, other);
      // The list row leaves the test results out, which may be the cause.
      const whole = paused ? null : await this.context.storage.getBuildPipeline(record.id);
      const failed = failureWords(
        "build-pipeline",
        whole && isBuildPipeline(whole.snapshot) ? buildFailureReason(whole.snapshot) : undefined,
      );
      this.add({
        id: `pipeline:${record.id}`,
        projectId,
        environmentId: environment.id,
        environmentName,
        kind: "error",
        title: `${paused ? "Build paused" : failed}: ${snapshot.taskTitle}`,
        since: time(record.updatedAt),
      });
    }
  }
}

export async function listWaitingOnUser(
  input: ArgsOf<typeof listWaitingOnUserCommand>,
  context: CommandContext,
): Promise<Result> {
  const { storage } = context;
  const wanted = new Set(input.projectIds.filter((id) => id !== ORKESTRATOR_WORKSPACE_ID));
  const [projects, environments, workspaces] = await Promise.all([
    storage.loadProjects(),
    storage.loadEnvironments(),
    storage.coordinators.listCoordinatorWorkspaces(),
  ]);
  const found = new Map(
    projects.filter(({ id }) => wanted.has(id)).map((project) => [project.id, project]),
  );
  const collector = new Collector(context);
  const sessions: Session[] = [];
  const byId = new Map(
    environments
      .filter((environment) => found.has(environment.projectId))
      .map((environment) => [environment.id, environment]),
  );
  for (const environment of byId.values())
    await collector.section(environment.projectId, `environment ${environment.name}`, () =>
      collector.environment(environment, sessions),
    );
  // Its environment is gone, so only the cleanup records still know of it.
  let unfinished: Awaited<ReturnType<typeof listUnfinishedDeletions>> | null = null;
  try {
    unfinished = await listUnfinishedDeletions(context);
  } catch {
    for (const projectId of found.keys()) collector.unread(projectId, "unfinished deletions");
  }
  for (const { environmentId, name, projectId, reason, failedAt } of unfinished ?? [])
    if (projectId && found.has(projectId))
      collector.add({
        id: `unfinished-deletion:${environmentId}`,
        projectId,
        kind: "error",
        title: `Environment "${name}" was not fully deleted: ${reason}`,
        since: time(failedAt),
      });
  for (const workspace of workspaces)
    if (found.has(workspace.projectId))
      await collector.section(workspace.projectId, "the project coordinator", () =>
        collector.coordinator(workspace, sessions),
      );
  for (const projectId of found.keys())
    await collector.section(projectId, "build pipelines", () =>
      collector.pipelines(projectId, byId),
    );
  if (context.nodeCoordination?.actions) {
    try {
      for (const request of await context.nodeCoordination.actions.list({ pendingOnly: true })) {
        const { projectId } = request.requestedBy;
        if (!found.has(projectId)) continue;
        collector.add({
          id: `action:${request.requestId}`,
          projectId,
          coordinator: "Project coordinator",
          kind: "approval",
          title: ACTION_REQUEST_TITLES[request.kind] ?? "A coordinator needs your approval",
          since: time(request.createdAt),
          blocking: true,
        });
      }
    } catch {
      for (const projectId of found.keys())
        collector.unread(projectId, "coordinator approval requests");
    }
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, sessions.length) }, async () => {
      while (next < sessions.length) {
        const session = sessions[next++]!;
        await collector.section(session.projectId, "an agent session", () =>
          collector.session(session),
        );
      }
    }),
  );

  const items = collector.items.sort(
    (left, right) =>
      compareText(waitingSortKey(left), waitingSortKey(right)) || compareText(left.id, right.id),
  );
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.projectId, (counts.get(item.projectId) ?? 0) + 1);
  const { after } = input;
  const limit = Math.min(Math.max(input.limit ?? WAITING_PAGE_DEFAULT, 1), WAITING_PAGE_MAX);
  return {
    items: items.filter((item) => !after || isAfter(item, after)).slice(0, limit),
    total: items.length,
    projects: Array.from(wanted, (projectId) => {
      const project = found.get(projectId);
      const unreadable = Array.from(collector.unreadable.get(projectId) ?? []);
      return {
        projectId,
        found: Boolean(project),
        ...(project ? { repositoryHint: repositoryHint(project.gitUrl) ?? null } : {}),
        count: counts.get(projectId) ?? 0,
        unreadable:
          unreadable.length > MAX_UNREADABLE
            ? [...unreadable.slice(0, MAX_UNREADABLE), `${unreadable.length - MAX_UNREADABLE} more`]
            : unreadable,
      };
    }),
  };
}

function isAfter(item: Item, after: Position): boolean {
  return (compareText(waitingSortKey(item), after.since) || compareText(item.id, after.id)) > 0;
}
