import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { StorageService } from "../storage/service.js";
import { BackendRuntime } from "../backend-runtime.js";

/*
 * network-bytes 2002: the renderer's board read names the Kanban revision it
 * holds and asks for rows without bodies.
 */

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

async function withCommands(run: (invoke: Invoke, storage: StorageService) => Promise<void>) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-kanban-board-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const commands = createCommandRegistry({});
  const context = {
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    emit: () => undefined,
    storage,
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const invoke: Invoke = async (command, args) => {
    const handler = commands.get(command);
    if (!handler) throw new Error(`Command not registered: ${command}`);
    return await handler(args, context);
  };
  try {
    await run(invoke, storage);
  } finally {
    context.runtime.shutdown();
    await context.runtime.terminals.history.settled();
    storage.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

const UNKNOWN = { knownManifestGeneration: "0".repeat(32), knownResourceRevision: "0".repeat(32) };
const body = `## Summary\n\n${"s".repeat(2_000)}\n\n## Context\n\n${"c".repeat(4_000)}`;

type BoardAnswer = {
  status: "changed" | "unchanged";
  generation: string;
  revision: string;
  snapshot?: Array<Record<string, unknown>>;
};

describe("get_kanban_tasks for the renderer's board", () => {
  test("rows leave the body out, and an unchanged store answers without rows", async () => {
    await withCommands(async (invoke, storage) => {
      const added = await storage.kanban.addKanbanTask("p1", "Ticket", body);
      await storage.kanban.addKanbanComment(added.id, "a comment");
      const first = (await invoke("get_kanban_tasks", {
        projectId: "p1",
        omitBodies: true,
        ...UNKNOWN,
      })) as BoardAnswer;
      expect(first.status).toBe("changed");
      const row = first.snapshot![0]!;
      expect(row).toMatchObject({
        id: added.id,
        title: "Ticket",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        commentCount: 1,
        bodyOmitted: true,
      });
      const sections = row.sections as Record<string, string>;
      expect(sections.summary!.length).toBeLessThanOrEqual(280);
      expect(sections).not.toHaveProperty("context");

      const whole = (await invoke("get_kanban_tasks", { projectId: "p1" })) as unknown[];
      expect(JSON.stringify(first).length * 5).toBeLessThan(JSON.stringify(whole).length);
      // The ticket read still carries the body.
      const ticket = (await invoke("get_kanban_task", {
        projectId: "p1",
        taskId: added.id,
      })) as Record<string, unknown>;
      expect(String(ticket.description)).toContain("c".repeat(4_000));
      expect(ticket).not.toHaveProperty("bodyOmitted");

      const again = (await invoke("get_kanban_tasks", {
        projectId: "p1",
        omitBodies: true,
        knownManifestGeneration: first.generation,
        knownResourceRevision: first.revision,
      })) as BoardAnswer;
      expect(again).toEqual({
        status: "unchanged",
        generation: first.generation,
        revision: first.revision,
      });
      expect(JSON.stringify(again).length).toBeLessThan(1_024);

      // A write the client missed: the same knowledge now gets the board.
      await storage.kanban.updateKanbanTask(added.id, { title: "Renamed" });
      const changed = (await invoke("get_kanban_tasks", {
        projectId: "p1",
        omitBodies: true,
        knownManifestGeneration: first.generation,
        knownResourceRevision: first.revision,
      })) as BoardAnswer;
      expect(changed.status).toBe("changed");
      expect(changed.revision).not.toBe(first.revision);
      expect(changed.snapshot![0]!.title).toBe("Renamed");
    });
  });

  test("callers that ask for neither keep the whole list", async () => {
    await withCommands(async (invoke, storage) => {
      await storage.kanban.addKanbanTask("p1", "Ticket", body);
      const rows = (await invoke("get_kanban_tasks", { projectId: "p1" })) as Array<
        Record<string, unknown>
      >;
      expect(Array.isArray(rows)).toBe(true);
      expect(String(rows[0]!.description)).toContain("c".repeat(4_000));
      expect(rows[0]).not.toHaveProperty("bodyOmitted");
    });
  });
});
