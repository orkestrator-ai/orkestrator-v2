import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { ProjectNotesHistory } from "@orkestrator/protocol/project-notes";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import * as backend from "@/lib/backend";
import { createKanbanApi } from "@/lib/backend/kanban";
import { backendApiForScope } from "@/lib/backend/client";
import { formatTranscriptTimestamp } from "@/lib/format-transcript-timestamp";
import { createLogger, formatLogError } from "@/lib/logger";
import { useNodeScope } from "@/lib/node-scope/providers";
import { cn } from "@/lib/utils";
import { kanbanStore, useKanbanStore } from "@/stores/kanbanStore";
import { NOTES_CODE_COLUMN_CLASS } from "./project-notes-layout";

const log = createLogger("web.kanban");

/** The list entry for the text in use, beside the ids of the earlier versions. */
const CURRENT = "current";

type Entry = Omit<ProjectNotesHistory["versions"][number], "id">;

function EntryButton({
  entry,
  label,
  selected,
  onSelect,
}: {
  entry: Entry;
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left text-sm focus-hairline",
        selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
      )}
    >
      <span className="font-medium">{label}</span>
      <span className="text-xs text-muted-foreground">
        {entry.savedBy === "coordinator" ? "Coordinator" : "You"} on {entry.machineName}
      </span>
      {entry.conflict && <span className="text-xs text-amber-300">Set aside: choose</span>}
    </button>
  );
}

/**
 * The project's earlier notes: read one, make it current again, or settle one
 * that was set aside because it was saved elsewhere over different notes.
 */
export function ProjectNotesHistoryDialog({
  projectId,
  open,
  onOpenChange,
  hasDraft,
  returnFocus,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasDraft: boolean;
  /** Takes the focus on close: the button that opened this may be gone by then. */
  returnFocus: () => void;
}) {
  const scope = useNodeScope();
  const api = useMemo(
    () =>
      backendApiForScope(scope, createKanbanApi, {
        listProjectNotesVersions: backend.listProjectNotesVersions,
        getProjectNotesVersion: backend.getProjectNotesVersion,
        restoreProjectNotesVersion: backend.restoreProjectNotesVersion,
        dismissProjectNotesConflict: backend.dismissProjectNotesConflict,
      }),
    [scope],
  );
  const notes = useKanbanStore((s) => s.notes);
  const revision = useKanbanStore((s) => s.notesRevision);
  const undecided = useKanbanStore((s) => s.notesUndecided);
  const [history, setHistory] = useState<ProjectNotesHistory | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState<{ id: string; content: string } | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // What the last action said. A list or a version read after it does not
  // take it away: it stays until the user picks a version or acts again.
  const [notice, setNotice] = useState<string | null>(null);
  // The version that could not be read, and how often it was asked for again.
  const [unread, setUnread] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // It stays mounted while closed; each opening starts on what waits for a choice.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setPicked(null);
      setListError(null);
      setNotice(null);
      setUnread(null);
    }
  }
  const pick = (id: string) => {
    setPicked(id);
    setNotice(null);
    setUnread(null);
  };

  const logFailure = useCallback(
    (action: string, cause: unknown) =>
      log.warn("notes.history-failed", { projectId, action, error: formatLogError(cause) }),
    [projectId],
  );

  // Read again whenever the notes move, whoever moved them.
  useEffect(() => {
    if (!open) return;
    let live = true;
    const load = async () => {
      try {
        const next = await api.listProjectNotesVersions(projectId);
        if (!live) return;
        setHistory(next);
        // Hold on to what the dialog opened on: a version added later must not
        // take its place under the restore button.
        const first = next.versions.find((version) => version.conflict) ?? next.versions[0];
        setPicked((id) => id ?? first?.id ?? CURRENT);
        setListError(null);
      } catch (cause) {
        if (!live) return;
        if (incompatibility(cause, "list_project_notes_versions")?.code === "unknown-command") {
          setListError("This machine runs an older Orkestrator, which keeps no earlier versions.");
        } else {
          logFailure("list", cause);
          setListError("Could not load the earlier versions. Close this and try again.");
        }
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [api, logFailure, open, projectId, revision, undecided]);

  // What waits for a choice comes first, and is what the dialog opens on.
  const all = history?.versions ?? [];
  const versions = [
    ...all.filter((version) => version.conflict),
    ...all.filter((version) => !version.conflict),
  ];
  // A picked version that is no longer kept leaves the current notes on show.
  const selected =
    picked === null ? versions[0] : versions.find((version) => version.id === picked);
  const selectedId = selected?.id;

  useEffect(() => {
    if (!open || !selectedId) return;
    let live = true;
    const load = async () => {
      try {
        const version = await api.getProjectNotesVersion(projectId, selectedId);
        if (live) setText({ id: version.id, content: version.content });
      } catch (cause) {
        if (!live) return;
        logFailure("read", cause);
        setUnread(selectedId);
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [api, attempt, logFailure, open, projectId, selectedId]);

  const act = async (action: string, run: () => Promise<string | null>) => {
    setBusy(true);
    setNotice(null);
    try {
      const problem = await run();
      if (mounted.current) {
        setNotice(problem);
        if (!problem) setPicked(CURRENT);
      }
      // The store holds one project's notes. After a switch they are another
      // project's, and loading these would take that editor away.
      const store = scope.store(kanbanStore).getState();
      if (store.currentNotesProjectId === projectId) await store.loadNotes(projectId);
    } catch (cause) {
      logFailure(action, cause);
      if (mounted.current) {
        setNotice("This did not work. The notes were not changed; try again.");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const restore = (versionId: string) =>
    act("restore", async () =>
      (await api.restoreProjectNotesVersion(projectId, versionId, revision)).conflict
        ? "The notes changed in the meantime and nothing was restored. Look at them again first."
        : null,
    );
  const keepCurrent = (versionId: string) =>
    act("dismiss", async () => {
      await api.dismissProjectNotesConflict(projectId, versionId);
      return null;
    });

  const shown = selected ? (text?.id === selected.id ? text.content : null) : notes;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="5xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Notes history</DialogTitle>
          <DialogDescription>
            Restoring a version makes it the current notes. The notes it replaces are kept here.
          </DialogDescription>
        </DialogHeader>
        {[listError, notice].map(
          (message) =>
            message && (
              <p key={message} role="alert" className="text-sm text-failure">
                {message}
              </p>
            ),
        )}
        {!history && !listError && (
          <div role="status" aria-label="Loading earlier versions" className="flex gap-4">
            <Skeleton className="h-64 w-52" />
            <Skeleton className="h-64 flex-1" />
          </div>
        )}
        {history && (
          <div className="flex min-h-0 flex-col gap-4 sm:h-[60vh] sm:flex-row">
            <div className="flex max-h-48 shrink-0 flex-col gap-1 overflow-y-auto sm:max-h-none sm:w-56">
              <EntryButton
                entry={history.current}
                label="Current notes"
                selected={!selected}
                onSelect={() => pick(CURRENT)}
              />
              {versions.map((version) => (
                <EntryButton
                  key={version.id}
                  entry={version}
                  label={formatTranscriptTimestamp(version.savedAt)}
                  selected={version.id === selectedId}
                  onSelect={() => pick(version.id)}
                />
              ))}
              {versions.length === 0 && (
                <p className="px-3 py-2 text-sm text-muted-foreground">No earlier versions yet.</p>
              )}
            </div>
            {shown === null && unread === selectedId ? (
              <div className="flex min-h-64 flex-1 flex-col items-center justify-center gap-3 rounded-md border border-border bg-muted/40 p-3">
                <p role="alert" className="text-sm text-failure">
                  Could not load this version.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setUnread(null);
                    setAttempt((count) => count + 1);
                  }}
                >
                  Try again
                </Button>
              </div>
            ) : shown === null ? (
              <Skeleton className="min-h-64 flex-1" />
            ) : (
              <pre
                aria-label="Notes text"
                className="min-h-64 min-w-0 flex-1 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                <span className={cn("block", NOTES_CODE_COLUMN_CLASS)}>
                  {shown || "Empty notes"}
                </span>
              </pre>
            )}
          </div>
        )}
        {selected && (
          <DialogFooter className="sm:items-center">
            {hasDraft && (
              <p className="text-xs text-muted-foreground sm:mr-auto">
                Your unsaved changes stay in the editor.
              </p>
            )}
            {selected.conflict && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void keepCurrent(selected.id)}
              >
                Keep current notes
              </Button>
            )}
            <Button
              size="sm"
              disabled={busy || shown === null}
              onClick={() => void restore(selected.id)}
            >
              {selected.conflict ? "Use this version" : "Restore this version"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
