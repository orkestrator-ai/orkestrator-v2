import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PtyProcess } from "../src/core/pty.js";
import { TerminalRuntime } from "../src/core/terminals/runtime.js";

/**
 * What Claude Code 2.1.354 wrote to its PTY in the image on 2026-12-29, with no
 * network and a fake model on the container's loopback (no login, nothing
 * billed). `boot` runs from the start to the first Enter; each turn runs from
 * its Enter to the next one.
 *
 * - `refused`, `refusedNarrow`: two prompts each, refused while signed out,
 *   with the `StopFailure` hook removed; 120 and 60 columns wide.
 * - `refusedFullScreen`: three refused prompts, 100 columns by 16 rows, so the
 *   transcript reaches the prompt box. Recorded from the same CLI build outside
 *   the image, signed out, with no network.
 * - `permissionDialog`, `question`: the model quotes the notice, then asks to
 *   run a command or asks a question. Both dialogs then stay still.
 * - `running`: the model quotes the notice and keeps working (first 3 s).
 * - `answeredWithNotice`: the model's whole answer is the notice.
 */
export type ClaudeRecording = { cols: number; rows: number; boot: string; turns: string[] };
export const CLAUDE_RECORDINGS = (
  JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "claude-refused-prompt-2.1.354.json"), "utf8"),
  ) as {
    recordings: Record<
      | "refused"
      | "refusedNarrow"
      | "refusedFullScreen"
      | "permissionDialog"
      | "question"
      | "running"
      | "answeredWithNotice",
      ClaudeRecording
    >;
  }
).recordings;

/** One live container terminal in a real `TerminalRuntime`, as the backend holds it. */
export function recordedTerminal(options: {
  containerId: string;
  dataDir: string;
  cols: number;
  rows: number;
  /** Off, the backend keeps no screen, as with the user's retention setting off. */
  history?: boolean;
}) {
  const { containerId, dataDir, cols, rows } = options;
  const terminals = new TerminalRuntime({ outputRetentionMs: 60_000 });
  terminals.history.configureRetention({ enabled: options.history ?? true });
  terminals.rememberSession("tab", { kind: "container", containerId, cols, rows });
  terminals.history.configure({
    sessionId: "tab",
    dataDir,
    stableIdentity: "tab",
    cols,
    rows,
  });
  terminals.registerProcess("tab", { kill: () => undefined } as unknown as PtyProcess);
  return {
    terminals,
    /** Prints `text` and waits until the screen shows it. */
    print: async (text: string) => {
      terminals.emitOutput("tab", text, () => undefined);
      await terminals.history.settled();
    },
    dispose: async () => {
      terminals.shutdown();
      await terminals.history.settled();
    },
  };
}
