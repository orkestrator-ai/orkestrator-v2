/**
 * The follow-up a user types while their sent prompt is in flight
 * (UI-performance item 2001, FB-1), and the persistence listener that follows
 * one tab's draft only (IN-6b).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  nativeComposeDraftPersistValue,
  nativeComposePersistence,
  nativeComposePersistenceStore,
  nativeComposerContent,
  nativeComposeStore,
} from "./nativeComposeStore";
import { appCommandStore } from "@/test/app-command-store";

const KEY = "env-env-1:tab-follow-up";
const OTHER = "env-env-1:tab-other";
const store = () => appCommandStore(nativeComposeStore);
const draft = (key = KEY) => store().getState().drafts.get(key);

/** A prompt in flight: sent, owned under a request id and hidden from the composer. */
function sendFirst(): void {
  store().getState().updateDraft(KEY, { text: "First prompt" });
  store().getState().updateDraft(KEY, { requestId: "request-1" });
  store().getState().hideSentDraft(KEY);
}

describe("composer follow-up", () => {
  beforeEach(() => {
    store().setState({ drafts: new Map() });
  });

  test("edits while a sent draft is hidden go to its follow-up, keeping its request id", () => {
    sendFirst();
    expect(nativeComposerContent(draft()!).text).toBe("");

    store().getState().editComposerDraft(KEY, { text: "Next one" });

    expect(draft()).toMatchObject({
      text: "First prompt",
      requestId: "request-1",
      composerHidden: true,
      followUp: { text: "Next one" },
    });
    expect(nativeComposerContent(draft()!).text).toBe("Next one");
  });

  test("a shown draft is edited in place and loses its request id", () => {
    store().getState().updateDraft(KEY, { text: "Draft", requestId: "request-1" });
    store().getState().editComposerDraft(KEY, { text: "Draft edited" });
    expect(draft()?.text).toBe("Draft edited");
    expect(draft()?.requestId).toBeUndefined();
    expect(draft()?.followUp).toBeUndefined();
  });

  test("delivery promotes the follow-up, carrying a Send pressed for it", () => {
    sendFirst();
    store().getState().editComposerDraft(KEY, { text: "Next one" });
    const heldSubmit = {
      text: "Next one",
      draftText: "Next one",
      literal: false,
      heldAt: 1,
      platform: "codex" as const,
      behindSend: true,
    };
    store().getState().updateDraft(KEY, { heldSubmit });

    expect(store().getState().clearSentDraft(KEY)).toBe(true);

    const promoted = draft()!;
    expect(promoted.text).toBe("Next one");
    expect(promoted.requestId).toBeUndefined();
    expect(promoted.composerHidden).toBeUndefined();
    expect(promoted.followUp).toBeUndefined();
    expect(promoted.heldSubmit).toEqual(heldSubmit);
  });

  test("delivery with no follow-up removes the draft", () => {
    sendFirst();
    expect(store().getState().clearSentDraft(KEY)).toBe(false);
    expect(draft()).toBeUndefined();
  });

  test("an undelivered draft comes back with its id; the follow-up waits aside", () => {
    sendFirst();
    store().getState().editComposerDraft(KEY, { text: "Next one" });

    store().getState().uncoverSentDraft(KEY);

    expect(draft()).toMatchObject({
      text: "First prompt",
      requestId: "request-1",
      followUp: { text: "Next one" },
    });
    expect(draft()?.composerHidden).toBeUndefined();
    expect(nativeComposerContent(draft()!).text).toBe("First prompt");
  });

  test("emptying the returned draft brings the follow-up back", () => {
    sendFirst();
    store().getState().editComposerDraft(KEY, { text: "Next one" });
    store().getState().uncoverSentDraft(KEY);

    store().getState().editComposerDraft(KEY, { text: "" });

    expect(draft()?.text).toBe("Next one");
    expect(draft()?.followUp).toBeUndefined();
    expect(draft()?.requestId).toBeUndefined();
  });

  test("joining appends the follow-up as a new prompt", () => {
    sendFirst();
    store().getState().editComposerDraft(KEY, { text: "and more" });
    store().getState().uncoverSentDraft(KEY);

    store().getState().joinFollowUp(KEY);

    expect(draft()?.text).toBe("First prompt\n\nand more");
    expect(draft()?.followUp).toBeUndefined();
    expect(draft()?.requestId).toBeUndefined();
  });

  test("joining shifts only the follow-up's selected mentions", () => {
    const prior = { id: "prior", filename: "api", relativePath: "src/api", start: 4 };
    const next = {
      id: "next",
      filename: "api",
      relativePath: "",
      start: 4,
      environment: { name: "api", id: "env" },
    };
    store()
      .getState()
      .updateDraft(KEY, { text: "See @api  ", mentions: [prior] });
    store().getState().hideSentDraft(KEY);
    store()
      .getState()
      .editComposerDraft(KEY, { text: "Ask @api", mentions: [next] });
    store().getState().uncoverSentDraft(KEY);
    store().getState().joinFollowUp(KEY);
    expect(draft()).toMatchObject({
      text: "See @api\n\nAsk @api",
      mentions: [prior, { ...next, start: 14 }],
    });
  });

  test("the follow-up persists with the draft; whether it is hidden does not", () => {
    sendFirst();
    store().getState().editComposerDraft(KEY, { text: "Next one" });

    const metadata = nativeComposeDraftPersistValue(draft()!).metadata;
    expect(metadata).toMatchObject({ followUp: { text: "Next one" } });
    expect(metadata).not.toHaveProperty("composerHidden");

    store().getState().clearDraft(KEY);
    nativeComposePersistenceStore.getState().setDraftMetadata?.(KEY, metadata);
    expect(draft()?.followUp).toMatchObject({ text: "Next one" });
    expect(draft()?.composerHidden).toBeUndefined();
  });

  test("a malformed persisted follow-up is dropped", () => {
    nativeComposePersistenceStore
      .getState()
      .setDraftMetadata?.(KEY, { requestId: "request-1", followUp: { text: 42 } });
    expect(draft()?.followUp).toBeUndefined();
    expect(draft()?.requestId).toBe("request-1");
  });
});

describe("persistence listener scoped to one tab", () => {
  beforeEach(() => {
    store().setState({ drafts: new Map() });
  });

  test("runs only for its own tab's draft, and sees that draft alone", () => {
    const seen: Array<string[]> = [];
    const unsubscribe = nativeComposePersistence(store()).subscribe((state) => {
      seen.push(Array.from(state.draftText.keys()));
    }, KEY);
    try {
      store().getState().updateDraft(OTHER, { text: "Someone else's" });
      expect(seen).toHaveLength(0);

      store().getState().updateDraft(KEY, { text: "Mine" });
      expect(seen).toEqual([[KEY]]);
      // A write to another tab after it leaves this listener quiet.
      store().getState().updateDraft(OTHER, { text: "Someone else's, edited" });
      expect(seen).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  test("without a session key, every write reaches the listener", () => {
    let calls = 0;
    const unsubscribe = nativeComposePersistence(store()).subscribe(() => {
      calls += 1;
    });
    try {
      store().getState().updateDraft(OTHER, { text: "One" });
      store().getState().updateDraft(KEY, { text: "Two" });
      expect(calls).toBe(2);
    } finally {
      unsubscribe();
    }
  });
});
