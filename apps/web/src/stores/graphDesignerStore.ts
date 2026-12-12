import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { FieldError } from "@orkestrator/protocol/field-validation";
import type { GraphCapabilityCeiling } from "@orkestrator/protocol/graphs/capability-profiles";
import {
  compile,
  type CompiledGraphPlan,
  type GraphCompileCost,
  type GraphCompileDiagnostic,
  type GraphPlanAcknowledgementRef,
} from "@orkestrator/protocol/graphs/compile";
import {
  graphTemplateExportText,
  graphTemplateRefKey,
  type GraphTemplateDetail,
  type GraphTemplateExport,
  type GraphTemplateImportResult,
  type GraphTemplateRef,
  type GraphTemplatesListResult,
  type GraphTemplateSummary,
} from "@orkestrator/protocol/graphs/library";
import {
  parseGraphTemplate,
  validateGraphTemplate,
  type GraphTemplateRef as GraphSubgraphRef,
  type GraphTemplateV1,
} from "@orkestrator/protocol/graphs/template";
import * as graphTemplates from "@/lib/backend/graph-templates";
import { backendApiForScope } from "@/lib/backend/client";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import { appCommandScope } from "@/lib/node-scope-slots";
import {
  acknowledgeGraphWarning,
  graphIdFrom,
} from "@/components/graph-designer/graph-designer-edits";
import {
  graphDesignerSubgraphKey,
  graphDesignerSubgraphResolver,
  graphSubgraphLibraryRef,
  graphSubgraphRefsToFetch,
  graphSubgraphResolutionFor,
  type GraphDesignerSubgraphEntry,
} from "@/components/graph-designer/graph-designer-subgraphs";
import { graphBuiltInTemplate } from "@orkestrator/protocol/graphs/builtins";
import {
  EMPTY_GRAPH_HISTORY,
  pushGraphHistory,
  redoGraphHistory,
  undoGraphHistory,
  type GraphEditHistory,
} from "@/components/graph-designer/graph-designer-history";

/**
 * State of the Graphs designer (items 110 and 212): the template library per
 * project and, per designer tab, the template shown, its compile result, the
 * canvas selection and the editor of a user template.
 *
 * Every template, summary and compile result is a backend snapshot: the
 * library and the shown template are re-read on mount, on `graph-template`
 * changes and on view safety checks, so a remounted or reloaded tab shows the
 * same thing. Only an unsaved draft lives here alone (with its bounded undo
 * history), and it is compiled in the browser with the same compiler (107);
 * a stored template is compiled by the backend, under the project's
 * capability ceiling (D18). Saving compares and swaps on the revision the
 * edit started from; a lost race keeps the draft and offers a copy.
 */

export type GraphDesignerSelection =
  { kind: "node"; id: string } | { kind: "edge"; id: string } | { kind: "loop"; id: string } | null;

export type GraphDesignerLoadStatus = "idle" | "loading" | "ready" | "error";

export interface GraphDesignerLibrary {
  status: GraphDesignerLoadStatus;
  result: GraphTemplatesListResult | null;
  error: string | null;
}

/** One compile result, from the backend (stored template) or the browser (draft). */
export interface GraphDesignerCompile {
  source: "backend" | "browser";
  ok: boolean;
  launchable: boolean;
  /** Trust alone stops a launch (backend compiles of project templates). */
  blockedBy?: "untrusted" | "changed";
  diagnostics: GraphCompileDiagnostic[];
  omittedDiagnostics: number;
  cost: GraphCompileCost | null;
  pendingAcknowledgements: GraphPlanAcknowledgementRef[];
  plan: CompiledGraphPlan | null;
  /** The draft a browser compile checked; only that draft may act on it. */
  template?: GraphTemplateV1;
}

export interface GraphDesignerEditor {
  /** The template being edited (item 212). Client-only until saved. */
  draft: GraphTemplateV1;
  /** The template as last loaded or saved; `draft !== saved` means unsaved edits. */
  saved: GraphTemplateV1 | null;
  /** The store revision the edit started from; saving compares and swaps on it (0: new). */
  baseRevision: number;
  /** Never saved: "New graph", or a draft opened from elsewhere ("Describe a graph"). */
  isNew: boolean;
  /** Bounded undo/redo over template edits. */
  history: GraphEditHistory;
  saving: boolean;
  error: string | null;
  /** The template guard's reasons the last save was refused before sending. */
  saveErrors: FieldError[];
  /** The last save lost a compare-and-swap: someone saved a newer revision. */
  conflict: boolean;
  /**
   * This editing session: a save answered after the editor was replaced
   * (another template opened, a new draft) must not touch its successor.
   */
  session: number;
  /**
   * The stored id a non-new editor saves to, whatever undo, redo or the JSON
   * editor did to the draft's own id (null while never saved).
   */
  identity: string | null;
}

export interface GraphDesignerTabState {
  projectId: string | null;
  selected: GraphTemplateRef | null;
  detail: GraphTemplateDetail | null;
  detailStatus: GraphDesignerLoadStatus;
  detailError: string | null;
  compile: GraphDesignerCompile | null;
  compileStatus: GraphDesignerLoadStatus;
  compileError: string | null;
  selection: GraphDesignerSelection;
  /** Bumped to ask the canvas to bring the selection into view. */
  focusRequest: number;
  editor: GraphDesignerEditor | null;
  /** Load sequence: a response for an older request is dropped. */
  request: number;
}

/** The inputs a browser compile takes from settings and the library. */
export interface GraphDraftCompileContext {
  providers?: readonly AgentPlatform[];
  ceiling?: GraphCapabilityCeiling;
}

export interface GraphDesignerState {
  libraries: Map<string, GraphDesignerLibrary>;
  tabs: Map<string, GraphDesignerTabState>;
  /**
   * Sub-graph children read for browser compiles (item 402), by
   * `graphDesignerSubgraphKey`. Re-read whenever the library is.
   */
  subgraphTemplates: Map<string, GraphDesignerSubgraphEntry>;
  /** Reads one sub-graph child (once; later calls share the result). */
  loadSubgraphTemplate: (
    projectId: string | null,
    ref: GraphSubgraphRef,
  ) => Promise<GraphDesignerSubgraphEntry>;
  loadLibrary: (projectId: string | null) => Promise<void>;
  /** Shows a template in a tab: reads it and compiles it in the backend. */
  openTemplate: (tabId: string, ref: GraphTemplateRef, projectId: string | null) => Promise<void>;
  /** Re-reads the tab's template and compile result (a change or safety check). */
  refreshTab: (tabId: string) => Promise<void>;
  select: (tabId: string, selection: GraphDesignerSelection, focus?: boolean) => void;
  importTemplate: (
    tabId: string,
    text: string,
    projectId: string | null,
  ) => Promise<GraphTemplateImportResult>;
  /** Copies `ref` into a new user template and shows it. */
  duplicateTemplate: (
    tabId: string,
    summary: GraphTemplateSummary,
    projectId: string | null,
  ) => Promise<GraphTemplateDetail>;
  exportTemplate: (ref: GraphTemplateRef) => Promise<GraphTemplateExport>;
  setTrust: (
    summary: GraphTemplateSummary,
    action: "approve" | "revoke",
    tabId?: string,
  ) => Promise<void>;
  /** Starts editing the shown user template on the canvas. */
  openEditor: (tabId: string) => void;
  /**
   * Opens `template` as an unsaved draft (never saved: Save creates it).
   * "New graph" passes a blank template; "Describe a graph" (215) its result.
   */
  openDraft: (tabId: string, template: GraphTemplateV1, projectId: string | null) => void;
  restoreDraft: (tabId: string, template: GraphTemplateV1, projectId: string | null) => void;
  /** Leaves the editor, dropping unsaved edits. */
  closeEditor: (tabId: string) => void;
  /**
   * One undoable edit: `recipe` returns the next template (the same object
   * for no change). Edits with one `coalesce` key in quick succession are one
   * undo step (typing in a field).
   */
  edit: (
    tabId: string,
    label: string,
    recipe: (template: GraphTemplateV1) => GraphTemplateV1,
    options?: { coalesce?: string },
  ) => void;
  undo: (tabId: string) => string | null;
  redo: (tabId: string) => string | null;
  /** Compiles the draft in the browser; called debounced by the tab. */
  compileDraft: (tabId: string, context: GraphDraftCompileContext) => void;
  /** Saves the draft with compare-and-swap on its base revision; the saved detail, or null. */
  saveDraft: (tabId: string) => Promise<GraphTemplateDetail | null>;
  /**
   * Saves until the stored revision holds every edit (edits made while a save
   * was in flight are saved too), for Run and Mock run; null when it could not.
   */
  saveForLaunch: (tabId: string) => Promise<GraphTemplateDetail | null>;
  /** Saves the draft as a new user template (after a conflict, or to fork it). */
  saveDraftAsCopy: (tabId: string) => Promise<GraphTemplateDetail | null>;
  /** Drops the draft's edits and starts again from the stored template. */
  reloadDraft: (tabId: string) => Promise<void>;
  /** Records the user's acknowledgement of a warning in the draft (§5.13, D4). */
  acknowledge: (tabId: string, ref: GraphPlanAcknowledgementRef) => void;
}

const EMPTY_TAB: GraphDesignerTabState = Object.freeze({
  projectId: null,
  selected: null,
  detail: null,
  detailStatus: "idle",
  detailError: null,
  compile: null,
  compileStatus: "idle",
  compileError: null,
  selection: null,
  focusRequest: 0,
  editor: null,
  request: 0,
}) as GraphDesignerTabState;

export function graphDesignerLibraryKey(projectId: string | null): string {
  return projectId ?? "";
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 2_000);
}

/** A save refused because the stored revision moved on (`revision-conflict`). */
export function isGraphRevisionConflict(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "revision-conflict"
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /is at revision \d+, not \d+|was deleted or never saved|revision-conflict/.test(message);
}

/** The backend's compile response as the designer keeps it. */
function fromBackend(
  response: Awaited<ReturnType<typeof graphTemplates.compileGraphTemplateInBackend>>,
): GraphDesignerCompile {
  return {
    source: "backend",
    ok: response.ok,
    launchable: response.launchable,
    ...(response.blockedBy ? { blockedBy: response.blockedBy } : {}),
    diagnostics: response.diagnostics,
    omittedDiagnostics: response.omittedDiagnostics,
    cost: response.cost,
    pendingAcknowledgements: response.pendingAcknowledgements,
    plan: response.plan ?? null,
  };
}

/**
 * JSON text to a template, or the reasons it is not one. `value` is the
 * parsed JSON when only the schema refused it: the compiler still reports
 * that as located `template-invalid` diagnostics.
 */
export function parseGraphDraft(
  text: string,
): { ok: true; template: GraphTemplateV1 } | { ok: false; errors: FieldError[]; value?: unknown } {
  const parsed = parseGraphTemplate(text);
  if (parsed.ok) return { ok: true, template: parsed.value };
  const syntax = parsed.errors.some(
    (error) => error.code === "invalid_json" || error.code === "too_large",
  );
  return syntax
    ? { ok: false, errors: parsed.errors }
    : { ok: false, errors: parsed.errors, value: JSON.parse(text) };
}

let editorSessions = 0;

function freshEditor(
  template: GraphTemplateV1,
  revision: number,
  isNew: boolean,
): GraphDesignerEditor {
  editorSessions += 1;
  return {
    draft: template,
    saved: template,
    baseRevision: revision,
    isNew,
    history: EMPTY_GRAPH_HISTORY,
    saving: false,
    error: null,
    saveErrors: [],
    conflict: false,
    session: editorSessions,
    identity: isNew ? null : template.id,
  };
}

/**
 * What the editor would store: the draft under its pinned id and base
 * revision. Save and the recovery backup both write this, so neither can
 * address another template after an undo restored an earlier id.
 */
export function graphEditorTemplate(editor: GraphDesignerEditor): GraphTemplateV1 {
  return { ...editor.draft, id: editor.identity ?? editor.draft.id, revision: editor.baseRevision };
}

/** `template` under the editor's pinned id (unchanged while it has none). */
function pinIdentity(editor: GraphDesignerEditor, template: GraphTemplateV1): GraphTemplateV1 {
  return editor.identity === null || template.id === editor.identity
    ? template
    : { ...template, id: editor.identity };
}

/** A browser compile that checked exactly the draft the tab shows now. */
export function graphCompileMatchesDraft(
  compile: GraphDesignerCompile | null,
  editor: GraphDesignerEditor | null,
): boolean {
  if (!compile) return false;
  if (!editor) return compile.source === "backend";
  return compile.source === "browser" && compile.template === editor.draft;
}

/** Unsaved edits in the tab's editor (a new draft always counts). */
export function graphDraftDirty(editor: GraphDesignerEditor | null): boolean {
  return editor !== null && (editor.isNew || editor.draft !== editor.saved);
}

/** `scope`'s template commands: the suites' mocked named exports on the app's command scope. */
function graphTemplatesApi(scope: NodeScope) {
  return backendApiForScope(scope, graphTemplates.createGraphTemplatesApi, {
    compileGraphTemplateInBackend: graphTemplates.compileGraphTemplateInBackend,
    duplicateGraphTemplate: graphTemplates.duplicateGraphTemplate,
    exportGraphTemplate: graphTemplates.exportGraphTemplate,
    getGraphTemplate: graphTemplates.getGraphTemplate,
    importGraphTemplate: graphTemplates.importGraphTemplate,
    listGraphTemplates: graphTemplates.listGraphTemplates,
    saveGraphTemplate: graphTemplates.saveGraphTemplate,
    setGraphTemplateTrust: graphTemplates.setGraphTemplateTrust,
  });
}

/** Per node: a template library belongs to the node that stores it (plan item 3011). */
export const graphDesignerStore = defineScopedStore<GraphDesignerState>(
  "graph-designer",
  (scope) => (set, get) => {
    /** Read per call, so a suite's module mock installed later is seen. */
    const api = () => graphTemplatesApi(scope);
    /** Sub-graph reads in flight, by cache key: concurrent compiles share one. */
    const subgraphLoads = new Map<string, Promise<GraphDesignerSubgraphEntry>>();
    /** Each tab's last draft-compile context, to recompile when a child changes. */
    const compileContexts = new Map<string, GraphDraftCompileContext>();
    const tab = (tabId: string) => get().tabs.get(tabId) ?? EMPTY_TAB;
    const patchTab = (tabId: string, patch: Partial<GraphDesignerTabState>) =>
      set((state) => {
        const tabs = new Map(state.tabs);
        tabs.set(tabId, { ...(state.tabs.get(tabId) ?? EMPTY_TAB), ...patch });
        return { tabs };
      });
    /** Patches only while `request` is still the tab's latest load. */
    const patchIfCurrent = (
      tabId: string,
      request: number,
      patch: Partial<GraphDesignerTabState>,
    ) => {
      if (tab(tabId).request !== request) return;
      patchTab(tabId, patch);
    };
    const patchEditor = (tabId: string, patch: Partial<GraphDesignerEditor>) => {
      const editor = tab(tabId).editor;
      if (editor)
        patchTab(tabId, {
          editor: { ...editor, ...patch },
          ...(patch.draft && patch.draft !== editor.draft
            ? { compileStatus: "loading" as const }
            : {}),
        });
    };

    /** Patches the editor only while it is still the session `started` belongs to. */
    const patchSession = (
      tabId: string,
      started: GraphDesignerEditor,
      patch: Partial<GraphDesignerEditor>,
    ): boolean => {
      if (tab(tabId).editor?.session !== started.session) return false;
      patchEditor(tabId, patch);
      return true;
    };

    /**
     * After a save: the editor continues on the stored template (history
     * kept), pinned to the stored id. False when the editor that started the
     * save is gone: the response belongs to no one on screen.
     */
    const rebase = (
      tabId: string,
      saved: GraphTemplateDetail,
      started: GraphDesignerEditor,
    ): boolean => {
      const editor = tab(tabId).editor;
      if (!editor?.saving || editor.session !== started.session) return false;
      const next = freshEditor(saved.template, saved.summary.revision, false);
      patchTab(tabId, {
        detail: saved,
        selected: saved.summary.ref,
        detailStatus: "ready",
        detailError: null,
        editor: {
          ...next,
          session: editor.session,
          ...(editor.draft !== started.draft
            ? {
                draft: {
                  ...editor.draft,
                  id: saved.template.id,
                  revision: saved.template.revision,
                },
              }
            : {}),
          history: editor.history,
        },
      });
      return true;
    };

    const load = async (tabId: string, ref: GraphTemplateRef, projectId: string | null) => {
      const request = tab(tabId).request + 1;
      const sameTemplate =
        tab(tabId).selected !== null &&
        graphTemplateRefKey(tab(tabId).selected!) === graphTemplateRefKey(ref);
      // A draft being edited keeps its own browser compile: a refresh of the
      // stored template never marks it checked or unchecked.
      const keepsEditor = sameTemplate && tab(tabId).editor !== null;
      patchTab(tabId, {
        projectId,
        selected: ref,
        request,
        detailStatus: "loading",
        detailError: null,
        ...(keepsEditor ? {} : { compileStatus: "loading" as const, compileError: null }),
        ...(sameTemplate ? {} : { detail: null, compile: null, selection: null, editor: null }),
      });
      const input = projectId ? { projectId } : {};
      const [detail, compiled] = await Promise.allSettled([
        api().getGraphTemplate(ref, input),
        api().compileGraphTemplateInBackend({ ref }, { ...input, includePlan: true }),
      ]);
      patchIfCurrent(
        tabId,
        request,
        detail.status === "fulfilled"
          ? { detail: detail.value, detailStatus: "ready", detailError: null }
          : { detail: null, detailStatus: "error", detailError: errorText(detail.reason) },
      );
      // A draft being edited keeps its own browser compile.
      if (tab(tabId).editor) return;
      patchIfCurrent(
        tabId,
        request,
        compiled.status === "fulfilled"
          ? { compile: fromBackend(compiled.value), compileStatus: "ready", compileError: null }
          : { compileStatus: "error", compileError: errorText(compiled.reason) },
      );
    };

    const setSubgraph = (key: string, entry: GraphDesignerSubgraphEntry | null) =>
      set((state) => {
        const subgraphTemplates = new Map(state.subgraphTemplates);
        if (entry) subgraphTemplates.set(key, entry);
        else subgraphTemplates.delete(key);
        return { subgraphTemplates };
      });

    return {
      libraries: new Map(),
      tabs: new Map(),
      subgraphTemplates: new Map(),

      loadSubgraphTemplate: async (projectId, ref) => {
        const key = graphDesignerSubgraphKey(projectId, ref);
        const pending = subgraphLoads.get(key);
        if (pending) return pending;
        const cached = get().subgraphTemplates.get(key);
        if (cached?.status === "ready") return cached;
        const load = (async (): Promise<GraphDesignerSubgraphEntry> => {
          if (ref.scope === "builtin") {
            const builtIn = graphBuiltInTemplate(ref.id);
            return builtIn
              ? {
                  status: "ready",
                  resolution: { template: builtIn.template },
                  template: builtIn.template,
                }
              : { status: "ready", resolution: { missing: "not-found" } };
          }
          const summaries = get().libraries.get(graphDesignerLibraryKey(projectId))?.result
            ?.templates;
          const libraryRef = graphSubgraphLibraryRef(ref, projectId, summaries ?? []);
          if ("missing" in libraryRef) {
            return { status: "ready", resolution: { missing: libraryRef.missing } };
          }
          try {
            const detail = await api().getGraphTemplate(libraryRef, projectId ? { projectId } : {});
            return {
              status: "ready",
              resolution: graphSubgraphResolutionFor(detail.summary, detail.template),
              template: detail.template,
              summary: detail.summary,
            };
          } catch {
            return { status: "ready", resolution: { missing: "not-found" } };
          }
        })();
        subgraphLoads.set(key, load);
        setSubgraph(key, { status: "loading" });
        try {
          const entry = await load;
          setSubgraph(key, entry);
          return entry;
        } finally {
          subgraphLoads.delete(key);
        }
      },

      loadLibrary: async (projectId) => {
        const key = graphDesignerLibraryKey(projectId);
        const previous = get().libraries.get(key);
        const mark = (library: GraphDesignerLibrary) =>
          set((state) => {
            const libraries = new Map(state.libraries);
            libraries.set(key, library);
            return { libraries };
          });
        mark({ status: "loading", result: previous?.result ?? null, error: null });
        try {
          const result = await api().listGraphTemplates(projectId ? { projectId } : {});
          mark({ status: "ready", result, error: null });
          // A library read is the moment a child may have changed: drop what
          // sub-graph compiles read, and recompile the open drafts.
          const prefix = `${key}|`;
          const stale = [...get().subgraphTemplates.keys()].filter((entry) =>
            entry.startsWith(prefix),
          );
          if (stale.length > 0) {
            set((state) => {
              const subgraphTemplates = new Map(state.subgraphTemplates);
              for (const entry of stale) subgraphTemplates.delete(entry);
              return { subgraphTemplates };
            });
            for (const [tabId, state] of get().tabs) {
              const context = compileContexts.get(tabId);
              if (state.editor && context && graphDesignerLibraryKey(state.projectId) === key) {
                get().compileDraft(tabId, context);
              }
            }
          }
        } catch (error) {
          mark({ status: "error", result: previous?.result ?? null, error: errorText(error) });
        }
      },

      openTemplate: (tabId, ref, projectId) => load(tabId, ref, projectId),

      refreshTab: async (tabId) => {
        const current = tab(tabId);
        if (!current.selected) return;
        await load(tabId, current.selected, current.projectId);
      },

      select: (tabId, selection, focus = false) => {
        const current = tab(tabId);
        patchTab(tabId, {
          selection,
          ...(focus ? { focusRequest: current.focusRequest + 1 } : {}),
        });
      },

      importTemplate: async (tabId, text, projectId) => {
        const result = await api().importGraphTemplate(text, projectId ? { projectId } : {});
        if (result.ok) {
          await get().loadLibrary(projectId);
          await load(tabId, result.detail.summary.ref, projectId);
        }
        return result;
      },

      duplicateTemplate: async (tabId, summary, projectId) => {
        const detail = await api().duplicateGraphTemplate(summary.ref, {
          ...(summary.scope === "project" ? { digest: summary.digest } : {}),
          ...(projectId ? { projectId } : {}),
        });
        await get().loadLibrary(projectId);
        await load(tabId, detail.summary.ref, projectId);
        return detail;
      },

      exportTemplate: (ref) => api().exportGraphTemplate(ref),

      setTrust: async (summary, action, tabId) => {
        if (summary.ref.scope !== "project") return;
        const { projectId, path } = summary.ref;
        await api().setGraphTemplateTrust(
          action === "approve"
            ? { projectId, path, action, digest: summary.digest }
            : { projectId, path, action },
        );
        await get().loadLibrary(projectId);
        if (tabId) await get().refreshTab(tabId);
      },

      openEditor: (tabId) => {
        const detail = tab(tabId).detail;
        if (!detail || detail.summary.scope !== "user") return;
        patchTab(tabId, { editor: freshEditor(detail.template, detail.summary.revision, false) });
      },

      openDraft: (tabId, template, projectId) => {
        const draft = { ...structuredClone(template), revision: 0 };
        delete draft.engine;
        patchTab(tabId, {
          projectId,
          selected: null,
          detail: null,
          detailStatus: "idle",
          detailError: null,
          compile: null,
          compileStatus: "idle",
          compileError: null,
          selection: null,
          request: tab(tabId).request + 1,
          editor: { ...freshEditor(draft, 0, true), saved: null },
        });
      },

      restoreDraft: (tabId, draft, projectId) => {
        const isNew = draft.revision === 0;
        const current = tab(tabId);
        patchTab(tabId, {
          projectId,
          request: current.request + 1,
          selected: isNew ? null : { scope: "user", id: draft.id },
          detail:
            current.detail?.summary.scope === "user" && current.detail.template.id === draft.id
              ? current.detail
              : null,
          detailStatus: "idle",
          selection: null,
          compile: null,
          editor: { ...freshEditor(draft, draft.revision, isNew), saved: null },
        });
      },
      closeEditor: (tabId) => {
        const wasNew = tab(tabId).editor?.isNew ?? false;
        patchTab(tabId, { editor: null, ...(wasNew ? { compile: null, selection: null } : {}) });
        if (!wasNew) void get().refreshTab(tabId);
      },

      edit: (tabId, label, recipe, options = {}) => {
        const editor = tab(tabId).editor;
        if (!editor) return;
        const next = recipe(editor.draft);
        if (next === editor.draft) return;
        patchEditor(tabId, {
          draft: next,
          history: pushGraphHistory(editor.history, editor.draft, label, options),
          error: null,
          saveErrors: [],
        });
      },

      undo: (tabId) => {
        const editor = tab(tabId).editor;
        if (!editor) return null;
        const step = undoGraphHistory(editor.history, editor.draft);
        if (!step) return null;
        patchEditor(tabId, {
          draft: pinIdentity(editor, step.template),
          history: step.history,
          error: null,
        });
        return step.label;
      },

      redo: (tabId) => {
        const editor = tab(tabId).editor;
        if (!editor) return null;
        const step = redoGraphHistory(editor.history, editor.draft);
        if (!step) return null;
        patchEditor(tabId, {
          draft: pinIdentity(editor, step.template),
          history: step.history,
          error: null,
        });
        return step.label;
      },

      compileDraft: (tabId, context) => {
        const current = tab(tabId);
        const editor = current.editor;
        if (!editor) return;
        compileContexts.set(tabId, context);
        // Sub-graph children not read yet are fetched, then the draft compiles again.
        const entries = get().subgraphTemplates;
        for (const ref of graphSubgraphRefsToFetch(editor.draft, entries, current.projectId)) {
          void get()
            .loadSubgraphTemplate(current.projectId, ref)
            .then(() => get().compileDraft(tabId, context));
        }
        const result = compile(editor.draft, {
          ...(context.providers && context.providers.length > 0
            ? { providers: [...context.providers] }
            : {}),
          ...(context.ceiling ? { ceiling: context.ceiling } : {}),
          resolveTemplate: graphDesignerSubgraphResolver(entries, current.projectId),
        });
        // A newer edit may have landed meanwhile; the next debounce compiles it.
        if (tab(tabId).editor?.draft !== editor.draft) return;
        patchTab(tabId, {
          compile: {
            source: "browser",
            ok: result.ok,
            launchable: result.launchable,
            diagnostics: result.diagnostics,
            omittedDiagnostics: result.omittedDiagnostics,
            cost: result.cost,
            pendingAcknowledgements: result.pendingAcknowledgements,
            plan: result.plan,
            template: editor.draft,
          },
          compileStatus: "ready",
          compileError: null,
        });
      },

      saveDraft: async (tabId) => {
        const current = tab(tabId);
        const editor = current.editor;
        if (!editor || editor.saving) return null;
        const template = graphEditorTemplate(editor);
        const guard = validateGraphTemplate(template);
        if (!guard.ok) {
          patchEditor(tabId, {
            saveErrors: guard.errors,
            error: "The template is not complete yet; fix these before saving.",
          });
          return null;
        }
        patchEditor(tabId, { saving: true, error: null, saveErrors: [], conflict: false });
        try {
          const saved = await api().saveGraphTemplate(template, {
            expectedRevision: editor.baseRevision,
            ...(current.projectId ? { projectId: current.projectId } : {}),
          });
          void get().loadLibrary(current.projectId);
          // Saved, but the editor was replaced meanwhile: nothing to continue.
          return rebase(tabId, saved, editor) ? saved : null;
        } catch (error) {
          const conflict = isGraphRevisionConflict(error);
          patchSession(tabId, editor, {
            saving: false,
            conflict,
            error: conflict
              ? editor.isNew
                ? `A template with the id ${template.id} already exists. Save as a copy, or change the id.`
                : `Someone saved this template since you started editing (your edit is based on revision ${editor.baseRevision}). Your edits are kept: save them as a copy, or reload the latest revision.`
              : errorText(error),
          });
          return null;
        }
      },

      saveDraftAsCopy: async (tabId) => {
        const current = tab(tabId);
        const editor = current.editor;
        if (!editor || editor.saving) return null;
        const draft = editor.draft;
        const copy: GraphTemplateV1 = {
          ...draft,
          id: editor.isNew ? draft.id : graphIdFrom(`${draft.id}-copy`, "graph-copy"),
          name: editor.isNew ? draft.name : `${draft.name} (copy)`.slice(0, 200),
          revision: 0,
        };
        const guard = validateGraphTemplate(copy);
        if (!guard.ok) {
          patchEditor(tabId, {
            saveErrors: guard.errors,
            error: "The template is not complete yet; fix these before saving.",
          });
          return null;
        }
        patchEditor(tabId, { saving: true, error: null, saveErrors: [], conflict: false });
        try {
          // Import picks a free id when the copy's is taken.
          const result = await api().importGraphTemplate(
            graphTemplateExportText(copy),
            current.projectId ? { projectId: current.projectId } : {},
          );
          if (!result.ok) {
            patchSession(tabId, editor, {
              saving: false,
              saveErrors: result.errors,
              error: "The copy was refused.",
            });
            return null;
          }
          void get().loadLibrary(current.projectId);
          return rebase(tabId, result.detail, editor) ? result.detail : null;
        } catch (error) {
          patchSession(tabId, editor, { saving: false, error: errorText(error) });
          return null;
        }
      },

      saveForLaunch: async (tabId) => {
        const started = tab(tabId).editor;
        if (!started) return null;
        let saved: GraphTemplateDetail | null = null;
        // Each pass saves what the canvas holds; an edit made during a save
        // leaves the draft dirty, and the next pass saves it too.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const editor = tab(tabId).editor;
          if (!editor || editor.session !== started.session) return null;
          if (saved && !graphDraftDirty(editor)) return saved;
          saved = await get().saveDraft(tabId);
          if (!saved) return null;
        }
        const editor = tab(tabId).editor;
        if (!editor || editor.session !== started.session) return null;
        if (!graphDraftDirty(editor)) return saved;
        patchEditor(tabId, {
          error: "The graph kept changing while it was saved; save again, then run it.",
        });
        return null;
      },

      reloadDraft: async (tabId) => {
        const current = tab(tabId);
        if (!current.selected) return;
        const detail = await api().getGraphTemplate(
          current.selected,
          current.projectId ? { projectId: current.projectId } : {},
        );
        patchTab(tabId, {
          detail,
          editor: freshEditor(detail.template, detail.summary.revision, false),
        });
      },

      acknowledge: (tabId, ref) => {
        get().edit(tabId, `Acknowledge ${ref.code}`, (template) =>
          acknowledgeGraphWarning(template, ref),
        );
      },
    };
  },
);

/** Reads the nearest node scope's designer; other code uses `scope.store(graphDesignerStore)`. */
export const useGraphDesignerStore = scopedStoreHook(graphDesignerStore);

/** A tab's state, or the empty state before its first load. */
export function graphDesignerTab(
  tabId: string,
  scope: NodeScope = appCommandScope(),
): GraphDesignerTabState {
  return scope.store(graphDesignerStore).getState().tabs.get(tabId) ?? EMPTY_TAB;
}

export const EMPTY_GRAPH_DESIGNER_TAB = EMPTY_TAB;
