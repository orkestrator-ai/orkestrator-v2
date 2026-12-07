import { open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { MAX_REHYDRATED_SUBAGENTS } from "./session-manager-subagent-rehydration.js";

const MAX_DIRECTORY_ENTRIES = 4096;
const MAX_SIDECAR_BYTES = 16 * 1024;

/**
 * Index the same sidecar field the SDK uses to stamp parent_tool_use_id.
 * A page can then open only the transcripts owned by its launch rows.
 */
export async function indexArchivedSubagents(rolloutPath: string): Promise<Map<string, string[]>> {
  const parents = new Map<string, string[]>();
  const directories = [join(rolloutPath.slice(0, -".jsonl".length), "subagents")];
  let entries = 0;
  let indexed = 0;
  while (directories.length > 0) {
    const directory = directories.pop()!;
    const listing = await opendir(directory).catch(() => undefined);
    if (!listing) continue;
    for await (const entry of listing) {
      if (++entries > MAX_DIRECTORY_ENTRIES) return parents;
      if (entry.isDirectory()) {
        directories.push(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile() || !entry.name.startsWith("agent-") || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      const stem = entry.name.slice(0, -".jsonl".length);
      const parent = await readParent(join(directory, stem + ".meta.json"));
      if (parent) {
        const ids = parents.get(parent) ?? [];
        ids.push(stem.slice("agent-".length));
        parents.set(parent, ids);
      }
      if (++indexed >= MAX_REHYDRATED_SUBAGENTS) return parents;
    }
  }
  return parents;
}

async function readParent(path: string): Promise<string | undefined> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    if ((await file.stat()).size > MAX_SIDECAR_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_SIDECAR_BYTES + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > MAX_SIDECAR_BYTES) return undefined;
    const value = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as { toolUseId?: unknown };
    return typeof value?.toolUseId === "string" ? value.toolUseId : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}
