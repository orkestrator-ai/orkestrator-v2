import { operationStatus } from "../public-api/operation-ledger.js";
import { isRecordedProcessAlive, processStartIdentity } from "../process-identity.js";
import { isNativeAgentTabData } from "@orkestrator/protocol/native-agent";
import { createHash, randomUUID } from "node:crypto";
import {
  buildDiffCommentRequest,
  environmentChangeResourceKey,
  parseChangeResourceKey,
  MAX_DIFF_COMMENT_REQUEST_CHARACTERS,
  type DiffFileSide,
} from "@orkestrator/protocol/change-resources";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import type {
  ReviewComment,
  ReviewSnapshot,
  sendDiffReviewCommand,
  updateDiffReviewCommand,
} from "@orkestrator/protocol/contract/domains/git";
import { paneLayoutLeaves, type ReviewRow } from "../storage/index.js";
import type { CommandContext } from "./context.js";
import { resetAgentMailBudget } from "./registry-mail.js";

type Send = ArgsOf<typeof sendDiffReviewCommand>;
type Update = ArgsOf<typeof updateDiffReviewCommand>;
const conflict = "The review changed. Check the latest comments before trying again.";
function check(value: string, max = 512) {
  if (!value.trim() || value.length > max || value.includes("\0"))
    throw new Error("Invalid review field");
}
function project({ installationId, revision, comments, delivery }: ReviewRow): ReviewSnapshot {
  return {
    installationId,
    revision,
    comments,
    delivery: delivery
      ? {
          ...operationStatus(delivery),
          requestId: delivery.requestId,
          tabId: delivery.tabId,
          items: delivery.items,
          action: delivery.action,
          error: delivery.error,
        }
      : null,
  };
}
/** Deliveries this process is still preparing. A running receipt outside
 * this set has no executor here: a failed terminal write or a dead owner. */
const preparing = new Set<string>();
function interrupted(row: ReviewRow, generation: string) {
  const delivery = row.delivery;
  if (delivery?.state !== "running" || preparing.has(delivery.operationId)) return false;
  // This process owns it but is not preparing it, so nothing will finish it.
  if (row.generation === generation || row.ownerPid === process.pid) return true;
  return !row.ownerPid || !isRecordedProcessAlive(row.ownerPid, row.ownerStart ?? null);
}
async function owner({ storage }: CommandContext, id: string, expected?: string) {
  check(id);
  const { instanceId } = await storage.previewServices.getPreviewBackendIdentity();
  if (expected !== undefined && expected !== instanceId)
    throw new Error("Review belongs to another node");
  const environment = await storage.getEnvironment(id);
  if (!environment || environment.deletionRequestedAt) throw new Error("Environment unavailable");
  const initial: ReviewRow = {
    installationId: instanceId,
    revision: 0,
    comments: [],
    delivery: null,
  };
  const reviews = storage.diffReviews;
  const generation = storage.getResourceGeneration();
  const row = reviews.read(id) ?? initial;
  // The row lives in this node's own database, so a different identity means
  // this node re-minted its identity (a moved or copied data directory).
  // Adopt the comments under the current identity. The receipt belongs to
  // the old identity: drop it, which also makes an old in-flight publish
  // fail its receipt check and roll back.
  if (row.installationId !== instanceId) {
    await reviews.update(id, (current) => {
      if (!current || current.installationId === instanceId) return current ?? initial;
      return {
        installationId: instanceId,
        revision: current.revision + 1,
        comments: current.comments,
        delivery: null,
      };
    });
  }
  // The queue and receipt commit together. A delivery with no executor has
  // no published message. Fence its commit before allowing retry.
  else if (interrupted(row, generation)) {
    await reviews.update(id, (current) => {
      if (!current || !interrupted(current, generation)) return current ?? initial;
      return {
        ...current,
        revision: current.revision + 1,
        delivery: {
          ...current.delivery!,
          state: "interrupted",
          revision: 2,
          stage: "interrupted",
          action: "retry",
          error: "Delivery was interrupted. Review and retry.",
        },
      };
    });
  }
  return { reviews, initial, generation };
}
export async function getReview(context: CommandContext, id: string) {
  const { reviews, initial } = await owner(context, id);
  return project(reviews.read(id) ?? initial);
}
/** `changes_get_review`: null when the caller already holds this revision. */
export async function getReviewIfChanged(
  context: CommandContext,
  args: { environmentId: string; knownInstallationId?: string; knownRevision?: number },
) {
  const snapshot = await getReview(context, args.environmentId);
  return snapshot.installationId === args.knownInstallationId &&
    snapshot.revision === args.knownRevision
    ? null
    : snapshot;
}
export async function updateReview(context: CommandContext, args: Update) {
  const { environmentId: id, mutation: m } = args;
  const { reviews, initial } = await owner(context, id, args.installationId);
  check(m.id, 128);
  if (m.kind !== "remove") check(m.body, 4000);
  if (m.kind === "add") {
    const a = m.anchor;
    check(a.path, 4096);
    check(a.pathId, 8192);
    check(a.diffIdentityId);
    check(a.measurementId);
    if (
      a.hunkHeader.length > 4096 ||
      (a.contentKey?.length ?? 0) > 1024 ||
      (a.resourceKey?.length ?? 0) > 1024 ||
      a.excerpt.length > 20 ||
      a.excerpt.some((l) => l.text.length > 301)
    )
      throw new Error("Invalid review excerpt");
    if (a.source === "live") {
      const parts = parseChangeResourceKey(a.resourceKey ?? environmentChangeResourceKey(id));
      if (
        parts?.ownerKind !== "environment" ||
        parts.ownerId !== id ||
        parts.selector !== "live" ||
        parts.scope !== a.scope
      )
        throw new Error("Invalid review resource");
    }
  }
  return project(
    await reviews.update(id, (row = initial) => {
      const old = row.comments.find((c) => c.id === m.id);
      let comments: readonly ReviewComment[];
      if (m.kind === "add") {
        if (old || row.comments.length >= 100 || row.revision !== args.expectedRevision)
          throw new Error(conflict);
        comments = [
          ...row.comments,
          {
            id: m.id,
            anchor: m.anchor,
            body: m.body,
            createdAt: Date.now(),
            // Saving an editor left open across settlement creates a new revision.
            // Never make an old acknowledgement match this new text.
            revision: (row.delivery?.items.find((i) => i.id === m.id)?.revision ?? 0) + 1,
          },
        ];
      } else {
        if (!old || old.revision !== m.revision || row.revision !== args.expectedRevision)
          throw new Error(conflict);
        comments =
          m.kind === "remove"
            ? row.comments.filter((c) => c !== old)
            : row.comments.map((c) =>
                c === old ? { ...c, body: m.body, revision: c.revision + 1 } : c,
              );
      }
      return { ...row, comments, revision: row.revision + 1 };
    }),
  );
}
function side(s: DiffFileSide) {
  return s.state === "present" ? `blob:${s.blobId}` : s.state === "absent" ? "absent" : null;
}
async function request(context: CommandContext, id: string, comments: ReviewComment[]) {
  const tracking = context.runtime.changeTracking;
  const paths = new Map<string, string | null>();
  const resources = new Set<string>();
  const items = [];
  for (const comment of comments) {
    const a = comment.anchor;
    let freshness: "unknown" | "outdated" | "current" = "current";
    if (a.source === "live") {
      const resourceKey = a.resourceKey ?? environmentChangeResourceKey(id);
      const key = JSON.stringify([resourceKey, a.pathId]);
      if (!paths.has(key)) {
        paths.set(key, null);
        try {
          if (tracking) {
            if (!resources.has(resourceKey)) {
              await tracking.ensureResource(resourceKey);
              resources.add(resourceKey);
            }
            const result = await tracking.diffBodies.resolveLiveDetail({
              resourceKey,
              pathId: a.pathId,
            });
            if (result.kind === "identity" && result.identity.kind === "file") {
              const before = side(result.identity.before),
                after = side(result.identity.after);
              if (before && after) paths.set(key, `${before}|${after}`);
            } else if (
              result.kind === "error" &&
              result.error.reasonKey === "changes.reason.empty-index-scope"
            )
              paths.set(key, "empty");
          }
        } catch {
          /* Unavailable evidence must never be called current. */
        }
      }
      const current = paths.get(key);
      freshness =
        !current || !a.contentKey ? "unknown" : current === a.contentKey ? "current" : "outdated";
    }
    items.push({ comment, freshness });
  }
  return buildDiffCommentRequest(items);
}
export async function sendReview(context: CommandContext, args: Send) {
  const { environmentId: id, items, tabId, platform, sessionId, requestId } = args;
  check(tabId);
  check(sessionId);
  check(requestId, 128);
  if (!items.length || items.length > 100 || new Set(items.map((i) => i.id)).size !== items.length)
    throw new Error(conflict);
  const { reviews, generation } = await owner(context, id, args.installationId);
  for (const item of items) check(item.id, 128);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([id, tabId, platform, sessionId, items.map((i) => [i.id, i.revision])]))
    .digest("hex");
  const operationId = randomUUID();
  // Registered before admission commits, so a concurrent read never fences
  // a delivery this process is about to prepare.
  preparing.add(operationId);
  try {
    return await deliver(context, args, reviews, generation, fingerprint, operationId);
  } finally {
    preparing.delete(operationId);
  }
}
async function deliver(
  context: CommandContext,
  args: Send,
  reviews: CommandContext["storage"]["diffReviews"],
  generation: string,
  fingerprint: string,
  operationId: string,
) {
  const { environmentId: id, items, tabId, platform, sessionId, requestId } = args;
  const admitted = await reviews.update(id, (row) => {
    if (!row) throw new Error(conflict);
    if (row.delivery?.requestId === requestId) {
      if (row.fingerprint !== fingerprint) throw new Error(conflict);
      if (row.delivery.action !== "retry" || args.expectedRevision !== row.revision) return row;
    }
    if (
      row.delivery?.state === "running" ||
      row.revision !== args.expectedRevision ||
      items.some((i) => !row.comments.some((c) => c.id === i.id && c.revision === i.revision))
    )
      throw new Error(conflict);
    return {
      ...row,
      generation,
      ownerPid: process.pid,
      ownerStart: processStartIdentity(process.pid),
      fingerprint,
      revision: row.revision + 1,
      delivery: {
        operationId,
        requestId,
        items,
        tabId,
        stage: "checking",
        revision: 1,
        state: "running",
        error: null,
        action: "refresh",
      },
    };
  });
  if (admitted.delivery?.operationId !== operationId) return project(admitted);
  const selected = items.map((i) => admitted.comments.find((c) => c.id === i.id)!);
  const logicalKey = `env-${id}:${tabId}`;
  const key = platform + "\0" + logicalKey;
  let error = "Could not queue the correction. Check the destination and retry.";
  try {
    const text = await request(context, id, selected);
    if (text.length > MAX_DIFF_COMMENT_REQUEST_CHARACTERS) {
      error = "Send fewer comments at a time.";
      throw new Error(error);
    }
    const layout = await context.storage.getPaneLayout(id);
    const tab = paneLayoutLeaves(layout?.root)
      .flatMap((l) => l.tabs)
      .find((t) => t.id === tabId);
    if (
      !tab ||
      tab.type !== "agent-native" ||
      tab.isReviewTab ||
      !isNativeAgentTabData(tab.nativeAgentData) ||
      tab.nativeAgentData.environmentId !== id ||
      tab.nativeAgentData.platform !== platform ||
      // An unbound tab is not a started conversation.
      tab.nativeAgentData.sessionId !== sessionId
    ) {
      error = "The destination conversation changed. Choose a started agent chat and try again.";
      throw new Error(error);
    }
    const messageId = "diff-comments:" + operationId;
    const result = await reviews.publish(
      id,
      key,
      {
        id: messageId,
        requestId: messageId,
        text,
        preserveSessionMode: true,
        // A person wrote these comments and sent them, so the turn is theirs.
        fromPerson: true,
        requireProviderSessionId: sessionId,
      },
      (row) => {
        if (row?.delivery?.operationId !== operationId || row.delivery.state !== "running")
          throw new Error(conflict);
        return {
          ...row,
          revision: row.revision + 1,
          comments: row.comments.filter(
            (c) => !items.some((i) => i.id === c.id && i.revision === c.revision),
          ),
          delivery: {
            ...row.delivery,
            state: "succeeded",
            stage: "queued",
            action: "none",
            revision: 2,
          },
        };
      },
    );
    await resetAgentMailBudget(context, id, logicalKey);
    context.nativeAgents?.notifyPromptQueueChanged?.(key);
    return project(result);
  } catch {
    // If this write fails the receipt stays running with no executor. The
    // next read fences it (see `interrupted`) so the review can be retried.
    return project(
      await reviews.update(id, (row) => {
        if (!row) throw new Error(conflict);
        if (row.delivery?.operationId !== operationId || row.delivery.state !== "running")
          return row;
        return {
          ...row,
          revision: row.revision + 1,
          delivery: {
            ...row.delivery,
            state: "failed",
            stage: "rejected",
            action: "retry",
            error,
            revision: 2,
          },
        };
      }),
    );
  }
}
