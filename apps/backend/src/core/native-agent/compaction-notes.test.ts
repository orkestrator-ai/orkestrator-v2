import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CompactionNotes } from "@orkestrator/protocol/compaction-notes";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import { StorageService } from "../storage/service.js";
import { seedStore } from "../storage/test-support.js";
import { followProjectNotes, storedCompactionNotes } from "./compaction-notes.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const settle = async () => {
  for (let step = 0; step < 5; step += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/** The real notes store, and a provider that records what it is handed. */
async function fixture(
  hold?: (sessionId: string, notes: CompactionNotes | null) => Promise<void> | void,
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-compaction-notes-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const log: string[] = [];
  const provider = {
    agent: "claude",
    send: async (sessionId: string, prompt: string) => void log.push(`send ${sessionId} ${prompt}`),
    holdCompactionNotes: async (sessionId: string, notes: CompactionNotes | null) => {
      log.push(`hold ${sessionId} ${notes ? notes.revision : "none"}`);
      await hold?.(sessionId, notes);
    },
    closeSession: async () => undefined,
    dispose: async () => undefined,
  } as unknown as NativeAgentRuntimeProvider;
  followProjectNotes(provider, storedCompactionNotes(storage)!);
  cleanups.push(async () => {
    await provider.dispose?.();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    /** Replaces the stored notes from outside; without a text they are damaged. */
    storeNotes: (notes: { content?: string; revision: number }) =>
      seedStore(dataDir, "project-notes.json", [
        { projectId: "project-1", updatedAt: new Date(0).toISOString(), ...notes },
      ]),
    provider,
    log,
    save: (content: string, projectId = "project-1") =>
      storage.kanban.commitNotes(
        projectId,
        content,
        storage.kanban.projectNotes.get(projectId).revision,
      ),
    send: (sessionId: string, prompt: string, notesProjectId: string | undefined = "project-1") =>
      provider.send(sessionId, prompt, { requestId: prompt, notesProjectId }),
  };
}

describe("notes kept ready for a compaction", () => {
  test("are handed over before the prompt, and again when they change during its turn", async () => {
    const { log, save, send } = await fixture();
    save("One");
    save("Other project", "project-2");
    await send("s-1", "go");
    expect(log).toEqual(["hold s-1 1", "send s-1 go"]);
    save("Two");
    save("Other project changed", "project-2");
    await settle();
    // The turn itself is told nothing.
    expect(log.slice(2)).toEqual(["hold s-1 2"]);
    save("");
    await settle();
    expect(log.slice(3)).toEqual(["hold s-1 none"]);
    await send("s-1", "more");
    expect(log.slice(4)).toEqual(["send s-1 more"]);
  });

  test("each session gets the notes of its own project, and one without a project none", async () => {
    const { log, save, send } = await fixture();
    save("One");
    save("Two", "project-2");
    save("Two again", "project-2");
    await send("s-1", "a");
    await send("s-2", "b", "project-2");
    await send("s-3", "c", "");
    expect(log.filter((entry) => entry.startsWith("hold"))).toEqual(["hold s-1 1", "hold s-2 2"]);
    expect(log).toContain("send s-3 c");
  });

  test("a hand-over that fails holds up neither the prompt nor the next one", async () => {
    let fail = true;
    const { log, save, send } = await fixture(() => {
      if (fail) throw new Error("bridge busy");
    });
    save("One");
    await send("s-1", "go");
    fail = false;
    await send("s-1", "more");
    expect(log).toEqual(["hold s-1 1", "send s-1 go", "hold s-1 1", "send s-1 more"]);
  });

  test("notes that cannot be read are reported, and the session keeps the text it holds", async () => {
    const logs = captureLogs();
    cleanups.push(() => logs.restore());
    const reported = () => logs.records().filter(({ event }) => event.startsWith("project-notes."));
    const { log, save, send, storeNotes } = await fixture();
    save("One");
    await send("s-1", "go");
    expect(reported()).toEqual([]);
    storeNotes({ revision: 2 });
    await send("s-1", "more");
    expect(log).toEqual(["hold s-1 1", "send s-1 go", "send s-1 more"]);
    expect(reported()).toMatchObject([
      { level: "warn", area: "storage", event: "project-notes.read-failed" },
    ]);
    const lines = logs.lines.filter((line) => line.includes("project-notes.")).join("\n");
    expect(lines).toContain("projectId=project-1");
    // The error's own text stays out: it could quote the notes.
    expect(lines).not.toContain("are unreadable");
    storeNotes({ content: "Three", revision: 3 });
    await send("s-1", "again");
    expect(log.slice(3)).toEqual(["hold s-1 3", "send s-1 again"]);
  });

  test("one whose answer was lost may have arrived, so a removal still follows it", async () => {
    let lose = false;
    let holds: CompactionNotes | null | undefined;
    const { log, save, send } = await fixture((_sessionId, notes) => {
      holds = notes;
      if (lose) throw new Error("response lost");
    });
    await send("s-1", "go");
    expect(log).toEqual(["hold s-1 none", "send s-1 go"]);
    lose = true;
    save("One");
    await settle();
    expect(holds?.revision).toBe(1);
    lose = false;
    save("");
    await settle();
    expect(holds).toBeNull();
    // Known again: it is not told a second time.
    await send("s-1", "more");
    expect(log.slice(2)).toEqual(["hold s-1 1", "hold s-1 none", "send s-1 more"]);
  });

  test("a hand-over still under way is followed by the newest text, never overtaken", async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { log, save, send } = await fixture(() => (calls++ === 0 ? first : undefined));
    save("One");
    const sending = send("s-1", "go");
    await settle();
    save("Two");
    save("Three");
    await settle();
    expect(log).toEqual(["hold s-1 1"]);
    release();
    await sending;
    await settle();
    expect(log.filter((entry) => entry.startsWith("hold")).slice(1)).toEqual([
      "hold s-1 3",
      "hold s-1 3",
    ]);
  });

  test("a closed session and a disposed provider are no longer followed", async () => {
    const { log, save, send, provider } = await fixture();
    save("One");
    await send("s-1", "a");
    await send("s-2", "b");
    await provider.closeSession!("s-1");
    save("Two");
    await settle();
    expect(log.slice(4)).toEqual(["hold s-2 2"]);
    await provider.dispose?.();
    save("Three");
    await settle();
    expect(log.slice(5)).toEqual([]);
  });
});
