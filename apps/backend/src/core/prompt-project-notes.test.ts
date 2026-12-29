import { afterEach, beforeEach, expect, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  promptNotesText,
  readPromptNotes,
  type ProjectNotesStorage,
} from "./prompt-project-notes.js";
import { withTemporaryStorage } from "./storage/test-support.js";

let logs: LogCapture;
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => logs.restore());

test("a prompt gets the notes as they are, and none of a project without any", async () => {
  await withTemporaryStorage(async (storage) => {
    storage.kanban.commitNotes("project-1", "Use tabs", 0);
    expect(await promptNotesText(storage, "project-1")).toBe("Use tabs");
    expect(await promptNotesText(storage, "project-2")).toBe("");
    // Opening a database on a slow host may log warnings of its own.
    expect(logs.records().map(({ event }) => event)).not.toContain("project-notes.read-failed");
  });
});

test("notes that cannot be read stop nothing, and the log says so without their text", async () => {
  const storage = {
    kanban: {
      getProjectNotes: async () => {
        throw new Error('Unexpected token in "Use tabs"');
      },
    },
  } as ProjectNotesStorage;
  expect(await readPromptNotes(storage, "project-1")).toBeUndefined();
  expect(await promptNotesText(storage, "project-1")).toBe("");
  expect(logs.records()).toHaveLength(2);
  expect(logs.records()[0]).toMatchObject({
    level: "warn",
    area: "storage",
    event: "project-notes.read-failed",
  });
  expect(logs.lines[0]).toContain("projectId=project-1");
  expect(JSON.stringify([logs.lines, logs.records()])).not.toContain("Use tabs");
});
