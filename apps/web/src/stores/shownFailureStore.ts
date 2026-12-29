import { create } from "zustand";
import { persist } from "zustand/middleware";
import { environmentKey, type EnvironmentRef } from "@orkestrator/protocol/federation";
import { windowStorageKey } from "@/lib/desktop-storage-key";

/** Environments remembered; the one told about longest ago is forgotten first. */
export const SHOWN_FAILURE_LIMIT = 256;

interface ShownFailureState {
  /** When the newest failure the user was told about happened, by node-qualified environment. */
  shown: Record<string, string>;
}

/**
 * The failures whose message on opening their environment this window already
 * showed, kept over restarts: a failure stays unread until its tab is seen,
 * and saying the same thing at every visit would be noise. Times only.
 */
export const useShownFailureStore = create<ShownFailureState>()(
  persist((): ShownFailureState => ({ shown: {} }), {
    name: windowStorageKey("shown-failures"),
    merge: (saved, current) => {
      const shown = (saved as Partial<ShownFailureState> | undefined)?.shown;
      if (!shown || typeof shown !== "object") return current;
      return {
        shown: Object.fromEntries(
          Object.entries(shown)
            .filter(([, at]) => typeof at === "string")
            .slice(-SHOWN_FAILURE_LIMIT),
        ),
      };
    },
  }),
);

/** Whether the user was already told about a failure of `at`, or a later one. */
export function failureShown(ref: EnvironmentRef, at: string): boolean {
  const shown = useShownFailureStore.getState().shown[environmentKey(ref)];
  return shown !== undefined && Date.parse(at) <= Date.parse(shown);
}

export function noteFailureShown(ref: EnvironmentRef, at: string): void {
  if (!Number.isFinite(Date.parse(at)) || failureShown(ref, at)) return;
  const key = environmentKey(ref);
  const { [key]: _previous, ...others } = useShownFailureStore.getState().shown;
  useShownFailureStore.setState({
    shown: Object.fromEntries([...Object.entries(others), [key, at]].slice(-SHOWN_FAILURE_LIMIT)),
  });
}
