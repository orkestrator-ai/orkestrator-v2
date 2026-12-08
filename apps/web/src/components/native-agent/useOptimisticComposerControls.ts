import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UnconfirmedComposerControlsError } from "@/lib/native-composer-controls";
import type {
  NativeAgentComposerState,
  NativeAgentControlUpdate,
} from "@orkestrator/protocol/native-agent";

/**
 * The composer selections a control change can set, keyed by the composer
 * field each picker reads. `parameterValues` and `persistDefaults` are not
 * shown optimistically: their pickers render from `composerControls`.
 */
export type PendingComposerControls = Partial<
  Pick<
    NativeAgentComposerState,
    | "selectedModelId"
    | "selectedReasoningId"
    | "fastModeEnabled"
    | "selectedModeId"
    | "selectedExecutionProfileId"
    | "includeLocalSettings"
    | "promptSuggestionsEnabled"
    | "selectedApprovalModeId"
  >
>;

type PendingField = keyof PendingComposerControls;

const EMPTY_PENDING: PendingComposerControls = Object.freeze({});

/** The composer fields one control update would change, as the pickers read them. */
export function pendingComposerControlsFromUpdate(
  update: NativeAgentControlUpdate,
): PendingComposerControls {
  const pending: PendingComposerControls = {};
  if (update.modelId !== undefined) pending.selectedModelId = update.modelId;
  if (update.reasoningId !== undefined) pending.selectedReasoningId = update.reasoningId;
  if (update.fastMode !== undefined) pending.fastModeEnabled = update.fastMode;
  if (update.mode !== undefined) pending.selectedModeId = update.mode;
  // `null` clears the stored profile; the projection then reports `undefined`.
  if (update.executionProfileId !== undefined) {
    pending.selectedExecutionProfileId = update.executionProfileId ?? undefined;
  }
  if (update.includeLocalSettings !== undefined) {
    pending.includeLocalSettings = update.includeLocalSettings;
  }
  if (update.promptSuggestions !== undefined) {
    pending.promptSuggestionsEnabled = update.promptSuggestions;
  }
  if (update.approvalMode !== undefined) pending.selectedApprovalModeId = update.approvalMode;
  return pending;
}

/** The composer as the pickers show it: each pending choice over the projected value. */
export function overlayPendingComposerControls(
  composer: NativeAgentComposerState | undefined,
  pending: PendingComposerControls,
): NativeAgentComposerState | undefined {
  if (!composer) return composer;
  const fields = Object.keys(pending) as PendingField[];
  if (fields.length === 0) return composer;
  const overlaid: NativeAgentComposerState = { ...composer };
  for (const field of fields) {
    (overlaid as unknown as Record<string, unknown>)[field] = pending[field];
  }
  return overlaid;
}

interface PendingState {
  values: PendingComposerControls;
  inFlight: number;
}

const IDLE_STATE: PendingState = { values: EMPTY_PENDING, inFlight: 0 };

/**
 * Optimistic composer pickers (ui-performance 1002, FB-4).
 *
 * A picker change shows at once: each changed field holds a pending value that
 * the pickers render over the projected one (`displayComposer`), until the
 * backend's answer is applied. A failure drops the pending value, so the
 * picker returns to what the backend holds, and calls `onError` (a toast).
 *
 * Changes are sent one after another, in the order they were made, so two
 * quick Shift+Tab presses reach the backend as two consecutive steps rather
 * than racing. `latest()` reads the pending values synchronously, which is
 * what the Shift+Tab cycle computes its next step from.
 *
 * A pending value is only a label on the picker. `settled()` lets a send wait
 * until every change has been answered and rendered, so a prompt never runs
 * on a value the backend has not confirmed.
 */
export function useOptimisticComposerControls<TResult>({
  composer,
  updateControls,
  onError,
}: {
  composer: NativeAgentComposerState | undefined;
  updateControls: (update: NativeAgentControlUpdate, expectedModelId?: string) => Promise<TResult>;
  onError: (error: unknown) => void;
}) {
  const [state, setState] = useState<PendingState>(IDLE_STATE);
  // Synchronous mirrors: two key presses in one frame must see each other.
  const valuesRef = useRef<PendingComposerControls>(EMPTY_PENDING);
  const ownersRef = useRef(new Map<PendingField, number>());
  const inFlightRef = useRef(0);
  const sequenceRef = useRef(0);
  const unconfirmedRef = useRef(false);
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const waitersRef = useRef<Array<(mounted: boolean) => void>>([]);
  const mountedRef = useRef(true);
  // The in-flight count as of the last committed render.
  const renderedInFlightRef = useRef(0);
  const updateControlsRef = useRef(updateControls);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    updateControlsRef.current = updateControls;
    onErrorRef.current = onError;
  });

  const publish = useCallback(() => {
    if (!mountedRef.current) return;
    setState({ values: valuesRef.current, inFlight: inFlightRef.current });
  }, []);

  const apply = useCallback(
    (update: NativeAgentControlUpdate, expectedModelId?: string): Promise<TResult> => {
      const sequence = ++sequenceRef.current;
      const pending = pendingComposerControlsFromUpdate(update);
      const fields = Object.keys(pending) as PendingField[];
      if (fields.length > 0) {
        valuesRef.current = { ...valuesRef.current, ...pending };
        for (const field of fields) ownersRef.current.set(field, sequence);
      }
      inFlightRef.current += 1;
      publish();

      const release = () => {
        // A later change to the same field still owns it and stays shown.
        let changed = false;
        const next = { ...valuesRef.current };
        for (const field of fields) {
          if (ownersRef.current.get(field) !== sequence) continue;
          ownersRef.current.delete(field);
          delete next[field];
          changed = true;
        }
        if (changed) {
          valuesRef.current = Object.keys(next).length === 0 ? EMPTY_PENDING : next;
        }
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        publish();
      };

      const run = chainRef.current.then(() => updateControlsRef.current(update, expectedModelId));
      // The chain only orders the requests; one failure must not stop the next.
      chainRef.current = run.catch(() => undefined);
      return run.then(
        (result) => {
          release();
          return result;
        },
        (error: unknown) => {
          if (error instanceof UnconfirmedComposerControlsError) unconfirmedRef.current = true;
          release();
          throw error;
        },
      );
    },
    [publish],
  );

  /** Pending values as of now, including changes made since the last render. */
  const latest = useCallback(() => valuesRef.current, []);
  /** True while a change is in flight or its answer has not rendered yet. */
  const isPending = useCallback(
    () => inFlightRef.current > 0 || renderedInFlightRef.current > 0,
    [],
  );

  /**
   * Resolves once no change is in flight and that state has been rendered, so
   * a caller reading the latest props afterwards sees the confirmed values.
   * Resolves `false` when the tab unmounted or a write could not be confirmed.
   */
  const settled = useCallback((): Promise<boolean> => {
    if (inFlightRef.current === 0 && renderedInFlightRef.current === 0) {
      return Promise.resolve(mountedRef.current);
    }
    return new Promise<boolean>((resolve) => waitersRef.current.push(resolve));
  }, []);

  useEffect(() => {
    renderedInFlightRef.current = state.inFlight;
    if (state.inFlight !== 0 || inFlightRef.current !== 0) return;
    const waiters = waitersRef.current;
    waitersRef.current = [];
    const confirmed = !unconfirmedRef.current;
    unconfirmedRef.current = false;
    for (const resolve of waiters) resolve(confirmed);
  }, [state]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const waiters = waitersRef.current;
      waitersRef.current = [];
      for (const resolve of waiters) resolve(false);
    };
  }, []);

  const displayComposer = useMemo(
    () => overlayPendingComposerControls(composer, state.values),
    [composer, state.values],
  );

  const applySafely = useCallback(
    async (update: NativeAgentControlUpdate, expectedModelId?: string): Promise<TResult | null> => {
      try {
        return await apply(update, expectedModelId);
      } catch (error) {
        onErrorRef.current(error);
        return null;
      }
    },
    [apply],
  );

  return {
    displayComposer,
    pending: state.values,
    hasPending: state.inFlight > 0,
    isPending,
    apply: applySafely,
    /** As `apply`, but rejects instead of reporting the failure. */
    applyStrict: apply,
    latest,
    settled,
  };
}
