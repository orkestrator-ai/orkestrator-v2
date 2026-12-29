/**
 * The project notes a Pi session gets again after a compaction, against the
 * real Pi SDK, its agent loop and its compaction, with pi-ai's faux model in
 * place of the provider. No credential, network call or billed turn.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactionNotes as notesText,
  type CompactionNotesGiven,
} from "@orkestrator/protocol/compaction-notes";
import {
  PROVIDER_RECORD_CONFIRM_ENV,
  PROVIDER_RECORD_DIR_ENV,
} from "@orkestrator/protocol/node/provider-replay-recorder";

// `config.ts` reads its environment once, at import; see `http.test.ts`.
process.env.PORT = "0";
process.env.HOSTNAME = "127.0.0.1";
process.env.PI_BRIDGE_TOKEN = "test-token";
process.env.PI_BRIDGE_LIBRARY_ONLY = "1";
delete process.env.PI_BRIDGE_STATE_DIR;
const previousCwd = process.env.CWD;
const projectDirectory = await mkdtemp(join(tmpdir(), "pi-notes-project-"));
process.env.CWD = projectDirectory;
// Recording is on, to see that the notes are left out of it. Read once, too.
const recordings = await mkdtemp(join(tmpdir(), "pi-notes-recordings-"));
const previousRecording = [PROVIDER_RECORD_DIR_ENV, PROVIDER_RECORD_CONFIRM_ENV].map(
  (key) => [key, process.env[key]] as const,
);
process.env[PROVIDER_RECORD_DIR_ENV] = recordings;
process.env[PROVIDER_RECORD_CONFIRM_ENV] = "1";
const { replayRecorder } = await import("./replay-recorder.js");
for (const [key, value] of previousRecording) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const { server, start, shutdown } = await import("./server.js");
const { authToken: TOKEN } = await import("./config.js");
const { closeSession, setAgentSessionTestHooks } = await import("./agent-session.js");
const { refreshModels } = await import("./models.js");
const { setModelRuntimeFactoryForTests } = await import("./runtime.js");
const { sessions, clientSessionKeys } = await import("./state.js");
const { compactionNotes } = await import("./compaction-notes.js");
const { nativeFetch } = await import("./testing/native-fetch.js");
const { textOf } = await import("./testing/fake-engine-responses.js");
const { ModelRuntime } = await import("./pi-sdk.js");
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");

type SessionState = NonNullable<ReturnType<typeof sessions.get>>;
type FauxResponseFactory = import("@earendil-works/pi-ai").FauxResponseFactory;

const RULE = "Run the linter.";
const NOTES = notesText({ content: RULE, revision: 3 })!;

let origin: string;
beforeAll(async () => {
  await start(0);
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await shutdown();
  if (previousCwd === undefined) delete process.env.CWD;
  else process.env.CWD = previousCwd;
  await rm(projectDirectory, { recursive: true, force: true });
  await rm(recordings, { recursive: true, force: true });
});

function call(path: string, body?: unknown): Promise<Response> {
  return nativeFetch(`${origin}${path}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the expected condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Engine {
  state: SessionState;
  /** Every request the model got: a summary, or how often it held the notes. */
  calls: Array<"summary" | number>;
  prompt(text: string): Promise<void>;
  /** The compactions Pi stored in the session. */
  compactions(): number;
  /** The provider refuses the next request because the context is full. */
  refuseNext(): void;
  given(): Promise<CompactionNotesGiven | undefined>;
  generation(): Promise<string | undefined>;
}

/** One session whose model reads a file `reads` times before it answers. */
async function withEngine(
  name: string,
  settings: Record<string, unknown>,
  reads: number,
  body: (engine: Engine) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-notes-"));
  const previous = { agent: process.env.PI_AGENT_DIR, session: process.env.PI_SESSION_DIR };
  process.env.PI_AGENT_DIR = directory;
  process.env.PI_SESSION_DIR = directory;
  await writeFile(join(directory, "settings.json"), JSON.stringify(settings));
  await writeFile(join(projectDirectory, "file.txt"), "content");
  const calls: Engine["calls"] = [];
  let state: SessionState | undefined;
  setAgentSessionTestHooks(undefined);
  try {
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1", name: "Faux 1", contextWindow: 32_000 }],
    });
    let left = reads;
    let refuse = false;
    const respond: FauxResponseFactory = async (context) => {
      faux.appendResponses([respond]);
      if (textOf(context.messages[0]?.content).includes("context summarization assistant")) {
        calls.push("summary");
        return fauxAssistantMessage("## Goal\nSummarized by the fake engine.");
      }
      calls.push(
        context.messages.filter((message) => textOf(message.content).includes(`| ${RULE}`)).length,
      );
      if (refuse) {
        refuse = false;
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "prompt is too long: 40000 tokens > 32000 maximum",
        });
      }
      if (left > 0) {
        left -= 1;
        return fauxAssistantMessage([fauxToolCall("read", { path: "file.txt" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("Done.");
    };
    faux.setResponses([respond]);
    const runtime = await ModelRuntime.create({
      authPath: join(directory, "auth.json"),
      modelsPath: join(directory, "models.json"),
      allowModelNetwork: false,
    });
    runtime.registerNativeProvider(faux.provider);
    await runtime.setRuntimeApiKey("faux", "fake-engine-no-provider-requests");
    setModelRuntimeFactoryForTests(async () => runtime);
    refreshModels();
    const created = await call("/session/create", {
      clientSessionKey: name,
      modelId: "faux/faux-1",
    });
    expect(created.status).toBe(201);
    const current = sessions.get(((await created.json()) as { sessionId: string }).sessionId)!;
    state = current;
    await body({
      state: current,
      calls,
      compactions: () =>
        current.session!.sessionManager.getBranch().filter((entry) => entry.type === "compaction")
          .length,
      refuseNext: () => {
        refuse = true;
      },
      prompt: async (text) => {
        expect((await call(`/session/${current.id}/prompt`, { prompt: text })).status).toBe(202);
        await waitFor(
          () =>
            current.status === "idle" &&
            current.promptClaim === undefined &&
            !current.compacting &&
            !current.dispatching,
        );
      },
      given: async () =>
        (
          (await (await call(`/session/${current.id}/project-notes`)).json()) as {
            given?: CompactionNotesGiven;
          }
        ).given,
      generation: async () =>
        (
          (await (await call(`/session/${current.id}/activity`)).json()) as {
            contextGeneration?: string;
          }
        ).contextGeneration,
    });
  } finally {
    if (state) {
      await closeSession(state);
      sessions.delete(state.id);
      if (state.clientSessionKey) clientSessionKeys.delete(state.clientSessionKey);
    }
    setAgentSessionTestHooks(undefined);
    setModelRuntimeFactoryForTests();
    refreshModels();
    for (const [key, value] of [
      ["PI_AGENT_DIR", previous.agent],
      ["PI_SESSION_DIR", previous.session],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

const hold = async (state: SessionState) =>
  expect(
    await (await call(`/session/${state.id}/project-notes`, { projectNotes: NOTES })).json(),
  ).toEqual({ held: true });

// A threshold every response crosses; see `compaction-controls.test.ts`.
const LOW_THRESHOLD = { compaction: { reserveTokens: 31_000, keepRecentTokens: 1 } };
// Never crossed: only a refused request compacts.
const OVERFLOW_ONLY = { compaction: { reserveTokens: 1_000, keepRecentTokens: 1 } };
const MANUAL_ONLY = { compaction: { enabled: false, keepRecentTokens: 1 } };

describe("project notes after a Pi compaction", () => {
  test("a turn compacted between its responses holds them in the next request", async () => {
    await withEngine("notes-turn", LOW_THRESHOLD, 3, async (engine) => {
      await hold(engine.state);
      await engine.prompt("Read the file three times.");
      const { calls } = engine;
      const first = calls.indexOf("summary");
      expect(first).toBeGreaterThan(0);
      expect(calls.slice(0, first).every((held) => held === 0)).toBe(true);
      // Every request after a compaction, inside this one turn, holds one copy.
      const after = calls.slice(first).filter((entry) => entry !== "summary");
      expect(after.length).toBeGreaterThan(0);
      expect(new Set(after)).toEqual(new Set([1]));
      expect(await engine.given()).toEqual({
        revision: 3,
        contextGeneration: (await engine.generation())!,
      });
      expect(JSON.stringify(engine.state.messages)).not.toContain(RULE);
      expect(engine.state.messages.filter((row) => row.role === "user")).toHaveLength(1);
    });
    await replayRecorder!.flush();
    const recorded = await Promise.all(
      (await readdir(recordings)).map((name) => readFile(join(recordings, name), "utf8")),
    );
    // Its message was recorded, and the end of the run that lists it, without the text.
    expect(recorded.join("")).toContain("orkestrator-project-notes");
    expect(recorded.join("")).toContain("agent_end");
    expect(recorded.join("")).not.toContain(RULE);
  }, 30_000);

  test("a request refused for a full context holds them when Pi sends it again", async () => {
    await withEngine("notes-overflow", OVERFLOW_ONLY, 0, async (engine) => {
      await engine.prompt("first question");
      await hold(engine.state);
      engine.refuseNext();
      await engine.prompt("second question");
      // One compaction of two summary requests: Pi drops the refused attempt and
      // cuts inside its turn, so it summarizes the history and that question apart.
      expect(engine.calls).toEqual([0, 0, "summary", "summary", 1]);
      expect(engine.compactions()).toBe(1);
      expect(await engine.given()).toEqual({
        revision: 3,
        contextGeneration: (await engine.generation())!,
      });
      expect(JSON.stringify(engine.state.messages)).not.toContain(RULE);
      // One copy, not a second that was only waiting for the turn's end.
      await engine.prompt("third question");
      expect(engine.calls.at(-1)).toBe(1);
    });
  }, 30_000);

  test("one compacted on request has them for its next turn, and starts none", async () => {
    await withEngine("notes-manual", MANUAL_ONLY, 0, async (engine) => {
      await engine.prompt("first question");
      await engine.prompt("second question");
      await hold(engine.state);
      const compacted = await call(`/session/${engine.state.id}/compact`, {});
      expect(compacted.status).toBe(200);
      expect(engine.calls.filter((entry) => entry !== "summary")).toEqual([0, 0]);
      expect(engine.state.status).toBe("idle");
      expect((await engine.given())?.contextGeneration).toBe((await engine.generation())!);
      await engine.prompt("third question");
      expect(engine.calls.at(-1)).toBe(1);
      expect(JSON.stringify(engine.state.messages)).not.toContain(RULE);
    });
  }, 30_000);

  test("without notes nothing is added, and a closed session holds nothing", async () => {
    await withEngine("notes-none", LOW_THRESHOLD, 1, async (engine) => {
      const { id } = engine.state;
      await engine.prompt("Read the file.");
      expect(engine.calls).toContain("summary");
      expect(engine.calls.filter((entry) => entry !== "summary" && entry !== 0)).toEqual([]);
      expect(await engine.given()).toBeUndefined();
      expect(
        (await call(`/session/${id}/project-notes`, { projectNotes: { revision: 1 } })).status,
      ).toBe(400);
      await hold(engine.state);
      expect((await call(`/session/${id}/close`, {})).status).toBe(200);
      expect(compactionNotes.heldFor(id)).toBeUndefined();
    });
  }, 30_000);
});
