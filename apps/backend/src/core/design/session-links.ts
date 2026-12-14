import { randomUUID } from "node:crypto";
import {
  DESIGN_LIMITS,
  type DesignSessionLink,
  type DesignSessionLinkStates,
  type DesignSessionResumeResult,
} from "@orkestrator/protocol/design-operations";
import { DesignError } from "./errors.js";
import { cloneRecord } from "./records.js";
import type { DesignService } from "./service.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("design");

/**
 * Canvas-to-conversation links. A link stores only the association (tab,
 * native session identity, platform, role, creation time, optional
 * checkpoint), never a transcript, credential or copy of native status.
 */

export type DesignSessionLinkInput = Omit<DesignSessionLink, "id" | "createdAt">;

/**
 * Reads the backend's durable native-session mapping for one link's tab.
 * `null` means the backend has none (tab teardown retires it). Implementations
 * read storage only: no bridge, no liveness route, so idle detachment is never
 * defeated.
 */
export type DesignNativeSessionLookup = (
  link: DesignSessionLink,
) => Promise<{ providerSessionId: string } | null>;

/**
 * Which of these closed links' recorded conversations the agent lists as
 * archived, by link id. Implementations ask only a bridge that is already
 * running and answer an empty set when none is or the read fails: "not
 * known" must never block the dialog or read as archived.
 */
export type DesignArchivedSessionLookup = (
  links: readonly DesignSessionLink[],
) => Promise<ReadonlySet<string>>;

export async function linkSession(
  design: DesignService,
  environmentId: string,
  canvasId: string,
  link: DesignSessionLinkInput,
  replaceId?: string,
  launchLinkId?: string,
): Promise<DesignSessionLink> {
  await design.initialize();
  return design.lane(canvasId, async () => {
    const { record, legacy } = await design.loadFor(canvasId, environmentId);
    const next = cloneRecord(record);
    // A lost launch acknowledgement may be retried after a resume moved the link.
    // Never overwrite a later association or resurrect the original tab.
    if (launchLinkId) {
      const linked = next.sessions.find((candidate) => candidate.id === launchLinkId);
      if (linked) return linked;
      if (next.sessions.some((candidate) => candidate.tabId === link.tabId))
        throw new DesignError("conflict", "Conversation already linked");
    }
    const existing = next.sessions.find((candidate) => candidate.tabId === link.tabId);
    if (existing) {
      Object.assign(existing, link);
    } else {
      if (replaceId)
        next.sessions = next.sessions.filter((candidate) => candidate.id !== replaceId);
      if (next.sessions.length >= DESIGN_LIMITS.sessionLinksPerCanvas)
        throw new DesignError(
          "capacity",
          "This design already links eight conversations; replace one",
          {
            retry: "review",
          },
        );
      next.sessions.push({
        ...link,
        id: launchLinkId ?? randomUUID().slice(0, 12),
        createdAt: design.iso(),
      });
    }
    next.statusVersion++;
    await design.commit(next, legacy, {
      revision: next.document.revision,
      kind: "status",
      statusVersion: next.statusVersion,
    });
    return next.sessions.find((candidate) => candidate.tabId === link.tabId)!;
  });
}

export async function unlinkSession(
  design: DesignService,
  environmentId: string,
  canvasId: string,
  linkId: string,
): Promise<void> {
  await design.initialize();
  await design.lane(canvasId, async () => {
    const { record, legacy } = await design.loadFor(canvasId, environmentId, {
      allowDeleted: true,
    });
    if (!record.sessions.some((candidate) => candidate.id === linkId)) return;
    const next = cloneRecord(record);
    next.sessions = next.sessions.filter((candidate) => candidate.id !== linkId);
    next.statusVersion++;
    await design.commit(next, legacy, {
      revision: next.document.revision,
      kind: "status",
      statusVersion: next.statusVersion,
    });
  });
}

/**
 * Report which links' tabs the backend maps to a native session, and which
 * closed links' conversations the agent has archived. Read only: a link's
 * session identity is recorded when its tab closes ({@link recordTabSession}),
 * the moment the tab id stops leading to the conversation.
 */
export async function sessionLinkStates(
  design: DesignService,
  environmentId: string,
  canvasId: string,
  lookup: DesignNativeSessionLookup,
  archived?: DesignArchivedSessionLookup,
): Promise<DesignSessionLinkStates> {
  await design.initialize();
  const { record } = await design.lane(canvasId, () => design.loadFor(canvasId, environmentId));
  const found = await Promise.all(record.sessions.map((link) => lookup(link)));
  // Only a closed link with a recorded session could be resumed, so only
  // those are worth asking about.
  const closed = record.sessions.filter((link, index) => !found[index] && link.sessionId?.trim());
  const archivedIds =
    archived && closed.length > 0
      ? await archived(closed).catch((error: unknown) => {
          log.warn("session-link.archived-read-failed", { error: formatLogError(error) });
          return new Set<string>();
        })
      : new Set<string>();
  return {
    sessions: record.sessions,
    states: record.sessions.map((link, index) => ({
      linkId: link.id,
      session: found[index] ? "retained" : "missing",
      ...(!found[index] && archivedIds.has(link.id) ? { archived: true } : {}),
    })),
  };
}

/** Reopens a link's conversation under a tab, through the native-agent session APIs. */
export interface DesignSessionResumer {
  /**
   * Resume `link.sessionId` as the native session of `tabId` and return the
   * live provider session now mapped to that tab. Throws when the provider no
   * longer has the conversation; it never starts a replacement. With
   * `restoreArchived` the conversation is unarchived first, and a refused
   * restore does not resume.
   */
  resume(
    link: DesignSessionLink,
    tabId: string,
    options?: { restoreArchived?: boolean },
  ): Promise<string>;
  /** The live provider session already mapped to `tabId`, if any. */
  mapped(link: DesignSessionLink, tabId: string): Promise<string | null>;
}

function resumeFailure(error: unknown): DesignError {
  if (error instanceof DesignError) return error;
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
  return /not found|missing/i.test(message)
    ? new DesignError("not-found", `The agent no longer has this conversation: ${message}`, {
        retry: "never",
      })
    : new DesignError("disconnected", `Could not reopen the conversation: ${message}`, {
        retry: "after-delay",
      });
}

/**
 * Serialize provider work per link across processes, leaving the canvas lane
 * available for edits and status reads. Re-read under the canvas lane before
 * committing so concurrent edits, unlinking and identity changes are preserved.
 */
export async function resumeSessionLink(
  design: DesignService,
  environmentId: string,
  canvasId: string,
  input: { linkId: string; expectedTabId: string; tabId: string; restoreArchived?: boolean },
  resumer: DesignSessionResumer,
): Promise<DesignSessionResumeResult> {
  await design.initialize();
  return design.lane(`resume-${canvasId}-${input.linkId}`, async () => {
    const read = () => design.lane(canvasId, () => design.loadFor(canvasId, environmentId));
    const { record } = await read();
    const current = record.sessions.find((candidate) => candidate.id === input.linkId);
    if (!current)
      throw new DesignError("not-found", "This conversation is no longer linked to the design");
    const stale = () =>
      new DesignError("conflict", "This conversation changed; refresh and try again", {
        retry: "after-refresh",
      });
    // A retained mapping is adopted in its existing tab, never resumed into a
    // second tab. This also recovers a successful claim whose UI tab failed.
    if (current.tabId === input.tabId) {
      const mapped = await resumer.mapped(current, input.tabId);
      if (!mapped) throw stale();
      return { link: current, providerSessionId: mapped };
    }
    if (current.tabId !== input.expectedTabId) throw stale();
    if (await resumer.mapped(current, current.tabId)) throw stale();
    if (!current.sessionId?.trim())
      throw new DesignError("invalid-input", "This conversation has no session to resume", {
        retry: "never",
      });
    let providerSessionId: string;
    try {
      providerSessionId = await resumer.resume(
        current,
        input.tabId,
        input.restoreArchived ? { restoreArchived: true } : undefined,
      );
    } catch (error) {
      throw resumeFailure(error);
    }
    return design.lane(canvasId, async () => {
      const { record: latest, legacy } = await design.loadFor(canvasId, environmentId);
      const observed = latest.sessions.find((candidate) => candidate.id === input.linkId);
      if (
        !observed ||
        observed.tabId !== current.tabId ||
        observed.sessionId !== current.sessionId ||
        observed.platform !== current.platform
      )
        throw stale();
      const next = cloneRecord(latest);
      const link = next.sessions.find((candidate) => candidate.id === input.linkId)!;
      link.tabId = input.tabId;
      next.statusVersion++;
      await design.commit(next, legacy, {
        revision: next.document.revision,
        kind: "status",
        statusVersion: next.statusVersion,
      });
      return { link, providerSessionId };
    });
  });
}

/**
 * Record a closing tab's native session on every link that points at it.
 *
 * Called by tab teardown just before it retires the tab's native-session
 * mapping: closing a tab keeps the conversation but not that mapping, so this
 * is the last moment the link's temporary tab reference can be turned into a
 * durable session identity. Best effort per canvas; returns how many links
 * changed.
 */
export async function recordTabSession(
  design: DesignService,
  input: { environmentId: string; tabId: string; platform: string; providerSessionId: string },
): Promise<number> {
  await design.initialize();
  if (!input.providerSessionId.trim()) return 0;
  await design.refreshLibrary();
  let recorded = 0;
  for (const summary of Array.from(design.library.entries.values())) {
    if (
      summary.environmentId !== input.environmentId ||
      (summary.state !== "live" && summary.state !== "deleted")
    )
      continue;
    await design
      .lane(summary.id, async () => {
        const { record, legacy } = await design.loadFor(summary.id, input.environmentId, {
          allowDeleted: true,
        });
        const index = record.sessions.findIndex((link) => link.tabId === input.tabId);
        if (index < 0) return;
        const existing = record.sessions[index]!;
        // A saved identity is authoritative. Only a provisional, unsent link
        // may change platform to match the tab's actual first-send provider.
        if (existing.sessionId) return;
        const next = cloneRecord(record);
        next.sessions[index]!.sessionId = input.providerSessionId;
        next.sessions[index]!.platform = input.platform;
        next.statusVersion++;
        await design.commit(next, legacy, {
          revision: next.document.revision,
          kind: "status",
          statusVersion: next.statusVersion,
        });
        recorded++;
      })
      .catch((error: unknown) => {
        // One unreadable canvas must not keep the others, or the close, waiting.
        log.warn("session-link.record-failed", {
          code: (error as { failure?: { code?: string } })?.failure?.code ?? "error",
          error: formatLogError(error, { message: false }),
        });
      });
  }
  return recorded;
}
