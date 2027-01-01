/**
 * Per-turn permission grants on OpenCode 2.x sessions: read-only turns,
 * reviewer shell rules and workflow-result tools
 * (to-do 0008, retired (`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`), phase 5).
 *
 * The retired 1.x broker's semantics
 * (`git show 5f4e27b1c:apps/backend/src/core/opencode-workflow-result-broker.ts`),
 * on 2.x session permissions:
 *
 * - **Granted under the dispatch lock, right before the prompt.** `begin`
 *   writes the turn's rules and an owner record (`orkestrator.turn`:
 *   `{ requestId, settled: false }`) into the session, reads them back, and
 *   only then may the prompt be sent. A grant that did not persist refuses
 *   the turn before anything is dispatched.
 * - **A reviewer's shell needs its guard.** Its rules cannot see everything
 *   (`review-shell-plugin.ts`), so a turn that carries them is refused unless
 *   the server lists the guard plugin as active.
 * - **Ownership lives in OpenCode.** The owner, the session's base rules and
 *   its reviewer marker are session metadata, so a recreated provider can
 *   settle a turn, and an old request cannot revoke a newer one's grant.
 * - **Restored after.** `settle` puts the steady rules back only for the
 *   request that owns the grant, once its run and background work have settled.
 * - **Observers never write.** Reads of status and history go elsewhere.
 *
 * A turn that needs no grant (no read-only boundary, no result tool) writes
 * nothing when the session already runs its steady rules, so an interactive
 * tab's ordinary turn costs one session read.
 */
import {
  isNativeAgentExecutionPolicy,
  type NativeAgentExecutionPolicy,
} from "@orkestrator/protocol/native-agent";
import {
  PromptRejectedError,
  ProviderDispatchPreparationError,
} from "../agent-provider-contract.js";
import { openCode2ConfiguredUserMcpServers } from "./mcp.js";
import { OpenCode2RequestError, type OpenCode2Client } from "./client.js";
import { OPENCODE_REVIEW_SHELL_MARKER } from "./policy-rules.js";
import { OPENCODE2_REVIEW_SHELL_PLUGIN_ID } from "./review-shell-plugin.js";
import {
  openCode2SteadyRules,
  openCode2TurnNeedsGrant,
  openCode2TurnRules,
  readOpenCode2Rules,
  sameOpenCode2Rules,
  type OpenCode2TurnRuleInput,
} from "./permissions.js";
import type { OpenCode2PermissionRule, OpenCode2Session } from "./types.js";

const METADATA_VERSION = 1;
/** A location loads its plugins within a second; a server still starting may need longer. */
const REVIEW_SHELL_GUARD_TIMEOUT_MS = 30_000;

/** What Orkestrator keeps under `metadata.orkestrator` on a 2.x session. */
export interface OpenCode2SessionMarker {
  phase?: string;
  label?: string;
  /** The rules the session's execution policy gives it (absent: none). */
  base?: OpenCode2PermissionRule[];
  /** Durable proof that the session is a leaf reviewer. */
  reviewer?: { version: 1; policy: NativeAgentExecutionPolicy };
  /** The request that holds the session's current grant. */
  turn?: { version: 1; requestId: string; settled: boolean };
}

export interface OpenCode2TurnGrant extends OpenCode2TurnRuleInput {
  requestId: string;
  /** The reviewer's own shell policy, resupplied on dispatch; used only for a marked reviewer. */
  reviewShellPolicy?: NativeAgentExecutionPolicy;
}

/** The metadata a session is created with. */
export function openCode2CreateMetadata(input: {
  phase: string;
  label: string;
  base: OpenCode2PermissionRule[];
  reviewerPolicy?: NativeAgentExecutionPolicy;
}): Record<string, unknown> {
  const marker: OpenCode2SessionMarker = {
    phase: input.phase.slice(0, 120),
    label: input.label.slice(0, 200),
    ...(input.base.length > 0 ? { base: input.base } : {}),
    ...(input.reviewerPolicy && input.reviewerPolicy.id !== "coordinator-read-only"
      ? { reviewer: { version: METADATA_VERSION, policy: input.reviewerPolicy } }
      : {}),
  };
  return { orkestrator: marker };
}

/**
 * Rules held by the server's launch rather than by the session: a
 * coordinator's server (`coordinator.ts`). When present they replace the
 * session's stored base and reviewer marker on every write, so neither a
 * persisted record nor a request can widen a session there.
 */
export interface OpenCode2RuleAuthority {
  rules(): Promise<OpenCode2PermissionRule[]>;
}

// Several provider instances can dispatch to the same server and session.
const sessionLocks = new Map<string, Promise<unknown>>();

export class OpenCode2TurnGrants {
  constructor(
    private readonly client: OpenCode2Client,
    private readonly authority?: OpenCode2RuleAuthority,
  ) {}

  /** The base a session's rules start from: the authority's, or its stored marker's. */
  private base(marker: OpenCode2SessionMarker): Promise<OpenCode2PermissionRule[]> {
    return this.authority ? this.authority.rules() : Promise.resolve(marker.base ?? []);
  }

  /**
   * Run `operation` exclusively for one session: grants, prompts and
   * settlement of the same session never interleave.
   */
  runExclusive<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([this.client.baseUrl, sessionId]);
    const previous = sessionLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    const tail = next.catch(() => undefined);
    sessionLocks.set(key, tail);
    void tail.then(() => {
      if (sessionLocks.get(key) === tail) sessionLocks.delete(key);
    });
    return next;
  }

  /** Called under the lock immediately before the prompt is written. */
  async begin(sessionId: string, turn: OpenCode2TurnGrant): Promise<void> {
    try {
      const session = await this.client.getSession(sessionId);
      const marker = readMarker(session);
      const base = await this.base(marker);
      // An authority's server never runs a reviewer's shell rules, whatever the record says.
      const reviewPolicy =
        turn.readOnly && turn.reviewShellPolicy && marker.reviewer && !this.authority
          ? turn.reviewShellPolicy
          : undefined;
      const configuredMcpServers = await openCode2ConfiguredUserMcpServers(
        this.client,
        reviewPolicy,
      );
      const input = { ...turn, ...(reviewPolicy ? { reviewPolicy, configuredMcpServers } : {}) };
      if (!openCode2TurnNeedsGrant(input)) {
        // Nothing to grant: make sure an earlier grant is not still in force.
        const steady = openCode2SteadyRules(base, sessionId);
        const owned = marker.turn && !marker.turn.settled;
        if (!owned && sameOpenCode2Rules(readOpenCode2Rules(session.permissions), steady)) return;
        await this.write(session, steady, owned ? { ...marker.turn!, settled: true } : marker.turn);
        if (this.authority) await this.verify(sessionId, steady);
        return;
      }
      const rules = openCode2TurnRules(base, sessionId, input);
      if (rules.some((rule) => rule.action === OPENCODE_REVIEW_SHELL_MARKER)) {
        await this.requireReviewShellGuard();
      }
      const owner = {
        version: METADATA_VERSION,
        requestId: turn.requestId,
        settled: false,
      } as const;
      await this.write(session, rules, owner);
      const persisted = await this.client.getSession(sessionId);
      const persistedOwner = readMarker(persisted).turn;
      if (
        persistedOwner?.requestId !== turn.requestId ||
        persistedOwner.settled !== false ||
        !sameOpenCode2Rules(readOpenCode2Rules(persisted.permissions), rules)
      ) {
        throw new Error("The turn's permission grant was not persisted");
      }
    } catch (error) {
      if (error instanceof OpenCode2RequestError && error.status === 404) {
        throw new PromptRejectedError("The OpenCode 2 session was not found");
      }
      if (error instanceof ProviderDispatchPreparationError) throw error;
      throw new ProviderDispatchPreparationError("OpenCode 2 turn permissions are unavailable", {
        cause: error,
      });
    }
  }

  /** Refuses the turn unless the guard is active in the session's location right now. */
  private async requireReviewShellGuard(): Promise<void> {
    const state = await this.client.awaitPlugins({
      timeoutMs: REVIEW_SHELL_GUARD_TIMEOUT_MS,
      pluginId: OPENCODE2_REVIEW_SHELL_PLUGIN_ID,
    });
    if (state !== "loaded") {
      throw new ProviderDispatchPreparationError(
        `OpenCode's reviewer shell guard is not active (${state}), so the review was not started; restart the environment`,
      );
    }
  }

  /** The request holding the grant, settled or not (undefined when none). */
  async owner(sessionId: string, signal?: AbortSignal): Promise<OpenCode2SessionMarker["turn"]> {
    return readMarker(await this.client.getSession(sessionId, signal)).turn;
  }

  /**
   * Restore the steady rules for `requestId`'s grant. The caller holds the
   * lock and has confirmed the request is terminal. A grant owned by another
   * request, or already settled, is left alone.
   */
  async settle(sessionId: string, requestId: string): Promise<void> {
    const session = await this.client.getSession(sessionId);
    const marker = readMarker(session);
    if (marker.turn?.requestId !== requestId || marker.turn.settled) return;
    await this.restore(session, marker);
  }

  /**
   * Put the steady rules back on a session that holds no grant: a policy
   * synchronization, a resume. A held grant is left to its own settlement,
   * which restores the same steady rules. The caller holds the lock.
   */
  async restate(sessionId: string): Promise<void> {
    try {
      const session = await this.client.getSession(sessionId);
      const marker = readMarker(session);
      if (marker.turn && !marker.turn.settled) return;
      const steady = openCode2SteadyRules(await this.base(marker), sessionId);
      if (sameOpenCode2Rules(readOpenCode2Rules(session.permissions), steady)) return;
      await this.write(session, steady, marker.turn);
      await this.verify(sessionId, steady);
    } catch (error) {
      if (error instanceof OpenCode2RequestError && error.status === 404) {
        throw new PromptRejectedError("The OpenCode 2 session was not found");
      }
      throw new ProviderDispatchPreparationError("OpenCode 2 session permissions are unavailable", {
        cause: error,
      });
    }
  }

  /**
   * Replace a session's stored base (a new execution policy, outside an
   * authority's server), then {@link restate} it. A held grant keeps its
   * rules until it settles, and settles to the new base. The caller holds
   * the lock.
   */
  async rebase(sessionId: string, base: OpenCode2PermissionRule[]): Promise<void> {
    if (this.authority) return this.restate(sessionId);
    try {
      const session = await this.client.getSession(sessionId);
      const metadata = session.metadata ?? {};
      const current = asRecord(metadata.orkestrator) ?? {};
      const { base: _previous, ...rest } = current;
      await this.client.updateSession(sessionId, {
        metadata: { ...metadata, orkestrator: { ...rest, ...(base.length > 0 ? { base } : {}) } },
      });
    } catch (error) {
      if (error instanceof OpenCode2RequestError && error.status === 404) {
        throw new PromptRejectedError("The OpenCode 2 session was not found");
      }
      throw new ProviderDispatchPreparationError("OpenCode 2 session permissions are unavailable", {
        cause: error,
      });
    }
    await this.restate(sessionId);
  }

  private async verify(sessionId: string, rules: readonly OpenCode2PermissionRule[]) {
    const persisted = await this.client.getSession(sessionId);
    if (!sameOpenCode2Rules(readOpenCode2Rules(persisted.permissions), rules)) {
      throw new Error("The session's permission rules were not persisted");
    }
  }

  private async restore(session: OpenCode2Session, marker: OpenCode2SessionMarker): Promise<void> {
    const steady = openCode2SteadyRules(await this.base(marker), session.id);
    await this.write(session, steady, { ...marker.turn!, settled: true });
    const persisted = readMarker(await this.client.getSession(session.id));
    if (persisted.turn?.settled !== true) {
      throw new Error("The turn's permission settlement was not persisted");
    }
  }

  private async write(
    session: OpenCode2Session,
    permissions: OpenCode2PermissionRule[],
    turn: OpenCode2SessionMarker["turn"],
  ): Promise<void> {
    const metadata = session.metadata ?? {};
    const current = asRecord(metadata.orkestrator) ?? {};
    await this.client.updateSession(session.id, {
      permissions,
      metadata: { ...metadata, orkestrator: { ...current, ...(turn ? { turn } : {}) } },
    });
  }
}

/** The validated Orkestrator marker of a session; anything malformed reads as absent. */
export function readMarker(session: Pick<OpenCode2Session, "metadata">): OpenCode2SessionMarker {
  const raw = asRecord(session.metadata?.orkestrator);
  if (!raw) return {};
  const marker: OpenCode2SessionMarker = {};
  const base = readOpenCode2Rules(raw.base);
  if (base) marker.base = base;
  const reviewer = asRecord(raw.reviewer);
  if (reviewer?.version === METADATA_VERSION && isNativeAgentExecutionPolicy(reviewer.policy)) {
    marker.reviewer = { version: METADATA_VERSION, policy: reviewer.policy };
  }
  const turn = asRecord(raw.turn);
  if (
    turn?.version === METADATA_VERSION &&
    typeof turn.requestId === "string" &&
    typeof turn.settled === "boolean"
  ) {
    marker.turn = { version: METADATA_VERSION, requestId: turn.requestId, settled: turn.settled };
  }
  return marker;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
