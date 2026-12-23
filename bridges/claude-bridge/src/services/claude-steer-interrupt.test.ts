// "Interrupt and send" for a message that is already waiting
// (`claude-steer-interrupt.ts`). The fake CLI below answers as the recorded
// one does: `test-fixtures/claude-steer-priority.json`, "two waiting, both
// withdrawn, interrupt, then the second again" and "next, withdrawn once read".
import { describe, expect, test } from "bun:test";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claudeProjectsDir } from "./claude-home.js";
import { currentWorkingDirectory } from "./session-manager-core.js";
import {
  abortSession,
  createSession,
  getSessionMessages,
  nextQueryCall,
  readSessionPreferences,
  sendPrompt,
  track,
  waitFor,
} from "./session-manager-test-harness.js";
import {
  interruptForWaitingClaudeSteer,
  readClaudeSteerReading,
  sessions,
  steerClaudeSession,
} from "./session-manager.js";
import { steerJournalMapFromPreferences } from "./session-preferences.js";

const FIRST = "7d5c79f1-a6bd-4b8e-8e94-7b291d9eaf48";
const SECOND = "0b0f7a8a-3c55-4f0e-9d0c-6d0a3f2b6a11";
const THIRD = "5a4f1b4e-7f0b-4a57-8f43-0c4b7c1f9d22";
const TEXTS: Record<string, string> = {
  [FIRST]: "first message",
  [SECOND]: "second message",
  [THIRD]: "third message",
};

/** A running turn whose CLI holds the messages it was sent until told to read them. */
async function startTurn(title: string, waiting: readonly string[]) {
  const session = createSession(title);
  track(session.id);
  const prompt = sendPrompt(session.id, "Run the tests");
  const call = await nextQueryCall();
  const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
  const promptUuid = (await input.next()).value!.uuid!;
  const sdkSessionId = crypto.randomUUID();
  call.push({
    type: "system",
    subtype: "init",
    session_id: sdkSessionId,
    capabilities: ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"],
    mcp_servers: [],
    plugins: [],
  });
  await waitFor(() => session.sdkSessionId === sdkSessionId);
  const run = String(session.latestTurnGeneration);
  /** What the CLI holds unread, and everything it was asked, in order. */
  const queued: Array<{ uuid: string; text: string }> = [];
  const log: string[] = [];
  const lifecycle = (state: string, uuid: string) =>
    call.push({ type: "command_lifecycle", command_uuid: uuid, state });
  const control = session.queryControl!;
  const push = control.pushInput!;
  Object.assign(control, {
    pushInput: (message: SDKUserMessage) => {
      const [block] = message.message.content as Array<{ text: string }>;
      const accepted = push(message);
      if (accepted === true) {
        queued.push({ uuid: message.uuid!, text: block!.text });
        log.push(`send ${block!.text}`);
      }
      return accepted;
    },
    cancelAsyncMessage: async (uuid: string) => {
      const index = queued.findIndex((message) => message.uuid === uuid);
      if (index < 0) {
        log.push("refuse");
        return false;
      }
      log.push(`take back ${queued.splice(index, 1)[0]!.text}`);
      lifecycle("cancelled", uuid);
      return true;
    },
    interrupt: async () => {
      log.push("interrupt");
      return { still_queued: [] };
    },
  });
  for (const id of waiting) {
    expect(await steerClaudeSession(session.id, TEXTS[id]!, id, run)).toBe("applied");
  }
  log.length = 0;
  const result = (uuids: string[], fields: Record<string, unknown> = {}) =>
    call.push({ type: "result", subtype: "success", user_message_uuids: uuids, ...fields });
  return {
    session,
    prompt,
    call,
    run,
    promptUuid,
    sdkSessionId,
    control,
    queued,
    log,
    lifecycle,
    result,
    /** The stopped step's result, as recorded. */
    stopped: () =>
      result([promptUuid], {
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_tools",
      }),
    /** Claude reads everything it holds, as at the end of a step. */
    readAll: () => {
      const read = queued.splice(0);
      for (const { uuid } of read) lifecycle("started", uuid);
      return read.map(({ uuid }) => uuid);
    },
    interruptFor: (id: string, expectedRunId = run) =>
      interruptForWaitingClaudeSteer(session.id, id, expectedRunId),
    reading: (id: string) => readClaudeSteerReading(session.id, id, run),
    end: async () => {
      abortSession(session.id);
      await prompt;
      call.finish();
    },
  };
}

type Turn = Awaited<ReturnType<typeof startTurn>>;

const userTexts = ({ session }: Turn) =>
  getSessionMessages(session.id)
    .filter((message) => message.role === "user")
    .map((message) => message.content);

async function writeRollout({ sdkSessionId }: Turn, records: unknown[]): Promise<void> {
  const project = join(
    claudeProjectsDir(),
    currentWorkingDirectory().replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, `${sdkSessionId}.jsonl`),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
}

describe("Interrupt and send for a waiting message", () => {
  test("stops the step, and Claude reads that message next, once", async () => {
    const turn = await startTurn("Promote", [FIRST]);
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "applied",
      reading: "waiting",
      interrupted: true,
    });
    expect(turn.log).toEqual(["take back first message", "interrupt", "send first message"]);
    // A cancelled uuid is dropped without a word, so it goes out under a new one.
    expect(turn.queued[0]!.uuid).not.toBe(FIRST);
    turn.stopped();
    const uuids = turn.readAll();
    turn.result(uuids);
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(turn.session.error).toBeUndefined();
    expect(await turn.reading(FIRST)).toBe("read");
    expect(userTurnIds(turn)).toEqual([`steer:${FIRST}`]);
    expect(userTexts(turn)).toEqual(["Run the tests", "first message"]);
    turn.call.finish();
  });

  test("the stopped step's result, arriving first, does not end the turn", async () => {
    const turn = await startTurn("Result first", [FIRST]);
    const interrupt = turn.control.interrupt!;
    Object.assign(turn.control, {
      interrupt: async () => {
        turn.stopped();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return interrupt();
      },
    });
    expect(await turn.interruptFor(FIRST)).toMatchObject({ interrupted: true });
    expect(turn.session.status).toBe("running");
    turn.result(turn.readAll());
    await turn.prompt;
    expect(turn.session.error).toBeUndefined();
    turn.call.finish();
  });

  test("with several waiting, only the chosen one stays; the others go back unread", async () => {
    const turn = await startTurn("Several", [FIRST, SECOND, THIRD]);
    expect(await turn.interruptFor(SECOND)).toMatchObject({ interrupted: true });
    // The chosen one is asked for first, so it is never left behind the others.
    expect(turn.log).toEqual([
      "take back second message",
      "take back first message",
      "take back third message",
      "interrupt",
      "send second message",
    ]);
    await waitFor(() => turn.session.waitingSteers?.size === 1);
    expect(await turn.reading(FIRST)).toBe("unread");
    expect(await turn.reading(SECOND)).toBe("waiting");
    expect(await turn.reading(THIRD)).toBe("unread");
    turn.stopped();
    turn.result(turn.readAll());
    await turn.prompt;
    expect(userTexts(turn)).toEqual(["Run the tests", "second message"]);
    turn.call.finish();
  });

  test("a message Claude is reading at that moment is not sent again, and nothing is interrupted", async () => {
    const turn = await startTurn("Being read", [FIRST]);
    // Out of the CLI's queue; the frame that says so trails its refusal.
    const [read] = turn.queued.splice(0);
    const refuse = turn.control.cancelAsyncMessage!;
    Object.assign(turn.control, {
      cancelAsyncMessage: async (uuid: string) => {
        setTimeout(() => turn.lifecycle("started", read!.uuid), 20);
        return refuse(uuid);
      },
    });
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "applied",
      reading: "read",
      interrupted: false,
    });
    expect(turn.log).toEqual(["refuse"]);
    // Pressed again, once it has been read.
    expect(await turn.interruptFor(FIRST)).toMatchObject({ reading: "read", interrupted: false });
    expect(turn.log).toEqual(["refuse"]);
    turn.result([turn.promptUuid, FIRST]);
    await turn.prompt;
    expect(turn.session.error).toBeUndefined();
    expect(userTexts(turn)).toEqual(["Run the tests", "first message"]);
    turn.call.finish();
  });

  test("pressed twice, it is one interrupt and one message", async () => {
    const turn = await startTurn("Twice", [FIRST]);
    const [one, two] = await Promise.all([turn.interruptFor(FIRST), turn.interruptFor(FIRST)]);
    expect(two).toEqual(one);
    expect(turn.log).toEqual(["take back first message", "interrupt", "send first message"]);
    await turn.end();
  });

  test("stays waiting for everyone else while it is taken back and sent again", async () => {
    const turn = await startTurn("In between", [FIRST]);
    const seen: string[] = [];
    Object.assign(turn.control, {
      interrupt: async () => {
        // Its `cancelled` frame has been handled by now.
        await new Promise((resolve) => setTimeout(resolve, 20));
        seen.push(await turn.reading(FIRST));
        return { still_queued: [] };
      },
    });
    await turn.interruptFor(FIRST);
    expect(seen).toEqual(["waiting"]);
    await turn.end();
  });

  test("a refused interrupt says so, and the message goes on waiting", async () => {
    const turn = await startTurn("Refused", [FIRST]);
    Object.assign(turn.control, {
      interrupt: async () => {
        throw new Error("refused");
      },
    });
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "applied",
      reading: "waiting",
      interrupted: false,
    });
    expect(turn.queued.map(({ text }) => text)).toEqual(["first message"]);
    turn.result([turn.promptUuid, ...turn.readAll()]);
    await turn.prompt;
    expect(userTexts(turn)).toEqual(["Run the tests", "first message"]);
    turn.call.finish();
  });

  test("when the CLI does not say whether it gave it back, nothing is sent or stopped", async () => {
    const turn = await startTurn("No answer", [FIRST]);
    Object.assign(turn.control, {
      cancelAsyncMessage: async () => {
        throw new Error("no answer");
      },
    });
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "applied",
      reading: "waiting",
      interrupted: false,
    });
    expect(turn.log).toEqual([]);
    // Its late answer returns it to the queue, as for any withdrawn steer.
    turn.lifecycle("cancelled", FIRST);
    await waitFor(() => !turn.session.waitingSteers?.size);
    expect(await turn.reading(FIRST)).toBe("unread");
    turn.result([turn.promptUuid]);
    await turn.prompt;
    turn.call.finish();
  });

  test("never touches a turn other than the one it was sent to", async () => {
    const turn = await startTurn("Another turn", [FIRST]);
    const generation = turn.session.latestTurnGeneration!;
    expect(await turn.interruptFor(FIRST, "another-run")).toMatchObject({ outcome: "unknown" });
    turn.session.latestTurnGeneration = generation + 1;
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "mismatch",
      reading: "waiting",
      interrupted: false,
    });
    expect(turn.log).toEqual([]);
    turn.session.latestTurnGeneration = generation;

    // Replaced while the CLI gives it back: it goes to the queue, not into that turn.
    const takeBack = turn.control.cancelAsyncMessage!;
    Object.assign(turn.control, {
      cancelAsyncMessage: async (uuid: string) => {
        const answer = await takeBack(uuid);
        turn.session.latestTurnGeneration = generation + 1;
        return answer;
      },
    });
    expect(await turn.interruptFor(FIRST)).toEqual({
      outcome: "idle",
      reading: "unread",
      interrupted: false,
    });
    expect(turn.log).toEqual(["take back first message"]);
    turn.session.latestTurnGeneration = generation;
    await turn.end();
  });

  test("a stop pressed meanwhile wins: the message goes back and the turn ends", async () => {
    const turn = await startTurn("Stopped", [FIRST]);
    Object.assign(turn.control, {
      interrupt: async () => {
        turn.session.interruptRequestedGeneration = turn.session.latestTurnGeneration;
        return { still_queued: [] };
      },
    });
    expect(await turn.interruptFor(FIRST)).toMatchObject({ outcome: "idle", reading: "unread" });
    expect(turn.queued).toEqual([]);
    turn.stopped();
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(userTexts(turn)).toEqual(["Run the tests"]);
    turn.call.finish();
  });

  test("a stop pressed after the stopped step's result, before the interrupt is answered, ends the turn", async () => {
    const turn = await startTurn("Stopped late", [FIRST]);
    Object.assign(turn.control, {
      interrupt: async () => {
        const prompt = turn.session.messages.find((message) => message.role === "user")!;
        expect(prompt.sdkUuid).toBeUndefined();
        turn.stopped();
        // Handled, and skipped for the message about to be sent.
        await waitFor(() => prompt.sdkUuid === turn.promptUuid);
        expect(turn.session.status).toBe("running");
        turn.session.interruptRequestedGeneration = turn.session.latestTurnGeneration;
        return { still_queued: [] };
      },
    });
    expect(await turn.interruptFor(FIRST)).toMatchObject({ outcome: "idle", reading: "unread" });
    // The idle CLI has nothing more to say.
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(turn.session.error).toBeUndefined();
    expect(turn.session.interruptRequestedGeneration).toBeUndefined();
    expect(userTexts(turn)).toEqual(["Run the tests"]);
    turn.call.finish();
  });

  test("a stop that withdraws it before it is asked for leaves it unread and untouched", async () => {
    const turn = await startTurn("Stopped early", [FIRST]);
    const interrupting = turn.interruptFor(FIRST);
    // While the new uuid is being saved.
    turn.session.interruptRequestedGeneration = turn.session.latestTurnGeneration;
    turn.lifecycle("cancelled", FIRST);
    expect(await interrupting).toEqual({ outcome: "idle", reading: "unread", interrupted: false });
    expect(turn.log).toEqual([]);
    expect(turn.session.waitingSteers?.size).toBe(0);
    turn.stopped();
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(turn.session.error).toBeUndefined();
    turn.call.finish();
  });

  // The new copy is dropped while its record is still being saved: refused by
  // the CLI, or withdrawn by the user's stop.
  for (const [state, stop] of [
    ["refused", false],
    ["discarded", false],
    ["cancelled", true],
  ] as const) {
    for (const resultFirst of [true, false]) {
      test(`${state} right after it is sent again, it is unread and the turn ends (result first: ${resultFirst})`, async () => {
        const turn = await startTurn(`Dropped ${state} ${resultFirst}`, [FIRST]);
        const push = turn.control.pushInput!;
        Object.assign(turn.control, {
          pushInput: (message: SDKUserMessage) => {
            const accepted = push(message);
            if (resultFirst) turn.stopped();
            if (stop) {
              turn.session.interruptRequestedGeneration = turn.session.latestTurnGeneration;
            }
            turn.lifecycle(state, message.uuid!);
            return accepted;
          },
        });
        expect(await turn.interruptFor(FIRST)).toMatchObject({
          outcome: "idle",
          reading: "unread",
        });
        expect(turn.session.waitingSteers?.size).toBe(0);
        if (!resultFirst) turn.stopped();
        await turn.prompt;
        expect(turn.session.status).toBe("idle");
        expect(turn.session.error).toBeUndefined();
        expect(userTexts(turn)).toEqual(["Run the tests"]);
        turn.call.finish();
      });
    }
  }

  test("nothing is interrupted while an older message may still be read first", async () => {
    const turn = await startTurn("Older one stays", [FIRST, SECOND]);
    const takeBack = turn.control.cancelAsyncMessage!;
    Object.assign(turn.control, {
      cancelAsyncMessage: async (uuid: string) => {
        if (uuid === FIRST) throw new Error("no answer");
        return takeBack(uuid);
      },
    });
    expect(await turn.interruptFor(SECOND)).toEqual({
      outcome: "applied",
      reading: "waiting",
      interrupted: false,
    });
    expect(turn.log).toEqual(["take back second message", "send second message"]);
    expect(turn.queued.map(({ text }) => text)).toEqual(["first message", "second message"]);
    expect(await turn.reading(FIRST)).toBe("waiting");
    // Both are read at the end of the step, in the order they were sent.
    turn.result([turn.promptUuid, ...turn.readAll()]);
    await turn.prompt;
    expect(turn.session.error).toBeUndefined();
    expect(userTexts(turn)).toEqual(["Run the tests", "first message", "second message"]);
    turn.call.finish();
  });

  test("after a bridge restart either uuid proves it was read, and neither proves nothing", async () => {
    const turn = await startTurn("Restart", [FIRST]);
    // The bridge dies after saving the new uuid: with the message taken back,
    // or already sent again.
    let saved: Awaited<ReturnType<typeof readSessionPreferences>>;
    Object.assign(turn.control, {
      interrupt: async () => {
        saved = await readSessionPreferences(turn.sdkSessionId);
        return { still_queued: [] };
      },
    });
    await turn.interruptFor(FIRST);
    const again = turn.queued[0]!.uuid;
    const restart = () =>
      sessions.set(turn.session.id, {
        ...turn.session,
        waitingSteers: undefined,
        steerJournal: steerJournalMapFromPreferences(saved?.steerJournal),
      });
    await writeRollout(turn, [{ type: "user", uuid: "someone-else" }]);
    restart();
    expect(await turn.reading(FIRST)).toBe("unknown");
    for (const uuid of [FIRST, again]) {
      await writeRollout(turn, [{ type: "user", uuid }]);
      restart();
      expect(await turn.reading(FIRST)).toBe("read");
      // And the button, pressed on what is left of the row, sends nothing.
      expect(await turn.interruptFor(FIRST)).toMatchObject({
        outcome: "applied",
        reading: "read",
        interrupted: false,
      });
    }
    sessions.set(turn.session.id, turn.session);
    expect((await readSessionPreferences(turn.sdkSessionId))?.steerJournal).toMatchObject([
      { requestId: FIRST, inputUuid: again, reading: "waiting" },
    ]);
    await turn.end();
  });
});

function userTurnIds({ session }: Turn): string[] {
  return getSessionMessages(session.id)
    .map((message) => message.id)
    .filter((id) => id.startsWith("steer:"));
}
