import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { KeepAwakeApi, KeepAwakeFailure } from "@orkestrator/protocol/keep-awake";

const REASONS: Record<KeepAwakeFailure, string> = {
  refused: "The system refused the request, so this computer may still go to sleep.",
  "no-service":
    "No power service that can block sleep is running on this desktop, so this computer may still go to sleep.",
};

// One id, so a second try replaces the message instead of stacking another.
function report(title: string, failure?: KeepAwakeFailure): void {
  toast.error(title, {
    id: "keep-awake",
    ...(failure ? { description: REASONS[failure] } : {}),
  });
}

/**
 * The desktop app's keep-awake switch in this window. Electron's main process
 * owns the state: it is read on mount and followed from there, so every window
 * shows the same. `enabled` is null until the first answer.
 */
export function useKeepAwake(api: KeepAwakeApi): {
  enabled: boolean | null;
  toggle(): void;
} {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const pending = useRef(false);

  useEffect(() => {
    let current = true;
    let heard = false;
    const stop = api.onChange((next) => {
      heard = true;
      setEnabled(next);
    });
    void api.get().then(
      (state) => {
        // A change that arrived meanwhile is newer than this answer.
        if (current && !heard) setEnabled(state.enabled);
        if (state.failure) report("Keep awake could not be turned back on", state.failure);
      },
      () => {
        if (current && !heard) setEnabled(false);
      },
    );
    return () => {
      current = false;
      stop();
    };
  }, [api]);

  const toggle = useCallback(() => {
    if (enabled === null || pending.current) return;
    const next = !enabled;
    pending.current = true;
    void api
      .set(next)
      .then(
        (state) => {
          setEnabled(state.enabled);
          if (state.enabled === next) toast.dismiss("keep-awake");
          else report(`Keep awake could not be turned ${next ? "on" : "off"}`, state.failure);
        },
        () => report(`Keep awake could not be turned ${next ? "on" : "off"}`),
      )
      .finally(() => {
        pending.current = false;
      });
  }, [api, enabled]);

  return { enabled, toggle };
}
