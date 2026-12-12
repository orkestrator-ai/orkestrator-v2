import type { StorageContext } from "./context.js";
import { StoreCorruptError } from "./database.js";
import type { StorageFiles } from "./files.js";
import { isRecord, type Environment, type PersistedPaneLayout } from "./shared.js";

// Only for display. Missing rows in this view cannot establish deletion.
function registryRows(context: StorageContext, file: string): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  const store = context.loadStoreSerialized(file);
  if (store === null) return rows;
  if (store?.mode === "rows") {
    // Preserve storage order for environments with equal display order.
    for (const row of [...store.rows].sort((a, b) => a.position - b.position)) {
      try {
        rows.set(row.key, JSON.parse(row.value) as unknown);
      } catch (error) {
        // Same absence semantics as loadStoreRow, independently for each key.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return rows;
  }

  // Legacy documents and buffered writes have no independently readable rows.
  try {
    const value = context.loadStoreStrict<unknown>(file)?.value;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item) && typeof item.id === "string" && !rows.has(item.id)) {
          rows.set(item.id, item);
        }
      }
    } else if (isRecord(value)) {
      return new Map(Object.entries(value));
    }
  } catch (error) {
    if (!(error instanceof StoreCorruptError)) throw error;
  }
  return rows;
}

export function readAgentRegistryMembers(
  context: StorageContext,
  files: StorageFiles,
  projectId?: string,
) {
  const projects = registryRows(context, files.projectsFile());
  const environments = registryRows(context, files.environmentsFile());
  const layouts = registryRows(context, files.paneLayoutsFile());
  const members: Array<{ environment: Environment; layout: PersistedPaneLayout }> = [];
  for (const [id, value] of environments) {
    if (!isRecord(value) || value.id !== id) continue;
    const environment = value as unknown as Environment;
    if (environment.deletionRequestedAt || (projectId && environment.projectId !== projectId))
      continue;
    const project = projects.get(environment.projectId);
    if (!isRecord(project) || project.id !== environment.projectId) continue;
    const layout = layouts.get(id);
    if (layout) members.push({ environment, layout: layout as PersistedPaneLayout });
  }
  return members.sort((a, b) => a.environment.order - b.environment.order);
}
