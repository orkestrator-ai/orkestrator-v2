import {
  useState,
  useLayoutEffect,
  useEffect,
  useCallback,
  useDeferredValue,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
} from "react";
import { flushSync } from "react-dom";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { History } from "lucide-react";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { useKanbanStore } from "@/stores/kanbanStore";
import { useProjectStore } from "@/stores";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { useDurableComposeDraft } from "@/hooks/useDurableComposeDraft";
import { formatTranscriptTimestamp } from "@/lib/format-transcript-timestamp";
import { detectShortcutPlatform } from "@/lib/keyboard-shortcuts";
import { createLogger, formatLogError } from "@/lib/logger";
import { cn } from "@/lib/utils";
import {
  NOTES_CODE_COLUMN_CLASS,
  NOTES_CODE_COLUMN_PADDING_CLASS,
  NOTES_SCROLLBAR_CLASS,
} from "./project-notes-layout";
import { notesSaveShortcut, takesNotesFocus } from "./project-notes-keyboard";
import { notesLength } from "./project-notes-text";
import {
  ProjectNotesEmptyHint,
  ProjectNotesExplanation,
  ProjectNotesLengthNotice,
} from "./ProjectNotesNotices";
import { ProjectNotesReader } from "./ProjectNotesReader";
import { useProjectNotesLastSaved } from "./useProjectNotesLastSaved";

const log = createLogger("web.kanban");

const ProjectNotesHistoryDialog = lazyWithPreload(
  async () => (await import("./ProjectNotesHistoryDialog")).ProjectNotesHistoryDialog,
);

/** Below this a save has no label of its own; a shown one stays long enough to read. */
const SAVING_LABEL = { delayMs: 250, minVisibleMs: 400 };

type NotesMode = "read" | "edit";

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
  // The saves on their way, oldest first, and the revision this page last saved.
  const [saves, setSaves] = useState<readonly { projectId: string; text: string }[]>([]);
  const [savedHere, setSavedHere] = useState<{ projectId: string; revision: number } | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    void loadNotes(projectId);
  }, [projectId, loadNotes]);

  const persistNotes = useCallback(
    (value: string, editRevision: number) => {
      const request = { projectId, text: value };
      setSaves((current) => [...current, request]);
      const queuedSave = saveQueueRef.current.then(async () => {
        try {
          const prior = lastSave.current;
          const expected =
            prior?.projectId === projectId && prior.base === base ? prior.revision : base;
          const saved = await saveNotes(projectId, value, expected);
          if (saved === null) return;
          if (active.current !== projectId) {
            if (editRevisionRef.current === editRevision) await discard().catch(() => undefined);
            return;
          }
          lastSave.current = { projectId, base, revision: saved };
          setFailure(null);
          setSavedHere({ projectId, revision: saved });
          // A newer edit may have landed while this request was in flight. Only
          // discard the recovery record when the completed save still represents
          // the live editor; otherwise the newer text must remain recoverable.
          // The draft hook reports a failed removal itself: the notes are saved.
          if (editRevisionRef.current === editRevision) {
            await clear().catch(() => undefined);
          } else {
            setDraft((v) =>
              typeof v === "object" && v && v.base === expected ? { ...v, base: saved } : v,
            );
          }
        } catch (error) {
          setFailure(projectId);
          log.warn("notes.draft-retained", { projectId, error: formatLogError(error) });
        } finally {
          setSaves((current) => current.filter((each) => each !== request));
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

  // The view the user is in. Until they choose one, or start editing, it follows
  // the notes: a draft or an empty page opens for editing, anything else to read.
  const [chosen, setChosen] = useState<{ projectId: string; mode: NotesMode | null }>({
    projectId,
    mode: null,
  });
  if (chosen.projectId !== projectId) setChosen({ projectId, mode: null });
  const chosenMode = chosen.projectId === projectId ? chosen.mode : null;
  const mode: NotesMode = chosenMode ?? (isDirty || !notes.trim() ? "edit" : "read");
  // Saving or dropping a draft must not take the view it was done in away.
  const keepMode = () => {
    if (chosenMode === null) setChosen({ projectId, mode });
  };

  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  // The project whose text the user has had the cursor in.
  const cursorPlaced = useRef<string | null>(null);
  const focusEditor = () => {
    const element = editor.current;
    if (!element) return;
    // A filled textarea starts with the cursor at its end, far from the top on show.
    if (cursorPlaced.current !== projectId) element.setSelectionRange(0, 0);
    element.focus();
  };
  const openMode = (next: NotesMode) => {
    // The editor is hidden until this commits, and a hidden one takes no focus.
    flushSync(() => setChosen({ projectId, mode: next }));
    if (next === "edit") focusEditor();
  };
  const placeCursor = useEffectEvent(() => {
    if (draft === "" && mode === "edit" && takesNotesFocus(root.current)) focusEditor();
  });
  useEffect(() => {
    if (notesReady) placeCursor();
  }, [notesReady, projectId]);

  const saving = saves.findLast((each) => each.projectId === projectId);
  const isSaving = isDirty && saving?.text === draft;
  // The draft is the only copy of a text whose save may still fail.
  const canDrop = saving === undefined;
  const canSave = isDirty && !conflict && !tooLong && !isSaving;
  const handleSaveNow = () => {
    if (!canSave) return;
    keepMode();
    void persistNotes(draft, editRevisionRef.current);
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const use = notesSaveShortcut(event, root.current);
    if (!use) return;
    // Also when there is nothing to save: the browser would offer to save the page.
    event.preventDefault();
    if (use === "save" && !event.repeat) handleSaveNow();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const dropDraft = () => {
    if (!canDrop) return;
    keepMode();
    editRevisionRef.current++;
    // An unconfirmed save may have landed, so the text on show can be behind it.
    if (failure === projectId) {
      setFailure(null);
      void loadNotes(projectId);
    }
    // The draft hook says when the recovery copy could not be removed.
    void clear().catch(() => undefined);
  };
  const [discarding, setDiscarding] = useState<string | null>(null);
  // The question goes with the draft it was asked about, or a later edit would ask it again.
  if (discarding !== null && (discarding !== projectId || !isDirty)) setDiscarding(null);

  // Behind the typing on long notes, never in its way.
  const counted = useDeferredValue(draft);
  const length = useMemo(() => (notesReady ? notesLength(counted) : null), [counted, notesReady]);
  const lastSaved = useProjectNotesLastSaved(projectId, revision, notesReady);
  const showSaving = useDelayedFlag(isSaving, SAVING_LABEL);
  const state =
    showSaving && (isSaving || !isDirty)
      ? "Saving…"
      : isDirty
        ? "Unsaved changes"
        : savedHere?.projectId === projectId && savedHere.revision === revision
          ? "Saved"
          : null;
  const savedAt = lastSaved && formatTranscriptTimestamp(lastSaved.savedAt);
  const saveKeys = detectShortcutPlatform() === "mac" ? "⌘S" : "Ctrl+S";
  const hintId = useId();

  return (
    <div ref={root} className="@container flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-3 sm:px-6">
        <div className="min-w-0 flex-[1_1_14rem]">
          <h2 className="truncate text-lg font-semibold text-foreground">
            {project?.name ?? "Project"} Notes
          </h2>
          <p className="min-h-4 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            <span role="status">{state}</span>
            {lastSaved && (state === null || state === "Saved") && (
              <span data-testid="project-notes-last-saved">
                {state === null ? "Last saved" : ""} by{" "}
                {lastSaved.savedBy === "coordinator" ? "the coordinator" : "you"} on{" "}
                {lastSaved.machineName}
                {savedAt && (
                  <>
                    , <time dateTime={lastSaved.savedAt}>{savedAt}</time>
                  </>
                )}
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedSelector
            ariaLabel="Notes view"
            value={mode}
            onValueChange={openMode}
            disabled={!notesReady}
            buttonClassName="h-7 max-sm:h-10"
            options={[
              { value: "read", label: "Read" },
              { value: "edit", label: "Edit" },
            ]}
          />
          <Button
            ref={historyButton}
            size="sm"
            variant="outline"
            className="max-sm:h-10 max-sm:min-w-10"
            aria-label="History"
            onClick={() => setHistoryOpen(true)}
            disabled={!notesReady}
          >
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="max-sm:hidden">History</span>
          </Button>
          {isDirty && (
            <Button
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              aria-label="Discard changes"
              disabled={!canDrop}
              onClick={() => setDiscarding(projectId)}
            >
              <span>
                Discard<span className="max-sm:hidden"> changes</span>
              </span>
            </Button>
          )}
          <Button
            size="sm"
            className="max-sm:h-10"
            title={`Save (${saveKeys})`}
            onClick={handleSaveNow}
            disabled={!canSave}
          >
            Save
          </Button>
        </div>
      </div>

      {/* Several warnings scroll here rather than push the notes out of view. */}
      <div data-testid="project-notes-notices" className="max-h-[40%] shrink-0 overflow-y-auto">
        <ProjectNotesExplanation />

        {notesError && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-xs text-failure sm:px-6"
          >
            <span className="min-w-0 flex-1 basis-48 break-words [overflow-wrap:anywhere]">
              Couldn’t load these notes: {notesError}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-7 shrink-0 max-sm:h-10"
              onClick={() => {
                void loadNotes(projectId);
              }}
            >
              Retry
            </Button>
          </div>
        )}
        {failure === projectId && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 text-sm sm:px-6"
          >
            <span className="min-w-0 flex-1 basis-48">
              Save unconfirmed. Your draft is retained.
            </span>
            <Button
              variant="outline"
              size="sm"
              className="max-sm:h-10"
              onClick={() => void loadNotes(projectId)}
            >
              Refresh notes
            </Button>
          </div>
        )}
        {conflict && (
          <div
            role="alert"
            className="border-b border-border bg-muted/40 px-4 py-2.5 text-sm sm:px-6"
          >
            {/* The choices come first, so a long saved text cannot hide them. */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 basis-48">
                Review saved revision {revision} before saving your draft.
              </span>
              <Button
                size="sm"
                variant="outline"
                className="max-sm:h-10"
                disabled={!canDrop}
                onClick={dropDraft}
              >
                Use saved notes
              </Button>
              <Button
                size="sm"
                className="max-sm:h-10"
                onClick={() => {
                  editRevisionRef.current++;
                  setDraft({ text: draft, base: revision });
                }}
              >
                Keep my draft
              </Button>
            </div>
            <pre
              className={cn(
                "mt-2 max-h-32 overflow-auto font-mono whitespace-pre-wrap [overflow-wrap:anywhere]",
                NOTES_CODE_COLUMN_CLASS,
              )}
            >
              {notes || "Empty notes"}
            </pre>
          </div>
        )}
        {notesReady && undecided > 0 && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/40 px-4 py-2 text-sm sm:px-6"
          >
            <span className="min-w-0 flex-1 basis-48">
              {undecided === 1
                ? "A different version of these notes was saved elsewhere and set aside."
                : `${undecided} different versions of these notes were saved elsewhere and set aside.`}{" "}
              The notes below stay in use until you choose.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              onClick={() => setHistoryOpen(true)}
            >
              Compare
            </Button>
          </div>
        )}
        {tooLong && (
          <div
            role="alert"
            className="border-b border-border bg-muted/40 px-4 py-2 text-sm sm:px-6"
          >
            {isDirty
              ? "This draft is too long to save."
              : "These notes are too long to share, so each connected machine keeps its own copy."}{" "}
            Notes can have at most {PROJECT_NOTES_LIMITS.maxChars.toLocaleString("en")} characters,
            and these have {draft.length.toLocaleString("en")}. Shorten them and save.
          </div>
        )}
        <ProjectNotesLengthNotice length={length} />
      </div>

      <div className="relative min-h-0 flex-1">
        {!notesReady && !notesError && (
          <div
            role="status"
            aria-label="Loading notes"
            className="mx-auto flex max-w-2xl flex-col gap-3 px-4 py-6 sm:px-6"
          >
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}
        {notesReady && mode === "read" && (
          <ProjectNotesReader
            key={projectId}
            text={draft}
            isDraft={isDirty}
            onEdit={() => openMode("edit")}
          />
        )}
        {/* Hidden rather than removed while reading, which keeps the cursor and undo. */}
        <div hidden={!notesReady || mode !== "edit"} className="absolute inset-0">
          <Textarea
            ref={editor}
            aria-label="Project notes"
            aria-describedby={notesReady && draft === "" ? hintId : undefined}
            value={notesReady ? draft : ""}
            onChange={(e) => handleChange(e.target.value)}
            onFocus={() => {
              cursorPlaced.current = projectId;
              keepMode();
            }}
            placeholder="Write project notes here…"
            className={cn(
              // It scrolls itself and spans the pane; the shared one grows with its text.
              "block h-full min-h-0 field-sizing-fixed resize-none overflow-y-auto rounded-none border-0 bg-transparent py-6 font-mono text-sm leading-relaxed shadow-none",
              NOTES_CODE_COLUMN_PADDING_CLASS,
              NOTES_SCROLLBAR_CLASS,
            )}
            disabled={!notesReady}
          />
          {notesReady && draft === "" && <ProjectNotesEmptyHint id={hintId} />}
        </div>
      </div>
      <AlertDialog
        open={isDirty && discarding === projectId}
        onOpenChange={(open) => {
          if (!open) setDiscarding(null);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            // The button that opened this is gone once the draft is.
            event.preventDefault();
            if (mode === "edit") editor.current?.focus({ preventScroll: true });
            else historyButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Discard your unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              Your draft is deleted and the saved notes are shown again. You cannot get the draft
              back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep my changes</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              onClick={dropDraft}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
