import { describe, expect, mock, test } from "bun:test";
import type { TerminalStateSnapshot } from "@orkestrator/protocol/terminal-history";
import type { TerminalSeed } from "@/lib/open-environment-seed";
import { createTerminalResumeSlot, resumableCursor } from "@/lib/terminal-resume-cursor";
import { applyTerminalSeed } from "./use-terminal-open-seed";

const SNAPSHOT: TerminalStateSnapshot = {
  formatVersion: 1,
  mode: "state",
  output: "$ printf done\r\ndone\r\n",
  pendingOutput: "\u001b[",
  generation: 3,
  revision: 17,
  historyId: "h1",
  incarnation: "i1",
  cols: 80,
  rows: 24,
  earliestSequence: 0,
  latestSequence: 9,
  historyTruncated: true,
  historyGap: false,
  completed: false,
};

const SEED: TerminalSeed = {
  environmentId: "env-1",
  tabId: "t1",
  sessionId: "env-1:s1",
  snapshot: SNAPSHOT,
};

const decode = (data: Uint8Array) => new TextDecoder().decode(data);

describe("applyTerminalSeed", () => {
  test("replays the snapshot like the attachment would and leaves the cursor on it", async () => {
    const resume = createTerminalResumeSlot();
    const replay = mock(async (_data: Uint8Array, _metadata: unknown) => undefined);
    expect(applyTerminalSeed(SEED, resume, () => false, replay)).toBe(true);
    const [data, metadata] = replay.mock.calls[0]!;
    // Output plus the parser's carry, as `useTerminal` replays a state snapshot.
    expect(decode(data)).toBe(`${SNAPSHOT.output}${SNAPSHOT.pendingOutput}`);
    expect(metadata).toEqual({
      preserveExisting: false,
      historyTruncated: true,
      historyGap: false,
    });

    // The attachment of the same session resumes from the seed: only later output is read.
    expect(await resumableCursor(resume, "env-1:s1")).toEqual({
      sessionId: "env-1:s1",
      generation: 3,
      revision: 17,
    });
    // Another session (the stable one was replaced) takes the full snapshot.
    expect(await resumableCursor(resume, "env-1:s2")).toBeNull();
  });

  test("an attachment waiting on the cursor waits for the seed's write", async () => {
    const resume = createTerminalResumeSlot();
    let finish!: () => void;
    const written = new Promise<void>((resolve) => {
      finish = resolve;
    });
    applyTerminalSeed(
      SEED,
      resume,
      () => false,
      () => written,
    );
    const cursor = resumableCursor(resume, "env-1:s1");
    expect(resume.cursor).toBeNull();
    finish();
    expect((await cursor)?.revision).toBe(17);
  });

  test("is ignored once the buffer has output or an attachment owns the cursor", () => {
    const replay = mock(async () => undefined);
    const owned = createTerminalResumeSlot();
    owned.owner = Symbol();
    const kept = createTerminalResumeSlot();
    kept.cursor = { sessionId: "env-1:s1", generation: 3, revision: 2 };
    expect(applyTerminalSeed(SEED, owned, () => false, replay)).toBe(false);
    expect(applyTerminalSeed(SEED, kept, () => false, replay)).toBe(false);
    expect(applyTerminalSeed(SEED, createTerminalResumeSlot(), () => true, replay)).toBe(false);
    expect(replay).not.toHaveBeenCalled();
  });

  test("an attachment that claims the cursor during the write keeps its own", async () => {
    const resume = createTerminalResumeSlot();
    let finish!: () => void;
    applyTerminalSeed(
      SEED,
      resume,
      () => false,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    resume.owner = Symbol("attachment");
    finish();
    await resume.settled;
    expect(resume.cursor).toBeNull();
  });

  test("a failed write leaves no cursor and does not reject the slot", async () => {
    const resume = createTerminalResumeSlot();
    applyTerminalSeed(
      SEED,
      resume,
      () => false,
      () => Promise.reject(new Error("parser")),
    );
    await resume.settled;
    expect(resume.cursor).toBeNull();
  });
});
