import { useEffect, useRef } from "react";
import { useNodeScope } from "@/lib/node-scope/providers";
import type { TerminalSeed } from "@/lib/open-environment-seed";
import { loadOpenEnvironmentSeed } from "@/lib/lazy-view-loaders";
import type { TerminalResumeSlot } from "@/lib/terminal-resume-cursor";

/** What a terminal replay is told about the bytes it replaces the buffer with. */
export interface TerminalSeedReplayMetadata {
  preserveExisting: false;
  historyTruncated: boolean;
  historyGap: boolean;
}

/**
 * Paints the `open_environment` seed into a terminal tab's empty buffer
 * (ui-performance 3004, PL-5; `lib/open-environment-seed.ts`) and leaves the
 * tab's resume cursor on the seed's revision.
 *
 * The attachment `useTerminal` makes regardless then finds that cursor
 * (`resumableCursor`) and asks only for the output after it. A seed applies
 * only to a buffer nothing has written yet and only while no attachment owns
 * the cursor; once one does, the seed is ignored, and a write already handed
 * to xterm is replaced by that attachment's own snapshot as before. A seed for
 * a session other than the one the attachment reaches is ignored by the
 * cursor's session check, which falls back to the full snapshot.
 */
export function applyTerminalSeed(
  seed: TerminalSeed,
  resume: TerminalResumeSlot,
  hasOutput: () => boolean,
  replay: (data: Uint8Array, metadata: TerminalSeedReplayMetadata) => Promise<void>,
): boolean {
  if (resume.owner !== undefined || resume.cursor !== null || hasOutput()) return false;
  const { snapshot } = seed;
  const write = replay(new TextEncoder().encode(`${snapshot.output}${snapshot.pendingOutput}`), {
    preserveExisting: false,
    historyTruncated: snapshot.historyTruncated,
    historyGap: snapshot.historyGap,
  }).then(() => {
    // An attachment that claimed the cursor meanwhile publishes its own.
    if (resume.owner !== undefined) return;
    resume.cursor = {
      sessionId: seed.sessionId,
      generation: snapshot.generation,
      revision: snapshot.revision,
    };
  });
  // A new attachment waits for this write before it reads the cursor.
  resume.settled = Promise.allSettled([resume.settled, write]).then(() => undefined);
  return true;
}

/** Applies the held seed once per mount, when it is for this tab. */
export function useTerminalOpenSeed(options: {
  enabled: boolean;
  environmentId: string;
  tabId: string;
  resume: TerminalResumeSlot | undefined;
  hasOutput: () => boolean;
  replay: (data: Uint8Array, metadata: TerminalSeedReplayMetadata) => Promise<void>;
}): void {
  const scope = useNodeScope();
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  const { enabled, environmentId, tabId, resume } = options;
  useEffect(() => {
    if (!enabled || !resume) return;
    if (resume.owner !== undefined || resume.cursor !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    void loadOpenEnvironmentSeed()
      .then(({ takeTerminalSeed }) => {
        if (signal.aborted || scope.disposed) return;
        return takeTerminalSeed(environmentId, tabId, scope, signal);
      })
      .then((seed) => {
        if (!seed || signal.aborted) return;
        const { hasOutput, replay } = latest.current;
        applyTerminalSeed(seed, resume, hasOutput, replay);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, environmentId, resume, scope, tabId]);
}
