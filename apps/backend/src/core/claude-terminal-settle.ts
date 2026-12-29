import { runCommand } from "./shell.js";

/**
 * Settling a container terminal Claude turn that no hook will ever end
 * (#2315).
 *
 * Terminal Claude reports its state only through the hooks the image installs
 * (`UserPromptSubmit` writes `working`, `Stop` and `StopFailure` end the turn).
 * Two ends have no hook:
 *
 * - After a refused login the CLI considers itself signed out and answers the
 *   next prompt "Not logged in · Please run /login" locally, with no model
 *   request and no `Stop` or `StopFailure`.
 * - The tab running Claude is closed mid-turn: the shell and Claude are ended,
 *   and nothing writes the state file again.
 *
 * Either way `/tmp/.claude-state` keeps `working`. The poll settles it by
 * rewriting the snapshot itself, compare-and-set against the exact `working`
 * snapshot it observed, so a prompt submitted meanwhile is never overwritten.
 * The rewrite bumps the revision like a hook, which keeps the result durable
 * across tab closes and backend restarts, and the ordinary read then persists
 * it and rings (or deliberately does not ring) the bell.
 */

/**
 * The notices the pinned CLI prints, as an API-error row, for a prompt it
 * refuses locally because it has no usable credential. Fixed CLI text: a
 * wording change silently disables the check, so the canary test in
 * `claude-terminal-settle.test.ts` reads them out of the pinned CLI binary.
 */
export const CLAUDE_SIGN_IN_NOTICES = [
  "Not logged in · Please run /login",
  "Authentication required · Sign in again to continue",
] as const;

/**
 * How long a terminal must print nothing after the notice before its turn is
 * settled. A running turn animates its spinner several times a second, but a
 * permission dialog or a question can be still for hours, so quiet alone is
 * never enough: see {@link refusedAtPrompt} and {@link onlyPromptRedraw}.
 */
export const CLAUDE_SIGN_IN_NOTICE_QUIET_MS = 3_000;
/** Cadence of the in-memory output check while a turn reads `working`. */
export const CLAUDE_SIGN_IN_NOTICE_CHECK_MS = 1_000;
export const CLAUDE_STATE_SETTLE_TIMEOUT_MS = 5_000;

/** Raw output kept while no notice was printed, so one split across chunks still matches. */
const NOTICE_SPLIT_CHARS = 1_024;
/** Raw output kept after a notice. A prompt box redraw is far shorter; more is a turn that went on. */
const AFTER_NOTICE_CHARS = 16 * 1_024;

/** What a terminal does not show as a character: escape sequences, control characters, whitespace. */
const INVISIBLE = new RegExp(
  [
    // OSC (title, hyperlinks), terminated by BEL or ST.
    "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)?",
    // CSI, including private and intermediate bytes.
    "\\x1b\\[[0-?]*[ -/]*[@-~]",
    // Remaining two- and three-byte escapes (charset selection, save/restore cursor).
    "\\x1b[ -/]*[0-~]",
    "[\\s\\x00-\\x1f\\x7f]",
  ].join("|"),
  "g",
);

/**
 * Terminal output reduced to its visible letters: escape sequences, control
 * characters and whitespace removed, A-Z lower-cased. The CLI's renderer may
 * move the cursor instead of printing spaces and wrap a line anywhere, so the
 * notice is matched without either.
 */
export function normalizeTerminalText(text: string): string {
  return text.replace(INVISIBLE, "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** The raw text that follows the first `count` characters {@link normalizeTerminalText} keeps. */
function rawAfter(text: string, count: number): string {
  let kept = 0;
  let from = 0;
  for (const match of text.matchAll(INVISIBLE)) {
    if (kept + match.index - from >= count) break;
    kept += match.index - from;
    from = match.index + match[0].length;
  }
  return text.slice(from + count - kept);
}

const NORMALIZED_NOTICES = CLAUDE_SIGN_IN_NOTICES.map(normalizeTerminalText);

export function containsSignInNotice(normalized: string): boolean {
  return NORMALIZED_NOTICES.some((notice) => normalized.includes(notice));
}

/** A terminal's visible rows as text, and the row its cursor is on. */
export type ClaudeScreen = { rows: readonly string[]; cursorRow: number };

/** What the watch needs from the backend's container terminals (`TerminalRuntime`). */
export interface ClaudeTerminalScreens {
  /** Live terminals whose shell runs in this container. */
  containerSessionIds(containerId: string): string[];
  /** The session's output revision; 0 or undefined before any output. */
  outputRevision(sessionId: string): number | undefined;
  /** Retained output chunks, oldest first, each with its revision. */
  retainedOutputDeltas(sessionId: string): readonly { revision: number; text: string }[];
  /** What the terminal shows as of its latest output; undefined when that is not kept. */
  screen(sessionId: string): ClaudeScreen | undefined;
}

/** The output revision of every live terminal in the container, now. */
export function terminalOutputMarks(
  screens: ClaudeTerminalScreens,
  containerId: string,
): Map<string, number> {
  const marks = new Map<string, number>();
  for (const id of screens.containerSessionIds(containerId)) {
    marks.set(id, screens.outputRevision(id) ?? 0);
  }
  return marks;
}

/** The notice as the CLI's own result row (`⎿  Not logged in …`), not text that quotes it. */
const NOTICE_ROWS = NORMALIZED_NOTICES.map((notice) => `⎿${notice}`);
/** The horizontal rules the CLI draws above and below its prompt box. */
const PROMPT_BOX_RULE = /^─{3}/;
/** The glyph that starts a message, a tool call, a submitted prompt or a spinner frame. */
const LATER_ACTIVITY = /^\s*[●⏺❯·✢✳✶✻✽*]/;
/** A finished turn's line, "✻ Cooked for 1m 2s · done 3:05 AM"; a running spinner has a "…". */
const FINISHED_TURN = /^\s*[·✢✳✶✻✽*] [^\s…]+ for \d+[dhms](?: \d+[dhms])*(?: ·[^…]*)?$/;

/**
 * Whether the rows between the notice and the prompt box show nothing the turn
 * printed. Allowed are blank rows, the finished turn's line with any hints below
 * it, and the CLI's notification row directly above the box ("Not logged in ·
 * run /login", "◐ medium · /effort"). That row is known by its place, not its
 * words: it ends two columns short of the box, and on a full screen it touches
 * the transcript. One a later version aligns differently must follow a blank row.
 */
function nothingAfterNotice(rows: readonly string[], boxWidth: number): boolean {
  let finished = false;
  for (const [index, row] of rows.entries()) {
    if (row.trim() === "") continue;
    const aboveBox = index === rows.length - 1;
    if (aboveBox && row.startsWith("  ") && row.length === boxWidth - 2) continue;
    if (FINISHED_TURN.test(row)) finished = true;
    else if (LATER_ACTIVITY.test(row)) return false;
    else if (!finished && !(aboveBox && rows[index - 1]?.trim() === "")) return false;
  }
  return true;
}

/**
 * Whether the CLI is waiting for input in its prompt box, with the notice as
 * the last thing in the transcript above it. This reads positions, not words,
 * so hints a later CLI adds around the prompt box do not matter. A permission
 * dialog or a question replaces the prompt box and takes the cursor (a
 * question even parks it on a `❯` row, but inside no box), and a turn that went
 * on after an earlier notice shows later activity or output below it.
 */
export function refusedAtPrompt({ rows, cursorRow }: ClaudeScreen): boolean {
  const isRule = (row: string) => PROMPT_BOX_RULE.test(row);
  const top = rows.slice(0, cursorRow).findLastIndex(isRule);
  if (top < 0 || isRule(rows[cursorRow] ?? "") || !rows[top + 1]?.startsWith("❯")) return false;
  if (!rows.slice(cursorRow + 1).some(isRule)) return false;
  // Joined, because a narrow terminal wraps the notice over several rows.
  const startsWithNotice = (from: number, to: number) => {
    const text = normalizeTerminalText(rows.slice(from, to).join(""));
    return NOTICE_ROWS.some((notice) => text.startsWith(notice));
  };
  for (let row = top - 1; row >= 0; row -= 1) {
    if (!rows[row]!.trimStart().startsWith("⎿") || !startsWithNotice(row, top)) continue;
    let end = row + 1;
    while (!startsWithNotice(row, end)) end += 1;
    return nothingAfterNotice(rows.slice(end, top), rows[top]!.length);
  }
  return false;
}

/** The CLI's footer while it waits for input, column by column; a narrow one drops the middle. */
const PROMPT_FOOTERS = [
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
  "  ⏵⏵ bypass permissions on · ← for agents",
];

/**
 * The hint in an empty prompt box: the cursor on its first letter, the rest dim.
 * Recognised by that styling whatever it says (2.1.354: "Once fixed, send a
 * message"); text the user typed is not dim and stays. A frame that leaves the
 * `❯` as it was moves the cursor past it instead of printing it. The groups are
 * the footer the same frame redraws two rows down: its first column and its cells.
 */
const PROMPT_BOX_HINT =
  /(?:❯\u00a0|\r\x1b\[2C(?:\x1b\[\d*B)?)(?:\x1b\[[\d;]*m)*\x1b\[7m.\x1b\[27m(?:\x1b\[[\d;]*m)*\x1b\[2m[^\x1b\r\n]*(?:\r(?:\x1b\[(\d*)C)?\x1b\[2B((?:\x1b\[[\d;]*[mGK]|[^\x00-\x1f\x7f])*))?/gu;

/**
 * Whether every cell a frame printed on the footer row shows the waiting
 * footer. The renderer skips cells that already hold the right letter, so a
 * narrow terminal gets fragments ("(shift+tab ", then "o cycle)" at column 40).
 * One too narrow for the whole footer ends it in "…".
 */
function drawsPromptFooter(firstColumn: number, cells: string): boolean {
  const drawn = Array.from(cells.matchAll(/\x1b\[([\d;]*)([mGK])|(.)/gu));
  const last = drawn.findLast(([, , , letter]) => letter !== undefined);
  return PROMPT_FOOTERS.some((footer) => {
    let column = firstColumn;
    return drawn.every((cell) => {
      const [, parameter, command, letter] = cell;
      if (command === "G") column = Number(parameter || 1) - 1;
      if (letter === undefined) return true;
      const expected = footer[column];
      column += 1;
      return letter === expected || (letter === "…" && cell === last);
    });
  });
}

/** Removes the prompt box hint and the footer drawn with it; any other text stays. */
function stripPromptBoxHint(raw: string): string {
  return raw.replace(PROMPT_BOX_HINT, (_, moved: string | undefined, footer = "") =>
    drawsPromptFooter(moved === undefined ? 0 : Number(moved || 1), footer) ? "" : footer,
  );
}

/**
 * The check on output alone, for a terminal whose screen is not kept (history
 * retention is off): nothing but known prompt-box text follows the notice.
 */
function onlyPromptRedraw(raw: string): boolean {
  return (
    normalizeTerminalText(stripPromptBoxHint(raw))
      // Prompt chrome and the CLI's completed-turn duration line.
      .replace(/[❯>─━│┃┌┐└┘╭╮╰╯⏵▶▸»]/g, "")
      .replace(/bypasspermissionson(?:\(shift\+tabtocycle\))?(?:·←foragents)?/g, "")
      .replaceAll("notloggedin·run/login", "")
      .replace(/[✻*][a-z]+for(?:[0-9]+[hms])+·done[0-9]{1,2}:[0-9]{2}(?:am|pm)/g, "") === ""
  );
}

type SessionCursor = {
  revision: number;
  /**
   * The end of the terminal's raw output. Raw, because a check can fall inside
   * an escape sequence or a styled hint, which only the next output completes.
   */
  tail: string;
  changedAt: number;
  /** The notice was printed and `tail` holds everything after it. */
  notice: boolean;
  /** The notice was printed as a result row at some point since the marks. */
  noticeRow: boolean;
};

const newCursor = (revision: number, changedAt: number): SessionCursor => ({
  revision,
  tail: "",
  changedAt,
  notice: false,
  noticeRow: false,
});

/**
 * Watches one `working` snapshot for the CLI's sign-in notice in any of the
 * container's terminals, printed after `marks` (the output each terminal had
 * when the poll last read a state that was not `working`). Content-free: it
 * keeps only a bounded tail per terminal in memory and answers a boolean.
 */
export class SignInNoticeWatch {
  private readonly cursors = new Map<string, SessionCursor>();

  constructor(
    readonly revision: number,
    readonly completions: number,
    marks: ReadonlyMap<string, number>,
    nowMs: number,
  ) {
    for (const [id, revision] of marks) {
      this.cursors.set(id, newCursor(revision, nowMs));
    }
  }

  /** Consumed positions, without carrying notice evidence to a new turn. */
  outputMarks(): Map<string, number> {
    return new Map(Array.from(this.cursors, ([id, cursor]) => [id, cursor.revision]));
  }

  /**
   * Whether a terminal printed the notice since the marks, has been quiet for
   * {@link CLAUDE_SIGN_IN_NOTICE_QUIET_MS} since its last output, and is back at
   * its prompt.
   */
  refused(screens: ClaudeTerminalScreens, containerId: string, nowMs: number): boolean {
    let refused = false;
    for (const id of screens.containerSessionIds(containerId)) {
      let cursor = this.cursors.get(id);
      if (!cursor) {
        // A terminal opened after the marks: everything it printed is new.
        cursor = newCursor(0, nowMs);
        this.cursors.set(id, cursor);
      }
      const current = screens.outputRevision(id) ?? 0;
      if (current !== cursor.revision) {
        let text = "";
        for (const delta of screens.retainedOutputDeltas(id)) {
          if (delta.revision > cursor.revision) text = (text + delta.text).slice(-64 * 1024);
        }
        const raw = cursor.tail + text;
        const normalized = normalizeTerminalText(raw);
        if (NOTICE_ROWS.some((notice) => normalized.includes(notice))) cursor.noticeRow = true;
        const noticeEnd = Math.max(
          ...NORMALIZED_NOTICES.map((notice) => {
            const at = normalized.lastIndexOf(notice);
            return at < 0 ? -1 : at + notice.length;
          }),
        );
        if (noticeEnd >= 0) cursor.notice = true;
        cursor.tail = noticeEnd >= 0 ? rawAfter(raw, noticeEnd) : raw;
        // Everything after a notice is kept, because arbitrary later text must
        // stay disqualifying; past the bound the candidate is dropped instead.
        if (cursor.tail.length > AFTER_NOTICE_CHARS) cursor.notice = false;
        if (!cursor.notice) cursor.tail = cursor.tail.slice(-NOTICE_SPLIT_CHARS);
        cursor.revision = current;
        cursor.changedAt = nowMs;
      }
      if (nowMs - cursor.changedAt < CLAUDE_SIGN_IN_NOTICE_QUIET_MS) continue;
      if (cursor.notice && onlyPromptRedraw(cursor.tail)) refused = true;
      else if (cursor.noticeRow) {
        const screen = screens.screen(id);
        if (screen && refusedAtPrompt(screen)) refused = true;
      }
    }
    return refused;
  }
}

/** The word a settle writes: `failed` for a refused prompt, `idle` for a closed tab. */
export type ClaudeStateSettleTarget = "failed" | "idle";

/** Rewrites a `working` snapshot the poll observed; true when it did. */
export type ClaudeStateSettler = (
  containerId: string,
  expected: { revision: number; completions: number },
  target: ClaudeStateSettleTarget,
) => Promise<boolean>;

/**
 * Compare-and-set over the snapshot `orkestrator-state-signal` writes, under
 * the same lock and in the same format, so a hook and a settle serialize. It
 * writes only when the snapshot is still exactly `working <revision>
 * <completions>`; it prints `settled` when it wrote and nothing otherwise,
 * and always exits 0 so a moved-on snapshot is not an error.
 * `ORKESTRATOR_STATE_FILE` overrides the path for tests, as in the hook script.
 */
export const CLAUDE_STATE_SETTLE_SCRIPT = `state_file="\${ORKESTRATOR_STATE_FILE:-/tmp/.claude-state}"
snapshot="\${state_file}-snapshot"
case "$3" in failed|idle) ;; *) exit 0 ;; esac
case "$1:$2" in *[!0-9:]*|:*|*:) exit 0 ;; esac
(
  flock -w 1 9 || exit 0
  [ -f "$snapshot" ] || exit 0
  read -r previous revision completions < "$snapshot" || exit 0
  [ "$previous $revision $completions" = "working $1 $2" ] || exit 0
  revision=$((revision + 1))
  tmp="$snapshot.settle.$$"
  trap 'rm -f "$tmp"' EXIT
  printf '%s %s %s\\n' "$3" "$revision" "$completions" > "$tmp" || exit 0
  mv -f "$tmp" "$snapshot" || exit 0
  printf 'idle\\n' > "$state_file"
  printf 'settled'
) 9>"\${snapshot}.lock"
exit 0`;

/** The `docker exec` that runs {@link CLAUDE_STATE_SETTLE_SCRIPT}; numbers only in argv. */
export function claudeStateSettleCommand(
  containerId: string,
  expected: { revision: number; completions: number },
  target: ClaudeStateSettleTarget,
): { command: string; args: string[]; options: { timeoutMs: number } } {
  for (const value of [expected.revision, expected.completions]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid state snapshot");
  }
  return {
    command: "docker",
    args: [
      "exec",
      containerId,
      "sh",
      "-c",
      CLAUDE_STATE_SETTLE_SCRIPT,
      "sh",
      String(expected.revision),
      String(expected.completions),
      target,
    ],
    options: { timeoutMs: CLAUDE_STATE_SETTLE_TIMEOUT_MS },
  };
}

/** Runs the settle in the container as the image's user, who owns the state files. */
export const dockerClaudeStateSettler: ClaudeStateSettler = async (
  containerId,
  expected,
  target,
) => {
  const { command, args, options } = claudeStateSettleCommand(containerId, expected, target);
  return (await runCommand(command, args, options)).stdout.trim() === "settled";
};

/**
 * The settler the backend builds its Claude state polls with (`index.ts`).
 * Docker-backed, so unit tests keep the polls read-only unless they inject one.
 */
export function backendClaudeStateSettler(): ClaudeStateSettler | undefined {
  return process.env.NODE_ENV === "test" ? undefined : dockerClaudeStateSettler;
}
