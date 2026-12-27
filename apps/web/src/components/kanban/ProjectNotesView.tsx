import { useState, useLayoutEffect, useEffect, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { History, Info } from "lucide-react";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { useKanbanStore } from "@/stores/kanbanStore";
import { useProjectStore } from "@/stores";
import { useDurableComposeDraft } from "@/hooks/useDurableComposeDraft";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.kanban");

const ProjectNotesHistoryDialog = lazyWithPreload(
  async () => (await import("./ProjectNotesHistoryDialog")).ProjectNotesHistoryDialog,
);

interface ProjectNotesViewProps {
  projectId: string;
}

export function ProjectNotesView({ projectId }: ProjectNotesViewProps) {
  const notes = useKanbanStore((s) => s.notes);
  const loadNotes = useKanbanStore((s) => s.loadNotes);
  const saveNotes = useKanbanStore((s) => s.saveNotes);
  const notesLoaded = useKanbanStore((s) => s.notesLoaded);
  const notesError = useKanbanStore((s) => s.notesError);
  const currentNotesProjectId = useKanbanStore((s) => s.currentNotesProjectId);
  const getProjectById = useProjectStore((s) => s.getProjectById);

  const project = getProjectById(projectId);
  // A refresh must not restart durable-draft hydration or hide local edits.
  // Initial loads and project switches still require a successful snapshot.
  const notesReady = currentNotesProjectId === projectId && notesLoaded;
  const revision = useKanbanStore((s) => s.notesRevision);
  const undecided = useKanbanStore((s) => s.notesUndecided);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<string | null>(null);
  type Draft = { text: string; base: number } | string | null;
  const [local, setDraft, clear, discard] = useDurableComposeDraft<Draft>({
    ownerType: "project",
    ownerId: projectId,
    namespace: "project-notes",
    localKey: "editor",
    initialValue: null,
    isEmpty: (v) => v === null,
    isValid: (v): v is Draft =>
      typeof v === "string" ||
      (!!v &&
        typeof v === "object" &&
        "text" in v &&
        typeof v.text === "string" &&
        "base" in v &&
        Number.isSafeInteger(v.base)),
    enabled: notesReady,
  });
  const draft = typeof local === "string" ? local : (local?.text ?? notes);
  // Legacy drafts have no evidence of which revision the writer saw.
  const base = typeof local === "string" ? -1 : (local?.base ?? revision);
  const isDirty = notesReady && draft !== notes;
  const conflict = isDirty && base !== revision;
  const tooLong = notesReady && draft.length > PROJECT_NOTES_LIMITS.maxChars;
  // A loaded snapshot whose text equals the retained draft confirms it (a
  // refresh after a lost acknowledgement, or a restored legacy draft): the
  // draft's base becomes that revision and the unconfirmed alert goes.
  const confirmed = notesReady && local !== null && draft === notes;
  if (confirmed && failure === projectId) setFailure(null);
  useEffect(() => {
    if (!confirmed || base === revision) return;
    // Guarded on the text, so an edit that lands first keeps its own base.
    setDraft((v) => {
      const text = typeof v === "string" ? v : v?.text;
      return text === notes && text !== undefined ? { text, base: revision } : v;
    });
  }, [confirmed, base, revision, notes, setDraft]);
  const active = useRef(projectId);
  useLayoutEffect(() => {
    active.current = projectId;
  }, [projectId]);
  const lastSave = useRef<{ projectId: string; base: number; revision: number } | null>(null);
  const editRevisionRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    void loadNotes(projectId);
  }, [projectId, loadNotes]);

  const persistNotes = useCallback(
    (value: string, editRevision: number) => {
      const queuedSave = saveQueueRef.current.then(async () => {
        try {
          const prior = lastSave.current;
          const expected =
            prior?.projectId === projectId && prior.base === base ? prior.revision : base;
          const saved = await saveNotes(projectId, value, expected);
          if (saved === null) return;
          if (active.current !== projectId) {
            if (editRevisionRef.current === editRevision) await discard();
            return;
          }
          lastSave.current = { projectId, base, revision: saved };
          setFailure(null);
          // A newer edit may have landed while this request was in flight. Only
          // discard the recovery record when the completed save still represents
          // the live editor; otherwise the newer text must remain recoverable.
          if (editRevisionRef.current === editRevision) {
            await clear();
          } else {
            setDraft((v) =>
              typeof v === "object" && v && v.base === expected ? { ...v, base: saved } : v,
            );
          }
        } catch (error) {
          setFailure(projectId);
          log.warn("notes.draft-retained", { projectId, error: formatLogError(error) });
        }
      });
      // Serialize writes so an older slow save can never complete after a newer
      // manual save and overwrite the backend with stale content.
      saveQueueRef.current = queuedSave;
      return queuedSave;
    },
    [base, clear, discard, projectId, saveNotes, setDraft],
  );

  const handleChange = useCallback(
    (value: string) => {
      // Disabling the textarea is an affordance, not a guard: nothing may be
      // written back while the editor is not showing this project's loaded
      // notes.
      if (!notesReady) return;
      editRevisionRef.current += 1;
      setDraft({ text: value, base });
    },
    [base, notesReady, setDraft],
  );

  const handleSaveNow = () => {
    void persistNotes(draft, editRevisionRef.current);
  };

  return (
    <div className="flex flex-col h-full bg-background">
      {/* Header */}
      <div className="flex items-center gap-3 px-6 py-4 border-b border-border">
        <h2 className="text-lg font-semibold text-foreground">
          {project?.name ?? "Project"} Notes
        </h2>
        {isDirty && <span className="text-xs text-muted-foreground italic">Unsaved changes</span>}
        <div className="ml-auto flex items-center gap-2">
          <Button
            ref={historyButton}
            size="sm"
            variant="outline"
            onClick={() => setHistoryOpen(true)}
            disabled={!notesReady}
          >
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            History
          </Button>
          <Button size="sm" onClick={handleSaveNow} disabled={!isDirty || conflict || tooLong}>
            Save
          </Button>
        </div>
      </div>

      {/* Where the notes live and who sees them: they are easy to mistake for a
          repository file such as AGENTS.md. */}
      <div
        role="note"
        className="flex items-start gap-2 border-b border-border bg-muted/40 px-6 py-2.5 text-xs text-muted-foreground"
      >
        <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <p>
          Project notes are stored in Orkestrator, not in the repository. Unlike AGENTS.md, they are
          never committed. Every agent that works on this project gets them: the coordinator and its
          side agents, build pipelines, reviews, graphs, and the agents you or the coordinator
          start. The coordinator can also change them when you ask it to. Connected machines that
          have this project share them. The last 20 versions are kept in History.
        </p>
      </div>

      {notesError && (
        <div
          role="alert"
          className="flex items-center gap-3 border-b border-destructive/20 bg-destructive/10 px-6 py-2 text-xs text-failure"
        >
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">
            Couldn’t load these notes: {notesError}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-7 shrink-0"
            onClick={() => {
              void loadNotes(projectId);
            }}
          >
            Retry
          </Button>
        </div>
      )}

      {tooLong && (
        <div role="alert" className="border-b border-border bg-muted/40 px-6 py-2.5 text-sm">
          {isDirty
            ? "This draft is too long to save."
            : "These notes are too long to share, so each connected machine keeps its own copy."}{" "}
          Notes can have at most {PROJECT_NOTES_LIMITS.maxChars.toLocaleString("en")} characters,
          and these have {draft.length.toLocaleString("en")}. Shorten them and save.
        </div>
      )}
      {failure === projectId && (
        <div role="alert" className="px-6 py-2 text-sm">
          Save unconfirmed. Your draft is retained.{" "}
          <Button variant="outline" size="sm" onClick={() => void loadNotes(projectId)}>
            Refresh notes
          </Button>
        </div>
      )}
      {notesReady && undecided > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/40 px-6 py-2.5 text-sm"
        >
          <span className="min-w-0 flex-1">
            {undecided === 1
              ? "A different version of these notes was saved elsewhere and set aside."
              : `${undecided} different versions of these notes were saved elsewhere and set aside.`}{" "}
            The notes below stay in use until you choose.
          </span>
          <Button size="sm" variant="outline" onClick={() => setHistoryOpen(true)}>
            Compare
          </Button>
        </div>
      )}
      {conflict && (
        <div role="alert" className="border-b bg-muted/40 px-6 py-3 text-sm">
          Review saved revision {revision} before saving your draft.
          <pre className="my-2 max-h-32 overflow-auto whitespace-pre-wrap break-words">
            {notes || "Empty notes"}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                editRevisionRef.current++;
                void clear().catch(() => setFailure(projectId));
              }}
            >
              Use saved notes
            </Button>
            <Button
              size="sm"
              onClick={() => {
                editRevisionRef.current++;
                setDraft({ text: draft, base: revision });
              }}
            >
              Keep my draft
            </Button>
          </div>
        </div>
      )}
      {/* Notes Editor */}
      <div className="flex-1 p-6">
        <Textarea
          value={notesReady ? draft : ""}
          onChange={(e) => handleChange(e.target.value)}
          placeholder="Write project notes here... These notes are shared across all environments in this project."
          className="h-full min-h-[300px] resize-none text-sm font-mono"
          disabled={!notesReady}
        />
      </div>
      <LazyDialogSlot
        open={historyOpen}
        label="Loading earlier versions…"
        isLoading={ProjectNotesHistoryDialog.isLoading}
        onCancel={() => setHistoryOpen(false)}
      >
        <ProjectNotesHistoryDialog
          key={projectId}
          projectId={projectId}
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          hasDraft={isDirty}
          returnFocus={() => historyButton.current?.focus()}
        />
      </LazyDialogSlot>
    </div>
  );
}
