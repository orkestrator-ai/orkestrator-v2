import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { projectNotesDigest } from "./project-notes.js";
import { seedStore, withTemporaryStorage } from "./test-support.js";

const remote = (content: string, revision = 1) => ({
  nodeId: "bk_leaf",
  nodeName: "Laptop",
  projectId: "leaf-project",
  revision,
  digest: projectNotesDigest(content),
  content,
  savedAt: "2026-12-01T00:00:00.000Z",
});

describe("damaged project notes", () => {
  test.each(["{ torn", '{"projectId":"p1"}'])(
    "read as none, except for a caller that must know (%s)",
    async (row) => {
      await withTemporaryStorage(async ({ kanban }, dataDir) => {
        kanban.commitNotes("p1", "one", 0);
        const database = new Database(path.join(dataDir, "orkestrator.sqlite"));
        database.run("UPDATE store_rows SET value = ? WHERE store = 'project-notes'", [row]);
        database.run("UPDATE stores SET revision = revision + 1 WHERE name = 'project-notes'");
        database.close();
        expect((await kanban.getProjectNotes("p1")).content).toBe("");
        await expect(kanban.getProjectNotes("p1", { unreadable: "throw" })).rejects.toThrow();
      });
    },
  );

  test("a store whose value does not fit its layout does not pass for a project without notes", async () => {
    await withTemporaryStorage(async ({ kanban }, dataDir) => {
      seedStore(dataDir, "project-notes.json", { notes: [{ projectId: "p1", content: "one" }] });
      expect((await kanban.getProjectNotes("p1")).content).toBe("");
      await expect(kanban.getProjectNotes("p1", { unreadable: "throw" })).rejects.toThrow(
        "unreadable",
      );
    });
  });

  test("a project without notes is not damaged", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "one", 0);
      const none = await kanban.getProjectNotes("p2", { unreadable: "throw" });
      expect(none).toMatchObject({ content: "", revision: 0 });
    });
  });
});

describe("project notes versions", () => {
  test("a save keeps the text it replaces, with when and by whom it was saved", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      const first = kanban.commitNotes("p1", "one", 0).note;
      const second = kanban.commitNotes("p1", "two", 1, "coordinator").note;
      expect(second).toMatchObject({ content: "two", revision: 2, savedBy: "coordinator" });
      const { note, versions } = kanban.projectNotes.history("p1");
      expect(note).toEqual(second);
      expect(versions).toEqual([
        {
          id: expect.any(String),
          revision: 1,
          content: "one",
          savedAt: first.updatedAt,
          savedBy: "user",
        },
      ]);
      // Readers of the text never get its history or sync state.
      expect(await kanban.getProjectNotes("p1")).toEqual(second);
    });
  });

  test("the last twenty versions stay, newest first", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      for (let index = 0; index < 25; index += 1) kanban.commitNotes("p1", `text ${index}`, index);
      const { versions } = kanban.projectNotes.history("p1");
      expect(versions).toHaveLength(PROJECT_NOTES_LIMITS.maxVersions);
      expect(versions[0]!.content).toBe("text 23");
      expect(versions.at(-1)!.content).toBe("text 4");
    });
  });

  test("large saves drop neither a text waiting for a choice nor any of the twenty", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      const large = (index: number) => `${index}:`.padEnd(1_000_000, "x");
      kanban.commitNotes("p1", large(0), 0);
      await kanban.saveProjectNotes("p1", "from the old app", 0).catch(() => undefined);
      for (let index = 1; index <= 20; index += 1) kanban.commitNotes("p1", large(index), index);
      const { note, versions } = kanban.projectNotes.history("p1");
      expect(note.undecided).toBe(1);
      const waiting = versions.filter((version) => version.conflict);
      expect(waiting.map((version) => version.content)).toEqual(["from the old app"]);
      const ordinary = versions.filter((version) => !version.conflict);
      expect(ordinary.map((version) => version.revision)).toEqual(
        Array.from({ length: 20 }, (_, index) => 20 - index),
      );
      expect(ordinary.every((version) => version.content.length === 1_000_000)).toBe(true);
    });
  });

  test("a text too long to share is refused and changes nothing", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "one", 0);
      const { maxChars } = PROJECT_NOTES_LIMITS;
      expect(() => kanban.commitNotes("p1", "x".repeat(maxChars + 1), 1)).toThrow("at most");
      expect(kanban.projectNotes.history("p1")).toMatchObject({
        note: { content: "one", revision: 1 },
        versions: [],
      });
      expect(kanban.commitNotes("p1", "x".repeat(maxChars), 1)).toMatchObject({ conflict: false });
    });
  });

  test("cleared notes are a version too, and can be restored", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "one", 0);
      kanban.commitNotes("p1", "", 1, "coordinator");
      kanban.commitNotes("p1", "two", 2);
      const { versions } = kanban.projectNotes.history("p1");
      expect(versions).toMatchObject([
        { revision: 2, content: "", savedBy: "coordinator" },
        { revision: 1, content: "one" },
      ]);
      expect(kanban.projectNotes.restore("p1", versions[0]!.id, 3)).toMatchObject({
        note: { content: "", revision: 4 },
      });
      expect(kanban.projectNotes.history("p1").versions[0]).toMatchObject({ content: "two" });
    });
  });

  test("restoring the text already in use is a new revision by the user", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "one", 0);
      kanban.commitNotes("p1", "two", 1);
      kanban.commitNotes("p1", "one", 2, "coordinator");
      const first = kanban.projectNotes.history("p1").versions.at(-1)!;
      expect(kanban.projectNotes.restore("p1", first.id, 2)).toMatchObject({ conflict: true });
      expect(kanban.projectNotes.restore("p1", first.id, 3)).toMatchObject({
        conflict: false,
        note: { content: "one", revision: 4, savedBy: "user" },
      });
      expect(kanban.projectNotes.history("p1").versions.map((version) => version.revision)).toEqual(
        [3, 2, 1],
      );
    });
  });

  test("a repeated save is acknowledged, and a stale one changes nothing", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "one", 0);
      kanban.commitNotes("p1", "two", 1);
      // The answer to the save above was lost.
      expect(kanban.commitNotes("p1", "two", 1)).toMatchObject({
        conflict: false,
        note: { revision: 2 },
      });
      expect(kanban.commitNotes("p1", "three", 1)).toMatchObject({
        conflict: true,
        note: { content: "two", revision: 2 },
      });
      expect(kanban.projectNotes.history("p1").versions.map((version) => version.content)).toEqual([
        "one",
      ]);
    });
  });

  test("an older app's refused save keeps its text once, marked for a choice", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "current", 0);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(kanban.saveProjectNotes("p1", "from the old app", 0)).rejects.toThrow(
          "Notes changed",
        );
      }
      const { note, versions } = kanban.projectNotes.history("p1");
      expect(note).toMatchObject({ content: "current", revision: 1 });
      expect(versions).toMatchObject([{ content: "from the old app", conflict: true }]);
      // Every read says that one waits, until the notes say the same.
      expect(note.undecided).toBe(1);
      kanban.commitNotes("p1", "from the old app", 1);
      expect(await kanban.getProjectNotes("p1")).not.toHaveProperty("undecided");
      // Saving that text was the choice: the next edit does not ask again.
      kanban.commitNotes("p1", "something else", 2);
      expect(await kanban.getProjectNotes("p1")).not.toHaveProperty("undecided");
      expect(kanban.projectNotes.history("p1").versions.some((version) => version.conflict)).toBe(
        false,
      );
    });
  });

  test("a restore is a new version, and settles the choice it answers", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "current", 0);
      await kanban.saveProjectNotes("p1", "other", 0).catch(() => undefined);
      const other = kanban.projectNotes.history("p1").versions[0]!;
      expect(kanban.projectNotes.restore("p1", other.id, 7)).toMatchObject({
        conflict: true,
        note: { content: "current" },
      });
      expect(kanban.projectNotes.restore("p1", other.id, 1)).toMatchObject({
        conflict: false,
        note: { content: "other", revision: 2 },
      });
      const { versions } = kanban.projectNotes.history("p1");
      expect(versions.map((version) => version.content)).toEqual(["current", "other"]);
      expect(versions.some((version) => version.conflict)).toBe(false);
      expect(() => kanban.projectNotes.restore("p1", "gone", 2)).toThrow("no longer kept");
    });
  });

  test("dismissing keeps the version", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "current", 0);
      await kanban.saveProjectNotes("p1", "other", 0).catch(() => undefined);
      kanban.projectNotes.dismissConflict("p1", kanban.projectNotes.history("p1").versions[0]!.id);
      const { note, versions } = kanban.projectNotes.history("p1");
      expect(note.content).toBe("current");
      expect(versions).toHaveLength(1);
      expect(versions[0]).not.toHaveProperty("conflict");
    });
  });
});

describe("another machine's notes", () => {
  test("an undecided text survives twenty later saves", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "mine", 0);
      expect(kanban.projectNotes.mergeRemote("p1", remote("theirs"))).toMatchObject({
        action: "send",
        conflict: true,
        note: { content: "mine" },
      });
      for (let index = 1; index <= 30; index += 1) kanban.commitNotes("p1", `text ${index}`, index);
      const undecided = kanban.projectNotes
        .history("p1")
        .versions.filter((version) => version.conflict);
      expect(undecided).toMatchObject([
        { content: "theirs", machine: { nodeId: "bk_leaf", name: "Laptop" } },
      ]);
    });
  });

  test("the same conflict found again is not offered twice, nor after it was dismissed", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "mine", 0);
      kanban.projectNotes.mergeRemote("p1", remote("theirs"));
      kanban.projectNotes.dismissConflict("p1", kanban.projectNotes.history("p1").versions[0]!.id);
      // The send's answer was lost, so the leaf is read again unchanged.
      expect(kanban.projectNotes.mergeRemote("p1", remote("theirs"))).toMatchObject({
        action: "send",
      });
      const { versions } = kanban.projectNotes.history("p1");
      expect(versions).toHaveLength(1);
      expect(versions[0]).not.toHaveProperty("conflict");
    });
  });

  test("a conflict leaves earlier versions with the same text as they were", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      for (const [index, content] of ["A", "B", "A", "C"].entries()) {
        kanban.commitNotes("p1", content, index);
      }
      const before = kanban.projectNotes.history("p1").versions;
      kanban.projectNotes.mergeRemote("p1", remote("A"));
      const { versions } = kanban.projectNotes.history("p1");
      expect(versions[0]).toMatchObject({ content: "A", conflict: true });
      expect(versions[0]).not.toHaveProperty("revision");
      expect(versions.slice(1)).toEqual(before);
      expect(before.map((version) => version.revision)).toEqual([3, 2, 1]);
    });
  });

  test("the same text waiting for two machines is one choice", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "mine", 0);
      kanban.projectNotes.mergeRemote("p1", remote("theirs"));
      kanban.projectNotes.mergeRemote("p1", { ...remote("theirs"), nodeId: "bk_other" });
      const { note, versions } = kanban.projectNotes.history("p1");
      expect(note.undecided).toBe(2);
      kanban.projectNotes.dismissConflict("p1", versions[0]!.id);
      expect(await kanban.getProjectNotes("p1")).not.toHaveProperty("undecided");
      expect(kanban.projectNotes.history("p1").versions).toHaveLength(2);
    });
  });

  test("a missing row there never clears these notes; a cleared one does, and keeps the text", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "shared", 0);
      kanban.projectNotes.mergeRemote("p1", remote("shared"));
      expect(kanban.projectNotes.mergeRemote("p1", remote("", 0))).toMatchObject({
        action: "send",
        note: { content: "shared" },
      });
      expect(kanban.projectNotes.mergeRemote("p1", remote("", 2))).toMatchObject({
        action: "adopted",
      });
      expect(kanban.projectNotes.history("p1")).toMatchObject({
        note: { content: "" },
        versions: [{ content: "shared" }],
      });
    });
  });

  test("a text left out as known is asked for when it is needed", async () => {
    await withTemporaryStorage(async ({ kanban }) => {
      kanban.commitNotes("p1", "mine", 0);
      const { content: _content, ...unread } = remote("theirs");
      expect(kanban.projectNotes.mergeRemote("p1", unread)).toEqual({ action: "reread" });
    });
  });
});
