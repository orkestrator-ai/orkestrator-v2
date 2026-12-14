import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { createLogger, formatLogError } from "@/lib/logger";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  composeDraftKey,
  createDraftRevisionState,
  discardComposeDraft,
  DraftRevisionConflictError,
  loadComposeDraft,
  persistComposeDraft,
  resolveComposeDraftDiscardConflict,
  resolveComposeDraftSaveConflict,
} from "@/lib/compose-draft-persistence";

const log = createLogger("web.native-agent");

interface DurableComposeDraftOptions<T> {
  ownerType: "environment" | "project";
  ownerId: string;
  namespace: string;
  localKey: string;
  initialValue: T;
  isEmpty: (value: T) => boolean;
  isValid: (value: unknown) => value is T;
  enabled?: boolean;
  debounceMs?: number;
}

/**
 * Backend-authoritative durability for user input that is not yet submitted.
 *
 * Input typed while hydration is in flight wins over the stored snapshot.
 * Writes are serialized by compose-draft-persistence, so a late save cannot
 * resurrect a draft after a successful submit deletes it.
 */
export function useDurableComposeDraft<T>({
  ownerType,
  ownerId,
  namespace,
  localKey,
  initialValue,
  isEmpty,
  isValid,
  enabled = true,
  debounceMs = 400,
}: DurableComposeDraftOptions<T>): [
  T,
  Dispatch<SetStateAction<T>>,
  () => Promise<void>,
  () => Promise<void>,
] {
  const { scope } = useScopesWithCommandFallback();
  const key = useMemo(
    () => composeDraftKey(namespace, ownerId, localKey),
    [localKey, namespace, ownerId],
  );
  // Each draft key gets its own revision fence, created when the key changes.
  const [revision, setRevision] = useState(() => ({
    key,
    state: createDraftRevisionState(),
  }));
  let revisionState = revision.state;
  if (revision.key !== key) {
    revisionState = createDraftRevisionState();
    setRevision({ key, state: revisionState });
  }
  const [value, setValue] = useState(initialValue);
  // Every `setValue` below writes this first, so it always holds the newest
  // value, including one React has not rendered yet.
  const valueRef = useRef(value);
  const initialRef = useRef(initialValue);
  const isEmptyRef = useRef(isEmpty);
  const isValidRef = useRef(isValid);
  const editRevisionRef = useRef(0);
  const clearedKeyRef = useRef<string | null>(null);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);

  // Latest options, published at commit and before the effects below read them.
  useLayoutEffect(() => {
    initialRef.current = initialValue;
    isEmptyRef.current = isEmpty;
    isValidRef.current = isValid;
  });

  // The state half of the hydration effect below, applied while rendering
  // when the draft it owns changes. Hydration starts from the initial value;
  // a disabled draft has nothing hydrated. `valueRef` is left to the effect:
  // the previous draft's cleanup still flushes it under the previous key.
  const hydrationScope = JSON.stringify([enabled, key, ownerType]);
  const [renderedHydrationScope, setRenderedHydrationScope] = useState(hydrationScope);
  if (renderedHydrationScope !== hydrationScope) {
    setRenderedHydrationScope(hydrationScope);
    if (enabled) setValue(initialValue);
    else setHydratedKey(null);
  }

  const persistValue = useCallback(
    (draftKey: string, nextValue: T): Promise<void> =>
      clearedKeyRef.current === draftKey || isEmptyRef.current(nextValue)
        ? discardComposeDraft(draftKey, revisionState, scope)
        : persistComposeDraft(draftKey, ownerType, ownerId, nextValue, revisionState, scope).then(
            () => undefined,
          ),
    [ownerId, ownerType, revisionState, scope],
  );

  const reportPersistenceError = useCallback(
    function reportPersistenceError(error: unknown, draftKey: string): void {
      const discarding = clearedKeyRef.current === draftKey || isEmptyRef.current(valueRef.current);
      if (!(error instanceof DraftRevisionConflictError)) {
        log.warn("compose-draft.persist-failed", {
          source: namespace,
          error: formatLogError(error),
        });
        toast.error(discarding ? "Draft could not be cleared" : "Draft could not be saved", {
          id: `compose-draft-persistence:${draftKey}`,
          description: discarding
            ? "The saved recovery draft could not be removed. It may reappear the next time you open this view."
            : "Your input is still here, but it may be lost if you close or reload this view. Copy it somewhere safe or try editing again.",
        });
        return;
      }
      toast.error("Draft changed in another window", {
        id: `compose-draft-conflict:${draftKey}`,
        description: discarding
          ? "A newer saved draft was preserved. Discard it explicitly to finish clearing this input."
          : "Your input is still here. Choose Save mine to replace the other saved draft.",
        action: {
          label: discarding ? "Discard saved draft" : "Save mine",
          onClick: () => {
            const latest = valueRef.current;
            const operation =
              clearedKeyRef.current === draftKey || isEmptyRef.current(latest)
                ? resolveComposeDraftDiscardConflict(draftKey, revisionState, scope)
                : resolveComposeDraftSaveConflict(
                    draftKey,
                    ownerType,
                    ownerId,
                    latest,
                    revisionState,
                    scope,
                  );
            void operation.catch((retryError) => {
              reportPersistenceError(retryError, draftKey);
            });
          },
        },
      });
    },
    [namespace, ownerId, ownerType, revisionState, scope],
  );

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let hydrated = false;
    let loadSucceeded = false;
    const revisionAtRequest = editRevisionRef.current;
    valueRef.current = initialRef.current;

    void loadComposeDraft<T>(key, revisionState, scope)
      .then((persisted) => {
        loadSucceeded = true;
        if (
          disposed ||
          !persisted ||
          !isValidRef.current(persisted.value) ||
          editRevisionRef.current !== revisionAtRequest
        ) {
          return;
        }
        valueRef.current = persisted.value;
        setValue(persisted.value);
      })
      .catch((error) => {
        log.warn("compose-draft.restore-failed", {
          source: namespace,
          error: formatLogError(error),
        });
      })
      .finally(() => {
        if (!disposed && loadSucceeded) {
          hydrated = true;
          setHydratedKey(key);
        }
      });

    return () => {
      disposed = true;
      setHydratedKey((current) => (current === key ? null : current));
      // A completed hydration or any local edit makes valueRef authoritative.
      // Flush immediately because the ordinary debounce is cancelled by this
      // same unmount/key-change cleanup.
      if (hydrated || editRevisionRef.current !== revisionAtRequest) {
        void persistValue(key, valueRef.current).catch((error) => {
          reportPersistenceError(error, key);
        });
      }
    };
  }, [enabled, key, namespace, persistValue, reportPersistenceError, revisionState, scope]);

  useEffect(() => {
    if (!enabled || hydratedKey !== key) return;
    const timer = setTimeout(() => {
      void persistValue(key, value).catch((error) => {
        reportPersistenceError(error, key);
      });
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [debounceMs, enabled, hydratedKey, key, persistValue, reportPersistenceError, value]);

  const setDraftValue = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const nextValue =
        typeof action === "function" ? (action as (previous: T) => T)(valueRef.current) : action;
      editRevisionRef.current += 1;
      clearedKeyRef.current = null;
      valueRef.current = nextValue;
      setValue(nextValue);
      setHydratedKey(key);
    },
    [key],
  );

  const clear = useCallback(async () => {
    editRevisionRef.current += 1;
    clearedKeyRef.current = key;
    valueRef.current = initialRef.current;
    setValue(initialRef.current);
    try {
      await discardComposeDraft(key, revisionState, scope);
    } catch (error) {
      reportPersistenceError(error, key);
      throw error;
    }
  }, [key, reportPersistenceError, revisionState, scope]);

  // Successful submissions need to remove the durable recovery record without
  // rewriting the live editor. A save can finish after React has accepted a
  // newer edit, so resetting to initialValue here would destroy that input.
  const discardPersisted = useCallback(async () => {
    editRevisionRef.current += 1;
    clearedKeyRef.current = key;
    try {
      await discardComposeDraft(key, revisionState, scope);
    } catch (error) {
      reportPersistenceError(error, key);
      throw error;
    }
  }, [key, reportPersistenceError, revisionState, scope]);

  return [value, setDraftValue, clear, discardPersisted];
}
