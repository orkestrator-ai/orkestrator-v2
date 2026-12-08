import type { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  backgroundWritesEnabled,
  backgroundWriteScheduler,
  createTerminalWriteGate,
  type TerminalWriteGate,
} from "@/lib/terminal-background-writes";

// The parser survives a component remount. Replacement resets must wait
// behind writes submitted by an earlier attachment of the same xterm.
const pendingWrites = new WeakMap<Terminal, number>();

/**
 * Writes into a terminal tab's xterm, holding a hidden tab's output for idle
 * time (`terminal-background-writes.ts`, to-do 8312 task 2) for transports that
 * still deliver while hidden, and for writes already queued when a tab hides.
 *
 * `write` keeps per-terminal order with everything else that touches xterm:
 * use `afterParsed` to order resets and history capture after earlier writes.
 */
export function useHiddenTerminalWrites(terminal: Terminal, visible: boolean) {
  const gateRef = useRef<TerminalWriteGate | null>(null);
  const visibleRef = useRef(visible);

  useEffect(() => {
    if (!backgroundWritesEnabled()) return;
    const gate = createTerminalWriteGate(
      (data, parsed) => terminal.write(data, parsed),
      backgroundWriteScheduler(),
      { hidden: !visibleRef.current },
    );
    gateRef.current = gate;
    return () => {
      if (gateRef.current === gate) gateRef.current = null;
      // Unmount is not cancel: whatever is queued still reaches xterm.
      gate.dispose();
    };
  }, [terminal]);

  useEffect(() => {
    visibleRef.current = visible;
    gateRef.current?.setHidden(!visible);
  }, [visible]);

  const write = useCallback(
    (
      data: Uint8Array,
      parsed: () => void,
      options: { immediate?: boolean; failed?: (error: unknown) => void } = {},
    ) => {
      const gate = gateRef.current;
      pendingWrites.set(terminal, (pendingWrites.get(terminal) ?? 0) + 1);
      const settle = () => {
        const count = pendingWrites.get(terminal) ?? 0;
        if (count > 1) pendingWrites.set(terminal, count - 1);
        else pendingWrites.delete(terminal);
      };
      const complete = () => {
        settle();
        parsed();
      };
      const fail = (error: unknown) => {
        settle();
        options.failed?.(error);
      };
      if (!gate || options.immediate) {
        gate?.flush();
        try {
          terminal.write(data, complete);
        } catch (error) {
          fail(error);
        }
        return;
      }
      gate.write(data, complete, fail);
    },
    [terminal],
  );

  const afterParsed = useCallback(
    (callback: () => void) => {
      gateRef.current?.flush();
      if (!pendingWrites.has(terminal)) callback();
      else terminal.write("", callback);
    },
    [terminal],
  );

  // Stable, so effects may list it without re-running on every render.
  return useMemo(() => ({ write, afterParsed }), [write, afterParsed]);
}
