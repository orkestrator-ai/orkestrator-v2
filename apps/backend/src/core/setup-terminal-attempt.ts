/**
 * One run of an environment's setup commands in its setup terminal.
 *
 * The setup command ends in `exec <shell> -l`, so the terminal stays open at a
 * prompt after the commands finish, and the result is read from OSC markers in
 * its output rather than from the process exiting.
 */
import { stripVTControlCharacters } from "node:util";
import {
  SETUP_DONE_OSC_SEQUENCE,
  SETUP_FAILED_OSC_SEQUENCE,
  SETUP_FAILURE_REASONS,
  type SetupFailureReason,
  setupFailureReasonOscSequence,
} from "./containers/index.js";
import { SETUP_TERMINAL_STILL_RUNNING_MESSAGE } from "./commands/index.js";
import type { PtyProcess } from "./pty.js";
import type { TerminalRuntime } from "./terminals/index.js";

const REASON_MARKERS = SETUP_FAILURE_REASONS.map((reason) => ({
  reason,
  sequence: setupFailureReasonOscSequence(reason),
}));

export interface FailedSetupCommand {
  /** Safe for logs, even if a project printed a forged marker. */
  label: string;
  exitCode: number;
  /** Only for the owning setup terminal. Never log or persist on the environment. */
  command: string;
}

// Never copy an argument, assignment or arbitrary executable from a project
// into logs. The one-based position identifies even an unknown command.
function commandLabel(field: string, step: number, command: string): string {
  const tool =
    /^(bun|npm|pnpm|yarn|mise|git|node|cargo|make|pip|python3?|bash|sh|zsh|exit|false)(?: (install|ci|run|build|test|sync))?(?=\s|$)/.exec(
      command.trim(),
    )?.[0];
  return `${field} #${step}${tool ? ` (${tool})` : ""}`;
}

/** `Command:` or `Root command:` followed by the colour the script prints the command in. */
const CONTAINER_HEADING = /(Root command|Command): \u001b\[0;32m/g;
const MAX_CONTAINER_LINE_CHARS = 4096;

export interface SetupCompletionTracker {
  failedCommand: () => FailedSetupCommand | undefined;
  completion: Promise<boolean>;
  /** The reason the setup script printed before it failed, if it named one. */
  failureReason: () => SetupFailureReason | undefined;
  onData: (data: string) => void;
  /** The terminal's process exited; `exitCode` when the PTY reported one. */
  onExit: (exitCode?: number) => void;
}

export function createSetupCompletionTracker(
  localCommands?: readonly string[],
): SetupCompletionTracker {
  let step = 0;
  let exitCode: number | undefined;
  let containerField = "setupContainer";
  let containerCommand = "";
  let line = "";
  let legacyExit: number | undefined;
  let legacyFailure = false;
  // Images already in use print their step and, on failure, a pair of
  // diagnostic lines followed by a misleading successful script exit. A step
  // heading follows its predecessor's output directly, so a command that
  // printed no final newline leaves the next heading mid-line: look for the
  // last heading anywhere in the line. Keep only a bounded tail per line, even
  // for a tool printing without newlines; the heading ends its line.
  function readContainerLines(data: string) {
    const lines = data.split("\n");
    for (let i = 0; i < lines.length; i++) {
      line = (line + lines[i]!).slice(-MAX_CONTAINER_LINE_CHARS);
      if (i === lines.length - 1) break;
      const raw = line;
      line = "";
      let heading: RegExpExecArray | null = null;
      for (const match of raw.matchAll(CONTAINER_HEADING)) heading = match;
      if (heading) {
        const commandText = stripVTControlCharacters(raw.slice(heading.index + heading[0].length))
          .trim()
          .slice(0, 1024);
        const field = heading[1] === "Root command" ? "root" : "setupContainer";
        step = field === containerField ? step + 1 : 1;
        containerField = field;
        containerCommand = commandText;
        // A later step ran, so the failure text belonged to a step's output.
        clearLegacyFailure();
        legacyExit = undefined;
        continue;
      }
      const text = stripVTControlCharacters(raw).trim();
      if (text === "Container setup completed successfully!") {
        clearLegacyFailure();
      } else if (legacyExit && text === "=== Workspace Setup Failed ===") {
        legacyFailure = true;
        exitCode = legacyExit;
      }
      legacyExit =
        Number(/^Container setup exited with code (\d{1,3})$/.exec(text)?.[1]) || undefined;
    }
  }
  function clearLegacyFailure() {
    if (!legacyFailure) return;
    legacyFailure = false;
    exitCode = undefined;
  }
  let settled = false;
  let exitedBeforeResult = false;
  let reason: SetupFailureReason | undefined;
  let resolveCompletion!: (success: boolean) => void;
  let rejectCompletion!: (error: Error) => void;
  const completion = new Promise<boolean>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  const finish = (success: boolean) => {
    if (settled) return;
    settled = true;
    resolveCompletion(success);
  };

  // PTY reads are not guaranteed to align to write boundaries, so a marker can
  // arrive split across two `onData` chunks. Keep a small rolling tail of the
  // previous chunk (one byte short of the longest marker) and prepend it
  // before matching so a split marker is still detected.
  const markerTailLength =
    Math.max(
      48, // setup_step and setup_exit include a bounded decimal number
      SETUP_DONE_OSC_SEQUENCE.length,
      SETUP_FAILED_OSC_SEQUENCE.length,
      ...REASON_MARKERS.map((marker) => marker.sequence.length),
    ) - 1;
  let pending = "";

  return {
    completion,
    failureReason: () => reason,
    failedCommand: () => {
      if (!exitCode) return undefined;
      if (exitedBeforeResult && step === 0) {
        // The shell ended before running a single step: it could not parse or
        // start the setup program at all.
        return { label: "setup shell (exited before running a step)", command: "", exitCode };
      }
      const command = localCommands ? localCommands[step - 1] : containerCommand;
      if (!command)
        return {
          label: reason ?? (localCommands ? "setup shell" : "workspace-setup.sh"),
          command: "",
          exitCode,
        };
      return {
        label: commandLabel(localCommands ? "setupLocal" : containerField, step, command),
        command,
        exitCode,
      };
    },
    onData: (data) => {
      if (settled) return;
      if (!localCommands) readContainerLines(data);
      const combined = `${pending}${data}`;
      // The script prints its reason before it exits, so the reason is read
      // first: both markers can arrive in the same chunk.
      for (const marker of combined.matchAll(/\u001b\]9999;setup_(step|exit)=(\d{1,7})\u0007/g)) {
        if (marker[1] === "step") {
          if (localCommands) step = Number(marker[2]);
        } else exitCode = Number(marker[2]);
      }
      reason =
        REASON_MARKERS.find((marker) => combined.includes(marker.sequence))?.reason ?? reason;
      if (combined.includes(SETUP_DONE_OSC_SEQUENCE)) {
        finish(!legacyFailure);
      } else if (combined.includes(SETUP_FAILED_OSC_SEQUENCE)) {
        finish(false);
      }
      pending = markerTailLength > 0 ? combined.slice(-markerTailLength) : "";
    },
    onExit: (code) => {
      if (settled) return;
      settled = true;
      // No completion marker arrived. Keep the shell's own status, so the
      // failure still names an exit code (a shell that could not parse the
      // setup program exits before printing any marker).
      if (!exitCode && typeof code === "number" && code !== 0) {
        exitCode = code;
        exitedBeforeResult = true;
      }
      rejectCompletion(
        new Error(
          `Setup terminal exited before reporting completion${exitedBeforeResult ? ` (exit code ${code})` : ""}`,
        ),
      );
    },
  };
}

/**
 * PTYs a setup retry has taken over. Their exit, however late, belongs to a
 * finished run: `spawnTerminalProcess` must not complete the session's history
 * or unregister it, because by then they may describe the replacement run,
 * even one still in its preflight with nothing registered yet.
 */
const retiredSetupTerminals = new WeakSet<PtyProcess>();

export function isRetiredSetupTerminal(process: PtyProcess): boolean {
  return retiredSetupTerminals.has(process);
}

/** The previous run's process tree survived termination; nothing was replaced. */
export class SetupTerminalStillRunningError extends Error {
  constructor() {
    super(SETUP_TERMINAL_STILL_RUNNING_MESSAGE);
    this.name = "SetupTerminalStillRunningError";
  }
}

export type SetupTerminalRetirementRuntime = Pick<
  TerminalRuntime,
  | "process"
  | "cleanupSession"
  | "history"
  | "takeContainerShell"
  | "recordContainerShell"
  | "closeContainerShellAndWait"
>;

/**
 * Ends the terminal a previous setup run left open, so a new run gets its own.
 *
 * Only called once no setup run is in flight, so a terminal still registered
 * here belongs to a finished run: its commands are done and it is sitting at
 * the prompt `exec <shell> -l` left. Reusing it would run nothing, attach no
 * completion tracker and leave the new run waiting forever.
 *
 * The retirement owns the old run's teardown: it completes its history and
 * unregisters it, and the old PTY's own exit handler leaves the session alone
 * (`isRetiredSetupTerminal`). A container setup terminal's in-container shell,
 * which outlives its host `docker exec` client, is ended and waited for too.
 *
 * Throws `SetupTerminalStillRunningError`, keeping the old terminal and its
 * shell record registered, when its process tree did not exit: starting a new
 * run then would let two setups write to the same workspace and lose the
 * handle that can still end the first. Returns whether a terminal was ended.
 */
export async function retireFinishedSetupTerminal(
  sessionId: string,
  terminals: SetupTerminalRetirementRuntime,
): Promise<boolean> {
  const stale = terminals.process(sessionId);
  if (!stale) return false;
  const shell = terminals.takeContainerShell(sessionId);
  retiredSetupTerminals.add(stale);
  const exited = await Promise.resolve()
    .then(() => stale.terminate())
    .then(
      (result) => result === true,
      () => false,
    );
  if (!exited) {
    retiredSetupTerminals.delete(stale);
    if (shell) terminals.recordContainerShell(sessionId, shell);
    throw new SetupTerminalStillRunningError();
  }
  await terminals.history.complete(sessionId).catch(() => undefined);
  if (terminals.process(sessionId) === stale) terminals.cleanupSession(sessionId);
  if (shell) await terminals.closeContainerShellAndWait(shell);
  return true;
}
