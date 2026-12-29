// The notes a Claude session gets again after a compaction: the real route,
// query configuration and frame handling; only the SDK process is simulated.
// `services/claude-compacted-history.live.test.ts` runs the real CLI.
import {
  createSession,
  nextQueryCall,
  sendPrompt,
  track,
  waitFor,
} from "../services/session-manager-test-harness.js";
import { describe, expect, test } from "bun:test";
import { compactionNotes as notesText } from "@orkestrator/protocol/compaction-notes";
import { Hono } from "hono";
const { default: routes } = await import("./session.js");
const app = new Hono().route("/session", routes);

const NOTES = notesText({ content: "Run the linter.", revision: 3 })!;

const post = (id: string, body: string) =>
  app.request(`/session/${id}/project-notes`, { method: "POST", body });
const hold = (id: string, projectNotes: unknown) => post(id, JSON.stringify({ projectNotes }));
const given = async (id: string) =>
  ((await (await app.request(`/session/${id}/project-notes`)).json()) as { given?: unknown }).given;
const generation = async (id: string) =>
  ((await (await app.request(`/session/${id}/activity`)).json()) as { contextGeneration?: string })
    .contextGeneration;

type Hook = (input: Record<string, unknown>) => Promise<{
  hookSpecificOutput?: { hookEventName: string; additionalContext: string };
}>;

async function runningTurn() {
  const session = createSession("Fixed title");
  track(session.id);
  const pending = sendPrompt(session.id, "Fix the bug");
  const call = await nextQueryCall();
  const [entry] = (call.options.hooks as Record<string, Array<{ matcher?: string; hooks: Hook[] }>>)
    .SessionStart!;
  return {
    session,
    call,
    matcher: entry!.matcher,
    /** Claude is about to compact. */
    begin: async (input: Record<string, unknown> = {}) => {
      const [before] = (call.options.hooks as Record<string, Array<{ hooks: Hook[] }>>).PreCompact!;
      for (const hook of before!.hooks) {
        await hook({ hook_event_name: "PreCompact", trigger: "auto", ...input });
      }
    },
    /** What Claude is given when it runs its hooks for one compaction. */
    hooks: async (input: Record<string, unknown> = {}) =>
      (
        await Promise.all(
          entry!.hooks.map((hook) =>
            hook({ hook_event_name: "SessionStart", source: "compact", ...input }),
          ),
        )
      ).flatMap((answer) => answer.hookSpecificOutput?.additionalContext ?? []),
    boundary: async () => {
      const before = await generation(session.id);
      call.push({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1 },
      });
      await waitFor(() => session.compactionNotesAdded === undefined);
      let after = await generation(session.id);
      while (after === before) {
        await new Promise((resolve) => setImmediate(resolve));
        after = await generation(session.id);
      }
      return after;
    },
    finish: async () => {
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await pending;
    },
  };
}

describe("project notes after a Claude compaction", () => {
  test("go in through the hook, in the turn, and are recorded at the boundary", async () => {
    const turn = await runningTurn();
    const { id } = turn.session;
    expect(turn.matcher).toBe("compact");
    expect(await (await hold(id, NOTES)).json()).toEqual({ held: true });
    expect(await turn.hooks()).toEqual([NOTES.text]);
    // The hook runs before the summary is in place: nothing counts yet.
    expect(await given(id)).toBeUndefined();
    const contextGeneration = await turn.boundary();
    expect(await given(id)).toEqual({ revision: 3, contextGeneration });
    // The turn is still the user's one, and shows nothing of it.
    expect(turn.session.status).toBe("running");
    expect(JSON.stringify(turn.session.messages)).not.toContain("Run the linter");

    // A second compaction in the same turn, after the notes were changed.
    await hold(id, { ...NOTES, revision: 4 });
    expect(await turn.hooks()).toHaveLength(1);
    const next = await turn.boundary();
    expect(next).not.toBe(contextGeneration);
    expect(await given(id)).toEqual({ revision: 4, contextGeneration: next });
    await turn.finish();
  });

  test("long ones come in parts of one text, though it changed between the hooks", async () => {
    const turn = await runningTurn();
    const { id } = turn.session;
    const long = notesText({ content: "A rule of this project.\n".repeat(1_300), revision: 5 })!;
    await hold(id, long);
    const both = turn.hooks();
    await hold(id, NOTES);
    const parts = await both;
    expect(parts.length).toBeGreaterThan(3);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(10_000);
      expect(part).toContain("(revision 5)");
    }
    const contextGeneration = await turn.boundary();
    expect(await given(id)).toEqual({ revision: 5, contextGeneration });
    await turn.finish();
  });

  test("one that was cut off leaves nothing of its text for the next", async () => {
    const turn = await runningTurn();
    const { id } = turn.session;
    await hold(id, NOTES);
    await turn.begin();
    expect(await turn.hooks()).toEqual([NOTES.text]);
    // No boundary comes. The notes change, and it compacts again.
    const current = notesText({ content: "Run the tests.", revision: 4 })!;
    await hold(id, current);
    await turn.begin({ agent_id: "child" });
    expect(await turn.hooks()).toEqual([NOTES.text]);
    await turn.begin();
    expect(await turn.hooks()).toEqual([current.text]);
    const contextGeneration = await turn.boundary();
    expect(await given(id)).toEqual({ revision: 4, contextGeneration });
    // The same after the user removed them.
    await turn.begin();
    await turn.hooks();
    await hold(id, null);
    await turn.begin();
    expect(await turn.hooks()).toEqual([]);
    await turn.finish();
  });

  test("nothing is added without notes, for a sub-agent, or at another session start", async () => {
    const turn = await runningTurn();
    const { id } = turn.session;
    expect(await turn.hooks()).toEqual([]);
    await hold(id, NOTES);
    expect(await turn.hooks({ agent_id: "child" })).toEqual([]);
    expect(await turn.hooks({ source: "resume" })).toEqual([]);
    await hold(id, null);
    expect(await turn.hooks()).toEqual([]);
    await turn.boundary();
    expect(await given(id)).toBeUndefined();
    await turn.finish();
  });

  test("a closed session holds nothing, and a bad request changes nothing", async () => {
    const session = createSession("Fixed title");
    track(session.id);
    await hold(session.id, NOTES);
    expect((await post(session.id, "{")).status).toBe(400);
    expect((await hold(session.id, { revision: 1 })).status).toBe(400);
    expect((await hold(session.id, { revision: 1, text: "x".repeat(2_000_000) })).status).toBe(413);
    const { compactionNotes } = await import("../services/compaction-notes.js");
    expect(compactionNotes.heldFor(session.id)).toEqual(NOTES);
    expect((await app.request(`/session/${session.id}/close`, { method: "POST" })).status).toBe(
      200,
    );
    expect(compactionNotes.heldFor(session.id)).toBeUndefined();
  });
});
