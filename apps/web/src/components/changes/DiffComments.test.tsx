import { reviewCommands } from "@/test/diff-review-fake";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
  type Mock,
} from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { exactCount, type ChangeMeasurement } from "@orkestrator/protocol/change-measurements";
import {
  environmentChangeResourceKey,
  type ChangeDiffFileBody,
  type ChangeDiffLine,
  type ChangesGetDiffResult,
  type DiffIdentity,
} from "@orkestrator/protocol/change-resources";
import { invoke } from "@/lib/native/backend";
import * as utils from "@/lib/utils";
import { resetChangeSubscriptionsForTests } from "@/lib/changes/subscriptions";
import { changeProjectionStore } from "@/stores/changeProjectionStore";
import {
  diffCommentsStore,
  environmentDiffComments,
  MAX_DIFF_COMMENTS_PER_ENVIRONMENT,
} from "@/stores/diffCommentsStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { ChangeDiffTarget, TabInfo } from "@/types/paneLayout";
import { DiffViewerTab } from "@/components/terminal/DiffViewerTab";
import {
  mockToastError,
  mockToastInfo,
  mockToastSuccess,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";

type InvokeArgs = Record<string, unknown> | undefined;
type CommandHandler = (args: InvokeArgs) => unknown;

const invokeMock = invoke as unknown as Mock<
  (command: string, args?: InvokeArgs) => Promise<unknown>
>;
let handlers: Record<string, CommandHandler> = {};

const ENV = "env-1";
const originalMatchMedia = window.matchMedia;

function measurement(): ChangeMeasurement {
  return {
    schemaVersion: 1,
    measurementId: "m-1",
    worktreeId: "wt-1",
    worktreeIncarnation: "inc-1",
    scope: "environment-net",
    logicalOwner: {},
    baselineVersion: null,
    beforeSnapshotId: "snap-a",
    afterSnapshotId: "snap-b",
    evidenceRefs: [],
    capabilityRevision: null,
    origin: "captured-endpoints",
    algorithmPolicyId: "raw-lines-v1",
    representationPolicyId: "raw-bytes-v1",
    execution: "not-applicable",
    executionOccurrence: "not-applicable",
    effectClaim: "workspace-observed",
    finality: "final",
    consistency: "stable-observation",
    boundary: { before: "fresh-before", after: "after-terminal" },
    attribution: { basis: "workspace-observation", writerIsolation: "unknown", overlap: "unknown" },
    completeness: { files: "complete", reasons: [], omittedFileCount: 0 },
    totals: { additions: exactCount(3), deletions: exactCount(1), changedFiles: 1 },
    diffIdentityId: null,
    createdAt: "2026-10-20T00:00:00.000Z",
    supersedesMeasurementId: null,
  };
}

function fileIdentity(id: string, afterBlob: string): DiffIdentity {
  return {
    id,
    worktreeId: "wt-1",
    worktreeIncarnation: "inc-1",
    scope: "environment-net",
    measurementId: `m-${id}`,
    algorithmPolicyId: "raw-lines-v1",
    representationPolicyId: "raw-bytes-v1",
    rendererPolicyId: "hunks-v1",
    whitespacePolicy: "preserve",
    kind: "file",
    before: { state: "present", snapshotId: "snap-a", pathId: "p:src/app.ts", blobId: "blob-a" },
    after: { state: "present", snapshotId: "snap-b", pathId: "p:src/app.ts", blobId: afterBlob },
    basePathDisplay: "src/app.ts",
    targetPathDisplay: "src/app.ts",
  };
}

const LINES: ChangeDiffLine[] = [
  { type: "context", text: "import { read } from './io';", oldLine: 1, newLine: 1 },
  { type: "remove", text: "const value = read() ?? 0;", oldLine: 2, newLine: null },
  { type: "add", text: "const value = read();", oldLine: null, newLine: 2 },
  { type: "add", text: "console.log(value);", oldLine: null, newLine: 3 },
  { type: "add", text: "export { value };", oldLine: null, newLine: 4 },
];

function body(identity: DiffIdentity, lines: ChangeDiffLine[] = LINES): ChangesGetDiffResult {
  const file: ChangeDiffFileBody = {
    pathId: "p:src/app.ts",
    oldPathDisplay: "src/app.ts",
    newPathDisplay: "src/app.ts",
    status: "modified",
    fileKind: "text",
    bodyAvailability: "available",
    reasonKey: null,
    hunks: [
      { header: "@@ -1,2 +1,4 @@", oldStart: 1, oldLines: 2, newStart: 1, newLines: 4, lines },
    ],
    truncated: false,
  };
  return {
    kind: "body",
    identity,
    measurement: measurement(),
    files: [file],
    nextCursor: null,
    viewIdentityId: identity.id,
  };
}

const live: ChangeDiffTarget = {
  kind: "live",
  resourceKey: environmentChangeResourceKey(ENV),
  path: "src/app.ts",
  title: "app.ts",
};

function agentTab(id: string): TabInfo {
  return {
    id,
    type: "agent-native",
    nativeAgentData: { environmentId: ENV, platform: "claude", sessionId: `session-${id}` },
  } as TabInfo;
}

function seedAgentTabs(tabs: TabInfo[]) {
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        ENV,
        {
          root: { kind: "leaf", id: "default", tabs, activeTabId: tabs[0]?.id ?? null },
          activePaneId: "default",
          containerId: null,
        },
      ],
    ]),
    activeEnvironmentId: ENV,
  } as never);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function comments() {
  return environmentDiffComments(appCommandStore(diffCommentsStore).getState(), ENV).comments;
}

async function addComment(buttonName: string, text: string) {
  fireEvent.click(screen.getByRole("button", { name: buttonName }));
  const editor = await screen.findByTestId("diff-comment-editor");
  fireEvent.change(within(editor).getByRole("textbox"), { target: { value: text } });
  fireEvent.click(within(editor).getByRole("button", { name: "Add comment" }));
  await waitFor(() => expect(screen.queryByTestId("diff-comment-editor") === null).toBe(true));
}

let identity = fileIdentity("diff-1", "blob-b");

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  resetChangeSubscriptionsForTests();
  resetSonnerMocks();
  mockWriteText.mockClear();
  appCommandStore(changeProjectionStore).setState({
    projections: new Map(),
    retiredOwners: new Map(),
    transportRevision: 0,
    deleted: new Set(),
    contentGenerations: new Map(),
    toolPresentations: new Map(),
  });
  appCommandStore(diffCommentsStore).getState().clearEnvironment(ENV);
  appCommandStore(diffCommentsStore).setState({ environments: new Map() });
  seedAgentTabs([agentTab("tab-1")]);
  identity = fileIdentity("diff-1", "blob-b");
  handlers = {
    ...reviewCommands((args) => handlers.send!(args)),
    changes_get_view: () => ({
      kind: "error",
      error: { code: "unsupported-capability", reasonKey: "changes.error.unsupported" },
    }),
    changes_resolve_live_detail: () => ({ kind: "identity", identity }),
    changes_get_diff: () => body(identity),
  };
  invokeMock.mockClear();
  invokeMock.mockImplementation(async (command: string, args?: InvokeArgs) => {
    const handler = handlers[command];
    if (!handler) throw new Error(`Unexpected command: ${command}`);
    return handler(args);
  });
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  window.matchMedia = originalMatchMedia;
  invokeMock.mockImplementation(() => Promise.resolve());
});

describe("diff review comments", () => {
  test("the tray observes the review only while its tab is active", async () => {
    const client = appCommandStore(diffCommentsStore).getState().review(ENV);
    const release = mock(() => {});
    const observe = spyOn(client, "observe").mockImplementation(() => release);
    try {
      const view = renderInAppCommandScope(
        <DiffViewerTab target={live} environmentId={ENV} isActive />,
      );
      await waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
      expect(release).not.toHaveBeenCalled();
      view.rerender(<DiffViewerTab target={live} environmentId={ENV} isActive={false} />);
      await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      observe.mockRestore();
    }
  });

  test("reviews five issues, sends one batch and keeps what changed during the send", async () => {
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+const value = read();");

    await addComment("Comment on src/app.ts removed line 2", "Keep the fallback to 0.");
    await addComment("Comment on src/app.ts line 2", "read() can return undefined.");
    await addComment("Comment on src/app.ts line 3", "Remove the debug log.");
    await addComment("Comment on src/app.ts line 4", "Export a function instead.");
    await addComment("Comment on src/app.ts hunk @@ -1,2 +1,4 @@", "Add a test for this.");

    // Shown inline under their lines, and counted in the tray.
    expect(screen.getAllByTestId("diff-comment")).toHaveLength(5);
    expect(screen.getByTestId("diff-comment-count").textContent).toBe("5 comments");

    const write = deferred<unknown>();
    const enqueued: InvokeArgs[] = [];
    handlers.send = (args) => {
      enqueued.push(args);
      return write.promise;
    };
    fireEvent.click(screen.getByRole("button", { name: "Send 5 to Claude Code" }));
    await waitFor(() => expect(enqueued).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();

    expect(enqueued[0]).toMatchObject({
      tabId: "tab-1",
      sessionId: "session-tab-1",
      platform: "claude",
      items: comments().map(({ id, revision }) => ({ id, revision })),
    });
    expect(enqueued[0]?.message).toBeUndefined();
    // While the send is in flight: add one comment and start editing another.
    await addComment("Comment on src/app.ts line 1", "Use the shared io module.");
    const target = screen
      .getAllByTestId("diff-comment")
      .find((card) => card.textContent?.includes("Remove the debug log."))!;
    fireEvent.click(within(target).getByRole("button", { name: "Edit comment on src/app.ts:3" }));
    const editor = await screen.findByTestId("diff-comment-editor");
    fireEvent.change(within(editor).getByRole("textbox"), {
      target: { value: "Log through the logger instead." },
    });

    await act(async () => write.resolve({ messages: [] }));

    await waitFor(() => expect(comments()).toHaveLength(2));
    expect((within(editor).getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "Log through the logger instead.",
    );
    expect(screen.getByRole("button", { name: "Send 1 to Claude Code" })).toBeTruthy();
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(comments().map((comment) => comment.body)).toEqual([
      "Log through the logger instead.",
      "Use the shared io module.",
    ]);
    expect(screen.getAllByTestId("diff-comment")).toHaveLength(2);
    expect(screen.getByTestId("diff-comment-count").textContent).toBe("2 comments");
    expect(mockToastSuccess.mock.calls[0]?.[0]).toBe("Sent 5 comments to Claude Code");
  });

  test("shows a comment as outdated once the file moves on, and says so in the request", async () => {
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the debug log.");

    // The agent rewrote the file: the live view resolves a new identity.
    identity = fileIdentity("diff-2", "blob-c");
    handlers.changes_get_diff = () =>
      body(identity, [
        { type: "context", text: "import { read } from './io';", oldLine: 1, newLine: 1 },
        { type: "add", text: "export const value = read();", oldLine: null, newLine: 2 },
      ]);
    fireEvent.click(screen.getByRole("button", { name: "Reload diff" }));
    await screen.findByText("+export const value = read();");

    const elsewhere = await screen.findByTestId("diff-comments-elsewhere");
    expect(within(elsewhere).getByText("Outdated")).toBeTruthy();
    expect(within(elsewhere).getByText("src/app.ts:3")).toBeTruthy();

    const enqueued: InvokeArgs[] = [];
    handlers.send = (args) => {
      enqueued.push(args);
      return { messages: [] };
    };
    fireEvent.click(screen.getByRole("button", { name: "Send 1 to Claude Code" }));
    await waitFor(() => expect(enqueued).toHaveLength(1));
    expect(enqueued[0]?.items).toHaveLength(1);
  });

  test("keeps a draft at the comment limit and saves it once there is room", async () => {
    const view = renderInAppCommandScope(
      <DiffViewerTab target={live} environmentId={ENV} isActive />,
    );
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Original comment");
    const [first] = comments();
    const store = view.scope.store(diffCommentsStore);
    act(() => {
      for (let index = 1; index < MAX_DIFF_COMMENTS_PER_ENVIRONMENT; index++) {
        store.getState().addComment(ENV, first!.anchor, `Comment ${index}`);
      }
    });
    fireEvent.click(screen.getByRole("button", { name: "Comment on src/app.ts line 4" }));
    const editor = screen.getByTestId("diff-comment-editor");
    const input = within(editor).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep this draft." } });
    fireEvent.click(within(editor).getByRole("button", { name: "Add comment" }));
    expect(within(editor).getByRole("alert").textContent).toContain("comment limit");
    expect(input.value).toBe("Keep this draft.");
    act(() => store.getState().removeComment(ENV, first!.id));
    fireEvent.click(within(editor).getByRole("button", { name: "Add comment" }));
    expect(comments().at(-1)?.body).toBe("Keep this draft.");
  });

  test("keeps new and existing drafts when a refresh replaces their rows", async () => {
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Original");
    fireEvent.click(screen.getByRole("button", { name: "Edit comment on src/app.ts:3" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit comment on src/app.ts:3" }), {
      target: { value: "Edited original" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Comment on src/app.ts line 4" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Comment on src/app.ts:4" }), {
      target: { value: "New draft" },
    });
    identity = fileIdentity("diff-new", "blob-new");
    handlers.changes_get_diff = () => body(identity, LINES.slice(0, 3));
    fireEvent.click(screen.getByRole("button", { name: "Reload diff" }));
    const earlier = await screen.findByTestId("diff-comments-elsewhere");
    expect(
      (
        within(earlier).getByRole("textbox", {
          name: "Edit comment on src/app.ts:3",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Edited original");
    expect(
      (
        within(earlier).getByRole("textbox", {
          name: "Comment on src/app.ts:4",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("New draft");
    fireEvent.click(within(earlier).getByRole("button", { name: "Add comment" }));
    expect(comments()[1]?.anchor).toMatchObject({
      diffIdentityId: "diff-1",
      excerpt: [expect.objectContaining({ text: "export { value };" })],
    });
  });

  test("checks anchors from a closed file on invalidation, copy and send", async () => {
    const first = renderInAppCommandScope(
      <DiffViewerTab target={live} environmentId={ENV} isActive />,
    );
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the log.");
    first.unmount();

    const other: ChangeDiffTarget = { ...live, path: "src/other.ts", title: "other.ts" };
    const otherIdentity = fileIdentity("other", "other-blob");
    const otherBody = body(otherIdentity);
    if (otherBody.kind !== "body") throw new Error("Missing fixture body");
    otherBody.files[0] = {
      ...otherBody.files[0]!,
      pathId: "p:src/other.ts",
      newPathDisplay: "src/other.ts",
    };
    let fileAUnavailable = false;
    handlers.changes_resolve_live_detail = (args) =>
      args?.pathId === "p:src/app.ts"
        ? fileAUnavailable
          ? {
              kind: "error",
              error: { code: "unsupported-capability", reasonKey: "changes.error.unsupported" },
            }
          : { kind: "identity", identity }
        : { kind: "identity", identity: otherIdentity };
    handlers.changes_get_diff = () => otherBody;
    const second = renderInAppCommandScope(
      <DiffViewerTab target={other} environmentId={ENV} isActive />,
    );
    await screen.findByText("+console.log(value);");
    fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    identity = fileIdentity("changed-while-closed", "new-blob");
    act(() =>
      second.scope
        .store(changeProjectionStore)
        .getState()
        .applyContentInvalidation(live.resourceKey, 1, ["p:src/app.ts"], "owner-1"),
    );
    expect(await screen.findByText("Outdated")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy comments as a request" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1));
    const copied = (mockWriteText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain("this file has changed");
    expect(copied).toContain("+console.log(value);");

    fileAUnavailable = true;
    const enqueued: InvokeArgs[] = [];
    handlers.send = (args) => {
      enqueued.push(args);
      return { messages: [] };
    };
    fireEvent.click(screen.getByRole("button", { name: "Send 1 to Claude Code" }));
    await waitFor(() => expect(enqueued).toHaveLength(1));
    expect(enqueued[0]?.items).toHaveLength(1);
  });

  test("pairs old and new comment slots in split mode and keeps historical anchors off live rows", async () => {
    const historical: ChangeDiffTarget = {
      kind: "historical",
      diffIdentityId: identity.id,
      title: "Past change",
    };
    const { rerender } = renderInAppCommandScope(
      <DiffViewerTab target={historical} environmentId={ENV} isActive />,
    );
    await screen.findByText("+console.log(value);");
    const contextAction = screen.getByRole("button", { name: "Comment on src/app.ts line 1" });
    expect(contextAction.parentElement?.previousElementSibling?.textContent).toContain("import");
    await addComment("Comment on src/app.ts removed line 2", "Old side");
    await addComment("Comment on src/app.ts line 2", "New side");
    const [old, next] = screen.getAllByTestId("diff-comment");
    expect(old?.parentElement?.nextElementSibling?.textContent).toContain("New side");
    expect(next?.textContent).toContain("New side");
    expect(comments().map(({ anchor }) => [anchor.source, anchor.side, anchor.line])).toEqual([
      ["historical", "old", 2],
      ["historical", "new", 2],
    ]);

    identity = fileIdentity("same-lines-live", "blob-b");
    rerender(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    const earlier = await screen.findByTestId("diff-comments-elsewhere");
    expect(within(earlier).getAllByTestId("diff-comment")).toHaveLength(2);
    expect(within(earlier).queryByText("Outdated") === null).toBe(true);

    rerender(<DiffViewerTab target={live} environmentId={ENV} isActive={false} />);
    expect(screen.getByTestId("diff-viewer").hasAttribute("inert")).toBe(true);
  });

  test.each([
    ["Inline", "line"],
    ["Inline", "hunk"],
    ["Side by side", "line"],
    ["Side by side", "hunk"],
  ] as const)(
    "%s: drafting and adding a %s comment re-renders no diff line or hunk header",
    async (mode, kind) => {
      const hunkHeader = "@@ -1,2 +1,4 @@";
      const buttonName =
        kind === "hunk"
          ? `Comment on src/app.ts hunk ${hunkHeader}`
          : "Comment on src/app.ts line 3";
      const commentText = "Add a test for this change.";
      // Each rendered line and hunk header names itself through its class list.
      const rendered = spyOn(utils, "cn");
      try {
        const renderedRows = (prefix: string) =>
          rendered.mock.calls.filter(
            ([first]) => typeof first === "string" && first.startsWith(prefix),
          );
        renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
        await screen.findByText("+console.log(value);");
        const modeButton = screen.getByRole("button", { name: mode });
        fireEvent.click(modeButton);
        expect(modeButton.getAttribute("aria-pressed")).toBe("true");
        const header = screen.getByTestId("change-hunk-header");
        const lastLine = screen.getByText("+export { value };");
        expect(renderedRows("group/diff-line").length).toBeGreaterThan(0);
        expect(renderedRows("flex scroll-mt-1").length).toBeGreaterThan(0);
        rendered.mockClear();

        await addComment(buttonName, commentText);
        expect(renderedRows("group/diff-line")).toHaveLength(0);
        expect(renderedRows("flex scroll-mt-1")).toHaveLength(0);

        const card = screen.getByTestId("diff-comment");
        expect(card.textContent).toContain(commentText);
        const commentedRow = card.parentElement?.previousElementSibling;
        if (kind === "hunk") {
          expect(commentedRow).toBe(header);
        } else {
          expect(commentedRow?.textContent).toContain("console.log(value);");
        }
        expect(screen.getByText("+export { value };")).toBe(lastLine);
        expect(comments().map(({ anchor }) => [anchor.kind, anchor.side, anchor.line])).toEqual([
          [kind, "new", kind === "hunk" ? null : 3],
        ]);
      } finally {
        rendered.mockRestore();
      }
    },
  );

  test("refuses a second draft while one is open, from any gutter control", async () => {
    mockToastInfo.mockClear();
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    fireEvent.click(screen.getByRole("button", { name: "Comment on src/app.ts line 3" }));
    expect(await screen.findByTestId("diff-comment-editor")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Comment on src/app.ts line 4" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Comment on src/app.ts hunk @@ -1,2 +1,4 @@" }),
    );
    expect(mockToastInfo).toHaveBeenCalledTimes(2);
    expect(mockToastInfo.mock.calls[0]?.[0]).toBe("Save or cancel the open comment draft first.");
    expect(screen.getAllByTestId("diff-comment-editor")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Comment on src/app.ts:3" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Comment on src/app.ts line 4" }));
    expect(screen.getByRole("textbox", { name: "Comment on src/app.ts:4" })).toBeTruthy();
    expect(mockToastInfo).toHaveBeenCalledTimes(2);
  });

  test("keeps a destination chosen during enqueue and counts a deleted submitted comment", async () => {
    seedAgentTabs([agentTab("tab-1"), agentTab("tab-2")]);
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the log.");
    const receipt = deferred<unknown>();
    const enqueued: InvokeArgs[] = [];
    handlers.send = (args) => {
      enqueued.push(args);
      return receipt.promise;
    };
    fireEvent.click(screen.getByRole("button", { name: "Send 1" }));
    await waitFor(() => expect(enqueued).toHaveLength(1));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "tab-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete comment on src/app.ts:3" }));
    await addComment("Comment on src/app.ts line 4", "Follow up.");
    await act(async () => receipt.resolve({ messages: [] }));
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("tab-2");
    expect(mockToastSuccess.mock.calls[0]?.[0]).toBe("Sent 1 comment to Claude Code 1");
  });

  test("keeps every comment when the send fails", async () => {
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the debug log.");
    handlers.send = () => {
      throw new Error("Environment is stopped");
    };

    fireEvent.click(screen.getByRole("button", { name: "Send 1 to Claude Code" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Not sent: Environment is stopped");
    expect(comments()).toHaveLength(1);
    expect(mockToastError).toHaveBeenCalled();
  });

  test("lets the user pick which comments and which agent chat, or copy the request", async () => {
    seedAgentTabs([agentTab("tab-1"), agentTab("tab-2")]);
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the debug log.");
    await addComment("Comment on src/app.ts line 4", "Export a function instead.");

    fireEvent.click(screen.getByRole("button", { name: /2 comments/ }));
    fireEvent.click(
      screen.getAllByRole("checkbox", { name: "Include comment src/app.ts in the request" })[1]!,
    );
    expect(screen.getByTestId("diff-comment-count").textContent).toBe("2 comments · 1 selected");

    fireEvent.click(screen.getByRole("button", { name: "Copy comments as a request" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1));
    const copied = (mockWriteText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain("Remove the debug log.");
    expect(copied).not.toContain("Export a function instead.");

    fireEvent.change(screen.getByRole("combobox", { name: "Agent to send comments to" }), {
      target: { value: "tab-2" },
    });
    const enqueued: InvokeArgs[] = [];
    handlers.send = (args) => {
      enqueued.push(args);
      return { messages: [] };
    };
    fireEvent.click(screen.getByRole("button", { name: "Send 1" }));
    await waitFor(() => expect(comments()).toHaveLength(1));
    expect(enqueued[0]?.tabId).toBe("tab-2");
    expect(comments()[0]?.body).toBe("Export a function instead.");
  });

  test("offers no comments without an environment, and no send without an agent chat", async () => {
    const { unmount } = renderInAppCommandScope(<DiffViewerTab target={live} isActive />);
    await screen.findByText("+console.log(value);");
    expect(screen.queryByRole("button", { name: "Comment on src/app.ts line 3" }) === null).toBe(
      true,
    );
    unmount();

    seedAgentTabs([
      { ...agentTab("starting"), nativeAgentData: { environmentId: ENV, platform: "claude" } },
    ]);
    renderInAppCommandScope(<DiffViewerTab target={live} environmentId={ENV} isActive />);
    await screen.findByText("+console.log(value);");
    await addComment("Comment on src/app.ts line 3", "Remove the debug log.");
    const send = screen.getByRole("button", { name: "No agent chat" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
  });
});
