import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";

/**
 * Track dirty (unsaved) state for file editor tabs.
 * Each file tab can have modified content that hasn't been saved yet.
 */
interface FileDirtyEntry {
  /** The modified content that differs from disk */
  content: string;
  /** Original content loaded from disk (for comparison) */
  originalContent: string;
  /**
   * What the buffer was edited from, kept only while disk has since moved
   * (`originalContent` follows disk so the tab shows the real difference).
   */
  baseContent?: string;
  /**
   * A save was refused and the file could not be read back: it was deleted,
   * or it is no longer something the editor opens. Cleared when disk is read.
   */
  diskUnreadable?: "unreadable" | "missing";
  /** Changes when an external action explicitly replaces the editor document. */
  documentRevision?: number;
  /** Advances when a read, save or replacement changes the disk baseline. */
  diskRevision?: number;
}

/** The content a save requires the file to still hold. */
export function fileSaveBaseline(entry: FileDirtyEntry): string {
  return entry.baseContent ?? entry.originalContent;
}

/**
 * The editor's conflict state: the buffer has unsaved edits and the file on
 * disk is no longer what they were made from. Both versions are kept until the
 * user chooses: `disk` is the newer version as last read, the buffer is
 * `entry.content`. A save in this state is refused by the backend precondition
 * rather than replacing the newer work.
 */
export type FileSaveConflict =
  | { kind: "changed"; disk: string; mine: string }
  | { kind: "unreadable" | "missing"; mine: string };

export function fileSaveConflict(entry: FileDirtyEntry | undefined): FileSaveConflict | null {
  if (!entry) return null;
  if (entry.diskUnreadable) return { kind: entry.diskUnreadable, mine: entry.content };
  if (entry.baseContent === undefined || entry.content === entry.originalContent) return null;
  return { kind: "changed", disk: entry.originalContent, mine: entry.content };
}

function nextDiskRevision(
  entry?: FileDirtyEntry,
): Pick<FileDirtyEntry, "diskRevision" | "documentRevision"> {
  return {
    ...(entry?.documentRevision === undefined ? {} : { documentRevision: entry.documentRevision }),
    ...(entry ? { diskRevision: (entry.diskRevision ?? 0) + 1 } : {}),
  };
}

export interface FileDirtyState {
  /** Map of tabId -> dirty entry */
  dirtyFiles: Map<string, FileDirtyEntry>;

  /**
   * Set the original content when a file is loaded.
   * This establishes the baseline for dirty detection.
   */
  setOriginalContent: (tabId: string, content: string) => void;

  /**
   * Record what disk holds now without changing what a live buffer was edited
   * from, so a later save still reports the change instead of overwriting it.
   */
  observeDiskContent: (tabId: string, content: string) => void;

  /** Record that a refused save could not read the file back (see `diskUnreadable`). */
  markDiskUnreadable: (tabId: string, missing?: boolean) => void;

  /** Replace a document only while it is still the observed entry. */
  replaceDocument: (
    tabId: string,
    expected: FileDirtyEntry,
    content: string,
    fromDisk?: boolean,
  ) => boolean;

  /**
   * Update the current content for a file tab.
   * The file is considered dirty if content differs from originalContent.
   */
  setContent: (tabId: string, content: string) => void;

  /** Install a backend-restored dirty buffer without an intermediate clean state. */
  hydrateDraft: (
    tabId: string,
    content: string,
    originalContent: string,
    baseContent?: string,
  ) => void;

  /**
   * Mark a file as saved (resets the dirty state).
   * Call this after successfully saving the file.
   */
  markSaved: (tabId: string, savedContent: string) => void;

  /**
   * Check if a file tab has unsaved changes.
   */
  isDirty: (tabId: string) => boolean;

  /**
   * Get the current content for a file tab (for saving).
   */
  getContent: (tabId: string) => string | null;

  /**
   * Clear dirty state for a file tab (e.g., when tab is closed).
   */
  clearDirty: (tabId: string) => void;
}

/**
 * Per node (plan item 3012): a file tab's buffer belongs to the node whose
 * environment holds the file, and its drafts are kept there.
 */
export const fileDirtyStore = defineScopedStore<FileDirtyState>("file-dirty", () => (set, get) => ({
  dirtyFiles: new Map(),

  setOriginalContent: (tabId, content) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      const existing = newMap.get(tabId);
      if (existing) {
        // Update original, keep current content
        newMap.set(tabId, {
          content: existing.content,
          originalContent: content,
          ...nextDiskRevision(existing),
        });
      } else {
        // Initialize both to the same content (not dirty)
        newMap.set(tabId, { content, originalContent: content });
      }
      return { dirtyFiles: newMap };
    });
  },

  observeDiskContent: (tabId, content) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      const existing = newMap.get(tabId);
      if (
        !existing ||
        (!existing.diskUnreadable && existing.content === existing.originalContent)
      ) {
        newMap.set(tabId, { content, originalContent: content, ...nextDiskRevision(existing) });
        return { dirtyFiles: newMap };
      }
      const base = fileSaveBaseline(existing);
      newMap.set(tabId, {
        content: existing.content,
        originalContent: content,
        ...nextDiskRevision(existing),
        ...(base === content ? {} : { baseContent: base }),
      });
      return { dirtyFiles: newMap };
    });
  },

  markDiskUnreadable: (tabId, missing) => {
    set((state) => {
      const existing = state.dirtyFiles.get(tabId);
      if (!existing) return state;
      const newMap = new Map(state.dirtyFiles);
      newMap.set(tabId, {
        ...existing,
        ...nextDiskRevision(existing),
        diskUnreadable: missing ? "missing" : "unreadable",
      });
      return { dirtyFiles: newMap };
    });
  },

  replaceDocument: (tabId, expected, content, fromDisk) => {
    const current = get().dirtyFiles;
    if (current.get(tabId) !== expected) return false;
    const dirtyFiles = new Map(current);
    dirtyFiles.set(tabId, {
      ...(fromDisk ? { originalContent: content } : expected),
      content,
      ...nextDiskRevision(expected),
      documentRevision: (expected.documentRevision ?? 0) + 1,
    });
    set({ dirtyFiles });
    return true;
  },

  setContent: (tabId, content) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      const existing = newMap.get(tabId);
      if (existing) {
        if (existing.content === content) return state;
        newMap.set(tabId, { ...existing, content });
      } else {
        // Content set without original - treat original as empty
        newMap.set(tabId, { content, originalContent: "" });
      }
      return { dirtyFiles: newMap };
    });
  },

  hydrateDraft: (tabId, content, originalContent, baseContent) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      newMap.set(tabId, {
        content,
        originalContent,
        ...nextDiskRevision(state.dirtyFiles.get(tabId)),
        ...(baseContent === undefined || baseContent === originalContent ? {} : { baseContent }),
      });
      return { dirtyFiles: newMap };
    });
  },

  markSaved: (tabId, savedContent) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      // After save, both original and current are the saved content
      newMap.set(tabId, {
        content: savedContent,
        originalContent: savedContent,
        ...nextDiskRevision(state.dirtyFiles.get(tabId)),
      });
      return { dirtyFiles: newMap };
    });
  },

  isDirty: (tabId) => {
    const entry = get().dirtyFiles.get(tabId);
    if (!entry) return false;
    return entry.content !== entry.originalContent;
  },

  getContent: (tabId) => {
    const entry = get().dirtyFiles.get(tabId);
    return entry?.content ?? null;
  },

  clearDirty: (tabId) => {
    set((state) => {
      const newMap = new Map(state.dirtyFiles);
      newMap.delete(tabId);
      return { dirtyFiles: newMap };
    });
  },
}));

/** Reads the nearest node scope's file buffers; other code uses `scope.store(fileDirtyStore)`. */
export const useFileDirtyStore = scopedStoreHook(fileDirtyStore);
