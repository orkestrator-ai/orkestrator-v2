/**
 * network-bytes 2002: what the renderer's Kanban board read costs, before and
 * after, on the repository's synthetic board.
 *
 *   mise exec -- bun apps/backend/scripts/kanban-board-bytes.ts [--tickets 761] [--json]
 *
 * A real `StorageService` in a temporary directory and the real
 * `get_kanban_tasks` handler. The board is `lighter-lists-bytes.ts`'s: 761
 * tickets with a body of about 7.3 KB of content-free filler, written through
 * `addKanbanTask` so the stored row has its sections and its text mirror as a
 * real ticket does, plus two short comments each. "Before" is the read the
 * renderer sent before 2002 (no arguments); "first load" and "unchanged" are
 * the reads it sends now (`omitBodies` with the revision it holds). Sizes are
 * the JSON body raw, gzip and brotli; nothing here touches a real data
 * directory or network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { createCommandRegistry } from "../src/core/commands/registry.js";
import type { CommandContext } from "../src/core/commands/context.js";
import { StorageService } from "../src/core/storage/service.js";
import { BackendRuntime } from "../src/core/backend-runtime.js";

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${name} must be a count`);
  return value;
}

const TICKETS = option("tickets", 761);
const filler = (bytes: number) => "x".repeat(bytes);
const body = [
  `## Summary\n\n${filler(1_200)}`,
  `## Problem\n\n${filler(2_000)}`,
  `## Context\n\n${filler(2_500)}`,
  `## Acceptance criteria\n\n${Array.from({ length: 4 }, () => `- ${filler(150)}`).join("\n")}`,
  `## Notes\n\n${filler(900)}`,
].join("\n\n");

function sizes(value: unknown) {
  const raw = Buffer.from(JSON.stringify(value));
  return {
    raw: raw.length,
    gzip: gzipSync(raw).length,
    brotli: brotliCompressSync(raw).length,
  };
}

async function main() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-2002-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const runtime = new BackendRuntime({ emit: () => undefined });
  const commands = createCommandRegistry({});
  const context = { emit: () => undefined, storage, runtime } as unknown as CommandContext;
  const invoke = async (args: Record<string, unknown>) =>
    await commands.get("get_kanban_tasks")!(args, context);
  try {
    for (let index = 0; index < TICKETS; index += 1) {
      const task = await storage.kanban.addKanbanTask("p1", `Ticket ${index}`, body);
      await storage.kanban.addKanbanComment(task.id, "Build started");
      await storage.kanban.addKanbanComment(task.id, "Pull request opened");
    }
    const before = await invoke({ projectId: "p1" });
    const first = (await invoke({
      projectId: "p1",
      omitBodies: true,
      knownManifestGeneration: "0".repeat(32),
      knownResourceRevision: "0".repeat(32),
    })) as { generation: string; revision: string };
    const unchanged = await invoke({
      projectId: "p1",
      omitBodies: true,
      knownManifestGeneration: first.generation,
      knownResourceRevision: first.revision,
    });
    const result = {
      tickets: TICKETS,
      before: sizes(before),
      firstLoad: sizes(first),
      unchanged: sizes(unchanged),
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`${TICKETS} tickets`);
    for (const key of ["before", "firstLoad", "unchanged"] as const) {
      const { raw, gzip, brotli } = result[key];
      console.log(`${key}: ${raw} B raw, ${gzip} B gzip, ${brotli} B brotli`);
    }
    console.log(`first load ${(result.before.raw / result.firstLoad.raw).toFixed(1)}x smaller raw`);
  } finally {
    runtime.shutdown();
    await runtime.terminals.history.settled();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

await main();
