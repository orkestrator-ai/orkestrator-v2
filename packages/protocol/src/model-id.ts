import type { AgentPlatform } from "./agent-platforms.js";
import {
  SUPERSEDED_CLAUDE_MODEL_IDS,
  CLAUDE_FALLBACK_MODEL_CATALOG,
} from "./claude-model-catalog.js";

/** Byte limit for model IDs carried intact from a provider to usage history. */
export const MAX_USAGE_MODEL_ID_BYTES = 1_024;

/**
 * Normalize a backend-reported model identifier for user-facing attribution.
 *
 * Claude Code uses angle-bracketed values such as `<synthetic>` for generated
 * assistant records. Those values describe the record, not a model, so they
 * must never be rendered as the assistant's name.
 */
export function normalizeBackendModelId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const modelId = value.trim();
  if (!modelId || /^<[^>]*>$/.test(modelId)) return undefined;
  return modelId;
}

/** Root assistant records are the only ones that may attribute the main turn. */
export function isRootAssistantRecord(parentToolUseId: unknown, isSidechain?: unknown): boolean {
  const hasNoParent =
    parentToolUseId == null ||
    (typeof parentToolUseId === "string" && parentToolUseId.trim().length === 0);
  const isMainChain = isSidechain === undefined || isSidechain === false;
  return hasNoParent && isMainChain;
}

/**
 * The inverse of `SUPERSEDED_CLAUDE_MODEL_IDS`: each id mapped to the ids it
 * replaced, in table order. Every chain stays inside one model family, so
 * walking it backwards only ever reaches an older release of the same model.
 */
const CLAUDE_MODEL_PREDECESSORS: ReadonlyMap<string, readonly string[]> = (() => {
  const predecessors = new Map<string, string[]>();
  for (const [previous, successor] of Object.entries(SUPERSEDED_CLAUDE_MODEL_IDS)) {
    const list = predecessors.get(successor) ?? [];
    list.push(previous);
    predecessors.set(successor, list);
  }
  return predecessors;
})();

/**
 * Match saved ids in catalogue, alias or resolved space, following retired
 * Claude ids.
 *
 * Claude ids are tried in three passes, each only when the previous one found
 * nothing: the saved id itself, then its successors (a preference saved on an
 * older Claude Code), then, nearest first, the ids its chain replaced (a
 * preference saved against a newer catalogue, such as the fallback, and read
 * back by an environment whose Claude Code still reports an older release).
 * Without the last pass a `fable` chosen offline matched nothing in a catalogue
 * that lists only `fable[1m]`, and the launch silently became the default.
 */
export function resolveCatalogModelId(
  agent: AgentPlatform,
  models: readonly { id: string; resolvedModel?: string; aliases?: readonly string[] }[],
  modelId: string | undefined,
): string | undefined {
  const match = (id: string): string | undefined =>
    models.find((model) => model.id === id)?.id ??
    models.find((model) => model.resolvedModel === id || model.aliases?.includes(id))?.id ??
    (agent === "claude"
      ? models.find((model) =>
          CLAUDE_FALLBACK_MODEL_CATALOG.some(
            (fallback) =>
              !model.resolvedModel && fallback.id === model.id && fallback.resolvedModel === id,
          ),
        )?.id
      : undefined);
  if (!modelId) return undefined;
  const seen = new Set<string>();
  for (
    let next: string | undefined = modelId;
    next && !seen.has(next);
    next = agent === "claude" ? SUPERSEDED_CLAUDE_MODEL_IDS[next] : undefined
  ) {
    const found = match(next);
    if (found) return found;
    seen.add(next);
  }
  if (agent !== "claude") return undefined;
  const queue = Array.from(seen);
  for (let index = 0; index < queue.length; index += 1) {
    for (const previous of CLAUDE_MODEL_PREDECESSORS.get(queue[index]!) ?? []) {
      if (seen.has(previous)) continue;
      const found = match(previous);
      if (found) return found;
      seen.add(previous);
      queue.push(previous);
    }
  }
  return undefined;
}

/**
 * The model a launch falls back to when no saved choice matches: the one the
 * catalogue marks as where a new session starts, else its first entry.
 *
 * Every "use the defaults" launch must land where a tab with no model would,
 * or a review row and a worker launched from the same settings disagree.
 */
export function sessionDefaultModel<T extends { sessionDefault?: boolean }>(
  models: readonly T[],
): T | undefined {
  return models.find((model) => model.sessionDefault === true) ?? models[0];
}

/**
 * Platforms whose catalogue marks `sessionDefault` whenever a saved or
 * configured default chooses where a session starts (the Pi bridge). For
 * these, an unmarked catalogue says nothing about the first row: it can be a
 * cache written before the mark existed, so a launch that has no saved model
 * leaves the choice to the session rather than pinning the first entry.
 */
const SESSION_DEFAULT_REPORTING_PLATFORMS: readonly AgentPlatform[] = ["pi"];

export function reportsSessionDefault(agent: AgentPlatform): boolean {
  return SESSION_DEFAULT_REPORTING_PLATFORMS.includes(agent);
}
