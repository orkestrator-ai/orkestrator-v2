/**
 * What agents and their commands have left with the user: credential requests,
 * interaction cards and shell prompts.
 *
 * None of them is an agent's activity state, and the unread badge they light
 * goes out when their tab is viewed, so the tracker keeps a content-free copy
 * on the environment record (`pendingUserRequests`). Summaries carry it to
 * every window and machine. `list_waiting_on_user` reads the same predicates
 * here, with the titles only its own machine may show.
 */
import { createHash } from "node:crypto";
import {
  CREDENTIAL_ANY_TAB,
  type CredentialRequestRecord,
} from "@orkestrator/protocol/agent-credentials";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { MAX_USER_REQUESTS } from "@orkestrator/protocol/node-summaries";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import type { CommandContext } from "../commands/index.js";
import type { Environment } from "../models.js";
import type { RichInteractionView } from "../rich-interactions/index.js";
import type { ResourceChangeListener } from "../storage/index.js";

const log = createLogger("environment");

type PendingUserRequest = NonNullable<Environment["pendingUserRequests"]>[number];
type Sources = Pick<CommandContext, "credentials" | "richInteractions" | "humanPrompts">;

const RETRY_MS = 5_000;
/** A later expiry is reached in steps, inside `setTimeout`'s range. */
const MAX_TIMER_MS = 60 * 60_000;

/** Credential requests the user can still answer. */
export function pendingCredentialRequests(
  sources: Sources,
  environmentId: string,
  now: number,
): CredentialRequestRecord[] {
  return (sources.credentials?.tabSnapshot({ environmentId }).requests ?? []).filter(
    (request) => request.state === "pending" && request.expiresAt > now,
  );
}

/** Cards an agent raised that still take the user's first answer. */
export function openAgentCards(
  sources: Sources,
  environmentId: string,
  now: number,
): RichInteractionView[] {
  return (sources.richInteractions?.listForConversation(environmentId, undefined) ?? []).filter(
    ({ request }) =>
      request.origin === "agent" &&
      request.state === "open" &&
      request.submissions === 0 &&
      request.actions.length > 0 &&
      !(request.expiresAt && Date.parse(request.expiresAt) <= now),
  );
}

/** One environment's requests, sorted and bounded, and when the first of them expires. */
export function pendingUserRequests(
  sources: Sources,
  environmentId: string,
  now: number,
): { requests: PendingUserRequest[]; expiresAt: number | null } {
  const prefix = `env-${environmentId}:`;
  const requests: PendingUserRequest[] = [];
  let expiresAt = Infinity;
  for (const request of pendingCredentialRequests(sources, environmentId, now)) {
    expiresAt = Math.min(expiresAt, request.expiresAt);
    requests.push({
      id: `credential:${request.id}`,
      kind: "credential",
      ...(request.tabId === CREDENTIAL_ANY_TAB ? {} : { tabId: request.tabId }),
      since: new Date(request.createdAt).toISOString(),
    });
  }
  for (const { request } of openAgentCards(sources, environmentId, now)) {
    if (request.expiresAt) expiresAt = Math.min(expiresAt, Date.parse(request.expiresAt));
    const key = request.owner.logicalSessionKey;
    requests.push({
      id: `card:${request.interactionId}`,
      kind: "card",
      ...(key.startsWith(prefix) ? { tabId: key.slice(prefix.length) } : {}),
      since: request.createdAt,
    });
  }
  for (const prompt of sources.humanPrompts?.list({ environmentIds: [environmentId] }) ?? [])
    requests.push({
      // Its own id names the session and call it came from, and has no bound.
      id: `shell:${createHash("sha256").update(prompt.id).digest("hex").slice(0, 32)}`,
      kind: "shell",
      tabId: prompt.tabId,
      since: prompt.since,
    });
  requests.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    requests: requests.slice(0, MAX_USER_REQUESTS),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

interface TrackerStorage {
  addResourceChangeListener(listener: ResourceChangeListener): () => void;
  getEnvironment(environmentId: string): Promise<Environment | null | undefined>;
  loadEnvironments(): Promise<Environment[]>;
  setEnvironmentPendingUserRequests(
    environmentId: string,
    requests: PendingUserRequest[],
  ): Promise<unknown>;
}

const TRACKED: ReadonlySet<ResourceChange["resource"]> = new Set([
  "credential",
  "rich-interaction",
  "human-prompt",
]);

/** Keeps each environment's `pendingUserRequests` equal to its live requests. */
export class PendingUserRequestTracker {
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly dirty = new Set<string>();
  private readonly expiries = new Map<string, number>();
  private reconcileDue = false;
  private retryAt: number | null = null;
  private work: Promise<void> | null = null;

  constructor(
    private readonly storage: TrackerStorage,
    /** Read on every pass: the credential service opens after this is built. */
    private readonly sources: Sources,
    private readonly now: () => number = Date.now,
  ) {}

  /** Subscribes, then settles every record: one may hold a prompt whose process is gone. */
  start(): Promise<void> {
    this.unsubscribe ??= this.storage.addResourceChangeListener((change) => {
      if (!TRACKED.has(change.resource)) return;
      this.dirty.add(change.id);
      this.run();
    });
    this.reconcileDue = true;
    this.run();
    return this.settled();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dirty.clear();
    this.expiries.clear();
  }

  /** Resolves once everything noted so far has been written. */
  async settled(): Promise<void> {
    while (this.work) await this.work;
  }

  private run(): void {
    if (!this.unsubscribe || this.work) return;
    this.work = this.pass().finally(() => {
      this.work = null;
      if (this.retryAt === null && (this.dirty.size || this.reconcileDue)) this.run();
      else this.arm();
    });
  }

  private async pass(): Promise<void> {
    this.retryAt = null;
    try {
      if (this.reconcileDue) {
        for (const { id } of await this.storage.loadEnvironments()) this.dirty.add(id);
        this.reconcileDue = false;
      }
    } catch (error) {
      this.failed(error);
    }
    for (const environmentId of Array.from(this.dirty)) {
      if (!this.unsubscribe) return;
      this.dirty.delete(environmentId);
      try {
        await this.sync(environmentId);
      } catch (error) {
        this.dirty.add(environmentId);
        this.failed(error);
      }
    }
  }

  private failed(error: unknown): void {
    this.retryAt = this.now() + RETRY_MS;
    log.warn("pending-requests.sync-failed", { error: formatLogError(error, { message: false }) });
  }

  private async sync(environmentId: string): Promise<void> {
    const environment = await this.storage.getEnvironment(environmentId);
    this.expiries.delete(environmentId);
    // A coordinator's requests, or a connection's change: no environment holds it.
    if (!environment) return;
    const { requests, expiresAt } = pendingUserRequests(this.sources, environmentId, this.now());
    if (expiresAt !== null) this.expiries.set(environmentId, expiresAt);
    if (JSON.stringify(environment.pendingUserRequests ?? []) === JSON.stringify(requests)) return;
    await this.storage.setEnvironmentPendingUserRequests(environmentId, requests);
  }

  /** One timer: the next expiry, which nothing announces for a card, or a retry. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.unsubscribe) return;
    const due = Math.min(this.retryAt ?? Infinity, ...this.expiries.values());
    if (!Number.isFinite(due)) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        const now = this.now();
        for (const [environmentId, at] of this.expiries)
          if (at <= now) this.dirty.add(environmentId);
        this.run();
      },
      Math.min(Math.max(due - this.now(), 0) + 1, MAX_TIMER_MS),
    );
    this.timer.unref?.();
  }
}
