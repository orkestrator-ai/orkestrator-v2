/**
 * Where a terminal tab's xterm.js buffer stands in its backend output stream
 * (ui-performance 3001, NV-1 step 2).
 *
 * The xterm instance outlives the component that attaches it to a session:
 * an environment switch unmounts every terminal of the environment left
 * behind, while `terminalPortalStore` keeps their xterm instances. The slot
 * lives beside the xterm instance in that store, so the next attachment can
 * ask the backend for only the output after `revision` (the delta path of
 * `useTerminal`'s reconciliation) instead of a full state snapshot that
 * resets the screen, replays it and scrolls to the bottom.
 *
 * The cursor describes the buffer exactly or not at all:
 *
 * - it is written only after the bytes up to `revision` have been parsed into
 *   that xterm, and cleared while a replay is replacing the buffer and in
 *   every degraded state (a failed snapshot, a rejected parser write);
 * - `settled` resolves once every write the previous attachment started has
 *   reached the buffer, so a new attachment never reads a cursor that is
 *   still moving;
 * - a backend that no longer holds the output after `revision` answers the
 *   delta request with a full snapshot, which replaces the buffer as before.
 *   A kept cursor therefore never hides a gap (invariant 5).
 */
export interface TerminalOutputCursor {
  /** The backend session whose stream the revision belongs to. */
  sessionId: string;
  generation: number;
  revision: number;
}

export interface TerminalResumeSlot {
  cursor: TerminalOutputCursor | null;
  settled: Promise<void>;
  /** The attachment allowed to update the cursor after the handoff wait. */
  owner?: symbol;
}

export function createTerminalResumeSlot(): TerminalResumeSlot {
  return { cursor: null, settled: Promise.resolve() };
}

/** How long a new attachment waits for the previous one's writes before ignoring the cursor. */
export const TERMINAL_RESUME_SETTLE_TIMEOUT_MS = 2_000;

/**
 * The cursor a new attachment of `sessionId` may resume from: once the previous
 * attachment's writes have settled, its cursor if it names this session.
 * `null` when there is none, it names another session, or the writes did not
 * settle in time (the full snapshot is then the safe path).
 */
export async function resumableCursor(
  slot: TerminalResumeSlot,
  sessionId: string,
  timeoutMs = TERMINAL_RESUME_SETTLE_TIMEOUT_MS,
): Promise<TerminalOutputCursor | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
  });
  try {
    const settled = slot.settled.then(
      () => false,
      () => false,
    );
    const expired = await Promise.race([settled, timedOut]);
    if (expired) return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  const cursor = slot.cursor;
  return cursor && cursor.sessionId === sessionId ? cursor : null;
}
