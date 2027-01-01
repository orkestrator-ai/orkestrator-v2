import { AGENT_PLATFORMS, type AgentPlatform } from "./agent-platforms.js";

export const AGENT_MAIL_VERSION = 1 as const;
export const AGENT_MAIL_MAX_BODY_BYTES = 32 * 1024;
export const AGENT_MAIL_MAX_SUBJECT_LENGTH = 200;
export const AGENT_MAIL_MAX_REQUEST_ID_LENGTH = 256;
export const AGENT_MAIL_MAX_MESSAGES_PER_MAILBOX = 200;
export const AGENT_MAIL_MAX_MAILBOXES = 2_000;
/**
 * Records of past requests (what makes a retry with the same `requestId` the
 * same message) the store aims to hold. At this many it makes room by removing
 * the oldest that can no longer matter (`storage/agent-mail-room.ts`).
 */
export const AGENT_MAIL_MAX_IDEMPOTENCY_ROWS = 10_000;
/** Growth allowed while every record is still protected; only at this many is mail refused. */
export const AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS = 20_000;
/**
 * How long every record is kept whatever the store's size. A retry comes from
 * a repair sweep (each minute), a wake held while mail was refused, or the
 * restart after a crash or a night switched off; a day covers all of them.
 */
export const AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS = 24 * 60 * 60_000;
export const AGENT_MAIL_MAX_PENDING_INJECTS = 2_000;
export const AGENT_MAIL_MAX_STORE_BYTES = 32 * 1024 * 1024;
export const AGENT_MAIL_DEFAULT_RETENTION_DAYS = 14;
export const AGENT_MAIL_MAX_THREAD_HOPS = 8;
/** Images a coordinator may attach to one message; the paste flow's own per-image cap. */
export const AGENT_MAIL_MAX_ATTACHMENTS = 8;
export const AGENT_MAIL_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const AGENT_MAIL_MAX_TOTAL_ATTACHMENT_BYTES = 32 * 1024 * 1024;
/**
 * Where a mailed image lands in an environment's workspace: inside the
 * Git-excluded `.orkestrator` directory, so it cannot reach a commit and goes
 * when the workspace goes.
 */
export const AGENT_MAIL_ATTACHMENT_DIRECTORY = ".orkestrator/mail-attachments";
/** Default wakes a routed pair may trade before a person or a new request resets it. */
export const AGENT_MAIL_DEFAULT_AUTONOMOUS_WAKE_BUDGET = 16;
export const AGENT_MAIL_MAX_AUTONOMOUS_WAKE_BUDGET = 100;
/** Default routed messages one pair may schedule in a rolling hour. */
export const AGENT_MAIL_DEFAULT_HOURLY_WAKE_LIMIT = 40;
export const AGENT_MAIL_MAX_HOURLY_WAKE_LIMIT = 1_000;
/** Hold reasons for routed mail over its budget. */
export const AGENT_MAIL_LOOP_BUDGET_REASON = "loop-budget-exhausted";
export const AGENT_MAIL_HOURLY_LIMIT_REASON = "hourly-limit";
/** Automated mail waits while a person has the recipient's Claude tmux tab in Plan mode. */
export const AGENT_MAIL_PLAN_MODE_REASON = "plan-mode";

/** Routed mail held over a budget: Resume releases it (the hourly hold also clears itself). */
export function isAgentMailBudgetHeld(message: {
  placement: string;
  placementReason?: string;
}): boolean {
  return (
    message.placement === "inject-held" &&
    (message.placementReason === AGENT_MAIL_LOOP_BUDGET_REASON ||
      message.placementReason === AGENT_MAIL_HOURLY_LIMIT_REASON)
  );
}
export const AGENT_MAIL_DEFAULT_LIST_LIMIT = 100;
export const AGENT_MAIL_MAX_LIST_LIMIT = 200;

/** The MCP server name every bridge registers Orkestrator's agent tools under. */
export const ORKESTRATOR_MCP_SERVER_NAME = "orkestrator";

/**
 * The Agent Tools mail tools a worker tab is offered.
 *
 * Always allowed, whatever the environment's approval setting: they write only
 * to Orkestrator's own rate-limited message store, and they are how a worker
 * reports back. Prompting for them leaves a delegation waiting on a person;
 * refusing them leaves the coordinator waiting forever. The setting still
 * governs edits, commands and every other tool. A backend test asserts the
 * server offers exactly these.
 */
export const AGENT_MAIL_TOOL_NAMES = Object.freeze([
  "list_mailboxes",
  "send_message",
  "check_inbox",
  "read_message",
  "ack_message",
  "reply_message",
  "get_message_status",
] as const);

export const AGENT_MAIL_PLACEMENTS = [
  "stored",
  "pending-inject",
  "injected",
  "inject-held",
  "inject_failed",
  "undeliverable",
  "bounced",
  "expired",
] as const;
export type AgentMailPlacement = (typeof AGENT_MAIL_PLACEMENTS)[number];

export const AGENT_MAIL_TRUST_CLASSES = [
  "user",
  "same-environment",
  "same-project",
  "cross-project",
  "external",
] as const;
export type AgentMailTrust = (typeof AGENT_MAIL_TRUST_CLASSES)[number];

export const AGENT_MAIL_REFUSAL_CODES = [
  "rate-limited",
  "policy-denied",
  "mailbox-backlog-full",
  "hop-limit",
  "messaging-disabled",
  "recipient-superseded",
  "recipient-not-found",
  "sender-not-found",
  "idempotency-conflict",
  "message-not-found",
  "already-delivered",
  "capability-denied",
  "store-full",
] as const;
export type AgentMailRefusalCode = (typeof AGENT_MAIL_REFUSAL_CODES)[number];

export type MailboxPresence =
  | "idle"
  | "working"
  | "waiting"
  | "draft"
  | "environment_stopped"
  | "environment_unready"
  | "tab_closed"
  | "unknown";

export interface MailboxCapabilities {
  canPull: boolean;
  canSend: boolean;
  canInject: boolean;
}

/**
 * `pipeline`: one build pipeline worker (a stage session, a reviewer, …). It
 * has no pane tab; its address is `pipelineWorkerTabId(sessionKey)`, and the
 * pipeline delivers its mail (`pipeline-worker-mail.ts`).
 */
export type MailboxKind = "native" | "tmux" | "terminal" | "ui" | "pipeline";

/** What a pipeline worker's mailbox reports about it (see `pipeline-worker-mail.ts`). */
export interface MailboxPipelineWorker {
  pipelineId: string;
  sessionKey: string;
  step: string;
  round: number;
  slot?: number;
  label: string;
  model?: string;
  status: "running" | "idle" | "finished" | "failed" | "cancelled";
}

/**
 * Which state changes of work a coordinator started wake it.
 *
 * - `off`: only what woke it before status wakes existed — a delegated tab's
 *   turn ending, and a workflow reaching a terminal state.
 * - `settled` (default): also states that need a decision or a person — a
 *   Multi Review ready to address, a fix done or failed, a stall, a build
 *   pipeline paused on an error, a delegated tab waiting on input or approval.
 * - `stages`: also each build-pipeline stage completing and a Multi Review's
 *   reviewers all finishing. Progress, so opt-in.
 */
export const COORDINATOR_STATUS_WAKE_MODES = ["off", "settled", "stages"] as const;
export type CoordinatorStatusWakeMode = (typeof COORDINATOR_STATUS_WAKE_MODES)[number];

export interface AgentMessagingSettings {
  enabled: boolean;
  allowCrossProject: boolean;
  defaultInjectPolicy: "off" | "idle";
  /** Whether mail between ordinary (non-coordinator-created) tabs wakes its recipient. */
  wakePeers: boolean;
  /**
   * Wakes a routed pair may trade unattended. A coordinator request, a user
   * prompt to either tab, or Resume starts a new budget.
   */
  autonomousWakeBudget: number;
  /** Routed messages one pair may schedule per rolling hour; the runaway guard. */
  hourlyWakeLimit: number;
  /** Which state changes of coordinator-started work wake the coordinator. */
  coordinatorStatusWakes: CoordinatorStatusWakeMode;
  retentionDays: number;
  paused: boolean;
}

export const DEFAULT_AGENT_MESSAGING_SETTINGS: Readonly<AgentMessagingSettings> = Object.freeze({
  enabled: true,
  allowCrossProject: false,
  defaultInjectPolicy: "off",
  wakePeers: false,
  autonomousWakeBudget: AGENT_MAIL_DEFAULT_AUTONOMOUS_WAKE_BUDGET,
  hourlyWakeLimit: AGENT_MAIL_DEFAULT_HOURLY_WAKE_LIMIT,
  coordinatorStatusWakes: "settled",
  retentionDays: AGENT_MAIL_DEFAULT_RETENTION_DAYS,
  paused: false,
});

/**
 * How a same-project message relates its sender to its recipient.
 *
 * - `coordinator`: a coordinator conversation (or a workflow notice) and a tab
 *   that conversation created, or a tab no coordinator created.
 * - `peer`: two tabs, neither in an environment a coordinator created.
 * - `isolated`: a tab in a coordinator-created environment and anyone other
 *   than its own coordinator. The coordinator is the hub for its workers.
 *
 * `coordinator` mail always wakes its recipient and `peer` mail wakes it when
 * `wakePeers` is on; `isolated` mail falls back to the recipient's inject
 * policy like any other message.
 */
export const AGENT_MAIL_ROUTES = ["coordinator", "peer", "isolated"] as const;
export type AgentMailRoute = (typeof AGENT_MAIL_ROUTES)[number];

export interface AgentMailRouteInput {
  trust: AgentMailTrust;
  sender:
    | { kind: "tab"; coordinatorOrigin?: string }
    | { kind: "coordinator"; environmentId: string }
    | { kind: "system" | "user" | "external" | "node" };
  recipient: {
    environmentId: string;
    ownerKind?: "environment" | "coordinator";
    coordinatorOrigin?: string;
  };
}

/**
 * Classify a message's route. `coordinatorOrigin` is the runtime environment id
 * (`coordinator:<id>:<conversation>`) of the open conversation that created the
 * tab's environment; it is absent for every other tab. Returns null for user,
 * external and cross-project mail, which never take a route exception.
 */
export function classifyAgentMailRoute(input: AgentMailRouteInput): AgentMailRoute | null {
  if (input.trust !== "same-project" && input.trust !== "same-environment") return null;
  const { sender, recipient } = input;
  if (sender.kind === "user" || sender.kind === "external") return null;
  // A workflow notice, and mail between a command node's coordinator and an
  // agent on another node, are coordinator mail: the node link is the pair.
  if (sender.kind === "system" || sender.kind === "node") return "coordinator";
  const senderCoordinator = sender.kind === "coordinator" ? sender.environmentId : undefined;
  const recipientCoordinator =
    recipient.ownerKind === "coordinator" ? recipient.environmentId : undefined;
  const senderOrigin = sender.kind === "tab" ? sender.coordinatorOrigin : undefined;
  const recipientOrigin =
    recipient.ownerKind === "coordinator" ? undefined : recipient.coordinatorOrigin;
  if (senderOrigin && senderOrigin !== recipientCoordinator) return "isolated";
  if (recipientOrigin && recipientOrigin !== senderCoordinator) return "isolated";
  if (senderCoordinator || recipientCoordinator) return "coordinator";
  return "peer";
}

/**
 * Whether a routed message wakes its recipient regardless of the default
 * inject policy. An explicit per-tab `off` still wins; `inherit` and `idle`
 * both count as on.
 */
export function agentMailRouteWakes(
  route: AgentMailRoute | null | undefined,
  injectOverride: "inherit" | "off" | "idle" | undefined,
  settings: Pick<AgentMessagingSettings, "wakePeers">,
): boolean {
  if (injectOverride === "off") return false;
  return route === "coordinator" || (route === "peer" && settings.wakePeers);
}

export type MailActor =
  | {
      kind: "tab";
      projectId: string;
      environmentId: string;
      tabId: string;
      incarnationId: string;
      agent: AgentPlatform | null;
      title: string | null;
    }
  | {
      kind: "coordinator";
      projectId: string;
      coordinatorId: string;
      conversationId: string;
      environmentId: string;
      tabId: string;
      incarnationId: string;
      agent: AgentPlatform;
      title: string | null;
      /**
       * Set when the coordinator's turn was not started by the user: its
       * framing then says the request arose from agent mail. Absent on mail
       * from a turn the user started, and on every message before this field.
       */
      turnOrigin?: "mail";
    }
  | { kind: "user" }
  | {
      kind: "system";
      projectId: string;
      source: AgentMailSystemSource;
      resourceId: string;
      /** Backend-only return route on the original implementation request. */
      controllerId?: string;
      repositoryKey?: string;
      /**
       * Set on an implementation request only when the command node said it
       * can collect project updates. A request without it never offers them.
       */
      homeReports?: true;
      /**
       * A report from a project on this machine names it, so deleting that
       * project purges the report from Orkestrator's inbox like any other mail
       * it sent. `projectId` stays the recipient's trust scope.
       */
      sourceProjectId?: string;
      /** A report or clarification addresses exactly one conversation. */
      recipientIncarnation?: string;
      report?: {
        status: HomeReportStatus;
        project: string;
        machine: string;
        requestId: string;
        originalMessageId: string;
        reportId: string;
      };
    }
  | { kind: "external" }
  | NodeMailActor;

/**
 * Where a `system` message came from. `workflow` is Orkestrator's own notice;
 * `self-reminder` is text a session scheduled for itself, which it gets back
 * framed as its own note rather than with Orkestrator's standing.
 * Only the backend's main-to-main delegation path sets a `home-*` source.
 */
export type AgentMailSystemSource =
  | "workflow"
  | "self-reminder"
  | "home-delegation"
  | "home-report"
  | "home-answer"
  /** The user's status question to a project's main coordinator; asks for one reply, never work. */
  | "home-status-question"
  /** One status round's combined answers, to Orkestrator's main conversation. */
  | "home-status-update";

const AGENT_MAIL_SYSTEM_SOURCES: ReadonlySet<unknown> = new Set<AgentMailSystemSource>([
  "workflow",
  "self-reminder",
  "home-delegation",
  "home-report",
  "home-answer",
  "home-status-question",
  "home-status-update",
]);

/** Mail that asks for a status reply only. It is delivered alone, and its turn cannot act. */
export function isHomeStatusQuestion(message: { from: MailActor }): boolean {
  return message.from.kind === "system" && message.from.source === "home-status-question";
}

export const HOME_REPORT_STATUSES = ["progress", "question", "completed", "failed"] as const;
export type HomeReportStatus = (typeof HOME_REPORT_STATUSES)[number];

/**
 * The other end of mail between nodes: a command node's coordinator writing
 * to an agent on a node it controls, or that agent answering it. The node
 * link authenticates it; `projectId` is the recipient's own project for the
 * same repository, which is what makes it same-project mail. The address is
 * the sender's, on its own node.
 */
export interface NodeMailActor {
  kind: "node";
  nodeId: string;
  nodeName: string;
  role: "coordinator" | "agent";
  projectId: string;
  environmentId: string;
  tabId: string;
  title: string | null;
  /** The sender's environment name on its node, when the node reported it. */
  environmentName?: string;
  /** As on a local coordinator's mail: its turn was not started by the user. */
  turnOrigin?: "mail";
}

/** Canonical display title for both new and retained Coordinator mail. */
export function formatCoordinatorMailTitle(title: string | null): string {
  return !title || title === "Project coordinator" ? "Project Coordinator" : title;
}

/** Who node mail is budgeted as: one remote sender, like a mailbox. */
export function nodeMailSenderKey(
  actor: Pick<NodeMailActor, "nodeId" | "environmentId" | "tabId">,
): string {
  return `node:${actor.nodeId}:${actor.environmentId}:${actor.tabId}`;
}

/**
 * The state a notice reports in full, and where it stands among the reports of
 * the same subject. Ordered by `since`, then `sequence`, never by arrival: a
 * relayed report can arrive after a newer one.
 */
export interface AgentMailStateReport {
  /** What is reported on, such as one watched pull request. */
  key: string;
  /** ISO time the reporting lifecycle began; a pull request watched again starts a new one. */
  since: string;
  /** Position within that lifecycle. */
  sequence: number;
}

/** The longest `AgentMailStateReport.key` accepted. */
export const AGENT_MAIL_STATE_REPORT_KEY_MAX_LENGTH = 512;

/** A valid state report, or null; one a leaf relayed is untrusted. */
export function normalizeAgentMailStateReport(value: unknown): AgentMailStateReport | null {
  if (!value || typeof value !== "object") return null;
  const { key, since, sequence } = value as Record<string, unknown>;
  if (typeof key !== "string" || !key || key.length > AGENT_MAIL_STATE_REPORT_KEY_MAX_LENGTH)
    return null;
  if (typeof since !== "string" || since.length > 64 || !Number.isFinite(Date.parse(since)))
    return null;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return null;
  return { key, since, sequence };
}

/** Negative when `a` is the older report of the two, zero when neither is. */
export function compareAgentMailStateReports(
  a: AgentMailStateReport,
  b: AgentMailStateReport,
): number {
  return Date.parse(a.since) - Date.parse(b.since) || a.sequence - b.sequence;
}

export interface AgentMailMessage {
  /** Backend-owned explanation of a return to the local coordinator. */
  fallbackNotice?: string;
  version: typeof AGENT_MAIL_VERSION;
  id: string;
  threadId: string;
  replyToMessageId?: string;
  requestId: string;
  createdAt: string;
  from: MailActor;
  toEnvironmentId: string;
  toTabId: string;
  toIncarnationId: string;
  subject?: string;
  body: string;
  bodyBytes: number;
  trust: AgentMailTrust;
  injectDepth: number;
  threadDepth: number;
  /** Transport-independent reply hops, including replies across nodes. */
  hopCount?: number;
  /** Monotonic store sequence for coordinator/worker loop-budget lineage. */
  autonomousSequence?: number;
  /** Pair budget generation established by a new delegation. */
  autonomousBudgetEpoch?: number;
  /** Time admitted for automatic delivery, distinct from message chronology. */
  wakeAdmittedAt?: string;
  /** Durable one-shot claim for starting a stopped family worker. */
  workerStartAttemptedAt?: string;
  /** Recipient was stopped when this request was admitted. */
  recipientStoppedAtSend?: boolean;
  recipientStopGeneration?: number;
  /** Sender/recipient relationship fixed at send time; absent on older mail. */
  route?: AgentMailRoute;
  /** A person asked for this one message to be delivered despite the policy. */
  userReleasedAt?: string;
  /**
   * Awareness only (`sendAgentMail`'s `rideAlong`; the backend's own notices only): it is
   * delivered inside a batch some other message starts and never starts a turn
   * of its own. Kept on the message, not the queue entry, so every placement
   * and retry keeps it; a person's Deliver now (`userReleasedAt`) overrides it.
   */
  rideAlong?: true;
  /** Which state this notice reports, so a newer report retires a waiting older rider. */
  stateReport?: AgentMailStateReport;
  placement: AgentMailPlacement;
  placementReason?: string;
  /** Coordinator delegation whose completion releases this held report. */
  coordinatorDelegationId?: string;
  injectedAt?: string;
  /** Delivered by steering it into the recipient's running turn (Deliver now). */
  injectedVia?: "steer";
  /** The dispatch it is sent under; once delivered, the one that carried its batch. */
  injectRequestId?: string;
  ackedAt?: string;
  userSeenAt?: string;
  discardedAt?: string;
  /**
   * The worker says only the user can act on this. The coordinator conversation
   * shows it to them until `userSeenAt`, whatever the placement; it changes
   * nothing about when or how the coordinator gets it. Kept only on mail from an
   * agent to its own project's coordinator.
   */
  needsUser?: true;
  /** Structured facts behind a workflow notice; only `system` senders carry one. */
  notice?: AgentMailNotice;
  /** Images sent with this message, copied before it was accepted. */
  attachments?: AgentMailAttachment[];
  /**
   * The stand-in sender a workflow status notice is budgeted as.
   *
   * A system sender has no mailbox, so routed budgets would not apply to it.
   * Status notices about one resource share this key, which makes the
   * resource and the coordinator a pair like any worker and its coordinator:
   * the unattended budget and the hourly limit hold its wakes the same way.
   */
  statusBudgetKey?: string;
  revision: number;
}

/** The budget key status notices about one resource share; see `AgentMailMessage.statusBudgetKey`. */
export function agentMailStatusBudgetKey(resourceKind: string, resourceId: string): string {
  return agentMailboxId(`status:${resourceKind}:${resourceId}`, "status");
}

export type AgentMailMessageSummary = Omit<AgentMailMessage, "body">;

/**
 * An image a coordinator sent with a message, already copied to where its
 * recipient can read it. `path` is on the recipient's own filesystem.
 */
export interface AgentMailAttachment {
  name: string;
  path: string;
  mediaType: string;
  bytes: number;
  sha256: string;
}

/** The longest file name a mailed attachment may carry. */
export const AGENT_MAIL_ATTACHMENT_NAME_MAX_LENGTH = 128;
const AGENT_MAIL_ATTACHMENT_NAME = new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,${AGENT_MAIL_ATTACHMENT_NAME_MAX_LENGTH - 1}}$`,
);
const AGENT_MAIL_ATTACHMENT_HASH = /^[0-9a-f]{64}$/;
const AGENT_MAIL_ATTACHMENT_MAX_PATH_LENGTH = 4096;

/** A safe file name for a mailed image: no directory, no leading dot. */
export function isAgentMailAttachmentName(value: unknown): value is string {
  return typeof value === "string" && AGENT_MAIL_ATTACHMENT_NAME.test(value);
}

/**
 * The attachment entries that hold up, in order. Carriers are read back out of
 * provider transcripts, so the renderer treats this like any untrusted input.
 */
export function normalizeAgentMailAttachments(value: unknown): AgentMailAttachment[] {
  if (!Array.isArray(value)) return [];
  const attachments: AgentMailAttachment[] = [];
  for (const entry of value.slice(0, AGENT_MAIL_MAX_ATTACHMENTS)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { name, path, mediaType, bytes, sha256 } = entry as Record<string, unknown>;
    if (
      !isAgentMailAttachmentName(name) ||
      typeof path !== "string" ||
      !path ||
      path.length > AGENT_MAIL_ATTACHMENT_MAX_PATH_LENGTH ||
      typeof mediaType !== "string" ||
      !mediaType.startsWith("image/") ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      typeof sha256 !== "string" ||
      !AGENT_MAIL_ATTACHMENT_HASH.test(sha256)
    )
      continue;
    attachments.push({ name, path, mediaType, bytes, sha256 });
  }
  return attachments;
}

/**
 * What a carrier holds, so a transcript can present it without reading prose.
 *
 * Derived from the authenticated sender at render time, never chosen by it: a
 * tab cannot make its mail look like a workflow notice or a coordinator.
 */
export const AGENT_MAIL_KINDS = ["message", "coordinator", "user", "external", "notice"] as const;
export type AgentMailKind = (typeof AGENT_MAIL_KINDS)[number];

export function agentMailKind(message: Pick<AgentMailMessage, "from" | "trust">): AgentMailKind {
  if (
    message.from.kind === "external" ||
    message.trust === "external" ||
    message.trust === "cross-project"
  ) {
    return "external";
  }
  if (message.from.kind === "system")
    return message.from.source === "home-delegation" ||
      message.from.source === "home-answer" ||
      message.from.source === "home-status-question"
      ? "coordinator"
      : "notice";
  if (message.from.kind === "coordinator") return "coordinator";
  if (message.from.kind === "node")
    return message.from.role === "coordinator" ? "coordinator" : "message";
  if (message.from.kind === "user") return "user";
  return "message";
}

/** How a reader should weigh a notice: it worked, it broke, it needs someone, or it is news. */
export const AGENT_MAIL_NOTICE_TONES = ["success", "failure", "attention", "info"] as const;
export type AgentMailNoticeTone = (typeof AGENT_MAIL_NOTICE_TONES)[number];

/** The kinds of work a notice can report on. */
export const AGENT_MAIL_NOTICE_RESOURCES = [
  "home-delegation",
  /** One status round across projects; `id` is the round's id. */
  "home-status",
  "agent-tab",
  "multi-review",
  "build-pipeline",
  "graph-run",
  /** A worker's pull request a coordinator follows; `id` is the environment id. */
  "pull-request",
  /** A coordinator-owned worker environment (merged, closed or deleted); `id` is its id. */
  "environment",
  /** A feature plan's planning exchange a coordinator started; `id` is the feature plan id. */
  "feature-plan",
  /**
   * A pull request of the project's repository that appeared in a coordinator
   * conversation and is watched for status changes; `id` is
   * `owner/repo#number` and `label` its title. Drawn as a one-line notice.
   * Also the notice an environment's open agent tabs get when its own pull
   * request merges (`git/pr-merge-tab-notices.ts` in the backend).
   */
  "watched-pull-request",
  /** One `ask_agents` call's answers; `id` is its batch id. */
  "subork",
  /**
   * An automatic account switch on a machine; `id` is the provider id, `label`
   * the machine, and `accountSwitch` the accounts. Drawn as a one-line notice.
   */
  "account-switch",
] as const;
export type AgentMailNoticeResource = (typeof AGENT_MAIL_NOTICE_RESOURCES)[number];

const AGENT_MAIL_NOTICE_MAX_ID_LENGTH = 256;
const AGENT_MAIL_NOTICE_MAX_LABEL_LENGTH = 120;
const AGENT_MAIL_NOTICE_STATE = /^[a-z][a-z0-9-]{0,47}$/;

/**
 * Structured facts behind a workflow notice: which resource it is about, the
 * state it reached, and how to weigh it. The body stays the readable account;
 * this is what lets a transcript pick an icon, and an agent filter, without
 * parsing that prose.
 */
export interface AgentMailPullRequest {
  url: string;
  number: number;
  /** Omitted when the host cannot read GitHub metadata. */
  title?: string;
}

/** The accounts an `account-switch` notice moved between, as the user knows them. */
export interface AgentMailAccountSwitch {
  /** The provider's display name, such as `Claude Code`. */
  provider: string;
  from: string;
  to: string;
}

export interface AgentMailNotice {
  /** PR identity independent of the workflow label or status subject. */
  pullRequest?: AgentMailPullRequest;
  /** Present on an `account-switch` notice. */
  accountSwitch?: AgentMailAccountSwitch;
  resource: {
    kind: AgentMailNoticeResource;
    id: string;
    environmentId?: string;
    tabId?: string;
    /**
     * The connected node the worker runs on, when it is not this machine. Absent
     * on notices written before it existed, so an id no local store knows is
     * "not reachable from here", never a local worker.
     */
    nodeId?: string;
    /** Human-facing name, such as the environment name. */
    label?: string;
  };
  /** Lower-case machine state: `completed`, `failed`, `waiting`, `ready`… */
  state: string;
  tone: AgentMailNoticeTone;
}

function boundedNoticeString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength ? trimmed : undefined;
}

/**
 * A notice with every field checked and bounded, or null.
 *
 * Carriers are read back out of provider transcripts, so the renderer treats
 * this like any other untrusted input; the store applies the same check before
 * persisting one.
 */
export function normalizeAgentMailNotice(value: unknown): AgentMailNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const resource = record.resource;
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) return null;
  const source = resource as Record<string, unknown>;
  const kind = AGENT_MAIL_NOTICE_RESOURCES.find((candidate) => candidate === source.kind);
  const tone = AGENT_MAIL_NOTICE_TONES.find((candidate) => candidate === record.tone);
  const id = boundedNoticeString(source.id, AGENT_MAIL_NOTICE_MAX_ID_LENGTH);
  if (
    !kind ||
    !tone ||
    !id ||
    typeof record.state !== "string" ||
    !AGENT_MAIL_NOTICE_STATE.test(record.state)
  ) {
    return null;
  }
  const environmentId = boundedNoticeString(source.environmentId, AGENT_MAIL_NOTICE_MAX_ID_LENGTH);
  const tabId = boundedNoticeString(source.tabId, AGENT_MAIL_NOTICE_MAX_ID_LENGTH);
  const nodeId = boundedNoticeString(source.nodeId, AGENT_MAIL_NOTICE_MAX_ID_LENGTH);
  const label = boundedNoticeString(source.label, AGENT_MAIL_NOTICE_MAX_LABEL_LENGTH);
  const pr = record.pullRequest as Partial<AgentMailPullRequest> | undefined;
  const prUrl = boundedNoticeString(pr?.url, 2048);
  const prTitle = boundedNoticeString(pr?.title, 240);
  const pullRequest =
    prUrl &&
    /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/.test(prUrl) &&
    Number.isSafeInteger(pr?.number) &&
    pr!.number! > 0 &&
    prUrl.endsWith(`/pull/${pr!.number}`)
      ? { url: prUrl, number: pr!.number!, ...(prTitle ? { title: prTitle } : {}) }
      : undefined;
  const switched = record.accountSwitch as Partial<AgentMailAccountSwitch> | undefined;
  const provider = boundedNoticeString(switched?.provider, AGENT_MAIL_NOTICE_MAX_LABEL_LENGTH);
  const from = boundedNoticeString(switched?.from, AGENT_MAIL_NOTICE_MAX_LABEL_LENGTH);
  const to = boundedNoticeString(switched?.to, AGENT_MAIL_NOTICE_MAX_LABEL_LENGTH);
  const accountSwitch = provider && from && to ? { provider, from, to } : undefined;
  return {
    ...(pullRequest ? { pullRequest } : {}),
    ...(accountSwitch ? { accountSwitch } : {}),
    resource: {
      kind,
      id,
      ...(environmentId ? { environmentId } : {}),
      ...(tabId ? { tabId } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(label ? { label } : {}),
    },
    state: record.state,
    tone,
  };
}

export interface MailboxDescriptor {
  mailboxId: string;
  incarnationId: string;
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  environmentStatus: string;
  tabId: string;
  tabType: string;
  title: string | null;
  /** Human-facing name shared with the tab strip and message carriers. */
  displayName: string;
  /** One-based environment-wide tab ordinal. */
  tabOrdinal: number;
  agent: AgentPlatform | null;
  kind: MailboxKind;
  presence: MailboxPresence;
  injectPolicy: "off" | "idle";
  /** Persisted override, retained so delivery can distinguish explicit off from inherited off. */
  injectOverride?: "inherit" | "off" | "idle";
  mutedInbound: boolean;
  mutedOutbound: boolean;
  unreadCount: number;
  userUnseenCount: number;
  agentUnackedCount: number;
  pendingInjectCount: number;
  failedInjectCount: number;
  capabilities: MailboxCapabilities;
  /** Set by caller-scoped directory tools; persisted descriptors leave it false. */
  self?: boolean;
  ownerKind?: "environment" | "coordinator";
  coordinatorId?: string;
  conversationId?: string;
  /** Runtime id of the open coordinator conversation that created this tab's environment. */
  coordinatorOrigin?: string;
  logicalSessionKey?: string;
  tombstonedAt?: string;
  /** Set for a build pipeline worker's mailbox. */
  pipelineWorker?: MailboxPipelineWorker;
}

export interface AgentMailMailboxSnapshot {
  descriptor: MailboxDescriptor;
  messages: AgentMailMessageSummary[];
  total: number;
  offset: number;
  limit: number;
  revision: number;
}

export interface AgentMailMailboxBatchSnapshot {
  revision: number;
  mailboxes: AgentMailMailboxSnapshot[];
}

export interface AgentMailInboxSnapshot extends AgentMailMailboxBatchSnapshot {
  directory: MailboxDescriptor[];
  summary: AgentMailSummarySnapshot;
}

export interface AgentMailSummaryEntry {
  mailboxId: string;
  projectId: string;
  environmentId: string;
  tabId: string;
  unreadCount: number;
  userUnseenCount: number;
  agentUnackedCount: number;
  pendingInjectCount: number;
  failedInjectCount: number;
  /** Messages that need the person (`agentMailNeedsAttention`); readers fall back to failures. */
  attentionCount?: number;
  revision: number;
}

export interface AgentMailIdentity {
  environmentId: string;
  tabId: string;
  title: string;
  resolved: "credential" | "unique" | "claimed";
}

export interface ResolveTabDisplayNameInput {
  tabType: string;
  tabOrdinal: number;
  agent?: AgentPlatform | null;
  workflowLabel?: string | null;
  customSessionName?: string | null;
  nativeSessionTitle?: string | null;
  displayTitle?: string | null;
}

/** Resolve the canonical name shown by the tab strip, mailbox directory and carrier. */
export function resolveTabDisplayName(input: ResolveTabDisplayNameInput): string {
  const ordinal = Math.max(1, Math.trunc(input.tabOrdinal) || 1);
  if (input.workflowLabel?.trim()) return `${input.workflowLabel.trim()} ${ordinal}`;
  const platform =
    input.agent === "claude"
      ? "Claude"
      : input.agent === "codex"
        ? "Codex"
        : input.agent === "opencode"
          ? "OpenCode"
          : input.agent === "cursor"
            ? "Cursor"
            : input.agent === "grok"
              ? "Grok"
              : input.agent === "pi"
                ? "Pi"
                : input.agent === "antigravity"
                  ? "Antigravity"
                  : input.tabType === "plain" || input.tabType === "root"
                    ? "Terminal"
                    : "Agent";
  const detail =
    input.customSessionName?.trim() ||
    input.nativeSessionTitle?.trim() ||
    input.displayTitle?.trim();
  return detail ? `${platform} ${ordinal} · ${detail}` : `${platform} ${ordinal}`;
}

export interface AgentMailSummarySnapshot {
  revision: number;
  mailboxes: AgentMailSummaryEntry[];
  /** Since when new mail is refused for lack of room; absent while mail works. */
  storeFullSince?: string;
}

export interface AgentMailSendInput {
  requestId: string;
  fromTabId?: string;
  toEnvironmentId: string;
  toTabId: string;
  subject?: string;
  body: string;
  replyToMessageId?: string;
  /** Already copied for the recipient; only a coordinator's send carries these. */
  attachments?: AgentMailAttachment[];
  /** See `AgentMailMessage.needsUser`; ignored where that field is not kept. */
  needsUser?: true;
}

export class AgentMailError extends Error {
  readonly name = "AgentMailError";

  constructor(
    readonly code: AgentMailRefusalCode,
    message: string,
    /** On `already-delivered`: the message the request left, which is no longer kept. */
    readonly messageId?: string,
  ) {
    super(message);
  }
}

const NO_ROOM_CODES: ReadonlySet<string> = new Set<AgentMailRefusalCode>([
  "store-full",
  "mailbox-backlog-full",
]);

/** Whether `code` says mail was refused only because the store or the mailbox is full. */
export function isNoRoomCode(code: string): boolean {
  return NO_ROOM_CODES.has(code);
}

/** A refusal that ends once there is room, so what was refused is still worth sending. */
export function refusedForRoom(error: unknown): error is AgentMailError {
  return error instanceof AgentMailError && isNoRoomCode(error.code);
}

const PERMANENT_REFUSAL_CODES: ReadonlySet<string> = new Set<AgentMailRefusalCode>([
  "recipient-not-found",
  "recipient-superseded",
  "sender-not-found",
  "message-not-found",
  "policy-denied",
  "capability-denied",
  "hop-limit",
  "idempotency-conflict",
]);

/**
 * A refusal no later attempt can change: the tab, thread or conversation it
 * needs is gone, or the recipient takes no such mail.
 */
export function refusedForGood(error: unknown): error is AgentMailError {
  return error instanceof AgentMailError && PERMANENT_REFUSAL_CODES.has(error.code);
}

/**
 * Whether a refusal says exactly this request was carried out long enough ago
 * that its message is no longer kept. Unlike {@link wasAlreadySent}, never true
 * for a request id reused with other content.
 */
export function wasAlreadyDelivered(error: unknown): error is AgentMailError {
  return error instanceof AgentMailError && error.code === "already-delivered";
}

/**
 * Whether a refusal says this request id was already carried out: under other
 * words, or long enough ago that its message is no longer kept. For a sender
 * whose request id names one event, either means that it was delivered.
 */
export function wasAlreadySent(error: unknown): boolean {
  return (
    error instanceof AgentMailError &&
    (error.code === "idempotency-conflict" || error.code === "already-delivered")
  );
}

export function agentMailboxId(environmentId: string, tabId: string): string {
  if (!environmentId || !tabId || environmentId.includes("\0") || tabId.includes("\0")) {
    throw new Error("Mailbox address fields must be non-empty and must not contain NUL");
  }
  return `${environmentId}\0${tabId}`;
}

export function splitAgentMailboxId(mailboxId: string): { environmentId: string; tabId: string } {
  const separator = mailboxId.indexOf("\0");
  if (separator <= 0 || separator === mailboxId.length - 1) {
    throw new Error("Invalid mailbox id");
  }
  return { environmentId: mailboxId.slice(0, separator), tabId: mailboxId.slice(separator + 1) };
}

/** The conversation participant for the person using Orkestrator. */
export const AGENT_MAIL_USER_PARTICIPANT = "user";
/** The conversation participant for every Control MCP operator client. */
export const AGENT_MAIL_EXTERNAL_PARTICIPANT = "external";

/**
 * One side of a conversation, as a stable key.
 *
 * An agent is its mailbox id, not its incarnation, so a conversation survives
 * the tab's session being replaced. The person, external clients and a
 * project's workflows have no mailbox and get fixed keys; none of them
 * contains the NUL a mailbox id does, so the two never collide.
 */
export function agentMailParticipantKey(actor: MailActor): string {
  switch (actor.kind) {
    case "tab":
    case "coordinator":
      return agentMailboxId(actor.environmentId, actor.tabId);
    case "user":
      return AGENT_MAIL_USER_PARTICIPANT;
    case "external":
      return AGENT_MAIL_EXTERNAL_PARTICIPANT;
    case "system":
      return `system:${actor.projectId}`;
    case "node":
      return nodeMailSenderKey(actor);
  }
}

/** An environment id short enough for a label, until the environment's name is known. */
export function shortAgentMailEnvironmentId(environmentId: string): string {
  return environmentId.length > 8 ? environmentId.slice(0, 8) : environmentId;
}

/** How mail names an agent tab: its environment first, then the tab. */
export interface AgentMailAddressLabel {
  environment: string;
  /**
   * Absent when the tab is not known yet, or is named for its environment so
   * the name is not said twice.
   */
  tab?: string;
}

/**
 * Name an agent tab by its environment as well as the tab, because tab names
 * like "Claude 2" repeat in every environment. An environment whose name is
 * not known yet reads as its short id, a tab without a name as its id.
 */
export function agentMailAddressLabel(address: {
  environmentId: string;
  environmentName?: string | null;
  tabId?: string;
  tabName?: string | null;
}): AgentMailAddressLabel {
  const environment =
    address.environmentName?.trim() || shortAgentMailEnvironmentId(address.environmentId);
  const tab = address.tabName?.trim() || address.tabId?.trim();
  return !tab || tab === environment ? { environment } : { environment, tab };
}

/** {@link agentMailAddressLabel} as one line: `fix-login-bug · Claude 2`. */
export function formatAgentMailAddressLabel(label: AgentMailAddressLabel): string {
  return label.tab ? `${label.environment} · ${label.tab}` : label.environment;
}

/** The same key for a pair whichever way round it is named. */
export function agentMailConversationKey(a: string, b: string): string {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

/** Whether a message its worker marked for the user still waits for them to look at it. */
export function agentMailWaitsOnUser(
  message: Pick<AgentMailMessage, "needsUser" | "userSeenAt" | "discardedAt">,
): boolean {
  return message.needsUser === true && !message.userSeenAt && !message.discardedAt;
}

/**
 * How the framing before another node's agent mail ends; the message itself
 * follows. Written by the command node (`describeLeafMail`).
 */
export function nodeMailReplyHint(nodeId: string): string {
  return `Reply with send_message and nodeId "${nodeId}".\n\n`;
}

/** What the sender wrote, without the framing its recipient agent reads first. */
export function agentMailOwnText(message: Pick<AgentMailMessage, "from" | "body">): string {
  if (message.from.kind !== "node") return message.body;
  const hint = nodeMailReplyHint(message.from.nodeId);
  const start = message.body.indexOf(hint);
  return start < 0 ? message.body : message.body.slice(start + hint.length);
}

/**
 * Whether a message needs the person rather than the agents: its delivery
 * failed, a wake budget is holding it, or it came from outside the project
 * and nobody has looked at it, or waits in an inbox with no agent to read it,
 * or its worker marked it for the user. Routine system notices waiting for an agent do not need attention.
 */
export function agentMailNeedsAttention(
  message: Pick<
    AgentMailMessage,
    | "placement"
    | "placementReason"
    | "trust"
    | "userSeenAt"
    | "ackedAt"
    | "discardedAt"
    | "from"
    | "needsUser"
  >,
  recipient?: Pick<MailboxCapabilities, "canPull">,
): boolean {
  if (message.discardedAt) return false;
  if (message.placement === "inject_failed" || isAgentMailBudgetHeld(message)) return true;
  if (agentMailWaitsOnUser(message)) return true;
  if (
    recipient &&
    message.from.kind !== "system" &&
    agentMailAwaitingAgent(message, recipient) &&
    !message.userSeenAt
  )
    return true;
  return (message.trust === "external" || message.trust === "cross-project") && !message.userSeenAt;
}

/**
 * Mail filed for a tab with no agent yet, such as a coordinator conversation
 * that has not started. Nothing can read it or be woken for it until an agent
 * is assigned, which is different from a terminal tab: that also cannot be
 * injected into, but its agent can pull.
 */
export function agentMailAwaitingAgent(
  message: Pick<AgentMailMessage, "placement" | "ackedAt" | "discardedAt">,
  recipient: Pick<MailboxCapabilities, "canPull">,
): boolean {
  return (
    !recipient.canPull && message.placement === "stored" && !message.ackedAt && !message.discardedAt
  );
}

/**
 * Why Deliver now cannot hand a stored message to its recipient's agent, or
 * null when the recipient's mailbox does not rule it out. The backend also
 * applies the reply-loop and hop limits, which a mailbox view does not carry.
 */
export function agentMailReleaseRefusal(
  message: Pick<AgentMailMessage, "trust">,
  recipient: { mutedInbound: boolean; canInject: boolean },
): string | null {
  if (message.trust === "external" || message.trust === "cross-project")
    return "Mail from another project or an unidentified sender is never delivered to an agent. Read or discard it in the inbox.";
  if (recipient.mutedInbound) return "Incoming mail is muted for this tab.";
  if (!recipient.canInject) return "This tab's agent can't receive messages.";
  return null;
}

export const AGENT_MAIL_DEFAULT_CONVERSATION_LIMIT = 50;
export const AGENT_MAIL_CONVERSATION_PREVIEW_LENGTH = 160;

export interface AgentMailParticipant {
  key: string;
  kind: "agent" | "coordinator" | "user" | "external" | "workflow";
  displayName: string;
  agent: AgentPlatform | null;
  /** Agent and coordinator mailboxes only. */
  environmentId?: string;
  tabId?: string;
  environmentName?: string;
  projectId?: string;
  /** The tab was closed or its environment removed; its history stays readable. */
  closed?: boolean;
  /** Whether the person can send this participant a message now. */
  canReceive: boolean;
}

export interface AgentMailConversationSummary {
  key: string;
  participants: [AgentMailParticipant, AgentMailParticipant];
  lastMessage: AgentMailMessageSummary;
  /** The start of the latest body, whitespace collapsed. */
  lastPreview: string;
  messageCount: number;
  attentionCount: number;
}

export interface AgentMailConversationList {
  revision: number;
  conversations: AgentMailConversationSummary[];
}

export interface AgentMailConversation {
  revision: number;
  key: string;
  participants: [AgentMailParticipant, AgentMailParticipant];
  /** The most recent `limit` messages between the pair, oldest first. */
  messages: AgentMailMessage[];
  /** Every retained message between the pair. */
  total: number;
}

/** The mail tools whose calls a transcript draws as messages rather than tool rows. */
export type AgentMailTranscriptTool =
  "send_message" | "reply_message" | "read_message" | "get_message";

const AGENT_MAIL_TRANSCRIPT_TOOLS: readonly AgentMailTranscriptTool[] = [
  "send_message",
  "reply_message",
  "read_message",
  "get_message",
];

/**
 * The Orkestrator mail tool a transcript tool call names, or null.
 *
 * Providers spell an MCP tool differently: Claude and Cursor
 * `mcp__orkestrator__send_message`, Grok `orkestrator__send_message`, OpenCode
 * `orkestrator_send_message`. Codex and Pi report the bare name (Codex titles
 * it `orkestrator:send_message`). A bare name could belong to any server, so it
 * counts only when the title does not name a different one; callers still
 * check the arguments have the shape Orkestrator's tool takes.
 */
export function agentMailTranscriptTool(
  toolName: string | undefined,
  toolTitle?: string,
): AgentMailTranscriptTool | null {
  const name = toolName?.trim();
  if (!name) return null;
  for (const tool of AGENT_MAIL_TRANSCRIPT_TOOLS) {
    if (name === tool) {
      const server = /^([\w-]+)\s*[:./]\s*[\w-]+$/.exec(toolTitle?.trim() ?? "")?.[1];
      return !server || server === ORKESTRATOR_MCP_SERVER_NAME ? tool : null;
    }
    const qualified: string[] = [
      `mcp__${ORKESTRATOR_MCP_SERVER_NAME}__${tool}`,
      ...["__", "_", ".", "/", ":"].map(
        (separator) => `${ORKESTRATOR_MCP_SERVER_NAME}${separator}${tool}`,
      ),
    ];
    if (qualified.includes(name)) return tool;
  }
  return null;
}

export function agentMailCapabilities(
  tabType: string,
  agent: AgentPlatform | null,
  locked = true,
): MailboxCapabilities {
  if (tabType === "agent-native") {
    if (!locked || !agent) return { canPull: false, canSend: false, canInject: false };
    if (
      agent === "claude" ||
      agent === "codex" ||
      agent === "opencode" ||
      agent === "pi" ||
      agent === "cursor" ||
      agent === "grok"
    ) {
      return { canPull: true, canSend: true, canInject: true };
    }
    // A carrier the recipient cannot acknowledge is not a usable delivery
    // channel: it can never become retention-eligible and eventually wedges
    // the mailbox backlog. Providers gain injection together with pull/ack.
    return { canPull: false, canSend: false, canInject: false };
  }
  if (tabType === "claude-tmux") return { canPull: true, canSend: true, canInject: true };
  // A build pipeline worker: the pipeline delivers its mail between turns and
  // steers it into a running turn, and its turn credential carries its own
  // mailbox identity.
  if (tabType === "pipeline-worker") {
    return agent
      ? { canPull: true, canSend: true, canInject: true }
      : { canPull: false, canSend: false, canInject: false };
  }
  if (["claude", "codex", "opencode"].includes(tabType)) {
    return { canPull: true, canSend: true, canInject: false };
  }
  if (["cursor", "grok", "pi"].includes(tabType)) {
    return { canPull: false, canSend: false, canInject: false };
  }
  return { canPull: false, canSend: false, canInject: false };
}

/**
 * Whether a call on an environment-wide Orkestrator connection may act as
 * this mailbox. Every native agent tab except OpenCode's is handed its own
 * tab-scoped connection, so a call on the shared one naming such a tab comes
 * from some other session (another tab's agent, a reviewer, a subork) and
 * must not read or send as it. OpenCode's connection is the shared one, and
 * terminal agents use whatever the environment exports.
 */
export function sharedConnectionMayActAs(tabType: string, agent: AgentPlatform | null): boolean {
  return tabType !== "agent-native" || agent === "opencode";
}

/** Compile-time/runtime guard: every provider has an intentional native entry. */
export const NATIVE_AGENT_MAIL_CAPABILITIES: Readonly<Record<AgentPlatform, MailboxCapabilities>> =
  Object.freeze(
    Object.fromEntries(
      AGENT_PLATFORMS.map((agent) => [agent, agentMailCapabilities("agent-native", agent)]),
    ) as Record<AgentPlatform, MailboxCapabilities>,
  );

/** Told to a recipient when a coordinator's turn was not started by the user. */
export const COORDINATOR_MAIL_ORIGIN_NOTE =
  "This request arose from agent mail the coordinator received, not from your user's instruction.";

const PEER_MAIL_CARRIER_OPEN = '<orkestrator-peer-message version="1">';
const PEER_MAIL_CARRIER_CLOSE = "</orkestrator-peer-message>";
const PEER_MAIL_PAYLOAD_OPEN = "<orkestrator-peer-payload-json>";
const PEER_MAIL_PAYLOAD_CLOSE = "</orkestrator-peer-payload-json>";

/** A carrier's open tag at any version; only {@link PEER_MAIL_CARRIER_OPEN} is parsed. */
const PEER_MAIL_ANY_CARRIER_OPEN = /<orkestrator-peer-message(?:\s[^>]*)?>/y;

/**
 * How `renderAgentMailCarrier` starts every carrier: the open tag, the payload
 * frame straight after it, then a JSON object or at least a closed frame.
 * Someone typing the tag's name, even as the first thing in a message, does not
 * write that. Any version counts, so a newer envelope is not taken for a person's words.
 */
const PEER_MAIL_ENVELOPE_START =
  /^\s*<orkestrator-peer-message(?:\s[^>]*)?>\s*<orkestrator-peer-payload-json>\s*(?:\{|$|[^]*?<\/orkestrator-peer-payload-json>)/;

/**
 * Whether a provider row looks like injected mail. `requirePayloadFrame` keeps
 * title and voice lookalikes as user text; the default preserves unreadable
 * renderer tiles for legacy malformed carriers with only the outer frame.
 */
export function isPeerMailCarrierContent(
  content: string,
  options: { requirePayloadFrame?: boolean } = {},
): boolean {
  return (
    PEER_MAIL_ENVELOPE_START.test(content) ||
    (!options.requirePayloadFrame &&
      /^\s*<orkestrator-peer-message(?:\s[^>]*)?>[^]*<\/orkestrator-peer-message>/.test(content))
  );
}

/** What a carrier's JSON payload says about its message, every field checked. */
export type AgentMailCarrierMail = Pick<
  AgentMailMessage,
  "id" | "from" | "trust" | "subject" | "body" | "notice" | "attachments"
> & { to?: { environmentId: string; tabId: string } };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** One carrier's JSON payload, validated, or null when it is not a carrier a reader can trust. */
function agentMailFromCarrierPayload(payload: unknown): AgentMailCarrierMail | null {
  if (!isPlainRecord(payload)) return null;
  const value = payload;
  if (
    typeof value.messageId !== "string" ||
    typeof value.body !== "string" ||
    typeof value.trust !== "string" ||
    !AGENT_MAIL_TRUST_CLASSES.includes(value.trust as AgentMailTrust) ||
    !isPlainRecord(value.from)
  ) {
    return null;
  }
  if (value.to !== undefined) {
    if (!isPlainRecord(value.to)) return null;
    if (typeof value.to.environmentId !== "string" || typeof value.to.tabId !== "string") {
      return null;
    }
  }
  // Carriers written before 2026-11-16 spelled a self-reminder `workflow` with
  // `selfReminder: true`, and provider transcripts keep them; read those back
  // as what they were. Nothing writes that spelling any more.
  const from =
    value.from.kind === "system" && value.from.selfReminder === true
      ? { ...value.from, source: "self-reminder" }
      : value.from;
  // Carrier metadata comes from transcript JSON, not a typed MailActor.
  // Nullable names are valid, but other types cannot reach the label formatter.
  if (
    (from.title != null && typeof from.title !== "string") ||
    (from.environmentName != null && typeof from.environmentName !== "string")
  ) {
    return null;
  }
  if (
    from.kind !== "user" &&
    from.kind !== "external" &&
    from.kind !== "tab" &&
    from.kind !== "coordinator" &&
    from.kind !== "system" &&
    from.kind !== "node"
  )
    return null;
  if (
    from.kind === "node" &&
    (typeof from.nodeId !== "string" ||
      typeof from.nodeName !== "string" ||
      (from.role !== "coordinator" && from.role !== "agent") ||
      typeof from.projectId !== "string" ||
      typeof from.environmentId !== "string" ||
      typeof from.tabId !== "string")
  )
    return null;
  if (
    (from.kind === "tab" || from.kind === "coordinator") &&
    (typeof from.projectId !== "string" ||
      typeof from.environmentId !== "string" ||
      typeof from.tabId !== "string" ||
      typeof from.incarnationId !== "string")
  ) {
    return null;
  }
  if (
    from.kind === "coordinator" &&
    (typeof from.coordinatorId !== "string" || typeof from.conversationId !== "string")
  )
    return null;
  if (
    from.kind === "system" &&
    (typeof from.projectId !== "string" ||
      !AGENT_MAIL_SYSTEM_SOURCES.has(from.source) ||
      typeof from.resourceId !== "string")
  )
    return null;
  const notice = from.kind === "system" ? normalizeAgentMailNotice(value.notice) : null;
  const attachments = normalizeAgentMailAttachments(value.attachments);
  const to = isPlainRecord(value.to)
    ? { environmentId: value.to.environmentId as string, tabId: value.to.tabId as string }
    : undefined;
  return {
    id: value.messageId,
    ...(to ? { to } : {}),
    from: from as MailActor,
    trust: value.trust as AgentMailTrust,
    ...(typeof value.subject === "string" ? { subject: value.subject } : {}),
    ...(notice ? { notice } : {}),
    ...(attachments.length ? { attachments } : {}),
    body: value.body,
  };
}

/** Find transport delimiters outside JSON strings, including escaped quotes. */
function peerMailDelimiter(content: string, delimiter: string, start: number): number {
  let quoted = false;
  let escaped = false;
  for (let index = start; index < content.length; index += 1) {
    const character = content[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (content.startsWith(delimiter, index)) return index;
    else if (character === '"') quoted = true;
  }
  return -1;
}

/** Where a carrier's payload JSON starts, or -1 when this is not a carrier that can be parsed. */
function carrierPayloadStart(carrier: string): number {
  if (!carrier.startsWith(PEER_MAIL_CARRIER_OPEN)) return -1;
  const open = carrier.indexOf(PEER_MAIL_PAYLOAD_OPEN);
  return open < 0 ? -1 : open + PEER_MAIL_PAYLOAD_OPEN.length;
}

function parseCarrierPayload(json: string): AgentMailCarrierMail | null {
  try {
    return agentMailFromCarrierPayload(JSON.parse(json));
  } catch {
    return null;
  }
}

/** One carrier's slice, read, or null when it cannot be. */
function agentMailFromCarrier(carrier: string): AgentMailCarrierMail | null {
  const start = carrierPayloadStart(carrier);
  if (start < 0) return null;
  const end = peerMailDelimiter(carrier, PEER_MAIL_PAYLOAD_CLOSE, start);
  return end < 0 ? null : parseCarrierPayload(carrier.slice(start, end));
}

/**
 * Read a provider row as carriers back to back, one entry per carrier (null for
 * one that cannot be read, including one cut off before its close tag), and
 * whatever text follows the last of them.
 */
export function readAgentMailCarriers(row: string): {
  entries: Array<AgentMailCarrierMail | null>;
  rest: string;
} {
  const content = row.trim();
  const entries: Array<AgentMailCarrierMail | null> = [];
  let cursor = 0;
  while (cursor < content.length) {
    PEER_MAIL_ANY_CARRIER_OPEN.lastIndex = cursor;
    if (!PEER_MAIL_ANY_CARRIER_OPEN.test(content)) return { entries, rest: content.slice(cursor) };
    // Stored input can be noncanonical: literal tags inside JSON are body text.
    const carrierEnd = peerMailDelimiter(
      content,
      PEER_MAIL_CARRIER_CLOSE,
      PEER_MAIL_ANY_CARRIER_OPEN.lastIndex,
    );
    if (carrierEnd < 0) {
      entries.push(null);
      break;
    }
    entries.push(agentMailFromCarrier(content.slice(cursor, carrierEnd)));
    cursor = carrierEnd + PEER_MAIL_CARRIER_CLOSE.length;
    while (/\s/.test(content.charAt(cursor))) cursor += 1;
  }
  return { entries, rest: "" };
}

export function normalizeAgentMessagingSettings(
  value: unknown,
  fallback: AgentMessagingSettings = { ...DEFAULT_AGENT_MESSAGING_SETTINGS },
): AgentMessagingSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...fallback };
  const record = value as Record<string, unknown>;
  const retentionDays = Number(record.retentionDays);
  const autonomousWakeBudget = Number(record.autonomousWakeBudget);
  const hourlyWakeLimit = Number(record.hourlyWakeLimit);
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : fallback.enabled,
    allowCrossProject:
      typeof record.allowCrossProject === "boolean"
        ? record.allowCrossProject
        : fallback.allowCrossProject,
    defaultInjectPolicy:
      record.defaultInjectPolicy === "idle" || record.defaultInjectPolicy === "off"
        ? record.defaultInjectPolicy
        : fallback.defaultInjectPolicy,
    wakePeers: typeof record.wakePeers === "boolean" ? record.wakePeers : fallback.wakePeers,
    autonomousWakeBudget:
      Number.isInteger(autonomousWakeBudget) &&
      autonomousWakeBudget >= 1 &&
      autonomousWakeBudget <= AGENT_MAIL_MAX_AUTONOMOUS_WAKE_BUDGET
        ? autonomousWakeBudget
        : fallback.autonomousWakeBudget,
    hourlyWakeLimit:
      Number.isInteger(hourlyWakeLimit) &&
      hourlyWakeLimit >= 1 &&
      hourlyWakeLimit <= AGENT_MAIL_MAX_HOURLY_WAKE_LIMIT
        ? hourlyWakeLimit
        : fallback.hourlyWakeLimit,
    coordinatorStatusWakes:
      COORDINATOR_STATUS_WAKE_MODES.find((mode) => mode === record.coordinatorStatusWakes) ??
      fallback.coordinatorStatusWakes ??
      DEFAULT_AGENT_MESSAGING_SETTINGS.coordinatorStatusWakes,
    retentionDays:
      Number.isInteger(retentionDays) && retentionDays >= 1 && retentionDays <= 365
        ? retentionDays
        : fallback.retentionDays,
    paused: typeof record.paused === "boolean" ? record.paused : fallback.paused,
  };
}

/** Prefix of the schema instruction appended by structured-prompt bridge transports. */
export const STRUCTURED_PROMPT_SUFFIX_PREFIX = "End your turn with exactly one JSON value";
