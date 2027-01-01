export { coordinatorActionMark, type CoordinatorActionMark } from "./coordinator-actions.js";
import type { AgentMailMessageSummary } from "./agent-mail.js";
import { isAgentPlatform, type AgentPlatform } from "./agent-platforms.js";
import type { CoordinatorStandingInstruction } from "./coordinator-standing-instruction.js";
import type { CoordinatorStandingWake } from "./coordinator-standing-wake.js";

/** Reserved coordinator owner outside the UUID namespace of registered projects. */
export const ORKESTRATOR_WORKSPACE_ID = "orkestrator:home";

export const COORDINATOR_WORKSPACE_VERSION = 1 as const;
export const COORDINATOR_EXECUTION_POLICY = "coordinator-read-only" as const;
/** For a blocked task, both in the prompt and at the point of refusal. */
export const COORDINATOR_WORKER_OFFER =
  "If you can delegate and the task needs edits, commands or network access you lack, offer to create a worker environment. Say what it will do and specify full network access if needed. Launch once the user agrees or clearly asks you to do the work.";

/**
 * The same moment in one of Orkestrator's own conversations, which can never
 * create an environment (docs/architecture/agent-messaging.md, "Who can
 * message whom"). It fits the main and its side conversations: a bridge
 * cannot tell them apart.
 */
export const ORKESTRATOR_WORK_OFFER =
  "You cannot create environments. If the task needs edits, commands or network access you lack, offer to have that project's main coordinator do it, which can create one; Orkestrator's main conversation passes the work on when the user asks.";

export const COORDINATOR_RUNTIME_PREFIX = "coordinator:" as const;

/**
 * Launch-time process authority: whether this host can start the coordinator's
 * OS command sandbox, as the backend's qualification probe found it.
 *
 * `required` means the platform was qualified on that sandbox, so a bridge must
 * refuse to run commands without it. `unavailable` means it was qualified
 * without one (Claude on Windows, or on Linux without bubblewrap and socat or
 * whose bubblewrap cannot nest the CLI's user namespace), so a bridge leaves
 * the sandbox off and its own command filter is the boundary. Anything else, including absent, reads as `required`: an older
 * launcher must not turn a missing sandbox into an unsandboxed coordinator.
 */
export const COORDINATOR_COMMAND_SANDBOX_ENV = "ORKESTRATOR_COORDINATOR_COMMAND_SANDBOX";

/**
 * The backend's data directory, which holds the operator credentials, every
 * account's login and the database. A coordinator bridge denies its turns reads
 * below it, except for the conversation's own runtime and the few directories
 * it is meant to read (`coordinatorReadBoundary` in the Claude bridge). Only
 * the launcher's coordinator branch sets it, like the other process authority.
 */
export const COORDINATOR_PROTECTED_DATA_DIR_ENV = "ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR";
export type CoordinatorCommandSandbox = "required" | "unavailable";

export function coordinatorCommandSandboxFromEnv(
  env: NodeJS.ProcessEnv,
): CoordinatorCommandSandbox {
  return env[COORDINATOR_COMMAND_SANDBOX_ENV] === "unavailable" ? "unavailable" : "required";
}

/**
 * Launch-time process authority: the skills directory a Claude worker would
 * read for the same account (`$CLAUDE_CONFIG_DIR/skills` of the active
 * account, else `~/.claude/skills`). A coordinator's own `CLAUDE_CONFIG_DIR` is
 * private and holds no skills, so the launcher names the real one here. Only a
 * coordinator bridge reads it; worker launches never inherit it.
 */
export const COORDINATOR_CLAUDE_USER_SKILLS_DIR_ENV =
  "ORKESTRATOR_COORDINATOR_CLAUDE_USER_SKILLS_DIR";

/**
 * The same for Codex: `skills` in the active account's `CODEX_HOME`, else the
 * host's. A coordinator's own `CODEX_HOME` holds only an access-only login.
 */
export const COORDINATOR_CODEX_USER_SKILLS_DIR_ENV =
  "ORKESTRATOR_COORDINATOR_CODEX_USER_SKILLS_DIR";

export type AgentSessionOwner =
  | { kind: "environment"; projectId: string; environmentId: string }
  | { kind: "coordinator"; projectId: string; coordinatorId: string };

export type CoordinatorLifecycleState = "ready" | "paused" | "error";

/**
 * How strongly a platform can be held to the coordinator's read-only boundary.
 *
 * The distinction is not cosmetic. `enforced` means the provider or the OS
 * blocks a mutation whatever the model does; `provider-configured` means the
 * SDK was told to deny but exposes no way to verify it; `advisory` means
 * enforcement depends on the agent choosing to ask permission first. A user
 * deciding whether to point a coordinator at a real checkout needs that
 * difference, so it is carried in the snapshot rather than flattened to a
 * boolean.
 */
export type CoordinatorProviderTier =
  "enforced" | "provider-configured" | "advisory" | "unavailable";

/**
 * Weakest tier an installation offers before the user chooses one.
 *
 * `provider-configured` admits every platform that is at least told to deny
 * mutations. Only `advisory`, where nothing but the agent's cooperation holds
 * the boundary, stays opt-in. The web settings form and the backend table both
 * read this so a fresh install and an unsaved form agree on what "default" is.
 */
export const DEFAULT_COORDINATOR_PROVIDER_TIER = "provider-configured" as const;

/**
 * Marks configs that have crossed the one-time default change from `enforced`
 * to `provider-configured`.
 */
export const COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION = 1 as const;

export function normalizeCoordinatorProviderTierDefaultVersion(value: unknown): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION
    ? value
    : COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION;
}

export interface CoordinatorProviderQualification {
  tier: CoordinatorProviderTier;
  /** Whether this host's tier setting admits the platform right now. */
  available: boolean;
  /** Why it is unavailable, or the caveat that comes with a lower tier. */
  reason?: string;
  /** Whether Orkestrator's delegation tools are reachable on this platform. */
  delegation: boolean;
}

/**
 * One pull request the user asked to merge under Authorized merge "On request"
 * (docs/architecture/coordinator.md, "GitHub"). Only a message the user sent
 * writes one; everything else can only end it.
 */
export interface CoordinatorMergeRequest {
  url: string;
  /**
   * When the user asked: the `lastTurnStartedAt` of the turn that did, or when
   * they sent the message, if that was before the turn that carries it or into
   * a running one (`turnStartedAt`). No two messages share one.
   */
  requestedAt: string;
  /** The `lastTurnStartedAt` of the turn it ends with, when that is another time. */
  turnStartedAt?: string;
  /**
   * Requests of earlier messages that this one's message names before it, which
   * have to be tried first.
   */
  after?: { url: string; requestedAt: string }[];
  /** The commit it covers: the one when asked, or Orkestrator's own update of it. */
  headSha: string;
  baseBranch: string;
  /**
   * The project's On request period it was made in. It counts in no other one,
   * so turning the setting off and on again never brings it back. Absent until
   * the setting has once been turned off.
   */
  epoch?: string;
  /** Orkestrator postponed the merge for affected tests, so it outlives that turn. */
  waiting?: true;
}

/** Why a message of the user does not permit a merge: of one pull request, or of any. */
export interface CoordinatorMergeRefusal {
  url?: string;
  reason: string;
}

/**
 * A merge instruction the user sent into a running turn or that waited in the
 * queue, with what it covered when they sent it. It permits nothing by itself:
 * delivering the message makes the request (`coordinator/sent-merges.ts`).
 */
export interface CoordinatorSentMerge {
  /** Tells this sending from every other, so that no late answer reaches another one. */
  revision: string;
  /** Every request id the message may be delivered under. */
  requestIds: string[];
  /** SHA-256 of the message's own text, so an edited message is another one. */
  textDigest: string;
  /** A file was beside it, so it permits nothing. */
  attachments?: true;
  sentAt: string;
  /** As `CoordinatorMergeRequest.epoch`, when it was sent. */
  epoch?: string;
  /** The pull requests it is about, in its order. */
  urls: string[];
  /** What the agent is told beside the message. */
  note: string;
  /** It went out with a steer, and a repeated send has to be the same. */
  offered?: true;
  /** What it permits. Absent until GitHub answered. */
  answer?: {
    requests: { url: string; headSha: string; baseBranch: string }[];
    note: string;
    refused: CoordinatorMergeRefusal[];
  };
  /**
   * The running turn it was steered into. Delivered there, it counts in no
   * other. `ended`: Orkestrator restarted since, so it does not count there.
   */
  turn?: {
    sessionKey: string;
    requestId: string;
    runId: string;
    startedAt: string;
    ended?: true;
  };
  /** Its requests were made in that turn, which happens once. */
  counted?: true;
  /** Pull requests the user took back before that. */
  withdrawn?: string[];
}

export interface CoordinatorConversation {
  id: string;
  tabId: string;
  logicalSessionKey: string;
  /**
   * Absent until the first prompt assigns one.
   *
   * A conversation is created without a provider so the composer can offer the
   * whole qualified catalogue before anything is materialized. Assignment is
   * one-way for the life of the conversation: once a provider session exists,
   * its transcript and rollout belong to that platform.
   */
  agent?: AgentPlatform;
  providerSessionId?: string;
  title: string;
  createdAt: string;
  closedAt?: string;
  mailboxIncarnationId: string;
  /** Repository context included in the newest successfully dispatched turn. */
  repositoryContextRevisionAcknowledged?: number;
  /**
   * What started the newest successfully dispatched turn: a prompt the user
   * sent (`user`), or mail and backend notices such as a fired timer or a
   * workflow status wake (`mail`). Incomplete-turn recovery leaves it as it
   * was. A tool that may only act on the user's own instruction (a self-timer
   * carrying permission to switch accounts) checks it.
   */
  lastTurnOrigin?: CoordinatorTurnOrigin;
  /**
   * The pull requests the user asked to merge. Read them through
   * `standingMergeRequests`, which also says which still count.
   */
  requestedMerges?: CoordinatorMergeRequest[];
  /** Merge instructions sent during a turn or from the queue. An older backend ignores them. */
  sentMerges?: CoordinatorSentMerge[];
  /**
   * The user's "keep going" request, kept here so a compaction or a restart
   * cannot lose it (`coordinator-standing-instruction.ts`). Main conversations
   * only. Read it through `parseStandingInstruction`; an older backend ignores it.
   */
  standingInstruction?: CoordinatorStandingInstruction;
  /**
   * The backend's wakes of this conversation while that instruction is active
   * and nothing else would wake it. Read it through `parseStandingWake`; an
   * older backend ignores it.
   */
  standingWake?: CoordinatorStandingWake;
  /** What an older backend stored instead. Never read; every turn clears it. */
  requestedMergeUrl?: string;
  lastTurnStartedAt?: string;
  /**
   * Set while the newest turn is a status question from Orkestrator: that
   * turn may read and reply, and Control MCP refuses it everything else.
   * `previousTurnStartedAt` is the newest turn before it that was not one, so
   * being asked for a status does not make an inactive project look active.
   * Any other turn clears it. An older backend ignores it.
   */
  statusTurn?: { previousTurnStartedAt?: string };
  /**
   * When the newest turn the user started themselves (`lastTurnOrigin` `user`)
   * was dispatched. Mail turns leave it as it was, so it keeps the user's last
   * prompt after the coordinator has since woken on mail. The sidebar's "Most
   * recent" project order reads it. Absent on records written before it
   * existed; an older backend ignores it.
   */
  lastUserTurnStartedAt?: string;
  /** Machine selection of the user turn admitted to the main home chat. */
  homeMachineFilter?: readonly string[];
  bridgePort?: number;
  bridgePid?: number;
  /**
   * Why this conversation's bridge last failed to start, already sanitized for
   * display. While set, this conversation has no runtime: no credential, no
   * mail, no bridge start. Every other conversation carries on. Cleared by a
   * successful start or an explicit retry. An older backend ignores the field.
   */
  startupError?: string;
  /**
   * `main` is the project's one coordinator: every worker reports to it and it
   * owns all delegation. A `side` agent (Side 1, Side 2…) can read the project
   * and exchange mail with the main coordinator only. Absent on records written
   * before roles existed; `normalizeCoordinatorRoles` assigns one on read.
   */
  role?: CoordinatorConversationRole;
  /** The N in "Side N"; only on side agents. */
  sideOrdinal?: number;
  /** Mail addressed to this conversation before conversion belongs to its successor. */
  convertedToSideAt?: string;
}

export type CoordinatorConversationRole = "main" | "side";

export type CoordinatorTurnOrigin = "user" | "mail";

/**
 * Whether what one coordinator call sends (mail, a delegated prompt, a
 * launch's prompt) says that it arose from agent mail: `"mail"`, or
 * `undefined` when the user's own turn issued it.
 *
 * `recorded` is the origin a call carries itself: a scheduled fire carries
 * the origin of the turn that set the schedule, not whichever turn the
 * conversation ran last. Without one, the conversation's newest turn
 * decides. Anything but a turn the user started counts as mail, so a
 * missing or unreadable origin marks rather than clears.
 */
export function coordinatorCallTurnOrigin(
  lastTurnOrigin: unknown,
  recorded?: unknown,
): "mail" | undefined {
  const origin = recorded === "user" || recorded === "mail" ? recorded : lastTurnOrigin;
  return origin === "user" ? undefined : "mail";
}

/**
 * The per-project setting's name, as Project Settings shows it. The refusal
 * below repeats it, so what a coordinator tells the user is what they will find.
 */
export const COORDINATOR_OTHER_ENVIRONMENTS_SETTING_LABEL =
  "Let the coordinator use environments it did not create";

/** Why a coordinator was refused an environment it did not create, in words it can pass on. */
export const COORDINATOR_ENVIRONMENT_ORIGIN_REFUSAL = `Not done: this coordinator did not create that environment, so it may not send it work. Do not retry. Use an environment this coordinator launched, or start a new one. If the user wants this coordinator to work in environments it did not create, tell them to turn on "${COORDINATOR_OTHER_ENVIRONMENTS_SETTING_LABEL}" in this project's settings, under Coordinator.`;

/**
 * The address any agent in a project can mail to reach its coordinator.
 *
 * It resolves to the project's current main conversation, starting one with
 * the default agent if the user closed it. Workers are told this rather than a
 * conversation id, which would go stale the moment the main is replaced.
 */
export const COORDINATOR_MAIL_ADDRESS = "coordinator";

/**
 * The address an agent or coordinator on a node in leaf mode mails to reach the
 * main coordinator for the same repository on the command node that controls
 * it. Its mail waits in the leaf's outbox until that command node collects it.
 * It is the one cross-node action a leaf-mode coordinator has.
 */
export const COMMAND_NODE_COORDINATOR_MAIL_ADDRESS = "command-node-coordinator";

/**
 * The address an agent mails when the user asks for the coordinator on its own
 * machine. On a leaf, `COORDINATOR_MAIL_ADDRESS` usually means the command
 * node's coordinator; this one never leaves the machine.
 */
export const LOCAL_COORDINATOR_MAIL_ADDRESS = "local-coordinator";

/** The project's open main coordinator conversation, if any. */
export function coordinatorMainConversation(
  workspace: Pick<CoordinatorWorkspace, "conversations">,
): CoordinatorConversation | undefined {
  return workspace.conversations.find((item) => !item.closedAt && item.role === "main");
}

/**
 * Give every open conversation a role, keeping exactly one main.
 *
 * Records from before roles keep their history: the selected conversation (or
 * failing that the oldest one with an agent, or the oldest open one) becomes
 * main and the rest become Side 1, Side 2… in creation order. Nothing is
 * closed. Returns the same object when nothing needs to change.
 */
export function normalizeCoordinatorRoles(workspace: CoordinatorWorkspace): CoordinatorWorkspace {
  const open = workspace.conversations.filter((item) => !item.closedAt);
  const mains = open.filter((item) => item.role === "main");
  const settled =
    mains.length <= 1 &&
    open.every(
      (item) =>
        item.role === "main" ||
        (item.role === "side" && Number.isSafeInteger(item.sideOrdinal) && item.sideOrdinal! > 0),
    );
  if (settled) return workspace;
  const main =
    mains[0] ??
    open.find((item) => item.id === workspace.selectedConversationId) ??
    open.find((item) => item.agent) ??
    open[0];
  const used = new Set(
    open
      .filter((item) => item !== main && item.role === "side" && item.sideOrdinal)
      .map((item) => item.sideOrdinal!),
  );
  let next = 1;
  const nextOrdinal = () => {
    while (used.has(next)) next += 1;
    used.add(next);
    return next;
  };
  return {
    ...workspace,
    conversations: workspace.conversations.map((item) => {
      if (item.closedAt) return item;
      if (item === main) {
        const { sideOrdinal: _sideOrdinal, ...rest } = item;
        return { ...rest, role: "main" };
      }
      if (item.role === "side" && item.sideOrdinal && item.sideOrdinal > 0) return item;
      return { ...item, role: "side", sideOrdinal: nextOrdinal() };
    }),
  };
}

/**
 * The native session key of a coordinator conversation.
 *
 * It is the ordinary tab key (`env-<runtime>:<tab>`) — the one the renderer
 * opens, prompts and displays. Any other key names a second provider session
 * on the same bridge, so mail injected into it runs where nobody can see it.
 */
export function coordinatorConversationSessionKey(
  coordinatorId: string,
  conversation: Pick<CoordinatorConversation, "id" | "tabId">,
): string {
  return `env-${coordinatorRuntimeId(coordinatorId, conversation.id)}:${conversation.tabId}`;
}

/**
 * Give every conversation its canonical session key.
 *
 * Records written before keys were unified carry `coordinator-<id>:<conversation>`,
 * which the renderer never used. Returns the same object when nothing needs to
 * change.
 */
export function normalizeCoordinatorSessionKeys(
  workspace: CoordinatorWorkspace,
): CoordinatorWorkspace {
  const settled = workspace.conversations.every(
    (item) => item.logicalSessionKey === coordinatorConversationSessionKey(workspace.id, item),
  );
  if (settled) return workspace;
  return {
    ...workspace,
    conversations: workspace.conversations.map((item) => {
      const logicalSessionKey = coordinatorConversationSessionKey(workspace.id, item);
      return item.logicalSessionKey === logicalSessionKey ? item : { ...item, logicalSessionKey };
    }),
  };
}

/**
 * One outstanding request from a coordinator conversation to a worker tab.
 *
 * A delegation exists so the coordinator can be woken exactly once, when the
 * worker is finished, rather than on every message the worker sends. It opens
 * when the coordinator launches or messages a worker and closes on the worker's
 * turn-end edge; mail the worker sends while it is open is held rather than
 * delivered. A worker that is `waiting` on an approval has not finished — that
 * needs a human, not a coordinator turn — so `waiting` does not close it.
 */
export interface CoordinatorDelegation {
  requestedAt: string;
  /** The worker tab this delegation was sent to, within `resourceId`. */
  workerTabId: string;
  state: "running" | "completed" | "failed" | "stopped";
  completedAt?: string;
  /** Closed after this bounded background wait; retained for wake retries and restart recovery. */
  backgroundWorkTimeoutMs?: number;
  /** Durable wake decision, recorded before mail is released or synthesized. */
  wakeKind?: "report" | "notice";
  /**
   * When the coordinator was actually woken for this delegation.
   *
   * Distinct from `completedAt` so a crash between observing the edge and
   * delivering the wake retries rather than losing it, and so a delivered wake
   * is never sent twice. Also stamped when no wake is owed any more: its
   * coordinator is gone, or delivery was given up on (`wakeFailedAt`).
   */
  wokenAt?: string;
  /**
   * Delivering the wake kept failing, so it was given up on once one notice to
   * the coordinator was stored. A mark on the wake, not on the work: `state`
   * still says how the worker ended.
   */
  wakeFailedAt?: string;
  /** Retirement was selected durably; retry only its notice until receipted. */
  wakeRetirement?: { attempts: number; kind: string };
  /**
   * The worker has been waiting on input or an approval since `since`.
   *
   * Waiting does not close a delegation, but once it has lasted past a short
   * debounce the coordinator gets one status notice for it (`notifiedAt`).
   * Cleared when the worker is seen idle, working or stopped, so a later wait is
   * a new episode with its own notice. An unreadable state does not clear it.
   * `planId` is the request id of the last plan it was told about: each further
   * plan of the same episode gets one notice of its own.
   */
  waiting?: { since: string; notifiedAt?: string; planId?: string };
  /**
   * The coordinator stopped the worker's turn (`stop_worker_turn`) while this
   * delegation was open. The turn end still settles it and wakes the
   * coordinator once; the notice says the coordinator stopped it, and the
   * bounded hold for background work is skipped.
   */
  stopRequestedAt?: string;
  /** The user stopped it from the Work panel, so the notice does not credit the coordinator. */
  stopRequestedBy?: "user";
  /** What was asked and on what, for the Work panel. Absent on older records. */
  request?: CoordinatorDelegationRequest;
  /**
   * What the worker reported while agent mail had no room for it, sent as the
   * wake once it has. Each leaves this list as soon as it is sent, so a later
   * one that still has to wait never sends it again. Backend-only: snapshots
   * leave it out, and the wake's receipt drops it.
   */
  refusedReports?: CoordinatorRefusedReport[];
  /** One of {@link refusedReports} reached the coordinator, so its wake needs no notice. */
  refusedReportSent?: true;
  /**
   * For a worker on another node, set when this closed while its report waited
   * there only for room here: that worker's items up to this number in the
   * node's outbox answer this request, not a later one.
   */
  outboxWaitingThrough?: number;
  /** Copied from the request before this one: items up to this number are not its answer. */
  earlierOutboxThrough?: number;
}

/** One report exactly as the worker addressed it, so a retry of it is the same request. */
export interface CoordinatorRefusedReport {
  requestId: string;
  toEnvironmentId: string;
  toTabId: string;
  subject?: string;
  body: string;
  /** See `AgentMailMessage.needsUser`. */
  needsUser?: true;
  replyToMessageId?: string;
  /**
   * The message `replyToMessageId` names, as it was when the reply was refused.
   * It may be removed before there is room, and the reply still belongs to its
   * thread.
   */
  parent?: AgentMailMessageSummary;
  at: string;
}

/**
 * What the Work panel shows about one request: a one-line summary of the ask and
 * the selection it ran with. The coordinator store holds up to
 * `MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS` records and every read parses them all,
 * so every field is short and bounded by {@link normalizeCoordinatorDelegationRequest}. Never read back
 * as the prompt: it is a display line, cut at the bound.
 */
export interface CoordinatorDelegationRequest {
  summary?: string;
  agent?: AgentPlatform;
  /** Null when no tier pins a model and the agent picks its own. */
  model?: string | null;
  reasoning?: string | null;
  /** `requested` when the coordinator overrode the saved default. */
  source?: "requested" | "default";
}

export const COORDINATOR_DELEGATION_SUMMARY_MAX = 140;
const COORDINATOR_DELEGATION_SELECTION_MAX = 120;

function boundedSelection(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= COORDINATOR_DELEGATION_SELECTION_MAX ? text : undefined;
}

/** One line of at most {@link COORDINATOR_DELEGATION_SUMMARY_MAX} characters, or nothing. */
export function coordinatorDelegationSummaryLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  if (text.length <= COORDINATOR_DELEGATION_SUMMARY_MAX) return text;
  // Never leave half of a surrogate pair at the cut.
  const cut = text.slice(0, COORDINATOR_DELEGATION_SUMMARY_MAX - 1).replace(/[\ud800-\udbff]$/, "");
  return `${cut}…`;
}

/** A request with every field checked and bounded, or undefined when nothing is left. */
export function normalizeCoordinatorDelegationRequest(
  value: unknown,
): CoordinatorDelegationRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const summary = coordinatorDelegationSummaryLine(source.summary);
  const model = boundedSelection(source.model);
  const reasoning = boundedSelection(source.reasoning);
  const request: CoordinatorDelegationRequest = {
    ...(summary ? { summary } : {}),
    ...(isAgentPlatform(source.agent) ? { agent: source.agent } : {}),
    ...(model ? { model } : source.model === null ? { model: null } : {}),
    ...(reasoning ? { reasoning } : source.reasoning === null ? { reasoning: null } : {}),
    ...(source.source === "requested" || source.source === "default"
      ? { source: source.source }
      : {}),
  };
  return Object.keys(request).length > 0 ? request : undefined;
}

/** What coordinator-started work asks of the user, for the panel and for the agent. */
export type CoordinatorWorkBucket = "needs-you" | "running" | "finished";

/**
 * The bucket one delegation alone puts its worker in. The one definition of
 * "needs you" for a delegation, so the Work panel and `list_workflows` cannot
 * disagree. The panel also joins what only it can read (its prompt mirrors and
 * a worker's live activity), which can move a row but never this answer.
 */
export function coordinatorDelegationBucket(
  delegation: Pick<CoordinatorDelegation, "state" | "waiting">,
): CoordinatorWorkBucket {
  if (delegation.state !== "running") return "finished";
  return delegation.waiting ? "needs-you" : "running";
}

/** A delegation as the agent reads it from `list_workflows`. */
export interface CoordinatorDelegationSummary {
  state: CoordinatorDelegation["state"];
  bucket: CoordinatorWorkBucket;
  workerTabId: string;
  requestedAt: string;
  completedAt?: string;
  /** When the worker began waiting on input or an approval. */
  waitingSince?: string;
  stopRequestedAt?: string;
}

export function coordinatorDelegationSummary(
  delegation: CoordinatorDelegation,
): CoordinatorDelegationSummary {
  return {
    state: delegation.state,
    bucket: coordinatorDelegationBucket(delegation),
    workerTabId: delegation.workerTabId,
    requestedAt: delegation.requestedAt,
    ...(delegation.completedAt ? { completedAt: delegation.completedAt } : {}),
    ...(delegation.waiting ? { waitingSince: delegation.waiting.since } : {}),
    ...(delegation.stopRequestedAt ? { stopRequestedAt: delegation.stopRequestedAt } : {}),
  };
}

/** The last status a coordinator was sent for one workflow or worker. */
export interface CoordinatorStatusNoticeRecord {
  /** Stable key of the settled state; the same key is never sent twice. */
  key: string;
  notifiedAt: string;
}

/**
 * A worker's pull request a coordinator follows (`pull-request` association).
 *
 * Written when the coordinator raises the PR (`create_pr`), runs
 * `resolve_conflicts` on it, or when a review it launched reports the PR its
 * auto-PR opened. Status wakes report the PR's state changes from it. A PR the
 * user raised in the UI has no such record; on a worker the coordinator owns,
 * only its merge or close reaches it (`CoordinatorWorkerOutcome`).
 */
export interface CoordinatorPullRequestFollow {
  source: "create-pr" | "resolve-conflicts" | "multi-review" | "build-pipeline";
  /** The pull request followed, once seen; another URL on the worker is a different PR. */
  prUrl?: string;
  /** `multi-review`: the review association whose `pr-opened` notice this follows. */
  reviewAssociationId?: string;
  /**
   * How many PR states have been recorded (`statusNotice`), sent or quiet.
   * The next notice is episode `notices + 1`, which makes its mail request
   * id unique, so a state that recurs after a fix (conflicts, quiet,
   * conflicts) is sent again, while a retry of the same episode, after a
   * restart or from a second observer, replays the same message.
   */
  notices?: number;
  /**
   * The worker's last PR reading, captured just before its record is
   * deleted (Merge and Cleanup), so a merge is still reported once the
   * worker is gone.
   */
  final?: {
    prUrl: string | null;
    prState: "open" | "closed" | "merged" | null;
    name?: string;
    at: string;
  };
  /** The PR publication attempt, including turns that end without opening a PR. */
  publication?: { tabId: string; requestedAt: string; seenWorkingAt?: string };
  /**
   * An Autonomous merge was refused for a reviewer's requested changes. The
   * PR's ready wake is held until GitHub shows the change request cleared,
   * then sent once more so the coordinator can try again.
   */
  reviewBlockedAt?: string;
  /**
   * A coordinator's merge found a check still running after the PR read as
   * ready. A reading of the PR that began before this says nothing about that
   * check, so its ready wake is held; the first later one is sent, also when
   * no reading ever showed the check running.
   */
  checksPendingAt?: string;
  /**
   * Why the open pull request waits for someone (`PrNotReadyReason`: a draft,
   * a required review, behind its base), from the last conclusive reading.
   * Nothing reports it until that changes. Absent while it moves by itself.
   */
  heldReason?: string;
  /** The newest `resolve_conflicts` run, reported once when its tab finishes. */
  resolve?: {
    tabId: string;
    requestedAt: string;
    /** The Resolve tab was seen working, so a later idle is its turn ending. */
    seenWorkingAt?: string;
    /** Its turn ended; the report waits briefly for the PR monitor's refresh. */
    finishedAt?: string;
    notifiedAt?: string;
  };
}

/**
 * How a coordinator-owned worker ended up: its pull request merged or closed,
 * or the environment deleted (`coordinator/worker-outcomes.ts`).
 *
 * Kept on one association per coordinator, worker and node: the earliest
 * `environment` or `build-pipeline` association that names the worker. The
 * coordinator hears one awareness notice when the watch ends on a merge, a
 * close or a deletion; nothing it must act on.
 */
export interface CoordinatorWorkerOutcome {
  /** `build-pipeline`: the pipeline's worker, read once from the pipeline. */
  environmentId?: string;
  /** First observation; an outcome already reached then is old news, recorded without a wake. */
  observedAt?: string;
  /** The worker's last seen pull request and name. */
  prUrl?: string;
  prState?: "open" | "closed" | "merged";
  name?: string;
  /** Captured just before the worker's record was deleted (`deleteEnvironment`). */
  deletedAt?: string;
  /**
   * This coordinator asked for the deletion and the user confirmed it, so the
   * deletion itself is no news to it. Withdrawn when the deletion fails.
   */
  deletionRequestedAt?: string;
  /**
   * The watch is over. `key` names what ended it (`merged:<tag>`,
   * `closed:<tag>`, `deleted`, `untracked`); `notified` says whether this
   * watch woke the coordinator for it (a PR follow may have told it instead).
   */
  ended?: { key: string; at: string; notified: boolean };
}

export interface CoordinatorWorkflowAssociation {
  id: string;
  coordinatorId: string;
  projectId: string;
  conversationId?: string;
  /**
   * `graph-run`: a graph run the coordinator launched (item 214 records it at launch; resourceId is the run id).
   * `pull-request`: a worker's pull request it follows (resourceId is the environment id; see `pullRequest`).
   * `feature-plan`: one planning exchange it started with `launch_feature_plan` (resourceId is the
   * feature plan id; see `featurePlan`).
   *
   * Readers must skip a kind they do not know rather than fail or treat it as
   * another kind: an older backend sharing the data directory keeps and writes
   * back records of kinds added after it.
   */
  kind:
    | "environment"
    | "build-pipeline"
    | "multi-review"
    | "graph-run"
    | "pull-request"
    | "feature-plan";
  resourceId: string;
  /**
   * The node that holds the resource, when it is not this one: a worker
   * environment or workflow a command node's coordinator started on a node
   * it controls. Its ID is that node's, and it is read through the node link.
   */
  nodeId?: string;
  requestId: string;
  payloadHash?: string;
  /** Additional idempotency keys that reattached to this same resource. */
  requestAliases?: Array<{ requestId: string; payloadHash: string; receivedAt?: string }>;
  /** A durable reservation written before a work-creating side effect. */
  pending?: boolean;
  /** Process currently materializing a reservation; never exposed as authority. */
  claimPid?: number;
  baseBranch?: string;
  baseCommit?: string;
  /** Environment actually created by this workflow, never an existing target.
   * Kept while that environment exists, independently of workflow history. */
  createdEnvironmentId?: string;
  /** This build launch requested a new environment. It is not authority until
   * provisioning publishes its ID; used to repair a reclaimed admission. */
  createsEnvironment?: boolean;
  /** Remote lookup proved no created environment (terminal/missing/foreign admission).
   * Stops repair polling and permits retention after the replay window. */
  environmentCreationSettledAt?: string;
  /**
   * The record's node (`nodeId`) answered that it no longer has this work: the
   * worker environment was deleted, or the review or pipeline is gone. Retention
   * then treats the record like local work whose resource is gone. Never set
   * from an unreachable node or a failed read. Older backends ignore it and
   * keep the record, as they did before.
   */
  remoteGoneAt?: string;
  dependsOnResourceId?: string;
  createdAt: string;
  lastNotifiedRevision?: number;
  terminalNotifiedAt?: string;
  /** Durable restart or resume episode; absent until an ended follow is opened again. */
  statusWakeEpisode?: string;
  /** Last status wake sent for this resource; see `coordinator/status-wakes.ts`. */
  statusNotice?: CoordinatorStatusNoticeRecord;
  adoptedByConversationId?: string;
  /** Present on `environment` associations that a coordinator is waiting on. */
  delegation?: CoordinatorDelegation;
  /** Present on `pull-request` associations. */
  pullRequest?: CoordinatorPullRequestFollow;
  /** Present on `feature-plan` associations: the planning exchange this request started. */
  featurePlan?: { operationId: string };
  /**
   * `multi-review` on another node: when this coordinator last started Address
   * Findings there. Newer than `statusNotice`, the review is at work again.
   */
  addressingStartedAt?: string;
  /** `environment` and `build-pipeline`: the worker's outcome watch (see `CoordinatorWorkerOutcome`). */
  workerOutcome?: CoordinatorWorkerOutcome;
  /**
   * The user cleared this record's finished row from the Work panel. Display
   * only: retention, replay, mail routing and status wakes never read it, and
   * a row that is no longer finished is listed again.
   */
  workHiddenAt?: string;
  /**
   * The record's node is no longer controlled from here: the user forgot it,
   * handed it to another command node, or it was missing from this machine's
   * registry when the record was found (`unregistered`, for nodes removed
   * before this field existed). Its delegation was closed and its workflow
   * marked reported, so retention treats its resources as gone. `notifiedAt`
   * says the coordinator was told. Older backends ignore it and keep the
   * record, as they did before.
   */
  nodeRelease?: CoordinatorNodeRelease;
}

/**
 * Whether a coordinator still has this work open: a delegation it has not
 * been woken for, or a workflow whose end has not been reported to it.
 */
export function isLiveCoordinatorWork(association: CoordinatorWorkflowAssociation): boolean {
  if (association.pending) return false;
  if (association.kind === "environment") {
    return Boolean(
      association.delegation &&
      (association.delegation.state === "running" || !association.delegation.wokenAt),
    );
  }
  return !association.terminalNotifiedAt;
}

export interface CoordinatorNodeRelease {
  at: string;
  reason: "forgotten" | "handed-over" | "unregistered";
  notifiedAt?: string;
}

/**
 * The end state a followed pull request's recorded notice names. Its key is
 * `<condition>:<url hash>`, so a follow that reported its merge still says so
 * after its environment, and every live reading of the PR, is gone.
 */
export function pullRequestStateFromNotice(
  key: string | undefined,
): "merged" | "closed" | undefined {
  if (key?.startsWith("merged:")) return "merged";
  if (key?.startsWith("closed:")) return "closed";
  return undefined;
}

/** The one tool every coordinator conversation has to show picture files, Orkestrator's too. */
export const SHOW_IMAGES_TOOL_NAME = "show_images";

/**
 * The home-folder tools every Orkestrator home conversation is offered, under
 * the `home` capability. They never carry project capabilities.
 */
export const HOME_CONTROL_TOOL_NAMES = [
  "list_home_machines",
  "list_home_folder",
  "read_home_file",
  SHOW_IMAGES_TOOL_NAME,
] as const;
export const ORKESTRATOR_HOME_PROCESS_ENV = "ORKESTRATOR_HOME_COORDINATOR";

/** What a coordinator's refusal offers instead, for the conversation whose process has `env`. */
export function coordinatorWorkOffer(env: Readonly<Record<string, string | undefined>>): string {
  return env[ORKESTRATOR_HOME_PROCESS_ENV] === "1"
    ? ORKESTRATOR_WORK_OFFER
    : COORDINATOR_WORKER_OFFER;
}

/** A filter narrows the backend directory. Never accept client-supplied project records. */
export function readCoordinatorMachineFilter(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 2048 ||
    !value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256)
  )
    throw new Error("Invalid machine filter");
  return value;
}

/**
 * Whether a queued message's machine filter selects the same machines as
 * `current`. Order is irrelevant; a malformed filter never matches. An absent
 * filter is "all machines", as when a user turn is admitted without one.
 */
export function sameCoordinatorMachineFilter(value: unknown, current: readonly string[]): boolean {
  let filter: string[];
  try {
    filter = readCoordinatorMachineFilter(value);
  } catch {
    return false;
  }
  const wanted = new Set(current);
  const given = new Set(filter);
  return given.size === wanted.size && [...given].every((id) => wanted.has(id));
}

export const HOME_DELEGATION_TOOL_NAMES = Object.freeze([
  "delegate_project_work",
  "list_delegated_work",
  "answer_project_question",
  "ack_project_update",
  "ask_project_status",
  "get_status_update",
  "get_agent_access",
] as const);

/** A tool call refused because its turn only answers Orkestrator's status question. */
export const COORDINATOR_STATUS_TURN_REFUSAL =
  "This turn answers a status question from Orkestrator, which gives no permission to change anything. Reply with answer_status_question. Nothing was done. If the user also asked for this action here, ask them to send it as a new message.";

export const HOME_PROJECT_TOOL_NAMES = Object.freeze([
  "list_visible_projects",
  "list_waiting_on_user",
  "resolve_project_coordinator",
  "get_project_status",
  ...HOME_DELEGATION_TOOL_NAMES,
] as const);

/**
 * Every Control MCP tool a project coordinator credential is offered.
 *
 * Bridges that gate a read-only coordinator's tools by name (Pi) exempt exactly
 * these. They are Orkestrator's own actions, served by the backend under the
 * coordinator's scoped credential, never a write to the checkout. A backend
 * test asserts the server offers no more and no fewer, so a new tool cannot be
 * silently refused on one platform.
 */
export const COORDINATOR_CONTROL_TOOL_NAMES = Object.freeze([
  ...HOME_PROJECT_TOOL_NAMES,
  "mark_topic",
  "mark_question",
  "ack_message",
  "answer_status_question",
  "add_linear_comment",
  "add_ticket_comment",
  "address_multi_review",
  "adopt_workflow",
  "answer_worker_question",
  "ask_agents",
  "cancel_build_pipeline",
  "cancel_graph_run",
  "cancel_multi_review",
  "cancel_schedule",
  "compare_project_files",
  "create_linear_issue",
  "create_pr",
  "create_schedule",
  "create_ticket",
  "create_ticket_label",
  "custom_address_multi_review",
  "delete_ticket",
  "edit_worker_tab",
  "fork_worker",
  "get_build_pipeline",
  "get_environment",
  "get_feature_plan",
  "get_graph_run",
  "get_launch_options",
  "get_linear_issue",
  "get_message",
  "get_message_status",
  "get_multi_review",
  "get_node_diagnostics",
  "get_project_notes",
  "get_repository_context",
  "get_tab_state",
  "get_tab_transcript",
  "get_ticket",
  "get_usage_limits",
  "get_worker_changes",
  "get_worker_goal",
  "github_read",
  "github_write",
  "launch_environment",
  "launch_feature_plan",
  "launch_graph",
  "launch_job",
  "launch_multi_review",
  "launch_terminal",
  "list_agents",
  "list_environments",
  "list_graph_templates",
  "list_linear_issues",
  "list_mailboxes",
  "list_nodes",
  "list_projects",
  "list_provider_accounts",
  "list_recent_work",
  "list_schedules",
  "list_tabs",
  "list_ticket_labels",
  "list_tickets",
  "list_worker_commands",
  "list_workflows",
  "manage_file_transfer",
  "open_multi_review",
  "open_multi_review_address_findings",
  "open_worker_browser",
  "pause_build_pipeline",
  "pause_schedule",
  "pause_worker_goal",
  "propose_agents_md_update",
  "read_messages",
  "read_node_environment",
  "request_env_value_reveal",
  "request_environment_deletion",
  "request_project_file_update",
  "request_project_on_node",
  "request_root_changes",
  "resolve_conflicts",
  "restart_build_pipeline_step",
  "resume_build_pipeline",
  "resume_multi_review",
  "resume_schedule",
  "run_worker_command",
  "report_project_work",
  "save_project_notes",
  "send_message",
  "send_prompt_to_tab",
  "set_ticket_label",
  "set_worker_goal",
  SHOW_IMAGES_TOOL_NAME,
  "standing_instruction",
  "start_build_pipeline",
  "start_environment",
  "stop_environment",
  "stop_worker_turn",
  "switch_provider_account",
  "set_account_auto_switch",
  "transfer_files",
  "update_linear_issue",
  "update_schedule",
  "update_ticket",
] as const);

/**
 * How a coordinator lays out the prompt it sends a worker.
 *
 * The prompt is shown verbatim in the worker's transcript, and coordinators
 * otherwise pack a whole brief into one unbroken paragraph. Shared by the
 * context prompt and every delegation tool's `prompt` field.
 */
export const COORDINATOR_WORKER_PROMPT_FORMAT_RULE =
  "Worker prompts: the user reads them in the worker's transcript, so write Markdown, not one long paragraph: the task first, then separate paragraphs or short bulleted sections for context, constraints and the expected report, with a blank line between them.";

/**
 * The request-id rule every coordinator is told, in the operator's wording.
 *
 * Request ids are namespaced by coordinator, across its conversations, so a
 * fresh main that was only told to "reuse requestId on retry" picks `launch-1`
 * again and collides with an earlier conversation's request.
 */
export const COORDINATOR_REQUEST_ID_RULE =
  "Every mutation needs a new unique requestId; reuse one only to retry the same call after an ambiguous response.";

/**
 * What every coordinator request-id collision says: the id named another
 * request (another payload, worker or tab), possibly an earlier
 * conversation's, nothing was done, and a new id is the way out.
 */
export const COORDINATOR_REQUEST_ID_REUSED_ERROR =
  "This requestId was already used for a different request (a different payload or target), possibly by an earlier conversation, so nothing was done. Use a new unique requestId for each new action; reuse one only to retry the same call.";

/**
 * Carried beside `replayed: true` when a request id named a request that had
 * already run, so a replay never reads as fresh work.
 */
export const COORDINATOR_REPLAYED_NOTE =
  "This requestId was already used, so this is the earlier request's result and nothing new was started. If you meant a new action, call again with a new unique requestId.";

/**
 * The launch-selection rule every coordinator is told, verbatim.
 *
 * Coordinators otherwise fill every model and effort field `get_launch_options`
 * lists, so each worker silently ran a more expensive selection than the
 * user's configured default. Kept short: it is injected on every turn.
 */
export const COORDINATOR_LAUNCH_DEFAULTS_RULE =
  "Defaults: omit agent, modelId, reasoningId, Multi Review model rows, autoAddressFindings and autoPr, and build agentType, steps and reviewers so every launch runs the user's saved defaults. Override one only when the user asks for a specific value or agrees to one the task needs.";

/**
 * How long after a coordinator's last sent message to a project home the next
 * one is sent without the user's approval (still with a warning).
 */
export const COORDINATOR_PROJECT_HOME_MESSAGE_WINDOW_MS = 3 * 60 * 60_000;

/**
 * Where work runs, told to every main coordinator verbatim.
 *
 * Coordinators otherwise reached for `launch_environment` for everything, and
 * nothing stopped one prompting the project home, the user's own writable
 * checkout. `send_message` enforces the project-home half (reason, approval).
 */
export const COORDINATOR_ROUTING_RULE =
  "Routing: run all work in an isolated environment with its own worktree or container. Fully specified work (it can be written up as a ticket with acceptance criteria): create_ticket, then start_build_pipeline for it. Smaller or interactive work: when an idle worker already fits, reuse it with send_prompt_to_tab or launch_job; otherwise launch_environment with a prompt, then work with it back and forth. The project home is the user's own checkout, where an agent's work conflicts with the user's, so use it only in exceptional circumstances and first tell the user why an environment will not do. send_message there needs projectHomeReason, and waits for the user's approval unless you messaged it in the last 3 hours.";
/**
 * Which kind of worker environment to use, told to every main coordinator
 * verbatim.
 *
 * Coordinators otherwise launched a prompt environment for every piece of
 * work and then hand-ran review, fix and PR for a ticket a build pipeline
 * would have taken end to end. Prompt environments launched without a kind also
 * went into plan mode and sat on a plan nobody was told about. The PR mechanics
 * stay in `COORDINATOR_PR_RULE`.
 */
export const COORDINATOR_ENVIRONMENT_CHOICE_RULE =
  "Environments: a pipeline environment is the default. Start one with start_build_pipeline whenever the whole spec is known (a ticket, or what is being built has been settled with the user); it builds, reviews, fixes, verifies, opens the PR and resolves conflicts on its own. Use a prompt environment (launch_environment) for investigation, or for interactive work that may stop, raise many questions or need back-and-forth with the user. It is a Task (works alone, never in plan mode) unless you pass interactionMode interactive, for work that needs questions or a plan. You accept or return its waiting plan; other approvals are the user's. The rest of its lifecycle is yours: when you judge the work ready, launch Multi Review, then see it through Address Findings, the pull request and conflict resolution. Investigation with no code change ends with the worker's report.";

/**
 * How parallel workers share the checkout, told to every main coordinator
 * verbatim.
 *
 * Workers launched side by side edited the same files (folder indexes, a
 * generated manifest, the same to-dos), so their branches conflicted with
 * each other and merges had to be repeated and fixed by hand.
 */
export const COORDINATOR_PARALLEL_WORK_RULE =
  "Parallel work: give workers that run at the same time disjoint sets of files, and name them in each prompt. Work that must edit the same file goes to one worker, or runs one after another.";

/**
 * Who raises a pull request, told to every main coordinator verbatim.
 *
 * Coordinators otherwise ended build instructions with "prepare commit + PR",
 * so the build worker opened a pull request before any review ran. A pull
 * request comes only from a PR tab: the Multi Review's auto-PR, a build
 * pipeline's own PR step, or `create_pr` once the review is settled. The rule
 * also says which PR changes wake the coordinator and that `resolve_conflicts`
 * is the next step for a conflicting one.
 */
export const COORDINATOR_PR_RULE =
  "Pull requests: workers never raise them. Ask each worker to commit and report, and tell it not to open a pull request. For a prompt environment, a Multi Review with auto-address findings and auto-PR raises the PR itself; otherwise use create_pr only after the review and Address Findings have finished. A pipeline environment (one a build pipeline runs, from start_build_pipeline or a Build button) has its own PR step. You are woken when a pull request you raised opens, conflicts, fails checks, becomes ready, merges or closes. On conflict call resolve_conflicts. Follow Authorized merge.";

/**
 * Who runs the tests, told to every main coordinator verbatim.
 *
 * Coordinators otherwise closed a worker's brief with "run the full suite once
 * and report", then started a Multi Review that tests the same change itself.
 * Build pipelines already avoid this through `test-step-prompts.ts` or, in the
 * order with validation before review, `IMPLEMENTATION_VALIDATION_HANDOFF`; this is the coordinator's equivalent.
 */
export const COORDINATOR_VALIDATION_RULE =
  "Validation: Multi Review and build pipelines run the tests a change needs after their fixes, so when review comes next never ask a worker for a full test suite, typecheck, lint or build pass, even in a last message before the review. Ask for the focused checks that cover its changes, with results in its report. State in every worker prompt whether review follows. When no review follows, explicitly ask the worker to run all validation required by the repository before handoff. When review follows, ask for a full run only if the user asks for one or its result is what you need, such as when diagnosing a suite failure.";

/**
 * How workers and verifiers report checks, in a main coordinator's Control MCP
 * instructions so its briefs ask for it. Every delegated worker is also told
 * directly (`COORDINATOR_WORKER_EVIDENCE_INSTRUCTION`), so this stays out of
 * the per-turn context block.
 *
 * Workers marked tests passed in PR bodies before running them and reworded a
 * listed report item that no longer fit; verifiers ran nothing and leaned on
 * recorded results, or dropped checks the ticket listed as out of scope.
 */
export const COORDINATOR_CHECK_EVIDENCE_RULE =
  "Evidence: tell every worker and verifier to report a check as passed only with its output from that session, to run each check the ticket or brief lists or report it as not run with the reason, and to copy items you ask it to list word for word. A verifier you launch reruns at least the tests that cover the changed files.";

/**
 * How a coordinator reports finished work and goes on to the next item, sent
 * verbatim as the last line of a terminal build pipeline or Multi Review status
 * wake (`renderCoordinatorStatusNotice`).
 *
 * A finished task otherwise ended with whatever the coordinator happened to
 * write. It rides on the wake rather than in the context block because it
 * applies only then, and the block is paid for on every turn. The facts it
 * asks for are in the same notice (a completed or failed build names each
 * criterion's result and the commit Verify judged,
 * `coordinator/build-pipeline-status.ts`) and in `get_build_pipeline`, so the
 * model reports rather than guesses.
 */
export const COORDINATOR_HANDOFF_RULE =
  'This work has ended. Report it to the user briefly: Delivered (what changed and where: commits kept, branch pushed, or the PR link); Criteria (for a build: passed, failed and not checked, with the commit Verify judged them on, from this notice or get_build_pipeline; say "commit not recorded" when it was not); Open (failed or unchecked criteria, findings, errors); Needs you (what the user must review, merge or decide). Ready for review, all criteria verified and merged are different claims: never state one for another. Then, if the user\'s request has work left, start the next item that can run in this turn.';

/**
 * The last line of every other notice that says work is over: a pull request
 * merged or closed, a worker environment deleted, a graph run ended.
 */
export const COORDINATOR_ENDED_NOTICE_RULE =
  "Tell the user briefly. Then, if their request has work left, start the next item that can run in this turn; if not, finish the turn.";

/** The last line of a notice about work that goes on. */
export const COORDINATOR_PROGRESS_NOTICE_RULE =
  "Decide whether it needs anything from you, and whether the user's request has work left that can start now. If neither, acknowledge it and finish the turn.";

/**
 * Standing permission to work through a body of work, told to every main
 * coordinator that can delegate.
 *
 * Coordinators given a spec or a pile of tickets stopped after the first round,
 * or over a small question, and nothing was due to wake them. It grants no
 * permission: every approval rule stands. A timer is offered only while
 * scheduling is on, and Autonomous merge is named only while it is set.
 */
export function coordinatorStandingWorkRule(options: {
  autonomousMerge: boolean;
  schedulingEnabled: boolean;
}): string {
  const timer = options.schedulingEnabled;
  return (
    "Standing work: when the user asks you to build from a spec, roadmap or set of tickets, that is permission to work through all of it. " +
    "Save ongoing-work requests with standing_instruction (user turns only); it rides in every turn until finished or cleared. " +
    (options.autonomousMerge
      ? "Authorized merge is Autonomous, a further sign they want progress unasked. "
      : "") +
    "When an item finishes, merges or fails, start the next one that can run in the same turn, in parallel where files differ. " +
    "A low-importance question never stops work: take the recommended option, say so and carry on. Ask only what only the user can answer; keep building. " +
    "If an item is blocked, take a later one or research for one. " +
    `Before ending a turn with work left, make sure running work that reports back${timer ? " or a remind_me timer" : ""} will wake you. If nothing will, start a next step${timer ? " or set a timer" : ""}. A pull request only the user can merge is not such a wake. ` +
    "Stop when it is done, the user says stop, or only the user can go on; say which. " +
    "This adds no permission: every approval rule still applies. A single question or task ends normally."
  );
}

/**
 * Self-timers and provider accounts, told to every main coordinator verbatim.
 *
 * "Check the workers in 2 hours and switch accounts if they hit a usage
 * limit" needs three tools in order, and a coordinator that does not know
 * the timer can carry the user's permission would either ask the user again
 * when it fires (nobody may be there) or switch without asking.
 */
export const COORDINATOR_TIMERS_AND_ACCOUNTS_RULE =
  'Timers and accounts: for "in 2 hours" or "at 14:30" (the user\'s local time) call create_schedule with action type remind_me and the whole instruction in its body; it wakes you with that text, queued until you are idle. If the user\'s own message asks you to switch accounts then, add authorizeAccountSwitch. When woken: get_usage_limits, list_provider_accounts, then switch_provider_account with the timer\'s scheduleId; without one the user approves the switch, unless Settings lets coordinators switch without asking: then it runs at once (state switched); tell the user what you switched, never ask them to approve it. After switching, resume each limitedTabs tab (after approval, read get_usage_limits) with a short send_prompt_to_tab, e.g. "continue"; they do not restart themselves. Never switch accounts on your own initiative. Automatic switching is separate: when the user asks, set_account_auto_switch turns it on; the backend then moves accounts itself and notifies you each time. Your own switch would pin the account and turn it off.';

/**
 * How a coordinator names an environment to the user, told to every
 * coordinator that can read them (`@orkestrator/protocol/environment-links`).
 */
export const COORDINATOR_ENVIRONMENT_LINK_RULE =
  "Environment links: whenever you name an environment or tab to the user, tables included, write [name](environmentLink) with the exact value a tool returned. Never build one.";

/** The mail-store hold reason that keeps worker progress from waking anyone. */
export const COORDINATOR_DELEGATION_HOLD_REASON = "delegation-running";

/**
 * The asynchronous contract every delegating coordinator is told, verbatim.
 *
 * One constant because three surfaces have to agree: the coordinator's own
 * context prompt, the delegation tool results, and the polling guard's refusal.
 * A model that reads two different descriptions of when it will be woken has
 * been given a reason to poll.
 */
export const COORDINATOR_ASYNC_CONTRACT =
  "Delegation is asynchronous. After launching a worker, sending it a message, or starting a workflow, start whatever else the user's request needs that can run now, then finish this turn with a short summary of what you delegated and expect back. Do not wait, sleep, poll the mailbox, or repeatedly check message status: you will be woken by a message that starts a new turn when the worker has finished. Workers do not send progress updates, so silence means the work is still running.";

/** The contract's short form: the `nextStep` of a tool result that promises a wake. */
export const COORDINATOR_ASYNC_NEXT_STEP =
  "Start anything else that can run now, then finish your turn. Do not poll.";

/**
 * What a coordinator is told instead of `COORDINATOR_ASYNC_CONTRACT` while agent
 * messaging is off, on the same surfaces. Every wake is mail, and a wake held
 * while messaging is off goes out only when it is turned back on, so promising
 * one would leave the coordinator waiting on the user's setting.
 */
export const COORDINATOR_MESSAGING_OFF_NOTE =
  "Agent messaging is off, so nothing wakes this conversation and no worker can report back until the user turns it on in Settings. Do not launch workers or wait for a wake: tell the user. Read a worker's state with list_workflows or get_environment when asked.";

/**
 * What `create_pr` and `resolve_conflicts` tell a coordinator about being woken.
 *
 * Their pull request is followed by status wakes (a `pull-request`
 * association), so the model is told what it will hear rather than left to
 * poll `get_environment` for `prUrl`.
 */
export const COORDINATOR_PR_STATUS_WAKE =
  "This conversation will be woken with a status update when this pull request opens (with its URL), starts conflicting with its base branch, fails its checks, becomes ready to merge, or is merged or closed, and once when a Resolve tab finishes, with the refreshed state. Updates that land together arrive in one wake. Read its state with get_environment and follow Authorized merge. Do not poll.";

/**
 * What a workflow-starting tool tells a coordinator about being woken.
 *
 * Carried on the result for the same reason as the delegation contract: the
 * model's question right after starting a review or a build is "how will I
 * know?", and without an answer the obvious move is to poll its status.
 */
export const COORDINATOR_WORKFLOW_STATUS_WAKE =
  "This conversation will be woken with a status update when this workflow settles: a Multi Review ready to address, its Address Findings done or failed, its automatic PR session started, opened or failed (after which the pull request's own changes wake you: conflicts, failing checks, ready to merge, merged or closed), a build paused on an error, a stall, and any workflow completing, failing or being cancelled. With auto-address findings and auto-PR the review advances on its own, and you hear the outcome rather than each step. Updates that land together arrive in one wake. Do not poll its status.";

/**
 * What moved the checkout's HEAD: a fast-forward to its upstream
 * (`syncProjectGit`, the pre-message and pre-mail checks, a merge follow), a
 * branch switch from the toolbar, or anything observed afterwards that
 * Orkestrator did not do itself (a Git command in a terminal).
 */
export type CoordinatorRepositoryContextSource = "upstream" | "switch" | "external";

export interface CoordinatorRepositoryContextEvent {
  revision: number;
  branch: string | null;
  headCommit: string | null;
  occurredAt: string;
  /** Where HEAD was before this change. Absent on events from older releases. */
  previousBranch?: string | null;
  previousHeadCommit?: string | null;
  /** Absent on events from older releases. */
  source?: CoordinatorRepositoryContextSource;
}

export interface CoordinatorWorkspace {
  lastMessageSync?: {
    outcome:
      import("./coordinator-upstream-merge.js").CoordinatorUpstreamMergeSkipReason | "failed";
    fetch: "skipped" | "failed" | "timed-out" | "fetched";
    checkedAt: string;
  };
  version: typeof COORDINATOR_WORKSPACE_VERSION;
  id: string;
  projectId: string;
  executionPolicy: typeof COORDINATOR_EXECUTION_POLICY;
  lifecycleState: CoordinatorLifecycleState;
  conversations: CoordinatorConversation[];
  selectedConversationId: string | null;
  repositoryContextRevision: number;
  repositoryContextEvents?: CoordinatorRepositoryContextEvent[];
  createdAt: string;
  updatedAt: string;
  /**
   * Written only by backends before `CoordinatorConversation.startupError`,
   * which also set `lifecycleState: "error"`. Read for such a backend, and for
   * a record it stored (version-compatibility.md).
   */
  lastStartupError?: string;
  bridgePort?: number;
  bridgePid?: number;
  repositoryStatus?: ProjectGitStatus;
  /**
   * The IANA zone of the device that sent the newest prompt the user typed to
   * any of this coordinator's conversations. A self-timer's absolute time
   * (`at: "14:30"`) is read in it, so a coordinator on a machine in another
   * zone still means the user's 14:30. Absent until a renderer that reports
   * its zone sends a prompt; until then the backend host's zone is used. An
   * older backend ignores it.
   */
  userTimeZone?: string;
}

export interface CoordinatorSnapshot {
  backendMessageSync?: boolean;
  workspace: CoordinatorWorkspace;
  projectPath: string;
  providerAvailability: Partial<Record<AgentPlatform, CoordinatorProviderQualification>>;
  controlMcp: { enabled: boolean; running: boolean; error: string | null };
  /** Absent from a backend older than this field, which says nothing about the setting. */
  agentMessaging?: { enabled: boolean };
  workflows: CoordinatorWorkflowAssociation[];
  /**
   * How close the shared workflow store is to refusing new records
   * (`coordinator/workflow-retention.ts`). Absent from a backend older than
   * this field, which says nothing about the store.
   */
  workflowStore?: CoordinatorWorkflowStoreState;
}

/**
 * `near-limit`: fewer than one cleanup batch of records is left before the
 * store refuses; `full`: every record is still in use, so new work is refused.
 */
export type CoordinatorWorkflowStoreState = "ok" | "near-limit" | "full";

export interface ProjectGitError {
  operation: "status" | "fetch" | "sync" | "switch";
  message: string;
  exitCode?: number;
  stderr?: string;
  occurredAt: string;
  retryable: boolean;
  /** The checkout's Git lock that refused the command; its description is kept current. */
  lockPath?: string;
}

export interface ProjectGitBranch {
  ref: string;
  name: string;
  kind: "local" | "remote";
  remote?: string;
  trackingBranch?: string;
  occupiedWorktreePath?: string;
}

export interface ProjectGitStatus {
  projectId: string;
  repositoryRoot: string;
  revision: number;
  branch: string | null;
  detached: boolean;
  unborn: boolean;
  headCommit: string | null;
  upstream: string | null;
  /**
   * Commit the upstream tracking ref points at, as of the last fetch. Absent
   * from statuses written by backends that predate it.
   */
  upstreamCommit?: string | null;
  remote: string | null;
  ahead: number | null;
  behind: number | null;
  remoteState: "fresh" | "stale" | "unknown";
  fetchedAt: string | null;
  trackedChanges: number;
  untrackedChanges: number;
  conflicts: number;
  mergeInProgress: boolean;
  rebaseInProgress: boolean;
  sequencerInProgress: boolean;
  operationState: "idle" | "fetching" | "syncing" | "switching";
  repositoryOperationBlockedReason: string | null;
  branches: ProjectGitBranch[];
  lastError: ProjectGitError | null;
  /**
   * The failed update a checkout has not recovered from. It outlives a fetch
   * or switch error that takes its place in `lastError`. Absent from statuses
   * written by backends that predate it.
   */
  failedUpdate?: ProjectGitError | null;
}

/** One-time authorization to discard the checkout state shown at prepare time. */
export interface ProjectGitSwitchConfirmation {
  token: string;
  projectId: string;
  ref: string;
  expiresAt: string;
  trackedChanges: number;
  untrackedFiles: number;
  nestedRepositories: string[];
  dirtySubmodules: string[];
  requiresEnhancedConfirmation: boolean;
}

export interface ProjectGitSwitchOptions {
  confirmationToken?: string;
  includeNestedRepositories?: boolean;
}

/**
 * Whether this conversation may run: hold a credential, receive mail, start a
 * bridge. Every "is this coordinator up?" question goes through this, because
 * `lifecycleState` alone no longer answers it for one conversation.
 */
export function coordinatorConversationRunnable(
  workspace: Pick<CoordinatorWorkspace, "lifecycleState">,
  conversation: Pick<CoordinatorConversation, "startupError">,
): boolean {
  return workspace.lifecycleState === "ready" && !conversation.startupError;
}

export function coordinatorRuntimeId(coordinatorId: string, conversationId?: string): string {
  if (!coordinatorId || coordinatorId.includes("\0") || coordinatorId.includes(":")) {
    throw new Error("Invalid coordinator id");
  }
  if (
    conversationId !== undefined &&
    (!conversationId || conversationId.includes("\0") || conversationId.includes(":"))
  ) {
    throw new Error("Invalid coordinator conversation id");
  }
  return `${COORDINATOR_RUNTIME_PREFIX}${coordinatorId}${conversationId ? `:${conversationId}` : ""}`;
}

export function coordinatorIdFromRuntimeId(value: string): string | null {
  if (!value.startsWith(COORDINATOR_RUNTIME_PREFIX)) return null;
  const id = value.slice(COORDINATOR_RUNTIME_PREFIX.length).split(":", 1)[0] ?? "";
  return id && !id.includes("\0") ? id : null;
}

export function coordinatorConversationIdFromRuntimeId(value: string): string | null {
  if (!value.startsWith(COORDINATOR_RUNTIME_PREFIX)) return null;
  const parts = value.slice(COORDINATOR_RUNTIME_PREFIX.length).split(":");
  return parts.length === 2 && parts[1] && !parts[1].includes("\0") ? parts[1] : null;
}

export function agentSessionOwnerKey(owner: AgentSessionOwner): string {
  return owner.kind === "environment"
    ? `environment\0${owner.projectId}\0${owner.environmentId}`
    : `coordinator\0${owner.projectId}\0${owner.coordinatorId}`;
}

export function isAgentSessionOwner(value: unknown): value is AgentSessionOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.projectId !== "string" || !candidate.projectId) return false;
  return candidate.kind === "environment"
    ? typeof candidate.environmentId === "string" && candidate.environmentId.length > 0
    : candidate.kind === "coordinator" &&
        typeof candidate.coordinatorId === "string" &&
        candidate.coordinatorId.length > 0;
}

export function isCoordinatorWorkspace(value: unknown): value is CoordinatorWorkspace {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const workspace = value as Record<string, unknown>;
  return (
    workspace.version === COORDINATOR_WORKSPACE_VERSION &&
    typeof workspace.id === "string" &&
    workspace.id.length > 0 &&
    typeof workspace.projectId === "string" &&
    workspace.projectId.length > 0 &&
    workspace.executionPolicy === COORDINATOR_EXECUTION_POLICY &&
    (workspace.lifecycleState === "ready" ||
      workspace.lifecycleState === "paused" ||
      workspace.lifecycleState === "error") &&
    Array.isArray(workspace.conversations) &&
    workspace.conversations.length <= 64 &&
    workspace.conversations.every((conversation) => {
      if (!conversation || typeof conversation !== "object" || Array.isArray(conversation)) {
        return false;
      }
      const item = conversation as Record<string, unknown>;
      return (
        typeof item.id === "string" &&
        typeof item.tabId === "string" &&
        typeof item.logicalSessionKey === "string" &&
        (item.agent === undefined || isAgentPlatform(item.agent)) &&
        typeof item.title === "string" &&
        typeof item.createdAt === "string" &&
        typeof item.mailboxIncarnationId === "string" &&
        (item.repositoryContextRevisionAcknowledged === undefined ||
          (Number.isSafeInteger(item.repositoryContextRevisionAcknowledged) &&
            (item.repositoryContextRevisionAcknowledged as number) >= 0)) &&
        (item.role === undefined || item.role === "main" || item.role === "side") &&
        (item.lastTurnOrigin === undefined ||
          item.lastTurnOrigin === "user" ||
          item.lastTurnOrigin === "mail") &&
        (item.lastTurnStartedAt === undefined || typeof item.lastTurnStartedAt === "string") &&
        (item.lastUserTurnStartedAt === undefined ||
          typeof item.lastUserTurnStartedAt === "string") &&
        (item.statusTurn === undefined ||
          (typeof item.statusTurn === "object" && item.statusTurn !== null)) &&
        (item.startupError === undefined || typeof item.startupError === "string") &&
        (item.sideOrdinal === undefined ||
          (Number.isSafeInteger(item.sideOrdinal) && (item.sideOrdinal as number) > 0))
      );
    }) &&
    (workspace.selectedConversationId === null ||
      typeof workspace.selectedConversationId === "string") &&
    Number.isSafeInteger(workspace.repositoryContextRevision) &&
    (workspace.repositoryContextRevision as number) >= 0 &&
    (workspace.repositoryContextEvents === undefined ||
      (Array.isArray(workspace.repositoryContextEvents) &&
        workspace.repositoryContextEvents.length <= 32 &&
        workspace.repositoryContextEvents.every((event) => {
          if (!event || typeof event !== "object" || Array.isArray(event)) return false;
          const item = event as Record<string, unknown>;
          return (
            Number.isSafeInteger(item.revision) &&
            (item.revision as number) > 0 &&
            (item.branch === null || typeof item.branch === "string") &&
            (item.headCommit === null || typeof item.headCommit === "string") &&
            typeof item.occurredAt === "string" &&
            (item.previousBranch === undefined ||
              item.previousBranch === null ||
              typeof item.previousBranch === "string") &&
            (item.previousHeadCommit === undefined ||
              item.previousHeadCommit === null ||
              typeof item.previousHeadCommit === "string") &&
            (item.source === undefined ||
              item.source === "upstream" ||
              item.source === "switch" ||
              item.source === "external")
          );
        }))) &&
    typeof workspace.createdAt === "string" &&
    typeof workspace.updatedAt === "string"
  );
}

export const COORDINATOR_CONTEXT_OPEN_TAG = "<orkestrator-coordinator-context>" as const;
export const COORDINATOR_CONTEXT_CLOSE_TAG = "</orkestrator-coordinator-context>" as const;

/**
 * Removes the server-authored coordinator preamble from a prompt for display.
 *
 * The block is authority the model needs — project and coordinator ids, the
 * read-only role, the delegation rule, the repository revision — so it is
 * prepended to every coordinator turn. It is not something the user typed, and
 * rendering it verbatim above their own message is noise that also puts
 * internal ids on screen. Transcript surfaces strip it; the wire prompt keeps
 * it.
 *
 * Exactly one leading block is removed, and only when it is closed. A later or
 * unterminated occurrence is text inside the user's own prompt and is left
 * exactly as written, so this can never truncate a real message.
 *
 * Removing only the first block is what keeps a forged block visible. The
 * server injects unconditionally — its idempotency marker is a private symbol on
 * the input object, not this prefix — so a prompt whose text opens with a block
 * of the user's own arrives as `injected + forged`. The first close tag ends the
 * injected block, and the forgery renders in the transcript where it can be seen
 * rather than being silently absorbed.
 */
export function stripCoordinatorContext(text: string): string {
  if (!text.startsWith(COORDINATOR_CONTEXT_OPEN_TAG)) return text;
  const end = text.indexOf(COORDINATOR_CONTEXT_CLOSE_TAG);
  if (end === -1) return text;
  return text.slice(end + COORDINATOR_CONTEXT_CLOSE_TAG.length).replace(/^\s+/, "");
}

/** The approval owner captures these facts. No worktree paths leave the probe. */
export interface EnvironmentDeletionPreview {
  running: boolean;
  uncommitted: boolean | null;
  openPr: boolean;
  /** A target that could not be verified is listed but never acted on. */
  unavailable?: string;
}

export const MAX_ENVIRONMENT_DELETIONS = 64;
