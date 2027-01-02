import type { EnvironmentDeletionPreview } from "@orkestrator/protocol/coordinator";
import type { DeletionWait } from "@orkestrator/protocol/environment-deletion-follow";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { nodeActionRequestsChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import type { BackendEmit } from "../backend-emit.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseAgentsMdChanges,
  type AgentsMdChange,
} from "@orkestrator/protocol/agents-md-orkestrator";
import type { AgentInteractionQuestionAnswer } from "@orkestrator/protocol/agent-interactions";
import {
  parseWorkerQuestionAnswers,
  type WorkerQuestionRelay,
} from "@orkestrator/protocol/worker-question-relay";
import type { MachineRestarts } from "./machine-restarts.js";
import type { ProjectHomeMessage } from "@orkestrator/protocol/project-home-message";

/**
 * Actions a coordinator may only *request*; the user approves or rejects
 * each one in the portal, and only an approval executes it.
 *
 * - `delete-environment`, `delete-environments`: a coordinator never deletes on its own initiative.
 *   The user may ask for a deletion in the coordinator chat; the request
 *   names every machine and environment for one explicit confirmation.
 * - `create-project`: a copy of the coordinator's project on another node
 *   (clone plus the files the user picks), at a location the user approves.
 * - `update-project-files`: push the command node's `.env` and selected
 *   files (or keys) to nodes.
 * - `reveal-env-value`: show one `.env` value in plain text.
 * - `apply-root-changes`: apply a patch of the project checkout's
 *   uncommitted changes to one worker, on this node or (with the target's
 *   `nodeProjectId`) on a connected node, which receives a patch built here
 *   after the approval. The coordinator names the worker and may suggest
 *   files; the user picks the files.
 * - `update-agents-md`: open a pull request changing only the
 *   `## Orkestrator` section of the project's root AGENTS.md, on the node
 *   that owns the project copy, and merge it when the approval covers that.
 *   The user may edit the entries while approving.
 * - `switch-agent-account`: make another Claude or Codex login the active
 *   account on one machine, through the same `set_active_agent_account` the
 *   Settings switch uses. It changes which subscription pays for every new
 *   turn there, so it needs the user unless a self-timer carries their
 *   permission or the user turned on the standing permission in Settings
 *   (see `control-mcp/account-tools.ts`). A switch under either permission is
 *   recorded here as a request that ran without a decision (`authorizedBy`
 *   `"standing-grant"` or `"self-timer"`, `runUnattended`), so the user can
 *   see it afterwards; the hourly limit counts only the standing permission's.
 * - `answer-worker-question`: answer a question a worker on one node is
 *   waiting on, with the answer the coordinator proposed or the user's edit
 *   of it, through the same `resolve_native_agent_interaction` the worker's
 *   tab uses. A question no longer pending settles `stale` and nothing is
 *   sent. Approvals and permissions are never relayed.
 * - `message-project-home`: send a main coordinator's message to the
 *   project home, the user's own checkout, when the coordinator has sent it
 *   nothing in the last three hours. The coordinator's reason is the
 *   request's `reason`; declining sends nothing.
 * - `restart-machines`: restart Orkestrator on one or more machines
 *   (`machine-restarts.ts`). Only one that interrupts running work waits for
 *   the user; any other is recorded already approved (`startApproved`),
 *   because their own message asked for it, and waits for idle instead.
 *
 * Requests hold names, identifiers and status flags, never file contents or values;
 * the exceptions are an AGENTS.md proposal's entries, which are the
 * coordinator's own bounded words the user reviews, and a worker question
 * relay's bounded copy of the question and proposed answer, and a held
 * project-home message, which is the coordinator's own bounded text.
 * The outcome is mailed back to the requesting coordinator conversation.
 *
 * An approved `update-agents-md` request keeps the user's final entries and
 * the pull request it opened, and one a backend restart interrupted, or whose
 * merge still waits, is run again (`resumeInterrupted`); its executor is
 * idempotent per request. So is a `restart-machines` request, which may
 * restart this very backend, and whose outcome is saved and then mailed like
 * a deletion's. An approved deletion a restart interrupted is never sent again: its executor
 * only asks what became of the writes that were in flight, and `load` settles
 * one that had none from the saved progress. Either way the outcome is saved
 * and then mailed once: the record says that its mail is owed
 * (`mailPendingSince`) until the mailbox has it.
 */

export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";
export const NODE_ACTION_REQUEST_TTL_MS = 24 * 60 * 60_000;
/** `code` of an approved AGENTS.md merge that ended while its pull request may still merge. */
export const AGENTS_MD_NOT_MERGED = "pr-not-merged";
const MAX_REQUESTS = 200;
const MAX_PROTECTED_REQUESTS = 2_000;
const SWITCH_WINDOW_MS = 60 * 60_000;
/** How long a mail that is owed is tried again, such as to a mailbox that is gone. */
const MAIL_RETRY_MS = 24 * 60 * 60_000;

/** How long an approval's caller that can follow the request waits for a deletion itself. */
export const DELETION_DETACH_MS = 5_000;

const log = createLogger("nodes");

export type NodeActionKind =
  | "delete-environment"
  | "delete-environments"
  | "create-project"
  | "update-project-files"
  | "reveal-env-value"
  | "apply-root-changes"
  | "update-agents-md"
  | "switch-agent-account"
  | "answer-worker-question"
  | "message-project-home"
  | "restart-machines";

/** Kinds whose approved, unfinished runs are resumed after a restart. */
const RESUMABLE_KINDS: ReadonlySet<NodeActionKind> = new Set([
  "update-agents-md",
  "restart-machines",
]);

export interface NodeActionTarget {
  nodeId: string;
  nodeName: string;
  environmentId?: string;
  environmentName?: string;
  deletion?: EnvironmentDeletionPreview;
  projectId?: string;
  /**
   * `apply-root-changes` on another node: that node's copy of `projectId`,
   * which owns the worker. `projectId` stays this node's project, whose
   * checkout the patch is built from.
   */
  nodeProjectId?: string;
  projectName?: string;
  /** Absolute location on the node, for a new project. */
  location?: string;
  gitRemote?: string;
  files?: string[];
  keys?: string[];
  /** `switch-agent-account`: the provider and the account to make active. */
  platform?: string;
  accountId?: string;
  accountLabel?: string;
  /** `switch-agent-account`: the account active when it was asked for. */
  previousAccountId?: string;
  previousAccountLabel?: string;
}

export type NodeActionAuthorization = "standing-grant" | "self-timer";

export type NodeActionState =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "executed"
  | "failed"
  | "outcome-unknown"
  /** Approved, but what it acts on had already gone; nothing was done. */
  | "stale";

export interface NodeActionRequest {
  requestId: string;
  kind: NodeActionKind;
  targets: NodeActionTarget[];
  /** The coordinator conversation that asked, and why (its own words, bounded). */
  requestedBy: { coordinatorEnvironmentId: string; coordinatorTabId: string; projectId: string };
  reason?: string;
  /** `update-agents-md`: the coordinator's proposal. */
  agentsMd?: { changes: AgentsMdChange[] };
  /** `answer-worker-question`: the question as proposed and the coordinator's answer. */
  workerQuestion?: WorkerQuestionRelay;
  /** `message-project-home`: the message held for the user's approval. */
  projectHomeMessage?: ProjectHomeMessage;
  /** `restart-machines`: each target's progress, and whether running work is interrupted. */
  machineRestarts?: MachineRestarts;
  /**
   * Ran without a decision because the user granted it in advance: in
   * Settings (`standing-grant`), or in their own turn on the self-timer that
   * woke the coordinator (`self-timer`). Such a record is created already
   * approved and is never pending.
   */
  authorizedBy?: NodeActionAuthorization;
  /** `self-timer`: the timer and the user's words its permission carries. */
  selfTimer?: { scheduleId: string; userInstruction: string; grantedAt: string };
  /** The requesting coordinator's display name, for records the user reads later. */
  coordinatorName?: string;
  /** Why the user is asked although a standing permission exists (its limit). */
  askedBecause?: string;
  createdAt: string;
  expiresAt: string;
  state: NodeActionState;
  resolvedAt?: string;
  /** The user's choices, kept for kinds that resume after a restart. */
  approval?: NodeActionApproval;
  /** `update-agents-md`: the pull request whose merge the user approved. */
  pullRequest?: ApprovedPullRequest;
  result?: { code: string; message: string; url?: string; deletions?: DeletionResult[] };
  /** It has ended (`owesMail`), and the requester does not have its mail yet: since when. */
  mailPendingSince?: string;
  /**
   * Listed pending requests only, never stored: why this node cannot carry
   * out an approval now (it cannot reach a target). The user can still
   * reject; an approval is refused and the request stays pending.
   */
  approvalUnavailable?: string;
}

/**
 * The user's final choices for an approval, where the request kind lets the
 * user adjust it while approving (a project copy's location and files).
 */
export interface NodeActionApproval {
  location?: string;
  paths?: string[];
  rememberFiles?: boolean;
  /** `update-agents-md`: the entries as the user edited them. */
  changes?: AgentsMdChange[];
  /**
   * `update-agents-md`: the user also approved merging the pull request. Absent
   * from an older client or an older approval, which opens it only.
   */
  merge?: boolean;
  /** `answer-worker-question`: the answer as the user settled it. */
  answers?: AgentInteractionQuestionAnswer[];
}

/** What the steps after the opening need, kept across a restart. */
export interface ApprovedPullRequest {
  url: string;
  /** The approved commit; no other one merges. */
  headSha?: string;
  /** The branch the user approved the merge into. */
  baseBranch?: string;
  openedAt: string;
  /** Since when GitHub or the project copy has not answered, without a break. */
  unansweredSince?: string;
}

/** What the user approved for a proposal's pull request, and which commit it covers. */
export type ApprovedAgentsMdPullRequest =
  { covers: "opening" } | { covers: "merging"; headSha?: string; baseBranch?: string };

export interface DeletionResult {
  nodeId: string;
  environmentId: string;
  /** `not-attempted`: a restart stopped the batch before this target's write. */
  status: "deleted" | "failed" | "outcome-unknown" | "not-attempted";
  reason?: string;
  /**
   * While the request is still `approved`: the write was sent and its end is
   * awaited. Beside `outcome-unknown`, which is what an older version that
   * reads the record, or is started on it, has to take it for.
   */
  waiting?: DeletionWait;
  /**
   * With `waiting`: the failed deletion it carried before (`failedDeletionMark`).
   * Null when it carried none, absent when that could not be read.
   */
  earlier?: string | null;
  /** With `waiting`: when asking ends (epoch ms), also after a restart. */
  followUntil?: number;
  /** With `outcome-unknown`: asking has ended, so a restart does not ask again. */
  ended?: true;
}

/**
 * A write whose end is still awaited. An older version saved neither `waiting`
 * nor `ended`, so its unknown rows count as well.
 */
export function isDeletionInFlight(row: DeletionResult): boolean {
  return row.status === "outcome-unknown" && !row.ended;
}

/** Whether a request removes environments; both kinds wait for the user. */
export function isDeletionKind(kind: NodeActionKind): boolean {
  return kind === "delete-environment" || kind === "delete-environments";
}

/** Whether its end is saved together with the mail it owes, which is then tried until it arrives. */
function owesMail(kind: NodeActionKind): boolean {
  // A restart may end the very process that would send it.
  return isDeletionKind(kind) || kind === "restart-machines";
}

/** The parts of a batch the coordinator chose. Names and warnings are the owner's. */
function batchIdentity(input: {
  kind: NodeActionKind;
  targets: NodeActionTarget[];
  requestedBy: NodeActionRequest["requestedBy"];
  reason?: string;
}): string {
  return JSON.stringify([
    input.kind,
    input.targets.map((target) => [target.nodeId, target.environmentId]),
    [
      input.requestedBy.coordinatorEnvironmentId,
      input.requestedBy.coordinatorTabId,
      input.requestedBy.projectId,
    ],
    input.reason ? input.reason.slice(0, 500) : undefined,
  ]);
}

export interface NodeActionExecutorHooks {
  /** Persist a batch's per-target progress before and after each write. */
  progress(deletions: DeletionResult[]): Promise<void>;
  /** Persist the pull request a later step or a restart continues from. */
  pullRequest(pullRequest: ApprovedPullRequest): Promise<void>;
  /** An earlier run may have written already: a deletion must only ask, never send. */
  interrupted: boolean;
  /** Persist how far each machine's restart is. */
  machineRestarts(restarts: MachineRestarts): Promise<void>;
}

export interface NodeActionExecutorOutcome {
  code: string;
  message: string;
  url?: string;
  outcomeUnknown?: boolean;
  deletions?: DeletionResult[];
  /** What the request acts on had already gone; nothing was done. */
  stale?: boolean;
  /** It finished without doing all it was asked to. */
  failed?: boolean;
  /** Not finished: it stays approved and runs again after this long. */
  retryAfterMs?: number;
  /** The backend is stopping: it stays approved as last saved, and the next start goes on. */
  stopped?: boolean;
}

export type NodeActionExecutor = (
  request: NodeActionRequest,
  approval: NodeActionApproval,
  hooks: NodeActionExecutorHooks,
) => Promise<NodeActionExecutorOutcome>;

/** Bounded, validated approval choices; unknown fields are dropped. */
export function parseNodeActionApproval(value: unknown): NodeActionApproval {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Expected approval.");
  const raw = value as Record<string, unknown>;
  const approval: NodeActionApproval = {};
  if (raw.location !== undefined) {
    if (typeof raw.location !== "string" || raw.location.length > 1024) {
      throw new Error("Expected an absolute location.");
    }
    approval.location = raw.location.trim();
  }
  if (raw.paths !== undefined) {
    if (
      !Array.isArray(raw.paths) ||
      raw.paths.length > 2_000 ||
      !raw.paths.every((entry) => typeof entry === "string" && entry.length <= 1024)
    ) {
      throw new Error("Expected paths.");
    }
    approval.paths = raw.paths as string[];
  }
  if (raw.rememberFiles !== undefined) approval.rememberFiles = raw.rememberFiles === true;
  if (raw.changes !== undefined) approval.changes = parseAgentsMdChanges(raw.changes);
  if (raw.merge !== undefined) approval.merge = raw.merge === true;
  if (raw.answers !== undefined) approval.answers = parseWorkerQuestionAnswers(raw.answers);
  return approval;
}

export class NodeActionRequests {
  private requests: NodeActionRequest[] = [];
  private loadPromise: Promise<void> | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  /** Requests whose executor is running in this process. */
  private readonly running = new Set<string>();
  /** Pending requests whose decision is being saved; it counts once it is. */
  private readonly deciding = new Set<string>();
  /** When an approved request that waits runs again. A restart asks at once. */
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly options: {
      load(): Promise<unknown>;
      save(requests: NodeActionRequest[]): Promise<void>;
      emit: BackendEmit;
      executors: Partial<Record<NodeActionKind, NodeActionExecutor>>;
      /** Tell the requesting conversation what happened. */
      notify?(request: NodeActionRequest): Promise<void>;
      /**
       * Why this node cannot execute the request now, or null. Checked
       * before an approval consumes the pending state, and shown in the list.
       */
      unavailable?(request: NodeActionRequest): Promise<string | null>;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.load();
    return this.loadPromise;
  }

  /**
   * The newest {@link MAX_REQUESTS}, and beside them what later work still
   * needs, each with its own bound: approvals that go on by themselves, and
   * proposals whose approved merge a coordinator may still finish.
   */
  private retain(requests: NodeActionRequest[]): NodeActionRequest[] {
    const cutoff = this.now() - SWITCH_WINDOW_MS;
    const resumable = requests.filter((request) => RESUMABLE_KINDS.has(request.kind));
    const needed = new Set([
      ...resumable.filter((request) => request.state === "approved").slice(-MAX_PROTECTED_REQUESTS),
      ...resumable
        .filter((request) => request.result?.code === AGENTS_MD_NOT_MERGED)
        .slice(-MAX_REQUESTS),
      // Its end is still to be reported, however many requests follow it.
      ...requests
        .filter((request) => request.state === "approved" && isDeletionKind(request.kind))
        .slice(-MAX_PROTECTED_REQUESTS),
      ...requests.filter((request) => request.mailPendingSince).slice(-MAX_REQUESTS),
      ...requests.filter((request) => this.deciding.has(request.requestId)),
    ]);
    const protectedRecord = (request: NodeActionRequest) =>
      needed.has(request) ||
      (request.authorizedBy === "standing-grant" &&
        (request.state === "approved" || Date.parse(request.createdAt) > cutoff));
    const ordinary = new Set(
      requests.filter((request) => !protectedRecord(request)).slice(-MAX_REQUESTS),
    );
    return requests.filter((request) => protectedRecord(request) || ordinary.has(request));
  }

  private async load(): Promise<void> {
    const raw = await this.options.load();
    if (Array.isArray(raw)) {
      this.requests = this.retain(
        raw.filter(
          (entry): entry is NodeActionRequest =>
            !!entry &&
            typeof entry === "object" &&
            typeof (entry as NodeActionRequest).requestId === "string" &&
            Array.isArray((entry as NodeActionRequest).targets),
        ),
      );
    }
    let interrupted = false;
    const settled: NodeActionRequest[] = [];
    for (const request of this.requests) {
      if (!request.authorizedBy && request.state === "approved" && isDeletionKind(request.kind)) {
        // A write was in flight: `resumeInterrupted` asks what became of it.
        if (hasDeletionInFlight(request)) continue;
        // None was: report what is known, and never send the rest.
        settleInterruptedDeletion(request);
        this.oweMail(request);
        settled.push(request);
        interrupted = true;
      } else if (request.authorizedBy && request.state === "approved") {
        request.state = "outcome-unknown";
        request.result = {
          code: "interrupted",
          message:
            "The backend restarted before the switch outcome was saved. Check the active account before retrying.",
        };
        interrupted = true;
      }
    }
    if (interrupted) await this.persist();
    for (const request of settled) await this.mailEnd(request);
  }

  /**
   * Save every record, one save at a time. The copy is made when the save
   * starts, so it holds all changes until then. A `decision` is part of its
   * own save, and of the records only once that has succeeded: until then
   * nobody reads, resumes or saves it.
   */
  private async persist(decision?: {
    request: NodeActionRequest;
    changes: Partial<NodeActionRequest>;
  }): Promise<void> {
    const save = this.saveQueue
      .catch(() => undefined)
      .then(async () => {
        await this.options.save(
          structuredClone(
            decision
              ? this.requests.map((entry) =>
                  entry === decision.request ? { ...entry, ...decision.changes } : entry,
                )
              : this.requests,
          ),
        );
        if (decision) Object.assign(decision.request, decision.changes);
      });
    this.saveQueue = save;
    await save;
    this.options.emit(nodeActionRequestsChangedEvent, {
      pending: this.requests.filter((request) => request.state === "pending").length,
    });
  }

  /** Save the user's decision on a pending request. When that fails, it stays pending. */
  private async decide(
    request: NodeActionRequest,
    changes: Partial<NodeActionRequest>,
  ): Promise<void> {
    this.deciding.add(request.requestId);
    try {
      await this.persist({
        request,
        changes: { ...changes, resolvedAt: new Date(this.now()).toISOString() },
      });
    } finally {
      this.deciding.delete(request.requestId);
    }
  }

  private assertUndecided(request: NodeActionRequest): void {
    if (request.state !== "pending") throw new Error(`That request is already ${request.state}.`);
    if (this.deciding.has(request.requestId))
      throw new Error("That request is already being decided.");
  }

  async create(input: {
    requestId?: string;
    kind: NodeActionKind;
    targets: NodeActionTarget[];
    requestedBy: NodeActionRequest["requestedBy"];
    reason?: string;
    agentsMd?: NodeActionRequest["agentsMd"];
    workerQuestion?: NodeActionRequest["workerQuestion"];
    projectHomeMessage?: NodeActionRequest["projectHomeMessage"];
    machineRestarts?: NodeActionRequest["machineRestarts"];
    askedBecause?: string;
  }): Promise<NodeActionRequest> {
    if (input.requestId !== undefined && (!input.requestId.trim() || input.requestId.length > 256))
      throw new Error("Expected a requestId of 1-256 characters");
    await this.ensureLoaded();
    if (input.targets.length === 0) throw new Error("A request needs at least one target.");
    if (input.targets.length > 64) throw new Error("A request can name at most 64 targets.");
    const replay = this.findDeletionBatch(input);
    if (replay) return replay;
    if (input.requestId) {
      const existing = this.requests.find((request) => request.requestId === input.requestId);
      if (existing) {
        if (
          existing.kind !== input.kind ||
          JSON.stringify(existing.targets) !== JSON.stringify(input.targets) ||
          JSON.stringify(existing.requestedBy) !== JSON.stringify(input.requestedBy) ||
          existing.reason !== (input.reason ? input.reason.slice(0, 500) : undefined) ||
          JSON.stringify(existing.agentsMd) !== JSON.stringify(input.agentsMd) ||
          JSON.stringify(existing.workerQuestion) !== JSON.stringify(input.workerQuestion) ||
          JSON.stringify(existing.projectHomeMessage) !== JSON.stringify(input.projectHomeMessage)
        )
          throw new Error("Request ID was reused with a different payload");
        await this.persist();
        return structuredClone(existing);
      }
    }
    this.expire();
    const now = this.now();
    const request: NodeActionRequest = {
      requestId: input.requestId ?? randomUUID(),
      kind: input.kind,
      targets: input.targets.map((target) => ({ ...target })),
      requestedBy: { ...input.requestedBy },
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
      ...(input.agentsMd ? { agentsMd: structuredClone(input.agentsMd) } : {}),
      ...(input.workerQuestion ? { workerQuestion: structuredClone(input.workerQuestion) } : {}),
      ...(input.projectHomeMessage
        ? { projectHomeMessage: structuredClone(input.projectHomeMessage) }
        : {}),
      ...(input.machineRestarts ? { machineRestarts: structuredClone(input.machineRestarts) } : {}),
      ...(input.askedBecause ? { askedBecause: input.askedBecause.slice(0, 500) } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + NODE_ACTION_REQUEST_TTL_MS).toISOString(),
      state: "pending",
    };
    this.requests = this.retain([...this.requests, request]);
    await this.persist();
    return request;
  }

  /**
   * Record a restart the user's own message asked for, already approved, and
   * begin it. Only for one that interrupts nothing: it waits for idle. The
   * outcome is mailed, as after an approval. A `requestId` already used
   * returns that request as it is.
   */
  async startApproved(input: {
    requestId: string;
    targets: NodeActionTarget[];
    requestedBy: NodeActionRequest["requestedBy"];
    machineRestarts: MachineRestarts;
  }): Promise<NodeActionRequest> {
    if (input.machineRestarts.machines.some((machine) => machine.now))
      throw new Error("Interrupting work needs the user's approval.");
    await this.ensureLoaded();
    const existing = this.requests.find((request) => request.requestId === input.requestId);
    if (existing) return structuredClone(existing);
    const at = new Date(this.now()).toISOString();
    const request: NodeActionRequest = {
      ...structuredClone(input),
      kind: "restart-machines",
      createdAt: at,
      expiresAt: at,
      resolvedAt: at,
      state: "approved",
    };
    // Taken before anyone can see it: a resume pass during the save must not run it as well.
    this.running.add(request.requestId);
    this.requests = this.retain([...this.requests, request]);
    try {
      await this.persist();
    } catch (error) {
      this.requests = this.requests.filter((entry) => entry !== request);
      this.running.delete(request.requestId);
      throw error;
    }
    return this.execute(request, {});
  }

  /**
   * Run a request the user authorized in advance, without asking: it is
   * recorded already approved and executed at once by the kind's own
   * executor, and the requesting coordinator gets no mail (the tool call
   * that asked returns the outcome).
   *
   * At most `limit.count` such runs within `limit.windowMs` share a `scope`
   * (failed runs changed nothing and do not count). Past that, nothing is
   * recorded and the caller asks the user instead. The count and the record
   * are taken together, with no await between them, so concurrent calls
   * cannot both take the last place.
   *
   * A `requestId` already used returns that request as it is, whether it ran
   * unattended or is an ordinary request the user was asked about.
   *
   * `authorizedBy` defaults to the standing permission, the only one with a
   * limit; a self-timer's permission is one switch the user asked for, so it
   * passes no limit and is not counted against the standing permission's.
   */
  async runUnattended(
    input: {
      requestId: string;
      kind: NodeActionKind;
      targets: NodeActionTarget[];
      requestedBy: NodeActionRequest["requestedBy"];
      reason?: string;
      coordinatorName?: string;
      authorizedBy?: NodeActionAuthorization;
      selfTimer?: NodeActionRequest["selfTimer"];
    },
    limit: { count: number; windowMs: number; scope(request: NodeActionRequest): boolean } | null,
  ): Promise<{ request: NodeActionRequest; ran: boolean } | { overLimit: { recent: number } }> {
    if (input.kind === "delete-environment" || input.kind === "delete-environments")
      throw new Error("Deletion requires explicit user approval.");
    if (!input.requestId.trim() || input.requestId.length > 256)
      throw new Error("Expected a requestId of 1-256 characters");
    if (input.targets.length === 0) throw new Error("A request needs at least one target.");
    await this.ensureLoaded();
    const existing = this.requests.find((request) => request.requestId === input.requestId);
    if (existing) {
      if (
        existing.kind !== input.kind ||
        existing.requestedBy.coordinatorEnvironmentId !==
          input.requestedBy.coordinatorEnvironmentId ||
        existing.requestedBy.coordinatorTabId !== input.requestedBy.coordinatorTabId ||
        existing.targets[0]?.nodeId !== input.targets[0]?.nodeId ||
        existing.targets[0]?.platform !== input.targets[0]?.platform ||
        existing.targets[0]?.accountId !== input.targets[0]?.accountId
      )
        throw new Error("Request ID was reused with a different payload");
      return { request: structuredClone(existing), ran: false };
    }
    this.requests = this.retain(this.requests);
    const authorizedBy = input.authorizedBy ?? "standing-grant";
    if (authorizedBy === "standing-grant" && !limit)
      throw new Error("The standing permission is always limited.");
    if (limit && limit.windowMs > SWITCH_WINDOW_MS)
      throw new Error("Unsupported allowance window.");
    if (
      this.requests.filter((request) => request.authorizedBy === "standing-grant").length >=
      MAX_PROTECTED_REQUESTS
    )
      throw new Error("Switch history capacity reached; try again later.");
    const now = this.now();
    if (limit) {
      const recent = this.requests.filter(
        (request) =>
          request.authorizedBy === "standing-grant" &&
          request.state !== "failed" &&
          now - Date.parse(request.createdAt) < limit.windowMs &&
          limit.scope(request),
      ).length;
      if (recent >= limit.count) return { overLimit: { recent } };
    }
    const at = new Date(now).toISOString();
    const request: NodeActionRequest = {
      requestId: input.requestId,
      kind: input.kind,
      targets: input.targets.map((target) => ({ ...target })),
      requestedBy: { ...input.requestedBy },
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
      authorizedBy,
      ...(authorizedBy === "self-timer" && input.selfTimer
        ? {
            selfTimer: {
              scheduleId: input.selfTimer.scheduleId.slice(0, 100),
              userInstruction: input.selfTimer.userInstruction.slice(0, 500),
              grantedAt: input.selfTimer.grantedAt.slice(0, 64),
            },
          }
        : {}),
      ...(input.coordinatorName ? { coordinatorName: input.coordinatorName.slice(0, 120) } : {}),
      createdAt: at,
      expiresAt: at,
      resolvedAt: at,
      state: "approved",
    };
    this.requests = this.retain([...this.requests, request]);
    try {
      await this.persist();
    } catch (error) {
      this.requests = this.requests.filter((entry) => entry !== request);
      throw error;
    }
    return { request: await this.execute(request, {}), ran: true };
  }

  /**
   * The request a retry of the same deletion call already created: the same
   * `requestId`, or for a batch without one an identical batch still pending
   * from the same conversation. Only the coordinator's own choices are compared, so a
   * warning that changed since the first call cannot break a retry. A
   * `requestId` reused for a different batch is refused.
   */
  findDeletionBatch(input: {
    requestId?: string;
    kind: NodeActionKind;
    targets: NodeActionTarget[];
    requestedBy: NodeActionRequest["requestedBy"];
    reason?: string;
  }): NodeActionRequest | null {
    if (!isDeletionKind(input.kind)) return null;
    const identity = batchIdentity(input);
    if (input.requestId) {
      const existing = this.requests.find((request) => request.requestId === input.requestId);
      if (!existing) return null;
      if (batchIdentity(existing) !== identity)
        throw new Error("Request ID was reused with a different payload");
      return structuredClone(existing);
    }
    if (input.kind !== "delete-environments") return null;
    const pending = this.requests.find(
      (request) =>
        request.kind === "delete-environments" &&
        request.state === "pending" &&
        Date.parse(request.expiresAt) > this.now() &&
        batchIdentity(request) === identity,
    );
    return pending ? structuredClone(pending) : null;
  }

  /** As `findDeletionBatch`, once the stored requests are loaded. */
  async replayDeletionBatch(
    input: Parameters<NodeActionRequests["findDeletionBatch"]>[0],
  ): Promise<NodeActionRequest | null> {
    await this.ensureLoaded();
    return this.findDeletionBatch(input);
  }

  async list(options: { pendingOnly?: boolean } = {}): Promise<NodeActionRequest[]> {
    await this.ensureLoaded();
    if (this.expire()) await this.persist();
    return Promise.all(
      this.requests
        .filter((request) => !options.pendingOnly || request.state === "pending")
        .map(async (request) => {
          const copy = structuredClone(request);
          if (request.state !== "pending") return copy;
          const reason = await this.unavailable(request);
          return reason ? { ...copy, approvalUnavailable: reason } : copy;
        }),
    );
  }

  private async unavailable(request: NodeActionRequest): Promise<string | null> {
    try {
      return (await this.options.unavailable?.(structuredClone(request))) ?? null;
    } catch {
      // An unanswerable check never blocks; execution reports its own failure.
      return null;
    }
  }

  async get(requestId: string): Promise<NodeActionRequest | null> {
    await this.ensureLoaded();
    const request = this.requests.find((entry) => entry.requestId === requestId);
    return request ? structuredClone(request) : null;
  }

  /**
   * What the user approved for the pull request at `url` that an AGENTS.md
   * request of this project opened: opening it only, or merging it, which
   * covers the one commit and base branch named. Null for a pull request no
   * such request opened.
   */
  async approvedAgentsMdPullRequest(
    projectId: string,
    url: string,
  ): Promise<ApprovedAgentsMdPullRequest | null> {
    await this.ensureLoaded();
    const request = this.requests.find(
      (entry) =>
        entry.kind === "update-agents-md" &&
        entry.requestedBy.projectId === projectId &&
        (entry.pullRequest?.url ?? entry.result?.url)?.toLowerCase() === url.toLowerCase(),
    );
    if (!request) return null;
    if (!request.approval?.merge) return { covers: "opening" };
    const { headSha, baseBranch } = request.pullRequest ?? {};
    return {
      covers: "merging",
      ...(headSha ? { headSha } : {}),
      ...(baseBranch ? { baseBranch } : {}),
    };
  }

  /**
   * The user's decision. Only a pending, unexpired request can be resolved,
   * and only once: an approval executes it, a rejection never does.
   * `detachAfterMs`: answer a deletion that takes longer as it then stands,
   * still `approved`, while it goes on here; the caller reads its end.
   */
  async resolve(
    requestId: string,
    decision: "approve" | "reject",
    approval: NodeActionApproval = {},
    options: { detachAfterMs?: number } = {},
  ): Promise<NodeActionRequest> {
    await this.ensureLoaded();
    this.expire();
    const request = this.requests.find((entry) => entry.requestId === requestId);
    if (!request) throw new Error("That request does not exist.");
    this.assertUndecided(request);
    if (decision === "approve") {
      // Before the pending state is consumed: a request this node cannot
      // carry out stays pending, so it can still be rejected or retried.
      const unavailable = await this.unavailable(request);
      if (unavailable) throw Object.assign(new Error(unavailable), { code: "route-unavailable" });
      // Another decision may have landed while the check ran.
      this.expire();
      this.assertUndecided(request);
    }
    if (decision === "reject") {
      await this.decide(request, {
        state: "rejected",
        result: { code: "rejected", message: "The user rejected this request." },
      });
      await this.options.notify?.(structuredClone(request)).catch(() => undefined);
      return structuredClone(request);
    }
    // Taken before the save: a resume pass just after it must not run it as well.
    this.running.add(request.requestId);
    try {
      await this.decide(request, {
        state: "approved",
        ...(RESUMABLE_KINDS.has(request.kind) ? { approval: structuredClone(approval) } : {}),
      });
    } catch (error) {
      this.running.delete(request.requestId);
      throw error;
    }
    const execution = this.execute(request, approval);
    if (options.detachAfterMs === undefined || !isDeletionKind(request.kind)) return execution;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      execution,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.detachAfterMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (first) return first;
    this.detached(execution);
    return structuredClone(request);
  }

  /** Nobody waits for this run: its end is in the record and in the mail. */
  private detached(execution: Promise<unknown>): void {
    void execution.catch((error: unknown) => {
      log.warn("actions.deletion-unsaved", { error: formatLogError(error, { message: false }) });
    });
  }

  /**
   * Run again every approved request of a resumable kind that a backend
   * restart interrupted or that waits. Its executor finds what the earlier run
   * left. An interrupted deletion waits for its end beside the others, which
   * can take an hour and holds up nothing. Mail that is owed and could not be
   * delivered is tried again.
   */
  async resumeInterrupted(): Promise<void> {
    await this.ensureLoaded();
    for (const request of this.requests) {
      if (this.running.has(request.requestId)) continue;
      if (request.mailPendingSince) this.detached(this.mailEnd(request));
      else if (request.state === "approved" && isDeletionKind(request.kind))
        this.detached(this.execute(request, {}, true));
    }
    for (const request of this.requests) {
      if (
        request.state !== "approved" ||
        !RESUMABLE_KINDS.has(request.kind) ||
        this.running.has(request.requestId) ||
        (this.retryAt.get(request.requestId) ?? 0) > this.now()
      )
        continue;
      await this.execute(request, request.approval ?? {});
    }
  }

  private async execute(
    request: NodeActionRequest,
    approval: NodeActionApproval,
    interrupted = false,
  ): Promise<NodeActionRequest> {
    this.running.add(request.requestId);
    try {
      const executor = this.options.executors[request.kind];
      if (!executor) {
        request.state = "failed";
        request.result = { code: "unsupported", message: "This kind of request cannot run here." };
      } else {
        try {
          const outcome = await executor(structuredClone(request), approval, {
            progress: async (deletions) => {
              request.result = {
                code: "in-progress",
                message: "Deleting environments.",
                deletions: structuredClone(deletions),
              };
              await this.persist();
            },
            pullRequest: async (pullRequest) => {
              request.pullRequest = structuredClone(pullRequest);
              await this.persist();
            },
            interrupted,
            machineRestarts: async (restarts) => {
              request.machineRestarts = structuredClone(restarts);
              await this.persist();
            },
          });
          if (outcome.stopped) return structuredClone(request);
          if (outcome.retryAfterMs !== undefined) {
            this.retryAt.set(request.requestId, this.now() + outcome.retryAfterMs);
            return await this.stillApproved(request, {
              code: outcome.code,
              message: outcome.message,
              ...(outcome.url ? { url: outcome.url } : {}),
            });
          }
          request.state = outcome.outcomeUnknown
            ? "outcome-unknown"
            : outcome.failed || outcome.deletions?.some((entry) => entry.status !== "deleted")
              ? "failed"
              : outcome.stale
                ? "stale"
                : "executed";
          request.result = {
            code: outcome.code,
            message: outcome.message,
            ...(outcome.deletions ? { deletions: outcome.deletions } : {}),
            ...(outcome.url ? { url: outcome.url } : {}),
          };
        } catch (error) {
          // Offline nodes have not accepted the write. Keep approved entries
          // durable so startup/reconnect reconciliation can try them again.
          if (
            RESUMABLE_KINDS.has(request.kind) &&
            (error as { code?: unknown })?.code === "node-unavailable"
          ) {
            return await this.stillApproved(request, {
              code: "node-unavailable",
              message: "Waiting for the target node to reconnect.",
              ...(request.pullRequest ? { url: request.pullRequest.url } : {}),
            });
          }
          request.state = "failed";
          request.result = {
            code: (error as { code?: unknown }).code
              ? String((error as { code?: unknown }).code)
              : "failed",
            message: (error instanceof Error ? error.message : String(error)).slice(0, 600),
          };
        }
      }
      // Saved together with its end, so no save and no crash can lose the mail.
      if (owesMail(request.kind)) this.oweMail(request);
      await this.persist();
      if (owesMail(request.kind)) await this.mailEnd(request);
    } finally {
      this.running.delete(request.requestId);
    }
    this.retryAt.delete(request.requestId);
    // An unattended run answers the call that started it; mail would repeat it.
    if (!request.authorizedBy && !owesMail(request.kind)) await this.notify(request);
    return structuredClone(request);
  }

  private oweMail(request: NodeActionRequest): void {
    if (this.options.notify) request.mailPendingSince = new Date(this.now()).toISOString();
  }

  /**
   * Mail how a request ended, which is saved by now. When the mail fails, it
   * stays owed and `resumeInterrupted` tries again; its requestId makes a
   * repeat of one that arrived a no-op.
   */
  private async mailEnd(request: NodeActionRequest): Promise<void> {
    if (!request.mailPendingSince) return;
    this.running.add(request.requestId);
    try {
      await this.options.notify?.(structuredClone(request));
    } catch {
      if (this.now() - Date.parse(request.mailPendingSince) < MAIL_RETRY_MS) return;
    } finally {
      this.running.delete(request.requestId);
    }
    delete request.mailPendingSince;
    // Not saved, the mail is only sent once more.
    await this.persist().catch(() => undefined);
  }

  private async notify(request: NodeActionRequest): Promise<void> {
    await this.options.notify?.(structuredClone(request)).catch(() => undefined);
  }

  /** Not finished: the request stays approved. A repeat of the same answer is not announced. */
  private async stillApproved(
    request: NodeActionRequest,
    result: NonNullable<NodeActionRequest["result"]>,
  ): Promise<NodeActionRequest> {
    if (!isDeepStrictEqual(request.result, result)) {
      request.result = result;
      await this.persist();
    }
    return structuredClone(request);
  }

  private expire(): boolean {
    const now = this.now();
    let changed = false;
    for (const request of this.requests) {
      if (
        request.state === "pending" &&
        !this.deciding.has(request.requestId) &&
        Date.parse(request.expiresAt) <= now
      ) {
        request.state = "expired";
        request.result = { code: "expired", message: "Nobody approved this request in time." };
        changed = true;
      }
    }
    return changed;
  }
}

/**
 * Whether an approved deletion may have been sent without its end being
 * known. A single request with no progress is from an older version, which
 * saved none, or stopped just before it was sent: asking settles both.
 */
function hasDeletionInFlight(request: NodeActionRequest): boolean {
  const saved = request.result?.deletions;
  if (!saved) return request.kind === "delete-environment";
  return saved.some(isDeletionInFlight);
}

/**
 * What an interrupted deletion had reached, in the order of its targets. One
 * never reached is not attempted: a write is not sent after a restart.
 */
export function savedDeletions(request: NodeActionRequest): DeletionResult[] {
  return request.targets.map((target, index) => {
    const entry = request.result?.deletions?.[index];
    if (
      entry &&
      entry.nodeId === target.nodeId &&
      entry.environmentId === target.environmentId &&
      entry.status !== "not-attempted"
    )
      return entry;
    return {
      nodeId: target.nodeId,
      environmentId: target.environmentId ?? "",
      status: "not-attempted",
      reason: "The backend restarted first. Nothing was deleted.",
    };
  });
}

/** Settle an approved deletion a restart interrupted with no write in flight. */
function settleInterruptedDeletion(request: NodeActionRequest): void {
  const deletions = savedDeletions(request);
  const deleted = deletions.filter((entry) => entry.status === "deleted").length;
  request.state = deletions.some((entry) => entry.status === "outcome-unknown")
    ? "outcome-unknown"
    : deleted === deletions.length
      ? "executed"
      : "failed";
  request.result = {
    code: "interrupted",
    message: `The backend restarted during the deletions. Confirmed ${deleted} of ${deletions.length}.`,
    deletions,
  };
}

/** One line for the review and mail subject. Batch mail lists targets in the body. */
export function describeNodeAction(
  request: Pick<NodeActionRequest, "kind" | "targets" | "workerQuestion">,
): string {
  const names = (target: NodeActionTarget) => target.environmentName ?? target.environmentId ?? "";
  switch (request.kind) {
    case "delete-environments":
      return `Delete ${request.targets.length} environments`;
    case "delete-environment":
      return `Delete ${request.targets
        .map((target) => `“${names(target)}” on ${target.nodeName}`)
        .join(", ")}`;
    case "create-project":
      return `Copy ${request.targets
        .map(
          (target) =>
            `${target.projectName ?? target.gitRemote ?? "a project"} to ${target.nodeName}${target.location ? ` at ${target.location}` : ""}`,
        )
        .join(", ")}`;
    case "update-project-files":
      return `Update ${request.targets
        .map(
          (target) =>
            `${(target.files ?? []).join(", ")}${target.keys?.length ? ` (keys ${target.keys.join(", ")})` : ""} on ${target.nodeName}`,
        )
        .join("; ")}`;
    case "reveal-env-value":
      return `Show ${request.targets
        .map(
          (target) =>
            `${target.keys?.join(", ")} from ${target.files?.join(", ")} on ${target.nodeName}`,
        )
        .join("; ")} in plain text`;
    case "apply-root-changes":
      return `Apply uncommitted checkout changes to ${request.targets
        .map((target) => `“${names(target)}” on ${target.nodeName}`)
        .join(", ")}`;
    case "switch-agent-account":
      return `Switch ${request.targets
        .map(
          (target) =>
            `the active ${target.platform === "codex" ? "Codex" : "Claude"} account on ${target.nodeName} to “${target.accountLabel ?? target.accountId}”`,
        )
        .join(", ")}`;
    case "answer-worker-question":
      return `Answer a question ${request.targets
        .map(
          (target) =>
            `${request.workerQuestion?.tabName ? `in tab “${request.workerQuestion.tabName}” ` : ""}of “${names(target)}” on ${target.nodeName}`,
        )
        .join(", ")}`;
    case "restart-machines":
      return `Restart Orkestrator on ${request.targets.map((target) => target.nodeName).join(", ")}`;
    case "message-project-home":
      return `Send a coordinator message to the project home ${request.targets
        .map((target) => `“${names(target)}” on ${target.nodeName}`)
        .join(", ")}`;
    case "update-agents-md":
      return `Update the ## Orkestrator section of AGENTS.md in ${request.targets
        .map(
          (target) =>
            `${target.projectName ?? target.projectId ?? "the project"} on ${target.nodeName}`,
        )
        .join(", ")}`;
  }
}
