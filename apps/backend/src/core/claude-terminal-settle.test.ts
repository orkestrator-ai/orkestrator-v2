import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledPinnedClaudeCli } from "../../tests/bundled-claude-cli.js";
import {
  CLAUDE_RECORDINGS,
  recordedTerminal,
  type ClaudeRecording,
} from "../../tests/claude-refused-prompt-recordings.js";
import {
  CLAUDE_SIGN_IN_NOTICES,
  CLAUDE_SIGN_IN_NOTICE_QUIET_MS,
  CLAUDE_STATE_SETTLE_SCRIPT,
  SignInNoticeWatch,
  claudeStateSettleCommand,
  containsSignInNotice,
  normalizeTerminalText,
  refusedAtPrompt,
  terminalOutputMarks,
  type ClaudeTerminalScreens,
} from "./claude-terminal-settle.js";

/**
 * The bytes the pinned CLI (2.1.319) wrote to its PTY for the notice, recorded
 * on 2026-11-16 against a loopback fake API: a colour, the text with real
 * spaces, then a carriage return and a cursor move to the next row.
 */
const RECORDED_NOTICE =
  "\x1b[38;5;246m  ⎿  \x1b[38;5;211mNot logged in · Please run /login\r\x1b[2B\x1b[38;5;246m✻\x1b[3GCooked for 2m 59s";

describe("sign-in notice matching", () => {
  test("matches the notice as the CLI renders it", () => {
    expect(containsSignInNotice(normalizeTerminalText(RECORDED_NOTICE))).toBe(true);
  });

  test("matches cursor moves for spaces, a wrapped line and the other notice", () => {
    expect(
      containsSignInNotice(
        normalizeTerminalText("Not\x1b[1Clogged\x1b[1Cin\x1b[1C·\x1b[1CPlease run\r\n /login"),
      ),
    ).toBe(true);
    expect(
      containsSignInNotice(
        normalizeTerminalText(
          "\x1b]8;;https://x\x07Authentication required · Sign in again to continue\x1b]8;;\x07",
        ),
      ),
    ).toBe(true);
  });

  test("does not match other refusals or a partial notice", () => {
    for (const text of [
      "Invalid API key · Fix external API key",
      "Not logged in. Environment-management endpoints require the operator OAuth session",
      "Not logged in · Please run",
      "401 invalid x-api-key · Retrying in 2s · attempt 4/10",
    ]) {
      expect(containsSignInNotice(normalizeTerminalText(text))).toBe(false);
    }
  });
});

/** A container's terminals with appendable output, revisioned as `TerminalRuntime` does. */
function fakeScreens() {
  const sessions = new Map<string, Array<{ revision: number; text: string }>>();
  const screens: ClaudeTerminalScreens = {
    containerSessionIds: () => Array.from(sessions.keys()),
    outputRevision: (id) => sessions.get(id)?.at(-1)?.revision ?? 0,
    retainedOutputDeltas: (id) => sessions.get(id) ?? [],
    screen: () => undefined,
  };
  return {
    screens,
    open: (id: string) => sessions.set(id, []),
    print: (id: string, text: string) => {
      const deltas = sessions.get(id)!;
      deltas.push({ revision: (deltas.at(-1)?.revision ?? 0) + 1, text });
    },
  };
}

describe("SignInNoticeWatch", () => {
  test("a static permission dialog after a notice invalidates refusal evidence", () => {
    const t = fakeScreens();
    t.open("a");
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(t.screens, "c"), 0);
    t.print("a", "Not logged in · Please run /login");
    expect(watch.refused(t.screens, "c", 1000)).toBe(false);
    t.print("a", "Allow Bash to execute this command? Yes / No");
    expect(watch.refused(t.screens, "c", 2000)).toBe(false);
    expect(watch.refused(t.screens, "c", 6000)).toBe(false);
  });

  test("settles only once the terminal has been quiet after the notice", () => {
    const t = fakeScreens();
    t.open("a");
    t.print("a", "❯ prompt\r\n");
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(t.screens, "c"), 0);
    t.print("a", "\x1b[38;5;211mNot logged in · Pl");
    t.print("a", "ease run /login\r\n");
    expect(watch.refused(t.screens, "c", 1_000)).toBe(false);
    // The prompt box redraws after the notice; quiet counts from the last output.
    t.print("a", "✻ Brewed for 0s · done 3:05 AM\r\n❯ " + "─".repeat(200) + "⏵⏵ bypass permis");
    expect(watch.refused(t.screens, "c", 1500)).toBe(false);
    t.print("a", "sions on (shift+tab to cycle) Not logged in · Run /login");
    expect(watch.refused(t.screens, "c", 2_000)).toBe(false);
    expect(watch.refused(t.screens, "c", 2_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS - 1)).toBe(false);
    expect(watch.refused(t.screens, "c", 2_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS)).toBe(true);
  });

  test("a terminal that keeps printing, as a running turn's spinner does, never settles", () => {
    const t = fakeScreens();
    t.open("a");
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(t.screens, "c"), 0);
    t.print("a", "Not logged in · Please run /login");
    for (let now = 1_000; now <= 30_000; now += 1_000) {
      t.print("a", "✻ Working…");
      expect(watch.refused(t.screens, "c", now)).toBe(false);
    }
  });

  test("a notice printed before the marks belongs to an earlier prompt", () => {
    const t = fakeScreens();
    t.open("a");
    t.print("a", "Not logged in · Please run /login\r\n");
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(t.screens, "c"), 0);
    t.print("a", "❯ next prompt\r\n");
    expect(watch.refused(t.screens, "c", 1_000)).toBe(false);
    expect(watch.refused(t.screens, "c", 60_000)).toBe(false);
  });

  test("a terminal opened after the marks is read from its start", () => {
    const t = fakeScreens();
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(t.screens, "c"), 0);
    t.open("late");
    t.print("late", "Not logged in · Please run /login");
    expect(watch.refused(t.screens, "c", 1_000)).toBe(false);
    expect(watch.refused(t.screens, "c", 1_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS)).toBe(true);
  });
});

describe("SignInNoticeWatch on what Claude Code 2.1.354 really prints", () => {
  let dataDir: string;
  let dispose: (() => Promise<void>) | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "ork-notice-screen-"));
  });
  afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Replays a recording up to its last turn, then answers whether that turn settles. */
  async function lastTurnRefused(
    recording: ClaudeRecording,
    {
      history = true,
      edit = (turn: string) => turn,
      after = "",
    }: { history?: boolean; edit?: (turn: string) => string; after?: string } = {},
  ): Promise<boolean> {
    const { cols, rows, boot, turns } = recording;
    const tab = recordedTerminal({ containerId: "c", dataDir, cols, rows, history });
    dispose = tab.dispose;
    await tab.print(boot + turns.slice(0, -1).join(""));
    const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(tab.terminals, "c"), 0);
    await tab.print(edit(turns.at(-1)!));
    if (after) await tab.print(after);
    expect(watch.refused(tab.terminals, "c", 1_000)).toBe(false);
    expect(watch.refused(tab.terminals, "c", 1_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS - 1)).toBe(
      false,
    );
    return watch.refused(tab.terminals, "c", 1_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS);
  }

  const {
    refused,
    refusedNarrow,
    refusedFullScreen,
    permissionDialog,
    question,
    running,
    answeredWithNotice,
  } = CLAUDE_RECORDINGS;
  const HINT = "nce fixed, send a message";

  /** A turn's frame up to the idle window title, without the next prompt typed after it. */
  const IDLE_TITLE = "\x1b]0;✳ Claude Code\x07";
  const untilIdle = (turn: string) => turn.slice(0, turn.indexOf(IDLE_TITLE) + IDLE_TITLE.length);

  test("a refused prompt settles, first or later, wide or narrow, with or without a screen", async () => {
    expect(refused.turns.every((turn) => turn.includes(HINT))).toBe(true);
    for (const recording of [refused, refusedNarrow]) {
      const first = { ...recording, turns: recording.turns.slice(0, 1) };
      expect(first.turns[0]).toContain(IDLE_TITLE);
      // The screen settles it even with the next prompt typed already.
      expect(await lastTurnRefused(first)).toBe(true);
      await dispose!();
      expect(await lastTurnRefused(first, { edit: untilIdle, history: false })).toBe(true);
      await dispose!();
      for (const history of [true, false]) {
        expect(await lastTurnRefused(recording, { history })).toBe(true);
        await dispose!();
      }
    }
  });

  test("a refused prompt settles when the transcript fills the screen", async () => {
    for (const history of [true, false]) {
      expect(await lastTurnRefused(refusedFullScreen, { history })).toBe(true);
      await dispose!();
    }
  });

  test("with no screen kept, a frame split between two checks still settles", async () => {
    for (const recording of [refused, refusedNarrow]) {
      const { cols, rows, boot, turns } = recording;
      const turn = turns.at(-1)!;
      const inverseO = turn.indexOf("\x1b[7mO") + "\x1b[7mO".length;
      const splits = [
        turn.indexOf("logged in"),
        turn.indexOf("\x1b[7mO") + 2,
        inverseO,
        inverseO + 2,
        turn.indexOf(HINT) + 5,
        turn.indexOf(HINT) + HINT.length + 3,
      ];
      for (const split of splits) {
        const tab = recordedTerminal({ containerId: "c", dataDir, cols, rows, history: false });
        dispose = tab.dispose;
        await tab.print(boot + turns.slice(0, -1).join(""));
        const watch = new SignInNoticeWatch(3, 0, terminalOutputMarks(tab.terminals, "c"), 0);
        await tab.print(turn.slice(0, split));
        expect(watch.refused(tab.terminals, "c", 1_000)).toBe(false);
        await tab.print(turn.slice(split));
        expect(watch.refused(tab.terminals, "c", 2_000)).toBe(false);
        expect(watch.refused(tab.terminals, "c", 2_000 + CLAUDE_SIGN_IN_NOTICE_QUIET_MS)).toBe(
          true,
        );
        await dispose!();
      }
    }
  });

  test("with no screen kept, a hint drawn past an unchanged ❯ still settles", async () => {
    // What the same CLI prints when it refuses before its first spinner frame, by width.
    const footers = [
      ["47", " · ← for agents"],
      ["47", " · ← for a…"],
      ["26", " · ← for agents"],
      ["26", " ·"],
    ];
    for (const [column, footer] of footers) {
      const edit = (turn: string) =>
        turn
          .replace("\r\x1b[3B❯\u00a0\x1b[7mO", "\r\x1b[2C\x1b[3B\x1b[39m\x1b[7mO")
          .replace(
            "\x1b[27C\x1b[2B\x1b[22m\x1b[38;5;248m(shift+tab \x1b[40Go cycle)",
            `\x1b[${column}C\x1b[2B\x1b[22m\x1b[38;5;248m${footer}`,
          );
      const edited = edit(refusedNarrow.turns.at(-1)!);
      expect(edited).toContain("\x1b[2C\x1b[3B\x1b[39m\x1b[7mO");
      expect(edited).toContain(footer!);
      expect(await lastTurnRefused(refusedNarrow, { edit, history: false })).toBe(true);
      await dispose!();
    }
  });

  test("with no screen kept, typed text or another footer still revokes the notice", async () => {
    for (const edit of [
      // The hint's words as the user would type them: not dim.
      (turn: string) => turn.replace(`\x1b[2m${HINT}`, HINT),
      // The same letters as the footer, in another place.
      (turn: string) => turn.replace("\x1b[40Go cycle)", "\x1b[41Go cycle)"),
      (turn: string) => turn.replace("(shift+tab ", "(allow it? "),
      (turn: string) => `${turn}\x1b[H\r\x1b[12B● Working on it`,
    ]) {
      expect(edit(refusedNarrow.turns.at(-1)!)).not.toBe(refusedNarrow.turns.at(-1));
      expect(await lastTurnRefused(refusedNarrow, { edit, history: false })).toBe(false);
      await dispose!();
    }
  });

  test("it settles whatever the prompt box hint says, even with no screen kept", async () => {
    const edit = (turn: string) => turn.replace(HINT, "ther words in a later version");
    expect(await lastTurnRefused(refused, { edit })).toBe(true);
    await dispose!();
    expect(await lastTurnRefused(refused, { history: false })).toBe(true);
    await dispose!();
    expect(await lastTurnRefused(refused, { edit, history: false })).toBe(true);
  });

  test("a hint line a later version adds around the prompt box does not matter", async () => {
    // Row 36 is just above the prompt box, row 40 below its footer.
    const hint = "\x1b7\x1b[36;3HRun /login to continue\x1b[40;3HNew here? Try /help\x1b8";
    expect(await lastTurnRefused(refused, { after: hint })).toBe(true);
  });

  test("a prompt the user has started typing does not hold the refused one open", async () => {
    expect(await lastTurnRefused(refused, { after: "\x1b[38;3Hnext\x1b[K" })).toBe(true);
  });

  test("a dialog that waits on the user after a quoted notice stays working", async () => {
    for (const recording of [permissionDialog, question]) {
      for (const history of [true, false]) {
        expect(await lastTurnRefused(recording, { history })).toBe(false);
        await dispose!();
        // The same dialog after the CLI's own notice row, as a tool's result would show it.
        const asResultRow = (turn: string) => turn.replace("●\x1b[3G", "⎿\x1b[3G");
        expect(asResultRow(recording.turns[0]!)).not.toBe(recording.turns[0]);
        expect(await lastTurnRefused(recording, { edit: asResultRow, history })).toBe(false);
        await dispose!();
      }
    }
  });

  test("a turn that quoted the notice and works on, or answers with it, stays working", async () => {
    for (const recording of [running, answeredWithNotice]) {
      expect(await lastTurnRefused(recording)).toBe(false);
      await dispose!();
    }
    // Its output stalls with the notice as a result row above the spinner.
    const edit = (turn: string) => turn.replace("●\x1b[3G", "⎿\x1b[3G");
    expect(await lastTurnRefused(running, { edit })).toBe(false);
  });

  test("a turn that went on after a notice row stays working even when it goes quiet", async () => {
    for (const row of ["● Running it", "  ● Running it", "     more of the tool's output"]) {
      expect(await lastTurnRefused(refused, { after: `\x1b7\x1b[14;1H${row}\x1b8` })).toBe(false);
      await dispose!();
    }
  });
});

describe("refusedAtPrompt", () => {
  const RULE = "─".repeat(40);
  const NOTICE = "  ⎿  Not logged in · Please run /login";
  const box = ["", RULE, "❯\u00a0", RULE, "  footer"];

  test("needs the cursor inside the prompt box", () => {
    const rows = ["❯ prompt", NOTICE, ...box];
    expect(rows.map((_, cursorRow) => refusedAtPrompt({ rows, cursorRow }))).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  test("allows the finished turn's duration line and hints after the notice", () => {
    const rows = ["❯ prompt", NOTICE, "✻ Cooked for 1s · done 3:05 AM", "  Any new hint…", ...box];
    expect(refusedAtPrompt({ rows, cursorRow: 6 })).toBe(true);
  });

  test("reads a wrapped notice and a prompt of several lines", () => {
    const rows = ["❯ prompt", "  ⎿  Not logged in · Please", "     run /login"];
    expect(
      refusedAtPrompt({ rows: [...rows, "", RULE, "❯ one", "  two", RULE], cursorRow: 6 }),
    ).toBe(true);
  });

  test("allows the notification row directly under the notice, on a full screen", () => {
    for (const text of ["Not logged in · run /login", "● high · /effort"]) {
      const rows = ["❯ prompt", NOTICE, text.padStart(RULE.length - 2), ...box.slice(1)];
      expect(refusedAtPrompt({ rows, cursorRow: 4 })).toBe(true);
    }
  });

  test("ordinary or indented output below the notice keeps the turn working", () => {
    for (const later of [
      ["  ordinary subsequent output"],
      ["     more of the tool's output", ""],
      ["", "  Running it", ""],
      ["  ● still working"],
      ["", "  ● still working"],
      ["  ⎿  $ touch /tmp/zz", ""],
      ["✢", ""],
    ]) {
      const rows = ["❯ prompt", NOTICE, ...later, ...box.slice(1)];
      expect(refusedAtPrompt({ rows, cursorRow: later.length + 3 })).toBe(false);
    }
  });

  test("ignores a notice that belongs to an earlier prompt or is quoted", () => {
    for (const transcript of [
      ["❯ prompt", NOTICE, "❯ next prompt"],
      ["❯ prompt", NOTICE, "⏺ Working on it"],
      ["❯ prompt", NOTICE, "", "✻ Working… (3s · esc to interrupt)"],
      ["❯ prompt", NOTICE, "", "✻ Fixing authentication bug… (3s · esc to interrupt)"],
      ["❯ prompt", NOTICE, "", "✻ Waiting for 30s… (3s · esc to interrupt)"],
      ["❯ prompt", "● Not logged in · Please run /login"],
      ["❯ prompt", "  ⎿  $ echo 'Not logged in · Please run /login'"],
      ["❯ prompt"],
    ]) {
      expect(
        refusedAtPrompt({ rows: [...transcript, ...box], cursorRow: transcript.length + 2 }),
      ).toBe(false);
    }
  });
});

describe("claudeStateSettleCommand", () => {
  test("passes only the observed numbers and the target word in argv", () => {
    const { command, args, options } = claudeStateSettleCommand(
      "abc",
      { revision: 7, completions: 2 },
      "failed",
    );
    expect(command).toBe("docker");
    expect(args).toEqual([
      "exec",
      "abc",
      "sh",
      "-c",
      CLAUDE_STATE_SETTLE_SCRIPT,
      "sh",
      "7",
      "2",
      "failed",
    ]);
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(() =>
      claudeStateSettleCommand("abc", { revision: -1, completions: 0 }, "idle"),
    ).toThrow();
    expect(() =>
      claudeStateSettleCommand("abc", { revision: 1.5, completions: 0 }, "idle"),
    ).toThrow();
  });
});

const hasFlock = spawnSync("sh", ["-c", "command -v flock"]).status === 0;
const HOOK = join(import.meta.dir, "../../../../docker/orkestrator-state-signal.sh");

describe.skipIf(!hasFlock)("the settle script against the hook's own files", () => {
  let dir: string;
  let stateFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ork-settle-"));
    stateFile = join(dir, "state");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const env = () => ({
    ...process.env,
    ORKESTRATOR_STATE_FILE: stateFile,
    ORKESTRATOR_STATE_SIGNAL_CONFIG: join(dir, "absent"),
  });
  const hook = (state: string) =>
    expect(spawnSync("sh", [HOOK, state], { env: env() }).status).toBe(0);
  const settle = (...args: string[]) => {
    const result = spawnSync("sh", ["-c", CLAUDE_STATE_SETTLE_SCRIPT, "sh", ...args], {
      env: env(),
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const snapshot = () => readFileSync(`${stateFile}-snapshot`, "utf8").trim();

  test("rewrites exactly the observed working snapshot, and the hooks carry on from it", () => {
    hook("working");
    hook("failed");
    hook("working");
    expect(snapshot()).toBe("working 3 0");
    expect(settle("3", "0", "failed")).toBe("settled");
    expect(snapshot()).toBe("failed 4 0");
    expect(readFileSync(stateFile, "utf8").trim()).toBe("idle");
    // A second settle of the same observation finds it moved on.
    expect(settle("3", "0", "failed")).toBe("");
    hook("working");
    hook("waiting");
    expect(snapshot()).toBe("waiting 6 1");
  });

  test("an idle settle keeps the completion count", () => {
    hook("working");
    hook("waiting");
    hook("working");
    expect(settle("3", "1", "idle")).toBe("settled");
    expect(snapshot()).toBe("idle 4 1");
    hook("working");
    expect(snapshot()).toBe("working 5 1");
  });

  test("a snapshot that moved on, or a malformed request, writes nothing", () => {
    expect(settle("1", "0", "failed")).toBe("");
    expect(existsSync(`${stateFile}-snapshot`)).toBe(false);
    hook("working");
    hook("working");
    for (const args of [
      ["1", "0", "failed"],
      ["2", "1", "failed"],
      ["2", "0", "waiting"],
      ["2", "", "failed"],
      ["2;rm", "0", "failed"],
    ]) {
      expect(settle(...args)).toBe("");
    }
    expect(snapshot()).toBe("working 2 0");
    hook("waiting");
    expect(settle("3", "1", "idle")).toBe("");
    expect(snapshot()).toBe("waiting 3 1");
  });
});

/** Streams the file so a 300 MB binary is never held whole; a match may span chunks. */
async function fileContainsAny(path: string, needles: Buffer[]): Promise<boolean[]> {
  const found = needles.map(() => false);
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  let carry = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    const window = Buffer.concat([carry, chunk as Buffer]);
    needles.forEach((needle, index) => {
      if (!found[index] && window.includes(needle)) found[index] = true;
    });
    if (found.every(Boolean)) break;
    carry = window.subarray(Math.max(0, window.length - overlap));
  }
  return found;
}

/**
 * The notices are the CLI's own fixed text. Read them out of the CLI binary
 * the Claude bridge's Agent SDK bundles when it is the pinned build, so a CLI
 * bump that rewords them fails here instead of silently disabling the settle.
 */
const pinnedCli = bundledPinnedClaudeCli();

test.skipIf(!pinnedCli)("the pinned CLI still prints both sign-in notices", async () => {
  // Older bundles kept the JavaScript source, where the middle dot could be
  // escaped. The ahead-of-time compiled CLI stores these literals as Latin-1.
  const results = await Promise.all(
    CLAUDE_SIGN_IN_NOTICES.map(async (notice) => {
      const forms = [notice, notice.replace("·", "\\xB7"), notice.replace("·", "\\u00B7")];
      return (
        await fileContainsAny(pinnedCli!, [
          ...forms.map((form) => Buffer.from(form)),
          Buffer.from(notice, "latin1"),
        ])
      ).some(Boolean);
    }),
  );
  expect(results).toEqual(CLAUDE_SIGN_IN_NOTICES.map(() => true));
});
