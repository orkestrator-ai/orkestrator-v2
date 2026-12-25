import {
  DEFAULT_TICKET_PRIORITY,
  isTicketPriority,
  type TicketPriority,
} from "@orkestrator/protocol/ticket-priority";
import { TicketPriorityBadge } from "./TicketPriority";
import { machineBackendClient, scopeBackendClient } from "@/lib/backend/client";
import { createLaunchesApi } from "@/lib/backend/launches";
import { canonicalJson } from "@orkestrator/protocol/canonical-json";
import { TicketStatus } from "@/components/tickets/TicketStatus";
import { useState, useCallback, useRef, useEffect } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Trash2,
  CheckCircle2,
  Hammer,
  ExternalLink,
  FileText,
  FlaskConical,
  Loader2,
  Paperclip,
  ImageIcon,
  Pencil,
  StickyNote,
  X,
} from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  TICKET_KINDS,
  TICKET_KIND_LABELS,
  ticketMarkdown,
  ticketMarkdownTemplate,
  type TicketKind,
} from "@orkestrator/protocol/ticket-sections";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import { TicketKindBadge, ticketSectionEntries } from "@/components/tickets/TicketSectionsGrid";
import { TicketActionBar } from "./ticket-view/TicketActionBar";
import { TicketDocument, type TicketDocumentSection } from "./ticket-view/TicketDocument";
import { PipelineDetailStatus } from "@/components/build-pipeline/PipelineDetailStatus";
import { TicketNotesTab } from "./ticket-view/TicketNotesTab";
import { TicketKeptTests } from "./ticket-view/TicketKeptTests";
import { useKeptTestResults } from "./ticket-view/use-kept-test-results";
import { usePinTestStep } from "@/components/build-pipeline/pipeline-flow-pin";
import { TicketTimesLine } from "./ticket-view/TicketTimesLine";
import {
  TicketComments,
  TicketLinkedWork,
  ticketLinkedPullRequest,
} from "./ticket-view/TicketViewParts";
import {
  defaultTicketViewTab,
  ticketNotesAvailability,
  type TicketViewTab,
} from "./ticket-view/ticket-view-model";
import { useEnvironmentStore } from "@/stores";
import { useCriteriaEnvironmentHead } from "@/components/tickets/useCriteriaEnvironmentHead";
import { pipelineDeliveryTooLateNote } from "@orkestrator/protocol/build-pipeline";
import { sectionsFromTicketText, type DeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import { toast } from "sonner";
import type { KanbanTask, KanbanStatus } from "@/stores/kanbanStore";
import { kanbanStore, useKanbanStore } from "@/stores/kanbanStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import { scopeNodeIsLeaf } from "@/lib/federation/leaf-node";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import { isBuildPipelineDetailOmitted } from "@/lib/build-pipeline-persistence";
import { useLocalEnvironmentAvailable } from "@/hooks/useLocalEnvironmentAvailable";
import { useBuildPipeline } from "@/hooks/useBuildPipeline";
import {
  startKanbanBuildInBackground,
  kanbanBuildStartOptions,
  launchesAfterSave as launchesAfterSaveFor,
  watchEnvironmentSetup,
} from "./kanban-build-start";
import { useBuildLaunchOptions } from "@/hooks/useBuildLaunchOptions";
import { BuildLaunchDialog, type BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import { useBuildLaunchMachines } from "@/components/build/build-machines";
import { readImage } from "@/lib/native/clipboard";
import {
  openPullRequestUrl,
  openPullRequestInApp,
  PullRequestOpenerProvider,
  usePullRequestOpener,
} from "@/lib/pull-request-opener";
import {
  composeDraftKey,
  discardComposeDraft,
  loadComposeDraft,
  persistComposeDraft,
} from "@/lib/compose-draft-persistence";
import { resizeCanvasIfNeeded } from "@/lib/canvas-utils";
import { createUuid } from "@/lib/uuid";
import { getPastedImageBlob } from "@/lib/clipboard-event";
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import type { TicketOperationSnapshot } from "@orkestrator/protocol/contract/domains/pipelines";
import {
  isActiveTicketOperation,
  observeTicketSetup,
  reportTicketSetup,
  ticketOutcome,
} from "./kanban-ticket-setup-watch";

const log = createLogger("web.kanban");

/** Max image file size in bytes (5 MB) */
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

/** Maximum raw RGBA buffer size (32MB - matches useClipboardImagePaste) */
const MAX_RGBA_SIZE = 32 * 1024 * 1024;

/** Convert a File to base64 data string (without data URL prefix) */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip the data URL prefix (data:image/png;base64,...)
      const base64 = result.split(",")[1];
      if (base64) resolve(base64);
      else reject(new Error("Failed to convert file to base64"));
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** Pending image for create mode (before task exists) */
interface PendingImage {
  id: string;
  filename: string;
  data: string; // base64
  previewUrl: string; // data URL for display
}

interface TicketSubmission {
  requestId: string;
  namespace: string;
  installationId: string;
  selection?: BuildLaunchSelection;
  destination?: { installationId: string; namespace: string };
}
interface KanbanCreateDraft {
  priority?: TicketPriority;
  submission?: TicketSubmission;
  title: string;
  description: string;
  acceptanceCriteria: string;
  images: PendingImage[];
}

function isKanbanCreateDraft(value: unknown): value is KanbanCreateDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<KanbanCreateDraft>;
  return (
    (candidate.priority === undefined || isTicketPriority(candidate.priority)) &&
    typeof candidate.title === "string" &&
    typeof candidate.description === "string" &&
    typeof candidate.acceptanceCriteria === "string" &&
    Array.isArray(candidate.images) &&
    candidate.images.every(
      (image) =>
        image &&
        typeof image.id === "string" &&
        typeof image.filename === "string" &&
        typeof image.data === "string" &&
        typeof image.previewUrl === "string",
    )
  );
}

function isTicketSubmission(value: unknown): value is TicketSubmission {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<TicketSubmission>;
  return (
    typeof candidate.requestId === "string" &&
    typeof candidate.namespace === "string" &&
    typeof candidate.installationId === "string"
  );
}

/** Renders comment text with clickable URLs */
export function CommentText({ text }: { text: string }) {
  const opener = usePullRequestOpener();
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <button
            key={i}
            className="text-blue-400 hover:underline cursor-pointer inline"
            onClick={(e) => {
              e.preventDefault();
              // A pull request opens in the right-hand PR pane; Cmd/Ctrl-click opens GitHub.
              void openPullRequestUrl(part, { external: e.metaKey || e.ctrlKey, opener }).catch(
                () => toast.error("Could not open the link"),
              );
            }}
          >
            {part}
          </button>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

interface KanbanTaskDialogProps {
  task: KanbanTask | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When set, dialog opens in create mode for this project */
  createForProjectId?: string;
  /**
   * The board column the ticket was opened from. A ticket opened from Review
   * with Notes opens on its Notes tab; absent, the ticket's own column.
   */
  openedFrom?: KanbanStatus;
}

const TASK_DIALOG_CONTENT_CLASS =
  "[--modal-max-width:560px] max-h-[85vh] overflow-hidden flex flex-col gap-0 p-0 sm:p-0";
/**
 * An existing ticket reads like the full-tab Notes page: the largest modal on
 * the container scale (72rem), and most of the window's height, so its index
 * and its one content column both have room.
 */
const TASK_VIEW_DIALOG_CONTENT_CLASS =
  "[--modal-max-width:72rem] h-[90vh] max-h-[90vh] overflow-hidden flex flex-col gap-0 p-0 sm:p-0";
const TICKET_VIEW_TAB_CLASS = "h-9 flex-none px-1 pb-2";
const KIND_OPTIONS = TICKET_KINDS.map((kind) => ({ value: kind, label: TICKET_KIND_LABELS[kind] }));
const TASK_DIALOG_BODY_CLASS = "min-h-0 flex-1";
const TASK_DIALOG_BODY_INNER_CLASS = "space-y-4 p-6";
const TASK_DIALOG_FOOTER_CLASS = "border-t border-border p-4 sm:p-6";

export function KanbanTaskDialog({
  task,
  open,
  onOpenChange,
  createForProjectId,
  openedFrom,
}: KanbanTaskDialogProps) {
  const nodeBackend = useScopeBackend();
  const scope = useNodeScope();
  const kanban = scope.store(kanbanStore);
  const launchesAfterSave = (selection: BuildLaunchSelection | undefined) =>
    launchesAfterSaveFor(selection, scopeNodeIsLeaf(scope));

  const updateTaskContent = useKanbanStore((s) => s.updateTaskContent);
  const deleteTask = useKanbanStore((s) => s.deleteTask);

  const addComment = useKanbanStore((s) => s.addComment);
  const deleteComment = useKanbanStore((s) => s.deleteComment);
  const addImage = useKanbanStore((s) => s.addImage);
  const deleteImage = useKanbanStore((s) => s.deleteImage);

  const { startBuild, navigateToBuild } = useBuildPipeline();
  const getPipelineByTaskId = useBuildPipelineStore((s) => s.getPipelineByTaskId);
  // The run the Delivery tile answers for: the ticket's linked one, once linked.
  const ticketPipeline = useBuildPipelineStore((s) =>
    task
      ? ((task.buildPipelineId ? s.pipelines.get(task.buildPipelineId) : undefined) ??
        s.getPipelineByTaskId(task.id))
      : undefined,
  );
  // Which commit each Verify check judged, compared with the build
  // environment's HEAD now, so a pass on older code says the branch moved.
  const criteriaHead = useCriteriaEnvironmentHead(
    task?.environmentId,
    task?.sections,
    open,
    ticketPipeline ? `${ticketPipeline.phase}:${ticketPipeline.backendRevision}` : undefined,
  );
  const ticketEnvironment = useEnvironmentStore((s) =>
    task?.environmentId ? s.getEnvironmentById(task.environmentId) : undefined,
  );
  // A pipeline stored from a list row has no Notes yet: read it whole.
  const ticketPipelineDetailOmitted = isBuildPipelineDetailOmitted(ticketPipeline);
  const keptTests = useKeptTestResults(task, ticketPipeline?.id, open);
  const notes = ticketNotesAvailability(
    task ?? {},
    ticketPipeline,
    ticketPipelineDetailOmitted,
    keptTests !== null,
  );
  const pinTestStep = usePinTestStep();
  // The tab the user picked for this ticket; until then, the default for the
  // column it was opened from. Cleared on close, so a reopen starts afresh.
  const [chosenTab, setChosenTab] = useState<{ taskId: string; tab: TicketViewTab } | null>(null);
  const defaultTab = defaultTicketViewTab(openedFrom ?? task?.status ?? "backlog", notes);
  const pickedTab = task && chosenTab?.taskId === task.id ? chosenTab.tab : defaultTab;
  const pickedIsGone =
    pickedTab === "notes" ? !notes.available : pickedTab === "tests" && !keptTests;
  const activeTab: TicketViewTab = pickedIsGone ? "ticket" : pickedTab;
  const ticketScrollRef = useRef<HTMLDivElement>(null);
  const [isSavingDelivery, setIsSavingDelivery] = useState(false);
  // Guard the form through save and admission. The backend owns setup.
  const [isBuildStarting, setIsBuildStarting] = useState(false);
  const [buildDialogOpen, setBuildDialogOpen] = useState(false);
  // This ticket's build start still in flight in the background.
  const ticketBuildStarting = useKanbanStore((s) =>
    task ? s.buildStarts.get(task.id)?.status === "starting" : false,
  );
  // Held rather than started immediately: a task that already owns an
  // environment asks for confirmation first, and the answer must not lose the
  // configuration the user just made.
  const [confirmBuildSelection, setConfirmBuildSelection] = useState<BuildLaunchSelection | null>(
    null,
  );

  const isCreateMode = !!createForProjectId;
  const buildProjectId = createForProjectId ?? task?.projectId ?? "";
  const localEnvironmentAvailable = useLocalEnvironmentAvailable(buildProjectId);
  const buildMachines = useBuildLaunchMachines(buildProjectId);
  const { catalog: launchCatalog, defaults: launchDefaults } = useBuildLaunchOptions(
    buildProjectId,
    open,
  );

  const [isEditing, setIsEditing] = useState(false);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editAC, setEditAC] = useState("");
  /** The whole ticket as markdown while an existing ticket is being edited. */
  const [editMarkdown, setEditMarkdown] = useState("");
  const [editPriority, setEditPriority] = useState<TicketPriority>();
  /**
   * The ticket as the editor opened it. A save sends only the fields changed
   * since then, so an edit that arrived from elsewhere meanwhile is kept.
   */
  const [editBaseline, setEditBaseline] = useState<{
    taskId: string;
    title: string;
    kind: TicketKind;
    markdown: string;
  } | null>(null);
  const [editKind, setEditKind] = useState<TicketKind>("feature");
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const commentText = task ? (commentDrafts[task.id] ?? "") : "";
  const setCommentText = (text: string) => {
    if (!task) return;
    setCommentDrafts((drafts) => {
      const next = { ...drafts };
      if (text) next[task.id] = text;
      else delete next[task.id];
      return next;
    });
  };

  // Image state
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const submitting = useRef(false);
  const draftGeneration = useRef<object | null>(null);
  const readingImages = useRef(0);
  const submission = useRef<TicketSubmission | undefined>(undefined);
  const [pendingRetry, setPendingRetry] = useState(false);
  const rememberSubmission = useCallback((value?: TicketSubmission) => {
    submission.current = value;
    setPendingRetry(Boolean(value));
  }, []);
  // The edit revision whose fields are stored with the pending submission.
  const submissionRevisionRef = useRef(0);
  // Bumped when typing during a draft load wins, so the debounce stores it.
  const [hydrationEdits, setHydrationEdits] = useState(0);
  const createDraftHydratedRef = useRef<string | null>(null);
  const createDraftEditRevisionRef = useRef(0);
  const createDraftClosingRef = useRef(false);
  const createDraftValuesRef = useRef<KanbanCreateDraft>({
    title: editTitle,
    priority: editPriority,
    description: editDescription,
    acceptanceCriteria: editAC,
    images: pendingImages,
  });
  createDraftValuesRef.current = {
    title: editTitle,
    priority: editPriority,
    description: editDescription,
    acceptanceCriteria: editAC,
    images: pendingImages,
  };
  const [previewImage, setPreviewImage] = useState<{ url: string; filename: string } | null>(null);
  const dialogContentRef = useRef<HTMLDivElement>(null);
  const buildLaunchTriggerRef = useRef<HTMLButtonElement>(null);

  // Cache of loaded image data URLs keyed by image ID (for on-demand loading from disk)
  const [imageUrlCache, setImageUrlCache] = useState<Record<string, string>>({});

  /**
   * Drops a submission the backend saved nothing for. The text and images
   * stay, editable again, and the next explicit submit uses a new request key.
   */
  const releaseSubmission = (projectId: string, values: KanbanCreateDraft) => {
    rememberSubmission(undefined);
    const draftKey = composeDraftKey("kanban-create", projectId, "task");
    const { submission: _released, ...fields } = values;
    void persistComposeDraft(draftKey, "project", projectId, fields, undefined, scope).catch(
      (error) => {
        log.warn("draft.persist-failed", {
          phase: "release",
          projectId,
          error: formatLogError(error),
        });
      },
    );
  };

  /**
   * Asks the owning backend what became of a submission this dialog did not
   * see finish (a restored draft, or the Check status action).
   */
  const reconcileSubmission = async (
    projectId: string,
    pending: TicketSubmission,
    title: string,
    cleanRevision: number,
    isCurrent: () => boolean,
    /** The form as it stands; restored fields may not have rendered yet. */
    values: () => KanbanCreateDraft,
  ) => {
    const current = await nodeBackend.getTicketOperation({
      projectId,
      requestId: pending.requestId,
    });
    if (!isCurrent() || submission.current !== pending) return;
    const outcome = ticketOutcome(current, pending);
    const operation = current.operation;
    if (outcome === "absent") {
      releaseSubmission(projectId, values());
      toast.error("The task was not saved. Your draft is ready to submit again.");
      return;
    }
    if (
      outcome === "saved" &&
      operation?.ticketId &&
      !launchesAfterSave(pending.selection) &&
      createDraftEditRevisionRef.current === cleanRevision
    ) {
      const draftKey = composeDraftKey("kanban-create", projectId, "task");
      await discardComposeDraft(draftKey, undefined, scope);
      if (
        !isCurrent() ||
        submission.current !== pending ||
        createDraftEditRevisionRef.current !== cleanRevision
      )
        return;
      rememberSubmission(undefined);
      setEditTitle("");
      setEditPriority(undefined);
      setEditDescription("");
      setEditAC("");
      setPendingImages([]);
      toast.success("Task already saved");
      if (
        pending.selection &&
        reportTicketSetup(operation, title, true) === "pending" &&
        !scope.disposed
      ) {
        observeTicketSetup(scope, (input) => nodeBackend.getTicketOperation(input), {
          projectId,
          taskId: operation.ticketId,
          requestId: pending.requestId,
          installationId: pending.installationId,
          title,
        });
      }
      if (!scope.disposed) void kanban.getState().refreshTask(projectId, operation.ticketId);
      return;
    }
    if (outcome === "saved" && launchesAfterSave(pending.selection))
      toast.error("Task saved. Retry the build with the same settings to start it.");
    else if (operation && isActiveTicketOperation(operation))
      toast.error("The task is still being saved. Check its status again in a moment.");
    else toast.error("Previous submission needs review. Retry to check its status.");
  };

  useEffect(() => {
    if (!createForProjectId || !open) return;
    let disposed = false;
    draftGeneration.current = {};
    const draftKey = composeDraftKey("kanban-create", createForProjectId, "task");
    const revisionAtRequest = createDraftEditRevisionRef.current;
    createDraftClosingRef.current = false;
    rememberSubmission(undefined);
    createDraftHydratedRef.current = null;
    void loadComposeDraft<KanbanCreateDraft>(draftKey, undefined, scope)
      .then(async (persisted) => {
        if (disposed || !persisted || !isKanbanCreateDraft(persisted.value)) return;
        const stored = persisted.value;
        const pending = isTicketSubmission(stored.submission) ? stored.submission : undefined;
        // A submission's key outlives typing during the load: user input wins
        // for the fields, but a later submit must still reuse this key.
        if (pending) {
          submissionRevisionRef.current = revisionAtRequest;
          rememberSubmission(pending);
        }
        if (createDraftEditRevisionRef.current === revisionAtRequest) {
          setEditTitle(stored.title);
          setEditPriority(stored.priority);
          setEditDescription(stored.description);
          setEditAC(stored.acceptanceCriteria);
          setPendingImages(stored.images);
        }
        if (pending) {
          await reconcileSubmission(
            createForProjectId,
            pending,
            stored.title.trim(),
            revisionAtRequest,
            () => !disposed && !submitting.current,
            () =>
              createDraftEditRevisionRef.current === revisionAtRequest
                ? {
                    title: stored.title,
                    priority: stored.priority,
                    description: stored.description,
                    acceptanceCriteria: stored.acceptanceCriteria,
                    images: stored.images,
                  }
                : createDraftValuesRef.current,
          );
        }
      })
      .catch((error) => {
        log.warn("draft.restore-failed", {
          projectId: createForProjectId,
          error: formatLogError(error),
        });
      })
      .finally(() => {
        if (disposed) return;
        createDraftHydratedRef.current = draftKey;
        if (createDraftEditRevisionRef.current !== revisionAtRequest)
          setHydrationEdits((count) => count + 1);
      });
    return () => {
      disposed = true;
      draftGeneration.current = null;
      if (createDraftHydratedRef.current === draftKey) {
        createDraftHydratedRef.current = null;
      }
      const pending = submission.current;
      if (
        !createDraftClosingRef.current &&
        !submitting.current &&
        createDraftEditRevisionRef.current !==
          (pending ? submissionRevisionRef.current : revisionAtRequest)
      ) {
        const latest = createDraftValuesRef.current;
        const empty =
          !pending &&
          !latest.title &&
          !latest.priority &&
          !latest.description &&
          !latest.acceptanceCriteria &&
          latest.images.length === 0;
        const operation = empty
          ? discardComposeDraft(draftKey, undefined, scope)
          : persistComposeDraft(
              draftKey,
              "project",
              createForProjectId,
              pending ? { ...latest, submission: pending } : latest,
              undefined,
              scope,
            );
        void operation.catch((error) => {
          log.warn("draft.persist-failed", {
            phase: "cleanup",
            projectId: createForProjectId,
            error: formatLogError(error),
          });
        });
      }
    };
    // The local fields are intentionally sampled once. User input entered
    // during hydration wins over the backend snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createForProjectId, open, scope, nodeBackend, rememberSubmission]);

  useEffect(() => {
    if (!createForProjectId || !open) return;
    const draftKey = composeDraftKey("kanban-create", createForProjectId, "task");
    if (createDraftHydratedRef.current !== draftKey) return;
    const timer = setTimeout(() => {
      if (submitting.current || createDraftClosingRef.current) return;
      // A pending submission is stored with every write, never dropped.
      const pending = submission.current;
      if (pending && createDraftEditRevisionRef.current === submissionRevisionRef.current) return;
      const draft: KanbanCreateDraft = {
        ...(pending ? { submission: pending } : {}),
        title: editTitle,
        priority: editPriority,
        description: editDescription,
        acceptanceCriteria: editAC,
        images: pendingImages,
      };
      const empty =
        !pending &&
        !draft.title &&
        !draft.priority &&
        !draft.description &&
        !draft.acceptanceCriteria &&
        draft.images.length === 0;
      const operation = empty
        ? discardComposeDraft(draftKey, undefined, scope)
        : persistComposeDraft(draftKey, "project", createForProjectId, draft, undefined, scope);
      void operation.catch((error) => {
        log.warn("draft.persist-failed", {
          phase: "debounced",
          projectId: createForProjectId,
          error: formatLogError(error),
        });
      });
    }, 400);
    return () => clearTimeout(timer);
  }, [
    createForProjectId,
    editAC,
    editDescription,
    editTitle,
    editPriority,
    hydrationEdits,
    open,
    pendingImages,
    scope,
  ]);

  // Load image data on demand when dialog opens with a task that has images
  useEffect(() => {
    if (!open || !task || task.images.length === 0) return;

    const imageIds = task.images.map((img) => img.id);
    const missingIds = imageIds.filter((id) => !imageUrlCache[id]);
    if (missingIds.length === 0) return;

    let cancelled = false;
    void Promise.all(
      missingIds.map(async (id) => {
        try {
          const base64 = await nodeBackend.getKanbanImageData(id);
          if (!cancelled) {
            setImageUrlCache((prev) => ({ ...prev, [id]: `data:image/webp;base64,${base64}` }));
          }
        } catch {
          // Image file may have been deleted; ignore
        }
      }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- imageUrlCache intentionally excluded to avoid re-fetch loop
  }, [open, task, nodeBackend]);

  // Reset create mode fields when dialog opens in create mode
  const handleOpenChange = (newOpen: boolean, discardDraft = true) => {
    if (!newOpen) {
      createDraftClosingRef.current = true;
      // A draft holding a submission's key is kept, however the dialog closes:
      // reopening reconciles that key instead of risking a second ticket.
      if (createForProjectId && discardDraft && !submitting.current && !submission.current) {
        const draftKey = composeDraftKey("kanban-create", createForProjectId, "task");
        void discardComposeDraft(draftKey, undefined, scope).catch((error) => {
          log.warn("draft.discard-failed", {
            phase: "close",
            projectId: createForProjectId,
            error: formatLogError(error),
          });
        });
      }
      setEditTitle("");
      setEditPriority(undefined);
      setEditDescription("");
      setEditAC("");
      setIsEditing(false);
      setEditMarkdown("");
      setPendingImages([]);
      setPreviewImage(null);
      setImageUrlCache({});
      setChosenTab(null);
    }
    onOpenChange(newOpen);
  };

  // Process an image file (File object) into base64
  const processImageFile = useCallback(
    async (file: File): Promise<{ filename: string; data: string; previewUrl: string } | null> => {
      if (!file.type.startsWith("image/")) {
        toast.error("Only image files are supported");
        return null;
      }
      if (file.size > MAX_IMAGE_SIZE) {
        toast.error("Image is too large (max 5 MB)");
        return null;
      }
      try {
        const data = await fileToBase64(file);
        const previewUrl = `data:${file.type};base64,${data}`;
        return { filename: file.name, data, previewUrl };
      } catch {
        toast.error("Failed to read image file");
        return null;
      }
    },
    [],
  );

  // Handle paste events for image attachment
  // Browser/iOS images come from the paste event; Electron's clipboard bridge
  // remains the fallback for native screenshots without an image MIME item.
  const handlePaste = useCallback(
    async (e: ClipboardEvent) => {
      // Only handle if focus is within this dialog
      const activeEl = document.activeElement;
      if (!activeEl || !dialogContentRef.current?.contains(activeEl)) return;

      if (submitting.current || submission.current) return;
      readingImages.current++;
      // No early-return for text/plain clipboard — Electron screenshots may not
      // expose an image item, so the native bridge still needs to be attempted.
      try {
        const pastedBlob = getPastedImageBlob(e);
        if (pastedBlob) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }

        const image = await readImage(pastedBlob);
        const rgba = await image.rgba();
        const { width, height } = await image.size();

        let canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const imageDataObj = new ImageData(new Uint8ClampedArray(rgba), width, height);
        ctx.putImageData(imageDataObj, 0, 0);

        // Resize if needed to fit within RGBA size limit
        canvas = resizeCanvasIfNeeded(canvas, MAX_RGBA_SIZE);

        const dataUrl = canvas.toDataURL("image/png");
        const base64Data = dataUrl.split(",")[1];
        canvas.width = 0;
        canvas.height = 0;

        if (!base64Data) return;

        // Validate size
        const estimatedSize = (base64Data.length * 3) / 4;
        if (estimatedSize > MAX_IMAGE_SIZE) {
          toast.error("Image is too large (max 5 MB)");
          return;
        }

        if (!pastedBlob) {
          e.preventDefault();
          // stopImmediatePropagation prevents other document-level capture handlers
          // (compose bars) from also calling readImage() for the same event.
          e.stopImmediatePropagation();
        }

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const filename = `clipboard-${timestamp}.png`;

        if (isCreateMode || !task) {
          createDraftEditRevisionRef.current += 1;
          setPendingImages((prev) => [
            ...prev,
            { id: createUuid(), filename, data: base64Data, previewUrl: dataUrl },
          ]);
        } else {
          if ((await addImage(task.id, filename, base64Data)) === false) return;
        }
        toast.success("Image pasted");
      } catch {
        // No image on clipboard — let the event propagate for text paste
      } finally {
        readingImages.current--;
      }
    },
    [isCreateMode, task, addImage],
  );

  // Register paste listener at document level with capture phase
  // (matches the pattern used by compose bars for reliable native clipboard access)
  useEffect(() => {
    if (!open) return;

    const listener = (e: Event) => {
      void handlePaste(e as ClipboardEvent);
    };
    document.addEventListener("paste", listener, { capture: true });
    return () => document.removeEventListener("paste", listener, { capture: true });
  }, [open, handlePaste]);

  // Hidden file input ref for attaching images
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Handle file picker for attaching images
  const handleAttachImage = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  // Process files selected from the file input
  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;

      if (submitting.current || submission.current) return;
      readingImages.current++;
      try {
        let attached = 0;
        for (const file of files) {
          const result = await processImageFile(file);
          if (!result) continue;

          if (isCreateMode || !task) {
            createDraftEditRevisionRef.current += 1;
            setPendingImages((prev) => [...prev, { id: createUuid(), ...result }]);
          } else {
            if ((await addImage(task.id, result.filename, result.data)) === false) continue;
          }
          attached++;
        }

        if (attached > 0) {
          toast.success(`Image${attached > 1 ? "s" : ""} attached`);
        }

        // Reset file input so the same file can be re-selected
        e.target.value = "";
      } finally {
        readingImages.current--;
      }
    },
    [isCreateMode, task, addImage, processImageFile],
  );

  // Hidden file input for image attachment (shared across create and edit modes)
  const fileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml"
      multiple
      className="hidden"
      onChange={handleFileInputChange}
    />
  );

  // A board row carries no body (network-bytes 2002). Keep editing disabled
  // until the whole ticket arrives, and retry failed reads on demand or reopen.
  const bodyLoading = task?.bodyOmitted === true;
  const bodyProjectId = task?.projectId;
  const bodyTaskId = task?.id;
  const bodyVersion = task?.updatedAt ?? task?.createdAt;
  const [bodyReadAttempt, setBodyReadAttempt] = useState(0);
  const [failedBodyRead, setFailedBodyRead] = useState<string | null>(null);
  const bodyReadKey = JSON.stringify([bodyProjectId, bodyTaskId, bodyVersion, bodyReadAttempt]);
  useEffect(() => {
    if (!open || !bodyLoading || !bodyProjectId || !bodyTaskId) return;
    let active = true;
    const reportFailure = () => {
      if (active) setFailedBodyRead(bodyReadKey);
    };
    void kanban
      .getState()
      .refreshTask(bodyProjectId, bodyTaskId)
      .then((installed) => {
        if (!installed) reportFailure();
      }, reportFailure);
    return () => {
      active = false;
    };
  }, [open, kanban, bodyLoading, bodyProjectId, bodyTaskId, bodyReadKey]);

  if (!task && !isCreateMode) return null;

  const content = task ?? null;
  const originalMarkdown = content ? ticketMarkdown(content.sections) : "";

  const handleStartEdit = () => {
    if (bodyLoading) return;
    if (task && content) {
      const markdown = originalMarkdown || ticketMarkdownTemplate(content.kind);
      setEditTitle(task.title);
      setEditKind(content.kind);
      setEditPriority(undefined);
      setEditMarkdown(markdown);
      setEditBaseline({ taskId: task.id, title: task.title, kind: content.kind, markdown });
    }
    // The editor and its Save and Cancel live on the Ticket tab; editing from
    // the shared header (the title) on Notes switches there with it.
    if (task) setChosenTab({ taskId: task.id, tab: "ticket" });
    setIsEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!editTitle.trim() || !task || !content) return;
    const title = editTitle.trim();
    // Only what this editor changed is sent: a title fix must not re-render a
    // legacy ticket's text, an untouched template is not content, and a field
    // left alone keeps whatever another writer saved since editing began.
    const baseline =
      editBaseline?.taskId === task.id
        ? editBaseline
        : {
            title: task.title,
            kind: content.kind,
            markdown: originalMarkdown || ticketMarkdownTemplate(content.kind),
          };
    const markdown =
      editMarkdown.trim() === baseline.markdown.trim() ||
      editMarkdown.trim() === originalMarkdown.trim()
        ? undefined
        : editMarkdown;
    const changes = {
      ...(title !== baseline.title.trim() && title !== task.title ? { title } : {}),
      ...(editPriority && editPriority !== (task.priority ?? DEFAULT_TICKET_PRIORITY)
        ? { priority: editPriority }
        : {}),
      ...(editKind !== baseline.kind && editKind !== content.kind ? { kind: editKind } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
    };
    if (Object.keys(changes).length === 0) {
      setIsEditing(false);
      return;
    }
    setIsSavingEdit(true);
    const saved = await updateTaskContent(task.id, changes);
    setIsSavingEdit(false);
    if (saved) setIsEditing(false);
  };

  const handleDeliveryPolicyChange = async (policy: DeliveryPolicy) => {
    if (!task) return;
    setIsSavingDelivery(true);
    await updateTaskContent(task.id, {
      sections: { delivery: { ...content?.sections.delivery, policy } },
    });
    setIsSavingDelivery(false);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
  };

  const submitTicket = async (selection?: BuildLaunchSelection) => {
    const projectId = createForProjectId;
    if (!projectId || !editTitle.trim() || submitting.current) return;
    if (readingImages.current) {
      toast.error("Wait for the images to finish loading");
      return;
    }
    submitting.current = true;
    setIsBuildStarting(true);
    const draftKey = composeDraftKey("kanban-create", projectId, "task");
    const draft = createDraftValuesRef.current;
    const revision = createDraftEditRevisionRef.current;
    const generation = draftGeneration.current;
    const stillOpen = () =>
      generation === draftGeneration.current && !createDraftClosingRef.current;
    const title = draft.title.trim();
    try {
      if (
        title.length > 500 ||
        draft.description.trim().length > 100000 ||
        draft.acceptanceCriteria.trim().length > 100000 ||
        draft.images.length > 20
      ) {
        toast.error("Use up to 500 title characters, 100,000 characters per field and 20 images.");
        return;
      }
      if (
        draft.images.reduce(
          (total, image) => total + Math.floor((image.data.replace(/=+$/, "").length * 3) / 4),
          0,
        ) >
        32 * 1024 * 1024
      ) {
        toast.error("Images must total 32 MB or less.");
        return;
      }
      let previous = submission.current;
      if (previous && Boolean(previous.selection) !== Boolean(selection)) {
        toast.error("Retry the original action to confirm whether the task was saved.");
        return;
      }
      if (!previous) {
        // Store the form before the first network call: submitting suppresses
        // the debounce and unmount writes until the submission is stored.
        const saved = await persistComposeDraft(
          draftKey,
          "project",
          projectId,
          draft,
          undefined,
          scope,
        );
        if (!saved) throw new Error("Draft was not saved");
      }
      let requestId = previous?.requestId ?? createUuid();
      let owner = await nodeBackend.getTicketOperation({ projectId, requestId });
      if (previous && ticketOutcome(owner, previous) === "absent") {
        // The backend saved nothing under the old key: this submit starts afresh.
        if (stillOpen()) rememberSubmission(undefined);
        previous = undefined;
        requestId = createUuid();
        owner = await nodeBackend.getTicketOperation({ projectId, requestId });
      }
      const lookup = { projectId, requestId };
      if (previous && previous.installationId !== owner.installationId)
        throw new Error("Ticket owner changed");
      if (
        previous?.selection &&
        selection &&
        (launchesAfterSave(previous.selection) ||
          launchesAfterSave(selection) ||
          !owner.operation ||
          owner.operation.state === "admitted")
      ) {
        const choices = (value: BuildLaunchSelection) =>
          canonicalJson(JSON.parse(JSON.stringify(value)));
        if (choices(previous.selection) !== choices(selection)) {
          toast.error("Retry with the original build settings to confirm this request.");
          return;
        }
      }
      let destination = previous?.destination;
      if (selection?.machine && !previous) {
        // Pin the destination's admission window before sending either request.
        const target = selection.machine;
        const api = createLaunchesApi(
          machineBackendClient(scopeBackendClient(scope), target.machine),
        );
        const remote = await api.getTicketOperation({ projectId: target.projectId, requestId });
        destination = { installationId: remote.installationId, namespace: remote.namespace };
      } else if (launchesAfterSave(selection) && !previous) {
        // A leaf's own build: this machine owns the launch, through the command node.
        destination = { installationId: owner.installationId, namespace: owner.namespace };
      }
      const pending = previous ?? {
        destination,
        requestId,
        namespace: owner.namespace,
        installationId: owner.installationId,
        selection,
      };
      if (!previous && owner.operation) throw new Error("Request already exists");
      if (!previous) {
        const saved = await persistComposeDraft(
          draftKey,
          "project",
          projectId,
          { ...draft, submission: pending },
          undefined,
          scope,
        );
        if (!saved) throw new Error("Draft was not saved");
        if (stillOpen()) {
          submissionRevisionRef.current = revision;
          rememberSubmission(pending);
        }
      }
      const chosen = selection;
      const build =
        chosen && !launchesAfterSave(chosen)
          ? {
              environmentType: chosen.environmentType,
              agentType: chosen.steps.build.agent,
              steps: chosen.steps,
              reviewers: chosen.reviewers,
              reviewPreparation: chosen.reviewPreparation,
              deliveryPolicy: chosen.deliveryPolicy,
              includeComments: chosen.includeComments ?? true,
              ...(chosen.environmentType === "containerized" && chosen.networkAccessMode
                ? { environmentOptions: { networkAccessMode: chosen.networkAccessMode } }
                : {}),
            }
          : null;
      const send = () =>
        nodeBackend.createCompleteTicket({
          ...lookup,
          namespace: pending.namespace,
          installationId: pending.installationId,
          title,
          ...(draft.priority ? { priority: draft.priority } : {}),
          description: draft.description.trim(),
          acceptanceCriteria: draft.acceptanceCriteria.trim(),
          images: draft.images.map(({ filename, data }) => ({ filename, data })),
          build,
        });
      let response: TicketOperationSnapshot;
      // Whether `response` is the ledger's answer (`get_ticket_operation`),
      // which has already checked the board for a ticket under this key.
      let fromLedger: boolean;
      if (owner.operation && owner.operation.state !== "admitted") {
        response = owner;
        fromLedger = true;
      } else {
        try {
          response = await send();
          fromLedger = false;
        } catch {
          // A lookup failure leaves the outcome unknown: it throws, keeping the key.
          response = await nodeBackend.getTicketOperation(lookup);
          fromLedger = true;
        }
      }
      let outcome = ticketOutcome(response, pending);
      // A terminal create answer: the request was admitted and then failed.
      const rejected = Boolean(response.operation);
      if (outcome === "absent" && !fromLedger) {
        // The ticket may have been committed before its receipt failed. Only
        // the ledger's answer, checked against the board, releases the key.
        response = await nodeBackend.getTicketOperation(lookup);
        outcome = ticketOutcome(response, pending);
      }
      if (outcome === "absent") {
        if (stillOpen()) releaseSubmission(projectId, draft);
        toast.error(
          rejected || response.operation
            ? "Task could not be saved. Check the images and try again."
            : "Task could not be saved. Your draft is still available.",
        );
        return;
      }
      const result = response.operation;
      if (outcome !== "saved" || !result?.ticketId) {
        if (result && isActiveTicketOperation(result)) {
          toast.error("The task is still being saved. Check its status again in a moment.");
          return;
        }
        throw new Error("Ticket not confirmed");
      }
      if (chosen && launchesAfterSave(chosen)) {
        // The command node admits the build and the destination owns its
        // launch record. Launch under the original key, even when this window
        // never saw the first response.
        const saved = await nodeBackend.getKanbanTask(projectId, result.ticketId);
        if (!saved || !destination || !result.ticketRevision || result.state !== "succeeded")
          throw new Error("Saved ticket unavailable");
        const id = await startBuild(saved, chosen.environmentType, chosen.steps.build.agent, {
          ...kanbanBuildStartOptions(chosen),
          openEnvironment: false,
          requestId,
          revision: result.ticketRevision,
          destination,
        });
        if (!id) {
          // The ticket is saved; the launch is retried under the same key.
          toast.error("Task saved. Retry the build with the same settings to start it.");
          return;
        }
        if (!scope.disposed)
          watchEnvironmentSetup(scope, id, { title: saved.title, machine: chosen.machine });
      } else if (chosen) {
        if (reportTicketSetup(result, title, true) === "pending" && !scope.disposed)
          observeTicketSetup(scope, (input) => nodeBackend.getTicketOperation(input), {
            projectId,
            taskId: result.ticketId,
            requestId,
            installationId: pending.installationId,
            title,
          });
      } else if (result.state === "partial")
        toast.error("Task saved. Review the failed build on the board.");
      if (!scope.disposed) void kanban.getState().refreshTask(projectId, result.ticketId);
      if (!stillOpen() || revision !== createDraftEditRevisionRef.current) return;
      await discardComposeDraft(draftKey, undefined, scope);
      if (stillOpen() && revision === createDraftEditRevisionRef.current) {
        rememberSubmission(undefined);
        handleOpenChange(false, false);
      }
    } catch {
      toast.error("Could not confirm the task. Your draft is still available.");
    } finally {
      submitting.current = false;
      setIsBuildStarting(false);
    }
  };

  /** The Check status action: reconciles a submission without resending it. */
  const checkSubmission = async () => {
    const projectId = createForProjectId;
    const pending = submission.current;
    if (!projectId || !pending || submitting.current) return;
    submitting.current = true;
    setIsBuildStarting(true);
    const generation = draftGeneration.current;
    try {
      await reconcileSubmission(
        projectId,
        pending,
        createDraftValuesRef.current.title.trim(),
        createDraftEditRevisionRef.current,
        () => generation === draftGeneration.current && !createDraftClosingRef.current,
        () => createDraftValuesRef.current,
      );
    } catch {
      toast.error("Could not check the task. Your draft is still available.");
    } finally {
      submitting.current = false;
      setIsBuildStarting(false);
    }
  };
  const handleCreate = () => void submitTicket();

  const handleCreateKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      handleCreate();
    }
  };

  const handleDelete = () => {
    if (task) {
      void deleteTask(task.id);
    }
    handleOpenChange(false);
  };

  const handleAddComment = () => {
    if (commentText.trim() && task) {
      const text = commentText.trim();
      // The comment shows at once; a failed save removes it and puts the
      // text back, unless something new has been typed since.
      const taskId = task.id;
      void addComment(taskId, text).then((saved) => {
        if (!saved) {
          setCommentDrafts((drafts) => (drafts[taskId] ? drafts : { ...drafts, [taskId]: text }));
        }
      });
      setCommentText("");
    }
  };

  /**
   * Returns to the board at once, wherever the build runs: creating the
   * environment takes as long as it takes in the background, and a failure
   * arrives as a toast and a red environment name on the ticket's card.
   */
  const handleStartBuild = (selection: BuildLaunchSelection) => {
    if (!task) return;
    handleOpenChange(false);
    void startKanbanBuildInBackground({ scope, task, selection, startBuild });
  };

  /** Confirms first when the task already owns an environment. */
  const handleBuildConfirmed = (selection: BuildLaunchSelection) => {
    setBuildDialogOpen(false);
    if (task?.environmentId) {
      setConfirmBuildSelection(selection);
      return;
    }
    handleStartBuild(selection);
  };

  const handleCreateAndBuild = (selection: BuildLaunchSelection) => {
    setBuildDialogOpen(false);
    return submitTicket(selection);
  };

  // Images to display (from task or pending)
  const displayImages = task ? task.images : [];
  const allImages = isCreateMode ? pendingImages : displayImages;

  // Image thumbnails component — show in create mode always, in edit mode only when images exist
  // `bare` is the ticket view's Images section, which has its own heading.
  const renderImageSection = (bare = false) => {
    if (!bare && !isCreateMode && allImages.length === 0) return null;

    return (
      <>
        {bare ? null : <Separator />}
        <div>
          <div className="flex items-center gap-1.5 mb-2">
            <ImageIcon className="h-4 w-4 text-muted-foreground" />
            <h4 className={bare ? "sr-only" : "text-sm font-medium"}>
              Images ({allImages.length})
            </h4>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 ml-auto"
              onClick={() => void handleAttachImage()}
              title="Attach image"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </Button>
          </div>
          {allImages.length === 0 ? (
            <p className="text-xs text-muted-foreground italic">
              No images attached. Paste or click the attach button.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {allImages.map((img) => {
                const previewUrl =
                  "previewUrl" in img ? (img as PendingImage).previewUrl : imageUrlCache[img.id];
                if (!previewUrl) {
                  // Still loading from disk
                  return (
                    <div
                      key={img.id}
                      className="rounded-md border border-border overflow-hidden flex items-center justify-center bg-muted/30"
                      style={{ width: 80, height: 80 }}
                    >
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    </div>
                  );
                }
                return (
                  <div
                    key={img.id}
                    className="group/img relative rounded-md border border-border overflow-hidden cursor-pointer hover:border-primary/50 transition-colors"
                    style={{ width: 80, height: 80 }}
                    onClick={() => setPreviewImage({ url: previewUrl, filename: img.filename })}
                  >
                    <img
                      src={previewUrl}
                      alt={img.filename}
                      className="w-full h-full object-cover"
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove image ${img.filename}`}
                      className="absolute top-0 right-0 h-5 w-5 bg-background/80 opacity-0 group-hover/img:opacity-100 transition-opacity rounded-none rounded-bl-md"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isCreateMode) {
                          createDraftEditRevisionRef.current += 1;
                          setPendingImages((prev) => prev.filter((i) => i.id !== img.id));
                        } else if (task) {
                          void deleteImage(task.id, img.id);
                        }
                      }}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                    <div className="absolute bottom-0 left-0 right-0 bg-background/80 px-1 py-0.5 text-[11px] tracking-wide text-muted-foreground truncate opacity-0 group-hover/img:opacity-100 transition-opacity">
                      {img.filename}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </>
    );
  };

  // Fullscreen image preview dialog
  const renderPreviewDialog = () => {
    if (!previewImage) return null;
    return (
      <Dialog
        open={!!previewImage}
        onOpenChange={(open) => {
          if (!open) setPreviewImage(null);
        }}
      >
        <DialogContent className="[--modal-max-width:90vw] max-h-[90vh] p-2 flex flex-col items-center justify-center">
          <DialogTitle className="sr-only">{previewImage.filename}</DialogTitle>
          <DialogDescription className="sr-only">
            Full-size preview of the attached task image.
          </DialogDescription>
          <div className="text-xs text-muted-foreground mb-1">{previewImage.filename}</div>
          <img
            src={previewImage.url}
            alt={previewImage.filename}
            className="max-w-full max-h-[80vh] object-contain rounded"
          />
        </DialogContent>
      </Dialog>
    );
  };

  if (isCreateMode) {
    return (
      <>
        {fileInput}
        <Dialog open={open} onOpenChange={(next) => handleOpenChange(next, !submission.current)}>
          <DialogContent
            ref={dialogContentRef}
            className={TASK_DIALOG_CONTENT_CLASS}
            onInteractOutside={(e) => e.preventDefault()}
          >
            <ScrollArea className={TASK_DIALOG_BODY_CLASS}>
              <div inert={isBuildStarting || pendingRetry} className={TASK_DIALOG_BODY_INNER_CLASS}>
                <DialogHeader className="-mx-6 -mt-6 border-b border-divider bg-background px-6 py-4 pr-14 sm:-mx-6 sm:-mt-6 sm:px-6 sm:pr-14">
                  <DialogDescription className="sr-only">
                    Create a Kanban task with optional acceptance criteria and images.
                  </DialogDescription>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">
                      Backlog
                    </span>
                    <TicketPriorityBadge
                      priority={editPriority}
                      onChange={(priority) => {
                        createDraftEditRevisionRef.current += 1;
                        setEditPriority(
                          priority === DEFAULT_TICKET_PRIORITY ? undefined : priority,
                        );
                      }}
                    />
                  </div>
                  <div className="space-y-2 pt-1">
                    <DialogTitle className="sr-only">New task</DialogTitle>
                    <Input
                      value={editTitle}
                      onChange={(e) => {
                        createDraftEditRevisionRef.current += 1;
                        setEditTitle(e.target.value);
                      }}
                      onKeyDown={handleCreateKeyDown}
                      placeholder="Task title..."
                      className="text-lg font-semibold"
                      autoFocus
                    />
                    <Textarea
                      value={editDescription}
                      onChange={(e) => {
                        createDraftEditRevisionRef.current += 1;
                        setEditDescription(e.target.value);
                      }}
                      placeholder="Description..."
                      rows={3}
                      className="max-h-[calc(10lh+1rem)] overflow-y-auto"
                    />
                  </div>
                </DialogHeader>

                <Separator />

                {/* Acceptance criteria */}
                <div>
                  <div className="flex items-center gap-1.5 mb-2">
                    <CheckCircle2 className="h-4 w-4 text-muted-foreground" />
                    <h4 className="text-sm font-medium">Acceptance criteria</h4>
                  </div>
                  <Textarea
                    value={editAC}
                    onChange={(e) => {
                      createDraftEditRevisionRef.current += 1;
                      setEditAC(e.target.value);
                    }}
                    placeholder="Define what 'done' looks like..."
                    rows={4}
                    className="max-h-[calc(10lh+1rem)] overflow-y-auto"
                  />
                </div>

                {/* Images */}
                {renderImageSection()}
              </div>
            </ScrollArea>

            {/* Create Actions */}
            <div className={`flex flex-wrap gap-2 ${TASK_DIALOG_FOOTER_CLASS}`}>
              {pendingRetry ? (
                <div
                  role="status"
                  className="flex w-full flex-wrap items-center gap-2 text-xs text-muted-foreground"
                >
                  <span className="min-w-0 flex-1">
                    This task was submitted, but it is not confirmed yet. Check its status or retry
                    the original action.
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isBuildStarting}
                    onClick={() => void checkSubmission()}
                  >
                    Check status
                  </Button>
                </div>
              ) : null}
              <Button
                size="sm"
                onClick={handleCreate}
                disabled={!editTitle.trim() || isBuildStarting}
              >
                Create task
              </Button>
              <Button
                ref={buildLaunchTriggerRef}
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={!editTitle.trim() || isBuildStarting}
                onClick={() => setBuildDialogOpen(true)}
              >
                {isBuildStarting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Hammer className="h-3.5 w-3.5" />
                )}
                Build…
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => handleOpenChange(false, !submission.current)}
              >
                Cancel
              </Button>
            </div>
          </DialogContent>
        </Dialog>
        <BuildLaunchDialog
          open={buildDialogOpen}
          onOpenChange={setBuildDialogOpen}
          catalog={launchCatalog}
          busy={isBuildStarting}
          machines={buildMachines}
          localEnvironmentAvailable={localEnvironmentAvailable}
          returnFocusRef={buildLaunchTriggerRef}
          deliveryPolicy={sectionsFromTicketText(editDescription, editAC).delivery?.policy}
          {...launchDefaults}
          onConfirm={(selection) => void handleCreateAndBuild(selection)}
        />
        {renderPreviewDialog()}
      </>
    );
  }

  if (!task) return null;

  const existingPipeline = getPipelineByTaskId(task.id);
  const hasActiveBuild =
    !!existingPipeline && !["complete", "failed"].includes(existingPipeline.phase);
  const deliveryControl = {
    onChange: handleDeliveryPolicyChange,
    disabled: isSavingDelivery,
    tooLateNote:
      ticketPipeline &&
      pipelineDeliveryTooLateNote(ticketPipeline, content?.sections.delivery?.policy),
  };
  const sectionEntries = ticketSectionEntries({
    sections: content?.sections ?? {},
    deliveryControl,
    environmentHead: criteriaHead,
  });
  const onlyTheDeliveryControl =
    sectionEntries.length === 1 &&
    !content?.sections.delivery?.policy &&
    !content?.sections.delivery?.note;
  const emptyPrompt = (
    <button
      type="button"
      className="w-full rounded-md border border-dashed border-border/60 p-3 text-left text-sm text-muted-foreground/60 italic transition-colors hover:border-border"
      onClick={handleStartEdit}
    >
      Click to add a description and acceptance criteria...
    </button>
  );
  const ticketSections: TicketDocumentSection[] = isEditing
    ? [
        {
          key: "edit",
          title: "Editing",
          body: (
            <div className="space-y-2" data-testid="ticket-markdown-editor">
              <Textarea
                value={editMarkdown}
                onChange={(e) => setEditMarkdown(e.target.value)}
                placeholder="Summary first, then ## headings: Problem, Context, Acceptance criteria (one - item per line), Out of scope, Notes…"
                aria-label="Ticket text"
                rows={18}
                className="max-h-[calc(32lh+1rem)] overflow-y-auto font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">
                Markdown. Each <code>##</code> heading is a section; unknown headings are kept as
                their own sections. Criteria whose text you leave alone keep their Verify result.
              </p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={() => void handleSaveEdit()}
                  disabled={!editTitle.trim() || isSavingEdit}
                >
                  {isSavingEdit ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Save
                </Button>
                <Button size="sm" variant="ghost" onClick={handleCancelEdit}>
                  Cancel
                </Button>
              </div>
            </div>
          ),
        },
      ]
    : bodyLoading
      ? [
          {
            key: "description",
            title: "Description",
            body:
              failedBodyRead === bodyReadKey ? (
                <div className="space-y-2">
                  <p role="status">Could not load the ticket.</p>
                  <Button
                    variant="outline"
                    onClick={() => setBodyReadAttempt((attempt) => attempt + 1)}
                  >
                    Retry
                  </Button>
                </div>
              ) : (
                <div role="status" aria-label="Loading the ticket" className="space-y-2">
                  <Skeleton className="h-4 w-11/12" />
                  <Skeleton className="h-4 w-10/12" />
                  <Skeleton className="h-4 w-7/12" />
                </div>
              ),
          },
        ]
      : [
          ...(sectionEntries.length === 0 || onlyTheDeliveryControl
            ? [{ key: "description", title: "Description", body: emptyPrompt }]
            : []),
          ...sectionEntries.map((entry) => ({
            key: entry.key,
            title: entry.title,
            meta: entry.aside,
            testId: `ticket-tile-${entry.key}`,
            body: entry.body,
          })),
        ];
  const pullRequest = ticketLinkedPullRequest(task, ticketEnvironment);
  ticketSections.push(
    {
      key: "images",
      title: "Images",
      meta: task.images.length > 0 ? String(task.images.length) : undefined,
      body: renderImageSection(true),
    },
    {
      key: "comments",
      title: "Comments and activity",
      meta: task.comments.length > 0 ? String(task.comments.length) : undefined,
      body: (
        <TicketComments
          comments={task.comments}
          commentText={commentText}
          onCommentTextChange={setCommentText}
          onAdd={handleAddComment}
          onDelete={(commentId) => void deleteComment(task.id, commentId)}
          // The PR pane sits behind this modal, so a pull request opened
          // there closes it unless edits are open.
          renderText={(text) => <CommentText text={text} />}
        />
      ),
    },
    {
      key: "pull-request",
      title: "Pull request",
      body: <TicketLinkedWork task={task} pullRequest={pullRequest} pipeline={ticketPipeline} />,
    },
  );

  return (
    <PullRequestOpenerProvider
      open={(ref, view) => {
        // Preserve unsaved edits and use the browser while the modal cannot close.
        if (isEditing || !openPullRequestInApp(ref, view)) return false;
        handleOpenChange(false);
        return true;
      }}
    >
      {fileInput}
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          ref={dialogContentRef}
          className={TASK_VIEW_DIALOG_CONTENT_CLASS}
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={(event) => {
            // Start on the selected tab, not on the first button (Delete).
            const selected = dialogContentRef.current?.querySelector<HTMLElement>(
              '[role="tab"][aria-selected="true"]',
            );
            if (!selected) return;
            event.preventDefault();
            selected.focus();
          }}
        >
          <Tabs
            value={activeTab}
            onValueChange={(value) =>
              setChosenTab({ taskId: task.id, tab: value as TicketViewTab })
            }
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            <DialogHeader className="m-0 shrink-0 gap-2 px-4 pt-4 pr-12 pb-0 text-left sm:m-0 sm:px-6 sm:pt-5 sm:pr-14">
              <DialogDescription className="sr-only">
                View and edit task details, build actions, images, and comments.
              </DialogDescription>
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {task.ticketNumber && (
                    <span className="font-mono text-xs text-muted-foreground">
                      {task.ticketNumber}
                    </span>
                  )}
                  <TicketStatus status={task.status} />
                  {content ? <TicketKindBadge kind={content.kind} /> : null}
                  {isEditing ? (
                    <TicketPriorityBadge
                      priority={editPriority ?? task.priority}
                      onChange={setEditPriority}
                      disabled={isSavingEdit}
                    />
                  ) : (
                    <TicketPriorityBadge priority={task.priority} />
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-failure"
                  onClick={handleDelete}
                  aria-label="Delete task"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
              {isEditing ? (
                <div className="space-y-2">
                  <DialogTitle className="sr-only">Edit {task.title}</DialogTitle>
                  <Input
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="text-lg font-semibold"
                    aria-label="Ticket title"
                    autoFocus
                  />
                  <SegmentedSelector
                    value={editKind}
                    options={KIND_OPTIONS}
                    onValueChange={setEditKind}
                    ariaLabel="Ticket kind"
                  />
                </div>
              ) : (
                <DialogTitle
                  className="min-w-0 cursor-pointer text-lg break-words"
                  onClick={handleStartEdit}
                >
                  {task.title}
                </DialogTitle>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <TabsList variant="underline" aria-label="Ticket view" className="gap-4">
                  <TabsTrigger value="ticket" className={TICKET_VIEW_TAB_CLASS}>
                    <FileText aria-hidden />
                    Ticket
                  </TabsTrigger>
                  <TabsTrigger
                    value="notes"
                    disabled={!notes.available}
                    title={
                      notes.available || ticketPipelineDetailOmitted ? undefined : notes.reason
                    }
                    className={TICKET_VIEW_TAB_CLASS}
                  >
                    <StickyNote aria-hidden />
                    Notes
                  </TabsTrigger>
                  {keptTests ? (
                    <TabsTrigger value="tests" className={TICKET_VIEW_TAB_CLASS}>
                      <FlaskConical aria-hidden />
                      Test results
                    </TabsTrigger>
                  ) : null}
                </TabsList>
                {open && ticketPipeline && ticketPipelineDetailOmitted ? (
                  <PipelineDetailStatus
                    pipelineId={ticketPipeline.id}
                    revision={ticketPipeline.backendRevision}
                    subject="Notes"
                    source="ticket-notes"
                    inline
                  />
                ) : !notes.available ? (
                  <span
                    data-testid="ticket-notes-unavailable"
                    className="pb-2 text-xs text-muted-foreground"
                  >
                    {notes.reason}
                  </span>
                ) : null}
                <TicketTimesLine
                  task={task}
                  className="ml-auto pb-2 text-xs whitespace-nowrap text-muted-foreground"
                />
              </div>
            </DialogHeader>

            <TabsContent value="ticket" className="flex min-h-0 flex-1 flex-col">
              <TicketActionBar label="Ticket actions">
                <Button
                  ref={buildLaunchTriggerRef}
                  size="sm"
                  className="h-7 gap-1.5 px-2.5"
                  disabled={ticketBuildStarting || hasActiveBuild}
                  title={
                    ticketBuildStarting
                      ? "This ticket's build is starting"
                      : hasActiveBuild
                        ? "A build of this ticket is still running"
                        : undefined
                  }
                  onClick={() => setBuildDialogOpen(true)}
                >
                  {ticketBuildStarting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Hammer className="h-3.5 w-3.5" />
                  )}
                  Build…
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 px-2.5"
                  disabled={isEditing || bodyLoading}
                  onClick={handleStartEdit}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  Edit
                </Button>
                {task.environmentId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1.5 px-2.5"
                    onClick={() => {
                      void navigateToBuild(task);
                      handleOpenChange(false);
                    }}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    View build
                    {existingPipeline ? (
                      <span className="ml-1 text-xs text-muted-foreground">
                        ({existingPipeline.phase})
                      </span>
                    ) : null}
                  </Button>
                ) : null}
              </TicketActionBar>
              <div
                ref={ticketScrollRef}
                data-testid="ticket-view-scroll"
                className="@container min-h-0 flex-1 overflow-y-auto"
              >
                <TicketDocument
                  sections={ticketSections}
                  scrollRef={ticketScrollRef}
                  label="Ticket sections"
                />
              </div>
            </TabsContent>
            {notes.available ? (
              <TabsContent value="notes" className="flex min-h-0 flex-1 flex-col">
                <TicketNotesTab
                  pipeline={notes.pipeline}
                  onShowTests={() => {
                    pinTestStep(notes.pipeline);
                    void navigateToBuild(task);
                    handleOpenChange(false);
                  }}
                />
              </TabsContent>
            ) : null}
            {keptTests ? (
              <TabsContent value="tests" className="flex min-h-0 flex-1 flex-col">
                <TicketKeptTests tests={keptTests} />
              </TabsContent>
            ) : null}
          </Tabs>
        </DialogContent>

        <AlertDialog
          open={!!confirmBuildSelection}
          onOpenChange={(open) => {
            if (!open) setConfirmBuildSelection(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Environment already exists</AlertDialogTitle>
              <AlertDialogDescription>
                This task already has an environment linked to it. Starting a new build will create
                an additional environment.
                <span className="block mt-2">
                  Are you sure you want to start a new{" "}
                  <strong>
                    {confirmBuildSelection?.environmentType === "containerized"
                      ? "container"
                      : "local"}
                  </strong>{" "}
                  build?
                </span>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  if (confirmBuildSelection) {
                    handleStartBuild(confirmBuildSelection);
                  }
                  setConfirmBuildSelection(null);
                }}
              >
                Start build
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Dialog>
      <BuildLaunchDialog
        open={buildDialogOpen}
        onOpenChange={setBuildDialogOpen}
        catalog={launchCatalog}
        busy={isBuildStarting}
        machines={buildMachines}
        localEnvironmentAvailable={localEnvironmentAvailable}
        returnFocusRef={buildLaunchTriggerRef}
        deliveryPolicy={content?.sections.delivery?.policy}
        {...launchDefaults}
        onConfirm={handleBuildConfirmed}
      />
      {renderPreviewDialog()}
    </PullRequestOpenerProvider>
  );
}
