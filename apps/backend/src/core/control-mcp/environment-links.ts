/**
 * Ready-made environment links in a coordinator's tool results
 * (`@orkestrator/protocol/environment-links`), so an agent copies an address
 * and never assembles one. One pass over the finished result covers every
 * tool: a record that names an environment gains `environmentLink`, to its tab
 * when the record names one, on the machine the record or the call names.
 *
 * Only the structural keys below are followed. Transcripts, messages, ticket
 * text and reports are other people's words and are never read for IDs, and a
 * ticket's environment ID can belong to another board's machine.
 */

import {
  ENVIRONMENT_LINK_FIELD,
  formatEnvironmentLink,
} from "@orkestrator/protocol/environment-links";
import { isPipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { isRecord, nonEmptyString, type JsonRecord } from "./tool-support.js";

/** The keys whose records can name an environment or one of its tabs. */
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "association",
  "automation",
  "copies",
  "delegation",
  "entries",
  "environment",
  "environments",
  "follow",
  "items",
  "launch",
  "limitedTabs",
  "mailboxes",
  "otherNodes",
  "pipelines",
  "prLaunch",
  "projects",
  "pullRequest",
  "resolve",
  "resource",
  "run",
  "tabs",
  "ui",
  "workflow",
  "workflows",
]);
const MAX_DEPTH = 8;

interface LinkScope {
  /** The machine the records are on unless one names its own. */
  nodeId: string | undefined;
  environmentId?: string;
  /** A record named an environment and nothing said which machine it is on. */
  onUnknownNode: () => void;
}

function idOf(value: unknown): string | undefined {
  return isRecord(value) ? (nonEmptyString(value.id) ?? undefined) : undefined;
}

/** The environment a record is itself about, by the key it was found under. */
function ownEnvironmentId(record: JsonRecord, key: string): string | undefined {
  const named = nonEmptyString(record.environmentId);
  if (named) return named;
  if (key === "environment" || key === "environments") return idOf(record);
  // `list_workflows` and `adopt_workflow`: a worker association names its
  // environment as the resource.
  if (
    (key === "workflows" || key === "association") &&
    (record.kind === "environment" || record.kind === "pull-request")
  )
    return nonEmptyString(record.resourceId) ?? undefined;
  return undefined;
}

/** The environment a record's tabs are in when it names only a child about it. */
function childEnvironmentId(record: JsonRecord): string | undefined {
  for (const key of ["environment", "workflow", "resource", "run"]) {
    const child = record[key];
    const id = isRecord(child) ? ownEnvironmentId(child, key) : undefined;
    if (id) return id;
  }
  return undefined;
}

function ownTabId(record: JsonRecord, key: string): string | undefined {
  const tabId =
    nonEmptyString(record.tabId) ??
    (key === "delegation" ? nonEmptyString(record.workerTabId) : null) ??
    (key === "tabs" ? nonEmptyString(record.id) : null);
  // A pipeline worker's address is a mailbox: no pane ever holds a tab for it.
  return tabId && !isPipelineWorkerTabId(tabId) ? tabId : undefined;
}

function withLinks(record: JsonRecord, key: string, scope: LinkScope, depth: number): JsonRecord {
  const nodeId = nonEmptyString(record.nodeId) ?? scope.nodeId;
  const own = ownEnvironmentId(record, key);
  const environmentId = own ?? childEnvironmentId(record) ?? scope.environmentId;
  const link = (tabId?: string): string | null => {
    if (!environmentId) return null;
    if (!nodeId) {
      scope.onUnknownNode();
      return null;
    }
    return formatEnvironmentLink({ nodeId, environmentId, ...(tabId ? { tabId } : {}) });
  };

  const result: JsonRecord = {};
  for (const [name, value] of Object.entries(record)) {
    result[name] =
      depth < MAX_DEPTH && STRUCTURAL_KEYS.has(name)
        ? // `{ total, items }` is a page of what its own key names.
          linkValue(
            value,
            name === "items" ? key : name,
            { ...scope, nodeId, environmentId },
            depth + 1,
          )
        : value;
  }
  const tabId = ownTabId(record, key);
  const address = (tabId ? link(tabId) : null) ?? (own ? link() : null);
  if (address) result[ENVIRONMENT_LINK_FIELD] = address;
  const addressFindings = nonEmptyString(record.addressFindingsTabId);
  const addressFindingsLink = addressFindings ? link(addressFindings) : null;
  if (addressFindingsLink) result.addressFindingsLink = addressFindingsLink;
  return result;
}

function linkValue(value: unknown, key: string, scope: LinkScope, depth: number): unknown {
  if (Array.isArray(value))
    return value.map((entry) => (isRecord(entry) ? withLinks(entry, key, scope, depth) : entry));
  return isRecord(value) ? withLinks(value, key, scope, depth) : value;
}

/** `value` with a link on every environment and tab it reports on a known machine. */
export function addEnvironmentLinks(
  value: JsonRecord,
  nodeId?: string,
  onUnknownNode: () => void = () => undefined,
): JsonRecord {
  return withLinks(value, "", { nodeId, onUnknownNode }, 0);
}

/**
 * Finishes tool results for one coordinator credential. Best effort: a result
 * whose machine cannot be told is returned without links, never with a guess.
 */
export function environmentLinkFinisher(invoke: ControlMcpInvoker) {
  let self: Promise<string | undefined> | undefined;
  const ownNodeId = () =>
    (self ??= invoke<unknown>("get_node_status")
      .then(
        (status) => (isRecord(status) ? (nonEmptyString(status.nodeId) ?? undefined) : undefined),
        () => undefined,
      )
      .then((nodeId) => {
        // Failed or not known yet: asked again by the next result.
        if (!nodeId) self = undefined;
        return nodeId;
      }));
  return async (result: unknown, input: unknown): Promise<unknown> => {
    if (!isRecord(result) || !isRecord(result.structuredContent)) return result;
    // A call on another machine need not repeat it in the answer.
    let nodeId = isRecord(input) ? (nonEmptyString(input.nodeId) ?? undefined) : undefined;
    if (!nodeId) {
      let needed = false;
      addEnvironmentLinks(result.structuredContent, undefined, () => {
        needed = true;
      });
      if (needed) nodeId = await ownNodeId();
    }
    return rewriteToolResult(result, (value) => addEnvironmentLinks(value, nodeId));
  };
}

/** Rewrites a tool result's structured content and its JSON text alike. */
export function rewriteToolResult(
  result: JsonRecord,
  rewrite: (value: JsonRecord) => JsonRecord,
): JsonRecord {
  const rewriteBlock = (block: unknown): unknown => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
    try {
      const parsed: unknown = JSON.parse(block.text);
      return isRecord(parsed) ? { ...block, text: JSON.stringify(rewrite(parsed)) } : block;
    } catch {
      return block;
    }
  };
  return {
    ...result,
    ...(Array.isArray(result.content) ? { content: result.content.map(rewriteBlock) } : {}),
    ...(isRecord(result.structuredContent)
      ? { structuredContent: rewrite(result.structuredContent) }
      : {}),
  };
}
