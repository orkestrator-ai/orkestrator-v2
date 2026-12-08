import { useEffect, useState } from "react";
import {
  terminalWebglRenderer,
  terminalWebglRequested,
  type TerminalWebglRenderer,
  type WebglTerminalLike,
} from "@/lib/terminal-webgl-renderer";

/**
 * Draws `terminal` with WebGL while it is the shown, focused terminal and the
 * experiment's switch is on (`terminal-webgl-renderer.ts`). Hiding it,
 * focusing another pane or unmounting releases the context, and the terminal
 * goes back to the DOM renderer with the same buffer.
 */
export function useTerminalWebglRenderer(
  terminal: WebglTerminalLike,
  focusedAndShown: boolean,
  renderer: () => TerminalWebglRenderer = terminalWebglRenderer,
): void {
  // Read once at mount, like the other terminal measurement switches.
  const [requested] = useState(terminalWebglRequested);
  useEffect(() => {
    if (!requested || !focusedAndShown) return;
    return renderer().claim(terminal);
  }, [focusedAndShown, renderer, requested, terminal]);
}
