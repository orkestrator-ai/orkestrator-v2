import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { KeepAwakeApi, KeepAwakeFailure } from "@orkestrator/protocol/keep-awake";

const REASONS: Record<KeepAwakeFailure, string> = {
  refused: "The system refused the request, so this computer may still go to sleep.",
  "no-service":
    "No power service that can block sleep is running on this desktop, so this computer may still go to sleep.",
  "unknown-service":
    "Orkestrator could not find out whether this desktop runs a power service that can block sleep, so this computer may still go to sleep.",
};

// One id, so a second try replaces the message instead of stacking another.
const TOAST_ID = "keep-awake";

function report(title: string, failure?: KeepAwakeFailure): void {
  toast.error(title, {
    id: TOAST_ID,
    ...(failure ? { description: REASONS[failure] } : {}),
  });
}

/** The switch did what was asked, but the next start will not know. */
function reportUnsaved(enabled: boolean): void {
  toast.warning(`Keep awake is ${enabled ? "on" : "off"}, but the choice could not be saved`, {
    id: TOAST_ID,
    description: `The next time Orkestrator starts, it may be ${enabled ? "off" : "on"} again.`,
  });
}

/**
 * The desktop app's keep-awake switch in this window. Electron's main process
 * owns the state: it is read on mount and followed from there, so every window
 * shows the same. `enabled` is null while the state is unknown: until the first
 * answer, and after a read that failed (`unreadable`), when `toggle` reads
 * again instead of switching something the user cannot see.
 */
export function useKeepAwake(api: KeepAwakeApi): {
  enabled: boolean | null;
  unreadable: boolean;
  toggle(): void;
} {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const pending = useRef(false);
  const changes = useRef(0);

  /** Whether the state is known afterwards. */
  const read = useCallback((): Promise<boolean> => {
    const before = changes.current;
    return api.get().then(
      (state) => {
        // A change that arrived meanwhile is newer than this answer and its failure.
        if (changes.current !== before) return true;
        setEnabled(state.enabled);
        if (state.failure) report("Keep awake could not be turned back on", state.failure);
        return true;
      },
      () => {
        setReadFailed(true);
        return changes.current !== before;
      },
    );
  }, [api]);

  useEffect(() => {
    const stop = api.onChange((next) => {
      changes.current += 1;
      setEnabled(next);
      // Whatever a message said about the switch, it has changed since.
      toast.dismiss(TOAST_ID);
    });
    void read();
    return stop;
  }, [api, read]);

  const toggle = useCallback(() => {
    if (pending.current || (enabled === null && !readFailed)) return;
    pending.current = true;
    const settle = () => {
      pending.current = false;
    };
    if (enabled === null) {
      // An earlier try's message; this one says again if it fails too.
      toast.dismiss(TOAST_ID);
      void read()
        .then((known) => {
          if (!known) report("Keep awake could not be checked");
        })
        .finally(settle);
      return;
    }
    const wanted = !enabled;
    void api
      .set(wanted)
      .then(
        (state) => {
          setEnabled(state.enabled);
          if (state.enabled !== wanted)
            report(`Keep awake could not be turned ${wanted ? "on" : "off"}`, state.failure);
          else if (state.unsaved) reportUnsaved(wanted);
          else toast.dismiss(TOAST_ID);
        },
        () => report(`Keep awake could not be turned ${wanted ? "on" : "off"}`),
      )
      .finally(settle);
  }, [api, enabled, readFailed, read]);

  return { enabled, unreadable: enabled === null && readFailed, toggle };
}
