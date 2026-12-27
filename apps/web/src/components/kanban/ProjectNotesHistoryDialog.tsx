import { useCallback, useEffect, useMemo, useState } from "react";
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
import { useKanbanStore } from "@/stores/kanbanStore";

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
      {entry.conflict && <span className="text-xs text-warning">Set aside: choose</span>}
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
  const loadNotes = useKanbanStore((s) => s.loadNotes);
  const [history, setHistory] = useState<ProjectNotesHistory | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState<{ id: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // It stays mounted while closed; each opening starts on what waits for a choice.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setPicked(null);
      setError(null);
    }
  }

  const fail = useCallback(
    (action: string, message: string, cause: unknown) => {
      log.warn("notes.history-failed", { projectId, action, error: formatLogError(cause) });
      setError(message);
    },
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
        setError(null);
      } catch (cause) {
        if (!live) return;
        if (incompatibility(cause, "list_project_notes_versions")?.code === "unknown-command") {
          setError("This machine runs an older Orkestrator, which keeps no earlier versions.");
        } else {
          fail("list", "Could not load the earlier versions. Close this and try again.", cause);
        }
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [api, fail, open, projectId, revision, undecided]);

  // What waits for a choice comes first, and is what the dialog opens on.
  const all = history?.versions ?? [];
  const versions = [
    ...all.filter((version) => version.conflict),
    ...all.filter((version) => !version.conflict),
  ];
  const selected =
    versions.find((version) => version.id === picked) ??
    (picked === CURRENT ? undefined : versions[0]);
  const selectedId = selected?.id;

  useEffect(() => {
    if (!open || !selectedId) return;
    let live = true;
    const load = async () => {
      try {
        const version = await api.getProjectNotesVersion(projectId, selectedId);
        if (live) setText({ id: version.id, content: version.content });
      } catch (cause) {
        if (live) fail("read", "Could not load this version.", cause);
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [api, fail, open, projectId, selectedId]);

  const act = async (action: string, run: () => Promise<string | null>) => {
    setBusy(true);
    try {
      const problem = await run();
      setError(problem);
      if (!problem) setPicked(CURRENT);
      await loadNotes(projectId);
    } catch (cause) {
      fail(action, "This did not work. The notes were not changed; try again.", cause);
    } finally {
      setBusy(false);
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
        size="4xl"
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
        {error && (
          <p role="alert" className="text-sm text-failure">
            {error}
          </p>
        )}
        {!history && !error && (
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
                onSelect={() => setPicked(CURRENT)}
              />
              {versions.map((version) => (
                <EntryButton
                  key={version.id}
                  entry={version}
                  label={formatTranscriptTimestamp(version.savedAt)}
                  selected={version.id === selectedId}
                  onSelect={() => setPicked(version.id)}
                />
              ))}
              {versions.length === 0 && (
                <p className="px-3 py-2 text-sm text-muted-foreground">No earlier versions yet.</p>
              )}
            </div>
            {shown === null ? (
              <Skeleton className="min-h-64 flex-1" />
            ) : (
              <pre
                aria-label="Notes text"
                className="min-h-64 min-w-0 flex-1 overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {shown || "Empty notes"}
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
