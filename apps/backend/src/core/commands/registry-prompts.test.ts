/**
 * `save_compose_draft`'s answer (network-bytes 1001): a caller that asks for
 * `answer: "revision"` gets the revision and time without the value it just
 * sent, and a caller that does not ask still gets the whole record.
 */
import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { StorageService } from "../storage/service.js";
import { BackendRuntime } from "../backend-runtime.js";

async function withCommands<T>(
  run: (
    invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
    storage: StorageService,
  ) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-compose-draft-answer-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: "e1",
    name: "Env",
    projectId: "proj-1",
    status: "running",
    environmentType: "local",
    branch: "main",
    order: 0,
    containerId: null,
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    networkAccessMode: "restricted",
    createdAt: new Date(0).toISOString(),
  } as Parameters<StorageService["addEnvironment"]>[0]);
  const commands = createCommandRegistry();
  const context = {
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    emit: () => undefined,
    storage,
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const invoke = async (command: string, args: Record<string, unknown>) => {
    const handler = commands.get(command);
    if (!handler) throw new Error(`Command not registered: ${command}`);
    return await handler(args, context);
  };
  try {
    return await run(invoke, storage);
  } finally {
    context.runtime.shutdown();
    await context.runtime.terminals.history.settled();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

test("composer focus reaches the backend without writing a draft", async () => {
  await withCommands(async (invoke, storage) => {
    const draftKey = "codex:e1:env-e1%3Atab";
    const editorId = "editor";
    await invoke("report_mail_draft_focus", { editorId, sequence: 1, draftKey });
    expect(storage.mailDraftFocus.holds(draftKey)).toBe(true);
    expect(await storage.getComposeDraft(draftKey)).toBeNull();
    await invoke("report_mail_draft_focus", { editorId, sequence: 2, draftKey: null });
    expect(storage.mailDraftFocus.holds(draftKey)).toBe(false);
    // A shown, unchanged submitted copy names its request; the hold then
    // yields to that request's own delivery.
    await invoke("report_mail_draft_focus", {
      editorId,
      sequence: 3,
      draftKey,
      submittedRequestId: "sent",
    });
    expect(storage.mailDraftFocus.holds(draftKey)).toBe(true);
    expect(storage.mailDraftFocus.holds(draftKey, (id) => id === "sent")).toBe(false);
  });
});

const LARGE_VALUE = {
  text: "hello",
  mentions: [],
  attachments: [{ id: "a", type: "file", name: "notes.md", path: "/w/notes.md" }],
  padding: "x".repeat(64 * 1024),
};

describe("save_compose_draft answer", () => {
  test("answer: revision leaves the value out and keeps the revision fence", async () => {
    await withCommands(async (invoke) => {
      const first = (await invoke("save_compose_draft", {
        draftKey: "compose:e1:tab",
        ownerType: "environment",
        ownerId: "e1",
        value: LARGE_VALUE,
        expectedRevision: 0,
        answer: "revision",
      })) as Record<string, unknown>;
      expect(first).not.toHaveProperty("value");
      expect(first).toMatchObject({ draftKey: "compose:e1:tab", revision: 1 });
      expect(typeof first.updatedAt).toBe("string");
      // The answer is a few hundred bytes whatever the draft weighs.
      expect(JSON.stringify(first).length).toBeLessThan(512);

      // The value was still stored in full.
      const stored = (await invoke("get_compose_draft", { draftKey: "compose:e1:tab" })) as {
        value: unknown;
      };
      expect(stored.value).toEqual(LARGE_VALUE);

      // A stale revision is still refused.
      await expect(
        invoke("save_compose_draft", {
          draftKey: "compose:e1:tab",
          ownerType: "environment",
          ownerId: "e1",
          value: { text: "late" },
          expectedRevision: 0,
          answer: "revision",
        }),
      ).rejects.toThrow("revision conflict");
    });
  });

  test("a caller that does not ask still gets the whole record", async () => {
    await withCommands(async (invoke) => {
      const saved = (await invoke("save_compose_draft", {
        draftKey: "compose:e1:tab",
        ownerType: "environment",
        ownerId: "e1",
        value: { text: "older client" },
      })) as Record<string, unknown>;
      expect(saved.value).toEqual({ text: "older client" });
      expect(saved.revision).toBe(1);
    });
  });
});
