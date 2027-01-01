/**
 * Transferred queued prompts and the composer's own autosave: the transfer's
 * identity survives the originator's save so another mounted window can
 * adopt the prompt, and a prompt this window already adopted is never
 * reapplied by recovery after it was sent or cleared.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createStore } from "zustand/vanilla";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  adoptTransferredDraft,
  awaitComposeDraftWrites,
  composeDraftKey,
} from "@/lib/compose-draft-persistence";
import { buildPromptWithTranscriptAnnotations } from "@/lib/chat/transcript-annotations";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { setTransportDisconnected } from "@/lib/transport-connectivity";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { createSessionKey } from "@/lib/utils";
import {
  nativeComposeDraft,
  nativeComposePersistence,
  nativeComposeStore,
} from "@/stores/nativeComposeStore";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../tests/helpers/controlled-timeout";
import {
  NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS,
  useNativeComposeDraftPersistence,
} from "./useNativeComposeDraftPersistence";

const ENV = "env-remote";

interface DraftState {
  draftText: Map<string, string>;
  draftMentions: Map<string, unknown[]>;
  attachments: Map<string, Array<{ id: string }>>;
  setDraftText: (key: string, text: string) => void;
  setDraftMentions: (key: string, mentions: unknown[]) => void;
  clearAttachments: (key: string) => void;
  addAttachment: (key: string, attachment: { id: string }) => void;
}

function emptyStore() {
  return createStore<DraftState>((set) => ({
    draftText: new Map(),
    draftMentions: new Map(),
    attachments: new Map(),
    setDraftText: (key, text) =>
      set((state) => ({ draftText: new Map(state.draftText).set(key, text) })),
    setDraftMentions: (key, mentions) =>
      set((state) => ({ draftMentions: new Map(state.draftMentions).set(key, mentions) })),
    clearAttachments: (key) =>
      set((state) => {
        const attachments = new Map(state.attachments);
        attachments.delete(key);
        return { attachments };
      }),
    addAttachment: (key, attachment) =>
      set((state) => ({
        attachments: new Map(state.attachments).set(key, [
          ...(state.attachments.get(key) ?? []),
          attachment,
        ]),
      })),
  }));
}

interface Stored {
  draftKey: string;
  ownerType: string;
  ownerId: string;
  value: Record<string, unknown>;
  revision: number;
  updatedAt: string;
  sourcePromptQueue?: { queueKey: string; messageId: string };
}

/** One owning backend, reached by every window's client. */
function owningBackend(KEY: string, queueKey: string) {
  let draft: Stored | null = null;
  let revision = 0;
  let operation: string | null = null;
  const deletes: number[] = [];
  const wire = (client: FakeNodeClient) => {
    client.respond("get_compose_draft", () => draft);
    client.respond("save_compose_draft", (args: Readonly<Record<string, unknown>>) => {
      revision += 1;
      draft = {
        draftKey: KEY,
        ownerType: "environment",
        ownerId: ENV,
        value: args.value as Record<string, unknown>,
        revision,
        updatedAt: "2026-12-13T00:00:00.000Z",
        ...(draft?.sourcePromptQueue ? { sourcePromptQueue: draft.sourcePromptQueue } : {}),
      };
      return draft;
    });
    client.respond("delete_compose_draft", () => {
      if (draft) deletes.push(draft.revision);
      draft = null;
      revision += 1;
      return undefined;
    });
    client.respond("get_prompt_transfer", () => ({
      installationId: "owner",
      namespace: "ns",
      queueRevision: 2,
      draftRevision: draft?.revision ?? 0,
      operation: operation
        ? {
            operationId: operation,
            revision: 3,
            state: "succeeded",
            stage: "draft-ready",
            // As the backend answers: resumable while the saved draft still
            // carries the operation's identity.
            actions: draft?.value.operationId === operation ? ["resume"] : [],
          }
        : null,
    }));
  };
  return {
    wire,
    deletes,
    current: () => draft,
    /** The owner commits a transfer: the queue item becomes the saved draft. */
    transfer(text: string, extra: Record<string, unknown> = {}) {
      operation = "op-1";
      revision += 1;
      draft = {
        draftKey: KEY,
        ownerType: "environment",
        ownerId: ENV,
        value: { operationId: operation, text, mentions: [], attachments: [], ...extra },
        revision,
        updatedAt: "2026-12-13T00:00:00.000Z",
        sourcePromptQueue: { queueKey, messageId: "m" },
      };
    },
  };
}

// The native composer and the Claude tmux compose bar share this hook; the
// tmux bar's drafts live in their own namespace, keyed by the tmux tab.
describe.each([
  ["claude" as const, "env-remote:tab-1"],
  ["claude-tmux" as const, "env:env-remote:tab:one"],
])("transferred drafts and autosave (%s)", (namespace, SESSION) => {
  const KEY = composeDraftKey(namespace, ENV, SESSION);
  let windows: WindowScope[];
  let debounce: ControlledTimeout;
  let backend: ReturnType<typeof owningBackend>;

  beforeEach(() => {
    windows = [];
    backend = owningBackend(KEY, namespace + "\0" + SESSION);
    debounce = installControlledTimeout(NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS, {
      label: "draft save debounce",
      maxPending: 4,
    });
  });

  afterEach(async () => {
    cleanup();
    debounce.advance();
    debounce.restore();
    for (const window of windows) window.dispose();
  });

  function openWindow(): NodeScope {
    const window = new WindowScope();
    windows.push(window);
    const client = new FakeNodeClient({ nodeId: "bk_owner" as BackendId });
    backend.wire(client);
    return window.open({ role: "leaf", client });
  }

  function mount(scope: NodeScope, store: ReturnType<typeof emptyStore>) {
    return renderHook(() =>
      useNativeComposeDraftPersistence(namespace, ENV, SESSION, store, undefined, scope),
    );
  }

  async function flushSaves(scopes: NodeScope[]) {
    await act(async () => {
      debounce.advance();
      for (const scope of scopes) await awaitComposeDraftWrites(KEY, scope);
    });
  }

  async function reconnect(scope: NodeScope) {
    await act(async () => {
      setTransportDisconnected("gateway-event-stream", true, scope);
      setTransportDisconnected("gateway-event-stream", false, scope);
    });
  }

  test("a mounted second window adopts the prompt after the originator's autosave", async () => {
    const first = openWindow();
    const second = openWindow();
    const originator = emptyStore();
    const other = emptyStore();
    mount(first, originator);
    mount(second, other);
    await waitFor(() => expect(debounce.pendingCount()).toBe(2));
    await flushSaves([first, second]);

    backend.transfer("moved prompt");
    // The originator applies the transferred draft itself (`transferPrompt`).
    await act(async () => {
      const adopted = await adoptTransferredDraft<{ operationId?: string; text: string }>(
        KEY,
        first,
        "op-1",
        (v) => {
          originator.getState().setDraftText(SESSION, v.text);
          return true;
        },
      );
      expect(adopted).toBe(true);
    });
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await flushSaves([first]);
    // The autosave landed and kept the transfer's identity.
    expect(backend.current()?.value).toMatchObject({
      operationId: "op-1",
      text: "moved prompt",
    });

    await reconnect(second);
    await waitFor(() => expect(other.getState().draftText.get(SESSION)).toBe("moved prompt"));
  });

  test("an edit drops the identity, so other windows keep their own input", async () => {
    const first = openWindow();
    const originator = emptyStore();
    mount(first, originator);
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await flushSaves([first]);
    backend.transfer("moved prompt");
    await act(async () => {
      await adoptTransferredDraft<{ operationId?: string; text: string }>(
        KEY,
        first,
        "op-1",
        (v) => {
          originator.getState().setDraftText(SESSION, v.text);
          return true;
        },
      );
    });
    act(() => originator.getState().setDraftText(SESSION, "moved prompt, edited"));
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await flushSaves([first]);
    expect(backend.current()?.value.text).toBe("moved prompt, edited");
    expect(backend.current()?.value.operationId).toBeUndefined();
  });

  test("a sent prompt is not restored by a resync before its delete lands", async () => {
    backend.transfer("send me once");
    const scope = openWindow();
    const store = emptyStore();
    mount(scope, store);
    await waitFor(() => expect(store.getState().draftText.get(SESSION)).toBe("send me once"));
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await flushSaves([scope]);

    // Sending clears the composer; its delete waits for the debounce.
    act(() => store.getState().setDraftText(SESSION, ""));
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await reconnect(scope);
    await act(async () => {
      await awaitComposeDraftWrites(KEY, scope);
    });
    expect(store.getState().draftText.get(SESSION)).toBe("");
    // The delete was not cancelled.
    expect(debounce.pendingCount()).toBe(1);
    await flushSaves([scope]);
    expect(backend.current()).toBeNull();
    expect(backend.deletes).toHaveLength(1);
    expect(store.getState().draftText.get(SESSION)).toBe("");
  });
});

// The transfer saves the whole prompt, and the client that started it may be
// gone before it adopts it. Whoever recovers the draft takes it apart.
describe("a transferred prompt with quotes, recovered by a native composer", () => {
  const SESSION = createSessionKey(ENV, "tab-1");
  const KEY = composeDraftKey("codex", ENV, SESSION);
  const quotes = [{ id: "a", text: "Tests passed", comment: "Which ones?" }];
  const commands = "<orkestrator-user-commands>\n{}\n</orkestrator-user-commands>\n\n";
  const quoted = buildPromptWithTranscriptAnnotations("Fix this", quotes);
  let view: WindowScope;
  let scope: NodeScope;
  let debounce: ControlledTimeout;
  let backend: ReturnType<typeof owningBackend>;

  beforeEach(() => {
    backend = owningBackend(KEY, `codex\0${SESSION}`);
    debounce = installControlledTimeout(NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS, {
      label: "draft save debounce",
      maxPending: 4,
    });
    view = new WindowScope();
    const client = new FakeNodeClient({ nodeId: "bk_owner" as BackendId });
    backend.wire(client);
    scope = view.open({ role: "leaf", client });
  });

  afterEach(() => {
    cleanup();
    debounce.advance();
    debounce.restore();
    view.dispose();
  });

  const drafts = () => scope.store(nativeComposeStore);
  const draft = () => nativeComposeDraft(drafts().getState(), SESSION);
  const mount = () => {
    const store = nativeComposePersistence(drafts());
    return renderHook(() =>
      useNativeComposeDraftPersistence("codex", ENV, SESSION, store, undefined, scope),
    );
  };
  const reconnect = () =>
    act(async () => {
      setTransportDisconnected("gateway-event-stream", true, scope);
      setTransportDisconnected("gateway-event-stream", false, scope);
      await awaitComposeDraftWrites(KEY, scope);
    });
  const save = () =>
    act(async () => {
      debounce.advance();
      await awaitComposeDraftWrites(KEY, scope);
    });

  test("a reload shows the words and one quote, also after a reconnect", async () => {
    backend.transfer(quoted, { annotations: [], metadata: { platform: "codex" } });
    mount();
    await waitFor(() => expect(draft().text).toBe("Fix this"));
    expect(draft().annotations).toMatchObject([{ text: "Tests passed", comment: "Which ones?" }]);
    await reconnect();
    expect(draft().text).toBe("Fix this");
    expect(draft().annotations).toHaveLength(1);
  });

  test("a mounted composer adopts it with the guidance, and its autosave keeps both", async () => {
    mount();
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await save();
    backend.transfer(`${commands}${quoted}`, { annotations: [] });
    await reconnect();
    await waitFor(() => expect(draft().text).toBe("Fix this"));
    expect(draft().guidance).toEqual({ before: commands, after: "" });

    // A changed comment is saved while the text still names the transfer.
    act(() =>
      drafts()
        .getState()
        .updateDraft(SESSION, {
          annotations: draft().annotations.map((quote) => ({ ...quote, comment: "All?" })),
        }),
    );
    await waitFor(() => expect(debounce.pendingCount()).toBe(1));
    await save();
    expect(backend.current()?.value).toMatchObject({
      operationId: "op-1",
      text: "Fix this",
      annotations: [{ text: "Tests passed", comment: "All?" }],
      metadata: { guidance: { before: commands, after: "" } },
    });
  });

  test("a draft that no transfer saved keeps its text as typed", async () => {
    backend.transfer(quoted, { operationId: undefined });
    mount();
    await waitFor(() => expect(draft().text).toBe(quoted));
    expect(draft().annotations).toEqual([]);
  });
});
