import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
  type Mock,
} from "bun:test";
import { invoke } from "@/lib/native/backend";
import { reviewBackend } from "@/test/diff-review-fake";
import { appCommandStore } from "@/test/app-command-store";
import {
  MAX_DIFF_COMMENT_BODY,
  MAX_DIFF_COMMENT_EXCERPT_LINES,
  MAX_DIFF_COMMENT_LINE_CHARACTERS,
  MAX_DIFF_COMMENTS_PER_ENVIRONMENT,
  diffCommentsStore,
  environmentDiffComments,
  diffCommentFreshness,
  type DiffCommentAnchor,
} from "./diffCommentsStore";

const ENV = "env-1";

function anchor(overrides: Partial<DiffCommentAnchor> = {}): DiffCommentAnchor {
  return {
    source: "live",
    diffIdentityId: "diff-1",
    measurementId: "m-1",
    scope: "environment-net",
    pathId: "p:src/app.ts",
    path: "src/app.ts",
    contentKey: "blob:a|blob:b",
    kind: "line",
    side: "new",
    line: 4,
    hunkHeader: "@@ -1,3 +1,4 @@",
    excerpt: [{ type: "add", text: "const x = 1;", oldLine: null, newLine: 4 }],
    excerptTruncated: false,
    ...overrides,
  };
}

const store = () => appCommandStore(diffCommentsStore);
const env = () => environmentDiffComments(store().getState(), ENV);

const invokeMock = invoke as unknown as Mock<
  (name: string, args?: Record<string, unknown>) => Promise<unknown>
>;
afterAll(() => {
  invokeMock.mockImplementation(async () => undefined);
});
afterEach(async () => {
  for (const id of [ENV, "env-2"]) {
    await store().getState().review(id).settled();
    store().getState().clearEnvironment(id);
  }
});
let fixtures = new Map<string, ReturnType<typeof reviewBackend>>();
/** Holds the next review writes until released, when set. */
let gate: Promise<void> | null = null;
let sends = 0;
function backend(id = ENV) {
  let commands = fixtures.get(id);
  if (!commands) {
    commands = reviewBackend(
      () => {
        sends++;
      },
      { onUpdate: () => gate },
    );
    fixtures.set(id, commands);
  }
  return commands;
}
beforeEach(() => {
  fixtures = new Map();
  gate = null;
  sends = 0;
  invokeMock.mockImplementation(async (name, args) => {
    const { commands } = backend(String(args?.environmentId));
    return (commands[name as keyof typeof commands] as (a: unknown) => unknown)(args);
  });
  store().setState({ environments: new Map() });
});
const review = () => store().getState().review(ENV);
/** Read the owning node once, as the tray's polling does, and install it. */
async function refresh() {
  await review().settled();
  const stop = review().observe();
  await review().settled();
  stop();
}
const drafts = () => Array.from(env().newDrafts.values(), (draft) => draft.body).sort();

describe("diffCommentsStore", () => {
  test("adds, edits and removes comments, bumping the revision on each edit", () => {
    const id = store().getState().addComment(ENV, anchor(), "  Handle null here.  ");
    expect(id).not.toBeNull();
    expect(env().comments).toHaveLength(1);
    expect(env().comments[0]).toMatchObject({
      body: "Handle null here.",
      revision: 1,
      selected: true,
    });

    store().getState().editComment(ENV, id!, "Handle undefined too.");
    expect(env().comments[0]).toMatchObject({ body: "Handle undefined too.", revision: 2 });
    // The same text is not an edit.
    store().getState().editComment(ENV, id!, "Handle undefined too.");
    expect(env().comments[0]!.revision).toBe(2);
    // A blank edit is ignored rather than erasing the comment.
    store().getState().editComment(ENV, id!, "   ");
    expect(env().comments[0]!.body).toBe("Handle undefined too.");

    store().getState().removeComment(ENV, id!);
    expect(env().comments).toHaveLength(0);
  });

  test("refuses blank comments and bounds bodies, excerpts and the count", () => {
    expect(store().getState().addComment(ENV, anchor(), "   ")).toBeNull();

    const long = "x".repeat(MAX_DIFF_COMMENT_BODY + 50);
    const longLine = "y".repeat(MAX_DIFF_COMMENT_LINE_CHARACTERS + 50);
    const excerpt = Array.from({ length: MAX_DIFF_COMMENT_EXCERPT_LINES + 5 }, (_, index) => ({
      type: "context" as const,
      text: longLine,
      oldLine: index + 1,
      newLine: index + 1,
    }));
    store()
      .getState()
      .addComment(ENV, anchor({ kind: "hunk", line: null, excerpt }), long);
    const [comment] = env().comments;
    expect(comment!.body).toHaveLength(MAX_DIFF_COMMENT_BODY);
    expect(comment!.anchor.excerpt).toHaveLength(MAX_DIFF_COMMENT_EXCERPT_LINES);
    expect(comment!.anchor.excerptTruncated).toBe(true);
    expect(comment!.anchor.excerpt[0]!.text).toHaveLength(MAX_DIFF_COMMENT_LINE_CHARACTERS + 1);

    for (let index = 1; index < MAX_DIFF_COMMENTS_PER_ENVIRONMENT; index++) {
      store().getState().addComment(ENV, anchor(), `comment ${index}`);
    }
    expect(env().comments).toHaveLength(MAX_DIFF_COMMENTS_PER_ENVIRONMENT);
    expect(store().getState().addComment(ENV, anchor(), "one too many")).toBeNull();
  });

  test("keeps environments apart", () => {
    store().getState().addComment(ENV, anchor(), "first");
    store().getState().addComment("env-2", anchor(), "second");
    expect(env().comments.map((comment) => comment.body)).toEqual(["first"]);
    expect(
      environmentDiffComments(store().getState(), "env-2").comments.map((comment) => comment.body),
    ).toEqual(["second"]);
  });

  test("a completed send removes only comments still at the revision it carried", () => {
    const state = () => store().getState();
    const ids = ["one", "two", "three", "four", "five"].map((body) =>
      state().addComment(ENV, anchor(), body)!,
    );
    const items = env().comments.map((comment) => ({ id: comment.id, revision: comment.revision }));
    expect(state().beginSend(ENV, { requestId: "req-1", tabId: "tab-1", items })).toBe(true);
    // Only one send at a time.
    expect(state().beginSend(ENV, { requestId: "req-2", tabId: "tab-1", items })).toBe(false);

    // While the send is in flight: one comment is edited and another is added.
    state().editComment(ENV, ids[2]!, "three, reworded");
    const added = state().addComment(ENV, anchor(), "six");

    expect(state().completeSend(ENV, "req-1")).toEqual({ sent: 5, kept: 1 });
    expect(env().comments.map((comment) => comment.body)).toEqual(["three, reworded", "six"]);
    expect(env().comments.map((comment) => comment.id)).toEqual([ids[2]!, added!]);
    expect(env().sending).toBeNull();
    expect(env().destinationTabId).toBe("tab-1");
  });

  test("a failed send keeps every comment and records why", () => {
    store().getState().addComment(ENV, anchor(), "one");
    const items = env().comments.map((comment) => ({ id: comment.id, revision: comment.revision }));
    store().getState().beginSend(ENV, { requestId: "req-1", tabId: "tab-1", items });
    // A settlement for another request is ignored.
    store().getState().failSend(ENV, "req-other", "nope");
    expect(env().sending?.requestId).toBe("req-1");

    store().getState().failSend(ENV, "req-1", "Environment is stopped");
    expect(env().comments).toHaveLength(1);
    expect(env().sending).toBeNull();
    expect(env().lastError).toBe("Environment is stopped");
    expect(store().getState().completeSend(ENV, "req-1")).toEqual({ sent: 0, kept: 0 });
  });

  test("a live comment is outdated once the view shows other content for its path", () => {
    store().getState().addComment(ENV, anchor(), "live");
    store()
      .getState()
      .addComment(ENV, anchor({ source: "historical", contentKey: null }), "past");
    const [live, past] = env().comments;
    expect(diffCommentFreshness(env(), live!)).toBe("unknown");

    store().getState().observeLiveContent(ENV, "p:src/app.ts", "blob:a|blob:b");
    expect(diffCommentFreshness(env(), live!)).toBe("current");

    store().getState().observeLiveContent(ENV, "p:src/app.ts", "blob:a|blob:c");
    expect(diffCommentFreshness(env(), live!)).toBe("outdated");
    // A historical identity never changes, so it is never outdated.
    expect(diffCommentFreshness(env(), past!)).toBe("current");
  });

  test("live observations evict only environments without pending review work", () => {
    const id = store().getState().addComment(ENV, anchor({}), "In flight")!;
    store()
      .getState()
      .beginSend(ENV, { requestId: "req", tabId: "tab", items: [{ id, revision: 1 }] });
    for (let index = 0; index < 60; index++) {
      store().getState().observeLiveContent(`other-${index}`, "path", "content");
    }
    expect(env().comments[0]?.id).toBe(id);
    expect(env().sending?.items).toEqual([{ id, revision: 1 }]);
    expect(store().getState().environments.size).toBeLessThanOrEqual(50);
    expect(store().getState().completeSend(ENV, "req")).toEqual({ sent: 1, kept: 0 });
  });

  test("selects comments one at a time or all together", () => {
    const first = store().getState().addComment(ENV, anchor(), "one")!;
    store().getState().addComment(ENV, anchor(), "two");
    store().getState().setSelected(ENV, first, false);
    expect(env().comments.map((comment) => comment.selected)).toEqual([false, true]);
    store().getState().setAllSelected(ENV, true);
    expect(env().comments.map((comment) => comment.selected)).toEqual([true, true]);
  });

  test("a lost conflict refuses the edit and send queued behind it and keeps both texts", async () => {
    const id = store().getState().addComment(ENV, anchor(), "original")!;
    await review().settled();
    const release = Promise.withResolvers<void>();
    gate = release.promise;
    store().getState().editComment(ENV, id, "A first");
    // Another client wins revision 1 while A's write is held.
    gate = null;
    backend().remote({ kind: "edit", id, revision: 1, body: "B wins" });
    store().getState().editComment(ENV, id, "A second");
    const sending = review().send(
      {
        requestId: "request",
        tabId: "tab",
        platform: "claude",
        sessionId: "session",
        items: [{ id, revision: 3 }],
      },
      () => {},
      new Map([[id, "A second"]]),
    );
    release.resolve();
    await expect(sending).rejects.toThrow("The review changed");
    await review().settled();
    expect(sends).toBe(0);
    expect(backend().current().comments).toMatchObject([{ id, revision: 2, body: "B wins" }]);
    expect(env().comments).toMatchObject([{ id, body: "B wins" }]);
    expect(drafts()).toEqual(["A first", "A second"]);
  });

  test("a send whose text differs from the node's is refused", async () => {
    const id = store().getState().addComment(ENV, anchor(), "original")!;
    await review().settled();
    backend().remote({ kind: "edit", id, revision: 1, body: "elsewhere" });
    await refresh();
    const items = [{ id, revision: 2 }];
    await expect(
      review().send(
        { requestId: "r", tabId: "t", platform: "claude", sessionId: "s", items },
        () => {},
        new Map([[id, "what this client showed"]]),
      ),
    ).rejects.toThrow("The review changed");
    expect(sends).toBe(0);
  });

  test("recovered drafts and an editor overtaken by a remote edit keep separate texts", async () => {
    const id = store().getState().addComment(ENV, anchor(), "original")!;
    await review().settled();
    backend().remote({ kind: "edit", id, revision: 1, body: "B1" });
    store().getState().editComment(ENV, id, "A edit");
    await review().settled();
    expect(env().comments).toMatchObject([{ id, body: "B1" }]);
    store().getState().setEditDraft(ENV, id, "A unsaved");
    backend().remote({ kind: "edit", id, revision: 2, body: "B2" });
    await refresh();
    expect(env().comments).toMatchObject([{ id, body: "B2" }]);
    expect(drafts()).toEqual(["A edit", "A unsaved"]);
  });

  test("a comment removed elsewhere under an open editor becomes a draft, not a recreation", async () => {
    const id = store().getState().addComment(ENV, anchor(), "original")!;
    await review().settled();
    store().getState().setEditDraft(ENV, id, "mid edit");
    backend().remote({ kind: "remove", id, revision: 1 });
    await refresh();
    expect(env().comments).toHaveLength(0);
    expect(drafts()).toEqual(["mid edit"]);
    expect(backend().current().comments).toHaveLength(0);
  });

  test("a delivered comment under an open editor stays in place, before later comments", async () => {
    const state = store().getState();
    const a = state.addComment(ENV, anchor(), "a")!;
    const b = state.addComment(ENV, anchor(), "b")!;
    const c = state.addComment(ENV, anchor(), "c")!;
    await review().settled();
    state.setEditDraft(ENV, b, "b, still editing");
    // Another client delivers a and b; c stays.
    await review().send(
      {
        requestId: "elsewhere",
        tabId: "tab",
        platform: "claude",
        sessionId: "session",
        items: [
          { id: a, revision: 1 },
          { id: b, revision: 1 },
        ],
      },
      () => {},
    );
    await refresh();
    expect(env().comments.map((comment) => [comment.id, !!comment.sentWhileEditing])).toEqual([
      [b, true],
      [c, false],
    ]);
    expect(env().newDrafts.size).toBe(0);
  });

  test("a re-minted node identity refuses queued writes once, then accepts new ones", async () => {
    const id = store().getState().addComment(ENV, anchor(), "original")!;
    await review().settled();
    backend().remint("fixture-2");
    store().getState().editComment(ENV, id, "against the old identity");
    await review().settled();
    expect(drafts()).toEqual(["against the old identity"]);
    expect(env().comments).toMatchObject([{ id, body: "original" }]);
    store().getState().editComment(ENV, id, "against the new identity");
    await review().settled();
    expect(backend().current()).toMatchObject({
      installationId: "fixture-2",
      comments: [{ id, body: "against the new identity" }],
    });
  });

  test("observing polls the node and stops when released", async () => {
    const interval = spyOn(globalThis, "setInterval");
    const clear = spyOn(globalThis, "clearInterval");
    try {
      store().getState().addComment(ENV, anchor(), "original");
      await review().settled();
      const reads = () =>
        invokeMock.mock.calls.filter(([name]) => name === "changes_get_review").length;
      const before = reads();
      const stop = review().observe();
      await review().settled();
      expect(reads()).toBe(before + 1);
      const poll = interval.mock.calls.at(-1)![0] as () => void;
      backend().remote({
        kind: "edit",
        id: env().comments[0]!.id,
        revision: 1,
        body: "polled",
      });
      poll();
      await review().settled();
      expect(env().comments[0]?.body).toBe("polled");
      const timer = interval.mock.results.at(-1)!.value;
      stop();
      expect(clear).toHaveBeenCalledWith(timer);
    } finally {
      interval.mockRestore();
      clear.mockRestore();
    }
  });
});
