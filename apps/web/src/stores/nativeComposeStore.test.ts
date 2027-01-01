import { beforeEach, describe, expect, test } from "bun:test";
import {
  nativeComposeDraftPersistValue,
  nativeComposePersistenceStore,
  nativeComposeStore,
  unassignedNativeComposePersistenceStore,
} from "./nativeComposeStore";
import { appCommandStore } from "@/test/app-command-store";

describe("nativeComposeStore", () => {
  beforeEach(() => {
    appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  });

  test("held sends survive in memory without persisting send intent across a restart", () => {
    const sessionKey = "env-env-1:tab-held";
    const heldSubmit = {
      text: "Send once ready",
      draftText: "Send once ready",
      literal: false,
      heldAt: Date.now(),
      platform: "codex" as const,
      sessionId: "session-A",
    };
    const store = appCommandStore(nativeComposeStore).getState();
    store.updateDraft(sessionKey, { text: heldSubmit.text, heldSubmit });
    const draft = appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)!;
    expect(draft.heldSubmit).toBe(heldSubmit);
    expect(nativeComposeDraftPersistValue(draft).metadata).not.toHaveProperty("heldSubmit");
    const metadata = nativeComposePersistenceStore.getState().draftMetadata?.get(sessionKey);
    store.clearDraft(sessionKey);
    nativeComposePersistenceStore.getState().setDraftMetadata?.(sessionKey, metadata);
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.heldSubmit,
    ).toBeUndefined();
  });

  test("round-trips a provider's own execution profile name", () => {
    const sessionKey = "env-env-1:tab-profile";
    const persistence = unassignedNativeComposePersistenceStore.getState();

    // Execution profiles are the provider's primary-agent names, which users
    // can rename. Narrowing this to the launcher's two defaults would discard a
    // perfectly valid selection on restore.
    persistence.setDraftMetadata?.(sessionKey, {
      platform: "opencode",
      executionProfileId: "custom-reviewer",
    });
    expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
      platform: "opencode",
      executionProfileId: "custom-reviewer",
    });

    persistence.setDraftMetadata?.(sessionKey, {
      platform: "opencode",
      executionProfileId: "plan",
    });
    expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
      platform: "opencode",
      executionProfileId: "plan",
    });
    expect(
      unassignedNativeComposePersistenceStore.getState().draftMetadata?.get(sessionKey),
    ).toMatchObject({ executionProfileId: "plan" });
  });

  test("rejects execution profile ids that are blank, oversized, or not strings", () => {
    const persistence = unassignedNativeComposePersistenceStore.getState();

    for (const [index, executionProfileId] of [
      "   ",
      "x".repeat(257),
      42,
      { id: "plan" },
      null,
    ].entries()) {
      const sessionKey = `env-env-1:tab-invalid-${index}`;
      persistence.setDraftMetadata?.(sessionKey, {
        platform: "opencode",
        executionProfileId,
      });
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.executionProfileId,
      ).toBeUndefined();
    }

    // The boundary itself is accepted, so the cap rejects only what exceeds it.
    persistence.setDraftMetadata?.("env-env-1:tab-max", {
      platform: "opencode",
      executionProfileId: "x".repeat(256),
    });
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get("env-env-1:tab-max")
        ?.executionProfileId,
    ).toBe("x".repeat(256));
  });

  test("restores a draft that carries only an execution profile", () => {
    const sessionKey = "env-env-1:tab-profile-only";
    unassignedNativeComposePersistenceStore.getState().setDraftMetadata?.(sessionKey, {
      executionProfileId: "plan",
    });
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.executionProfileId,
    ).toBe("plan");
  });

  test("content edits keep dispatch ownership while a first submission is pending", () => {
    const sessionKey = "env-env-1:tab-pending-edit";
    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(sessionKey, {
        text: "original",
        requestId: "request-1",
        submissionPending: true,
        pendingTranscriptConfirmation: {
          requestId: "request-1",
          sessionId: "",
          priorMessageIds: [],
        },
      });

    appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, {
      text: "typed while pending",
    });

    expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
      text: "typed while pending",
      requestId: "request-1",
      submissionPending: true,
      pendingTranscriptConfirmation: {
        requestId: "request-1",
        sessionId: "",
        priorMessageIds: [],
      },
    });
  });

  test("locked persistence includes a request id without default-only metadata", () => {
    const sessionKey = "env-env-1:tab-locked-request";
    appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, {
      text: "pending first prompt",
      requestId: "request-locked",
    });
    expect(nativeComposePersistenceStore.getState().draftMetadata?.get(sessionKey)).toMatchObject({
      requestId: "request-locked",
    });

    const emptyKey = "env-env-1:tab-locked-empty";
    appCommandStore(nativeComposeStore).getState().updateDraft(emptyKey, { text: "just text" });
    expect(nativeComposePersistenceStore.getState().draftMetadata?.has(emptyKey)).toBe(false);
  });

  test("restores request id and transcript confirmation from persisted metadata", () => {
    const sessionKey = "env-env-1:tab-restore-confirmation";
    unassignedNativeComposePersistenceStore.getState().setDraftMetadata?.(sessionKey, {
      requestId: "request-9",
      pendingTranscriptConfirmation: {
        requestId: "request-9",
        sessionId: "",
        priorMessageIds: [],
      },
    });

    expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
      requestId: "request-9",
      pendingTranscriptConfirmation: {
        requestId: "request-9",
        sessionId: "",
        priorMessageIds: [],
      },
    });
  });

  test("queued settings survive restoration and autosave", () => {
    const sessionKey = "env-env-1:tab-queued-settings";
    const settings = { promptSuggestions: false, includeLocalSettings: true };
    unassignedNativeComposePersistenceStore.getState().setDraftMetadata?.(sessionKey, settings);
    const store = appCommandStore(nativeComposeStore);
    store.getState().updateDraft(sessionKey, { text: "edited" });
    expect(
      nativeComposeDraftPersistValue(store.getState().drafts.get(sessionKey)!).metadata,
    ).toMatchObject(settings);
  });

  test("annotation edits invalidate dispatch ownership", () => {
    const sessionKey = "env-env-1:tab-annotations";
    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(sessionKey, {
        requestId: "request-1",
        pendingTranscriptConfirmation: {
          requestId: "request-1",
          sessionId: "session-1",
          priorMessageIds: ["older-message"],
        },
      });

    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(sessionKey, {
        annotations: [{ id: "reference-1", text: "selected text", comment: "" }],
      });

    expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
      annotations: [{ id: "reference-1", text: "selected text", comment: "" }],
    });
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.requestId,
    ).toBeUndefined();
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)
        ?.pendingTranscriptConfirmation,
    ).toBeUndefined();
  });

  test("consumes one shared browser annotation across an environment", () => {
    const browserAnnotation = {
      id: "browser-reference",
      source: "browser" as const,
      text: "button#save",
      comment: "Make this clearer",
      screenshotPath: "/workspace/.orkestrator/annotations/save.png",
    };
    const transcriptAnnotation = {
      id: "transcript-reference",
      text: "Earlier answer",
      comment: "Keep this",
    };
    for (const sessionKey of ["env-env-1:tab-a", "env-env-1:tab-b", "env-env-2:tab-c"]) {
      appCommandStore(nativeComposeStore)
        .getState()
        .updateDraft(sessionKey, {
          text: `draft for ${sessionKey}`,
          annotations: [browserAnnotation, transcriptAnnotation],
          attachments: [
            {
              id: `screen-${sessionKey}`,
              annotationId: browserAnnotation.id,
              type: "image",
              path: browserAnnotation.screenshotPath,
              name: "save.png",
            },
          ],
        });
    }

    appCommandStore(nativeComposeStore)
      .getState()
      .consumeBrowserAnnotations("env-1", [browserAnnotation.id]);

    for (const sessionKey of ["env-env-1:tab-a", "env-env-1:tab-b"]) {
      expect(appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)).toMatchObject({
        text: `draft for ${sessionKey}`,
        annotations: [transcriptAnnotation],
        attachments: [],
      });
    }
    expect(
      appCommandStore(nativeComposeStore).getState().drafts.get("env-env-2:tab-c"),
    ).toMatchObject({
      annotations: [browserAnnotation, transcriptAnnotation],
      attachments: [expect.objectContaining({ annotationId: browserAnnotation.id })],
    });
  });
  test("never consumes a browser note migrated into a durable web annotation thread", () => {
    const migrated = {
      id: "browser-migrated",
      source: "browser" as const,
      text: "button#save",
      comment: "Imported",
      migratedTo: "annotation-1",
    };
    const legacy = {
      id: "browser-legacy",
      source: "browser" as const,
      text: "button#cancel",
      comment: "Legacy",
    };
    for (const sessionKey of ["env-env-3:tab-a", "env-env-3:tab-b"]) {
      appCommandStore(nativeComposeStore)
        .getState()
        .updateDraft(sessionKey, {
          text: "draft",
          annotations: [migrated, legacy],
          attachments: [
            {
              id: `migrated-${sessionKey}`,
              annotationId: migrated.id,
              type: "image",
              path: "/workspace/.orkestrator/annotations/migrated.png",
              name: "migrated.png",
            },
          ],
        });
    }

    appCommandStore(nativeComposeStore)
      .getState()
      .consumeBrowserAnnotations("env-3", [migrated.id, legacy.id]);

    for (const sessionKey of ["env-env-3:tab-a", "env-env-3:tab-b"]) {
      const draft = appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey);
      expect(draft?.annotations).toEqual([migrated]);
      expect(draft?.attachments).toEqual([expect.objectContaining({ annotationId: migrated.id })]);
    }
  });
  describe("command selection", () => {
    const selection = {
      commandId: "claude:/review",
      bindingRevision: "rev-1",
      token: "/review",
      platform: "claude" as const,
      sessionId: "session-1",
    };

    test("survives argument edits byte-for-byte and drops when the token changes", () => {
      const sessionKey = "env-env-1:tab-select";
      const store = appCommandStore(nativeComposeStore).getState();
      store.updateDraft(sessionKey, { text: "/review ", commandSelection: selection });

      for (const text of [
        "/review src/a.ts",
        "/review\tsrc/a.ts  ",
        '/review "quoted"\nsecond line\n',
        "  /review keeps leading space",
      ]) {
        appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, { text });
        const draft = appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey);
        expect(draft?.text).toBe(text);
        expect(draft?.commandSelection).toEqual(selection);
      }

      for (const text of ["/reviews x", "/reviewx", "review x", "/Review x"]) {
        appCommandStore(nativeComposeStore)
          .getState()
          .updateDraft(sessionKey, { text: "/review ", commandSelection: selection });
        appCommandStore(nativeComposeStore).getState().updateDraft(sessionKey, { text });
        expect(
          appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.commandSelection,
        ).toBeUndefined();
      }
    });

    test("an explicit clear wins and non-text edits leave it alone", () => {
      const sessionKey = "env-env-1:tab-select-clear";
      const store = appCommandStore(nativeComposeStore).getState();
      store.updateDraft(sessionKey, { text: "/review ", commandSelection: selection });
      store.updateDraft(sessionKey, { attachments: [] });
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.commandSelection,
      ).toEqual(selection);
      store.updateDraft(sessionKey, { commandSelection: undefined });
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.commandSelection,
      ).toBeUndefined();
    });

    test("persists with the draft and restores a valid identity", () => {
      const sessionKey = "env-env-1:tab-select-persist";
      appCommandStore(nativeComposeStore)
        .getState()
        .updateDraft(sessionKey, { text: "/review x", commandSelection: selection });
      const metadata = nativeComposePersistenceStore.getState().draftMetadata?.get(sessionKey);
      expect(metadata).toMatchObject({ commandSelection: selection });

      appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
      const persistence = nativeComposePersistenceStore.getState();
      persistence.setDraftText(sessionKey, "/review x");
      persistence.setDraftMetadata?.(sessionKey, metadata);
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.commandSelection,
      ).toEqual(selection);
    });

    test("refuses malformed persisted identities", () => {
      const persistence = unassignedNativeComposePersistenceStore.getState();
      const bad = [
        { ...selection, commandId: "" },
        { ...selection, commandId: "has space" },
        { ...selection, commandId: "x".repeat(300) },
        { ...selection, token: "review" },
        { ...selection, token: "/re view" },
        { ...selection, bindingRevision: 7 },
        "not an object",
      ];
      bad.forEach((commandSelection, index) => {
        const sessionKey = `env-env-1:tab-bad-${index}`;
        persistence.setDraftMetadata?.(sessionKey, { mode: "build", commandSelection });
        expect(
          appCommandStore(nativeComposeStore).getState().drafts.get(sessionKey)?.commandSelection,
        ).toBeUndefined();
      });
    });
  });

  describe("guidance of a queued prompt that came back", () => {
    const sessionKey = "env-env-1:tab-guidance";
    const guidance = { before: "<context>\n\n", after: "" };
    const store = () => appCommandStore(nativeComposeStore).getState();
    const kept = () => store().drafts.get(sessionKey)?.guidance;

    test("survives edits and leaves once the composer is emptied", () => {
      store().updateDraft(sessionKey, { text: "Fix this", guidance });
      store().editComposerDraft(sessionKey, { text: "Fix that" });
      expect(kept()).toEqual(guidance);
      store().editComposerDraft(sessionKey, { text: "" });
      store().editComposerDraft(sessionKey, { text: "Something else" });
      expect(kept()).toBeUndefined();
    });

    test("survives its images being taken out and put back, but not new text without them", () => {
      const image = { id: "i", type: "image" as const, path: "/w/a.png", name: "a.png" };
      store().updateDraft(sessionKey, { attachments: [image], guidance });
      store().updateDraft(sessionKey, { attachments: [] });
      // Nothing left to send, so nothing for a later transfer to pick up.
      expect(
        nativeComposeDraftPersistValue(store().drafts.get(sessionKey)!).metadata,
      ).not.toHaveProperty("guidance");
      store().updateDraft(sessionKey, { attachments: [image] });
      expect(kept()).toEqual(guidance);
      store().updateDraft(sessionKey, { attachments: [] });
      store().editComposerDraft(sessionKey, { text: "Something else" });
      expect(kept()).toBeUndefined();
    });

    test("persists with the draft and refuses a malformed value", () => {
      store().updateDraft(sessionKey, { text: "Fix this", guidance });
      const metadata = nativeComposePersistenceStore.getState().draftMetadata?.get(sessionKey);
      store().clearDraft(sessionKey);
      const persistence = nativeComposePersistenceStore.getState();
      persistence.setDraftText(sessionKey, "Fix this");
      persistence.setDraftMetadata?.(sessionKey, metadata);
      expect(kept()).toEqual(guidance);

      store().clearDraft(sessionKey);
      persistence.setDraftMetadata?.(sessionKey, { mode: "build", guidance: { before: 1 } });
      expect(kept()).toBeUndefined();
    });
  });
});
