import { afterEach, describe, expect, test } from "bun:test";
import { compactionNotes as notesText } from "@orkestrator/protocol/compaction-notes";
import { contextGenerationToken } from "@orkestrator/protocol/context-generation";
import { newSessionState } from "./agent-session.js";
import { compactionNotes, noteSummarizeRun } from "./compaction-notes.js";
import type { SessionState } from "./state.js";
import { deferred, startRouterHarness } from "./testing/router-harness.js";
import { applyInteractionUpdate } from "./translate.js";

const NOTES = notesText({ content: "Run the linter.", revision: 3 })!;
type Run = NonNullable<SessionState["activeRun"]>;

const states: SessionState[] = [];
afterEach(() => {
  for (const state of states.splice(0)) compactionNotes.forget(state.id);
});

/** A running turn whose run answers a steer as told. */
function running(steer: (text: string) => Promise<unknown> = async () => "complete_delivered") {
  const state = newSessionState();
  states.push(state);
  state.status = "running";
  const steered: string[] = [];
  const run = {
    id: "run-1",
    supports: () => true,
    steer: (text: string) => {
      steered.push(text);
      return steer(text);
    },
  } as unknown as Run;
  state.activeRun = run;
  return { state, steered, run };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const compacted = (state: SessionState, parentTaskUseId?: string) => {
  const context = parentTaskUseId ? { parentTaskUseId } : undefined;
  applyInteractionUpdate(state, { type: "summary-started" }, context as never);
  applyInteractionUpdate(state, { type: "summary-completed" }, context as never);
};
const now = (state: SessionState) => contextGenerationToken(state.contextGeneration!);

describe("project notes after a Cursor compaction", () => {
  test("are steered into the running run, once per compaction", async () => {
    const { state, steered } = running();
    compactionNotes.hold(state.id, NOTES);
    compacted(state);
    expect(compactionNotes.given(state.id)).toBeUndefined();
    await settle();
    expect(steered).toEqual([NOTES.text]);
    expect(compactionNotes.given(state.id)).toEqual({
      revision: 3,
      contextGeneration: now(state),
    });
    expect(state.status).toBe("running");
    // The same compaction's summary text, arriving late, moves the generation.
    applyInteractionUpdate(state, { type: "summary", summary: "What was done." });
    expect(steered).toHaveLength(1);
    expect(compactionNotes.given(state.id)?.contextGeneration).toBe(now(state));
    compactionNotes.hold(state.id, { ...NOTES, revision: 4 });
    compacted(state);
    await settle();
    expect(steered).toHaveLength(2);
    expect(compactionNotes.given(state.id)).toEqual({
      revision: 4,
      contextGeneration: now(state),
    });
  });

  test("the route holds a text for any session and answers what was given", async () => {
    const router = await startRouterHarness();
    try {
      const path = "/session/unknown/project-notes";
      const post = (body: string) => router.call(path, { method: "POST", body });
      expect(await (await post(JSON.stringify({ projectNotes: NOTES }))).json()).toEqual({
        held: true,
      });
      expect((await post(JSON.stringify({ projectNotes: "x" }))).status).toBe(400);
      expect(compactionNotes.heldFor("unknown")).toEqual(NOTES);
      const read = await router.call(path);
      expect([read.status, await read.json()]).toEqual([200, {}]);
    } finally {
      compactionNotes.forget("unknown");
      await router.close();
    }
  });

  test("the steer shows no row, while the user's own does", () => {
    const { state } = running();
    const appended = (text: string) =>
      applyInteractionUpdate(state, {
        type: "user-message-appended",
        userMessage: { text },
      } as never);
    appended(NOTES.text);
    expect(state.messages).toEqual([]);
    appended("Also this");
    expect(state.messages.map((row) => row.content)).toEqual(["Also this"]);
  });

  test("a steer that came too late or failed does not count and sends nothing else", async () => {
    for (const steer of [
      async () => "revert_to_followup",
      // Cloud runs only: queued as the follow-up that starts the next run.
      async () => ({ outcome: "queued" }),
      async () => {
        throw new Error("run is over");
      },
    ]) {
      const { state, steered } = running(steer);
      compactionNotes.hold(state.id, NOTES);
      compacted(state);
      await settle();
      expect(steered).toHaveLength(1);
      expect(compactionNotes.given(state.id)).toBeUndefined();
      expect(state.status).toBe("running");
    }
  });

  test("a steer answered after the next compaction does not count for that one", async () => {
    const gate = deferred<string>();
    const { state, steered } = running(() => gate.promise);
    compactionNotes.hold(state.id, NOTES);
    compacted(state);
    await settle();
    compactionNotes.hold(state.id, null);
    compacted(state);
    gate.resolve("complete_delivered");
    await settle();
    expect(steered).toHaveLength(1);
    expect(compactionNotes.given(state.id)).toBeUndefined();
  });

  test("nothing is steered without notes, for a sub-agent, a failure, /compact or a stopped turn", async () => {
    const without = running();
    compacted(without.state);
    const child = running();
    compactionNotes.hold(child.state.id, NOTES);
    compacted(child.state, "task-1");
    const failed = running();
    compactionNotes.hold(failed.state.id, NOTES);
    applyInteractionUpdate(failed.state, { type: "summary-completed", failed: true });
    const manual = running();
    compactionNotes.hold(manual.state.id, NOTES);
    noteSummarizeRun(manual.run);
    compacted(manual.state);
    const stopped = running();
    compactionNotes.hold(stopped.state.id, NOTES);
    stopped.state.turnCancelRequested = true;
    compacted(stopped.state);
    await settle();
    for (const { steered } of [without, child, failed, manual, stopped]) {
      expect(steered).toEqual([]);
    }
  });
});
