import type {
  ReviewMutation,
  ReviewSnapshot,
  GitApi,
} from "@orkestrator/protocol/contract/domains/git";
type Args = Record<string, unknown> | undefined;
export function reviewCommands(onSend: (args: Args) => unknown) {
  let snapshot: ReviewSnapshot = {
    installationId: "fixture",
    revision: 0,
    comments: [],
    delivery: null,
  };
  return {
    changes_get_review: () => snapshot,
    changes_update_review: (args: Args) => {
      const m = args!.mutation as ReviewMutation;
      const comments =
        m.kind === "add"
          ? [...snapshot.comments, { ...m, createdAt: 0, revision: 1 }]
          : m.kind === "edit"
            ? snapshot.comments.map((c) =>
                c.id === m.id ? { ...c, body: m.body, revision: c.revision + 1 } : c,
              )
            : snapshot.comments.filter((c) => c.id !== m.id);
      return (snapshot = { ...snapshot, comments, revision: snapshot.revision + 1 });
    },
    changes_send_review: async (args: Args) => {
      const { requestId, tabId, items } = args as Parameters<GitApi["changes_send_review"]>[0];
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
}
