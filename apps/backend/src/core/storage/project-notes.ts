import { createHash } from "node:crypto";
import {
  hasProjectNotes,
  PROJECT_NOTES_LIMITS,
  type ProjectNotesAuthor,
  type ProjectNotesMachine,
  type ProjectNotesVersion,
} from "@orkestrator/protocol/project-notes";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import type { KanbanProjectRemovalStore } from "./kanban-project-removal.js";
import type { ProjectNotes } from "./shared-core.js";
import { isRecord, nowIso, randomUUID } from "./shared.js";

/**
 * Each project's notes with their earlier versions, and what the command
 * machine knows of the copies on other machines (`project-notes`, one row per
 * project). A collaborator of `KanbanRepository`, reached as `storage.kanban`.
 *
 * Text is never only replaced: whatever a write puts in place of the current
 * text, the current text joins `versions` in the same row write. Sync
 * (`nodes/node-notes-sync.ts`) goes through the same rule on both machines.
 */

/** What the command machine last saw of a project's notes on another machine. */
interface NotesPeer {
  /** The project's id there; a project removed and added again starts over. */
  projectId: string;
  /** Digest of the last text both machines held. */
  digest?: string;
  /** Digest of that machine's text already set aside as a conflict. */
  setAside?: string;
  /**
   * A text sent there whose answer has not arrived, and the revision it was
   * sent over. Until that machine is read again it may hold either text.
   */
  sending?: { digest: string; revision: number };
}

interface StoredNotes extends ProjectNotes {
  versions?: ProjectNotesVersion[];
  peers?: Record<string, NotesPeer>;
}

export interface CommittedNotes {
  /** The expected revision was stale and the current text differs from the one sent. */
  conflict: boolean;
  note: ProjectNotes;
}

/** A project's text as another machine reported it. */
export interface RemoteNotes {
  nodeId: string;
  nodeName: string;
  /** The project's id on that machine. */
  projectId: string;
  /** Zero: that machine has no notes row, which never means "cleared". */
  revision: number;
  digest: string;
  /** Absent when that machine was told this digest is known and left the text out. */
  content?: string;
  savedAt: string;
  savedBy?: ProjectNotesAuthor;
}

/** What the command machine should do after comparing one machine's notes. */
export type NotesMergeResult =
  /** Both hold the same text, or neither has any. */
  | { action: "none"; note: ProjectNotes }
  /** That machine's text is now current here. */
  | { action: "adopted"; note: ProjectNotes }
  /** Its text is needed after all: read it again without naming a known digest. */
  | { action: "reread" }
  /** That machine should take `note`; its own text is an earlier version, or was set aside. */
  | { action: "send"; note: ProjectNotes; conflict: boolean };

export function projectNotesDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function settled({ conflict: _conflict, ...version }: ProjectNotesVersion): ProjectNotesVersion {
  return version;
}

/**
 * The earlier versions within their bounds, newest first. Only their number is
 * bounded here: none is dropped for its size, because each is at most
 * `PROJECT_NOTES_LIMITS.maxChars` long and the user may still have to choose it.
 */
function boundedVersions(versions: ProjectNotesVersion[]): ProjectNotesVersion[] {
  const kept: ProjectNotesVersion[] = [];
  let ordinary = 0;
  let undecided = 0;
  for (const version of versions) {
    const entry =
      version.conflict && undecided >= PROJECT_NOTES_LIMITS.maxUndecidedVersions
        ? settled(version)
        : version;
    if (!entry.conflict && ordinary >= PROJECT_NOTES_LIMITS.maxVersions) continue;
    if (entry.conflict) undecided += 1;
    else ordinary += 1;
    kept.push(entry);
  }
  return kept;
}

function storedNotes(row: unknown): StoredNotes | undefined {
  if (!isRecord(row) || typeof row.content !== "string") return undefined;
  // Notes written before revisions were introduced are already a first commit.
  return { ...(row as unknown as StoredNotes), revision: (row.revision as number) ?? 1 };
}

/** The notes without their versions and sync state, as every reader gets them. */
function visible(projectId: string, stored: StoredNotes | undefined): ProjectNotes {
  // Revision zero is reserved for the absence of a row.
  if (!stored) return { projectId, content: "", revision: 0, updatedAt: nowIso() };
  const { versions, peers: _peers, ...note } = stored;
  const undecided = versions?.filter(
    (version) => version.conflict && version.content !== stored.content,
  ).length;
  return undecided ? { ...note, undecided } : note;
}

function versionOf(stored: StoredNotes, conflict: boolean): ProjectNotesVersion {
  return {
    id: randomUUID(),
    revision: stored.revision,
    content: stored.content,
    savedAt: stored.updatedAt,
    ...(stored.savedBy ? { savedBy: stored.savedBy } : {}),
    ...(stored.machine ? { machine: stored.machine } : {}),
    ...(conflict ? { conflict: true as const } : {}),
  };
}

interface NextText {
  content: string;
  savedAt?: string;
  savedBy?: ProjectNotesAuthor;
  machine?: ProjectNotesMachine;
}

/**
 * The row with `next` as its text and the text it replaces as its newest
 * version, cleared notes included. A version set aside with the same text as
 * `next` is settled: that text was chosen, here or on another machine.
 */
function replaced(
  projectId: string,
  stored: StoredNotes | undefined,
  next: NextText,
  options: { conflict?: boolean } = {},
): StoredNotes {
  const versions = (stored?.versions ?? []).map((version) =>
    version.conflict && version.content === next.content ? settled(version) : version,
  );
  if (stored) versions.unshift(versionOf(stored, options.conflict ?? false));
  return {
    projectId,
    content: next.content,
    updatedAt: next.savedAt ?? nowIso(),
    revision: (stored?.revision ?? 0) + 1,
    ...(next.savedBy ? { savedBy: next.savedBy } : {}),
    ...(next.machine ? { machine: next.machine } : {}),
    ...(versions.length ? { versions: boundedVersions(versions) } : {}),
    ...(stored?.peers ? { peers: stored.peers } : {}),
  };
}

function assertRevision(revision: number | undefined): void {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))
    throw new Error("Invalid notes revision");
}

export class ProjectNotesStore {
  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    private readonly removal: KanbanProjectRemovalStore,
  ) {}

  private read(projectId: string, options?: { unreadable?: "throw" }): StoredNotes | undefined {
    const file = this.files.projectNotesFile();
    const row = this.context.loadStoreRow(file, projectId, options);
    const stored = storedNotes(row);
    if (
      !stored &&
      options?.unreadable === "throw" &&
      (row !== undefined || this.context.storeHeldAsDocument(file))
    ) {
      throw new Error("Project notes are unreadable");
    }
    return stored;
  }

  /** One transaction over a project's row; announces it when it was written. */
  private update<T>(
    projectId: string,
    mutate: (stored: StoredNotes | undefined) => { result: T; value?: StoredNotes },
    announce: (result: T) => boolean = () => true,
  ): T {
    let written = false;
    const result = this.context.updateStoreRow<T>(
      this.files.projectNotesFile(),
      projectId,
      (current) => {
        // Inside the row's transaction, so a removal's delete cannot pass it.
        this.removal.assertAcceptsContent(projectId);
        const { result, value } = mutate(storedNotes(current));
        written = value !== undefined;
        return value === undefined ? { result } : { result, value };
      },
    );
    if (written && announce(result)) this.context.changes.announce("project-notes", projectId);
    return result;
  }

  /** Damaged notes read as none, unless `unreadable: "throw"` for a caller that must tell them apart. */
  get(projectId: string, options?: { unreadable?: "throw" }): ProjectNotes {
    return visible(projectId, this.read(projectId, options));
  }

  /**
   * Saves a text over the revision it was written against. A stale revision
   * changes nothing and returns the current text; the same text again is an
   * acknowledgement, so a save whose answer was lost can be repeated. A text
   * too long to share with other machines is refused.
   */
  commit(
    projectId: string,
    content: string,
    options: {
      expectedRevision?: number;
      savedBy?: ProjectNotesAuthor;
      keepRefused?: boolean;
    } = {},
  ): CommittedNotes {
    const { expectedRevision, savedBy = "user", keepRefused } = options;
    assertRevision(expectedRevision);
    return this.update<CommittedNotes>(projectId, (stored) => {
      if (stored && stored.content === content) {
        return { result: { conflict: false, note: visible(projectId, stored) } };
      }
      if (content.length > PROJECT_NOTES_LIMITS.maxChars) {
        throw new Error(
          `Project notes can have at most ${PROJECT_NOTES_LIMITS.maxChars} characters.`,
        );
      }
      if (expectedRevision !== undefined && (stored?.revision ?? 0) !== expectedRevision) {
        const result = { conflict: true, note: visible(projectId, stored) };
        const versions = stored?.versions ?? [];
        const kept = versions.some((version) => version.content === content);
        if (!keepRefused || !stored || kept || !hasProjectNotes(content)) return { result };
        const refused: ProjectNotesVersion = {
          id: randomUUID(),
          content,
          savedAt: nowIso(),
          savedBy,
          conflict: true,
        };
        return {
          result,
          value: { ...stored, versions: boundedVersions([refused, ...versions]) },
        };
      }
      const value = replaced(projectId, stored, { content, savedBy });
      return { result: { conflict: false, note: visible(projectId, value) }, value };
    });
  }

  /** The current text and the earlier ones, newest first. */
  history(projectId: string): { note: ProjectNotes; versions: ProjectNotesVersion[] } {
    const stored = this.read(projectId);
    return { note: visible(projectId, stored), versions: stored?.versions ?? [] };
  }

  /**
   * Makes an earlier version current again, as a new revision of its own even
   * when the current text says the same: the user chose it now.
   */
  restore(projectId: string, versionId: string, expectedRevision: number): CommittedNotes {
    assertRevision(expectedRevision);
    return this.update<CommittedNotes>(projectId, (stored) => {
      const version = stored?.versions?.find((candidate) => candidate.id === versionId);
      if (!stored || !version) throw new Error("This version of the notes is no longer kept");
      if (stored.revision !== expectedRevision) {
        return { result: { conflict: true, note: visible(projectId, stored) } };
      }
      const value = replaced(projectId, stored, { content: version.content, savedBy: "user" });
      return { result: { conflict: false, note: visible(projectId, value) }, value };
    });
  }

  /**
   * The user keeps the current text: the version stays, no longer asking for a
   * choice, and so does the same text set aside for another machine.
   */
  dismissConflict(projectId: string, versionId: string): void {
    this.update<void>(projectId, (stored) => {
      const version = stored?.versions?.find((candidate) => candidate.id === versionId);
      if (!stored || !version?.conflict) return { result: undefined };
      return {
        result: undefined,
        value: {
          ...stored,
          versions: boundedVersions(
            stored.versions!.map((candidate) =>
              candidate.conflict && candidate.content === version.content
                ? settled(candidate)
                : candidate,
            ),
          ),
        },
      };
    });
  }

  /** On the command machine: the digest of the last text `nodeId` and this machine shared. */
  sharedDigest(projectId: string, nodeId: string, remoteProjectId: string): string | undefined {
    const peer = this.read(projectId)?.peers?.[nodeId];
    return peer?.projectId === remoteProjectId ? peer.digest : undefined;
  }

  /**
   * On the command machine: compares another machine's notes with these. A
   * side that did not change since both held the same text follows the other.
   * When both changed, this machine's text stays current and the other is
   * kept as a version for the user to choose. The choice, the texts and what
   * is remembered of that machine are one write, so a crash or a lost answer
   * only makes the next pass find the same thing again.
   *
   * After a text was sent and its answer lost ({@link recordSending}), that
   * machine holding it is the answer. Holding another text at a later revision
   * means somebody edited there since, even when it is the one shared before:
   * the user may have gone back to it.
   */
  mergeRemote(projectId: string, remote: RemoteNotes): NotesMergeResult {
    const remoteDigest = remote.digest;
    return this.update<NotesMergeResult>(
      projectId,
      (stored) => {
        const note = visible(projectId, stored);
        const localDigest = projectNotesDigest(note.content);
        const known = stored?.peers?.[remote.nodeId];
        const peer = known?.projectId === remote.projectId ? known : undefined;
        const withPeer = (value: StoredNotes, next: NotesPeer): StoredNotes => ({
          ...value,
          peers: { ...value.peers, [remote.nodeId]: next },
        });
        const agreed: NotesPeer = { projectId: remote.projectId, digest: remoteDigest };

        if (remoteDigest === localDigest) {
          if (!stored || (peer?.digest === remoteDigest && !peer.setAside && !peer.sending)) {
            return { result: { action: "none", note } };
          }
          return { result: { action: "none", note }, value: withPeer(stored, agreed) };
        }
        const localBlank = !hasProjectNotes(note.content);
        const remoteBlank = remote.content !== undefined && !hasProjectNotes(remote.content);
        const { sending } = peer ?? {};
        const arrived = sending?.digest === remoteDigest;
        const shared = arrived ? remoteDigest : peer?.digest;
        const editedSinceSend = !!sending && !arrived && remote.revision !== sending.revision;
        const remoteUnchanged =
          remote.revision === 0 ||
          (shared
            ? shared === remoteDigest && !editedSinceSend && peer?.setAside !== remoteDigest
            : remoteBlank);
        if (remoteUnchanged) {
          return stored
            ? { result: { action: "send", note, conflict: false } }
            : { result: { action: "none", note } };
        }
        const { content } = remote;
        if (content === undefined) return { result: { action: "reread" } };
        if (shared ? shared === localDigest : localBlank) {
          const value = withPeer(
            replaced(projectId, stored, {
              content,
              savedAt: remote.savedAt,
              savedBy: remote.savedBy,
              machine: { nodeId: remote.nodeId, name: remote.nodeName },
            }),
            agreed,
          );
          return { result: { action: "adopted", note: visible(projectId, value) }, value };
        }
        // Both changed. `stored` exists: a missing row is blank and has no peers.
        const send: NotesMergeResult = { action: "send", note, conflict: !remoteBlank };
        if (remoteBlank || peer?.setAside === remoteDigest || !stored) return { result: send };
        // Only the same machine's waiting copy of this text is replaced; what was
        // current here before keeps its place in the history.
        const versions = (stored.versions ?? []).filter(
          (version) =>
            !version.conflict ||
            version.revision !== undefined ||
            version.machine?.nodeId !== remote.nodeId ||
            version.content !== content,
        );
        const setAside: ProjectNotesVersion = {
          id: randomUUID(),
          content,
          savedAt: remote.savedAt,
          ...(remote.savedBy ? { savedBy: remote.savedBy } : {}),
          machine: { nodeId: remote.nodeId, name: remote.nodeName },
          conflict: true,
        };
        return {
          result: send,
          value: withPeer(
            { ...stored, versions: boundedVersions([setAside, ...versions]) },
            { ...peer, projectId: remote.projectId, setAside: remoteDigest },
          ),
        };
      },
      // Remembering that both sides agree changes nothing a reader sees.
      (result) => result.action === "adopted" || result.action === "send",
    );
  }

  /** Changes only what is remembered of `nodeId`, which no reader sees. */
  private updatePeer(
    projectId: string,
    nodeId: string,
    next: (known: NotesPeer | undefined) => NotesPeer,
  ): void {
    this.update<void>(
      projectId,
      (stored) =>
        stored
          ? {
              result: undefined,
              value: {
                ...stored,
                peers: { ...stored.peers, [nodeId]: next(stored.peers?.[nodeId]) },
              },
            }
          : { result: undefined },
      () => false,
    );
  }

  /** On the command machine: this text is about to be sent over `revision` there. */
  recordSending(
    projectId: string,
    nodeId: string,
    remoteProjectId: string,
    sent: { content: string; revision: number },
  ): void {
    this.updatePeer(projectId, nodeId, (known) => ({
      ...(known?.projectId === remoteProjectId ? known : {}),
      projectId: remoteProjectId,
      sending: { digest: projectNotesDigest(sent.content), revision: sent.revision },
    }));
  }

  /** On the command machine: `nodeId` acknowledged holding this text. */
  recordShared(projectId: string, nodeId: string, remoteProjectId: string, content: string): void {
    this.updatePeer(projectId, nodeId, () => ({
      projectId: remoteProjectId,
      digest: projectNotesDigest(content),
    }));
  }

  /**
   * On a machine another one leads: takes the shared text over the revision
   * the command machine read. What it replaces becomes a version, marked for
   * the user's choice when both machines had changed the notes.
   */
  applyShared(
    projectId: string,
    next: NextText,
    options: { expectedRevision: number; conflict: boolean },
  ): CommittedNotes {
    assertRevision(options.expectedRevision);
    return this.update<CommittedNotes>(projectId, (stored) => {
      if (stored && stored.content === next.content) {
        return { result: { conflict: false, note: visible(projectId, stored) } };
      }
      if ((stored?.revision ?? 0) !== options.expectedRevision) {
        return { result: { conflict: true, note: visible(projectId, stored) } };
      }
      const value = replaced(projectId, stored, next, { conflict: options.conflict });
      return { result: { conflict: false, note: visible(projectId, value) }, value };
    });
  }
}
