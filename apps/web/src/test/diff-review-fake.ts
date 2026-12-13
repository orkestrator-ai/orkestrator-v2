import type {
  ReviewMutation,
  ReviewSnapshot,
  GitApi,
} from "@orkestrator/protocol/contract/domains/git";
type Args = Record<string, unknown> | undefined;

const CONFLICT = "The review changed. Check the latest comments before trying again.";

/**
 * A review backend with the owning node's preconditions: the installation,
 * the review revision and each comment's revision must match, as in
 * `apps/backend/src/core/commands/diff-review.ts`, so web tests can lose a
 * conflict. `remote` applies another client's write.
 */
export function reviewBackend(
  onSend: (args: Args) => unknown,
  options: { onUpdate?: (args: Args) => unknown } = {},
) {
  let snapshot: ReviewSnapshot = {
    installationId: "fixture",
    revision: 0,
    comments: [],
    delivery: null,
  };
  const apply = (m: ReviewMutation, expectedRevision: number): ReviewSnapshot => {
    const old = snapshot.comments.find((c) => c.id === m.id);
    if (expectedRevision !== snapshot.revision) throw new Error(CONFLICT);
    if (m.kind === "add" ? old : !old || old.revision !== m.revision) throw new Error(CONFLICT);
    const comments =
      m.kind === "add"
        ? [
            ...snapshot.comments,
            {
              ...m,
              createdAt: 0,
              revision: (snapshot.delivery?.items.find((i) => i.id === m.id)?.revision ?? 0) + 1,
            },
          ]
        : m.kind === "edit"
          ? snapshot.comments.map((c) =>
              c.id === m.id ? { ...c, body: m.body, revision: c.revision + 1 } : c,
            )
          : snapshot.comments.filter((c) => c.id !== m.id);
    return { ...snapshot, comments, revision: snapshot.revision + 1 };
  };
  const commands = {
    changes_get_review: (args: Args) =>
      args?.knownInstallationId === snapshot.installationId &&
      args?.knownRevision === snapshot.revision
        ? null
        : snapshot,
    changes_update_review: async (args: Args) => {
      await options.onUpdate?.(args);
      if (args!.installationId !== snapshot.installationId)
        throw new Error("Review belongs to another node");
      return (snapshot = apply(args!.mutation as ReviewMutation, args!.expectedRevision as number));
    },
    changes_send_review: async (args: Args) => {
      const { requestId, tabId, items, expectedRevision } = args as Parameters<
        GitApi["changes_send_review"]
      >[0];
      if (
        expectedRevision !== snapshot.revision ||
        items.some(
          (i) => !snapshot.comments.some((c) => c.id === i.id && c.revision === i.revision),
        )
      )
        throw new Error(CONFLICT);
      await onSend(args);
      return (snapshot = {
        ...snapshot,
        comments: snapshot.comments.filter(
          (c) => !items.some((i) => i.id === c.id && i.revision === c.revision),
        ),
        revision: snapshot.revision + 2,
        delivery: {
          state: "succeeded",
          stage: "queued",
          revision: 2,
          operationId: "fixture",
          action: "none",
          requestId,
          items,
          tabId,
          error: null,
        },
      });
    },
  };
  return {
    commands,
    /** Another client's write, made against the latest revision. */
    remote(mutation: ReviewMutation) {
      return (snapshot = apply(mutation, snapshot.revision));
    },
    /** The node re-minted its identity; comments are adopted. */
    remint(installationId: string) {
      snapshot = { ...snapshot, installationId, revision: snapshot.revision + 1, delivery: null };
    },
    current: () => snapshot,
  };
}

/** The review commands alone, for a handler table. */
export function reviewCommands(onSend: (args: Args) => unknown) {
  return reviewBackend(onSend).commands;
}
