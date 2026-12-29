/**
 * The project notes an OpenCode session gets after a compaction, against the
 * fake server's `synthetic` route and event stream.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { compactionNotes } from "@orkestrator/protocol/compaction-notes";
import { OpenCodeEnvironmentProvider } from "./environment-provider.js";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import { OpenCode2Provider } from "./provider.js";
import { normalizeOpenCode2Transcript } from "./transcript.js";
import type { OpenCode2Message } from "./types.js";

const NOTES = compactionNotes({ content: "Run the linter.", revision: 3 })!;

let server: FakeOpenCode2Server | undefined;
let provider: OpenCode2Provider | OpenCodeEnvironmentProvider | undefined;
afterEach(async () => {
  await provider?.dispose();
  server?.stop();
  provider = undefined;
  server = undefined;
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

const posted = (fake: FakeOpenCode2Server) =>
  fake.calls.filter((call) => call.path.endsWith("/synthetic"));

/** A session in the middle of a run, with the event stream open. */
async function running() {
  const fake = (server = new FakeOpenCode2Server());
  const native = (provider = new OpenCode2Provider(fake.client(), { monitorRetryMs: 5 }));
  const id = await native.createSession("build", "p");
  await native.send(id, "go", { requestId: "r-1" });
  await until(() => native.jobs.current);
  fake.emitEvent(id, "session.step.started");
  /** Everything sent before this has been read. */
  const read = async () => {
    const marker = fake.addBackgroundShell(id, `echo ${fake.calls.length}`);
    await until(async () => (await native.jobs.list()).some((job) => job.id === marker));
  };
  return {
    fake,
    native,
    id,
    read,
    start: (reason: "auto" | "manual" = "auto") =>
      fake.emitEvent(id, "session.compaction.started", { reason }),
    end: () => {
      const row = fake.pushRow(id, { type: "compaction" });
      fake.emitEvent(id, "session.compaction.ended");
      return row;
    },
  };
}

describe("project notes after an OpenCode compaction", () => {
  test("join the running run at its next step, as no message of the user's", async () => {
    const { fake, native, id, start, end } = await running();
    await native.holdCompactionNotes(id, NOTES);
    const prompts = fake.calls.filter((call) => call.path.endsWith("/prompt")).length;
    start();
    await until(() => posted(fake).length === 1);
    expect(posted(fake)[0]!.body).toMatchObject({
      text: NOTES.text,
      delivery: "steer",
      resume: false,
    });
    end();
    const contextGeneration = (await native.contextGeneration(id))!;
    // Waiting in the inbox counts: nothing can take it out but the agent.
    expect(await native.compactionNotesGiven(id)).toEqual({ revision: 3, contextGeneration });
    fake.stepBoundary(id);
    expect(await native.compactionNotesGiven(id)).toEqual({ revision: 3, contextGeneration });
    const rows = fake.sessions.get(id)!.rows as unknown as OpenCode2Message[];
    expect(rows.at(-1)).toMatchObject({ type: "synthetic", text: NOTES.text });
    expect(fake.sessions.get(id)!.running).toBe(true);
    expect(JSON.stringify(normalizeOpenCode2Transcript(rows))).not.toContain("Run the linter");
    expect(fake.calls.filter((call) => call.path.endsWith("/prompt"))).toHaveLength(prompts);
  });

  test("go in once per compaction, each time the current text", async () => {
    const { fake, native, id, start, end, read } = await running();
    await native.holdCompactionNotes(id, NOTES);
    start();
    // Tried again by OpenCode itself before it completed.
    start();
    end();
    await until(() => posted(fake).length === 1);
    fake.stepBoundary(id);
    await native.holdCompactionNotes(id, { ...NOTES, revision: 4 });
    start();
    await until(() => posted(fake).length === 2);
    end();
    fake.stepBoundary(id);
    await read();
    expect(posted(fake)).toHaveLength(2);
    expect((await native.compactionNotesGiven(id))?.revision).toBe(4);
    // A compaction that got none leaves nothing of the earlier ones.
    await native.holdCompactionNotes(id, null);
    start();
    end();
    await read();
    expect(posted(fake)).toHaveLength(2);
    expect(await native.compactionNotesGiven(id)).toBeUndefined();
  });

  test("a compaction that failed does not keep the next one from adding them", async () => {
    const { fake, native, id, start, end, read } = await running();
    await native.holdCompactionNotes(id, NOTES);
    start();
    await until(() => posted(fake).length === 1);
    // It never ends; the run goes on and takes what was posted for it.
    fake.stepBoundary(id);
    fake.emitEvent(id, "session.step.started");
    start();
    await until(() => posted(fake).length === 2);
    end();
    await read();
    expect(posted(fake)).toHaveLength(2);
    expect((await native.compactionNotesGiven(id))?.revision).toBe(3);
  });

  test("notes a stopped run left waiting go to the next one only while they are current", async () => {
    for (const change of ["none", "edited", "removed"] as const) {
      const { fake, native, id, start, end } = await running();
      await native.holdCompactionNotes(id, NOTES);
      start();
      await until(() => posted(fake).length === 1);
      end();
      await native.abort(id);
      const session = fake.sessions.get(id)!;
      expect(session.inbox.map((item) => item.type)).toEqual(["synthetic"]);
      if (change === "edited") {
        const edited = compactionNotes({ content: "Run the tests.", revision: 4 })!;
        await native.holdCompactionNotes(id, edited);
      }
      if (change === "removed") await native.holdCompactionNotes(id, null);
      const runs = session.rows.filter((row) => row.type === "idle").length;
      await native.send(id, "more", { requestId: "r-2" });
      expect(JSON.stringify(session.rows).includes("Run the linter.")).toBe(change === "none");
      expect(fake.withdrawals).toHaveLength(change === "none" ? 0 : 1);
      // Only the prompt started a run.
      expect(session.rows.filter((row) => row.type === "idle")).toHaveLength(runs);
      expect(session.running).toBe(true);
      await native.dispose();
      fake.stop();
    }
  });

  test("notes that cannot be withdrawn do not hold up the prompt", async () => {
    const { fake, native, id, start } = await running();
    await native.holdCompactionNotes(id, NOTES);
    start();
    await until(() => posted(fake).length === 1);
    await native.abort(id);
    await native.holdCompactionNotes(id, null);
    fake.failNextWithdraw = 500;
    await native.send(id, "more", { requestId: "r-2" });
    expect(fake.sessions.get(id)!.running).toBe(true);
  });

  test("/compact on an idle session adds nothing; in a run it does", async () => {
    const { fake, native, id, start, end, read } = await running();
    await native.holdCompactionNotes(id, NOTES);
    fake.finishRun(id);
    start("manual");
    end();
    await read();
    expect(posted(fake)).toEqual([]);
    await native.send(id, "more", { requestId: "r-2" });
    fake.emitEvent(id, "session.step.started");
    start("manual");
    await until(() => posted(fake).length === 1);
  });

  test("the provider of a replacement server is handed them too", async () => {
    const fake = (server = new FakeOpenCode2Server());
    let generation = "g1";
    const created: OpenCode2Provider[] = [];
    const router = (provider = new OpenCodeEnvironmentProvider({
      connection: async () => ({
        baseUrl: "http://127.0.0.1:1",
        password: "pw",
        directory: "/work",
        generation,
      }),
      createProvider: () => {
        const native = new OpenCode2Provider(fake.client(), { monitorRetryMs: 5 });
        created.push(native);
        return native;
      },
    }));
    const id = await router.createSession("build", "b");
    await router.holdCompactionNotes(id, NOTES);
    generation = "g2";
    await router.send(id, "go", { requestId: "r-1" });
    expect(created).toHaveLength(2);
    await until(() => created[1]!.jobs.current);
    fake.emitEvent(id, "session.compaction.started", { reason: "auto" });
    await until(() => posted(fake).length > 0);
    expect(posted(fake)).toHaveLength(1);
    fake.pushRow(id, { type: "compaction" });
    expect((await router.compactionNotesGiven(id))?.revision).toBe(3);
  });
});
