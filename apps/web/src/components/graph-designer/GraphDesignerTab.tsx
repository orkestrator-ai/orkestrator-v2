import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Braces,
  ClipboardCopy,
  CopyPlus,
  Download,
  FileUp,
  FilePlus2,
  Loader2,
  Network,
  PackageOpen,
  PencilRuler,
  Play,
  PlayCircle,
  Share2,
  ShieldAlert,
} from "lucide-react";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  graphTemplateRefKey,
  type GraphTemplateRef,
  type GraphTemplateSummary,
} from "@orkestrator/protocol/graphs/library";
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
import * as graphMock from "@/lib/backend/graph-mock";
import { requestGraphRunView } from "@/lib/graph-run-navigation";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { writeText } from "@/lib/native/clipboard";
import { onResourceChanged, onViewSafetyCheck } from "@/lib/resource-sync";
import { cn } from "@/lib/utils";
import { useConfigStore } from "@/stores/configStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import {
  EMPTY_GRAPH_DESIGNER_TAB,
  graphCompileMatchesDraft,
  graphDesignerLibraryKey,
  graphDraftDirty,
  useGraphDesignerStore,
  type GraphDesignerSelection,
} from "@/stores/graphDesignerStore";
import { usePaneLayoutStore } from "@/stores/paneLayoutStore";
import type { GraphDesignerTabData } from "@/types/paneLayout";
import { GraphCanvas } from "./GraphCanvas";
import { GraphConnectDialog, GraphLoopDialog } from "./GraphCommandDialogs";
import { GraphDescribeControl } from "./GraphDescribeControl";
import { GraphCompilePanel } from "./GraphCompilePanel";
import { GraphRecovery } from "./GraphRecovery";
import { GraphStructures } from "./GraphStructures";
import { GraphEditorToolbar } from "./GraphEditorToolbar";
import { GraphImportDialog } from "./GraphImportDialog";
import { GraphInspector } from "./GraphInspector";
import { GraphJsonEditor } from "./GraphJsonEditor";
import { GraphLibraryList } from "./GraphLibraryList";
import { GraphRunsList } from "@/components/graph-run/GraphRunsList";
import { GraphLaunchDialog } from "@/components/graph-launch/GraphLaunchDialog";
import { openLaunchedGraphRun } from "@/components/graph-launch/open-launched-run";
import { GraphShareExportDialog, GraphShareImportDialog } from "./GraphShareDialogs";
import { GraphTemplateReviewPanel } from "./GraphTemplateReviewPanel";
import { arrangeGraphLayout, blankGraphTemplate } from "./graph-designer-edits";
import { buildGraphCanvasModel, graphTemplateTypeLibrary } from "./graph-designer-model";
import { graphSubgraphChoices } from "./graph-designer-subgraphs";
import { GraphEditorContext } from "./graph-editor-context";
import { useGraphDesignerEditing } from "./useGraphDesignerEditing";
import { useScopeApi } from "@/hooks/useScopeBackend";

/**
 * The Graphs designer tab ("Graphs" in the UI): the template library, the
 * canvas, the inspector and the compile panel, with JSON import and export
 * and Duplicate (item 110). User templates, and new ones ("New graph"), are
 * edited on the canvas (item 212): palette, connections, forms, undo, a live
 * browser compile, and Save with compare-and-swap. The environment's graph
 * runs are listed under the library; a row opens the run's tab (item 211).
 * "Describe a graph" (item 215) drafts one with an agent; the draft opens
 * here unsaved.
 *
 * The tab keeps only the template it shows in the pane layout; everything
 * else is re-read from the backend when it mounts, when a `graph-template`
 * change is announced and on view safety checks (invariants 1 and 3). An
 * editor keeps undo history in memory and backs up the draft separately.
 */

/** Wait this long after the last edit before compiling the draft in the browser. */
export const GRAPH_DRAFT_COMPILE_DELAY_MS = 250;

/** Each mock activation appears to run this long, so the run view shows the graph moving. */
export const GRAPH_DESIGNER_MOCK_STEP_MS = 1_000;

function isTextTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return (
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT" ||
    element.isContentEditable
  );
}

const SCOPE_LABELS = { builtin: "Built-in", user: "Yours", project: "Project" } as const;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function downloadText(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function GraphDesignerTab({
  tabId,
  environmentId,
  data,
  isActive,
}: {
  tabId: string;
  environmentId: string;
  data: GraphDesignerTabData;
  isActive: boolean;
}) {
  const nodeGraphMock = useScopeApi(graphMock.createGraphMockApi, graphMock);
  // The template's node: its runs open in its own pane layout (plan item 4007).
  const graphScope = useScopesWithCommandFallback().scope;
  const projectId = useEnvironmentStore(
    (state) =>
      state.environments.find((environment) => environment.id === environmentId)?.projectId ?? null,
  );
  const enabledPlatforms = useConfigStore((state) => state.config.global.enabledAgentPlatforms);
  const providers: readonly AgentPlatform[] = useMemo(
    () => (enabledPlatforms && enabledPlatforms.length > 0 ? enabledPlatforms : AGENT_PLATFORMS),
    [enabledPlatforms],
  );
  const library = useGraphDesignerStore((state) =>
    state.libraries.get(graphDesignerLibraryKey(projectId)),
  );
  const view = useGraphDesignerStore((state) => state.tabs.get(tabId)) ?? EMPTY_GRAPH_DESIGNER_TAB;
  const loadLibrary = useGraphDesignerStore((state) => state.loadLibrary);
  const openTemplate = useGraphDesignerStore((state) => state.openTemplate);
  const refreshTab = useGraphDesignerStore((state) => state.refreshTab);
  const select = useGraphDesignerStore((state) => state.select);
  const importTemplate = useGraphDesignerStore((state) => state.importTemplate);
  const duplicateTemplate = useGraphDesignerStore((state) => state.duplicateTemplate);
  const exportTemplate = useGraphDesignerStore((state) => state.exportTemplate);
  const setTrust = useGraphDesignerStore((state) => state.setTrust);
  const openEditor = useGraphDesignerStore((state) => state.openEditor);
  const openDraft = useGraphDesignerStore((state) => state.openDraft);
  const closeEditor = useGraphDesignerStore((state) => state.closeEditor);
  const compileDraft = useGraphDesignerStore((state) => state.compileDraft);
  const saveDraft = useGraphDesignerStore((state) => state.saveDraft);
  const saveForLaunch = useGraphDesignerStore((state) => state.saveForLaunch);
  const saveDraftAsCopy = useGraphDesignerStore((state) => state.saveDraftAsCopy);
  const reloadDraft = useGraphDesignerStore((state) => state.reloadDraft);
  const undo = useGraphDesignerStore((state) => state.undo);
  const redo = useGraphDesignerStore((state) => state.redo);
  const acknowledge = useGraphDesignerStore((state) => state.acknowledge);
  const edit = useGraphDesignerStore((state) => state.edit);
  const [inspect, setInspect] = useState(false);
  const [boundary, setBoundary] = useState<"inputs" | "outputs" | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  // Leaving unsaved edits asks first; this is what to do once confirmed.
  const [pendingDiscard, setPendingDiscard] = useState<{ label: string; run: () => void } | null>(
    null,
  );

  const [importOpen, setImportOpen] = useState(false);
  // "Run" (item 214): the stored template the launch dialog is open for.
  const [launchRef, setLaunchRef] = useState<GraphTemplateRef | null>(null);
  // Item 405: share bundles and the project template review.
  const [shareOpen, setShareOpen] = useState(false);
  const [bundleImportOpen, setBundleImportOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [trustBusy, setTrustBusy] = useState<string | null>(null);
  // The canvas mounts the first time the tab is shown, so its first fit
  // measures a visible viewport.
  const [shown, setShown] = useState(isActive);
  if (isActive && !shown) setShown(true);

  // This node's pane layout records the template shown (plan item 3013).
  const updateTabGraphDesigner = usePaneLayoutStore((state) => state.updateTabGraphDesigner);
  const persistSelected = useCallback(
    (ref: GraphTemplateRef) => {
      updateTabGraphDesigner(tabId, { selected: ref }, environmentId);
    },
    [environmentId, tabId, updateTabGraphDesigner],
  );

  // The library and the template shown are backend snapshots: read them on
  // mount and whenever the backend announces a change or asks for a check.
  useEffect(() => {
    void loadLibrary(projectId);
    const reload = () => {
      void loadLibrary(projectId);
      void refreshTab(tabId);
    };
    const offChange = onResourceChanged("graph-template", reload);
    const offSafety = onViewSafetyCheck(reload);
    return () => {
      offChange();
      offSafety();
    };
  }, [loadLibrary, refreshTab, projectId, tabId]);

  // The pane layout names the template (a reload, or "open in Graphs").
  const wantedKey = data.selected ? graphTemplateRefKey(data.selected) : null;
  const shownKey = view.selected ? graphTemplateRefKey(view.selected) : null;
  // Each ref the pane layout names is acted on once: the tab may move on by
  // itself (a save as copy, a new draft) before the layout catches up.
  const handledKeyRef = useRef<string | null>(null);
  const newDraft = view.editor?.isNew ?? false;
  useEffect(() => {
    if (!data.selected || newDraft || wantedKey === handledKeyRef.current) return;
    handledKeyRef.current = wantedKey;
    if (wantedKey === shownKey) return;
    void openTemplate(tabId, data.selected, projectId);
  }, [data.selected, wantedKey, shownKey, newDraft, openTemplate, tabId, projectId]);

  const dirty = graphDraftDirty(view.editor);
  /** Runs `action` now, or after the user agrees to drop unsaved edits. */
  const guardDiscard = (label: string, action: () => void) => {
    if (dirty) setPendingDiscard({ label, run: action });
    else action();
  };

  const open = (summary: GraphTemplateSummary) =>
    guardDiscard(`open ${summary.name}`, () => {
      persistSelected(summary.ref);
      void openTemplate(tabId, summary.ref, projectId);
    });

  const newGraph = () =>
    guardDiscard("start a new graph", () => {
      updateTabGraphDesigner(tabId, {}, environmentId);
      setInspect(false);
      setBoundary(null);
      openDraft(tabId, blankGraphTemplate(), projectId);
      setJsonOpen(false);
    });

  const onSelect = useCallback(
    (selection: GraphDesignerSelection, focus = false) => {
      setBoundary(null);
      setInspect(!!selection);
      select(tabId, selection, focus);
    },
    [select, tabId],
  );
  const onSelectAndFocus = useCallback(
    (selection: GraphDesignerSelection) => {
      setInspect(!!selection);
      select(tabId, selection, true);
    },
    [select, tabId],
  );

  const detail = view.detail;
  const summary = detail?.summary ?? null;
  const ceiling = library?.result?.ceiling;
  const needsReview =
    library?.result?.templates.filter(
      (entry) => entry.scope === "project" && entry.trust !== "trusted",
    ).length ?? 0;

  const editor = view.editor;
  const draft = editor?.draft ?? null;
  const shownTemplate = draft ?? detail?.template ?? null;
  const compile = view.compile;
  const model = useMemo(
    () =>
      shownTemplate
        ? buildGraphCanvasModel({
            template: shownTemplate,
            plan: compile?.plan ?? null,
            diagnostics: compile?.diagnostics ?? [],
            editable: draft !== null,
          })
        : null,
    [shownTemplate, compile, draft],
  );
  const typeLibrary = useMemo(
    () => graphTemplateTypeLibrary(shownTemplate ?? blankGraphTemplate()),
    [shownTemplate],
  );
  // Saved templates the palette offers as sub-graphs: never the one being edited.
  const libraryTemplates = library?.result?.templates;
  const draftId = draft?.id ?? null;
  const subgraphs = useMemo(
    () => ({
      projectId,
      choices: graphSubgraphChoices(
        libraryTemplates ?? [],
        draftId === null ? null : { scope: "user", id: draftId },
      ),
    }),
    [libraryTemplates, draftId, projectId],
  );
  const editing = useGraphDesignerEditing({
    tabId,
    draft,
    library: typeLibrary,
    compile,
    providers,
    ...(ceiling ? { ceiling } : {}),
    onSelect,
    subgraphs,
  });

  // The draft compiles in the browser shortly after each edit (the live panel).
  useEffect(() => {
    if (!draft) return;
    const timer = setTimeout(
      () => compileDraft(tabId, { providers, ...(ceiling ? { ceiling } : {}) }),
      GRAPH_DRAFT_COMPILE_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [tabId, draft, providers, ceiling, compileDraft]);

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    try {
      await action();
    } catch (error) {
      toast.error(`Could not ${label}`, { description: errorText(error) });
    } finally {
      setBusy(null);
    }
  };
  const save = () =>
    run("save the template", async () => {
      const saved = await saveDraft(tabId);
      if (saved) {
        persistSelected(saved.summary.ref);
        toast.success(`Saved ${saved.summary.name}`, {
          description: `Revision ${saved.summary.revision}`,
        });
      }
    });

  const saveAsCopy = () =>
    run("save a copy", async () => {
      const saved = await saveDraftAsCopy(tabId);
      if (saved) {
        persistSelected(saved.summary.ref);
        toast.success(`Saved as ${saved.summary.name}`, { description: `Id ${saved.summary.id}` });
      }
    });

  const stepHistory = (direction: "undo" | "redo") => {
    const label = direction === "undo" ? undo(tabId) : redo(tabId);
    if (label)
      toast.message(`${direction === "undo" ? "Undid" : "Redid"}: ${label}`, { duration: 1500 });
  };

  // Undo, redo and save while the designer is the active tab: on the window,
  // so they work after a dialog closes and focus falls back to the page.
  const rootRef = useRef<HTMLDivElement>(null);
  const onShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (!editor || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return;
    const target = event.target as Node | null;
    const inDesigner = Boolean(target && rootRef.current?.contains(target));
    if (!inDesigner && target !== document.body && target !== document.documentElement) return;
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      void save();
      return;
    }
    // Text fields keep their own undo.
    if (isTextTarget(event.target)) return;
    if (key === "z") {
      event.preventDefault();
      stepHistory(event.shiftKey ? "redo" : "undo");
    } else if (key === "y") {
      event.preventDefault();
      stepHistory("redo");
    }
  });
  const editingNow = editor !== null;
  useEffect(() => {
    if (!isActive || !editingNow) return;
    const listener = (event: globalThis.KeyboardEvent) => onShortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [isActive, editingNow]);

  // Run (item 214) and Mock run (item 213) launch a stored template: an
  // unsaved or new draft is saved first (a launch reads the stored revision,
  // never the canvas). Null when the save did not happen; the editing bar
  // says why. Edits made while saving are saved too, so the launched
  // revision is the one on the canvas.
  const storedRef = async (): Promise<GraphTemplateRef | null> => {
    let ref = view.selected ?? null;
    if (editor && (editor.isNew || graphDraftDirty(editor))) {
      const saved = await saveForLaunch(tabId);
      if (!saved) return null;
      persistSelected(saved.summary.ref);
      ref = saved.summary.ref;
    }
    return ref;
  };
  // A browser compile counts only for the very draft it checked.
  const launchable =
    view.compileStatus === "ready" &&
    compile?.launchable === true &&
    graphCompileMatchesDraft(compile, editor) &&
    (editor !== null || summary?.launchable === true);
  const runTemplate = () =>
    run("prepare the launch", async () => {
      const ref = await storedRef();
      if (ref) setLaunchRef(ref);
    });
  const mockRun = () =>
    run("start a mock run", async () => {
      if (!projectId) return;
      const ref = await storedRef();
      if (!ref) return;
      const result = await nodeGraphMock.launchGraphMockRun({
        ref,
        projectId,
        stepMs: GRAPH_DESIGNER_MOCK_STEP_MS,
      });
      const opened = requestGraphRunView(
        {
          runId: result.run.id,
          projectId,
          environmentId,
          mock: true,
          ...(summary?.name ? { title: summary.name } : {}),
        },
        graphScope,
      );
      toast.success("Mock run started", {
        description: `${opened ? "" : `Run ${result.run.id.slice(0, 8)}. `}No provider sessions, no tokens, no pull requests or ticket changes.`,
      });
    });
  const mockBlocked = !projectId
    ? "Mock runs need a project"
    : summary?.engine !== undefined && !editor
      ? "A built-in runs on its own engine; duplicate it to mock a copy"
      : !summary && !editor
        ? "Choose a template first"
        : null;

  // Duplicating and importing replace the shown template: unsaved edits are
  // dropped only once the user agrees, and their backup with them.
  const duplicate = () =>
    guardDiscard(
      "duplicate the template",
      () =>
        void run("duplicate the template", async () => {
          if (!summary) return;
          const copy = await duplicateTemplate(tabId, summary, projectId);
          persistSelected(copy.summary.ref);
          toast.success(`Duplicated as ${copy.summary.name}`, {
            description: "Your copy runs on the graph runtime; edit it on the canvas.",
          });
        }),
    );

  const download = () =>
    run("export the template", async () => {
      if (!summary) return;
      const exported = await exportTemplate(summary.ref);
      downloadText(exported.fileName, exported.text);
    });

  const copyJson = () =>
    run("copy the template", async () => {
      if (!summary) return;
      const exported = await exportTemplate(summary.ref);
      await writeText(exported.text);
      toast.success("Template JSON copied");
    });

  const trust = (target: GraphTemplateSummary, action: "approve" | "revoke") => {
    const key = graphTemplateRefKey(target.ref);
    setTrustBusy(key);
    void setTrust(target, action, shownKey === key ? tabId : undefined)
      .catch((error: unknown) =>
        toast.error(`Could not ${action === "approve" ? "approve" : "revoke"} the template`, {
          description: errorText(error),
        }),
      )
      .finally(() => setTrustBusy(null));
  };

  return (
    <div
      data-graph-designer=""
      data-graph-designer-editing={editor ? "" : undefined}
      className={cn(
        "@container absolute inset-0 flex min-w-0 flex-col overflow-hidden bg-background",
        !isActive && "hidden",
      )}
      ref={rootRef}
    >
      <header className="flex min-h-10 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5">
        <Network aria-hidden className="size-4 text-indigo-400" />
        <h2 className="text-sm font-semibold text-foreground">Graphs</h2>
        {editor?.isNew ? (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden>/</span>
            <span data-graph-designer-title="" className="truncate font-medium text-foreground">
              {editor.draft.name}
            </span>
            <span className="shrink-0">(new, unsaved)</span>
          </span>
        ) : summary ? (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden>/</span>
            <span data-graph-designer-title="" className="truncate font-medium text-foreground">
              {editor ? editor.draft.name : summary.name}
            </span>
            <span className="shrink-0">({SCOPE_LABELS[summary.scope]})</span>
            {summary.readOnly ? <span className="shrink-0">· read-only</span> : null}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {editing.context ? (
            <GraphEditorContext.Provider value={editing.context}>
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={libraryOpen}
                onClick={() => setLibraryOpen((v) => !v)}
              >
                Templates
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onSelect(null);
                  setInspect(true);
                }}
              >
                Settings
              </Button>
              <GraphStructures />
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={more}
                onClick={() => setMore((v) => !v)}
              >
                More
              </Button>
            </GraphEditorContext.Provider>
          ) : null}
          <div className={editor && !more ? "hidden" : "contents"}>
            <GraphDescribeControl
              environmentId={environmentId}
              projectId={projectId}
              isActive={isActive}
              providers={providers}
              currentTemplate={shownTemplate}
              onOpenDraft={(template, opened) =>
                guardDiscard("open the described graph", () => {
                  updateTabGraphDesigner(tabId, {}, environmentId);
                  openDraft(tabId, template, projectId);
                  setJsonOpen(false);
                  opened();
                })
              }
            />
            <Button variant="ghost" size="sm" onClick={newGraph}>
              <FilePlus2 className="size-3.5" />
              New graph
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => guardDiscard("import a template", () => setImportOpen(true))}
            >
              <FileUp className="size-3.5" />
              Import JSON…
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!summary || busy !== null}
              onClick={() => void download()}
            >
              <Download className="size-3.5" />
              Export
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!summary || busy !== null}
              onClick={() => void copyJson()}
            >
              <ClipboardCopy className="size-3.5" />
              Copy JSON
            </Button>
          </div>
          <Button
            variant="ghost"
            size="sm"
            data-graph-mock-run=""
            disabled={mockBlocked !== null || busy !== null || editor?.saving === true}
            title={
              mockBlocked ??
              "Run the graph with canned answers (examples or your pins): no provider sessions, no tokens, no pull requests or ticket changes"
            }
            onClick={() => void mockRun()}
          >
            {busy === "start a mock run" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <PlayCircle className="size-3.5" />
            )}
            {dirty ? "Save & Mock run" : "Mock run"}
          </Button>
          <div className={editor && !more ? "hidden" : "contents"}>
            <Button
              variant="ghost"
              size="sm"
              disabled={!summary || busy !== null}
              onClick={() => setShareOpen(true)}
            >
              <Share2 className="size-3.5" />
              Share…
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => guardDiscard("import a bundle", () => setBundleImportOpen(true))}
            >
              <PackageOpen className="size-3.5" />
              Import bundle…
            </Button>
            {projectId ? (
              <Button
                variant={needsReview > 0 ? "outline" : "ghost"}
                size="sm"
                onClick={() => setReviewOpen(true)}
                data-graph-review-count={needsReview}
              >
                <ShieldAlert className={cn("size-3.5", needsReview > 0 && "text-amber-300")} />
                Review{needsReview > 0 ? ` (${needsReview})` : ""}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={!summary || busy !== null}
              title={
                summary?.scope === "project" && summary.trust !== "trusted"
                  ? "Duplicating copies the content you are looking at, as approving would"
                  : "Copy into a new template of yours"
              }
              onClick={() => void duplicate()}
            >
              {busy === "duplicate the template" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <CopyPlus className="size-3.5" />
              )}
              Duplicate
            </Button>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!projectId || !launchable || busy !== null}
            title={
              launchable
                ? "Launch this template (unsaved edits are saved first)"
                : "Only a trusted template that compiles without errors or pending acknowledgements can run"
            }
            onClick={() => void runTemplate()}
          >
            {busy === "prepare the launch" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Play className="size-3.5" />
            )}
            {dirty ? "Save & Run" : "Run"}
          </Button>
          {summary?.scope === "user" && !view.editor ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setJsonOpen(true);
                  openEditor(tabId);
                }}
              >
                <Braces className="size-3.5" />
                Edit as JSON
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setJsonOpen(false);
                  openEditor(tabId);
                }}
              >
                <PencilRuler className="size-3.5" />
                Edit
              </Button>
            </>
          ) : null}
        </div>
      </header>
      <GraphRecovery
        key={environmentId}
        tabId={tabId}
        environmentId={environmentId}
        projectId={projectId}
      />
      {editor ? (
        <GraphEditorToolbar
          editor={editor}
          storedRevision={editor.isNew ? null : (detail?.summary.revision ?? null)}
          jsonOpen={jsonOpen}
          onUndo={() => stepHistory("undo")}
          onRedo={() => stepHistory("redo")}
          onSave={() => void save()}
          onSaveAsCopy={() => void saveAsCopy()}
          onReload={() => guardDiscard("reload the latest revision", () => void reloadDraft(tabId))}
          onToggleJson={() => {
            setInspect(true);
            setJsonOpen((value) => !value);
          }}
          onArrange={() => edit(tabId, "Arrange automatically", arrangeGraphLayout)}
          onClose={() =>
            guardDiscard("stop editing", () => {
              closeEditor(tabId);
              setJsonOpen(false);
            })
          }
        />
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto @4xl:flex-row @4xl:overflow-hidden">
        <aside
          className={cn(
            editor && !libraryOpen ? "hidden" : "flex",
            "max-h-80 min-h-0 w-full shrink-0 flex-col border-b border-border @4xl:max-h-none @4xl:w-64 @4xl:border-r @4xl:border-b-0",
          )}
        >
          <GraphLibraryList
            library={library}
            selected={view.selected}
            hasProject={projectId !== null}
            onOpen={open}
            onRefresh={() => void loadLibrary(projectId)}
            onTrust={trust}
            trustBusy={trustBusy}
          />
          <GraphRunsList
            environmentId={environmentId}
            className="max-h-32 shrink-0 border-t border-border @4xl:max-h-[40%]"
          />
        </aside>

        <main
          className={cn(
            "flex min-h-[32rem] min-w-0 flex-1 flex-col @4xl:min-h-0",
            editor && inspect && "@max-4xl:hidden",
          )}
        >
          <div className="relative min-h-[18rem] flex-1 bg-flow-canvas">
            {model && shown ? (
              <GraphCanvas
                key={editor ? "editing" : (shownKey ?? "none")}
                model={model}
                {...(editing.canvasEditor ? { editor: editing.canvasEditor } : {})}
                selection={view.selection}
                focusRequest={view.focusRequest}
                isActive={isActive}
                onSelect={onSelect}
                onBoundary={(side) => {
                  onSelect(null);
                  setBoundary(side);
                  setInspect(true);
                }}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
                {view.detailStatus === "loading" ? (
                  <span className="flex items-center gap-2">
                    <Loader2 aria-hidden className="size-4 animate-spin" /> Loading the template…
                  </span>
                ) : view.detailStatus === "error" ? (
                  <span role="alert" className="text-failure">
                    Could not load the template: {view.detailError}
                  </span>
                ) : (
                  "Choose a template from the library, or import one as JSON."
                )}
              </div>
            )}
          </div>
          {editor?.draft.nodes.length === 0 &&
          editing.canvasEditor &&
          !view.compileError &&
          !compile?.diagnostics.some((d) => d.path !== "nodes") ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-4">
              <div className="space-y-1">
                <p className="text-sm font-medium">What should happen first?</p>
                <p className="text-xs text-muted-foreground">
                  Write a prompt and choose what the step returns, or pick another node above.
                </p>
              </div>
              <Button
                size="sm"
                onClick={() => editing.canvasEditor?.add({ kind: "agent" }, { x: 0, y: 0 })}
              >
                Add first agent
              </Button>
            </div>
          ) : (
            <GraphCompilePanel
              className={editor ? "h-40 shrink-0" : "h-48 shrink-0"}
              compile={compile}
              status={view.compileStatus}
              error={view.compileError}
              onSelect={onSelect}
              {...(editor ? { onAcknowledge: (ref) => acknowledge(tabId, ref) } : {})}
            />
          )}
        </main>

        <aside
          className={cn(
            "flex min-h-0 w-full shrink-0 flex-col border-t border-border @4xl:border-t-0 @4xl:border-l",
            editor ? "@4xl:w-[26rem]" : "@4xl:w-80",
            editor && (inspect ? "@max-4xl:flex-1" : "@max-4xl:hidden"),
          )}
        >
          {editor ? (
            <Button
              size="sm"
              variant="ghost"
              className="self-start @4xl:hidden"
              onClick={() => setInspect(false)}
            >
              ← Back to canvas
            </Button>
          ) : null}
          {editor && jsonOpen ? (
            <div className="flex min-h-80 flex-col @4xl:min-h-0 @4xl:flex-[3]">
              <GraphJsonEditor
                draft={editor.draft}
                onChange={(template) =>
                  edit(tabId, "Edit JSON", () => template, { coalesce: "json" })
                }
                onClose={() => setJsonOpen(false)}
              />
            </div>
          ) : null}
          {shownTemplate && model ? (
            <div
              className={cn(
                "flex min-h-0 flex-col",
                editor && jsonOpen ? "border-t border-border @4xl:flex-[2]" : "flex-1",
              )}
            >
              {editing.context ? (
                <GraphEditorContext.Provider value={editing.context}>
                  <GraphInspector
                    template={shownTemplate}
                    plan={compile?.plan ?? null}
                    diagnostics={model.diagnostics}
                    selection={view.selection}
                    {...(ceiling ? { ceiling } : {})}
                    providers={providers}
                    onSelect={onSelectAndFocus}
                    editing={{ idEditable: editor?.isNew ?? false, boundary }}
                  />
                </GraphEditorContext.Provider>
              ) : (
                <GraphInspector
                  template={shownTemplate}
                  plan={compile?.plan ?? null}
                  diagnostics={model.diagnostics}
                  selection={view.selection}
                  {...(ceiling ? { ceiling } : {})}
                  providers={providers}
                  onSelect={onSelectAndFocus}
                />
              )}
            </div>
          ) : null}
        </aside>
      </div>

      {draft ? (
        <>
          <GraphConnectDialog
            open={editing.dialog?.command === "connect"}
            onOpenChange={(open) => {
              if (!open) editing.setDialog(null);
            }}
            template={draft}
            library={typeLibrary}
            nodeId={editing.dialog?.nodeId ?? null}
            onConnect={editing.connect}
          />
          <GraphLoopDialog
            open={editing.dialog?.command === "loop"}
            onOpenChange={(open) => {
              if (!open) editing.setDialog(null);
            }}
            template={draft}
            nodeId={editing.dialog?.nodeId ?? null}
            onChoose={(choice) => {
              if (editing.dialog) editing.chooseLoop(editing.dialog.nodeId, choice);
            }}
          />
        </>
      ) : null}

      <AlertDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDiscard(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              The draft has edits that are not saved. To {pendingDiscard?.label}, they are dropped.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const action = pendingDiscard?.run;
                setPendingDiscard(null);
                action?.();
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <GraphShareExportDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        summary={summary}
        onDownload={downloadText}
        onCopy={async (text) => {
          await writeText(text);
          toast.success("Copied");
        }}
      />
      <GraphShareImportDialog
        open={bundleImportOpen}
        onOpenChange={setBundleImportOpen}
        projectId={projectId}
        onImported={(result) => {
          persistSelected(result.detail.summary.ref);
          void loadLibrary(projectId);
          void openTemplate(tabId, result.detail.summary.ref, projectId);
          toast.success(
            result.renamedFrom
              ? `Imported as ${result.detail.summary.id} (${result.renamedFrom} was taken)`
              : `Imported ${result.detail.summary.name}`,
          );
        }}
      />
      {projectId ? (
        <Dialog open={reviewOpen} onOpenChange={setReviewOpen}>
          <DialogContent size="4xl">
            <DialogHeader>
              <DialogTitle>Review project templates</DialogTitle>
              <DialogDescription>
                What each untrusted or changed template in{" "}
                <span className="font-mono">.orkestrator/graphs</span> would be allowed to do, and
                what changed since you approved it.
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[70vh] overflow-y-auto pr-1">
              <GraphTemplateReviewPanel
                projectId={projectId}
                onDecided={() => {
                  void loadLibrary(projectId);
                  void refreshTab(tabId);
                }}
              />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}

      <GraphImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImport={async (text) => {
          const result = await importTemplate(tabId, text, projectId);
          if (result.ok) {
            persistSelected(result.detail.summary.ref);
            toast.success(
              result.renamedFrom
                ? `Imported as ${result.detail.summary.id} (${result.renamedFrom} was taken)`
                : `Imported ${result.detail.summary.name}`,
            );
          }
          return result;
        }}
      />
      {projectId && launchRef && (
        <GraphLaunchDialog
          open
          onOpenChange={(next) => {
            if (!next) setLaunchRef(null);
          }}
          projectId={projectId}
          template={launchRef}
          environmentId={environmentId}
          onLaunched={(result) =>
            openLaunchedGraphRun({ result, environmentId, scope: graphScope })
          }
        />
      )}
    </div>
  );
}
