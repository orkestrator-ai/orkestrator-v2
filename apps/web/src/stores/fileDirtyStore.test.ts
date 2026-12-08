import { beforeEach, describe, expect, test } from "bun:test";
import { fileDirtyStore, fileSaveBaseline, fileSaveConflict } from "./fileDirtyStore";
import { appCommandStore } from "@/test/app-command-store";

beforeEach(() => {
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
});

describe("fileDirtyStore", () => {
  test("tracks edits against the loaded disk baseline", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.setOriginalContent("tab", "disk");
    expect(store.getContent("tab")).toBe("disk");
    expect(store.isDirty("tab")).toBe(false);

    store.setContent("tab", "edited");
    expect(store.getContent("tab")).toBe("edited");
    expect(store.isDirty("tab")).toBe(true);

    store.markSaved("tab", "edited");
    expect(store.isDirty("tab")).toBe(false);
    expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.get("tab")).toEqual({
      content: "edited",
      originalContent: "edited",
      diskRevision: 1,
    });
  });

  test("preserves a live buffer when the disk baseline is refreshed", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.hydrateDraft("tab", "newer buffer", "old disk");
    store.setOriginalContent("tab", "new disk");

    expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.get("tab")).toEqual({
      content: "newer buffer",
      originalContent: "new disk",
      diskRevision: 1,
    });
    expect(store.isDirty("tab")).toBe(true);
  });

  test("treats content without a baseline as an edit from an empty file", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.setContent("tab", "new file");

    expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.get("tab")).toEqual({
      content: "new file",
      originalContent: "",
    });
    expect(store.getContent("missing")).toBeNull();
    expect(store.isDirty("missing")).toBe(false);
  });

  test("clears an explicitly closed tab without affecting other buffers", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.hydrateDraft("closed", "edited", "disk");
    store.hydrateDraft("kept", "other edit", "other disk");

    store.clearDirty("closed");

    expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("closed")).toBe(false);
    expect(store.getContent("kept")).toBe("other edit");
  });

  test("observing disk keeps the buffer's baseline until a save or fresh load", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.setOriginalContent("baseline", "loaded");
    store.setContent("baseline", "edited");
    store.observeDiskContent("baseline", "moved on disk");

    const entry = () => appCommandStore(fileDirtyStore).getState().dirtyFiles.get("baseline")!;
    expect(entry().originalContent).toBe("moved on disk");
    expect(fileSaveBaseline(entry())).toBe("loaded");

    // Disk coming back to the baseline needs no separate record.
    store.observeDiskContent("baseline", "loaded");
    expect(entry().baseContent).toBeUndefined();

    store.observeDiskContent("baseline", "moved again");
    store.markSaved("baseline", "edited");
    expect(fileSaveBaseline(entry())).toBe("edited");

    store.observeDiskContent("baseline", "moved after save");
    store.setOriginalContent("baseline", "loaded fresh");
    expect(fileSaveBaseline(entry())).toBe("loaded fresh");
  });

  test("a restored draft checks against what it was edited from", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    store.hydrateDraft("draft", "edited", "disk now", "edited from");
    expect(
      fileSaveBaseline(appCommandStore(fileDirtyStore).getState().dirtyFiles.get("draft")!),
    ).toBe("edited from");
  });

  test("reports a conflict only while unsaved edits sit on a file that moved", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    const entry = () => appCommandStore(fileDirtyStore).getState().dirtyFiles.get("tab");
    expect(fileSaveConflict(undefined)).toBeNull();
    store.setOriginalContent("tab", "loaded");
    store.setContent("tab", "mine");
    expect(fileSaveConflict(entry())).toBeNull();

    store.observeDiskContent("tab", "theirs");
    expect(fileSaveConflict(entry())).toEqual({ kind: "changed", disk: "theirs", mine: "mine" });

    // Editing during the conflict keeps both versions apart.
    store.setContent("tab", "merged");
    expect(fileSaveConflict(entry())).toEqual({ kind: "changed", disk: "theirs", mine: "merged" });

    // A buffer that already matches disk has nothing to resolve.
    store.setContent("tab", "theirs");
    expect(fileSaveConflict(entry())).toBeNull();
  });

  test("an unreadable disk is a conflict until disk is read again", () => {
    const store = appCommandStore(fileDirtyStore).getState();
    const entry = () => appCommandStore(fileDirtyStore).getState().dirtyFiles.get("tab");
    store.markDiskUnreadable("missing");
    expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("missing")).toBe(false);

    store.setOriginalContent("tab", "loaded");
    store.setContent("tab", "mine");
    store.markDiskUnreadable("tab");
    expect(fileSaveConflict(entry())).toEqual({ kind: "unreadable", mine: "mine" });
    store.setContent("tab", "mine, edited");
    expect(fileSaveConflict(entry())).toEqual({ kind: "unreadable", mine: "mine, edited" });

    store.observeDiskContent("tab", "back again");
    expect(fileSaveConflict(entry())).toEqual({
      kind: "changed",
      disk: "back again",
      mine: "mine, edited",
    });
    store.markSaved("tab", "mine, edited");
    expect(fileSaveConflict(entry())).toBeNull();
  });
});
