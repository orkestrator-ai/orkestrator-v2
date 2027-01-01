import { createLogger, formatLogError } from "@/lib/logger";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import {
  pendingDraftTransfers,
  adoptTransferredDraft,
  adoptedDraftTransfer,
  recordAdoptedDraftTransfer,
  composeDraftKey,
  discardComposeDraft,
  DraftRevisionConflictError,
  loadComposeDraft,
  isComposeDraftCloseBlocked,
  persistComposeDraft,
  resolveComposeDraftDiscardConflict,
  resolveComposeDraftSaveConflict,
} from "@/lib/compose-draft-persistence";
import {
  isTranscriptAnnotation,
  MAX_TRANSCRIPT_ANNOTATIONS,
  normalizeTranscriptAnnotationComment,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";
import { transferredComposerDraft } from "@/lib/chat/transferred-draft";
import type { WebAnnotationMigratedReference } from "@orkestrator/protocol/web-annotations";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
// The factory from its own module: suites replace the barrel with partial mocks.
import { createWorkflowsApi } from "@/lib/backend/workflows";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope } from "@/lib/node-scope-slots";
import { describeWebAnnotationError, webAnnotationErrorDetail } from "@/lib/web-annotations/client";
import {
  applyMigratedReferences,
  hasUnmigratedBrowserNotes,
  reconcileComposeDraftValue,
  savedMigrationReferences,
} from "@/lib/web-annotations/compose-migration";
import {
  persistableDraftAttachments,
  restorableDraftAttachments,
  type NativeDraftNamespace,
  type PersistedDraftAttachment,
} from "@/lib/native-draft-attachments";
import { resolveMediaUrl } from "@/lib/chat/rich-markdown/media-resolver";
import { onResourceChanged, onResourceResync } from "@/lib/resource-sync";
import { onNodeReconnected } from "@/lib/transport-connectivity";
import { environmentStore } from "@/stores/environmentStore";

const log = createLogger("web.native-agent");

interface NativeComposeDraftState<TMention, TAttachment> {
  draftText: Map<string, string>;
  draftMentions: Map<string, TMention[]>;
  attachments: Map<string, TAttachment[]>;
  annotations?: Map<string, TranscriptAnnotation[]>;
  draftMetadata?: Map<string, unknown>;
  setDraftText: (sessionKey: string, text: string) => void;
  setDraftMentions: (sessionKey: string, mentions: TMention[]) => void;
  clearAttachments: (sessionKey: string) => void;
  addAttachment: (sessionKey: string, attachment: TAttachment) => void;
  setAnnotations?: (sessionKey: string, annotations: TranscriptAnnotation[]) => void;
  setDraftMetadata?: (sessionKey: string, metadata: unknown) => void;
}

interface NativeComposeDraftStore<TMention, TAttachment> {
  getState: () => NativeComposeDraftState<TMention, TAttachment>;
  /**
   * `sessionKey` lets a store skip writes to other drafts and build only this
   * draft's view; a store that ignores it still works, at the old cost.
   */
  subscribe: (
    listener: (
      state: NativeComposeDraftState<TMention, TAttachment>,
      previous: NativeComposeDraftState<TMention, TAttachment>,
    ) => void,
    sessionKey?: string,
  ) => () => void;
}

export interface PersistedNativeComposeDraft {
  operationId?: string;
  text: string;
  mentions: unknown[];
  attachments: unknown[];
  annotations?: unknown[];
  metadata?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPersistedFileMention(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.filename === "string" &&
    typeof value.relativePath === "string"
  );
}

function readDraft<TMention, TAttachment>(
  state: NativeComposeDraftState<TMention, TAttachment>,
  sessionKey: string,
): PersistedNativeComposeDraft {
  return {
    text: state.draftText.get(sessionKey) ?? "",
    mentions: state.draftMentions.get(sessionKey) ?? [],
    // Inline image previews stay in memory; the file at `path` is the copy
    // hydration rebuilds them from (network-bytes 1001).
    attachments: persistableDraftAttachments(state.attachments.get(sessionKey) ?? []),
    ...(state.annotations?.has(sessionKey)
      ? { annotations: state.annotations.get(sessionKey) ?? [] }
      : {}),
    ...(state.draftMetadata?.has(sessionKey)
      ? { metadata: state.draftMetadata.get(sessionKey) }
      : {}),
  };
}

function isEmptyDraft(draft: PersistedNativeComposeDraft): boolean {
  return (
    draft.text.length === 0 &&
    draft.mentions.length === 0 &&
    draft.attachments.length === 0 &&
    (draft.annotations?.length ?? 0) === 0 &&
    draft.metadata === undefined
  );
}

/** Quiet period after the last draft change before it is written to the backend. */
export const NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS = 400;

/**
 * Mirrors one native chat composer to backend draft storage.
 *
 * Hydration never overwrites input typed while the snapshot request was in
 * flight. Writes are debounced and serialized by the shared persistence helper.
 *
 * Returns a counter that advances each time a persisted draft is applied to
 * the store. Restoration only enforces what the draft's *own* namespace knows;
 * a composer whose effective platform is resolved elsewhere (the unassigned
 * composer's default provider) keys its capability reconciliation on this so
 * a restored draft is reconciled exactly once, without polling the store.
 */
export function useNativeComposeDraftPersistence<TMention, TAttachment>(
  namespace: NativeDraftNamespace,
  environmentId: string,
  sessionKey: string,
  store: NativeComposeDraftStore<TMention, TAttachment>,
  fallbackNamespace?: NativeDraftNamespace,
  /** The node the drafts live on (plan item 3009); the app's command scope when omitted. */
  scope?: NodeScope,
  /** Seed launch choices after the saved draft has had a chance to restore. */
  applyDefaults?: () => void,
  isDraftOwner?: () => boolean,
  /**
   * A draft a queued-prompt transfer saved entered this composer through
   * recovery (another client's transfer, or a reload). The client that
   * started the transfer applies the prompt's settings itself; a recovering
   * client gets the saved value here to reconcile them.
   */
  onTransferRestored?: (value: PersistedNativeComposeDraft) => void,
): number {
  const applyDefaultsAfterHydration = useEffectEvent(() => applyDefaults?.());
  const transferRestored = useEffectEvent((value: PersistedNativeComposeDraft) =>
    onTransferRestored?.(value),
  );
  const ownsDraft = useEffectEvent(() => isDraftOwner?.() ?? true);
  const [restoreGeneration, setRestoreGeneration] = useState(0);
  useEffect(() => {
    const node = scope ?? appCommandScope();
    const drafts = backendApiForScope(node, createWorkflowsApi, backend);
    let disposed = false;
    let hydrated = false;
    let restored = false;
    let readSucceeded = false;
    let locallyChanged = false;
    let transferred = false;
    /** The backend answered that it holds no draft, and none was saved since. */
    let absent = false;
    let applyingHydration = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = composeDraftKey(namespace, environmentId, sessionKey);
    const fallbackKey = fallbackNamespace
      ? composeDraftKey(fallbackNamespace, environmentId, sessionKey)
      : undefined;

    const closeOwnsDraft = () =>
      isComposeDraftCloseBlocked(key, node) ||
      (fallbackKey !== undefined && isComposeDraftCloseBlocked(fallbackKey, node));
    const reportPersistenceError = (error: unknown): void => {
      if (closeOwnsDraft()) return;
      if (!(error instanceof DraftRevisionConflictError)) {
        const typed = webAnnotationErrorDetail(error).detail;
        if (typed?.code === "upgrade-required" || typed?.code === "conflict") {
          // An older copy of a migrated browser note: reconcile, then retry
          // once. The user's text is never dropped.
          void reconcile()
            .then(() => persist(store.getState()))
            .catch((retryError) => {
              toast.error("Draft not saved", {
                id: `compose-draft-migration:${key}`,
                description: describeWebAnnotationError(retryError),
              });
            });
          return;
        }
        log.warn("compose-draft.persist-failed", {
          source: namespace,
          error: formatLogError(error),
        });
        return;
      }
      const draftAnnotations = readDraft(store.getState(), sessionKey).annotations;
      if (!hasUnmigratedBrowserNotes(draftAnnotations as TranscriptAnnotation[] | undefined)) {
        showConflictToast();
        return;
      }
      void resolveMigrationConflict()
        .catch(() => false)
        .then((resolved) => {
          if (!resolved) showConflictToast();
        });
    };

    const showConflictToast = (): void => {
      if (closeOwnsDraft()) return;
      const discarding = isEmptyDraft(readDraft(store.getState(), sessionKey));
      toast.error("Draft changed in another window", {
        id: `compose-draft-conflict:${key}`,
        description: discarding
          ? "A newer saved draft was preserved. Discard it explicitly to finish closing this input."
          : "Your input is still here. Choose Save mine to replace the other saved draft.",
        action: {
          label: discarding ? "Discard saved draft" : "Save mine",
          onClick: () => {
            if (closeOwnsDraft()) return;
            const current = readDraft(store.getState(), sessionKey);
            const operation = isEmptyDraft(current)
              ? resolveComposeDraftDiscardConflict(key, undefined, node)
              : resolveComposeDraftSaveConflict(
                  key,
                  "environment",
                  environmentId,
                  current,
                  undefined,
                  node,
                );
            void operation.catch(reportPersistenceError);
          },
        },
      });
    };

    /** Replace legacy browser notes the backend now holds in threads (in memory only). */
    const applyReferences = (references: WebAnnotationMigratedReference[]): void => {
      if (references.length === 0 || disposed) return;
      const state = store.getState();
      if (!state.setAnnotations) return;
      const attachments = (state.attachments.get(sessionKey) ?? []) as Array<
        TAttachment & { annotationId?: string }
      >;
      const next = applyMigratedReferences(
        state.annotations?.get(sessionKey) ?? [],
        attachments,
        references,
      );
      if (!next) return;
      state.setAnnotations(sessionKey, next.annotations);
      if (next.attachments.length !== attachments.length) {
        state.clearAttachments(sessionKey);
        for (const attachment of next.attachments) state.addAttachment(sessionKey, attachment);
      }
    };

    /**
     * A dirty in-memory draft holding legacy browser notes goes through the
     * backend's idempotent import, keeping the user's text; the next save
     * then persists lightweight references instead of fanning notes out.
     */
    let reconciling: Promise<void> | null = null;
    const reconcile = (): Promise<void> => {
      if (reconciling) return reconciling;
      const draft = readDraft(store.getState(), sessionKey);
      if (!hasUnmigratedBrowserNotes(draft.annotations as TranscriptAnnotation[] | undefined)) {
        return Promise.resolve();
      }
      reconciling = reconcileComposeDraftValue(environmentId, { ...draft }, scope)
        .then((result) => {
          if (result) applyReferences(result.references);
        })
        .finally(() => {
          reconciling = null;
        });
      return reconciling;
    };

    const persist = (state: NativeComposeDraftState<TMention, TAttachment>): Promise<void> => {
      if (closeOwnsDraft() || (transferred && !locallyChanged)) return Promise.resolve();
      const draft = readDraft(state, sessionKey);
      // Opening a tab with no draft has nothing to delete.
      if (absent && isEmptyDraft(draft)) return Promise.resolve();
      absent = false;
      // While the composer still holds the transferred text, the save keeps
      // the transfer's identity: another client resumes and adopts by it.
      const adopted = adoptedDraftTransfer(key, node);
      if (adopted && adopted.text === draft.text) draft.operationId = adopted.operationId;
      return isEmptyDraft(draft)
        ? discardComposeDraft(key, undefined, node)
        : persistComposeDraft(key, "environment", environmentId, draft, undefined, node).then(
            (saved) => {
              applyReferences(savedMigrationReferences(saved));
            },
          );
    };

    /**
     * A conflict caused only by server-side migration (the persisted draft
     * lost its legacy notes, nothing else changed) is saved through the
     * normal conflict path after reconciling; anything else asks the user.
     */
    const resolveMigrationConflict = async (): Promise<boolean> => {
      if (
        !hasUnmigratedBrowserNotes(
          readDraft(store.getState(), sessionKey).annotations as TranscriptAnnotation[] | undefined,
        )
      ) {
        return false;
      }
      await reconcile();
      const current = readDraft(store.getState(), sessionKey);
      const server = await loadServerValue();
      if (!server || server.text !== current.text) return false;
      if (hasUnmigratedBrowserNotes(server.annotations as TranscriptAnnotation[] | undefined)) {
        return false;
      }
      await resolveComposeDraftSaveConflict(
        key,
        "environment",
        environmentId,
        current,
        undefined,
        node,
      );
      return true;
    };
    const loadServerValue = async (): Promise<PersistedNativeComposeDraft | null> => {
      try {
        const persisted = await drafts.getComposeDraft<PersistedNativeComposeDraft>(key);
        return persisted?.value ?? null;
      } catch {
        return null;
      }
    };

    /**
     * A saved draft holds no inline image preview, so a restored image is
     * shown from its file, read through the same environment media resolver
     * the transcript uses. A file that has gone leaves the attachment as it is:
     * the composer shows its name, and dispatch still sends its path.
     */
    const rebuildImagePreviews = async (restoredAttachments: PersistedDraftAttachment[]) => {
      const missing = restoredAttachments.filter(
        (attachment) => attachment.type === "image" && !attachment.previewUrl,
      );
      if (missing.length === 0) return;
      const containerId =
        node
          .store(environmentStore)
          .getState()
          .environments.find((environment) => environment.id === environmentId)?.containerId ??
        undefined;
      const previews = new Map<string, string>();
      await Promise.all(
        missing.map(async (attachment) => {
          try {
            const url = await resolveMediaUrl(
              { path: attachment.path, ...(containerId ? { containerId } : {}) },
              { scope: node, cacheImage: true },
            );
            previews.set(attachment.id, url);
          } catch {
            // The file is gone or unreadable: keep the named attachment row.
          }
        }),
      );
      if (disposed || previews.size === 0) return;
      const state = store.getState();
      const current = (state.attachments.get(sessionKey) ?? []) as Array<
        TAttachment & { id?: string; previewUrl?: string }
      >;
      const needsPreview = (attachment: { id?: string; previewUrl?: string }) =>
        attachment.id !== undefined && previews.has(attachment.id) && !attachment.previewUrl;
      if (!current.some(needsPreview)) return;
      // A preview is display state, not an edit: it must not schedule a save.
      applyingHydration = true;
      try {
        state.clearAttachments(sessionKey);
        for (const attachment of current) {
          state.addAttachment(
            sessionKey,
            needsPreview(attachment)
              ? { ...attachment, previewUrl: previews.get(attachment.id!) }
              : attachment,
          );
        }
      } finally {
        applyingHydration = false;
      }
    };

    const schedule = (state: NativeComposeDraftState<TMention, TAttachment>) => {
      if (!hydrated || disposed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void persist(state).catch((error) => {
          reportPersistenceError(error);
        });
      }, NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS);
    };

    const unsubscribe = store.subscribe((state, previous) => {
      const currentText = state.draftText.get(sessionKey) ?? "";
      const priorText = previous.draftText.get(sessionKey) ?? "";
      const currentMentions = state.draftMentions.get(sessionKey);
      const priorMentions = previous.draftMentions.get(sessionKey);
      const currentAttachments = state.attachments.get(sessionKey);
      const priorAttachments = previous.attachments.get(sessionKey);
      const currentAnnotations = state.annotations?.get(sessionKey);
      const priorAnnotations = previous.annotations?.get(sessionKey);
      const currentMetadata = state.draftMetadata?.get(sessionKey);
      const priorMetadata = previous.draftMetadata?.get(sessionKey);
      if (
        applyingHydration ||
        (currentText === priorText &&
          currentMentions === priorMentions &&
          currentAttachments === priorAttachments &&
          currentAnnotations === priorAnnotations &&
          currentMetadata === priorMetadata)
      ) {
        return;
      }
      locallyChanged = true;
      if (!hydrated) hydrated = true;
      schedule(state);
    }, sessionKey);

    const empty = () => isEmptyDraft(readDraft(store.getState(), sessionKey));
    const restore = (value: PersistedNativeComposeDraft) => {
      if (disposed || !empty()) return false;
      absent = false;
      const state = store.getState();
      if (
        !value ||
        typeof value.text !== "string" ||
        !Array.isArray(value.mentions) ||
        !Array.isArray(value.attachments)
      ) {
        return false;
      }
      // A transferred prompt still holds what was sent around the user's words.
      // The tmux composer sends its text as it stands and keeps it whole.
      const content: Pick<PersistedNativeComposeDraft, "text" | "annotations" | "metadata"> =
        value.operationId && state.setAnnotations && state.setDraftMetadata
          ? transferredComposerDraft(value, sessionKey.slice(sessionKey.indexOf(":") + 1))
          : value;
      const mentions = value.mentions.filter(isPersistedFileMention);
      // Structure first, then the shared capability table for the resolved
      // platform. Model vision support is left to the composer's send path.
      const attachments = restorableDraftAttachments(namespace, value.metadata, value.attachments);
      const annotations = Array.isArray(content.annotations)
        ? content.annotations
            .filter(isTranscriptAnnotation)
            .slice(0, MAX_TRANSCRIPT_ANNOTATIONS)
            .map((annotation) => ({
              ...annotation,
              comment: normalizeTranscriptAnnotationComment(annotation.comment),
            }))
        : [];
      applyingHydration = true;
      try {
        state.setDraftText(sessionKey, content.text);
        state.setDraftMentions(sessionKey, mentions as TMention[]);
        state.clearAttachments(sessionKey);
        for (const attachment of attachments) {
          state.addAttachment(sessionKey, attachment as TAttachment);
        }
        state.setAnnotations?.(sessionKey, annotations);
        if (content.metadata !== undefined) {
          state.setDraftMetadata?.(sessionKey, content.metadata);
        }
        transferred = Boolean(value.operationId);
        restored = true;
      } finally {
        applyingHydration = false;
      }
      if (typeof value.operationId === "string" && value.operationId) {
        recordAdoptedDraftTransfer(key, node, value.operationId, content.text);
        transferRestored(value);
      }
      void rebuildImagePreviews(attachments).catch(() => undefined);

      return { text: content.text };
    };
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let missed = false;
    // A second client can see the commit before the interrupt settles. Only
    // active operations poll. Stopping the observer never stops the operation.
    const recover = async () => {
      if (disposed || namespace === "agent-native" || !drafts.getPromptTransfer) return;
      if (checking) {
        missed = true;
        return;
      }
      checking = true;
      if (recoveryTimer) clearTimeout(recoveryTimer);
      try {
        const { operation } = await drafts.getPromptTransfer({
          queueKey: namespace + "\0" + sessionKey,
          environmentId,
        });
        if (disposed || !operation) return;
        if (operation.actions.includes("refresh")) {
          recoveryTimer = setTimeout(() => void recover(), 1000);
          return;
        }
        if (operation.actions.includes("review") && operation.stage === "interrupt-unconfirmed") {
          toast.error("Interrupt unconfirmed. Check the turn and saved draft before continuing.", {
            id: operation.operationId,
          });
        }
        if (
          pendingDraftTransfers(node).has(key) ||
          // Adopted here already: the composer shows it, or it was sent or
          // cleared and its debounced delete has not landed yet.
          adoptedDraftTransfer(key, node)?.operationId === operation.operationId ||
          !empty() ||
          (!operation.actions.includes("resume") && operation.stage !== "interrupt-unconfirmed")
        )
          return;
        await adoptTransferredDraft<PersistedNativeComposeDraft>(
          key,
          node,
          operation.operationId,
          (value) => {
            const applied = !pendingDraftTransfers(node).has(key) && restore(value);
            if (!applied) return false;
            hydrated = true;
            if (timer) clearTimeout(timer);
            setRestoreGeneration((generation) => generation + 1);
            return applied;
          },
        );
      } catch {
        // Unavailable on older nodes. Ordinary saved-draft hydration still works.
      } finally {
        checking = false;
        if (missed) {
          missed = false;
          void recover();
        }
      }
    };
    const offReconnect = onNodeReconnected(node, () => void recover());
    const offChange = onResourceChanged(
      "compose-draft",
      (change) => {
        if (change.id === environmentId && change.recordId === key) void recover();
      },
      node,
    );
    const offResync = onResourceResync(() => void recover(), node);
    void loadComposeDraft<PersistedNativeComposeDraft>(
      key,
      undefined,
      node,
      () => !disposed && !locallyChanged && empty(),
    )
      .then(async (primary) => {
        let persisted = primary;
        if (!persisted && fallbackKey) {
          persisted = await loadComposeDraft<PersistedNativeComposeDraft>(
            fallbackKey,
            undefined,
            node,
          );
        }
        readSucceeded = true;
        // A transferred draft this composer may not adopt also reads as none.
        absent = !primary && !disposed && !locallyChanged && empty();
        if (disposed || locallyChanged || !persisted) return;
        restore(persisted.value);
      })
      .catch((error) => {
        log.warn("compose-draft.restore-failed", {
          source: namespace,
          error: formatLogError(error),
        });
      })
      .finally(() => {
        if (readSucceeded || locallyChanged) {
          hydrated = true;
          if (!disposed) {
            applyDefaultsAfterHydration();
            schedule(store.getState());
          }
          // Persistence resumed with a draft that may still hold legacy
          // browser notes typed before migration: reconcile them in memory.
          if (!disposed) void reconcile().catch(() => undefined);
        }
        void recover();
        // Announced after the save above is scheduled, so a reconciliation the
        // host runs in response re-arms that same debounce instead of adding
        // a second write.
        if (restored && !disposed) setRestoreGeneration((generation) => generation + 1);
      });

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      if (recoveryTimer) clearTimeout(recoveryTimer);
      offReconnect();
      offChange();
      offResync();
      unsubscribe();
      // Store cleanup happens synchronously before a native tab unmounts. An
      // immediate flush therefore deletes closed-tab drafts, while visibility
      // unmounts preserve their latest non-empty value.
      if ((hydrated || locallyChanged) && ownsDraft()) {
        void persist(store.getState()).catch((error) => {
          reportPersistenceError(error);
        });
      }
    };
  }, [environmentId, fallbackNamespace, namespace, scope, sessionKey, store]);
  return restoreGeneration;
}
