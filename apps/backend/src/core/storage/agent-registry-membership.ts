import type { StorageContext } from "./context.js";
import type { StoredRow } from "@orkestrator/protocol/node/storage-database";
import { StoreCorruptError } from "./database.js";
import type { StorageFiles } from "./files.js";
import { isRecord, type Environment, type PersistedPaneLayout } from "./shared.js";

/**
 * Display-only bulk reads for the agent registry. Each stored row decodes on
 * its own, so one unreadable row hides only the members that depend on it.
 * It reads and never writes; it is a class reached through a typed
 * `StorageRepositories` field so the writer-guard scan can follow it.
 */
export class AgentRegistryMembershipRepository {
  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
  ) {}

  /** Live environments with a project and a pane layout, sorted by display order. */
  readAgentRegistryMembers(projectId?: string) {
    const projects = this.registryRows(this.files.projectsFile());
    const environments = this.registryRows(this.files.environmentsFile());
    const layouts = this.registryRows(this.files.paneLayoutsFile());
    return selectAgentRegistryMembers(projects, environments, layouts, projectId);
  }

  // Only for display. Missing rows in this view cannot establish deletion.
  private registryRows(file: string): Map<string, unknown> {
    const store = this.context.loadStoreSerialized(file);
    if (store === null) return new Map();
    if (store?.mode === "rows") return decodeRegistryRows(store.rows);
    // Legacy documents and buffered writes have no independently readable rows.
    try {
      return registryDocumentRows(this.context.loadStoreStrict<unknown>(file)?.value);
    } catch (error) {
      if (!(error instanceof StoreCorruptError)) throw error;
      return new Map();
    }
  }
}

function decodeRegistryRows(serialized: Iterable<Readonly<StoredRow>>): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  // Preserve storage order for environments with equal display order.
  for (const row of [...serialized].sort((a, b) => a.position - b.position)) {
    try {
      rows.set(row.key, JSON.parse(row.value) as unknown);
    } catch (error) {
      // Same absence semantics as loadStoreRow, independently for each key.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return rows;
}

/** A whole-document store: an array keyed by `id` (first wins) or a record. */
function registryDocumentRows(value: unknown): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isRecord(item) && typeof item.id === "string" && !rows.has(item.id)) {
        rows.set(item.id, item);
      }
    }
  } else if (isRecord(value)) {
    return new Map(Object.entries(value));
  }
  return rows;
}

function selectAgentRegistryMembers(
  projects: Map<string, unknown>,
  environments: Map<string, unknown>,
  layouts: Map<string, unknown>,
  projectId?: string,
) {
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
